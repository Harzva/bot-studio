# 统一工作空间决策记录

## D001 源码隔离与组合（2026-10-21）

以固定 harness 2eda1277 为基底，窄合 team 产品 e506597 与 desktop 产品 25585de/9dcd8e6。harness 后续出现其他 owner 的创建向导 WIP，明确不复制。来源提交和集成提交见机器回执。不开新旧 renderer 整树覆盖。

## D002 数据及 UI 归属

工作对象 SQLite 只保存新工作实体、引用与证据。原 BOT/聊天/组织/任务仍为原服务权威。索引 worker 不在 main 同步扫描。Luna 负责 UI 实现与真实图像复核；root 负责服务和共享装配。旧 BOT 日常会话与新 Thread 明确隔离。

## D003 完成与安装

本次 goal 以 M0—M7 全部验收及 App/安装包/报告为完成条件。41 项一项不能少；夹具与真实执行、源码与最终包证据分开。未授权本候选正式安装，不套用旧团队版安装授权。

## D004 性能门槛

严格沿用方案第 6 节标准集、压力集与阈值。参考设备将在 M0 记录硬件/系统/runtime，原始采样不得只留下汇总。未实测前不宣称达到目标。


## D005 已释放的执行器创建增量

在共享树出现产品1856ad9之后，核对其父提交，按main/preload/index/agents/new bot service/tests/docs窄合，不取版本锁文件或其他WIP。后续品牌图标增量1e032425最初不在组合输入；用户补充工程留痕要求后，仅按D014导入静态素材，交付不冒称包含该增量的选择器与全部行为。

## D006 恢复与执行结果

Run与prepared outbox同事务；消息独立原子写入。dispatch回执先于外部请求。进程重启只修元数据，不自动发prompt。可信未dispatch记失败；已dispatch无结果记待核查；已确认输出的回传失败可单独修复，不重跑模型。缺/坏输出保留执行是否完成的证据，同时挡住不可用正文和回传。

## D007 上下文授权与预算

提交预算不是ACL。空间记忆通过稳定source locator、版本、完整token和原递归授权单项解析；移出本轮20条/12k预算不撤销仍获权的历史正文。源更新/删除/撤权使旧内容按策略隐藏。角色/风格与固定共享资产具有明确来源，不能偷偷用个人记忆或最新共享版本替代。

## D008 文件移动与交付引用

Root移动只能用原生picker重新选择同一物理目录(dev/inode/birth)，增加locatorRevision、保留fileId和路径历史；不同目录必须新绑定。交付文件由拥有者明确确认，保存fileRef/revision/digest与manual_attestation，不能把关联、工作目录或watcher当作实际读写证据。

## D009 备份范围

自动profile归档包含原业务数据、Thread正文/草稿、稳定文件身份及持久浏览器Partition/LocalStorage/Preferences等。只排除明确可重建缓存与Singleton等运行项；SQLite在线备份合并WAL，前后校验与宿主写入栅栏丢失则中止。授权的外部项目目录不会在解绑或回退时被删除；自动profile归档不是所有外部项目文件的全盘备份，需要备份项目时通过恢复工具显式列源目录。安装时还须按M8备份原App与实际双home，不以这里的隔离副本替代。

## D010 真实执行与可获得原生证据

真实源码三提交先通过Codex/Kimi链。Codex账户拒绝全局默认gpt-6.1-sol后，以只读model/list返回值选择隔离BOT的gpt-5.6-sol，不改全局、不自动重发旧Run。Codex NDJSON thread.started实际ID应保存，CLI仍oneshot且不承诺resume；Kimi文本出口未报告session/model时保留未知。可获得的实际turn.completed用量单独留证；展示标题不能当实际模型。最终包须在最终摘要上重跑。

