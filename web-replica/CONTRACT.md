# Bot Studio Web Replica (`bot-studio-web`) — Frozen Contract (Step 0)

> Single source of truth in code: [`shared/contract.js`](./shared/contract.js)  
> Node CJS: `const contract = require('./shared/contract.js')`  
> Browser ESM: `GET /shared/contract.js` serves `contract.toBrowserEsmSource()` with `Content-Type: application/javascript; charset=utf-8` so Node and browser share the exact same constants and validators with zero duplicate files.

---

## 1. Network & Process Defaults

- **Default Host**: `127.0.0.1` (loopback only by default)
- **Default Port**: `3182`
- **App Identifier**: `"bot-studio-web"`
- **Runtime**: Pure Node.js (`v24.16.0` verified; zero Electron `app`/`BrowserWindow`/`ipcRenderer` dependency)

---

Use `BOTSTUDIO_WEB_RUNTIME_ROOT` to pin a runtime directory. Fresh macOS installations default to `~/Library/Application Support/BotStudio Web/runtime`. The original managed installation retains its adjacent private runtime. An existing deployment moved to a different source root must explicitly select its prior runtime before startup. The launcher and the CLI share this resolution and support `BOTSTUDIO_WEB_STATE_DIR` for an explicit state directory. With no profile selected the CLI uses the Desktop data, subject to DataGovernor. For testing, use an isolated `--profile`.

## 2. Healthcheck Schema (`GET /api/v1/healthz`)

Public (unauthenticated) liveness & governor summary endpoint. Must NOT leak secrets, API keys, tokens, or raw filesystem paths.

```json
{
  "ok": true,
  "app": "bot-studio-web",
  "version": "1.0.37",
  "profileHash": "a1b2c3d4e5f6...",
  "mode": "ISOLATED_PROFILE",
  "readonly": false,
  "pid": 12345,
  "port": 3182,
  "botCount": 4,
  "spaceCount": 2
}
```

| Field | Type | Constraint |
| --- | --- | --- |
| `ok` | `boolean` | `true` when HTTP server & governor are initialized |
| `app` | `string` | Exactly `"bot-studio-web"` |
| `version` | `string` | Non-empty package/runtime version |
| `profileHash` | `string` | SHA-256 hex prefix/digest of resolved `dataDir` (never raw absolute path on unauthenticated route) |
| `mode` | `string` | One of `ISOLATED_PROFILE`, `LIVE_BRIDGE_PROXY`, `DIRECT_DATA_EXCLUSIVE`, `FENCED_READONLY` |
| `readonly` | `boolean` | `true` iff `mode === "FENCED_READONLY"` |
| `pid` | `integer` | Positive process PID (`> 0`) |
| `port` | `integer` | Bound TCP port (`1..65535`) |
| `botCount` | `integer` | `>= 0` |
| `spaceCount` | `integer` | `>= 0` |

---

## 3. DataGovernor Modes & Desktop Lock Rules

Verified against `~/Library/Application Support/openbot/` and `src/node-instance-lock.js` / `src/cli-bridge.js`:

- **Desktop SingletonLock**: Symlink `SingletonLock -> <hostname>-<pid>` (e.g. `desktop.local-14352`). Alive if `pid` responds to `kill(pid, 0)`.
- **Node Single-Writer Lock**: `agent-plugins/.node-instance.lock` (`0600` regular JSON file `{ version: 1, kind: "openbot-node-home", home, pid, started, platform, hostname, scope, nonce }`) paired with deterministic loopback listener `127.0.0.1:(20000 + sha256(realpath(home)).readUInt32BE(0) % 25000)`.
- **Desktop CliBridge**: `cli-bridge/endpoint.json` (`{ version: 1, port, pid, startedAt }`) + `cli-bridge/token` (never exposed to browser).

