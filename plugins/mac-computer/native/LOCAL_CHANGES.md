# OpenBot native helper provenance and local adaptation

This directory vendors the complete `packages/experimental/cua-macos/native` tree from
DeepSeek Harness commit `687f282e8625c6b8d11ff58211a90524be2e4317` (MIT), not a Codex
or Sky binary. `LICENSE.deepseek` is the upstream repository license.
`LICENSE.cua-driver` and `upstream.json` retain the upstream Cua attribution.
`provenance.json` records original Git blob IDs, original SHA-256 hashes and bytes;
modified files also record their delivered hash. The additional files are listed
separately. No unpinned package dependency is required by `Package.swift`.

`patches/0001-window-scoped-keyboard.patch` records the original keyboard/window adaptation.
The optional OCR and continuous-clock additions below are recorded by the exact
delivered source and test hashes in `provenance.json`.
The original native README and protocol generator are retained for reference;
do not rerun that generator without retaining the local schema changes.

## Keyboard scope

`typeText` and `pressKey` require the host-only positive UInt32 `expectedWindowId`.
The serial AX worker verifies the retained process identity, window ownership,
the application's focused window and keyboard recipient before each ordinary
keyboard event. It also requires both WindowServer's uncached foreground PID and
system-wide AXFocusedApplication PID to match the selected process. The exact
target CGWindow must exist, belong to that process, be on-screen and have known
current-Space membership. The application's AXFocusedWindow must equal the target.
Unknown or background state rejects with `FOREGROUND_REQUIRED`; no implicit
activation is performed. A focus/recipient change stops subsequent input. Cleanup still
releases keys/modifiers already pressed by that call to the original PID.
`WINDOW_CHANGED` includes `inputDispatched`; when any event was posted,
`actionApplied` is null and `outcomeUnknown` is true. The host must observe again,
never automatically retry an action whose outcome is unknown.

The host may separately expose approved explicit `activate({appHandle, windowId})`.
This extends upstream's application-only activation with an optional exact window:
it verifies ownership, restores that AX window if needed, and performs AXRaise.
It never substitutes another window. Activation and raise execute once; bounded
read-only polling (20 waits of 50 ms, still subject to request/AX deadlines) checks
foreground process, system keyboard recipient, exact AX focus and target visibility/Space.
Unconfirmed postflight raises
`FOREGROUND_REQUIRED` with unknown outcome when any activation/raise was requested.
The existing foreground before/after receipt remains available on success, and
`verified:false` still means the application's intended semantic result is unverified.
An exact activate skips AXRaise when all strong foreground evidence already
matches, both initially and when checked after the one application-activation
request. Only scoped activate classifies the actual AXRaise action's unsupported
results (`attributeUnsupported`, `actionUnsupported`, `notImplemented`) for
read-only postflight confirmation. Such a result is never itself success: the
same strict final foreground proof must pass, or activation fails. The receipt's
`raiseUnsupported` records that case. No activation/raise is retried. Unsupported
preparation/attribute reads, permissions, communication errors and stale targets
retain their errors; explicit snapshot AXRaise retains the upstream behavior.
Foreground rejection messages include only target/observed numeric process/window
IDs, visibility/Space booleans (or `unknown`), with before/after observations for explicit activation. They
do not include other applications' names, titles, content or accessibility trees.