官方接口参考：[Codex CLI](https://learn.chatgpt.com/docs/developer-commands?surface=cli)、[App Server](https://learn.chatgpt.com/docs/app-server)；实际账户可用性以本轮只读回执和真正调用为准。

## D011 浏览器数据库的退出边界

真实Electron发现Trust Tokens等SQLite由Chromium保持排他锁；业务服务关闭或flush并不释放锁。保留完整浏览器持久数据，不用排除文件或原始复制绕过一致性。退出流程在业务写入排空后建立持久归档租约，受控helper确认原进程正常结束后执行原严格归档；下次启动先处理未完成租约，再开放业务写入。归档失败保留原资料和错误，下次可核查重试。生命周期验收须同时核父进程0/null、helper结束、pending完成、marker及归档有效，不能仅看窗口消失。

## D012 观察回执与重新执行的边界

取消之前已从CLI收到的原生thread ID仍是事实。receipt-only持久化重核原空间、Thread、Run/operation/session identity和活动运行映射，但不以已经abort为理由丢弃该事实；执行入口仍严格拒绝abort后的新外部动作。目录移动的元数据已提交但worker确认丢失时，重复操作要恢复幂等索引转换，不能只返回duplicate成功。独立Node/Electron各8项已复验，含撤权、冲突ID和迟到callback拒绝。

## D013 版本与并行来源

组合候选使用0.11.0，不借并行0.10.23的版本号声称包含其品牌图标、聊天交接或其他独立增量。输入来源固定并逐项记录；不在验收中追逐其他owner的新功能或覆盖WIP。canonical仍是已安装团队候选；新包安装独立授权。


## D014 · 工程工作台与真实参与留痕

用户明确将第二视角称为工厂/工程视角，并要求每个工程更美观，显示参与 BOT 与智能体 logo。内部仍使用 Project 稳定身份；Luna 负责工程卡片与详情，区分已关联成员与实际执行记录。新增 Run 在准备执行时固定 `projectRef`，后续任务移动不改历史；Project 的执行留痕只来自这一固定证据。旧记录缺少该字段时不按当前任务位置补造过去归属，原任务会话仍可查。

本地品牌素材仅从已验收 executor-logos 产品提交1e0324259c1027fe5f2289ba0bd3171b5004dc7e逐文件导入19图标及来源/许可4文件，逐项核 manifest 摘要；未引入该分支的其他界面或行为。未知执行器使用中性图标。不会用品牌图标证明实际模型或供应商认证。

## D015 · 后台扫描不等于搜索内容变化

真实10k UI基准第173条查询遇30秒周期重扫，被旧粗粒度 files 事件清空。保留失败证据，不加速采样绕过。身份库新增兼容的内部 `scan_generation` 用于扫描和墓碑，而对外 `indexRevision` 只在文件身份/路径/内容/覆盖实际变化时推进；原 fileId/revision 保持。文件事件保留 type/rootId/changed 与安全覆盖字段，UI 对纯进度或无变更扫描保留查询，仅真实变化重新检索，撤权/不可用立即失效。新增周期扫描中分页保持、真实修改后旧cursor拒绝，以及事件不暴露文件路径测试。


D015补充：独立事务边界反例在第一个有变化批次后读取页1，再提交后续有变化批次时，旧实现仍接受旧cursor，造成重复/漏项。公开revision改为每个含实际变化的可见事务都递增；查询若跨越revision变化则拒绝混合结果。无变化扫描仍不递增。保留独立红绿回执，纳入常规测试。

第二个独立反例是已有ready索引正在补偿扫描时，新文件尚未被扫描，查询却返回完整无结果。覆盖增加scanning标识，活动扫描中的complete必须为false；保留已有命中并显示“正在更新索引”。扫描完成后只重查曾观察到扫描中的不完整查询。Node和实际Electron各6项独立复验通过；同一个真实worker的批次闸门回归已移入常规测试，未用SQL替身。

## D016 · 界面验收必须等待实际状态

检查本机Playwright 1.62.1实现发现，waitForFunction对async predicate的Promise立即按truthy接受，最终resolve false也不会继续轮询。独立无网络headless实验确认：async false提前正常返回false，sync false在300ms截止时正确超时。原件source/playwright-async-predicate-check.json保留依赖SHA和正常退出记录。

统一UI及真实执行UI辅助脚本的IPC条件统一改为Node侧await page.evaluate并检查真实布尔值，带截止时间；纯同步DOM条件仍用原等待。性能脚本仅绑定后的IPC条件受影响，同步渲染计时逻辑保持。早期脚本结果保留为阶段诊断，最终验收必须在修正后重跑，不能用固定sleep或旧阶段通过替代。

## D017 · 目录撤权立即清理可见缓存

范围终验前的只读检查发现revokeRoot只发送普通元数据事件；索引worker的invalidate不发送扫描事件，而普通刷新不会重新验证已打开FileRef。真实服务红例确认缺少撤权文件事件，可能保留旧预览与搜索片段。

撤权元数据提交后立即向获权空间发送仅含rootId的files.revoked事件，先清理界面缓存，再异步排空worker；幂等重试同样重发失效通知，不创建新的根修订。已打开文件重新验证时返回UW_ROOT_REVOKED。事件不包含目录路径或文件名。相关Node与Electron服务/文件测试各41项通过（这是测试组数量，不是第12节交付验收已关闭），随后以真实原生界面补验。

## D018 · 原生 BOT 导航与退出拒绝的处理

切换左栏视角保留中心内容；明确点击原生 BOT 列表项则关闭统一详情并回到所选 BOT 的原聊天。检查权限及空间成员后才关闭。统一详情中的原会话跳转先隐藏页面，宿主不重复关闭，因此保留返回统一任务的入口。真实 UI 验收不得通过先点击关闭来绕过这一导航要求。

退出后的 beforeunload 保存可能已越过主进程归档写入门，仍会被 APP_SHUTTING_DOWN 拒绝。页面现在明确接收该 Promise 的拒绝并记录警告，避免成为未处理的 renderer 错误；不重开写入门，也不把失败保存记为成功。任务列表的退出拒绝原已被调用者处理。最终证据同时保留正常运行与退出阶段的观测。


## D019 · 文件索引性能与完整性（2026-10-22）

候选10完整十万文件压力验证暴露名称P95与绝对主进程RSS超标。保留失败；不以delta替代512MiB门槛，不跳过扫描中的complete=false等待。产品97c22dc复用固定同步get/run/all statements；跨await的iterator仍每次独立。无变化行只更新扫描记录，内容缓存缺失、重新纳入和真实变化仍推进可搜索代际。清理SQL先限定实际扫描子树，按relative_path/file_id每500行快照推进，使用BINARY字面前缀边界避免百分号/下划线误匹配，不在修改行时持有活动iterator。

新行为测试覆盖1201文件跨页排除/恢复/局部删除、相似前缀目录保持及无变化扫描的完整性。source完整复测内存已过、名称P95仍略超，继续测量；不能以修复代码或source成绩提前宣称最终包通过。后续页缓存若调整，须基于实际Electron/固定查询微测，并重新验证真实UI与绝对RSS，既有完整性语义保持。

D019补充：E/source/name-cache-diagnostic-11 在已结束归档的独立只读SQLite副本上，用实际Electron44.9.0/SQLite3.53.4比较8/16/32MiB，两个不同档位顺序、每连接200首次+200重复查询，共2400查询均命中正确。名称索引25227264B，32MiB两轮SQL P95约11–13ms，8MiB约19–29ms，16MiB未改善。仅据此将identity cache_size调到-32768；这是页缓存预算，不是进程RSS上限，也不是磁盘冷读成绩。原始数据库SHA保持，相关22项行为测试通过，必须继续验证真实UI和绝对RSS。
