# @openbot/dsh-game-tycoon（大富翁插件包）

独立 MIT DSH 动作插件 + 确定性经营策略内核，是注册表化架构接入的**第二款游戏**：
宿主 service/runner 零改动，只新增注册表一项 + 本目录 + 界面模块。
把本目录放进任意插件目录**不会**自动出现牌桌——装入、校验与落盘仍由可信宿主完成。

```text
game.json          宿主描述：gameId tycoon、名称、图标、规则版本、人数 2–4、观察方式、界面入口
plugin.mjs         DSH 工具：game_play({actionId})，仅接受宿主注入的当回合 actionIds，
                   返回 {botId, turnRef, actionId} 回执
cordis.patch.yml   [{"insert":[{"id":"openbot-game-tycoon","name":"./plugin.mjs"}]}]
engine.cjs         纯规则内核：种子化双骰子与机会牌堆、买卖/升级/收租/破产清算，
                   start/legalActions/apply/observe/choose 与其他游戏同形
map-data.cjs       静态规则数据：24 格棋盘、5 色地产组、8 张机会卡、全部经济常数
policy-baseline.cjs 规则基准策略（零供应商请求），只消费引擎的只读投影
RULES.md           固定规则 1.0.0 与 Benchmark 计分口径
```

## 首版简化（如实话明）

无双骰再走、无监狱/保释、无抵押贷款、**无玩家间交易与拍卖**——交易谈判是后续
里程碑（需要结构化提案协议与跨回合裁决，不能悄悄塞进单回合动作白名单）。
当前经营策略体现在：购置现金垫管理、同色组凑集（租金 ×2）、升级回报与破产风险
（现金不足自动清算）。机会牌堆顺序是唯一隐藏信息。

## 素材

棋盘格、骰子点数、棋子与图标均为 DOM/内联 SVG 渲染（主题变量驱动，深浅自适应），
唯一新增位图外素材是原创图标 `renderer/assets/game/icons/tycoon.svg`
（登记于 `renderer/assets/game/manifest.json`）。游戏不使用任何在售桌游的受保护素材。
