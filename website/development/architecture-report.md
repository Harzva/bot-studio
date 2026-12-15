---
title: BotStudio 架构与协议
description: BotStudio 的宿主与运行时架构、实际集成的开源项目，以及对外发表的规范和工具。
---

<script setup>
import ArchitectureExplorer from '../.vitepress/theme/ArchitectureExplorer.vue'
</script>

# BotStudio 架构与协议

BotStudio 为常驻 Bot 管理身份、记忆、权限和任务。每个 Bot 绑定自己的执行器和工作空间，宿主负责受理、审批、停止和记录结果。模型、执行器、消息渠道与发布目标沿各自的接口接入。

本文覆盖 OpenBot 试点，以及后续已安装验收的 BotStudio 1.0.33 桌面能力。仓库源码、桌面安装版和网站分别发布，功能可用性以相应版本为准。 [支持范围](../guide/status.md)

## 架构交互总览

下图从现有文档抽取宿主、Bot、执行器与任务回执的逻辑关系。选择路径并逐步回放，或点击任意节点打开右侧 Inspector，查看职责、接口、边界和内容依据。图中场景均为逻辑演练，不执行真实任务。

<ArchitectureExplorer diagram="runtime" />

## Bot Studio Meta-Harness 研究报告

2026 年 12 月 4 日修订稿补充了由 API / MCP 接入的跨 Agent 调用，以及 ClassBot 与工作空间 Instance Bot 的版本和状态边界。图 10 展示了双循环，从实例试用、证据核验和审批，到可选类版本发布和其他工作空间显式采用。

报告保留了 1.0.33 的历史实测。公开版 1.0.36 的 35 项机制测试覆盖实例隔离、可选发布和显式采用。跨工作空间泛化与任务质量提升需要单独验证。

