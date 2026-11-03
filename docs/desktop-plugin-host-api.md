# Desktop plugin Host API v1 — OpenBot 1.1.0 candidate

This checkout adds Host API 1.1.0 for the optional BotBar 0.1.0 plugin. It is an
isolated candidate based on the delivered 1.0.0 below; it has not replaced the
formal App or published a BotBar catalog. See `docs/botbar-upgrade.md` for its
artifacts, bounded validation and integration steps.

OpenBot 1.0.0 establishes desktop Host API 1.0.0. The core, original UI,
user data, native authority and cancellation stay in the host; compatible desktop
features are distributed through signed, independently versioned plugins.
Capture 0.3.1 and SuperTerminal 0.2.1 are publicly released and installed locally,
initially disabled. Open Settings → App Connections → Desktop Plugins to enable,
check updates or roll back. Installation never starts a recording or terminal.

Ordinary feature changes should target the plugin contract. Core 1.x still needs
patches for security, data correctness, OS/ABI changes or missing host authority;
this is a stable API commitment, not a promise that the core binary never changes.
The existing merged desktop functions and Agent HUD avatars are retained. Separate
IME/reply speech, ESP32 voice and media enhancements remain independent work;
no experimental branch has replaced the personal desktop core.

Release evidence is in `research/stable-kernel-20261024/` in the workspace:
`package-checklist.json`, `package-evidence-bridge.json`, `release-check.json`,
`installation.json`, `formal-plugin-installation.json` and `formal-startup.json`.
Final package source: `59c5c9ccecf438682aa275f01c150bf02b079139cec4139dabdafc49a4041361`.
ASAR: `0ab5cd5c0a86fa0906332f5f1c06b256e29db6f1934b31ea057120ca8f2d8564`. Mac arm64, ad-hoc signed; not notarized.

The bounded core check includes real chat/file reading and permission cancellation,
actual plugin update/rollback on an unchanged final ASAR, native broker status,
normal quit/reopen and preserved data. Unaffected previous-package evidence is
explicitly bridged by 1335 unchanged runtime files; main.js only changed the plugin
network transport. Worker crash tests use actual subprocesses with a typed native
broker double. This is not a claim that every App or media scenario passed.
Known limits remain: permission-card/event-text P2 presentation issues, partial
Panel JSON viewport, unfinished window-loss/Calculator narration evidence, and
unimplemented PiP/multi-recording/fps-resolution selection.

## Boundary

The host owns BOT identity, workspace/permission checks, user approval, task
cancellation, media attachments, persisted plugin state, native handles and UI.
Plugins run in separate Node processes. Their `createPlugin({apiVersion})` export
returns `invoke(method, input, context)`, with optional `health()` and `close()`.
Preparation and health receive no broker. An invocation receives a signal and
`context.call(service, input)`. It never receives an Electron object or a host
function serialized as code. The host validates the contribution input and both
directions of each broker operation. Broker requests require both a manifest
capability and the current host invocation's explicit capability approval.

This is **fault isolation, not an OS security sandbox**. Publisher-authorized
JavaScript still runs as the local user. Child environment credentials and Node
injection variables are omitted, native addons are disabled, memory/output/IPC
are bounded, but those restrictions do not make malicious Node code safe. Only
trusted signed publishers may supply executable plugins. Native PTY/Electron
operations remain in reviewed host brokers. Native helpers must match their
signed manifest digest and remain owned by host cleanup.

`desktop-plugin-resources.js` retains host-only objects behind random handles.
Handles bind plugin ID, process epoch, resource kind and BOT ID. A new epoch or
another BOT cannot use them. Host adapters must call `assertCurrent()` immediately
before side effects and after awaits, observe cancellation, and register physical
cleanup with `own()`. A worker result is not proof that native cleanup completed.

## Manifest and catalog

Manifest schema: `openbot.desktop-plugin/1`; host API version: `1.1.0`.
Existing `^1.0.0` plugins remain compatible. BotBar requires `^1.1.0`; the 1.0
host correctly refuses it because that version has no native BotBar broker.
`desktop-plugin-contract.js` is the executable schema. All top-level fields are
required: `id`, `name`, semantic `version`, non-wildcard `hostApi`, `platforms`,
`architectures`, `minimumOS`, `runtime`, built relative JavaScript `entry`,
`dataVersion`, `capabilities`, `contributions`, and `nativeHelpers`.

Runtime is `node-process` with an explicit Node semver range and
`nativeAddons:false`. Contributions are data-only tools, actions, settings and
panels; each declares a stable ID, title, method, input schema and capabilities.
Inputs use a bounded JSON-schema subset with enumerated object properties and
`additionalProperties:false`, plus up to four bounded `anyOf` alternatives for
typed nullable values. No HTML, script strings, arbitrary renderer module
imports or executable validation expressions are accepted. The generic `desktop_plugin` tool and trusted renderer contribution bridge
register these four data surfaces. Every invocation binds a BOT workspace, exact
release and process epoch before approval; version/identity changes invalidate it.
Existing capture jobs and command reruns retain their richer dedicated tool flows.

Catalog schema: `openbot.desktop-plugin-catalog/1`. An Ed25519 signature covers
canonical JSON `{schema,keyId,payload}`. The trust record binds key, publisher,
channel, plugin IDs and HTTPS artifact origins. Payload carries a monotonic
sequence, issue/expiry times, releases, minimum versions and exact revoked
identities. A release signs its manifest, package name, archive size/SHA and DSH
bundle SHA. The downloader checks all redirects, length and digest; the existing
DSH installer validates and seals a built package without executing it.

