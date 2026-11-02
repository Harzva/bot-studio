# Team email and OIDC identity service

`services/team-identity/index.mjs` exports asynchronous `createIdentityService({dir, baseURL, secret, sendOTP, trustedOrigins?, ssoProviders?})`. It returns `{auth, handler, verify, close}`. `handler(Request)` wraps Better Auth with the optional desktop SSO bridge. `verify(Headers)` checks the current database session on every call and returns `null` for absent, invalid, expired, revoked or unverified sessions. Its verified principal is `{issuer,id,email,name,sessionId,emailVerified:true}`; it never includes the session token. Integration must fail closed on thrown infrastructure errors, and must never accept a client-supplied principal.

The authority persists only identity records in its separate `identity.sqlite`: users, accounts, sessions, verification hashes and rate-limit counters. It has no membership, chat, workspace, project, memory, file, model credential or task storage. The issuer is the normalized configured origin. Keep issuer, database and private secret stable across restarts; `(issuer,id)` is the identity key. Do not merge accounts based on display names or infer team membership from email domains. Separate OpenBot authorities remain independent; configured company IdPs can authenticate to this authority through OIDC.

## Optional company SSO

Set `OPENBOT_SSO_CONFIG` to an absolute private JSON file owned by the identity service user (mode 0600, regular file, no links). Its `providers` array accepts up to eight entries with `id`, `name`, `issuer`, `clientId`, `clientSecret`, optional `allowedEmailDomains` and `tokenEndpointAuth` (`client_secret_basic` by default). The [LAN deployment guide](team-sso-lan.md) includes a Keycloak/Compose example and certificate instructions. Omitting this setting preserves email-only operation; SMTP is still required.

The server uses the pinned Better Auth OAuth core for authorization-code/PKCE exchange and ID-token verification, plus `jose` for remote JWK loading and strict audience/time checks. Discovery is lazy and bounded so an unavailable IdP does not prevent email login. Issuer, signature, audience, nonce, expiry, subject and boolean verified email are required. External account IDs are namespaced by issuer and subject. Verified equal-email linking retains existing members; unverified local accounts cannot be linked. IdP access/refresh/ID tokens are never persisted.

The desktop starts `/api/auth/team-sso/start` with a SHA-256 challenge and keeps the verifier private. The system browser follows a one-use launch URL, performs OIDC, and explicitly approves by entering the six-digit code shown only in the app. The browser receives no OpenBot session cookie or bearer. Cookie binding, state, PKCE, nonce, exact Origin, CSRF, five code attempts and a five-minute deadline protect approval. Only a verifier-authenticated poll receives the signed bearer, once. Pending sessions expire or are revoked on cancellation; the received session lasts up to seven days. Direct public social sign-in and account-link endpoints are blocked in favor of this flow.

Closing the dialog, changing configuration or choosing email cancels the desktop flow. The main process opens the validated same-origin URL and stores the token only in memory; renderer IPC receives provider names, a pending confirmation code and ordinary account state. Sign-out revokes the OpenBot session, not the company-wide IdP login. Group sync, SCIM and IdP back-channel logout are not part of this implementation.

## Install and run

