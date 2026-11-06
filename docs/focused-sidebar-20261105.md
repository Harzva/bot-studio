# Focused Bot navigation

This candidate builds on the accepted 1.0.27 source, cc341129b0e56dc379fe182709f1cc220b7a9afa. It changes the desktop navigation and the wording of blocked execution. It does not resolve existing unknown runs or change execution admission rules. The parallel formal 1.0.28 collaboration branch requires a separate reviewed integration; this UI candidate must not replace it wholesale.

- The default sidebar shows Bots. Settings can restore the workspace views, retaining the user's enabled views and switch style. The optional `sidebarNavigationMode` uses the existing preference persistence, revision checks and profile import/export.
- The existing right-side slot contains the current Bot's linked sessions, projects and registered files, or its settings. Links derive from scoped Bot detail and recorded relations. Empty or denied results do not fall back to global data. Request epochs and the live Bot list reject stale responses after navigation or removal.
- The footer contains New Bot, group collaboration and the account avatar in one row. Settings and account actions remain in the avatar menu. Existing manually resized sidebar widths are retained; double-click the divider to restore the compact default.
- The same compact footer applies when workspace views are enabled. Restoring a Bot's draft also retains its editing selection while focus remains on navigation; an explicit click or keystroke in the editor still takes precedence.
- An unknown execution has a direct entry to the existing executor review UI. Opening that entry does not resolve or retry the task. A completed receipt for a different run is not evidence that the current run completed.
- A transient inspection failure, including the host's typed error response, leaves the current review notice eligible for the next normal refresh. Failures do not recursively retry or clear a newer Bot's inspection cache. A validated idle/running result remains cached.

Validation uses isolated fixtures. Production-function tests cover late A/B/A responses, scope changes, removed Bots, denied/foreign detail, empty associations, focus, layout preference rollback and a newer revision arriving between read-back and apply. Real Electron checks cover layout switching without losing the current Bot, thread or drafts. Final packaged-App acceptance is separate from source fixture acceptance.

The task evidence root is `/Volumes/SanDisk/OpenBot/sidebar-focus-20261105/evidence/`. Actual Kimi and CXF consultation receipts are in the adjacent `reviews/` directory. Kimi's source review produced a reproducible preference race, fixed by selecting the newest authority immediately before applying it. The CXF source-review request timed out; it is not a passing review.

The later `evidence/reviews-coordination-r3/` review reproduced Kimi's inspection-failure cache finding. Seven production-function regressions cover rejection, typed failure, valid result caching and old-Bot responses. R3 source Electron checks retained the same visual layout and passed 30 checks; foreground native dropdown input and packaged-App acceptance remain separate. CXF supplied review text in this round, but the adapter timed out without a terminal completion receipt; the text and unknown execution outcome are recorded separately.

Source, packaged runtime, UI baseline and the candidate App must match before native acceptance. The installed App and real user data are not changed by this candidate build or fixture tests.
