# 铁道计划（rails）：注册表化游戏空间的首个新游戏（独立候选）

工作树 `work/native-game-rails`，分支 `codex/game-rails-20261022`，基于 `codex/dsh-game-space-20261022` 干净 HEAD `1de6239`。暂不合并、不安装、不部署到正式环境。

## 是什么

- **新游戏**：铁道计划——2–4 名 BOT 在原创 18 城 33 线地图上取车皮、修线路、领任务票；
  任务票完成加分/失败扣分，最长连续铁路 +8，剩 ≤2 节火车触发终局。规则全文见
  `src/game-rails/RULES.md`（rulesVersion 1.0.0）。单局约 100–160 个动作，规则模式秒级、
  模型模式约 5–15 分钟。
- **通用注册表**：新增 `src/game-registry.js`。大厅按 `gameId` 建局，人数约束、观战能力、
  引擎与 DSH 插件路径全部来自游戏声明；`create-hall` 不再存在「3 人=斗地主、4 人=麻将」
  的平台硬规则（未显式给 gameId 时按注册表声明顺序取第一个支持该人数的游戏作兼容默认）。
  2 名 BOT 现在可以开局（rails），放入新目录仍不会自动接入宿主。
- **四层结构**：纯内核（`src/game-rails/engine.cjs` + `map-data.cjs` +
  `policy-baseline.cjs`）→ DSH 动作插件（`src/game-rails/plugin.mjs` + cordis.patch +
  package，`game_play({actionId})` 同一已验证契约）→ 空间牌桌 UI
  （`renderer/openbot-game-rails.js`：地图/市场/座位/吸底手牌）→ Benchmark 适配
  （`src/game-benchmark.js` 游戏清单与筛选取自注册表，模拟池新增 60 局 rails，
  与本机池严格分列）。

## 使用

在此目录执行 `npm run game:lab`（隔离资料 `.game-space-lab/`，与正式 App 不共享）。
「更多 → 游戏空间」建空间后新建牌局：先选参赛 BOT（2–4 个），
再在「游戏」下拉里选择支持该人数的游戏——2 人只有铁道计划，3 人斗地主/铁道计划，
4 人麻将/铁道计划；规则 BOT 不调用模型，模型模式用该空间 BOT 的本机 API 连接。

## 信息边界

模型每回合只收到自己的观察（手牌按颜色计数、本人任务票）+ 公开地图/市场/座位 + 当回合
合法动作表，经真实 DSH runtime 的 `game_play` 工具返回 `{botId, turnRef, actionId}` 回执，
宿主复核后才推进；非法/缺失/失败回复明确暂停，无规则策略暗中接管。种子、牌堆与任务牌堆
顺序、对手私有牌不出宿主；回放遵守同一视角边界；暂停先 abort 再等待，迟到回执不落盘；
退出后恢复为暂停且不自动重调模型。观战视角支持指定参赛 BOT（rails 与斗地主声明 `viewer`）。

## 验证（全部在本工作树实际执行）

- `npm run test:game-space`：30/30 通过。含 rails 内核 72 局全种子守恒（88 张车皮牌、
  24 张任务票、火车节三重守恒）、字节级回放、观察无泄密、非法动作不可变更、
  任务票/最长铁路计分、注册表约束（mahjong 拒 2 人、rails 拒 5 人、未知 gameId 拒绝）、
  大厅完成局进入本机榜、真实 DSH 装载 rails 插件并拒绝白名单外动作；
  斗地主/麻将既有测试全部保持通过（DSH 夹具显式补 `game` 字段）。
- `npm run test:game-rails-ui`：真实源码 Electron 闭环，10 项检查通过。注册表建 2 人
  rails 大厅 → 规则 BOT 完整 74 手对局（真实 DSH 逐手调用，0 模型请求，结算 a=52 / b=18）→ 地图 18 城
  33 线全部渲染、线路按 BOT 颜色着色 → 逐回合回放（起点 0 与终局结果一致）→
  模型回环（自有 loopback 端点）：真实 DSH 裁决合法动作、断言请求不含 seed/私人聊天/
  记忆/对手暗牌 → 暂停拦截未决调用且迟到回执不落盘 → 非法模型动作显示可操作错误、
  不推进无回退 → 深色 980×720 地图与手牌可用（手牌吸底常显）→ 英文界面重启保持
  大厅/结果/语言 → 原 BOT 私人聊天与记忆字节不变。截图与回执：
  `research/game-rails-20261022/source/`（7 张图 + verification.json）。
- `npm run test:game-space-ui`：既有斗地主/麻将 e2e 无回归（17 项检查、23 图）。
  适配点：demo 池 240→300（新增 60 局 rails 模拟）、本机池 rails=0、
  排行榜摘要游戏名改由注册表数据渲染。
- `npm run check:ui-baseline`：通过。基线 id 更新为
  `openbot-native-ui-20261022-game-rails`，被改动的 5 个受保护文件重冻结，
  新增 rails 渲染/素材 15 个文件纳入保护集（共 261 个文件 + 1 个 inline 样式块）。

## 素材与许可

`renderer/assets/game/rails/` 全部为原创 SVG：脚本组合基础几何图元的侧视蒸汽机车字形、
8 色车皮牌面 + 机车牌、任务票版式、火车棋子剪影；游戏图标 `icons/rails.svg` 延续既有
图标风格（支持主题 CSS 变量）。无位图包装、无第三方美术、SVG 内无文字元素；
城市名/分值由界面层文本渲染。逐文件 sha256 与方法登记于 `renderer/assets/game/manifest.json`
（90→101 件）与 `renderer/assets/game/LICENSES.md`，方法说明见
`renderer/assets/game/rails/README.md`。地图几何由内核 `map-data.cjs` 生成
`renderer/openbot-game-rails-map.js`，测试交叉校验防漂移。

## 冻结与摘要

- 分支 `codex/game-rails-20261022`，基线冻结提交 `7a52291`（实现 + 261 文件保护集），
  记录提交 `1b5d38e`（把 `uiSourceCommit` 指回冻结提交，沿用 `22ee242→34f001f` 的记录方式）。
- 桌面源码指纹（HEAD `1b5d38e`）：`e3b312a067a22c3b…`；rails e2e 与斗地主/麻将回归 e2e
  均在该树实际重跑，`verification.json` 内 `sourceSha256` 与之逐字一致。
- 基线守卫输出 `installedSourceSha256` 记录的是冻结时源码摘要；**本候选未安装**，
  canonical `/Users/mac/Applications/OpenBot.app`（0.12.4）未做任何改动。

## 已知限制

- 模型模式仅支持空间内本机 API 模型 BOT（沿用既有 runner 边界）；CLI/ACP/远端 BOT
  只能以规则模式参赛。
- 本机 Benchmark 无可信提交服务，只代表本机完成的对局；模拟榜仅用于演示流程，
  不得据其宣传模型优劣。
- 4 名 BOT 在 980×720 下的牌桌需要滚动查看部分座位信息（2 人局地图、市场、座位、
  吸底手牌同屏）；这是地图类游戏在该窗口的取舍，已如实记录。
- 铁道计划为原创改编，未复用任何在售桌游的受保护地图/美术/名称；积分仅为本地游戏分。
- 本候选未构建 DMG、未做打包态验收、未合并与安装；如需交付 App，须按项目规则
  从同一冻结源码走完整打包与安装核验。
