# Local startup

This unofficial local Clubhouse service is authored in strict TypeScript and exposes HTTP control through MCP and binary room audio/local transcripts through a separate direct module. MCP never handles audio. No built-in TTS or physical microphone by default. Use Node.js **22 or newer**, npm, a desktop browser environment and your own account; run commands from the repository root.

## Install and check locally

```sh
node --version
npm ci
npm run build
npm run typecheck
npx playwright install chromium
npm run validate
npm test
```

Installed Google Chrome is tried first for login; managed Chromium is the fallback. On Linux, install Chromium system dependencies with `npx playwright install --with-deps chromium` if needed (this may require administrator privileges). Audio uses an isolated **headed** Chromium runtime and requires a working desktop/audio environment. Do not install dependencies, telemetry, or background services without the local operator's approval.

Validation checks the local contract; tests check local behavior. Neither proves authenticated endpoints or remote RTC media work.

## Set up local speech recognition as the operator

Before the transcript-enabled audio workflow, obtain explicit operator approval to install speech dependencies and download the model, then run:

```sh
npm run transcription:setup -- --python ABSOLUTE_PYTHON_PATH
```

Use the absolute path to an installed Python. Operator setup installs isolated CPU/int8 faster-whisper/base. Recognition is offline; audio stays local to the direct service/application host and onward sharing requires separate consent. Startup never installs/downloads; agents cannot create configuration.

Use a canonical operator-trusted Python whose files/directory cannot be modified by other principals. Setup rejects unsafe interpreters instead of weakening permissions; an approved private installation is appropriate when a shared interpreter is unsafe. Recognizer files are private independently of the shared service directory. Setup errors use the shared typed envelope, controlled `phase`, safe filesystem code and configuration-write uncertainty.

Discovery and configuration loading verify trusted paths/ancestor replacement permissions before Python execution. `runtimeSha256` hashes the configured launcher and integrity checks pin fixed model files; this is not a complete dependency-tree/base-Python/venv certification. An all-zero setup model-load check does not establish voiced decoding. Never broaden those evidence claims.

Missing speech setup does not prevent HTTP/MCP startup or reads. Requested transcription emits a descriptive direct-stream error; explicit `transcribe:false` permits authorized audio-only receive. The direct package entrypoint, binary generated-audio publication, continuous SDK/AudioWorklet PCM events and actual offline Whisper recognition passed a local smoke. Identity, membership and RTC transport were fixtures; this does not establish live Clubhouse audio.

## Authenticate outside MCP

```sh
npm run login
npm run status
```

Complete normal sign-in in the opened browser, including country/region selection, SMS verification and any CAPTCHA. Never put phone numbers, SMS codes, passwords, cookies or tokens into tool arguments or MCP configuration. Do not automatically resend SMS. Login has a bounded ten-minute window and exports only after protected `/web_api/me` business success and credential checks. `status` performs that protected read; HTTP 200 alone is not proof of business success.

