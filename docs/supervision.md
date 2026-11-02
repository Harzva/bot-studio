# 任务监督 BOT：角色先行与最小宿主能力

本轮为独立原生源码候选 0.10.24，基于 native-harness-adapters 的 5d5b836。没有安装、替换或退出 `/Users/mac/Applications/OpenBot.app`，没有启动真实用户资料或接管其他 Codex 桌面聊天。既有 renderer / preload 保持。

## 结论与实验

角色可以负责理解原任务、决定下一步和提出验收结论；角色不能在没有模型调用时执行判断。现有 TaskBoard 的终结回调负责保存结果和通知界面，重启将未完成执行标为 interrupted，不会自动再次调用监督者。

先保留这条原有路径作对照：在隔离 Electron 中使用监督角色及原 tasks_dispatch，执行者交回结果，主对话结束后不会增加监督模型调用。再启用最小宿主链，验证审批 → 执行 → 终结自动唤醒 → 判断返工 → 同任务新执行实例 → 独立文件核验 → 完成。取消任务和重启也使用实际桌面进程核对。

所有模型回复均为自有 loopback 确定性回包，执行者为真实独立 CLI 夹具进程。这证明控制链，不证明真实大模型的判断准确率；没有调用真实厂商模型、账户或复制登录态。基线对照同样是确定性模型行为，不将其称为真实模型角色能力评测。

## 使用角色

`roles/supervisor.fleet.json` 是现有 `openbot.fleet/1` 格式的可导入配置。可从现有 Fleet 配置导入入口加入此角色，也可把 `src/supervisor-role.js` 的 persona 设置到现有主 Bot。角色包不带模型凭据、主身份、工具权限或托管授权；不自动发布到市场。

在候选源码中，为监督角色配置本机 API 模型、设为主 Bot 并开启工具，另选一个本机执行 Bot（如已绑定的 Codex CLI）。通过普通聊天交办目标，明确最大执行轮数、完成标准和执行 Bot 工作目录内的文本产物检查，再确认实际的“启动有限任务托管”审批。

示例：

> 把整理文档交给开发 Bot。目标是补齐说明及回滚步骤；验收检查 README.md 含“回滚”。最多执行 3 轮，缺少证据先补做，不能决定时找我。

工具 `supervision_start` 要求 `workerBotId / objective / criteria / instruction / checks`，`maxRounds` 默认 3、上限 10。`checks` 是 `[{"file":"README.md","contains":"回滚"}]`。完整任务书有大小限制，过长直接拒绝，不截断原目标后派发。`supervision_status` 读取该主 Bot 的全部或指定任务记录；`supervision_stop` 持久停止指定任务。

## 缺口对应的实现

- `src/supervisor-role.js`：可复用角色及结构化监督判断合同；模型返回 continue / complete / needs_user。
- `src/supervisor.js`：目标、标准、授权、轮数、关联执行/验收任务、决策与检查点。每次派单先原子保存稳定任务 ID，再进入原 TaskBoard。终态事件触发判断，不常驻运行模型。
- `src/supervisor-host.js`：限定本机已开启工具的主 API Bot，复核 Bot 模型、执行绑定和权限身份；变更时停止续派并请求核查。
- `main.js / src/desktop-tools.js / src/tools.js`：复用现有审批、队列、执行器、结果回写、任务取消及普通聊天入口，不新增 UI 面板或旁路执行进程。

`supervision.json` 位于当前 OpenBot userData，使用现有原子 JSON 写入；不进 Fleet。它保存一个任务的所有轮次，执行账本仍为 tasks.json。每轮有不同的真实 TaskBoard 实例，parentTaskId 保持同一个 mission ID；下一轮携带原目标、标准及最近决策。原任务与完整决策在监督记录里保留，轮次输入使用有界摘要。这不等于恢复任意既有 Codex Desktop 会话。

## 恢复与停止语义

- 已保存执行终态但通知漏送：重启扫描原账本，补做监督判断，不重跑执行者。
- 监督决策已保存：从原稳定任务 ID 和检查点继续；同 ID 已存在时读取现有任务。
- 正在执行时崩溃/退出：原 TaskBoard 标中断，监督记录进入 needs_user，保留目标和关联证据供核查，不假定副作用没有发生。
- 缺失或未保存回执、无效决策、身份变化、超轮数：needs_user，不自动重发歧义工作。
- 任务取消、supervision_stop 或原启动对话的显式停止：先持久写入 paused，再请求取消在途工作。迟到输出及重启不恢复。关闭应用属于中断，不伪装成人主动取消。
- 停止状态落盘失败时仍请求取消在途任务，并封闭本进程续派；明确报告重启安全尚未确认，不能称为持久停止成功。
- 没有无人批准的恢复工具；paused/needs_user 任务可查询和核查，重新托管需要新的明确授权。状态损坏不从旧备份静默恢复执行权。

## 本轮限制

自动续派仅限首次审批的目标、执行者及轮数，后续任务复用已保存的授权关联。本机执行器的原生命令审批仍由其自身配置处理，OpenBot 不绕过它，也不代答其人工安全审批。

目前完成门槛只支持执行者工作目录内有界文本文件的 contains 检查，并记录 SHA-256。它是独立的产物存在/内容核验，不是完整代码测试、行为验证或任意自然语言标准的可靠证明；监督者还必须对照全部标准，缺乏证据不能声称完成。没有把自动支付、发布、远程节点、空间实例、原生工作空间绑定或其他用户会话纳入本次托管。

应用关闭后不工作；只有下次启动才扫描恢复。没有新增系统后台 watchdog、跨设备服务或强制 token/费用预算；最大轮数控制自动派发次数，不是费用上限。

## 验证

- `npm run test:supervision`：角色对照、成功/失败唤醒、返工、轮数、身份、歧义回执、独立产物核验、主动停止与重启防重等专项。
- `npm run test:supervision-native`：隔离真实 Electron、原 IPC/审批/TaskBoard/API Harness、自有 CLI 与本地模型回包；不做截图或视觉验收。
- `npm test`：既有回归及新增监督专项。
- `npm run check:ui-baseline`：121 项保护和原 inline 保持；本轮无 UI 变更，不将此守卫冒充视觉验收。

精确本轮结果见 supervision-verification.json。失败测试及其修复记录保留在工作树外 evidence，源码候选不等于已安装功能。
