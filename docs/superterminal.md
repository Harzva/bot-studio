# DSH SuperTerminal in OpenBot

The combined plugin and Zhitro release is installed in the canonical **OpenBot 0.14.1**. Current source, package, restart and data-preservation evidence is in [superterminal-mainline-integration.md](superterminal-mainline-integration.md); the 0.13.1 record below is historical.

The optional local plugin is available from Settings → App connections → DSH SuperTerminal. Install the bundled adapter, Enable it, then open the terminal panel and select a local personal BOT. Choose an installed Shell or CLI launcher, create a terminal, and explicitly Take control before sending input. Closing the panel keeps the process; Stop closes the selected terminal. Disable drains all plugin terminals. App restart retains installation and defaults, but requires explicit Enable and never replays commands.

The history-upgrade candidate adapter version is `0.1.0-openbot.2`, derived from MIT DSH SuperTerminal `0.1.0-alpha.17`, public source commit `1a313755ed1cd8e8c0d678b3e6ff939ee2e3d1d3`. It reuses upstream PTY buffer, schemas, writer leases, sequence guards and shell integration with the official DSH `0.2.1-rc.2` local subprocess runtime. The original source/license and a per-file provenance manifest ship with the plugin. This local port does not load the upstream React/DSH Web UI.

## BOT access

DSH, Pi and legacy/API tool loops expose `terminal_manage`; supported native CLI/ACP adapters receive the same tool through their existing private `openbot_settings` MCP bridge. The host binds the executing BOT and working directory; models cannot choose another BOT or directory. Read/list/status/commands/settings are read operations; terminal mutations use the existing approval UI. Installing, enabling, disabling and changing global plugin settings additionally require the actual Primary BOT identity. Humans use the same host from the settings panel.

`terminal_manage` accepts `operation` and a `json` object string. Start with `status`. Operations are `status/install/enable/disable/configure/list/open/read/claim/write/resize/close/commands/rerun/settings/settingsUpdate`. Every BOT can use settings/settingsUpdate to read and revision-check its own new-terminal defaults; global configure remains Primary-only. Commands returns retained Shell blocks with optional text/status filtering. Rerun requires a saved complete single-line command, the current input lease/sequence and a clean idle prompt; approval shows the full command. See [the history upgrade contract](superterminal-history.md). Configure supports `expectedRevision`, `rows`, `cols`, `defaultLauncher`; changes affect new terminals. Reads return `nextOffset` and `baseOffset`, and clearly report dropped history. Writes require a current lease and monotonically increasing sequence, so an uncertain delivery cannot be silently resent. Human takeover revokes the BOT's previous lease. Tool history retains operation metadata, not raw command/output payloads.

## Current scope

This release supports local personal BOT terminals. Remote/node BOTs, group/team space terminals, SSH, upstream AI discussions/handoffs and upstream theme/layout controls are not integrated. Native executors without the existing MCP bridge do not gain an invented tool channel. CLI availability means a binary was found, not that it is authenticated or that a model/subscription works. Each BOT's terminal uses a separate HOME and clears inherited credential environment variables. Codex uses a file credential store; other CLIs' access to OS-managed credentials is not verified or isolated. Users can configure/authenticate a CLI inside its own terminal. Agent-specific model settings remain the CLI's own controls; plugin settings do not override other BOT execution profiles.

A separate HOME and terminal owner are not an operating-system sandbox. Approved commands run with the local user's normal privileges. Terminal output is untrusted task data and must not be treated as new authorization. No real provider account was used in automated validation.

Desktop CLI homes persist separately at `<OpenBot userData>.terminal-homes/<BOT hash>`; plugin settings remain in the OpenBot profile. CLI homes may contain their own credentials, configuration, symlinks and sockets, so they are deliberately outside the business-profile archive. Stop, Disable and restart do not erase them. A profile/legacy two-home backup alone does not include this separate directory; preserve it separately when backing up terminal-agent configuration. The guarded 0.14.1 installer explicitly inventories and backs up existing CLI-home siblings; both were absent in this installation. No existing internal CLI home is migrated or deleted automatically.

## Warp check (2026-10-23)

