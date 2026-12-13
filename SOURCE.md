# Source provenance

This snapshot carries **BotStudio 1.0.39** (`package.json` `1.0.39`, build `build.l6cldc2p`). Internal release commit: `ff38b0d05976673704c9bc9ed3f7d4efcf4106e7`; reviewed UI baseline: `bot-studio-1.0.39-20261213` (608 protected files, protected SHA-256 `f52384f0563363fda75045d53d5f7a391a6a2c5ad827feb6503d061ef4203ad7`).

| Runtime scope | Inputs | SHA-256 |
| --- | --- | --- |
| Desktop (`desktop-source-v1`) | 1718 | `f8be93cfc5bc3038b7c1063654c567832e5cfc432a1191c10415f4bbdeb2cdf4` |
| Node (`node-source-v1`) | 1129 | `628a9573586ae8b820b4cbd230290749c743bf3bca52e30c6480f3f16a7a3722` |

Runtime inputs match the reviewed local source byte for byte (`4,028` exported files, `0` secret pattern findings, `0` broken local links). Acceptance-only portability changes in `test/` and internal receipt link cleanup in root guides do not change runtime behavior.

The signed Apple Silicon macOS release artifact `Bot.Studio-1.0.39-arm64.dmg` (`414,600,416` bytes, SHA-256 `e53c6641fcd24373e73013b0445834bb7755941246ced6fe201c02a3552f2de7`, `app.asar` SHA-256 `88343859cdcaad370ed51b6b7bd3c929e91b16a30d0d0dd7784a3ceb16af2d43`) is built from these exact source digests and signed with the pinned local leaf certificate (`Bot Studio Leaf Code Signing 20261114`; not notarized).

Website **0.1.25** uses the reviewed immutable artifact, source commit `103fc050f9074b1b19a442fa1381a2421c43648c`, `780` files (`61,485,710` bytes), artifact map SHA-256 `3f387db10b72f4568fc98687776308e161fe1f53d8a80f6e554ece7bba4c71a3`, publication manifest SHA-256 `00a990eed8668449087c968c3f92c0d5508c6dfe2f0147723d750b015f4f6b3e`. GitHub Pages (`/bot-studio/`) and the Wave mirror (`/openbot/`) publish from this same source commit.

Private Git history, credentials, personal data, local execution service controls, backups, and internal audit/conversation records are excluded. Existing public agent instructions, runtime CI, publication workflow, history, tags and unrelated public-only files are preserved.
