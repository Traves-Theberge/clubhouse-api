# Endpoint coverage and live evidence

The [OpenAPI inventory](../openapi.json) contains 67 HTTP operations: 15 exposed read-only, 21 opt-in HTTP writes and 31 excluded. The [direct audio core](audio.md) is a separate media API, not an MCP tool set or additional upstream HTTP endpoints. Inventory, offline behavior, authenticated HTTP samples, verified effects and live RTC are different evidence classes.

## Evidence to consult

- [Endpoint coverage ledger](../research/endpoint-coverage.json): every HTTP operation, exposure policy, passed offline consumer-test families, observed runtime smokes and remaining live prerequisites. Passed local tests never become live endpoint-success claims.
- [Authenticated smoke artifact](../research/authenticated-smoke.json): 13 prior attempted reads, 11 HTTP 200 outcomes and two failures; two further reads skipped because genuine identifiers were unavailable.
- [Live diagnostics](../research/live-diagnostics.json): bounded safe failure details, without credential values.
- [Client request evidence](../research/client-contracts.txt) and [authentication transport](../research/authentication-transport.json): source provenance and credential evidence, not universal success schemas.

`get_fof_match` returned non-JSON HTTP 404. `get_channel_messages` returned HTTP 400 with business failure and no explanatory message. `house_messages` returned HTTP 200 with only a success flag: this does not prove message retrieval or empty history. Do not upgrade these observations into guessed permissions, missing fields or working endpoint claims.

## Offline verification

`npm run validate` checks the specification; `npm test` exercises local behavior with deterministic fixtures. These can establish request validation, access policy, redaction, cookie handling, error classification, limits and state transitions. They do not establish that an upstream route exists, accepts the request, produces the mocked success fields or commits an effect. Test totals and pass status must come from the actual validation run, not this document or a ledger's implemented status.

Windows native DPAPI behavior has been verified. macOS/Linux backends are implemented, but real vault/login/locked-vault/restart checks remain pending in GitHub issues #1 and #2. Synthetic or mocked vault tests cannot close those gaps. Follow the README's native opt-in instructions on the corresponding host.

### Observed current production-review integration

On Windows x64 / Node 24.19.0 / TypeScript 7.0.2, build/typecheck and validation passed: 67 operations, 15 default reads and 21 opt-in writes. Integrated `npm test`: **213 total, 209 passed, zero failed, four platform-specific skips**.

A real built private tarball installed in a separate ESM app. Its public declarations compiled under strict Node-only ES2023 with vendor declaration checking enabled, and invalid unconfigured HTTP constructor calls failed compilation. Installed stdio MCP resources/tools and direct fail-closed authorization/cleanup ran with zero provider requests. Protected synthetic-session native join spacing passed the real limiter; expired-logical-spacing clock rollback was denied for 5000 ms.

Actual production-bridge cached/debug logging refusal withheld fixture credentials with zero diagnostic stderr; clean service-owned SDK/worklet boot and local cleanup passed. Actual Chromium renderer crash and actual AudioWorklet processor failure surfaced `browser-crashed`/`receive-failed`. The real SDK → receive AudioWorklet → existing native Whisper loopback delivered 37 events, 122880 PCM bytes, 3840 ms and the known offline phrase. Its account/membership/RTC transport were fixtures, not live effects or independent peer evidence.

The exact documented TypeScript consumer compiled and five injected-runtime scenarios exercised cancellation during connect, idle receiving and output drain, plus retained failed cleanup and cleanup rejection. They awaited one cleanup promise without duplicate automatic leave or unhandled rejection; Windows used Node signal-listener events, not claimed catchable POSIX OS signals. Nine documentation files, 111 local links, eight JSON examples and skill frontmatter passed checks.

The ledger's current totals/loopback observation are this run; the migration numbers below remain separate historical observations. No current-review live account calls, native install/model download or microphone capture occurred.


### Observed integrated verification after the strict TypeScript migration

These are historical observed checks, not results for the current integration. Obtain new test totals/pass status from the final actual run. The earlier speech loopback's 37 events/125696 bytes and the later compiled run's 36 events/117770 bytes are distinct observations; neither is live RTC evidence.

