# OpenBot 统一入口与路由路线

状态：2026-10-31 设计范围，**本版未实现自动 Harness Router 或模型路由**，本文不新增产品行为。当前能力与证据见[执行器矩阵](executor-support-matrix.md)。工程的 model-routing 技能约束开发代理的工具调用，不代表 OpenBot 后台已经拥有同名功能。

### 2026-11-01 源码核对补充（1.0.22 冻结源码）

本段优先于下方历史调查中的现状描述。`296b300b` 已有主 Bot 显式 `tasks_dispatch`、接收 Bot 的 Harness/API 模型保存绑定、provider 配置解析、Catalog 预检、Service 准入和 Dispatch 租约。1.0.22 隔离运行实际完成了主 Bot → Pi API helper → `tasks_wait` → 原任务回复，不能据此推导自动 Harness/模型选择已实现。classifier 的 routing 仍为建议。

Super 模式已有订阅、直通、续接代码，但独立源码审查发现桌面入口尚不成立：配置写入含 `updatedAt` 而校验拒绝该字段；聊天入口引用不存在的 `superbotModeConfig()`；派单订阅未等待异步派单完成；续接还存在旧订阅冲突与 API 执行描述遗漏。异常被捕获后回落或忽略，故此前“全链路已完成”的表述不能作为验收结论。修复候选与最小复现单独进行，不纳入已冻结 1.0.22 产物，也不据此开启新的自动选路。

下一步优先级：先修复并验收现有直通接线和不丢补充消息的行为，再提供基于现有目录/绑定的只读路由解释与建议；完整自动选择、账号切换和失败重派仍须经过下方权限、会话与 unknown 约束。审查证据位于 `/Volumes/SanDisk/OpenBot/rsi-1.0.22-20261101-_a1cyd84/agents/routing/`。

## 用户路径

用户只在 OpenBot 提交任务、看进展、审批和收结果；后台管理已接入的智能体工具与账号，不要求每次打开各工具窗口寻找账号。需要一次性安装、登录或系统权限时，在同一任务中明确引导完成。不能承诺任何工具无需安装，或绕过厂商交互登录。

现有路径已经支持：主 Bot 使用 `tasks_dispatch` 选择已有接收 Bot，任务沿接收 Bot 已保存的执行器、模型和权限运行。Codex 多 Home、API provider profile、ACP 显式初始化/认证与协商模型配置已有入口。新增工作应补选择策略与状态表达，复用现有任务和执行系统。

路由分三层：**Bot 路由 → Harness 路由 → 模型路由**。Bot 路由选择承担任务的职责主体，保留该 Bot 的授权范围、记忆归属与身份；Harness Router 选择其执行框架/适配器及工具和生命周期边界；模型路由选择该环境允许的模型与推理档位。**账号是横向约束**，贯穿三层的授权、额度、工作区和会话连续性，不是可随意替换的 Bot 身份。SDK/RPC/ACP 是接入方式，不是选择策略。

当前主 Bot 已能在实际发出 `tasks_dispatch` 工具调用并满足授权时选择已有 Bot，再用 `tasks_wait` / `tasks_cancel` 管理任务；它不是自动把每条消息、每个任务都派发。已有的职责选择能力与拟新增的底层 Harness/模型自动选择分开：不能因允许派单就允许更换接收 Bot 的账号、权限或记忆身份。

## 产品规则（拟实施）

| 规则 | 用户体验与执行约束 |
| --- | --- |
| 手动锁定优先 | 用户指定 Bot、Harness、账号、模型或档位时视为约束；不支持就说明原因，不静默替换。未锁定的维度才可参与策略选择。 |
| 策略可关闭、建议、自动 | Harness 和模型路由分别设置。关闭沿用保存绑定；建议只呈现候选与理由；自动仅在用户策略、授权与预算内派发。迁移时保持原有手动行为，不默认开启自动路由。 |
| 账号与会话保持绑定 | 同一连续任务固定账号主体、工作区、适配器版本与原生会话。模型/档位变更须按具体会话契约生效；切换 Harness 或账号通常建立新会话，并显式交接上下文，不声称跨产品无损 resume。 |
| 请求值与生效值分开 | 记录 requested/resolved 的模型与档位，以及回读来源、时间和适用轮次。只收到配置 ACK 不显示“已使用”；实际模型身份不可观测时保留未知，不把请求值冒充模型实测。 |
| 派发后不盲目重放 | 已提交而结果未知时，沿用 ExecutorService 的 unknown outcome，禁止自动换账号、换 Harness 或重发。仅在能够证明尚未执行的边界，才按策略考虑有记录的重新选路。 |
| 停止与完成分别确认 | 接受请求、协议轮次结束、后台不再续跑、业务交付通过是不同状态。取消不自动回滚副作用；权限等待、队列和晚到事件也要收敛后才能释放执行权。 |
| 不可恢复的活会话不回收 | 空闲不等于可丢弃；无 load/resume 能力的内存会话不能为省资源被静默杀掉。需明确提示上下文影响。 |

