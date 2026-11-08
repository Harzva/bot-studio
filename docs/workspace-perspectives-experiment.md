# Linked workspace perspectives experiment

Status: implementation candidate, default off. This document records the
entitlement-free local experiment described by
`openspec/changes/experiment-linked-workspace-perspectives`. It does not claim
formal installation, production acceptance, or a replacement of the installed
`/Users/mac/Applications/OpenBot.app`.

## Enable and roll back

- Open **Settings → General → 侧边栏视角 → 三视角联动（实验）**.
- The setting is device-local (`workspacePerspectiveExperiment`) and defaults
  to `false` for old profiles.
- The per-space main perspective is stored as
  `experimentalMainPerspective`; the two collapsible right sections use
  `experimentalCollapsedSections`.
- The old `navigationView`, selected views, switch style, classic/dynamic
  appearance, matrix ownership, primary Bot and space roles are not rewritten
  by the experiment.
- Turn the switch off to restore the previous sidebar. No session, draft,
  file, relation or task is migrated or deleted by either direction.

## Perspective mapping

| Left rail | Right rail, upper area | Right rail, lower area |
| --- | --- | --- |
| BOT | 任务会话 / Task Sessions | 文件 / Files |
| 任务会话 / Task Sessions | BOT | 文件 / Files |
| 文件 / Files | BOT | 任务会话 / Task Sessions |

The top bar has one 16 px icon with a 32 × 32 CSS-pixel hit area. One click
rotates BOT → Task Sessions → Files → BOT. The left rail renders only the
current perspective. The right rail is one scroll container with two
independently collapsible sections; neither section is a second perspective
selector.

## Terminology

| Term | Meaning in this experiment |
| --- | --- |
| BOT daily chat | The BOT's original human-like conversation. It stays under BOT and never enters the Task Sessions list, even when it has `task_uses_thread`, Runs or a native continuation. |
| Task session | A standalone `kind='task'` Thread with its original executor binding and execution layer. Multiple Runs stay under that one session; they do not create extra rows. |
| Historical task record | A `kind='legacy-task'` Thread shown in the collapsed history area. It keeps its source capability but is not presented as a resumable task session. |
| Native task session | A Codex/agent-history Thread read from its original source. Its native ID and read-only history stay authoritative. |
| Native continuation mapping | A verified `nativeContinuation` on one unified task Thread. If it exists, the native source row is merged into that task row; otherwise the native row remains read-only and the right rail is explicitly unavailable. |
| Project manager | A BOT linked with `bot_owns_project`. This is a project-level role, not proof of a live 24-hour manager process. |
| Project collaborator | A BOT linked with `bot_participates_project`; a Thread-specific participant may additionally use `bot_participates_thread`. |
| Actual executor | The BOT or virtual executor recorded on the Run, projected through `sessionSummaries[threadId].botRef`. A participant BOT is not relabelled as the executor. |
| Virtual executor | A `threadexec_*` identity created for one execution Thread. It is shown as executor provenance but never offered as a BOT participant or settings target. |
| Group layout | A per-group choice between **list** and **grid**. It is local navigation state, not the Space-level Matrix view and not a third workspace perspective. |

## Group-local layout

Named groups and the collapsed **Ungrouped** group keep independent layout
preferences under `groupLayouts` in
`openbot.sidebar.organization.v1`. Each group heading has one 24 × 24 CSS-pixel
icon action between the disclosure and the management action:

- List shows the existing horizontal BOT row with text to the right of the
  avatar.
- Grid shows the compact card with text below the avatar.
- The icon shows the current layout. Its `aria-label` and `title` include the
  group name and name both the current and next layouts.

An old organization object needs no migration. Without an explicit value,
Dynamic mode defaults a group to Grid and Classic mode defaults it to List.
After the first click, the saved `list` or `grid` value wins even when
Classic/Dynamic changes. Compact navigation remains an icon rail and hides the
group action because the 48 px heading cannot hold both controls.