- TypeScript 7.0.2: `npm run build` and `npm run typecheck` passed with strict authored-source checking. A separate strict package consumer compiled against the emitted `.d.ts` entrypoints; CLIs, MCP, browser modules and worklets executed from `dist/`.
- `npm test`: 179 total, 176 passed, zero failed, three platform-specific skips.
- `npm run validate`: all 67 operations; 15 default reads and 21 opt-in writes.
- Actual stdio MCP: 15 default HTTP tools or 36 with optional writes, zero audio tools, three resources, readable workflow guide. Corrupt unrelated audio policy did not block startup; obsolete audio calls were rejected without echoing argument values.
- Actual direct factory: `clubhouse-ai/audio` loaded the existing API contract without MCP bootstrap; status and close worked, and an unapproved room was denied before any HTTP or recognition request. `clubhouse-ai/api` remained importable.
- Actual compiled direct audio/transcript pipe: Uint8Array generated speech through real SDK BufferSource and receive AudioWorklet delivered 36 binary PCM events (117770 bytes, 3680.3125 ms) and local Whisper returned “The agent can hear audio and return a transcript.” Stream-relative segment bounds, numeric source inventory, receiving during publication stop, local shutdown and lease release passed. Identity, membership and RTC transport were fixtures; zero Clubhouse requests and no microphone capture.
- Actual compiled operator CLI: isolated-home receive/agent-audio authorization and revocation passed without a microphone grant or remote request. Auth/setup CLI errors withheld private argument values; invalid setup attempted no configuration write or download. The existing private faster-whisper 1.2.1/base installation was reused.
- Compiled production capability bridge loaded nested browser modules, the shared JSON guard and receive worklet with fixture RTC and zero external requests. Separate real-SDK publication accepted a 24 kHz PCM16 WAV, decoded at 44100 Hz, and yielded mono 16 kHz receive frames; this does not implement raw 24 kHz streaming.
- Compiled Swagger UI loaded 67 operations, filtered tags and rendered the required search body/example. Execution controls were absent; POST returned 405 and the session-file route returned 404. The default port was occupied, so this check used an ephemeral loopback port.
- Previous protected reads, Windows credential protection and local headed bridge boot are separate evidence. They do not establish live writes or private RTC effects.

These are observed runs, not guarantees on another account or platform.

### Current-state release acceptance

