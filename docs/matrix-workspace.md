# Matrix workbench

The Bot matrix opens in a readable, scrollable work view. Cards follow the current Bot list order, keep their existing composer and transcript nodes, and use a three-column grid when the available width allows it. Work cards are 400–440px tall on normal windows and 380px on short windows. The grid can fit two 340px columns at a 980px viewport without horizontal overflow.

Use **Free canvas** for movable, equal-size Bot windows. Its first opening focuses the active Bot; **View all** is an explicit fit-all action. Zoom, arrange, focus, drag, pan, and keyboard controls remain available in canvas mode. Returning to work view keeps drafts and editors in place.

## Verification

Run the controlled renderer fixture with evidence outside the checkout:

```sh
TMPDIR=/Volumes/T7/Builds/run-o5ihjvmb/matrix/tmp \
OPENBOT_MATRIX_EVIDENCE=/Volumes/T7/Builds/run-o5ihjvmb/matrix/renderer \
node test/matrix-workspace.e2e.js
```

The fixture uses 19 synthetic Bots and a controlled in-page bridge. It drives running, approval, and failure states through renderer event handlers; it does not load a user profile or call a real model. The version label identifies the preview as `1.0.10-development · 本地预览`. The fixture hides its empty unified-workspace sidebar mount because it does not implement the host's `unifiedWorkspaceState`; that host mount is populated in the native app.

The current run passed 19 checks and saved six screenshots plus `matrix-workspace-verification.json` under `/Volumes/T7/Builds/run-o5ihjvmb/matrix/renderer/`. This is renderer-preview evidence, not a packaged-app build or native-runtime acceptance.

## Parent verification and limits

Parent independently repeated the final matrix fixture:19/19, exit0, evidence `/Volumes/T7/Builds/run-o5ihjvmb/matrix-final/`. Parent inspected populated light1440 and dark980 two-column approval screenshots. The Impeccable detector only reported the existing hidden screen-preview image before its runtime src is supplied; capture/close/stale-preview checks passed.

The existing free-canvas suite was modernized to explicitly select canvas mode, select Bots through the keyboard-accessible `.bot-select`, count the32 companion identities separately from newer Agent identities, and await painted stream output. Its full run still reaches an obsolete `#scr-shot` manual-capture action no longer exposed by OpenBotBrowser; the baseline also fails before these fixture corrections. No production feature was changed to emulate that retired entry. Original failures remain in the evidence folder. An independent diagnostic copy excluded only that obsolete manual-capture branch and passed51 current canvas checks, including drag/zoom, IME, draft ownership, concurrent streams, stop/cancel, approvals, capture scope, takeover, stale frames, mouse/touch scrolling and history continuity. This is51 supported-path checks, not a fully passing original suite. Store3/3 passed after acknowledging the existing supervisionEnabled=false migration, with complete conversation equality preserved.

No installed App is changed by these source checks. Coordinate a single combined release with Buddy/network and office changes.