Expanded grid groups use the available width rather than preserving two
columns at every size: one column through 168 px, two columns from 169 through
299 px, and three columns from 300 px. The query thresholds are 167/299 px
because the sidebar's 1 px right border makes the 169 px outer width a 168 px
container-query size. A 48 px avatar and its text remain inside each card at
the one-column boundary.

Inside a compact rail with a large avatar, an active peer makes the avatar
stack 58 px wide. The containing Bot row uses the same 58 px width so the face,
incoming/outgoing marks, remote signal and primary marker stay within the
59 px content width of a 60 px sidebar.

The canonical ungrouped key is `@ungrouped`; the former empty-key draft is
read as the same value. Writes prune layout entries for deleted groups while
preserving every existing group’s choice.

Switching one group preserves the other groups, the selected BOT, group
collapse state, search and scroll context, and keyboard focus returns to the
same group action. A single click changes exactly one step; no menu or
space-level Matrix state is opened. Groups with fewer than two visible BOTs may
still store a layout so the chosen presentation is ready when members are
added.

Sorting follows the visible arrangement. Expanded grid groups compare the
pointer's horizontal position and draw a left/right insertion edge only while
the computed grid has more than one column. A one-column grid uses vertical
position and a top/bottom edge, just like list groups and the compact rail. The
expanded pinned rail remains horizontal. The hit target and the rendered
before/after edge use the same computed axis; the E2E exercises both axis
changes at 113 and 168 px instead of inferring them from the `grid` attribute.

An expanded list group also supports a direct **list-to-card** gesture. While
the pointer is in the rightmost 58 px of a row at least 180 px wide, the target
becomes `after / grid / right`: the ghost avatar grows into a small preview
card with the BOT name underneath, and the target row reveals a dashed card
sized landing slot. The group receives a light grid-preview tint, but keeps its
list flex layout until release so rows do not reflow under the pointer. The
hint reads **Release for card layout**. On release, the Bot is inserted after
the target and the group's `groupLayouts[groupId]` becomes `grid`; only then do
all cards switch to avatar-over-name. The canonical ungrouped key is
`@ungrouped`.

The card morph is deliberately scoped to this list-to-card preview. An
ordinary left/right insertion inside an existing multi-column grid keeps the
plain edge marker and never inherits the card slot. The gesture is unavailable
in the compact icon rail and in a one-column layout below the 180 px row-width
boundary. Empty-lane drop targets are absolute overlays during the gesture, so
starting a sort does not push the row under the pointer down by the target's
height.

## List toolbar overflow

The normal Bot-list titlebar keeps two direct controls: the existing
sidebar collapse/expand button and one 28 × 28 `More sidebar actions` ellipsis.
Search, visible-group filtering, smart grouping, New Bot, New group, Start group
chat and Add workspace move into that one menu. The linked-perspective switch
remains a separate direct control when the experiment is enabled because it is
the experiment's global perspective control, not a list-management setting.

The menu supports Arrow Up/Down, Home, End and Escape; disabling the source
control also disables its menu action. Opening from the keyboard focuses the
first available action. Pointer or focus leaving the menu closes it without
stealing the destination's focus. At narrow widths the fixed menu opens six
pixels to the right of the rail and clamps inside the window instead of
overflowing to the left. Personal-only Start group chat and Add workspace
actions are removed from the rendered menu in Space navigation, so their
`hidden` state cannot leave a visible but inert action.

## Central object and information hierarchy

Perspective rotation does not replace the central object. The anchor is:

- BOT daily chat: the active BOT and its original chat surface.
- Thread: the typed Thread ref, preserving messages, draft and executor.
- Project / WorkTask / Run: the typed ref used by the existing detail route.
- File: `rootId + fileId + verified revision`.
- No object: an explicit empty association state.

BOT daily conversation and task sessions deliberately use different density:

- A BOT daily conversation keeps the human-like chat layer: avatar/name,
  messages and composer. It does not expose an execution tab, run waterfall or
  technical context block.
- A standalone task session (`kind='task'`) keeps the project-facing execution
  layer: conversation and execution tabs, collapsible tool/run detail, task
  context, result actions and its original executor binding.