Browser login and direct audio require a **fresh process** without nonempty `DEBUG`, `DEBUG_FILE`, `PWDEBUG` or `PWDEBUGIMPL`; even unrelated DEBUG namespaces are blocked conservatively. Remove these inherited flags in the shell/MCP/application launcher environment before restarting. Login reports `BROWSER_LOGGING_UNSAFE`; audio reports `AUDIO_CONNECT_FAILED` with reason `unsafe-browser-logging`. Clearing flags after imports is insufficient because diagnostic modes may be cached. Page-console suppression cannot sanitize Playwright protocol logs containing browser credentials/RTC/control arguments. HTTP-only API/MCP remains usable; local bridge stop/disconnect/close needs no new room credentials, while approved HTTP leave retains protected authentication. Never print flag values or attach raw logs; follow [safe recovery](errors.md#unsafe-browser-diagnostic-logging).

Let `clubhouse-ai/audio` or the login module own its Playwright load: do not preload Playwright or independently statically import it in that application's module graph. ESM linking can initialize its CJS SDK before our privacy snapshot even when the service import is textually first; use a separate process for unrelated Playwright activity. Preloaded SDK state, cached logger reconfiguration or unsupported exported diagnostic metadata fails closed. With flags unset in a fresh service-owned process, validate the tested dependency lockfile/compatibility rather than bypassing admission. HTTP-only API/MCP does not require this browser restriction.

Protected login verification and `status` use the shared HTTP limiter with no automatic retry. Human official-page/SMS traffic and provider RTC/control transport are not metered as Clubhouse service HTTP calls; service join/presence/leave are. On rejection, inspect the known delay and [structured recovery](errors.md), not repeated login/SMS attempts.

The default session location is `.local/session.json` under this repository. `CLUBHOUSE_SESSION_FILE`, if set in the local process environment, must be an **absolute** path; use the same setting for login, status and the MCP host. This file is an OS-protected session container, not a plaintext-cookie configuration file. Windows native DPAPI has been verified. Actual macOS/Linux native-vault verification remains pending (GitHub issues 1 and 2); an unavailable or locked vault is a blocker, not permission to use plaintext storage. Sessions are not portable between users or operating systems. Never print, commit or attach session files.

## Use the package from a separate application

The checkout's `clubhouse-ai/audio` and `clubhouse-ai/api` imports are **package self-references**. Building this checkout does not make those names resolvable in an unrelated app. This is a private package, not a promise that `npm install clubhouse-ai` downloads a published release.

With operator approval, create a private distributable from the **checkout root**:

```sh
npm ci
npm pack
```

Packing builds the package and includes compiled modules/declarations, the shipped OpenAPI contract, documentation/skill resources and Python worker assets. Treat the resulting `clubhouse-ai-1.0.0.tgz` as private operator-controlled software. Do not include account sessions, grants or private recognizer configuration in the tarball.

Then run these commands from the **separate application's root**, substituting the actual absolute tarball path:

```sh
npm install /absolute/path/to/clubhouse-ai/clubhouse-ai-1.0.0.tgz
npm pkg set type=module
```

On Windows use an absolute path such as `C:/Projects/clubhouse-ai/clubhouse-ai-1.0.0.tgz`. A new app needs its own `package.json` first (`npm init -y`); an existing app should use its existing package/build conventions. JavaScript examples using ESM imports can run as `.mjs`; compile TypeScript application examples with your application's compiler before running the emitted JavaScript. Installing does not authorize browser downloads, login, speech setup or audio actions.

The public `clubhouse-ai/api` and `clubhouse-ai/audio` declarations support strict Node-only TypeScript consumers with `lib: ["ES2023"]`, `types: ["node"]` and `skipLibCheck: false`; browser SDK/DOM types are kept outside their declaration graph. Supply your application's compiler and Node type dependencies.

Commit the application's own `package-lock.json` and use `npm ci` for subsequent reproducible installs, retaining access to the approved private tarball at its recorded location. The checkout lockfile does not freeze transitive dependency versions for a tarball consumer; dependency updates need their own review and target-platform validation.

Choose **one absolute protected session file** and explicitly pair every participating process. For example, in PowerShell, from the operator's checkout root:

```powershell
$env:CLUBHOUSE_SESSION_FILE = "C:/Users/YOU/AppData/Local/clubhouse-ai/session.json"
npm run login
npm run status
```

Use that same absolute value in the MCP server's `env.CLUBHOUSE_SESSION_FILE`, and in the separate application's environment or `createClient`/`createAudioService` `sessionFile` option. On POSIX shells, set `export CLUBHOUSE_SESSION_FILE=/absolute/private/operator/session.json` before the operator commands and application launch. Never place credential contents in environment variables or configuration.

The default `.local/session.json` is relative to the **package containing the compiled implementation**, not the caller's cwd: the checkout root for self-reference, or the installed dependency root for a separate copied package. A checkout login does not authenticate a different installed copy by default. Do not store durable operator sessions under `node_modules`; dependency replacement/removal is not credential revocation.

Session selection changes only the protected HTTP identity container. Different applications, checkouts or session files still share the OS-user HTTP gate, room grants, recognizer installation and single RTC lease. They are not isolated accounts/policy sandboxes and must never be used to evade admission, consent or ownership. Verify the actual `me` identity before account work; direct audio verifies fresh identity internally.

Operator commands such as `npm run login`, `audio:authorize` and `transcription:setup` run from the operator checkout, not from an unrelated app's npm scripts. Use the [public HTTP initialization example](../README.md#direct-http-api-initialization) and [interruptible direct-audio example](audio.md#direct-module-api-and-sequence) after this pairing.

## Connect a read-only stdio MCP host

Build first, then configure your MCP host with an absolute path to this checkout's compiled `dist/src/server.js`. Source is strict TypeScript; do not point Node at the `.ts` file or an obsolete `.mjs` path. For example on Windows:

```json
{
  "mcpServers": {
    "clubhouse": {
      "command": "node",
      "args": ["C:/Users/trave/Documents/Projects/clubhouse-ai/dist/src/server.js"],
      "env": { "CLUBHOUSE_ENABLE_WRITES": "0" }
    }
  }
}
```

Replace the path for your installation; on macOS/Linux use its absolute POSIX path. Configure an absolute Node executable if the host does not inherit PATH. No credentials belong here. The default session path resolves relative to the project, not the host's working directory. Launching `npm start` manually starts the same stdio service; stdout is MCP protocol traffic, not an interactive command prompt.

At startup, read `clubhouse://workflows`, inspect `tools/list` and `clubhouse://openapi`. MCP always advertises 15 read-only HTTP tools by default, regardless of audio grants; 21 writes are optional and 31 operations remain excluded (67 total). No audio initialization, discovery or grant requirement exists in the MCP host. Status success does not prove all operations work.

### Separate HTTP-write opt-in

Only an informed local operator may change `CLUBHOUSE_ENABLE_WRITES` to `"1"` in the MCP process environment and restart it. This advertises the 21 HTTP writes; it does not authorize an arbitrary action. Confirm the exact target and side effect, inspect current remote state, execute once and inspect the result. It is **not** an audio grant or blanket stage/microphone permission. Conversely, scoped audio approval permits its controlled join/heartbeat/leave lifecycle without globally advertising HTTP writes.

## Approve and use the AI audio surface

After local speech setup, arrange a **private disposable room and a consenting receiving peer** in the official app. Verify private visibility and consent to receive, locally recognize and publish. No private creation contract or independent peer proof has been established by this checkout. The operator, not the model, runs:

```sh
npm run audio:authorize -- --channel ROOM_ID --private-room-confirmed --receive --agent-audio --minutes 15
```

`--agent-audio` grants `agentAudio` for explicitly requested generated-byte publication; omit it for receive-only approval. Receive approval includes private-room joining and observed-client presence heartbeats every 45 seconds through the shared HTTP gate. A grant neither starts media nor grants server stage permission. Only the operator may create/broaden permissions.

Optional operator file/microphone sources are separate from the main agent receive/reply workflow:

```sh
npm run audio:authorize -- --channel ROOM_ID --private-room-confirmed --receive --microphone --minutes 15
npm run audio:authorize -- --channel ROOM_ID --private-room-confirmed --receive --file ABSOLUTE_AUDIO_FILE --minutes 15
```

Each approval replaces the room's prior grant; combine only intended capabilities. Durations are 1–60 minutes, default 15. File approval returns opaque `fileId` for direct `publishFile`, never a path. Files are SHA256-pinned, at most 8 MiB, with recognized headers and browser decoding. No physical microphone opens by default.

Use the [direct module TypeScript example](audio.md), not MCP audio tools or WAV polling. Build after source changes; there is no restart/discovery requirement after approval, and grants are checked per operation.

1. Import `createAudioService` from `clubhouse-ai/audio`. It loads the shipped HTTP contract by default; `spec`/`operations` are optional trusted application overrides. Pair the absolute protected session as above. Direct `status()` reports sanitized state/grants; `connect({channel})` obtains fresh successful `me` through the existing client, then guarded private join/presence/leave. DM-only exact-room privacy, credentials and self membership are required.

   The default API path waits cancellably for initial 3000 ms me→join spacing before the first join attempt, rechecks grants and never retries a denied join. Trusted custom API adapters own equivalent sequencing/admission. Initial join speaker flags do not grant publication: healthy subscribed control must supply authoritative self-stage evidence.
2. Consume `receive({transcribe:true,chunkDurationMs:5000})` as a single-consumer async iterable. Independent binary PCM16/16000 Hz/mono audio, transcript, sanitized error and busy transcription-gap events use stream-relative timestamps, without fabricated speakers. Producer drains every 100 ms without waiting for ASR; chunks max5sec. Busy ASR is explicitly skipped; do not claim uninterrupted transcription.
3. Drain promptly: queued PCM max160000 bytes/five seconds; backlog terminates with `AUDIO_RECEIVE_OVERFLOW`, never silent drop. Explicit `transcribe:false` disables ASR, not receive. Missing setup/ASR failure is diagnostic independently of audio, never empty/mock/cloud fallback.
4. On explicit request, `publishAgent({bytes,mimeType,maxDurationMs})` accepts actual generated `Uint8Array` media <=8MiB, recognized WAV/MP3/Ogg/WebM/MP4 MIME/headers and integer duration <=30000. Require live agentAudio, current stage and healthy control. No paths/URLs/base64 or built-in TTS. Optional `publishFile`/`publishMicrophone` require separate source grants; mic also needs actual browser permission. Existing API controls stage; never automatically promote.
5. `stopPublishing()` releases publication tracks without cancelling receiving. Stage revocation also preserves authorized receive. Iterator cancellation cleans receive; disconnect/receive revocation cancels ASR and withholds stale queued PCM/text.
6. Use single automatic `close()` cleanup and check its envelope, including after failed connect or stream cancellation; the [application example](audio.md#direct-module-api-and-sequence) unblocks pending receive/output waits on SIGINT/SIGTERM and awaits retained cleanup. `disconnect()` permits a later explicitly requested leave attempt, so never automatically add it after earlier failed cleanup. Unconfirmed remote leave returns `REMOTE_LEAVE_UNCONFIRMED`/`ok:false` with membership:unknown and leaveFailure. Unconfirmed local media shutdown returns `AUDIO_DISCONNECT_FAILED` and retains uncertain ownership; worker stop failure returns `TRANSCRIPTION_STOP_FAILED`/stopping and blocks replacement. Crash/force-kill cannot guarantee cleanup.

Receive startMs/segment times follow cumulative delivered PCM, not room wall clock; absent frames never imply captured silence. Browser ring loss/overwritten PCM terminates AUDIO_RECEIVE_OVERFLOW as well as consumer backlog.

A second publication returns `AUDIO_BUSY` preserving the active source. Browser renderer/worklet faults are explicit lifecycle failures (`browser-crashed`/`receive-failed`), not an endless silent stream. Confirm actual local browser/worker exit during recovery; transport disconnection or timeout alone is insufficient, and unknown remote membership remains a separate concern.

Operator revocation:

```sh
npm run audio:revoke -- --channel ROOM_ID
npm run audio:revoke -- --all
```

Revocation is polled every one second; scheduling/runtime delays prevent a hard real-time guarantee. Publication remains explicitly finite, at most 30 seconds. Policy is fixed at `~/.clubhouse-ai/audio-policy.json`; only one OS-user RTC connection lease at `~/.clubhouse-ai/audio-connection.lock` is allowed. Never delete live locks or edit policy to bypass controls. See [audio details](audio.md).

## Local documentation and limits

```sh
npm run docs
```

Open **http://127.0.0.1:8787** for local Swagger UI. It is documentation, not an authenticated request proxy. See [workflows](workflows.md), [audio](audio.md), [root agent instructions](../AGENTS.md) and the [project skill](../.agents/skills/clubhouse-core/SKILL.md).

Read [actionable errors](errors.md), available as `clubhouse://errors` alongside `clubhouse://workflows` and `clubhouse://openapi`. Report code, operation, phase, observed status, known delay and safe state, not secrets/raw SDK exception text or authenticated provider URLs. Operator audio CLI failures expose typed explanations, safe phase/filesystem code and `localPolicyMayHaveChanged`, never private file paths; inspect local policy/ownership before assuming no change. Secrets are excluded from bridge HTML/navigation URLs and logs, while provider SDK TLS requests may carry authenticators per protocol.

All service HTTP traffic shares the fixed-origin OS-user policy `~/.clubhouse-ai/http-policy.json`: one in-flight request globally, starts at least 3000 ms apart, at most 20/minute and 300/hour rolling, and writes at least 10000 ms apart. Corrupt policy, clock rollback and incomplete ownership fail closed. No automatic retries, queues or bypasses. A 429 persists cooldown even for non-JSON responses: honor `Retry-After`, or exponential cooldown starting at 60 seconds and capped at 15 minutes when absent. A valid 503 `Retry-After` is also honored. Do not clear cooldowns or switch users/session paths to evade limits.

Evidence remains bounded: prior authenticated read smoke covered 13 operations, 11 HTTP 200; `get_fof_match` returned non-JSON 404 and `get_channel_messages` business 400. `house_messages` success-only HTTP 200 is not proof of message retrieval. Local bridge boot/SDK load and PCM resampling passed; no live write or real Clubhouse RTC publish/receive has been proven. The private disposable room and consenting receiving peer are still required for that proof.

For production use, satisfy the [release gates](../README.md#production-readiness-and-release-gates) with actual package-consumer, protected failure/cancellation and authorized target-platform/live-resource evidence. Setup, an audited implementation or a local passing suite does not close missing write/RTC/independent-peer/macOS/Linux proof.
