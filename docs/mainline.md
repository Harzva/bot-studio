# 原生 UI 与内核统一主线

## 飞书与双向互联正式交付（0.10.27，2026-10-21）

从已安装6bdf4f26/0.10.26建立独立native-feishu-interconnect，产品52a5ece、UI冻结1ffb0e1，按文件新增飞书管理器及互联设置，不整树覆盖renderer。复用官方长连接SDK与既有收发器/隔离外部网关；多应用各绑定一个本机API BOT，名单、凭据测试、手动连接、最近请求与完整结果。对外API/MCP、外部模型/本机执行器入口及既有27应用目录保留；原124保护项/inline逐字保持，仅catalog飞书能力标签更新，增加四项成为UI129。

源码完整npm核心986/986与附加组通过（browser既有1skip），原应用页22、创建/适配65、基线60、发布24分列通过；最终实际包飞书21、API17、团队16，独立静态与CXLuna源/包/正式页面复核通过。测试飞书网络使用SDK边界替身与自有回环模型，未冒称真实租户连接。

最终source 98a3556e72284a63004aafda58c8e684c1a0d824d89107eea8631a76bbc476cd，UI 2c1c9fe14b7462fb249d7c87db1e28114000f1cc26e63ea3ef69d48bebde865b，ASAR b01cc43ff2729b44fca83147fa554349e3ddc5a6808973a933044ee105ba714c，DMG 2aef8650ea83fe31482fab7ff50766a96fcfd624d7e3085b28aef95c70de100a；317源码、690依赖/69175运行文件、签名与镜像校验通过。构建发现依赖yarn.lock默认排除导致清单不符，a140e1c对齐确切元数据规则，未放宽运行代码校验。第二次临时目录消失（原因未确认），已验App副本保留并逐项恢复到固定证据目录；旧失败包与日志保留，最终包独立复验。

canonical原路径已更新并普通启动（PID96174/parent1、无测试参数），现显示设置→应用连接→飞书；两份完整home与旧App备份到 /Users/mac/Library/Application Support/OpenBot Backups/20261021152923364-feishu-cf39c18a，静态切换数据/权限全相同，正常启动后5原BOT/8消息、全部原字段/记忆、偏好与config字节保留，legacy全树保持，无真实模型任务。初期退出等待导致两次保护拒绝发生在任何修改前；最终正常退出并成功安装。验收候选零注册、正式入口唯一。本任务未改其他并行树/WIP、服务器或GitHub；后续以本已安装基线按文件合流。详见[机器回执](feishu-interconnect-verification.json)，E=/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-feishu-interconnect。


## BOT-SERVICE 与团队合流（0.10.26 源码候选，2026-10-21）

独立树 `native-bot-service-install / codex/bot-service-install-native` 从 BOT-SERVICE/API 0.10.25 `2b04250`，完整合并团队 `c35c84d`（产品 `e506597`），保留双方祖先。main IPC 冲突按独立服务循环合并；保留共享资产与文件 revision 回执、适配器、执行器创建、聊天交接和 API 模块。只引入团队入口与原团队 JS/CSS，不整树替换 renderer；原123项保护摘要与内联样式保持，加入团队两项为125，版本0.10.26。此合流不包含其他树的并行 WIP。 最终源码 API 与团队真实隔离 Electron 分别17/16项通过、运行身份和冻结字节一致；完整 npm 核心986/986及附加组通过（browser保留1既有skip），专项82、适配与创建68、最终守卫56分别通过，各组不相加。精确摘要与边界见[合流验收回执](bot-service-team-integration-verification.json)。

本树只负责源码与隔离验收；正式产物、安装授权、私有备份、数据保护及 canonical 验收由本轮安装协调者负责。旧团队安装授权仍固定历史 source/ASAR；测试仅另允许本轮 E/candidate/OpenBot.app，且嵌入 build-info 与当前源码摘要、版本必须一致。E=`work/native-mainline-evidence/20261021-bot-service-install`，源码测试原始日志与图位于 E/source；历史团队/其他候选回执保留原范围，不冒称本轮结果。


## 聊天交接与双方交流记录（0.10.23 源码候选，2026-10-21）

本树从9aeb35e继续，产品330b38a、基线d4f4e78。个人聊天以小头像、伙伴名称和任务数量显示真实交接来源/去向；单伙伴提示直达只读交流页，多伙伴展开后逐项选择。交流页按时间展示双方已留存的任务指令与终态回复/反馈，打开实际任务、复制任务ID分别保留。当前打开的交流页可随真实完成事件刷新，完整聊天重绘保留已展开状态，关闭后恢复到原交接入口；不写入新聊天、不新增投递。

正文经可信工作台IPC精确匹配双方显式派发记录，只读TaskBoard；不从聊天正文猜测交接，不暴露拼装prompt、记忆、配置或私有工具日志。失败、取消、中断与结果未保存均不标作成功；已保存结果也不宣称主Bot已读。空间和节点只读投影视图不显示。仍受原任务保留策略约束；提示最多200任务、交流页50任务并固定点中的任务，指令6000字/回复20000字/错误800字，已清理历史不重造。

最终desktop1ac6b844623f3e459dfb4350114aff1e52233045eab92ac5d566e2ba43d15280/301，Node8fc6675ea2a3a73c0ae33e2a1c2c33e1ba8a0fa626f59dbb6c43fb39156743b5/147；UI121/1inline保护18a8d66c1ec9c99906b7138fb35adad8d286b131d1c0e44220870268515e2f24，原118及inline逐字保持。数据/语言34、任务与草稿40、守卫52分组通过。真实隔离源Electron13项/9图，中英/980×720浅深、真实派发审批/排队取消/较长回复/实时刷新/键盘焦点/重载均通过；两运行及前后源码摘要相同，两个正常quit0/null、6次自有loopback模型请求、零renderer错误与renderer外网请求，自有资料删除，系统剪贴板未写入。Luna(gpt-6-luna/max)负责视觉组件与逐图复核，最后三张新图接受；完整npm最终核心986/986及所有附加组通过（browser保留1个既有skip）；各专项不跨组相加。完整结果与早期失败见[机器回执](chat-handoffs-verification.json)。

无新App/DMG、安装替换、真实home、GitHub或生产操作；canonical仍团队0.10.17且ASAR245b8f54…只读复核保持。此候选未合入并行team/desktop/unified-workspace/官网/Android/Hub/右栏，不整树覆盖renderer。E=work/native-mainline-evidence/20261021-chat-handoffs。

## 带品牌图标的执行器选择（0.10.22 源码候选，2026-10-21）

本树从43828cc继续，产品1e03242、基线a055f96。新建窗口以品牌logo+名称展示选中执行器，可搜索的统一列表显示默认/可用/未检测到状态；19选项共18品牌图标，Pi两个入口共用真实Earendil标志，自定义适配器使用中性标志，不借用API品牌。Agy按官方仓库修正为Antigravity CLI，稳定ID/命令/参数保持；实际厂商账号能力仍未因logo而认证。说明见[初始化指南](executor-creation.md)，精确来源与限制见[本轮回执](executor-logos-verification.json)。

全部图标本地提供，固定Lobe Icons1.95.1、官方Pi/Aider及原OpenBot素材，许可与原始SHA记录。Luna(gpt-6-luna/max)负责新建窗口JS/CSS与视觉验收；复核后去掉透明logo背后的fallback点、精简说明，Enter可确认唯一可用搜索结果，搜索本身不切换。真实隔离Electron9组/17图、中英/980×720浅深、键盘/禁选/空态/关窗迟到/原创建与原生对话停止重启通过；两个正常quit0/null、零外网/renderer错误，自有资料删除，最后中文细节及英文浅深图再次接受。

最终desktop499551c034843ea7a3770bc491e97e8682d536f0f5739ea578876e87519a464b/297，Node90e843bfd308d1fe5d7acde4999932874dc8e41e3c5b0d83284abf4c5e9ed1df/145；实际两运行及前后源码相同。UI118/1inline保护c4cf1e423639d804b485680469ce57193bb0b7b5769cdfa61a6b08b2894bf44a，原96/inline逐字保持，新增22项保护。基线/语言/图标/创建/CLI组合81通过；本轮未重复完整npm，不把0.10.21历史结果冒称新全量。无新App/DMG、安装替换、真实home或GitHub/生产操作，canonical团队0.10.17 ASAR仍245b8f54…；并行组合主线等保持独立。E=work/native-mainline-evidence/20261021-executor-logos。

## 新建 Bot 统一选择执行器（0.10.21 源码候选，2026-10-21）

在本树 `native-harness-adapters / codex/heterogeneous-harness-native` 从 `2eda127` 继续，产品 `1856ad9`。新建窗口统一列出 DSH（默认）、Pi Agent、原有工具循环及 16 个本机智能体预设，不分内部、外部；批准的 JSON 适配器也进入同一目录。新增 Kimi/Cline/Copilot ACP 启动预设，其中 Kimi/Copilot 的 ACP 优先选择仅用于本次创建，不改变旧 CLI 默认。用法、完整清单及真实账号边界见[初始化指南](executor-creation.md)，精确结果见[验收回执](executor-creation-verification.json)。

创建通过可信宿主校验、再次探测和持久化；不接受任意路径、参数或主 Bot 指定。API 模型与原生登录/模型分开，重复请求去重，可创建两个独立 Kimi Bot。目录失败可重试、关闭后的旧结果不覆盖新选择；创建错误保留可编辑草稿。实际点击发现新 Bot 已保存但仍选中旧 Bot，已修复创建成功后的选择与保存。此次不新增已有 Bot 的跨框架切换或主身份迁移。

最终 desktop `d819963ea449d9e0e5a74f8eeeeabcda4bc3eaceb66b7864116a3258eefeac02` /272，Node `98fb525614a5f36acafc9b6777a180b06f1bd1ff7caa5bc4e7d2ffc93dcdebf1` /145（摘要，无新服务）。UI96/1inline，保护 `a2e0547945930fd065f2c4974c6002674242da937b16f6a42f4fb7d37771f7e1`，保护资源和 inline style 保持，仅修改新建窗口 markup/JS。完整 npm 核心986及所有附加组绿（browser1既有skip）；创建/适配65、电脑桥103、基线/语言57分别通过，组间不相加。首轮连接测试依赖 handler 邻接，新增 handler 移至 agents:list 后，原测试未改并全量重验。

真实隔离源 Electron 7组/9图，中英与980px、创建/纠错/重启、Kimi与Copilot协议启动、Cline双轮/停止通过；前后/两个运行源码摘要一致，两个正常quit0/null、零外网与 renderer 错误，最终资料删除。Luna（gpt-6-luna/max）负责新建窗口及逐图复核；英文原始中文描述被发现后修正，最终新图接受。自有 ACP 进程和发现故障夹具不等于厂商真实账号验收。WorkBuddy 仍未接通。

仅源码候选，没有新 App/DMG、安装、GitHub 或生产变更。canonical 仍为团队0.10.17，ASAR与现有记录一致；未退出、替换或启动真实home。并行团队、桌面收尾、unified-workspace、官网/Android/Hub/右栏等保持独立，后续按文件合流。E=`work/native-mainline-evidence/20261021-executor-creation`。

## 异构智能体适配（0.10.20 独立源码候选，2026-10-21）

从资产交互主线 `a54433a` 完整继续，入口 `work/native-harness-adapters / codex/heterogeneous-harness-native`。独立研究 CodexHost/AionUi，新增版本化 JSON 适配器注册、原生文件审核与批准目录；Qwen 新绑定默认公开 ACP，CodeBuddy 单独接 ACP。保留原 CLI 绑定、私有资料及原浏览器授权。用法与扩展格式见[适配器指南](harness-adapters.md)，上游版本与 WorkBuddy 三种接入路线见[调研依据](heterogeneous-agent-references.md)。

ACP 协商分别记录认证方式、模型、模式和配置选项，未知保持未知；模型设置 UI 尚未覆盖全部执行器。异步权限确认前后重新核查宿主和绑定，未知协议不回退，单次清单不复用或恢复。可执行文件/登录目录身份纳入原生会话摘要；旧恢复索引首次升级会创建新 ACP 会话，OpenBot 对话记录保持。ACP portable schema2 固定协议，配置导入后明确重新绑定；默认模型的空值导出问题有真实红绿回归。

