# 统一工作空间执行状态

状态：M0–M7 实施与验收中，尚未交付；没有将最终 41 项提前标为通过。

权威方案：/Users/mac/WorkBuddy/2026-10-18-01-38-45/OPENBOT-UNIFIED-WORKSPACE-DELIVERY-PLAN.md

## 当前源码与所有权

独立树 native-unified-workspace / codex/unified-workspace-native，产品提交7a72604bce3cc274f8492b35458f3cbd4e504294、基线及安装器资源冻结提交83989e97479f69ae70254df51e13461eb4c28520；组合候选版本0.11.0，源码摘要9c7cf568680770d8bb6a6f2845564cf9a1bbbfdd684c5a6bfee581518937f3f2（309文件）。基底 2eda1277，窄合 team e506597、desktop 25585de/9dcd8e6，另按文件窄合 executor-creation 1856ad9 产品。未整树替换 renderer，未复制其他树 WIP。executor-logos 仅窄导入已验收的23个静态素材/来源许可文件，用于本轮工程留痕；其新建选择器以及 chat-handoffs 等其余独立增量尚未合入，不作为本候选已完成能力。

root 负责后端、主进程/预载装配、真实执行及交付。Luna（gpt-6-luna/max）负责统一导航组件、样式及 UI 行为与性能验证；另一 Luna 任务负责独立像素审查。后台子代理分别实施存储/恢复及检索，按明确窄范围交接；独立审查不冒充自审。

## 阶段进度

| 阶段 | 实际进度 | 尚待关闭 |
| --- | --- | --- |
| M0 | 固定原生基底与组合树、参考机、10k/500MB 与 100k/5GB 基准已记录；初始守卫 96/1inline 通过；原生基本流程 6 组通过 | 已完成源UI独立复核与123文件/1inline守卫，70项保护测试通过 |
| M1 | SQLite 元数据、唯一原消息来源、Thread 唯一写入者、稳定引用、outbox 与启动恢复已实现 | 最终源码/包的恢复闭环 |
| M2 | 多对多双向关系、历史事件、目录移动、交付文件明确确认已实现并有真实服务测试 | 最终原生关系展示全场景 |
| M3 | 独立任务会话/会话身份、委派及回传、换执行器、模型三类证据、不可变上下文、单项来源 ACL 已实现 | 最终 UI 展示、全部适配器能力回执与真实包任务链 |
| M4 | 文件/检索服务 Node 与 Electron 13项通过；固定标准与压力服务基准通过 | 真实 UI 端到端与最终包基准 |
| M5 | 三视角真实 Electron 初轮通过；Luna 修复文件目录路径重叠，继续补窄窗口、键盘、模型/上下文/恢复展示 | 源UI run45的26场景及独立视觉、scope12场景通过；最终包复验与性能继续 |
| M6 | 真实历史副本迁移/恢复通过；首次源码 Codex→Kimi→负责人三次真实调用通过；22项进程故障恢复 Node/Electron 通过 | 新备份策略复验、最终独立审阅与矩阵关闭 |
| M7 | 关闭校验器已建立固定41编号及精确产物门槛 | 源码冻结、全回归、App/DMG、最终包实际工作流/性能/迁移、文件完整校验 |

## 关键实际证据

证据根：/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace。

