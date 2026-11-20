# DSH BOT 底座的 OpenBot 接入

消费端的 DSH 接入始于 0.9.9 Meta Profile 原生主线 `4fdc4f25d45a9c9f629d467cb03bebc79721bf09`。当前源码固定官方 DSH `0.2.2-rc.5` 与私人底座 runtime `0.6.0`。旧版 `0.2.1-rc.2` 的 profile 使用其保存的版本重新推导并核验完整描述符与修订，再由当前内核运行。选项、修订和已保存描述符保持原样，主动保存新配置时生成新版描述符。 [私人底座源码](https://github.com/Harzva/openbot-dsh)

## 默认执行与每 BOT 环境

API Bot 的空 `harness` 跟随应用默认 DSH；显式 `dsh` 使用 DSH，已有显式 `pi` 继续使用辅助 Pi。环境变量 `OPENBOT_AGENT_ENGINE` 仍是宿主级显式选择。未知内核、缺少模块、环境损坏和执行错误都明确失败，不自动回退 Pi 或重放任务。已绑定的 CLI/ACP 保留原入口。

桌面普通聊天、工具任务、健康检查、文字/浏览器派单、Node、外部执行和渠道回复均通过可信 `createDshHost`。桌面使用实际 `userData/dsh`，Node 使用实际 `home/dsh`；宿主覆盖请求里的根目录、模块、Node 路径和插件目录。Bot 身份来自已保存的真实 Bot，不从提示词推断。无工具聊天传 `allowedTools:[]`，切换内核不增加权限。摘要等内部模型工具调用沿用原用途。

每个 Bot 在首次使用时建立独立持久 profile、HOME、DSH_HOME、工作目录和运行锁；可分别选择插件、能力、工作台与领域任务配置，依赖只读共享。已有配置损坏或目录缺失时拒绝，不覆盖为空配置。选择 Pi 不删除该 Bot 的 DSH 环境。

高级设置复用现有“执行内核”下拉框，默认标明 DeepSeek Harness，Pi 标明辅助选项；不新增另一套界面。开发底层接口可以直接指定可信模块和运行目录：

```js
const { createDshHost } = require('./src/dsh-host');
const host = createDshHost({ rootDir: '/absolute/private/development-data/dsh' });
const result = await host.runAgentTools({
  botId: 'my_bot', messages: [{ role: 'user', content: '完成这份任务' }],
  allowedTools: [], callModel: existingOpenBotModelGateway,
});
```

## 便携打包

私有 runtime tarball 随 `vendor` 固定到生产 lockfile，构建快照、云安装源码与 Docker 都携带该文件；不依赖开发机器路径或 npm 私人凭据。生产依赖在 App 中物理解包，真实 DSH 子进程使用物理 runtime 模块。

DSH `0.2.2-rc.5` 要求 Node `24.9.0` 或更新版本。macOS arm64 包固定独立的 Node `24.22.3`，二进制与 Node.js 官方归档逐字节核验，许可随依赖保留。宿主使用该可执行文件运行官方 SDK 子进程，沿用 JSON-RPC、取消和关闭。普通 Node 宿主使用自己的兼容 Node，其他 Electron 平台尚未完成适配。 [Node.js 官方归档](https://nodejs.org/dist/v24.22.3/)

## 选用 BOT 插件

宿主先审核并批准安装一个插件，将其固定版本、文件摘要和能力声明加入受信任目录，然后显式修改目标 BOT 的 profile。目录支持受信任模块和已审核的 DSH bundle；网上市场条目不会自动安装、导入或执行。

```js
const { BotProfileStore } = await import('/absolute/openbot-dsh/src/index.js');
const catalog = [{
  id: 'identity', version: '0.1.0',
  modulePath: '/absolute/openbot-dsh/examples/identity-plugin.js',
  capabilities: [{ id: 'bot.identity', title: 'BOT 身份', tools: ['bot_identity'] }],
}];
const profiles = new BotProfileStore({ rootDir: runtimeHome, pluginCatalog: catalog });
await profiles.configure({ botId: 'my_bot', plugins: [{ id: 'identity' }] });
const result = await runAgentTools({
  botId: 'my_bot', dshRuntimeRoot: runtimeHome,
  dshRuntimeModule: '/absolute/openbot-dsh/src/index.js',
  dshPluginCatalog: catalog,
  allowedTools: ['bot_identity'],
  messages: [{ role: 'user', content: '核对你自己的身份' }],
  approve: existingOpenBotApproval,
  callModel: existingOpenBotModelGateway,
}, 'dsh');
```

运行时只读取已有选择，不在开始任务时偷偷开启插件或能力。首次缺少 BOT 环境时仍创建空 profile；已有环境损坏或目录缺失会拒绝运行。`allowedTools: []` 继续禁止本轮全部工具；未提供该字段时，保留原有策略的默认工具范围，插件调用仍须审批。

`inspectDshCapabilities(options)` 从 `src/dsh-agent.js` 导出，只读取 profile，返回 BOT ID、环境修订号、插件 ID/版本、能力 ID/标题和工具名。每项能力的 `allowedTools` 表示当前调用范围内获准使用的工具；该目录不代表一次工具操作已经获批。它不会创建环境、改配置或输出模块路径、原始插件配置和凭据。

## 调度与授权

DSH 子进程负责模型与工具轮次，OpenBot 的 `createToolPolicy` 保留实际模型网关、提供方临时历史、工具参数校验、预算、审批、拒绝去重、屏幕观察和脱敏记录。

模型收到 OpenBot 原有工具与这个 BOT 所选插件的实际 schema，并继续受 `allowedTools` 过滤。插件 schema 只从本次 DSH 初始工具清单取得，工具名必须属于 profile 的能力白名单；重名、覆盖内置工具或执行中改变 schema 均拒绝。共享策略新增的 `extraTools` 注册表只属于本轮，不改变全局工具目录。支持的 schema 约束由共享策略递归校验，不支持的约束明确失败。

每个模型工具请求先转换为不带原始参数的内部代理调用，再以唯一 ID 映射回原始请求。因此供应商重复 ID、未知工具及非法 JSON 仍由现有策略核查。插件的 schema、参数、批准、拒绝去重、步骤与错误预算、取消和事件均经过同一 `createToolPolicy`。插件至少按 `confirm` 风险处理，目录声称 `safe` 不会跳过审批；宿主声明的 `danger` 保留，没有审批通道则默认拒绝。

审批通过后，当前代理调用的一次性 `dispatchPlugin` 才通过 DSH 执行真实注册工具。派发票据属于当前 BOT 和本次调用，不能用于另一请求；工具审批与执行串行进行。每 Bot 的持久 profile、HOME、DSH_HOME 和工作目录继续独立。插件是受信任 Node 代码，目录分离及工具审批不等于操作系统沙箱，安装前的人工或宿主审核仍然必要。

DSH 调度会话不接收网关密钥或临时 `reasoning_content`，原提供方协议历史只保留在 OpenBot 当前轮内。公开事件仍由现有工具策略发出，不转发原始 DSH session 事件。DSH 持久会话本身按私人资料管理。

## 每 BOT 工作台与任务适配

可信目录可为能力声明 `taskTypes`，并为插件声明纯 JSON `workbench.panels`。面板通过 `capabilityId` 关联自己的能力，每个 action 仅引用该能力的工具；不接收 HTML、脚本、远程 URL 或前端模块入口。BOT 配置可独立设置工作台标题、`panelIds` 与顺序。

`runAgentTools(options, 'dsh')` 可使用 `dshTaskType`、`dshCapabilityIds`，结合原有 `allowedTools` 生成本轮计划。计划只收窄 profile 已选插件能力；OpenBot 自带宿主工具仍由原有策略管理。`result.dsh.harnessPlan` 提供公开选择条件、能力和 `decisions`；`result.dsh.workbench` 提供对应快照。没有任务注解的旧 profile 保留默认行为，持久文件不因运行而修改。

新增 `src/dsh-workbench.js`：

```js
const { inspectDshWorkbench, runDshWorkbenchAction } = require('./src/dsh-workbench');
const options = {
  botId: 'my_bot', dshRuntimeRoot: runtimeHome,
  dshRuntimeModule: '/absolute/openbot-dsh/src/index.js',
  dshPluginCatalog: catalog, dshTaskType: 'research',
  allowedTools: ['bot_identity'],
};
const view = await inspectDshWorkbench(options);
const result = await runDshWorkbenchAction({
  ...options, workbenchRevision: view.revision,
  panelId: 'identity/identity', actionId: 'show', arguments: {},
  approve: existingOpenBotApproval, signal,
});
```

该示例要求可信 identity 插件事先审核了对应工作台面板。仅有工具不会自动生成任意按钮。公开面板带包含 BOT、插件、面板及 schema 版本的 `stateKey`，供原生 UI 按 BOT 隔离状态；尚未接入实际组件渲染或状态持久化。

读取操作不创建 profile。快照 revision 绑定 BOT、持久 profile、任务与工具范围；任务或宿主工具范围变化时，即使可见面板相同，旧快照也会失效。它用于并发/刷新检查，不是访问授权凭证。宿主仍负责认证 BOT 访问、提供可信目录与批准操作。

action 从宿主重读的当前快照解析真实工具，进入 Agent 时再核对预期修订号；Runner 在运行锁内重新验证 profile 和计划。读取后配置变更、跨 BOT/任务旧快照、动作环境消失均拒绝，动作路径不重建空环境。参数校验、审批、拒绝、预算、审计、取消与插件执行沿用现有策略。按钮路径使用内部确定性调度，不调用外部模型；返回的 `ok` 来自实际工具结果，拒绝或参数错误不会被最终文字掩盖。

此阶段按宿主提供的任务类型选择已授权工具与面板，不自动推断任务类型、安装插件、扩大权限或修改持久 profile。DSH 已装配插件仍可执行启动代码；工具范围收窄不等于动态卸载或操作系统沙箱。

## 每 BOT 垂直任务契约

`src/dsh-vertical.js` 提供 `inspectDshSpecialization(options)` 和 `runDshVerticalTask({...options,taskId,input})`，只读取已有环境。宿主事先通过底座 `configure({...,specialization})` 定义领域、职责和任务的输入/输出 schema、能力、必需工具、成功标准与预算；不会从聊天文本自动授予权限。

垂直任务只开放所声明能力的插件工具，不继承普通聊天的默认宿主工具；调用方 `allowedTools` 可以进一步收窄。输入不合法、必需工具不可用、profile 或计划修订号不一致都拒绝执行。模型消息仅包含宿主审核的任务契约与本次输入；调用仍经过原有策略的审批、预算与取消。

返回 `ok:true` 需要正常完成、全部调用成功、必需工具实际成功调用、最终 JSON 满足输出契约；失败时不给出被拒绝的原始输出。`provenance` 绑定 BOT/profile/task/plan，`quality.schemaValid` 只证明结构；没有配置业务门槛时 `quality.successCriteria` 为 `not independently judged`，配置后还须通过下述质量检查。`execution.toolEffectsPossible` 提示操作可能已产生效果；失败不会回滚工具。

底座 `evaluateVerticalCases({profile,cases,execute,allowedTools,signal})` 用显式的宿主执行回调复跑案例，在首次执行前验证整个案例集。成功案例要求严格 JSON 预期、正常完成及来源一致。报告区分预检拒绝与实际执行，不默认保存输入输出。品牌资料示例包含支持、反驳、资料缺失三条虚构案例，以及结构正确但业务答案错误必须失败的反例。受控模型只验证协议与判断链路，不能代替真实模型的领域评测。

这是任务预适配，尚无基于反馈的自动学习或持久策略更新；原生工作台组件尚未实现。完整契约与示例见私人底座的 `docs/vertical-agents.md`。

## 宿主业务校验与版本对比

0.5 的任务可声明固定版本 `qualityGate:{id,version}`。宿主以 `dshVerticalJudges:[{id,version,assess}]` 显式提供实现；缺少精确版本在插件/模型启动前拒绝。函数不进入持久 profile 或模型消息。未配置门槛的旧任务保持原有行为。

只有执行完整、输出结构合格后才调用 `assess({input,output,task,signal})`。输入/输出/契约不可变；回调可通过宿主闭包访问审核资料，不能从此接口读取完整 profile、凭据或 DSH 历史。每条成功标准必须恰好返回一个 `pass/fail/unknown`。全部通过后 `ok:true`；失败为 `VERTICAL_QUALITY_FAILED`，无法判断或校验异常为 `VERTICAL_QUALITY_UNVERIFIED`，均不返回被拒绝输出。结构状态仍单列在 `quality.schemaValid`，业务判断在 `quality.assessment`。

校验器异常和取消使用通用诊断。通过判定还绑定本次输入/输出内容摘要，验证时重新核对，拒绝其他输入或结果上的旧判定。工具完成后的质量检查取消仍附 `toolEffectsPossible/actionApplied/provenance`，不表示工具回滚。宿主校验器必须配合取消，不自动重试。规则只校验其覆盖的领域事实；工具调用记录不是完整工具输出证明。

底座报告 schema 2 记录有序案例集指纹、profile/task/plan 与校验器版本、报告内容指纹，默认不保存原始输入输出。`compareVerticalReports({baseline,candidate})` 只比较同一 BOT 的同一案例集，逐项列出改善/退步；无退步且候选全部通过才 `eligibleForReview:true`。它不切换配置或部署。完整示例见私人底座 `docs/quality-gates.md`。

## 验证

安装独立底座依赖后运行：

```sh
OPENBOT_DSH_TEST_RUNTIME_MODULE=/absolute/openbot-dsh/src/index.js \
  node --test test/dsh-runtime-integration.test.js test/dsh-marketplace-integration.test.js test/dsh-workbench-integration.test.js test/dsh-vertical-integration.test.js test/dsh-brand-factcheck-evaluation.test.js test/dsh-quality-integration.test.js test/dsh-brand-quality-evaluation.test.js
```

测试只使用本地模型夹具与临时目录，实际启动官方 DSH 子进程，覆盖批准和拒绝的文件工具、重复提供方调用 ID、未知工具与非法参数、步骤预算、双 Bot 隔离、模型等待取消、运行时超时后的晚审批拒绝及已有描述损坏不覆盖。每个宿主回调期间都会把 DSH 请求的取消信号转发至 OpenBot 策略，回调结束即移除监听；运行时自己的超时或断线也会中止正在等待的审批。进行中的取消通过停止底座子进程与中止宿主回调完成；这不等于已经适配 ACP 的会话恢复、关闭或跨设备控制协议。

原有 9 项集成测试继续保留；新增本轮独立工具注册表校验、A 启用/B 禁用的真实身份插件执行、批准/拒绝与重复调用审计、显式工具范围和禁用能力限制、执行中插件派发取消。复核曾发现运行时自己的超时未取消宿主审批等待，已用逐请求信号转发修复；“超时结束后再批准，写入仍为零”的回归继续保留。描述损坏、工作目录缺失和已有环境缺少描述均不会被自动空配置覆盖。

既有 26 项覆盖包含 9 项工作台/任务适配测试、插件 schema 私密资料拦截、启动错误脱敏，以及一条 format-1 索引 → SRI 校验 → 真实 npm 安装 → 准入目录 → 标准 DSH bundle → BOT A 审批执行/BOT B 停用的端到端测试。网络响应、插件与模型为受控本地夹具，npm 安装与 DSH 子进程真实执行，没有调用真实模型或原生 Codex。

此前46项插件、工作台、垂直任务与质量检查继续保留。0.6新增默认内核、可信宿主覆盖、实际渠道与 Node 接线、物理解包及 Electron 兼容 Node 验证。真实原生 Electron 验收验证默认 Bot 流式聊天、第二 Bot 隔离、显式 Pi、工具路线及健康探针，使用自有回环模型网关。

底座自身127项测试与原生接入的独立证据分别记录在私人底座 `docs/verification.json` 和 `docs/dsh-core-verification.json`。App 构建、包内实际执行、UI 及安装状态必须以独立交付回执为准，不能仅凭源码版本号判断。原生保护基线仍为 `openbot-native-ui-20261020-bot-directions`，68项资源摘要 `faccfd681d116d37e120406a6e9abe207a14ba2e70359769f92ec625a66cf1a6`。


## 与 Meta Profile 配置迁移衔接

保留0.9.9主线的原有确认、双文件事务、启动恢复和封闭执行语义。Meta Profile v1支持DSH内核选择并实化应用默认，显式Pi保留；导入避让实际dsh目录下所有既有身份，即使Bot已从列表删除，也不让新Bot接管旧profile、插件配置、workspace或会话。

v1尚不包含私有DSH自定义插件/能力/工作台/领域任务声明。桌面及Node导出在写文件前核查全部已有Bot的DSH描述，包含当前选择Pi的Bot；发现自定义配置或无法安全核实时拒绝，不产生丢配置的便携包。只有默认空配置或未创建环境可以迁移内核选择。运行目录/模块路径/凭据/历史不进入Meta Profile；未来完整Harness迁移需另行定义安全格式和事务。
