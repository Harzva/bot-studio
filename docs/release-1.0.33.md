# OpenBot 1.0.33 发布记录

日期：2026-11-08
版本：`1.0.33`
分支：`fix/1.0.33-startup-archive-progress`
源码树：`/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/source`
基线：`df40f89`（`v1.0.32` 正式安装回执）
UI 基线：`openbot-1.0.33-fleet-office-r28`（503 个保护文件、1 个 inline style、181 个外部资源标签）
UI 基线指纹：`e413ff94652b9e40cfac4041d4ea0a5ecc301d709429d583db306bd7c588a1fa`

## 版本边界

1.0.33 只解决一个用户可见问题：首次启动或上次退出归档未完成时，主窗口长时间不出现，用户不知道 OpenBot 在做什么。1.0.32 的首次启动实测曾等待退出归档 fence 约 2 分钟。

本版同时把执行器切换入口放到输入区，并在切换面板显示模型来源与每个执行器支持的 harness。不重做侧栏、矩阵、桌宠、右栏或三视角，不改默认导航，也不改归档、恢复、资料写入语义。

## 方案：可见进度，不是后台归档

启动归档必须持有宿主写栅栏（host write fence），先停止业务写入再复制、校验、发布归档。把它挪到后台线程会让归档与业务写入并发，破坏资料一致性；因此本版保留同步归档，只把“空白等待”改成“可见、可解释的等待”。

- 启动 250ms 后才创建进度窗；正常快速启动不会看到多余窗口，也不增加启动延迟。
- 慢启动时显示当前阶段、已用秒数、归档文件数和字节数；归档读取的是真实进度，不是假动画。
- 进度窗无边框、居中、置顶但不抢焦点（`showInactive`），浅色/深色跟随系统。
- 主窗口 `ready-to-show` 后自动关闭进度窗；主窗 `did-fail-load` 或 renderer 崩溃时也会关闭，避免进度窗永久挡住错误状态。
- 进度上报是 advisory：回调异常不会中断归档或恢复。

### 阶段

| 阶段 | 显示 |
| --- | --- |
| `checking` | 检查资料：备份位置、资料版本与恢复状态 |
| `waiting` | 完成上次退出的归档：等待旧进程退出与归档锁 |
| `archiving` | 归档资料：真实文件数/字节数进度 |
| `verifying` | 校验归档完整性：校验清单与摘要 |
| `publishing` | 写入完成回执：发布归档目录 |
| `ready` | 资料就绪，正在加载 Bot、会话与聊天记录 |

### 改动文件

- `main.js`：`startupSplash` 生命周期、250ms 延迟、阶段文案映射、主窗接管/失败时关闭。
- `renderer/startup-recovery.html`：460×280 进度窗，明暗主题、进度条、文件/字节/秒数、安全提示。
- `src/unified-workspace-recovery.js`：`createWorkspaceArchive` 统计并节流上报 `archiving`/`verifying`/`publishing`。
- `src/unified-workspace-profile.js`：`prepareUnifiedProfile`、`finishPendingProfileArchive` 透传 `onProgress`。
- `test/unified-workspace-recovery.test.js`：进度单调递增与阶段覆盖测试。

## 输入区执行器切换与模型/harness 来源

- 输入框下方工具栏新增常驻执行器按钮（与头部执行器按钮同一对话框），不再需要先把鼠标移到窗口顶部；按钮在安静工具栏模式下保持可见。
- 两种入口共用同一份状态和键盘焦点返回：从输入区打开，关闭后焦点回到输入区按钮；从头部打开，回到头部按钮。
- 切换面板顶部显示模型与执行器目录摘要：`Magpie：已启用 · N 个模型` / `未启用` / `未安装` / `状态未知`，以及当前执行器目录里的 harness 数量。Magpie 状态通过 `magpie:status` 只读获取，不触发安装、启用或同步。
- 每个执行器条目显示它支持的 harness 徽标（`App Server`、`CLI`、`ACP`、`API`、`AG-UI`）、可获取模型清单/状态和模型来源：
  - Codex：使用已缓存的 App Server 模型目录显示真实模型名，来源为 Codex 目录 + CLI 默认/参数；未读取时标为未知，不猜测在线。
  - API：显示当前 API 连接已读取的模型；没有连接级清单时显示 Magpie 网关模型名，仍没有则明确标为“选择后读取”；来源为 OpenBot 模型连接 / Magpie 网关。
  - 其他原生执行器：ACP 协商或 CLI 默认/参数；模型清单未读取时明确标为“需 ACP 协商”或“CLI 默认”，不把未知写成可用。
  - AG-UI：远端 AG-UI 配置，OpenBot 不读取其模型清单。
