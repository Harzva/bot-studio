# 自托管账号连接与授权

状态：2026-10-20 研究与产品设计，尚未实现或部署本方案。当前安装仍为已经验收的 0.9.9。本记录不分配新版本、不更改账号权限或保存任何真实账号。

用户方向：用户在自己的 Mac、常开设备或服务器上运行 OpenBot，同时保存自己的应用连接，供经授权的 Bot 使用。先作为现有 Node 的内置模块，复用“应用连接”入口；底层接口可在后续供 MCP、Codex、Claude Code 等客户端使用。

## 需要保存什么

| 信息 | 处理方式 | 当前边界 |
| --- | --- | --- |
| OpenBot 登录身份、设备与节点归属 | 已认证的用户/设备连接到自己的节点 | 登录身份不等于获得第三方应用的操作授权；Hub 账号体系仍由并行工作线负责 |
| 应用账号标识与 OAuth/API 授权 | 账号连接记录关联加密凭据，按 Bot 和操作授权，由服务端注入凭据调用 | 通用 OAuth 连接、自动刷新和操作级授权尚未实现 |
| 网站浏览器登录态 | 用户在指定浏览器环境登录，按需保留该环境的会话 | 独立于 OAuth/API；网站可能要求重新登录，不能承诺跨机器直接恢复 |

目标体验：在“应用连接”点击连接 → 用户完成第三方授权 → 选择允许使用的 Bot/操作 → Bot 执行 → 随时查看记录或断开。连接到同一账号服务的 Mac/手机可以使用同一组已授权连接；连接服务需要再次确认登录时明确提示用户。

## 参考选择：复用、适配与新增

- **复用**现有 Node、KeyStore 加密、原子持久化、主 Bot/执行 Bot 身份、审批/任务与应用连接页；不新增完整应用市场和独立日常控制台。
- **参考 AgentKey**的申请、批准、撤销、审计。其官方安全说明明确：凭据领取接口会向调用 Agent 返回真实 secret；这与服务端代调用是不同能力。其仓库 MIT，生产绑定以 Cloudflare Worker/D1 为主，本轮没有复制其源码。
- **参考 Composio**的连接标识、用户隔离、授权生命周期与服务端凭据注入。Composio Cloud 的凭据由其基础设施托管；使用自有 OAuth app 不会自动改变托管边界。官方自托管目前列为 Enterprise arrangement，不能当作可直接自由部署的 SDK 功能。
- **新增**少量 Connection/Grant 元数据、一个提供商适配器、受控操作执行与持久审计。优先采用提供商官方 OAuth 能力或成熟库；具体实现时再验证版本、许可和 PKCE 支持。

## 仓库已有哪些基础

只读核查基线：native-meta-profile / 3a0575dd6a0f7257d97a792332afee4a3bc88baf。

- src/keys.js：scrypt 派生密钥、AES-256-GCM、每条独立 IV、keys.json 私有原子写；由节点主口令解锁。
- obk_ 调用令牌仅存哈希，已有凭据名 allowlist；不是绑定真实 Bot/用户的操作级授权。
- node/server.js 已有凭据及受限令牌管理 API；现有 value 接口向获准调用方返回明文。新模块普通执行接口仅返回业务结果，旧接口如保留需明确分离权限。
- 模型 config.json、Telegram secrets.json 仍是独立的私有明文文件；不能宣称现有全部账号都已纳入加密库。
- OAuth state/PKCE/回调/刷新、提供商撤销、多账户身份映射、动作级授权和完整持久审计都仍有缺口。

现有网关的前置修复：remove/removeAgent 忽略持久化失败，可能报告撤销成功但重启后恢复；读取恢复警告没有形成严格阻断。后续先用失败注入测试修复，并保证持久化异常时拒绝继续授权。研究记录不等于这些问题已经修复。

## 最小实现范围

1. **先把凭据存取与撤销做可靠。** 修复上述落盘/恢复问题；新建连接元数据，只暴露账号名称、状态与所需权限。手工 API Key 连接先走通一个受控只读调用。
2. **再完成一个 OAuth 提供商。** 从 GitHub 的账号身份只读操作开始，验证 state、适用的 PKCE/授权模式、回调、scope、有效期、支持时的刷新、失效重连及提供商撤销。注册 OAuth app 和配置回调属于部署流程；有服务器不等于已有第三方授权。
3. **连接到真实 Bot 身份。** 执行端从可信认证与任务上下文确定 owner/Bot；请求中的 ownerId/botId 不能作为身份证明。主脑管理已经获得用户同意的连接分配，第三方新增授权/scope 仍由用户确认。
4. **最后接现有界面与 MCP。** 应用页只保留连接状态、连接/重连/断开；Bot 的允许操作放高级设置。复用任务审批与停止，不增加一排日常按钮。

首版以单拥有者自托管为范围；官方多用户托管需另外实现租户隔离、用户认证与密钥归属，不能仅按客户端传来的 userId 分库。

最小元数据：Connection（id、owner、provider、providerAccountId、displayName、authType、scopes、status、expiresAt、secretRef）；Grant（connectionId、botId、actions、expiresAt、permissionRevision）；Audit（actor、bot/task、action、approval、result、time）。凭据与连接元数据分离，连接 ID 本身不赋予访问权。

执行入口接受提供商预定义的 action 和校验后的参数；以提供商适配器约束域名、路径、方法与重定向，避免提供一个可把凭据发送到任意 URL 的通用代理。执行前复核授权/版本/有效期，副作用沿用审批，不因重连或刷新自动重复操作。

## 与 Meta Profile 的关系

现有配置导出继续排除密钥、OAuth token、Cookie 和浏览器登录态。未来可以导出逻辑连接引用与所需权限；导入配置不会自动授予连接权限。新设备验证身份并连接原节点后可解析已有授权；换到新服务器时提供单独的加密凭据备份/恢复流程，不把密钥混入可分享的配置文件。某些第三方授权仍可能要求重新连接。

## 完成标准

- 两个 Bot 只有被明确分配的操作可用；伪造 Bot/owner、换连接 ID、扩大动作范围被拒绝并留下记录。
- 凭据不进入普通对话、工具参数、可分享配置或审计正文；服务端调用时注入凭据并处理返回信息中的敏感字段。
- 撤销持久化成功后，重启与刷新都不会恢复原授权；落盘/恢复失败时不报告成功且停止使用不确定状态。
- OAuth 失败、过期、刷新竞争、用户撤销都有明确状态，不跨账号串用，也不重放先前副作用。
- Mac 与手机经同一服务认证后可看到相同连接；独立浏览器登录态仍按实际环境处理。

## 来源（2026-10-20 核查）

- [AgentKey 安全与凭据领取边界](https://agentkey.dev/security)
- [AgentKey 仓库、部署与许可](https://github.com/agentkey-dev/agentkey)
- [Composio 身份与应用授权](https://docs.composio.dev/docs/authentication)
- [Composio 连接生命周期](https://docs.composio.dev/docs/auth-configuration/connected-accounts)
- [Composio 凭据托管与部署边界](https://docs.composio.dev/docs/security/token-custody)
