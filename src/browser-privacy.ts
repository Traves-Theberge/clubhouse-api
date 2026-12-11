import { createRequire } from 'node:module';
import { dirname, sep } from 'node:path';

const require = createRequire(import.meta.url);
const playwrightRoot = dirname(require.resolve('playwright-core/package.json')) + sep;
let playwrightPreloaded = false;
for (const file in require.cache) {
  if (file.startsWith(playwrightRoot)) { playwrightPreloaded = true; break; }
}
// Cached inspector/file modes cannot be proven safe after another importer initialized Playwright.
const startupDiagnostics = playwrightPreloaded || Boolean(process.env.DEBUG || process.env.DEBUG_FILE || process.env.PWDEBUG || process.env.PWDEBUGIMPL);
let cachedDebug: unknown;
try {
  const utilities: unknown = require('playwright-core/lib/utilsBundle');
  if (utilities !== null && typeof utilities === 'object' && 'debug' in utilities) cachedDebug = utilities.debug;
} catch {} // Unsupported diagnostic metadata fails closed below, never silently enabling a browser.

/** Credential-bearing browser flows require an early, clean import and disabled cached logging. */
export function browserDiagnosticsUnsafe(): boolean {
  return startupDiagnostics || Boolean(process.env.DEBUG || process.env.DEBUG_FILE || process.env.PWDEBUG || process.env.PWDEBUGIMPL)
    || typeof cachedDebug !== 'function' || !('namespaces' in cachedDebug)
    || (cachedDebug.namespaces !== undefined && (typeof cachedDebug.namespaces !== 'string' || cachedDebug.namespaces.length !== 0));
}