| Mode | Condition | `readonly` | Writes Allowed | Behavior |
| --- | --- | --- | --- | --- |
| `ISOLATED_PROFILE` | Explicit isolated `--home` or named `--profile` | `false` | Full local R/W | Uses own `Store`, `Config`, `KeyStore`, `TaskBoard`, `UnifiedCasPackSubstrate` with explicit `dataDir`/`packsRoot`/`stateRoot`. Zero touch to `~/Library/Application Support/openbot`. |
| `LIVE_BRIDGE_PROXY` | Target is desktop `openbot`, Desktop PID is alive, AND `cli-bridge/endpoint.json` + `token` are live & reachable | `false` | Proxied routes only | Proxies supported reads/mutations through Desktop `CliBridge` (`http://127.0.0.1:<port>/v1/...`). Unsupported direct mutations return `409 BRIDGE_PROXY_UNSUPPORTED`. |
| `DIRECT_DATA_EXCLUSIVE` | Target is desktop `openbot` (or shared home), Desktop `SingletonLock` is absent/dead, and `acquireNodeInstanceLock(dataDir)` succeeds | `false` | Full local R/W | Holds `.node-instance.lock` as exclusive writer; releases lock cleanly on shutdown. |
| `FENCED_READONLY` | Desktop `SingletonLock` or `.node-instance.lock` is held by live process without reachable `CliBridge`, OR `--readonly` flag set | `true` | **Zero writes** | All mutating endpoints (`POST`/`PUT`/`PATCH`/`DELETE` except `/auth/*`) return `403 FENCED_READONLY`. Never creates `.bak`, temp files, or lock files. |

### `LIVE_BRIDGE_PROXY` Route Boundary (Verified from `src/cli-bridge.js`)

- **Proxied by `CliBridge`**:
  - `GET /api/v1/bots`, `GET /api/v1/bots/:id` -> `CliBridge GET /v1/bots`, `GET /v1/bots/:id`
  - `GET /api/v1/tasks` -> `CliBridge GET /v1/tasks`
  - `POST /api/v1/tasks/dispatch` -> `CliBridge POST /v1/tasks` (`{ bot, text, workspace, accessMode, requestId, parentThreadId }`)
  - `POST /api/v1/tasks/:id/cancel` -> `CliBridge POST /v1/tasks/:id/cancel`
  - `GET /api/v1/spaces` -> `CliBridge GET /v1/spaces`
  - `GET /api/v1/spaces/:id/messages` -> `CliBridge GET /v1/spaces/:id/messages`
  - `POST /api/v1/spaces/:id/messages` -> `CliBridge POST /v1/spaces/:id/messages`
- **NOT exposed by `CliBridge` (fenced with `409 BRIDGE_PROXY_UNSUPPORTED` in `LIVE_BRIDGE_PROXY` for mutations, or local read-only snapshot if permitted)**:
  - `POST /api/v1/bots/:id/chat` & `POST /api/v1/runs/:runId/abort` (no interactive SSE chat endpoint in `CliBridge`)
  - `POST/PATCH/DELETE /api/v1/bots`
  - `PATCH /api/v1/config`
  - `GET /api/v1/skills`, `GET /api/v1/health/overview`, `GET /api/v1/vaults`, `GET /api/v1/cas/*` (served via read-only inspection or `409`/`501` metadata when in proxy mode).

---

## 4. Authentication & Ticket Flow

- **Bootstrap Token**: Server generates an ephemeral or persisted per-profile bearer secret on startup (never hardcoded, never logged to stdout except optional one-time bootstrap code / URL fragment or local-only bootstrap endpoint).
- `POST /auth/bootstrap` (also `GET /auth/bootstrap` for status `{ ok, bootstrapped, authRequired }`):
  - Exchanges bootstrap secret/token for an authenticated HTTP session (`HttpOnly; SameSite=Strict; Path=/` cookie and/or bearer token view).
- `POST /auth/ticket`:
  - Requires authenticated session/bearer.
  - Mints a short-lived (e.g. 30s), single-use opaque ticket `{ ok: true, ticket, expiresAt }` for `GET /api/v1/events?ticket=...` and L3 frame loads so long-lived bearer tokens never appear in URL query strings or browser history.

---

## 5. REST Endpoints (`/api/v1/*`)

All `/api/v1/*` endpoints except `/api/v1/healthz` require authentication (`Authorization: Bearer <token>` or valid session cookie). All error responses use `{ ok: false, code: string, message: string }`.

