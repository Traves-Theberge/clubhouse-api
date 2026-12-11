import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { TranscriptionError } from './errors.js';

export const TRANSCRIPTION_CONFIG_FILE = join(homedir(), '.clubhouse-ai', 'transcription.json');
export const WHISPER_VERSION = '1.2.1';
export const MODEL_FILES = Object.freeze(['config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt']);
const MAX_CONFIG_BYTES = 16 * 1024;

export interface ModelFile { name: string; size: number; sha256: string }
export interface TranscriptionConfiguration {
  version: 1; backend: 'local-whisper'; model: 'base'; modelRevision: string;
  // runtimeSha256 covers the Python launcher only; the operator trusts the
  // protected Python/dependency installation, not a full runtime file manifest.
  python: string; modelPath: string; runtimeVersion: string; runtimeSha256: string; files: ModelFile[];
}
function errorCode(error: unknown): unknown {
  return error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
}
function unknownArray(value: unknown): value is unknown[] { return Array.isArray(value); }
const MAX_MODEL_BYTES = 256 * 1024 * 1024;
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const ACL_SCRIPT = Buffer.from(`$ErrorActionPreference = 'Stop'
try {
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  foreach ($path in $request.paths) {
    $item = Get-Item -LiteralPath $path -Force
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { exit 1 }
    $acl = Get-Acl -LiteralPath $path
    if ($request.protect) {
      if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { exit 1 }
      # icacls changes only the DACL; Set-Acl can demand SeSecurityPrivilege
      # even for an ordinary owned file with an existing audit/integrity label.
      $tool = Join-Path $env:SystemRoot 'System32\\icacls.exe'
      $rights = if ($item.PSIsContainer) { '(OI)(CI)F' } else { 'F' }
      $trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
      $grants = @($trusted | ForEach-Object { '*' + $_ + ':' + $rights })
      & $tool $path '/inheritance:r' '/grant:r' @grants | Out-Null
      if ($LASTEXITCODE -ne 0) { exit 1 }
      foreach ($rule in $acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted) {
          & $tool $path '/remove:g' ('*' + $rule.IdentityReference.Value) | Out-Null
          if ($LASTEXITCODE -ne 0) { exit 1 }
        }
      }
      $acl = Get-Acl -LiteralPath $path
    }
    $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    $trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    if ((!$request.source -and $owner -ne $sid.Value) -or ($request.source -and $owner -notin $trusted)) { exit 1 }
    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
      if (($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted) {
        # Include raw GENERIC_ALL/GENERIC_WRITE as well as mapped file rights.
        if (!$request.source -or ([int64]$rule.FileSystemRights -band (852310 -bor 0x10000000 -bor 0x40000000)) -ne 0) { exit 1 }
      }
    }
  }
  foreach ($path in $request.ancestors) {
    $item = Get-Item -LiteralPath $path -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { exit 1 }
    $acl = Get-Acl -LiteralPath $path
    $trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -notin $trusted) { exit 1 }
    # Ancestors may allow creation of new siblings (e.g. the Users root). They must
    # not allow an untrusted principal to delete/rename an existing child or
    # ancestor, or rewrite the ACL/owner. Inherit-only grants do not apply here.
    $replacement = [int64]([System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles) -bor
      [int64]([System.Security.AccessControl.FileSystemRights]::Delete) -bor
      [int64]([System.Security.AccessControl.FileSystemRights]::ChangePermissions) -bor
      [int64]([System.Security.AccessControl.FileSystemRights]::TakeOwnership) -bor 0x10000000
    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
      if (($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
        ([int64]$rule.FileSystemRights -band $replacement) -ne 0) { exit 1 }
    }
  }
  [Console]::Out.Write('ok')
} catch { exit 1 }`, 'utf16le').toString('base64');

