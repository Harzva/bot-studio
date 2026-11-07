# Unified workspace UI contract

This document records the renderer module boundary for unified BOT, project, task, thread, and authorized-file navigation. The component is implemented in `renderer/openbot-unified-workspace.js` and styled in `renderer/openbot-unified-workspace.css`. The host owns `main.js`, `preload.js`, `renderer/index.html`, the legacy renderer, source-profile setup, and release assembly.

## Host integration

The host creates two empty mounts: `[data-openbot-unified-workspace-sidebar]` in `#sidebar` after the brand, and `[data-openbot-unified-workspace-content]` in `#chat-panel` before `#chat-view`. It loads the component script and stylesheet and calls `window.OpenBotUnifiedWorkspace.init(options)` after the host's initial `renderAll()`.

```js
const workspace = window.OpenBotUnifiedWorkspace.init({
  bridge: window.grokbot,
  getScope: () => ({ spaceId, scopeRevision }),
  getLegacyState: () => state,
  openBot: botId => selectBot(botId),
  onViewChange: view => { document.body.dataset.ouwView = view; },
  showLegacyContent: showLegacy => {
    document.body.classList.toggle('ouw-detail-open', !showLegacy);
  },
  sidebarMount: document.querySelector('[data-openbot-unified-workspace-sidebar]'),
  contentMount: document.querySelector('[data-openbot-unified-workspace-content]')
});
```

`getScope()` returns the active space id (`personal` or the active workspace) and a monotonically increasing `scopeRevision`. Increase the revision only when the scope changes. Call `workspace.handleScopeChange()` after that change. The host changes `body.dataset.ouwView` through `onViewChange`; it should not use that callback to rebuild the central view.

The original `#bot-list`, its BOT cards, and `#chat-input` remain host-owned. In the BOT view, the component provides only a work-association shortcut; selecting a BOT in the original list continues to call the legacy `openBot` path. Projects and Files views hide the original BOT section through the `body[data-ouw-view]` CSS rules while retaining its DOM. A sidebar switch to the BOT view preserves an open central detail; selecting a native BOT row closes that detail and navigates to its chat. The host calls `workspace.close()` from its native BOT-selection handler when `.ouw-detail-open` is active. `showLegacyContent` toggles the central workspace detail surface and legacy `#chat-view`/`#space-view`; the header, right-side panel, and composer nodes remain mounted. The original native BOT composer keeps its existing session-only draft behavior; the unified Thread composer stores its draft, selection, and scroll state in the workspace service and restores them after a normal restart.

## Component behavior

`window.OpenBotUnifiedWorkspace.create(options)` returns a controller; `.init(options)` creates and starts it. The controller exposes `refresh`, `destroy`, `setView`, `open`, `openBotRelations`, `goBack`, `returnFromLegacy`, `close`, `handleScopeChange`, and `getState`.

The sidebar switcher uses `[data-ouw-view="bots|projects|files"]`. A sidebar-only switch preserves the current central page and composer. Detail pages live in a cache with an explicit back stack, so opening a file preview does not replace a new-thread or legacy conversation composer. The central composer serves writable unified-workspace threads. Legacy BOT conversations are opened only through the host callback and can return to the cached workspace detail.

Thread detail exposes actual `continuedFromThreadId` and Thread references in `handoffContextRefs` as clickable links. Entity types and known status values use the active application locale; unknown entity types and statuses retain their backend-provided names.

The component consumes service-owned snapshots and details; it does not create production placeholders. Project, task, thread, BOT, and root associations use typed refs and the host's allowed relationship predicates. Unknown or failed command results stay visible as errors; an unknown write outcome is resolved through a read before any retry. Each asynchronous state, detail, tree, search, preview, and command response is checked against the active `spaceId` and `scopeRevision` before rendering.

The file view binds folders only through `unifiedWorkspaceBindRoot`, which opens the native directory picker. Search and directory trees use file-service references and revisions. Preview requires the current file-service revision; historical file refs must first be resolved, and changed historical bytes are not substituted for the captured source. Source content is rendered with `textContent`. Opening a result delegates to the host's authorized-file open operation. Coverage text reflects backend coverage and incomplete search results are not described as exhaustive.

Root details provide an explicit `unifiedWorkspaceRelocateRoot` action. The picker may only select the same filesystem object; a canceled picker is silent, and unknown write outcomes cause a detail read before another attempt. Root path text is constrained to its own row, with a separate Details action and no horizontal sidebar overflow. Verified current file previews can be associated with a task as a user-confirmed deliverable via `unifiedWorkspaceCommand({action:'attachArtifact', ...})`. This is a manual attestation, not evidence that a Run read or modified the file, and the UI does not send file contents to the executor for this association.

Run details present `modelEvidence.requested`, `.resolved`, and `.reported` as separate values, along with provider, evidence type, and observation time. Missing executor-reported model or native-session IDs are explicit. A configured run folder is shown separately from actual `run_reads_file`/`run_modifies_file` receipts; absent receipts leave file access unknown. Resume has no UI action unless a future host bridge implements one. Each Run links to its Thread, Task, executor BOT, and configured Root. A `needs_repair` return can call `repairReturn` without starting a new execution; `outputError`, a missing/corrupt output status, or `blocked_missing_output` disables repair and directs the user to restore and verify the archive first. Startup recovery issues are visible with the no-automatic-replay status.

