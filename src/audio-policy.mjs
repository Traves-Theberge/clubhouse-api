import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

export const AUDIO_POLICY_FILE = join(homedir(), '.clubhouse-ai', 'audio-policy.json');
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
export const MAX_GRANT_MS = 60 * 60 * 1000;
const CHANNEL = /^[A-Za-z0-9_-]{1,128}$/;
const FILE_ID = /^[a-z0-9-]{1,64}$/;
const MIME_TYPES = new Set(['audio/wav', 'audio/mpeg', 'audio/ogg', 'audio/webm', 'audio/mp4']);
export class AudioPolicyError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function invalid() { throw new AudioPolicyError('AUDIO_POLICY_INVALID', 'Repair the local operator audio policy; audio access is disabled.'); }
function closed(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
}
export async function loadAudioPolicy({ policyFile = AUDIO_POLICY_FILE, now = Date.now } = {}) {
  let text;
  try {
    const metadata = await lstat(policyFile);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 65536 || (process.platform !== 'win32' && (metadata.mode & 0o077))) invalid();
    text = await readFile(policyFile, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, grants: [], files: [] };
    invalid();
  }
  let policy;
  try { policy = JSON.parse(text); } catch { invalid(); }
  if (!closed(policy, ['version', 'grants', 'files']) || policy.version !== 1 || !Array.isArray(policy.grants) || !Array.isArray(policy.files) || policy.grants.length > 32 || policy.files.length > 32) invalid();
  const ids = new Set();
  for (const file of policy.files) {
    if (!closed(file, ['id', 'path', 'mimeType', 'sha256']) || !FILE_ID.test(file.id) || ids.has(file.id) || typeof file.path !== 'string' || !isAbsolute(file.path) || !MIME_TYPES.has(file.mimeType) || !/^[a-f0-9]{64}$/.test(file.sha256)) invalid();
    ids.add(file.id);
  }
  const channels = new Set();
  for (const grant of policy.grants) {
    if (!closed(grant, ['channel', 'expiresAt', 'privateOnly', 'receive', 'microphone', 'agentAudio', 'fileIds']) || !CHANNEL.test(grant.channel) || channels.has(grant.channel) || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= 0 || grant.expiresAt > now() + MAX_GRANT_MS || grant.privateOnly !== true || typeof grant.receive !== 'boolean' || typeof grant.microphone !== 'boolean' || (grant.agentAudio !== undefined && typeof grant.agentAudio !== 'boolean') || !Array.isArray(grant.fileIds) || new Set(grant.fileIds).size !== grant.fileIds.length || grant.fileIds.some((id) => !ids.has(id))) invalid();
    channels.add(grant.channel);
    grant.agentAudio ??= false;
  }
  return policy;
}
export function requireAudioGrant(policy, channel, permission, now = Date.now) {
  const grant = policy.grants.find((entry) => entry.channel === channel && entry.expiresAt > now());
  if (!grant) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'The operator must authorize this private room locally before audio access.');
  if (permission === 'receive' && !grant.receive) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'Receiving audio is not authorized for this room.');
  if (permission === 'microphone' && !grant.microphone) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'Microphone publishing is not authorized for this room.');
  if (permission === 'agent' && grant.agentAudio !== true) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'Agent-generated audio publishing is not authorized for this room.');
  if (permission?.startsWith('file:') && !grant.fileIds.includes(permission.slice(5))) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'This audio file is not authorized for this room.');
  return grant;
}
export async function saveAudioPolicy(policy, policyFile = AUDIO_POLICY_FILE) {
  await mkdir(dirname(policyFile), { recursive: true, mode: 0o700 });
  const temporary = `${policyFile}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, policyFile);
  } finally { await rm(temporary, { force: true }); }
}
export async function readApprovedAudio(file) {
  const handle = await open(file.path, 'r');
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size < 12 || metadata.size > MAX_AUDIO_BYTES || await realpath(file.path) !== file.path) throw new AudioPolicyError('AUDIO_FILE_INVALID', 'Approved audio must be an unchanged regular file of at most 8 MiB.');
    const bytes = Buffer.alloc(metadata.size);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await handle.read(bytes, count, bytes.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    const extra = Buffer.alloc(1);
    if (count !== bytes.length || (await handle.read(extra, 0, 1, count)).bytesRead || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new AudioPolicyError('AUDIO_FILE_CHANGED', 'The approved audio file changed. The operator must approve its new bytes locally.');
    return bytes;
  } finally { await handle.close(); }
}
export function detectAudioMime(bytes) {
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WAVE') return 'audio/wav';
  if (bytes.subarray(0, 3).toString() === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (bytes.subarray(0, 4).toString() === 'OggS') return 'audio/ogg';
  if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'audio/webm';
  if (bytes.subarray(4, 8).toString() === 'ftyp') return 'audio/mp4';
  throw new AudioPolicyError('AUDIO_FILE_INVALID', 'Approve a WAV, MP3, Ogg, WebM, or MP4 audio file; runtime decoding must also succeed.');
}
