# 统一执行器目录与预检

当前能力核对：2026-10-31。主线已有统一目录、`ExecutorService` 准入与持久绑定、`ExecutorDispatch` lease、任务板、CLI/ACP、Codex App Server 与多 Home。用户日常可在 OpenBot 提交任务，由宿主启动已安装且已授权的执行器，无需逐个打开 CLI 窗口；安装、原生登录、浏览器授权和系统权限仍按适配器要求完成。**本版没有实现自动 Harness Router / 模型路由**；现有主 Bot 派单使用接收 Bot 的已保存绑定，JEV/classifier 的 routing 仅为建议。后续范围见[统一入口与路由路线](harness-routing-roadmap.md)。

本页以当前源码说明能力，以带日期的回执说明验收范围。`available`、程序发现、协议握手、认证、模型列表、真实任务完成是不同证据；不将固定模型回包或协议夹具当成真实账号验证。

| 当前能力 | 已接通范围 | 主要代码与说明 |
| --- | --- | --- |
| 统一绑定与派发 | 目录预检、绑定 revision/generation、执行 lease、任务终态；重启悬空运行标为 unknown，不自动重放 | `src/executor-catalog.js`、`src/executor-service.js`、`src/executor-dispatch.js`、`main.js` 的 TaskBoard runner |
| Codex App Server | 独立 Home 账号服务、BOT/工程会话绑定、原生 thread start/resume/fork、审批与 turn 终态 | `src/multi-codex-home-manager.js`、`src/codex-home-runtime.js`、`src/codex-app-server.js`；[多账号](multi-codex-home.md)、[原生连续会话](native-codex-continuity.md) |
| ACP 配置与认证 | 显式初始化、调用已广告的非 terminal 登录方式、协商模型选项与配置回读；持久会话按能力恢复 | `src/executor-configuration.js`、`src/agent-runtime.js`、`src/agents.js` 的 AcpClient |
| WorkBuddy / CodeBuddy | 两个独立执行器；分别解析配套程序、配置与原生登录，WorkBuddy 含实际 App 配套启动路径 | `src/agents.js`、`src/buddy-launch.js`；[真实接入与验收范围](buddy-network-integration.md) |
| 对外 Bot API / MCP | 本机 API Bot 的受限文字服务；当前拒绝 CLI/ACP、远端 Bot 等不支持发布的对象 | `src/bot-service-manager.js`；不会把全部原生工具自动变成外部 Harness API |
| Owner CLI 桥（openbot 命令） | 已实现（源码 1b6730e7，未随正式包安装）：loopback+token，指定 Bot 派真实文字任务，默认沿保存绑定走 dsh 内核与 provider API；纯文字门面与可用性检查复用外部服务规则 | `src/cli-bridge.js`、`bin/openbot`、[cli-bridge](cli-bridge.md)；两进程 CLI 实测待真实桌面复验 |
| CLI 桥 MCP server（stdio） | 已实现：openbot_bots/dispatch/task/cancel 四工具，复用桥 token 与 scope | `bin/openbot-mcp`、`src/cli-bridge-mcp.js`；协议经 InMemory 实测，真实 stdio 子进程待桌面复验 |
| CLI 桥授权打通 | 已实现（单向）：已发布 grant token 在桥上按其 scopes+唯一 Bot 生效，owner token 全权；对外发布面不认 owner token | `BotServiceManager.grantAuthorizations()` 只读索引 + 桥 principal 强制；审计字段 authKind/grantId |
| @openbot/cli-sdk | 已实现（0.1.0 private 未发布）：零依赖 Node 客户端，懒连接，全接口 | `sdk/cli/`；发布随公开窗口 |

旧 0.10.27 目录整合的来源与验收保留在[历史回执](unified-executors-verification.json)。下方 2026-10-21 的发现表和测试计数均是当时证据，不是 2026-10-31 对所有程序与账号的复验。

## API 执行内核

