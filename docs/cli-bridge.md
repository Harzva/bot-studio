# Owner CLI 桥（openbot 命令）

状态：2026-10-31 源码实现（`1b6730e7`、`75443760`），**未随正式 App 安装/发布**。桌面端随 App 启动 `src/cli-bridge.js`，本机 `bin/openbot` 命令把真实文字任务派发给指定 Bot。

## 用法

```sh
openbot -b lily "整理这份周报的要点"   # 快捷形式，等同 exec
openbot exec -b lily --stdin < notes.txt
openbot exec -b lily -b 小程序交付 Bot "各自评估这个方案的风险"
openbot send -b lily "长任务"          # 只派发，打印任务 ID
openbot tasks / openbot task <ID> / openbot wait <ID> / openbot cancel <ID>
openbot bots / openbot bot lily / openbot status
openbot --json ...                     # 机器可读输出
```

退出码：0 成功；1 失败/取消；2 用法错误；3 结果未知/超时；4 桌面端不可达。

## 执行语义与边界

- 任务按接收 Bot **已保存的执行器绑定**执行：默认 `dsh` 内核 + 该 Bot provider 的 API 连接（即"dsh API"路径）。用户不做任何 UI 发布/授权仪式。
- 与已发布外部服务相同的执行策略：**纯文字门面**——无工具、无原生 CLI/ACP Bot（`CLI_ACP_UNSUPPORTED`）、隔离会话、不读取桌面记忆/文件/私聊；Bot 可用性复用 `BotServiceManager.availability` 单一来源。
- 回环 + 私有 token：服务器只听 `127.0.0.1` 随机端口，token 存 `userData/cli-bridge/token`（0600），端点文件 0644；请求需 `Authorization: Bearer`。
- 任务日志 `jobs.jsonl`（0600）只记状态不记正文；App 重启时 running→`unknown`，**不自动重放**。结果未知/超时以退出码 3 明示，要求用原任务 ID 回查。
- 并发默认 2（可配置），超限 `CLI_BUSY`；取消为请求-确认，不自动回滚副作用。
- `ready`/`completed` 不宣称模型身份：实际模型以 provider 返回为准，本桥不回读 requested/confirmed 模型。

## 验收状态

- `test/cli-bridge.test.js` 11 项（三连全过）：含**真实 ExternalExecutor × dsh Bot × 夹具 provider** 的端到端结果校验、鉴权、可用性拒绝、取消、重启 unknown、并发、体积上限、journal 无正文。
- 命令面验收 12 项（run 目录 `cli-acceptance-output.json`）：桥 HTTP 全命令面 + 真子进程 CLI 参数面。
- **两进程 CLI↔桥 实测在本工具 shell 内被环境阻断**（子进程无法连接他进程回环监听，证据 `cli-two-process-block.json`）；正式安装后在真实桌面复验，此前不计为已验证。
- `check:ui-baseline` 通过（无 renderer 改动）。