- `legacy-task` remains a separately marked historical record. It is never
  promoted to a resumable task session.
- Daily threads are excluded from the task-session projection even when they
  have `task_uses_thread`, Runs or native links. The task list accepts only
  `kind='task'`.

## Reproducible navigation example

1. Enable the experiment and click the top icon until the left rail reads
   **文件 / Files**.
2. Open a real file from the left rail. The centre keeps that file; the right
   rail shows **BOT** above **任务会话 / Task Sessions**.
3. Click a related task row in the right rail. The centre opens that task
   session with its own messages, draft and executor binding. The left rail
   stays on **文件** and does not jump to the first BOT or first task.
4. Use the existing return control. The centre restores the same file,
   preview position and participation focus.
5. Click the top icon once more. Only the left perspective rotates; the centre
   file, its selection and the send target do not change.

| Action | Left rail | Centre object | Right rail |
| --- | --- | --- | --- |
| Rotate from BOT | Task Sessions | unchanged BOT chat | BOT + Files |
| Rotate from Task Sessions | Files | unchanged task or detail | BOT + Task Sessions |
| Rotate from Files | BOT | unchanged file | Task Sessions + Files |
| Open a related row | unchanged | explicit typed ref | complement of the left rail, anchored to the new centre |
| Return | unchanged | previous centre, draft and reading position | complement of the left rail, anchored to the restored centre |

## Association sources

The right rail is a read-only projection. It uses the existing
`unifiedWorkspaceDetail` and `unifiedWorkspaceFileParticipation` responses:

- BOT rows come from typed Bot relations, thread participation and recorded
  file participation. Virtual `threadexec_*` identities are never shown as
  user BOTs.
- Task rows come from standalone `kind='task'` threads and
  `fileParticipation.records[].threadRef` when tracing a file.
- File rows come from registered `FileRef`/`RootBinding` entities and existing
  file relations. Same-name paths do not create a relation.
- Project manager, project collaborator, thread participant, actual executor
  and file collaboration are separate role labels.

Each section has its own loading, empty, error and retry state. The first page
shows at most 12 rows with an explicit "View all" control. Clicking a row is the
only navigation; pure perspective rotation does not open the first item.

## Implementation notes verified in this pass

- **Store whitelist fix.** `experimentalCollapsedSections` now accepts the real
  related-section key `tasks` as well as `bots` and `files`. Perspective keys
  remain `bots | projects | files`; related-section keys are
  `bots | tasks | files`. Invalid section names, non-boolean values, cross-space
  writes and `{ tasks: true }` / `{ files: false }` are covered in
  `test/unified-thread-store.test.js`.
- **BOT and task-session information layers differ.** A BOT daily chat keeps
  the human-like avatar/name, message and composer layer. A standalone task
  thread keeps its execution layer: conversation/execution tabs, tool and Run
  detail, task context, result actions and original executor binding.
- **Actual executor is not a user BOT.** Task and detail threads expose their
  real `botRef` as the actual executor. Virtual `threadexec_*` identities are
  excluded from BOT rows. Project manager, project collaborator, thread
  participant and actual executor remain separate labels.
- **BOT settings use the native BOT identity.** The association-row Settings
  action opens the existing inspector with the native BOT ID rather than the
  unified typed-reference ID.
- **File anchors can trace their owning BOT.** A file with no direct `botRef`
  resolves its `RootBinding` detail and follows `bot_owns_root`, so the owning
  BOT is shown without inventing a file-level relation.
- **Legacy switcher is truly hidden.** `.ouw-switcher[hidden]` now has an
  explicit `display:none!important` rule; experiment mode exposes only the one
  top icon and keeps the single left-rail perspective.
- **Classic Space mode is not crowded by the chat companion.** The classic
  “Current Bot” pane and its Sessions/Files header/menu entries are hidden
  while the inline Space workspace is active. The inline Space control strip
  wraps within its own width, and the selected group/private mode is retained
  when the inline surface is remounted after Board → Chat.