最终 desktop `1ad92f8c942fc19bf24cfa5c2f9ea5460d1954a48cabeacbc57c2015741ae1b2` /271，Node `8de01e7a222d1cf0072aede107a94090285c82f4704b0b4e3317d18c02ed1b1a` /144（只摘要，无新服务）。UI96/1inline，保护 `a2e0547945930fd065f2c4974c6002674242da937b16f6a42f4fb7d37771f7e1`，仅工作空间 JS 一项变化，其余95与 inline 保持。真实隔离源 Electron 中英11组/11图、停止与重启通过，两次正常退出、零外部请求和 renderer 错误。测试与精确限制见[验收回执](harness-adapters-verification.json)。

本轮没有新 App/DMG、正式安装替换、生产/官网/公开 GitHub 更新或真实厂商账号/模型测试。WorkBuddy 尚未接通，不能拿独立 CodeBuddy 代称。并行团队安装窗口、TEAM-MODE、DESKTOP-CLOSEOUT、官网/LAN/Android/Hub/右栏保持独立，尚未合入本候选。不能整树覆盖其他 renderer。原始证据 `work/native-mainline-evidence/20261021-heterogeneous-harness`。

## 共享资产界面与文件冲突恢复（0.10.19 源码预览，2026-10-21）

从下方0.10.18 /c6e3084完整继续，入口为 `work/native-bot-assets-polish / codex/bot-assets-polish-native`，产品 `b4243c2`、基线 `3fb0dd0`。只改工作空间 JS/CSS 产品文件，沿用既有主进程、preload、API、权限及存储协议。发布目录与 JSON 编辑器默认收起；旧绑定版本不可用时明确无法完整比较，展示目标内容，不生成虚假的增删统计。用法见[共享资产](bot-shared-assets.md)，完整[本轮验收回执](bot-assets-polish-verification.json)。

文件冲突保留草稿，先只读查看最新保存状态，再明确确认采用最新或使用该文件 revision 保存草稿；删除后按墓碑 revision 重建，再次并发变化须重新查看。已提交但读回未确认及未知回执时阻止重复修改，重新打开且成功读回后恢复。独立审阅发现的文件名首尾空格加载卡住问题已先红后绿修正，测试夹具同时校正 disabled 按钮及独立 manifest/file revision。

最终 desktop `7cf1979466e812992666bc1d02d85024ccd4720e9f081a13a4942bf72dff6df4` /268，Node `3ab53fcd119985fbea695792a8a1ff41d05edfa1fffb73bbe7c2b0de02861d65` /141（仅摘要，未新运行服务）；UI96/1inline，保护 `424bf6c812caa201150e953f53caadbc25abb35593b272f7b7bcb84287970ed9`，原94项及 inline 保持。资产专项89、Profile/语言20、基线43分列通过，组间有交集不累加；本轮未重复完整 npm，上轮全量回执继续作为历史保留。

真实源 Electron 使用 CUA 点通草稿保留、只读检查、取消/确认覆盖、墓碑重建、采用最新无写入、撤回版本提示及空间隔离；退出后持久读回核私人配置/记忆与固定 v2 引用保持。保留中文深色10图、英文浅色6图并经独立视觉接受；英文 launch 与最终 source 相同，中文之后仅基线元数据变化。冲突未解决时“已加载”状态仍使用红色警告样式，作为非阻塞建议留档。截图 helper 目录闭包导致中文01被英文覆盖、英文图移回正确目录及早期布局自有进程请求 SIGTERM 均如实记录；最终中英两进程正常 exit0/null，runner 已注销保留。确定性本地模型不等于真实 provider 验收。

本轮仅源码，没有新 OpenBot App/DMG、安装、真实用户 home、生产或公开 GitHub 变更。继续遵守安装暂停；并行 DESKTOP-CLOSEOUT feecfae3 与 TEAM-MODE 02e429f 未合入，须按文件保留双方能力。私有原始证据为 `work/native-mainline-evidence/20261021-bot-assets-polish`。

## 类共享版本与实例文件（0.10.18 源码预览，2026-10-21）

并行 `native-desktop-closeout/feecfae3` 在本轮开发期间独立完成，其桌面状态 JS 与 focus 增量尚未合入本候选；后续须按文件保留双方能力，不能整树覆盖。

从本页下方0.10.17组合主线 `7a06e8f` 完整继续，入口为 `work/native-bot-assets` / `codex/bot-shared-assets-native`；产品 `2919c9b`、基线 `7c95135`。没有整树覆盖 renderer，保留电脑桥、聊天交互、原生双语与主题、公开 Node 应用授权及 Linux 桌面。此轮没有新 OpenBot App/DMG，也没有安装、启动真实用户 home 或部署生产/公开 GitHub。

Bot 类显式发布知识与技能的不可变版本，实例固定引用。发布只发提示；查看逐项变化、稍后和取消均不升级，用户确认后仅更新当前实例共享引用。实例私人设置、记忆、文件及其他空间保持独立。私聊「资料与技能」提供版本、技能开关和受管理的文本文件；Agent 新增 `settings_shared`、`settings_files`，不同非零版本变更必须人批准，配置管理权限不授予读取成员私有资料。用法见[共享资产](bot-shared-assets.md)、[实例模型](workspace-bot-instances.md)，完整[验收回执](bot-shared-assets-verification.json)。

最终 source desktop `ce78d1aa3915116845291ccf1f00bbde2a5aaa017b4ea2dce5849d79a2c12bd1` /268，Node `2273833077dd6a9d4eda94de00d7baf29a8bcc99287751d4547637f4be0f16f5` /141（仅摘要，未新运行 Node 服务）；UI96/1inline，保护 `752f878c…`。只改工作空间 JS/CSS 两项，原94保护项及 inline 保持；真实中文深色14图/英文浅色4图独立视觉接受，43项基线通过。

完整 npm 第二轮核心986及所有附加组通过，browser保留1既有skip；最终变更范围77、UI/语言23分列通过，组间有交集不累加。首轮原会议锁测试间歇失败、当前/基线各26过及后续全绿均留证，不宣称已查明OS原因。UI旧英文标签断言失配更正后重验。真实源窗口用 CUA 点通通知、逐项旧新对比、确认、实例隔离、UTF-8读写、墓碑重建、UI发布v3、撤回与取消引用；持久读回核私人资料保持。Agent三内核使用真实工具/宿主/存储与确定性模型回包，不冒称真实provider或 AutoResearch/GPU 调度。三个自有进程正常exit0/null，自有 runner 已注销保留；私有原始证据在 `work/native-mainline-evidence/20261021-bot-assets`。
## 团队模式原生安装（0.10.17，2026-10-21）

本树 `native-team-mode / codex/team-mode-native` 从下述 `native-computer-tools/7a06e8f` 建立独立工作树。产品 `e506597`、审阅基线 `e1649cc`、构建资源 `6870cdc`；复用原生 Bot、组织空间与空间实例，新增主窗口团队面板和员工／任务元数据，不复制独立团队版的账号、密码或历史。原生更多入口、真人消息零模型调用、DSH 私聊任务／群聊、明确验收共享与取消恢复见[用法](team-mode-native.md)。

冻结 desktop source `cd2203f01f03dd7416408bc7e7b1367a8ca494c652c3c05100804d075bddb734` /269；UI98/1inline、保护 `b6b849ac2a41346c074e64e27ccb72f4aa54a7ec30cf8bf5034a7144dd450e3e`，原96保护项及inline逐字保持。完整 npm 核心986与各附加组通过（浏览器75pass/1既有skip）；团队17、最终UI守卫45、真实源码Electron16组分别通过。完整npm之后的改动只涉及团队UI草稿、空间初次选择和焦点恢复，最终原生流程另行覆盖；各组不累计。源码验收在基线元数据／生成资源同步前，source `c1f50b50…`；最终包按上方新摘要独立验收，不能混用回执。

本机拥有者可管理关联员工的私有任务，不提供独立员工登录权限边界。CLI／远端等原生空间不支持的执行继续明确拒绝；没有新增完整DSH动态面板、定时排班或自动迁移。候选、真实包和安装状态分列于[验收回执](team-mode-native-verification.json)。用户明确答复“解除暂停，备份后安装”后，已备份旧 App 与两份资料，将本候选安装到正式 `/Users/mac/Applications/OpenBot.app`。安装后正式路径 16 组隔离流程、独立静态 8 项及普通启动通过，原 5 Bot／8 消息保留，团队面板打开，见[安装回执](team-mode-installation-verification.json)。此前候选回执保留安装前历史状态。本次只授权指定团队候选，其他安装须继续协调。并行桌面收尾、共享Bot资产、Android／Hub／右栏／网站与生产保持独立，后续按提交窄合。

## 电脑桥优化已上传 GitHub（0.10.17 源码，2026-10-21）

本树已窄合 `native-interaction-polish/bcd1c3a` 的两项聊天JS/CSS优化，保留其余94项保护资源与inline，另修复能力查询失败后忙闲同步重新启用浏览器按钮的问题；明确下一条消息发送后取消选择。原生UI96/1inline、保护 `c26989c148059aab26ac49878bb1b90986beabbc27361bde6b53824d98ab3a9d`。同时窄合现有公开 Node 应用授权，恢复 Docker passphrase/clientId/显式集成flag，保留原锁和全部浏览器边界。

最终源冻结 `6a7f979e83756b8823249b162bb49bb46f3eec7f`；desktop **60dff89125c418fef419a8e190ee4895f0865b6267b7ecb6dc67234cc7cc2a6f /266**，node **9ce17dbdb55d7f472da9f7ca0939fa445f08789f3f9fcf3a0182044ab4ceb3d1 /139**。公开候选两scope同摘要，5个Linux sidecar文件另列。完整公开npm（核心986及全部附加、授权/部署162）、电脑专项101、guard43通过；最终源/公开浏览器各11组19图，键盘10项5图，真实正常退出/清理，最终24图独立复核。布局16、动效22与相关65项保留明确范围，不跨组相加。

