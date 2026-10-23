# OpenBot 团队 SSO 与局域网 Keycloak 示例

「真人团队」支持公司 OpenID Connect（OIDC）账号登录，同时保留邮箱验证码。入口由身份服务配置，客户端只填写身份与团队业务两项地址。未配置 SSO 时仍使用原邮箱流程。本次没有直接 SAML 接入；已有 SAML 目录可由 Keycloak 做身份代理，再提供 OIDC。

本次为源码候选与公司服务包。桌面需使用包含本变更的构建；仅部署服务包不会给既有安装版增加按钮。当前正式 OpenBot 0.14.1 尚未替换。服务包沿用基础版本号，需按包名中的提交及 `MANIFEST.json` 文件摘要识别，不能只看版本号。

示例面向 Linux 局域网服务器：Keycloak 26.8.1、PostgreSQL 17 使用 Docker Compose；Caddy、OpenBot 身份服务和业务节点运行在同一主机。邮件可使用内网 SMTP。运行期无需 OpenAI 或外部账号服务；离线安装需预先准备镜像、Node 22.19+、Caddy 和锁定的 npm 依赖。

## 地址与证书

| 用途 | 示例地址 | 主机内监听 |
| --- | --- | --- |
| 公司身份目录 | `https://login.company.internal` | `127.0.0.1:8180` → Keycloak |
| OpenBot 身份服务 | `https://identity.company.internal` | `127.0.0.1:4319` |
| OpenBot 团队业务 | `https://team.company.internal` | `127.0.0.1:4320` |

三个名称解析到局域网服务器，员工 Mac 和服务器自身都应能访问。使用公司域名的内网解析与受信任证书，或公司 CA；证书 SAN 必须覆盖相应名称。只有精确 loopback 测试地址允许 HTTP，私网 IP 和 `.internal` 域名也必须使用 HTTPS。

私有 CA 根证书需受员工浏览器和 macOS 信任。身份服务访问 Keycloak、业务节点访问身份服务、桌面主进程访问两项服务，还需让 Node 信任该 CA：服务管理器须在进程启动前设置 `NODE_EXTRA_CA_CERTS=/absolute/path/company-root-ca.pem`。运行后修改 `process.env` 或仅写入 Node 的 `--env-file` 不足以加载根证书。桌面测试可在 OpenBot 正常退出后执行：

```sh
env NODE_EXTRA_CA_CERTS=/absolute/path/company-root-ca.pem \
  /Users/mac/Applications/OpenBot.app/Contents/MacOS/OpenBot
```

Finder 普通打开不会自动继承终端变量。部署时使用 MDM/受管启动环境，或使用客户端已信任的证书链。不要设置 `NODE_TLS_REJECT_UNAUTHORIZED=0` 或禁用 Electron 证书校验。

## 启动 Keycloak

1. 复制 `deploy/company/sso/keycloak.env.example` 到仓库外，例如 `/etc/openbot/keycloak.env`，设为 `0600`，替换地址、SMTP 和三个独立随机密码。`OPENBOT_OIDC_CLIENT_SECRET` 使用至少 32 字节随机值，稍后原样填入 OpenBot 私有配置。
2. Compose 专用网段为 `172.30.74.0/28`，网关 `172.30.74.1`。若与现有路由冲突，同时修改 subnet、gateway 与 `KC_PROXY_TRUSTED_ADDRESSES`。此配置面向 Linux Docker；其他容器平台需核对代理到容器的实际源地址。
3. 从交付包根目录运行；`config --quiet` 校验配置而不打印展开后的密码：

```sh
docker compose --env-file /etc/openbot/keycloak.env \
  -f deploy/company/sso/keycloak-compose.yaml config --quiet
docker compose --env-file /etc/openbot/keycloak.env \
  -f deploy/company/sso/keycloak-compose.yaml up -d
```

4. 按 `Caddyfile.lan.example` 修改三个名称和证书路径，先 `caddy validate --config /etc/caddy/Caddyfile`，再由服务管理器启动 Caddy。只向局域网开放所需 HTTPS；8180、4319、4320 保持本机监听，PostgreSQL 不发布端口。同一主机内的代理执行 TLS 终止；跨主机上游应另行配置 TLS。
5. 打开公司登录域名，用 bootstrap 管理员进入控制台。创建正式管理员后停用临时管理员，从私有 env 和 Compose 同时移除两项 bootstrap 变量，避免必填检查阻止重启。修改 env 中的数据库密码不会自动更改已有 PostgreSQL 密码。

导入的 `openbot` realm 关闭公开注册、开启邮箱验证与暴力破解防护，不带员工或默认测试密码。`openbot-team` 为机密客户端，使用 Authorization Code + PKCE S256，关闭 implicit、密码直授和 service accounts。回调必须精确匹配：

```text
https://identity.company.internal/api/auth/callback/company
```

在 realm 邮件设置中测试 SMTP，再创建员工、设置临时密码，让员工通过邮件验证邮箱。也可接入已验证的公司目录。不要为未核实邮箱批量设置 `emailVerified`；OpenBot 仅接受布尔值 `email_verified: true`。