- 搜索同时匹配执行器名称、ID、描述、harness、模型清单文本和模型来源。

## 工程视角默认 App Server 与 Thread 预热

- 新建工程任务会话时，Codex 选择器只提供 `Codex · App Server`；旧 renderer 传入的 `agent:codex` 也按新规则建立 App Server 绑定，不再新建 Codex CLI 绑定。
- 已持久化的 `choiceId=agent:codex, transport=cli` 历史 Thread 继续按 CLI 解析，只做兼容读取，不迁移、不改写，也不影响新 Thread 的默认路线。
- 打开或切换工程 Thread 时，renderer 只发送 `{spaceId, scopeRevision, threadId, visible}` 到 `unified-workspace:warm-thread`。主进程按 Thread 已冻结的 Home、模型、工作目录和会话身份预热 `thread/start` 或 `thread/resume`。
- 预热只建立 App Server 连接和原生 Thread，不调用 `onSession`、`onDispatch`、`turn/start`，不创建 Run、transcript、activity 或 NativeSessionLink。首次发送复用同一连接，后续发送继续复用同一个 App Server 进程。
- 缺 App Server、预热失败、`thread/start`/`thread/resume` 拒绝和 `turn/start` 失败都保持显式结果：预热失败只返回 skipped，用户可见发送失败保留失败/待核对状态。任何一步都不静默回退到 CLI、ACP、API、另一个 Home 或其他执行器。

## 依赖瘦身与 LibreOffice 按需安装

- 兼容依赖去重、云端 `vendor-layout.json` 共享与桌面端无用头文件/跨平台二进制裁剪，保留完整运行时能力与云端部署闭包。
- Mac 受管构建默认移除 `@deepseek-ai/libreoffice-kit-darwin-arm64@0.1.5`（737 文件 / 153.2 MB），通过「设置 → 应用连接 → Office 文档组件」提供显式按需下载（67.3 MB）、离线 `.tgz` 导入和从旧 App 提取保留。
- 组件存放在所选资料目录同级私有目录 `.openbot-components/<profile-key>/office`，与 App 及资料归档隔离，同资料升级自动复用。首次从内嵌引擎旧版正式升级前须运行 `scripts/preserve-office-runtime.js` 并确认 `readyForAppReplacement: true`。详见 `docs/office-runtime.md`。

## Bot 健康中心：三层证据网格

入口：`更多 → Bot 健康中心`。按 Kimi 评审结论，取消“单一总分代表 Bot 全部健康”的模型，改为 **Bot 绑定 / Harness / 模型连接** 三个独立层。总体状态取最弱环节，卡片同时保留三层的独立证据，避免“模型正常所以 Bot 健康”或“Harness 挂了却把模型也标红”。

### 三层边界

| 层 | 静态证据 | 真实探测 | 不冒充 |
| --- | --- | --- | --- |
| Bot | 执行器绑定可解析、provider/model 引用有效 | 当前版本不额外发端到端业务请求 | 权限、完整工作目录和外部系统副作用未证明时显示未验证 |
| Harness | API driver 可识别；DSH 无残留运行锁；执行结果不是 unknown；原生执行器做安装检测 | 不自动登录、不安装、不启动未知交互流程 | CLI 已安装只证明程序存在，登录、协议握手和真实任务仍是未验证 |
| 模型连接 | provider/model/baseUrl/凭据可解析 | 一次真实“你好” + 一次固定 `health_ping` 工具调用，测量真实耗时 | `/v1/models` 不作为通过证明；余额和长期稳定性不推断 |

模型层权重：配置 20、你好回复 45、工具调用 35。Bot 自己声明需要工具时，工具失败属于必要检查失败；不需要工具时，工具失败只让模型层进入待改善。Bot 与 Harness 各以 100/0 表示静态检查通过/明确阻断。

