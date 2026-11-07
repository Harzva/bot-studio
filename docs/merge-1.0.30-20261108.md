# OpenBot 1.0.30 合并记录 · TaskReceipt v0 + Desktop Pet Motion v6

日期：2026-11-08

## 结果概览

| 项目 | 值 |
| --- | --- |
| 合并工作树 | `/Volumes/T7/Builds/openbot-merge-pet-formal-20261108-061203/source` |
| 分支 | `integration/desktop-pet-1.0.30` |
| 合并前目标 HEAD | `b7e301bd8adf060d0af9f24599d194a835b9e8e6` |
| 被合并桌宠提交 | `69743bf6cfc0580579526b74d1a52e55a721e735` |
| 产品合并 HEAD | `4ae048d3b6570af430c459b5072d46ae29889291` |
| 记录提交 | 本记录之后可能追加只改文档的提交；它不改变 `src`/`renderer` 指纹 |
| 目标版本 | `1.0.30` |
| TaskReceipt 来源工作树 | `/Volumes/T7/Builds/openbot-desktop-dev-slot/source` |
| TaskReceipt 来源 HEAD | `f70c8f55115725e96fc90c84ddaa7afb20788950`（1.0.28；TaskReceipt 为未提交增量） |
| 桌宠动效来源 | `/Volumes/SanDisk/OpenBot/pet-motion-20261108-62ee5eef/`（isolated optimization only） |
| 最终源码指纹（1.0.30 目标树） | `44cedbd50744f2a854485f9a2984e70f44907e2ff3b4a3604030b5b409487c60`（1636 文件） |
| 隔离合并树源码指纹 | `0c99a5a10cf40655b7fb472f6c4ad75b918915d18aa6340fe38e132b21d6a934`（1634 文件） |
| UI 报告 | `task-receipt-ui-1.0.30-20261108-r14-target-focused/unified-workspace-ui.json` |
| UI 报告 SHA-256 | `87c9c0cb7af29dce76df1b37d71c5dcfab08c3948e0de70fac28d28b7bec1372` |
| 最终 receipt ID | `receipt_dbd8b16cc111334f5668be1897b3a5ca` |
| 左侧栏默认 | `focused-one-bot`；三视角仅作兼容 opt-in |
| R6 ACCEPT | **1.0.30 尚未重新取得** |

最终验收在目标工作树
`/Volumes/T7/Builds/openbot-harness-adapter-20261107-01a1b522/source-current`
（分支 `codex/history-rail-gutter-20261107`，已快进到同一个合并提交
`4ae048d3…`，版本仍为 `1.0.30`）重新执行；报告和 receipt 不使用隔离树
r13 的旧值。合并记录本身的后续文档提交不进入
`src/build-fingerprint` 的 desktop 指纹范围，因此 `44cedbd5…c60` 始终对应
产品合并提交 `4ae048d` 的 `src`/`renderer` 内容。
目标树指纹比隔离树多 2 个文件，差异仅是目标树原有、被 Git 忽略且被指纹
计入的两个 `vendor/cua-driver/cua-driver` 二进制；跟踪源码与合并提交一致，
因此两个指纹不能混用。

旧 1.0.28 证据 `b97a5c67…`、`9b01328b…`、`receipt_1ad2f59e…` 仅保留为历史，
不用于证明 1.0.30 通过。

## TaskReceipt v0 来源与移植方式

目标树不包含 `f70c8f55115725e96fc90c84ddaa7afb20788950` 这个 commit 对象，
因此没有使用 cherry-pick。TaskReceipt 是来自 1.0.28 开发槽未提交增量的
**语义移植**：

- `src/task-receipt.js`、`test/unified-task-receipt-protocol.test.js`、
  `test/unified-workspace-task-receipt.test.js`、`docs/task-receipt.md` 新增。
- `src/unified-workspace-store.js`、`src/unified-workspace-service.js` 与来源
  工作树的最终内容一致；1.0.30 目标树在这两处没有需要改写的冲突。
