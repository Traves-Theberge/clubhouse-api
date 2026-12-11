import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

export type AudioMimeType = 'audio/wav' | 'audio/mpeg' | 'audio/ogg' | 'audio/webm' | 'audio/mp4';
export type AudioPermission = 'receive' | 'microphone' | 'agent' | `file:${string}` | null;
export interface ApprovedAudioFile { id: string; path: string; mimeType: AudioMimeType; sha256: string }
export const ROOM_VISIBILITIES = ['dm', 'house', 'friend', 'friend_of_friend', 'public', 'social', 'closed', 'club'] as const;
export type RoomVisibility = (typeof ROOM_VISIBILITIES)[number];
export interface AudioGrant {
  channel: string; expiresAt: number;
  /**
   * True for a grant to a private (`dm`) room, which is what a grant is unless
   * the operator named a broader visibility. `visibility` is that name: the
   * room must report exactly it when joined, so approving a community room
   * never admits a public one. Absent means `dm`.
   */
  privateOnly: boolean; visibility?: RoomVisibility;
  receive: boolean; microphone: boolean;
  agentAudio?: boolean; fileIds: string[];
}
export const grantVisibility = (grant: Pick<AudioGrant, 'visibility'>): RoomVisibility => grant.visibility ?? 'dm';
export interface AudioPolicy { version: 1; grants: AudioGrant[]; files: ApprovedAudioFile[] }
export interface AudioPolicyOptions { policyFile?: string; now?: () => number }

export const AUDIO_POLICY_FILE = join(homedir(), '.clubhouse-ai', 'audio-policy.json');
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
export const MAX_GRANT_MS = 60 * 60 * 1000;
const CHANNEL = /^[A-Za-z0-9_-]{1,128}$/;
const FILE_ID = /^[a-z0-9-]{1,64}$/;
const MIME_TYPES: Record<string, true> = { 'audio/wav': true, 'audio/mpeg': true, 'audio/ogg': true, 'audio/webm': true, 'audio/mp4': true };
export class AudioPolicyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}
function invalid(): never { throw new AudioPolicyError('AUDIO_POLICY_INVALID', 'Repair the local operator audio policy; audio access is disabled.'); }
function closed(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
}
export async function loadAudioPolicy({ policyFile = AUDIO_POLICY_FILE, now = Date.now }: AudioPolicyOptions = {}): Promise<AudioPolicy> {
  let text: string;
  try {
    const metadata = await lstat(policyFile);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 65536 || (process.platform !== 'win32' && (metadata.mode & 0o077))) invalid();
    text = await readFile(policyFile, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { version: 1, grants: [], files: [] };
    invalid();
  }
  let policy: unknown;
  try { policy = JSON.parse(text); } catch { invalid(); }
  if (!closed(policy, ['version', 'grants', 'files']) || policy.version !== 1 || !Array.isArray(policy.grants) || !Array.isArray(policy.files) || policy.grants.length > 32 || policy.files.length > 32) invalid();
  const ids = new Set<string>();
  const files: ApprovedAudioFile[] = [];
  for (const file of policy.files as unknown[]) {
    if (!closed(file, ['id', 'path', 'mimeType', 'sha256']) || typeof file.id !== 'string' || !FILE_ID.test(file.id) || ids.has(file.id) || typeof file.path !== 'string' || !isAbsolute(file.path) || typeof file.mimeType !== 'string' || MIME_TYPES[file.mimeType] !== true || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) invalid();
    ids.add(file.id);
    files.push({ id: file.id, path: file.path, mimeType: file.mimeType as AudioMimeType, sha256: file.sha256 });
  }
  const channels = new Set<string>();
  const grants: AudioGrant[] = [];
  for (const grant of policy.grants as unknown[]) {
    if (!closed(grant, ['channel', 'expiresAt', 'privateOnly', 'visibility', 'receive', 'microphone', 'agentAudio', 'fileIds']) || (grant.visibility !== undefined && !(ROOM_VISIBILITIES as readonly unknown[]).includes(grant.visibility)) || grant.privateOnly !== ((grant.visibility ?? 'dm') === 'dm') || typeof grant.channel !== 'string' || !CHANNEL.test(grant.channel) || channels.has(grant.channel) || typeof grant.expiresAt !== 'number' || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= 0 || grant.expiresAt > now() + MAX_GRANT_MS || typeof grant.receive !== 'boolean' || typeof grant.microphone !== 'boolean' || (grant.agentAudio !== undefined && typeof grant.agentAudio !== 'boolean') || !Array.isArray(grant.fileIds) || new Set(grant.fileIds).size !== grant.fileIds.length || !grant.fileIds.every((id: unknown): id is string => typeof id === 'string' && ids.has(id))) invalid();
    channels.add(grant.channel);
    grants.push({ channel: grant.channel, expiresAt: grant.expiresAt, privateOnly: grant.privateOnly as boolean, ...(grant.visibility !== undefined && grant.visibility !== 'dm' ? { visibility: grant.visibility as RoomVisibility } : {}), receive: grant.receive, microphone: grant.microphone, agentAudio: grant.agentAudio ?? false, fileIds: grant.fileIds });
  }
  return { version: 1, files, grants };
}
export function requireAudioGrant(policy: AudioPolicy, channel: string | null, permission: AudioPermission, now: () => number = Date.now): AudioGrant {
  const grant = policy.grants.find((entry) => entry.channel === channel && entry.expiresAt > now());
  if (!grant) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'The operator must authorize this room locally before audio access.');
  if (permission === 'receive' && !grant.receive) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'Receiving audio is not authorized for this room.');
  if (permission === 'microphone' && !grant.microphone) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'Microphone publishing is not authorized for this room.');
  if (permission === 'agent' && grant.agentAudio !== true) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'Agent-generated audio publishing is not authorized for this room.');
  if (permission?.startsWith('file:') && !grant.fileIds.includes(permission.slice(5))) throw new AudioPolicyError('AUDIO_NOT_AUTHORIZED', 'This audio file is not authorized for this room.');
  return grant;
}
export async function saveAudioPolicy(policy: unknown, policyFile = AUDIO_POLICY_FILE): Promise<void> {
  await mkdir(dirname(policyFile), { recursive: true, mode: 0o700 });
  const temporary = `${policyFile}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, policyFile);
  } finally { await rm(temporary, { force: true }); }
}
export async function readApprovedAudio(file: ApprovedAudioFile): Promise<Buffer> {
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
export function detectAudioMime(bytes: Buffer): AudioMimeType {
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WAVE') return 'audio/wav';
  if (bytes.subarray(0, 3).toString() === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (bytes.subarray(0, 4).toString() === 'OggS') return 'audio/ogg';
  if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'audio/webm';
  if (bytes.subarray(4, 8).toString() === 'ftyp') return 'audio/mp4';
  throw new AudioPolicyError('AUDIO_FILE_INVALID', 'Approve a WAV, MP3, Ogg, WebM, or MP4 audio file; runtime decoding must also succeed.');
}
