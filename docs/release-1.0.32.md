# OpenBot 1.0.32 发布记录

日期：2026-11-08
版本：`1.0.32`
分支：`fix/1.0.32-sidebar-matrix`
源码树：`/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/source`
基线：`7216c69`（`v1.0.31`）
功能源码提交：`a20b77da078313e2ccad32fa06a561a336dcb884`
UI 基线：`openbot-1.0.32-group-pets-r23`（500 个保护文件、1 个 inline style、178 个外部资源标签）
UI 基线指纹：`7966fb718d826eeaeda4b19bfc111619d5df8bae698da0df0fb6d3655f72efc2`

## 版本边界

1.0.32 是基于 1.0.31 正式版的窄范围 UI 修复版，解决用户实际看到的三个问题：

1. 最左侧 app rail 压住设置页和部分内容。
2. 已实现的小组矩阵/卡片布局没有进入 1.0.31，拖到 Bot 右侧不会变成卡片。
3. 分组只能逐个 Pin 桌面宠物，不能把整个小组一次放到桌面。

本版不重做导航信息架构，不覆盖 1.0.31 的暖会话、TaskReceipt、上下文治理、记忆迁移和右栏关联实现。

## 修复与新增

### 设置页与 app rail 层级

- `#modal-mask/#set-mask/#ctx-mask/#agent-mask/#task-mask/#node-mask` 的层级由 `50` 提到 `80`，高于 52px app rail 的 `65`。
- 打开设置时给 `#app-rail` 加 `inert`、`aria-hidden` 和 `body.settings-open`，rail 让出窗口最左侧；关闭时按顺序恢复 rail，再把焦点还给 `#btn-settings`。
- 不只设置页受益，其他 modal 也不会再被 rail 压住 52px。

### 分组列表/卡片布局

- organization 增加 `groupLayouts`，键为分组 ID 和 `@ungrouped`，值只接受 `list`/`grid`；缺省仍是 `list`，升级后不会自动把现有分组变成卡片。
- 分组标题行增加 24×24 布局切换按钮，点击后写入并保持焦点；删除分组时清理对应布局，最多保留 500 项。
- 卡片列数跟随现有 `sidebar-controls` 容器查询：窄于一列阈值时 1 列，169–299px 两列，≥300px 三列；紧凑 rail 始终是单列图标导航。

### 拖到 Bot 右侧变卡片

- 仅对非紧凑、列表布局、行宽至少 180px 的分组启用最右 58px 落点。
- 悬停时返回 `{position:'after', layout:'grid', edge:'right', layoutChange:true}`，分组显示卡片背景，目标行显示虚线卡片槽。
- 拖动 ghost 变形为小卡片并显示 Bot 名称与“松开以卡片排列”提示；预览期间不写 organization。
- 松手后才写入 `groupLayouts[groupId]='grid'` 与新的 order，reload 后保持。
- 普通多列 grid 的左/右插入仍使用普通边线，不出现卡片槽或 ghost 变形。

### 拖动稳定性与紧凑大字号

- 空 lane 在排序起手时加入布局会导致行位置变化，现按 `scrollTop` 补偿，指针下的行不再跳动。
- 紧凑 rail、大字号且存在活动 peer 时，Bot 行宽补到 58px，避免头像、远程信号和主 Bot 星标被 60px 侧栏裁切。

### 整组 Pin 桌面宠物

- 有成员的真实分组在标题行显示小型“投放桌面”按钮，按钮状态区分“Pin 本组”和“收起本组”；紧凑 rail 和“未分组”不显示该操作。
- 点击后通过现有 `companion:set-enabled` 的 `pinnedBots` 原子路径一次提交全组，不循环调用单 Bot 接口，因此不会逐只触发忙碌锁；若已有桌面更新正在进行，会提示并拒绝本次点击，不排队叠加。
- 保留其他分组和单个 Bot 已 Pin 的宠物；再次点击只移除当前分组成员，其他桌面宠物继续保留。
- 搜索只过滤侧栏行，不缩小“整组”的成员范围；Space 模式只处理当前空间实际可见的成员，不把其他空间的 Bot 带入桌面。
- 桌面宠物最多 32 只。renderer 和主进程都先校验批量结果；若整组加入后超限，本次不写入，并用汇总 toast 明确说明原因，不静默丢弃部分成员。
- 成功和失败都只显示一条汇总反馈，不逐 Bot 弹 toast；批量状态在 reload 后恢复，键盘 Enter/空格可操作。
- 单列宽度（≤167px）隐藏分组标题和 Bot 文本，只显示头像；置顶区也收为一列，置顶、分组和主 Bot 头像共用同一水平轴。头像仍有鼠标抓取光标，点击切换 Bot，直接拖动头像即可排序；Bot 名称仍保留在按钮的可访问标签和 tooltip 中。168–200px 的分组标题换到独立一行，避免被操作按钮挤没。

### 右栏与三视角

- 代码审计确认 1.0.31 已包含 `workspacePerspectiveExperiment`、右栏关联、任务会话分类、bounded files、current/return anchor、file participation 和 native task sessions。
- 1.0.32 补齐 EX17 实包验收：BOT 视角右栏自动显示 tasks/files 两类关联；右栏可用单个 Related 按钮收起/恢复；折叠状态写入空间偏好并在视角轮换后保持。
- 三视角实验仍是显式开关，默认关闭。本版不改默认导航，避免未授权地改变现有用户的工作路径。

## 功能盘点

### 本轮已合入