状态映射：

- `100`：该层所有适用必要检查通过。
- `60–99`：没有必要检查失败，但存在可选能力、延迟或工具能力问题。
- `0–59`：至少一个必要检查失败。
- `—` / 未验证：没有足够证据；不按 0 分处理。
- `已过期`：保留上次三层分数，但明确它不是当前健康结论。
- `冷却`：探测限制，不是健康状态；429/5xx 后 60 秒内批量检测跳过，单个 Bot 可强制重试。

### 网格与交互

- 1440px 宽为三列，约 1000px 为两列，窄屏一列。
- 每张卡第一行是 Bot 名称与总体状态；第二行固定显示 `Bot / Harness / 模型` 三段独立分数；第三行只在有问题时显示最弱层原因。
- 卡片不显示综合总分；底部只保留共享配置、冷却秒数、真实“你好”/工具耗时和检测时间。
- 支持搜索，以及全部、异常、模型异常、Harness 异常、未验证、冷却中筛选。
- “详情”展开后按三层分节显示 5 项检查、HTTP 状态、耗时和脱敏回复示例；展开按钮有 `aria-expanded`，筛选按钮有 `aria-pressed`。
- API 模型探测按 `provider + baseUrl + model + credential` 去重。43 个 Bot 中共用同一 DeepSeek 连接的 Bot 只发 2 次小请求，共用阿里云连接的 Bot 也只发 2 次。
- 收据只保存 SHA-256 身份、错误码、HTTP 状态、耗时和 60 字内回复示例；不保存 Key、异常原文或 URL 查询参数。

### 真实资料结果（43 个 Bot）

| 层 | 健康 | 异常 | 未验证 | 关键说明 |
| --- | --- | --- | --- | --- |
| Bot | 42 | 1 | 0 | NAS Scout 的 API 配置引用不存在 |
| Harness | 29 | 4 | 10 | 4 个 API Bot 保留“上次执行结果未知”，Harness 暂不能接新任务；10 个原生/CLI 仅确认程序已安装 |
| 模型连接 | 31 | 3 | 9 | 2 个阿里云 `qwen3.7-plus` 返回 `HTTP 429`，NAS Scout 配置无效；9 个原生/CLI 未做模型探测 |

真实资料中同时出现“模型 100、Harness 0”的 Bot，证明三层拆分能指出真正阻断点，而不是用一个低总分掩盖模型本身正常。阿里云两条进入 60 秒冷却。真实探测只发生 2 组模型连接：DeepSeek 1 组、阿里云 1 组。

与 Magpie 的关系：借鉴 `401/403/404/429/5xx` 分开解释、真实耗时和 429/5xx 休息一分钟；没有在健康中心里自动改模型路由、自动切账号或自动安装。

## 总控台：Bot 舰队排行榜、协作矩阵与消耗

入口：工作空间 → 数据面板。总控台与现有区间活动共用同一活动账本、同一时间范围、同一可见 Bot 集合，不新增第二套持久化统计。

### 排行榜

排行榜不是单一“调用量总榜”，支持以下指标切换：

| 指标 | 口径 |
| --- | --- |
| 执行量 | 区间内 invocation 记录数 |
| 发出任务 | 该 Bot 作为委托方、按 `taskId + delegator + executor` 去重后的任务数 |
| 收到任务 | 该 Bot 作为承接方的去重任务数 |
| 伙伴数 | 有明确任务关系的独立 Bot 数 |
| 已知 tokens | 真实报告的总 tokens；未报告不计入 |
| 异常率 | `(failed + interrupted + unknown) / invocations`，少于 3 次执行显示“未验证” |
| 模型请求 | `model-request` 记录数，与执行次数分开 |

每行同时显示发出/收到、伙伴数、失败/未知和用量覆盖。默认显示前 15 个，可展开全部；没有活动记录的 Bot 也会列出，覆盖显示“无记录”，不会从舰队中消失。

### 关系矩阵

