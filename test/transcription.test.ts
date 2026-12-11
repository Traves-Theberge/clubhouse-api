import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import childProcess, { execFile } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import { chmod, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { createLocalTranscriber, TranscriptionError } from '../src/transcription.js';
import type { PCMInput } from '../src/transcription.js';
import { createRecognizer } from '../src/transcription/protocol.js';
import type { RecognizerOptions } from '../src/transcription/protocol.js';
import { assertTrustedDirectory, assertTrustedPython, commitConfiguration, createProtectedDirectory, fileDigest, installationRoot, loadConfiguration, MODEL_FILES, protectPaths } from '../src/transcription/configuration.js';
import type { ModelFile, TranscriptionConfiguration } from '../src/transcription/configuration.js';
import { setupLocalTranscription } from '../src/transcription/setup.js';
import { acquireLocalLease } from '../src/rate-limit.js';

const PCM = { pcm: new Uint8Array(32_000), sampleRate: 16000, channels: 1 };
const SECRET = 'synthetic-private-token-and-path';
function code(expected: string) {
  return (error: unknown) => {
    assert.ok(error instanceof TranscriptionError);
    assert.equal(error.code, expected);
    assert.equal(error.cause, undefined);
    assert.equal(JSON.stringify(error).includes(SECRET), false);
    assert.equal(error.message.includes(SECRET), false);
    return true;
  };
}
interface WorkerRequest { id: string }
class TestWorker extends EventEmitter {
  stdout = new PassThrough();
  requests: WorkerRequest[] = [];
  stdin = new Writable({ write: (bytes: Buffer, _encoding, done) => {
    const request: unknown = JSON.parse(bytes.toString('utf8'));
    assert.ok(request !== null && typeof request === 'object' && 'id' in request && typeof request.id === 'string');
    this.requests.push({ id: request.id }); done();
  } });
  exitCode: number | null = null;
  killed = false;
  kill(): boolean { this.killed = true; this.exitCode = 1; queueMicrotask(() => this.emit('close', 1)); return true; }
  ready(): boolean { return this.stdout.write('{"type":"ready","version":1}\n'); }
  answer(request: WorkerRequest, overrides: Record<string, unknown> = {}): boolean {
    return this.stdout.write(`${JSON.stringify({ type: 'result', id: request.id,
      language: 'en', segments: [{ startMs: 100, endMs: 600, text: 'A meaningful spoken sentence.' }], ...overrides })}\n`);
  }
}
function transport(t: TestContext, options: RecognizerOptions = {}) {
  const children: TestWorker[] = [];
  const recognizer = createRecognizer({ configuration: { python: 'trusted-only-test-runtime', modelPath: 'trusted-only-test-model' },
    ...options, spawnWorker() {
      const child = new TestWorker();
      children.push(child);
      return child;
    } });
  t.after(() => recognizer.close());
  return { recognizer, children };
}

async function directory(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(homedir(), '.clubhouse-transcription-fixture-'));
  await protectPaths([path]);
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function configured(t: TestContext) {
  const parent = await directory(t);
  const configFile = join(parent, 'transcription.json');
  const root = installationRoot(configFile);
  const runtime = join(root, `runtime-${randomUUID()}`);
  const python = join(runtime, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
  const revision = 'a'.repeat(40);
  const modelPath = join(root, `base-${revision}`);
  await createProtectedDirectory(root);
  await createProtectedDirectory(runtime);
  await createProtectedDirectory(dirname(python));
  await createProtectedDirectory(modelPath);
  await writeFile(python, 'synthetic-runtime-fixture', { mode: 0o700 });
  await writeFile(join(runtime, 'pyvenv.cfg'), 'include-system-site-packages = false\n', { mode: 0o600 });
  const files: ModelFile[] = [];
  for (const name of MODEL_FILES) {
    const path = join(modelPath, name);
    await writeFile(path, `synthetic-model-${name}`, { mode: 0o600 });
    files.push({ name, ...await fileDigest(path, 1024) });
  }
  await protectPaths([python, join(runtime, 'pyvenv.cfg'), ...MODEL_FILES.map((name) => join(modelPath, name))]);
  const record: TranscriptionConfiguration = { version: 1, backend: 'local-whisper', model: 'base', modelRevision: revision,
    python, modelPath, runtimeVersion: '1.2.1', runtimeSha256: (await fileDigest(python, 1024)).sha256, files };
  await commitConfiguration(record, configFile);
  return { parent, configFile, root, runtime, modelPath, record };
}

test('missing or corrupt installation does not prevent backend creation, but cannot masquerade as a transcript', async (t) => {
  const parent = await directory(t);
  const configFile = join(parent, 'transcription.json');
  const missing = await createLocalTranscriber({ configFile });
  assert.equal(missing.state().configured, false);
  await assert.rejects(missing.transcribe(PCM), code('TRANSCRIPTION_NOT_CONFIGURED'));
  await missing.cancel(); await missing.close();
  await writeFile(configFile, `{"private":"${SECRET}",`, { mode: 0o600 });
  await protectPaths([configFile]);
  const invalid = await createLocalTranscriber({ configFile });
  assert.equal(invalid.state().configured, false);
  assert.equal(JSON.stringify(invalid.state()).includes(parent), false);
  assert.equal(JSON.stringify(invalid.state()).includes(SECRET), false);
  await assert.rejects(invalid.transcribe(PCM), code('TRANSCRIPTION_CONFIG_INVALID'));
  await invalid.close();
});

test('PCM format and duration violations never start recognition', async (t) => {
  const { recognizer, children } = transport(t);
  for (const input of [null, { ...PCM, pcm: [] }, { ...PCM, pcm: new Uint8Array(0) },
    { ...PCM, pcm: new Uint8Array(1) }, { ...PCM, pcm: new Uint8Array(160_002) },
    { ...PCM, sampleRate: 48000 }, { ...PCM, channels: 2 }]) {
    // Deliberately violate the typed PCM contract to exercise the foreign-input guard.
    await assert.rejects(recognizer.transcribe(input as PCMInput), code('TRANSCRIPTION_PCM_INVALID'));
  }
  assert.equal(children.length, 0);
});

test('single-flight includes lazy loading and successful persistent recognition admits only a later request', async (t) => {
  const { recognizer, children } = transport(t);
  const first = recognizer.transcribe(PCM);
  assert.equal(recognizer.state().busy, true);
  await assert.rejects(recognizer.transcribe(PCM), code('TRANSCRIPTION_BUSY'));
  const child = children[0]; child.ready();
  await assert.rejects(recognizer.transcribe(PCM), code('TRANSCRIPTION_BUSY'));
  child.answer(child.requests[0]);
  const answer = await first;
  assert.equal(answer.text, 'A meaningful spoken sentence.');
  assert.deepEqual(answer.segments, [{ startMs: 100, endMs: 600, text: 'A meaningful spoken sentence.' }]);
  assert.equal(recognizer.state().busy, false);
  const later = recognizer.transcribe({ ...PCM, pcm: new Uint8Array(160_000) });
  child.answer(child.requests[1], { segments: [{ startMs: 4500, endMs: 5000, text: 'At the duration boundary.' }] });
  assert.equal((await later).segments[0].endMs, 5000);
  assert.equal(children.length, 1);
});

test('cancel rejects promptly and discarded worker output cannot satisfy a new recognition', async (t) => {
  const { recognizer, children } = transport(t);
  const first = recognizer.transcribe(PCM);
  const rejected = assert.rejects(first, code('TRANSCRIPTION_CANCELLED'));
  const old = children[0]; old.ready();
  const oldRequest = old.requests[0];
  await recognizer.cancel(); await rejected;
  assert.equal(old.killed, true);
  const next = recognizer.transcribe(PCM);
  const replacement = children[1]; replacement.ready();
  old.answer(oldRequest, { segments: [{ startMs: 0, endMs: 800, text: 'Discarded private stale result.' }] });
  assert.equal(recognizer.state().busy, true);
  replacement.answer(replacement.requests[0], { segments: [{ startMs: 20, endMs: 900, text: 'Only the replacement chunk.' }] });
  assert.equal((await next).text, 'Only the replacement chunk.');
});

test('cancellation during model loading cannot resurrect work when the discarded worker becomes ready', async (t) => {
  const { recognizer, children } = transport(t);
  const loading = recognizer.transcribe(PCM);
  const rejected = assert.rejects(loading, code('TRANSCRIPTION_CANCELLED'));
  const old = children[0];
  await recognizer.cancel(); await rejected;
  const replacementWork = recognizer.transcribe(PCM);
  old.ready();
  assert.equal(old.requests.length, 0);
  const replacement = children[1]; replacement.ready();
  replacement.answer(replacement.requests[0], { segments: [{ startMs: 40, endMs: 700, text: 'Recognized after cancelled loading.' }] });
  assert.equal((await replacementWork).text, 'Recognized after cancelled loading.');
});

test('timeout bounds model loading and recognition without treating missing output as silence', async (t) => {
  for (const phase of ['loading', 'recognizing']) await t.test(phase, async (subtest) => {
    const { recognizer, children } = transport(subtest, { timeoutMs: 20 });
    const recognition = recognizer.transcribe(PCM);
    const rejected = assert.rejects(recognition, code('TRANSCRIPTION_TIMEOUT'));
    if (phase === 'recognizing') children[0].ready();
    await rejected;
    assert.equal(children[0].killed, true);
    assert.equal(recognizer.state().busy, false);
  });
});

test('stale request IDs on a reused worker fail the current chunk instead of crossing transcript boundaries', async (t) => {
  const { recognizer, children } = transport(t);
  const first = recognizer.transcribe(PCM);
  const child = children[0]; child.ready(); child.answer(child.requests[0]); await first;
  const second = recognizer.transcribe(PCM);
  const rejected = assert.rejects(second, code('TRANSCRIPTION_RESULT_INVALID'));
  child.answer(child.requests[0]);
  await rejected;
  assert.equal(child.killed, true);
});

test('worker exceptions, invalid startup and output overflow expose only fixed failure information', async (t) => {
  for (const scenario of ['exception', 'startup', 'overflow', 'invalid-utf8', 'explicit-error']) {
    await t.test(scenario, async (subtest) => {
      const { recognizer, children } = transport(subtest);
      const recognition = recognizer.transcribe(PCM);
      const child = children[0];
      const expected = ['exception', 'startup', 'explicit-error'].includes(scenario) ? 'TRANSCRIPTION_WORKER_FAILED' : 'TRANSCRIPTION_RESULT_INVALID';
      const rejected = assert.rejects(recognition, code(expected));
      if (scenario === 'exception') child.emit('error', new Error(SECRET));
      else if (scenario === 'startup') child.stdout.write(`${JSON.stringify({ type: 'error', message: SECRET })}\n`);
      else {
        child.ready();
        if (scenario === 'overflow') child.stdout.write(Buffer.alloc(65_537, 65));
        else if (scenario === 'invalid-utf8') child.stdout.write(Buffer.from([0xff, 10]));
        else child.stdout.write(`${JSON.stringify({ type: 'error', id: child.requests[0].id })}\n`);
      }
      await rejected;
      assert.equal(child.killed, true);
    });
  }
});

test('segment validation rejects unbounded, unordered and malformed transcripts', async (t) => {
  const failures = [
    { language: 'private-provider-language-name' },
    { segments: [{ startMs: -1, endMs: 500, text: 'Outside the chunk.' }] },
    { segments: [{ startMs: 0, endMs: 1001, text: 'Beyond the chunk.' }] },
    { segments: [{ startMs: 600, endMs: 400, text: 'Reversed.' }] },
    { segments: [{ startMs: 0, endMs: 500, text: 'First.' }, { startMs: 400, endMs: 800, text: 'Overlapping.' }] },
    { segments: [{ startMs: 0, endMs: null, text: 'Not a time.' }] },
    { segments: [{ startMs: 0, endMs: 100, text: 'x'.repeat(2049) }] },
    { segments: Array.from({ length: 129 }, () => ({ startMs: 0, endMs: 0, text: 'word' })) },
    { segments: Array.from({ length: 5 }, () => ({ startMs: 0, endMs: 0, text: 'x'.repeat(2000) })) },
    { segments: [{ startMs: 0, endMs: 900, text: 'Speech.', speaker: SECRET }] },
  ];
  for (const [index, overrides] of failures.entries()) await t.test(`boundary ${index}`, async (subtest) => {
    const { recognizer, children } = transport(subtest);
    const recognition = recognizer.transcribe(PCM);
    const rejected = assert.rejects(recognition, code('TRANSCRIPTION_RESULT_INVALID'));
    const child = children[0]; child.ready(); child.answer(child.requests[0], overrides);
    await rejected;
  });
});

test('VAD silence remains distinct from worker failure and control characters do not escape into transcript text', async (t) => {
  const { recognizer, children } = transport(t);
  const speech = recognizer.transcribe(PCM);
  const child = children[0]; child.ready();
  child.answer(child.requests[0], { segments: [{ startMs: 0, endMs: 750, text: '\u001bSpoken\u0000 words.\u007f ' }] });
  assert.equal((await speech).text, 'Spoken words.');
  const silence = recognizer.transcribe(PCM);
  child.answer(child.requests[1], { language: null, segments: [] });
  assert.deepEqual(await silence, { backend: 'local-whisper', model: 'base', language: null, text: '', segments: [] });
});

test('close rejects in-flight work, stays terminal, and unused cancellation is safe', async (t) => {
  const { recognizer } = transport(t);
  await recognizer.cancel();
  const recognition = recognizer.transcribe(PCM);
  const rejected = assert.rejects(recognition, code('TRANSCRIPTION_CLOSED'));
  await recognizer.close(); await rejected;
  await assert.rejects(recognizer.transcribe(PCM), code('TRANSCRIPTION_CLOSED'));
  await recognizer.close(); await recognizer.cancel();
});

test('model and runtime integrity changes disable the installation without exposing paths', async (t) => {
  for (const altered of ['model', 'runtime', 'extra-model-file', 'system-site-packages']) await t.test(altered, async (subtest) => {
    const fixture = await configured(subtest);
    await loadConfiguration(fixture.configFile);
    if (altered === 'model') await writeFile(join(fixture.modelPath, 'model.bin'), 'altered-private-model');
    else if (altered === 'runtime') await writeFile(fixture.record.python, 'altered-private-runtime');
    else if (altered === 'extra-model-file') await writeFile(join(fixture.modelPath, 'preprocessor_config.json'), '{}');
    else await writeFile(join(fixture.runtime, 'pyvenv.cfg'), 'include-system-site-packages = true\n');
    const backend = await createLocalTranscriber({ configFile: fixture.configFile });
    assert.equal(backend.state().configured, false);
    await assert.rejects(backend.transcribe(PCM), code('TRANSCRIPTION_CONFIG_INVALID'));
    await backend.close();
  });
});

test('oversized metadata, unexpected fields and external executable paths fail closed', async (t) => {
  for (const altered of ['oversized', 'unknown-field', 'external-runtime']) await t.test(altered, async (subtest) => {
    const fixture = await configured(subtest);
    const record: TranscriptionConfiguration & { private?: string } = { ...fixture.record };
    if (altered === 'unknown-field') record.private = SECRET;
    if (altered === 'external-runtime') record.python = join(fixture.parent, `${SECRET}.exe`);
    await writeFile(fixture.configFile, altered === 'oversized' ? ' '.repeat(16_385) : JSON.stringify(record));
    await assert.rejects(loadConfiguration(fixture.configFile), code('TRANSCRIPTION_CONFIG_INVALID'));
  });
});

test('a model-directory symlink or junction cannot redirect recognition outside the protected model', async (t) => {
  const fixture = await configured(t);
  const displaced = join(fixture.root, 'displaced-model');
  await rename(fixture.modelPath, displaced);
  await symlink(displaced, fixture.modelPath, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(loadConfiguration(fixture.configFile), code('TRANSCRIPTION_CONFIG_INVALID'));
});

test('group-readable installation metadata is refused on POSIX', { skip: process.platform === 'win32' }, async (t) => {
  const fixture = await configured(t);
  await chmod(fixture.configFile, 0o644);
  await assert.rejects(loadConfiguration(fixture.configFile), code('TRANSCRIPTION_CONFIG_INVALID'));
});

test('a concurrent setup lease prevents installation and preserves existing metadata', async (t) => {
  const fixture = await configured(t);
  const before = await readFile(fixture.configFile, 'utf8');
  const owned = await acquireLocalLease({ lockDir: join(fixture.root, 'setup.lock') });
  assert.ok(owned.ok);
  try {
    await assert.rejects(setupLocalTranscription({ configFile: fixture.configFile }), code('TRANSCRIPTION_SETUP_BUSY'));
    assert.equal(await readFile(fixture.configFile, 'utf8'), before);
  } finally { assert.equal((await owned.lease.release()).ok, true); }
});

async function parentAccess(path: string, writable: boolean): Promise<void> {
  if (process.platform !== 'win32') return chmod(path, writable ? 0o777 : 0o755);
  const script = Buffer.from(`
    $ErrorActionPreference='Stop'
    $request=[Console]::In.ReadToEnd() | ConvertFrom-Json
    $tool=Join-Path $env:SystemRoot 'System32\\icacls.exe'
    $rights=if($request.writable){'M'}else{'RX'}
    & $tool $request.path '/grant:r' ('*S-1-5-32-545:'+$rights) | Out-Null
    if($LASTEXITCODE -ne 0){exit 1}
    [Console]::Out.Write('ok')
  `, 'utf16le').toString('base64');
  await new Promise<void>((resolve, reject) => {
    const child = execFile('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', script], { windowsHide: true, timeout: 15000, maxBuffer: 4096 },
      (error, stdout) => error ? reject(error) : stdout === 'ok' ? resolve() : reject(new Error('Fixture ACL was not updated.')));
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify({ path, writable }));
  });
}

test('read-only shared service directories allow private recognition, but other-writable parents disable it', async (t) => {
  const f = await configured(t);
  await parentAccess(f.parent, false);
  const readable = await createLocalTranscriber({ configFile: f.configFile });
  assert.equal(readable.state().configured, true);
  await readable.close();
  await parentAccess(f.parent, true);
  const unsafe = await createLocalTranscriber({ configFile: f.configFile });
  assert.equal(unsafe.state().configured, false);
  await assert.rejects(unsafe.transcribe(PCM), code('TRANSCRIPTION_CONFIG_INVALID'));
  await unsafe.close();
});

test('setup reports a failed Python prerequisite without exposing its path or replacing existing metadata', async (t) => {
  const f = await configured(t);
  const before = await readFile(f.configFile, 'utf8');
  await assert.rejects(setupLocalTranscription({ configFile: f.configFile, python: join(f.parent, `${SECRET}.exe`) }), (error: unknown) => {
    assert.ok(error instanceof TranscriptionError);
    assert.equal(error.code, 'TRANSCRIPTION_SETUP_FAILED');
    assert.equal(error.phase, 'python-prerequisite');
    assert.equal(error.filesystemCode, 'ENOENT');
    assert.equal(JSON.stringify(error).includes(SECRET), false);
    return true;
  });
  assert.equal(await readFile(f.configFile, 'utf8'), before);
});

test('unconfirmed worker termination blocks replacement until late close proves exit', async () => {
  for (const outcome of ['false', 'throw', 'nonclosing']) {
    const children: TestWorker[] = [];
    const recognizer = createRecognizer({ configuration: { python: 'fixture', modelPath: 'fixture' }, spawnWorker() {
      const child = new TestWorker();
      child.kill = () => { if (outcome === 'throw') throw new Error(SECRET); return outcome !== 'false'; };
      children.push(child);
      return child;
    } });
    try {
      const first = recognizer.transcribe(PCM);
      const cancelled = assert.rejects(first, code('TRANSCRIPTION_CANCELLED'));
      await assert.rejects(recognizer.cancel(), code('TRANSCRIPTION_STOP_FAILED'));
      await cancelled;
      await assert.rejects(recognizer.transcribe(PCM), code('TRANSCRIPTION_STOP_FAILED'));
      assert.equal(children.length, 1);
      children[0].exitCode = 1; children[0].emit('close', 1);
      const next = recognizer.transcribe(PCM);
      children[1].ready(); children[1].answer(children[1].requests[0]);
      assert.equal((await next).text, 'A meaningful spoken sentence.');
    } finally {
      for (const child of children) { child.exitCode = 1; child.emit('close', 1); }
      await recognizer.close();
    }
  }
});

test('protected children do not conceal an other-writable replacement ancestor', async (t) => {
  const parent = await directory(t);
  const shared = join(parent, 'shared');
  const privateDirectory = join(shared, 'private');
  await createProtectedDirectory(shared);
  await createProtectedDirectory(privateDirectory);
  const python = join(privateDirectory, process.platform === 'win32' ? 'python.exe' : 'python');
  await writeFile(python, 'synthetic-no-execution', { mode: 0o700 });
  await protectPaths([python]);
  await parentAccess(shared, true);
  await assert.rejects(assertTrustedDirectory(privateDirectory), code('TRANSCRIPTION_CONFIG_INVALID'));
  await assert.rejects(assertTrustedPython(python), code('TRANSCRIPTION_CONFIG_INVALID'));
});

test('unsafe discovered executables are refused before any interpreter or launcher execution', async (t) => {
  const parent = await directory(t);
  const unsafe = join(parent, 'unsafe');
  await createProtectedDirectory(unsafe);
  for (const name of ['py', 'python', 'python3']) {
    await writeFile(join(unsafe, process.platform === 'win32' ? `${name}.exe` : name), 'synthetic-never-executed', { mode: 0o700 });
  }
  await parentAccess(unsafe, true);
  const previousPath = process.env.PATH;
  let executed = 0;
  const spawn = t.mock.method(childProcess, 'spawn', () => { executed++; throw new Error(SECRET); });
  syncBuiltinESMExports();
  process.env.PATH = unsafe;
  try {
    await assert.rejects(setupLocalTranscription({ configFile: join(parent, 'transcription.json') }), code('TRANSCRIPTION_SETUP_INVALID'));
    assert.equal(executed, 0);
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    spawn.mock.restore(); syncBuiltinESMExports();
  }
});

test('close reports unconfirmed termination and remains terminal after a late child exit', async () => {
  const child = new TestWorker(); child.kill = () => false;
  const recognizer = createRecognizer({ configuration: { python: 'fixture', modelPath: 'fixture' }, spawnWorker: () => child });
  try {
    const first = recognizer.transcribe(PCM);
    const closed = assert.rejects(first, code('TRANSCRIPTION_CLOSED'));
    await assert.rejects(recognizer.close(), code('TRANSCRIPTION_STOP_FAILED'));
    await closed;
    assert.equal(recognizer.state().stopping, true);
    assert.equal(recognizer.state().errorCode, 'TRANSCRIPTION_STOP_FAILED');
    await assert.rejects(recognizer.transcribe(PCM), code('TRANSCRIPTION_CLOSED'));
    child.exitCode = 1; child.emit('close', 1);
    await recognizer.close();
    assert.equal(recognizer.state().stopping, undefined);
    await assert.rejects(recognizer.transcribe(PCM), code('TRANSCRIPTION_CLOSED'));
  } finally { child.exitCode = 1; child.emit('close', 1); await recognizer.close(); }
});

test('supplementary Unicode respects host UTF-16 segment limits', async (t) => {
  const { recognizer, children } = transport(t);
  const first = recognizer.transcribe(PCM);
  const child = children[0]; child.ready();
  const text = '\u{20000}'.repeat(1024);
  child.answer(child.requests[0], { segments: [{ startMs: 0, endMs: 500, text }] });
  assert.equal((await first).text, text);
  const second = recognizer.transcribe(PCM);
  const rejected = assert.rejects(second, code('TRANSCRIPTION_RESULT_INVALID'));
  child.answer(child.requests[1], { segments: [{ startMs: 0, endMs: 500, text: `${text}\u{20000}` }] });
  await rejected;
});

test('trusted-owned sticky ancestors protect private children on POSIX', { skip: process.platform === 'win32' }, async (t) => {
  const parent = await directory(t);
  const shared = join(parent, 'shared');
  const privateDirectory = join(shared, 'private');
  await createProtectedDirectory(shared); await createProtectedDirectory(privateDirectory);
  const python = join(privateDirectory, 'python');
  await writeFile(python, 'synthetic-no-execution', { mode: 0o700 });
  await chmod(shared, 0o1777);
  await assertTrustedDirectory(privateDirectory);
  await assertTrustedPython(python);
  await chmod(shared, 0o777);
  await assert.rejects(assertTrustedPython(python), code('TRANSCRIPTION_CONFIG_INVALID'));
});

test('Windows ancestor sibling creation and inherit-only grants do not imply replacement authority', { skip: process.platform !== 'win32' }, async (t) => {
  const parent = await directory(t);
  const shared = join(parent, 'shared');
  const privateDirectory = join(shared, 'private');
  await createProtectedDirectory(shared); await createProtectedDirectory(privateDirectory);
  for (const rights of ['(WD,AD)', '(OI)(CI)(IO)M']) {
    await new Promise<void>((resolve, reject) => execFile('C:\\Windows\\System32\\icacls.exe',
      [shared, '/grant:r', `*S-1-5-32-545:${rights}`], { windowsHide: true, timeout: 15000, maxBuffer: 4096 },
      (error) => error ? reject(error) : resolve()));
    await assertTrustedDirectory(privateDirectory);
  }
});

test('trusted Windows launcher inventories never execute an untrusted reported interpreter', { skip: process.platform !== 'win32' }, async (t) => {
  const parent = await directory(t);
  const launcher = join(parent, 'py.exe'), unsafe = join(parent, 'unsafe');
  await writeFile(launcher, 'synthetic-launcher'); await protectPaths([launcher]);
  await createProtectedDirectory(unsafe);
  const python = join(unsafe, 'python.exe');
  await writeFile(python, 'synthetic-interpreter'); await protectPaths([python]);
  await parentAccess(unsafe, true);
  const previousPath = process.env.PATH;
  let interpreterExecutions = 0, inventories = 0;
  const spawn = t.mock.method(childProcess, 'spawn', (program: string, args?: readonly string[]) => {
    if (program !== launcher || !Array.isArray(args) || args.length !== 1 || args[0] !== '-0p') {
      interpreterExecutions++; throw new Error(SECRET);
    }
    inventories++;
    const child = new childProcess.ChildProcess();
    const stdout = new PassThrough(); child.stdout = stdout;
    queueMicrotask(() => { stdout.end(` -V:3.12 * ${python}\r\n`); child.emit('close', 0); });
    return child;
  });
  syncBuiltinESMExports(); process.env.PATH = parent;
  try {
    await assert.rejects(setupLocalTranscription({ configFile: join(parent, 'transcription.json') }), code('TRANSCRIPTION_SETUP_INVALID'));
    assert.equal(inventories, 1);
    assert.equal(interpreterExecutions, 0);
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    spawn.mock.restore(); syncBuiltinESMExports();
  }
});
