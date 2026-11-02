# 员工号与密码：纯内网部署和账号管理

员工号和密码登录直接使用 OpenBot 身份服务，不依赖 Keycloak、飞书、微信或外网。既有邮箱验证码登录与可选 OIDC SSO 保留。账号与业务数据继续分别存储；团队成员、部门和资料权限由业务节点管理。

## 两种开户方式

| 方式 | 邮箱要求 | 密码与团队 |
| --- | --- | --- |
| 员工自行注册 | 必须先通过真实邮箱验证码 | 邮箱登录成功后可在账号设置中设置工号和密码；加入团队仍须邀请或相应授权 |
| 账号管理员创建 | 可以没有邮箱 | 管理员填写工号、姓名、临时密码，再分配其所管理的团队和部门 |

员工号为 1–64 位英文字母、数字、`.`、`_`、`-`，首位须为字母或数字，按小写匹配。密码为 12–128 字符。管理员初始密码、创建员工的密码和重置后的密码均为 7 天有效的临时密码，首次登录必须修改。改密前只能处理账号改密及退出，不能访问团队资料或调用团队操作。

账号管理员由服务器本地操作员初始化。注册邮箱、创建团队或输入特殊工号不会自动获得账号管理员权限。账号管理员负责创建和重置普通员工账号；分配成员同时要求其为目标团队的管理员。不会因此获得其他团队或员工私人资料的访问权限。当前界面只列出管理员创建的普通员工，最多返回 500 项并明确标注截断；不通过此入口重置自主注册用户或其他管理员。

## 准备内网服务

准备 Node.js 22.19 或更高的受支持版本、Caddy、内网 DNS 和服务专用系统用户。在可访问依赖源的准备机执行 `npm ci --prefix services/team-identity --ignore-scripts --engine-strict --no-audit --no-fund`，然后把公司包及匹配目标系统/架构的依赖目录、Node 和 Caddy 安装介质带入内网。普通源码公司包不含 `node_modules`；运行期间工号登录不访问 npm，也不下载运行组件。升级前保留整个身份库和业务资料备份，不把真实资料写进安装目录。

以 `/srv/openbot/app` 为公司包目录，`/srv/openbot/private` 为权限 0700 的配置目录；身份数据、业务数据分别使用 `/srv/openbot/identity` 和 `/srv/openbot/team`。将 `deploy/company/employees/identity.env.example` 复制为私有 `identity.env`，将文件权限设为 0600，替换 `BETTER_AUTH_SECRET`。`MAIL_PROVIDER=none` 明确关闭邮件功能：无需 SMTP 配置即可启动，邮箱自行注册和绑定按钮会说明邮件服务未启用，不会产生假验证码。

内网 DNS 将 `identity.company.internal`、`team.company.internal` 指向服务器；以 `deploy/company/employees/Caddyfile.example` 提供 HTTPS。示例使用 Caddy 内部 CA，不需要公网 ACME。分发并信任 CA 根证书；Node 服务启动前设置 `NODE_EXTRA_CA_CERTS` 为该证书路径。不要设置 `NODE_TLS_REJECT_UNAUTHORIZED=0`。macOS 客户端同时需要系统/浏览器信任及 OpenBot 主进程使用的 Node 信任；Finder 启动不会继承终端临时环境，需用受控启动配置传入证书，或使用公司已经信任的证书。具体网络和客户端证书仍需在实际部署机器验证。

## 初始化第一个账号管理员

身份服务未运行时，在服务器本地准备私有 JSON 文件 `/srv/openbot/private/admin-bootstrap.json`（0600），字段参考 `deploy/company/employees/bootstrap-admin.example.json`，替换示例密码。密码不放在命令行参数或 shell 历史里。然后在公司包根目录执行：

```sh
node --env-file=/srv/openbot/private/identity.env services/team-identity/manage-employees.mjs bootstrap-admin --data /srv/openbot/identity --file /srv/openbot/private/admin-bootstrap.json
```

只能初始化一次；已有管理员时明确拒绝，不覆写已有账号。输出只含操作结果和工号，不输出密码。完成后移除该临时密码文件，保留正常配置和备份。身份守护进程与本地管理 CLI 共享实例锁，不能同时打开同一个身份数据目录执行管理操作。

## 启动与登录

在公司包根目录分别启动两个服务（生产环境由服务管理器维持），环境中的证书路径应替换为真实根证书：

