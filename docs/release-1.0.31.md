# OpenBot 1.0.31 发布记录

日期：2026-11-08
版本：`1.0.31`
分支：`release/1.0.31-20261108`
源码树：`/Volumes/SanDisk/OpenBot/release-1.0.31-20261108/source`
基线：`71846fb`（`v1.0.30-rc1`，1.0.30 集成候选）
冻结源码提交：`d574d855ae408f5e11a3c9958a7e405fd49f8111`
冻结源码指纹：`99ae154925e981cdf87252540e65a20ac40671c1eaf33382f67bf67182d2ccac`（1644 文件）
UI 基线：`openbot-1.0.31-warm-perspectives-r17`（500 个保护文件、1 个 inline style、178 个外部资源标签）

## 版本边界

1.0.31 在 1.0.30 集成候选上增量合入，不重用旧候选包、旧 ASAR 或旧验收值：

- Codex 常驻 app-server + 工程 Thread 预热
- 智能体记忆迁移 + Markdown 会话
- 上下文治理、模型能力缓存与溢出恢复
- 设置入口 rail、Pin/Hide、聊天记录导航
- 三视角联动（实验，默认关闭）
- 既有 TaskReceipt、桌宠/皮肤/ESP32、侧栏分组、审批摘要、执行器适配不回归

三视角实验默认关闭；未开启时仍使用 focused 单 Bot 侧栏。它不是新的默认导航，也不改变普通 Bot 聊天路径。

## 功能说明

### Codex 暖会话

工程 Thread 首次打开时完成 `thread/start` 或 `thread/resume` 并保留连接；同一 Home、cwd、Thread、Bot、授权与工具身份下，后续轮次复用同一 attach/process。`daemon` 按 Home 共享，`direct` 每会话一个长期进程；任一探测失败回退 `direct`，不靠版本号推断能力。

预热只建立连接，不创建 Run、transcript、operation、activity，不写 `NativeSessionLink`，不请求审批，不调用 `turn/start`。真实发送仍按 `guard -> attach -> identity match -> onSession -> onDispatch -> turn/start -> terminal` 顺序执行。

`warmKey` 绑定 Home、cwd、二进制/helper、credential store、runtime authorization、MCP/电脑工具身份与 Thread/Bot/Home 绑定；环境变化触发 `CODEX_SESSION_ENVIRONMENT_CHANGED`，不会复用旧连接。`busy` 的第二 writer 返回 `CODEX_THREAD_BUSY`，不 fork；`unknown` 立即退出暖池并由既有 unknown 门禁拦截，不自动重放。

### 记忆迁移与 Markdown

设置页的“记忆迁移”可扫描 Grok Bot、Codex、Kimi 等本机会话，先预览再导入。来源只读，常见密钥自动隐藏，重复导入跳过；可将每个会话建成独立 BOT，也可并入现有 BOT。导入后的会话和普通聊天都按同一 Markdown 渲染路径显示。

### 上下文治理

模型能力按账号、endpoint、provider 和 catalog 版本隔离缓存；未知窗口不根据模型名猜值。派发前按窗口扣除输出 reserve，确定性地压缩旧消息并保留任务目标、系统规则、当前任务和完整工具批次；溢出恢复显式报告，不把未知结果伪装成失败或成功。

### TaskReceipt 与安全边界

TaskReceipt v0 保留完成回执、按 Run 证据、unknown 锁和显式解封；完成命令自动封存至多一次，失败不自动补写、不自动重试。取消/中断的已知终态、延迟 `turn/start`、close 竞态和重复回执均有回归覆盖。

### 桌面 rail 与侧栏

最左侧新增常驻 app rail：侧栏工具、固定/隐藏当前 Bot、设置入口和菜单定位都固定在 rail；设置不再重复出现在账户菜单。聊天记录增加独立导航和面板。1.0.30 的桌宠、皮肤市场、ESP32 同步、侧栏分组/拖拽、远程状态与头像尺寸保留。

### 三视角联动（实验）

设置中开启后，顶部只保留一个视角按钮，在 BOT、任务会话和文件之间轮换；左栏只显示当前视角，右栏在同一个滚动容器中展开另外两类的已记录关联。中心对象、草稿、选择、Run 和发送目标在纯视角旋转时不变；关闭实验恢复原有导航。偏好按空间持久化，写入串行合并，避免旧确认覆盖新选择。

## 本轮验收

| 门禁 | 结果 |
| --- | --- |
| warm/app-server 定向 | 164/164 |
| 记忆迁移 + Markdown | 33/33 |
| 上下文治理 | 147/147 |
| multi-codex-home | 125/125 |
| executors | 230 pass / 1 skip / 0 fail |
| agent adapters | 67/67 |
| unified workspace（合入三视角后） | 502/502 |
| UI baseline | 429/429 |
| focused sidebar / preference / perspective 单元 | 88/88 |
| 功能包（皮肤、桌宠、记忆、上下文、模型能力） | 122/122 |
| 三视角 EX12–EX16 隔离验收 | PASS |
| 侧栏头像 source-Electron 渲染 | 52 项 PASS |

