# Codex 原生订阅授权模块

本模块为 OpenBot 管理的 Codex Home 添加官方 ChatGPT plan 授权。用户在 OpenBot 点击 **Continue with ChatGPT**，在系统浏览器完成 OpenAI 同意页；凭据由 OpenBot 自己保存，不读取或复制 Codex/ChatGPT 桌面应用的凭据。

OAuth、加密存储和 Home 关联模块通过主进程宿主接入统一账号入口。统一入口和执行接线采用同一个 `#multi-codex-home-section`、上游 Home 注册表和 ExecutorService 绑定；不得另建登录卡片或第二个 Home 注册表。模块及公共接线的自动回归不能替代实际 App、用户 OAuth、订阅推理和正常重启验收。Google、Kimi、WorkBuddy 不在此次范围。

## 主进程接口

`ChatGPTPlanStore({directory, encrypt, decrypt})` 的加解密回调必须使用 Electron `safeStorage`，先检查 `safeStorage.isEncryptionAvailable()`；不可降级为明文。推荐目录为 `app.getPath('userData') + '.chatgpt-plan'`，与严格业务资料导出隔离。目录为 0700、密文文件为 0600，原子写入、fsync 和独占进程锁保护旋转刷新令牌。不得导出、同步、记录或制作旋转令牌的普通备份。

`ChatGPTPlanAuth({store, openExternal, onChange, stopRequests})`：

| 方法 | 主进程契约 |
| --- | --- |
| `open()` | 获取独占锁、加载自己的密文；必须先等待完成。不会启动模型或浏览器。 |
| `snapshot()` | 只返回账号标签、邮箱、授权状态、首次提示/真实调用标记、Home ID 和登录状态；不含令牌、client ID、subject、授权 URL。 |
| `signIn({accountId?, consent?, homeBinding?, guard?})` | 同一时刻一个登录尝试。重登录复用 issued client ID/host ID，PKCE、state、nonce 每次重新生成。guard 是主进程同步闭包，不可来自 renderer。 |
| `cancelSignIn()` | 关闭本次回调并阻止迟到的令牌写入。 |
| `attachHome(accountId, {codexHomeId,codexHomeIdentity})` | 仅持久化一对一关联，已有关联不可改绑。由下述 Home adapter 执行物理验证后调用。 |
| `accountForHome(homeId)` | 返回 accountId、关联与稳定 authorizationIdentity；无令牌。没有关联返回 null。 |
| `access(accountId, {minimumValidityMs?})` | 只供主进程运行适配器使用。接近到期时串行刷新并先持久化新令牌，返回短期租约。最小有效期默认 60 秒，可指定 0–600 秒；未到允许刷新时刻则报 `CHATGPT_RENEWAL_NOT_READY`。 |
| `assertAccess(lease)` | 检查账号身份、登录代数、有效期和退出/存储故障状态；退出后的旧租约不可复用。 |
| `models(accountId)` | 使用同一账号访问官方 `/v1/models`，保留服务端顺序及 `visibility=list` 项；列表不是实际推理成功证据。 |
| `markUsed(lease)` | 仅在收到真实 `turn/completed` 且状态 completed 后调用；不能在 token/model-list 成功时调用。 |
| `signOut(accountId)` | 禁止新用量，停止该账号的请求，等待并撤销并发刷新后的最新令牌，再清空本地令牌。远端撤销未确认时返回明确状态；保留账号/client/host 映射。 |
| `acknowledge(accountId)` / `manageUsage()` | 首次授权说明确认；打开固定 ChatGPT Usage 地址。 |
| `close()` | 取消回调/网络请求，等待自身操作并释放凭据锁。宿主还须关闭它拥有的所有执行进程。 |

`stopRequests(accountId)` 需要关闭该账号所有 Home 任务、账号服务和终端进程；参数为 null 表示存储故障时停止所有 plan 进程。不可把只取消 UI 当作进程已退出。`onChange` 的订阅异常不会破坏已完成的凭据提交。

## 共用 Home adapter

`ChatGPTPlanHomes({auth, managedRoot, resolveHome, assertOpen, beforeMutation, isHomeBusy, stopHome})` 复用多 Home 管理器的 resolver。resolver 返回 `{id,path,identity,credentialStore}`，ID 是上游 12 位十六进制 ID，identity 为 `dev:ino`，OpenBot 新建的 Home 具有 `credentialStore:'file'`。`assertOpen`、`beforeMutation`、`isHomeBusy` 是同步宿主检查；`stopHome` 是异步关闭和排空。

