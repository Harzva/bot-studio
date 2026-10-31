# 1.0.13 会话单行视图发布说明（独立实现与边界记录）

日期：2026-10-31。本版（1.0.13）由本仓独立实现并验收。本文记录实际实现范围、验收证据与诚实边界，供发布与后续维护参考。

## 实际实现范围（本仓独立完成）

- **会话视角单行化**：任务/会话行 32px 单行（标题省略 + 唯一可行动状态芯片五态），信息迁移至详情页；当前行持久高亮与关闭路径清除。
- **统一工作区协作底座**：参与 BOT 三联系（`bot_participates_thread`）、BOT 自建任务会话、上下文自动压缩、事件驱动续办（含跨 BOT 等待列出/关闭）、分域记忆审查（提案-审批-通知）、跨 BOT 消息、执行配置调优（挂起生效）、服务层执行器工具合同、Flavor 差异表（部分接线，见边界）、冻结式 schema 迁移链（workspace.db v2）、provider 分账预算、启动恢复增强、AG-UI outcomeUnknown 语义。
- 本轮功能由本仓独立实现；未引入本轮研究参照的 nightly-labs/openbot 上游代码。仓库既有第三方依赖及 vendor 产物仍按各自许可与来源记录管理。

## 验收证据

- 最终验收报告：`research/acceptance-m1-m14-20261031/SESSION-SINGLELINE-VERIFY.md`（结论：源码功能与视觉通过，可登记基线）。
- 单行专项 28/28；136 次行测量均 32px；短状态全文不裁切；实际背景最小对比度 7.52:1；原历史 E2E 13/13；7 次限时内正常退出与完整归档。
- 前序验收：`RE-VERIFY.md`（M1-M16 轮）+ `PI-SESSION-SINGLELINE-HANDOFF.md`（七轮修正回执，冻结指纹逐轮登记）。
- 测试：`test/unified-workspace-service.test.js` 56/56；`test/agent-workspace-renderer.test.js` 4/4。

## 诚实边界（不可宣称项）

1. **执行器工具（M14）**：仅服务层工具合同（身份绑定/幂等/活动运行校验）经宿主回调 fixture 验收。**生产 main.js 的执行通路尚未把工具清单转发给真实模型**——不声明"模型自主调用五工具"、"obcodex/obkimi 原生调度接通"或"RSI 完整接通"；接线属后续工作。
2. **Flavor 差异表（M4）**：仅 `turnFailureMessage` 文案钩子已在失败路径接线；`sessionLost`/`emptyAnswer` 钩子与 flavor 登记未实际启用（缺省即默认行为，待观察到具体执行器版本差异再登记）。
3. **上游参照**：计划文档中的 nightly-labs/openbot 快照 `6ed78f8` 仅为**旧计划阶段的研究参照引用**，当前对象已不可重验；本机 `/tmp` 现存克隆的 LICENSE 为 **PolyForm Noncommercial**——不可声称核验过其 MIT 许可，**未打包任何该上游代码**。
4. **协作评审**：Kimi CLI 完成过只读方案评审（有调用回执）；AGY/ZCode 未实际调用；不把直接 CLI 调用记为原生集成验收。

## 数据迁移与回退（重要）

- 本版 workspace 数据库升级到 **schema 2**（冻结迁移链：新库逐版建表、旧库续跑、越界版本拒绝）。
- **schema 2 数据目录必须配对 1.0.13 及以上 App 使用**。如需回退到旧版本 App，必须使用**升级前的 profile 备份**（配对旧 schema）——不可用新 profile 直接配旧 App（越界版本会被 `UNSUPPORTED_SCHEMA` 拒绝打开，这是刻意的防降级保护）。

## 2026-10-31 联合发布收尾

- 在会话单行与 schema 2 修复之上，按文件合入 Bot 统计独立候选 `5fc91a633eeec36b32aead7dca04b66cdacc1c17` 的 25 个产品、文档与测试文件，保留当前主线版本及联合 UI 基线；未覆盖其他已合入的办公室、矩阵、实例与 WorkBuddy 改动。统计的原始独立验收与本轮联合包验收分开记录。
- 补齐完成迁移的回放检查：`workspace.db` 的实际 schema 必须等于声明目标。真实 v1 库替换已完成 target2 产物的对抗测试先失败，再修复通过；拒绝时不重跑投影、不升级或改写源与 journal。
- 独立完整工作区回归 365/365 通过；恢复文件 19/19 为其中子集，不相加。源码通过不替代联合包、正常退出归档与正式安装后的核验。
- 受管构建与正式安装证据在 `/Volumes/T7/Builds/openbot-release-session/release-20261031-3rq68gj8`；最终发布报告另行登记。本次源码提交不表示已经替换正式 App 或完成公开分发。
- 统一入口与自动路由的当前范围见 [执行器能力矩阵](executor-support-matrix.md) 和 [路由路线](harness-routing-roadmap.md)。
