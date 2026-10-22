# 统一工作空间执行状态

状态：M0–M7 完成，已验证的独立候选可交付；未正式安装。原41项及CH8、FC4、SV6共59项，以同目录机器回执和关闭校验器结果为准。

权威方案：/Users/mac/WorkBuddy/2026-10-18-01-38-45/OPENBOT-UNIFIED-WORKSPACE-DELIVERY-PLAN.md

## 最终候选11（2026-10-22）

- 产品提交 `93f69989685d37563990f525ff863adbf884a43e`，冻结提交 `c75f8838864b63da789946fe9aeb219add5fb7a5`（后者仅对齐5个测试驱动的8处候选路径）。最终交付文档提交由Git HEAD确定，产品源码摘要保持。
- source **b2600c36924e5efb1055c4f8bbfb26c54a6542af0902b0801b8c1749e8a462e2** /324文件；UI130文件/1inline，保护摘要 **f8c5fb48a14e57faebfc4047f6127bf091ea34f4f1b32db3c50718d1b82ab014**。
- ASAR **1fe0bfb85049f3231c3dc8deccdfd90fba5d1fe7415ae9dfb29ec8cc2ac7a1f6**；DMG **09234da7cc3e1fb7058fce802ced8dc2efbce17b627de3cf16113a752eac31aa**。永久App位于 E/package/frozen11/output/OpenBot-darwin-arm64/OpenBot.app；安装包位于 E/delivery/candidate-b2600c3。Mac arm64，0.11.0，ad-hoc，未公证。
- 冻结源码完整npm通过：核心986、19附加组1305通过/1既有browser跳过；实际Electron-as-Node227/227；补充源码服务/图标/UI基线89/89。各回执独立计数，不合并为互不重复总数。
- 实际候选导航17、范围15、历史夹具13、文件协作6、真实本机历史8、迁移4、API17、团队16、创建9；侧栏设置/创建者25、交接动效28、正文交流13。成功实例均记录真实正常OS退出、已验证归档及对应自有profile清理。
- 标准与压力各841/841查询正确。压力名称P95 109/108ms；绝对主RSS采样峰530841600B，512MiB上限仅余6029312B。单次查询仍有秒级尾延迟，详性能报告。首轮压力ENOSPC失败/未知退出及原profile保留，不因fresh-02通过而改写。
- 同一候选真实Codex→Kimi→Codex恰好3次提交均done，独立文件校验成功、来源回传正确、正常退出并完成归档。真实模型未知；CLI原生resume不支持。
- Luna独立复核38张代表图；无阻断遮挡，局部密度和撤权提示语言保留说明。动效有实际时序采样；审批/暂停未单独实测，未做VoiceOver会话。
- 原始历史备份不变。迁移5份归档共270282961 bytes完整验证，3处自有演练profile清理；退出后8个自有候选LaunchServices注册精确注销，canonical注册保持1。失败资料和恢复归档保留。
- 当前正式0.10.31/4f632817含后续飞书/监督者；此独立候选固定团队/API6bdf4f26，未合后续平行产品。未安装、未退出或改写canonical、未使用真实OpenBot home、未发布。预览须用独立OPENBOT_USERDATA，详使用说明。
- 最终证据根E：`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace`。21组审阅绑定在 `source/final11-reviewed-inputs.json`，59项最终逐行回执在本树 `docs/unified-workspace-verification.json`；关闭结果为 E/source/final59-verifier-11.json。

下方均保留为历史过程，不作为候选11的新验收证明。

## 历史进度（2026-10-22 02:50，已由候选11最终验收取代）

