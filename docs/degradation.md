> 历史设计记录：此页保留自之前的公开分支。0.9.3 当前能力和限制以 [README](../README.md) 与 [SOURCE](../SOURCE.md) 为准。

# 诚实降级：缺什么就说什么

> 0.0.13 在制。对应台账 `honest-degradation`（S1/P0）。

## 一句话

没 Key、没执行器、没渠道时，主 bot **以对话消息回答**，说清缺哪一样、给一步能做的动作，不说「已派单 / 已完成 / 已接入」这类假成功。

## 三种缺失，三条说法

| 缺失 | 触发条件 | 回复要点 |
| --- | --- | --- |
| 模型 | 这个 bot 没有 API Key，也没有可用的执行器 | 点名是哪个模型配置没 Key；下一步是「设置 → 模型」填 Base URL 与 Key，或改用本机智能体；明说不会生成模拟回复 |
| 执行器 | 绑了智能体但它不在这台机器的 PATH 里 | 点名是哪个执行器、找的是哪个命令；告诉他现在这台机器上有哪些；明说这轮没派单、没替它编结论 |
| 渠道 | 用户明确要求往群里/平台发东西，而这个 bot 一个渠道都没绑 | 明说 Telegram 没连、群机器人没绑；下一步是配置里的「渠道」；明说外面没人收到 |

第三种的触发只认**明确外发**的说法（发到群里 / 推到企业微信 / 通知到飞书群 / 同步到 Telegram 这类）。只是提到「群」字不算，避免把正常提问拦下来。绑定之前不介入，绑了就不管。

## 落在哪

- `src/degradation.js`：纯函数。`normalize` 把主进程观察到的事实洗净，`gaps` 列缺项，`reply` 出话术，`report` 给界面/自检，`detectIntent` 只做「是不是要外发」这一个判断，`hasFakeSuccess` 是测试与自检共用的同一把尺子。
- `main.js`：
  - `degradationFacts(bot, eff)` 收集真实事实：Key 有没有（`config.effective`）、执行器在不在（`agents.findBin` 扫 PATH，**不**跑 `detectAgents` 的版本探测，避免聊天前卡 2.5 秒）、渠道绑没绑（`hub.status`）。
  - `replyDegraded(...)` 以主 bot 身份写一条消息（`kind: 'degraded'`，带 `degraded: 'model' | 'executor' | 'channel'`），落盘后广播 `state:changed`，再发 `llm:done`。
  - `llm:chat` 的三个入口都接了：工具轮次没 Key、绑了没装的执行器、普通聊天没 Key；外加「要外发但没渠道」的提前判断。
  - IPC `degradation:readiness`（preload：`degradationReadiness(botId)`）返回 `{ready, gaps, replies}`，给界面和自检用。
- `test/degradation.test.js`（12 项）、`test/degradation.e2e.js`（26 项，`npm run test:degrade`）。

## 一条实现上的坑

消息由主进程落盘，**必须**同时广播 `state:changed`。否则渲染层内存里没有这条，它下一次回存（包括关窗口时的 `flush`）会拿旧快照把这条冲掉 —— 本轮 e2e 的「重启后还在」就是被这个卡住的。

## 边界（还没做的）

- 回复里只给**一步**动作，不做分步引导；没有「点这里」的深链接，需要用户自己去设置/配置。
- 只说「缺什么」，不预测「填上之后能不能用」—— 没有真的试探性请求，所以不承诺额度、模型可用性。
- 运行中途断网、401、模型返回异常，仍是原来的错误提示，不走这套话术。
- 渠道这一路只覆盖「要往外发」；派单推送失败（`push-outbox`）有自己的积压与重试，不在这里。
- 手机上窄屏没验过这条消息的排版。
