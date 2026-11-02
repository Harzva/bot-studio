# CopilotKit/OpenBot：定向借鉴与取舍

日期：2026-10-20。来源为[CopilotKit/OpenBot](https://github.com/CopilotKit/openbot/tree/e8bb27368ff436958b614292ae91283e51d5a813)，MIT。本地参考树干净，`git ls-remote`确认本地快照与本次检查时的远端HEAD一致。没有拉取、安装、运行上游工程或复制代码；它是同名独立项目，不是本项目的运行依赖。

本轮结论来自固定源码与我方回归，不将上游README功能清单当作已经完成运行验收。

## 只比较三个现有问题

| 机制 | 上游实际实现 | 我们的取舍 |
| --- | --- | --- |
| 人工接管与旧动作失效 | [control.ts](https://github.com/CopilotKit/openbot/blob/e8bb27368ff436958b614292ae91283e51d5a813/agent-computer/src/control.ts#L342)接管时关闭动作准入，等待已进入的动作排空；交还要求新快照，[sessions.ts](https://github.com/CopilotKit/openbot/blob/e8bb27368ff436958b614292ae91283e51d5a813/agent-computer/src/sessions.ts#L123)使旧引用失效 | 保留现有ScreenManager代次、观察与权限边界，只补已复现的“待决导航审批跨接管仍被允许”缺口，不引入另一套控制服务 |
| 模型只看到实际授予的工具 | [grants.ts](https://github.com/CopilotKit/openbot/blob/e8bb27368ff436958b614292ae91283e51d5a813/server/src/plugins/plugin-store/grants.ts#L74)按grant与工具表交集生成目录，[calls.ts](https://github.com/CopilotKit/openbot/blob/e8bb27368ff436958b614292ae91283e51d5a813/server/src/plugins/plugin-store/calls.ts#L112)执行前重新查授权 | 我们已有`allowedTools`过滤和执行拒绝，应用卡片的“待接入”也不等于工具授权。保持现有机制，后续合入市场时沿用真实授权结果，不再建一套插件/账号平台 |
| 停止等待与取消任务分开 | [handoff.ts](https://github.com/CopilotKit/openbot/blob/e8bb27368ff436958b614292ae91283e51d5a813/app/src/lib/computers/handoff.ts#L160)的普通abort在`waiting`时还会取消接管请求，`taken`时保留人工控制；视图`detached`仅退出等待 | 只借鉴“状态与操作语义要明确”。我们已有任务等待超时、实际取消、远端取消待确认与副作用未知；不照搬前端轮询状态机，也不把Stop waiting概括成永远只读 |

上游接管屏障不会回滚已经发生的动作，排空也可能超时；它依赖被枚举的动作端点，不能自动覆盖新增接口。工具提示也不是授权边界，真实执行检查仍必须保留。上游提示中“容器浏览器未登录”的假设不适合原样套到本机Mac；浏览器操作仍按自己的实际权限与审批判断。

## 本轮适配的具体缺口

基线`19fab598abb62dd7e3f39b7494169c39914dfff6`中，`requestToolPermission`已经记录屏幕的ID、generation与inputRevision，但在用户允许时只复查执行/权限/作用域，未比较这些已记录的版本。用真实主进程helper、ScreenManager和DesktopTools、确定性窗口替身复现：待决`screen_open` → 接管 → 交还 → 批准旧请求，代次从1变3，旧审批仍允许，旧URL仍被导航。此复现没有真实浏览器或网络，不能称作真机验证。

窄修复沿用既有审批：批准时重新读取目标，屏幕归属、代次、输入版本或人工控制状态已变化时拒绝旧请求，并要求核查后重新发起。未变化的审批、首次尚未开屏和新的明确请求继续使用原流程。无需新按钮、IPC、依赖、策略引擎或数据库。本轮范围是**待决审批的有效性**，不宣称重构了所有已批准动作、资源等待或跨机器控制协议。

验证结果与准确源码见[本轮回执](handoff-approval-verification.json)及[开发日志](WORKLOG.md)。上游机制只作设计参考，没有复制实质代码。

## 不直接采用的部分

- **整套运行栈**：上游[架构](https://github.com/CopilotKit/openbot/blob/e8bb27368ff436958b614292ae91283e51d5a813/docs/architecture.md)组合React/Hono、PostgreSQL、CopilotKit Intelligence、AG-UI endpoints与多个服务。我们保留原生Mac、DSH默认/Pi辅助、现有Node与轻适配，不为参考工程换底座。
- **把Bot身份等同独占电脑**：上游支持按Bot电脑，也支持共享电脑；这不替代我们的任务申请、权限预配置、统一屏幕并发和空闲释放。其`COMPUTER_MEMORY_BYTES`留空也不产生内存限额，不能把有容器当作已经限资源。
- **单人开发模式代替手机配对**：上游[部署说明](https://github.com/CopilotKit/openbot/blob/e8bb27368ff436958b614292ae91283e51d5a813/docs/deployment.md#L134)明确单人模式在允许的私网入口把来访者当同一管理员。我们的手机入口继续要求设备配对、授权目录与撤销，不照搬这个默认值。
- **AG-UI替换内部通信**：它用于Agent与用户界面的事件交互。今后有明确的外部Bot接入需求时再评估薄Adapter；不改变[内部函数、自有Node接口、跨账号A2A候选](bot-to-bot.md)的既有边界，本轮也不宣称已实现AG-UI或A2A。

下一优先级仍是[真实手机任务闭环](phone-link-status.md)，不是补齐上游全部页面。只有具体缺口、有比例适当的适配办法及可复现验收时，才将参考变成产品改动。
