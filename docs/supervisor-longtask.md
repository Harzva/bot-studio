# 长期工程任务监督

从主窗口「更多 → BOT 市场」安装 Awesome Bot 的「任务监督 BOT」。安装复制角色配置，不授予工具、执行或主 BOT 权限。为监督者选择本机 API 模型，单独开启工具，再在市场已安装详情中明确授予「任务监督授权」；无需更换原主 BOT，也不授予一般 BOT 管理、容器或桌面权限。主 BOT 同样不会自动获得监督授权。准备一个已登录的独立本机 Codex 执行 BOT。交办时提供原目标、完成标准、执行 BOT、检查文件和轮数上限。首次派单经正常工具审批，Node 检查会展示真实目录、Node 身份、参数及每轮和完成前重复检查的范围。

宿主持久保存同一 mission ID、原目标、标准、既有决定和每轮任务 ID。执行终态唤醒监督者，监督者按实际结果选择继续、返工、完成或交人；宿主在接受完成前再次验证产物。最多 10 轮，默认 3 轮。市场的已安装详情展示当前阶段、最近判断和检查回执，提供「停止托管」。任务板取消监督任务也会停止对应托管。

检查支持文本包含、`node --check` 和 `node --test`。Node 测试须包含实际注册且通过的测试，空文件、全跳过、断言失败、超时和输入变动不能证明通过。证据绑定任务、轮次、执行任务、检查规范、Node 身份、项目输入摘要和退出结果。测试使用当前用户权限执行项目代码，受控环境与私有 HOME **不是操作系统沙箱**。检查范围有界：最多 8 项、单文件 8 MiB、项目 5000 个普通文件和 64 MiB，仅排除根目录 `.git`，拒绝链接；另限制 10000 个目录条目和 32 层深度，`node_modules` 计入。对应检查通过只证明所声明的标准，不能代替未配置的视觉、设备、部署或业务验收。

App 关闭期间不执行任务。重新打开后，已确认的终态与派单意图按原 ID 恢复；只读 API 验收中断可创建有界的新验收尝试，不重复已完成执行。任务账本缺失、损坏或来自备份，执行结果不明，以及测试验收中断而副作用未确认时，转为待人处理。主动停止先持久落盘，再取消进行中的工作；迟到结果不得完成任务或继续派单，重启保持停止。恢复托管需在对话中重新明确授权。

本轮独立监督授权是宿主持有的本机布尔字段，默认关闭；新建、角色导入以及 Fleet、meta-profile、工作空间配置都不继承它，普通状态保存不能自授予。只有工作台主窗口的明确确认能按当前权限版本进行 CAS 变更，模型工具没有授权 setter。授予不会自动开启工具；市场「已可使用」须同时满足宿主确认的 eligible/enabled、API 模型与单独开启的工具。

监督工具只向宿主确认的个人本机 API 会话开放，使用不可由模型字段伪造的 opaque 能力。组织空间、远端、外部或裸 context 不会因自称个人而取得权限；内部续派另核持久 mission、当前 pending ID、目标、原审批和授权版本，并消费一次性宿主 permit。原 `bots_*` 和普通 `tasks_dispatch` 的管理限制不变。监督 worker/验收任务贯穿 deferred API 与 CLI 使用最小任务投影，不自动附带 worker 私有会话、人设、摘要、profile、journal 或额外文件；这限定宿主工具和上下文，不是操作系统文件权限沙箱。

撤权先保存 false 与新权限版本，再持久暂停托管并中止 worker、review、Node 检查和待审批，异步返回及真正启动前重新校验；迟到结果不能继续推进。正常停止与撤权均在重启后保持暂停，重新授予不复活原任务。权限保存失败会明确报错，并只保证当前进程封闭执行；不能宣称已持久撤销，重启前须人工核查磁盘和既有副作用。

市场安装先记录导入意图，再记录宿主报告的实际 Bot ID，最后写安装收据。重复点击按用户资料目录串行处理；重启可补齐已确认映射的收据。导入结果存在歧义时禁止自动重复导入，保留 Bot 和记录供人工核查。移除安装关联不删除 Bot 与聊天。

## 验证状态

本文件说明实现合同；实际源码、产物、市场发布、真实账号执行与正式安装结果，以同目录 `supervisor-longtask-verification.json` 的最终回执为准。没有该最终回执时，不宣称完整交付通过。


## 0.10.29 历史验收

本轮从监督者候选与已安装飞书主线按真实双亲合流，保留飞书互联、BOT API/MCP、团队和监督者全部能力。0.10.29 候选 source 为 `203d56979a28d15b804e8bb478699769fa4bc5e9fdc8ba1cd17a405133b41669`，ASAR 为 `03945b9b75a13574e449d5a0a54f6ab3070782a73591c5a430dcffffbb0d1fda`；DMG 为 `daa33074ad3a895e44b6ed16382b75032f0c4b2361491fc998fd66c41c679b32`（ad-hoc，未公证）。UI131项与原内联样式通过，完整 App76131项逐项比对一致，四组验收前后都核对同一完整包。

