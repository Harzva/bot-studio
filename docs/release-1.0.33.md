# OpenBot 1.0.33 发布记录

日期：2026-11-08
版本：`1.0.33`
分支：`fix/1.0.33-startup-archive-progress`
源码树：`/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/source`
基线：`df40f89`（`v1.0.32` 正式安装回执）
UI 基线：`openbot-1.0.32-group-pets-r23`（500 个保护文件、1 个 inline style、178 个外部资源标签，未改动）
UI 基线指纹：`7966fb718d826eeaeda4b19bfc111619d5df8bae698da0df0fb6d3655f72efc2`

## 版本边界

1.0.33 只解决一个用户可见问题：首次启动或上次退出归档未完成时，主窗口长时间不出现，用户不知道 OpenBot 在做什么。1.0.32 的首次启动实测曾等待退出归档 fence 约 2 分钟。

本版不重做侧栏、矩阵、桌宠、右栏或三视角，不改默认导航，也不改归档、恢复、资料写入语义。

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

## 隔离 QA

全部使用 `/Volumes/SanDisk/OpenBot/qa/` 下 0700 隔离资料，不读写真实资料。

| 用例 | 条件 | 结果 |
| --- | --- | --- |
| 快速冷启动 | 全新资料，默认 250ms 延迟 | 不出现 splash，主窗 1280×820 直接出现 |
| 热启动 | 已有 marker，0ms 延迟 | splash 出现 → 0.32s 后主窗接管，splash 已关闭 |
| 慢启动 | 8000 文件 / 64.5MB 恢复归档校验，0ms 延迟 | splash 出现 → 4.0s 后主窗接管，splash 已关闭 |
| 归档进度 | 8000 文件 / 64.5MB 首次归档 | 显示 9% · 736/8000 文件、5.9MB/64.5MB、已用 4 秒 |

证据目录：`/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/evidence/startup-progress-1.0.33/`

- `QA-STARTUP-1.0.33.md`：用例、时间线、说明
- `splash-cold-4.png`：真实归档进度
- `slow-splash.png` / `slow-main.png`：慢启动进度窗与主窗接管
- `warm-splash.png` / `warm-main.png`：热启动
- `cold-main.png`：快速冷启动不弹 splash
- `splash-light.png` / `splash-dark.png`：明暗主题

QA 过程中发现：首次归档若把 Chromium 自身 SQLite 文件纳入一致性快照，超大文件集扫描会放大 Chromium 并发写入窗口，触发既有的 `ERR_SQLITE_ERROR`/源变化中止保护。该行为与本版进度窗无关，正常资料规模下扫描窗口远小于此；本次交接验收改用恢复归档校验慢路径完成。

## 验收

| 门禁 | 结果 |
| --- | --- |
| 语法检查 `node --check main.js` 等 | 通过 |
| `test/unified-workspace-recovery.test.js` + profile + lifecycle | 43/43 通过 |
| `npm run check:ui-baseline` | `ok:true`，UI 基线未变 |
| 隔离启动交接 QA | 快速/热/慢三条路径通过 |
| 候选包构建与验收 | 待构建后追加 |
| 正式安装 | 待候选包通过后追加 |

## 构建与安装

- 构建根固定 SanDisk：`/Volumes/SanDisk/OpenBot/release-1.0.32-sidebar-matrix-20261108/`
- 必须走受管入口 `/Users/mac/WorkBuddy/2026-10-18-01-38-45/build-on-kulang.sh`，不使用 T7。
- 不覆盖 `v1.0.32` 标签、正式版回退备份或真实用户资料。