- **Unrelated workspace refreshes do not rebuild an open file.** File events
  still use `loadFilePage`; unrelated project/transcript refreshes leave the
  open FileRef preview, text selection and participation focus intact.
- **Bounded file associations state their coverage.** A BOT may own more
  registered files than the service returns in one detail response. The
  experiment now counts only real `FileRef` rows, says “Showing 50 / 56” when
  the response is bounded, and offers **Continue in Files** without replacing
  the current central object. The fixture registers 56 real indexed files,
  verifies the 12-row first page, expands to the 50-row response bound, and
  returns through the file perspective with the BOT chat unchanged.
- **Supported minimum width has the full matrix.** The main window minimum is
  980 px, where the left projection and both right sections remain reachable
  without horizontal overflow. Isolated source-Electron screenshots now cover
  980/1280/1440 × light/dark × zh-CN/en, with one left rail, a 32 px switch
  hit area and both complementary sections in every variant. Language was
  changed through the real local setting and a normal close/reopen; it was
  not faked by mutating the DOM locale.
- **List-to-card drag preview is pointer-stable.** The source-Electron fixture
  keeps the target row at the same y-coordinate when the sort gesture starts,
  verifies the card slot is visible only during list-to-card preview, and
  checks that an ordinary grid edge insertion has no card pseudo-element. It
  releases with the target order, persisted `groupLayouts` value and computed
  `flex-direction: column` intact. Screenshots:
  `group-layout-card-drop-preview.png` and
  `group-layout-card-drop-result.png`.

## Verification performed

Source tree: `/Volumes/SanDisk/OpenBot/sidebar-modes-20261108/source`.
Date: 2026-11-08, Asia/Shanghai. All runs used isolated profiles and
`TMPDIR=/private/tmp`; no formal App, real user home or shared canonical source
was used.

Final list-to-card drag pass: focused source-Electron E2E passed 12/12 with a
stable source fingerprint
`46924b3b1f17d9a72f43700b1891dea64a316743060d9462f92dbe3191a8dedb`.
The focused screenshots and report are in
`/Volumes/SanDisk/OpenBot/sidebar-modes-20261108/native-mainline-evidence/20261021-unified-workspace/ui/sidebar-card-drop-scoped-20261108163754-17431`.
Gesture, sort, organization, room-layout and avatar-size E2E passed, as did
the 44 focused/sidebar preference unit tests. Independent read-only review
found one initial P2 (ordinary grid still morphed the ghost), confirmed the fix
and closed it with no remaining P1/P2. This remains an isolated source
candidate; no packaged build, formal install or UI-baseline rewrite is claimed.

