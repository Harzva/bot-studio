# 工程文件导航与任务会话

本增量基于正式安装源 `853ccbc`，复用统一工作空间、目录授权、文件索引、执行器目录与会话执行链。正式安装与候选验收分别记录，不能按相同版本号推断包内容。

## 工程与文件

工程条目右键或更多菜单提供“在文件视角中打开”“固定到文件视角／取消固定”。固定只保存当前空间的导航偏好；取消固定不删除工程、目录、文件或关系。已授权的同一物理目录复用 RootBinding，不复制文件。缺少目录时优先复用已明确关联 Bot 的本机目录，仍无来源才使用系统目录选择框。远端 Bot 和其他空间的个人目录不被借用。

Bot 的“工程与文件”入口打开该 Bot 的关联详情。隐藏工程／文件侧栏入口后，关联仍可在中央区域打开；隐藏设置不会被自动重新打开。可见的文件侧栏将固定工程的根目录置前，并按目录身份去重。

## 工程任务会话

“新建任务会话”保存明确的工程、可选工作目录和独立执行绑定。默认项为 DSH；已配置 API 连接以连接名和模型展示，本机智能体沿用统一检测目录。多个目录时要求选择。新会话不要求先创建常驻 Bot，不向原 Bot 列表加入永久 Bot；内部执行身份仅用于会话及运行记录。

执行绑定不包含 API Key。新会话创建时确定具体模型、连接来源、执行器和协议；之后更改全局默认或连接默认模型，不会静默切换旧会话。连接被撤除或原地址改变时拒绝新运行，旧消息保留。原 Bot 会话保持原有执行路径。Thread 不强制创建 WorkTask；任务单关联仍为可选。

原有停止、审批、当前空间验证、执行目录身份验证、运行 outbox 和未知结果恢复保持。文件夹关联不增加 Bot 的工具权限，也不代表执行器已读取或修改其中的文件。API 与本机智能体的具体工具能力沿用各自现有执行路径。

## 验证入口

- `node --test test/unified-project-navigation.test.js test/unified-thread-profiles.test.js test/unified-thread-execution.test.js`
- `npm run test:unified-workspace`
- `npm run test:project-navigation-ui -- --source`：全新隔离资料与自有回环 API／ACP 夹具，执行真实入口点击。
- 实际包使用 `OPENBOT_PROJECT_E2E_APP` 与 `OPENBOT_PROJECT_E2E_IDENTITY` 固定候选身份；源码、UI、ASAR 和发布闭包必须一致。

验收证据存放本工作区 `research/project-navigation-20261022`；内部磁盘满时使用本任务独占的 `/Volumes/OpenBotProjectNav1022/evidence` 与 APFS 运行资料目录。真实模型供应商和账户能力不由回环／协议夹具推断。
