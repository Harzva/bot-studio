# Temporary Bot participation

Use **临时邀请 Bot** on the current organizational space/group, project collaboration page, or open meeting. An existing Bot avatar can also be dragged onto that page. The floating avatar stretches back toward its source; valid destinations highlight. Escape or an invalid drop cancels. The keyboard-accessible picker provides the same action.

A temporary guest leaves when the page is closed, its space/project is changed, or another modal page takes its place. Going back creates a new visit and never restores the guest automatically. Original affiliation stays intact. Completed discussion messages remain in their existing history; a new visit does not implicitly receive an earlier visit's private context. Running guest work is cancelled on departure.

Existing permanent participants remain permanent. Unsupported executors, closed/busy meetings and existing membership are reported by the host. A personal space already exposes all personal Bots; this invitation adds temporary members to organizational spaces. The initial implementation retains the existing local API Bot execution limits for space and meeting conversations.

## Ownership and persistence

`temporary-bot-pages` is a main-window, main-frame-only host coordinator. It keeps page tokens in memory and invalidates them before awaiting cleanup. No agent or network API receives these tokens. Both delayed initialization and delayed join completion check the original lease.

Organization affiliation is not edited for a guest. Each visit gets an ephemeral workspace instance and isolated private conversation ID; group messages continue to be archived with their actual readers. Guests cannot mutate permanent memory or acquire configuration/file/plugin tools through the invitation. Meeting runs record an optional roster snapshot only when guests participate, preserving legacy records and historical names.

## Verification and current delivery status

Run the targeted Node tests for `org-temporary-guests`, `temporary-bot-pages`, `meeting-temporary-guests`, their existing service/executor tests, and unified/project host tests with an owned T7 TMPDIR. `test/temporary-bots-ui.e2e.js` runs the production renderer in headless Chromium against real isolated services. It requires an absolute `OPENBOT_TEMPORARY_UI_OUT` and existing `playwright-core`; it does not open Electron or make model requests.

This is a source candidate, not an installed release. The current native UI baseline is retained until the reviewed change is registered by the integration owner. Merge by file onto the latest delivered native tree, retaining all other delivered features and WIP; never replace the newer canonical App with this branch's older base.