```text
node --check renderer/openbot-unified-workspace.js
node --check renderer/openbot-org-workspaces.js
node --check test/unified-workspace-sidebar-ui.e2e.js
node --check test/unified-workspace-scope-ui.e2e.js
node --check test/unified-workspace-file-collaboration-ui.e2e.js
node --check test/chat-drafts.e2e.js
# OK

TMPDIR=/private/tmp node --test \
  test/sidebar-preferences.test.js \
  test/meta-profile.test.js \
  test/unified-thread-store.test.js \
  test/bot-settings-state.test.js \
  test/preference-save-queue.test.js \
  test/focused-sidebar-state.test.js
# 87 passed / 0 failed

TMPDIR=/private/tmp node --test test/unified-workspace-service.test.js
# 59 passed / 0 failed

TMPDIR=/private/tmp node test/unified-workspace-perspectives-acceptance.e2e.js
# EX12, EX13, EX16 and EX14 acceptance passed; page errors and external requests empty

TMPDIR=/private/tmp OPENBOT_UNIFIED_UI_EVIDENCE=.../sidebar-ui-20261108040400-75247-c42cacc72e7290fc \
  node --test test/unified-workspace-sidebar-ui.e2e.js
# 54 checks passed; 0 errors; status passed-with-pending

TMPDIR=/private/tmp node --test test/unified-workspace-scope-ui.e2e.js
# 15 passed / 0 failed

TMPDIR=/private/tmp node --test test/unified-workspace-file-collaboration-ui.e2e.js
# 6 passed / 0 failed

TMPDIR=/private/tmp node --test \
  test/focused-sidebar-state.test.js \
  test/sidebar-preferences.test.js
# 44 passed / 0 failed

TMPDIR=/private/tmp OPENBOT_SIDEBAR_PANE_FOCUS_ONLY=1 \
  OPENBOT_UNIFIED_UI_EVIDENCE=.../sidebar-tools-20261108160401-90832 \
  node --test test/unified-workspace-sidebar-ui.e2e.js
# 10 checks passed; toolbar overflow, narrow large-avatar boundary, vertical
# narrow-grid drag and horizontal 2/3-column layout included
# source fingerprint stable; normal exit 0; profile archive complete

TMPDIR=/private/tmp node test/sidebar-bot-organization.e2e.js
TMPDIR=/private/tmp node test/sidebar-bot-sort.e2e.js
TMPDIR=/private/tmp node test/sidebar-room-layout.e2e.js
# all passed

TMPDIR=/private/tmp OPENBOT_CHAT_DRAFTS_EVIDENCE=.../chat-drafts-e2e-20261108-a \
  node --test test/chat-drafts.e2e.js
# 11 passed / 0 failed

TMPDIR=/private/tmp node test/unified-workspace-perspectives-performance.e2e.js
# 100 cached switches + 5 burst rounds + 20 optional 4x-CPU samples;
# first-frame P95 58.5 ms, stable P95 166.4 ms, burst stable P95 160.6 ms
```

Evidence locations:

- Sidebar/experiment E2E:
  `/Volumes/SanDisk/OpenBot/sidebar-modes-20261108/native-mainline-evidence/20261021-unified-workspace/ui/sidebar-ui-20261108040400-75247-c42cacc72e7290fc`
- Group-layout sidebar E2E:
  `/Volumes/SanDisk/OpenBot/sidebar-modes-20261108/native-mainline-evidence/20261021-unified-workspace/ui/sidebar-tools-20261108160401-90832`
  (`group-layouts-mixed.png` shows one card group and one list group together;
  `group-layout-large-narrow-113.png` shows the narrow large-avatar boundary;
  `sidebar-tools-narrow-113.png` shows the narrow overflow placement;
  `group-layout-narrow-drag-113.png` and `group-layout-narrow-drag-168.png`
  show the one-column vertical insertion edge)
- Scope E2E:
  `/Volumes/SanDisk/OpenBot/sidebar-modes-20261108/native-mainline-evidence/20261021-unified-workspace/performance/ui-scope-source-20261108040528-97839-e2ea03dcd77436d3`
- File-collaboration E2E:
  `/Volumes/SanDisk/OpenBot/sidebar-modes-20261108/native-mainline-evidence/20261021-unified-workspace/ui/file-collaboration-source-20261108040529-98279-2c44ecaf61372914`
- Draft E2E:
  `/Volumes/SanDisk/OpenBot/workspace-perspectives-20261108/evidence/chat-drafts-20261108120734-29156`
- EX12–EX16 acceptance:
  `/Volumes/SanDisk/OpenBot/workspace-perspectives-20261108/evidence/perspectives-acceptance-20261108040329-67463`
- Real compositor frame performance:
  `/Volumes/SanDisk/OpenBot/workspace-perspectives-20261108/evidence/perspectives-perf-20261108040840-44720`
- Unit logs:
  `/Volumes/SanDisk/OpenBot/workspace-perspectives-20261108/evidence/unit-20261108`

The unit count above is 101 when the focused sidebar, sidebar preference,
meta-profile, unified-thread store and draft unit files are run together.

An independent read-only review found that the first candidate's layout
buttons shared the same screen-reader name. The group name was added to the
accessible name and title, the ungrouped key and stale-key cleanup were
hardened, and the focused E2E was rerun against the new evidence above. The
pre-review evidence remains at
`.../group-layout-20261108151855-67175` and is not treated as final.