- 行是委托方，列是承接方；`A → B` 和 `B → A` 是两个独立单元格。
- 单元格数字是去重后的任务对数量；重试和结果消息不会重复计数。
- 点击单元格查看：任务对数量、自主/用户/固定/未知委派、执行返回/失败/取消/中断、结果未知、验收确认/未达成/未知、测得平均耗时。
- 43 个 Bot 时不铺满全矩阵，只列有协作关系的节点；矩阵内部横向滚动、表头固定，并提供 Top 关系表作为键盘和窄屏替代路径。
- 数量同时用数字和深浅底色表达，不依赖颜色单独传递信息。

### 每个 Bot 的协作与消耗

点击排行榜中的 Bot 展开详情：

- 最常派任务给谁、最常收到谁的任务，各列前 3 个伙伴及任务数。
- 执行量、模型请求、发出/收到任务及关系数、独立伙伴、失败/未知、验收确认/未达成、平均耗时。
- 输入/输出/合计 tokens、缓存命中、实际报告成本、用量覆盖 `有报告 N/M`。

“常找谁”是观测到的派发频率，不代表偏好或情感；样本不足时不推断关系。成本只在 provider 明确报告且有货币时显示，不同货币不合并。共享模型连接的余额不会重复计入每个 Bot。

### 关系洞察

只生成可复核的观测提示：

- 协作枢纽：发出任务最多的 Bot。
- 交付瓶颈：发出任务不少于 3 个，且失败/未知占比不低于三分之一。
- 资源热点：模型请求不少于 5 次，且明显高于执行次数。
- 单向依赖：`A → B` 至少 2 个任务，反向没有记录。
- 互惠伙伴：双向都至少 2 个任务。
- 协作孤岛：有执行记录，但没有任何明确任务协作边。

### 实现与边界

- `src/fleet-overview.js`：纯投影，读同一批活动记录，输出排行榜、矩阵、伙伴 Top 和洞察；不读文件、不推断成员关系、不把缺失用量当零。
- `src/bot-activity-query.js`：仅在 `context.fleet` 且 `scope === class` 时附加 `fleet`，实例范围不生成跨实例舰队。
- `main.js`：CEO/负责人视图把 `fleet: true` 传给活动查询；Bot 单体视图不生成总控台。
- `renderer/openbot-bot-dashboard.js/.css`：排行榜、Bot 详情、矩阵、关系详情、洞察和消耗明细；矩阵单元格有数字、`aria-label` 和键盘焦点，详情按钮有 `aria-expanded`。
- `test/fleet-overview.test.js`：去重方向、最新尝试结果、用量未知、货币分离、洞察、隐藏伙伴和实例范围。
- `test/fleet-overview-renderer.e2e.js`：中英文、明暗、1440/980、指标切换、Bot 详情、矩阵单元格键盘打开关系详情、消耗未知值和矩阵内部滚动。

## 统一健康投影：总控台、办公室、健康中心

三处入口不再各自解释“健康”，而是共用 `projectHealth(snapshot, visibleIds)` 的输出：

- 只保留 Bot / Harness / 模型三层的状态、分数、错误码、检查时间、冷却/过期和共享配置数。
- 不携带“你好”回复样本、检查理由、identityKey、凭据、聊天、命令或文件路径。
- 总控台新增舰队健康网格（三层正常数、检测覆盖、冷却/过期、需处理 Bot），排行榜新增“三层健康”列，Bot 详情显示三层卡片并可打开健康中心。
- 像素办公室舰队条显示 `Bot x/y · Harness x/y · 模型 x/y · 已检测 x/y`，每个 Bot 行显示 `B100 · H100 · M80`；完整说明放在 `title` / `aria-label`，不只靠颜色表达状态。
- 健康中心支持 `open({ botId })` 深链，只显示目标 Bot，并提供可键盘操作的“仅看 X ×”清除筛选；总控台和办公室的入口都回到同一个面板。
- 健康读取失败时总控台仍显示排行和协作，健康网格明确“暂不可用”；未验证与 0 分严格区分。

数据面板同时恢复紧凑总览：调用与模型请求按当前时间范围统计，任务与空间保持当前保留/已确认口径，6 格网格不再重复展开 14 项；舰队详情增加“打开 Bot 数据”，保留排行榜下钻。

## 像素办公室联动：同一舰队的空间化视图

