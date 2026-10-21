# 监督者 BOT × Awesome Bot 市场（0.10.24 源码候选）

本轮把「任务监督 BOT」作为有版本的 `bot-role` 上架到 Awesome Bot 市场，并在原生 UI 打通：市场源管理 → 搜索/详情/安装计划 → 受控安装与真实 ID 对账 → 安装后配置引导 → 真实执行者派单 → 证据验收 → 人工升级/停止。基于 native-harness-adapters 的 `5d5b836`（0.10.23），窄合 supervisor-role 与市场候选的适用部分。

## 用户路径

1. **添加市场**：聊天顶部「更多 → 市场 → 市场源」。默认内置 Awesome Bot 源（`https://harzva.github.io/awesome-bot/registry/index.json`，未签名、未标官方）；可添加兼容的 HTTPS `openbot.market.registry/1` 索引——添加前会真实读取并按引擎校验（schema/签名/有效期），失败给出可理解错误；支持启用/停用、刷新、移除（默认源只能停用）。源与本机安装记录持久化，重启保留。
2. **找监督者**：「Bot 模板」搜索「监督」。目录合并所有启用源，来源与 `verified` 状态始终显示；目录目前未签名，不标官方。
3. **详情**：职责全文、首次引导、示例任务、版本、来源、许可、宿主能力要求（`x-requires`：本机 API 模型、本机执行 BOT、开启工具并具备管理权限的主 BOT、工作目录内产物检查、逐任务审批）。模板声明 `openbot >= 0.10.24`，旧宿主在计划阶段直接拒绝，不装出无法工作的角色。
4. **安装**：「查看安装计划」展示将创建的 BOT、冲突改名、警告与权限收回说明，用户确认后走与「导入配置包」相同的受控导入（`fleet.importBundle` merge），权限一律不随安装授予；导入回报的实际 Bot ID 写入 `market/installed-templates.json` 收据。重复点击、崩溃恢复、重启后再次安装都幂等返回原 BOT；BOT 被删除后收据标记失联并允许重装。没有实现自动更新/回滚。
5. **配置（安装不授权）**：「已安装」页显示逐项状态清单（模型/工具），「打开这个 BOT」进入真实 BOT 设置：选择本机 API 模型、开启「启用工具执行」、「设为主 bot」（监督宿主要求本机有工具的主 API Bot）。
6. **交办**：在监督 BOT 对话中给出原目标、完成标准、执行 BOT（ID）、最大轮数与产物检查，发送后按真实审批流确认「启动有限任务托管」。执行 BOT 用本机已绑定并登录的 Codex CLI（新建窗口执行器选择器创建）。
7. **监督**：每轮执行结束宿主自动唤醒监督者（真实模型），对照原目标、停止原因、已作决定与产物证据判断继续/返工/完成/交人；轮数用尽或无法判断转「待人处理」。「已安装」页实时显示状态徽标（待配置/已可使用/监督中/已验收完成/待人处理/已停止）、轮数、执行者、最近判断、产物核验（文件名 + SHA-256 前缀），并提供「停止托管」与「打开监督 BOT 处理」。

## 停止与恢复语义

沿用监督候选的产品语义：用户停止（聊天取消、`supervision_stop`、界面「停止托管」）先持久写 `paused` 再取消在途工作，迟到输出与重启不复活；正常回合结束 ≠ 原任务完成；歧义中断、回执缺失、身份变化一律转待人处理，不自动重跑副作用。应用关闭期间不运行模型。

## 实现边界

- **引擎复用**：`vendor/awesome-bot-engine/` 是 Awesome Bot 固定引擎快照（PROVENANCE 记录来源 commit 与逐文件 SHA）。目录读取、内容摘要、版本门禁、plan、materialize 全部复用，没有第二套解析。
- **双协议并存**：Bot 模板走 OpenBot registry 协议；DSH 工具插件继续走其官方协议与既有宿主准入（Agent 设置里的插件管理），本轮未把两者混成一个映射。
- **监督模型**：监督者必须是本机 API Bot（真实模型判断）；Codex 账号担任监督者的生产路由不在本轮范围。执行者是独立本机 CLI BOT。
- **发布边界**：Awesome Bot 仓库的监督者条目在 `codex/supervisor-listing` 分支（本地已提交、53 项测试通过）；GitHub Pages 上的公开 registry 在发布前不含该条目，默认源可真实读取现有 146 条。闭环验证使用本地 HTTPS fixture 源承载该条目（`NODE_EXTRA_CA_CERTS` 仅注入测试进程，产品仍只接受 https 与完整性校验）。
- 安装包不携带账号、聊天、记忆或托管授权；模板声明的能力不等于模型/工具真实能力。

## 验证

- `npm run test:market-source`：9 项离线单元（源管理/计划门禁/安装对账/幂等/收据 fail-closed）。
- `npm run test:market-native`：真实隔离 Electron 14 项——真实公网读取默认源（146 条）、验证式添加本地 HTTPS 源、目录合并与来源标注、计划/详情/要求、安装对账、防重复、重启持久、卸载边界、面板打开。
- `npm run test:supervision` / `test:supervision-native`：监督候选原 18 项与真实 Electron 监督链路。
- `npm run test:closed-loop`：真实 UI 全闭环（干净隔离 userData、真实 DeepSeek 监督判断、真实 Codex CLI 执行、真实审批点击），覆盖添加源→安装→配置→交办→完成→重启保持→第二任务停止→重启保持停止；截图与分步记录在证据目录。
- `npm run check:ui-baseline`：123 项保护 + 1 inline（新增 openbot-market.js/css，原 121 逐字保持）。
- 精确结果见 `docs/supervisor-market-verification.json`；证据 `work/native-mainline-evidence/20261021-supervisor-market/`。
