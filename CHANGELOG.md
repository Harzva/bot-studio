## 1.0.33 — 启动归档进度窗与窗口接管（2026-11-08）

- 首次启动或上次退出归档未完成时，不再只看到空白等待：启动 250ms 后显示居中的无边框进度窗，列出当前阶段、已用秒数、归档文件数和字节数。正常快速启动不会出现这个窗口，也不增加启动延迟。
- 进度窗跟随系统明暗主题，置顶但不抢焦点；主窗口 `ready-to-show` 后自动关闭，主窗加载失败或 renderer 崩溃时也会关闭，不会永久遮住错误状态。
- 归档阶段标题与内容对齐：`checking` 检查资料、`waiting` 完成上次退出的归档、`archiving` 归档资料、`verifying` 校验归档完整性、`publishing` 写入完成回执、`ready` 资料就绪。
- 启动归档仍由宿主写栅栏同步执行，不挪到后台线程，避免归档与业务写入并发；本版只改变等待体验，不改归档、恢复和资料写入语义。
- 执行器切换入口下放到输入框工具栏，并保持常驻可见；与头部按钮共用同一对话框，关闭后焦点回到打开它的按钮。
- 切换面板显示模型清单、可用状态与来源：顶部显示 Magpie 安装/启用状态和模型数、执行器目录 harness 数量；每个执行器显示 `App Server`/`CLI`/`ACP`/`API`/`AG-UI` 徽标，已读取或缓存的模型名，以及 Codex 目录、ACP 协商、CLI 参数、OpenBot 模型连接/Magpie 网关等来源。未读取的模型明确标为未知或需协商，不伪造在线状态。Magpie 状态只读取，不触发安装或同步。
- 隔离 QA：快速冷启动不弹 splash 直接进主窗；热启动 splash 0.32s 后主窗接管；8000 文件/64.5MB 慢启动 4.0s 后主窗接管，splash 自动关闭。归档进度实测显示 9% · 736/8000 文件；输入区执行器面板 6/6 通过，Codex 模型清单、Magpie 模型名、ACP 未知态和焦点返回均有实图。
- 回归：unified workspace recovery/profile/lifecycle 43/43 通过；UI 基线 `openbot-1.0.32-group-pets-r23` 未变。

## 1.0.32 — 侧栏卡片矩阵、设置页层级修复与三视角回归（2026-11-08）

- 设置页改为真正的全窗口目的地：modal 遮罩层级从 50 提到 80，打开设置时 app rail 隐藏并进入 inert，关闭后恢复 rail 与 `#btn-settings` 焦点；其他 modal 也不再被 52px rail 压住。
- 恢复小组矩阵：每个分组可独立切换列表/卡片布局，支持 1/2/3 列响应式、紧凑 rail 保持图标列；布局写入 organization 的 `groupLayouts`，删除分组时自动清理。
- 恢复“拖到 Bot 右侧变卡片”：列表分组最右 58px 作为落点，松手前只预览、不写盘；松手后写入 `after/grid/right` 与分组布局，reload 后保留。普通多列行列插入仍使用独立边线，不误触卡片槽。
- 分组标题新增“整组 Pin 桌面宠物”：一次原子提交全组成员，保留其他分组已 Pin 的宠物；再次点击只收起本组。搜索时仍按整组处理，Space 模式只处理当前可见成员，32 只上限不静默截断。
- 侧栏进入单列宽度时隐藏分组标题和 Bot 文本，只保留头像；宽侧栏继续显示分组、列表/卡片和整组桌宠操作。
- 拖动起手时补偿空 lane 高度，避免指针下的 Bot 行跳动；紧凑大字号且存在 peer 时，Bot 行宽补到 58px，防止头像/信号/主 Bot 星标被裁切。
- 右侧关联与三视角联动完成 EX12–EX17 隔离实包验收：右栏自动补充另外两类关联、可独立折叠并持久化，视角轮换不改变中心对象和协作计数。三视角实验仍为显式开关，默认关闭，不改现有导航。
- 未混入本版：旧侧栏“更多”收纳（与 app rail 信息架构冲突）、Classic/Dynamic 视觉切换（1.0.31 已主动下线）、聊天历史目录（已主动下线）、任务 HTML 安全预览与 benchmark artifact 绑定（需整条安全链）、GrokBot fleet 导入、空间队长记忆和跨 Bot 幂等硬化；这些列入 1.0.33 评估。

## 1.0.31 — 暖会话、三视角实验与设置 rail（2026-11-08）

