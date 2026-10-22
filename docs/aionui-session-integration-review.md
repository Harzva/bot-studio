# AionUi 的 Codex／Claude 会话接入核对

核对日期：2026-10-21。目的：为 OpenBot 既有项目和会话接入提供实现依据。本文是上游源码研究，不把上游代码或测试当作 OpenBot 已实现的能力，也没有运行 AionUi 或真实 Claude 会话。

## 固定版本与结论

本次读取 AionUi `main` 的提交 `886dcbdeabeee77867daf47ed99548140f05b378`。根 package.json 标记版本2.2.2、打包后端固定 `aioncoreVersion=v0.2.2`；该标签对应 AionCore 提交 `47e66d0d151123e973b3fd1e77afcb5671b3f8c5`。默认分支的代码搜索结果另指向 AionCore `503a87199eb978790ca77675b39c84b241535bf3`，本次具体调用链以已固定的打包依赖为准，避免把最新版后端当成实际随包版本。

[AionUi版本与后端固定](https://github.com/iOfficeAI/AionUi/blob/886dcbdeabeee77867daf47ed99548140f05b378/package.json)；[后端版本解析规则](https://github.com/iOfficeAI/AionUi/blob/886dcbdeabeee77867daf47ed99548140f05b378/scripts/resolveAioncoreVersion.js)。

核心结论：找到的是原生 CLI 执行、原生会话恢复和 AionUi 自有聊天记录持久化三层。没有找到把用户此前在 Codex／Claude Code 中创建的全部项目与历史会话自动导入侧栏的完整实现。这个否定结论限定为本次检查的固定源码、路由和检索范围；不以“搜索无结果”证明所有分支都没有该能力。

## Codex 接入链

Rust 后端 `CodexConnection` 启动 `codex app-server`，通过标准输入输出交换 JSON-RPC。新会话走初始化与 `thread/start`；恢复已绑定会话走 `thread/resume`；由返回值及 `thread/started` 保存真实 thread ID。之后的发送、取消、模型及权限操作由协议适配层处理。

AionUi 的逻辑 conversation ID 与 Codex 原生 thread ID 分开。运行恢复基于已保存的原生身份；这可以继续 AionUi 已经接管的会话，但不是扫描全部 Codex 工程／历史库的功能。不能仅因为代码中出现 resume，就认定已完成历史导入。

[Codex连接与握手](https://github.com/iOfficeAI/AionCore/blob/47e66d0d151123e973b3fd1e77afcb5671b3f8c5/crates/aionui-session/src/backend/codex_conn.rs#L112)；[Fresh／Resume／Fork选择](https://github.com/iOfficeAI/AionCore/blob/47e66d0d151123e973b3fd1e77afcb5671b3f8c5/crates/aionui-session/src/backend/codex_conn.rs#L222)。

## Claude Code 接入链

Claude 走常驻 headless CLI：启用 print、stream-json 输入和输出、部分消息事件，并通过 stdin 发送每轮内容，stdout 读取 NDJSON。新会话传原生 UUID，继续已有会话使用 `--resume`；fork 是另一明确路径。宿主还承接工具权限的双向控制消息。

恢复时必须保持相同工作目录，因为 Claude 原生会话查找与 cwd 有关；逻辑 conversation ID 不能直接当成 Claude 原生 UUID。适配器从原生初始化事件取得并保存绑定身份。此处读取的是运行中的协议事件，不是一个遍历 `~/.claude/projects`、批量读取旧 JSONL 的历史浏览器。

[Claude启动参数和工作目录](https://github.com/iOfficeAI/AionCore/blob/47e66d0d151123e973b3fd1e77afcb5671b3f8c5/crates/aionui-session/src/adapter/claude.rs#L1058)；[Claude双身份与恢复映射](https://github.com/iOfficeAI/AionCore/blob/47e66d0d151123e973b3fd1e77afcb5671b3f8c5/crates/aionui-session/src/backend/claude_conn.rs#L43)。

## AionUi 聊天历史来自哪里

执行事件转换为 AionUi 统一消息，再写入它自己的 SQLite `conversations`／`messages` 等表。UI 的会话列表、消息分页和搜索通过 AionCore 的 HTTP API 访问这些记录。会话恢复还保存原生 session 绑定及配置；生产适配链同时使用 `acp_session` 持久层，不能仅照搬旧注释里“单列保存”的简化描述。

因此，AionUi 的聊天列表显示了很多 Codex／Claude 会话，并不能单凭这一现象证明它自动导入了使用 AionUi 之前的 CLI 历史。

[消息事件持久化](https://github.com/iOfficeAI/AionCore/blob/47e66d0d151123e973b3fd1e77afcb5671b3f8c5/crates/aionui-conversation/src/stream_persistence.rs)；[自有会话与消息SQL查询](https://github.com/iOfficeAI/AionCore/blob/47e66d0d151123e973b3fd1e77afcb5671b3f8c5/crates/aionui-db/src/repository/sqlite_conversation.rs#L769)；[会话／消息／搜索路由](https://github.com/iOfficeAI/AionCore/blob/47e66d0d151123e973b3fd1e77afcb5671b3f8c5/crates/aionui-conversation/src/routes.rs#L119)；[已有原生身份决定Resume](https://github.com/iOfficeAI/AionCore/blob/47e66d0d151123e973b3fd1e77afcb5671b3f8c5/crates/aionui-ai-agent/src/session_agent.rs#L1612)。

上游请求“浏览和搜索已有 Claude Code 本地历史”的 issue #717 在本次查询时仍为 open；其中提出读取 history.jsonl 与 projects 下的会话 JSONL。这是需求报告及数据线索，不是已经完成该功能的证据。它与上面的源码观察相符，但不能单独作为全部功能现状的证明。

[历史浏览需求 #717](https://github.com/iOfficeAI/AionUi/issues/717)。

## 对 OpenBot 的实施决定

1. 保留两个明确的接口：HistoryProvider 负责发现／读取已有项目、会话及消息；ExecutorSession 负责启动、发送、取消及受支持的原生恢复。打开历史不调用恢复或执行。
2. 用户后续明确旧历史不必自动显示，调整为主动“接入 Codex 历史”按钮；未启用不读取，启用后沿已有只读适配实现。原项目身份需要桌面项目元数据及明确分配记录，不能把 CLI cwd 直接当成工程归属。新版本 paginated 正文位于独立历史库，不能只扫描旧 rollout 文件后声称全部导入。日常原生执行和会话恢复不依赖全量历史导入。
3. 借鉴 AionUi 对逻辑会话与原生 session 的分离、事件归一化和能力控制；不照搬凭据处理、失效会话自动 Fresh 或自动重发策略。OpenBot 的已有“未知结果不自动重发”交付契约保持。
4. Claude 既有会话浏览如果后续纳入实施，使用独立历史适配器，先验证当前安装版本的项目目录／索引／JSONL、父子消息和续接语义，再提供个人空间只读投影。当前用户要求研究接法，本轮未因此自动扩展成 Claude 全量导入和恢复实现。

Codex 历史接入的实际状态与最终验收仍以 unified-workspace-verification.json 的 CH01–CH08 为准。本研究不替代真实安装包验证。

后续产品决策已确认人机共管：同一任务既可由 BOT 派发，也长期保留 Human 直接派发，使用独立 Human 头像及接管记录；复用任务入口和执行服务，不建立第二套聊天中心。详见 [人机共管决策](bot-and-direct-execution-decision.md)。当前直接执行和新的原生恢复适配均不因上游研究而自动变成已交付能力。

## 2026-10-22 接续实施补充

再次核对以上固定AionUi/AionCore版本，Codex确实使用App Server及独立的逻辑/原生会话身份。OpenBot已在独立候选接入thread/start、fork、resume和turn执行，并用真实旧会话完成文件生成及重连后更新。具体范围和实际App验收见[native-codex-continuity.md](native-codex-continuity.md)；本文前述“未实现”是当时研究状态，正式安装状态仍以OPENBOT-CURRENT为准。未运行AionUi UI，不据此评价它的实际视觉和全部历史导入体验。
