## 1.0.15 — Super 模式（试验）第一批：渠道两级准入 + 执行器报错说人话（2026-10-31）

- 渠道两级准入的程序层（`src/channel-admission.js` + 飞书 dispatcher 钩子）：确定性规则（chatId/chatType/senderId/textContains → pass|ignore）在事件进入任何会话前筛选；规则随连接持久化、可独立更新；无规则或未启用时行为与 1.0.14 完全一致；拦截计数随连接状态暴露。语义层仍归各 Bot 策略。Super 模式总开关与设置页入口随下一批（1.0.16）。
- 执行器报错说人话：`EXECUTOR_OUTCOME_UNKNOWN` / `EXECUTOR_COMMIT_UNKNOWN` 三处拒绝现在携带完整人话原因（哪个 Bot、什么阶段、不自动重放的纪律、下一步动作），错误码不变。聊天界面即时生效（渲染层本就显示 message）。
- 监督者跨轮进展信号（stagnant）随本版首次进入安装包（1.0.14 时仅入主线）。
- Thread 订阅直通：设计定稿见 docs/superbot-mode.md，实现排 1.0.16（勘察确认对外渠道会话已天然直通，缺口仅在桌面任务会话）。
- 验收：feishu-admission 5/5、feishu 38/38、executor-service 30/30、监督 36+25/25、check:ui-baseline 通过。