已上传用户仓库 [Harzva/openbot](https://github.com/Harzva/openbot)，分支 `codex/native-browser-preview-0.10.17`，单个公开提交 **ce016ba37f608e4f0863b4a5572d575e9a012a79**、父为公开main/4ebf09f，不携带360条内部历史。审阅入口 [PR #1](https://github.com/Harzva/openbot/pull/1)；未合并main，网站/工作流/公开历史保留。本轮只交付源码，没有0.10.17新App/DMG/安装、真实模型或生产部署；0.10.16包是下方历史范围。Github CI和最终回执见[上传验收](computer-upload-verification.json)，E=`work/native-mainline-evidence/20261021-computer-upload`。

## 电脑桥与原生交付已合流（0.10.16，2026-10-21）

本树 `native-computer-tools / codex/computer-tools-native` 已从固定 `native-practical-closeout/befd1bd4` 按文件合入最新原生交付 UI 与云端 Linux 桌面 `4aca08af`。不再是下方第一阶段独立候选。保留双语、主题、草稿和应用卡片，新增绑定 Codex/Claude 的逐轮浏览器工具；未修改另一收尾树或当前并行聊天细节优化树。

产品 `83d96495`、基线 `ce589d4`，随后修复长 macOS socket 路径 `c46aca5`、工作空间状态回存循环及终结回复持久化 `0eaf8f8`；生成输入与严格原生验收冻结 `ed98c29`。最终 source `94663434a369c911f79f194af6b32a06d4686a162b7c47fdb43f99a6529ea455` /262，UI96/1inline、保护 `3a9a585b3d3ba26ed4d366a6f3469631ce4b5fef60dd2a8234dadebeb1f2434d`。原交付95项保护资源与inline保持；详情、实际包核验与回归边界以[本轮回执](computer-integration-verification.json)为准。

本地预览包和正式安装分别记录。工作区 `OPENBOT-COORDINATION.md` 明确暂停并行覆盖 canonical App，本轮不替换或退出 `/Users/mac/Applications/OpenBot.app`。并行 LAN 手机文件增量与聊天交互优化尚未在本树合入，后续按文件审阅，不能整树覆盖 renderer。

## 历史：第一阶段独立电脑桥候选（2026-10-21）

本树 `native-computer-tools / codex/computer-tools-native` 完整继承 `native-avatar-polish/edd1d475`，新增个人 CLI/ACP 一次性浏览器工具桥及能力说明。产品 `31446c8c`、基线 `8515761d`、原生夹具修订 `35c269cd`；没有替换当前安装版，也没有合入并行 Linux 桌面或实际打包收尾树。后续按文件合流 main/preload/index/agents，保留双方功能与当时最新原生 UI，不整树覆盖。

最终 source `17f6551e56980032fb0b4d0101937c3fc82ddf320c0accd064f60ce2bdd4db9c` /253 与真实 Electron 运行实例及验收前后相同；UI94/1inline，原93保护资源与内联样式保持，新增能力渲染器。桥接44、guard41、完整npm核心986及13组附加回归通过（browser75pass/1既有skip），组间不累加。真实UI使用本地确定性CLI夹具，点击1次、第二次预算拒绝、待审批停止0输入、代理清理与普通CLI路径通过；8张最终图独立接受。真实provider/模型、最终包和Windows尚未验收。用法与完整边界见[电脑工具](computer-tools.md)、[回执](computer-tools-verification.json)。

## 继承的聊天草稿 UI 检查点

最新源码收尾入口仍为 **`work/native-avatar-polish / codex/avatar-polish-native`**（0.10.14 候选，2026-10-20），完整继承下述0.10.13。产品 `a7131bca`、原生回归 `49a49dab`、基线 `779983cd`：修复切换 Bot 草稿串台，保留选区／滚动，隔离空间与矩阵输入，防止延迟更正恢复覆盖新文字。只改个人输入接线与新增控制器，不改 CSS 或权限；草稿仅当前窗口会话保留。

最终 source `cdb841f738e4b9a8aad6f6d29a06bd0f1b4a7d6e53934aa6bfb11a3e9edb1716` /248 与实际 runtime 一致；原92保护资源和inline保持，新增控制器形成UI93/1inline、guard40。完整npm核心986及附加组通过（浏览器75pass/1既有skip）；控制器20、实际原生11项和8图独立复核通过。额外旧布局测试在过时 wink 头像选择器超时，未算完整通过，证据与原断言保留。仅源码预览，两个已装App保持，未打包/安装或发布；并行完整Linux桌面候选仍独立。详见[草稿说明](chat-drafts.md)、[回执](chat-drafts-verification.json)和[开发日志](WORKLOG.md)。

## 上一聊天可见性源码检查点

最新 UI 收尾修订入口为 **`work/native-avatar-polish / codex/avatar-polish-native`**（0.10.13 候选，2026-10-20），从下述配色交付 `caffa542` 完整继承。产品 `7a11ed16db4c65d94fd15f1f39c6ea1953b8f788` 只修复聊天“回到最新”的隐藏样式优先级；原32角色与产品运行JavaScript保持。最终 source `7b24b58ee0437539321b427dcb83c28abfd25c6349ea25dce71f6dc3ade6f408` /247，UI92/1inline、guard39与实际原生8项通过，独立深浅/980/阅读/头像焦点复核接受。旧完整历史 E2E 的 SSE 夹具与现有缓冲 API 路径失配，15项后超时，原件及推断边界已留档，不宣称全套通过。仅源码修订，未构建或替换App；并行完整Linux桌面候选仍独立。详见[安静界面](quiet-ui.md)及[回执](chat-visibility-verification.json)。

## 上一深色配色源码检查点

最新已验收 UI 源码为 **深色角色配色候选**（0.10.13，2026-10-20）：`work/native-dark-avatars` / `codex/dark-avatars-native`，产品 `62752094aee9c51f0c539f0dd0c7e46eba3abb93`，完整继承英文 UI `6a65c1d`。深色 OB 使用琥珀黄，32 个自有角色自动切换夜间配色；浅色、原 Bot 数据与静态蓝色资产保持。实际源摘要 `c3f617fb774b5504465aabd122fd995465ca1fea5c39d9ac1ba0cb302eec294c` /247，UI92/1inline，原生 8 项与独立视觉复核通过。仅源码预览，未替换安装版。见[配色说明](dark-avatar-palette.md)及[回执](dark-avatar-palette-verification.json)。下述并行 Linux 桌面候选仍独立，不以候选版本号代替合流证明。

## 上一英文 UI 源码检查点

最新已验收英文 UI 源码为 **English UI 候选**（0.10.12，2026-10-20）：`work/native-english-ui` / `codex/english-ui-native`，产品 `7e9b12bc4870f97930759eaed03a0bf65a6eaa7a`，完整继承中性黑主题 `36c06187`。中文、English、跟随系统共用一套原生 UI；选择语言后下次启动应用，不重启任务、不翻译用户资料。实际英文 15 处界面、主题/搜索、中文重启、辅助窗口与内容保真通过，视觉无需新增 CSS。仍为源码交付，没有打包或替换安装版。用法见[界面语言](interface-language.md)，来源和完整验收见[回执](interface-language-verification.json)。

并行云端完整 Linux 桌面候选 `work/native-desktop-runtime` / `2cac8994` 在本轮期间独立验收，尚未合入本英文 UI 树。两者均使用 0.10.12 候选号，必须按 Git 来源与源码摘要区分；本树不能宣称已包含第二批完整桌面。后续按文件合流，保留本树语言、主题、品牌与对方桌面能力，不整树覆盖 renderer，也不直接用任一候选替换另一份安装产物。

## 上一中性黑主题源码检查点

上一已验收桌面源码为 **中性黑主题候选**（0.10.11，2026-10-20）：`work/native-dark-theme` / `codex/dark-theme-native`，产品 `a34ca3011e48675069b17fedbb39aefd02ea5f11`，完整继承黑点眨眼 `8aeda923`。设置中可选择跟随系统/浅色/深色，保存本机偏好并立即生效；原生选择、搜索、非法值、重启和浅深/980视觉均通过，原88保护资源/inline保持。仍为源码交付，没有重新打包安装；说明见[应用主题](appearance.md)与[验收回执](appearance-verification.json)。

## 上一黑点眨眼源码检查点

上一已验收桌面源码为 **OB 黑点眨眼候选**（0.10.11，2026-10-20）：`work/native-brand-blink` / `codex/brand-blink-native`，完整继承浏览器交付 `169a1802`；产品 `b08ded807f191a8b7e04bad3e5e82b6fe14e5dba`。B 内腔仅两颗实心黑点，轻眨及原生隐藏暂停已实测。仅改变品牌接线与只读窗口可见性通知，84 项原保护资源/inline、静态品牌和 Bot 角色保持。UI88/1inline与37项守卫通过。此轮未打包或替换安装版；浏览器 DMG 仍为下述上一交付。详见[说明](brand-blink.md)与[回执](brand-blink-verification.json)。

## 上一已验收浏览器包

上一已验收浏览器候选为 **OpenBot 0.10.11**（2026-10-20）：`work/native-browser-workbench` / `codex/browser-workbench-native`，产品 `a452681`、基线 `8c88d00`。从 Agent 设置主线核对并窄合至 `f6af6ba` 的运行与文档改动；并行市场、授权及开源里程碑分支未整树合并。首批实现同会话 DOM 工具、真实内置浏览器、云端附件闭环和同浏览器视觉兜底，完整 OS 桌面仍未开放。用法见[内置浏览器](browser-workbench.md)，完整[验收回执](browser-workbench-verification.json)。

## 2026-10-20 — 云端桌面第二轮优化（源码交付）

从9e94fd2继续，产品955d17a：断线清除输入依据、4/8/16秒只读恢复和隐藏暂停；作废断线前截图，防止先恢复状态再收到旧图时误恢复输入；导入后更新文件与持久反馈、忽略重复刷新；派发固定节点并保留入队提示；放大窗口键盘循环、失效禁用和画面边界。仅两处产品文件，沿用原权限/容器/依赖，CSS及其他87保护文件和inline保持。并行最新UI native-avatar-polish收尾时已前进到a9d6ae7、树干净，本轮完整保留、未合流。

桌面89/89（含26状态回归）、浏览器75通过/1既有跳过、UI守卫39/39；真实Electron受控bridge工作台29、放大14分别通过，零console错误、exit0/null、PID退出。Luna接受最终截图，独立代码审阅发现的乱序截图问题先红后绿并复核通过；文件重复刷新与初期失败记录保留。此证据不替代云端实链、原生选择器或完整主App验收。

最终desktop 4c0d3e7eb226ee099d7096c6b4fffafc68b6efbeb60da481350f667a3749e6c5/249；Node仍21b1d872b6a9974052b8b4a908b8efa0c001715016aafc3ca3b12b2700ba76e1/130。UI基线openbot-native-ui-20261020-cloud-desktop-refinement，88/1inline，来源955d17a；installedSourceSha256是批准前源码摘要，不是安装声明。仍为0.10.12源码补丁，没有新DMG、安装或生产升级。用法见[云端桌面](cloud-desktop.md)，本轮[机器回执](cloud-desktop-refinement-verification.json)，证据work/native-mainline-evidence/20261020-desktop-refinement。

## 2026-10-20 — 云端桌面追加源码优化（未打包）

基于桌面候选2cac8994，修复单击等待期被截图刷新取消、操作后截图等待下次轮询才显示、未知输入回执提示被新截图清除、无截图时无法关闭，以及丢启动回执且GUI退出后的残留会话清理。产品提交5cf2c86和a957801；沿用原通道、权限和精确会话/代次核对，无输入重放或新依赖。仅变更两个产品模块；其余87个保护文件、CSS和inline保持。并行英文/深色/角色UI native-dark-avatars/caffa542保持干净，尚未合流。

最终桌面专项79/79、浏览器75通过/1既有跳过、UI守卫39/39；独立代码复核接受。隔离真实Electron DOM使用受控bridge与合成截图，18项交互通过、两种尺寸可读/可滚动、零console错误、正常exit0/null，Luna复核接受；此证据不替代实际云端、原生主App或打包验收。首次夹具失败与修前失败留存。

最终desktop ba1b5716d3813ff9949d48b1e29001493f8891caeabc0db140c855264f90a4f3/249、Node 21b1d872b6a9974052b8b4a908b8efa0c001715016aafc3ca3b12b2700ba76e1/130。UI基线openbot-native-ui-20261020-cloud-desktop-polish，88保护/1inline，来源a957801；基线中的installedSourceSha256是批准前的源码摘要，不是安装声明。版本仍0.10.12，本轮未构建新DMG、替换已装App或升级生产Node，上一交付记录继续有效且不冒充已含补丁。用法见[云端桌面](cloud-desktop.md)，本轮[回执](cloud-desktop-polish-verification.json)，证据为work/native-mainline-evidence/20261020-desktop-polish。

## 2026-10-20 — 云端完整 Linux 桌面第二批验收交付（0.10.12）

基于浏览器主线169a180建立独立 `native-desktop-runtime` / `codex/desktop-runtime-native`。产品d11300b、UI基线a241923、打包输入85787b5。每Bot独立Linux sidecar容器、home和Unix socket；网页仍走内置浏览器，桌面需显式选择与独立授权。新增App云桌面卡片、放大查看、接管/交还、点击/双击/快捷键/UTF-8输入、编辑器/文件管理器/浏览器和受控工作目录导入导出。仅云端Linux，不含Mac宿主桌面；截图约2秒刷新。用法[云端桌面](cloud-desktop.md)，完整[验收回执](cloud-desktop-verification.json)。

正式Node a6镜像7入口+7实链通过，24自有模型HTTP请求/22审批，双Bot隔离、真实编辑保存中英文、原生选择器点击Open、跨应用、关闭重开、租约失效均留证。动作账本needs-review；任务仍failed/DESKTOP_TASK_INCOMPLETE、completionStatus unknown，未把工具已执行冒充业务完成。源码与最终包各20云桌面UI，包内8原生浏览器/26工作区回归及Luna最终像素通过。完整npm核心986及附加组通过，最终桌面71/UI39；组间不相加。初始UI微任务重绑卡死、modal监听丢失、画面裁切、容器旧锁冲突均修正并保留失败证据。

实际desktop `0ddf62d4b83dd396c9963ab81e474a4053f15dafbff307d2229e4f959c1e1c7c` /249，Node `3a76ea424de6309dda59f28f54c4a7bf71538ea866eee9907c895a0694b44782` /130。UI88/1inline保护b77c1db2…，继承86/inline完全保持。GUI复用已核a4镜像，a6正式Node镜像ID与runtime输入核对见回执。源码部署文档为验收后更新，包内cloud-resources文档保留构建时快照；二者运行输入均未改写。

DMG `OpenBot-0.10.12-d11300b-arm64.dmg` SHA `3c1bf635e37619b55af7722d881cffda2b5482b4820fc213a9909a6f74161380`，ASAR `93f11231095041439cb585ea7ba6ad12eec79d19abc279ea821cc50ba05ba692`。release与独立只读挂载核249源码、620包/66977物理依赖及签名，正常detach；ad-hoc未公证。最终包desktop20启动路径由root真实exec记录关联到ASAR，UI回执自身未报告路径，边界明确留档。两份自有App已精确注销核无注册并可恢复回收；云验收容器与14722隧道清理，资料/镜像/原件保留。

生产仍 `openbot-node:0.10.9-64f85f38f2ee`，容器ID/启动时间/健康保持；canonical 0.9.8 ASAR9923194f…前后相同，本批未安装、替换或退出它。未覆盖并行brand-blink、市场、授权、Android、Hub或右栏工作，后续按文件合流。仅配置已验组合的acceptanceVersion、实时探测及逐Bot授权齐备时显示可用，不代表生产已升级。证据为 `work/native-mainline-evidence/20261020-desktop-runtime`；无真实账号/付费模型/外部消息或公开发布。agent-browser和文档主题仍是独立后续事项。

## 上一浏览器批次记录（历史）

最新已验收浏览器候选为 **OpenBot 0.10.11**（2026-10-20）：`work/native-browser-workbench` / `codex/browser-workbench-native`，产品 `a452681`、基线 `8c88d00`。从 Agent 设置主线核对并窄合至 `f6af6ba` 的运行与文档改动；并行市场、授权及开源里程碑分支未整树合并。首批实现同会话 DOM 工具、真实内置浏览器、云端附件闭环和同浏览器视觉兜底，完整 OS 桌面仍未开放。用法见[内置浏览器](browser-workbench.md)，完整[验收回执](browser-workbench-verification.json)。

桌面运行摘要 `a7ca2ac0ebf25e8b93b4e92be0f5459579783bd99f5d37a127cc23e53ae1104c` /240，Node `e7146a886642ef0935efbfec1be3bfcec36d7e8b5643c03cb8ff0866a69319b9` /127。UI 新增浏览器 JS/CSS 两项保护，86文件/1inline，原84文件与inline保持；UI守卫37通过。完整npm核心986及13附加组通过，导航窄回归75pass/1skip，组间交集不累加。源码与最终包均通过8项原生浏览器、26项UI和Luna像素复核；云a3实际10项闭环及额外3项后端检查（含真实iframe/对话框）全部通过。失败夹具与验证器兼容问题保留，修复仅改变有界等待或验证脚本，不重放输入。

DMG `OpenBot-0.10.11-a452681-arm64.dmg`，SHA `cb8db19e270ef5f08631ac5b41a7c3001b9da84b264c6a495ed49c4defaef198`，ASAR `6894f55bf139099cbdcf71a8789d816afd3c8063a5899566609b2b0f42eca973`；完整release与独立只读挂载核240源码、620包/66977物理依赖及签名一致，挂载正常移除。ad-hoc本地候选、未公证、未安装；两份自有App确认无注册后可恢复回收。现场canonical已有其他流程0.9.8（ASAR9923194f…），本任务未替换/退出它。生产Node保持0.10.9旧镜像，本线程仅运行并清理隔离验收容器，没有部署生产、在线站或GitHub。

`agent-browser` 作为可选自动化适配层参考，首版没有新增该依赖；其文档站作为后续可选主题方向记录，尚未实施。人工OS文件选择器尚未做真实点击验收，宿主边界单测与真实任务附件上传分别留证；空间实例尚无独立浏览器入口时明确拒绝，不能借用个人登录态。

## 上一已验收桌面包：Agent 设置与空间实例

文档补充（2026-10-20）：[部署与官方账号模型](deployment-account-model.md)将本地/LAN/公网/云端运行与独立可选账号服务分开，记录第三方登录、用户/实例记忆隔离、免费付费方向和开源候选。本轮只改开发者文档、导航和页面验收路由，运行源码及下述0.10.10包不变；账号/同步/套餐尚未上线，未部署在线站。

上一已验收桌面包为 **OpenBot 0.10.10**（2026-10-20）：`work/native-agent-settings` / `codex/agent-settings-native`，继承811e2c8完整组合，产品4d8b7d7、审阅基线5e8ba80、最终产品7df00c7。Bot 类为模板，各空间持久实例有独立设置、技能、插件配置与私有记忆；主脑管理全部，组长只管理当前空间。七项 Agent 设置工具已接普通 API 三内核及空间会话；目标发现、严格 JSON/GitHub 配置和官方 DSH 插件准备/准入/配置可用。配置管理不授予成员私有记忆读取权。用法见[Agent 设置](agent-settings.md)、[实例模型](workspace-bot-instances.md)，完整[验收回执](agent-settings-verification.json)。

最终源码 `b4fb2cc6a05a2cdd5b4e1fcc74fe648094cf454ec7847c9ef587f2c12dc9f28a` /231；UI基线 `openbot-native-ui-20261020-agent-settings-instances`，84保护文件/1inline，只有空间实例投影JS这一保护文件变化，其余83/inline保持。完整npm核心975、设置专项139及各附加组分别通过，UI35通过，分组有交集不累加。最终真实包25次自有回环模型请求、21项持久/协议断言、原生点击主脑改类/三页目标发现/组长改A实例/A记忆保存/同类B读空/跨空间拒绝/实际JSON粘贴导入/权限拒绝。首批准等待超过60秒记录为CHAT_INCOMPLETE，及时重试正常完成且权限始终关闭；没有掩盖失败或把不同Bot的初次B读取当作同类隔离证据。最终A/B两图Luna视觉与隐私检查通过。

交付DMG `OpenBot-0.10.10-7df00c7-arm64.dmg` SHA `2a6e936dd005e95ec51bb7f58e1521bdeb8a39a444f467dd48709026ae4305d2`，ASAR `3ce8838c59da4585a4352fe229a90ced4c3997c15b4711616d9663e7025bd56d`。完整release与独立只读挂载均核231源码、620包/66977物理文件、Node/SDK及签名，镜像正常卸载；初构建占用自己的DMG设备已精确正常释放，失败原件保留。自有最终App76774正常退出0/null，三份测试App均精确注销并可恢复回收，正式App保持未安装。ad-hoc本地预览未公证；无GitHub/在线站/生产服务发布。并行app-authorizations/44fc9de、settings-minimal、browser-workbench与market-closeout独立候选没有合入本包，不覆盖其WIP。CLI/Node空间执行、完整AutoResearch调度/GPU、五项unsupported owner动作仍未开放。

## 上一已验收组合：Workspace Profile 与应用卡片

最新统一入口已完成验收（2026-10-20）：`work/native-workspace-meta-profiles` / `codex/workspace-meta-profile-native`，组合产品 `28eaa83a5712a1fc242a5f90512907cf76b9b954`、基线 `2211e13`。完整含 Workspace Profile、Personal Runtime 收尾8bc5354与最新应用卡片3b47a6e。最终运行输入 `b0ab66124f84d1384070588570a0cc158f848b4227fc7bc54f10da32cc1beb02` /220；相对上一0ac仅settings.css和组合UI来源元数据变化，全部执行实现与index保持。

完整 npm 核心970及46/48/48/8/23/55/28/44/4/129/26、Meta98、UI35、目录8与chat-intent7断言全过，组间交集不累加。实际最终App原生点击应用卡片/指南、重选AutoResearch、读v6/存v7/导出定义、分析师私聊真实回复；累计7次自有回环模型请求，早期未发模型失败1保留。最后PID15784两次原生Quit后exit0/null，4张组合图Luna ship与隐私通过；仅最终轮没有额外默认资料实例，早期10608事件与真实home未证明逐字保持如实留档。

最终0.10.9本地预览DMG `OpenBot-0.10.9-2211e13-arm64.dmg`，SHA `fb4b5762de8c2ff3a59004a23c85a575c250c7c5d27f7ef53b96382af901cd1e`，ASAR `488f28b22e86b10d48b613914c42cb5e562087a5b55314520885d61174cf5d6c`。完整release与独立只读DMG均核220源码、620包/66977物理文件、ad-hoc签名与相同ASAR，镜像正常detach。UI84/1inline，组合保护SHA `dba0873a5fff5716832c8b256bc7275bc86a02c6e86100f326b52fc83b7020e7`；仅空间JS/CSS及settings.css三个保护项变化，其余81/inline保持。5份现存候选已注销回收，旧缺失路径exit1单列；正式App仍卸载。用法见[空间 Profile](workspace-meta-profiles.md)，准确范围与历史见[最终回执](workspace-meta-profiles-verification.json)。GPU/预算仍仅声明，完整AutoResearch运行能力另计。

## 已合入：应用卡片收尾

已合入源码检查点（2026-10-20）：`work/native-apps-compact` / `codex/apps-compact`，继承运行收尾 `8bc5354`。应用卡片最低高度182→136px，收紧Logo、标题、说明与操作区，宽窗两列/680px以下单列，指南展开自然增高。27应用与真实入口保留；软件指南样式限定网格后代，未覆盖硬件或其他候选。见[卡片收尾](app-connections-polish.md)、[连接模型](app-connections-model.md)和[验收回执](app-connections-polish-verification.json)。

最终源码 `0a4454d7ca1acc7232e48d9ee62d89ae1273d45c296a1a39c723377e68ef3ffb` /218，仅settings样式与UI来源描述改变，其余216保持；UI84/1inline，仅1项保护样式变化。实际源Electron34/34、目录8/8、UI35/35，3次正常0/null/无强杀，独立资料清理；14图与Luna两轮视觉复核接受。单次detector3项旧warning，初基线身份断言未同步的34/35失败原件保留。源码仍0.10.9，App仍卸载、最近已验包仍0.10.8，未构建安装/真实授权/付费API/部署或推GitHub。

## 上一组合验收检查点

最新组合已验收（2026-10-20）：`work/native-workspace-meta-profiles` / `codex/workspace-meta-profile-native`。产品 `fc75945`、审阅 UI `80dc1fc`，最终组合 `cfb2b339f6be964bf26970da7067c095b1373915` 完整保留最新 Personal Runtime 收尾 `8bc5354`；index 逐字采用该主线，空间 JS/CSS 与核心逐字保持已审实现。用法见[空间 Profile](workspace-meta-profiles.md)，最终与历史范围见[验收回执](workspace-meta-profiles-verification.json)。

最终 runtime `0ac83158fc3e2788b281f1cb37791624f79ca8e40427733565b046c8266d7190` /220。完整 npm 核心970及46/48/48/8/23/55/28/44/4/129/26分组、Meta98、UI35与chat-intent7断言通过，组间有交集不累加。独立实现点击覆盖完整矩阵，最终组合包重启读取v5、保存v6、导出定义、实际分析师私聊完成，最终PID10586原生两次Quit后exit0/null；最终两图Luna ship。新组合未重做普通聊天收尾的完整点击矩阵，其8bc独立验收保留，129运行回归已重跑。

最终0.10.9本地预览DMG SHA `2c97b2ee7f5dc350140c9708f96ce1eaa302c8cb1f735d34de3e22c69fe38ba2`，ASAR `aafc0d920373a483874272af945646a902c947dacd31af7ea7fc7ca3a7f0b623`；完整release与只读挂载分别核220源码、620生产包/66977物理文件、签名与实际字节，正常detach。Mac正式App仍卸载，4份现存临时候选已注销并可恢复回收，已缺失旧build路径注销exit1单列，DMG/源码/原件保留。最终CUA选择另开默认资料实例10608，未编辑或发消息，原生退出且PID消失，退出码未捕获，不宣称真实home逐字不变。GPU/预算仍为声明，AutoResearch执行器未实现；Android/Hub/右栏及其他WIP、生产服务和GitHub未覆盖。

以下为各批原验收历史，不能替代上述最终组合结果。

## 已合入：Personal Runtime 收尾

已合入源码检查点（2026-10-20）：`work/native-personal-runtime-polish` / `codex/personal-runtime-polish`，从最新轻量运行主线`f8b9456`继续。聊天明确显示更正保存/等待/继续及停止状态，关闭普通进度仍保必要反馈，停止回执未知不假称空闲，草稿保留，确认后清掉残留的普通运行提示。退出取消落盘在提交前明确失败时可修复存储后再次显式退出；新任务仍被封闭，提交后未知故障不放开。用法[运行收尾](personal-runtime-polish.md)，提交/源码与验收见[收尾回执](personal-runtime-polish-verification.json)。

运行输入`eda9c247f4140803936e0fdbd36a1415aeb9fa1316096311795f465757f5ef11` /218，仅index聊天JS与desktop-steering模块改变；84保护资源/1inline及保护SHA3062a173保持。运行129、UI基线35和源Electron7/7通过，核心与独立复核结果见回执；实际3次回环模型请求、正常exit0/null、通知替换、临时资料清理。保持0.10.9开发源码、App卸载与旧0.10.8包，没有新增基础设施、重装App、操作真实账号/消息/生产服务或推GitHub。并行候选/WIP保持。

## 已合入：Personal Runtime

已合入主线检查点（2026-10-20）：`work/native-personal-runtime` / `codex/personal-runtime`，从最新Personal Agent收尾`5712d810`继续。四项薄接线已实现：本机对话Enter更正与真实退出屏障、固定只读文件审计检查点、已报告缓存与双币种成本、完成/阻塞/审批的安静通知。用法与边界见[Personal Bot运行说明](personal-runtime.md)，提交与完整证据见[源码回执](personal-runtime-verification.json)。

最终运行输入`ba1f5ab3f185c836bb9f18ebf661812c38a4dd44c44b6b91e0f0ec1303244def` /218。完整npm核心970/970及46/48/48/8/23/55/28/44/4/120分组通过，0fail/skip/cancel，组间有交集不累加。源Electron6/6，实际更正/停止/审计亮暗及980px窗口，3次自有回环模型请求、系统通知sender替换，最终正常exit0/null；没有付费API或真实消息。独立复核接受原生输入drain、durable终态、只读续跑与事件用量保存，Luna视觉复核接受，排队/停止专用文案未见于截图，退出时序由实际运行断言另证。

UI仍84资源/1inline及保护SHA3062a173，index仅既有输入/审计JS接线；没有新增面板或样式。检查点不是任意Agent恢复；委派子任务未确认退出时拒绝自动接续；无报告的成本记未知，不计入完整账号账单。通知submitted只表示接口已提交，真实系统可见性和长期运行未验收。保持0.10.9开发源码、App卸载与旧0.10.8包，未打包/安装、改用户home/Android/Hub/右栏/云端、更新在线站或推GitHub。并行硬件/空间Profile/侧栏等候选继续独立，手机未验收项仍按[原清单](phone-link-status.md)。

## 合并前 Workspace Profile 独立验收

独立验收检查点（2026-10-20）：`work/native-workspace-meta-profiles` / `codex/workspace-meta-profile-native`，从 Personal Agent 收尾 `5712d810` 继续。每个空间新增独立 Meta Profile，管理目标、共同约定、成员角色、数据要求与验收标准；直接接入现有分域群聊、私聊和主聊天空间模式。保存期间锁定编辑，草稿保留自身版本，跨空间和迟到回调隔离；改 Profile 会取消本空间旧回复，完成前再次核验。便携 JSON 只导出定义，导入先预览，不携带 Bot 绑定或实际权限。用法见[空间 Profile](workspace-meta-profiles.md)，证据见[验收回执](workspace-meta-profiles-verification.json)。

产品 `fc759454d814442534afc0a61e21c8131ce54718`，审阅基线 `80dc1fc`；最终运行输入 `9f092021bbe41d9184bcd5edcf0c93d230827453aeecadb061e786ee0c1ee102` /216。完整 npm 核心963及46/48/48/8/23/55/28/44/4/26分组通过，独立 Meta98、UI基线35通过，分组交集不累加。实际原生点击覆盖创建、模板、编辑、角色、保存、导入导出、取消、重启与两个空间隔离；源3次、最终DMG包1次自有回环模型成功，没有付费模型。UI84/1inline，仅空间JS/CSS两保护文件改变，其余82及inline保留；modal/inline与1004×724窗口经Luna审阅。

0.10.9本地预览DMG完整校验、216源码/620生产依赖/66977物理文件、签名与实际DMG App通过。首次DMG文件锁、临时构建App目录随后缺失和一次未发模型的执行失败均保留；精确释放本轮设备，再从同一已验证DMG取回稳定候选并重新通过原完整守卫和真实对话，不归因为未证实的产品缺陷。Mac正式App仍卸载；没有恢复旧版、写用户home、改Android/Hub/右栏或发布GitHub/在线站。CPU/GPU与研究预算只是需求声明，完整AutoResearch执行器尚未实现。并行personal-runtime/hardware等WIP保留，后续按共享CURRENT核最新入口再窄合。

## 上一源码检查点：PERSONAL-AGENT-REVIEW

最新开发入口（2026-10-20）：`work/native-personal-agent-closeout` / `codex/personal-agent-closeout`，从最新待决屏幕审批主线`native-handoff-approval/e0c40c2`继续，完整保留手机联动检查、隐藏空间、预约、紧凑聊天、扫码、27应用和website0.1.2。产品提交`e38783eed552100b743fa655e4f9204ea2a8e21c`，运行输入`d2178c7768fd8f1938279f8baf9470b728dad5683d56f780850580b34d8c4c76` /214。

依据Personal Agent工程经验，只修两个已复现边界：主脑读取子任务改为有限状态/结论反馈，先完整脱敏再裁剪，公共任务全文保留；旧Telegram发送前落盘，送达不明、重启遗留或发送后落盘失败时保留unknown，不自动重发，并发发送串行且不挡后续新消息。取舍与后续验收见[工程评估](personal-agent-engineering-review.md)，证据见[源码回执](personal-agent-closeout-verification.json)。中途更正任务、安全步骤续跑、缓存专门汇总及安静通知仍是计划。

最终完整npm核心963/963及46/48/48/8/23/55/28/44/4分组通过，无失败、跳过或取消，分组有交集不累加。工具64/Pi75/编码边界80、Telegram46与渠道关闭7通过，独立复核接受。初版截断前脱敏缺陷、修前失败与首轮组合测试夹具忙循环/143退出均保留，不回填成成功。UI84/1inline与保护SHA3062a1732131afd7b642c397edfb73c27f3573c5ea588e80c277a245566fcb9c保持；没有视觉代码变更或新像素验收。

仍为0.10.9开发源码，未打包/重装App、修改用户home/Android/Hub/右栏/云服务或更新在线站/GitHub；Mac App卸载与最近0.10.8验收包保持。所有测试只用临时资料、本地模型协议或本地假Telegram服务，没有真实付费模型或消息发送。手机公网云Hub、新扫码真机交办、LAN真实模型与物理合盖等仍按[手机验收状态](phone-link-status.md)处理。hardware、FILE-LAN、market/calendar/quiet等候选保持独立，后续只窄合当前主线。

## 此前源码检查点：HIDDEN-BOTS

最新开发入口（2026-10-20）：`work/native-hidden-bots` / `codex/hidden-bots-native`，从下述meeting-schedules/88da907继续。通过当前Bot“更多 → 移入隐藏空间”收起左侧行，侧栏查看/恢复；当前对话和输入、身份、记忆、任务、权限与真实空间关系保持。主脑始终可见，新Bot默认显示，单空间仅筛真实成员，Jarvis保持原布局。用法[隐藏空间](hidden-bots.md)，证据[源码验收](hidden-bots-verification.json)。

后端b398107、UI98ec588、并发修复b73a9c0、功能/测试冻结99fcefa226ba5e1b5466e32c2497d9946ea8e98a，审阅基线2606541c3278a0e58aa1b3d906c0da5273b67ffb。runtime 77e398109cbfd6eb8ae0d762706d2b549b787604a986744642cea597f814869d/214，源Electron9/9绑定095146948ca8aad2762f3224732998d9748bbad2aee1299a189e06f6da533cee/214，最终只差UI来源元数据，实现不变。定向后端45/scope23/Meta98/生命周期6、实际renderer队列回归4、UI35分别过（组间重合不累加），未重跑完整npm。新队列回归纳入npm test。最终2次normal0/null、1个自有回环任务、6图Luna ship；旧9项成功后静态发现并修复排队保存泄露，原证据保留。

UI84/1inline，保护SHA3062a1732131afd7b642c397edfb73c27f3573c5ea588e80c277a245566fcb9c；仅原保护bot-scope.js变，其余83/inline保持，index窄HTML/JS接线已真实验收。仍0.10.9开发源码、App卸载和原0.10.8包，未构建/安装、写用户home/Android/Hub/右栏、推GitHub或部署。quiet-controls/21be842与calendar-desk/eace15b独立候选未合；后续只窄合对应模块/钩子并重审组合基线，保留隐藏偏好与会议调度。

## 上一源码检查点：MEETING-SCHEDULES

最新开发入口（2026-10-20）：`work/native-meeting-schedules` / `codex/meeting-schedules-native`，从下述网盘目录52e88ba继续。会议不再限定临时：立即开会、一次预约、每周和每月固定会议复用同一入口，参会 Bot 各用自己的模型与 Harness。到点独立开会、讨论一轮并由主持汇总归档；错过不补开，重启不重放，取消后续与停止本次分开。用法见[会议室](meetings.md)，脱敏证据见[预约验收](meeting-schedules-verification.json)。Mac 到时须运行；Node 常开调度尚未接线。

功能/测试冻结4741f1d8819df14435b19277d5f36364486b4ffe，已审阅基线85ac505a7a00f52f7a5dfd7dc1ef33dd5ad8257b；runtime f05bb4826c152dcdb371779a264b9273fa8c06182c78506bfb42136373c27e43/214。实际源Electron预约10/10、原会议15/15通过，分别3/15次自有回环模型请求，5次真实正常退出，无付费模型。完整npm944/46/48/48/8/21/55/28/44通过，绑定修复前5dd6101a；此后只有会议详情挂载与时区显示的JS窄修，其余运行字节不变，修后UI绑定7cefb77a。最终与UI probe仅baseline来源元数据不同，原回执不回填。UI84资源/1inline、35测试及9图Luna ship，原84仅会议JS/CSS改变，其余82/inline保持。

仍为0.10.9开发源码，未构建/重装App、推送GitHub或更新在线站/生产服务；卸载状态与最近0.10.8验收包保持。Android/Hub/右栏、quiet-controls侧线与并行calendar-desk均未合并或覆盖；后续按各自日志窄合宿主注册钩子，不整树替换renderer或baseline。

## 上一源码检查点：NETDISK-APPS

最新开发入口（2026-10-20）：`work/native-netdisk-apps` / `codex/netdisk-apps-native`，从紧凑聊天/扫码检查点1d55dc3继续。应用目录新增三个国产网盘的官方 Logo、网页版与接入指南，并统一六个网盘的搜索分类；文件授权和原连接器状态不变。保留最新聊天、扫码、会议与website0.1.2，仍是0.10.9开发源码；Mac App继续卸载，最近验收包仍0.10.8。

功能9e8eb769830f7f81acb0307f24a087034bdadc8b、审阅基线b9a97f98ab2d468b363d84f5086dfa6447d2ceab；runtime 6c1a1fb8dba2e4b8b2ca8595ee73fba4303372ba109181bc28047a8663a313e2/212，和源Electron测试20978e652442505f46b2ba9437d89a669dbbf44f66df52d75bb2fe5221a4fba3/212仅UI来源元数据不同，实现字节相同。目录8/8、实际源UI24/24（3次正常退出）、UI35/35与三图Luna ship。旧81保护文件仅catalog改变，其余80/inline保留；新增3Logo后UI84/1inline。未重跑完整npm套件，未构建/安装或操作真实网盘账号。用法[网盘入口](netdisk-apps.md)、[脱敏验收](netdisk-apps-verification.json)。quiet-controls仍是独立待窄合源码，不覆盖Android/Hub/右栏。

## 上一源码检查点：CHAT-COMPACT

当前状态（2026-10-20）：Mac App 已按用户要求全部卸载，暂未重新安装。最近已验收安装包仍为 0.10.8；以下安装记录属于历史。

最新开发入口为 `work/native-chat-compact` / `codex/chat-compact-native`，从 `native-meetings/9e6ac2e` 继续，保留临时会议室和在线文档 0.1.2。当前 0.10.9 仍是开发版本，新增紧凑排版与回复默认、移除聊天导航蓝线，以及既有手机联调工具的本地扫码输出。扫码进入手机网页版，未增加桌面连接按钮或 APK 深链。用法见[说明](chat-compact-and-phone-qr.md)，完整边界见[源码验收](chat-compact-verification.json)。

功能提交 `568bc5e0a3c3c58d59e96edc19d4eea465e4f3b3`，已审阅基线提交 `ee3b787764d488d90784d714a75eccf12085204d`；审阅后 runtime `e204b81f90f52815abdad48a3dca35ebde60473ffcb46fb0f3690f5b43aeff73` /209 输入。原 Electron 7 项验证绑定 `4ba89c4a706d3390e400beb5170add2f457f93d9b6b30f004ee00544db22f5ce`，二者只有 UI 来源描述元数据不同，实现字节一致。完整 npm 944/45/48/48/8/21/55/28、UI32通过；手机联调42通过/5项真实Hub集成跳过。UI81资源/1inline、亮暗与620短窗视觉通过，最终包与安装未运行。

并行 `native-quiet-controls/21be842` 已独立验收，但本树未合入；后续只窄合 `renderer/openbot-quiet-ui.css` 与对应文档，并重新审阅组合后的 UI 基线，不替换 renderer 整树。Android、Hub、右栏和其他并行工作保持各自所有权。

## 历史 0.10.8 安装交付

当前唯一正式安装为 **0.10.8 本地预览**：[OpenBot.app](/Users/mac/Applications/OpenBot.app)。开发入口 work/native-bot-dashboards / codex/bot-dashboards-native，产品冻结 7e67e687b18c477b8522e45122e483a2f0a42de4；198项运行输入 source d39e5222dcb665d97a6c65bcb2e4c03d0c7070f16a05852164198ebafe8977b6，实际ASAR ba9ba9e80fb7d24cbe0b18a5b4eeed45f21c211e4751f1c201d5a9aaf2b5d23b，builtAt 2026-10-19T23:32:35.749Z。从最新0.10.7原生主线继续，不覆盖旧 renderer 或其他并行工作。

聊天顶部“更多 → 数据面板”，或组织图节点“查看数据”，进入 CEO / 空间负责人 / Bot 的只读面板。展示身份职责、已记录调用、保留任务、当前事项、派单和负责/加入空间。主脑看全组织，负责人只看真实负责范围，同Bot去重。原生头像、灰阶表格和选择器保持简单；不新增常驻侧栏。用法与指标见[Bot数据面板](bot-dashboards.md)，完整来源和限制见[交付回执](bot-dashboards-verification.json)。

调用从本版首次成功记账开始，不倒推旧聊天；未覆盖历史显示未知。独立Node/微信/MCP历史尚未汇总；无可信空间ID的旧任务不能充当团队业绩。模型/Harness/位置是配置数据。打开面板不初始化组织或执行资源，也不返回私有记忆、群聊正文。

最终冻结npm分组942/45/48/48/8/21/55、UI29通过；实际包dashboard15/chart20/org21/space23分别通过，12次候选正常0/null。仅使用自有回环夹具，分组不累加。78个UI资源/1inline通过守卫、交互和独立视觉复核；620包/66977物理生产文件、198源码、签名及只读DMG通过且已卸载。

同路径安装后，严格运行验证确认原5Bot全对象、8消息、偏好、凭据及私有树保留，进程正常退出；普通原生启动确认v0.10.8/canonical URL，实际访问主脑与Bot面板。随后原生界面报告选择发生变化并显示矩阵，当前选择已保留。最终独立原样审计为23/24、exit1：仅activeId/view与安装备份不同，另外23项通过；不能写成24/24。原始失败和单独对账说明均留档。

首组织套件与首安装验证各有一次可见性超时，原件和正常退出证据保留；未确认原因，也不宣称修复。后续在不降低原点击/断言的前提下通过。仅本地ad-hoc预览，未公证、推GitHub、创建新tag、公开下载或部署生产。开发前先读共享CURRENT/协调日志，核本树HEAD/WIP、实际App与当前运行实例。下文“当前”仅指历史轮次。

## 历史0.10.7细节收尾交付

当前唯一正式安装为 **0.10.7 本地预览**：`/Users/mac/Applications/OpenBot.app`。开发树 `work/native-space-polish` / `codex/space-polish-native`，产品冻结 `e83003d161b3de71d7bf81ea1ee5c794be2c4b60`；source `3462221f1bd6b29fb68fac1ff3adef2a34b83080018533ae3fc4569e0309ed25` /193输入，ASAR `5d4aec1bc14860a2d2fdc9d673f0464bef0863eba3acc5ba3e20626af6f85677`，builtAt `2026-10-19T22:49:15.991Z`。从实际0.10.6继续，保留原生 UI 与全部既有执行边界。

本轮只收尾：标签草稿/类型按 Bot 保留，重复或满额明确反馈并保留输入；空间菜单 Esc 返回实际入口，补齐菜单图标；屏幕刷新不改动其他输入的焦点和选区。草稿不写入持久数据或导出。用法见[空间模式与实例](space-mode-and-instances.md)，准确分组、产物、安装和已知限制见[收尾回执](space-polish-verification.json)。

UI `openbot-native-ui-20261020-space-polish`，76资源/1inline、保护SHA `021998231475a6cd0a62637fe9a591b9f22dd2b436bd78cdfc0410c279723ef9`；descriptor installedSource a813c55f 是实际0.10.6起点，不是当前运行摘要。最终npm分组941/45/48/48/8/21、UI27与实际包23/6/8分别通过，6次候选正常0/null；8次回环、2次synthetic通知不冒称真实外部任务。源18图/候选18图/安装与普通启动4图均ship，静态紧凑截图限制如实保留。

完整源码/生产闭包、签名及只读DMG通过并正常卸载；同路径安装前正常退出和完整备份，保留原5Bot/8消息/偏好/凭据/三私有树。实际资料验证正常退出，原生普通启动实见v0.10.7与canonical URL，独立终审24/24。最终DMG `OpenBot-0.10.7-e83003d-arm64.dmg` / SHA `9a9b1b289db4f6a4c9466659b9a81b5e112da04b8c49f1fe23e2356d35408bce`；完整备份和绝对路径见回执。

首打包磁盘不足、选区测试首失败和旧版首次退出仍有PID的原件保留；没有降低断言或强杀。已核旧0.10.5冗余候选为磁盘恢复回收，完整旧DMG/备份/源码/日志保留；当前0.10.6候选不动。仅本地ad-hoc预览，未公证/推GitHub/新tag/公开下载/生产部署。后续先读共享CURRENT/协调日志，核本树HEAD/WIP与真实App，保留其他并行工作。下文“当前”仅指历史轮次。

## 历史0.10.6空间与实例交付

当前唯一正式安装为 **0.10.6 本地预览**：`/Users/mac/Applications/OpenBot.app`。开发树 `work/native-space-instances` / `codex/space-instances-native`，产品冻结 `851a479cc78b19f15ce91ad97f1009055dc79edc`；文档收尾不改变193项运行输入。source `a813c55f5360ecf7523ea840b0e16d031d1fb183a07792eb20bd993cda52a790`，ASAR `8d723f1c5593d51731184e4f1e0ec4b65b151db2965b8dbe85ce1c1773c5c848`，builtAt `2026-10-19T22:05:00.428Z`。运行源码摘要与ASAR字节摘要分别核验，不能用版本号替代。

本轮增加全部/贾维斯/空间三种视图。空间模式只显示真实成员，内嵌既有分域群聊与私聊；同Bot跨空间复用ID，草稿、迟到回复、图返回及重启恢复保持范围。高级设置编辑角色、风格、技能、自定义标签；空间标签从成员关系派生，加入成员核对组织版本，新成员不继承旧群聊或记忆授权。长期Bot定义与task实例分离，本机API Pi/DSH无工具文字派单可真实并行、默认全局两个在途，聊天聚合显示任务和停止入口。共享CLI、浏览器、Node等继续原队列；空间执行仍是本机API无工具文字M0。用法见[空间模式与实例](space-mode-and-instances.md)，完整脱敏记录见[交付回执](space-instances-verification.json)。

继承0.10.5组织图、智能体工作空间、组织记忆、Meta Profile与DSH。UI基线 `openbot-native-ui-20261020-space-instances`：76资源/1inline，保护SHA `7e1cf3091782754aabf4a7833ea27e05c32dd4d266ff193596bfdb9be1ead341`。descriptor的installedSourceSha256 `34df0f78…`是实际0.10.5审阅起点，不是本轮运行source。最终候选11图和安装后4图均为ship，无必须修复项。

冻结source实际 `npm test` 分组941/45/48/48/8/21、UI基线测试27及守卫通过。最终候选原套件分别通过组织空间21、图20、智能体15、Meta13、空间/实例20、DSH13，兼容Node22.23.3物理SDK加载另1项；各组覆盖有交集，不累计成独立功能总数。候选16次App真实正常exit0/null，无强清理；Node单独正常退出。自有临时资料及回环夹具没有付费模型调用。源码probe7的20项绑定pre-baseline `e1fd3216…`，最终候选20项另绑定 `a813c55f…`；较早Meta/Node/集成等日志保留原范围，不回填最终摘要。

release和只读DMG核193源码输入、620包/66977生产文件、物理解包SDK/Node、签名及最终DMG，并正常卸载。旧App原生正常退出、核精确PID消失、完整备份双home与旧ZIP后才同路径覆盖；首次只关窗PID仍在时安装准确拒绝，无强杀。原5Bot全对象、8消息、偏好及凭据字节保持；5安装/0绑定，未初始化组织、发任务、查询额度或onboard。dsh/org-workspaces原不存在仍无，agent-workspace原3条目保持。验证进程正常0/null后原生普通启动AX实见v0.10.6/canonical URL，PID52726/parent1/exact无参数无debug为本次观测，独立安装终审24/24通过。

最终DMG `OpenBot-0.10.6-851a479-arm64.dmg`，SHA `90fa8a7cfb536dc6111e43588843482b02139647050c9cff9b575ee81d02c2c4`；绝对本地路径及回执摘要见[交付回执](space-instances-verification.json)。首DMG检查因release回执尚未完成，在挂载前拒绝；源码早期probe与安装退出首观测均保留。只清理已验证的本轮owned build snapshot/stage，其他备份和产物未动。

当前仅本地ad-hoc预览，未公证、推GitHub、创建新tag、更新公开下载或部署生产。空间内CLI/Node/Computer Use、自动委派/学习、完整组织迁移与统计仍待后续。后续先读共享CURRENT/协调日志并核HEAD/WIP；保留其他Android/Hub/右栏及原树并行工作，不整树覆盖renderer。下文“当前”仅指各历史轮次。

## 历史0.10.5组织图交付

当前唯一正式安装为 **0.10.5 本地预览**：`/Users/mac/Applications/OpenBot.app`。开发树 `work/native-org-chart` / `codex/org-chart-native`，产品冻结 `2b0e9c084033a622382f3b4e966246021df5db20`；后续交付文档不改变运行输入。source `34df0f789da624ab3f0b0cb07345738b4b56d2a47bdd3a99be3b9f756c98fc25`，ASAR `441fd1424576d8e6fa10cc9aa86e11b06809bad38786593826db717d239ee2fc`，builtAt `2026-10-19T21:01:23.165Z`。

聊天顶部「更多 → 组织架构」展示真实主脑、空间负责人和成员头像节点，也可在设置 → 数据与同步 → 工作空间切换组织图。静态组织关系支持折叠与同Bot跨空间关联，详情可进入原有范围对话。继承0.10.4智能体工作空间、组织M0、Meta Profile与DSH，不改右栏/矩阵/已有动态任务图。用法与边界见[组织图](org-chart.md)，源、实际包、默认资料与独立终审见[交付回执](org-chart-verification.json)。

UI基线 `openbot-native-ui-20261020-org-chart`：75资源/1inline，保护SHA `502b6e3adffc4f14cc900c937d02a5ae7f822ec3079bbf4baed78be15512f27c`；新增3图文件，仅原org-workspaces脚本改变，其余71资源与inline逐字保留。descriptor的installedSourceSha256=0cb22684是0.10.4审阅起点，不是当前运行来源。实际浅/暗/窄窗/长名多成员三轮打磨，源码、候选8图和默认普通启动视觉复核接受。实际包91项通过（13次App正常0/null，另Node22.23.3 SDK兼容1项）；org6/DSH5仅自有回环，不是付费模型。

已正常退出旧版、完整备份双home与旧App ZIP后同路径覆盖；原5Bot全部字段、8消息、偏好和凭据保留。默认验证只确认图菜单可见，未打开/初始化组织，未接入CLI、查额度或派任务。原dsh/org-workspaces不存在仍不存在，agent-workspace3条目逐字保留。新版本验证实例正常0/null后，原生普通启动AX实见v0.10.5及canonical URL，PID12989/parent1/exact无args为本轮观测；独立终审24/24通过，实际最终DMG路径/字节、唯一正式安装与有效注册、双home/旧ZIP/三私有树逐项核查；细节以回执为准。

原941+45/组织记忆48/空间48/新图8、workspace+Meta187、UI26和source49绑定9471c7e/source3d80原回执。构建同步后唯一运行差异是cloud npm-package镜像已测试root脚本，收敛为上述2b0e9c0/source34df；重新sync幂等，相关Node15/installer6通过，新包91另核新输入，不回填旧摘要。完整实际191源码输入、620包/66977文件、物理解包SDK/兼容Node、签名及只读DMG均核验并正常卸载。首构建ENOSPC与首probe CSP失败原件保留；修本机临时占用/测试方法后分别通过，没有放宽守卫或修改产品限制。

默认仍是本地ad-hoc预览，未公证、推GitHub、更新公开下载或部署生产。后续先读共享CURRENT和协调日志、核HEAD/WIP与实际App，保留其他Android/Hub/右栏及并行树。完整负责人目录、自动委派/学习、CLI/Node/Computer Use空间执行、统计与完整组织迁移仍待后续。

## 历史0.10.4集成交付

当前唯一正式安装为 **0.10.4 本地预览**：`/Users/mac/Applications/OpenBot.app`。开发入口为 `work/native-agent-workspace-release` / `codex/agent-workspace-release`，产品冻结 `e8d7dfb532a1bb0268f1318662b282c0987c4819`；后续文档合并不改变运行输入。完整运行源码摘要 `0cb22684ad276eed5890dd767a055f1ec5c1bd25bb9804526b644ec3427846bf`，ASAR 字节摘要 `0e7b6decbd198ca4348733e23c50b3ad79dd54378ef685db5b69d21c55aa1b29`，builtAt `2026-10-19T20:01:10.624Z`。

本次窄合智能体工作空间接入、查询与草稿优化及 Kimi 文本输出修复，保留 0.10.3 的离线导入组织身份 guard、0.10.2 组织文字闭环、Meta Profile 与默认 DSH。侧栏底部「智能体工作空间」管理本机 CLI；设置 → 数据与同步 →「工作空间」管理组织文字会话。两个入口的执行范围分别见[智能体说明](agent-workspace.md)与[组织说明](org-workspaces-desktop.md)。准确交付和边界见[集成交付](agent-workspace-integrated.md)与[最终回执](agent-workspace-integrated-verification.json)。

UI 基线 `openbot-native-ui-20261020-workspace-integrated`：72 资源 / 1 inline，保护摘要 `49f48a38601b78261d628b0f6374fdf40478eedb0b1bbdf255d935317efb36b0`。相对组织主线仅工作空间脚本改变，其余 71 资源与内联样式保持。源码/包交互、真实 CLI 和 Luna 视觉复核通过；独立安装终审 **24/24**，原 5 Bot 的全部字段、8 消息、偏好和凭据字节保留。默认资料观察到 5 个安装、0 个绑定，没有替用户接入、查询额度、发任务或初始化组织空间。

默认资料验证实例正常 `exit 0 / signal null` 后，已通过原生普通启动核 canonical URL 和 v0.10.4。终审时观测 PID80849 / parent1 / exact 无参数无 debug，唯一有效精确 ID 注册指向正式路径。开发前继续读工作区 CURRENT、协调日志与 HEAD/WIP；其他候选窄合后重验，不覆盖并行源码。仅本地 Git 与 ad-hoc 预览安装，未公证、推 GitHub、更新公开下载或部署生产服务。下文保留各历史轮次，“当前”仅指相应轮次。

## 历史 0.10.3 离线配置导入补丁

该轮唯一正式安装为 **0.10.3 本地预览**：`/Users/mac/Applications/OpenBot.app`。开发来源树为 `native-org-memory-core` / `codex/org-memory-core`；产品冻结 `3cbce1c89d9c280b14f2e3d5e3866cf2bc529c09`，完整运行源码摘要 `37f46f60428e65c0cd20cd24115472c82f99579a6236f449bb1a472f8ca233af`，ASAR字节摘要 `f9e3f32b406a11fc3b9cb60377406ee1f8eadde4d59dfae8831a54865b24f846`，builtAt `2026-10-19T19:53:42.250Z`。完整继承0.10.2组织文字闭环、0.10.1智能体工作空间和0.10.0默认DSH。

本补丁修复离线 `import-profile` 未经过组织身份预检的问题：预览和提交前复用已有guard，组织初始化后拒绝更换主Bot或丢失空间成员；合法 `--keep-primary` 导入继续保留原资料。3份遗漏说明已修正，配置迁移不冒称完整组织/环境迁移。用法见[Meta Profile](meta-profile.md)，最终交付见[补丁回执](org-profile-closeout-verification.json)。

188个运行输入仅CLI入口与4份版本文件改变；所有renderer、其他内核输入和66977生产文件逐字未变，UI仍72资源/1inline SHA3949981c1671e89c8b203215954a9814bc012ad34e0eed10aae9061fd88f8703。实际包CLI7、组织21/Meta13及默认资料运行验收通过；具体组间交集、原始回执和独立终审记录以补丁回执为准。普通启动PID69628/parent1/exact无args为本轮观测，原5Bot/8消息、偏好与凭据保留。没有触发用户模型任务、创建空间或接入CLI。

源代码、实际包和安装记录分别核对；后续先读共享CURRENT/协调日志及HEAD/WIP，窄合其他已提交候选，不能用旧renderer或旧0.10.1整树覆盖。此次为本地Git与ad-hoc预览安装，未公证、公开发布或部署生产。新空间仍只支持本机API文字，完整组织迁移、CLI/Node/Computer Use空间执行、自动委派/学习和系统Memory全路径统一仍待完成。

## 历史0.10.2组织工作空间主线

该轮正式安装为 **0.10.2 本地预览**：`/Users/mac/Applications/OpenBot.app`。开发来源树为 `native-org-memory-core` / `codex/org-memory-core`，产品冻结 `12612246e8067a26aa0e8764053deb44defb565b`；实际运行源码摘要 `de16348bca07cad78f804d2dc19c1c271257041f676f96cab8ae4cddf3cf4a30`，ASAR 字节摘要 `d603e95e5f40d6972d078de52ca114a5224c5b4bb8c25dc4c8671d81b9f4dbea`，builtAt `2026-10-19T19:18:11.166Z`。源码摘要与 ASAR 摘要各有用途，不按版本号猜来源。

已同路径覆盖并保留 5 个 Bot、8 条消息及全部原字段、偏好与凭据；独立验收和交付说明见[组织空间回执](org-workspaces-verification.json)及[桌面用法](org-workspaces-desktop.md)。设置 → 数据与同步 → 工作空间提供独立的群聊、私聊与四类显式记忆。新入口当前只支持本机 API 文字执行；CLI、Computer Use、远程空间会话及完整组织迁移仍待接线。

本树完整继承正式 0.10.1 智能体工作空间 `6943df4` / 安装记录 `b3d1e33`、0.10.0 DSH `72d2125` 与系统记忆契约 `47431bd`，并非旧 renderer 替换。UI 基线 `openbot-native-ui-20261020-org-workspaces` 保护 72 资源 / 1 inline，摘要 `3949981c1671e89c8b203215954a9814bc012ad34e0eed10aae9061fd88f8703`；其中 `installedSourceSha256=78916460…` 是此次 UI 审阅起点 0.10.1 的来源记录，不是当前 App 的运行摘要。

每次开工先读工作区 `OPENBOT-CURRENT.md`、核实际 App、Git HEAD/WIP 和文件所有权。其他树的已提交优化按窄范围合流并重验；不能以旧候选整树覆盖此组合。此次仅本地安装与 Git，未推公开下载或部署生产服务；ad-hoc 包未经公证。下文保留历次谱系，历史“当前”只指对应条目的日期。

此后在组织主线上窄合智能体工作空间优化与 Kimi 文本修复，并纳入 ORG-PROFILE 补丁，已完成本文顶部所列 0.10.4 集成交付；全部组织/DSH/Meta 与原生 72 资源保持完整谱系。

## 历史 0.10.0 DSH 主线

产品冻结 `72d2125dd7c9ccd142aeb77928bd3a29b14ad953`，完整运行源码摘要 `3c2456725ec9e3ac18997a8a6222294023d643a3886194feea2db39b66829785`。从已安装 0.9.9 Meta Profile 的 `4fdc4f25d45a9c9f629d467cb03bebc79721bf09` 整合窄 DSH 改动，保留配置迁移、恢复封闭与原生布局。下文 0.9.2 等条目是历史记录，不能当当前安装入口。

默认 DSH 0.2.1-rc.2 / 私人桥梁 runtime 0.6.0，Pi 为显式辅助选项；每 Bot 独立环境，已有明确选择保留。UI 基线仍为 `openbot-native-ui-20261020-bot-directions`，68 资源及 inline 保护摘要为 `faccfd681d116d37e120406a6e9abe207a14ba2e70359769f92ec625a66cf1a6`。接口与边界见 [DSH 接入](dsh-runtime-integration.md)。

源码、真实包、默认资料安装和普通启动分别核验，结果见 [本轮回执](dsh-core-verification.json)。实际 App 来源与开发树以工作区 `OPENBOT-CURRENT.md` 为准；升级窗口内只读核对 ASAR，避免自动启动 App。未部署生产 Node/Hub/手机或发布公网。

同级 native-meta-profile 的组织、分域记忆和品牌设计文档仍保留在原树。本轮未覆盖并行工作，未将设计标为已上线；后续整合文档、agent-workspace、pins 或矩阵时须保留 DSH 底座并重验组合。

## 历史原生主线起点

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
| 本机智能体、模型/思考强度与订阅额度 | 侧栏或更多 → 智能体工作空间 | 一键创建固定本机执行器 Bot；Codex 实时模型/额度，其他未适配项如实未知 |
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


## 当前安装与开源状态

2026-10-19已覆盖唯一正式入口 `/Users/mac/Applications/OpenBot.app`，版本0.9.3，
builtAt `2026-10-19T14:21:09.149Z`，功能提交 `e422438cea02ae47d7748e4f3908475ca76342e4`，sourceSHA
`a0d26c180d91c752946ea5573174062c2c1a180bf8acc5c65a4e73bb96beb69b`。顶部Bot头像可切换、选中放大、主Bot更突出，
贾维斯只显示主脑大头像。聊天刻度在设置常规中选左/右并跨重启保留，
原工作区和原身份/对话/凭据保留。实际安装与公开交付见
[最新回执](chat-appearance-verification.json)。

公共仓库 [Harzva/openbot](https://github.com/Harzva/openbot) 的main为
`bd0aa7e9c2808afe0d3101433744ab8355ea8959`，公开树 `91fa60e982af1bfd2725172d905e0d4ec5062091`
与独立安装/测试的public-source本地tree完全相同，runtime源码摘要与App一致。
[0.9.3预览下载](https://github.com/Harzva/openbot/releases/tag/v0.9.3)已发布，3附件GitHub摘要逐项相符，
[Runtime core CI](https://github.com/Harzva/openbot/actions/runs/39270267672)通过。MIT、README、贡献、安全与SOURCE说明已完善；
保留原网站/Pages/历史releases，不推内部操作历史。下一公开贡献从公共main开始，
不能强推本地验证提交3d5383或本私有完整分支。

UI基线openbot-native-ui-20261019-chat-appearance，保护摘要faf39146…；
仅3个经视觉与行为审核的保护资源变化，其他32和inline样式保留。
构建树work/native-avatar-position固定e422438，证据work/native-mainline-evidence/20261019-avatar-position。
历史0.9.2回执保留当时事实；WorkBuddy Android/Hub/其他右栏WIP未合并/改动。

## 2026-10-19：0.9.4聊天导航动效

当前唯一正式App已覆盖为0.9.4，原生主线冻结9dfe819；sourceSHA7f6a5584…、UI baseline history-motion/d0b6bb12…，不是旧0.9.3或旧renderer。短刻度、邻近展开、连续问题预览与取消/快照保护保留左右选择和主Bot大头像。详细交付见WORKLOG的HISTORY-MOTION条目与后续history-motion-verification.json；云端和手机版本分别计。

## 2026-10-20：0.9.6 已安装

本轮产品冻结b1e586e、source47f533e4…，实际canonical已覆盖并保留默认数据；完整回执[codex-parity-verification](codex-parity-verification.json)。Codex截图导航、24项品牌应用目录、仅Jarvis伙伴头像与Bot/机器上下文已验收。已合入完成的FILE-VIEWER0.9.5且做生命周期修复；不能用不含它的中间f404包覆盖。

桌面继续原生N分支（已ff到41bf353）；现含MOBILE-FILES并行WIP，按OPENBOT-COORDINATION分文件协同。冻结发布源码保留work/native-codex-parity，指纹47f533e4…；N当前完整树不等于该冻结指纹。真实安装/发布与当前Git HEAD不混为一谈，本轮未更新GitHub下载或云节点。

## 2026-10-20：0.9.8 Bot 协作细节

开发树为同级 `work/native-bot-interaction`，从当前原生a2efaa2继续，并纳入已完成的手机/Hub提交至b808d4d。侧栏右下角伙伴小头像与聊天任务关系取自真实Bot委派，保留简洁界面与原位焦点；Jarvis使用既有顶部头像条。完整实际包与安装回执见本轮`bot-interactions-verification.json`，不按目录名或版本号判断来源。原生N继续作为开发入口；Android、Hub和其他右栏WIP按工作区协调日志分别负责。

当前0.9.8已完成覆盖安装，完整source0f3f76ec4746a84a2756a76c64cbf7855d478dd52d045401fb9087e3256e4197。由于N的src/store.js出现并行WIP，与新UI偏好字段相交，桌面UI后续先使用work/native-bot-interaction；N后端WIP保留，待负责人提交后按bot-interactions-integration.md合流，不能拿N旧0.9.7UI覆盖当前安装。最终21项真实包交互、19项独立安装检查及原5Bot/8消息保留见bot-interactions-verification.json。


## META-PROFILE 0.9.9 已安装主线

本树从0.9.8原生交接9c75ed6继续，新增[Meta Profile配置迁移](meta-profile.md)，保留0.9.8头像方向/显示偏好及68资源/inline UI基线不变。所有权与实际验收见WORKLOG；安装前回读OPENBOT-CURRENT，防止并行DSH-core/desktop-pins候选覆盖彼此新功能。未导入N五项文件浏览WIP，未改Android/Hub/右栏。实际安装以新独立回执为准。

最终canonical已同路径覆盖0.9.9，source07967d738ad03592b45ee7a945b0a7251f6daee160965b61394b135dc2fd81bb；原数据保留、独立安装19/19通过。当前准确入口以工作区OPENBOT-CURRENT为准，详细[交付回执](meta-profile-verification.json)与[迁移用法](meta-profile.md)。本节覆盖前文各历史安装/候选的状态说明。


## 独立候选：监督 BOT 角色与有限托管（0.10.24）

本树从5d5b836分出，包含其完整原生UI，不提升为跨分支唯一组合主线或正式安装入口。角色先经现有派单能力做对照，再补终结唤醒、同任务续派、启动核对与持久停止。可导入角色与限制见[监督任务](supervision.md)，结果见[本轮回执](supervision-verification.json)。无renderer/preload更改、无新App安装；只读核canonical仍团队0.10.17 ASAR245b8f54…。后续按窄文件合流，保留其他原生/空间/团队/官网WIP。


## 监督者 × Awesome Bot 市场（0.10.24 源码候选，本树）

从5d5b836分出并窄合监督候选（4bbc61e/af7665e cherry-pick）与市场适用部分；新增市场源服务、监督者上架条目消费与市场面板。UI123/1inline基线（openbot-native-ui-20261021-supervisor-market），原121保护资源逐字保持。用法docs/supervisor-market.md、回执docs/supervisor-market-verification.json；E=work/native-mainline-evidence/20261021-supervisor-market（closed-loop真实UI 19步、market-native 14项、visual浅深5+5、market-source单元9项）。真实账号闭环：DeepSeek监督判断 + ChatGPT登录Codex CLI执行，PATH上旧版CLI(0.149)不支持其默认模型的故障已留档，测试环境以ChatGPT自带官方CLI(0.163)等效新版用户环境。本候选未安装、未替换canonical（ASAR 245b8f54…只读保持），不整树覆盖其他并行WIP。


## 2026-10-23 — Codex App Server 与 Meta Profile 实际效果

基于ee80c1b按文件交付原生start/fork/resume、持久会话身份和工程历史入口，保持DSH/deepseek-flash生成Meta Profile、明确选择才派发。产品491458e/UI基线56b9a26；source5f2d7d78、ASAR5937a122已正式安装并普通重启，原12Bot/12消息/7空间/17项目保留。真实DSH两项目问答、Codex文件产出与恢复、实际包真实旧上下文召回分别完成；全回归core986+27组1843pass/2skip（重叠不相加）。保留一次原生包自动退出超时、首轮真实模型超时、词法判分修正与文件索引启动刷新例外，不扩大为全工厂或全供应商验收。完整证据和边界见[native-codex-continuity.md](native-codex-continuity.md)及对应机器回执。未合其他并行候选，未GitHub/云发布。


## 2026-10-23 — 团队空间 CLI 源码接入

在正式主线 ad34688e 上新增 `team` 命令入口，独立固定 `teamai-cli@0.22.0` 可选后端与 Tencent MIT 许可。OpenBot 选择性开放初始化、状态、资源列表、预览、同步、诊断与经验检索；复用上游 Git/分发实现。每个明确工作目录持有独立子进程配置 home，拒绝父目录范围回退；不自动继承个人凭据、覆盖初始化或透传任意上游命令。现有 Space ACL/Bot 安装与桌面入口未变。

专项 11/11（含原版 npm CLI + 本地 Git 仓库实际分发/更新），Node 生命周期回归 9/9，UI149/1inline 基线通过且摘要不变。托管平台身份为明确 gh 测试替身，未认证真实远程团队仓库。完整 npm test 第一次在 external-browser 关闭路径 ABORTED 中断；第二次原 core 入口 120 秒 watchdog 超时。初始 HEAD 的前置 external-executor/external-browser 两组隔离复跑 23/23，不能据此推断全套通过或失败根因。未更改原失败路径/测试，也未放宽超时。

仅源码/CLI交付，未构建安装 App、绑定现有空间、写真实 home 或远程推送。用法见 [team-cli.md](team-cli.md)，机器回执 [team-cli-verification.json](team-cli-verification.json)。证据：`/Volumes/酷狼/Benchmark/OpenBot/runs/20261023-teamai-cli`。
## Magpie 0.12.6 正式接入（2026-10-23）

公开适配仓库 Harzva/dsh-magpie-openbot 已升级0.2.1/main28e763e，CI与Node22全部30测试通过。原版DSH插件0.7.2固定随包；人通过设置→应用连接→DSH插件与Magpie操作，主BOT通过7项magpie.*设置意图操作同一个宿主、配置和事件，变更沿用审批。安装固定内置包；异步SDK加载后再核授权，状态不泄露密钥，重启保持停止。实际正式UI已安装0.7.2，普通退出完成归档，再启动PID79063确认持久化且STOPPED；未配置真实网关/订阅或改变默认BOT模型。

当前实际桌面源码为work/native-magpie-release/codex/magpie-release-20261023，产品冻结9c7c3b1、source cd9b42b9…b33bba、ASAR58d0089f…379a、UI149/1inline a60e2b4f…76af。正式/Applications兼容链接与原12Bot/12消息、7空间/17工程绑定保持；备份保留。业务DB完整schema/7表全部行相同，仅2个SQLite头计数字段变；索引严格全等检查失败保留，另核2367文件/固定2根仅扫描观测4列变化，其余身份/内容/路径/修订/绑定保持。不能称两DB字节一致。

完整npm核心986+27TAP1847pass/0fail/2既有skip；实际包Magpie20/API17/Team16/Feishu23项分别通过，模型网关与飞书SDK为受控替身，DSH插件/宿主为真实。正式完整76147项包、691依赖、签名和只读DMG一致；原release-check对canonical再验。测试中首次API/Team退出延迟、外置HFS+图标失败/慢构建、严格SQLite失败均保留，未宣称根因已全部修复。构建按记录例外使用单次内部APFS staging，永久DMG/证据仍在酷狼；Mac arm64/ad-hoc未公证。原openbot-consolidated/76e2a05的并行TeamCLI全部保留，未隐式合入。完整机器回执见magpie-upgrade-verification.json，外部E=/Volumes/酷狼/Benchmark/OpenBot/magpie-upgrade-20261023。


## SuperTerminal 历史增强 0.14.3 正式交付（2026-10-23）

命令历史/搜索/显式重跑和每BOT默认设置已合原生主线并安装正式OpenBot。构建冻结7b8ef976，source bd1bf9af、ASAR cf4f9eb4；后续仅交付文档。实际包终端36/原生36/团队16和MCP18；DSH/Pi/legacy37次真实模型以900运行文件与699完整依赖字节不变桥接，不称最终包重复请求。源码分次988核心/2538TAP/3skip，原失败保留，不称单次npm全绿。包44图引用/42唯一SHA及正式4图有界Luna复核。

正常安装、普通启动39124、重启42890和最终再打开45675验收完成。无强退；12BOT/12消息及保护资料保留，数据库七表全部行相同、索引只有已裁决扫描元数据变化。真实profile插件未安装/未自动启用；完整备份和永久DMG保留。详见[历史增强用法与边界](superterminal-history.md)和[机器回执](superterminal-history-verification.json)。办公室、多Codex、SSO等独立WIP未覆盖，不称完整第三方插件市场。

## 2026-10-23 — 飞书电话提醒源码候选

基于正式ad34688独立native-feishu-phone，复用官方SDK与DeliveryStore，增加本机个人Bot电话提醒工具、绑定/名单/配置修订校验、持久去重和独立CLI。原renderer不变，未知结果不补拨，不将API受理当作接听。真实home未配置飞书，未实拨、未构建安装，MAGPIE安装窗口保持。详情及待验边界见[feishu-phone.md](feishu-phone.md)。
