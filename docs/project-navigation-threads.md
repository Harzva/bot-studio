# 工程文件导航与任务会话

本增量基于正式安装源 `853ccbc`，并已合流原生主线 `d1ae653` 的请求 ID 复制、窄侧栏与设置返回，以及 `fdd1891` 的测试补充。复用统一工作空间、目录授权、文件索引、执行器目录与会话执行链。正式安装与候选验收分别记录，不能按相同版本号推断包内容。

## 工程与文件

工程条目右键或更多菜单提供“在文件视角中打开”“固定到文件视角／取消固定”。固定只保存当前空间的导航偏好；取消固定不删除工程、目录、文件或关系。已授权的同一物理目录复用 RootBinding，不复制文件。缺少目录时优先复用已明确关联 Bot 的本机目录，仍无来源才使用系统目录选择框。远端 Bot 和其他空间的个人目录不被借用。

Bot 的“工程与文件”入口打开该 Bot 的关联详情。隐藏工程／文件侧栏入口后，关联仍可在中央区域打开；隐藏设置不会被自动重新打开。可见的文件侧栏将固定工程的根目录置前，并按目录身份去重。

窄头像栏也保留该入口：头像与更多按钮各自可点击，关系菜单显示在侧栏右侧；Escape 关闭后焦点返回菜单按钮。

## 工程任务会话

“新建任务会话”保存明确的工程、可选工作目录和独立执行绑定。默认项为 DSH；已配置 API 连接以连接名和模型展示，本机智能体沿用统一检测目录。多个目录时要求选择。新会话不要求先创建常驻 Bot，不向原 Bot 列表加入永久 Bot；内部执行身份仅用于会话及运行记录。

执行绑定不包含 API Key。新会话创建时确定具体模型、连接来源、执行器和协议；之后更改全局默认或连接默认模型，不会静默切换旧会话。连接被撤除或原地址改变时拒绝新运行，旧消息保留。原 Bot 会话保持原有执行路径。Thread 不强制创建 WorkTask；任务单关联仍为可选。

没有关联任务单的会话直接显示在所属工程的“会话”组。正常重开后可从该组继续原会话，目录、执行选择和消息保持。

原有停止、审批、当前空间验证、执行目录身份验证、运行 outbox 和未知结果恢复保持。文件夹关联不增加 Bot 的工具权限，也不代表执行器已读取或修改其中的文件。API 与本机智能体的具体工具能力沿用各自现有执行路径。

## 验证入口

- `node --test test/unified-project-navigation.test.js test/unified-thread-profiles.test.js test/unified-thread-execution.test.js`
- `npm run test:unified-workspace`
- `npm run test:project-navigation-ui -- --source`：全新隔离资料与自有回环 API／ACP 夹具，执行真实入口点击。
- 实际包使用 `OPENBOT_PROJECT_E2E_APP` 与 `OPENBOT_PROJECT_E2E_IDENTITY` 固定候选身份；源码、UI、ASAR 和发布闭包必须一致。

验收证据存放本工作区 `research/project-navigation-20261022`；内部磁盘满时使用本任务独占的 `/Volumes/OpenBotProjectNav1022/evidence` 与 APFS 运行资料目录。真实模型供应商和账户能力不由回环／协议夹具推断。

交付状态及源码、UI、ASAR、安装镜像的精确身份以同目录 `project-navigation-threads-verification.json` 为准。候选验收通过不能代替 canonical App 的安装与真实资料保留回执。

## 正式安装验收（2026-10-22）

本增量已合入本地原生主线，并安装到 `/Users/mac/Applications/OpenBot.app` 0.12.4。普通启动为唯一主进程 PID75960/parent1，无测试或调试参数；兼容入口仍为 `/Applications/OpenBot.app`。正式窗口经原生 CXLuna 只读复核，7个原 BOT、头像和菜单显示正常，无阻断项。为保留真实资料，未在正式 home 创建测试工程或会话；新增功能的交互覆盖来自同一精确身份的实际安装包隔离验收。

完整 npm 核心986通过，25个TAP组1687通过/0失败/2个既有跳过；基线与语言74通过。实际包两组18检查、6项工程会话归属断言、4次正常退出与完整归档通过，候选18张截图已独立复核。所有计数按验收组列出，不相加为唯一测试总数。

原7个BOT、12条消息、旧业务字段与记忆、config/supervision、legacy home保留；2库10表130行完整结构/行摘要及主库字节一致。首次启动验证比异步WAL初始化早，证据保留；待4次内容采样一致后，重新生成只读证明并通过未放宽的严格验证。启动缓存等正常变化单独记录，没有业务迁移例外。

完整旧App、回滚原件与两份资料备份在 `/Users/mac/Library/Application Support/OpenBot Backups/20261022104013764-project-navigation-8ad5429f`。验收回执与截图在工作区 `research/project-navigation-20261022/local-install`。本轮未发布 GitHub 或云端；Mac arm64仍为ad-hoc签名。