function invalid(): never { throw new TranscriptionError('TRANSCRIPTION_CONFIG_INVALID'); }
function samePath(a: string, b: string): boolean { return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b; }
export function absoluteLocalPath(path: unknown): path is string {
  return typeof path === 'string' && path.length > 0 && path.length <= 4096 && isAbsolute(path)
    && !/[\u0000-\u001f]/u.test(path) && (process.platform !== 'win32'
      || (!path.startsWith('\\\\') && !path.slice(2).includes(':')));
}
export function installationRoot(configFile: string): string { return join(dirname(configFile), 'transcription'); }
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function inside(root: string, path: string) {
  const part = relative(root, path);
  return part && !part.startsWith('..') && !isAbsolute(part);
}
async function windowsPermissions(paths: readonly string[], protect: boolean, source = false, ancestors: readonly string[] = []): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const child = execFile(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', ACL_SCRIPT], {
      timeout: 15_000, maxBuffer: 4096, encoding: 'utf8', windowsHide: true,
    }, (error, stdout) => error || stdout !== 'ok' ? reject(new TranscriptionError('TRANSCRIPTION_CONFIG_INVALID')) : resolvePromise());
    child.stdin?.on('error', () => reject(new TranscriptionError('TRANSCRIPTION_CONFIG_INVALID')));
    child.stdin?.end(JSON.stringify({ paths, protect, source, ancestors }));
  });
}
export async function assertNoSymlinks(path: string): Promise<void> {
  if (!absoluteLocalPath(path) || !samePath(resolve(path), path)) invalid();
  for (let current = path; ; current = dirname(current)) {
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) invalid();
    if (dirname(current) === current) break;
  }
  if (!samePath(await realpath(path), path)) invalid();
}
export async function assertProtected(paths: readonly string[]): Promise<void> {
  if (process.platform === 'win32') return windowsPermissions(paths, false);
  for (const path of paths) {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) invalid();
  }
}
async function assertTrustedPath(path: string, directory: boolean): Promise<void> {
  await assertNoSymlinks(path);
  const metadata = await lstat(path);
  if (directory ? !metadata.isDirectory() : !metadata.isFile()) invalid();
  const ancestors: string[] = [];
  for (let current = dirname(path); current !== path; current = dirname(current)) {
    ancestors.push(current);
    if (dirname(current) === current) break;
  }
  if (process.platform === 'win32') return windowsPermissions([path], false, true, ancestors);
  if ((metadata.uid !== process.getuid?.() && metadata.uid !== 0) || (metadata.mode & 0o022)
    || (!directory && !(metadata.mode & 0o111))) invalid();
  for (const ancestor of ancestors) {
    const stat = await lstat(ancestor);
    // A trusted-owned sticky directory prevents other users from replacing
    // our trusted-owned child even when they can create their own siblings.
    if (!stat.isDirectory() || (stat.uid !== process.getuid?.() && stat.uid !== 0)
      || ((stat.mode & 0o022) && !(stat.mode & 0o1000))) invalid();
  }
}
export async function assertTrustedPython(path: string): Promise<void> {
  await assertTrustedPath(path, false);
}
export async function assertTrustedDirectory(path: string): Promise<void> {
  // Shared metadata may be readable, but no untrusted principal may replace
  // this directory or its protected descendants through an ancestor.
  await assertTrustedPath(path, true);
}
export async function protectPaths(paths: readonly string[]): Promise<void> {
  for (const path of paths) await assertNoSymlinks(path);
  if (process.platform === 'win32') return windowsPermissions(paths, true);
  for (const path of paths) {
    const stat = await lstat(path);
    if (stat.uid !== process.getuid?.()) invalid();
    await chmod(path, stat.isDirectory() || (stat.mode & 0o111) ? 0o700 : 0o600);
  }
  await assertProtected(paths);
}
export async function createProtectedDirectory(path: string): Promise<void> {
  if (!absoluteLocalPath(path)) invalid();
  let exists = false;
  try { await lstat(path); exists = true; } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  if (exists) {
    await assertNoSymlinks(path);
    if (!(await lstat(path)).isDirectory()) invalid();
    await assertProtected([path]);
    return;
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
  await protectPaths([path]);
}
export async function fileDigest(path: string, maximum: number): Promise<{ size: number; sha256: string }> {
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size < 1 || metadata.size > maximum) invalid();
  const hash = createHash('sha256');
  let size = 0;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > maximum) invalid();
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  if (size !== metadata.size) invalid();
  return { size, sha256: hash.digest('hex') };
}
async function boundedText(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size < 1 || metadata.size > MAX_CONFIG_BYTES) invalid();
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const result = await handle.read(bytes, size, bytes.length - size, null);
      if (!result.bytesRead) break;
      size += result.bytesRead;
    }
    if (size > MAX_CONFIG_BYTES) invalid();
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally { await handle.close(); }
}
async function readMetadata(configFile: string): Promise<unknown> {
  await assertNoSymlinks(configFile);
  await assertTrustedDirectory(dirname(configFile));
  await assertProtected([configFile]);
  return JSON.parse(await boundedText(configFile));
}
export async function loadConfiguration(configFile = TRANSCRIPTION_CONFIG_FILE): Promise<TranscriptionConfiguration> {
  try {
    if (!absoluteLocalPath(configFile)) invalid();
    configFile = resolve(configFile);
    try { await lstat(configFile); } catch (error) {
      if (errorCode(error) === 'ENOENT') throw new TranscriptionError('TRANSCRIPTION_NOT_CONFIGURED');
      throw error;
    }
    const record = await readMetadata(configFile);
    const root = installationRoot(configFile);
    if (!exact(record, ['version', 'backend', 'model', 'modelRevision', 'python', 'modelPath', 'runtimeVersion', 'runtimeSha256', 'files'])
      || record.version !== 1 || record.backend !== 'local-whisper' || record.model !== 'base'
      || record.runtimeVersion !== WHISPER_VERSION || typeof record.modelRevision !== 'string' || !/^[a-f0-9]{40}$/.test(record.modelRevision)
      || typeof record.runtimeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.runtimeSha256) || !absoluteLocalPath(record.python)
      || !absoluteLocalPath(record.modelPath) || !inside(root, record.python) || !inside(root, record.modelPath)
      || !unknownArray(record.files) || record.files.length !== MODEL_FILES.length) invalid();
    const runtime = dirname(dirname(record.python));
    if (!/^runtime-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(basename(runtime)) || dirname(runtime) !== root
      || record.python !== join(runtime, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python')
      || record.modelPath !== join(root, `base-${record.modelRevision}`)) invalid();
    const paths = [root, runtime, dirname(record.python), record.python, record.modelPath, join(runtime, 'pyvenv.cfg')];
    for (const path of paths) await assertNoSymlinks(path);
    const venv = await boundedText(join(runtime, 'pyvenv.cfg'));
    if (!/^include-system-site-packages\s*=\s*false\s*$/mi.test(venv)
      || /^include-system-site-packages\s*=\s*true\s*$/mi.test(venv)) invalid();
    const modelEntries = await readdir(record.modelPath);
    if (modelEntries.length !== MODEL_FILES.length || modelEntries.some((name) => !MODEL_FILES.includes(name))) invalid();
    const seen = new Set<string>();
    let total = 0;
    for (const entry of record.files) {
      if (!exact(entry, ['name', 'size', 'sha256']) || typeof entry.name !== 'string' || !MODEL_FILES.includes(entry.name) || seen.has(entry.name)
        || typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > MAX_MODEL_BYTES
        || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) invalid();
      seen.add(entry.name); total += entry.size;
      if (total > MAX_MODEL_BYTES) invalid();
      const path = join(record.modelPath, entry.name);
      await assertNoSymlinks(path);
      paths.push(path);
      const actual = await fileDigest(path, MAX_MODEL_BYTES);
      if (actual.size !== entry.size || actual.sha256 !== entry.sha256) invalid();
    }
    await assertProtected(paths);
    if ((await fileDigest(record.python, 64 * 1024 * 1024)).sha256 !== record.runtimeSha256) invalid();
    // The fixed manifest and every file record were shape- and integrity-checked above.
    return record as typeof record & TranscriptionConfiguration;
  } catch (error) {
    if (error instanceof TranscriptionError) throw error;
    throw new TranscriptionError('TRANSCRIPTION_CONFIG_INVALID');
  }
}
export async function commitConfiguration(record: TranscriptionConfiguration, configFile: string): Promise<void> {
  const temporary = `${configFile}.${randomUUID()}.tmp`;
  let handle: FileHandle | null | undefined;
  try {
    if (Buffer.byteLength(JSON.stringify(record)) > MAX_CONFIG_BYTES) invalid();
    try { await assertNoSymlinks(configFile); await assertProtected([configFile]); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`);
    await handle.sync();
    await handle.close(); handle = null;
    await protectPaths([temporary]);
    await rename(temporary, configFile);
  } finally {
    await handle?.close();
    await rm(temporary, { force: true });
  }
}
