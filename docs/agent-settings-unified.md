# 统一 Agent 设置入口

2026-10-22，独立源码候选。统一入口已实现；没有合入主线、安装或发布，也不代表全 APP 设置覆盖已完成。验收数据见 [机器回执](agent-settings-unified-verification.json)，首批动作及剩余缺口见 [设置入口扩展](agent-settings-parity.md)。

## 接入约定

Agent 只需适配 `settings_manage` 一项工具。API、MCP 使用同一个 schema、动作目录和执行服务。Schema 描述参数，实际处理器负责授权、版本校验、保存和回读；不是让模型调用任意 IPC 或修改配置文件。

```js
settings_manage({ actionId: 'settings.describe', json: '{"query":"主题"}' })
settings_manage({ actionId: 'settings.describe', json: '{"actionId":"appearance.theme"}' })
settings_manage({ actionId: 'appearance.theme', json: '{"theme":"dark"}' })
settings_manage({ actionId: 'appearance.read' })
```

`json` 是 JSON 对象文本，省略时等同 `{}`，最大 64 KiB；外层固定 schema 可被现有 CLI/ACP 桥校验，不需要放宽身份字段限制。内层参数仍由原服务验证。动作已确定的 `target`、`action` 不应重复传入。例如 `class.update` 只传 `botId`、`expectedRevision`、`patch`，`plugins.configure` 仍可选择目标类或实例。

`settings.describe` 默认每页 5 项，可按 `nextOffset` 翻页。精确查询 `actionId` 返回参数 schema；`domain=targets` 查询可管理的 BOT、空间、实例。102 个现有能力声明全部有统一路由，包含明确不可用的声明，不能将 102 理解为全部设置已可执行。

普通修改复用原权限规则；凭据、权限等操作仍走现有授权。Primary BOT / 主 BOT 的全局管理身份由宿主实际状态决定，名称、标签和模型参数均不能授予权限。类与空间实例独立，其他 BOT 的私有记忆不因主 BOT 身份自动开放。

## 执行器接线

| 路径 | 当前状态 |
| --- | --- |
| 桌面 API：DSH、Pi、Legacy | 已接入统一工具；九个原工具保留兼容 |
| 本机普通聊天：Codex CLI、Claude CLI | 每轮注入 `openbot_settings` MCP，只暴露 `settings_manage` |
| 本机普通聊天：支持 MCP 的 ACP 适配器 | 使用同一入口；以当前执行器的能力声明为准 |
| 已绑定的本机智能体工作空间 | 使用独立的一次性设置授权，保留原执行程序、模型、工作目录、登录环境校验 |
| 未适配 MCP 的原生执行方式 | 保持普通聊天；提示设置工具未接通，不伪报已完成 |
| 远端 Node、独立原生群聊/组织执行路径、浏览器受限委派 | 本次未增加原生设置注入；已有受限范围保持 |

新增 API Agent 使用 `createSettingsTools` 中的 `settings_manage` 定义，并绑定 `agentSettings.depsFor(actualActor, trustedContext)`；已有工具循环可只允许此工具。新增原生 Agent 复用 `createNativeSettingsTools` 的私有 stdio MCP 配置，只需在执行器适配层支持受信的 MCP 传输，不必逐个设置重新实现处理器。

原生桥每轮最多 64 次调用，用现有工具超时与用户审批。密钥和原始 JSON 参数不写入工具事件；可公开的字段 schema 从固定代码目录恢复。统一反馈最多 16 KiB，超限返回有效 JSON 及未完整回读的提示，保留明确的已提交标志，不截断 JSON 或建议重放写入。

桥使用每轮私有凭据，取消会停止待提交操作；工具超时的子信号也会传到宿主，晚到的批准不能继续写入。会话结束关闭传输并清理临时文件。ACP 的桥配置改变会触发原有运行时的会话隔离，不能保证沿用上轮原生 session；APP 对话上下文继续由宿主传入。

## 验证范围

- 设置专项 173/173：三套真实内置工具循环、102 项路由/参数 schema、权限、磁盘回读、取消和超时。
- 真实 stdio 子进程验证 MCP 握手、单工具目录、主 BOT 身份、版本冲突、凭据隐藏和关闭清理；执行实际主进程聊天函数验证未绑定/已绑定路径。
- Codex、Claude、ACP 使用自有协议夹具验证注入；工作空间使用本地夹具可执行程序验证目录、登录和执行程序保持。没有调用真实外部模型或账户，不能据此宣称真实供应商及打包 App 验收通过。
- 执行器 169 pass / 1 既有环境 skip，基础工具/历史 77/77，设置工作空间专项 3/3，UI 142 文件基线保持。
- 扩大浏览器桥回归为 101 pass / 6 fail。将修改前的 `328be9a` 用 `git archive` 还原到独立临时目录后，同样复现 6 项失败：`workspace-binding-save.test.js` 的 5 项保存夹具，及 `workspace-browser-bridge.test.js` 的 1 项与现有固定执行程序规则不符的夹具。本次不改这些既有断言或放松执行校验；本结果不是整套回归全绿。

本次只统一已登记能力和原生接线。市场/工作空间新建等尚未登记的入口、完整资料迁移、系统授权、API 凭据安全交付等缺口仍需后续补齐；不得把本候选描述成“任何设置都已完成”。
