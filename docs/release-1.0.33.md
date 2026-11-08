# OpenBot 1.0.33 发布记录

日期：2026-11-08（候选构建与实包验收完成于 2026-11-09）
版本：`1.0.33`
分支：`release/1.0.33-composer-20261108`
源码树：`/Volumes/SanDisk/OpenBot/release-1.0.33-composer-20261108/source`
基线：`df40f89`（`v1.0.32` 正式安装回执）
UI 基线：`openbot-1.0.33-appserver-r1`（500 个保护文件、1 个 inline style、178 个外部资源标签）
UI 基线指纹：`7a8feeaba015f831b4297f890d505a6d808a915627d271e7789efcebae3b2318`

## 版本边界

1.0.33 解决两个用户可见问题：首次启动或上次退出归档未完成时，主窗口长时间不出现；工程视角的 Codex 会话没有默认建立可复用的 App Server 连接。1.0.32 的首次启动实测曾等待退出归档 fence 约 2 分钟。

本版同时把执行器切换入口放到输入区，并在切换面板显示每个执行器支持的 harness、可获取模型清单/状态与模型来源。不重做侧栏、矩阵、桌宠、右栏或三视角，不改默认导航，也不改归档、恢复、资料写入语义。

## 方案：可见进度，不是后台归档

启动归档必须持有宿主写栅栏（host write fence），先停止业务写入再复制、校验、发布归档。把它挪到后台线程会让归档与业务写入并发，破坏资料一致性；因此本版保留同步归档，只把“空白等待”改成“可见、可解释的等待”。

- 启动 250ms 后才创建进度窗；正常快速启动不会看到多余窗口，也不增加启动延迟。
- 慢启动时显示当前阶段、已用秒数、归档文件数和字节数；归档读取的是真实进度，不是假动画。
- 进度窗无边框、居中、置顶但不抢焦点（`showInactive`），浅色/深色跟随系统。
- 主窗口 `ready-to-show` 后自动关闭进度窗；主窗 `did-fail-load` 或 renderer 崩溃时也会关闭，避免进度窗永久挡住错误状态。
- 进度上报是 advisory：回调异常不会中断归档或恢复。

### 阶段

| 阶段 | 显示 |
| --- | --- |
| `checking` | 检查资料：备份位置、资料版本与恢复状态 |
| `waiting` | 完成上次退出的归档：等待旧进程退出与归档锁 |
| `archiving` | 归档资料：真实文件数/字节数进度 |
| `verifying` | 校验归档完整性：校验清单与摘要 |
| `publishing` | 写入完成回执：发布归档目录 |
| `ready` | 资料就绪，正在加载 Bot、会话与聊天记录 |

### 改动文件

- `main.js`：`startupSplash` 生命周期、250ms 延迟、阶段文案映射、主窗接管/失败时关闭。
- `renderer/startup-recovery.html`：460×280 进度窗，明暗主题、进度条、文件/字节/秒数、安全提示。
- `src/unified-workspace-recovery.js`：`createWorkspaceArchive` 统计并节流上报 `archiving`/`verifying`/`publishing`。
- `src/unified-workspace-profile.js`：`prepareUnifiedProfile`、`finishPendingProfileArchive` 透传 `onProgress`。
- `test/unified-workspace-recovery.test.js`：进度单调递增与阶段覆盖测试。

## 输入区执行器切换与模型/harness 来源

- 输入框下方工具栏新增常驻执行器按钮（与头部执行器按钮同一对话框），不再需要先把鼠标移到窗口顶部；按钮在安静工具栏模式下保持可见。
- 两种入口共用同一份状态和键盘焦点返回：从输入区打开，关闭后焦点回到输入区按钮；从头部打开，回到头部按钮。
- 切换面板顶部显示模型与执行器目录摘要：`Magpie：已启用 · N 个模型` / `未启用` / `未安装` / `状态未知`，以及当前执行器目录里的 harness 数量。Magpie 状态通过 `magpie:status` 只读获取，不触发安装、启用或同步。
- 每个执行器条目显示它支持的 harness 徽标（`App Server`、`CLI`、`ACP`、`API`、`AG-UI`）、可获取模型清单/状态和模型来源：
  - Codex：使用已缓存的 App Server 模型目录显示真实模型名，来源为 Codex 目录 + CLI 默认/参数；未读取时标为未知，不猜测在线。
  - API：显示当前 API 连接已读取的模型；没有连接级清单时显示 Magpie 网关模型名，仍没有则明确标为“选择后读取”；来源为 OpenBot 模型连接 / Magpie 网关。
  - 其他原生执行器：ACP 协商或 CLI 默认/参数；模型清单未读取时明确标为“需 ACP 协商”或“CLI 默认”，不把未知写成可用。
  - AG-UI：远端 AG-UI 配置，OpenBot 不读取其模型清单。