两三位同事试用可先使用普通 QQ 邮箱作为发件人。网页版邮箱开启 SMTP 并生成授权码后，在本机终端运行 `node services/team-identity/configure-qq.mjs /absolute/private/openbot-identity.env`。交互输入发件邮箱和授权码，授权码不回显、不放进命令行参数；脚本只创建新的 0600 配置，不发送邮件。收件同事不必开启 SMTP。不要把授权码写进聊天、代码仓库或 Mac 安装包。官方说明：[腾讯邮箱连接器](https://cloud.tencent.com/document/product/1270/55456)。公开发行可切换专门的邮件推送服务；本轮未购买或开通付费服务。

Requires Node >=22.13.0 (tested with 22.22.3). The built-in `node:sqlite` module may emit an experimental warning on Node 22. Dependencies are installed only inside this standalone service:

```sh
cd services/team-identity
npm ci
node --env-file=/absolute/private/identity.env cli.mjs --host 127.0.0.1 --port 4319 --data /absolute/private/identity-data
```

Supply these environment variables through a private environment file (mode 0600) or service manager, never a checked-in file:

- `BETTER_AUTH_SECRET`: random secret with at least 32 characters.
- `BETTER_AUTH_URL`: public origin for deployment, e.g. an HTTPS origin; defaults to the listening HTTP origin for loopback only.
- `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`: mandatory real SMTP settings.
- `SMTP_PORT`: default 587; 465 uses implicit TLS, all other ports require STARTTLS with certificate validation.
- `BETTER_AUTH_TRUSTED_ORIGINS`: optional comma-separated exact application origins for Better Auth's origin checks.

The CLI defaults to loopback. Listening outside loopback requires an HTTPS public `BETTER_AUTH_URL` and a separately configured TLS reverse proxy. It does not deploy, configure TLS, provide an open relay or send a startup test email. SMTP failures are generic and no OTP, token or secret is printed. There is no console-code fallback, fake delivery, auto-verification or owner-JSON login. Startup requires SMTP configuration but mailbox reachability is determined when sending. Production SMTP and multi-device delivery remain untested.

## HTTP flow

All auth routes use `/api/auth`:

1. `POST /email-otp/send-verification-otp` with `{email,type:"sign-in"}`.
2. Read the code from the user's mailbox; `POST /sign-in/email-otp` with `{email,otp,name?}`. This registers a new user or logs into the existing stable verified account.
3. Keep the signed bearer from the `set-auth-token` response header private to the host. The current desktop pilot keeps it only in memory, never searches Mac Keychain or collects the user's mailbox password, and requires email verification again after restart. The standalone client also supports an explicitly injected encrypted persistence adapter; it is disabled in the desktop entrypoint. The JSON response's raw session token is **not** accepted by the signed-bearer plugin. Never log either token. Send `Authorization: Bearer <signed header value>` on requests.
4. `GET /get-session` checks the session; `POST /sign-out` with `{}` revokes the current session. `POST /revoke-other-sessions` with `{}` revokes other sessions. Better Auth also provides `/list-sessions`, `/revoke-session` and `/revoke-sessions`; these retain its authenticated session requirements. Do not expose `auth.api` methods as arbitrary RPC.

OTP hashes are persisted with a five-minute expiry and a three-attempt limit. Successful sign-in consumes the OTP. Cookie caching is disabled and the principal verifier explicitly requests fresh session state, so revocations and changed verification status take effect on the next verification. Normal Better Auth origin/CSRF checks remain enabled.

Rate limiting is explicitly enabled, backed by SQLite and survives restarts. No client-supplied forwarded-IP header is trusted: the current adapter uses shared per-path buckets (10 OTP sends/minute, 20 sign-ins/minute and 600 session checks/minute for three-device polling, and a general 120/minute rule; other OTP routes use 10/minute). This conservative configuration is intended for the small-team pilot and can cause shared throttling under traffic. A production multi-tenant deployment needs a verified trusted-proxy/client-IP adapter and independently validated mail-abuse controls. Do not disable the limiter to increase capacity.

Migrations run through `(await auth.$context).runMigrations()`, which delegates to the installed Better Auth `getMigrations(options)` implementation. Take private database backups before upgrading dependencies; this is a single-process SQLite pilot, not a replicated identity cloud. The service sets directory permissions to 0700 and database to 0600.

## Dependencies and evidence

Better Auth and its published `@better-auth/core` are pinned to **1.7.12 (MIT)**, `jose` to **6.2.13 (MIT)** and Nodemailer to **10.2.0 (MIT-0)**. The direct core/jose declarations reuse the existing locked transitive versions. `package-lock.json` pins the tree; local `.npmrc` disables optional framework peer auto-installation. Installation uses `--ignore-scripts`.

Authoritative implementation references: [SQLite adapter](https://better-auth.com/docs/adapters/sqlite), [Email OTP](https://better-auth.com/docs/plugins/email-otp), [signed bearer](https://better-auth.com/docs/plugins/bearer), [rate limiting](https://better-auth.com/docs/concepts/rate-limit), [Nodemailer SMTP](https://nodemailer.com/smtp). Installed implementation was inspected for migration API and bearer handling.

Run from the repository root:

```sh
node --test test/human-team-identity.test.mjs
```

Tests use temporary databases and real loopback HTTP with an injected in-memory code sink, never real email. They cover OTP sign-in, stable account/session across restart, unsigned/tampered bearer rejection, fresh email-verification checks, logout, other-session revocation, hashed storage, wrong-code attempt exhaustion, expired-code rejection, replay rejection, persistent throttling and startup configuration guards. Expiry is exercised by aging the persisted verification row rather than waiting five minutes. These checks do not establish real mailbox deliverability, TLS/proxy deployment, two-device integration, complete human-team acceptance or Codex execution.

## Optional Tencent AgentMail delivery

An optional adapter uses Tencent's existing Agently Mail CLI for OTP messages only. SMTP remains the default. The adapter itself never installs a global CLI, starts OAuth or reads OAuth storage directly. The operator selects and authorizes a sender through the official flow and opts in to automated OTP messages. On 2026-10-22 the user completed that authorization for their own test account; a real Gmail-received OTP completed verified sign-in, authenticated team access and logout. See the separate live receipt; this does not connect the desktop application catalog to Gmail/QQ or prove cross-device deployment.

After that separate setup, private service environment can select:

```text
MAIL_PROVIDER=agently
AGENTLY_ALLOW_AUTOMATED_OTP=true
AGENTLY_EXPECTED_EMAIL=the-selected-account@agent.qq.com
AGENTLY_CLI_PATH=/absolute/path/to/agently-cli
```

`AGENTLY_CLI_PATH` is optional; without it, the operator's `agently-cli` on PATH is used. A supplied path must be absolute. Preserve the same `AGENTLY_WORKSPACE` as the chosen CLI authorization context if that installation uses it. The adapter supports macOS/Linux; other platforms fail closed. It does not automate account selection, OAuth login/refresh commands, confirmation-token acquisition or installation. The explicit opt-in is required before passing `--confirmed`; missing opt-in fails before a child process starts.

The inspected official `auth login --help` says the CLI saves its own OAuth credential in the system keychain. No documented option establishes separate keychain storage; `AGENTLY_WORKSPACE` isolation was not verified. This is the mail provider's own authorization, not an existing OpenBot mailbox password. The desktop pilot itself does not read Keychain. Operator authorization must happen through the official provider flow before this adapter can send; the separate live check used official OAuth, without searching existing OpenBot/email passwords or reading the credential store directly.

For every attempt the adapter checks the installed `message +send --help` capabilities, then checks `+me` identifies exactly one primary alias matching `AGENTLY_EXPECTED_EMAIL`. Unknown authorization, a different primary sender or unsupported flags causes a generic failure before sending. The CLI has no `--from` flag in the inspected version, so this adapter requires its primary sender rather than selecting an arbitrary alias. It sends only a fixed Chinese OTP subject/body, one recipient, plain text, and no attachments, CC/BCC, inbox reads or LLM output.

OTP content is kept out of process arguments and logs. A random private temporary directory (0700) contains a body file (0600); `--body-file ./body.txt` is relative to that child's working directory. The file/directory is removed on success, failure, cancellation and deadline. Only one attempt can run at a time, there is no waiting queue, and at most 10 attempts begin per minute. A 10-second operation deadline aborts the CLI; shutdown also aborts active work and waits for temporary-file cleanup. Child processes are invoked with `execFile`, never a shell. macOS/Linux process-tree cleanup uses `/bin/ps` and fixed numeric PIDs because Node `execFile` does not create detached process groups. Mail/identity provider secrets are not forwarded into the CLI environment. The nonsecret `CODEX_CI` marker is preserved when the operator already has it: CLI 1.0.18 selects an agent-specific authorization context from this marker. Live `+me` checks on this Mac established that removing only this marker changed the authorized profile to an unauthenticated context. Complete official login in the same service environment; no credential store is copied or searched by OpenBot.

The adapter never retries uncertain sends or network failures. Exit failure, malformed output, confirmation challenges and unknown send results all fail closed without exposing provider output. `queued:true` means **accepted for queueing**, not confirmed delivery to a mailbox. The returned metadata is `{accepted:true,deliveryConfirmed:false}`; Better Auth consumes the completion only as a delivery request result. Real deliverability, service quotas and account authorization still need a separately authorized live check.

Evidence inspected on 2026-10-22: official npm package `@tencent-qqmail/agently-cli` **1.0.18**, Apache-2.0, and its macOS ARM64 platform package. The npm tarballs were unpacked only in an isolated temporary directory, without global installation. Only `--help` and `--print-output-schema` were run against that official binary using an isolated configuration environment. Its schema documents `+me` as `{ok,data.aliases:[{email,is_primary}]}` and send acceptance as `queued:true`; the adapter accepts that flag at envelope root or under `data`, and rejects confirmation fields in either envelope. Those initial probes performed no account operations. A later user-authorized live check ran official login, checked the primary sender and sent fixed OpenBot OTP mail; Gmail receipt and verified account use are recorded separately.

Official references: [Tencent repository](https://github.com/Tencent/AgentlyMail), [Tencent CLI skill and explicit-confirmation rules](https://github.com/Tencent/AgentlyMail/blob/main/skills/SKILL.md), [npm package](https://www.npmjs.com/package/@tencent-qqmail/agently-cli).

```sh
node --test test/human-team-agently.test.mjs
```

Tests run actual executable child fixtures with synthetic OTPs, never the user's CLI/account. They check opt-in, sender/capability/authorization failure, argument hygiene, private body permissions and cleanup, queue acceptance semantics, no retry, deadlines, descendant cleanup and shutdown cancellation. They do not prove real AgentMail delivery.

## Delivery failure HTTP boundary

Better Auth 1.7.12's `runInBackgroundOrAwait` catches delivery callback rejection and can otherwise return HTTP 200 after a mail provider failed. The identity service therefore wraps every HTTP request in its own `AsyncLocalStorage` delivery state. A failed `sendOTP` is replaced with a generic error, and the checked handler returns **503 / `HT_MAIL_UNAVAILABLE`** with no provider payload or success cookies. Requests run independently; a failed delivery cannot mark another concurrent or later request as failed. This boundary never retries sending. Successful provider queue acceptance still does not establish final mailbox delivery.

All HTTP integrations must use `identity.handler(Request)` or `toNodeHandler(identity)`; the CLI uses that same checked handler. The returned `identity.auth.handler` also delegates to the check. `identity.auth.api` is for trusted internal session operations only: directly calling Better Auth's programmatic OTP-send API bypasses the HTTP delivery-failure guarantee and is not a supported OTP delivery integration. `verify(headers)` continues to use a fresh database session check.

The identity tests include a real Node HTTP bridge with an injected failing delivery sink, a concurrently successful request, subsequent healthy requests, both exposed handler entry points, redacted failure output, and exactly one delivery invocation per request. No real mail provider is involved in this regression test.
