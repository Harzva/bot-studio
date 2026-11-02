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