- 搜索同时匹配执行器名称、ID、描述、harness、模型清单文本和模型来源。

## 工程视角默认 App Server 与 Thread 预热

- 新建工程任务会话时，Codex 选择器只提供 `Codex · App Server`；旧 renderer 传入的 `agent:codex` 也按新规则建立 App Server 绑定，不再新建 Codex CLI 绑定。
- 已持久化的 `choiceId=agent:codex, transport=cli` 历史 Thread 继续按 CLI 解析，只做兼容读取，不迁移、不改写，也不影响新 Thread 的默认路线。
- 打开或切换工程 Thread 时，renderer 只发送 `{spaceId, scopeRevision, threadId, visible}` 到 `unified-workspace:warm-thread`。主进程按 Thread 已冻结的 Home、模型、工作目录和会话身份预热 `thread/start` 或 `thread/resume`。
- 预热只建立 App Server 连接和原生 Thread，不调用 `onSession`、`onDispatch`、`turn/start`，不创建 Run、transcript、activity 或 NativeSessionLink。首次发送复用同一连接，后续发送继续复用同一个 App Server 进程。
- 缺 App Server、预热失败、`thread/start`/`thread/resume` 拒绝和 `turn/start` 失败都保持显式结果：预热失败只返回 skipped，用户可见发送失败保留失败/待核对状态。任何一步都不静默回退到 CLI、ACP、API、另一个 Home 或其他执行器。
- `direct` 与 `daemon/proxy` 都是 App Server 宿主形态；探测失败只会在 App Server 的 direct 宿主内继续，不跨协议降级。

## 隔离 QA

全部使用 `/Volumes/SanDisk/OpenBot/qa/` 下 0700 隔离资料，不读写真实资料。

| 用例 | 条件 | 结果 |
| --- | --- | --- |
| 快速冷启动 | 全新资料，默认 250ms 延迟 | 不出现 splash，主窗 1280×820 直接出现 |
| 热启动 | 已有 marker，0ms 延迟 | splash 出现 → 0.32s 后主窗接管，splash 已关闭 |
| 慢启动 | 8000 文件 / 64.5MB 恢复归档校验，0ms 延迟 | splash 出现 → 4.0s 后主窗接管，splash 已关闭 |
| 归档进度 | 8000 文件 / 64.5MB 首次归档 | 显示 9% · 736/8000 文件、5.9MB/64.5MB、已用 4 秒 |
| 输入区执行器面板 | 980×720 隔离 Electron，假桥 | 6/6 通过：输入区按钮、Magpie/harness 状态、Codex 模型名、Magpie 模型名、ACP 未知态、关闭焦点返回 |
| App Server 选择器 | Chromium 隔离渲染层，真实 renderer | 工程会话选择器显示并选中 `Codex · App Server`；截图见 `appserver-thread-dialog-browser.png` |
| 打包 App Server 端到端 | SanDisk 候选 App、隔离 profile/Home/工程、假 App Server | 12/12 通过：预热 313ms 且零 Turn/零 Run；首轮 337ms、次轮 375ms 均复用同一进程；失败显式返回 `CODEX_TURN_FAILED` 且无回退；正常退出 0，暖子进程已清理 |

证据目录：`/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/evidence/startup-progress-1.0.33/`

