# Bot Studio · 桌面多伙伴 AI 工作台

**Bot Studio 1.0.35** 是一个运行在你自己电脑上的多伙伴 AI 桌面工作台：**对话交办 → 授权执行 → 工作区查看或接管 → 核验进度与结果**。每个伙伴都拥有独立的身份、专长、模型绑定、记忆与工作目录；需要分工协作时，主脑伙伴会在后台安排专业伙伴处理，并把结果带回你的同一条主对话。

产品定位是 **Personal Bot Harness**：为个人 Bot 提供长期运行、清晰授权与交付留痕的工作台，模型订阅与执行工具由你自主选择。设计理念见[常驻 Bot 工程](docs/why-bot-engineering.md)，版本变化见 [CHANGELOG](CHANGELOG.md)。

## 产品界面一览

### 1. 跨对话接力与上下文引用
悬停任意回复即可一键复制、加入本次对话上下文或分享给指定伙伴；当默认通道临时受限时，自动无缝切换可用通道续答并轻提示来源，思路不因切换对话而中断。

![跨对话接力与上下文引用](docs/images/showcase-20261118/01-smart-relay-context-share.png)

### 2. Awesome Bot 市场一键创建
在市场中浏览精选角色与任务模板，核对来源与引导说明后一键创建新伙伴，直接开启你的第一次协作。

![Awesome Bot 市场一键创建](docs/images/showcase-20261118/02-awesome-bot-market-1click.png)

### 3. 四级执行权限与异常自动续答
在「设置 → 常规」中采用清晰的 2×2 权限网格，按需选择 **1 · 请求确认**、**2 · Auto 智能授权**、**3 · Harvis 主脑授权** 或 **4 · 完全授权**，并可开启通道异常自动续答，既减少重复弹窗，也守住关键操作边界。

![四级执行权限与异常自动续答](docs/images/showcase-20261118/03-permissions-4tier-harvis.png)

### 4. dsh.fish 扩展市场（含第 5 类 Workbench 插件）
在扩展插件市场（`dsh.fish`）中直接筛选 **Workbench** 类别，一键安装求职、思维导图、画板或讲解视频等可视化工作台扩展，无需手动折腾环境配置。

![dsh.fish 扩展市场 Workbench 类别](docs/images/showcase-20261118/04b-dsh-market-workbench.png)

### 5. 右栏工作台与可视化协同面板
已安装的 Workbench 扩展会直接出现在右侧「工作台」，点击即可在深色或浅色界面下展开交互协同面板，填写结构化目标并一键发回主对话继续推进。

![右栏工作台与可视化协同面板](docs/images/showcase-20261118/04-dsh-visual-ui-workbench.png)

### 6. Bot 健康中心：本机与外部清晰区分、一键修复
不消耗模型额度即可分别核验角色绑定、执行通道与订阅额度；明确标注 **Studio 本机正常** 与外部账号/额度波动，避免红字误报，并支持 **一键修复** 与 **Magpie** 账号/配置同步。

![Bot 健康中心零消耗排查与一键修复](docs/images/showcase-20261118/05-health-center-diagnose.png)

### 7. 可折叠交付记录核验卡
每轮协作成品会自动收敛为结构化「交付记录」卡片，集中展示 **SHA-256 已核验** 标记、工作区变更明细、单行溢出省略路径与 **打开文件 / 固定到右栏 / 保存为交付草稿 / 存为标准流程** 快捷操作栏。

![可折叠交付记录核验卡](docs/images/showcase-20261118/06-verified-delivery-card.png)

---

本地版是默认入口：安装在自己的 Mac，就可以使用内置 Bot，或显式接入已安装、已登录的受支持智能体，把它们作为独立 Bot 交办任务。单机使用无需先部署服务器；需要常开执行资源时，再按需连接自己的 Node。本地运行方式、优势与当前边界见[本地版](docs/local-mode.md)。