The receipt keeps `frontWindowId`/`frontWindowPid` as global window Z-order
diagnostics only. A foreign overlay can sort ahead of the application accepting
keyboard input, so these fields are not keyboard/activation acceptance gates.
Acceptance instead requires `frontPid == systemFocusedPid == targetPid`,
`focusedWindowId == targetWindowId == requestedWindowId`, `targetWindowPid == targetPid`,
and both `targetWindowIsOnScreen` and `targetWindowOnCurrentSpace` strictly true.
Missing or unknown values are refused. Apple defines
[AXFocusedApplication](https://developer.apple.com/documentation/applicationservices/kaxfocusedapplicationattribute)
as the application currently accepting keyboard input; CoreGraphics window
stacking order is not a substitute for that system focus signal.

These checks reduce cross-window input races; they cannot make macOS focus
observation and asynchronous PID event delivery atomic. An application can change
focus between the check and event consumption. Cleanup release events intentionally
do not require the old focus. This is not a system-enforced per-window sandbox.
Application authorization, tool approval, task ownership and operation allowlists
remain the OpenBot host's responsibility. Raw native methods are not exposed to models.

## Build and offline verification

From the repository root, run `node scripts/build-mac-computer-native.mjs`.
The script verifies the source manifest, uses an existing Swift 6 toolchain and
macOS SDK, and creates an isolated `/private/tmp/ob-mac-build-*` directory for
SwiftPM outputs and caches. It prints JSON containing `helperPath`, hash and build
evidence paths. `--test` also runs the upstream Swift unit tests and local input
guard fixtures. `--output /absolute/path` copies to a new destination only; an
existing file is never overwritten. Toolchain/SDK overrides are explicit process
environment variables (`OPENBOT_SWIFT_PATH`, `DEVELOPER_DIR`, `SDKROOT`). No Xcode
license is accepted, global developer selection changed, package downloaded, or
GUI launched by the build script. The build targets the current architecture;
it does not claim to be universal or notarized.

The new keyboard tests capture constructed CGEvents through an injected poster;
they never post input. Upstream clipboard tests use independent named pasteboards,
never the user's general clipboard. All other upstream unit tests exercise data,
socket or isolated filesystem fixtures. Real GUI acceptance is a separate step.

## Host transport

`DshMacClient({helperPath}).request(method, params, {signal, timeoutMs})` uses
`--ensure-shared` plus the supported authenticated-by-OS Unix socket handshake.
The runtime identity is the helper SHA-256, with an owned real 0700 directory and
0600 socket. The upstream stdio diagnostic proxy is deliberately not used because
it cannot receive cancellation while waiting for the current reply.

The client admits one request per connection, bounds JSONL frames/queues/startup,
and sends `{type: "cancel", id}` for active cancellation. It waits for the native
response before advancing the queue; a late successful response after cancellation
is still reported conservatively as cancelled with unknown outcome. `close()`
cancels active work, half-closes the socket and waits for native cleanup EOF.
Failure to confirm cleanup poisons the connection. The transport never retries
an action, and it never kills a shared service that may serve another client.


## Candidate semantic text guard (not installed)

Explicit `semanticText: {snapshotId, elementIndex}` is optional only on `typeText` and `pressKey`, with mandatory `expectedWindowId`. Capability `semanticTextInput` version 1 permits type and unmodified left/right only. Insertions reject Unicode categories Cc/Cf/Zl/Zp. Pointer operations, commands, traversal and the legacy strict path do not gain any exemption.

The original observed AX reference and immutable semantic facts survive later reads in a 32-entry, consume-once, monotonic <=60-second cache. Immediately before first native event, full target fields use exact UTF-16 code-unit equality, raw CFStrings must be well formed, and native process/executable/window/focus/geometry/permission/unlocked checks hold. Subsequent normal events continue authority/focus/geometry checks while allowing self-generated text/selection changes. Existing necessary held-key releases remain after partial failure; further text/down events stop and outcome stays unknown.

`focused` is a structured boolean from AX reference equality, never parsed from displayed tree text. `valueComplete` means the complete current AXValue response was read without truncation and validated as UTF-16, bounded to 200,000 code units; it does not assert visual/document completeness. Unknown or secure subroles reject. Only AXEnabled attributeUnsupported may be null/unsupported; noValue, notImplemented or generic failure stay unavailable.

This candidate was built/tested only on the verified SanDisk APFS volume using per-run scratch/cache/TMP. See sibling `build-evidence.json`, `protocol-contract.json` and provenance verification. Pure native event-construction tests inject a poster; no helper or physical GUI event was launched. Real native acceptance remains separate.

## Optional OCR and sleep-inclusive clock (AppUse candidate)

`screenshot` retains its existing behavior unless the host passes `includeOCR:true`
and a fresh opaque `observationNonce` (1–128 ASCII token characters). Apple Vision
recognizes only the decoded bytes of the same returned PNG; it never takes another
screen read or activates a window. Recognition runs off the main and AX executors,
uses accurate recognition without language correction, and honors cancellation
through `VNRequest.cancel()`, discarding late results before releasing the native
request. The existing helper deadline still applies. Vision availability is
negotiated through `getCapabilities.features.ocr`; unavailable recognition is
`UNSUPPORTED`, never a silent fallback. There are no npm or third-party Swift
dependencies. The system Vision framework is compiled conditionally; recognition
objects and image decoding are created only for requested OCR.

The screenshot and OCR receipt share `imageSha256` over exact PNG bytes. OCR line
bounds use top-left-origin image pixels, not window points. The host nonce is
correlation, not an authorization token. An optional native `snapshotId` is checked
against the retained same-window AX snapshot before and after recognition. The host
must still compare fresh AX/window state around the capture and bind its own
one-use snapshot. OCR output is capped at 2,048 lines and 262,144 Swift characters;
recognized omissions or overflow set `complete:false` and `truncated:true`.
`complete:true` means no known extraction/cap truncation, never that all UI text
was found or recognized correctly. Confidence is raw Vision confidence, not an
identity, draft, IME or sending guarantee. Recognition failure returns a failure
without a partial trusted screenshot/OCR receipt. Input dimensions are bounded to
32 million pixels and 24 MiB encoded bytes.

Host-only `getContinuousClock({})` and the capability reply's `continuousClock`
return a fresh `mach_continuous_time` sample in `continuousMilliseconds`,
`includesSleep:true`, the kernel `kern.bootsessionuuid` as `bootId`, and a helper
process UUID as `sessionId`. Missing boot identity/timebase returns `UNSUPPORTED`.
Boot ID, not helper session ID, owns cross-helper continuity; separate tick helper
processes can share a boot. The host must enforce watch instance lifetime across
host restarts, never restore an old watch, and reject changed boot IDs or regressing
samples. The native clock neither creates a deadline nor extends a watch. Offline
tests cover conversion, wire admission, image digest/coordinates/caps, malformed
inputs, cancellation and OCR over a generated in-memory text PNG. They do not read
apps, the desktop or user chats and do not prove real WeChat compatibility.


## Passive screenshot isolation (AppUse v5 candidate)

Host-only `passiveScreenshot` accepts exactly `appHandle`, positive `windowId`,
`observationNonce` and `includeOCR:true`. It rejects all `snapshotId` fields. The
worker dispatches this method before active `observeSession`, `validateIdentity`
and `coordinateWindow` helpers. Its preflight and postflight read only the
retained process birth, executable/signing authorization, unlocked session,
screen-recording preflight and CG/WindowServer visibility. They never access
target AX, activate/raise/show/launch a window, create an input snapshot, or write
`observedWindowBounds`. Native snapshot admission rejects `passive:` IDs for
active operations. Input-state audit hooks and dependency injection are internal
Swift test seams, not wire operations or model capabilities. Existing generic
`listWindows` retains its closed-window snapshot pruning; a passive host must use
a fresh fixed read-only child as required by v5.

Passive visibility requires the selected PID already foreground, exact owned
window on-screen in its current ordinary Space (verified type 0), and the entire
window within one active display. Hidden/minimized/off-screen, fullscreen/unknown
Space, background, missing metadata and any visible upper CG rectangle with
positive-area overlap fail closed. Every window layer/PID/alpha participates;
no translucent overlay exception exists. WindowServer membership/front-process
queries reuse the existing read-only SkyLight adapter; Space type is additionally
read through `SLSCopyManagedDisplaySpaces`/`CGSCopyManagedDisplaySpaces`. Missing
SPI or type remains unsupported. The ordered visible-window geometry collection,
Space, authorization digest and target geometry must match around capture/OCR.
The shared SCK body repeats the CG-only check immediately before image capture
and on its image callback. These are conservative bounded observations, not a
guarantee against every transient UI change. Multi-display-spanning windows are
refused conservatively. Real system compatibility remains to be tested.

The same `WindowCapture` and `WindowOCR` implementations produce the PNG and OCR.
The passive result adds `mode:"passive"`, `inputEligible:false`,
`passiveObservationId:"passive:" + observationNonce`, `capturedAt` (receipt-time
ISO UTC) and `provenance` with CG/SCK source, exact PID/window, decimal process
birth, executable authorization ID, current Space, foreground/visible flags and
explicit conservative-visibility scope. No AX tree, active `snapshotId`, or OCR
`snapshotId` is returned. OCR completeness retains the limitations above. This
remains a local visible-window observation, not verified chat/account identity or
a server-authenticated message.

Native total passive operation budget is capped at 10 seconds and the SCK capture
target at 5 seconds (or lower configured limits). After cancellation/timeout,
passive capture retains its native scheduler slot until the actual SDK callback
finishes; its late image is discarded. Active capture cancellation semantics are
unchanged. Vision cancellation already waits its actual recognition work. A
never-returning system callback requires the host's bounded helper termination
and verified reap before releasing its shared lease, otherwise the host fuse.
The 10-second work budget is never permission to release a still-live helper.
Offline tests exercise exact protocol/ID isolation, zero targetAX/input/focus and
active-state-write audit counts with AX permission configured enabled, retained
old snapshots, visibility/Space/authorization/process/permission drift, synthetic
PNG capture+Vision receipt, and held callback cancellation/timeout cleanup. No
real app/desktop/WeChat window was observed or controlled for these checks.


## Metadata-only handoff readiness (AppUse v7 candidate)

Host-only `passiveReadiness({appHandle,windowId,observationNonce})` dispatches before
`observeSession` and returns only `kind:"passive-readiness"`, `mode:"passive"`,
`inputEligible:false`, `ready`, `reason`, the echoed nonce,
`target:{windowId,pid,processBirth:{seconds,microseconds},authorizationId}` and
`clock`. It never constructs a capture outcome, invokes SCK/Vision, reads target
AX, activates/inputs, or creates/refreshes active qualifications. Its capability
is `features.passiveReadiness` with `supported`, `hostOnly`, `inputEligible:false`
and `noPixels:true`; support requires the existing native continuous clock. It
is absent from `modelMethods`. No image, OCR, title/body, snapshot ID or passive
observation ID is returned.

The clock is sampled first at native method entry, before permission, signing or
CG metadata work. It is the existing sleep-inclusive `mach_continuous_time`
receipt with the same boot/helper-session identities as `getContinuousClock`;
the reply does not resample at completion. The metadata reader and target
process/signing checks are the same ones used by passive capture. Session and
screen permissions are checked both before and after metadata, and the retained
process birth is revalidated after the reader returns. Identity, Space, full
display containment and every visible-window geometry record are validated even
when another application is in front. Only known `FOREGROUND_REQUIRED` or
`OCCLUDED` become `ready:false`; ready uses `reason:"READY"`. Unknown foreground
PID/visibility, malformed provenance, process/window/Space drift, permission
revocation, locking or cancellation remain terminal errors.

The nonce is bounded typed correlation, not a native approval credential. The
trusted host owns the approval semaphore, one-use capture authority, per-Bot
child slot and 20-second/40-probe handoff/FIFO deadline. No duplicate native
approval/secret store was added. Readiness does not consume the nonce, reserve
focus, extend old snapshots, or authorize capture/input. After a ready hint, the
host must still acquire its original FIFO lease and execute at most one capture
attempt under the existing 10-second budget and complete native rechecks.
Native connection bookkeeping/metadata scheduling is distinct from the tested
zero writes to active input qualification.

Offline tests drive the actual worker dispatch with the same injected CG/process/
permission platform boundary, including AX permission configured enabled. They
verify ready/wait/known occlusion; exact content-free reply and provenance; entry
clock sampling before metadata changes its test clock; zero AX/input/focus/state
writes and no capture outcome; terminal-error precedence despite wrong
foreground; post-metadata revocation/cancellation; bounded nonce admission; and
non-consumption of host capture correlation. Actual GUI handoff, WindowServer/
Space compatibility and WeChat behavior remain NOT_TESTED.

## Pure continuous-clock lifecycle (AppUse v12/v13 candidate, plugin 0.2.1)

Host-only `getContinuousClock({})` now dispatches before `observeSession` and
target validation. Its unchanged five-field receipt is `source`, `includesSleep`,
`continuousMilliseconds`, `bootId` and `sessionId`, from the existing native
`mach_continuous_time` implementation. No session/permission probe, application
catalog, target AX, capture, OCR, activation or input is needed. The boot identity
owns clock continuity; short helper sessions may have distinct session IDs.

The coordinator creates its clipboard transaction only on the existing paste
branch. A fresh clock-only connection therefore neither initializes the general
pasteboard nor calls clipboard cancellation during EOF. Worker shutdown skips
input cleanup when no input observations/resources exist; existing active input
state still clears on shutdown, and ordinary locked-session invalidation remains.
Closed/canceled workers cannot serve another clock request. Connection cancellation,
socket shutdown and lifecycle flags remain necessary transport bookkeeping.

The 116-test offline suite includes actual in-memory coordinator socket/EOF
lifecycle tests, denied-permission/locked/unknown-session doubles, a sleep-sized
clock advance, unavailable/canceled clock cases, zero target/session/permission/
capture/clipboard/input cleanup counts, and preservation of active cleanup.
These tests do not put the Mac to sleep or verify real suspend/resume behavior.

The core must approve the exact rebuilt helper hash before starting a clock/watch
child. The old 0.2.0 helper returns the same clock schema but is not a pure-clock
implementation. Unknown hashes must not gain clock/watch support by a capability
probe or a version guess. Operational/report deadlines are not a promise that
the OS physically reaps every process within that time: unresolved cleanup must
stay owned and fused by the host. No automatic cleanup release or helper retry is
introduced here. Packaging is a local optional-plugin candidate, not publication,
production installation, whole-App validation or GUI/WeChat acceptance.


## v14 finite zero-area non-target WindowServer rows

Passive visibility accepts complete finite nonnegative bounds for non-target
WindowServer rows. Target and display rectangles remain strictly positive.
An explicit positive-area intersection guard prevents an interior zero-width
line or zero-height line from being treated as an occluder. All rows retain
exact order/identity/bounds/layer/alpha/on-screen equality across capture; no
application, PID, layer or transparency exemption is introduced. Negative,
missing, Boolean, nonfinite and overflowing numeric geometry fails closed.
Offline boundary fixtures cover interior/edge/corner degeneracy, expansion,
row movement/property/order/appearance changes, strict target/display checks,
transparent high-layer positive overlays and unchanged foreground gating.
No clock, AX, input, capture lifecycle or host lease behavior is changed.


## 0.2.3 structured AX candidate preparation (2026-10-25)

The optional host-only structuredAXEvidence schema 1 capability adds
getState.includeStructuredEvidence for an exact selected window. The default
getState path is unchanged. AXStructuredEvidence.swift retains CFEqual-backed
opaque references per worker/window scope, emits typed per-attribute read status
and exact decimal CFIndex ranges, preserves the actual root/hierarchy, and rejects
foreign/unknown reference owners. Current-window foreground/Space/occlusion
metadata is checked before and after using the existing strict metadata functions.
No raw node is assigned semantic visibility, complete history or clear IME status.

The incremental structured raw/owner budget is 64 reads, with at most 400 retained
references/nodes, depth 30, bounded text/envelope sizes, and a stricter one-second
ContinuousClock rejection fence. The existing legacy tree projection still runs
in the same request; 64 is not the total of every AX API call in getState. Legacy
AX prepare calls use the same deadline and a messaging timeout no greater than
the original timeout or remaining budget. Synchronous platform metadata calls
cannot be forcibly interrupted; late evidence is rejected under the original
coordinator cancellation/cleanup contract. No request budget or lease is renewed.

AXStructuredEvidenceTests.swift adds 16 provider/value fixture tests. Source-only
focused verification passed 56 offline tests; release preparation independently
records its actual complete native unit results. Public marked-range export and
real AppKit fixture/native-to-service behavior have not been runtime accepted.
The standalone messaging fixture is separate test-only source, never a production
profile, synthetic identity shortcut or authorization source.

The 0.2.3 artifact is prepared offline in a separate staging package; the source
package/manifest and historical source bin remain 0.2.2 until parent-coordinated
acceptance. Old 0.2.1/0.2.2 archives and the pure-clock allowlist are unchanged.
There is no catalog signature/publication, publisher-key access, helper/App launch,
GUI/WeChat use or installation in this preparation. Runtime input authority still
requires a separately reviewed exact helper/source tuple and the existing host.


## 0.2.4 literal AX setter candidate preparation (v21, 2026-10-25)

The host-only semanticTextInsertion capability is schema 1, kind
ax-value-empty-v1. Its setSemanticText operation accepts exactly appHandle,
snapshotId, expectedWindowId, composerNodeId, identityAnchors, text and
dispatchBudgetMs. It is absent from modelMethods. Three ordered account,
conversation and type anchors contain only current-capture node references and
AXValue/AXTitle names; expected values come from the retained native capture.

Each complete successful structured capture atomically publishes one exact input
admission record with NativeSnapshot on the same AX worker. It binds reference
session/helper session, PID birth, authorization, selected window, root and typed
node attributes. Capture replacement revokes admission; same-scope CFEqual IDs
remain stable. Scope/error/lock/close/capacity failure clears structured state.
There is no legacy index parsing, latest-snapshot substitution or retry.

The setter rechecks target signing/process/window/foreground/Space/occlusion,
CFEqual window and focused recipient, per-reference ownership, known empty and
clear enabled TextArea, writability, exact UTF8 anchors/title and geometry. One
literal CFString AXValue call records its mutation latch immediately before the
call. Every post-attempt uncertainty remains inputDispatched:true/unknown; the
coordinator preserves that classification on a late cancellation. No keyboard,
clipboard, activation, draft cleanup or fallback is added. Original body bytes
are preserved; later body NFC/newline comparison is a separate host policy.

The driver-provided dispatchBudgetMs is a positive integer at most 1000 from the
original remaining input deadline. A single decreasing native budget covers all
prechecks, setter and postchecks, with at most 48 additional AX operations; the
existing structured raw/owner budget stays 64. Original cancellation/coordinator
deadlines remain active. Transport latency and synchronous OS calls cannot be
physically terminated by this budget; it is not a common absolute cross-process
clock or guaranteed process-release bound. No lease/deadline is renewed.

Latest focused pure Swift/provider verification passed 73 tests, including 15 new
setter tests, without a helper/App/GUI launch. This is not a full native suite: the
existing clockOnlySocketLifecycleHasNoClipboardSessionAXCaptureOrInputCleanup
concurrent-run stall and its separate pass remain historical evidence. Release
compilation/signing/pack checks are recorded separately in the v21 preparation
receipt and do not establish true AX/IME/recipient or message-sending behavior.

Only an independent staging package is prepared as 0.2.4. Tracked 0.2.2 package,
manifest/bin and offline 0.2.3 artifacts remain unchanged. No catalog signature,
publisher-key access, publication, installation or production allowlist/profile
registration occurs. Real signed-fixture native-to-service validation, newline/Tab
text, independent single Enter, unknown/cleanup and WeChat delivery stay unproved.
