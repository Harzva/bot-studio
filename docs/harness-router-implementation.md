# Harness Router 候选实现与支持边界

2026-10-22。本文描述 `native-harness-router` 的源码候选，不是安装、发布或真实账号验收回执。实现依据为 `src/executor-catalog.js`、`src/executor-service.js`、`src/executor-configuration.js`、`src/executor-task-trace.js`、`src/agent-adapter-package.js` 和 `src/agent-adapter-store.js`；阶段记录见 [harness-router-progress.md](harness-router-progress.md)。

## 使用模型

DSH（DeepSeek Harness）为默认执行器。Bot 角色、执行框架、模型和执行位置分别表达；切换执行器不等于创建新角色，也不代表迁移到远程宿主。API 模型由宿主 provider 配置管理；原生程序沿用自己的认证、工具和配置策略。Pi Agent Core 与 Pi CLI 是两个不同目录项。

目录包含 3 个 API 框架（DSH、Pi Agent Core、原有 OpenBot tool loop）和 16 个原生定义：Codex、Claude、Gemini、Kimi、Qwen、Grok、AGY、Pi CLI、OpenCode、Cursor Agent、Goose、Copilot、Amp、Aider、CodeBuddy Code、Cline。这是 19 个目录项，不是 19 个已验证的厂商账号。

在同一 Bot 的执行器选择界面选择目标与其支持的选项。切换需通过权限、空闲、版本和程序身份检查，保存 checkpoint、绑定 revision/generation 与回执；不可用目标保持原绑定。聊天历史、Bot 身份及授权记忆保持关联。工作空间 Bot 继续使用专属路径，不通过普通配置入口绕开工作空间约束。

## 支持与观测矩阵

“支持”指代码实现或协议协商后的能力；“观测”指已有证据实际覆盖的范围。安装探测不证明登录、协议可用或任务完成。

| 路径 | 实现的能力及条件 | 当前观测/限制 |
| --- | --- | --- |
| API：DSH / Pi Agent Core / legacy | 宿主 provider 模型、OpenBot 工具/MCP 策略、宿主上下文、AbortSignal；API 自有选项 | 本地模型 fixture 的源码 App 流程；不据此声称真实账号通过 |
| 原生 CLI | 目录声明的 CLI 入口、原生工具策略、进程停止；仅有模型 flag 的适配器接受模型选择，否则使用原生默认配置 | 每项安装状态单独探测；目录默认协议 unprobed、任务 unverified |
| 原生 ACP | 协商后的配置、MCP、会话加载等；cancel 加进程清理；原生程序自有选项 | fixture 验证配置与任务流程；认证仍为 unknown，不能外推所有厂商 |
| ACP 初始化与模型 | 用户显式初始化；snapshot 本身不启动程序；从唯一一个 category=model、type=select 控件取得模型列表，多个控件标为 ambiguous | 初始化不发送 prompt；不调用已移除的 session/set_model；成功回包严格验证后提交，过期回包拒绝；oneshot 不建立持久会话并拒绝持久初始化 |
| 外部适配包 | 数据型 JSON 清单、审阅、摘要、版本与兼容检查 | 不安装厂商软件，不执行导入的 JavaScript；目录 verification 仍 unverified |
| WorkBuddy | 静态选项包含 --acp --acp-transport stdio | blocked-before-cli-entry；无 ACP、认证、模型或任务成功证据 |
| 其他平台与远程位置 | 包兼容字段可表达平台范围 | 未验 Windows 安装/运行；未交付远程 provider 路由 |

WorkBuddy 证据位于 `work/native-mainline-evidence/20261022-harness-router/workbuddy/assessment.json`（相对仓库父工作区）。App 5.8.3 的内置 CLI publishVersion 为 2.161.0，packageVersion 为 0.0.0。隔离探测和纯 Node --version 对照都在入口前 abort（134），因此不能归因于 WorkBuddy 或凭据，也不能判断 ACP 不支持。没有 initialize 回包、session/new、prompt、登录或模型请求。

