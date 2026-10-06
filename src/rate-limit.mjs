import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// Conservative local dispatch policy, not a statement of Clubhouse's quotas.
const DEFAULT_POLICY = Object.freeze({
  minStartIntervalMs: 3_000,
  maxRequestsPerMinute: 20,
  maxRequestsPerHour: 300,
  minWriteIntervalMs: 10_000,
});
const MINUTE = 60_000;
const HOUR = 3_600_000;
const MAX_STATE_BYTES = 16 * 1024;
const MAX_OWNER_BYTES = 1024;
const MAX_STARTS = DEFAULT_POLICY.maxRequestsPerHour;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DATE_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DATE_LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DATE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IMF_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const RFC850_DATE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/;
const ASCTIME_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/;
const INVALID_MESSAGE = 'The shared local HTTP policy or its ownership record is unavailable or invalid. Stop all Clubhouse workers and restore the policy records before manually recovering an incomplete lock; do not delete a live worker\'s lock.';

function failure(code, retryAfterMs = null) {
  const message = code === 'BUSY'
    ? 'Another worker holds the shared Clubhouse HTTP lease. No request was authorized; retry explicitly after it finishes.'
    : code === 'RATE_LIMITED'
      ? 'The shared conservative local HTTP policy requires more time before another request. No request was authorized; retry explicitly after the indicated delay.'
      : INVALID_MESSAGE;
  return { ok: false, code, message, retryAfterMs };
}

function invalid() {
  return new Error('Invalid local HTTP policy.');
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function getPolicy(overrides) {
  if (overrides === undefined) return { ...DEFAULT_POLICY };
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw invalid();
  const policy = { ...DEFAULT_POLICY };
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(DEFAULT_POLICY, key) || !integer(value) || value === 0) throw invalid();
    if (key.startsWith('max')) {
      if (value > DEFAULT_POLICY[key]) throw invalid();
    } else if (value < DEFAULT_POLICY[key]) throw invalid();
    policy[key] = value;
  }
  return policy;
}

async function boundedJson(path, maximum) {
  const handle = await open(path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > maximum) throw invalid();
    const buffer = Buffer.alloc(maximum + 1);
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await handle.read(buffer, count, buffer.length - count, null);
      if (bytesRead === 0) break;
      count += bytesRead;
    }
    if (count === 0 || count > maximum) throw invalid();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, count)));
  } finally {
    await handle.close();
  }
}

async function readOwner(lockPath) {
  const owner = await boundedJson(join(lockPath, 'owner.json'), MAX_OWNER_BYTES);
  if (!exactKeys(owner, ['version', 'pid', 'token']) || owner.version !== 1
      || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.pid > 2_147_483_647
      || typeof owner.token !== 'string' || !UUID.test(owner.token)) throw invalid();
  return owner;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Permission errors and all unknown outcomes are not proof of death.
    return error?.code !== 'ESRCH';
  }
}

function freshState(time) {
  return { version: 1, clock: time, starts: [], lastStart: null, lastWrite: null, cooldownUntil: 0, consecutive429: 0 };
}

function validateState(state) {
  if (!exactKeys(state, ['version', 'clock', 'starts', 'lastStart', 'lastWrite', 'cooldownUntil', 'consecutive429'])
      || state.version !== 1 || !integer(state.clock) || !Array.isArray(state.starts)
      || state.starts.length > MAX_STARTS || !integer(state.cooldownUntil)
      || !integer(state.consecutive429) || state.consecutive429 > 5
      || (state.lastStart !== null && (!integer(state.lastStart) || state.lastStart > state.clock))
      || (state.lastWrite !== null && (!integer(state.lastWrite) || state.lastStart === null || state.lastWrite > state.lastStart))) throw invalid();
  let previous = -1;
  for (const time of state.starts) {
    if (!integer(time) || time <= previous || time > state.clock || time <= state.clock - HOUR
        || (previous >= 0 && time - previous < DEFAULT_POLICY.minStartIntervalMs)) throw invalid();
    previous = time;
  }
  if (state.starts.length && state.lastStart !== state.starts.at(-1)) throw invalid();
  if (state.lastStart === null && (state.starts.length || state.lastWrite !== null)) throw invalid();
  if (state.lastStart !== null && state.lastStart > state.clock - HOUR && state.starts.length === 0) throw invalid();
  if (state.lastWrite !== null && state.lastWrite > state.clock - HOUR && !state.starts.includes(state.lastWrite)) throw invalid();
  return state;
}

async function readState(stateFile, time, allowMissing) {
  try {
    return validateState(await boundedJson(stateFile, MAX_STATE_BYTES));
  } catch (error) {
    if (allowMissing && error?.code === 'ENOENT') return freshState(time);
    throw invalid();
  }
}