| 方法 | 行为 |
| --- | --- |
| `describeHome(homeId)` | 返回 `authKind:'native-codex'` 或 `'chatgpt-plan'`，以及受控 Home、账号 ID、稳定授权身份和登录等待状态。存在 plan 关联但 Home 改变时必须报错，不能默认转为 native。 |
| `signIn(homeId, {accountId?,consent?})` | 首次要求 OpenBot 新建、直属 managedRoot、无 native auth 或历史的空 Home；接受上游空 config 注释和空 hooks/rules/skills。授权过程中反复核查 Home 身份。 |
| `attachHome(accountId,homeId)` | 显式把已有 app-owned 注册关联到一个符合上述条件的空 Home。 |
| `prepareRuntime(homeId,{minimumValidityMs?})` | native Home 只返回分类；plan Home 返回 providerArgs、clientInfo、稳定 authorizationIdentity、expiresAt、guard、markUsed，以及不可枚举的 `env.ACCESS_TOKEN`。默认要求至少 240 秒有效期。 |
| `models(homeId)` / `acknowledge(homeId)` | 委托关联账号；需要已完成授权。 |
| `cancelSignIn(homeId)` / `signOut(homeId)` | 只操作指定 Home 的授权；Home 丢失或替换后仍可退出并撤销账号。 |
| `stopRequests(accountId)` | 使用不含秘密的关联快照调用宿主 stopHome，可作为 auth 的 stopRequests 回调。 |

**prepareRuntime 的结果只留在主进程。** 先清除环境中的外部凭据/配置覆盖，再显式加入 `runtime.env`。只将固定 providerArgs 交给 App Server，不接受 renderer 任意 env/argv/base URL。初始化使用该对象的 clientInfo，`name=OpenBot` 与首次注册的 `agent_name_hint=OpenBot` 一致。

plan 专用启动参数同时禁用 `shell_snapshot` / `shell_snapshot_v2`，并在子命令环境中排除 `ACCESS_TOKEN`。本机实际 Codex 0.163.0-alpha.11.2 的默认 shell 快照曾在隔离试验中写出合成令牌；仅加 shell 环境过滤不足以阻止快照在过滤前落盘。不要移除这些参数或仅依据官方 provider 示例忽略这一实测边界。保留 `CODEX_HOME` / `CODEX_SQLITE_HOME` 等隔离变量，避免子命令回到默认 Home。MCP 子进程的显式环境也不得复制 OAuth bearer，不能将 `ACCESS_TOKEN` 加入 MCP 的 `env_vars` 或 HTTP header 环境映射。

**固定 CLI 参数不等于完全隔离已有配置。** 实测 `-c 'mcp_servers={}'` 会保留 Home 的隐式 MCP；shell policy 的 inline table 也会保留底层 `set`。运行宿主应先启动不含 bearer 的检查进程，在 `initialize` 后、任何 thread 操作前用 `config/read({includeLayers:false,cwd})` 读取实际合并配置。只准入固定 provider、关闭的快照、预期 shell 策略和本次宿主 MCP；拒绝额外 MCP、凭据环境映射、shell set、替代 provider auth/URL/header 等覆盖。再启动令牌进程，重核配置及 `thread/start`、`thread/resume`、`thread/fork` 的 `modelProvider`，不匹配则在 `turn/start` 前关闭。此检查由通用运行接线拥有；Home adapter 的物理身份 guard 不能替代它。不得把读取原始 Home config 或空 table CLI 覆盖当作合并配置的核验。

`assertPlanConfig(result, {mcpServers,home,cwd})` 位于 `src/chatgpt-plan-config.js`，接受完整 `config/read` 结果和本次宿主 MCP 描述，返回 `{identity}`。摘要按 JSON key 排序，覆盖有效 config、Home 身份和 cwd，不受 origins 的进程元数据影响；宿主不得保存 config 原文。无 bearer 与带 bearer 两次检查的 identity 必须一致，attach 前还须重核。任何不支持或危险配置都只报固定 `CHATGPT_CONFIG_UNSAFE`，不把秘密或原配置放入错误。它拒绝启动脚本、通知命令、额外 MCP、替代认证/URL/header、遥测导出和其他未经支持的行为配置。宿主还需另行拒绝受控 MCP argv/env 中出现 lease 的实际令牌值（validator 不接收令牌）。

plan 的固定参数也关闭继承的 hooks、plugins、remote plugins、apps、multi-agent 和 skill 自动安装 MCP，以及 login shell 和 analytics。首版只开放经宿主授权的执行工具；多 BOT/Home 的宿主并行运行不受此限制，native Home 原有扩展行为保持原协议。当前准入形状按实际 0.163 App Server 验证；新增配置字段或功能需要明确复核，不能因未来版本输出了未知设置就默认放行。

每次 task turn 使用新子进程即可获得最新令牌。持久会话身份加入 `authKind` 和 `authorizationIdentity`；后者不含旋转 token，也不会随正常续期变化。用户改变账号、Home 或认证方式时不得悄悄接续旧账号的任务。每次派发/审批使用 guard；最后只接受真实 completed 事件。已经派发但没有终态证据时保持现有 unknown-outcome 规则，不自动重试任务。

plan Home 禁止走 native `account/login/start`、读取本机登录或继承其他账号。SuperTerminal 未接同一显式 plan provider/lease 前必须明确拒绝。Home 后续出现 `auth.json` 时阻止执行，不读取或覆盖该文件。

## 统一界面要求