## 已讨论的选择顺序

2026-10-31 已通过现有 Kimi Code 和 AGY CLI 各完成一轮有界咨询。三层仍用于解释职责；执行时先固定 Bot 权限、记忆、用户锁定项和原生会话身份，再检查 Harness × 账号 × 模型 × 档位的合法组合，最后按明确优先序选择。采用 Kimi 的可行集方向，保留 AGY“首个可启动 Harness 即锁定”的反对意见：未手动锁定时，H1 可启动但缺指定模型、H2 支持该模型，纯向前选择会误拒合法任务。用户锁定和连续会话仍优先，不能据此静默改派。

需校正的两点：派发前 lease 忙是准入拒绝，只有已提交而结果不明才是 unknown；同一原生会话能否更换模型/档位依适配器能力与回读判断，不一律要求新会话。后续验收应覆盖上述 H1/H2 反例、手动锁冲突、跨权限域账号拒绝、同会话模型变更回读、提交后断线零重放。

这次是直接 CLI 咨询，不是 OpenBot 内部路由验收，也没有据此启用自动选路。原始意见、分歧及执行收据位于本地发布证据 `routing-consultation-fd5be044/REPORT.md`。

## 复用与新增边界

```text
现有统一任务入口 / 主 Bot
  → 现有 Bot 选择与授权派单（tasks_dispatch）
  → 拟新增：Harness / 模型路由计划与决策回执
  → 现有 ExecutorCatalog + 账号/provider 适配器
  → 现有 ExecutorService / ExecutorDispatch（准入、绑定、lease）
  → 现有 DSH / Pi Core / AgentRuntime / CodexHomeRuntime
  → 现有 TaskBoard、Thread/Run、完成回执与审计
```

不另造任务数据库、通用 RPC 总线或平行账号凭据库。当前 JEV/classifier 的 routing 只提供建议，可作为策略输入；它不因此取得绑定写权限。

| 阶段 | 最小新增范围 | 沿用模块 |
| --- | --- | --- |
| 1. 能力与账号目录 | 为各 Harness 提供能力来源、已验证版本、认证状态、稳定账号引用、可用性与并发限制；未知状态不补成“可用”。Codex Home 继续原有管理；其他厂商逐个补 profile port，不复制凭据到统一 auth.json。 | ExecutorCatalog、Config profiles、MultiCodexHomeManager、ExecutorConfiguration |
| 2. 建议路由 | 基于任务要求与用户锁定条件产生候选、排除原因、选择理由及成本/质量证据；先支持关闭和建议，缺失价格、额度或质量证据明确未知。 | 主 Bot / tasks_dispatch、现有 classifier、绑定 revision、任务描述 |
| 3. 受控自动路由 | 在派发前复核计划、账号与权限，保存决策后进入原有准入；运行中不改派。解释“选了谁、用哪个账号/模型、为什么”，保留手动覆盖。 | ExecutorService、ExecutorDispatch、TaskBoard、执行账本 |
| 4. 连续性与运营 | 按适配器核验重开恢复、取消、配额与故障状态；加入真实授权账号验收，不能恢复时显式交接。 | AgentRuntime、CodexHomeRuntime、恢复与审计模块 |

路由计划需要表达的语义包括 Harness/适配器版本、账号引用、工作区、原生会话引用、requested/resolved model/effort、能力快照与选择依据；落库时映射现有字段和实体，本文不预定一套平行 schema。凭据与真实私聊不进入候选解释、模型提示或路由日志。

现有对外 Bot API/MCP 仅发布本机 API Bot 的受限文字服务，不能把内部路由扩展顺带变成全部 CLI/ACP 的远程公开入口；若扩展须另定授权、上下文与服务生命周期契约。


## 上游参考补充：DeepSeek Super-agent（2026-10-31）

来源：《Super-agent 设计探索：迈向更自主的 Agent 系统》（DeepSeek Harness 团队，Yujia Qiao）及其图解转述。其实现载体 `dsh-superagent-prototype` 与本工程默认 Worker 内核同族（DSH）。借鉴设计，不搬代码。