function advance(state, time) {
  state.clock = Math.max(state.clock, time);
  state.starts = state.starts.filter((start) => start > state.clock - HOUR);
  return state.clock;
}

function retryDeadline(value, time) {
  if (typeof value !== 'string' || value.length > 128) return null;
  const header = value.trim();
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    const deadline = time + seconds * 1000;
    return integer(seconds) && integer(deadline) ? deadline : null;
  }
  // Accept HTTP-date only, and reject calendar/weekday normalization. The
  // obsolete asctime form still denotes GMT, never the workstation timezone.
  const imf = IMF_DATE.test(header);
  const obsolete = RFC850_DATE.test(header);
  const asctime = ASCTIME_DATE.test(header);
  if (!imf && !obsolete && !asctime) return null;
  const deadline = Date.parse(asctime ? `${header} GMT` : header);
  if (!integer(deadline)) return null;
  const date = new Date(deadline);
  const day = date.getUTCDate();
  const month = DATE_MONTHS[date.getUTCMonth()];
  const weekday = date.getUTCDay();
  const pad = (number) => String(number).padStart(2, '0');
  const clock = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
  const canonical = imf ? date.toUTCString() : obsolete
    ? `${DATE_LONG_DAYS[weekday]}, ${pad(day)}-${month}-${String(date.getUTCFullYear()).slice(-2)} ${clock} GMT`
    : `${DATE_DAYS[weekday]} ${month} ${String(day).padStart(2, ' ')} ${clock} ${date.getUTCFullYear()}`;
  return canonical === header ? deadline : null;
}

function waitRequired(state, policy, write, time) {
  let deadline = state.cooldownUntil;
  if (state.lastStart !== null) deadline = Math.max(deadline, state.lastStart + policy.minStartIntervalMs);
  if (write && state.lastWrite !== null) deadline = Math.max(deadline, state.lastWrite + policy.minWriteIntervalMs);
  const minuteStarts = state.starts.filter((start) => start > time - MINUTE);
  if (minuteStarts.length >= policy.maxRequestsPerMinute) {
    deadline = Math.max(deadline, minuteStarts[minuteStarts.length - policy.maxRequestsPerMinute] + MINUTE);
  }
  if (state.starts.length >= policy.maxRequestsPerHour) {
    deadline = Math.max(deadline, state.starts[state.starts.length - policy.maxRequestsPerHour] + HOUR);
  }
  if (!integer(deadline)) throw invalid();
  return Math.max(0, deadline - time);
}

function leaseFailure(code) {
  const message = code === 'BUSY'
    ? 'Another worker holds the shared local Clubhouse lease. No operation was authorized; retry explicitly after it releases ownership.'
    : 'The shared local Clubhouse lease ownership record is unavailable or invalid. Stop all Clubhouse workers before manually recovering an incomplete lock; do not delete a live worker\'s lock.';
  return { ok: false, code, message, retryAfterMs: null };
}

