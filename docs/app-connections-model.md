# 应用连接的三种模型

“保存连接”需要先说明连接对象。本页的 AgentKey 指 `agentkey.app` 与 `chainbase-labs/Agentkey`，不是名称相近的其他项目。以下区分已核实行为、OpenBot 当前能力与后续方向。

## 本机智能体执行器绑定

OpenBot 的“智能体工作空间”发现本机 CLI，将其具体安装和登录配置上下文绑定到 Bot；任务调用原宿主上的 CLI，登录与订阅仍由原工具管理。发现安装、登录可用、任务可执行、额度可读是不同状态；多个 Bot 不会复制出额外订阅额度，未知状态不能写成已连接。迁移配置不携带有效登录或本机绑定，新机器需要重新核验。详见[智能体工作空间](agent-workspace.md)。

## 智能体客户端连接远程 MCP

AgentKey 安装页选择的是接入客户端。官方安装器探测本机配置目录和程序，安装 skill，并写入远程 MCP 地址及 AgentKey 认证；插件也可走 AgentKey OAuth。这是让客户端获得远程工具入口，没有证据表明会上传 Codex、Claude 的订阅或运行环境。[官方仓库](https://github.com/chainbase-labs/Agentkey)

安装入口与云服务应分开理解：AgentKey 云端维护外部数据与 API 集成，用户以 AgentKey 订阅和 credits 调用，无需逐家注册。公开资料未披露上游凭据采购细节，不能据此称为“共享同一个账号”。其政策列明保存账户信息、AgentKey 密钥哈希与调用元数据；正文正常中转不留存，存在短期诊断例外。[隐私政策](https://agentkey.app/privacy.html)

Composio 的“Connect my agent”同样提供目标客户端所需的 MCP URL、header 或 key；“Connect Apps”则进入应用账号认证，两者是不同流程。[官方入口说明](https://docs.composio.dev/kb/guide/dashboard-for-you-navigation)

## 第三方应用账号授权托管

Composio 默认 Cloud 模式会保存经授权的应用凭据，在支持时处理刷新，并于服务端调用供应商 API 时注入。OAuth 授权可能涉及 access token、refresh token；API key 模式使用相应密钥，不应统称为保存账号密码。客户端通常传连接标识和参数、取得结果，无需把供应商 token 放进模型上下文。[凭据托管架构](https://docs.composio.dev/docs/security/token-custody)

连接查询默认遮蔽敏感字段，不等于云端没有持有凭据；使用自己的 OAuth app 也不会自动改变 Cloud 托管边界。[连接生命周期](https://docs.composio.dev/docs/auth-configuration/connected-accounts)

OpenBot 当前应用目录有 27 项；“待接入”提供指南，打开网页版不会授予 Bot 文件或 API 权限。已有渠道按各自适配器配置，尚无通用云 OAuth 保险库。模型 API 配置与渠道 token 分别使用权限 `0600` 的 `config.json`、`secrets.json`，不能宣称现有凭据全部进入 Keychain 或加密库。

未来可以薄适配远程 MCP 或应用授权服务，明确凭据归属、授权范围、撤销与执行位置。本轮仅整理模型与界面说明，没有实现这些连接器或新增云端凭据托管。

## OpenMausBot 的可复用模式与 OpenBot 的接入决策

2026-11-11 对照 OpenMausBot `6f226f15def56c697626f2ed6dffac416510c79a` 的源码后，确认它的 Connected Apps 以 Composio 为主力通道，但产品并非只能通过 Composio 连接应用：

| 通道 | OpenMausBot 的行为 | OpenBot 应采用的位置 |
| --- | --- | --- |
| Composio Tool Router | 一个项目 Key 可连接数百个 toolkit；每个安装使用稳定的 Composio user/session，同一个应用可保存多个带标签的账号 | 作为可选第三方应用授权/动作执行适配器 |
| 自带 MCP 服务 | 支持 URL 或本地命令、API Key、OAuth/PKCE 和服务发现 | 作为独立 MCP 通道，不冒充应用 OAuth |
| 官方托管 MCP | Whop、Agentcard、AgentMail 等直接使用供应商 MCP 登录 | 按供应商适配，无需经过 Composio |
| 少量直连 connector | 例如 X 使用自有密钥或服务端中继 | 按供应商 API 单独实现，不能套用通用凭据代理 |

Composio 也不承担 OpenMausBot 的用户身份登录。它持有经用户授权的第三方 provider 凭据并执行 provider 动作；OpenBot 的 Casdoor、微信、GitHub 或 Google 登录只证明“当前是谁”。两者不得合并成一项授权。

OpenMausBot 的托管 Composio broker 值得复用的是隔离结构，而不是把它的实现照搬进 renderer：

- 桌面只取得每个安装独立的 broker token，不取得共享 Composio 项目 Key。
- Composio 为每个安装维护独立的 user/session；provider OAuth token 不进入模型上下文。
- Bot 获取的是应用工具授权，而不是整张连接；工具列表和执行时都会检查每个 Bot 的 grant。
- 同一应用的多账号有显式标签和选择，退出一个账号不会静默替换其他账号。
- OpenMausBot 的 `cloudflare/composio-broker` 是自建代理，不是 Composio 本体的开源自托管；使用自己的 Composio project Key 仍由 Composio Cloud 保管上游凭据。

OpenBot 支持 Composio 时采用下面的边界：

1. `AppAuthorizationService` 保持 owner、Bot、connection、grant、revision、撤销和审计的唯一权威；Composio、OpenConnector、远程 MCP 都只能是 provider adapter。
2. 新增与供应商无关的 toolkit/tool/action 描述。不能继续把协议校验、broker 白名单和测试固定为 `github.profile.read` 与 `github.repos.list`。
3. Composio 连接只保存受控连接引用、Composio account ID、toolkit、显示名、状态和允许的 action/tool；项目 Key、session token、provider access/refresh token不得进入 renderer、模型消息、审计正文或普通配置文件。
4. 模型仍通过 `app_connections_list` 和 `app_connection_call` 工作。调用前重新核对当前账号、Bot grant、连接版本和撤销状态，再由服务端 adapter 调用 Composio；客户端不能提交任意的 Composio URL、tool slug 或 user ID。
5. Composio 与 OpenConnector 并列，而不是互相替代。允许同一安装按供应商或能力选择通道，但同一个连接只能属于一个明确的 adapter，不能在失败时静默换后端。
6. 首个实现先支持一个低风险只读 toolkit 和两个合成账号，验证账号隔离、逐 Bot 授权、撤销、重启恢复和迟到结果拒绝，再扩展写操作与真实 OAuth。

因此，“支持 Composio”是明确的接入目标，但验收标准是 OpenBot 自己的连接与 grant 系统仍然有效；一个可用的 Composio Key 不能替代 per-Bot 授权、撤销、审计或登录身份。