A second independent review accepted the final source with no P1 or P2 issue.
It confirmed the computed-column drag axis, top insertion edge, persisted order
and Space-menu hiding from source plus the 16:04 evidence. Its remaining P3
notes are test-completeness suggestions (the filter label has CSS coverage but
no direct open-filter assertion; the symmetric `after` edge and 169 px
horizontal regression are not separately scripted) and a possible half-pixel
shrink for medium compact peer stacks. None changed this delivery.

## Boundary verification (2026-11-08)

- Focused source Electron sidebar E2E: 10/10. The boundary check resized the real
  sidebar to 113, 116, 168, 169, 176, 299 and 300 px and observed 1, 1, 1, 2,
  2, 2 and 3 columns. It also asserted no card overlap, contained 52 px rendered
  avatar stacks (48 px face plus stack margin), and group controls inside the
  heading. Evidence:
  `/Volumes/SanDisk/OpenBot/sidebar-modes-20261108/native-mainline-evidence/20261021-unified-workspace/ui/sidebar-tools-20261108160401-90832`.
  Source fingerprint
  `b5ef60e7b9bc6b07070871c6351cb8e7d1d880434c5032f03d250ab20219025f` was
  stable from launch through normal exit.
- Screenshot:
  `group-layout-large-narrow-113.png` in that directory. It shows the
  one-column large-avatar grid without horizontal overflow.
- At both 113 and 168 px, a real pointer drag of the second card onto the first
  card's upper quarter produced `before`, a one-column computed grid and the
  top edge `rgb(8, 102, 213) 0px 2px 0px 0px inset`. The visible order and saved
  organization order changed to the dragged card first. The two screenshots
  above capture the insertion edge while the pointer is held.
- The same run asserted the visible list toolbar contains only
  `btn-toggle-sidebar` and the 28 × 28 `btn-sidebar-more`; the four former
  direct setting icons computed to `display:none`. At 113 px the 196 px menu
  opened at x=119, immediately beside the rail, and finished inside the
  1440 × 940 window. `sidebar-tools-narrow-113.png` and
  `new-group-chat-menu.png` record the menu.
- Real pointer sort E2E passed across grid rows, list rows, collapsed group
  headers, global/group pins, filtered and Space scopes, Escape, foreign drops,
  reload and long-list edge scrolling. It verified resulting order after each
  before/after hover rather than only checking a class. Its search entry used
  the new overflow menu rather than the hidden source icon.
- `sidebar-bot-organization` and `sidebar-room-layout` passed. The room test's
  earlier first-step race remains preserved as an old failure; the clean rerun
  passed without a compatibility change. Both now exercise filtering,
  suggestions, search and creation through the real overflow menu. The
  organization E2E also asserts that both personal-only menu actions have
  `hidden` plus computed `display:none` in a selected Space.
- `sidebar-avatar-size` passed all checks with isolated evidence
  `/Volumes/SanDisk/OpenBot/sidebar-modes-20261108/native-mainline-evidence/20261021-unified-workspace/evidence/tmp/sidebar-avatar-size-20261108160432-99694`.
  The first run exposed a real 2.5 px right-edge clip in the 60 px compact rail;
  the 58 px row/stack alignment above fixes it. The light/dark normal and
  compact screenshots and `sidebar-active-peers-compact-large.png` are retained
  there.
- Focused sidebar state/preference unit files: 44/44.
- `node --check` and `git diff --check` pass for the changed renderer and test
  files.

## EX evidence index