- Codex 工程 Thread 改为常驻 app-server + Thread 预热：打开工程会话即 attach，后续轮次复用同一连接，消除每轮握手；daemon/direct 两种宿主、warm key、A/B/A 可见性、TTL/LRU 与空预热安全删除均按既有边界实现。预热不写 Run/transcript/operation/activity，不调用 turn/start。
- 记忆迁移与 Markdown：支持从 Grok Bot、Codex、Kimi 等本机会话只读扫描、预览、脱敏和去重导入；导入会话与普通聊天统一保留 Markdown 显示。
- 上下文治理：按模型能力缓存窗口，派发前做预算与确定性压缩，溢出后显式恢复；保留任务目标、系统规则和完整工具批次，未知结果不自动重放。
- TaskReceipt v0：完成回执、按 Run 覆盖、unknown 锁与显式解封；完成命令自动封存至多一次，失败不自动补写或重试。
- 桌面 rail：设置入口移到最左侧常驻 rail；新增固定/隐藏当前 Bot、聊天记录导航和 rail 菜单定位；保留 1.0.30 的桌宠、皮肤、侧栏分组、TaskReceipt 与执行器功能。
- 三视角联动（实验，默认关闭）：顶部单按钮轮换 BOT、任务会话和文件；左栏只显示一种，右栏补充另外两类关联；偏好按空间持久化，不与同轮保存竞争。
- 设置页继续沿用 1.0.30 的自然控件、头像尺寸和浅/深色主题；本轮重新登记 UI 保护基线 `openbot-1.0.31-warm-perspectives-r17`。
- 验收：unified workspace 502/502、UI baseline 429/429、功能包 122/122、focused sidebar/perspective 88/88、侧栏头像实机渲染 52 项通过；三视角 EX12–EX16 隔离验收通过。候选包暖会话 12/12，submit→`turn/start` P50 234 ms / P95 332 ms；正式 App 已安装并通过普通 LaunchServices 启动。构建、备份、安装与回退证据见 `docs/release-1.0.31.md`。

## 1.0.25 — 19 组功能统一集成（验收中，2026-11-03）

- 保留 1.0.24 的设置搜索、长文本编辑、实例经验与文件、任务权限和 Linux 只读桌面观看，并合入其余 13 组的现有实现。
- BotBar、Mac ComputerUse、NAS 入口与 OpenScreen 使用可选签名插件；Git 导入复用插件市场，设备入口复用现有 Node，避免增加第二套执行或安装服务。
- 合流修复覆盖输出保护与语音链、取消后的插件激活、LAN 并发连接、视频处理停止未知和窗口授权过期。正文通过完整输出检查后才进入显示或朗读。
- 此版本为联合候选。微信语义配置、真实设备/声音/外部服务、最终包与正式安装的验收状态分别记录，不能由源码合入或模拟测试推断完成。详见 `docs/all19-integration.md`。

## 1.0.22 — 真实产物验收与派单预算修复（候选，2026-11-01）

- BenchmarkBot 的 CLI/桌面入口复用真实派单路径；任务完成只进入待验收，由拥有者提交独立产物运行回执评分。历史按回复长度得到的成绩单列，不计入能力测量。
- 网页验收实际检查浏览器交互与尺寸，命令行产物在受限进程中验证正常/错误输入；题目、任务、输出和验收器摘要绑定。能力线分别保存难度与连续结果，环境故障及未知结果不冒充能力失败。
- 桌面与外部执行器接入兼容多种消息结构的有界上下文压缩，保留任务目标、系统规则和完整工具批次；历史摘录保持低信任。原始会话不改写。
- 实测定位文字派单 4096 token 覆盖全局设置导致截断，统一为 16384；模型调用遵守原任务剩余期限及 120 秒上限，截断仍报错、不自动重试。
- 自动归档候选支持固定身份的 SanDisk 卷，保留缺盘、链接、配置热改和卷重挂载拒绝。正式旧版本迁移尚待独立验收。
- 真实基线、后续回归、协作者贡献及交付状态见 `docs/rsi-1.0.22-plan.md`。源码测试不代替打包、正式安装或完整 RSI 自迭代验收。

## 1.0.21 — BenchmarkBot 状态同步 + 自动评分（2026-11-01）

- BenchmarkBot 状态从磁盘重读（reload）：外部评分/CLI 直写对运行中进程可见。
- 任务终结自动评分钩子：直通挑战完成后自动调 scoreRound 并升降难度。
- `benchmark` 命令加入 CLI 白名单；CLI 桥新增 `POST /v1/benchmark` 路由。
- 验收：benchmark-bot 6/6、superbot-thread 6/6、ui-baseline 通过。

## 1.0.20 — 上下文压缩 + maxTokens 16384 + BenchmarkBot RSI（2026-11-01）