| Method(s) | Path | Purpose | Readonly (`FENCED_READONLY`) |
| --- | --- | --- | --- |
| `GET` | `/api/v1/healthz` | Public liveness & governor summary (schema above) | Allowed |
| `GET` | `/api/v1/session` | Current authenticated session, CSRF/auth info, active `botId`/`spaceId`, governor summary | Allowed |
| `GET`, `POST` | `/api/v1/bots` | List bots (`bots[]` summary/projection) / create bot | `GET` ok; `POST` -> `403` |
| `GET`, `PATCH`, `DELETE` | `/api/v1/bots/:id` | Bot detail (sanitized) / update settings / delete | `GET` ok; `PATCH`/`DELETE` -> `403` |
| `POST` | `/api/v1/bots/:id/chat` | Start chat turn (`{ text, attachments?, requestId? }`) -> `202 { ok: true, runId, botId }` (streams via `/api/v1/events`) | `403` (`409` in `LIVE_BRIDGE_PROXY`) |
| `POST` | `/api/v1/runs/:runId/abort` | Abort active chat/execution run -> `{ ok: true, runId, aborted }` | `403` (`409` in `LIVE_BRIDGE_PROXY`) |
| `GET` | `/api/v1/spaces` | List personal & organization spaces | Allowed |
| `GET`, `POST` | `/api/v1/spaces/:id/messages` | List messages (`?sinceSeq`, `?limit`) / post message (`{ text, requestId?, targetBot? }`) | `GET` ok; `POST` -> `403` |
| `GET` | `/api/v1/tasks` | List tasks (`?botId`, `?status`, `?limit`) | Allowed |
| `POST` | `/api/v1/tasks/dispatch` | Dispatch task (`{ bot, text, workspace?, accessMode?, requestId? }`) -> `{ ok: true, task }` | `403` |
| `POST` | `/api/v1/tasks/:id/cancel` | Cancel task -> `{ ok: true, task }` | `403` |
| `GET` | `/api/v1/skills` | Skill center catalog (`buildSkillCenterCatalog` / `readSkillLinks`) | Allowed |
| `GET` | `/api/v1/health/overview` | Fleet & provider health overview (`BotHealthCenter` + `bot-health-views.js`, secrets scrubbed) | Allowed |
| `GET` | `/api/v1/vaults` | Studio vaults list (`StudioVaults.list()`) | Allowed |
| `GET`, `PATCH` | `/api/v1/config` | Masked config view (`Config.view()`, NEVER plaintext keys) / update allowed config fields | `GET` ok; `PATCH` -> `403` |
| `GET` | `/api/v1/cas/packs` | List installed/verified CAS packs (`UnifiedCasPackSubstrate` / `McpUiPackResolver`) | Allowed |
| `GET` | `/api/v1/cas/slots` | Registered L2 read-only slots (`PluginSlotBus`) & L3 sandboxed slots (`SandboxedSlotHost`) | Allowed |
| `GET` | `/api/v1/cas/packs/:packId/frame` | Serve verified L3 slot/card HTML with strict CSP headers (`nosniff`, `no-referrer`) | Allowed |
| `GET` | `/api/v1/governor/status` | Detailed `DataGovernor` state: mode, lock holders, bridge reachability, `profileHash` | Allowed |
| `GET` | `/api/v1/events` | Single global multiplexed SSE stream (ticket or session auth) | Allowed |

---

## 6. Single Global Multiplexed SSE (`GET /api/v1/events`)

- **Content-Type**: `text/event-stream; charset=utf-8`
- **Auth**: Single-use `?ticket=<ticket>` (from `POST /auth/ticket`) or valid session cookie / Bearer header.
- **Replay**: Supports `Last-Event-ID` header or `?sinceSeq=<int>` query param against bounded ring buffer.
- **Frame Format** (every `data:` JSON payload + `id: <seq>` + `event: <topic>`):

```json
{
  "seq": 42,
  "ts": 1796605353698,
  "topic": "chat.delta",
  "runId": "run_01J...",
  "botId": "bot_...",
  "spaceId": null,
  "payload": { "delta": "Hello", "messageId": "msg_..." }
}
```

- **Canonical `topic` values**:
  - `hello`, `heartbeat`
  - `chat.delta`, `chat.done`, `chat.error`, `chat.aborted`
  - `run.status`, `task.updated`, `space.message`, `bot.updated`
  - `health.updated`, `governor.changed`, `slot.toast`

---

## 7. Wave 3 L3 Sandboxed Slots (`openbot.slot.v1`)

Enforced identically to `src/sandboxed-slot-host.js` and `src/sandboxed-slot-bridge.js`:

- **Iframe Attribute**: MUST be exact `sandbox="allow-scripts"`.
  - Any additional token (`allow-same-origin`, `allow-top-navigation`, `allow-popups`, `allow-forms`, `allow-modals`, `allow-downloads`, etc.) MUST be hard-rejected (`SANDBOX_ATTRIBUTE_FORBIDDEN`).
