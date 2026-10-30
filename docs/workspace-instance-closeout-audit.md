# 空间实例收尾独立审阅

2026-10-30；分支 `codex/instance-closeout-run-s2kbavye`。

## 文件所有权和边界

本地独立审阅者仅拥有新文件 `test/workspace-instance-closeout.test.js` 与本文档。开始时 Git 工作区无未提交修改。不修改产品、主线日志、基线或其他执行者文件，不提交 Git、不调用其他 agent。

仅使用账户提供的 T7 `TMPDIR` 内隔离夹具；不使用真实 home、App、外部模型或网络。已读取 `docs/mainline.md`、最新 `docs/WORKLOG.md` 与工作区 `AGENTS.md`。开发前 `npm run check:ui-baseline` 通过（450 protected files，1 inline style）。

## 需要父执行者处理的产品问题

以下行号为本轮共享工作树审阅时的位置；并行修改可能移动行号。本审阅不改产品文件。

1. **统一入口漏用实例执行来源。** `main.js:1222` 的 `isNodeBot(bot.id)` 最终查实时类记录（`main.js:1808`），即使 `org.unifiedContext` 返回的是已冻结的本机 API 实例，类后来转 Node 仍令该实例报 `UW_REMOTE_UNSUPPORTED`。新增 TODO 用真正的生产 `describeExecution` 回调复现了“不应抛错但实际抛错”。最小修法：非 personal 入口只判断已解析实例的 `executionLocation`/`nodeHostId`；类级辅助判断限 personal，或全部统一使用传入的有效 Bot。

2. **统一入口对撤回共享版本静默降级。** `src/org-workspace-service.js:293`–`305` 在固定版本撤回/缺失时返回明确 `unsupportedReason`，并把不可用知识排空；旧 `send` 拒绝执行。`main.js:1220`–`1238` 的统一描述器不检查该原因，新任务仍可生成 API 描述器，随后可能在缺失知识/技能的状态执行。新增 TODO 在实际生产回调中复现“应拒绝但没有拒绝”。最小修法：描述器首先拒绝有效实例的 `unsupportedReason`，保持 UI、调度前与结果回写前检查一致。本轮复现的是入口判定，未调用模型来声称端到端已执行。

3. **旧空间 UI 可能借类状态误报不可用。** `renderer/openbot-org-workspaces.js:366`–`367`（并行 UI 改动前为 288–289）：实例 `unsupportedReason` 是空串时又回退到类的非空原因；`state().instances` 本来已返回权威的实例原因。API 实例建立后类改 native/Node，后端仍支持该旧 API 实例，选择器却可能显示“暂不可用”。最小修法：存在实例时，以实例字段（包括明确空串）为准；仅没有实例投影时才使用类原因。此项为源码复核，未做本轮 UI 点击/截图。

4. **执行支持描述应标明入口。** 新 `src/workspace-instance-settings.js:88`–`102` 将所有 native 实例描述为 `supported:false`，准确反映旧组织文字执行器；统一入口 `main.js:1224`–`1235` 却可以产生 CLI/ACP 描述器，并在 `main.js:1325`–`1336` 走独立 `agentRuntime`。不能把“旧组织会话不支持”写成“所有空间入口均不支持”，也不能据统一描述器把真实 native 登录、模型选择、隔离恢复都称为已接通。最小修法：响应/文案明确这是当前编辑入口所对应的组织会话支持状态；若复用于统一页，提供按入口判定的能力状态。此项为支持范围/文案建议，未验证真实 native 执行成功。

## 独立作用域与运行边界

| 审阅项 | 当前事实 | 本轮证据与限制 |
| --- | --- | --- |
| 类修改与新实例 | `ensure`/`reconcile` 只给新 `(spaceId,botId)` 创建快照；已有 `instanceId`、profile、execution 和固定共享引用不刷新。类私有 skills 不作为初值。新实例使用建立当时的设置及默认共享版本。 | 既有实例单测与新组合单测通过；组织真实锁集成受阻。 |
| A/B 设置与重启 | 同 Bot 两空间有独立 instanceId、profile、revision；CAS 指定空间、Bot、revision；重启不借当前类设置覆盖旧实例。 | 本轮真实实例存储及统一 SQLite/transcript 重启通过。 |
| 私有记忆 | `unifiedContext` 用私聊 scope 查询，排除 `kind:bot`；跨空间与非读者材料不进入 context。`effectiveBot` 不扩散类 messages/summary/files/memory/登录绑定。 | 源码复核与纯 context 既有测试通过；真实 org 记忆授权/重启本轮被锁阻止，不能引用历史 98 项代替。 |
| 文件与共享版本 | 文件按 `instanceId` 查独立存储；固定 release 不随新版本发布升级。实例技能覆盖同 ID 的共享技能。文件不自动进入 unified prompt：须显式选择宿主提供的片段。 | 已检查服务与已有专项测试覆盖点；本轮新增真实 org 同名文件 A/B + release 重启组合测试跳过，尚未通过。 |
| 保存取消范围 | `saveInstance` (`src/org-workspace-service.js:625`) 仅 abort 该服务 active 表内同 space+Bot 的私聊/群聊；别空间和别 Bot 不 abort。自修改产生一次配置回执后结束旧配置轮次。file 写入只取消对应实例私聊；空间 Profile 修改取消该空间各轮。 | 本轮源码核对；组织执行器的前后检查、迟到结果拒绝既有测试通过。真实 org active-run 集成本轮受锁限制。 |
| 统一运行 | 统一服务有独立 active 表。当前实例编辑 IPC (`main.js:3910` 起) 只调适配器，没有同步 abort 统一运行；统一服务在模型前/收到结果后重新描述配置，身份变化时拒绝旧输出。 | 新测试实际使用 UnifiedWorkspaceService、SQLite、transcript 和实例磁盘存储，保存后 A 报 `UW_EXECUTION_CHANGED`、迟到文本不写，已派发状态保留 `needs_review/outcomeUnknown:true`；B 正常 done，重启保持。此测试的宿主授权为受控精确 token 策略，未冒称真实 org 授权已跑通。 |
| native/Node | 旧 `org-workspace-service` 和 `org-workspace-executor` 均明确拒绝 native/Node，不回退 API。统一入口拒绝 Node；CLI/ACP 有单独分支，但实例只冻结来源声明，不复制登录、workspaceBinding、session 或 native model 配置。 | 本轮旧执行器的“native/Node 零 host/零模型调用”既有测试通过；未执行任何真实原生智能体、Node 或外部模型。 |
| 新编辑投影 | 适配器只投影允许字段，类默认读取不启用 `includeSkills:true`。私有记忆、类文件、类技能说明、会话和登录字段均不输出。 | 新测试调用实际 `createWorkspaceInstanceSettings.read`；类的 skills/apiKey/workspaceBinding getter 均未被读取，实例显式技能保留，类默认 skills 为空。只验 read 投影，未冒称新 UI/IPC 写入已验。 |

