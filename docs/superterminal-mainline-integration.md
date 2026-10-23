# SuperTerminal and Zhitro native integration

OpenBot **0.14.1** is installed at `/Users/mac/Applications/OpenBot.app`.
The combined source is merged into `openbot-consolidated`; normal launch,
restart, the installed UI review and preservation of the existing data passed.
The final ordinary launch was PID **81128**, parent 1, using the existing
`openbot` profile without debugging or test arguments.

Use **设置 → 应用连接 → DSH SuperTerminal → 安装 → 启用**. The real profile's
optional plugin was left uninstalled during acceptance; no commands, provider
login, service configuration or automatic plugin enablement were performed.
The card detected six launchers and zero running terminals. Local personal BOT
terminals and per-CLI authentication/model controls follow [superterminal.md](superterminal.md).

## Source and actual package

The ordinary merge `16f8997c81712b8bfb19c8fa70ad1e0d11895340` combines completed
Zhitro mainline `47200fa22968a4c55bbd7d15b520e0e86ba3ff25` with accepted terminal
source `2d3270412557bdecb51fcd5072e38946b1327297`. The build/source freeze is
`c99b59ba7960e3b57a9c8c533c48a114f3dc9b67`; later documentation-only commits do
not change the following 900 runtime files. All 85 Zhitro-only files and the
340 previously protected UI files were retained; eight terminal UI resources
were added. The shared renderer was not replaced.

| Identity | SHA-256 |
| --- | --- |
| Runtime source | `75054d2067615105d4d5b220bc19da42489fe70959b6ee6941ec91d46c55b63c` |
| Installed ASAR | `8fcd1bd6633db4c58bc22ee8b573d17e3ce0c12e293660ad71fba353e9eadda3` |
| UI baseline, 348 files / 1 inline block / 114 resource tags | `b732d615cbf1f3aec0a3fa0507c8f36873ff7337be31d2a6e5525515a164a3e6` |
| DMG | `ad036f1c7b4d3715a966c52b4e15710c22ddcd21fcf645effa2f2afeda5024c6` |

Permanent DMG: `/Volumes/酷狼/构建产物/OpenBot/releases/0.14.1/openbot-superterminal-build-xvyhbgum/OpenBot-0.14.1-arm64.dmg`.
The signed App and read-only mounted DMG matched all 77,293 entries, including
file bytes, modes and link targets. This is a Mac arm64, ad-hoc signed build,
not a notarized or publicly published release. The recorded per-run APFS
build exception retained the permanent DMG and evidence on 酷狼.

## Acceptance

- One complete merged-source `npm test` run passed. Its only later runtime
  delta was the reviewed `renderer/ui-baseline.json` descriptor; functional
  source bytes were unchanged. The final baseline tests passed 268/268.
- Fresh source and actual signed-package runs each passed SuperTerminal 30,
  native UI 36 and company collection 16 checks. Packaged execution included
  real PTYs, xterm input/control/stop, settings persistence and the actual
  unauthenticated Codex startup TUI. Model/tool-loop replies were controlled
  fixtures; this is not proof of a live subscription or provider login.
- Luna reviewed 40 package screenshots and five installed-profile captures.
  The formal matrix, App Connections and unconfigured Human Team entrance
  showed no new blocking issue. Existing P2 notes remain for the browser
  empty-state contrast and dim upstream Codex ANSI supporting text; the latter's
  attribution to OpenBot is uncertain. This is bounded coverage, not every App
  state or full U01–U08 interaction acceptance.
- Ordinary installed launch 71368 and restart 73581 each exited normally and
  completed recovery archives. The final ordinary reopen 81128 was verified
  against the same installed source, ASAR, UI and real profile.

## Data and recovery

The stopped-boundary private backup is
`/Users/mac/Library/Application Support/OpenBot Backups/20261023101859565-superterminal-916d7e67`.
It retains independent APFS clones of both complete data homes and the complete
old App, plus the original App rollback bundle. Both external CLI-home sibling
directories were absent and separately recorded; existing siblings would be
backed up by this installer rather than silently omitted.

The 12 BOTs, 12 messages, original BOT fields, configuration, tasks, supervision,
profiles and legacy files were retained. A final JSON/file comparison after UI
navigation and the last reopen checked 10 protected primary files and 55 legacy
files, including original permissions and separate CLI state.

At the preceding quiet boundary, all schemas and all rows in the seven-table
business database were unchanged. Only SQLite header counters at byte offsets
27 and 95 changed from 21 to 23. The file index retained 21,798 files, 17 roots
and 21,807 locations with no added/deleted rows. Exactly 2,367 file rows and
two roots changed only scan-seen/generation/timestamp fields; all other columns
and location rows were unchanged. Database bytes are therefore not identical.
The independent current-candidate adjudication accepted those precise changes.

The old 0.14.0 process initially did not finish its normal quit. The user later
authorized a force-exit exception, but it had already exited and completed its
archive before any force action. **No force quit or signal was performed.**
The earlier timeout evidence is preserved. Its exact cause remains unknown;
the successful new-version exits do not establish that the old blocker was fixed.

Evidence root: `/Volumes/酷狼/Benchmark/OpenBot/runs/superterminal-mainline-install-20261023`.
The immutable receipt index is [superterminal-mainline-verification.json](superterminal-mainline-verification.json).
The independent terminal-history/command-block branch and other parallel WIP
are outside this integration. Remote/node and group/team terminals are not
included; team-service production connectivity was not reconfigured or tested
on the real profile. No GitHub or cloud publication was performed by this task.