本工作树增加[团队模式原生接入](docs/team-mode-native.md)：在「更多 → 团队模式」关联员工与现有 Bot，复用组织空间、实例技能、记忆和原生 DSH 执行。支持本人接取、AI 代班、待验收成果与真人／AI 群聊。当前是本机拥有者管理入口，独立团队版的员工账号和历史不自动导入。

围绕多屏协同、常驻身份与个人助手工作方式，Bot Studio 1.0.35 将部署位置、模型和执行方式的选择交还给你：让同一套 Bot 在自己的 Mac、常开设备或自选服务器上工作，由不同客户端交办、查看和接管，并保持身份、记忆、授权与责任记录连续。

支持 Mac 本机浏览器工作屏幕，以及显式启用的自建 Node 浏览器任务、屏幕预览和人工接管。Node 使用自己的模型、Harness、持久任务与审批记录；桌面不自动复制模型凭据。已在阿里云 Linux 上完成两 Bot 浏览器、Mac 接管、真实模型读屏汇总和断线恢复验收。见[执行机器](docs/execution-hosts.md)。

当前发布版为 **Bot Studio 1.0.35**：在原生桌面之上整合了 Codex 原生 Resume、App Server 实时信息流、智能路由与通道续答、四级执行权限、dsh.fish Workbench 可视化工作台、零消耗健康中心与交付核验卡，并支持「团队资料」与多机协同能力。多机准备、部署方式和边界见[试点指南](docs/company-pilot.md)。

此前 0.10.2 已接通[组织工作空间](docs/org-workspaces-desktop.md)：从「设置 → 数据与同步 → 工作空间」打开，每空间群聊与 Bot 私聊分开，支持四种范围的显式记忆管理。本入口仅运行本机 API Bot 的无工具文字会话；CLI、工作空间绑定 Bot、Computer Use、节点会话、自动派单/学习和完整组织迁移仍未接通。实际包与默认资料保留验收见[0.10.2回执](docs/org-workspaces-verification.json)。

[Bot 类共享资料与实例私有资产](docs/bot-shared-assets.md)说明显式知识/技能版本、实例固定引用、查看差异后确认升级，以及独立的私人设置、记忆和文本文件；Agent 配置管理与文件访问分别授权。该能力沿用本地拥有者服务，不代表官方账号或云同步已经上线。

此前 0.10.3 补齐离线配置导入的组织身份检查：预览及提交前均核验主 Bot 与空间成员，保留主 Bot 的合法导入继续可用。迁移限制见[Meta Profile说明](docs/meta-profile.md)，实际包与安装见[补丁回执](docs/org-profile-closeout-verification.json)。

0.10.4 已将[智能体工作空间](docs/agent-workspace.md)的接入、额度查询和草稿优化，以及 Kimi 文本输出修复合入当前主线。在侧栏底部打开「智能体工作空间」，可为已安装的本机智能体一键创建固定绑定的 Bot；Codex 支持官方只读模型、逐模型思考强度与额度查询，其他未适配项显示未知。真实包、真实 CLI 与安装闭环见[集成交付](docs/agent-workspace-integrated.md)。

0.10.5 增加[组织架构图](docs/org-chart.md)：从聊天顶部「更多 → 组织架构」打开，以真实 Bot 头像展示主脑、空间负责人和成员，支持折叠、跨空间身份关联及进入对应对话。保持日常聊天界面，三轮视觉打磨和实际包/原资料验收见[本轮回执](docs/org-chart-verification.json)。

0.10.6 增加[空间模式与执行实例](docs/space-mode-and-instances.md)：日常切换全部、贾维斯或单个空间，空间内只显示实际成员；同一 Bot 跨空间保持同一身份，使用各自范围的群聊、私聊和草稿。高级设置可编辑角色、风格、技能和自定义标签，空间标签随成员关系生成。同一 Bot 的本机 API Pi/DSH 无工具文字派单可并行执行，聊天聚合显示任务进度；共享 CLI、浏览器和 Node 仍按原规则排队。实际包分组回归、原资料保留、普通启动和独立24项终审见[0.10.6验收](docs/space-instances-verification.json)。