- 上一轮完整源验证提交 `97c22dc53bf0325163869786ffb0fdff8029ab4f`，source `af64c2833bdc18b134f236eae20901acb28c9977e6692b4d220aafaaf3ade853`。只改文件检索 worker，UI130文件/1inline保持 `f8c5fb48…ab014`。最终包身份尚未重新冻结。
- 候选10（source `a630565…3cff`、ASAR `b9d7349…ba05d`）的导航/范围/可选Codex历史/文件协作/侧栏偏好与头像、旧资料迁移、箭头替换、API/团队/创建和真实Codex→Kimi→Codex任务链均通过；标准性能通过。十万文件压力名称P95 258.7/208.7ms、主RSS639.3MiB未达标，因此该包不作为完整交付。
- 本轮窄修复用固定同步SQL语句、减少无变化扫描写入，并在SQL限定增量清理范围、每批最多500行。完整统一工作区回归 **220/220通过**，独立审查接受。批量1201文件、相似目录名前缀、重命名/排除恢复、漏通知补扫和扫描期间完整性均有实际测试。
- 修复后的真实source窗口压力测试完整完成：**841/841查询正确，主RSS峰394543104B（376.3MiB）通过，两个正常退出、完整归档与自有profile清理**。名称冷/热P95仍为 **152.5/151ms**，略高于150ms门槛；其他适用门槛通过。`performance/source-stress-repair-11/ui-performance.json` 的source诊断成功不等于性能通过，更不替代最终App验收。
- 缓存微测已完成：实际Electron SQLite两轮中，名称索引约24MiB，32MiB档的SQL P95约11–13ms，8MiB档约19–29ms；16MiB没有收益。已将identity页缓存预算调到32MiB，22项相关行为测试通过，继续真实UI压力验证，不以SQL微测冒作端到端通过。所有旧失败保留，门槛不变。之后仍须冻结新包、最终包关键闭环与59项逐项证据关闭。
- 当前正式安装与其他并行主线已继续演进，均未由本任务覆盖；本候选以已合流 `6bdf4f26` 为来源，不宣称包含后续飞书/监督者/工程协作独立分支。

## 源码与所有权的早期阶段记录

独立树 native-unified-workspace / codex/unified-workspace-native，当前集成提交e3bcadfc3551b068f6a6ac39f2ca6b9b33d645f7，版本0.11.0。已真实合入当前安装主线native-bot-service-install/6bdf4f26的执行器选择器、任务交流、API/MCP及团队能力，保留统一工作空间与侧栏偏好。独立合流审查26项通过；UI保护集130文件/1inline，交接动效经独立Luna04实际像素复核接受，仅批准3条保护hash变化；最终包组合界面仍待复验。交接产品提交d2c109789eacb7066c77e9b4596b746838ae103c，最终源码与产物身份尚未冻结。06源UI曾发生OS退出约31s而helper15s先超时。已将helper等待明确为60s、保留45s正常退出门槛；真实红绿及Node/Electron各19项经独立审查通过。07源UI28项、正常exit0/null与55文件归档核验通过；原生31s延迟根因仍未知，旧失败未改标通过。下文frozen01–08等为历史阶段记录，不代表当前交付通过。

root 负责后端、主进程/预载装配、真实执行及交付。Luna（gpt-6-luna/max）负责统一导航组件、样式及 UI 行为与性能验证；另一 Luna 任务负责独立像素审查。后台子代理分别实施存储/恢复及检索，按明确窄范围交接；独立审查不冒充自审。

## 历史阶段进度（以顶部最新进度为准）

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

## 持续有效的交付门槛（最新缺口见顶部）

1. 代码与 UI 完整功能收口，独立审阅修复并复验。
2. 真实 UI 固定检索数据、取消、冷启动/更新/压力，完整导航及范围矩阵。
3. 组合 UI 守卫与源码版本冻结，完整回归与生成资源同步。
4. 真正构建 App/DMG，核依赖/签名/源码与运行身份。
5. 最终包重新实际运行 Codex 与 Kimi 任务链、检索基准及迁移关键闭环。
6. 最终59项证据与说明、校验值完整，关闭校验器通过。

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

最终候选源码冻结后，完整npm链source/full-regression-04和实际Electron相关组source/electron-unified-final-02均exit0；两次起止摘要bda302f9…完全一致。核心986及所有附加组通过，统一／历史／文件协作182项，browser保留一个既有skip；不累加重叠测试。新基线70测试通过，保护摘要e62b108a…；仅两个自有UI文件更新，另外121文件与inline保持。App/DMG构建中，未安装，最终包硬门槛继续。

