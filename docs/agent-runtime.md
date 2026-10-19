# Agent 执行内核的选择

当前：0.10.1 保留已安装的 DSH 默认 API 内核、显式 Pi/legacy 选择与每 Bot 独立环境；CLI/ACP 保留本机执行入口。智能体工作空间 Bot 固定其本机 CLI，模型/强度与额度通过该适配器核验，并在同一聊天、派单、渠道和健康入口执行。见 [工作空间说明](agent-workspace.md)、[DSH 接入](dsh-runtime-integration.md)和[实际安装回执](agent-workspace-verification.json)。

以下 0.0.3 部分是历史选型与实现约定；结果见 [0.0.3 验收记录](../releases/0.0.3-verification.json)。

## 历史 0.0.3 决定

桌面端 API 工具任务通过 `src/agent-driver.js` 选择执行内核。每 Bot 的 `harness` 可选择 `pi`、`legacy`，留空跟随应用默认。0.0.3 默认接入 Pi Agent，保留显式选择的旧工具循环作为兼容路径。运行失败不自动切换内核或重跑任务。

采用固定版本的 `@earendil-works/pi-agent-core`，由 Pi 调度模型与工具轮次。OpenBot 的模型网关继续处理两家现有服务的协议、系统代理、请求取消和 DeepSeek `reasoning_content`；`pi-ai` 为 Pi 提供消息与事件基础。本轮不同时重写整个模型网关。

Pi 工具执行配置为串行。不同 Bot 可以并行工作。同一模型回复中，每个屏幕最多执行一个有效且获准的点击、输入、按键或滚动；后续输入返回 OBSERVATION_REQUIRED，不执行、不再次授权，待模型看到新画面后再决策。不同屏幕互不占用该限制。此限制防止同批盲操作，不构成跨轮动作恰好一次的保证。

## 保存的模型配置

0.6.2起，普通API聊天、工具轮次和API健康检测统一在主进程解析模型：Bot明确填写的模型优先，留空继承所选命名连接的默认模型。renderer发送的模型和温度不替代已保存配置；缺少有效模型时拒绝请求，不靠网关的grok-4默认值补造选择。

工具轮次开始时固定模型、温度、地址和凭据，中途修改配置只影响后续轮次。执行审计、完成事件和持久回复记录本轮实际模型。CLI/ACP与摘要模型保留各自入口和规则，不自动切换框架。

## 归属不变

| 责任 | 持有方 |
| --- | --- |
| 单次任务中的模型与工具调度 | Pi 驱动；兼容模式使用原有循环 |
| 可用工具、参数校验、审批与拒绝去重 | OpenBot 共享工具策略 |
| 步数、连续错误、重复调用、超时与取消 | OpenBot 共享策略和驱动契约 |
| 屏幕归属、控制权代次、接管后停止旧输入、交还后新观察 | OpenBot Computer Use |
| 身份、长期记忆、派单、配额与审计 | OpenBot 常驻 Bot 和组织层 |

纯 API 聊天和独立的 CLI/ACP 执行器保留原有路径；接入 Pi 不代表所有聊天都转成编码任务，也不自动给 CLI/ACP 开放桌面工具。

## 为什么本轮先接 Pi，同时保留 DeepSeek Harness 方向

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 是应当认真评估的方案。它基于 Cordis 的插件组合方式，将会话、工具、Agent 契约和执行循环拆成可替换部分；[核心包说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/core/README.md)列出了这些边界。

DSH 也不是只能运行 DeepSeek 模型。[模型适配包](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/README.md)包含 `llm-pi-ai`，可通过 Pi 的模型目录与协议接入其他服务。DeepSeek 模型 API、DeepSeek Harness 和 Pi 执行内核是不同选择。

本轮先接 Pi 的依据是改动范围：可以在现有 Electron 应用中替换执行调度，同时保留 OpenBot 已验证的持久状态、模型网关和工具策略。DSH 的会话、插件生命周期、工具管线与当前系统存在职责重叠，适配时需要明确由谁持有状态、执行审批和恢复任务。这是本轮工程范围的取舍，尚未做两种内核的性能或能力优劣结论。

后续可以为 DSH 实现另一个 `AgentDriver`，也可以按需复用其插件机制。当前尚未接入、安装或验收 DSH 驱动。官方仍将 DSH 标记为开发者预览并提示兼容性可能变化，适配时须固定依赖并单独验收；参见[官方 README](https://github.com/deepseek-ai/deepseek-harness)。

## 兼容路径与升级

- 默认：桌面工具任务选择 `pi`。
- 显式兼容启动：`OPENBOT_AGENT_ENGINE=legacy npm start`。此选择只影响后续任务，不恢复或重跑已中断任务。
- 未知内核报错，不默默降级；Pi 加载或运行失败也不自动走旧循环。
- 内核及版本保存在工具轮次的审计元数据中，旧审计记录继续可读。
- OpenBot 保留自己的常驻内核；Pi 只作为轻量 Adapter 接入。适配器版本与上游框架版本分别记录：本轮 Pi 框架固定 1.3.0，适配器为 0.1.0。
- 当前版本随 App 分发固定依赖，升级框架须更新锁文件、通过契约与最终包验收，再交付新版本；没有运行时在线更新或多版本安装管理器。后续 Harness 市场将提供版本与兼容性管理，不能直接把上游最新版本热替换进在途任务。
- Pi 使用 ESM，Node 需求提升至 22.19+；OpenBot 的 CommonJS 主进程通过适配入口加载。分发包须带固定版本的运行时依赖与许可。

## 健康与可分配组合

框架安装成功不等于可分配。健康组合必须同时证明所选模型或订阅能请求、所选框架能执行最小任务。每 Bot 的模型、服务、Harness 与版本分别参与检测标识；更改模型、服务凭据、框架或适配器版本后，不沿用旧组合的健康结论。

检测由用户主动触发，会使用少量服务额度。API 路径通过所选 Pi 或旧循环发起一次无工具的校验串任务；已绑定 CLI/ACP 且未开启 API 工具时，通过实际执行器在临时目录完成最小任务，ACP 权限请求拒绝。CLI 已安装、版本探测或账号文件存在均不作为订阅可用的证据。

状态区分未检测、检测中、已验证可用、不可用、需重新检测。检测结果只对当时组合有效，30 分钟后过期；查看缓存不发送模型请求。结果、时间与已报告用量存于私有 `agent-health.json`，不存凭据、提示词或回复正文。健康结果不授予工具权限，也不能代替视觉工具等具体能力的兼容验收。

## 验收要求

通过实际 Pi SDK 验证工具循环、串行执行、步数与错误终止、授权拒绝和去重、未知或非法参数、模型/工具/审批取消与超时、两轮隔离，以及临时推理内容和截图不进入公开事件。

桌面端还须复验多 Bot 独立屏幕、接管与交还后的新观察、撤销主角色、重启不重放，以及默认隐藏工具细节。最终打包 App 使用 DeepSeek 与阿里云指定模型分别完成真实聊天、授权文件写入和视觉点击；发布记录明确内核版本和测试范围。模块存在或源码测试通过不能替代最终包验收。

Pi 官方资料：[Agent SDK](https://github.com/earendil-works/pi/blob/main/packages/agent/README.md)、[模型与协议库](https://github.com/earendil-works/pi/blob/main/packages/ai/README.md)。执行机器与屏幕适配见[执行环境约定](execution-hosts.md)。
