import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { AudioPolicyError, loadAudioPolicy, requireAudioGrant, saveAudioPolicy, type AudioPolicy } from '../src/audio-policy.js';
import { isJsonObject } from '../src/api-types.js';

interface PolicyFixture { directory: string; policyFile: string; now: () => number; policy: AudioPolicy }
interface CliOutput { grants: { agentAudio: boolean; microphone: boolean; fileIds: string[] }[] }

const execute = promisify(execFile);
const denied = (error: unknown) => error instanceof AudioPolicyError && error.code === 'AUDIO_NOT_AUTHORIZED';
async function fixture(t: TestContext): Promise<PolicyFixture> {
  const directory = await mkdtemp(join(tmpdir(), 'clubhouse-agent-policy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return {
    directory,
    policyFile: join(directory, 'audio-policy.json'),
    now: () => 1000,
    policy: { version: 1, files: [], grants: [{ channel: 'private-fixture', expiresAt: 61000, privateOnly: true, receive: true, microphone: true, fileIds: [] }] },
  };
}

test('legacy receive and microphone approvals cannot grant agent-generated publication', async (t) => {
  const f = await fixture(t);
  await saveAudioPolicy(f.policy, f.policyFile);
  const policy = await loadAudioPolicy(f);
  assert.throws(() => requireAudioGrant(policy, 'private-fixture', 'agent', f.now), denied);
  assert.equal(policy.grants[0].agentAudio, false);
  assert.equal(requireAudioGrant(policy, 'private-fixture', 'microphone', f.now).microphone, true);
});

test('agent approval is exact-room and finite, and removing only agent eligibility preserves receive', async (t) => {
  const f = await fixture(t);
  f.policy.grants[0].agentAudio = true;
  await saveAudioPolicy(f.policy, f.policyFile);
  const policy = await loadAudioPolicy(f);
  assert.equal(requireAudioGrant(policy, 'private-fixture', 'agent', f.now).agentAudio, true);
  assert.throws(() => requireAudioGrant(policy, 'another-room', 'agent', f.now), denied);
  assert.throws(() => requireAudioGrant(policy, 'private-fixture', 'agent', () => 61000), denied);
  f.policy.grants[0].agentAudio = false;
  await saveAudioPolicy(f.policy, f.policyFile);
  const revoked = await loadAudioPolicy(f);
  assert.throws(() => requireAudioGrant(revoked, 'private-fixture', 'agent', f.now), denied);
  assert.equal(requireAudioGrant(revoked, 'private-fixture', 'receive', f.now).receive, true);
});

test('nonboolean agent permissions and unknown grant aliases fail closed', async (t) => {
  const f = await fixture(t);
  for (const agentAudio of ['true', 1, null, {}, []]) {
    // Foreign policy JSON intentionally violates the trusted AudioGrant contract.
    await saveAudioPolicy({ ...f.policy, grants: [{ ...f.policy.grants[0], agentAudio }] }, f.policyFile);
    await assert.rejects(loadAudioPolicy(f), (error) => error instanceof AudioPolicyError && error.code === 'AUDIO_POLICY_INVALID');
  }
  delete f.policy.grants[0].agentAudio;
  await saveAudioPolicy({ ...f.policy, grants: [{ ...f.policy.grants[0], agent: true }] }, f.policyFile);
  await assert.rejects(loadAudioPolicy(f), (error) => error instanceof AudioPolicyError && error.code === 'AUDIO_POLICY_INVALID');
});

test('operator CLI grants and revokes agent audio without microphone or a file, and persists explicit denial on replacement', async (t) => {
  const f = await fixture(t);
  const cli = new URL('../src/audio-cli.js', import.meta.url).href;
  // Refuse to import the mutating CLI unless the subprocess home is the isolated fixture.
  const source = `
    import { homedir } from 'node:os';
    import { resolve } from 'node:path';
    import { fileURLToPath } from 'node:url';
    if (resolve(homedir()) !== resolve(process.env.CLUBHOUSE_TEST_HOME)) process.exit(97);
    process.argv = [process.execPath, fileURLToPath(${JSON.stringify(cli)}), ...process.argv.slice(1)];
    await import(${JSON.stringify(cli)});
  `;
  const env = { ...process.env, HOME: f.directory, USERPROFILE: f.directory, CLUBHOUSE_TEST_HOME: f.directory };
  const run = async (...args: string[]): Promise<CliOutput> => {
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', source, ...args], { env, windowsHide: true, timeout: 10000, maxBuffer: 65536 });
    const result: unknown = JSON.parse(stdout);
    assert.ok(isJsonObject(result) && Array.isArray(result.grants));
    const grants = (result.grants as unknown[]).map((grant) => {
      assert.ok(isJsonObject(grant) && typeof grant.agentAudio === 'boolean' && typeof grant.microphone === 'boolean' && Array.isArray(grant.fileIds));
      assert.ok((grant.fileIds as unknown[]).every((id): id is string => typeof id === 'string'));
      return { agentAudio: grant.agentAudio, microphone: grant.microphone, fileIds: grant.fileIds as string[] };
    });
    return { grants };
  };
  const authorize = ['authorize', '--channel', 'private-fixture', '--private-room-confirmed', '--receive'];
  const approved = await run(...authorize, '--agent-audio');
  assert.equal(approved.grants[0].agentAudio, true);
  assert.equal(approved.grants[0].microphone, false);
  assert.deepEqual(approved.grants[0].fileIds, []);
  const policyFile = join(f.directory, '.clubhouse-ai', 'audio-policy.json');
  const policy = await loadAudioPolicy({ policyFile });
  assert.equal(requireAudioGrant(policy, 'private-fixture', 'agent').agentAudio, true);
  await run(...authorize);
  const replaced = await loadAudioPolicy({ policyFile });
  assert.equal(replaced.grants[0].agentAudio, false);
  assert.throws(() => requireAudioGrant(replaced, 'private-fixture', 'agent'), denied);
  assert.equal(requireAudioGrant(replaced, 'private-fixture', 'receive').receive, true);
  await run(...authorize, '--agent-audio');
  await run('revoke', '--channel', 'private-fixture');
  const revoked = await loadAudioPolicy({ policyFile });
  assert.throws(() => requireAudioGrant(revoked, 'private-fixture', 'agent'), denied);
  assert.deepEqual(revoked.grants, []);
});
