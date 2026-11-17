# Bot Studio · 常驻 Bot 工作台

Bot Studio（原 OpenBot）让你在自己的 Mac 上组建 Bot 团队。把任务交给合适的 Bot，按需批准工具操作，在浏览器工作屏查看或接管，再回到原会话收取结果。每个 Bot 保留自己的身份、运行绑定、记忆和工作记录。

[Bot Studio 官网](https://harzva.github.io/bot-studio/) · [Wave 在线体验](https://wave.sh.cn/openbot/#product-experience) · [用户指南](website/guide/using-bot-studio.md) · [技术架构报告](website/development/architecture-report.md) · [开发者接入与发布](website/development/integrate-and-publish.md)

截至 2026 年 11 月 17 日，官网提供公开交互预览。私有 GitHub 仓库的 Releases 有 **OpenBot v0.14.0 公司试点 DMG（Apple Silicon）**，需要仓库访问权限。**Bot Studio 1.0.33** 已在开发侧完成本机安装验收，同版本源码和 DMG 还未上传到主仓。 [平台与下载](website/guide/platforms.md) · [GitHub Releases（需授权）](https://github.com/Harzva/bot-studio/releases)

## 架构与实际集成

桌面通过 Electron IPC 把界面操作交给宿主。宿主掌握 Bot 身份、权限、记忆和任务回执。API Bot 默认使用 DeepSeek Harness，可显式选择 Pi，或为 Bot 绑定受支持的原生智能体。需要远程执行时连接自建 Linux Node，Node 使用自己的模型、浏览器与持久化状态。外部调用经独立入口授权并记录任务状态。 [技术架构报告](website/development/architecture-report.md)

| 协议或开源项目 | Bot Studio 的实际用法 |
| --- | --- |
| **DeepSeek Harness、Cordis、Pi SDK** | DSH 是 API Bot 的默认执行内核，Cordis 参与 DSH 与本地 BotService 的装配，Pi 是可选内核。宿主继续负责工具授权、取消和任务记录。 |
| **MCP、Codex App Server、ACP、HTTP JSON/Bearer、OpenAI 兼容接口** | MCP stdio 用于自建 Node 外部任务，受支持的桌面版可发布单 Bot 的 HTTP MCP。App Server 用于原生 Codex 会话，ACP 由对应执行适配器处理。Node 通过 HTTP JSON/Bearer 承载任务与状态。模型接入和单 Bot 的 Chat Completions 兼容入口分别配置。 |
| **AG-UI、OAuth 2.0 Device Flow** | AG-UI 通过 HTTP/SSE 连接外部文字智能体。自建 Node 可通过 Device Flow 建立 GitHub 应用授权，按 Bot 与动作授予权限。 |
| **飞书 Node SDK、腾讯 iLink** | 飞书用官方 SDK 长连接收发文本。微信文本由项目内的独立 iLink 适配器处理。 |
| **Magpie 与 DSH × Magpie** | 使用上游 DSH 插件和项目对宿主的适配，将独立 Magpie 的模型目录导入连接。 |
| **腾讯 Hy-Memory、OOMOL OpenConnector** | Hy-Memory 2.0.4 的 lite/Chroma 已用于真实 SDK 的隔离记忆交接实验和可选索引适配验证，桌面默认原生记忆。OpenConnector 已用于独立应用授权试点。 |

微信渠道使用自己的 iLink 适配器。跨 Bot 后端的统一合约在 AnyBot Connector，OpenConnector 试点处理第三方账号与应用授权。AstrBot 仅用于 AgentApp Connector README 的展示参考。

## 我们公开了什么

| 产物 | 已公开的内容与可做的事 |
| --- | --- |
| **AgentApp Connector** | 0.0.4 源码和网站已公开。开发者可用自己的 MCP 入口，为 WorkBuddy、千问办公、豆包工作、ChatGPT/Codex、Cursor、Claude 和 ZCode 生成客户端配置或参照提交材料与预检清单。各平台提交仍由开发者完成，仓库的市场条目均为 `NOT-SUBMITTED`。 [仓库](https://github.com/Harzva/agentapp-connector) · [接入与发布教程](website/development/integrate-and-publish.md) |
| **AnyBot Connector** | 发布 `anybot.connector/0.1` 的合约、Alpha API 和绑定规范。可运行的参考 alpha 已验证隔离 TeamBot 后端，覆盖调用方身份、授权、任务提交、查询、取消和回执。 [规范与实现](https://github.com/Harzva/anybot-connector) |
| **Awesome Bot** | 发布 Bot 卡片、机器可读的发现索引与角色格式，以及可下载的 Fleet 模板。 [格式说明](https://github.com/Harzva/awesome-bot/blob/main/docs/agent-integration.md) |
| **BotEngine Runtime 与 Node API** | 公开分层架构提案和自建 Node API 文档。BotEngine 技术页公开描述了 `published.chat@1` 和 `openbot.task-receipt/1`。 [BotEngine 技术页](https://wave.sh.cn/openbot/bot-engine-runtime/) · [Node API](website/reference/node-api.md) |

Codex Workbench Market 的 1.1.0 离线包与 `openbot.codex-workbench-market/1`、`openbot.codex-workbench-plugin/1` 已完成本地分发验证和桌面集成，公开仓库与发行包尚未发布。 [技术架构报告](website/development/architecture-report.md)

<details>
<summary>早期 OpenBot 发布与开发记录</summary>

本地版是默认入口：安装在自己的 Mac，就可以使用内置 Bot，或显式接入已安装、已登录的受支持智能体，把它们作为独立 Bot 交办任务。单机使用无需先部署服务器；需要常开执行资源时，再按需连接自己的 Node。本地运行方式、优势与当前边界见[本地版](docs/local-mode.md)。

本工作树增加团队模式原生接入：在「更多 → 团队模式」关联员工与现有 Bot，复用组织空间、实例技能、记忆和原生 DSH 执行。支持本人接取、AI 代班、待验收成果与真人／AI 群聊。当前是本机拥有者管理入口，独立团队版的员工账号和历史不自动导入。

借鉴 Grok Bot 的多屏工作、常驻身份和个人助手形态，OpenBot 将部署位置、模型和执行框架的选择交给用户。产品方向是让同一套 Bot 在自己的 Mac、常开设备或自选服务器上工作，并由不同客户端交办、查看和接管；身份、记忆、授权与责任记录由 OpenBot 保持连续。

支持 Mac 本机浏览器工作屏幕，以及显式启用的自建 Node 浏览器任务、屏幕预览和人工接管。Node 使用自己的模型、Harness、持久任务与审批记录；桌面不自动复制模型凭据。已在阿里云 Linux 上完成两 Bot 浏览器、Mac 接管、真实模型读屏汇总和断线恢复验收。见[执行机器](docs/execution-hosts.md)。

**0.14.0 智拓巨浪收集与同步试点版**继承 0.13.0 原生桌面，新增“真人团队 → 团队资料”：邮箱身份、邀请入队、明确选择资料、清洗预览、本地队列和中心持久回执。中心 Mac 与云端部署使用同版业务节点；多机准备、部署方式和未验边界见[试点指南](docs/company-pilot.md)。试点安装包、校验值和实际验收范围见 [GitHub Releases（需授权）](https://github.com/Harzva/bot-studio/releases)。

此前 0.10.2 已接通组织工作空间：从「设置 → 数据与同步 → 工作空间」打开，每空间群聊与 Bot 私聊分开，支持四种范围的显式记忆管理。本入口仅运行本机 API Bot 的无工具文字会话；CLI、工作空间绑定 Bot、Computer Use、节点会话、自动派单/学习和完整组织迁移仍未接通。实际包与默认资料保留验收见0.10.2回执。

Bot 类共享资料与实例私有资产说明显式知识/技能版本、实例固定引用、查看差异后确认升级，以及独立的私人设置、记忆和文本文件；Agent 配置管理与文件访问分别授权。该能力沿用本地拥有者服务，不代表官方账号或云同步已经上线。

此前 0.10.3 补齐离线配置导入的组织身份检查：预览及提交前均核验主 Bot 与空间成员，保留主 Bot 的合法导入继续可用。迁移限制见[Meta Profile说明](docs/meta-profile.md)，实际包与安装见补丁回执。

0.10.4 已将[智能体工作空间](docs/agent-workspace.md)的接入、额度查询和草稿优化，以及 Kimi 文本输出修复合入当前主线。在侧栏底部打开「智能体工作空间」，可为已安装的本机智能体一键创建固定绑定的 Bot；Codex 支持官方只读模型、逐模型思考强度与额度查询，其他未适配项显示未知。真实包、真实 CLI 与安装闭环见集成交付。

0.10.5 增加组织架构图：从聊天顶部「更多 → 组织架构」打开，以真实 Bot 头像展示主脑、空间负责人和成员，支持折叠、跨空间身份关联及进入对应对话。保持日常聊天界面，三轮视觉打磨和实际包/原资料验收见本轮回执。

0.10.6 增加空间模式与执行实例：日常切换全部、贾维斯或单个空间，空间内只显示实际成员；同一 Bot 跨空间保持同一身份，使用各自范围的群聊、私聊和草稿。高级设置可编辑角色、风格、技能和自定义标签，空间标签随成员关系生成。同一 Bot 的本机 API Pi/DSH 无工具文字派单可并行执行，聊天聚合显示任务进度；共享 CLI、浏览器和 Node 仍按原规则排队。实际包分组回归、原资料保留、普通启动和独立24项终审见0.10.6验收。

0.10.7 打磨现有交互：标签草稿在当前 App 会话内按 Bot 保留，重复或满额时说明原因，成功后才清空；空间菜单 Esc 返回原按钮，后台屏幕刷新保持输入焦点和选区。沿原路径升级并保留资料，实际包与安装结果见收尾验收。

0.10.8 增加Bot 数据面板：在“更多 → 数据面板”或组织图节点“查看数据”打开。主脑看组织，空间负责人看团队，Bot 看自身身份、职责和记录；共享成员去重，管理与参与空间分开。调用从本版开始记账，任务只统计保留记录，缺少空间归属的团队任务显示未知。刷新保持位置与焦点，沿用原生窗口和 Bot 头像；验收与边界见本轮回执。

开发说明见会议室与紧凑回复和手机扫码。扫码打开手机网页版，APK 自动导入地址仍待 Android 工作线实现；源码验收见本轮记录。

手机连接Mac与云端的条件、历史真机结果及待验收项见[手机联动实测矩阵](docs/phone-link-status.md)；本次Personal Bot参考审计只收紧连接检查，不扩展产品功能。

会议室支持立即开会或一次/每周/每月预约，自动场次分别保存讨论与方案；本机到时需 OpenBot 运行，错过不补开，详见预约规则和源码验收。

网盘应用入口新增阿里云盘、百度网盘、夸克网盘的官方网页版与接入指引，和 Google Drive、OneDrive、Dropbox 一起支持“网盘”搜索。当前文件连接器仍待接入，网页登录不等于已向 Bot 授权文件访问。

隐藏空间可以从左侧收起暂时不用的 Bot，并随时恢复显示；当前对话、身份、记忆、任务和空间成员关系继续保留。主 Bot 始终显示，隐藏偏好可随 Meta Profile 配置迁移。

桌面开发沿用最近安装版对应的原生 UI，近期内核改进在这条主线上整合；不是用独立内核分支的旧界面替换安装版。原生界面资源和内联样式由 `npm run check:ui-baseline` 检查；它不替代实际交互和视觉验收。开发候选、已安装 App 和云端分别验收，同版本号不代表同一构建。

</details>

## 五分钟开始

安装与配置见[快速开始](website/guide/quickstart.md)，自建浏览器节点见[部署说明](docs/self-host.md)。Mac 试点包面向 Apple 芯片，获取 DMG 需要仓库访问权限。 [GitHub Releases（需授权）](https://github.com/Harzva/bot-studio/releases)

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
- **有记录的执行**：逐次授权状态修改，缺少授权通道时拒绝。OpenBot 记录工具、授权和模型报告的用量；未知费用不估造，CLI 内部工具不宣称全部可见。
- **任务与结果**：同一 Bot 的任务分别保存状态，聊天显示聚合进度，展开任务抽屉查看或停止。本机 API Pi/DSH 无工具文字实例全局默认最多两个在途；其他共享资源保持原队列。结果保存失败显示待回写，重启补齐同一任务结果，不重新启动执行器。
- **Bot 图标关系图**：在“展开工作 → 任务 → 关系图”，以 Bot 原有头像为节点，用有向箭头直接表示已记录委派；点头像或箭头再看任务与结果。空闲 Bot 不加虚构连线，来源缺失明确标注。见关系图说明。
- **持久身份和空间**：对话、记忆、文件、模型绑定、任务与审计保留到下一次启动。未完成任务标为中断，不静默重放可能产生副作用的动作。
- **主 Bot 维护**：只读检查 Fleet 命名 v4，按现有 Bot ID 提出修改并逐次授权；规则版本与应用版本分开。周一例行仅是声明，未启用自动调度。

渠道、自建节点、共享文件与配置包属于按需能力，不是首次启动前提。详细约定见[自建节点](docs/self-host.md)、[执行机器](docs/execution-hosts.md)、[执行内核](docs/agent-runtime.md)和Fleet v4。

## 支持范围

0.14.0 的本地验收与未来物理多机试点分别记录，不能用独立分支的历史通过记录代替整包验收。传统组织空间文字会话、统一工作区和工程协作是不同入口，其可用执行器和权限由宿主分别检查。远程屏幕限定为浏览器；不是完整 OS 桌面。物理 Mac 合盖、72 小时常驻、多人同时控制与自动跨机器迁移记忆和文件仍未完整验收。Windows 尚无已验证 EXE，Android 的 Java 预览 APK 与未打包的 Kotlin 新壳分别管理，iOS 暂为 PWA 方向；详见[平台与合流范围](docs/consolidation.md)。

Mac 包使用 ad-hoc 签名，尚未 Apple 公证；按系统提供的打开流程处理，不要求关闭 Gatekeeper。API 凭据沿用本地0600配置文件，不是系统钥匙串；升级前备份应保护整个数据目录。

OpenBot 为独立实现，不是 xAI 官方客户端。上游项目仅作行为与架构参考；实际依赖及许可见 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。

## 开发与验收

### 外部接入预览

提供 MCP、飞书与微信 ClawBot 文本适配，默认路由主 Bot，保持各外部会话独立。外部智能体可交办、查询与取消；显式授权后，主 Bot 能委派子任务并汇总。桌面的“应用连接”页不代替 Node 端的安装和凭据配置，也不代表所有外部服务已连通。Codex / Claude Code 通过 MCP 向 OpenBot 交办，不读取这些客户端的项目或历史。启用与边界见[对外接入说明](docs/external-integrations.md)。模型可见的授权伙伴目录和实际/配置机器信息见Bot身份与机器上下文，不会共享伙伴私聊、记忆或凭据。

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

版本变化见 [CHANGELOG](CHANGELOG.md)。有仓库权限的贡献者可以通过 [Issues](https://github.com/Harzva/bot-studio/issues) 反馈或发起 Pull Request。开发流程见[贡献说明](CONTRIBUTING.md)，安全问题请使用 [SECURITY.md](SECURITY.md) 中的私下联系方式。 [GitHub Releases（需授权）](https://github.com/Harzva/bot-studio/releases)

工程底座是常驻 Bot 工程：OpenBot 持有身份、记忆和责任边界，执行框架与模型保持可替换。贡献先围绕一条具体主线改进，复用现有模块，避免把内部能力变成更多用户按钮。自有代码使用 [MIT](LICENSE) 许可。
