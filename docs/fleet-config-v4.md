# Fleet 配置 v4：先让主 Bot 能管理已有 Bot

**Fleet 命名 v4 是配置规则，OpenBot 0.4.1 是应用版本，两者独立编号。** 本轮以 [`Harzva/grokbot-fleet-config@77eeb4c`](https://github.com/Harzva/grokbot-fleet-config/commit/77eeb4c0391b7a4edb25483b68b4fe08956a4893) 为能力验收样本。0.4.1 已完成第 10 次本地预览交付，实际标签 `v0.4.1`，产物目录 `outputs/0.4.1-preview-10/`；从 0.2.0 直接推进并合并原任务结果与多屏计划。已交付的 `v0.2.0` 标签和安装包保持冻结，不冒充原包已具备本页新增能力。

## 0.4.1 的主 Bot 闭环

1. 主 Bot 在对话中调用只读 `fleet_hygiene`，检查已有 Bot 的名称、角色标题、职责说明及分区。
2. 需要参照仓库时，将 `fleet.manifest.json` 放进主 Bot 的文件空间；工具只读取该空间中的文件，不开放任意本机路径或借用开发者的 GitHub 登录。
3. 检查给出问题、参照差异与缺席项。缺席名单是报告，不会因此新建 Bot。
4. 主 Bot 通过既有 `bots_update` 提议按 ID 修改名称、人设、角色标题或分区，逐次等待用户授权。拒绝或无授权通道时不修改。
5. 更新保存到本机，角色标题与分区随 OpenBot 配置包迁移；旧格式包不清除这些字段。已有对话与 Bot ID 保持。

主 Bot 维护与任务交付继续复用现有状态和授权边界。任务结果按任务 ID 幂等写入会话、文件和记忆；保存失败保留待回写与错误，冷启动只补齐结果，不重新执行派单，也不灌回已正常裁剪的旧 journal。任务抽屉、进度偏好与迟到任务/截图回执保护属于应用能力，不改变 Fleet 命名规则或管理权限。

日常使用仍是对话：例如“按 v4 检查现有 Bot，先给我结论”，再同意具体修改。无需新增管理面板。工具执行须在当前主 Bot 上开启，普通 Bot 仍不获得全舰队管理权限。

## 命名与字段映射

规则以仓库的 [naming-standard.md](https://github.com/Harzva/grokbot-fleet-config/blob/77eeb4c0391b7a4edb25483b68b4fe08956a4893/naming-standard.md) 为准：无空格 PascalCase，后缀 `Hub / Bot / Studio / Brain`；`MediaStudio`、`HarvisBrain` 均合法。`Brain` 表示规划协调人格，不新增一类 Hub 或权限角色。

| 仓库字段 | OpenBot 对应 | 本轮行为 |
| --- | --- | --- |
| `name` | `name` | 检查；授权后修改已有 Bot |
| `title` | `title` | 唯一的 1–2 个英语词角色标签，允许 Multi-PC |
| `description` | `persona` | 复用已有系统人设/职责字段，避免两份职责漂移 |
| `section` | `section` | 保存分区元数据；可指出 wemdia 拼写建议，尚未新增侧边栏分区 UI |
| `skills_refs` | 技能引用对照 | 提示缺失/差异；不声称已安装对应工作流 |
| `groups` | 群聊声明/成员缺口 | 报告；不是普通 Bot，也不通过新建 Bot 恢复 |
| `routines` | 例行声明 | 识别；不等同已启用的调度 |

空标题、重复标题、旧称引用和明显分区拼写问题可自动指出。单一职责、anti-jobs、职责重叠与技能适配仍需 Agent 审阅；没有问题不能据此声称语义已全部合规。

参照解析只接受当前实际仓库的 manifest `1.1.0` / 命名 `v4`，限制最多 200 个 Bot。只保留声明字段，不携带审计 UUID、凭据、聊天或额外指令，也不执行仓库脚本。仓库原生格式尚不能直接作为 `openbot.fleet/1` 一键完整恢复包。

## 周一 hygiene 与下一步

仓库声明由 BotHub 承担周一 **09:00 Asia/Shanghai** 的 hygiene。当前工具可按需执行检查，回执明确 `declaredOnly: true / enabled: false`。本轮没有安装 OpenBot 自动调度，也没有新增 Codex 定时任务。

后续在现有任务系统上接可列举、启停、立即运行和可追溯的例行资源；技能正文、群聊和整套仓库恢复各自验证后接入。它们不会由一段描述文本被暗中视为已安装功能，也不要求为 0.6.0 建设完整市场。

## Grokbot 研究如何使用

本轮利用已有 REA 工程，对原版两个 renderer chunk 做一次有界静态增量。Bot profile 更新、组织管理、routine/任务在客户端有分别声明的入口；OpenBot 继续独立实现按 ID 更新、窄字段授权和独立调度资源。

语义图达到预算上限，`setEnabled / runNow / roster.updateAgent` 仅保留为 unknown-coverage 静态引用，未重建完整调用链。原版未执行、未连云端；不能据此声称复现了 Grokbot 云调度。

本地研究摘要：`outputs/REA-GrokBot-fleet-followup-20261018.json`（仓库外研究目录）。OpenBot 测试与原版取证分别记录。

## 验证范围与旧证据

检查范围包括纯模块、真实 Store 迁移与两种 Harness 的本地流程：只读审查、实际授权与拒绝、保留同一 Bot ID、凭据隔离、保存失败回滚及旧快照保护。单元入口：`npm test`；原生授权与重启入口：`npm run test:fleet-hygiene`。设置 `OPENBOT_E2E_APP` 指向最终 App 可执行文件时，套件核对实际包版本和 `build-info.json` 源码指纹；未设置时只是源码 Electron 检查。

0.4.1 全量单元 **707/707**、Web **118/118**；实际最终 App 的 Fleet **8/8**，含真实 DOM 授权/拒绝和冷启动，模型为独立 localhost 替身。任务结果 **8/8**、连接 **9/9**、原型 **8/8**、多屏 **18/18**、预算 **15/15**、观察 **8/8**、App-smoke **100/0** 及发布完整性也通过，详见[本轮验收](../releases/0.4.1-verification.json)。

真实供应商测试本次仅运行一次，结果仍为 **FAILED 7/8**：DeepSeek **4/4**、Qwen **3/4**。Qwen 最小 Pi health 探针记录 `unavailable`，具体失败条件未保存，暂不能确因；Qwen 聊天、文件、Pi 视觉三项成功且预算正确。健康检测不是发送硬门槛，本地预览保留此已知问题，未付费重跑。

先前 Fleet 候选的全量单元 **694/694**、源码 Electron **8/8** 仍作为旧源码证据保留，不替代本次实际最终包记录。

旧 Fleet 候选初次单元的短 SHA 期望与完整 SHA 不一致，以及两次原生夹具的采样/审计过滤问题均保留原记录；修正测试后通过，未以覆盖失败冒充首次通过。

旧源码候选的版本、指纹及未打包状态见[旧候选验收](../releases/candidates/fleet-config-v4-verification.json)。0.4.1 的交付与完整结果以[发布清单](../releases/manifest.json)和[本轮验收](../releases/0.4.1-verification.json)为准；已交付 0.2.0 的历史证据原样保留。
