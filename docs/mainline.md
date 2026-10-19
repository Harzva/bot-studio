# 原生 UI 与内核统一主线

开发以用户指定的 `/Users/mac/Applications/OpenBot.app` 原生 UI 为视觉基线。
它的完整源码对应 `codex/0.9.2-native-ui` 的 `6bbd00a`，安装记录的源码摘要为
`2433c187e5e66f464616ee209a97f8d3e20cc86d8f7f58e2e01e0e5904b8f407`。
已只读比对安装清单中的 102 个源码文件，均与这条干净主线一致。

本轮从该提交整合内核开发线 `b421d7f`，保留完整原生 UI 谱系，不能用旧
`renderer` 替换。之前 `4107bd7d…` 的候选属于独立内核线，只能代表其当时
的功能验收，不是本次视觉基线的后续交付。历史回执保留，新交付另行验收。

## 功能放在哪里

| 能力 | 现有入口 | 本轮边界 |
| --- | --- | --- |
| 主脑交办、模型与 Harness | 对话；Bot 设置中的模型/连接 | 沿用原生 UI，不增加日常配置墙 |
| 工具和执行权限 | Bot 设置 → 工具与权限 | 合入后端授权、撤权与版本保护；容器授权不等于已有容器执行器 |
| 按需开屏、默认每宿主两屏、排队和回收 | 工作区 → 屏幕；既有进度 | 使用同一资源池，不为每个 Bot 自动创建环境；跨宿主总额另验 |
| 任务恢复与只读远程任务 | 工作区 → 任务/审计 | 保留原生任务行；连接重取仅更新视图，不重派或恢复旧审批 |
| 主 Bot、运行版本和构建范围 | 连接云端 → 高级设置中的节点信息 | 运行信息默认折叠，不改变两侧角色或迁移账号 |
| 外部 MCP、飞书与微信适配 | 设置 → 应用连接；后端外部入口 | Telegram转原主Bot高级配置；微信ClawBot/飞书为自建指南，不宣称原生扫码或已升级生产入口 |

右侧 Bot 设置沿用这套原生界面，默认保留名称、形象和模型；其余细项集中在
“高级设置”按钮后。表中的工具、连接等 Bot 配置入口均位于该高级区。
“更多”菜单以“Bot 设置”命名入口，避免与面板内部的高级按钮混淆。

## 防止回到旧界面

`renderer/ui-baseline.json` 固定已确认 UI 的资源摘要和内联样式摘要。
`npm run check:ui-baseline` 检查 CSS、角色、布局模块、资源及内联样式；
`build:mac` 在处理资源前后与源码快照内都执行检查。发布检查要求记录的
UI 基线一致，并继续校验源码、ASAR、生产依赖、签名和 DMG。

这是一道固定基线的回退检查，不能替代交互测试或视觉判断。更改 UI 时先
对照实际 App 验收，再审阅并更新摘要；不能将未知资源的摘要自动接受为新基线。
`renderer/index.html` 的功能接线可以更新，原生内联样式仍受保护。

每次交付同时记录 UI 来源、内核来源、源码摘要、实际产物和验收范围。
同版本号、测试源码或打好 DMG，都不代表已安装或云端正在运行的程序已更新。


## 原生主线归并记录

整合代码提交为 `cd8129998296235d618809bdcf8665041d095a96`，原生 UI 和冻结
内核均为它的祖先。实际打包、旧数据升级、双 Chromium 屏幕与视觉结果见
[`native-mainline-verification.json`](native-mainline-verification.json)。

桌面后续入口为同级 `work/0.9.2-native-ui` / `codex/0.9.2-native-ui`，
本轮验收产物保存在独立 `work/native-mainline-evidence/20261019-01/`。
最终分支快进结果在该目录 `promotion.json` 和工作区 `OPENBOT-CURRENT.md`，
不是按“最后修改时间”猜测。旧的忽略目录 `dist/` 或 `build-info.json` 不能
当成已更新产物；重新构建，或使用回执指定的已核验候选。

候选仍为 `0.9.2` 开发整合，未替换用户安装 App、未升级生产 Node 或微信入口。
WorkBuddy 冻结点之后的安卓提交与未提交修改留在其分支，按其验收单独整合。


## 此前交付：简洁 Bot 设置与高级入口

当前功能代码 `c43040b` 在这条原生主线上继续；右侧基础区只有名称、形象与
模型，其余原有细项在“高级设置”内。UI 基线经过这次明确授权的行为与视觉
审核，仅更新 Inspector 脚本和设置样式两个文件，其余33文件及内联样式不变。
`uiSourceCommit=96348b3` 指本次干净起点，不是新功能完成提交；实际包的完整
源码摘要为 `280c176e2ed76f6a26224377cc3373e8fec61c7a01a87f70b9d5fc90eb94519f`。

最新产物与命令见 [`bot-settings-advanced-verification.json`](bot-settings-advanced-verification.json)。
独立构建树为同级 `work/native-settings-advanced`，证据为
`work/native-mainline-evidence/20261019-advanced/`。日常开发仍在本原生主线，
不能把上一轮整合树当成最新入口。最终候选未替换当前正在运行的安装 App。


## 当前安装状态

2026-10-19已覆盖唯一正式入口 `/Users/mac/Applications/OpenBot.app`。
当前代码 `7b01894236ac1152cbf9655922f8caceba94754b`、sourceSHA
`c0d96f2293c3a383a0e3692a98664ee3005a5f57a334fe6e7b4f44a5e6428c85`，
builtAt `2026-10-19T13:58:52.244Z`。Codex式聊天刻度与问答预览、阅读位置保护及
原生设置“应用连接”已实际安装。主脑模式隐藏Bot左栏，普通模式仍保留导航；
没有把用户已切换的模式强制改回。原数据保留，实际包和运行见
[最新回执](chat-history-apps-verification.json)。

UI基线 `openbot-native-ui-20261019-chat-navigation-apps`，保护摘要 `e414616b…`；
明确审查4个保护文件，其他31个及inline样式不变。干净起点 `a3f40fb` 和冻结内核
`b421d7f` 的谱系保留。构建树 `work/native-chat-history` 固定7b01894，最终产物在
`work/native-mainline-evidence/20261019-chat-history/artifacts-r2/`；首包feb9749在最后
草稿保护补丁前，仅保留为已作废候选证据。日常开发始终回本原生主线。

[上轮贾维斯回执](jarvis-sidebar-verification.json)与[此前安装回执](installed-desktop-verification.json)
保留历史事实。后续不根据版本号/忽略dist猜最新，不覆盖WorkBuddy Android/Hub/其他右栏WIP。