0.10.7 打磨现有交互：标签草稿在当前 App 会话内按 Bot 保留，重复或满额时说明原因，成功后才清空；空间菜单 Esc 返回原按钮，后台屏幕刷新保持输入焦点和选区。沿原路径升级并保留资料，实际包与安装结果见[收尾验收](docs/space-polish-verification.json)。

0.10.8 增加[Bot 数据面板](docs/bot-dashboards.md)：在“更多 → 数据面板”或组织图节点“查看数据”打开。主脑看组织，空间负责人看团队，Bot 看自身身份、职责和记录；共享成员去重，管理与参与空间分开。调用从本版开始记账，任务只统计保留记录，缺少空间归属的团队任务显示未知。刷新保持位置与焦点，沿用原生窗口和 Bot 头像；验收与边界见[本轮回执](docs/bot-dashboards-verification.json)。

开发说明见[会议室](docs/meetings.md)与[紧凑回复和手机扫码](docs/chat-compact-and-phone-qr.md)。扫码打开手机网页版，APK 自动导入地址仍待 Android 工作线实现；源码验收见[本轮记录](docs/chat-compact-verification.json)。

手机连接Mac与云端的条件、历史真机结果及待验收项见[手机联动实测矩阵](docs/phone-link-status.md)；本次[Personal Bot参考审计](docs/personal-bot-closeout-review.md)只收紧连接检查，不扩展产品功能。

