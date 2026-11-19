# 祖玛市场规则试玩

市场第八项为 `@openbot-games/zuma`，单人规则试玩。`adapter.cjs` 将原引擎的 `step`、`tick`、`status` 和 `score` 映射现有规则试玩和回放接口。胜负来自原引擎的 `won` / `lost`。独立的 `0.1.1` 发行包沿用这些规则，已有 `0.1.0` 安装仍按原回执运行。

导入只读取冻结交付目录 `/Volumes/酷狼/构建产物/OpenBot-Games/20261022T153633Z-5da98336215d49cda6c4a4b3c856d405/zuma/0.1.0`。原包 `openbot-dsh-game-zuma-0.1.0.tgz` 为 21354 字节，SHA-256 为 `342301c3c26919310eed6ad84e78b6ff765f9dfd25b99da54a0df0cf05082d89`；原 `engine.js` SHA-256 为 `09a58e9e4239dc307ebfb217f4e3b5f54ef3d8b879e849ec142ee9d67404609f`。

历史冻结验证可在隔离目录运行 `OPENBOT_LEGACY_GAME_OUTPUT=<冻结目录> python3 scripts/import-zuma-game.py`。脚本核对酷狼 UUID、原包摘要和交付清单，保留七项历史包及 JSON 条目，检查已有祖玛条目。`provenance.json` 记录原包与逐文件摘要，`FILES.json` 记录封装文件摘要。

原交付文件逐字节保留于 `upstream/`，包括原引擎、DSH `game_play` 插件、Canvas UI、MIT `LICENSE`、`OPEN_SOURCE.md` 和资源许可；宿主只通过摘要准入后的 adapter 执行规则试玩。Canvas 文件留给将来适配，当前视图的 `standalone` 为 `null`。图标引用独立视觉任务交付的 `icons/zuma.svg`（SHA-256：`e17b39ed7778eae1902c50742db41cc943999e24886747c4f6bb83cb8d8198dd`），保留文件内原创声明；图标随市场目录交付，不改动冻结原包。

验收使用独立资料目录：八项实际安装、完成、动作回放；八插件各通过真实 DSH 执行一条合法动作；祖玛额外核对原引擎字节、单人座位、tick、胜负积分及非法动作拒绝。真实 App UI 由父端串行执行。