候选frozen02已完成App/DMG构建及13项只读完整性核验（620依赖、73496实体、签名、只读挂载及正常detach），但不交付：新增CH07边界测试发现损坏SQLite被误报为格式不支持。原候选及红色回执保留于package/frozen02/not-for-delivery.json；修正损坏状态与界面提示后重新冻结和构建，不能用完整性通过代替功能通过。CH03改名／归属刷新和MODEL02多模型观察的新增测试已过；原资料修复后重试与字节保持也已验证。


## Damaged history source correction / freeze 03

Product c02f2bdbca1e0ea7f9f5f2768fc4dbd86500c010; baseline 972310413a13f165b48d18ca55b2bde79cafb8e4; desktop e916557f59a7596101984e8746989cc50ffd298023730156973cb974f69f687f /312. Source history 13 checks, 4 normal exits and owned-resource cleanup passed; independent two-image review ACCEPT. Damaged sources, unsupported schemas and missing sources are distinct; exact fixture repair and healthy second-source preservation verified. Only one reviewed renderer JS hash changed; 122 protected files and inline CSS unchanged, baseline tests70/70. NAV02/NAV04 script assertions strengthened; final package run still pending. frozen02 retained as not for delivery. Complete final regression/build/package/performance/actual workflows remain open.

Final frozen03 npm chain passed (full-regression-05), core986 plus all additional groups; unified/history/file-collaboration185. Actual Electron Node runtime also185/185 (electron-unified-final-03). All receipts bind e916557f… before/after. Initial frozen03 build failed when its private snapshot under the shared system temporary directory disappeared during packaging (ENOENT); actor/mechanism unknown. Same-source retry uses a dedicated task-owned TMPDIR; original failure retained, no product/threshold changes.

Frozen03 same-source retry completed and13 artifact checks passed: package/frozen03-retry/build-receipt.json and release-image/dmg-independent-verification.json. App /Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/package/frozen03-retry/output/OpenBot-darwin-arm64/OpenBot.app; DMG /Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/delivery/candidate-e916557/OpenBot-0.11.0-unified-workspace-arm64.dmg; DMG SHA 7cfdd959076388060ffc465bf9add4f6cea53e8ae50083ba0f663c3efdf73c82; ASAR 495da0904d0f331279f236b1a358c7a06985ad69c1c9743dabc437842df1a470. Read-only mounted image and candidate full tree73496entries/67244files/6238directories/14symlinks matched, normal detach. Candidate not installed; final App behavior/performance/actual executor/migration acceptance remains pending.

Final standard package performance attempt01 stopped at query182: input observed, no matching search dispatch, later blank input/no result.181 prior queries correct; normal exit0/null, archive complete35files, owned profile removed, source stable, corpus untouched/restored. Trace retained in performance/candidate-frozen03-standard-01; no stress run. Separately,202 progress observations preserved a matching completed result but an additional unresolved-request overlap requirement made the continuity assessor false (source/periodic-continuity-diagnosis-03.json). That diagnostic does not waive the query182 failure.

Standard package attempt02 completed800/800 correct queries; cold/warm P95 names115/105.4ms, content hits121.7/98.6ms and complete nohit101/88.3ms all pass. First input-loss incident was not reproduced, not declared fixed. The runner then failed cancellation telemetry because ElectronApplication.evaluate passes the Electron module as argument1 and caller queryId as argument2. Saved trace proves actual cancellation true/CANCELLED, UI27.9ms and worker0.333166ms. Only the callback signature was corrected; source/cancellation-telemetry-contract-03.json reproduces both old failure and corrected lookup offline. Continuity assay correction separately passed9 positive/negative checks. Full attempt03 remains required for updates/restart and final acceptance; no numeric threshold or product change.