| ID | Observed behaviour | Evidence | Status |
| --- | --- | --- | --- |
| EX01 | One top-left quiet switch; one left perspective; no second menu or tab row | Sidebar E2E “experiment exposes one quiet global switch…” and geometry assertions | Pass (scoped) |
| EX02 | Fixed BOT → Task Sessions → Files complement; two right sections independently collapsible | Sidebar E2E three combinations, collapse test and screenshots | Pass (scoped) |
| EX03 | Perspective-only rotation keeps central object, draft, selection, run and send target; five clicks do not lose count | Sidebar E2E pure-perspective, five-click and interruptible-fade checks | Pass (scoped) |
| EX04 | Explicit object open changes the anchor; file anchor and BOT settings return correctly | Sidebar E2E file-anchor and BOT-settings checks | Pass (scoped) |
| EX05 | File identity, same-name replacement and participation history use verified FileRef/revision | File-collaboration E2E 6/6 | Pass (scoped) |
| EX06 | Empty/error/partial results stay independent; 56 registered files report the bounded 50-row response and a continue entry without replacing the centre | Sidebar E2E bounded-file check; sidebar delayed-detail race; scope E2E late A→B responses; file E2E held same-file response | Pass (scoped) |
| EX07 | Per-space perspectives and scope isolation; no cross-space draft/result writes | Sidebar E2E per-space check; scope E2E 15/15; draft E2E | Pass (scoped) |
| EX08 | Disabling restores prior classic navigation; re-enabling restores the saved experimental perspective | Sidebar E2E disable/re-enable checks | Pass (scoped) |
| EX09 | Preferences default off, persist per space, coalesce saves and survive reload | 87 unit tests; sidebar E2E restart/round-trip checks | Pass (scoped) |
| EX10 | Supported minimum width and 980/1280/1440, light/dark, zh/en keep one left rail, both association sections, the 32 px switch and no horizontal overflow | Sidebar E2E full 12-variant matrix plus 980 keyboard/narrow checks; file E2E 980 | Pass (scoped) |
| EX11 | BOT settings, Related return, daily/task drafts and current-object marks remain reachable | Sidebar E2E settings/draft/current checks | Pass (scoped) |
| EX12 | Task Sessions accepts standalone `kind='task'` and historical records, never daily chats; zero-WorkTask and zero-BOT rows stay visible; multiple Runs keep one row | Sidebar E2E classification; perspectives acceptance rows; service 59/59 | Pass (scoped) |
| EX13 | Legacy records stay historical; daily task links do not promote a daily chat; native mapped identities merge, while unmapped native sessions stay read-only with unavailable links and no replacement Thread | Perspectives acceptance EX12/EX13; service 59/59 | Pass (scoped) |
| EX14 | Existing delegation, cross-BOT messages and result return still work; perspective and file browsing do not duplicate delivery, runs, results or waits | Service EX14 test; perspectives acceptance one explicit cross-BOT send plus browsing | Pass (scoped) |
| EX15 | Keyboard activation, reduced motion and stale-response rejection | Sidebar E2E keyboard/reduced-motion/race checks | Partial: native `<select>` keyboard traversal remains the pre-existing SV02 foreground-system pending check |
| EX16 | Project manager, participant and actual executor are distinct; multi-BOT project is browsable; one explicit cross-BOT send produces one delivery, one wait and no new Thread/Task | Service EX16 test; perspectives acceptance EX16 | Pass (scoped) |

The sidebar E2E status is `passed-with-pending` because of the existing
`SV02-dropdown-keyboard traversal` item: Playwright ArrowDown did not move the
native select value. This is a foreground-system keyboard check, not a failure
of the experiment switch. It must be verified separately before claiming full
keyboard acceptance.

## Real compositor frame performance

The performance harness launches the source Electron build with an owned
profile, 20 BOTs, 100 standalone task sessions, 4 projects and 1000 real files.
It keeps an open task-session centre, warms every perspective, then measures
100 cached rotations with `webContents.beginFrameSubscription(false, …)`.
Frames are the compositor's `NativeImage` bitmaps; rAF, DOM commits,
`animationend` and paint entries are not used as frame evidence.