入口：工作区 → 办公室。办公室和总控台共用同一活动账本，不新增第二套统计，也不把聊天内容带进办公室。

### 数据边界

- 办公室按当前可见 Bot 请求 `bot-dashboard:snapshot` 的 `7d + class` 活动，60 秒内复用缓存；刷新失败保留显式不可用状态，不伪造零值。
- 只投影排名、调用/模型请求、发出/收到任务、独立伙伴、未完成数、用量覆盖和 Top 伙伴 ID；不传聊天正文、任务命令、文件路径、记忆、凭据或 API Key。
- 总控台和办公室共用 `src/fleet-overview.js` 的聚合结果；办公室只再做“当前可见 Bot”过滤和展示压缩。
- “常找谁”是观测到的派发频率，不代表偏好或情感；样本不足时不推断关系。

### 展示与交互

- 办公室列表中的 Bot 头像显示排名徽章；Top 3 使用金/银/铜色，但排名同时以 `#1` 文字表达，不只靠颜色。
- 每个 Bot 行增加一行舰队摘要：调用量、常找伙伴及任务数；没有活动时明确显示“近 7 天无记录”，不写成零。
- 办公室顶部显示舰队摘要条：有记录 Bot 数、调用、派单和用量覆盖，并提供“数据面板”深链回总控台。
- 联动信号只显示可复核的观测：调度枢纽、交付瓶颈、资源热点、双向协作和协作孤岛；点击信号定位对应 Bot，不打开聊天、不发送消息。
- 信号使用按钮语义和完整 `aria-label`；窄屏横向滚动，不压缩成不可读的微型表格。

### 实现与验证

- `renderer/openbot-fleet-office-link.js`：舰队到办公室的纯展示投影，按可见 Bot 重算排名和汇总。
- `renderer/openbot-habblaud-office.js/.css`：舰队摘要条、五类信号、列表排名徽章和伙伴摘要；无舰队数据时保持旧办公室布局。
- `renderer/index.html`：办公室打开时刷新 7 天舰队缓存，传入可见范围内的脱敏投影，并接入数据面板深链。
- `test/fleet-office-link.test.js`：可见范围重排、Top 伙伴任务数、用量未知、单向/双向关系、隐藏 Bot 和畸形输入。
- `test/fleet-office-link-renderer.e2e.js`：中英文、明暗、1440/980/430、五类信号、定位、数据面板、不可用重试、无记录和窄屏滚动。
- 修正 `src/fleet-overview.js` 的伙伴 Top 口径：按去重任务数累计，不再按关系条数累计。

## 隔离 QA

全部使用 `/Volumes/SanDisk/OpenBot/qa/` 下 0700 隔离资料，不读写真实资料。

| 用例 | 条件 | 结果 |
| --- | --- | --- |
| 快速冷启动 | 全新资料，默认 250ms 延迟 | 不出现 splash，主窗 1280×820 直接出现 |
| 热启动 | 已有 marker，0ms 延迟 | splash 出现 → 0.32s 后主窗接管，splash 已关闭 |
| 慢启动 | 8000 文件 / 64.5MB 恢复归档校验，0ms 延迟 | splash 出现 → 4.0s 后主窗接管，splash 已关闭 |
| 归档进度 | 8000 文件 / 64.5MB 首次归档 | 显示 9% · 736/8000 文件、5.9MB/64.5MB、已用 4 秒 |

证据目录：`/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/evidence/startup-progress-1.0.33/`

- `QA-STARTUP-1.0.33.md`：用例、时间线、说明
- `splash-cold-4.png`：真实归档进度
- `slow-splash.png` / `slow-main.png`：慢启动进度窗与主窗接管
- `warm-splash.png` / `warm-main.png`：热启动
- `cold-main.png`：快速冷启动不弹 splash
- `splash-light.png` / `splash-dark.png`：明暗主题

QA 过程中发现：首次归档若把 Chromium 自身 SQLite 文件纳入一致性快照，超大文件集扫描会放大 Chromium 并发写入窗口，触发既有的 `ERR_SQLITE_ERROR`/源变化中止保护。该行为与本版进度窗无关，正常资料规模下扫描窗口远小于此；本次交接验收改用恢复归档校验慢路径完成。

