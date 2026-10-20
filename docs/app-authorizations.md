# 自托管应用授权：首版

状态：0.10.9 源码预览，2026-10-20。节点拥有者集中管理应用授权，指定哪些 Bot 能执行哪些动作，首个提供商为 GitHub。本机 Device Flow 与云端主 Bot 入口已实际联调；最新范围见[支持与验证状态](https://wave.sh.cn/openbot/guide/status.html)。当前提供自托管 Node 服务，官方多租户账号平台、桌面授权面板和自动续期仍待实现。

## 已实现的闭环

1. 拥有者用 GitHub Device Flow 授权，或从标准输入导入自己的 Token；服务读取真实账号身份后才保存连接。
2. Token 在服务器独立加密仓保存，默认不给任何 Bot。拥有者按 Bot ID 分配 `github.profile.read`、`github.repos.list`。
3. Node 外部入口的 Bot 从可信运行上下文取得身份，通过内置工具调用；适配器在服务端注入 Token，只返回筛选后的业务结果。
4. 调用前保存审计，返回前再次核对授权；撤销会中止在途调用，并拒绝迟到结果。重启将未确认调用记为 interrupted，不静默重跑。
5. 可以撤销某 Bot 的授权，或断开整个连接。断开删除本仓活动 Token 和该连接所有授权；**不等于在 GitHub 撤销 OAuth Token**。提供商侧撤销仍在 GitHub 完成，旧磁盘快照或离线备份也不会自动擦除。

这是独立授权服务的第一条完整执行路径。现有外部执行合同仅向当前主Bot开放工具，且须 `toolsEnabled=true`、来源非Hub；应用动作授权不会自动打开原工具权限，也不会让非主Bot从该入口直接执行工具。Mac 普通聊天、空间私聊、会议、CLI 绑定 Bot、Node 浏览器任务没有因此自动获得应用工具；它们仍遵守各自原有执行合同。桌面图形授权面板尚未接入，现阶段使用下面的 CLI。现有应用目录中的“待接入”不能当作所有服务已经完成 OAuth。

## 1. 配置运行中的 Node

需要 Node 22.19+、现有 Bot 定义及独立私有数据目录。服务配置：

| 变量 | 用途 |
| --- | --- |
| `OPENBOT_KEYS_PASSPHRASE` | 服务器授权仓主口令；不落入授权仓文件，重启后仍需由服务器安全提供 |
| `OPENBOT_GITHUB_CLIENT_ID` | 专用 GitHub OAuth App 的公开 Client ID；需在 GitHub 启用 Device Flow |
| `--with-integrations` | 启用已有外部/MCP Bot 入口；仍需单独绑定入口和配置调用者权限 |

直接运行 Node 时，先在受保护的环境配置中保存口令，再启动：

```bash
node node/index.js serve --home /private/openbot-node --no-channels --with-integrations
```

这个命令不自动启动浏览器。已有 Docker/systemd 部署可在权限0600的 `/etc/openbot/node.env` 中设置上述两项，并设 `OPENBOT_WITH_INTEGRATIONS=1`。容器启动脚本按环境变量名转发，不把口令值拼进命令参数；Docker 管理员仍能读取容器环境。重新构建并按原部署流程升级，先停旧实例、保留完整私有备份，不能让两个服务写同一目录。

无主口令时服务关闭，Node 其他能力照常运行；没有 Client ID 时 OAuth 不可用，但已验证的手工 Token 路径可用。Client ID 格式错误只使 OAuth 未配置，不阻断整个 Node。主口令错误、主文件损坏、仅存旧备份或提交状态不确定时授权仓封闭，不自动恢复旧授权。

GitHub 的 OAuth App 配置和用户授权需由拥有者完成。本服务只请求 `read:user`，不请求仓库写权限；GitHub 可能保留用户此前授予同一 OAuth App 的更广范围，本服务仍只允许上述两个只读动作。手工 Token 自身的权限也由拥有者在 GitHub 配置。仓库列表覆盖该 Token 实际可见的仓库元数据；当前不提供逐仓库过滤授权。

本版仅保存 access token，尚不保存或自动使用 refresh token；过期后401会标记需要重新连接。GitHub当前支持到期Token，注册时可保持其安全默认设置，无需为本原型关闭过期；自动刷新和安全轮换是下一轮验收项，不能把本版当作已支持长期无人值守续期。

## 2. 从 Mac 或服务器连接授权服务

CLI 只调用正在运行的 Node，不直接打开数据目录或建立第二个写者。公网必须使用 HTTPS；以下以已建立的 SSH 本地转发为例：

```bash
export OPENBOT_NODE_URL=http://127.0.0.1:14718
# 在自己的受信任环境中设置 OPENBOT_NODE_TOKEN；它是节点拥有者凭据。
node node/app-authorizations-cli.js status
node node/app-authorizations-cli.js connect github --label '我的 GitHub'
```

`connect` 显示 GitHub 官方地址与短验证码，由用户在浏览器确认；命令按服务器间隔轮询，完成后只显示连接元数据。`begin github`、`poll AUTHORIZATION_ID`、`cancel AUTHORIZATION_ID` 可分步调试。重复轮询合流，slow_down 增加间隔；过期或取消后不接收迟到 Token。未完成流程仅在内存中，Node 重启后重新发起，不把 device code 放入普通响应或磁盘。

如暂不用 OAuth，可通过标准输入导入自己的 GitHub Token：

```bash
# 用你自己的安全凭据工具向 stdin 提供 Token，不在命令行中写真实值。
node node/app-authorizations-cli.js token github --label '我的 GitHub' < /private/github-token-input
```

输入文件是用户自行准备的敏感文件，应限制权限并按自己的凭据管理策略处理；OpenBot 不创建该明文文件，也不扫描现有 CLI 登录目录。

## 3. 分配给 Bot，验证并撤销

以下 ID 为占位符，替换为 status 返回的连接 ID 与节点已有 Bot ID：

```bash
node node/app-authorizations-cli.js grant CONNECTION_ID --bot BOT_ID --actions github.profile.read,github.repos.list
node node/app-authorizations-cli.js call CONNECTION_ID --bot BOT_ID --actions github.profile.read
node node/app-authorizations-cli.js revoke CONNECTION_ID --bot BOT_ID
node node/app-authorizations-cli.js audit
node node/app-authorizations-cli.js disconnect CONNECTION_ID
```

CLI 的 `call` 是拥有者的显式 act-as 调试调用，不是 Bot 身份认证。真实 Bot 从 Node 的外部入口接收任务时，通过 `app_connections_list` 查看自己的连接，再用 `app_connection_call` 调用；模型参数不能选择 Bot ID、Token、URL、方法或请求头。默认 DSH、Pi 和 legacy 复用相同政策桥；Hub 来源仍保持原来的无工具边界。新应用权限不会开启屏幕、容器或其他工具权限。

两个动作都只有固定 HTTPS 请求与固定输出字段。仓库列表每页最多30条、页码最多100；未知参数、重定向、过大响应被拒绝。401标记需重连；403按权限/限流失败处理，不假称登录失效。没有自动重试或换账号。

模型回灌独立限制在4000字符内，保持有效JSON并标明截断；连接目录用offset/limit继续翻页，仓库结果过长时用更小分页重新读取。普通审计/服务结果仍保留其原有范围。CLI中断或网络失败不保证撤销已经提交的管理操作，应先用status/audit核对，再决定下一步。

## API 与记录

接口前缀 `/api/v1/app-connections`，全部要求节点拥有者 Bearer 凭据。旧 `obk_` 凭据领取令牌与 `obi_` 外部入口令牌不能管理授权。

| 方法 | 路径 | 请求字段 |
| --- | --- | --- |
| GET | `/` | 状态、公开连接和 Bot 授权 |
| POST | `/authorize` | providerId、label |
| POST | `/poll`、`/cancel` | authorizationId |
| POST | `/token` | providerId、accessToken、label |
| POST | `/grant` | connectionId、botId、actions |
| POST | `/revoke` | connectionId、botId |
| POST | `/disconnect` | connectionId |
| POST | `/call` | botId、connectionId、action、params；仅拥有者 act-as |
| GET | `/audit` | 已持久审计 |
| POST | `/audit-prune` | throughId；显式清理此前已导出的记录 |

应用 Token、连接、分配和审计保存在 `app-authorizations/authorizations.json` 的同一加密事务中。复用现有 scrypt/AES-256-GCM 原语，目录0700、文件0600；独立于 legacy `keys.json`，旧通配凭据领取令牌不能取得这里的 Token。模型 API 的 config.json、渠道 secrets.json 并未因此自动迁入加密仓。

上限为100连接、500条 Bot 分配、4个并发调用、8个在途授权流程、5000条常规审计；另保留640条止权记录，保证常规审计满额仍能撤销现有授权、断开和取消。重复止权幂等，不重复占容量。在途授权真正退出前仍占用名额，避免取消后无限生成后台请求。没有自动丢弃审计；先私下导出 `audit`，再显式 `audit-prune --through EVENT_ID`，不能删掉尚在执行的记录；清理保留数量与摘要。

严格存储依赖 Node 现有单写者锁和可信的节点数据目录、操作系统账号。不支持第二个进程直接写仓，不承诺抵御已经控制同 UID 的文件系统攻击，也不自动回滚到可能恢复旧授权的备份。Meta/Fleet 配置导出不携带这个仓或口令；迁移它需单独受保护的备份与拥有者操作。

## 后续迭代

底座按 Provider Adapter 扩展：先补简洁图形入口与安全续期，再选择飞书等第二个提供商。各提供商分别实现 OAuth 回调/PKCE或 Device Flow、支持时的刷新/供应商撤销；不把 GitHub 的协议假设套给其他应用。官方多租户托管、设备登录、租户隔离、密钥轮换和外部凭据保管服务需单独设计与验收。

运行 `npm run test:app-authorizations` 验证自有夹具与回环 Node。真实提供商、云部署、客户端和安装包分别验收；健康检查或任务终态不能替代提供商实际返回的业务结果。GitHub 配额耗尽时会拒绝读取，不自动换账号或重试。

来源：[GitHub OAuth Device Flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)、[GitHub API 版本](https://docs.github.com/en/rest/about-the-rest-api/api-versions)。