- `renderer/openbot-unified-workspace.js` 以 1.0.30 现有渲染结构为底，接入
  TaskReceipt 回执条、展开区、封存、unknown 锁和焦点恢复；没有整份覆盖
  1.0.30 renderer。
- `renderer/openbot-unified-workspace.css` 只追加回执样式，保留 1.0.30 的
  现有布局、主题和左侧栏样式。
- `test/unified-workspace-ui.e2e.js` 以 1.0.30 的 focused 单 Bot 侧栏为默认
  场景重写验收路径；旧三视角契约保留为
  `OPENBOT_UNIFIED_UI_FULL_VIEWS=1` 显式回归。
- 两份 unified workspace contract 只增加 TaskReceipt 相关约束。

必须保留的语义均已保留并通过 1.0.30 树重新测试：

1. ContextSnapshot 摘要使用 store 原始 preimage，不消费 `present()` 脱敏 items。
2. `operationMetadata` 同时绑定 `expectedTaskRevision` 的 presence 和值，
   并进入 request digest 与 operation replay。
3. duplicate anchor 持久化调用者 `operationId`；证据变化后仍重放首次 anchor。
4. 完成命令只在 `!applied.replayed` 时自动封存。
5. Run 结算先自动封存，再 `wakeContinuation`。
6. 自动封存 at-most-once；失败不阻断、不自动重试、不补写。
7. running-only 场景 `overallCoverage=partial`。
8. UI 顶层计数和按 Run 证据行在 unknown / not_applicable / missing 下不显示裸零。
9. known `UW_RECEIPT_STALE` / `UW_RECEIPT_CONFLICT` 先重读 WorkTask detail。
10. unknown seal 不自动重试；DOM 重建后保留锁和焦点。

## 左侧栏冲突处理

1.0.30 的交付默认继续使用 focused 单 Bot 侧栏。合并没有恢复三视角作为默认，
也没有覆盖置顶 Bot、项目关联或现有导航逻辑。focused e2e 明确断言：

- `navigationMode=focused`
- `sidebarMode=focused`
- `.ouw-switcher` 存在但不可见
- 可见视角 tab 数为 0
- 两个 Bot 与置顶容器仍存在

三视角只保留为兼容测试，不再参与产品默认判断。

### `/Volumes/SanDisk/OpenBot/sidebar-modes-20261108/source` 候选审计

该候选不是可直接合并的干净分支：HEAD 为
`4241cbff21e8d765f285d3b7de62eea6db22e120`，版本仍是 `1.0.28`，工作树含
35 个已修改文件和 5 个未跟踪文件，覆盖 `main.js`、`preload.js`、
`renderer/index.html`、scoped memory、benchmark、task artifact 等多个
不相干方向。按用户要求，没有 stash、reset、覆盖或整树合并它的 WIP。

逐项对比结论：

- 它的 focused 单 Bot 导航逻辑已经存在于 1.0.30。两边
  `docs/focused-sidebar-20261105.md` 字节一致，SHA-256 均为
  `f3304d00a8f21da391e0bb6a6a8f6854cf85e6c5ac4f923dd74bbe714f3fdfcd`；
  候选 HEAD 已包含提交 `2415826`，1.0.30 主线也包含同一提交。
- 候选真正新增的侧栏差异只有 `sidebarVisualMode: classic | dynamic`
  的双列卡片外观及其偏好、测试和 CSS。它不是新的 Bot / 项目 / 文件
  “视角”，但需要改 `renderer/index.html` 的侧栏底部控件、保存/恢复链路、
  导入导出和 UI 基线，属于独立的 UI 功能，不是 TaskReceipt 或桌宠合并的
  必要部分。
- 候选的其余改动（CPF 帧、markdown 任务预览、记忆、benchmark 等）与本次
  合并无关，且属于其他方向 WIP。

