# Buddy executors and device collaboration — 2026-10-30

OpenBot now resolves standalone CodeBuddy and WorkBuddy as separate ACP executors. It uses the existing executor catalog, binding revisions, leases, process ownership and stop flow. A discovered installation or successful session initialization does not prove model entitlement.

## Native account flow

- CodeBuddy requires a standalone official CLI installation. A shell shim into WorkBuddy is rejected. The Node executable, CLI and installation identity are checked again at launch; a changed runtime is rejected.
- WorkBuddy uses the Electron runtime and bundled CLI from the same installed App. The launch uses the public ACP service flags, a per-process gateway password and the product's native login. OpenBot's session/settings root is `~/.openbot-native/workbuddy`; an explicit absolute `WORKBUDDY_CONFIG_DIR` is supported. This isolates session history and settings, **not the native account**: WorkBuddy 5.9.3 stores encrypted login fields in its shared `CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info`. Native sign-in can therefore affect the WorkBuddy account shared with its desktop. OpenBot does not copy the desktop profile or tokens.
- Discovery never starts login. When ACP reports authentication required, executor settings exposes only advertised, supported login methods. Explicit sign-in shares the existing revision guard, operation lease and cancellation path. Models remain hidden while sign-in is required.
- Buddy can encode a failed model request in a successful JSON-RPC envelope. OpenBot now treats its authentication metadata and refusals as failures, retaining the sign-in action when appropriate. It does not report partial text as a successful task or automatically retry the prompt.
- Inherited provider API keys and product-specific overrides are removed from these native launches. The WorkBuddy credential-reading bootstrap described below initializes the native encryption reader inside the same WorkBuddy process. It does not invoke Desktop owner runtime/admission methods, export tokens, or disable encryption.

## Actual local verification

Official `@tencent-ai/codebuddy-code` 2.178.1 was installed under `/Volumes/T7/Tools/CodeBuddyCLI/2.178.1`; `~/.local/bin/codebuddy` points there. The previous WorkBuddy shell shim was backed up under `/Volumes/T7/OpenBot/backups/cli-launchers/buddy-integration-20261030/`. The 10,620-entry installation copy was checked for content, type, mode and links.

The user completed CodeBuddy's native browser login. ACP returned 17 models. An actual Kimi K3 (`kimi-k3-2`) task read a fresh nonce and three numbers from an isolated file and returned the nonce and correct sum, 89. Its owned process then closed. This verifies account-based model execution; it does not establish remaining quota or billing terms.

Initially, WorkBuddy 5.9.3 / bundled CLI 2.165.0 returned models before proving authentication; the user's first sign-in attempt was deferred and closed. The user later completed official WeChat authentication. Fresh processes still refused requests because the saved fields were encrypted and the standalone startup lacked native reader initialization. The successful callback alone was not model acceptance. The corrected same-Electron launch now reads the existing native login and has completed actual Kimi tasks, as recorded below.

Installed CodeBuddy's PATH symlink and WorkBuddy both pass discovery → catalog preflight → launch identity comparison without starting a process. The current PATH-selected Node is included in that identity. Alias stability and retarget rejection are covered by regressions.