Use the [production readiness matrix](../README.md#production-readiness-and-release-gates), not inventory completeness, to decide deployment scope. Require an actual private tarball installation in a separate ESM app, public-declaration compilation, correct absolute protected-session pairing, and MCP/direct lifecycle smoke. Checkout self-reference alone is not package-distribution proof. Run meaningful admission, consent, stream-loss, cancellation and uncertain-shutdown regressions after integration; do not label unexecuted changes as passing.

Native recognizer discovery/ancestor guards and launcher/model hashes establish their narrow boundary, not full Python dependency-tree certification. Setup's all-zero model-load probe does not exercise voiced decoding. Bounded worker/browser termination must be observed; a timeout or disconnected transport is not process-exit proof, and unconfirmed local shutdown retains ownership barriers.

Authenticated write release evidence requires approved private disposable resources, verified privacy/participants/roles and observed effects/cleanup. Actual Clubhouse RTC release evidence requires a distinct consenting identity, captured received PCM and independently heard publication, plus authoritative post-subscription stage/control and revocation/fault/leave observations. Native macOS/Linux release evidence requires real login/save/restart, locked/unavailable-vault refusal and cleanup on those hosts. Fixtures, audited guards, SDK boot and the Windows host cannot fill these missing prerequisites.


## Authorized live coverage procedure

1. Read the ledger row and captured request contract. Identify the real resource, required role, expected effect, consent and cleanup before calling anything. Never invent identifiers, guest sessions, tokens or success schemas.
2. Authenticate locally with `npm run login`, inspect `npm run status`, then call `me` successfully. Keep credentials, SMS codes and protected files out of chat/artifacts.
3. Use one bounded read per call, genuine identifiers and returned cursors. Record sanitized HTTP/business outcomes and actual fields; stop on authorization or policy failures rather than filling missing coverage with speculative calls.
4. For a write, obtain action-specific human approval and use only private disposable resources the user controls. `CLUBHOUSE_ENABLE_WRITES=1` enables capability, not consent. Record before/after state and independently observed effect where available; HTTP 200 alone is insufficient. Never automatically retry an ambiguous committed write.
5. Verify cleanup honestly. Network/gate failure means unknown remote state, not successful deletion/leave. Stop local media immediately regardless of remote cleanup.

The user's authorization does not permit third-party follows, invites, notifications, SMS challenges, payments, public-room actions or public Base44 broadcasting. Excluded operations stay excluded; do not weaken policy to achieve a complete-looking table. If an operation requires unavailable identifiers, consent, resources, platform or upstream knowledge, record that prerequisite and leave live verification pending.

The recovered [official private-message UI](https://www.clubhouse.com/_next/static/chunks/3edrecwkm8-iu.js), together with its [public API/enums](https://www.clubhouse.com/_next/static/chunks/2g12grilkkngb.js), passes `privacy_level:"FRIENDS_OF_FRIENDS"`, `is_private:true`, `social_club_id:null` and self plus selected recipients. The contract now permits this explicit null. This resolves the client binding, not authenticated visibility or self-only/empty behavior. No recipient was approved and no safe self-only/cleanup flow was verified, so no conversation creation was attempted. Async conversation creation is not RTC-room creation.


All account HTTP calls share the OS-user fixed-origin gate at `~/.clubhouse-ai/http-policy.json`: one in-flight globally, request starts at least 3,000 ms apart, at most 20/minute and 300/hour rolling, writes at least 10,000 ms apart. Honor persisted 429 cooldown (including non-JSON), actual `Retry-After`, absent-header exponential cooldown starting at 60 seconds and capped at 15 minutes, and valid 503 `Retry-After`. Corrupt policy, clock rollback and incomplete owner information fail closed. No automatic queues/retries/bypass or deletion of live locks.

## Real audio proof remains separate

Public-client inspection proves Agora/PubNub and the 45-second presence cadence. The implemented bridge has local SDK boot/loading and resampling evidence, plus previously observed generated-speech SDK/AudioWorklet-to-offline-Whisper loopback proof using fixture identity, membership and transport. These are not remote RTC success. Authenticated join/stage contracts, live writes and Clubhouse RTC receive/publication remain unverified. A confirmed-private disposable room and consenting independent peer are required to observe actual receive/publication; an offline transport fixture, bridge boot or HTTP join is not that proof. Follow [audio authorization and finite-source conditions](audio.md), and record actual peer-observed sound and captured PCM separately from membership/publishing state.

### Subsequent live privacy investigation

A later read-only run completed 14 authenticated requests across 10 operations (13 via actual MCP), checking profile resolution, cursor advancement, conversation/community identity and search results. No mutations were made.

Fresh feed/capability reads then exposed `is_private:true` on house rooms with metadata explicitly describing access as open to everyone. The prior audio gate accepted that shape in a local reproduction. The fix rejects it with `PRIVATE_ROOM_UNVERIFIED`, zero RTC starts and one cleanup attempt; the positive DM fixture remains accepted. House/friend/friends-of-friends/public/social/club/closed, absent and unknown visibility regressions passed. `dm` is a conservative local supported discriminator, not live creation/visibility proof.

The [primary RTC privacy enum/wrapper](https://www.clubhouse.com/_next/static/chunks/2g12grilkkngb.js) supplies `dm`, `friend`, `friend_of_friend`, `house`; `channel_capabilities.closed` is not a recovered `privacy_level:"closed"` binding. No safe solo-private creation, no-third-party notification behavior or end/delete/status cleanup contract was established. No room was created or joined.

[Agora's join contract](https://api-ref.agora.io/en/voice-sdk/web/4.x/interfaces/iagorartcclient.html) requires unique channel UIDs. This service uses the authenticated account ID; no legitimate secondary Clubhouse-issued identity or independent self-loopback was recovered. A second tab with the same account is not independent peer proof. Actual SDK boot/idle/stop/close passed again, but real Clubhouse publish/receive remains unverified.