Standard03 completed the full runner but finalAcceptance=false: updates add P95=2428.790208ms/change=2123.779ms vs2000ms; chat input72.8ms vs50ms. All800 queries and query P95, index23.61s, cancellation27.5ms/0.651375ms, restart3.255s/first content126.1ms, scroll49.7ms pass. Two normal exits/archives; owned profile removed, source unchanged. No pressure run. Root-level single-file notifications currently recurse the complete tree (worker per-update1.0–2.07s); root preparing bounded leaf reconciliation regression/fix. Luna diagnoses the same real keypress using in-renderer and driver timing before any claim about the chat latency. Frozen03 remains not deliverable.

Freeze04 product de6f6e53be68102febf96da602d7f593936fbd22 / source b04344990d8a792e6f25853739de0c276e35b82fe612809cd8cb562784d9eeab (312 files). Only worker product code changed: known root leaf notifications no longer recurse unrelated directories; directory/ignore/ambiguous notifications retain full reconciliation. Regression initially failed3!=2 discovered, then17 related tests passed including rename/delete/type changes and hidden coverage. Renderer/UI baseline unchanged. A60-sample paired input diagnostic on frozen03 found renderer P95 26.8ms vs driver37.9ms and up to33.4ms extra observation delay; this does not prove the old72.8ms cause. Future input/scroll timestamps record two RAFs inside renderer events;50ms threshold unchanged. Full regression06 running, next package not built. Removed only verified duplicate frozen02 unpacked App and frozen03 DMG staging tree; both original DMGs/reports and frozen03 runnable App retained, cleanup receipt source/duplicate-build-cleanup-04.json. No canonical/real home/other worktree change.

Freeze04 full npm regression06 and Electron runtime regression04 both passed; before/after source b0434499 and HEAD de6f6e53 stable. Unified/history/file-collaboration188/188. Build04 uses task-owned private TMPDIR and existing APFS-clone DMG staging option; App generated, image creation underway. Final App acceptance remains open.

Freeze04 build completed normally at2026-10-21T09:04:51.620Z with frozen source/HEAD unchanged. New DMG delivery/candidate-b043449/OpenBot-0.11.0-unified-workspace-arm64.dmg SHA959c2b25abeb007205ba6e984324671245115c3824fbca03fe0be7013e3abe3b; ASARaddb739c0b704c0696346a52fd2fcaf0fb11af7a4b258f9913aa724b6ed0c863. Read-only integrity verification running; no App behavior/final delivery claim.

Freeze04 read-only integrity verification passed13/13: candidate and mounted full App73496entities/67244files/6238directories/14symlinks,1259654054bytes, treeSHA7d2cf65d065258626ac1f0359c989902bf3c27c97726922f0b110a997d1d3a5d.620 dependencies/physical DSH Node22.23.3/ad-hoc deep strict signatures, normal detach and before/after source/image/ASAR hashes matched. Luna owns serialized final standard performance then pressure only if standard fully passes; root performs no concurrent App/build/model work.

Frozen04 final standard performance accepted:800 steady queries correct/841 including updates+restart, cold/warm nameP95134.5/102.7ms, hit159.5/127.4ms, nohit122.3/111.1ms; index26.085s; add/change/deleteP95383.1/415.3/427.2ms; cancel28.4ms/0.674ms; chat/scroll27.7/28.5ms; restart4.260s/223.3ms. Two normal exits/archives, profile deleted, fixed corpus restored, source stable, Luna screenshots accepted. Pressure and other final gates pending.


Frozen04压力运行完成但未通过：名称冷/热P95 207.1/224.3ms超过150ms；841/841查询正确，两个正常退出与归档、资料清理、语料恢复。同步ps采样一次超时且补采CPU不完整，全部原件保留。压力重启与内存对象口径由独立早期证据审计，不追改旧报告通过。

Frozen05优化名称索引投影（完整记录仅对命中项加载），产品a879552/source fd5b389c…/312，UI保持。Electron实际运行时189/189通过；完整npm回归07遇会议模块独占锁MEETING_LOCKED，正核查，未声称全绿。新的异步CPU/RSS与索引磁盘测量器11项契约通过；后续App完整标准/压力/导航/历史/协作/真实执行与迁移都需绑定新包，原有最终53条仍未提前关闭。