对照本工程现状（证据以 executor-support-matrix 与对应验收回执为准）：

| 该文模块 | 本工程状态 |
| --- | --- |
| 双层架构（Router 常驻分派 + Worker 隔离） | 雏形已具备：主 Bot + tasks_dispatch + 接收 Bot 保存绑定；缺口是"每条消息自动路由"（当前为实际授权后的显式派单） |
| 全双工异步任务 | 已具备且更严：TaskBoard 持久执行 + submitted-unknown 不重放 + 执行租约 |
| 事件驱动（两级过滤 + Thread 订阅直通） | 真实缺口：飞书渠道是现成事件源、bot_participates_thread 已有关系模型，但无自动触发与直通 |
| 多信道 | 部分：飞书 + 本轮 CLI/MCP；信道化输出规范未做 |
| Watchdog 盯任务进展 | 已具备监督循环；2026-10-31 起报告携带跨轮 stagnant 信号（src/supervisor.js） |
| 存算分离/BYOM daemon | 方向相反（本地优先），远端 node/cloud-desktop 试点覆盖"环境留原地"的合理部分 |

其消融实验为两个悬案提供外部证据：系统层固定分工优于提示词临场判断（P95 15.7 vs 29.5 分钟；中性提示下零委派）；订阅直通省约 30% Router 决定、37% 缓存 token。对应采纳：

- **第 2.5 阶段候选（新增）**：①Thread 订阅直通——已绑定 thread 的后续事件直接送达接收 Bot，主 Bot 保留全局可见与重派权，须保持账号/会话 sticky 与手动锁定优先；②渠道事件两级准入——程序层确定性规则（来源/群组/白名单）先筛，语义层才交给 Bot 策略，作为"主动"特性的最低成本入口。
- **不采纳**：云端常驻 + 端侧 daemon（与本工程本地优先/隐私边界相反，且该文自列为最大安全隐患）；为 Super-agent 另起平行调度器（用提示词约束的 Agent Team 即该文认可的双层形态）。
- **验收要求（2.5 阶段）**：直通不得绕过执行准入与 lease；过滤规则必须可配置可关闭（默认行为不变）；语义层事件计数与程序层拦截数分开记账；账号隔离与手动锁冲突反例照 roadmap 既有清单执行。

## 适配与验收门槛

适配器以 probe → auth-required → create/load → submit → stream/permission → cancel → 确认终态 → close 的能力与回执接入；不强迫不同协议具备相同功能。认证、配置、恢复仅调用所用协议版本实际广告的能力。权限批准绑定会话、callId、参数摘要与范围，同 callId 变参不能复用批准。

发布自动路由前至少验证：

1. **策略与锁定**：关闭时旧行为保持；建议不派发；自动不越过手动锁定/权限/预算。候选失效时明确拒绝，不能偷偷换身份。
2. **两个账号隔离**：同工具两个账号并发，无配置、凭据、会话、文件或事件串线；退出其中一个不影响另一个。配置目录上下文不能冒充已验证的账号主体。
3. **生效回读**：模型/档位请求值与回读不同、暂存下轮、不可观测、重启后回读等状态正确；unsupported 不降格为成功。
4. **会话连续性**：同账号重启 resume；writer 冲突报忙；不支持恢复的活会话不回收；账号/程序身份变化不复用旧链接。显式新会话不能标成原生恢复。
5. **取消和未知结果**：权限等待时取消、取消后晚到事件、断线/超时、队列续跑、子进程未清理均不误报成功；已派发未知结果不自动重放或换账号重试。
6. **真实接入分层**：分别记录程序发现、协议握手、认证、模型列表、任务、工具副作用、停止、重开。协议 fixture 验证宿主契约；真实授权账号和实际模型结果单列，源码、实际包与正式 App 证据也分开。

## 上游参考与适用范围

固定于 2026-10-31 的只读研究，不将上游接口存在当成本产品已接通：