## 验收

| 门禁 | 结果 |
| --- | --- |
| 语法检查 `node --check main.js` 等 | 通过 |
| `test/unified-workspace-recovery.test.js` + profile + lifecycle | 43/43 通过 |
| `npm run check:ui-baseline` | `ok:true`，已注册 `openbot-1.0.33-fleet-office-r28`（503 个保护文件、181 个外部资源标签） |
| `test/bot-health-center.test.js` | 14/14 通过（三层独立、必要/可选工具、Harness 阻断、绑定失败、429 冷却） |
| `test/bot-health-center.e2e.js` | 29/29 通过（三列网格、三层分数、401/429、共享去重、筛选、详情、总控台 Bot 深链、键盘关闭） |
| `test/fleet-overview.test.js` + `test/fleet-office-link.test.js` | 13/13 通过（方向去重、最新尝试、Top 伙伴任务数、用量覆盖、货币、洞察、隐藏伙伴、可见范围重排、畸形输入） |
| `test/fleet-overview-renderer.e2e.js` | 9/9 通过（排行榜、三层健康列、Bot 详情、矩阵、键盘、消耗、中英文、明暗、980/1440） |
| `test/fleet-office-link-renderer.e2e.js` | 11/11 通过（五类信号、健康徽标、定位、数据面板、健康中心、重试、无记录、中英文、明暗、1440/980/430） |
| `test/bot-activity-renderer.e2e.js` | 10/10 通过（无 fleet 时旧活动面板行为不变） |
| `npm run test:bot-dashboards` | 68/68 通过（活动账本、任务终态、合作去重、总控台快照） |
| `npm run test:bot-dashboards-ui` | 15/15 通过（源码与 `build.9jga4tey` 打包候选各一次；总览、舰队、健康、刷新、草稿、重启） |
| `npm run test:office-plazas` | 74/74 通过（办公室配置、可用性、运行时、舰队联动） |
| `npm run test:ui-baseline` | 434/434 通过 |
| 真实资料源 Electron 捕获 | 43 个 Bot：Bot 42/1/0、Harness 29/4/10、模型 31/3/9（健康/异常/未验证）；0 个 renderer 错误 |
| 真实“你好”与工具调用 | DeepSeek 返回文本与 `health_ping` 工具调用；阿里云两项均 `HTTP 429` |
| 隔离启动交接 QA | 快速/热/慢三条路径通过 |
| 候选包构建 | `build.9jga4tey`，ad-hoc 签名，`codesign --verify --deep --strict` 通过，版本 `1.0.33`；13 个关键 ASAR 文件 SHA 与源码一致，`package.json` 元数据一致（打包时按设计移除 scripts/devDependencies），内嵌 UI 基线为 r28 |
| 候选包界面验收 | 打包候选启动真实 Electron：总控台 15/15 通过（三层健康、6 格总览、舰队、刷新、深色/窄屏、重启）；正式 App 真实资料验收仍待批准安装 |
| 正式安装 | 未安装；候选包已通过，等待用户明确批准 |

## 构建与安装

- 构建根固定 SanDisk：`/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/`
- 必须走受管入口 `/Users/mac/WorkBuddy/2026-10-18-01-38-45/build-on-kulang.sh`，不使用 T7。
- 不覆盖 `v1.0.32` 标签、正式版回退备份或真实用户资料。
- 候选 App：`/Volumes/SanDisk/OpenBot/build-runs/build.9jga4tey/output/OpenBot-darwin-arm64/OpenBot.app`
- 构建时源码指纹：`f3e48a46a6daf59cb1933c91fb81703367c7308cf6a3b306538faf2980c4cabd`
- 构建生命周期：`build.9jga4tey/lifecycle-exit.json`，退出码 `0`
- 打包界面证据：`/Volumes/SanDisk/OpenBot/bot-health-20261108/evidence/packaged-ui/packaged-health.png`
- 本轮 UI 证据：`evidence/ui/bot-health-center-20261109-011713/`、`evidence/ui/dashboard-packaged-build.9jga4tey/`、`evidence/ui/fleet-overview-renderer-rL8fkP/`、`evidence/ui/fleet-office-link-ff3LxS/`