```sh
NODE_EXTRA_CA_CERTS=/srv/openbot/private/company-root-ca.crt node --env-file=/srv/openbot/private/identity.env services/team-identity/cli.mjs --host 127.0.0.1 --port 4319 --data /srv/openbot/identity
NODE_EXTRA_CA_CERTS=/srv/openbot/private/company-root-ca.crt node node/human-team.js --identity-url https://identity.company.internal --public-origin https://team.company.internal --host 127.0.0.1 --port 4320 --data /srv/openbot/team
```

在 OpenBot 的真人团队连接设置中填写上述两个 HTTPS 地址。管理员使用工号和临时密码登录并修改密码，创建自己的团队，再从“员工管理”创建员工并分配团队/部门。员工创建和团队分配是两个明确步骤：创建成功而分配失败时，账号保留在员工列表，只重试分配，不重复创建。账号本身不授予任何团队权限。

客户端连接尚未升级、没有员工能力接口的旧版身份服务时，继续使用原来的邮箱验证码登录。工号密码和员工管理需要将身份服务升级到本公司包；能力查询失败时可以重试，不会将网络错误当作已启用邮件服务。

员工用自己的工号及临时密码登录，修改密码后即可进入已分配的团队。点击“退出账号”撤销当前服务端会话；关闭应用清除本机内存中的凭据，已接受的服务端会话按既定期限失效。密码不会写入桌面设置、业务节点或界面状态快照。未接受的延迟登录结果会尝试撤销，网络不可达时仅能由服务端期限清理。

本次工号登录和员工管理入口位于 OpenBot 桌面的真人团队页面。既有独立网页资料控制台仍使用邮箱验证码入口，未新增网页工号登录；这不影响桌面使用纯内网账号访问团队及资料服务。

## 绑定邮箱与密码重置

无邮箱员工的账号设置保留“绑定邮箱”入口。邮件服务启用后，员工输入当前密码和新邮箱，收取验证码并确认。只有验证码验证成功才绑定；账号 ID、团队、部门和已有资料保持原归属。新邮箱已被其他账号使用时拒绝，不自动合并两个账号。当前只开放首次绑定，不提供改绑已有邮箱的流程。

管理员在员工列表选择重置，输入自己的当前密码和新临时密码。重置原子地替换密码、撤销目标员工的所有旧会话并要求其重新改密。管理员不能通过该入口重置账号管理员或自主注册用户。已绑定邮箱的员工仍适用首次改密限制，不能通过邮箱验证码绕过管理员设置的改密要求。

本地操作员忘记账号管理员密码时，先正常停止身份服务，用私有 0600 JSON 文件提供 `employeeNumber` 和 `password` 两个字段（不含 `name`），执行：

```sh
node --env-file=/srv/openbot/private/identity.env services/team-identity/manage-employees.mjs reset-admin-password --data /srv/openbot/identity --file /srv/openbot/private/admin-recovery.json
```

这个恢复入口只存在于服务器本地 CLI，没有 HTTP 路由；不会将普通员工升级为管理员。恢复后管理员的旧会话全部失效，重新登录必须修改临时密码。随后移除临时密码文件并正常重启身份服务。

要开启邮箱自行注册和绑定，将 `MAIL_PROVIDER` 改为 `smtp` 或已支持的 `agently`，配置真实发信服务后正常重启。只有内网邮件服务器时可继续不连公网；没有可达的邮件服务时，工号登录可用，邮箱验证不可用。飞书和微信登录适配不在本次范围，已有 Keycloak/OIDC 示例见 `team-sso-lan.md`。

## 实现与验证范围

密码散列、用户名验证和签名会话复用锁定的 Better Auth 1.7.12；邮箱证明复用其一次性验证码流程。由于认证库邮箱列必填，无邮箱员工在身份库中使用不可投递的随机内部占位值，保持 `emailVerified=false`，对外始终显示邮箱为空；占位值不能用于发码、找回或 SSO 关联。受保护的员工/管理员/首次改密标记由服务端写入，公开注册和用户更新不能写这些字段。

参考：[Better Auth username](https://better-auth.com/docs/plugins/username)、[Email OTP](https://better-auth.com/docs/plugins/email-otp)、[Caddy 内部 TLS](https://caddyserver.com/docs/caddyfile/directives/tls)。完整候选验收结果见 `team-employees-verification.json`；真实内网 DNS、CA、多机部署和正式 App 安装应分别以对应回执为准。