The [dsh-plugin catalog](https://github.com/dushaobindoudou/dsh-plugin/blob/main/README.md) lists `dsh-warp` among reserved `0.0.1` placeholders, not its real packages. [dsh-warp-input](https://github.com/beck6lee/dsh-warp-input) is a Warp-style command/chat composer enhancement for DSH Web; it is not the complete terminal/Agent/settings plugin required here. Neither is installed. The history-upgrade task separately downloaded official Warp source as behavioral reference; no Warp implementation code is part of this change.

## Verification

`npm run test:superterminal` covers the actual PTY, actor/lease/sequence boundaries, cancellation and cleanup, settings revision/persistence, all three tool-loop runtimes and the native MCP transport. Model replies in those tests are controlled fixtures; PTY command execution and file/output verification are real. `node test/superterminal-ui.e2e.js` is the source-Electron interaction/visual test. Final evidence and deployment status are recorded separately; a source test is not an installed-App acceptance claim.

## Historical 0.13.1 candidate (2026-10-23)

The user has since authorized a fresh integration into the completed Zhitro
0.14.0 mainline. Current combined-source and installation evidence is tracked in
[`superterminal-mainline-integration.md`](superterminal-mainline-integration.md).
The following is the preserved earlier candidate record.

The signed OpenBot **0.13.1 candidate** is accepted for the plugin scope above.
It has **not** replaced `/Users/mac/Applications/OpenBot.app` and has not been
merged into `openbot-consolidated`. At the final ownership check, the user had
authorized `ZHITRO-NATIVE-INTEGRATION-20261023` to take over the installation
window for 0.14.0. Its lock is preserved. Do not install this 0.13.1 candidate
over a newer canonical App or reuse the superseded SuperTerminal lock.

- Product/source checkout: `work/native-superterminal-plugin-20261023`, build
  commit `e8cafcfc74093cd2379033178f18db325595d458`; base `99b8cfa4f5fe4d68cb78381f50e3295c466dfe4b`.
- Runtime source SHA-256: `90a7879e1de8f8a771e2f32ad0cfb79ce3c159d7edeabf31a9c4bd6a5bd7872e`.
- Actual App ASAR SHA-256: `8ecdca28111b61f6166301f4d0a8422cff7ac82044b81786b9d6db63260acf71`.
- UI baseline: 346 protected files / 1 inline block / 112 resource tags,
  `ed9f96565b2c6d6ab5da0005fa313b80ca6a2bd2ed91c6ea07a30c5311abb2fb`.
- Final targeted terminal/packaging tests: 36 passed. Source Electron: 30
  checks passed. Exact signed App: 30 checks passed, two normal exits and
  recovery archives, six screenshots independently reviewed. No live provider
  login or model prompt was submitted. Existing npm coverage was completed in
  staged continuations; there was no single full-suite rerun after the final
  packaging correction.

The first packaged run exposed node-pty's duplicate `app.asar.unpacked` path.
The build now applies a version-and-hash-pinned compatibility correction to the
fresh dependency snapshot; release validation checks the corrected bytes.
The successful packaged acceptance exercised real PTYs and the actual Codex
first-run TUI. Prior failures and their diagnostics remain in the evidence
folder; they are not relabeled as successful runs.

The package E2E ran from 03:24:30Z to 03:24:56Z. The ownership check discovered
the 03:21:56Z Zhitro takeover after that run had already exited. No further
visible GUI runs occurred; the results do not establish exclusive GUI ownership
or prove absence of concurrent-owner activity. No canonical App or real home
was modified by this task.

For the next integration, use the committed file changes on this branch,
preserve the then-current native UI and Zhitro changes, regenerate the combined
UI baseline after visual review, and rebuild/retest that combined candidate.
The 0.13.1 package acceptance is not acceptance of a future merged build.
At the read-only comparison against Zhitro `de31859470e5286e34401b0c1ab0a2b50659016b`,
the overlapping changed paths were only package/lock copies, `renderer/index.html`,
`renderer/ui-baseline.json`, `scripts/check-ui-baseline.js` and its test. This is a
changed-path intersection, not a completed merge. Preserve the newer release
version and both sets of renderer resources; review and regenerate the combined
UI descriptor instead of copying either descriptor wholesale. Carry over
`scripts/prepare-node-pty.js`, its build invocation and the release checker,
plus the vendor unpack rule; source-only PTY success is insufficient.
The independent `native-superterminal-history-20261023` branch builds on this
baseline and has separate scope/acceptance. Do not replace this host with the
older `native-superterminal-openbot-20261023` prototype.

Machine evidence and the permanent DMG are indexed in
[`superterminal-verification.json`](superterminal-verification.json).
