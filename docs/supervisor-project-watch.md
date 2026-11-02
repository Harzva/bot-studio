# Supervisor 持续关注工程

这是现有 Supervisor 的一种工作模式，使用工程的原任务账本、负责人、团队执行入口和人工验收流程。

## 使用

在“工程协作”中选择工程，展开“Supervisor 持续关注”，选择已获监督授权的本机 BOT。也可以从市场中已安装 Supervisor 的详情查看其关注工程并打开同一记录。

- **关注并提醒**：读取当前工程状态；在停滞或需要处理时进行有限判断，不启动执行 BOT。
- **按已授权计划推进**：选择并排列既有任务、成员、执行总预算和期限；前一任务通过原人工验收后才推进下一任务。不会自动验收。

默认每 30 分钟检查，工程事件合并后补查。状态未发生实质变化且未触发新的停滞判断时，不调用模型；在线有效观察累计达到停滞阈值才进行判断，同一停滞状态不重复评估，休眠与退出期间不计入停滞。

检查依赖 OpenBot 正在运行。重新打开后重新核对合同、权限和任务；未允许重启自动继续时，需确认后才能恢复推进。停止会持久关闭该关注记录；恢复不能复活已停止的关注。

## 执行边界

第一版沿现有工程协作能力处理分析、草稿及新的任务产物，不能自动修改既有工程源代码。选定任务的目标、验收标准、负责人、成员、上下文授权、API 配置摘要和工作目录绑定被冻结；发生漂移后停止原授权下的执行。

所有规划、成员、汇总、监督判断和工具调用都预占同一关注预算，并同时受原任务引擎预算限制。到期不再受理新根任务；到期前明确受理的有限批次最多在原任务期限和到期后 15 分钟中较早的期限内收尾。已经完整产出的待验收结果保留人工验收入口。

暂停、停止、撤权会立即持久更新执行代次，拒绝后续入队、出队、模型和工具调用；已发生的操作记录保留。受理结果不明确时不自动重派。

成员执行中崩溃且没有已确认结果时，原团队引擎可以追加一条本地状态汇总，说明该批次被阻塞。这条记录标记为 `host-status`，不调用模型；原成员仍为未知结果，工程需要人工核查，不能据此验收或启动下一任务。负责人显示“待命”只表示当前没有执行，不代表任务成功。

## 提醒与恢复

只有需要决策、重要阻塞或完成才产生提醒。去重、每小时限流与免打扰候选保存在工作空间；发送前先持久认领，未知发送结果不自动重放。只有当前确实可见的同一工程关注会抑制系统提醒。通知点击按保存的空间、工程和关注记录回到原位置。

系统通知回执的 submitted 表示调用了系统通知接口，不代表操作系统已经向用户展示。点击回跳与系统展示需分别验收。

## 实现与验证

- `project-watch-service.js`：持久关注合同、定时与事件判断、动作认领、预算、通知候选。
- `project-supervisor-host.js`：将关注连接至原工程 facade；不新增团队执行实例。
- `project-watch-desktop.js`：桌面生命周期、恢复、IPC 范围、通知定位。
- `team-async-service.js` / `team-async-coordinator.cjs`：原执行路径上的同步授权与预算检查。

运行 `npm run test:project-watch` 验证存储、宿主、真实协调器和桌面生命周期；`npm run test:project-watch-native` 通过实际 Electron 界面与 IPC 验证顺序推进、人工验收、通知回跳、正常退出归档和重启。

`npm run test:project-watch-boundary-native` 从真实界面设置一分钟周期，验证定时停滞、执行中停止和单次模型预算；`npm run test:project-watch-recovery-native` 只终止其身份已核对的隔离 Electron 进程，并验证同一资料恢复后不重派未知动作。二者均拒绝使用正式安装路径。`node --test test/project-watch-crash.test.js` 补测意图落盘、外部入队前的进程崩溃；用 `OPENBOT_PROJECT_WATCH_CRASH_OUT` 可将回执写入指定证据目录。

`node test/project-watch-stage-interruption-native.e2e.js` 进一步覆盖成员和汇总在途请求：用 `OPENBOT_WATCH_FAULT_STAGE=member|summary` 与 `OPENBOT_WATCH_FAULT_ACTION=stop|crash` 分别运行四种组合，每次使用新的证据目录。故障仅延迟测试自有 HTTP 回包；停止走实际包界面，崩溃只作用于已核对身份的隔离进程。脚本隐藏自有窗口以避免桌面输入干扰，截图来自实际包 renderer，不作为系统前台显示证据。恢复后核对原执行记录、预算、未知结果、下一任务和再次正常重启；成员崩溃场景另外核对本地阻塞汇总及原验收接口拒绝。

`OPENBOT_WATCH_NATIVE_NOTIFICATION_UI=1 node test/project-watch-notification-system-native.e2e.js` 需要同步的系统界面操作员，只接受真实 macOS 通知点击事件。测试输出 `ui-notice-ready.json` 后等待两分钟；没有真实点击则明确失败，并仍完成停止、正常关闭归档和重启检查。不会合成点击或修改系统通知权限。

监督资格开关来自全局明确授权；执行工具开关、提供方、模型和执行位置始终取当前空间实例。空间实例关闭工具或切换为不支持的执行器时，不能借用个人 BOT 配置继续。

