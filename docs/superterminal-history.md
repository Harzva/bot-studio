# SuperTerminal 历史与 BOT 设置增量

本候选从基础接入提交 `e8cafcf` 继续，适配器 `0.1.0-openbot.2`，同源 DSH 插件候选 `0.1.0-alpha.18`。没有替换正式 App 或真实资料。原安装入口继续为设置 → 应用连接 → DSH SuperTerminal；不会启动第二套终端宿主。

## 本轮行为

- Shell 命令分块显示退出状态、耗时及输出；搜索命令/输出并按结果筛选。当前 PTY 内存最多保留最近 50 条和 1 MiB 文本，单条输出上限 32 KiB；关闭或重启不恢复历史。
- 复制完整命令；显式重跑完整、已结束的单行命令。使用当前 Shell 的目录和环境，不恢复原先目录。多行、控制字符、截取或未完成记录不能重跑。
- 重跑复用输入租约与递增序号；要求新的空闲提示符且没有未提交输入，检查前台进程组及调用权限。输入交接、重复请求、取消或结果不确定均不会自动重试。
- 所有已接入工具桥的本机个人 BOT 可操作自己的终端并修改自己的默认启动器、行数和列数。全局安装、启停和默认设置仍由实际主 BOT 经审批管理。

## 工具调用

工具名仍是 `terminal_manage`，参数 `{operation, json}`；`json` 为操作参数对象的 JSON 字符串。身份和目录由宿主绑定，模型不能指定另一个 BOT 或工作目录。

| operation | 参数 | 返回/影响 |
| --- | --- | --- |
| settings | `{}` | `revision` 与自己的 `settings` |
| settingsUpdate | `expectedRevision`, 可选 `rows`, `cols`, `defaultLauncher` | 保存自己的新建终端默认值；已有终端不变 |
| commands | `terminalId`, 可选 `lastN` 1–50、`query`、`status` | 当前终端最近记录；状态为 running/succeeded/failed/interrupted |
| rerun | `terminalId`, `commandId`, `lease`, `sequence` | 取得新 `nextSequence`；BOT 审批展示保存的完整命令 |

示例：先 `settings`，随后 `settingsUpdate` 的 json 为 `{"expectedRevision":2,"rows":32,"cols":120,"defaultLauncher":"shell"}`。版本冲突后必须重读再决定，不盲目重试。未独立配置的 BOT 继承全局默认值；支持最多 32 个独立默认设置档案。共享修订号会在任何设置变更时递增。

历史工具回包为控制上下文体积最多返回 8 条，输出摘录最多 300 字符；完整命令保留，`truncated/totalMatches` 标识省略。人类界面可查看当前保留的最多 50 条。CLI Agent 仍使用原生 PTY；只有普通本机 Shell 产生命令分块。

## 验收与交付边界

真实 PTY 验证命令块、搜索、一次重跑结果、重复序号和未提交输入拦截、控制权交接、跨 BOT 隔离、默认设置持久化和停机清理。DSH、Pi、legacy/API 三种真实工具运行时均以受控模型回复依次调用设置、创建、写入、历史、重跑和关闭；原生 MCP 端到端验证工具暴露及普通 BOT 设置。未调用真实模型订阅，不把夹具模型称为真实账户验证。

界面采用实际 JS/CSS 的 headless 浏览器交互及截图验证；此增量没有正式 App 打包/安装验收，不能沿用基础版包的验收声明。正式安装窗口由其他任务持有。合入时保留届时主线（包括 Zhitro 等增量），不得用此旧基线整包覆盖新 App。`native-superterminal-openbot-20261023` 是已被替代的原型；其 WIP 保留用于追溯，不参与本候选。

不包含团队/远程 BOT 执行、SSH、跨重启终端恢复或任意第三方插件市场。现有“应用连接”中的可选插件入口与 BOT 工具桥已接通；更广泛的市场仍需独立注册/分发协议。

## 本地候选交接

产品增量提交 `8118e6d`，独立 UI 基线登记提交 `6d7f8cf`。当前共享主线已前进到 Zhitro 的 `10a61ef`；本分支未覆盖该主线。基础接入 owner 的完整候选现为 `2d32704`，本历史增量从其产品提交 `e8cafcf` 分支，合入时应保留该 owner 后续增加的 GUI 安装锁检查与验收记录。

验证原始记录在 `/Volumes/酷狼/Benchmark/OpenBot/runs/superterminal-20261023`：插件 201 项中 200 通过、1 项原有跳过；OpenBot 终端专项 37/37、工具运行时闭环 4/4、相关权限与 PTY 回归 37/37。UI 守卫通过；266 项基线测试首轮仅旧基线名称断言失败，修正该断言后定向复测通过，其余 265 项原先已通过。保留失败日志，不把分次验证称作一次全量绿灯。

下一步正式集成应从届时最新原生主线窄合基础插件和本历史增量，重新登记合并后的 UI 摘要、使用 `build-on-kulang.sh` 构建，并在安装窗口 owner 释放后验收实际包、备份资料及正式安装。这里的 DSH alpha.18 压缩包供原生 DSH 插件使用，不能用作 OpenBot 的完整 App 安装包。

## Warp 参考

Warp 官方源码已下载，固定提交 `1e6c3ae465d6a925a9b97ae03877aaadd159b8f1`，用于参考命令分块与搜索行为。其 `warpui`/`warpui_core` 为 MIT，其他代码为 AGPL-3.0；本增量没有复制 Warp 实现代码。DSH 上游 MIT 来源及逐文件摘要保留在 `vendor/dsh-superterminal-openbot/provenance-alpha17.json`，升级后摘要在 `provenance.json`。