## 实包构建与候选验收

受管构建：SanDisk `build.opmp2644`，`./build-on-kulang.sh --app-only`，退出码 `0`。

| 项目 | 值 |
| --- | --- |
| 候选 App | `/Volumes/SanDisk/OpenBot/build-runs/build.opmp2644/output/OpenBot-darwin-arm64/OpenBot.app` |
| Bundle 版本 | `1.0.31`（`CFBundleShortVersionString` / `CFBundleVersion`） |
| ASAR SHA-256 | `1b2db52a0913abd6cb6476527422d42dbad379c87560c716a9a548fa2c5feab4` |
| 构建输入源码指纹 | `a4785b1d2728e4b69a2882d5e20b14733c5eece89124269ba44503b96856087e`（1646 文件） |
| UI 基线指纹 | `99ae154925e981cdf87252540e65a20ac40671c1eaf33382f67bf67182d2ccac`（1644 文件） |
| CUA 驱动 | `92067848d0eeb9de76929fbd06a137af801b0ff6caedbb3109bd7a6cc84a1f9f`，Team ID `YCK386LBJ7` |
| 签名 | ad-hoc，`codesign --verify --deep --strict` 通过；未公证 |

两个指纹的差值只来自构建输入中的两份 Git 忽略官方 CUA 可执行文件（`vendor/` 与构建同步后的 `cloud-resources/vendor/`），不是 UI 保护文件变化；`check:ui-baseline` 与 `release-check --app-only` 均通过。

候选包隔离验收：

| 门禁 | 结果 |
| --- | --- |
| `release-check --app-only` | 通过（712 依赖、DSH 0.6.0、CodexHome 0.3.0-alpha.1、UI 基线一致） |
| 暖会话候选包矩阵 | 12/12 检查通过；两轮复用同一 app-server 进程，A/B/A 不增进程，unknown 阻断、显式确认后继续，取消后下一轮可继续 |
| 暖会话延迟 | 首发 `turn/start` 143 ms，第二轮 144 ms；8 次 submit→turn/start：P50 234 ms、P95 332 ms |
| 三视角 EX12–EX16 候选包验收 | 通过（任务/日常/原生分类、原生身份只读、跨 BOT 投递、视角轮换保持协作计数） |

证据：

- `/Volumes/SanDisk/OpenBot/release-1.0.31-20261108/evidence/warm-package-20261108/candidate-matrix-20261108T101347.json`
- `/Volumes/SanDisk/OpenBot/release-1.0.31-20261108/evidence/perspectives-candidate-20261108/perspectives-acceptance.json`

## 正式安装

安装前备份并逐文件校验了原正式版：

| 项目 | 值 |
| --- | --- |
| 旧正式版 | `1.0.29` |
| 旧 ASAR | `e2497c5f97e6898ceffd3ea465129021d706d10a96957313f3ac56b4b36fae7f` |
| T7 回退副本 | `/Volumes/T7/OpenBot/backups/openbot-1.0.29-pre-1.0.31-20261108/OpenBot-1.0.29.app` |
| 备份文件数 | 73904（与原 App 逐文件 SHA-256 清单一致） |
| 备份清单 SHA-256 | `7f98ebfc1a3b1cc0a307de6182e396e319acf682b75a37882f9a497f2de179a4` |
| 内盘 held 包 | `/Users/mac/Applications/.OpenBot.held-1.0.29-pre-1.0.31-20261108.app` |

原 1.0.29 实例 `32761` 正常退出，未发现活跃 canonical 安装锁。新候选先复制为同卷 stage，再原子替换到 `/Users/mac/Applications/OpenBot.app`；候选与正式实体 73904 个文件逐项比较无差异，严格签名、版本、ASAR、CUA 驱动均复核通过。`/Applications/OpenBot.app` 兼容链接仍指向正式实体。

首次普通 LaunchServices 启动触发了 macOS“OpenBot 想访问可移除宗卷上的文件”授权提示；按用户既有“始终允许、不用问我”的 OpenBot/T7 授权点击允许后，启动继续完成。该阻塞不是产品启动崩溃。最终普通实例：

- PID `96142`，PPID `1`，Renderer 进程存在，窗口正常显示。
- 真实资料保持 `43 Bots / 33 DeepSeek / 1465 条消息`，与安装前记录一致；主 Bot 仍为 `wave_brain`。
- 正式安装回执：`/Volumes/SanDisk/OpenBot/release-1.0.31-20261108/evidence/formal-install-20261108/install.json`。

## 尚未由本记录声称完成

- 暖会话延迟只在隔离候选包测得，未在真实用户资料上重放一轮真实模型任务；延迟数字不包含模型推理耗时。
- 三视角为默认关闭实验；候选包覆盖隔离资料下的实验路径，正式安装后未在真实资料中切换到实验模式。
- 不使用旧 1.0.29/1.0.30 包、旧 ASAR `e2497c5f…` 或旧候选作为 1.0.31 证据。
