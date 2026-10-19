# 智能体工作空间：开源参考

核查日期：2026-10-20（Asia/Shanghai）。本页依据官方仓库指定提交的源码检查，记录设计参考，不代表已接入这些项目的全部能力。

| 项目 | 核查提交 | 许可证 | 本模块使用方式 |
| --- | --- | --- | --- |
| CodexHost | `a8adb78b519a81795fc05b787811f20a9738d7f0` | [LGPL-3.0](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/LICENSE) | 仅参考设计，不纳入依赖、不复制实现 |
| AionUi | `886dcbdeabeee77867daf47ed99548140f05b378` | [Apache-2.0](https://github.com/iOfficeAI/AionUi/blob/886dcbdeabeee77867daf47ed99548140f05b378/LICENSE) | 参考引擎目录、助手与运行配置分层 |
| AionCore（AionUi 后端） | `503a87199eb978790ca77675b39c84b241535bf3` | [Apache-2.0](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/LICENSE) | 参考探测、进程与会话边界 |

本模块未复制上述第三方项目代码。CodexHost 的 LGPL 代码未作为源码或运行时依赖引入；以下链接用于说明独立实现的设计来源。

## 参考的分层

- **本地安装与 Bot 分开。** AionUi 的 `DetectedAgent` 表示执行引擎，assistant 是引用引擎的配置层。我们采用工作空间、Bot 绑定、本地安装和原生会话分层；Bot 身份、记忆与权限仍由 OpenBot 拥有。[引擎类型](https://github.com/iOfficeAI/AionUi/blob/886dcbdeabeee77867daf47ed99548140f05b378/packages/desktop/src/common/types/agent/detectedAgent.ts)、[管理目录](https://github.com/iOfficeAI/AionUi/blob/886dcbdeabeee77867daf47ed99548140f05b378/packages/desktop/src/renderer/utils/model/agentTypes.ts)
- **探测、目录、执行与额度分开。** CodexHost 的 adapter 提供 `inspect/open/close`，另有可选账号额度接口。缺失某项遥测不应使其他功能失效。[适配器接口](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/harness-adapter/src/text-session.ts)
- **绑定明确的安装。** CodexHost 支持显式命令、PATH 和常见安装目录；显式配置失败不静默换到另一安装。AionCore 统一保存解析结果、最近检查状态和握手快照。[命令发现](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/harness-discovery/src/resolve.ts)、[AionCore 目录探测](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-ai-agent/src/registry.rs#L1564)、[目录实体](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-db/src/models/agent_metadata.rs)
- **安装存在不等于可用。** AionCore 的版本探测区分命令缺失、失败和超时；PATH 命中不能证明已登录或仍有额度。[版本探测](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-ai-agent/src/cli_probe.rs)
- **会话与进程有各自生命周期。** AionCore 用结构化 command/args 启动进程，ACP SDK 拥有 stdio；会话记录另外保存原生 session ID、配置和状态。[启动实现](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-ai-agent/src/capability/cli_process/spawn_sdk.rs)、[会话实体](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-db/src/models/acp_session.rs)

## 模型与思考强度

以原生返回的目录和配置为准，保留来源，并按模型声明可用思考选项，不把某智能体的选项套给全部智能体。

- CodexHost 的 Codex 原生模型目录使用 `model/list`。[调用位置](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/host-runtime/src/app-server-host.ts#L2389)
- Grok 适配器从 ACP `availableModels` 和 `_meta.reasoningEfforts` 读取模型及思考选项。[解析实现](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/adapters/grok/src/grok-models.ts)
- CodexHost 的统一目录有每模型 `supportedThinkingOptionIds`。Claude 模型来源包括 SDK 初始化目录和用户 picker 配置，但其思考选项由适配器声明，不能称为全部动态探测。[统一契约](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/shared-contracts/src/harness-models.ts)、[Claude 目录](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/adapters/claude-code/src/model-catalog.ts)、[Claude 思考选项](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/adapters/claude-code/src/thinking-options.ts)
- AionUi 从 ACP `config_options` 派生模型、模式与 `thought_level/reasoning_effort`，模型切换通过运行时配置接口完成。[目录归一化](https://github.com/iOfficeAI/AionUi/blob/886dcbdeabeee77867daf47ed99548140f05b378/packages/desktop/src/renderer/utils/model/agentRuntimeCatalog.ts)、[模型选择](https://github.com/iOfficeAI/AionUi/blob/886dcbdeabeee77867daf47ed99548140f05b378/packages/desktop/src/renderer/hooks/agent/useAcpModelInfo.ts)

## 额度规则

1. **账号额度、预付余额、会话消耗和成本估算分别记录。** 无法取得账号额度时显示未知或不支持；不能从本地 token 使用量推算订阅剩余额度。[CodexHost 账号契约](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/shared-contracts/src/harness-accounts.ts)
2. **读取额度不能启动模型任务。** CodexHost 的 `inspectAccount/refreshCredits` 明确要求只读、限时、释放探测资源；不得返回旧身份缓存或 session spend。[接口约束](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/harness-adapter/src/text-session.ts#L637)
3. **保留周期、重置时间与作用域。** Codex 原生额度使用 `account/rateLimits/read`，通用账户桶与模型专属桶不能混为一个剩余比例；Claude 仅投影 SDK 实际提供的原生 `rate_limits` 窗口，无数据返回 `null`。[Codex 读取](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/host-runtime/src/app-server-host.ts#L3396)、[Codex 投影](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/protocol-core/src/codex-native-usage.ts)、[Claude 投影](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/adapters/claude-code/src/account-usage.ts)
4. **AionCore 的 `_meta.quota.token_count` 不是订阅额度。** 其源码将该字段用于回合 token 与上下文占用，不能据字段名把它显示为账号剩余额度。[原始说明与处理](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-ai-agent/src/manager/acp/agent_session_flow.rs#L644)
5. **同一来源不重复计量。** 多个 Bot 若使用同一原生账户，其账号额度应引用同一来源；不能按 Bot 数累加。快照须带观察时间和来源，未知、过期和耗尽应分别呈现。

## 不采用的机制

不引入 CodexHost 的 Codex Desktop 注入、私有 UI 版本适配或凭据复制；不照搬全自动/yolo 权限映射。OpenBot 保留自己的权限、审批、身份和持久状态。上述仓库支持的智能体数量、界面及远程功能不构成本模块已实现或已验收的承诺。
