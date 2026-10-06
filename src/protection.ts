import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const MAX_PLAINTEXT_BYTES = 512 * 1024;
const MAX_CIPHERTEXT_BYTES = 768 * 1024;
const PROTECTION = 'windows-dpapi-current-user';

export interface DpapiEnvelope { version: 2; protection: typeof PROTECTION; ciphertext: string }
export interface VaultEnvelope { version: 2; protection: 'macos-keychain' | 'linux-secret-service'; account: string }
export type ProtectedSession = DpapiEnvelope | VaultEnvelope;
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class ProtectionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProtectionError';
    this.code = code;
  }
}

function failed() {
  return new ProtectionError('SESSION_PROTECTION_FAILED', 'Session credential protection failed. Unlock the saving user’s OS credential store or sign in again. No credential data was disclosed.');
}

function requireWindows() {
  if (process.platform !== 'win32') {
    throw new ProtectionError('SESSION_PROTECTION_UNSUPPORTED', 'Protected browser sessions require Windows DPAPI CurrentUser. No plaintext storage fallback is available.');
  }
}

function platformProtection() {
  if (process.platform === 'win32') return PROTECTION;
  if (process.platform === 'darwin') return 'macos-keychain';
  if (process.platform === 'linux') return 'linux-secret-service';
  throw new ProtectionError('SESSION_PROTECTION_UNSUPPORTED', 'Credential storage supports Windows, macOS Keychain, and Linux Secret Service only. No plaintext fallback is available.');
}

function validateVaultEnvelope(envelope: unknown): asserts envelope is VaultEnvelope {
  if (!isRecord(envelope) ||
      envelope.version !== 2 || envelope.protection !== platformProtection() ||
      Object.keys(envelope).length !== 3 ||
      typeof envelope.account !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(envelope.account)) throw failed();
}

async function vaultEntry(account: string) {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  // Pin persistent Secret Service: the library's default kernel fallback loses
  // credentials across reboots and is deliberately not our storage contract.
  return new AsyncEntry('clubhouse-ai', account, { linux: { store: 'secret-service' } });
}

export async function forgetProtectedSession(envelope: unknown): Promise<void> {
  if (!isRecord(envelope) || typeof envelope.protection !== 'string' || !['macos-keychain', 'linux-secret-service'].includes(envelope.protection)) return;
  try {
    validateVaultEnvelope(envelope);
    await (await vaultEntry(envelope.account)).deleteCredential(AbortSignal.timeout(15_000));
  } catch {
    // A locked vault may retain an orphaned protected entry; never log values.
  }
}

function decodeBase64(value: unknown, limit: number): Buffer {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(limit / 3) * 4 ||
      value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw failed();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > limit || bytes.toString('base64') !== value) throw failed();
  return bytes;
}

// Only these fixed scripts reach PowerShell; all credential bytes travel over stdin.
// DPAPI protects a copied file, not a compromised process or the same logged-in user.
const scripts = Object.fromEntries(['Protect', 'Unprotect'].map((operation) => [operation,
  Buffer.from(`$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Security
  $inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
  $outputBytes = [System.Security.Cryptography.ProtectedData]::${operation}($inputBytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write([Convert]::ToBase64String($outputBytes))
  exit 0
} catch {
  exit 1
}`, 'utf16le').toString('base64'),
]));

function runDpapi(operation: 'Protect' | 'Unprotect', input: Buffer): Promise<string> {
  requireWindows();
  return new Promise<string>((resolve, reject) => {
    const child = execFile(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', scripts[operation]], {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    }, (error, stdout) => {
      if (error) reject(failed());
      else resolve(stdout);
    });
    // An early child exit may close the pipe; never surface its diagnostic payload.
    if (!child.stdin) { reject(failed()); return; }
    child.stdin.on('error', () => reject(failed()));
    child.stdin.end(input.toString('base64'));
  });
}

export async function protectSessionData(plaintext: unknown): Promise<ProtectedSession> {
  const protection = platformProtection();
  if (typeof plaintext !== 'string' || plaintext.length === 0 || Buffer.byteLength(plaintext, 'utf8') > MAX_PLAINTEXT_BYTES) throw failed();
  if (process.platform !== 'win32') {
    const envelope: VaultEnvelope = { version: 2, protection: protection as VaultEnvelope['protection'], account: randomUUID() };
    try {
      await (await vaultEntry(envelope.account)).setPassword(plaintext, AbortSignal.timeout(15_000));
      return envelope;
    } catch {
      await forgetProtectedSession(envelope);
      throw failed();
    }
  }
  const ciphertext = await runDpapi('Protect', Buffer.from(plaintext, 'utf8'));
  decodeBase64(ciphertext, MAX_CIPHERTEXT_BYTES);
  return { version: 2, protection: PROTECTION, ciphertext };
}

export async function unprotectSessionData(envelope: unknown): Promise<string> {
  platformProtection();
  if (process.platform !== 'win32') {
    validateVaultEnvelope(envelope);
    try {
      const plaintext = await (await vaultEntry(envelope.account)).getPassword(AbortSignal.timeout(15_000));
      if (typeof plaintext !== 'string' || !plaintext || Buffer.byteLength(plaintext) > MAX_PLAINTEXT_BYTES) throw failed();
      return plaintext;
    } catch {
      throw failed();
    }
  }
  if (!isRecord(envelope) ||
      envelope.version !== 2 || envelope.protection !== PROTECTION ||
      Object.keys(envelope).length !== 3) throw failed();
  const ciphertext = decodeBase64(envelope.ciphertext, MAX_CIPHERTEXT_BYTES);
  const plaintext = decodeBase64(await runDpapi('Unprotect', ciphertext), MAX_PLAINTEXT_BYTES);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
  } catch {
    throw failed();
  }
}