| 稳定 ID | 入口 | 模型与认证 | 工具、上下文与停止 |
| --- | --- | --- | --- |
| `dsh` | `agent-driver.runAgentTools` → `dsh-agent.runDshAgent` | 宿主配置的 API 模型与连接；默认内核 | DSH 调度，OpenBot 保留模型 transcript、策略与副作用；通过宿主 signal 停止 |
| `pi`（Pi Agent Core） | `agent-driver.runAgentTools` → `pi-agent.runPiAgent` | 宿主配置的 API 模型与连接；Pi SDK 不自行请求厂商 | `@earendil-works/pi-agent-core` 负责临时调度，原始工具调用仍经过 OpenBot policy；宿主 signal 停止 |
| `legacy` | `agent-driver.runAgentTools` → `tools.runToolLoop` | 宿主配置的 API 模型与连接 | 既有 OpenBot 工具循环、策略和取消 |

这三项是工具任务的调度内核，不是模型供应商。普通文本聊天是否进入工具循环由现有宿主执行路径决定。工具能力仍需宿主授权；目录中的“可用”仅表示内置入口存在。跨轮上下文由宿主提供，不恢复 Pi/DSH 的私有调度会话。`pi` 与下表 `agent:pi` 是两个不同执行器，不能合并 ID 或认证状态。

## 本机执行器

以下“新绑定”同时适用于通过统一目录的新建和显式切换。已保存的协议继续使用；没有显式协议的旧 Bot 按原 `agents.js` 默认解释，不因目录升级而迁移。ACP 失败不会回退到 CLI。

| 稳定 ID | 程序 | 已声明的 ACP 参数 | 新绑定 | 现有 CLI 入口 |
| --- | --- | --- | --- | --- |
| `agent:codex` | `codex` | 无；另有 `app-server` 原生协议 | 工程 Thread 默认 App Server；历史 CLI 绑定只保留兼容 | `exec --json --skip-git-repo-check --sandbox workspace-write --color never -`，stdin（仅旧绑定） |
| `agent:claude` | `claude` | 无 | CLI | `-p --output-format stream-json --verbose`，stdin |
| `agent:gemini` | `gemini` | 无 | CLI | `-p {prompt} --output-format json` |
| `agent:kimi` | `kimi` | `acp` | ACP | `-p {prompt} --output-format text` |
| `agent:qwen` | `qwen` | `--acp` | ACP | `-p {prompt} --output-format stream-json` |
| `agent:grok` | `grok` | 无 | CLI | `-p {prompt} --output-format streaming-json` |
| `agent:agy` | `agy` | 无 | CLI | `--output-format stream-json --print {prompt}` |
| `agent:pi`（Pi CLI） | `pi` | 无 | CLI | `-p --mode json`，stdin |
| `agent:opencode` | `opencode` | `acp` | ACP | `run {prompt}` |
| `agent:cursor-agent` | `cursor-agent` | 无 | CLI | `--print --output-format stream-json {prompt}` |
| `agent:goose` | `goose` | 无 | CLI | `run -t {prompt}` |
| `agent:copilot` | `copilot` | `--acp --stdio` | ACP | `-p {prompt}` |
| `agent:amp` | `amp` | 无 | CLI | `-x {prompt}` |
| `agent:aider` | `aider` | 无 | CLI | `--message {prompt} --yes --no-stream` |
| `agent:codebuddy` | `codebuddy` | `--acp` | ACP | 无 |
| `agent:cline` | `cline` | `--acp` | ACP | 无 |
| `agent:workbuddy` | WorkBuddy App 配套执行器 | `--acp` | ACP | 无 |