`roleLabelOverrides` 是有意的例外：`newRecord` 删除这项快照 (`src/workspace-bot-instance.js:292`)，`effectiveBot` 每次用 `mergeRoleLabels` 将实时类标签与实例覆盖按角色/语言合并 (`src/org-workspace-service.js:299`)。实例只覆盖英文时，中文仍继承类；清空实例覆盖恢复继承。这是装饰标签，不授予职责/权限，也不改已有实例 revision。新增测试确认类标签变化后实例完整快照、统一 `configIdentity` 均保持，显式覆盖和动态回退跨重启保留。不要据此宣称 persona/model/skills 等运行配置也动态继承。

## 本轮命令与结果

环境：Node `v24.16.0`；账户 `TMPDIR=/Volumes/T7/Builds/codex-subscriptions/codexot-20261030T103436Z-bcb31c6e/tmp`。

- 开发前 `npm run check:ui-baseline`：通过。未更新基线。
- 收尾再次运行 `npm run check:ui-baseline`：退出 1，提示 `renderer/openbot-org-workspaces.js: approved UI bytes changed`。这时 UI owner 已开始并行编辑该文件；本审阅没有改 renderer 或基线，也没有回滚、跳过守卫。该候选需 UI owner 真实验收后登记，不能声称最终基线已通过。
- `node --test test/workspace-instance-closeout.test.js`：最终 **7 项，4 pass、1 skipped/BLOCKED、2 TODO（真实断言失败）**，退出码 0 只是 Node TODO 语义，绝不表示 7 项通过。TODO 修复后由父执行者移除标记并重跑。
- 既有 `workspace-bot-instance`、`unified-org-context`、`org-workspace-executor`、`bot-role-labels` 四文件：首次 **48 pass / 1 fail**。失败在旧用例请求 mode `0644` 时，本账户 umask `0077` 将其收窄为 `0600`，故该用例未真正创建“公开文件”。同一测试子进程明确使用 umask `0022` 后 **49/49 pass**；未改旧测试/产品检查，没有放宽任何产品目录权限。
- 最初新测试真实 org 启动全部受阻：`NODE_HOME_LOCKED`，cause 为 `listen EPERM 127.0.0.1:<derived-port>`。没有替换 lock、模拟成功或重试绕过沙箱。最终保留一个真实 org 组合测试，只有精确的该 EPERM 才报告 skipped；其他错误仍失败。
- 新统一服务组件测试首次因测试宿主未提供 org-context token authorizer 而报 `SCOPE_DENIED`。补充仅接受该夹具当前精确 token 的宿主策略后通过；没有修改产品授权逻辑。该组件结果与真实 org 锁集成范围分列。

本轮未运行全量 npm、历史 98 项组织/资产集成、真实 home、App/包、外部网络或模型。没有 Git 提交，未覆盖其他执行者 main/preload/renderer/adapter/test 的并行修改。

## 界面简洁性固定验收

已读取 `docs/ui-acceptance-checklist.md`，按范围登记：目标为旧组织空间选择器/实例编辑及统一任务入口。U01–U08 的实际页面、默认/展开/焦点/错误状态、浅深色/1440/980/中英长名称、截图及键盘交互 **均未验收**。本任务授权不启动 App 且不拥有 UI；上面的选择器问题仅为源码发现。需 UI owner 对同一最终候选逐页验收，不可将本轮 Node 投影测试或基线守卫当作真实 UI/最终包通过。


## 父执行者复核与修复（2026-10-30）

独立审阅的三个产品问题已由父执行者纳入修复：统一描述器只对 personal 使用类级 `isNodeBot`，非 personal 使用有效实例来源；统一描述器及组织执行器拒绝有效实例的 `unsupportedReason`；UI owner 修复实例空原因回退到类状态。项目讨论的同族筛选一并使用实例来源和不可用原因。

账户执行器的 `listen EPERM` 是当次工具边界，不代表产品锁需绕过。父执行器在已核验 T7 隔离目录实跑新增适配器、真实组织存储/重启、统一存储、实际 main IPC、执行器共 50 项，全部通过，0 skip/0 todo；日志在该 run 的 `host-tests-final.log`。第一次补跑发现职责称呼缺省回退被误计为差异，父按现有 `mergeRoleLabels` 语义修正比较后重验。历史失败和子执行器限制仍保留。本段不代表原生界面或正式安装验收。
