import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TranscriptionError } from './errors.js';
import { isJsonObject } from '../api-types.js';
import type { TranscriptionErrorCode } from './errors.js';
import type { TranscriptionConfiguration } from './configuration.js';
import type { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';

export interface PCMInput { pcm: Uint8Array; sampleRate: number; channels: number }
export interface TranscriptionSegment { startMs: number; endMs: number; text: string }
export interface TranscriptionResult {
  backend: 'local-whisper'; model: 'base'; language: string | null; text: string; segments: TranscriptionSegment[];
}
export interface TranscriptionState {
  configured: boolean; backend: 'local-whisper'; model: 'base' | null; busy: boolean; stopping?: boolean; errorCode?: TranscriptionErrorCode;
}
export interface LocalTranscriber {
  state(): TranscriptionState;
  transcribe(input: PCMInput): Promise<TranscriptionResult>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}
export type WorkerConfiguration = Pick<TranscriptionConfiguration, 'python' | 'modelPath'>;
export interface WorkerChild extends EventEmitter {
  stdout: Readable; stdin: Writable; exitCode?: number | null;
  kill(signal?: NodeJS.Signals): boolean;
}
export interface RecognizerOptions {
  configuration?: WorkerConfiguration | null;
  configurationError?: TranscriptionError | null;
  spawnWorker?: (configuration: WorkerConfiguration) => WorkerChild;
  timeoutMs?: number;
}
interface Worker {
  child: WorkerChild; ready: boolean; stopping: boolean; buffer: Buffer; outputBytes: number;
  stopPromise?: Promise<void>; stopFailed?: boolean;
}
interface Pending {
  id: string; pcm: string | null; durationMs: number; sent: boolean; timer: NodeJS.Timeout;
  resolve: (value: TranscriptionResult) => void; reject: (error: TranscriptionError) => void;
}
function unknownArray(value: unknown): value is unknown[] { return Array.isArray(value); }

const WORKER = fileURLToPath(new URL('./worker.py', import.meta.url));
const TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_TEXT = 8192;
const MAX_SEGMENTS = 128;

export function offlineEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1',
    DO_NOT_TRACK: '1', HF_HUB_DISABLE_PROGRESS_BARS: '1', TOKENIZERS_PARALLELISM: 'false', PYTHONUTF8: '1' };
  for (const key of Object.keys(environment)) {
    if (/^(?:HF_TOKEN|HUGGING_FACE_HUB_TOKEN|PYTHONPATH|PYTHONHOME|LD_PRELOAD|DYLD_INSERT_LIBRARIES)$/i.test(key)) delete environment[key];
  }
  return environment;
}
function startWorker(configuration: WorkerConfiguration): WorkerChild {
  return spawn(configuration.python, ['-I', '-u', WORKER, configuration.modelPath], {
    env: offlineEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
}
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function invalidResult(): never { throw new TranscriptionError('TRANSCRIPTION_RESULT_INVALID'); }
function text(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum) invalidResult();
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '').trim();
}
function result(message: unknown, durationMs: number): TranscriptionResult {
  if (!exact(message, ['type', 'id', 'language', 'segments']) || message.type !== 'result'
    || (message.language !== null && (typeof message.language !== 'string' || !/^[a-z]{2,3}$/.test(message.language)))
    || !unknownArray(message.segments) || message.segments.length > MAX_SEGMENTS) invalidResult();
  const segments: TranscriptionSegment[] = [];
  let previousEnd = 0, total = 0;
  for (const segment of message.segments) {
    if (!exact(segment, ['startMs', 'endMs', 'text']) || typeof segment.startMs !== 'number' || typeof segment.endMs !== 'number'
      || !Number.isFinite(segment.startMs) || !Number.isFinite(segment.endMs)
      || segment.startMs < previousEnd || segment.endMs < segment.startMs || segment.endMs > durationMs) invalidResult();
    const clean = text(segment.text, 2048);
    previousEnd = segment.endMs;
    if (!clean) continue;
    total += clean.length + (segments.length ? 1 : 0);
    if (total > MAX_TEXT) invalidResult();
    segments.push({ startMs: segment.startMs, endMs: segment.endMs, text: clean });
  }
  return { backend: 'local-whisper', model: 'base', language: message.language,
    text: segments.map((segment) => segment.text).join(' '), segments };
}