## 执行一致性与任务来源

宿主在真正分派前保存 admitted lease 的执行来源：runId、executorId、transport、generation、适配器/程序版本（可观测时）和定义摘要。相同记录进入完成回执。执行前、等待依赖后和接收晚到结果时复核权限及绑定；中止并不证明外部副作用未发生。已启动但无法确认完成的工作保留 unknown，重启不自动重放。unknown worker 不自动续派；宿主核定的纯 API/text review 只能凭 TaskBoard 私有来源证明在有限范围恢复。

M5 使用已有 tasks.json 和 task:update，向 publicTask 及只读 Bot 交流投影提供 schema=1 的 task.snapshot。快照记录来自实际 lease，历史任务没有来源记录时保留空值，不拿当前 Bot 设置补造历史。取消意图和未知完成结果分别保留。快照不暴露原生路径、session ID、环境或凭据；它不是新事件数据库，不保证统一各框架的工具事件或 usage，也不是重放指令。

## 适配包升级与回退

包可携带 semver packageVersion、host/agent 范围、platforms、HTTPS repository 与精确 revision，以及内置 logo 引用；缺省使用 generic。来源与 logo 是元数据，不是代码审计或厂商认证。导入前检查 host/platform；运行和切换前，声明 agent 范围的包必须有兼容的已观测程序版本。

Store 读取 v1 并兼容旧摘要，写入 v2；同 ID 更新需要明确新版本并经宿主审阅。同版本内容变化拒绝，保存一版 previous。更新保存后正常重启生效，当前 runtime 不热替换，也不迁移正在执行的会话。首次导入若磁盘已保存而注册失败，返回 pending-restart 并封闭继续写入，不能宣称已回滚。

开发者可调用后端 `rollback(id, expectedSha256, confirm)`：校验当前摘要及 previous，审阅后保存上一版，再正常重启。该方法存在不等于已交付完整回退 UI。文件使用私有目录、摘要、写前比较及临时文件原子 rename；当前保证仅限单 App 实例/单 store，不是任意多进程原子 CAS。

## 验证与后续阶段

`work/native-mainline-evidence/20261022-harness-router/ui-config-host/result.json` 为 ok=true，记录 16 项原生源码 App 检查，包括 DSH/Pi/ACP/CLI 切换、初始化不发 prompt、历史保留、重启、停止/unknown 人工审阅和损坏状态拒绝恢复为 runnable idle。证据使用 source Electron 与本地模型/协议 fixtures，没有真实账号；不能等同已打包 App 或全目录厂商兼容证明。

本轮全量 npm 回归（full-npm-24）退出0：核心986/986，附加TAP1385通过、2既有跳过、0失败/取消。候选版本0.10.32，后续版本兼容23、UI基线58通过；实际源码创建9、交接13通过；实际包统一执行器16、API17、团队16、飞书21通过。统一执行器故障用例故意退出23并验证未知状态，损坏状态拒绝保存属于预期结果。全部成功验收使用隔离资料，已清理；实际厂商账号与真实飞书租户未验。

已完成 release-check：377源文件、690生产依赖、69175生产文件、DSH0.6与Node22.23.3、签名和DMG检查。永久App副本与只读挂载DMG共76131项内容、权限、链接目标相同。Luna/max独立视觉复核33图，未见阻断性的裁切或重叠；记录980px长文省略、打开下拉列表暂时覆盖表单底部、重试入口不醒目等可读性限制。

交付回执见 [harness-router-verification.json](harness-router-verification.json)，永久候选在证据根 `delivery/`。这是Mac arm64、ad-hoc未公证候选，未替换正式App或真实home，也未公开发布。真实账号矩阵、WorkBuddy可执行探测、跨平台及远程provider、统一工具/usage事件与多实例协调留待后续；外部方案仅作思想参考，不以参考项目的能力作为自身证据。
