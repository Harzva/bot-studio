# Desktop plugin Host API v1 — implementation in progress

The stable-kernel branch is based on the delivered OpenBot 0.14.4 UI and core.
The new modules below are now composed into the candidate main/preload and
capture/terminal managers. The installed 0.14.4 remains unchanged and is not an
independently updatable desktop-plugin host. A new host build must be frozen after that wiring;
we cannot retrofit new API code into the existing 0.14.4 ASAR identity.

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

Manifest schema: `openbot.desktop-plugin/1`; host API version: `1.0.0`.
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
policy is enforced by the store. The candidate embeds only the publisher public key and scoped catalog endpoint.
The private Ed25519 key stays outside the source tree in an owner-only publisher
directory. Public publication and frozen-package acceptance remain outstanding.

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

## Evidence and remaining closure

`npm run test:desktop-plugins` exercises signed admission, real child processes,
typed brokers, exact version update/rollback, interrupted journal recovery,
failed health, timeout/cancel, owned process cleanup, cross-BOT handles, transport
trust and data retention in isolated internal-disk homes. Those are foundation
checks; fixture plugins do not replace production-plugin or packaged-App evidence.

Capture and terminal production composition, generic UI/tool/approval adapters,
and read-only legacy settings preservation are implemented in the candidate.
Remaining closure: publish compatible independently signed packages/catalogs;
verify actual capture and terminal upgrade/rollback on **one new frozen host**;
then perform the bounded core chat/file/permission/cancel/restart checklist and
formal backup/install. Existing media limitations remain classified separately.
The delivered 0.14.4 App and real profiles are unchanged during this work.

The SuperTerminal worker candidate is now in `plugins/superterminal/`. Its
command-history search/filter executes in the independent process. A typed
native broker retains reviewed PTY/lease/workspace behavior and rechecks host
permission guards on every operation and after awaits. Idle backend leases can
drain during update, while live PTYs block switching. This broker currently
reserves its native backend for the `superterminal` plugin identity; it is not a
generic shared-PTY service for arbitrary plugins. Source checks exercised the
actual worker bytes in an admitted fixture with a native-host double. Production composition and an actual owned PTY test now pass: install/enable,
open/claim/write, repeated Enable without restart, and physical closure after
the core admission gate closes. Public package and frozen-App evidence remain pending.

For the one-time legacy-to-v1 migration, prepare compatible signed plugin
artifacts before replacing the formal host. A failed download must leave the
current host and legacy plugin usable. Preserve settings/media in the full
profile backup; do not reinterpret a legacy receipt as a v1 publisher signature.


## Capture source adapter (0.3.0 candidate)

`desktop-plugin-capture-host.js` now supplies a host-only facade over the isolated
worker. Each operation consumes one host-minted job bound to the BOT, manifest
contribution, process epoch and exact signed release digest. The host checks the
live permission guard before and after native work. Worker acknowledgements are
insufficient: screenshot pixels and native recording sessions must have been
produced by that job and remain host objects. Application-list filtering may
remove entries but cannot invent or change the host-enumerated window records.
Recording guards outlive the short start IPC call, while disable/update fences
still invalidate the package generation. No capture command is replayed.

Reviewed existing platform identity/capture/recording wrappers and the approved
plan/anti-replay state machine are now host source under `src/desktop-native/`.
`provenance.json` records the original hashes. The native Swift/JXA helpers remain
optional signed package files, and exact helper paths are injected by the host.
Timing validation stays host-owned; narration/encoder policy stays in the optional
package and executes through `desktop-plugin-helper.js` in an owned process group.
The helper receives only the particular host-created media request. Main worker
IPC never receives private media paths. Returned paths and structure are checked
before the existing AppDemo hash/copy publication boundary. Node/helper process
isolation still does not defend against arbitrary same-user filesystem attacks.

The actual npm candidate excludes `host.cjs`, Electron classes and legacy demo
entry/approval files. A sealed admission with an ephemeral test signing key ran
the **actual packaged narration helper** to inventory the local voice/FFmpeg
installation, then confirmed physical exit. This is not a narrated film, actual
App recording, production signature or public release check. Source checks use
native-host doubles for capture/recording, actual worker processes for IPC, and
actual owned helper/descendant processes for cleanup. The first missing-OS fixture
failure, npm basename over-inclusion and fixed-tool-path failure remain in research
receipts; no failed result was rewritten as success.

Production composition must provide the real OS identity to store/service and
inject BOT identity from `AppRecording.active.botId` at its trusted backend adapter
(the native legacy owned-window request schema is deliberately unchanged).
AppObservation and AppDemo now forward their host context to the future adapter.
The candidate main.js now initializes the v1 composition and does not load the
old capture manager. It starts enabled workers without replaying commands; optional
store failures retain files and expose an error while ordinary chat can start.
The formal installed App has not yet been replaced. Never instantiate legacy and
v1 capture runtimes together. Only after signed
packages are staged, compose main/preload/UI, freeze one new host and complete the
bounded K4 checks. No formal App or real profile was changed by this source work.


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