处理决定：保留 1.0.30 现有 `focused-one-bot` 外观和置顶逻辑，不移植
`sidebarVisualMode` 开关，也不恢复三视角默认。若后续要采用 classic/dynamic
卡片外观，应由该 UI owner 在干净的 1.0.30 基线上单独提交，并重新更新
UI 基线、截图和 e2e；本轮不把该候选的 WIP 或旧 1.0.28 证据算作 1.0.30
的通过证据。

## SanDisk 桌宠 v6 动效

该目录自述状态为 `isolated-optimization-only; NOT merged, NOT installed,
NOT a completion`。本次没有整份覆盖，也没有把它的证据当作 1.0.30 验收：

- `renderer/desktop-pet.js` 的 1.0.30 基线 SHA-256 为
  `d4922048d2dc5f779cf73e8299a3626bce7317e9828ec7bdb1dd5e8249cdc33a`，
  与 SanDisk baseline 相同，因此 v6 JS 被精确移植；最终 SHA-256 为
  `16de6dbc3ca9651e3afa7d2cf53efd94560482a92ebddfc2469603ba7f773451`，
  与 SanDisk v6 完全一致。
- `renderer/desktop-pet.css` 只吸收 v6 的三类视觉改动：
  waiting/error 气泡 attention pulse、气泡底色/文字颜色过渡、
  facing 使用独立 `scale` 而不是与 gait 冲突的 transform flip。
- 保留 1.0.30 自有 `.pet-avatar-holder` 选择器，因此最终 CSS SHA-256 为
  `1d1deeb93b34e03742f7a45da5101b9e6879fb9b6f28fe98950ea710ef691831`，
  与 SanDisk v6 的 `060179ca…` 有意不同。
- 没有改变投喂 drop overlay、ESP32/硬件、多宠或皮肤包逻辑。

SanDisk 行为门禁在 1.0.30 文件上重新执行：`51/55`。通过的 51 项包含所有
运行时行为检查；失败的 4 项只是 `v2`/`v3-v4`/`v5`/`v6` 的 CSS 字节快照
比较，原因是刻意保留 `.pet-avatar-holder`。不能把 SanDisk 原来的 `55/55`
或 `20/20` 直接写成 1.0.30 通过证据。

## 1.0.30 重新执行的测试

| 验收组 | 结果 | 证据 |
| --- | --- | --- |
| TaskReceipt 定向（1.0.30 目标树） | `50/50` | `target-task-receipt-50.log` / `/tmp/openbot-130-target-task-receipt-50.log` |
| 全量 unified workspace（1.0.30 目标树） | `463/463` | `target-unified-workspace-463.log` / `/tmp/openbot-130-target-unified.log` |
| 桌宠/硬件/皮肤定向（1.0.30 目标树） | `28/28` | `target-pet-28.log` / `/tmp/openbot-130-target-pet-28.log` |
| 桌宠 v6 行为门禁 | `51/55`；4 项为预期 CSS 快照差异 | `pet-gates-1.0.30/receipt-motion-checks.json` |
| focused 真实 Electron UI e2e | `ok=true`，RCPT01–RCPT07 全部通过 | 见下方 UI 证据 |

以上三组日志均在目标树
`/Volumes/T7/Builds/openbot-harness-adapter-20261107-01a1b522/source-current`
重新执行，不复制 1.0.28 的 `463` 数字。

focused UI e2e 关键结果：

- `pageErrors=[]`
- `requests=[]`
- `sourceSha256=44cedbd50744f2a854485f9a2984e70f44907e2ff3b4a3604030b5b409487c60`
- `sourceFingerprint.stable=true`
- `exits=[{"code":0,"signal":null}]`
- `autoSealTrigger=run_settled`
- `knownStale.detailCalls=1`
- `knownConflict.detailCalls=1`
- `unknownSeal.sealCalls=1`
- DOM 重建后 `rebuiltUnknownSeal.sealCalls=1`
- RCPT01–RCPT07 均有 acceptance 记录

