# Bot 原生项目开发与会话

OpenBot 复用 Bot 保存的 Harness、模型、执行权限与账号。原生 Harness 负责文件、终端及编译工具；OpenBot 负责 Bot 身份、工作目录、调度、结果和会话归属。本轮没有另建 Harness。

## 本轮修复

旧的本机 CLI 入口只接文字执行器，因此 native Bot 经 `openbot exec` 会被拒绝。现在本机 owner 可以把工程目录交给原生 Bot：

```sh
openbot exec -b "开发 Bot" --workspace /绝对路径/工程 "实现需求，并执行项目构建"
```

目录必须已经存在，Bot 必须保存本机 native 执行绑定。该入口复用原 TaskBoard、执行 lease、取消及恢复记录；目录身份和保存绑定变化时停止。外部发布 grant 仍只开放其原来的文字能力，不能由请求覆盖 Harness、模型或任意工作目录。

本机 Codex 自动发现优先选择完整桌面运行时，并为单次子进程提供同套工具组件的 PATH。发现、执行和版本探测核对 wrapper、主程序与 helper 身份；显式配置的执行文件不会在失败后换成另一份安装。全局 PATH、账号及模型配置不变。Codex App Server 同样复用这套组件解析，保留自己的协议与原生会话身份。

Codex appserver 已被原 TaskBoard 接受，但结果保存原来漏了该 transport；现补齐这项合同，保存失败、结果未知及待落盘状态继续保留，重开不自动重放任务。

## 会话边界

Bot 的持久身份、任务历史和 Harness 原生会话分别记录。CLI 工程任务默认沿原单次执行策略；保存的 AgentWorkspace 绑定沿原工作空间通道。`--workspace` 的目录参数本身不承诺原生会话续接。

已有 UnifiedWorkspace 的 Thread、Run 和 NativeSessionLink 管理持续项目；支持的 Codex appserver 路径会回读真实 native session，再续办该 Thread。用户不需要输入原生 session ID。CLI 仅支持单次执行时，OpenBot 提交上下文与原生 resume 不能混为一谈。

自动选择 Harness/模型、模型自主调用完整会话管理工具、系统自行修改代码并安全晋升，仍需各自的执行与验收证据，不能从本轮工程编译成功推导出来。

## 真实验收进度

证据位于本轮 SanDisk 交付目录 `rsi-1.0.22-20261101-_a1cyd84`。

- 已有实际 OpenBot native 任务写出网页工程并执行 `npm run build`；独立浏览器 12 项检查通过，包括增删改、筛选、输入校验、刷新及浏览器重开持久化。
- 实际 OpenBot native 任务写出 Swift/AppKit 工程并编译成 `.app`；同一可执行文件的持久化自测通过。真实 GUI 保存已进入文件写入，系统正请求生成 App 访问 SanDisk；保存、重载及重开待该权限决定后继续，不能记为已通过。
- owner CLI 新接线真实任务通过：原 TaskBoard 调用原生 Codex 写入 nonce 文件并运行 build，三个构建文件 SHA 与已验产物一致；结果落盘与 Bot 执行回执一致。
- 同一 Bot/Thread 的三轮真实 App Server 执行通过，原生 session ID 和 NativeSessionLink 保持，模式为 `start → resume → 正常退出重开后 resume`。第三轮文件三行逐字正确，原生 Home 配置与凭据 SHA 未变。三阶段正常退出且各自 SanDisk 归档完整验证通过。
- 最初两次 native 任务虽返回文字完成，但因缺少工具 helper 没有产物，已记为失败并保留。网页首个独立测试的 checkbox 检查因控件重绘失去原定位而超时；改为真实点击后重新读取状态，原失败保留，网页产物未改。

已由独立审查发现并补齐 App Server 自动发现的完整运行时优先策略；显式执行程序不回退，无完整安装时保留旧兼容顺序，针对回归 18 项通过。源码版本为 1.0.23，正式安装仍为 1.0.22；新包及安装验收完成前不把源码结果记为正式交付。
