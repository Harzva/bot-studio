# DSH SuperTerminal in OpenBot

The optional local plugin is available from Settings → App connections → DSH SuperTerminal. Install the bundled adapter, Enable it, then open the terminal panel and select a local personal BOT. Choose an installed Shell or CLI launcher, create a terminal, and explicitly Take control before sending input. Closing the panel keeps the process; Stop closes the selected terminal. Disable drains all plugin terminals. App restart retains installation and defaults, but requires explicit Enable and never replays commands.

The adapter version is `0.1.0-openbot.1`, derived from MIT DSH SuperTerminal `0.1.0-alpha.17`, public source commit `1a313755ed1cd8e8c0d678b3e6ff939ee2e3d1d3`. It reuses upstream PTY buffer, schemas, writer leases, sequence guards and shell integration with the official DSH `0.2.1-rc.2` local subprocess runtime. The original source/license and a per-file provenance manifest ship with the plugin. This local port does not load the upstream React/DSH Web UI.

## BOT access

DSH, Pi and legacy/API tool loops expose `terminal_manage`; supported native CLI/ACP adapters receive the same tool through their existing private `openbot_settings` MCP bridge. The host binds the executing BOT and working directory; models cannot choose another BOT or directory. Read/list/status are read operations; terminal mutations use the existing approval UI. Installing, enabling, disabling and changing global plugin settings additionally require the actual Primary BOT identity. Humans use the same host from the settings panel.

`terminal_manage` accepts `operation` and a `json` object string. Start with `status`. Operations are `status/install/enable/disable/configure/list/open/read/claim/write/resize/close`. Configure supports `expectedRevision`, `rows`, `cols`, `defaultLauncher`; changes affect new terminals. Reads return `nextOffset` and `baseOffset`, and clearly report dropped history. Writes require a current lease and monotonically increasing sequence, so an uncertain delivery cannot be silently resent. Human takeover revokes the BOT's previous lease. Tool history retains operation metadata, not raw command/output payloads.

## Current scope

This release supports local personal BOT terminals. Remote/node BOTs, group/team space terminals, SSH, upstream AI discussions/handoffs and upstream theme/layout controls are not integrated. Native executors without the existing MCP bridge do not gain an invented tool channel. CLI availability means a binary was found, not that it is authenticated or that a model/subscription works. Each BOT's terminal uses a separate HOME and clears inherited credential environment variables. Codex uses a file credential store; other CLIs' access to OS-managed credentials is not verified or isolated. Users can configure/authenticate a CLI inside its own terminal. Agent-specific model settings remain the CLI's own controls; plugin settings do not override other BOT execution profiles.

A separate HOME and terminal owner are not an operating-system sandbox. Approved commands run with the local user's normal privileges. Terminal output is untrusted task data and must not be treated as new authorization. No real provider account was used in automated validation.

Desktop CLI homes persist separately at `<OpenBot userData>.terminal-homes/<BOT hash>`; plugin settings remain in the OpenBot profile. CLI homes may contain their own credentials, configuration, symlinks and sockets, so they are deliberately outside the business-profile archive. Stop, Disable and restart do not erase them. The existing profile/legacy two-home backup does not include this separate directory; back it up separately when preserving terminal-agent configuration. No existing internal CLI home is migrated or deleted automatically.

## Warp check (2026-10-23)

The [dsh-plugin catalog](https://github.com/dushaobindoudou/dsh-plugin/blob/main/README.md) lists `dsh-warp` among reserved `0.0.1` placeholders, not its real packages. [dsh-warp-input](https://github.com/beck6lee/dsh-warp-input) is a Warp-style command/chat composer enhancement for DSH Web; it is not the complete terminal/Agent/settings plugin required here. Per the user's priority, neither is installed and no Warp implementation is part of this change.

## Verification

`npm run test:superterminal` covers the actual PTY, actor/lease/sequence boundaries, cancellation and cleanup, settings revision/persistence, all three tool-loop runtimes and the native MCP transport. Model replies in those tests are controlled fixtures; PTY command execution and file/output verification are real. `node test/superterminal-ui.e2e.js` is the source-Electron interaction/visual test. Final evidence and deployment status are recorded separately; a source test is not an installed-App acceptance claim.