完整 npm 核心986/986及附加组通过，浏览器保留1个既有 skip；实际包 API17、团队16、飞书21与真实监督三场景分别通过，不跨组累加。真实监督从公开 Awesome Bot 默认源安装 `awesome/supervisor` 1.1.0，使用本机已有 DeepSeek 连接及官方 Codex CLI 0.163.0-alpha.10.2 / gpt-6.1-sol。首任务是明示的预设两阶段交付：正向核心后补边界，真实 Node 测试失败后监督者继续派发，第2轮实现通过六组固定测试及完成前重验；不能把这个演练称为自然返工。固定验收文件未被执行者改写。另一任务在只读 API 验收真正运行时正常退出，重启只补验收，不重派已完成 worker；第三任务真实UI停止后重启保持 paused。

正式成功轮使用 fresh 私有 userData 与单次 `all`，四次正常退出。此前两轮 setup 失败原件保留：第一轮目录未就绪、尚未导入；第二轮已装市场角色，但异步重绘让模型输入仍隐藏，未产生任何 mission 或 worker task。修复仅在测试脚本中等待真实目录、按有界次数点击刷新，以及逐项等待持久化并展开可见模型控件；没有修改产品、伪造状态、放宽断言或重放任务。Astra接受合流与持久化边界；Luna接受本次实际包的停止按钮、完成、恢复、停止保持和展开 Node 回执五张图。图像证明界面，执行事实由原始回执单独证明。

以上是 0.10.29 的历史候选回执，证据保存在 `work/native-mainline-evidence/20261021-supervisor-longtask/combined`。root 随后报告正式 App 仍为 0.10.29，普通资料保留及市场 1.1.0 角色安装已过，共 7 个 BOT、原主 BOT `wave_brain` 保持。原权限机制拒绝将监督者改为主 BOT，因而新增本轮独立监督授权；不能把历史成功或角色安装当作 0.10.30 的运行验收。0.10.28 同样只作历史。


## 0.10.30 失败候选与退出恢复修复

0.10.30 source 为 `8903b72d8a80aa93170090fd8181eb41f251a40bb1cac82fbb9ceccdc417af0e`，ASAR 为 `8fe55009dbc5a2b790fc1cc760c720eb9cfa400a9ed52cfbd665de10bf6327ba`，DMG 为 `86fee0bf617eb9f09f8506eda64bc0f1c1723c88e148d45dfc07e40997cd93d0`。标准构建曾遇 ENOSPC，证据自有 afterCopy 资源适配后产包；真实四场景运行中，首任务已第2轮通过六组固定 Node 测试，但只读 review 正常退出后被错误写成 paused，整轮失败，未安装为正式 App。失败包的精确 DMG、源码历史、raw receipts 和私有 profile 保留在 `delegated-supervisor`；3份冗余未压缩 App 副本已在完整清单比对后退役，可按 retirement 回执从只读 DMG 还原调查，不能称 .30 通过或仍有原 App 副本。

根因是退出已设置 executionClosing 并关闭 Supervisor 后，renderer 迟到保存/读取仍触发 syncAuthority；authorize/assertOpen 的 APP_SHUTTING_DOWN 被当成撤权。授权仍为 true、工具开启、revision2 与原 grant 相同，磁盘 pause 在重启之前已发生。`21bca17` 仅在关闭后的权限同步加入栅栏，保留运行期间真实权限变化的暂停。回归先红后绿，并从持久数据全新构造 Store、authority、TaskBoard 与 Supervisor，只补中断 review，不重派 worker；真实 revoke/stop 和保存失败封闭仍有对照。历史 VM/默认字段旧 fixture 首红、会议一次未复现锁拒绝及分组复验日志同样保留。

## 0.10.31 正式交付与验收范围

当前机器回执为 **`delivered`，`ok:true`**。修复提交 `21bca17`、最终 UI 基线提交 `793a0dd`；冻结 source 为 `26fe7eaa3ae253ce9f195e41bb7ac0e5c8d8a98b3c82509adbe8383c9a5a40b0`，ASAR 为 `845dce55e6e8b26938d2a8881616114a896f1cd29b895508206cabe7fdf6759b`，DMG 为 `4ca5e5564a72feb7687df469a7eb8b49e98cfa3da2a0e5bc2aefa80e1ca51a85`。UI131个保护文件和1个原内联样式块，保护集合摘要仍为 `17913b8642bc525baded49f1c28edfeda41dcd063ce512584b2ce3d6799685c5`。最终包 ad-hoc 签名、未公证；690项生产依赖闭包经 release-check，候选与挂载 DMG 完整76131项一致。四组运行前后均核对同一完整候选包未变。