| Condition | Result |
| --- | --- |
| Device / Electron | Apple M1 Max, 10 cores, 32 GB, macOS arm64, Electron 44.9.0 |
| Display / window | 75 Hz reported, 1440 × 940 CSS px, device pixel ratio 1 |
| ROI | 32 × 32 switch; 233 × 902 left list; 343 × 834 right associations; no mask |
| Threshold | per-pixel RGB channel difference > 8/255; stable when ≤ 0.5% of ROI differs for 3 presented frames spanning ≥ 33 ms |
| First presented change, 100 cached switches | P50 33.8 ms, P95 **58.5 ms** (target ≤ 100 ms) |
| Stable target frame, 100 cached switches | P50 126.5 ms, P95 **166.4 ms** (target ≤ 200 ms) |
| Burst, 7 clicks × 5 rounds, timed from last valid click | P50 126.6 ms, P95 **160.6 ms** (target ≤ 200 ms) |
| Optional renderer CPU 4× | first-frame P95 167.1 ms; stable P95 508.1 ms. This is a recorded degradation condition, not the pass threshold |
| Network | 0 external requests; model/executor never invoked |
| Motion setting | `prefers-reduced-motion: no-preference`; the 110 ms sidebar fade is included |

Raw frame records, per-switch sample intervals, three target PNGs, hardware
details and the source fingerprint are in
`/Volumes/SanDisk/OpenBot/workspace-perspectives-20261108/evidence/perspectives-perf-20261108040840-44720`.
The earlier run on the same tree exposed a real cache-invalidation defect:
every preference acknowledgement advanced the local workspace revision and
forced a full association refetch, producing ~480 ms stable frames. Preference
acknowledgements no longer advance the data revision, and the transient
“saving view” line is not redrawn on each click; failures still surface.

## Not yet verified

- Stage C's invited human trial has not been run: the three task types
  (BOT → task session/output, task session → BOT/file, file → BOT/task session)
  still need at least two alternating rounds each with a real participant,
  recording success, clicks, elapsed time, object recognition and the 20%
  efficiency goal. The compositor frame thresholds are verified; this trial is
  not replaced by scripted measurements.
- `npm run check:ui-baseline` refuses this tree because
  `renderer/openbot-account-sidebar.css` already contains an unrelated 77-line
  parallel WIP change. The visual baseline was not updated; blessing that file
  would approve another owner's unreviewed UI bytes.
- No packaged candidate, signing, formal installation, user trial or release
  was produced for this change.

## Ownership and rollback

- Source root: `/Volumes/SanDisk/OpenBot/sidebar-modes-20261108/source`
- Base HEAD: `4241cbff21e8d765f285d3b7de62eea6db22e120`
- The tree contains other owners' tracked and untracked WIP. This change only
  writes the files listed in the coordination record and must not be applied as
  a whole-tree replacement.
- Files touched for this pass: `renderer/index.html`,
  `renderer/openbot-unified-workspace.js`,
  `renderer/openbot-unified-workspace.css`,
  `renderer/openbot-org-workspaces.js`,
  `renderer/openbot-org-workspaces.css`,
  `src/unified-thread-store.js`,
  `src/unified-workspace-service.js`,
  `test/unified-workspace-sidebar-ui.e2e.js`,
  `test/unified-workspace-scope-ui.e2e.js`,
  `test/unified-workspace-file-collaboration-ui.e2e.js`,
  `test/sidebar-bot-sort.e2e.js`,
  `test/sidebar-bot-organization.e2e.js`,
  `test/sidebar-room-layout.e2e.js`,
  `test/unified-workspace-perspectives-acceptance.e2e.js` (new),
  `test/unified-workspace-perspectives-performance.e2e.js` (new),
  `test/unified-thread-store.test.js`,
  `test/chat-drafts.e2e.js`, and this document.
- `renderer/index.html` and `renderer/openbot-org-workspaces.*` also contain
  parallel WIP from other owners. This task's edits there are limited to the
  experiment wiring, the classic Space companion visibility, the inline control
  strip wrap, same-Space mode retention, group-local layout, and the list
  toolbar overflow. The Space leader selector and memory-permission edits
  visible in the same diff are not claimed by this experiment.
- Code rollback is by reverting this change's hunks. Removing one
  `groupLayouts[groupId]` value, or the whole optional `groupLayouts` map,
  restores that group to the Classic/Dynamic default without changing BOT,
  group, pin, room, task or conversation data. Reverting the toolbar hunk
  restores the former direct icons without changing any saved organization,
  conversation or draft state.
