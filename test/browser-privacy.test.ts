import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const loginModule = new URL('../src/login.js', import.meta.url).href;
const bridgeModule = new URL('../src/audio/browser-bridge.js', import.meta.url).href;
// Runtime-selected module URLs and load ordering exercise cached versus newly enabled diagnostics.
const source = `
  import { createRequire } from 'node:module';
  const require = createRequire(import.meta.url);
  const mode = process.argv[3];
  if (mode === 'preloaded') { require('playwright'); delete process.env.DEBUG; }
  const { login } = await import(process.argv[1]);
  const { createBrowserBridge } = await import(process.argv[2]);
  const { chromium } = require('playwright');
  chromium.launch = async () => { throw new Error('Fixture browser unavailable'); };
  if (mode === 'cached') delete process.env.DEBUG;
  else if (mode === 'new') process.env.DEBUG = 'pw:protocol';
  if (mode === 'reconfigured') { require('playwright-core/lib/utilsBundle').debug.enable('pw:protocol'); delete process.env.DEBUG; }
  let loginCode, bridgeCode, bridgeReason;
  try { await login(); } catch (error) { loginCode = error.code; }
  try { await createBrowserBridge(() => {}); }
  catch (error) { bridgeCode = error.code; bridgeReason = error.diagnostics?.reason; }
  console.log(JSON.stringify({ loginCode, bridgeCode, bridgeReason }));
`;

test('cached, preloaded or reconfigured diagnostics refuse credential-bearing browser flows', async () => {
  for (const mode of ['cached', 'preloaded', 'new', 'reconfigured']) {
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', source, loginModule, bridgeModule, mode], {
      env: { ...process.env, DEBUG: mode === 'cached' || mode === 'preloaded' ? 'pw:protocol' : '', DEBUG_FILE: '', PWDEBUG: '', PWDEBUGIMPL: '', CLUBHOUSE_SESSION_FILE: '' },
      encoding: 'utf8', timeout: 15000, windowsHide: true,
    });
    const result: unknown = JSON.parse(stdout);
    assert.deepEqual(result, {
      loginCode: 'BROWSER_LOGGING_UNSAFE',
      bridgeCode: 'AUDIO_CONNECT_FAILED',
      bridgeReason: 'unsafe-browser-logging',
    });
  }
});
