import { createHash } from 'node:crypto';
import { mkdir, open, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { AUDIO_POLICY_FILE, MAX_AUDIO_BYTES, ROOM_VISIBILITIES, AudioPolicyError, detectAudioMime, loadAudioPolicy, saveAudioPolicy, type RoomVisibility } from './audio-policy.js';
import { acquireLocalLease } from './rate-limit.js';
import { actionableError } from './errors.js';

let phase = 'arguments', policyWriteAttempted = false;
class AudioCliError extends AudioPolicyError {
  readonly phase: string;
  constructor(message: string, failurePhase = phase) { super('AUDIO_CLI_FAILED', message); this.phase = failurePhase; }
}

const usage = 'Authorize: npm run audio:authorize -- --channel ROOM_ID --private-room-confirmed --receive [--agent-audio] [--microphone] [--file ABSOLUTE_AUDIO_FILE] [--minutes 15]\nBroader room: replace --private-room-confirmed with --visibility public|house|club|social|closed|friend|friend_of_friend --room-visibility-confirmed. The room must report exactly that visibility when joined; everyone in it will be heard by, and will hear, the audio you authorize.\nRevoke: npm run audio:revoke -- --channel ROOM_ID (or --all)\nConfirm the visibility of the room in the official app before authorization. Receive approval also authorizes joining and 45-second presence heartbeats. No command captures audio or contacts Clubhouse.';
async function main() {
  const [command, ...tokens] = process.argv.slice(2);
  const values = new Map<string, string | true>();
  const boolean: Record<string, true> = { '--private-room-confirmed': true, '--room-visibility-confirmed': true, '--receive': true, '--agent-audio': true, '--microphone': true, '--all': true };
  const valued: Record<string, true> = { '--channel': true, '--file': true, '--minutes': true, '--visibility': true };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (values.has(token)) throw new AudioCliError('Each flag may occur only once. Remove duplicate flags.');
    if (boolean[token] !== true && valued[token] !== true) throw new AudioCliError('Unsupported flag. Use only the flags shown in the command usage.');
    if (boolean[token] === true) values.set(token, true);
    else {
      const value = tokens[++index];
      if (!value || value.startsWith('--')) throw new AudioCliError(`${token} requires one value, not another flag.`);
      values.set(token, value);
    }
  }
  if (!['authorize', 'revoke'].includes(command)) throw new AudioCliError('Unknown command.');
  const channel = values.get('--channel');
  if (channel !== undefined && (typeof channel !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(channel))) throw new AudioCliError('Room IDs must contain 1–128 letters, digits, underscores or hyphens. Use the actual room identifier, not its title or a URL.');
  const named = values.get('--visibility');
  if (named !== undefined && (typeof named !== 'string' || !(ROOM_VISIBILITIES as readonly string[]).includes(named))) throw new AudioCliError(`--visibility must be one of: ${ROOM_VISIBILITIES.join(', ')}.`);
  const visibility = (named ?? 'dm') as RoomVisibility;
  // Two different statements, never interchangeable: "this room is private",
  // or "I know this room is <visibility> and approve audio in it anyway".
  const confirmed = visibility === 'dm'
    ? values.has('--private-room-confirmed') && !values.has('--room-visibility-confirmed')
    : values.has('--room-visibility-confirmed') && !values.has('--private-room-confirmed');
  if (command === 'authorize' && (!channel || !values.has('--receive') || values.has('--all'))) throw new AudioCliError('Authorization requires --channel and --receive; --all is only valid for revoke.');
  if (command === 'authorize' && !confirmed) throw new AudioCliError(visibility === 'dm'
    ? 'A private room requires --private-room-confirmed. Confirm private visibility in the official app first. For a broader room, name it with --visibility and confirm with --room-visibility-confirmed.'
    : `A ${visibility} room requires --visibility ${visibility} --room-visibility-confirmed, without --private-room-confirmed.`);
  if (command === 'revoke' && ((!channel && !values.has('--all')) || (channel && values.has('--all')) || [...values.keys()].some((key) => !['--channel', '--all'].includes(key)))) throw new AudioCliError('Revoke one room or all rooms.');
  const minutes = Number(values.get('--minutes') ?? 15);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new AudioCliError('Approval duration must be 1–60 minutes.');
  phase = 'policy-ownership';
  await mkdir(dirname(AUDIO_POLICY_FILE), { recursive: true, mode: 0o700 });
  const owned = await acquireLocalLease({ lockDir: `${AUDIO_POLICY_FILE}.lock` });
  if (!owned.ok) throw new AudioCliError('Audio policy is busy or invalid. Stop concurrent approval commands and repair its local ownership state.');
  try {
    phase = 'policy-read';
    const policy = await loadAudioPolicy();
    if (command === 'revoke') {
      policy.grants = values.has('--all') ? [] : policy.grants.filter((grant) => grant.channel !== channel);
    } else {
      if (typeof channel !== 'string') throw new AudioCliError('Authorization requires a room identifier.');
      const fileIds: string[] = [];
      if (values.has('--file')) {
        phase = 'file-approval';
        const selectedFile = values.get('--file');
        if (typeof selectedFile !== 'string') throw new AudioCliError('--file requires one value, not another flag.');
        const path = await realpath(selectedFile);
        const handle = await open(path, 'r');
        let bytes: Buffer;
        try {
          const metadata = await handle.stat();
          if (!metadata.isFile() || metadata.size < 12 || metadata.size > MAX_AUDIO_BYTES) throw new AudioCliError('Audio must be a regular file of at most 8 MiB.');
          bytes = Buffer.alloc(metadata.size);
          let count = 0;
          while (count < bytes.length) {
            const next = await handle.read(bytes, count, bytes.length - count, count);
            if (!next.bytesRead) break;
            count += next.bytesRead;
          }
          if (count !== bytes.length || (await handle.stat()).size !== bytes.length) throw new AudioCliError('Audio changed during approval.');
        } finally { await handle.close(); }
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const id = `file-${sha256.slice(0, 24)}`;
        const file = { id, path, mimeType: detectAudioMime(bytes), sha256 };
        policy.files = [...policy.files.filter((entry) => entry.id !== id), file];
        fileIds.push(id);
      }
      const expiresAt = Date.now() + minutes * 60000;
      policy.grants = [...policy.grants.filter((grant) => grant.channel !== channel), { channel, expiresAt, privateOnly: visibility === 'dm', ...(visibility === 'dm' ? {} : { visibility }), receive: true, microphone: values.has('--microphone'), agentAudio: values.has('--agent-audio'), fileIds }];
    }
    const referenced = new Set(policy.grants.flatMap((grant) => grant.fileIds));
    policy.files = policy.files.filter((file) => referenced.has(file.id));
    if (policy.grants.length > 32 || policy.files.length > 32) throw new AudioCliError('At most 32 grants/files are supported. Revoke unused grants first.');
    phase = 'policy-write'; policyWriteAttempted = true;
    await saveAudioPolicy(policy);
    process.stdout.write(`${JSON.stringify({ action: command, channel: channel ?? null, grants: policy.grants.map(({ channel, expiresAt, visibility, microphone, agentAudio, fileIds }) => ({ channel, expiresAt, visibility: visibility ?? 'dm', microphone, agentAudio, fileIds })) }, null, 2)}\n`);
  } finally {
    const released = await owned.lease.release();
    if (!released.ok) throw new AudioCliError('Audio policy ownership could not be released safely. The approval file may already have changed; stop concurrent commands and inspect its ownership record.', 'policy-ownership-release');
  }
}
main().catch((error: unknown) => {
  const known = error instanceof AudioPolicyError;
  const code = known ? error.code : 'AUDIO_CLI_STORAGE_ERROR';
  const errorCode = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  const filesystemCode = errorCode && ['ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'EBUSY'].includes(errorCode) ? errorCode : null;
  const message = known ? error.message : 'Local audio policy/file access failed. Inspect the sanitized filesystem code and phase; private exception text and file paths are withheld.';
  process.stderr.write(`${JSON.stringify({ ok: false, error: actionableError(code, message, {
    operationId: ['authorize', 'revoke'].includes(process.argv[2]) ? `audio:${process.argv[2]}` : 'audio:unknown',
    phase: error instanceof AudioCliError ? error.phase : phase,
    context: { operatorOnly: true, policyWriteAttempted, localPolicyMayHaveChanged: policyWriteAttempted, filesystemCode, grantMaximumMinutes: 60 },
  }) })}\n${usage}\n`);
  process.exitCode = 1;
});