- `QA-STARTUP-1.0.33.md`：用例、时间线、说明
- `splash-cold-4.png`：真实归档进度
- `slow-splash.png` / `slow-main.png`：慢启动进度窗与主窗接管
- `warm-splash.png` / `warm-main.png`：热启动
- `cold-main.png`：快速冷启动不弹 splash
- `splash-light.png` / `splash-dark.png`：明暗主题
- 输入区执行器证据：`/Volumes/SanDisk/OpenBot/release-1.0.33-composer-20261108/evidence/composer-executor-models-1.0.33.png`
- Codex 模型清单：`composer-codex-models-1.0.33.png`
- Magpie/API 模型清单：`composer-magpie-models-1.0.33.png`
- App Server 选择器证据：`/Volumes/SanDisk/OpenBot/release-1.0.33-composer-20261108/evidence/verification-1.0.33/appserver-thread-dialog-browser.png`
- 打包 App Server 实包证据：`/Volumes/SanDisk/OpenBot/release-1.0.33-composer-20261108/evidence/package-acceptance-run-2/`
  - `report.json`：12 项检查、预热/两轮复用/失败不回退/退出清理
  - `main-window.png`：主窗口已接管，启动进度窗已关闭
  - `appserver-requests.jsonl`：一次 `thread/start`、三次显式 `turn/start`
  - 验收脚本：`/Volumes/SanDisk/OpenBot/release-1.0.33-composer-20261108/evidence/packaged-appserver-acceptance.js`

QA 过程中发现：首次归档若把 Chromium 自身 SQLite 文件纳入一致性快照，超大文件集扫描会放大 Chromium 并发写入窗口，触发既有的 `ERR_SQLITE_ERROR`/源变化中止保护。该行为与本版进度窗无关，正常资料规模下扫描窗口远小于此；本次交接验收改用恢复归档校验慢路径完成。

## 验收

| 门禁 | 结果 |
| --- | --- |
| 语法检查 `node --check main.js` 等 | 通过 |
| `test/unified-workspace-recovery.test.js` + profile + lifecycle | 43/43 通过 |
| 定向 App Server / 预热 / 生命周期 | 46/46 与 40/40 通过 |
| `npm run test:multi-codex-home` | 127/127 通过 |
| `npm run test:executors` | 230 通过，1 跳过 |
| `npm run test:unified-workspace` | 504/504 通过 |
| `npm run test:agent-adapters` | 67/67 通过 |
| `npm run check:ui-baseline` | `ok:true`，`openbot-1.0.33-appserver-r1`，500 个保护文件 |
| `test/ui-baseline.test.js` | 429/429 通过 |
| 工程会话选择器视觉检查 | 隔离 Chromium 中显示并选中 `Codex · App Server` |
| 隔离启动交接 QA | 快速/热/慢三条路径通过 |
| 候选包构建 | SanDisk `build.srx2y97k`，生命周期 `exitCode=0` |
| `scripts/release-check.js --app-only` | 通过；712 个生产依赖，DSH 0.6.0，CodexHome 0.3.0-alpha.1 |
| 候选包版本/指纹 | `1.0.33`；源码 SHA-256 `8d59ec8c4317ab58031d5b13fa0b6389a270f582834e983371421bfe27de812d` 与当前源码一致 |
| ASAR 与签名 | ASAR SHA-256 `061f809a863f955020ef75270881eebfdba05917329c277568ab7551f8dd2b9e`；`codesign --verify --deep --strict` 通过 |
| 打包 App Server 端到端 | 12/12 通过；默认 App Server、预热复用、禁止回退、正常退出与子进程清理 |
| 正式安装 | 未执行；未获授权覆盖当前正式版 `/Users/mac/Applications/OpenBot.app` |

## 构建与安装

- 源码树：`/Volumes/SanDisk/OpenBot/release-1.0.33-composer-20261108/source`（HEAD `09ec570`）
- 受管构建根：`/Volumes/SanDisk/OpenBot/build-runs/`（本候选 run：`build.srx2y97k`）
- 候选 App：`/Volumes/SanDisk/OpenBot/build-runs/build.srx2y97k/output/OpenBot-darwin-arm64/OpenBot.app`
- 必须走受管入口 `/Users/mac/WorkBuddy/2026-10-18-01-38-45/build-on-kulang.sh`，不使用 T7。
- 不覆盖 `v1.0.32` 标签、正式版回退备份或真实用户资料。