ContextSnapshot items show their `planned`, `submitted`, `confirmed`, or `tool_read` inclusion stage. Source version, digest, range, truncation, access scope, and evidence are expandable per item. Redacted sources remain unavailable, and `executorInternalContext: 'unavailable'` is shown as such rather than inferred from the submitted manifest.

Switcher tabs implement Arrow keys, Home, and End with roving tab focus and an associated tab panel. Root selectors retain the complete path as their accessible name while visually truncating long paths.

## Task receipt strip (v0, implemented and e2e verified)

The service returns `detail.taskReceipt` for every `WorkTask`, and the renderer
implements the strip below. The shared UI baseline and packaged release remain
blocked on their respective owners; a passing e2e run does not satisfy those
separate gates.

The receipt sits as one compact strip directly under the task title. Activating
it expands in place inside the existing task detail; it does not add a
right-panel tab and does not duplicate Run, approval, or file rows.

- Collapsed text must stay truthful: `尚未封存` for `unsealed`, `部分记录` or
  `存在未知` when any domain is `partial`/`unknown`, and never a safety check,
  "complete", "secure", or "authorized".
- Expanded content separates `sealed` from `current`. A `stale` or `mismatch`
  receipt shows the old sealed aggregates under a sealed heading and the fresh
  Run groups under a current-evidence heading. Current evidence is never
  presented as sealed evidence.
- Unknown domains show their controlled reason. Zero relations or zero
  approvals are rendered as unknown, not as "zero occurrences". A domain with
  `unknown`, `not_applicable`, or `missing` coverage never renders a bare zero
  count.
- The reseal action sends
  `unifiedWorkspaceCommand({action:'sealTaskReceipt', taskId,
  expectedEvidenceSetDigest: detail.taskReceipt.current.watermark.evidenceSetDigest,
  operationId})`. After any result, including success, the page re-reads the
  WorkTask detail and uses `detail.taskReceipt.state`; the command response
  alone never proves `sealed`.
- `UW_RECEIPT_STALE` and `UW_RECEIPT_CONFLICT` also trigger a detail re-read
  before showing a message. An unknown outcome keeps the page's uncertain lock
  across DOM rebuilds and is never auto-retried.
- Receipt `expanded`, `uncertain`, and focus state live on the page-level stable
  object, not a button-local `WeakMap`, so `renderPage()` restores
  `aria-expanded`, the lock, and focus.
- Keyboard focus and the current page scope stay unchanged when the strip
  expands. The strip is a disclosure control, not a route.

The real Electron suite covers unsealed, sealed, stale, known stale/conflict,
unknown, rebuild recovery, and focus behavior through `RCPT01` through
`RCPT07`.

## Bridge surface

The renderer expects Promise-returning bridge methods supplied by the host:

- Workspace data: `unifiedWorkspaceState`, `unifiedWorkspaceDetail`, and `onUnifiedWorkspaceChanged`.
- Commands: `unifiedWorkspaceCommand`, `unifiedWorkspaceBindRoot`, and `unifiedWorkspaceStop`.
- Root location: `unifiedWorkspaceRelocateRoot`.
- Files: `unifiedWorkspaceFileTree`, `unifiedWorkspaceSearch`, `unifiedWorkspaceCancelSearch`, `unifiedWorkspaceResolveFile`, `unifiedWorkspacePreview`, and `unifiedWorkspaceOpenFile`.
- Index control: `unifiedWorkspaceIndexStatus`, `unifiedWorkspaceReindex`, and `unifiedWorkspacePauseIndex`.

Every scoped response must echo the request's `spaceId` and `scopeRevision`; entity or file revisions come from their authoritative service. Change events refresh data from the host. Draft and preference writes do not broadcast change events, so normal typing and navigation do not produce refresh loops.

## Verification evidence

`test/unified-workspace-ui.e2e.js` launches the assembled source app in a disposable profile and uses a real test-owned folder and the real local workspace/file services. It checks the native BOT projection and composer, sidebar-only navigation, project/task creation, authorized-root binding and relocation, current-scope name and content search, revision-checked text-only preview, manual-attested task deliverables, thread creation and continuation, activity rendering, and open-detail retention across navigation. NAV06 captures English and Chinese light/dark variants at 980 and 1280 pixels, plus keyboard-focus screenshots proving the full BOT-association controls scroll above the composer at both widths. It records screenshots and `unified-workspace-ui.json` under `OPENBOT_UNIFIED_UI_EVIDENCE`. Set `OPENBOT_UNIFIED_UI_APP` to a final `.app` bundle or executable to run the same UI flow against a packaged App; the report records the actual Electron identity, runtime info, source fingerprint, and whether source stayed frozen during the run.

For the UI search latency sample, the test measures from the input event through a matching current-scope result and two animation frames. The fixed debounce is 25 ms. The fixture is intentionally small; it validates the rendered path, while service-scale benchmarks and release acceptance evidence are maintained separately by the host owner.