// Transport and deadline injection are trusted host/test options, never received media input.
export function createRecognizer({ configuration = null, configurationError = null, spawnWorker = startWorker, timeoutMs = TIMEOUT_MS }: RecognizerOptions = {}): LocalTranscriber {
  let current: Worker | null = null, pending: Pending | null = null, closed = false;
  const state = (): TranscriptionState => ({ configured: !!configuration, backend: 'local-whisper', model: configuration ? 'base' : null,
    busy: !!pending, ...(current?.stopping ? { stopping: true } : {}),
    ...(configurationError ? { errorCode: configurationError.code } : current?.stopFailed ? { errorCode: 'TRANSCRIPTION_STOP_FAILED' as const } : {}) });
  function settle(error: TranscriptionError | null, value?: TranscriptionResult): void {
    const operation = pending;
    if (!operation) return;
    pending = null;
    clearTimeout(operation.timer);
    if (error) operation.reject(error); else if (value) operation.resolve(value);
  }
  function stop(error: TranscriptionError): Promise<void> {
    const worker = current;
    settle(error);
    if (!worker) return Promise.resolve();
    if (worker.stopPromise) return worker.stopPromise;
    worker.stopping = true;
    worker.stopPromise = new Promise<void>((resolveStop, rejectStop) => {
      let settled = false;
      const unconfirmed = () => {
        if (settled) return;
        settled = true; clearTimeout(timer); worker.stopFailed = true;
        rejectStop(new TranscriptionError('TRANSCRIPTION_STOP_FAILED'));
      };
      const timer = setTimeout(unconfirmed, 2000);
      worker.child.once('close', () => { settled = true; clearTimeout(timer); resolveStop(); });
      try {
        worker.child.stdin.destroy();
        // A false return can mean exit is already underway; only close confirms
        // that termination completed. Keep ownership while waiting for it.
        worker.child.kill('SIGKILL');
      } catch { unconfirmed(); }
    });
    return worker.stopPromise;
  }
  function fail(code: TranscriptionErrorCode): void { void stop(new TranscriptionError(code)).catch(() => {}); }
  function send(worker: Worker): void {
    if (!pending || worker !== current || !worker.ready || pending.sent) return;
    pending.sent = true;
    const request = JSON.stringify({ type: 'transcribe', id: pending.id, pcm: pending.pcm,
      sampleRate: 16000, channels: 1 });
    pending.pcm = null;
    worker.child.stdin.write(`${request}\n`, (error) => { if (error && current === worker) fail('TRANSCRIPTION_WORKER_FAILED'); });
  }
  function receive(worker: Worker, bytes: Uint8Array): void {
    if (worker !== current || worker.stopping) return;
    worker.outputBytes += bytes.length;
    if (worker.outputBytes > MAX_OUTPUT_BYTES) { fail('TRANSCRIPTION_RESULT_INVALID'); return; }
    worker.buffer = Buffer.concat([worker.buffer, bytes]);
    for (let newline; (newline = worker.buffer.indexOf(10)) !== -1;) {
      const line = worker.buffer.subarray(0, newline);
      worker.buffer = worker.buffer.subarray(newline + 1);
      let message: unknown;
      try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)); } catch { fail('TRANSCRIPTION_RESULT_INVALID'); return; }
      if (!worker.ready) {
        if (!exact(message, ['type', 'version']) || message.type !== 'ready' || message.version !== 1) {
          fail('TRANSCRIPTION_WORKER_FAILED'); return;
        }
        worker.ready = true; worker.outputBytes = worker.buffer.length; send(worker); continue;
      }
      if (!pending || !pending.sent || !isJsonObject(message) || message.id !== pending.id) { fail('TRANSCRIPTION_RESULT_INVALID'); return; }
      if (exact(message, ['type', 'id']) && message.type === 'error') { fail('TRANSCRIPTION_WORKER_FAILED'); return; }
      try {
        const recognized = result(message, pending.durationMs);
        // Additional lines from this operation cannot become the next operation's transcript.
        if (worker.buffer.length) invalidResult();
        worker.outputBytes = 0;
        settle(null, recognized);
      } catch { fail('TRANSCRIPTION_RESULT_INVALID'); return; }
    }
  }
  function ensureWorker(): Worker {
    if (current) return current;
    if (!configuration) throw new TranscriptionError('TRANSCRIPTION_NOT_CONFIGURED');
    const child = spawnWorker(configuration);
    const worker: Worker = { child, ready: false, stopping: false, buffer: Buffer.alloc(0), outputBytes: 0 };
    current = worker;
    child.stdout.on('data', (bytes: unknown) => {
      if (!(bytes instanceof Uint8Array)) { fail('TRANSCRIPTION_RESULT_INVALID'); return; }
      receive(worker, bytes);
    });
    child.stdout.on('error', () => { if (current === worker) fail('TRANSCRIPTION_WORKER_FAILED'); });
    child.stdin.on('error', () => { if (current === worker) fail('TRANSCRIPTION_WORKER_FAILED'); });
    child.on('error', () => { if (current === worker) fail('TRANSCRIPTION_WORKER_FAILED'); });
    child.on('close', () => { if (current === worker) { current = null; settle(new TranscriptionError('TRANSCRIPTION_WORKER_FAILED')); } });
    return worker;
  }
  async function transcribe(input: PCMInput): Promise<TranscriptionResult> {
    if (closed) throw new TranscriptionError('TRANSCRIPTION_CLOSED');
    if (!input || !(input.pcm instanceof Uint8Array) || input.sampleRate !== 16000 || input.channels !== 1
      || input.pcm.byteLength === 0 || input.pcm.byteLength > 160_000 || input.pcm.byteLength % 2 !== 0) {
      throw new TranscriptionError('TRANSCRIPTION_PCM_INVALID');
    }
    if (configurationError) throw configurationError;
    if (!configuration) throw new TranscriptionError('TRANSCRIPTION_NOT_CONFIGURED');
    if (current?.stopping) throw new TranscriptionError('TRANSCRIPTION_STOP_FAILED');
    if (pending) throw new TranscriptionError('TRANSCRIPTION_BUSY');
    return new Promise<TranscriptionResult>((resolvePromise, reject) => {
      pending = { id: randomUUID(), pcm: Buffer.from(input.pcm.buffer, input.pcm.byteOffset, input.pcm.byteLength).toString('base64'),
        durationMs: input.pcm.byteLength / 32, sent: false, resolve: resolvePromise, reject,
        timer: setTimeout(() => fail('TRANSCRIPTION_TIMEOUT'), timeoutMs) };
      try { send(ensureWorker()); } catch { fail('TRANSCRIPTION_WORKER_FAILED'); }
    });
  }
  async function cancel() { await stop(new TranscriptionError('TRANSCRIPTION_CANCELLED')); }
  async function close() { closed = true; await stop(new TranscriptionError('TRANSCRIPTION_CLOSED')); }
  return { state, transcribe, cancel, close };
}