- m0-native/native-delivery.json：组合基底原生流程。
- files/frozen-validation.json、standard-complete、stress-complete：服务层固定基准，不能冒充 UI 端到端性能。
- source/audit/audit-final-receipt.json：七项独立集成缺陷回归全部通过。
- source/audit/crash-recovery-receipt.json：真实进程退出/WAL/跨库半成功及不自动重发，共22场景。恢复区摘要另列，其他并行源码可能继续变化。
- source/audit-profile/org-authorization/verification.json：来源授权与预算分离；Node/Electron 各111项相关测试。
- source/final-audit/review.json、final-fixed-receipt.json：独立Node/Electron各8项全绿；修复取消后丢失已观察原生ID、目录迁移半成功后重试未恢复索引，以及空间API身份接线。补验撤权、冲突会话和迟到回执仍拒绝。
- source/lifecycle-02/report.json：真实Electron正常退出0/null，受控helper在Chromium释放SQLite排他锁后完成归档，含Local Storage等32文件。旧诊断实例4416/4821已精准正常退出且归档；不计入新增正常工作流通过数。
- source/lifecycle-03/report.json、source/helper-independent-parent-01.tap：最终 helper 源码正常生命周期通过，主代理独立复核并重跑6项启动失败/超时/异常退出/损坏归档故障测试。
- source/lifecycle-immediate-01/report.json：两次实际Electron均正常退出0/null；立即重开时待归档状态从waiting_for_exit进入archiving，首个业务IPC只在complete后可用。归档162文件含持久浏览器数据；退出期间迟到的task:list/state:save被APP_SHUTTING_DOWN明确拒绝。
- source/full-regression-01.log：核心986/986通过，附加desktop steering VM组13项因未注入新增fence全局失败；修正夹具并使用真实assertExecutionOpen后source/main-steering-fence-02.tap共16/16通过。全量仍需最终冻结后再跑完，不以这一部分回归冒称完整。
- source/full-regression-02.log：完整npm链已退出0，包含原有各组、统一工作空间和BOT创建；工程留痕与搜索事件修复发生在该轮尾部，最终冻结仍需按最终摘要重跑，不混称完整最终源码。
- source/search-project-regression-03.tap、search-project-electron-02.tap：Node与Electron各61/61通过，包含无变化周期重扫保留结果/cursor、真实变化失效、工程执行归属不可变与任务移动历史保持。
- source/search-project-audit/report.json：独立Node和Electron各6项通过，覆盖后续批次提交使旧cursor失效、活动扫描不得返回完整无命中、工程执行归属和任务移动历史。两个搜索反例已纳入便携常规测试；source/search-final-boundaries-01.tap最终17/17通过。
- source/delivery-verifier-01.tap：关闭校验器6项结构/反例测试通过，覆盖缺漏、重复、篡改、源码/包串用、非真实执行和未清理拒绝。
- migration/real-legacy-rehearsal-summary.json：旧备份86文件逐字校验、5 BOT/8消息、稳定投影和新增数据归档恢复。真实样本无旧 tasks.json 任务、无固定共享资产引用，相关边界由专项真实存储夹具补充。
- migration/persistent-browser-policy03/real-legacy-rehearsal-summary.json：后续扩大持久浏览器范围的有效回执，44文件/11类持久浏览器根/4个真实SQLite逻辑内容校验；原86文件不变。此前排除浏览器的旧回执保留历史，不能代替这一范围证明。
- migration/source-lifecycle-receipt.json：02/04/05/06各4次真实App生命周期与归档恢复通过；03保留一次UNSAFE_PATH启动拒绝，原资料/归档校验仍正常，随后同资料重开与12次补验通过，但具体拒绝路径根因尚未关闭。所有本轮进程均退出、真实历史源不变；明确测试离线拦截scutil --proxy，不冒称正式联网环境。
- real-executors/source-01：首个 Codex 调用被账户拒绝默认模型，无产物；原失败保留，没有自动重发。
- real-executors/codex-readonly-models.json：只读 model/list 实测可用模型；隔离 BOT 后指定 gpt-5.6-sol，不更改全局配置。
- real-executors/source-02/report.json：Codex 写 README/verify.py，Kimi 检查，Codex 负责人汇总；3次真实提交、脚本核验通过、两份结果回传、正常退出并删除自有活动profile。发生在后续CLI原生session证据补强前，不能当最终代码的会话验收。
- ui/independent-visual-review.md/json：独立25图初审，原路径重叠必修及NAV06缺口；需使用修复后图像关闭。
- source/playwright-async-predicate-check.json：本机Playwright的async predicate虚等待已由实际headless实验确认，相关UI/真实链辅助脚本改为Node侧await轮询。ui/cxluna-source-run-38已用真等待完成全部6方向、同BOT两Thread、文件返回、新Thread重启与8种工程视觉组合；末尾错误地要求原Session-only聊天草稿跨重启保留而失败，正修正为既有同进程契约。此阶段回执不作为最终完整通过。

## 剩余交付门槛

1. 代码与 UI 完整功能收口，独立审阅修复并复验。
2. 真实 UI 固定检索数据、取消、冷启动/更新/压力，完整导航及范围矩阵。
3. 组合 UI 守卫与源码版本冻结，完整回归与生成资源同步。
4. 真正构建 App/DMG，核依赖/签名/源码与运行身份。
5. 最终包重新实际运行 Codex 与 Kimi 任务链、检索基准及迁移关键闭环。
6. 最终41项证据与说明、校验值完整，关闭校验器通过。

## 不变边界

未安装此候选、未替换或退出 canonical /Users/mac/Applications/OpenBot.app，未启动实际 OpenBot home；没有生产/网站/Android/Hub/公开发布。此前团队候选安装授权不扩展到本次候选。可安装产物完成后，安装状态仍单独报告。

## 冻结源码回归（2026-10-21）

source/full-regression-03.json及.log记录完整npm链exit0，原核心986及各附加组通过，browser保留1个既有skip；统一工作空间组136/136。source/electron-unified-final-01.json及.tap记录实际Electron运行时同组136/136、exit0。两轮前后源码均为9c7cf568…，不累加有交集的测试数。UI123/1inline保护摘要85051b1617aec3bab991fec79d88e950684da083396b0fc94991f2ac1bf8f28b。

