# 异构智能体接入：参考与边界

核查日期：2026-10-21。本页记录协议与设计依据，不代表所有上游能力已经接入或完成真实账号验收。用户指定的 CodeHost 指 [BytePioneer-AI/codex-host](https://github.com/BytePioneer-AI/codex-host)；WorkBuddy 按腾讯产品核查，与 CodeBuddy 分别标识。

本轮优先准入 Qwen、CodeBuddy 的公开 stdio ACP；是否可运行仍须检查指定安装和握手。WorkBuddy 保持 `unsupported`：尚未独立验证其产品安装、认证及加密兼容边界，不实现私有 bootstrap，不因独立 CodeBuddy 可用就显示 WorkBuddy 可用。

## 固定参考

| 来源 | 本次核查版本 | 使用范围 |
| --- | --- | --- |
| CodexHost | `a8adb78b519a81795fc05b787811f20a9738d7f0`；匿名远端 HEAD/main 与本机研究副本一致 | Adapter、Session、目录、生命周期设计；LGPL-3.0，仅研究，不复制实现或引入依赖 |
| AionUi | `c140550d04e44f3d6f8a9830b40ae56e4689a977` | 桌面执行引擎类型与 ACP 扩展示例；Apache-2.0，仍采用独立实现 |
| Qwen Code | `4b136b527f96d9432fe6944f47ec42e663fdf09f`；匿名远端 HEAD/main | 官方 ACP 启动参数 |
| 腾讯开放文档 | 2026-10-21 在线核查 | CodeBuddy ACP、WorkBuddy OpenAPI 与扩展的公共/私有边界 |

旧[工作空间参考](agent-workspace-references.md)固定 AionUi `886dcbde…`、AionCore `503a8719…`。旧源码观察与本次桌面版本分别记录，不能据旧后端实现推断当前版本已经实测成功。

## CodexHost：共用宿主契约，保留原生执行器

CodexHost 按执行器选择原生接口，例如 Pi RPC、Claude Agent SDK；其他执行器可使用 ACP。OpenBot 借鉴这种分层，保留自己的 UI 和执行主线，不注入 Codex Desktop、替换官方 app-server、复制登录态或照搬全自动权限映射。[上游结构说明](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/README.md)

Adapter 负责安装检查、目录与会话创建；Session 负责事件、执行、取消、交互响应与关闭。模型、思考选项、原生权限模式和可恢复身份各有归属。缺失账号额度时显示未知，不能把回合 token 或成本估算当作订阅剩余额度。[Adapter/Session 契约](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/harness-adapter/src/text-session.ts)

其插件目录先读取并校验数据型 Manifest，再由显式启用配置决定是否加载工厂；注册表属于一个 Host 连接，拒绝重复身份，并负责关闭 Adapter。目录展示、安装发现、实际能力与执行不是同一个状态。[发现](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/harness-plugin-files/src/discovery.ts)、[注册与清理](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/host-runtime/src/harness-plugin-registry.ts)

这不等于已经具备任意第三方 Harness 的安全安装市场。上游也将独立发布、升级、依赖安装和部分远程行为列为未完成；其启用插件是可信宿主代码，并非沙箱。本项目先使用自有、可审阅的适配器目录，不从市场条目自动下载代码到主进程执行。[上游明确范围](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/docs/architecture/harness-plugin-runtime.md)

## AionUi：配置与运行引擎分开

本次版本的 `DetectedAgent` 将执行引擎与引用它的 assistant 配置分开，区分本机 ACP、远程等通信方式。其 CodeBuddy 扩展示例声明 `connectionType: cli`、命令 `codebuddy`、参数 `--acp`；这是示例配置，既不是 WorkBuddy 桌面 HTTP Gateway，也不能证明目标版本已登录、可流式运行或有可用额度。示例中的流式标记不能当作整个 CodeBuddy 协议的能力上限。[类型](https://github.com/iOfficeAI/AionUi/blob/c140550d04e44f3d6f8a9830b40ae56e4689a977/packages/desktop/src/common/types/agent/detectedAgent.ts)、[扩展示例](https://github.com/iOfficeAI/AionUi/blob/c140550d04e44f3d6f8a9830b40ae56e4689a977/examples/acp-adapter-extension/aion-extension.json)

## 已核公开启动参数

| 执行器身份 | 启动方式 | 准入条件 |
| --- | --- | --- |
| Qwen Code | `qwen --acp` | 官方当前稳定参数；旧 `--experimental-acp` 已标弃用。不得把现有一次性 `-p` 输出当 ACP 流。 |
| CodeBuddy Code | `codebuddy --acp` | 选择并绑定用户指定的独立安装，协议握手后才使用其声明的能力。 |
| WorkBuddy | 本轮不启动 | 独立身份，不能使用 PATH 中的 CodeBuddy 冒名替代。 |

依据：[Qwen 固定版本配置文档](https://github.com/QwenLM/qwen-code/blob/4b136b527f96d9432fe6944f47ec42e663fdf09f/docs/users/configuration/settings.md)、[腾讯官方 ACP 文档](https://www.workbuddy.ai/docs/zh/cli/acp)。后者页面正文属于 CodeBuddy Code；网站域名本身不能证明它就是 WorkBuddy 桌面入口。

## WorkBuddy 的三条路线分别建模

| 路线 | 认证、会话与传输 | 本轮决定 |
| --- | --- | --- |
| 独立 CodeBuddy CLI | 自己的原生登录与配置；stdio ACP，会话由该 CLI 管理 | 可作为 `codebuddy` 接入；不改名为 WorkBuddy |
| WorkBuddy App 内置 CLI | CLI 文件名也可能叫 codebuddy，但必须与同一 WorkBuddy 安装的运行时、产品身份和配置目录配对；stdio ACP | `workbuddy` 暂不支持；需要产品专项验证 |
| WorkBuddy 官方 OpenAPI | 第三方应用 OAuth，另有本地助理调用和云任务 ACP 通道 | 独立连接器/远程执行适配；不伪装成本地 stdio CLI |

CodexHost 已实现独立 WorkBuddy Profile，并拒绝回退到另一产品的安装。其新版 App 兼容层还涉及加密初始化、产品快照和原生历史格式，这些不是稳定 ACP 契约；不能直接移植来复用桌面登录。本项目不实现这一私有兼容层，也不激活 Desktop owner runtime、构造 admission/grant 或接管桌面现有任务。[WorkBuddy 适配器](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/packages/adapters/workbuddy/src/workbuddy-adapter.ts)、[接口选择与限制](https://github.com/BytePioneer-AI/codex-host/blob/a8adb78b519a81795fc05b787811f20a9738d7f0/docs/harnesses/workbuddy/workbuddy-harness-integration.md)

腾讯明确区分第三方标准 ACP 与私有运行时准入：标准进程登录路径不要求第三方构造身份 `_meta`。若公共入口要求私有身份材料，应报告不兼容，不通过模拟官方桌面身份修复。[腾讯扩展边界](https://cloud.tencent.com/document/product/1831/137025)

WorkBuddy OpenAPI 要求注册第三方应用并完成用户授权；文档的 token 交换要求应用 secret，不应嵌入桌面分发包。云任务返回独立 ACP 凭据，GET SSE 接收消息、POST JSON-RPC 发送请求，并关联连接 ID；最终 prompt response 才是本轮终态。该文档没有明确给出取消请求的方法，需另行确认，不能把断开 SSE 当作远端任务停止。[官方 OpenAPI](https://open.workbuddy.cn/docs/openapi)

## 接入与验收顺序

1. **先描述，再执行。** 为每个安装保存来源、版本、协议与检查时间。未安装、握手失败、认证未知、额度未知、暂不支持分别呈现；不因探测失败自动换安装、换模型或重放任务。
2. **复用原宿主边界。** Bot 身份、工作目录、绑定、模型选择和取消信号由宿主固定。ACP 请求使用结构化参数，模型文本不进入 shell 参数；协议限制消息大小、超时和并发，关闭后清理自有进程。
3. **按握手投影能力。** 流式消息、工具状态、问题、模型目录、会话恢复和 MCP 支持逐项确认。只实现一轮时不宣称跨重启原生恢复；缺失配置确认不能显示模型切换成功。
4. **权限逐层保留。** 原生执行器工具与 OpenBot 注入的浏览器工具分别授权；不自动启用 yolo/fullAccess。原生权限请求须绑定当前会话、调用和用户决定。已有浏览器 MCP 仍受逐轮选择、审批、预算、撤权、接管与终结回执约束；不写全局 MCP 配置。
5. **分开远程能力。** WorkBuddy 云会话不能直接执行本机临时 proxy 或访问本机 Unix socket；远端工具与凭据需要独立部署及授权。本轮不为这条云路线透传本机电脑权限。

最小验收使用自有协议子进程和隔离目录：检查握手/能力缺失、流式与终态身份、两轮不串会话、审批接受/拒绝/过期、等待中的停止、迟到事件与重复 ID、绑定或权限变化、取消后清理和普通聊天无浏览器 MCP。模型、账号额度与恢复能力必须有各自证据；真实目标版本登录与调用另行验收，不把夹具结果称为真实 provider 通过。

WorkBuddy 云路线另需验证 OAuth state/回调/令牌隔离、SSE 与 POST 连接关联、401 后刷新凭据、服务端交互响应、取消确认以及创建任务后断线的去重。创建任务本身可能开始执行，不得因响应丢失重复创建或重复发送初始指令。

## 工作连接器与 Harness 的区别

Harness 拥有模型循环、原生会话、工具与取消语义；GitHub、日历、网盘等连接器向当前 Bot 提供获授权的数据或动作。WorkBuddy 的 Skill、专家、Buddy 应用与连接器生态也不等于可替换的本机执行器。二者可以组合，但目录卡片、MCP 服务或开放平台入驻不是 Harness 登录成功的证明。[腾讯开放平台](https://open.workbuddy.cn/)

本轮不复制 CodexHost/AionUi 代码、图标或凭据处理，不引入它们的运行时依赖。采用公开协议与独立测试实现，参考能力与本项目已验收能力始终分开记录。