- 设置页 rail 遮挡修复。
- 分组列表/卡片切换与持久化。
- 拖到 Bot 右侧进入卡片布局。
- 卡片预览、持久化、列数响应式和紧凑 rail 回退。
- 分组一键 Pin/收起整组桌面宠物、原子批量写入和 32 只上限保护。
- 空 lane 起手补偿。
- 紧凑大字号 peer 行宽修正。
- 右栏/三视角 EX12–EX17 实包验收与右栏折叠持久化验收。

### 已存在，不改默认

- 三视角联动（实验，设置中显式开启）。
- 右栏 Sessions/Files 关联、bounded files、返回锚点、文件参与记录。
- 聊天记录 rail + preview + latest。

### 本轮不混入

- 旧侧栏“更多”收纳菜单：与 1.0.31 的独立 app rail 信息架构冲突，恢复会造成两套工具栏。
- Classic/Dynamic 侧栏视觉切换：1.0.31 已主动下线，恢复需产品确认。
- 聊天历史目录面板：1.0.31 已主动移除，恢复需产品确认。
- 任务 HTML artifact 安全预览：需要主进程文件映射、令牌、`openbot-preview` 协议、CSP、导航拦截、持久化和 benchmark 绑定整链移植，禁止只接 renderer 卡片。
- GrokBot fleet 导入：独立离线转换器，适合单独 PR。
- 空间队长管理记忆/切换 leader：权限面变更，需独立验收。
- 跨 Bot 消息幂等与 thread 绑定：作为 1.0.33 hardening。

## 验收

| 门禁 | 结果 |
| --- | --- |
| 设置/弹层布局（`test/dialog-layout.e2e.js`） | 56 项通过，含 1440/1024/390 宽度、浅深色、rail 隐藏与焦点恢复 |
| 侧栏排序与卡片矩阵（`test/sidebar-bot-sort.e2e.js`） | 通过，含 1/2/3 列、右侧落点、预览零写入、reload 持久化、普通 grid 边线、紧凑 rail、单列仅头像、整组 Pin/收起、保留其他组、搜索与 Space 成员范围、32 只边界 |
| 侧栏手势（`test/sidebar-chat-gesture.e2e.js`） | 通过 |
| 侧栏分组（`test/sidebar-bot-organization.e2e.js`） | 2 项通过 |
| 桌面宠物批量与恢复（`test/desktop-companion.test.js`） | 14 项通过，含主进程 32 只上限拒绝、去重和重启恢复 |
| 侧栏头像尺寸（`test/sidebar-avatar-size.e2e.js`） | 52 项通过 |
| 群聊布局（`test/sidebar-room-layout.e2e.js`） | 通过 |
| 三视角实包（`test/unified-workspace-perspectives-acceptance.e2e.js`） | EX12–EX17 通过 |

三视角证据：

`/Volumes/SanDisk/OpenBot/workspace-perspectives-20261108/evidence/perspectives-acceptance-20261108131037-16692`

设置页与矩阵视觉证据：

- `/private/tmp/openbot-dialog-evidence-Tc8uj4/02-general-settings.png`
- `/private/tmp/openbot-dialog-evidence-Tc8uj4/14a-settings-narrow.png`
- `/tmp/ob-group-grid.png`
- `/tmp/ob-group-drop-preview.png`
- `/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/evidence/group-pet-20261108.png`
- `/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/evidence/group-pet-single-column-20261108.png`

## 构建与安装

- 构建根固定 SanDisk：`/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/`
- 构建前更新 UI 基线并完成独立复核；候选包实包验收和正式安装回执已追加。
- 不覆盖 `v1.0.31` 标签、正式版回退备份或真实用户资料。

### 正式安装（2026-11-08）

- 正式实体：`/Users/mac/Applications/OpenBot.app`，`1.0.32`，ASAR `6ce7420fe49012e49766512dd6d56088512404afc08a8aae9d64b5ec5afa6a9d`，严格 `codesign --verify --deep --strict` 通过（adhoc）。
- 源码：`/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/source`，分支 `fix/1.0.32-sidebar-matrix`，提交 `dde1191a04e8b29e811d22d41a4c076b5cda9b3b`，标签 `v1.0.32`。
- 候选：`build.904d4zg5`，UI 基线 `openbot-1.0.32-group-pets-r23`；`release-check --app-only` 通过（sourceSha `7f921584…`，productionSha `ecc4c5dd…`）。
- 备份：`/Volumes/T7/OpenBot/backups/openbot-1.0.31-pre-1.0.32-20261108/OpenBot-1.0.31.app`，80,849 项 / 73,904 文件逐 SHA、类型、权限、软链比对 0 差异，签名通过；旧实体保留为 `/Users/mac/Applications/.OpenBot.held-1.0.31-pre-1.0.32-20261108.app`。
- 安装：同卷 stage 与候选 0 差异后原子切换；锁 `.OpenBot.canonical-install.lock.completed-b7c1c0de`；普通 LaunchServices 启动，主进程 PID `42925`/PPID `1`，Renderer `43305`。
- 真实资料：43 Bots / 1465 消息 / activeId `supervisor`，安装前后一致。
- 真机验收：设置页从窗口最左缘开始、app rail 隐藏；关于页显示 `v1.0.32`；侧栏 124px 时进入单列仅头像，所有头像行共用同一布局轴。
- 整组桌宠是单键切换：未全 Pin 时一键把整组宠物 Pin 到桌面；全部 Pin 后再点同一按钮整组收回。主进程/渲染层均限制 32 只，超限不部分写入；安装包 ASAR 内已核对该分支。
- 证据：`/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/evidence/install-1.0.32/`、`docs/install-receipt-1.0.32.json`。
- 首次启动曾等待 1.0.31 退出后的资料归档 fence 约 2 分钟；归档完成后正常出窗，不涉及第二次安装或资料改写。