References consulted for public contracts and architecture: [CodeBuddy ACP](https://www.codebuddy.cn/docs/cli/acp), [models](https://www.codebuddy.cn/docs/cli/models), [WorkBuddy OpenAPI](https://open.workbuddy.cn/docs/openapi), [CodexHost WorkBuddy integration](https://github.com/BytePioneer-AI/codex-host/blob/main/docs/harnesses/workbuddy/workbuddy-harness-integration.md), [AionUi ACP adapter example](https://github.com/iOfficeAI/AionUi/blob/main/examples/acp-adapter-extension/aion-extension.json). This implementation reuses OpenBot's runtime; it does not copy the proprietary CLI or upstream harness into the product.

## Multi-device changes and NAS deployment

The user-requested `codexyb` and `codexot` skills actually ran under their independent native Codex accounts. They worked concurrently on separate modules; the parent reviewed and verified both. These were two local account workers, not evidence of two different physical machines executing the development task.

- `codexyb`: device connector events now include consecutive failures, last successful registration heartbeat and bounded error categories. Authentication loss is distinct from transient reconnecting; raw errors, URLs and credentials are not included. Polling, backoff and execution replay behavior are preserved.
- `codexot`: remote tasks recheck Bot-to-host binding after attachment preparation, submission and polling. A changed binding stops normal completion and invokes the existing cancellation/reconciliation flow on the original host. Late results cannot be presented as the new target's result.
- The local executor switch is hidden for node Bots; their executor is configured on their node.

NAS verification used the existing `nasroot` host with strict host-key checks. All four OpenBot services were active. The connector's deployed module exactly matched the baseline before replacement. Only that module was backed up and atomically replaced, then only `openbot-nas-device-network` restarted. Backup: `/volume1/openbot/backups/buddy-network-20261030/device-network-daemon.js.before`.

After deployment all four services remained active; the three unrelated service PIDs were unchanged. Eight observed heartbeat events reported zero consecutive failures. The existing task ledger still contained five ended tasks (2 done, 2 canceled, 1 failed), and the previously verified file retained SHA-256 `b669d06f5271b17b6a377b511da5634e1089c8e0bf8dfc0f1c5fb0d68b74a5a2`. No existing task was replayed. This was a connector patch, not a full NAS application upgrade.

## Verification and retained evidence

Evidence root: `/Volumes/T7/Builds/openbot-buddy-integration/run-boixvat0`.

- Executor regression: 54/54 passed. Runtime regression: 84/85 initially passed; the sole old logo-count expectation was updated and its focused brand group passed 6/6. These are separate runs, not a claim that the original run passed.
- Final resolver/authentication checks: 12/12 passed. Native fixture sign-in UI: 20 checks passed, reviewed by native CXLuna in Chinese/light and English/dark. It is a fake-bridge fixture, not real-account App acceptance.
- Parent network run: 32/32 node:test subtests passed, including the remote-execution script's embedded assertions. Child sandbox port-listen failures were resolved by running the same tests in the parent environment.
- Node Bot header trigger: 3/3 passed.
- Actual model proof, CLI copy manifest, NAS deployment receipt, authentication timeout, original failed test logs and UI screenshots are retained. Named-account runs are under `/Volumes/T7/Builds/codex-subscriptions/` with their native receipts.
- Authorized failed managed build `build.299hmbt9` was archived and all 423 entries verified before removing that exact original. The complete archive remains under `/Volumes/T7/OpenBot/backups/build-evidence/buddy-integration-20261030/`.

The corrected desktop release is now installed as described below. Retain evidence, backups and the stable CLI. The duplicate initial CLI staging/cache can be released only after checking live references and the stable installation; no other owner's runs are cleanup candidates for this task.

## Packaged acceptance correction

The first signed 1.0.11 candidate (build.vpx8dexd, source856241df) passed the source/dependency/signature release check and opened real native windows. Native CXLuna exercised matrix modes/drafts, narrow-window layout and separate Buddy catalog entries. It found that an unbound ACP selection displayed the previous DSH model; the source now scopes stored-model text to the matching binding and fixes WorkBuddy English description lookup. The corrected renderer fixture passed20 checks. The original candidate is retained as acceptance evidence and is not installed.

The apparent native dark-theme mismatch was Playwright's default media override: clearing it made the real Settings control and computed palette agree. It required no product theme change. Earlier harness-ordering failures and conflicting samples remain in evidence. The user explicitly deferred WorkBuddy native sign-in; continue other acceptance without reopening that login.

## WorkBuddy native encrypted login continuation — 2026-10-31

The user's later instruction resumed sign-in; one advertised `internal`/WeChat authentication completed successfully. Its fresh-process test and a delayed check both returned auth-required. A raw default-model diagnostic confirmed the refusal was local authentication, and a metadata-only inspection found encrypted field envelopes in the native shared credential file. No credential values were logged or copied. The earlier assumption that `WORKBUDDY_CONFIG_DIR` also isolates account storage was incorrect and is superseded by the native-account boundary above.

The fix reuses the LGPL-3.0 CodexHost credential bootstrap, with corresponding upstream source, modifications, notices and license texts in `vendor/codexhost-workbuddy-bootstrap/`. Before reading native storage, a guard verifies the selected runtime, CLI entry, bundle, product and package against the tested 5.9.3/2.165.0 installation hashes. Unknown vendor revisions fail closed for explicit compatibility verification. The same WorkBuddy Electron process initializes its native reader over temporary private authenticated IPC; keys stay in that process and its pipe. Field encryption remains mandatory. No `_codebuddy.ai/activateWorkbuddyOwnerRuntime`, Desktop task takeover, or token export is involved. Bootstrap acknowledgement, readiness validation, deadlines and interruption cleanup precede normal public ACP use.

Actual fresh-process tests passed without another authentication call: the first native probe used Kimi K2.5 and returned a fresh nonce plus 91; the integrated OpenBot `AgentRuntime` subsequently received the refreshed native catalog and completed Kimi K3 (`kimi-k3-2`), returning a different fresh nonce plus 101. Both processes closed. A pinned K2.5 test was rejected before prompt submission when the refreshed catalog no longer offered it; the corrected verification selects an advertised Kimi option. Initial failures are retained, not relabeled as passing.

Evidence: `/Volumes/T7/Builds/openbot-workbuddy-auth/run-b3dqsvyp/evidence/` (`native-bootstrap-probe.json`, `production-runtime-live-r3.json`, focused synthetic-key/IPC tests). This section proves the source runtime path; the corrected packaged/formal App acceptance is appended after building and installation. The previously installed 1.0.11 release did not contain this bootstrap.

The first joint 1.0.12 package (`build.k2alkm45`, source `9fc2d657`) exposed a packaging-only identity failure before any WorkBuddy prompt. Electron gives ASAR members synthetic changing inode values, including a virtual stat for the archive path. The correction pins the physical containing archive with Electron's `original-fs` and shares the physical identity assertion with dispatch. The archive must remain a canonical regular file with the expected device/inode/size/mtime; replacement still rejects execution. Twenty-six focused checks passed, including an actual Electron ASAR fixture proving stable identity and same-byte archive replacement rejection. Review then found the same synthetic inode in AgentRuntime provider hashing. It now uses the same physical identity, preserving the login continuation and session reuse. The final focused run passed28 checks, including real Electron ASAR plus an inert ACP client covering auth-required → explicit authentication → two turns in one provider/session. Earlier fixture setup failures are retained separately; this synthetic test does not access native credentials. That first package remains failed WorkBuddy evidence; the corrected package is still awaiting verification.

## Corrected release and formal installation

The user raised the managed-run capacity to 10 and asked to retain the prior candidate. Both `build.vpx8dexd` and its fully verified archive remain. Corrected product commit `cff2052c` and frozen release commit `a66f8bea` passed the UI guard, 372 baseline checks and 20 focused executor UI checks. The managed R2 build is `/Volumes/T7/OpenBot/build-runs/build.wscpxzqp`.

- Version: `1.0.11`.
- Source SHA-256: `d7c3895f0b6f5705acee3ff476fac3b8ffe9bf485095edee7666b6b0d0d2fddf`.
- ASAR SHA-256: `4aef8246863d85d2d84c31ae044ce05dbfaa7e98d2b2eaac966f2a60182f2a6c`.
- Release check: source identity, UI baseline, 707 production dependencies and ad-hoc signature passed.
- Native packaged acceptance: narrow dark matrix work/canvas retained the same draft; unbound CodeBuddy no longer showed a different executor's model; CodeBuddy and WorkBuddy remained separate. An isolated test Bot initialized the real CodeBuddy ACP session and received 19 model options including Kimi, without login, model selection or task submission. The candidate and its four owned child processes exited. Evidence: `E/packaged-ui-r2-verified/packaged-smoke.json` under the evidence root.

The old official App exited normally, completing its T7 recovery archive. A task-specific cross-volume installer backed up and verified the entire old App and real profile before promoting the candidate to `/Users/mac/Applications/OpenBot.app`. Its final quiet-handle assertion stopped after promotion; the next independent scan found no remaining handles. No cause was attributed to an unknown process, and the installer was not retried. Read-only reconciliation verified all six App/profile trees against their saved manifests, signature, source, recovery archive and owner nonce, then recorded success in `install-buddy-receipt.json`; the original stopped transaction remains as evidence.

The formal App launched normally once as PID 84377 and opened the original profile. The first post-launch comparison retained all 19 Bots and all 41 messages in `bots.json`, with no Bot or config differences. The user subsequently authorized OpenBot's removable-volume access without repeated questions; this scoped authorization is recorded in the workspace `AGENTS.md`. On continuation the system prompt was already absent, so no permission button was clicked. CUA binding timeouts were not treated as startup failure; an exact-path activation brought the same running process forward without restarting it.

Native CXLuna inspected the actual formal Matrix → Work view: version 1.0.11, 19 partners, readable three-column cards and visible first-row composers. A bounded scroll reached lower cards and composers, then restored the top Work view. No Bot/account/model/theme changes, text entry or task submission occurred. The parent reviewed the window-only screenshot and rechecked the real profile: all 19 Bot objects and 41 messages still match the pre-install backup. Only expected view/config-open/save metadata and three loopback tunnel port updates differ. The App remains open in Work view. Evidence: `E/formal-r2/continuation.md`, `matrix-work-view-final.png` and `formal-profile-comparison.json` under the evidence root. The screenshot includes a small existing chat preview and is retained as local evidence.

Rollback backup: `/Volumes/T7/OpenBot/backups/app-installs/buddy-integration-20261030/` (old App, complete profile and manifests). After formal-window acceptance, the temporary held old App `/Users/mac/Applications/.OpenBot.held-buddy-20261030` was removed: its 80,582-entry SHA/type/mode/link manifest matched the complete T7 rollback copy, and a fresh handle scan confirmed it was unused. See `held-rollback-verification.json` and `held-rollback-release.json`. The new candidate, frozen source, native receipts, failed-harness evidence and both user-retained old-candidate copies are preserved; no other task's run or Preview App was altered.
