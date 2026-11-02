# Super 模式（试验）设计与现状

状态：2026-10-31。产品名保持 OpenBot；「Super 模式」是多 Bot 编排能力的试验开关名，不是独立产品，不改包名与对外 API 前缀。参考：DeepSeek《Super-agent 设计探索》及其 MIT 原型 `deepseek-ai/dsh-superagent-prototype`（源码存档 `/Volumes/SanDisk/Opensource/`）。

## 1. 两级事件准入（已上线 1.0.15）

`src/channel-admission.js`：确定性 Fast-Path 规则（chatId / chatType / senderId / textContains → `pass | ignore`，首条命中生效，≤50 条），挂在飞书 `im.message.receive_v1` dispatcher 与 `channel.receive` 之间——被 ignore 的事件不进入任何会话。规则随连接持久化（feishu settings.json 的可选 `admission` 字段），`setAdmission` API 独立更新；**无规则或未启用时行为与 1.0.14 完全一致**。语义层（要不要真的响应）仍归各 Bot 自己的策略提示词。拦截计数（`admissionIgnored`）随连接状态暴露，后续并入 bot 统计账本。

已验证：feishu-admission 5/5（规则归一化、首条命中、旧版设置兼容、0600 私有状态防线）；feishu 套件 38/38。真实飞书账号的事件流验收待飞书连接可用时补做（blocked：需要真实群聊事件）。

## 2. Thread 订阅直通（设计定稿，实现在 1.0.16）

勘察结论（2026-10-31，源码核对）：**对外渠道的会话已是直通的**——`ExternalGateway.submit` 的 `sessionKey = hash(bindingId, userId, conversationId, botId)`，同一 conversationId 的后续消息直达同一 Bot 会话，不经主 Bot。真正的缺口只有一个：**桌面普通会话里，主 Bot 派单（tasks_dispatch）之后，用户在同一会话中继续输入的内容仍要经过主 Bot 转发**。

设计（按 DeepSeek 原型 Intake/Evals 的确定性行为裁剪）：

- **订阅写入**：`tasks_dispatch` 成功派发时写入订阅 `{conversationId → botId, taskId}`（**勘误 2026-11-01**：`bot_participates_thread` 属统一工作区的 Thread 概念，与桌面任务会话不同；订阅键在「桌面会话 + 派单任务」上，不写工作区关系）。决策核心已实现：`src/superbot-thread.js`（ThreadSubscriptions + decide，含 unknown 升级、终结自动退订、订阅冲突拒绝；测试 5/5）。
- **路由判定**（确定性，主会话消息入口处、进入主 Bot 推理之前）：消息所属会话存在 active 订阅 ∧ 接收任务未终结 ∧ Super 开关开启 → 该消息作为**任务输入**追加给接收任务（复用任务板的 input/note 语义），主 Bot 只收到一条轻量通知（不转发全文）；其余情况走原路径。
- **安全栏**：①不绕过执行准入与租约；②任务处于 unknown 时跟进消息**不直通**，升级给人；③消息全量记账（谁、哪条任务、直通与否）；④主 Bot 可随时撤销订阅收回任务；⑤总开关默认关，关闭后行为与 1.0.14 一致。
- **实现落点**（1.0.16，已侦察）：①桌面会话消息入口（main.js streams/toolRuns 路径）挂 decide()；②**TaskBoard 需新增"向运行中任务投递用户输入"语义**（当前 tasks.js 无此 API——这是直通投递的前置缺口）；③设置开关 `superbotMode.enabled`（默认关）。
- **验收反例**：unknown 跟进、跨权限域 Bot、粘性冲突、手动锁定优先、直通消息审计完整、开关关闭零行为差异。

## 3. 不采纳

云端常驻 + 端侧 daemon（本地优先/隐私边界相反）；独立 SuperBot 品牌（superbot.gg 等同名拥挤，见对比站口径）；为直通另起平行调度器（复用任务板与监督）。