Frozen05完整npm回归08通过（核心986、各附加组、统一189，browser仍1既有skip），实际Electron相关组05同样189/189通过；build05于2026-10-21T09:44:44.344Z完成，三份前后source fd5b389c与HEAD a879552一致。完整回归07会议锁失败保留，单文件26项与新完整链均未复现，不能宣称根因已确定。DMG eaa964b8f3a99191fff11b57cbc8505d450448f3cf0461386372d57c339b76b2，ASAR34b2e6906b2ca720235ebb0529260d365e94a625008e63247b9aa384b6e08d67；独立只读完整性正在验证。


Frozen05最终真实Codex历史02通过8项：两个来源可用、未主动启用时0读取；真实项目目录17条会话可见，未归工程列表实际30→60分页117ms、标题搜索315ms、非空只读正文173ms。历史归属未知不强归项目；只记录HMAC/计数/时间，无原始正文截图或日志。App正常exit0、归档完成、owned profile/recovery/home/tmp四目录删除，ASAR34b2e690保持。第一次history-real-final因测试额外假设项目>30而失败，真实元数据counts证明最大17、未归组上千；脚本分开验证project根与真实未归组分页，经独立review后完成02，不修改产品或原历史。

Frozen05性能harness异步采样和口径复核完成，SHA4ab494dc…，23契约/正反例与独立审查通过。压力重启5s/2s按早期冻结为记录项但不得缺失；main绝对采样RSS≤既有512MiB为保守充分判据，完整保留全树/增量和误差。首次压力索引期间新增30输入+30滚动及真实coverage进度重叠证明，50ms未变。Luna独占最终实际标准→压力→四组UI；root无并发App/build/model。


Frozen05 standard01跑完但原finalAcceptance=false，仅周期重扫连续性判据未通过；841/841正确，cold/warm nameP9587/97ms、hit102.3/115.3、nohit93.7/89.9；index20.488s、updates354.15/378.99/399ms、chat/scroll23.8/16.5ms、restart2.965s/189.8ms、cancel93ms/49.986ms均达门槛。异步资源采样health通过、main绝对峰529,809,408bytes，两次正常退出/归档，profile及临时目录清理。Luna接受3真实图。原评估固定取首个周期扫描（该场202progress全部处在两个name查询之间的空输入间隙），遗漏后续第二场同query结果真实保留。正独立复核逐场严格判定，不修改原报告或数值；未运行压力。root现独占最终真实两执行器链，严格3次提交无自动重试。

## 当前交付门槛快照（frozen05）

此处为当前状态，下方及前文旧阶段记录不替代最终包证明。产品 a879552 / fd5b389，DMG eaa964b8，ASAR 34b2e690；不再追加功能范围。

- 完整 npm08、Electron05 专项189项、真实产物13项，以及两来源真实Codex历史02已通过。
- 标准10k／500MB实测841次正确；原报告仅周期重扫判定失败。root 已接受原始第二场扫描的独立完整证据及单独纠正回执 `source/root-standard-adjudication-05.json`，原 false/exit1 保留。压力100k／5GB最终包尚待验。
- 真实Codex→Kimi→负责人3次提交与同资料UI重放/归档清理完成。独立33项检查、36/36归档文件、3个Run各25个身份关联字段通过；root-real-chain-adjudication-05单独接受第13节链路。两原报告false、5次偏好保存守卫拒绝及截图红字保留，不关闭NAV04；没有新增模型调用。
- 主UI／scope／历史边界夹具／文件协作最终包、旧资料副本迁移恢复、独立最终视觉及53项证据关闭仍待完成。运行窗口依次串行，root不与Luna同时启动App。
- 候选安装包旁已准备SHA256SUMS；尚未宣称可交付或安装。完成后将执行关闭校验器并交付安装包与报告。

最终迁移M02：packaged主入口离线守卫已证实在产品main首行前安装；测试 --inspect-brk 的原生调试选项被索引worker继承，人工精确恢复后新项目/任务/关系/草稿/文件索引初检完成。但测试诊断连接未及时关闭，阻塞App退出并使归档helper超时；随后仅清理诊断helper，App正常exit0/null，原历史备份逐项保持。M02保留失败，不据此关闭迁移。只修测试guard，对确切索引worker显式execArgv:[]，候选产品不变；最终UI N/S/H/F先由Luna串行验收，之后另做fresh M03和压力。