`agent:agy` 的显示名称为 Antigravity CLI。`agent:codebuddy` 是独立 CodeBuddy Code，`agent:workbuddy` 使用 WorkBuddy App 配套执行器，二者不能互代。WorkBuddy 的配套执行器接入不等于接管其 Desktop 当前任务。Codex `app-server` 已接入任务与持续会话，是独立协议而不是 ACP；工程 Thread 的新 Codex 绑定默认使用 App Server，既有 CLI Bot/Thread 不会因目录更新自动迁移，仍按已保存协议运行。App Server 不可用、预热失败或原生 Thread/Turn 失败时不会静默回退到 CLI/ACP/API。未声明 ACP 的预设不能根据品牌猜测启动参数。OpenAI 官方在核对日另将 app-server 命令与 WebSocket 传输均标为实验性、不支持生产工作负载；本地已集成不等于上游承诺生产支持，见[官方 App Server 文档](https://learn.chatgpt.com/docs/app-server)。

认证使用所选原生配置或明确绑定的 Home。目录发现的认证状态为 `unknown`；`detectAgents` 只查程序并运行有界 `--version`，不会登录。当前宿主已通过 `ExecutorConfiguration` 提供显式 initialize/authenticate：只允许选择对端实际广告且非 `terminal` 的登录方式，不在发现时偷偷认证。Codex 多 Home 另有原生登录及账号检查入口。认证状态、当前账号身份和一次真实模型任务结果仍需分别确认。

## 历史逐执行器证据（2026-10-21）

发现列来自 13:33:22 UTC 的安装发现快照（原回执路径 `native-mainline-evidence/20261021-unified-executors/installed-executors.json`），仅描述当时 PATH。实际程序列来自随后独立环境的原生运行回执（原路径 `native-mainline-evidence/20261021-unified-executors/native-local/2026-10-21T14-19-23-365Z-bbd151/result.json`）；Claude 使用原型目录中已经安装的官方程序，不与前一快照的 PATH 结果混写。原外部回执文件不随当前仓库提供；本页保留路径用于历史追溯，不把不存在的相对路径显示成可访问链接。`未验` 表示当时该轮没有该层级的通过证据。

| 执行器 ID | 程序发现 | 实际 API 框架 + 固定模型回包 | 该程序的协议夹具 | 已安装程序 + 本地模型夹具 | 真实账号/托管模型 |
| --- | --- | --- | --- | --- | --- |
| `dsh` | 内置入口 | 通过 | 不适用 | 不适用 | 未验 |
| `pi`（Pi Agent Core） | 内置入口 | 通过 | 不适用 | 不适用 | 未验 |
| `legacy` | 内置入口 | 通过 | 不适用 | 不适用 | 未验 |
| `agent:codex` | 检出 0.149.0 | 不适用 | 未单独验 | CLI 通过，2 轮 | 未验 |
| `agent:claude` | 当时 PATH 未检出 | 不适用 | 未单独验 | 专用路径 2.1.306，CLI 通过，1 轮 | 未验 |
| `agent:gemini` | 当时 PATH 未检出 | 不适用 | 未验 | 未验 | 未验 |
| `agent:kimi` | 检出 2.0.0 | 不适用 | 未验 | 未验 | 未验 |
| `agent:qwen` | 当时 PATH 未检出 | 不适用 | 未验 | 未验 | 未验 |
| `agent:grok` | 检出 1.0.60 | 不适用 | 未验 | 未验 | 未验 |
| `agent:agy` | 检出 1.4.3 | 不适用 | 未验 | 未验 | 未验 |
| `agent:pi`（Pi CLI） | 检出 1.1.0 | 不适用 | 未验 | 未验 | 未验 |
| `agent:opencode` | 当时 PATH 未检出 | 不适用 | 未验 | 未验 | 未验 |
| `agent:cursor-agent` | 当时 PATH 未检出 | 不适用 | 未验 | 未验 | 未验 |
| `agent:goose` | 当时 PATH 未检出 | 不适用 | 未验 | 未验 | 未验 |
| `agent:copilot` | 当时 PATH 未检出 | 不适用 | 未验 | 未验 | 未验 |
| `agent:amp` | 当时 PATH 未检出 | 不适用 | 未验 | 未验 | 未验 |
| `agent:aider` | 当时 PATH 未检出 | 不适用 | 未验 | 未验 | 未验 |
| `agent:codebuddy` | 检出 2.161.0 | 不适用 | 未验 | 未验 | 未验 |
| `agent:cline` | 当时 PATH 未检出 | 不适用 | 未验 | 未验 | 未验 |

共用 ACP/CLI 层另有 `native-protocol-fixture` 证据：实际 Node 子进程运行 `test/fake-agent.js`，测试专用 ID 为 `agent:owned-acp`、`agent:owned-cli`；不是上述任一厂商的握手、模型、工具或账号验收。当时 WorkBuddy 尚无已接入 ID；该历史夹具不能作为后来 WorkBuddy 接入成功的证据。

实际官方程序运行完成 Codex → Claude → Codex，五项检查通过、三次本地模型请求、三个不同会话、三个进程均以 0/null 退出；同 Bot 上下文、文件和绑定代次保持。模型服务是确定性 loopback 夹具，没有厂商账号、原生工具调用或 ACP 运行。详细范围见[实际程序验证说明](native-executor-verification.md)。合流后重跑回执为 `native-local/2026-10-21T14-19-23-365Z-bbd151/result.json`（5/5），有本次相关源码摘要，不替代最终包验证。

## 模型、工具与会话的实际边界

- 模型：API 执行器使用宿主解析的有效模型；CLI 原生默认可为空，Codex CLI 和批准 manifest 的 `cli-flag/modelFlag` 可显式指定模型。Codex App Server 使用线程配置并可查询模型。ACP 已支持按会话 `configOptions` 选择模型：`AcpClient.configureModel` 要求唯一且包含目标值的模型 select 项，设置后回读 `currentValue`，不匹配则失败。当前 UI 不等于支持任意 mode/reasoning 配置；未广告、歧义或未回读确认的能力不能当成已生效。
- 工具：本机原生工具权限由各 CLI/协议与宿主审批共同约束；OpenBot 不是第三方程序的操作系统沙箱。宿主 MCP 注入按执行器、协议、适配器声明及各能力授权实施，不能从“支持MCP”推导获得全部浏览器、设置、手机或桌面工具。自定义适配器声明能力不自动获得内置 ID 专用注入实现；目录能力不绕过工作空间和资源归属检查。
- 普通 CLI 路径：每轮新进程，上下文由本次 prompt 提供；该路径没有通用原生 resume。Codex App Server 是另外的已接入持续会话路径，不能被此限制概括。取消会停止本次拥有的进程组并等待清理。当前非文本预设依赖已知 JSON 事件解析，不保证任意程序版本的输出兼容。
- ACP：`AgentRuntime.run` 按 `sessionKey` 串行化；当前进程会话可复用。重启后只有 `initialize.agentCapabilities.loadSession === true` 才尝试 `session/load`，恢复回放不重复送给调用者。配置、真实程序身份、cwd、部分登录目录或 MCP 租约变化会创建独立会话。恢复失败可新建会话，但一次 prompt 不自动重试，不跨协议重派。
- ACP 取消：发送 `session/cancel`，取消待处理权限确认并关闭自有子进程。`agents.runAgent` 的直接调用一直是一次性 ACP 会话；必须通过 `AgentRuntime.run` 才有持久会话语义。声明 `sessions: oneshot` 的自定义适配器同样不保存或恢复会话。
- JSON 扩展：复用 `AgentAdapterStore` 的原生审核、重新读取与摘要核验，以及 `agent-adapter-manifest` 的纯 JSON、命令/参数校验。目录只消费已经注册的 runtime specs，不接收 renderer 提供的路径、参数、环境或安装指令。

## 后续真实接入证据

- Codex 原生接续见[连续会话说明](native-codex-continuity.md)：真实 fork/resume 样本、writer 占用拒绝、程序版本与正常退出分别记录。原生恢复失败不静默换二进制或新会话。
- WorkBuddy 最新纠正包与正式安装见[接入说明](buddy-network-integration.md)的 2026-10-31 closeout：真实 Kimi K3 回包、provider 稳定与 session 复用已单列；早期失败及合成协议检查保留。不能外推所有广告模型额度。
- 本页文档更新未新跑厂商账号/模型，不改变上述回执边界；其他执行器不能借用这两项证据宣称已验。

## 共用接口

```js
const { ExecutorCatalog } = require('./executor-catalog');
const catalog = new ExecutorCatalog({ runtime: agents, env, checkApi, resolveApiBinding });
const listing = await catalog.list();
const description = catalog.describe('agent:kimi');
const selected = await catalog.preflight(
  { executorId: 'agent:kimi', model: '', transport: 'acp' },
  { purpose: 'switch', bot }
);
const current = catalog.bindingForBot(bot);
```

`describe(id)` 返回冻结的静态描述：`id/kind/name/description/transport/transports/authentication/verification/capabilities`；本机条目另有各已声明协议的 `transportCapabilities`。未知 ID 抛 `BOT_EXECUTOR_UNAVAILABLE`。`list()` 保持创建接口形状 `{ok, defaultExecutorId:'dsh', executors}`，每行增加 `available`，本机另有 `detection`，不暴露程序路径和环境。API `available:true` 不表示连接已经认证。

`preflight({executorId, model?, transport?, codexHomeId?}, {purpose:'create'|'switch'|'run', bot?})` 只接收上述四个白名单选择字段，先快照输入，再检查所选协议和模型，最后重新发现本机程序并检查实际可执行普通文件。未知协议、目录改变、程序删除和不支持的模型均失败，不选择另一个执行器。空的宿主 PATH 不会借用真实进程 PATH。

成功返回冻结的执行描述；除 `{id, kind, transport, harness, agent, model, capabilities, executableIdentity?}` 外，独立 Codex Home 可包含可信宿主使用的 `codexHome`，AG-UI 可包含连接描述。API 的 `transport:null`、`agent:null`，`model` 是模型 ID。本机的顶层 `model` 是执行器 ID（兼容现有 Bot 字段），真正的模型覆盖在 `agent.model`；`agent` 还包含 `id/name/transport/acpSupported`。本机 `executableIdentity` 包含 realpath 和 `dev/ino/size/mtimeMs`，只供可信宿主核对，不是 portable 配置，也不包含凭据。

`purpose:'run'` 且提供 `bot` 时，省略的模型和协议取宿主投影；显式请求或已持久化 API 绑定与当前有效投影不同会抛 `EXECUTOR_BINDING_CHANGED`。独立函数 `executorBindingFromBot` 只投影冻结的 `{executorId, model, transport?}`；缺失 API harness 默认 `dsh`，也可传 `{defaultEngine}`。实例方法 `bindingForBot(bot)` 对 API Bot 另支持可信同步钩子 `resolveApiBinding(botSnapshot) → {executorId, model}`：宿主用已有 `describeAgentDriver` 与 `botApiSettings/config.effective` 解析旧默认内核、继承模型，保留 `OPENBOT_AGENT_ENGINE` 的既有语义；只接收三个 API ID，拒绝异步返回、原生协议和额外字段，不修改 Bot。原生绑定不经过此钩子。钩子不返回密钥，不能借解析有效设置静默覆盖已有绑定。

以上投影和预检不执行存储事务、审批或取消，也不授予权限。发布 API 的外部会话和团队空间实例有各自权限、上下文及持久化边界，不能直接复用个人聊天的租约或记忆。

可选可信钩子 `checkApi({executorId, model}, {purpose, bot})` 可复用宿主已有连接校验；抛错或返回 `false/{ok:false}` 会拒绝，钩子回执不会复制到结果。未提供钩子时只检查已知内核与有效模型，不宣称连接认证或模型可用。

预检成功后，调用方仍需在实际提交/派发边界重新核查 Bot revision、运行中状态和权限。程序也可能在预检后变化，不能用预检结果替代 `beforeExecute`。现有工作空间 `protectWorkspaceBindings`、`assertWorkspaceDispatch`、`AgentWorkspaceService.validateNative` 固定协议和机器绑定；统一切换不得通过普通 renderer save 改写它们，也不能只改 `bot.agent` 留下失配的 `workspaceBinding/agentWorkspaceProfile`。

## 历史模块验证（2026-10-21）

`node --test test/executor-catalog.test.js`：已记录 17/17 离线用例通过。覆盖 19 个 ID、Pi 区分、六个 ACP 新绑定、显式 CLI、无回退、API 校验钩子、模型与 MCP/恢复能力限制、旧绑定保持、继承模型/默认内核、显式绑定漂移拒绝、发现失效/错误 ID/不可执行文件、symlink 真实身份、输入与适配器变化、发现期间目录快照、恶意字段/accessor、空 PATH。仅使用临时普通文件与注入发现函数，没有运行厂商程序、登录真实账号或启动 App；这不是产品交互和打包验收。

`node --test test/executor-integration.test.js`：服务集成 3/3 通过，首轮两项通过后新增双 Bot 并发一项，最终完整三项通过，无本套件失败。使用实际 `ExecutorCatalog`、`ExecutorService`、`Store`、`createExecutorCheckpoint`、`AgentRuntime` 和 `agents.runAgent`：

1. 同一个 Bot 按 DSH → Pi Agent Core → ACP 夹具 → CLI 夹具 → DSH 完成五轮；从同一 `handoff.txt` 读取前轮内容并继续写入，checkpoint、revision/generation 与真实产物相符，原 Bot 身份、消息、记忆和主 Bot 设置保留。期间第二个 Bot 的状态与文件摘要保持；随后它用实际 legacy 内核独立读写，第一 Bot 不变。
2. 实际 ACP prompt 已提交后停止，等待对应子进程退出。夹具已写入的部分文件效果保留为 `unknown`；重新打开 Store/AgentRuntime 后禁止自动重跑与切换，显式核查记录后才允许继续；新的 legacy 回合读到实际保留文件。
3. 两个 Bot 并发通过 ACP 夹具执行，各有不同 PID、sessionId、cwd、文件和上下文。切换其中一个只关闭它的进程，另一个仍存活且状态不变；重启关闭余下进程且不重放任务。

证据分为 `actual-api-framework` 与 `native-protocol-fixture`。实际使用已固定依赖的 DSH、Pi SDK 和 legacy 调度内核，共五个 API 工具回合、15 次确定性 `callModel` 回调；工具通过真实 OpenBot policy 读写隔离 Store。五个原生回合使用真实 Node 子进程运行既有 `test/fake-agent.js` 协议夹具，配合本测试临时 bootstrap 做确定性文件效果；程序发现也运行本机 Node `--version`，没有使用厂商 CLI 账号。派发使用预检的 `executableIdentity.path` 并复核 stat，子进程只接收隔离 HOME 和测试环境。临时目录和自有子进程均在测试结束清理。

以上两个测试套件是服务层和框架/协议的集成证据；固定模型回调与 `checkApi` 测试钩子不验证真实 API 连接，原生夹具不认证厂商 ACP/CLI 能力。两套件没有启动 App、操作真实账号或联网调用模型。实际程序运行单列于上表；源码 UI 尝试、最终合流 UI、打包和安装也分别记录，不以这些模块结果替代。

记忆与任务交付边界见[实现与操作说明](unified-executors-implementation.md)和[记忆模块](executor-memory.md)。当前主进程将原生记忆 facade 用于受 guard/signal 保护的摘要检查点；正文仍来自原有宿主上下文组装。Hy 仅是可注入模块适配器，默认关闭，没有 UI 后端切换或自动投影。

## 历史候选的恢复限制（2026-10-21）

DSH runtime 0.6.0 的执行锁没有可核实的 PID 元数据；App 异常退出后锁可能保留。本候选在预检阶段返回 `DSH_RUNTIME_LOCKED`，保留原绑定、文件、插件工作目录与锁，不自动删除锁或复制工作目录来绕过。核查未知结果后，用户可以显式选择 Pi 等其他可用执行器继续同一 Bot；这不是自动降级。恢复原 DSH 环境仍需单独核查旧运行。此限制已在实际 Electron `ui-attempt-8-en/result.json` 中复现，且显式核查后选择 Pi 继续已通过。

停止或超时后仍未结束的模型、工具和本机子进程会继续阻止接续。人工核查也不能绕过同一进程内尚未结束的操作。已发布 API 会话保留自己的权限与记录，只校验统一绑定一致性，不复用桌面私人会话与记忆。

当前重启与停止的共同底线仍是：已提交且结果不明的执行保留 unknown，不以换 Harness、账号或模型为由自动重放。账号与会话连续性需要由具体适配器核验，自动路由尚未实现。
