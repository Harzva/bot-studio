# SuperTerminal 历史与 BOT 默认设置（OpenBot 0.14.3）

命令历史、搜索、显式重跑和每 BOT 默认设置已合入本机原生主线，并安装到 `/Users/mac/Applications/OpenBot.app`。保留既有 Zhitro 与已合功能，没有覆盖办公室、多 Codex、SSO 等独立 WIP。适配器 `0.1.0-openbot.2`、同源 DSH 插件 `0.1.0-alpha.18`。

入口为 **设置 → 应用连接 → DSH SuperTerminal**。真实 profile 保持插件未安装、未自动启用；需要使用时主动安装并启用。插件和 BOT 工具桥使用同一个终端宿主。后文区分隔离包功能验收与正式真实资料验收。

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

## 实际包、模型与正式安装验收

构建冻结提交 `7b8ef976cf8b692f165ff1e538994d8a1264342d`；902 个运行文件 source `bd1bf9af756aff6dca929ab833df53dce0a01ab3bb194f5b252f41f368088d77`，正式 ASAR `cf4f9eb4245355d616ec982297a7d8d12d85cc3055fb290e971914d04597a80a`。随后只提交交付文档，运行文件摘要保持。UI348／1inline／114资源 `35b28d098125b0f45335df878575adea04aa5727433228fb93ade67959d75139`；生产依赖699包，全文件闭包 `162af4f0d449ab7c0dc30896d186c07aba14585b2cf011d34e478ab729b45b69`。

最终 build06 的真实签名包通过终端36、原生UI36、团队资料16项有界检查，分别含16／19／9图。终端使用真实IPC与捆绑PTY，覆盖历史/搜索/显式一次重跑、每BOT设置隔离和持久化、原始键盘、停机清理与隔离profile正常重启。团队身份和业务接口为本地loopback夹具，不冒称生产云或多机验收。原生MCP另有18次实际操作（17成功和1次预期权限拒绝），生产stdio/Unix socket桥连接真实PTY，设置回读、其他BOT不变、两行命令见证与关闭后零PTY均核对；没有新模型请求。

DSH14、Pi12、legacy/API11，共37次真实DeepSeek Flash请求发生于第一轮实际包 ASAR `23bf3dd86f327ba4b61da78391a25a90b293c35aa987a0f369241321a68fe65e`，各路线完成设置、创建、写入、搜索、一次重跑和关闭。最终包没有重复这37次请求：900个运行文件逐SHA不变，只有终端CSS和UI描述符变化；完整699依赖及其文件闭包一致，形成明确证据桥接。此前697依赖候选被拒；24个缺失的锁定可选依赖文件从已认证旧包恢复，并按完整图谱复核。不能把37次请求改称在最终包重新执行。

native cxluna复核最终包44个截图引用／42个唯一SHA；保留英语历史操作区在取景外、团队重启关闭态重复图、既有浏览器空态和Codex次要ANSI淡字等限制。正式入口另有4图有界复核，包括普通启动、展开的插件设置、重启与最终再打开；真实profile未安装插件的图只证明入口和布局。

正式安装于 `2026-10-23T13:34:28.537Z` 完成。旧App首次Command-Q未退出，失败证据保留；随后正常Quit菜单成功且归档完整，全程无强退或信号。新包普通启动PID39124、重启PID42890均正常菜单退出并归档；最终普通再打开PID45675／parent1，无测试或调试参数，使用原真实home。备份在 `/Users/mac/Library/Application Support/OpenBot Backups/20261023133001529-superterminal-a15c6884`：完整旧App副本和原件回滚包、两个home均保留；两个CLI旁目录原本不存在，验收保持不存在。

12个原BOT／12条原消息、配置/profile/任务/legacy保留，最终再打开后保护字段另核通过。静止业务DB七表schema和全部行相同，仅header27/95计数24→26；索引21798文件／17根／21807位置无增删，2367文件及固定2根只有扫描四列变化。独立裁决通过，不称数据库字节全等。Python观察器曾只认Command-Q，现与已有原生退出契约一致接受匹配的Quit菜单；15项夹具通过，保留首次失败，数据规则未放宽。

永久DMG：`/Volumes/酷狼/构建产物/OpenBot/releases/0.14.3/openbot-superterminal-build-juujRZ/OpenBot-0.14.3-arm64.dmg`，SHA256 `e09d9872e88c2d6c9ccd2433003f361bb520461ea9b4a5453ebed600b037a284`；只读挂载完整77294项与候选、签名一致。本轮验收候选的系统注册已注销，App和证据保留，正式入口唯一。Mac arm64／ad-hoc签名，未公证，本任务未GitHub或云发布。

## 回归与能力边界

源码回归是分次覆盖核心988、43组TAP2538通过／3既有skip，保留原npm与时序失败，窄复核使用原阈值；`fullRegressionRerun:false`，不声称一次完整npm全绿。CSS调整后源码UI35／16图、UI基线268通过。原超时没有已确认的共同根因。

终端仅适用于已接通工具桥的本机个人BOT，不包含远程/团队BOT、SSH或跨重启恢复历史。Codex只验到首次启动TUI，没有登录或发模型提示；其他CLI提供者未逐一登录验证。可选插件入口与BOT工具桥已交付，通用第三方插件市场尚未实现。

所有原始失败、实际包、视觉、模型桥接和正式资料回执见 `/Volumes/酷狼/Benchmark/OpenBot/runs/superterminal-history-install-20261023`；机器摘要见 [superterminal-history-verification.json](superterminal-history-verification.json)。不将有界检查称作全APP所有状态或完整语言/主题/尺寸矩阵验收。

## Warp 参考

Warp 官方源码已下载，固定提交 `1e6c3ae465d6a925a9b97ae03877aaadd159b8f1`，用于参考命令分块与搜索行为。其 `warpui`/`warpui_core` 为 MIT，其他代码为 AGPL-3.0；本增量没有复制 Warp 实现代码。DSH 上游 MIT 来源及逐文件摘要保留在 `vendor/dsh-superterminal-openbot/provenance-alpha17.json`，升级后摘要在 `provenance.json`。