async function acquireOwnership(lockPath) {
  const token = randomUUID();
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  try {
    await mkdir(lockPath, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw invalid();
    const owner = await readOwner(lockPath);
    if (alive(owner.pid)) return null;
    // A guard is scoped to the exact dead token. A delayed recoverer may
    // create its old-token guard in a replacement directory, but re-reading
    // ownership prevents it from ever renaming that replacement.
    try {
      await mkdir(join(lockPath, `recover-${owner.token}`), { mode: 0o700 });
    } catch (guardError) {
      if (guardError?.code === 'ENOENT') return null;
      throw invalid();
    }
    const current = await readOwner(lockPath);
    if (current.token !== owner.token || current.pid !== owner.pid || alive(current.pid)) return null;
    const retired = `${lockPath}.retired-${owner.token}`;
    await rename(lockPath, retired);
    await rm(retired, { recursive: true });
    try {
      await mkdir(lockPath, { mode: 0o700 });
    } catch (createError) {
      if (createError?.code === 'EEXIST') return null;
      throw invalid();
    }
  }
  const handle = await open(join(lockPath, 'owner.json'), 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify({ version: 1, pid: process.pid, token }), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }

  async function assertOwned() {
    const owner = await readOwner(lockPath);
    if (owner.pid !== process.pid || owner.token !== token) throw invalid();
  }

  async function retire() {
    await assertOwned();
    const retired = `${lockPath}.retired-${token}`;
    // Live PIDs are never recovered. Rename our directory first, so cleanup
    // cannot delete a replacement owner at the fixed lock path.
    await rename(lockPath, retired);
    await rm(retired, { recursive: true });
  }

  async function poison() {
    await assertOwned();
    // Relinquish PID ownership but leave a fail-closed barrier when an HTTP
    // outcome cannot be persisted. Incomplete records require manual recovery.
    await unlink(join(lockPath, 'owner.json'));
  }

  return { token, assertOwned, retire, poison };
}

export async function acquireLocalLease({ lockDir } = {}) {
  try {
    if (typeof lockDir !== 'string' || !lockDir) throw invalid();
    const ownership = await acquireOwnership(resolve(lockDir));
    if (!ownership) return leaseFailure('BUSY');
    let released;
    return {
      ok: true,
      lease: {
        release() {
          if (!released) released = ownership.retire().then(
            () => ({ ok: true }),
            () => leaseFailure('RATE_POLICY_INVALID'),
          );
          return released;
        },
      },
    };
  } catch {
    return leaseFailure('RATE_POLICY_INVALID');
  }
}

export function createRateLimiter({ stateFile = join(homedir(), '.clubhouse-ai', 'http-policy.json'), now = Date.now, policy: overrides } = {}) {
  let policy;
  let file;
  try {
    policy = getPolicy(overrides);
    if (typeof stateFile !== 'string' || !stateFile || typeof now !== 'function') throw invalid();
    file = resolve(stateFile);
  } catch {
    return { acquire: async () => failure('RATE_POLICY_INVALID') };
  }
  const lockPath = `${file}.lock`;

  function timeNow() {
    const time = now();
    if (!integer(time)) throw invalid();
    return time;
  }


  async function save(state, ownership) {
    validateState(state);
    await ownership.assertOwned();
    const temporary = `${file}.${ownership.token}.tmp`;
    let handle;
    try {
      handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(state), 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await ownership.assertOwned();
      await rename(temporary, file);
    } finally {
      if (handle) await handle.close().catch(() => {});
      await unlink(temporary).catch(() => {});
    }
  }


  async function acquire({ write = false } = {}) {
    if (typeof write !== 'boolean') return failure('RATE_POLICY_INVALID');
    let ownership;
    let owned = false;
    try {
      ownership = await acquireOwnership(lockPath);
      if (!ownership) return failure('BUSY');
      owned = true;
      const currentTime = timeNow();
      const state = await readState(file, currentTime, true);
      const time = advance(state, currentTime);
      const delay = waitRequired(state, policy, write, time);
      if (delay > 0) {
        await save(state, ownership);
        await ownership.retire();
        owned = false;
        return failure('RATE_LIMITED', delay + time - currentTime);
      }
      state.starts.push(time);
      state.lastStart = time;
      if (write) state.lastWrite = time;
      await save(state, ownership); // Charge the attempt before the caller dispatches.
      let finished;
      const lease = {
        finish(options = {}) {
          if (!finished) finished = finishOwned(ownership, options, write);
          return finished;
        },
      };
      return { ok: true, lease };
    } catch {
      if (owned) await ownership.retire().catch(() => {});
      return failure('RATE_POLICY_INVALID');
    }
  }

  async function finishOwned(ownership, options, write) {
    try {
      await ownership.assertOwned();
      const currentTime = timeNow();
      const state = await readState(file, currentTime, false);
      const time = advance(state, currentTime);
      const status = options?.status ?? null;
      if (status === 429) {
        state.consecutive429 = Math.min(5, state.consecutive429 + 1);
        const parsed = retryDeadline(options?.retryAfter, time);
        const fallback = time + Math.min(15 * MINUTE, MINUTE * 2 ** (state.consecutive429 - 1));
        if (!integer(fallback)) throw invalid();
        state.cooldownUntil = Math.max(state.cooldownUntil, parsed !== null && parsed > time ? parsed : fallback);
      } else if (status === 503) {
        const parsed = retryDeadline(options?.retryAfter, time);
        if (parsed !== null) state.cooldownUntil = Math.max(state.cooldownUntil, parsed);
      } else if (Number.isInteger(status) && status >= 200 && status < 300) {
        state.consecutive429 = 0;
      }
      const retryAfterMs = waitRequired(state, policy, write, time) + time - currentTime;
      if (!integer(retryAfterMs)) throw invalid();
      await save(state, ownership);
      await ownership.retire();
      return { ok: true, retryAfterMs };
    } catch {
      // Never delete a replacement owner's directory. If storage failed while
      // we still own it, a missing owner record blocks all subsequent dispatch.
      await ownership.poison().catch(() => {});
      return failure('RATE_POLICY_INVALID');
    }
  }

  return { acquire };
}