会议室支持立即开会或一次/每周/每月预约，自动场次分别保存讨论与方案；本机到时需 Bot Studio 运行，错过不补开，详见[预约规则](docs/meetings.md#立即开会与预约)和[源码验收](docs/meeting-schedules-verification.json)。

[网盘应用入口](docs/netdisk-apps.md)新增阿里云盘、百度网盘、夸克网盘的官方网页版与接入指引，和 Google Drive、OneDrive、Dropbox 一起支持“网盘”搜索。当前文件连接器仍待接入，网页登录不等于已向 Bot 授权文件访问。

[隐藏空间](docs/hidden-bots.md)可以从左侧收起暂时不用的 Bot，并随时恢复显示；当前对话、身份、记忆、任务和空间成员关系继续保留。主 Bot 始终显示，隐藏偏好可随 Meta Profile 配置迁移。

桌面开发沿用最近安装版对应的原生 UI，近期内核改进在这条主线上整合；不是用独立内核分支的旧界面替换安装版。原生界面资源和内联样式由 `npm run check:ui-baseline` 检查；它不替代实际交互和视觉验收。开发候选、已安装 App 和云端分别验收，同版本号不代表同一构建。

## 五分钟开始

安装与配置见[快速开始](docs/quickstart.md)；自建浏览器节点见[部署说明](docs/self-host.md)。当前支持 Apple 芯片 Mac。下载与预发布标记以 [GitHub Releases](https://github.com/Harzva/openbot/releases) 为准；已有标签和产物不覆盖。

源码运行需要 Node.js 22.19+ 与 npm：

```bash
npm ci
OPENBOT_USERDATA="$(mktemp -d "${TMPDIR:-/tmp}/openbot-dev.XXXXXX")" npm start
```

这里使用独立临时数据；持续开发时将 `OPENBOT_USERDATA` 改为固定的仓库外目录。应用不附带 API Key、模型额度或 CLI 账号。先配置模型再发送一条消息，健康检测与连接测试不能代替真实回复验证。

已有用户先阅读[备份与升级](docs/upgrading.md)。参与改进见[贡献说明](CONTRIBUTING.md)。

## 现在能做什么

- **贾维斯模式**：显式切换为单主脑入口，执行 Bot 留在后台，随时展开任务、审批和关系图。主脑需显式开启工具，每次派单仍须批准；0.8.0可选择已开启工具的 API 执行 Bot 在本屏浏览，原文字派单不增加工具权限。
- **空间模式与标签**：从聊天顶部更多菜单选择空间，只显示其真实成员并使用分域对话；同一 Bot 可加入多个空间。高级设置集中管理四类描述标签，空间权限由实际成员关系决定。
- **Bot 数据面板**：按主脑、空间负责人或单个 Bot 查看公开职责、已记录调用、保留任务与空间关系。统计覆盖范围明确，未知历史不伪造，查看数据不会初始化组织或执行任务。
- **本机智能体工作空间**：一键接入已安装的智能体，每个 Bot 固定管理对应的本机执行器和登录上下文。查看职责、模型/思考强度和可信额度来源；已知耗尽阻止任务，停止也会取消该任务的额度查询。配置迁移保留期望，换机器后显式重绑。
- **按 Bot 配置**：保存命名 API 连接，逐 Bot 选择模型与 Harness；默认使用 DSH，Pi 是辅助选项。DSH 环境首次执行时创建，各 Bot 分别装配已审核插件、能力和任务配置；已有明确内核选择、本机 CLI/ACP 入口与权限保持。共享连接的 URL/Key 修改影响引用它的 Bot，模型覆盖仅作用于当前 Bot。
- **安静的对话**：默认隐藏工具调用细节，可分别开关进度与详细记录。聊天刻度支持悬停预览问答、点击跳转和回到最新；位置可在常规设置里选择。低频配置放在高级设置，审批、停止和接管始终可访问。
- **应用连接**：设置中集中显示24项应用及独立离线Logo，21个尚无连接器的项目明确标记待接入。Telegram 打开桌面主 Bot 的原渠道配置；微信 ClawBot 和飞书提供自建 Node 适配器指引，不将配置指南显示成已经连接。
- **多浏览器工作屏幕**：每 Bot 独立 Chromium 分区与操作队列，支持预览、人工接管、交还和停止；交还后重新观察，旧输入不重放。
- **自建执行节点**：按 Bot 选择任务与屏幕位置，Node 自己运行模型与浏览器。桌面显式建立单控制连接，缺少授权通道时等待或拒绝，断线后重新连接和交还；不自动重派不确定的请求。日常聊天仍留在本机。
- **有记录的执行**：逐次授权状态修改，缺少授权通道时拒绝。Bot Studio 记录工具、授权和模型报告的用量；未知费用不估造，CLI 内部工具不宣称全部可见。
- **任务与结果**：同一 Bot 的任务分别保存状态，聊天显示聚合进度，展开任务抽屉查看或停止。本机 API Pi/DSH 无工具文字实例全局默认最多两个在途；其他共享资源保持原队列。结果保存失败显示待回写，重启补齐同一任务结果，不重新启动执行器。
- **Bot 图标关系图**：在“展开工作 → 任务 → 关系图”，以 Bot 原有头像为节点，用有向箭头直接表示已记录委派；点头像或箭头再看任务与结果。空闲 Bot 不加虚构连线，来源缺失明确标注。见[关系图说明](docs/delegation-graph.md)。
- **持久身份和空间**：对话、记忆、文件、模型绑定、任务与审计保留到下一次启动。未完成任务标为中断，不静默重放可能产生副作用的动作。
- **主 Bot 维护**：只读检查 Fleet 命名 v4，按现有 Bot ID 提出修改并逐次授权；规则版本与应用版本分开。周一例行仅是声明，未启用自动调度。

渠道、自建节点、共享文件与配置包属于按需能力，不是首次启动前提。详细约定见[自建节点](docs/self-host.md)、[执行机器](docs/execution-hosts.md)、[执行内核](docs/agent-runtime.md)和[Fleet v4](docs/fleet-config-v4.md)。

## 支持范围

0.14.0 的本地验收与未来物理多机试点分别记录，不能用独立分支的历史通过记录代替整包验收。传统组织空间文字会话、统一工作区和工程协作是不同入口，其可用执行器和权限由宿主分别检查。远程屏幕限定为浏览器；不是完整 OS 桌面。物理 Mac 合盖、72 小时常驻、多人同时控制与自动跨机器迁移记忆和文件仍未完整验收。Windows 尚无已验证 EXE，Android 的 Java 预览 APK 与未打包的 Kotlin 新壳分别管理，iOS 暂为 PWA 方向；详见[平台与合流范围](docs/consolidation.md)。

Mac 包使用 ad-hoc 签名，尚未 Apple 公证；按系统提供的打开流程处理，不要求关闭 Gatekeeper。API 凭据沿用本地0600配置文件，不是系统钥匙串；升级前备份应保护整个数据目录。

Bot Studio 为独立实现，不是 xAI 官方客户端。上游项目仅作行为与架构参考；实际依赖及许可见 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。

## 开发与验收

### 外部接入预览

提供 MCP、飞书与微信 ClawBot 文本适配，默认路由主 Bot，保持各外部会话独立。外部智能体可交办、查询与取消；显式授权后，主 Bot 能委派子任务并汇总。桌面的“应用连接”页不代替 Node 端的安装和凭据配置，也不代表所有外部服务已连通。Codex / Claude Code 通过 MCP 向 Bot Studio 交办，不读取这些客户端的项目或历史。启用与边界见[对外接入说明](docs/external-integrations.md)。模型可见的授权伙伴目录和实际/配置机器信息见[Bot身份与机器上下文](docs/bot-directory-context.md)，不会共享伙伴私聊、记忆或凭据。

### 开发者文档站

开发者文档使用独立的 VitePress 项目，包含模型接入、Harness、浏览器屏幕、自建部署与 Node API。运行 `npm ci --prefix website` 后，以 `npm run dev --prefix website` 在本机 `http://127.0.0.1:4176/` 预览；构建、检查与静态托管说明见 [website/README.md](website/README.md)。当前官方托管、Hub和账号配对仍为规划，不会由文档页面变为已实现能力。

```bash
npm test
npm run test:web
npm run test:computer-use
npm run test:connections
npm run test:prototype
npm run test:task-results
npm run test:fleet-hygiene
npm run test:action-budget
npm run test:observation
npm run test:lifecycle
npm run test:intent
npm run test:jarvis
npm run test:brain-motion
npm run test:brain-state
npm run test:orchestration-motion
```

原生套件默认使用源码 Electron、本地模型与执行器夹具、独立临时数据。制作 Mac 包后，按对应脚本要求设置 `OPENBOT_E2E_APP`；智能体工作空间、组织空间和 Meta Profile 套件接收候选 `.app` 路径。源码和最终包证据分别记录。

```bash
npm run build:mac
npm run test:app
npm run test:release
```

发布检查核对源码/ASAR指纹、锁定生产依赖、签名与DMG。`bash scripts/verify.sh` 汇总本地回归，`--with-app` 要求已有安装包；它不替代发布完整性检查。

真实服务测试单独显式运行，会使用额度。凭据只放仓库外，由 `OPENBOT_LIVE_PROVIDERS_FILE` 指定；不自动付费重跑来替换失败记录。真实模型、本地夹具和界面测试各自说明覆盖范围，最终验收随包登记。

## 版本与共创

版本变化见 [CHANGELOG](CHANGELOG.md)，下载与校验值见 [GitHub Releases](https://github.com/Harzva/openbot/releases)。请通过 [Issues](https://github.com/Harzva/openbot/issues) 反馈问题，通过 Pull Request 提交改进；先阅读[贡献说明](CONTRIBUTING.md)。安全问题按 [SECURITY.md](SECURITY.md) 私下协调，不在公开 Issue 上传凭据或私人数据。

工程底座是[常驻 Bot 工程](docs/why-bot-engineering.md)：Bot Studio 持有身份、记忆和责任边界，执行框架与模型保持可替换。贡献先围绕一条具体主线改进，复用现有模块，避免把内部能力变成更多用户按钮。自有代码使用 [MIT](LICENSE) 许可。
