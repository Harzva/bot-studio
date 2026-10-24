# @openbot/dsh-game-rails（铁道计划插件包）

独立 MIT DSH 动作插件 + 确定性规则内核。与既有 `src/game-plugin/`（斗地主/麻将）同构，
通过 `src/game-registry.js` 以 gameId `rails` 接入宿主；把本目录放进任意插件目录
**不会**自动出现牌桌——装入、校验与落盘仍由可信宿主完成。

```text
game.json          宿主描述：gameId、名称、图标、规则版本、人数 2–4、观察方式、界面入口
plugin.mjs         DSH 工具：game_play({actionId})，仅接受宿主注入的当回合 actionIds，
                   返回 {botId, turnRef, actionId} 回执；插件拿不到整局私有状态
cordis.patch.yml   [{"insert":[{"id":"openbot-game-rails","name":"./plugin.mjs"}]}]
engine.cjs         纯规则内核：start/legalActions/apply/observe/choose，种子+动作日志可回放
map-data.cjs       静态规则数据：18 城 33 线原创地图、24 张任务票、牌堆与计分常量
policy-baseline.cjs 规则基准策略（零供应商请求），只消费引擎的只读投影
RULES.md           固定规则 1.0.0 与 Benchmark 计分口径
```

## 内核契约（与斗地主/麻将引擎同形）

- `start('rails', botIds, seed, dealer)`：2–4 人；牌堆、任务牌堆、开局任务草拟全部由
  种子驱动的状态内生成器确定，弃牌重洗也走同一生成器，因此「种子 + 合法动作日志」
  唯一决定整局（`test/game-rails.test.js` 逐种子验证字节级重演）。
- `legalActions(state)`：只列当前阶段合法动作；非法动作 `apply` 抛
  `GAME_ILLEGAL_ACTION` 且不改状态。动作 id 由宿主逐回合注入 DSH 白名单。
- `observe(state, botId, {reveal})`：按 BOT 投影；对手手牌/任务票、牌堆顺序、
  种子不出现；`reveal:true` 仅用于结算展示。
- `choose(state)`：委托 `policy-baseline.cjs`，基准 BOT 与模型 BOT 信息面一致。

## 宿主适配点

- `src/game-registry.js`：游戏元数据（人数约束、观战能力、引擎与插件路径）。
  新游戏接入 = 注册表加一项 + 引擎实现同形契约 + UI 模块可选挂载。
- `src/game-space-service.js`：大厅创建按 gameId 校验人数；`viewer` 能力决定
  观战视角接口；`state()` 附 `games` 公开元数据给 UI。
- `src/game-space-runner.js`：按大厅游戏提取对应 `plugin.mjs` 为只读快照并配置
  DSH profile；`game_play` 回执经宿主复核 botId/turnRef/合法动作后才落盘。
- `src/game-benchmark.js`：游戏清单与筛选取自注册表；rails 的并列第一经
  `result.drawBotIds` 记和局。
- UI：`renderer/openbot-game-rails.js`（空间牌桌，宿主按 hall.game 分发）、
  `renderer/openbot-game-rails-map.js`（展示几何，由 map-data 生成并受测试校验）、
  素材在 `renderer/assets/game/rails/`（原创 SVG，登记于 `manifest.json` 与
  `LICENSES.md`）。

## 素材与许可

全部原创：脚本组合基础几何图元的侧视蒸汽机车字形、车皮牌面、任务票版式与棋子剪影。
无位图包装、无第三方美术、无文字嵌入（城市/分值由界面层文本渲染）。
方法与逐文件 sha256 见 `renderer/assets/game/rails/README.md`、`manifest.json`。