UI 证据目录：

`/Volumes/T7/Builds/openbot-merge-pet-formal-20261108-061203/task-receipt-ui-1.0.30-20261108-r14-target-focused`

包含 focused 单 Bot 侧栏、项目详情、回执展开、stale、unknown、重载和封存截图。
报告 SHA-256 为 `87c9c0cb7af29dce76df1b37d71c5dcfab08c3948e0de70fac28d28b7bec1372`，
最终 receipt 为 `receipt_dbd8b16cc111334f5668be1897b3a5ca`。

## 边界核对

- `package.json` 与 `package-lock.json` 保持目标树内容；临时 merge scripts
  已从 `package.json` 撤回。
- 相对合并前 `b7e301b`，`main.js`、`preload.js`、`renderer/index.html` 和
  `renderer/ui-baseline.json` 的差异全部来自被合并的功能线
  `69743bf6…`；TaskReceipt 和 v6 动效补丁没有新增改写这些文件。
- `main.js` 只增加桌宠投喂的 `feedCompanionBot()` 和
  `DesktopCompanion.onFeedFile` 接线；`preload.js` 只增加
  `onCompanionFeedFile` 订阅；`renderer/index.html` 只增加 AI pals/Clawd
  脚本、Agent→桌宠映射和投喂事件处理；没有混入 TaskReceipt、三视角或
  其他 owner 的侧栏实验。
- `renderer/ui-baseline.json` 的变化只对应桌宠、角色、皮肤和硬件头像资源：
  `desktop-pet.*`、`openbot-characters.js`、`openbot-skin-registry.js`、
  `openbot-skin-market.*`、`hardware-avatar-*` 以及 `externalResources.tags`
  从 172 到 174。其余清单未改。
- `scripts/check-ui-baseline.js` 相对 `b7e301b` 没有差异。
- 未运行 `npm run check:ui-baseline`。
- 未构建、未安装、未替换 `/Users/mac/Applications/OpenBot.app`。
- 未修改 ProjectWatch、Explore、Published Runs、Bot Service 或其他 owner WIP。
- CXF 仍为 timeout / unknown，不能写成通过。

## 未完成 / 阻断项

1. **R6 ACCEPT 尚未在 1.0.30 重新取得。** 当前只有 1.0.30 树重新执行的测试、
   UI e2e 和证据；没有独立 reviewer 针对 1.0.30 给出新的 R6 ACCEPT。
   因此不能写“1.0.30 已通过 R6”。
2. UI 基线 owner 仍未解除阻断；`check:ui-baseline` 与基线更新保持未完成。
   当前基线对 4 个文件已过期：`renderer/desktop-pet.css`、
   `renderer/desktop-pet.js`、`renderer/openbot-unified-workspace.css`、
   `renderer/openbot-unified-workspace.js`；其余 494 个已登记文件摘要一致。
   这是 TaskReceipt + 桌宠 v6 的预期变化，不能通过跳过守卫或改基线摘要
   冒充通过，必须等基线 owner 解除阻断后单独复核。
3. 正式 App 安装验收（原 6.3）未执行。
4. CXF 复核保持 timeout / unknown。
5. 旧 `desktop-companion.e2e.js` / `pet-hud.e2e.js` 中仍有与 1.0.30
   合并后 UI 不一致的旧断言（角色数、品牌选择器、无 Bot 时窗口行为），
   本轮没有把它们当作 TaskReceipt 的正式 UI 门禁。

## 结论

TaskReceipt v0 已语义并入 1.0.30 树，保留 1.0.30 架构和 focused 单 Bot
侧栏；SanDisk 桌宠 v6 已按 JS 精确、CSS 增量的方式吸收。1.0.30 树的定向
测试、全量 unified workspace 和真实 focused Electron UI e2e 已重新通过。
这仍不是 1.0.30 的最终 R6 ACCEPT，也不是构建、安装或正式 App 发布结论。
