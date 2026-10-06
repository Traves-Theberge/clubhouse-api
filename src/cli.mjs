import { pathToFileURL } from 'node:url';
import { loadSpecification, compileContract } from './contract.mjs';
import { createClient } from './client.mjs';
import { LocalError } from './session.mjs';
import { actionableError } from './errors.mjs';

export async function status(options = {}) {
  const spec = options.spec ?? await loadSpecification();
  const operations = compileContract(spec);
  const me = [...operations.values()].find((operation) => operation.path === '/web_api/me' && operation.method === 'POST');
  if (!me) throw new LocalError('SPEC_INVALID', 'The specification has no protected /web_api/me operation. Run npm run validate.');
  return createClient({ ...options, operations, enableWrites: false }).call(me.id, {});
}

export async function runCli(command) {
  if (command === 'login') {
    const { login } = await import('./login.mjs');
    const result = await login({ notify: (message) => process.stderr.write(`${message}\n`) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === 'status') {
    const envelope = await status();
    process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
    if (!envelope.ok) process.exitCode = 1;
    return;
  }
  throw new LocalError('UNKNOWN_COMMAND', 'Use npm run login for local browser authentication or npm run status for the protected session check.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv[2]).catch((error) => {
    const code = error instanceof LocalError ? error.code : 'CLI_FAILED';
    const message = error instanceof LocalError ? error.message : 'The local command failed. Run npm run validate and check the local session configuration.';
    process.stderr.write(`${JSON.stringify({ ok: false, error: actionableError(code, message, {
      operationId: process.argv[2] === 'login' ? 'login' : 'status', phase: 'local-command',
      ...(error instanceof LocalError && error.details ? error.details : {}),
    }) })}\n`);
    process.exitCode = 1;
  });
}
