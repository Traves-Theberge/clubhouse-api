import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireLocalLease } from '../rate-limit.js';
import type { LocalLease } from '../rate-limit.js';
import { TranscriptionError } from './errors.js';
import type { TranscriptionErrorCode } from './errors.js';
import { actionableError } from '../errors.js';
import { absoluteLocalPath, assertNoSymlinks, assertProtected, assertTrustedDirectory, assertTrustedPython, commitConfiguration,
  createProtectedDirectory, fileDigest, installationRoot, MODEL_FILES, TRANSCRIPTION_CONFIG_FILE, WHISPER_VERSION } from './configuration.js';
import type { ModelFile, TranscriptionConfiguration } from './configuration.js';
import { offlineEnvironment } from './protocol.js';

interface RunOptions { timeoutMs: number; capture?: boolean; environment?: NodeJS.ProcessEnv }
interface ModelDownload { revision: string; files: ModelFile[] }
export interface SetupOptions { python?: string; root?: string; configFile?: string }
export interface SetupResult {
  configured: true; backend: 'local-whisper'; model: 'base'; runtimeVersion: string; modelRevision: string; offlineInference: true;
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function unknownArray(value: unknown): value is unknown[] { return Array.isArray(value); }
function errorCode(error: unknown): unknown { return object(error) ? error.code : undefined; }
const FILESYSTEM_CODES: Readonly<Record<string, true>> = { ENOENT: true, EACCES: true, EPERM: true, ENOSPC: true, EBUSY: true };

// Release URL and SHA256 verified against https://pypi.org/pypi/faster-whisper/1.2.1/json.
const WHISPER_WHEEL = 'https://files.pythonhosted.org/packages/05/99/49ee85903dee060d9f08297b4a342e5e0bcfca2f027a07b4ee0a38ab13f9/faster_whisper-1.2.1-py3-none-any.whl#sha256=79a66ad50688c0b794dd501dc340a736992a6342f7f95e5811be60b5224a26a7';
const SETUP_MODEL = fileURLToPath(new URL('./setup_model.py', import.meta.url));
const PROBE = 'import json,sys,venv; print(json.dumps({"python":sys.executable,"version":list(sys.version_info[:2]),"bits":64 if sys.maxsize>2**32 else 32}))';
const MAX_SETUP_OUTPUT = 16 * 1024;

function setupError(code: TranscriptionErrorCode = 'TRANSCRIPTION_SETUP_FAILED'): TranscriptionError { return new TranscriptionError(code); }
function onlineEnvironment() {
  const environment = offlineEnvironment();
  delete environment.HF_HUB_OFFLINE;
  delete environment.TRANSFORMERS_OFFLINE;
  environment.HF_HUB_DISABLE_XET = '1';
  return environment;
}
function run(program: string, args: string[], options: RunOptions & { capture: true }): Promise<string>;
function run(program: string, args: string[], options: RunOptions): Promise<string | null>;
function run(program: string, args: string[], { timeoutMs, capture = false, environment = offlineEnvironment() }: RunOptions): Promise<string | null> {
  return new Promise<string | null>((resolvePromise, reject) => {
    let timedOut = false, outputSize = 0, settled = false;
    const output: Buffer[] = [];
    const child = spawn(program, args, { env: environment, windowsHide: true, stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'] });
    function finish(error: TranscriptionError | null, value: string | null = null): void {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) reject(error); else resolvePromise(value);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      finish(setupError('TRANSCRIPTION_SETUP_TIMEOUT'));
    }, timeoutMs);
    child.on('error', () => finish(setupError()));
    if (capture) child.stdout?.on('data', (bytes: unknown) => {
      if (!Buffer.isBuffer(bytes)) { child.kill('SIGKILL'); finish(setupError()); return; }
      outputSize += bytes.length;
      if (outputSize > MAX_SETUP_OUTPUT) { child.kill('SIGKILL'); finish(setupError()); }
      else output.push(bytes);
    });
    child.on('close', (code) => {
      if (timedOut) finish(setupError('TRANSCRIPTION_SETUP_TIMEOUT'));
      else if (code !== 0) finish(setupError());
      else finish(null, capture ? Buffer.concat(output).toString('utf8') : null);
    });
  });
}
async function probe(program: string): Promise<string> {
  // Every candidate must be an already-vetted absolute executable, never a
  // bare PATH name or a launcher which chooses another interpreter to execute.
  await assertTrustedPython(program);
  const data: unknown = JSON.parse(await run(program, ['-I', '-c', PROBE], { timeoutMs: 30_000, capture: true }));
  if (!object(data) || !absoluteLocalPath(data.python) || !unknownArray(data.version) || data.version.length !== 2
    || data.version[0] !== 3 || typeof data.version[1] !== 'number' || !Number.isInteger(data.version[1]) || data.version[1] < 9 || data.bits !== 64) throw setupError('TRANSCRIPTION_SETUP_INVALID');
  const python = await realpath(data.python);
  if (process.platform === 'win32' ? python.toLowerCase() !== program.toLowerCase() : python !== program) throw setupError('TRANSCRIPTION_SETUP_INVALID');
  return python;
}
async function resolveInstalledExecutable(program: string): Promise<string> {
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    if (!absoluteLocalPath(entry)) continue;
    const candidate = join(entry, process.platform === 'win32' ? `${program}.exe` : program);
    try {
      return await realpath(candidate);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }
  throw setupError('TRANSCRIPTION_SETUP_INVALID');
}
async function choosePython(python: string | undefined): Promise<string> {
  if (python !== undefined) {
    if (!absoluteLocalPath(python)) throw setupError('TRANSCRIPTION_SETUP_INVALID');
    python = resolve(python);
    return probe(python);
  }
  // Enumerate a trusted Windows launcher without asking it to execute Python.
  // Each reported interpreter is independently vetted before its own probe.
  if (process.platform === 'win32') {
    try {
      const launcher = await resolveInstalledExecutable('py');
      await assertTrustedPython(launcher);
      const inventory = await run(launcher, ['-0p'], { timeoutMs: 30_000, capture: true });
      for (const line of inventory.split(/\r?\n/u)) {
        const match = /^\s*-(?:V:)?3[\w.-]*\s+(?:\*\s+)?(.+?)\s*$/u.exec(line);
        if (!match || !absoluteLocalPath(match[1])) continue;
        try { return await probe(await realpath(match[1])); } catch { /* Inspect another installed candidate, never install it. */ }
      }
    } catch { /* Continue with already installed PATH candidates only. */ }
  }
  for (const program of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    try { return await probe(await resolveInstalledExecutable(program)); }
    catch { /* Discovery may inspect a different installed executable, never rerun setup. */ }
  }
  throw setupError('TRANSCRIPTION_SETUP_INVALID');
}
async function restrictPosixTree(root: string): Promise<void> {
  if (process.platform === 'win32') return;
  async function visit(path: string): Promise<void> {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) {
      const target = await realpath(path);
      if (target !== root && !target.startsWith(`${root}/`)) throw setupError();
      return;
    }
    if (stat.uid !== process.getuid?.()) throw setupError();
    await chmod(path, stat.isDirectory() || (stat.mode & 0o111) ? 0o700 : 0o600);
    if (stat.isDirectory()) for (const entry of await readdir(path)) await visit(join(path, entry));
  }
  await visit(root);
}
function validateDownload(download: unknown): asserts download is ModelDownload {
  if (!object(download) || Object.keys(download).length !== 2 || typeof download.revision !== 'string' || !/^[a-f0-9]{40}$/.test(download.revision)
    || !unknownArray(download.files) || download.files.length !== MODEL_FILES.length) throw setupError();
  const seen = new Set<string>();
  let total = 0;
  for (const entry of download.files) {
    if (!object(entry) || Object.keys(entry).length !== 3 || typeof entry.name !== 'string' || !MODEL_FILES.includes(entry.name) || seen.has(entry.name)
      || typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 1
      || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw setupError();
    seen.add(entry.name); total += entry.size;
  }
  if (total > 256 * 1024 * 1024) throw setupError();
}
async function installModel(download: ModelDownload, staging: string, root: string): Promise<{ path: string; created: boolean }> {
  const target = join(root, `base-${download.revision}`);
  let existing = false;
  try { await lstat(target); existing = true; } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  if (!existing) {
    await rename(staging, target);
    return { path: target, created: true };
  }
  await assertNoSymlinks(target);
  const paths = [target];
  const entries = await readdir(target);
  if (entries.length !== MODEL_FILES.length || entries.some((name) => !MODEL_FILES.includes(name))) throw setupError();
  for (const entry of download.files) {
    const path = join(target, entry.name);
    await assertNoSymlinks(path); paths.push(path);
    const actual = await fileDigest(path, 256 * 1024 * 1024);
    if (actual.size !== entry.size || actual.sha256 !== entry.sha256) throw setupError();
  }
  await assertProtected(paths);
  await rm(staging, { recursive: true, force: true });
  return { path: target, created: false };
}

// root/configFile are trusted test/operator options, not part of the agent media API.
export async function setupLocalTranscription({ python, root, configFile }: SetupOptions = {}): Promise<SetupResult> {
  configFile ??= root ? join(dirname(root), 'transcription.json') : TRANSCRIPTION_CONFIG_FILE;
  root ??= installationRoot(configFile);
  if (!absoluteLocalPath(configFile) || !absoluteLocalPath(root)) throw setupError('TRANSCRIPTION_SETUP_INVALID');
  configFile = resolve(configFile); root = resolve(root);
  if (root !== installationRoot(configFile)) throw setupError('TRANSCRIPTION_SETUP_INVALID');
  let lease: LocalLease | undefined, runtime: string | undefined, staging: string | undefined, newModel: string | undefined;
  let committed = false, configurationWriteAttempted = false, phase = 'configuration-parent';
  try {
    await mkdir(dirname(configFile), { recursive: true, mode: 0o700 });
    await assertNoSymlinks(dirname(configFile));
    await assertTrustedDirectory(dirname(configFile));
    await createProtectedDirectory(root);
    phase = 'setup-ownership';
    const ownership = await acquireLocalLease({ lockDir: join(root, 'setup.lock') });
    if (!ownership.ok) throw setupError('TRANSCRIPTION_SETUP_BUSY');
    lease = ownership.lease;
    phase = 'python-prerequisite';
    const selected = await choosePython(python);
    runtime = join(root, `runtime-${randomUUID()}`);
    staging = join(root, `model-download-${randomUUID()}`);
    await createProtectedDirectory(runtime);
    await createProtectedDirectory(staging);
    phase = 'python-environment';
    await run(selected, ['-I', '-m', 'venv', '--copies', runtime], { timeoutMs: 300_000 });
    const installedPython = join(runtime, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
    await assertNoSymlinks(installedPython);
    phase = 'speech-dependencies';
    await run(installedPython, ['-I', '-m', 'pip', '--isolated', 'install', '--disable-pip-version-check', '--no-input',
      '--no-cache-dir', '--only-binary=:all:', '--index-url', 'https://pypi.org/simple', '--retries', '0', '--timeout', '30', WHISPER_WHEEL],
    { timeoutMs: 1_200_000, environment: onlineEnvironment() });
    phase = 'model-download-and-validation';
    const download: unknown = JSON.parse(await run(installedPython, ['-I', '-u', SETUP_MODEL, staging],
      { timeoutMs: 1_200_000, capture: true, environment: onlineEnvironment() }));
    validateDownload(download);
    phase = 'installation-protection';
    await rm(join(staging, '.cache'), { recursive: true, force: true });
    await restrictPosixTree(runtime);
    await restrictPosixTree(staging);
    // Roots are protected before installation; Windows children inherit that ACL.
    // Verify the resulting files rather than rewriting already-private executable ACLs.
    const protectedStaging = staging;
    await assertProtected([runtime, dirname(installedPython), installedPython, join(runtime, 'pyvenv.cfg'), staging,
      ...MODEL_FILES.map((name) => join(protectedStaging, name))]);
    const installedModel = await installModel(download, staging, root);
    const modelPath = installedModel.path;
    if (installedModel.created) newModel = modelPath;
    const record: TranscriptionConfiguration = { version: 1, backend: 'local-whisper', model: 'base', modelRevision: download.revision,
      python: installedPython, modelPath, runtimeVersion: WHISPER_VERSION,
      runtimeSha256: (await fileDigest(installedPython, 64 * 1024 * 1024)).sha256, files: download.files };
    phase = 'configuration-commit';
    configurationWriteAttempted = true;
    await commitConfiguration(record, configFile);
    committed = true;
    return { configured: true, backend: 'local-whisper', model: 'base', runtimeVersion: WHISPER_VERSION,
      modelRevision: download.revision, offlineInference: true };
  } catch (error) {
    const safe = error instanceof TranscriptionError && error.code.startsWith('TRANSCRIPTION_SETUP_') ? error
      : setupError(error instanceof TranscriptionError && phase.endsWith('prerequisite') ? 'TRANSCRIPTION_SETUP_INVALID' : 'TRANSCRIPTION_SETUP_FAILED');
    safe.phase = phase;
    safe.configurationWriteAttempted = configurationWriteAttempted;
    const filesystemCode = errorCode(error);
    if (typeof filesystemCode === 'string' && Object.hasOwn(FILESYSTEM_CODES, filesystemCode)) safe.filesystemCode = filesystemCode;
    throw safe;
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (runtime && !committed) await rm(runtime, { recursive: true, force: true }).catch(() => {});
    if (newModel && !committed) await rm(newModel, { recursive: true, force: true }).catch(() => {});
    if (lease) {
      const released = await lease.release();
      if (!released.ok) {
        const error = setupError('TRANSCRIPTION_SETUP_BUSY');
        error.phase = 'setup-ownership-release';
        error.configurationWriteAttempted = configurationWriteAttempted;
        throw error;
      }
    }
  }
}
function argumentsFrom(argv: string[]): SetupOptions {
  if (argv.length === 0) return {};
  if (argv.length !== 2 || argv[0] !== '--python' || !absoluteLocalPath(argv[1])) throw setupError('TRANSCRIPTION_SETUP_INVALID');
  return { python: argv[1] };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify({ ok: true, ...await setupLocalTranscription(argumentsFrom(process.argv.slice(2))) })); }
  catch (error) {
    const safe = error instanceof TranscriptionError ? error : setupError();
    console.error(JSON.stringify({ ok: false, error: actionableError(safe.code, safe.message, {
      operationId: 'transcription:setup', phase: safe.phase ?? 'setup-arguments',
      context: { operatorOnly: true, backend: 'local-whisper', model: 'base',
        filesystemCode: safe.filesystemCode ?? null, configurationWriteAttempted: safe.configurationWriteAttempted === true,
        localConfigurationMayHaveChanged: safe.configurationWriteAttempted === true },
    }) }));
    process.exitCode = 1;
  }
}