- **nightly OpenBot**，提交 `3b384b21bba953e76c42ccf3a5487db5a0caf902`：[账号引用与隔离环境](https://github.com/nightly-labs/openbot/blob/3b384b21bba953e76c42ccf3a5487db5a0caf902/src/backend/agent/provider-accounts.ts)、[不可恢复会话阻止回收](https://github.com/nightly-labs/openbot/blob/3b384b21bba953e76c42ccf3a5487db5a0caf902/src/backend/acp-client.ts#L795)。借鉴分层与执行边界，独立实现；其 [PolyForm Noncommercial 许可](https://github.com/nightly-labs/openbot/blob/3b384b21bba953e76c42ccf3a5487db5a0caf902/LICENSE)不是宽松许可，本路线不复制其代码。
- **AionUi / AionCore**，分别固定 `11cd2a9a20d1e033157636efc570b41384c66d85` / `47e66d0d151123e973b3fd1e77afcb5671b3f8c5`：[配置生效观察](https://github.com/iOfficeAI/AionUi/blob/11cd2a9a20d1e033157636efc570b41384c66d85/packages/desktop/src/renderer/hooks/agent/useAcpConfigOptions.ts#L76)、[会话流程](https://github.com/iOfficeAI/AionCore/blob/47e66d0d151123e973b3fd1e77afcb5671b3f8c5/crates/aionui-ai-agent/src/manager/acp/agent_session_flow.rs#L31)。借鉴 requested/observed 与待下轮确认；会话找不到后新建不能当作无损恢复。
- **Pi**，提交 `35dfa757378bd7a8570670e99c2687bdd1039a06`：[SDK](https://github.com/earendil-works/pi/blob/35dfa757378bd7a8570670e99c2687bdd1039a06/packages/coding-agent/docs/sdk.md)、[RPC 命令](https://github.com/earendil-works/pi/blob/35dfa757378bd7a8570670e99c2687bdd1039a06/packages/coding-agent/docs/rpc-commands.md)。该版本区分 prompt ACK、agent_end、agent_settled，停止还需处理队列；不能直接套用到本工程自定义 Core 流桥或 `-p --mode json` 路径，更不是 Pi Desktop 附着能力证明。
- **ACP 官方 v1**：[认证](https://agentclientprotocol.com/protocol/v1/authentication)、[会话配置](https://agentclientprotocol.com/protocol/v1/session-config-options)、[会话建立](https://agentclientprotocol.com/protocol/v1/session-setup)、[取消](https://agentclientprotocol.com/protocol/v1/cancellation)。以协商协议与能力为准，不把 v2 草案方法混入当前客户端。

本路线只补文档与后续验收要求；没有实施自动选路、凭据迁移、Pi RPC 改接或产品代码移植。

## 上游参考补充 2：nightly-labs/openbot 开源版全量考察（2026-11-01）

以下保留早期调查的比较方向，不据此认定两个同名项目同源，也不把历史“候选”当作当前实现状态。上游来源与许可证应以本页固定提交为准。

| 他们做的 | 我们现状 | 差距与行动 |
| --- | --- | --- |
| SQLite (`openbot.db`) 作为唯一事件日志和投影 | JSON 文件持久化 | **1.0.20 候选**：任务板迁 SQLite，获得可查询性、事务和崩溃恢复 |
| 每 agent 上下文自动压缩（窗口将满前折叠旧消息） | 1.0.22 候选已接桌面与外部输入路径 | 按预算压缩输入，原史独立保留；摘录保持低信任，不提升为系统指令 |
| 跨 provider 会话稳定（换 Codex/Grok/Claude 同一会话不变） | 会话 sticky 但跨执行器切换 = 新会话 | 差距已记录；需按适配器能力逐个验证 |
| WebRTC v3 远程访问（mobile 通过 Expo Go） | 无（本地优先） | 暂不采纳：隐私边界优先，CLI/MCP 已够远程调度 |
| 嵌入式浏览器（沙箱 Electron session） | 部分已有（browser tool） | 差距不大；可补沙箱隔离 |
| Webhooks 外部触发 | 飞书渠道 + CLI/MCP | 可作为额外触发入口，与两级准入集成 |
| Multi-tenant macOS host 包 | 无（单机单用户） | 与本地优先不冲突；可后做 |
| maxTokens 由 agent 驱动器自行管理 | 外部执行器硬编码 16384 | **已修**（ba6dfcc9） |
| 文件传输带 `.openbot-transfer.json` manifest（SHA-256/所有权/接收者） | 任务结果直接回写消息 | **1.0.20 候选**：产物回执加 manifest 字段 |

关键架构差异：他们用 `danger-full-access` + `approvalPolicy: never`（首次同意后无逐操作确认）——我们选择更安全的路径（监督者独立核验 + unknown 纪律 + 权限拒绝），值得保持。

上下文压缩用于控制输入预算和辅助长会话续办。1.0.22 实测的 `STREAM_INCOMPLETE` 是派单输出达到 token 上限，不能把输入压缩描述为该问题已验证的修复。