[阅读 Bot Studio 论文（PDF）](/research/bot-studio-meta-harness.pdf) · [MetaRSI / RSI² 相关论文](https://arxiv.org/abs/2609.06396v2)

<ArchitectureExplorer diagram="evolution" />

## 运行架构

```text
桌面对话、任务与审批界面
  └─ Electron IPC → 桌面宿主 → 当前 Bot 的权限、绑定与任务记录
       ├─ API Bot → DSH/Cordis 或 Pi → 模型网关与获批工具
       ├─ 本机智能体 → Codex App Server、ACP 或 CLI → 原生会话
       ├─ 外部 AG-UI 执行器 → HTTP/SSE → 远端文本回复
       └─ 自建 Node → 独立任务、模型配置与浏览器工作屏幕

外部客户端、飞书、微信、Telegram
  └─ 各自的接入适配器 → 授权入口及目标 Bot → 任务与回执
```

- **宿主持有业务状态。** 每个 Bot 的身份、运行绑定、授权与任务结果由宿主维护。桌面 BotService 的部分执行入口已用 Cordis 装配，独立入口逐步收敛。自动化工具遵循执行范围和审批，取消、故障与结果未知分别记账。 [身份、执行与连接](../concepts/architecture.md)
- **执行器持有各自的运行会话。** API Bot 默认使用 DSH，Pi 是可选内核。DSH 的插件、能力与工作目录按 Bot 装配。已绑定的本机智能体沿原生接口运行，1.0.33 新建 Codex Bot 默认走 App Server。模型连接独立配置。 [Harness 适配](../guide/harness.md) · [模型接入](../guide/models.md)
- **Node 负责远端执行。** 桌面用显式授权连接自建 Node，读取任务与浏览器画面并接管。Node 保管自己的模型配置、浏览器资料、任务和审计。Bot 的记忆、附件与凭据迁移需要独立流程。 [Node API](../reference/node-api.md) · [运行与数据](../guide/runtime-and-data.md)
- **记忆由宿主授权。** 默认使用原生记录，按 Bot、组织和空间限制读取。切换执行器时可继续使用当前获准的记忆，运行账号和私有会话留在各执行器的资料目录。 [Bot 协作与通信边界](../concepts/bot-communication.md)

## 任务复盘与按需咨询

桌面 1.0.37 将任务复盘接到各本机宿主确认的终态。任务、运行与输出摘要构成来源证据。任务级去重独立于尝试次数、验收次数和 Bot 数。规则记录首次、最近、不同任务总数与近 30 天频次。负责人确认与独立验收使用不同回执。设备和远端仍按各自已验证的终态范围处理。

`rsi_consult` 由本机登记的文字任务或 Unified Workspace API 任务显式调用。实际身份取自执行宿主，当前 Bot 需已启用工具。咨询前后核对同空间 RsiBot 与证据的有效性。专家只收到疑问和授权摘要，独立任务频率及确切缺口优先支持实验建议。同一作用域和证据版本复用原请求，证据变化可形成新回执。

咨询返回观察、普通 RSI 或一轮受控 RRSI 实验的建议。原任务照常结算，咨询不产生新的方法遇见或验收结论。类技能建议绑定最新原交付、验收标准、评审身份和当前类基线。修改沿用同一技能 ID，审批展示完整合成快照，实例明确采用并可回退。模型质量收益、递归实验和定时升级使用各自独立的验证与授权。

[设置和使用步骤](/guide/using-bot-studio#任务复盘与-rsibot) · [支持范围](/guide/status)

<ArchitectureExplorer diagram="review" />

## 采用的协议

### Bot as Anything 的五种调用形态

从 [官方博客](/blog/#bot-as-anything) 公布的五类形态出发，下面的逻辑图展示独立调用凭据、授权入口、目标 Bot 和回执之间的关系。各调用方的独立会话与授权语义保持不变；跨协议共享会话不能仅凭 Session ID 实现。

<ArchitectureExplorer diagram="invocation" />

| 协议或接口 | 在 BotStudio 中的用途 | 依据 |
| --- | --- | --- |
| MCP | 自建 Node 通过 stdio 给外部智能体提供交办、查询及取消工具。桌面发布单个 Bot 时提供 Streamable HTTP，调用者使用单独的 Bearer 凭据。 | [MCP 规范](https://modelcontextprotocol.io/specification/) · [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) |
| ACP、Codex App Server | ACP 用于部分本机智能体的 stdio JSON-RPC 会话。Codex 走自己的 App Server 或 CLI，保持原有线程、运行与审批语义。 | [ACP](https://github.com/agentclientprotocol/agent-client-protocol) · [Codex App Server](https://developers.openai.com/codex/app-server/) |
| AG-UI | 使用官方客户端通过 HTTP/SSE 连接外部文字智能体。Bot 发布端也可用 AG-UI 观察已有请求，任务提交和取消走 HTTP API 或 MCP。 | [AG-UI 仓库](https://github.com/ag-ui-protocol/ag-ui) |
| OpenAI Chat Completions 兼容接口 | 模型连接按适配器发起推理并接收流式响应。发布服务另有可选的 Chat Completions 兼容入口，按发布配置授权。 | [模型接入](../guide/models.md) · [BotEngine 技术文档](https://harzva.github.io/bot-studio/bot-engine-runtime/) |
| 飞书长连接、腾讯 iLink、Telegram Bot API | 飞书用官方 SDK 接收与回复事件。微信自研渠道适配器按 iLink 协议完成扫码和私聊文字收发。Telegram 使用独立消息渠道。 | [飞书 SDK](https://github.com/larksuite/node-sdk) · [iLink 协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md) · [Telegram Bot API](https://core.telegram.org/bots/api) |
| OAuth 2.0 Device Flow | 自建 Node 可为 GitHub 建立授权连接，持有凭据并按 Bot 分配只读动作。 | [应用授权](../guide/app-authorizations.md) |
| HTTP(S) JSON、Bearer 与游标事件轮询 | 客户端连接自己的 Node，提交任务、查询进度和接管浏览器。跨账号的 A2A Adapter 仍待开发与互通验收。 | [Node API](../reference/node-api.md) · [通信边界](../concepts/bot-communication.md) |

## 实际使用的开源项目

| 项目 | 集成方式与验证范围 | 上游 |
| --- | --- | --- |
| **DeepSeek Harness 与 Cordis** | 固定 DSH SDK 和 Cordis 依赖。OpenBot 的适配层为各 Bot 配置独立运行目录、可信插件和宿主工具授权。桌面 BotService 也使用 Cordis 的服务装配。 | [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [Cordis](https://github.com/cordiverse/cordis) |
| **Pi Agent Core 与 Pi AI** | 嵌入的可选执行内核，由宿主管理模型、任务与授权。本机 Pi CLI 是单独的原生智能体接入项。 | [Pi](https://github.com/earendil-works/pi) |
| **Electron 与 Playwright** | Electron 承载桌面 UI 和 IPC。Playwright 驱动受控 Chromium 浏览器任务，Node 为每个 Bot 隔离浏览器资料与输入队列。 | [Electron](https://github.com/electron/electron) · [Playwright](https://github.com/microsoft/playwright) |
| **MCP、AG-UI 与飞书 SDK** | 分别处理 MCP 接收与发布、远端 AG-UI 事件和飞书长连接。业务授权、目标 Bot 和任务回执由宿主处理。 | [MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk) · [AG-UI](https://github.com/ag-ui-protocol/ag-ui) · [飞书 SDK](https://github.com/larksuite/node-sdk) |
| **Magpie 与 DSH × Magpie** | Magpie 独立运行。OpenBot 通过自己的宿主适配层加载 StrayDragon 的 DSH × Magpie 0.7.2 发布包，并将同步的模型目录导入命名连接。 | [Magpie](https://github.com/yetone/magpie) · [原包来源与校验](https://github.com/Harzva/dsh-magpie-openbot/blob/main/PROVENANCE.json) |
| **OpenConnector** | 实际运行过独立的账号连接试点，验证隔离的 Zammad 适配和有限的真实 GitHub 连接。验证范围是独立试点，桌面安装版的运行路径仍由 OpenBot 自己提供。 | [OpenConnector](https://github.com/oomol-lab/open-connector) |
| **codex-host** | 桌面集成改编了其中的 WorkBuddy 凭据引导代码，并随发行保留 LGPL-3.0 许可声明。 | [codex-host](https://github.com/BytePioneer-AI/codex-host) |
| **腾讯 Hy-Memory** | 实际使用 2.0.4 SDK 的 lite/Chroma 在隔离实验中验证 DSH 到 Pi 的跨执行器记忆交接，也验证了可选索引适配。实验使用确定性模型和 embedding，桌面默认仍读取 OpenBot 原生记忆。 | [Hy-Memory](https://github.com/Tencent-Hunyuan/Hy-Memory) |

AstrBot 的引用限于 AgentApp Connector README 的展示方式。微信渠道采用独立实现的 iLink 适配器，OpenConnector 用于账号与应用连接的独立试点。

## 我们对外发布的规范和工具

| 输出 | 对外提供什么 | 发布状态 |
| --- | --- | --- |
| **AnyBot Connector** | `anybot.connector/0.1`、Alpha API、HTTP、MCP 和文本渠道绑定。统一不同 Bot 提供者的受理、查询、取消和权限契约。 | 公开 Alpha 源码，带可运行的确定性提供者和已隔离验证的 TeamBot 适配。 [连接器规范](https://github.com/Harzva/anybot-connector/blob/main/spec/0001-connector-contract.md) · [Alpha API](https://github.com/Harzva/anybot-connector/blob/main/spec/0002-alpha-api.md) · [绑定](https://github.com/Harzva/anybot-connector/blob/main/spec/0003-bindings.md) |
| **AgentApp Connector** | 用自有应用的 MCP URL 或 stdio 入口生成客户端配置，并提供按平台准备的申报模板与前置检查。覆盖 WorkBuddy、千问办公、豆包工作、ChatGPT/Codex、Cursor、Claude 和 ZCode 的 10 种配置目标。 | 源码与文档站已公开，市场材料均为 `NOT-SUBMITTED`。应用方填写自己的元数据，目标平台决定提交资格与审核。 [仓库](https://github.com/Harzva/agentapp-connector) · [文档站](https://harzva.github.io/agentapp-connector/) |
| **Awesome Bot** | Bot 目录及机器可读发现页和 Bot 卡片。格式标识为 `awesome.bot.agent-discovery/1` 和 `awesome.bot.agent/1`，目录条目可以进入 BotStudio 的模板发现流程。 | 已发布公开目录、源码与 GitHub Release。 [目录](https://harzva.github.io/awesome-bot/) · [格式说明](https://github.com/Harzva/awesome-bot/blob/main/docs/agent-integration.md) · [Release](https://github.com/Harzva/awesome-bot/releases/tag/v0.5.0) |
| **OpenBot Node 与 BotEngine Runtime** | Node 自建接口文档。BotEngine Runtime 公开描述模型、独立工具、Harness、BotEngine Runtime 四层接口，包含 `published.chat@1` 能力和 `openbot.task-receipt/1` 回执标识。 | 公开技术文档。具体能力以产品版本、授权和实际接口为准。 [Node API](../reference/node-api.md) · [BotEngine Runtime](https://harzva.github.io/bot-studio/bot-engine-runtime/) |
| **DSH × Magpie OpenBot 适配器** | 桌面宿主通过固定版插件同步 Magpie 模型目录的实现，可供集成者参照和复用。 | 公开适配器源码。 [仓库](https://github.com/Harzva/dsh-magpie-openbot) |
| **Codex Workbench Market** | DSH 工作台转为 Codex 工作台，提供独立页面、插件目录和离线分发包。目录和插件格式为 `openbot.codex-workbench-market/1` 与 `openbot.codex-workbench-plugin/1`。 | 1.1.0 已生成本地离线包，并集成到桌面安装版。独立仓库及发行包的公开发布尚未验证。 |

桌面可以发布单个已配置的本机 API Bot，通过 HTTP 或 MCP 为每个调用方设置独立权限、会话和回执。桌面的内部执行契约 `openbot.bot-service.v1` 和 `openbot.execution.v1` 服务于宿主与执行器之间的协作。配置客户端、验证接入和准备市场材料的实际步骤见接入指南。 [接入与发布](integrate-and-publish.md)

## 后续架构设计：Universal Session Bridge（拟议）

本节独立于上述已发布与已验证能力。原报告描述了获准记忆在执行器切换时的复用、原生接口运行及各自的资料目录；它并不证明不同 Agent 已能双向原生会话转换。

拟议的 Universal Session Bridge 参考 [Magpie 的 sessions 实现](https://github.com/yetone/magpie/tree/main/internal/sessions)，将有效历史读取、统一表示、目标格式验证、原生恢复与宿主执行权交接组织成可审计事务。Bot ID、原有 ClassBot / Instance Bot 边界、Vault 与发布授权保持不变；目标原生会话独立创建，源记录只读。实际支持范围必须逐个适配器验证，摘要注入或历史检索不能标为原生接力。

<ArchitectureExplorer diagram="bridge" />

异常结果必须明确阻断或进入人工核验，不自动重放历史工具、不复制账号凭据、不在结果未知时盲目重试。图示是拟议状态机，不能替代本机真实客户端恢复、权限回归与持久化测试。正式交付后再更新 [支持范围](../guide/status.md)。