冻结 .31 的原样 `npm test` 重跑退出0：core986/986、初始附加 Node 链120/120及全部17个命名脚本组通过，浏览器75通过/1个既有 skip；不累加重叠专项。第一次全局120秒 watchdog 超时原件保留，具体原因未证实，没有改代码或加长超时来取得通过。source UI 最终收据完成11项、九图浅色，属于局部 HTTPS fixture 的隔离验证；实际包 API17、团队16、飞书21则有各自真实包回执和 before/after 全包证明。

同一 .31 包、fresh 私有资料已通过真实公开市场/API/Codex 四场景：市场 UI 给非主监督者明确 grant，保留私有原主身份且 `manageBots=false`；明示正向核心后补边界的预设交付，经真实失败检查 continue 到第2轮六组通过；正在运行的只读 API review 正常退出后只补 review、worker ID 和轮次不变；主动 UI 停止后重启 paused；运行中 UI 撤权后重启仍 paused，重新 UI grant 不复活旧 mission。五次正常退出，固定验收输入摘要保持。使用官方 Codex CLI 0.163.0-alpha.10.2 / gpt-6.1-sol 与已有 DeepSeek 连接。预设两阶段演练不称自然返工，私有六组模块断言也不证明小游戏或视觉行为。

Astra 接受 .31 最窄修复、授权边界与交付辅助审查；Luna 接受十张本次实际包的授权、配置、四任务状态和展开六测试 Node 回执画面。图像仅证明其视觉范围，执行生命周期另有原始收据；source UI 只验浅色，不宣称深色通过。公开 Awesome `awesome/supervisor` 1.1.0 保持不可变，未发布1.2。

正式安装和普通启动已完成。最终 seal 在 `2026-10-21T19:07:08.900Z` 核对实际 `/Users/mac/Applications/OpenBot.app`、source/ASAR/DMG、完整包及签名一致；普通主进程 PID `65615`，无 debug/userData 参数，实际资料目录 `/Users/mac/Library/Application Support/openbot`。备份位于 `/Users/mac/Library/Application Support/OpenBot Backups/20261021182651192-supervisor-longtask-67c478b1`，保留原 .29 App 与回滚 bundle。

保留范围已按实际回执确认：原5个 BOT 的所有既有字段与8条消息，在明确默认 `supervisionEnabled:false` 迁移后完全一致；全部7个身份、原主 `wave_brain`、现有凭据/连接及旧资料目录保留。新监督者与新 worker 的变化逐项限定为显式 grant、任务会话/context、任务报告与 journal，非 journal 的 profile 等旧记忆及 journal 前缀保持；每条新增 journal 精确关联已完成任务、Bot、宿主摘要公式与合法时间，没有放行整个 memory。configOpen 的启动关闭以及 activeId/view 切换按原有导航行为分类，不能说最终所有 JSON 字节未变。

普通 App 已通过真实市场界面给非主监督者授权，`manageBots=false`、原主不变；使用 DeepSeek `deepseek-flash` 监督、官方 Codex CLI / `gpt-5.6-sol` 执行坦克小游戏。mission `mission_9c7d2a44-3e6e-435b-8849-dcfb694bb50f` 在第1轮完成，worker 与 review 两任务均 done，5项宿主检查全部通过：两项 Node 语法、固定 `acceptance.test.cjs` 九组真实行为断言和两项文件内容。固定测试未改，封存时0个活动任务。

worker 报告其可选 checkpoint/browser 受限，宿主 mission 仍独立持久保存；parent 仅对未改动的 worker 产物提供只读预览，另由 native Luna/browser 验收。实际输入与画面确认移动、可分辨的发射弹点、暂停输入后棋盘/HUD稳定、重启和自然失败画面，console errors为0。得分/胜利由九组 Node 断言覆盖，未手动打通浏览器胜利，也不称宿主自动完成视觉验收。封存时普通 App 正常运行、0活动任务；预览 `13-game-ready-for-user.png` 为暂停状态，可按 P 继续。

16张正式验收图均与最终 seal 摘要绑定，包含实际市场完成卡、`15-canonical-node-nine.png` 九测试回执和 `16-canonical-completion-summary.png` 实际完成总结。Astra 接受此前源码/交付静态与 configOpen 分类，但最后 follow-up 因容量不可用，不能称其完成最终资料审计；Sol 对新2个 BOT 实际生成数据做了限定只读核对，root 的最终 seal 负责完整产物/资料断言，范围见 `final-data-audit.json`。

首次 source 全局超时、.30真实恢复失败、普通启动分类、三次 seal 分类和两次宿主回执 reader 失败日志全部保留。修正针对明确 schema、导航或已生成报告/journal 的严格分类；没有为取得验收修改游戏、App、mission 或固定测试。未知外部副作用仍须人工核查，Node 检查不是 OS 沙箱，App 关闭不执行任务。

本次成功候选证据根为 `work/native-mainline-evidence/20261021-supervisor-longtask/delegated-supervisor-final`。本次实际包、正式安装与普通任务分别有独立回执；最终事实、审计范围与限制见[机器回执](supervisor-longtask-verification.json)。
