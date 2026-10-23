# DSH SuperTerminal UI

The Apps settings card shows local plugin state and exposes explicit Install,
Enable, Disable, Configure, and Open actions. Opening settings only reads status;
it never installs or enables the plugin. Settings apply to future terminals and
do not modify a Bot's configuration.

The terminal dialog lists local personal Bots from the active profile. Group,
organization, and remote-node Bots are excluded, and the host independently
validates the selected Bot and workspace. Choose a launcher and open a terminal
to create a local PTY in that Bot's private workspace. The child receives an
isolated home directory and a scrubbed environment; it does not inherit the
user's normal home or credential environment variables.

Launcher homes persist per Bot under the private `<OpenBot userData>.terminal-homes`
sibling. CLI configuration created there stays outside the business profile
archive; back up this sibling separately when you need to preserve CLI state.

Reading output does not claim input control. A user must select **Take control**
before using the interactive terminal. The xterm pane forwards keyboard input,
arrow keys, Enter, Ctrl-C, and paste to the PTY, so installed terminal agents
can run their normal interactive TUI. The line composer remains available as a
convenience for one-off commands. Every input chunk is serialized through the
host's sequence fence; if delivery is uncertain, the UI locks input and never
retries that chunk. The visible Stop action is disabled until this UI holds the
terminal's control lease. Closing an exited terminal does not need a lease.
Resize and fit requests use the current lease. Disabling the plugin drains all
active local PTYs.

Output is rendered by the vendored xterm.js 6 terminal, not interpolated into
HTML. Reads are visible-only. The UI writes each output chunk to xterm and
advances its read offset only after xterm's asynchronous write callback; after
an output gap it resets the visible terminal and resumes from the host's
retained base offset. Each open tab keeps its own terminal buffer.

The focused source Electron acceptance run is:

```sh
node test/superterminal-ui.e2e.js
```

It verifies the real main/preload bridge and DSH PTY in isolated app profiles,
captures Chinese/light terminal output plus English/dark 980 px settings and
interactive-terminal screenshots under
`/Volumes/酷狼/Benchmark/OpenBot/runs/superterminal-plugin-20261023/`, and sends
ArrowUp, Enter, and Ctrl-C through xterm to a local interactive PTY fixture. It
checks that the seeded Bot profile is unchanged and requires normal app quit
plus profile-recovery evidence. When the Codex launcher is available, the test
captures its first-run startup in an isolated `CODEX_HOME`, then stops it without
authenticating or sending a prompt. Renderer HTTP(S) request observation does
not include child-process traffic.

By default the test launches source Electron. For a reviewed packaged candidate,
provide an explicit app path and the SHA-256 from that build's receipt:

```sh
OPENBOT_SUPERTERMINAL_CANDIDATE_APP=/Volumes/酷狼/构建产物/OpenBot/<run>/OpenBot.app \
OPENBOT_SUPERTERMINAL_EXPECTED_ASAR_SHA256=<64-character-sha256> \
node test/superterminal-ui.e2e.js
```

Candidate mode requires an owned bundle under the external build-output tree,
checks the executable and ASAR hashes, and compares the packaged source
fingerprint and UI baseline with this checkout. The installed
`/Users/mac/Applications/OpenBot.app` path is explicitly rejected.

For an explicitly approved private APFS staging run, set
`OPENBOT_SUPERTERMINAL_EXPECTED_BUILD_ROOT` to the exact physical directory at
`/private/tmp/openbot-superterminal-build-<unique>` and place the candidate
strictly beneath it. The test requires that root to be a real, symlink-free
directory owned by the current user with mode `0700`, requires the exact ASAR
SHA-256, and repeats all source, UI-baseline, and release checks. For example:

```sh
OPENBOT_SUPERTERMINAL_EXPECTED_BUILD_ROOT=/private/tmp/openbot-superterminal-build-UNIQUE_ID \
OPENBOT_SUPERTERMINAL_CANDIDATE_APP=/private/tmp/openbot-superterminal-build-UNIQUE_ID/output/OpenBot-darwin-arm64/OpenBot.app \
OPENBOT_SUPERTERMINAL_EXPECTED_ASAR_SHA256=<64-character-sha256> \
node test/superterminal-ui.e2e.js
```

The internal staging route does not accept arbitrary `/private/tmp` paths; its
candidate must be a strict child of the exact expected root. The installed App
remains forbidden, and both routes keep the ASAR, source fingerprint,
UI-baseline, and release checks.

## Shared GUI reservation

Before preflight and immediately before each Electron launch, the test checks
`/Users/mac/Applications/.OpenBot.canonical-install.lock`. If it exists, the
coordinated owner must pass the exact current nonce through
`OPENBOT_SUPERTERMINAL_GUI_LOCK_NONCE`; missing or changed ownership stops the
run before launch. Do not copy another task's nonce to bypass coordination.
The test never acquires or replaces a reservation. An absent reservation is
recorded as unreserved, not as exclusive ownership.

The guard was added after the successful packaged run discovered a concurrent
user-authorized takeover. Its synthetic cases and an actual prelaunch refusal
were verified without opening any GUI; the earlier package screenshots/checks
remain evidence of that run, not a rerun of this later harness-only guard.