New admission needs an unexpired catalog. Offline use of an already admitted
version verifies its original signature at admission time, current accepted
revocation policy, compatibility, receipt, manifest and complete bundle bytes.
Expiry alone does not break an installed offline plugin. Updated revocation
policy is enforced by the store. The host embeds only the publisher public key and scoped catalog endpoint.
The private Ed25519 key stays outside the source tree in an owner-only publisher
directory. Public catalog and archive byte verification are recorded in the release evidence.

## Updates and recovery

`desktop-plugin-store.js` keeps immutable `id@version@bundleSHA` versions and an
owner-locked, revisioned state file. Commits use temporary owner-only files,
file fsync, atomic rename and directory fsync. State edits outside the writer
and stale approval revisions are refused. Approval binds the exact release
digest, capability list and operation, not merely a visible version label.

`desktop-plugin-service.js` serializes lifecycle mutations. It refuses an update
while that plugin has active calls or resources; the user first stops/disables
its work. The transition journal then records prior active/previous pointers,
enabled intent, candidate and new epoch. Candidate preparation runs without
privileged broker access; old runtime cleanup precedes commit. Only after durable
active/previous commit and known-good finalization can the worker receive work.

Failure restores the previous version and enabled intent, starting only an idle
runtime. Restart recovers an unfinished prepared/committed journal to the prior
pointer. It never repeats a user tool call, shell write, click or recording start.
Rollback requires an explicit known-good target and new approval. Data schema
changes are refused until a separate backup/migration/recovery protocol exists.
User data is never removed as a side effect of update or rollback.
Uninstall disables and physically closes that plugin, then removes its executable
registration. Previously verified packages remain an inactive recovery cache;
using them again requires fresh activation approval. A future cache-purge action
must be distinct from removal of the user's media/settings.

Each invocation has a deadline and generation fence. Cancel/crash/hang closes
the worker process group and its registered native resources; late IPC cannot
publish successful results. Failed physical cleanup stays failed and can be
retried. Repeated failures request safe start for that version without deleting
chats or plugin files. No automatic command replay or crash-restart loop exists.

## Production adapters

BotBar adds `botbar.status`, `botbar.show`, `botbar.hide` and `botbar.configure`,
with the capabilities `botbar.read`, `botbar.display` and `botbar.configure`.
Only the `botbar` plugin identity with a current local BOT scope may invoke them.
The worker sees window summary counts and preferences only. The host's sandboxed
renderer receives a bounded projection of local-profile BOT names, avatars and
activity, excluding hidden BOTs, transcripts, paths and credentials. Its navigation
IPC checks the owned main frame and current plugin epoch on every request.
The window is a host-owned resource: disable, update, rollback, uninstall and
worker failure release it. Dragging blocks an update; stopping the plugin cancels
the drag. The native shell is part of the Host API implementation, so changing its
rendering or OS window behavior still requires a reviewed host patch.

Capture runs in a separate Node worker. Host-minted jobs bind BOT, contribution,
process epoch and signed release. The host checks scope and permissions before
native operations and after awaits, and owns physical helper cleanup. Only the
matching media job may attach a result. The published package excludes legacy
host entrypoints and Electron classes. Native handles remain host-owned.

The SuperTerminal worker owns history filtering/search and contribution policy.
A typed host broker retains PTY/workspace/lease checks on each operation. The
native backend is currently reserved for the `superterminal` identity; it is not
a shared PTY service for arbitrary plugins. Live PTYs block switching; repeated
Enable does not restart a healthy worker. Source checks include real owned PTY
cleanup; packaged GUI checks use a read-only broker query, not a new shell job.

Main initializes only the v1 plugin host and reads legacy metadata without loading
legacy JavaScript. Optional store failure keeps original files and reports an
error while ordinary chat starts. Plugin failure never authorizes command replay.

## Production lifecycle and migration

`desktop-plugin-manager` is shared by UI and tool adapters. Preparation stages
verified bytes without executing a command and returns a five-minute, one-use
proposal. The explicit confirmation consumes that exact version/capability/state
proposal; cancellation, changed state or a replayed nonce cannot activate it.
Catalog discovery and downloads observe cancellation and normal quit. Repeated
Enable preserves a healthy worker and live PTY. UI/network errors never reset
the user's plugin store.

The legacy detector reads only bounded regular metadata; it never imports old
JavaScript. Original terminal defaults, per-BOT settings, recording media and
legacy bundles stay at their existing paths. A detected legacy install is shown
as requiring a compatible signed package, not as an admitted v1 installation.
Installation starts disabled and enabling remains explicit. Before formal host
replacement, stage the required signed artifacts and preserve a full profile/App
backup so any failed download leaves the old App usable. No destructive plugin
data migration is currently allowed.

## Publisher operations

`scripts/desktop-plugin-release.cjs pack SOURCE OUTPUT URL_PREFIX` produces an
npm archive, checks its manifest/helper bytes and emits a release descriptor.
Run the package's reviewed manifest builder first; packing itself ignores scripts.
`sign KEY TRUST SEQUENCE OUTPUT RELEASE_JSON...` signs a bounded-lived catalog
only when the private key matches the host's public trust record. It performs no
upload or installation. Never commit private keys or rewrite a published version.
Catalogs expire within 31 days; publish a higher sequence to renew or revoke.
Expiry stops new admission while already admitted versions remain usable offline.
Keep the signed descriptors and original archives for rollback.