- 上下文自动压缩（`src/context-compact.js`，CodeBuddy/Kimi 3.1 实现，ZCode 审查集成）：外部执行器长会话在进入组装前确定性折叠旧消息（maxChars 60000/keepRecent 16），解决 STREAM_INCOMPLETE。
- 外部执行器 maxTokens 2048→16384：外部渠道 Bot 可以写完整脚本、生成页面、起草长文档。
- BenchmarkBot RSI 循环全链路（1.0.19 延续）+ CLI 桥 `/v1/benchmark` 路由。
- 多智能体协作验证：CodeBuddy(Kimi 3.1) 写实现 + ZCode 审查集成 + OpenBot Bot 审查代码。
- 验收：context-compact 4/4、external-executor 1/1、superbot-thread 6/6、benchmark-bot 6/6、ui-baseline 通过。

## 1.0.19 — BenchmarkBot RSI 循环全链路（2026-11-01）

- BenchmarkBot 出题器（`src/benchmark-bot.js`）：从能力模板生成递增难度挑战（easy→extreme 五档），派发解题 Bot，确定性验收，自动升降难（防抖），状态持久化。
- CLI 桥新增 `POST /v1/benchmark` 路由；主进程 BenchmarkBot 工厂把挑战经 TaskBoard 派给真实 Bot（真实执行器绑定、真实产物回传）。
- `openbot benchmark run/status` 命令加入白名单；RSI 闭环：出题 → 真实派发 → 真实解题 → 真实验收 → 升难 → 循环。
- 验收：benchmark-bot 6/6、superbot-thread 6/6、ui-baseline 通过。

## 1.0.18 — Super 模式设置卡（试验开关可见可切）（2026-11-01）

- 设置页新增「Super 模式（试验）」行：说明直通语义与 unknown 升级保证，按钮实时开关（立即生效，无需重启）；主进程 IPC（superbot:status / set-enabled）经 superbot-thread.validateConfig 校验后写开关文件。
- 验收：check:ui-baseline 通过、superbot-thread 6/6。

## 1.0.17 — Super 模式接线完成（试验，默认关）（2026-11-01）

- Thread 直通三处接线全部完成：①主 Bot 派单成功时登记会话订阅；②桌面会话消息入口确定性判定（decide → 直通投递/升级给人/原路径）；③任务终结时排队补充自动生成续接任务并续订。开关文件 userData/superbot-mode.json（{"enabled":true}），默认关闭、关闭时行为与 1.0.16 一致。
- 验收：superbot-thread 6/6、executor-service 31/31、feishu 38/38、check:ui-baseline 通过（renderer 分支不触保护集）。

## 1.0.16 — Super 模式决策核心 + 全量人话报错（2026-11-01）

- Thread 直通决策核心（`src/superbot-thread.js`）：派单任务的后续消息可直通接收 Bot（会话订阅账本、unknown 升级给人、终结自动退订、订阅冲突拒绝）；本版先合入确定性决策核心与开关语义，桌面会话入口接线随下一批（设计 docs/superbot-mode.md）。
- 执行器全部拒绝码携带人话原因：集中式对照表覆盖 48 处拒绝（权限、过期、占用、绑定无效、身份变化等），聊天界面不再出现裸错误码。
- 飞书两级准入（1.0.15 已上线）随本版继续；监督停滞检测继续生效。
- 验收：executor-service 31/31、feishu 38/38、superbot-thread 5/5、dispatch 11/11、check:ui-baseline 通过。

## 1.0.15 — Super 模式（试验）第一批：渠道两级准入 + 执行器报错说人话（2026-10-31）

- 渠道两级准入的程序层（`src/channel-admission.js` + 飞书 dispatcher 钩子）：确定性规则（chatId/chatType/senderId/textContains → pass|ignore）在事件进入任何会话前筛选；规则随连接持久化、可独立更新；无规则或未启用时行为与 1.0.14 完全一致；拦截计数随连接状态暴露。语义层仍归各 Bot 策略。Super 模式总开关与设置页入口随下一批（1.0.16）。
- 执行器报错说人话：`EXECUTOR_OUTCOME_UNKNOWN` / `EXECUTOR_COMMIT_UNKNOWN` 三处拒绝现在携带完整人话原因（哪个 Bot、什么阶段、不自动重放的纪律、下一步动作），错误码不变。聊天界面即时生效（渲染层本就显示 message）。
- 监督者跨轮进展信号（stagnant）随本版首次进入安装包（1.0.14 时仅入主线）。
- Thread 订阅直通：设计定稿见 docs/superbot-mode.md，实现排 1.0.16（勘察确认对外渠道会话已天然直通，缺口仅在桌面任务会话）。
- 验收：feishu-admission 5/5、feishu 38/38、executor-service 30/30、监督 36+25/25、check:ui-baseline 通过。