`--import-realm` 只导入不存在的 realm。以后修改客户端密码、回调或邮件配置，应通过 Keycloak 管理界面进行；仅修改 env/JSON 并重启不会更新已有 realm。升级前备份 PostgreSQL 与私有配置，不执行 `down -v` 清空员工数据。正式环境可进一步固定已审核镜像的 digest。

## 启用 OpenBot 公司入口

1. 运行交付包的 `npm run install:identity`。复制 `sso.json.example` 到 `/etc/openbot/sso.json`，所有者为身份服务账号、权限 `0600`。必须是普通文件，不支持符号链接或硬链接。修改 issuer、公司名称、邮箱域名及 clientSecret；`company.example` 换成真实邮箱域名。空域名数组表示不额外限制域名，均不会授予团队权限。
2. 在身份服务原私有 env 添加 `OPENBOT_SSO_CONFIG=/etc/openbot/sso.json`，保留原 SMTP。`BETTER_AUTH_URL` 与可信 origin 使用身份服务 HTTPS 地址。已有身份库、`BETTER_AUTH_SECRET` 和身份服务 origin 应保持稳定；新增 SSO 无需重建数据库。
3. 启动或正常重启两项服务；私有 CA 环境变量在进程启动前注入：

```sh
env NODE_EXTRA_CA_CERTS=/etc/openbot/company-root-ca.pem \
  node --env-file=/etc/openbot/identity.env services/team-identity/cli.mjs \
  --host 127.0.0.1 --port 4319 --data /var/lib/openbot/identity

env NODE_EXTRA_CA_CERTS=/etc/openbot/company-root-ca.pem \
  node node/human-team.js \
  --identity-url https://identity.company.internal \
  --public-origin https://team.company.internal \
  --data /var/lib/openbot/team --port 4320
```

公共受信任证书无需 `NODE_EXTRA_CA_CERTS`。生产服务分别由 systemd/launchd 管理；以上仅展示启动参数。

4. 员工在「真人团队 → 连接设置」保存两项服务地址，选择公司账号。OpenBot 打开系统浏览器，员工完成 Keycloak 登录后，把 **OpenBot 显示的六位确认码输入浏览器**，核对邮箱并确认。应用随后进入团队。确认码只显示在发起登录的应用中，浏览器不会获得 OpenBot 会话凭据。
5. 邮箱验证码仍在同一窗口。取消、关闭窗口、修改地址或切换邮箱流程会停止本次 SSO。

已存在且已验证的同邮箱账号关联到原 OpenBot 用户，保留团队身份。新账号须由管理员邀请入队。配置的 IdP 有权为其已验证邮箱背书，只能加入公司信任的目录；不要把不受控目录与既有账号库关联。外部身份以 issuer + subject 绑定，显示名、部门 claims 不参与授权。

## 会话与运维边界

- 登录请求五分钟过期，确认码最多五次尝试；应用须持有私有 verifier 才能领取一次性结果。待确认会话取消或过期会撤销。
- 桌面会话仅驻留主进程内存，重启需重新登录。已领取的服务端会话最长七天；点击「退出账号」会撤销当前会话，不同时退出 Keycloak 全局登录。关闭应用清除本机凭据，服务端会话仍按期限失效。
- 本次不含 SCIM、组同步或 IdP back-channel logout。禁用 Keycloak 员工阻止后续登录，不主动撤销已领取的 OpenBot 会话；离职应同时移除团队成员并撤销 OpenBot 会话。成员移除后后续业务操作失去权限。
- discovery 在发起登录时读取，IdP 暂时离线不阻止身份服务启动或邮箱发码。错误私有配置会阻止启动。轮换 issuer 或客户端密码后重启身份服务，未完成登录重新发起。
- 三套数据分别备份。身份服务为单进程 SQLite，进行中的 SSO 保存在内存，不支持多副本随意分流。日志不得记录验证码、授权回调 query、请求正文及认证头。

## 部署后验收

1. 从员工 Mac 和服务器核对三个 DNS/HTTPS 地址及 discovery issuer。回调精确匹配，不使用通配回调或关闭 TLS 检查。
2. 原邮箱成员 SSO 后仍为原成员；新员工 SSO 后没有团队，邀请后才加入。
3. 验证浏览器拒绝、错误确认码、应用取消、超时、重放、错误邮箱域名及 IdP 离线时邮箱登录。
4. 第二台 Mac 使用另一员工账号验证资料隔离、邀请、移除，再验证正常重启和备份恢复。

仓库测试使用真实 HTTP、签名 JWT、PKCE 和可控 OIDC 服务器，UI 使用实际组件离屏交互。它们不等于真实 Keycloak 容器、公司 DNS/CA/SMTP 或物理多机验收。本次开发机没有 Docker/Caddy，示例尚未在实际内网执行；源码验收记录位于 `docs/team-sso-verification.json`（开发树附带，部署包不含开发机测试证据）。

配置依据：[Keycloak 容器](https://www.keycloak.org/server/containers)、[realm 导入与环境占位符](https://www.keycloak.org/server/importExport)、[26.8.1 反向代理配置](https://github.com/keycloak/keycloak/blob/26.8.1/docs/guides/server/reverseproxy.adoc)、[Better Auth OAuth](https://better-auth.com/docs/plugins/generic-oauth)。