## frozen06 展开状态修正（当前源码，最终包待构建）

最终N在frozen05中证实真实缺陷：保存文件根展开分类覆盖了之前的工程展开分类。root仅修unified-thread-store.js的偏好合并，完整保留同级分类和明确清空语义。两个新增回归修前失败、修后全部7项通过；项目/目录交错、false、重开、幂等和空间隔离均覆盖。产品提交90f0050b31ae09493594af33792c412051529dbb，source a0ef28658e35108f94bc9a4e34b53dc3a4dc2453696897e15676267f16cc7598，UI123/1inline摘要保持。Luna正在用不变N断言执行源码回归。新包与最终组尚待运行；既有frozen05证据保留原摘要，不改称frozen06通过。

frozen05的迁移M03已完整通过：4次真实包启动/正常退出、5份归档验证、86份原件保持、5 BOT/8条旧消息投影、新任务/草稿/关系/文件身份及新增消息恢复一致。root清理3份自有活动/恢复检查profile，保留归档和外部绑定夹具；M01/M02失败及测试干预原件保留。

frozen06源码N一次通过17/17，原NAV04重启断言保持，Luna直接复核28图；3次正常退出/归档、零pageErrors，只有本机loopback夹具请求。root已启动完整npm09、实际Electron06专项和候选06构建（session8843），均写新证据路径；新包尚未宣布通过，完整53项仍未关闭。

frozen06 完整npm09 exit0、实际Electron06专项191/191、build06及13项只读产物核验通过，源码与HEAD前后保持。DMG f356d9d40bb3dc4322c19b360eca1f55d603f36cc54de29ac25371ab8e14f0f0；ASAR 9408f4f496c013d97a2adeb51b3c6fd117ca2e1f49f40ec31a47889c755e424b；物理树73496实体/67244文件逐项一致，deep/strict签名通过，镜像正常卸载。仅ad-hoc、未安装。Luna现独占最终包N/S/H/F串行窗口（package/main-final-06等），root只离线文档；标准/压力、真实历史、迁移和真实最终任务链待新包完成，不把旧05结果改标06。

frozen06最终包N通过17/17，source/包身份一致、原NAV04重启断言通过，Luna看过28张实际图；3次正常退出、全部归档complete，测试profile清理。当前继续S/H/F，独立Luna只读复核代表图；完整性能与真实源/迁移/执行链还未关闭。

frozen06最终包S功能13/13通过，两次正常退出及归档、profile清理；撤销目录授权后的窄侧栏状态文字仍待独立视觉判断，未关闭NAV06。H历史夹具13/13通过、15张图由Luna直接复核，4次正常退出及归档，profile/recovery/两个自有Codex homes清理；实际本机历史源HR仍待新包验证。F正在验收，标准/压力/迁移/最终真实执行链继续保留待验状态。

frozen06 F最终包6/6通过、9图复核、两个正常退出和归档、owned profile清理。然而两位Luna均判定S撤权状态侧栏诊断逐字竖排且Reindex裁切，属于恢复视图视觉阻断；frozen06不作为可交付。Luna仅修该布局并补中英/宽度验证，root随后冻结修正版；旧06通过记录保持原摘要。

修正版07产品49454f3已提交：CSS布局修复通过独立视觉复核后，另外确认撤权仍显示旧计数/watcher，已按SCOPE02清空当前索引状态、失效同root请求并拒绝迟到事件覆盖。真实源S scope-revocation-source-07一次15/15、3次正常退出/归档和profile清理；真实成功IndexStatus回包延迟到撤权后释放，旧统计没有恢复。独立实际函数Promise契约12/12且代码审阅无阻断。最后三图独立复核/新基线/构建待完成；旧06不交付。


## 2026-10-21 corrected frozen07 final candidate