- 在同一账号列表中显示认证来源、账号身份、未授权/等待浏览器/续期失败/退出状态；登录按钮用 **Continue with ChatGPT**，浏览器阶段始终可取消。
- 模型选项来自该账号的 models 接口，切换账号后刷新。登录和 model-list 成功只能显示“已授权”，实际 completed 后才可显示调用已验证。
- 首次 plan 授权成功时说明此类 AI 请求使用 ChatGPT plan/credits，提供“知道了”和管理用量。聊天输入框或模型选择附近显示“使用 ChatGPT 订阅”及管理用量入口。
- 未授权 plan scope 保留已验证身份，显示显式“允许使用订阅”的再次同意入口；不得换用 API key 或默认账号计费。
- 用量上限错误引导到 `https://chatgpt.com/settings/usage`。保留结构化错误代码及 request ID，避免推断总额度已耗尽或猜测重置时间。远端撤销未确认时如实显示并提供该入口。

## 验收与边界

运行 `npm run test:chatgpt-plan-auth`。测试包含真实 loopback HTTP 回调、RSA/JWKS 验签和实际私有磁盘存储；OpenAI HTTP 与加密密钥为受控夹具，**不是实际用户 OAuth、Electron safeStorage 或真实付费推理**。覆盖 PKCE/state/nonce/issuer/audience、身份不符、加密重启、旋转并发、取消、退出、存储故障、Home 替换/污染、稳定运行身份和近到期阻断。

配置准入另运行 `node --test test/chatgpt-plan-config.test.js`。7 项测试使用实际二进制输出形状（`test/fixtures/chatgpt-plan-config.json` 仅替换私有夹具路径），覆盖正常双 MCP、稳定摘要、Home/项目覆盖、shell set、认证和地址覆盖、自动扩展/遥测、未知及畸形配置。与 26 项 OAuth 测试一起运行时共 33 项。

另以本机实际 Codex 0.163.0-alpha.11.2（SHA256 `248ff9873b6fb35124a86bdffa013a09e1bd17f106385124e3dda73e9eb157ad`）做网络隔离、合成凭据的 App Server 试验：`initialize` 和 `thread/start` 在两个独立进程均选中固定 provider；普通 `command/exec` 子 shell 及两个 stdio MCP 子进程均没有 `ACCESS_TOKEN`；退出后检查 69 个 Home 文件未含合成令牌，且无 shell 快照。`command/exec` 仅运行固定的变量存在性判断，并在外层禁止网络的 Seatbelt 内避免嵌套 Seatbelt；业务 thread 保持 workspace-write。未发送 `turn/start`，空 thread 尚无 rollout，因此不能据此宣称真实推理或已有对话续用完成。完整回执在本轮外置证据 `protocol-7t74Zz/receipt.json`，原快照泄漏的失败回执也保留。

配置覆盖补测保留正反例：`protocol-VMSVzE` 证明 Home MCP 的显式 `env_vars` 会收到合成 bearer；`protocol-6UyS9M` 证明空 MCP table 未清除它；`protocol-pVzYig` 证明 shell `set` 仍存在（注入的是另一个固定夹具值，不是 bearer）；`protocol-RfZ2nz` 证明只有旧版 `include_only` 时新过滤策略仍有效。`protocol-so9tSQ` 则在完全不注入 bearer 的实际进程中成功读取合并 Home、已信任项目 `.codex/config.toml` 和宿主 CLI 的配置，等待 1.5 秒没有 MCP 启动。未改本机系统层配置，也未把这些探针等同于完整产品准入实现或实际 OAuth 验收。

加入 validator 和新增固定开关后的 `protocol-4gikre` 在四个实际 Codex 进程中通过两轮“无 bearer 准入 → 合成 bearer 复核”，每轮配置 identity 一致；两项宿主 MCP 均能启动且没有 bearer，子 shell 没有 bearer，67 个 Home 文件无令牌落盘或快照。反例 `protocol-m4oZdq` 使用合并的 Home/项目 MCP 和 shell set，仅启动一个不含 bearer 的检查进程便被 `CHATGPT_CONFIG_UNSAFE` 阻断，没有 thread/turn，也没有注入 bearer。这验证独立模块与真实 binary，公共客户端接线仍须单独验收。

正式交付须分别证明：宿主 IPC/账号入口集成；源码实际 Electron 和 CX Luna 目标页复核；基线更新；酷狼构建及实际包验收；窗口释放后的主线/安装资料核验；真实用户授权、实际订阅推理、正常退出后继续使用。不得将夹具、版本号或另一个候选的测试扩大为这些验收已完成。实际完成范围以绑定源码与产物摘要的交付回执为准。

实现使用现有 MIT `jose@6.2.12` 并将其声明为直接依赖。未复制或嵌入有 NonCommercial 限制的 `@siwc/local`。

官方协议来源：[Sign in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)、[Accounts and sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)、[Codex App Server](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server)、[Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)、[UI/UX guidelines](https://developers.openai.com/siwc/ui-ux-guidelines)。

Codex 环境设置来源：[Configuration Reference](https://learn.chatgpt.com/docs/config-file/config-reference)；实际二进制行为须随升级复验。