原生验收默认使用本次测试专属的回包服务。真实提供方测试通过 `OPENBOT_WATCH_LIVE_PROVIDERS_FILE` 指定仓库外私有凭据列表，并用 `OPENBOT_WATCH_LIVE_PROVIDER` 选择提供方；单次最多 16 个实际请求，测试账户资料不写入源码或报告。

市场入口的独立验收使用 `node test/project-watch-market-native.e2e.js`。测试只在隔离资料中预置已安装 Supervisor 收据，然后验证市场与工程页读取同一关注记录、准确跳转、暂停停止及重启持久化；不将此前置条件算作市场安装流程验收。

实际候选 App 用 `OPENBOT_PROJECT_UI_APP` 指定，证据写入新的 `OPENBOT_PROJECT_UI_EVIDENCE` 目录。测试会核对候选的源码、UI、ASAR 和依赖身份，拒绝正式安装路径；异常退出测试只终止身份已核对的自有进程。每次正常关闭须生成并验证原任务资料归档。成功的临时运行资料清理，恢复归档与失败证据保留。

独立复跑需要 Node 22.19 或更高版本，并在源码树运行包含开发依赖的 `npm ci`。本轮开发环境的 `node_modules` 是既有依赖目录的链接；它不属于交付内容，依赖以本仓库锁文件和打包清单为准。原生脚本与两个共享 helper 从源码测试目录运行。候选身份文件限定绝对源码和 App 路径、摘要及 0600 权限；换工作目录或机器后须重新构建并记录匹配身份，不能复制旧身份文件绕过保护。

本轮结果与各层测试边界见 [验收回执](supervisor-project-watch-verification.json)。系统通知提交、事件路由与用户实际点击 macOS 通知是不同证据；真实系统点击未取得回执时保持未验证。电源事件使用宿主模拟验证，未以整台开发机器的实际休眠代替该层测试。候选包供后续主线合流，不代表已经安装。

### v5 恢复边界补验

v4 的一次真实 member-in-flight 强制退出重启，在业务写入开始前出现 `attempt to write a readonly database`，启动资料检查中止。失败资料完整保留；进程退出后的副本检查不能确定原来具体是哪一份 SQLite 文件触发，也不能把推测的 hot journal 当成已确认根因。

v5 对可确定的同类恢复边界补齐：只读预检出现 SQLite `READONLY_RECOVERY` / `READONLY_ROLLBACK` 时，将数据库与 WAL/rollback journal 复制到私有目录，在副本完成恢复和一致性检查。复制前后核验原文件身份、时间、大小及摘要；原文件不被修复或删除。带 super-journal 尾标记的跨数据库恢复、损坏文件、链接、未来工作空间版本继续失败关闭。归档将恢复后的已提交数据纳入 SQLite backup，日志参与原资料一致性校验，不把 hot journal 附在已恢复的备份旁。启动错误补充相对数据库路径以便诊断。

依据：[SQLite 恢复错误码](https://sqlite.org/rescode.html)、[SQLite pager 的 super-journal 处理](https://github.com/sqlite/sqlite/blob/master/src/pager.c)。这不是通用数据库修复工具，也没有改变工程委派权限。

`node --test test/unified-sqlite-reader.test.js` 使用真实自有子进程 SIGKILL 产生未提交日志，验证原文件保持、已提交行恢复、未来版本拒绝、恶意外部 super-journal 引用拒绝和损坏拒绝。`test/project-watch-sqlite-recovery-native.e2e.js` 在实际候选 App 启动前注入同样日志，再验证正常启动、关闭归档、还原数据和同资料重启。`OPENBOT_WATCH_HIDE_TEST_WINDOW=1` 仅隐藏自有验收窗口，包内 renderer/IPC/SQLite 均真实运行；截图不作为前台系统 UI 证据。

v5 补验结果：完整 npm 退出 0（core 986；25 组 TAP 共 1683 pass、2 既有 skip），监督专项 68 项、UI/恢复专项 86 项及包内 Node 的恢复边界 7 项通过。实际 v5 包六组 31 项检查、22 次自有回环请求、12 次正常退出/12 份归档、2 次 App SIGKILL 恢复通过；17 张包内截图经 native CXLuna 复核。C05 真实系统通知专项收到 show 回调，但工具只暴露 widgets，并限制另一个系统入口，因此零点击、明确未验证；专项停止及重启保留已停止状态、另外两次退出归档通过。未改系统通知或 Focus 设置。

最新回执为 `docs/supervisor-project-watch-continuation-verification.json`，旧 `supervisor-project-watch-verification.json` 与旧验收矩阵保持历史原样。v5 source `62d832f10ef7db4d153749a23bb59c093b3d9e76cb952e7225eaacdcc2c308d2`，ASAR `2ac7083bdb73f59d591d5e8026623baefc10c72432777370a2e102b55f7e0af9`。此候选未安装；并行主线已正式升级到 0.12.3/fdd1891。只读 merge-tree 预览有 3 处 UI 基线守卫冲突，须按文件合流、保留新版 UI 并重新构建验收，不能直接把本 0.12.0 候选覆盖到正式 App。App 关闭期间不执行、物理睡眠与真实系统通知点击等边界不因本次补验自动视为通过。