- **CSP**:
  `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
- **Transport**: `MessageChannel` JSON-RPC `2.0` (`protocol: "openbot.slot.v1"`), `MAX_RPC_PAYLOAD_BYTES = 65536` (64 KiB).
- **Guest -> Host RPC Allowlist** (6 methods only; fail-closed permission check before execution):

| Method | Required Permission | Params Schema |
| --- | --- | --- |
| `slot.getTheme` | `slot.read.theme` | `{}` |
| `slot.getWorkspaceSummary` | `slot.read.workspaceSummary` | `{}` |
| `slot.emitToast` | `slot.emit.toast` | `{ message: string(1..240), tone?: "info"\|"success"\|"warning"\|"error" }` |
| `slot.storage.get` | `slot.storage.isolated` | `{ key: string(1..128) }` |
| `slot.storage.set` | `slot.storage.isolated` | `{ key: string(1..128), value: string(<=8192) }` |
| `slot.storage.delete` | `slot.storage.isolated` | `{ key: string(1..128) }` |

- **Host -> Guest Lifecycle Methods**: `mount`, `resize`, `themeChange`, `dispose`.

---

## 8. Step 0 Pure-Node & Homedir Caching Audit Summary

Verified by `web-replica/verify/step0-probe.js` under Node `v24.16.0` (report saved to `evidence/step0-probe.json`):

1. **All 21 core modules load cleanly in pure Node** with `electronLoadedAtRequire === false`.
2. **Require-time `os.homedir()` caching**:
   - 18 of 21 modules do NOT call `os.homedir()` at top-level `require()` time.
   - Three modules (`src/studio-vaults.js`, `src/external-executor.js`, `node/execution.js`) transitively require `src/magpie-session-index.js` (`DEFAULT_MAGPIE_INDEX = path.join(os.homedir(), '.cache', 'magpie', 'sessions.json')`) and `src/agent-memory-migration.js` (`DEFAULT_GROK_STORE = path.join(os.homedir(), 'Library', 'Application Support', 'Grok Bot', 'sand-client-persistence')`), which evaluate `os.homedir()` at `require()` time. Neither touches `Application Support/openbot`, and neither affects explicit `dataDir`/`home` injection.
3. **Call-time `os.homedir()` vs `os.userInfo().homedir`**:
   - Note that when `HOME` is overridden in a subprocess environment, `os.homedir()` follows `process.env.HOME`, whereas `os.userInfo().homedir` (used by `src/vault-history-library.js`) resolves the OS user home (`/Users/mac`).
   - `src/cli-bridge-client.js` (`DEFAULT_HOME()`), `src/unified-cas-pack-substrate.js` (`defaultPacksRoot()`, `defaultStateRoot()`), `src/mcp-ui-pack-resolver.js` (`defaultPacksRoot()`), and `node/runtime.js` (`opts.home`) fall back to `os.homedir()` only when explicit path arguments are omitted.
   - **Rule for Step 1+**: Every `ISOLATED_PROFILE` server instance MUST pass explicit `dir` / `dataDir` / `home` / `packsRoot` / `stateRoot` arguments so call-time defaults are never hit; `DataGovernor` probing Desktop `openbot` MUST pass explicit desktop `home` (using `os.userInfo().homedir` or explicit `--desktop-data-dir`) to `resolveClient({ home })`.
4. **Re-planning verdict**: **No re-planning needed.** Zero modules cache `Application Support/openbot` at `require()` time.

### Isolated Web release drain (candidate)

The process owner may opt in with `--release-drain` on an explicitly named
loopback profile. This option is incompatible with seeding a desktop profile or
installing the desktop shortcut. There is no HTTP endpoint for this operation.

A release controller must verify the running process's exact identity, profile
and opt-in before signaling it. For the identified PID, a release-specific
request closes admission for new mutations without aborting accepted writes.
New mutations receive `503 WEB_RELEASE_DRAINING`; they are not replayed.
An optional native lane must explicitly prove that it has no in-flight or
unconfirmed execution receipts. The process emits `release-drain complete`
only after closing Web and native resources. Require that receipt and a clean
exit from the same launch before replacing code. A busy refusal after the
five-second admission drain reopens admission in that same process. A timeout,
unexpected exit, missing receipt, or misbound/replaced PID never authorizes a
release. Do not fall back to force-stopping or the former liveness-only script.

This contract covers isolated startup/stop, not promotion to the formal Web
profile, native schema downgrade, or Desktop/App installation.