ui/cxluna-source-run-45及ui/engineering-independent-review.json保存实际导航/工程留痕/中英浅深/980与1280/键盘/草稿和正常退出；独立审查source/final-prebuild-audit/report.json未发现新的产品必修，已修复交付检查脚本两处P2。保留迁移03的历史未知拒绝；最终包若复现则阻断。source/frozen-source-01.json明确源UI验收后仅更新基线元数据与安装器包元数据；最终包仍须重验。

## Codex 历史接入范围追加（方案1.3，入口已由1.4调整）

用户明确追加本机Codex已有项目／任务会话直接显示。当前调查与实施中；追加前9c7cf568冻结不再视为最终候选。工程页使用稳定来源引用、只读分页历史，原项目归属与模型证据保留，默认仅个人空间；不自动恢复执行或复制登录凭据。CH01–CH08全部尚待验收，原41项保持。

方案1.4依据用户最新决定，将上述自动展示改为用户主动启用的“接入 Codex 历史”按钮。日常任务不依赖导入旧记录；未启用不发现或读取，启用后保存选择并可关闭，清缓存和拒绝迟到响应。后端严格boolean偏好及独立存储5项验证已通过，Luna正在修改入口并重新验证。

用户确认长期人机共管：同一任务由BOT或Human派发，专业执行复用任务会话；Human有区别于BOT的头像和当前接管标记，派发者、负责人、控制者分别记录。当前先交付既有BOT执行路径；直接执行/安全接管属于后续阶段，未实现或宣称完成，详见bot-and-direct-execution-decision.md及方案7.6。

ui/codex-history-source-01保存改为可选入口之前的真实源Electron阶段证据：六个UI场景、正常退出/归档/清理、源码前后d6bb087e…一致，零外网和pageErrors。脚本内CH标签不等同于最终方案CH01–CH08全部通过。独立两图复核指出侧栏来源名称截断导致两个home难区分，Luna在入口调整中一起修复；原图/原回执保留，最终包及新入口未验收。

performance/ui-source-standard-20261021052226-17703实际完成800/800 UI查询：名称冷/热p95 110.6/117.4ms，内容命中127.2/127.4ms，无命中116.1/121.6ms，标准索引21.217s；4次无变更周期扫描及重叠查询连续性通过。取消关联夹具失败，尽管服务已取消仍未评分；已窄修测试，未重跑。前一TargetClosed原因未知保留。两个阶段不冒称最终完整性能通过，压力及最终包验证待新源码。

## 文件轻量协作范围追加（方案1.6）

用户确认本次交付文件协作者头像、当前参与状态和历史记录，多人实时共同编辑留待后续。Human只表示本窗口当前查看，BOT处理中必须有当前已提交的文件上下文证据；实际编辑归因另需工具回执，历史参与不当作在线。新增只读fileParticipation投影和独立UI，当前实施中，FC01–FC04均未验收。Human直接派发／接管仍按7.6后续分期。

Codex可选历史入口源码阶段的10项UI脚本检查已过，证据在ui/codex-history-source-02；独立12图复核关闭来源标签截断问题。仍未算最终包CH01–CH08；补查关闭期间旧state回包竞态，并补默认关闭画面。源UI测试现支持显式candidate App，真实历史CH08脚本另准备。

文件协作投影后端及原服务回归：Node40/40、Electron运行时40/40通过；source/file-collaboration-backend-01.json绑定服务／测试／桥文件摘要和两个TAP。父代理复核并补验了“旧但仍活动的Run不能被100条新历史挤掉”。当前仅源码阶段；新UI与最终包未验证，FC仍未关闭。

文件协作源UI最终本轮通过：ui/file-collaboration-source-20261021071059-24857-b5b33a6d99e1d8cb，5项功能／8张中英浅深980与1280截图，两次正常退出、归档与自有profile清理，源码起止e9bf4409…一致。Human-only走未覆写的真实service响应，人工确认调用真实attachArtifact；多BOT当前／历史展示明确为UI DTO夹具，不能当作真实Run链。前次浅色媒体覆写导致dark矩阵失败已保留。独立视觉与最终包复验待完成，FC未提前关闭。

Codex历史源UI追加回归ui/codex-history-source-03已过12项／13图，包括默认关闭与关闭保存ACK前后两种旧state迟到情形；没有新增历史读取、偏好保持关闭。四次隔离source运行exit0/null，fixture清理、源码起止e9bf4409…稳定。root按14文件逐SHA复制原证据并保存copy-receipt；此前测试controller作用域及Electron evaluate参数问题作为脚本失败保留。最终实际包和真实本机来源仍待验证。

文件协作补图复验ui/file-collaboration-source-20261021072050-32419-d473a38832c13a42通过6项／9图：补充详情收起、Human查看、BOT已引用文件的处理中状态与实际正文同屏；两次正常退出并清理，源码仍e9bf4409…。不修改产品来迁就截图；此前展开详情的8图无法单独证明正文可见，独立审查缺口按新图关闭。