Product `0bf27614b51d3cadf4fff40036ea15af0800992a`, source `662a013cb6205e002bcc150f0cbe3bc2110f5d716b3b61b75b7796ae1ff6df1c` (312 files), UI protected digest `e4fea3cc1814904251993d2901aab43e83d21d8a6af967a69ebbcaef6ebc0814` (123 files/1 inline). Root fixed a proven pending-checkpoint atomic replacement race: old fd becomes unlinked between open/fstat. It now closes/reopens only a verified safe replacement, at most3 opens, retaining complete checks and rejecting disappearance/unsafe replacement. Source red/green, two17-test lifecycle suites and independent reviews retained under `source/profile-pending-race-07/`. Original UE07 failure stays unchanged.

Full npm11 passed (one existing browser environment skip); actual Electron-as-Node202/202; baseline and isolated build passed. Candidate App is `package/frozen07-corrected/output/OpenBot-darwin-arm64/OpenBot.app`; DMG `delivery/candidate-662a013/OpenBot-0.11.0-unified-workspace-arm64.dmg` SHA `966ab167df571cb464a53646de4326e8cbb17bef6dabf590d1c7edc012fa2dd7`, ASAR `d13aaa1701262ed51f26765401a38076c5571ee5822378be5ca7457069049ac3`. All13 release-image checks passed, normal read-only detach; independent30-check U/UE/B audit passed. No final53 closure or installation claim.

Initial packaged S `package/scope-final-07` failed after1 behavior check: first More → Space mode operation timed out while actual failure image showed the legacy Delegate task modal. Cause unproven (no prior pointer trace); packaged identity was correct, normal exit/archive/profile cleanup passed. Luna owns one fresh trace-instrumented diagnostic, same immutable App, no forced clicks/product change/automatic retry. N/H/F/P/Pstress/HR/M/X final07 still not_run. Prior05/06 passes remain historical.

## 用户追加：侧边栏偏好与任务创建者头像（实施中）

方案升级1.7，保持原53项并追加SV01–SV06，共59项。全局显示偏好复用既有Store、settings revision和Meta Profile；BOT/工程/文件默认全开、横向标签，允许下拉和非空组合。原生任务/会话存宿主创建者，历史派发组严格校验，无依据不推测。后端偏好88/88及兼容72/72、创建者与store53/53通过；源UI实际24检查与14张中英浅深/980/1280截图独立视觉通过；native dropdown键盘明确待最终包前台核验，不标追加验收完成。

旧corrected07的S15、N17、H13、F6及正常退出/归档证据保留原源662a013c归属。新源码产品b88645f、基线f934774，desktop e1e96be6128ba851eb5d8917f9c314208d079c1a5ac8e4a909c8e154a09d56fd/313，已开始frozen08回归与构建。F旧截图980px及后续1280长标题重叠已窄修，源UI在两宽度核验几何和实际点击通过；其他121保护文件与inline保持。当前没有正式安装或真实home修改。


## 2026-10-21 后续原生主线合流与交接动效修订（进行中）

用户要求正文去除交接装饰箭头，侧栏头像改为细线与流动亮点。当前正式主线已前进至 native-bot-service-install /6bdf4f26（0.10.26，含既有团队、执行器创建、聊天交接、BOT API/MCP）；已通过真实 Git merge e3bcadfc 合入并经独立26项审查，保留本树统一工作空间与侧栏偏好。Luna已实现正文移除装饰箭头、侧栏短线加流动亮点；源交互28项和正文13项通过，最新几何已获独立Luna04视觉接受，07行为/正常退出/归档复验通过；尚未冻结新包。

旧 frozen08-corrected 的 U13 与 UE219 通过；构建命令正常退出，但 sync-cloud-resources 为 cloud-resources/npm-package.json 同步 sidebar 测试命令，使 source 从 e1e96be6… 变为 cde4d573…，稳定性守卫拒绝交付。旧App/DMG只保留中间证据，无发布manifest，不当最终包。后续先同步生成资源再冻结；失败原件保留。未启动/安装该候选，未替换正式App或用户资料。
