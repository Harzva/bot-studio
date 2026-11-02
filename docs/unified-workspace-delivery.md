# OpenBot 0.11.0 统一工作空间交付报告

状态：方案已更新为1.7，新增侧边栏视角设置、两种切换样式与工程任务/对话创建者头像。修正版07为历史候选；当前08增量已完成后端专项测试与UI代码审查，正进行真实源Electron交互和视觉验收，尚未冻结或构建新包。最终原41项、Codex历史8项、文件协作4项及侧栏设置6项合计59项全部闭环后才标记交付。

## 本次范围

- BOT、工程、文件是同一工作空间的三个入口，切换视角保持任务与会话身份。
- 工程展示关联 BOT、实际执行留痕和执行器标志；任务、会话、运行、模型和上下文可追溯。
- 文件支持本机关键词搜索，以及 Human 当前查看、BOT 已引用文件的当前参与状态和有据历史。
- Codex 旧项目与会话在个人空间按需接入，默认关闭；只读展示两个明确本机来源，不搬迁原历史。
- 本次保留 BOT 执行路径。Human 直接派发与接管、多人实时同改、共享光标及新增原生会话恢复适配按方案后续阶段实施。

## 历史候选 frozen06 身份（撤权问题未修正，不交付）

| 项目 | 值 |
| --- | --- |
| 版本／架构 | 0.11.0／macOS arm64 |
| 产品提交 | 90f0050b31ae09493594af33792c412051529dbb |
| Desktop 源码 SHA256 | a0ef28658e35108f94bc9a4e34b53dc3a4dc2453696897e15676267f16cc7598 |
| 源码清单／UI保护 | 312项／123文件与1内联样式块 |
| UI 保护摘要 | 5cc54a5cfb99cfe134a2e3a56dea3c9569fb1b85e5c969e9ade6fcaeec8c6f1b |
| DMG SHA256 | f356d9d40bb3dc4322c19b360eca1f55d603f36cc54de29ac25371ab8e14f0f0 |
| ASAR SHA256 | 9408f4f496c013d97a2adeb51b3c6fd117ca2e1f49f40ec31a47889c755e424b |
| Electron／随包DSH Node | 44.9.0／22.23.3 |
| 生产依赖 | 620项，锁定清单与真实文件核对 |
| 签名／安装 | ad-hoc签名，deep/strict验证通过；未公证、未安装本候选 |

frozen06 候选 DMG：`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace/delivery/candidate-a0ef286/OpenBot-0.11.0-unified-workspace-arm64.dmg`。此历史产物已被后续修正替代，不作为最终交付。

证据根：`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-workspace`。以下路径均相对此根；测试夹具、源码运行、真实账户和实际安装包验证分别标记，不混用。

## 当前构建与既有历史证据

**历史 frozen06 完整回归与产物**：`source/full-regression-09.json`、`source/electron-unified-final-06.json`及`package/frozen06/release-image/dmg-independent-verification.json`均通过：191项Electron专项、13项完整性检查，源码与HEAD保持，UI123/1inline不变。实际包N/S/H/F功能分别17/13/13/6项通过，但S视觉与撤权后旧元数据问题使该包不能交付；未继续该包性能、迁移或模型验证。

**历史 frozen05 完整回归**：`source/full-regression-08.json/.log` 的完整 npm 链退出0，核心986及所有附加组通过；browser保留1个既有skip。统一工作空间／历史／文件协作189项通过；`source/electron-unified-final-05.json/.tap` 在实际Electron Node运行时同组189项通过，不累加有交集的数量。两轮前后产品源码与HEAD一致。

**历史 frozen05 产物完整性**：`package/frozen05/release-image/dmg-independent-verification.json` 共13项通过。只读挂载的DMG与候选App完整树逐项一致：73496实体、67244文件、6238目录、14符号链接、1259654605bytes，tree SHA256为0c53a3d0a7f18e6daf4366f76cc83934bc18952e2be09cb7001ef1a6d67a09e9。签名、依赖、源码、UI基线及正常卸载均核验；完整性不代替下方功能验收。

**历史 frozen05 真实Codex历史**：`package/history-real-final-02/unified-workspace-real-history-ui.json` 8项通过。未启用时0读取；两个明确来源分别呈现1和16个项目，实际项目目录及17条会话可见。另在真实未归工程列表分页30→60行，显示耗时117ms；本机标题搜索315ms、非空只读正文173ms。未归列表中包含归属未记录的历史，没有按cwd猜成项目。两个窗口尺寸下正文和目录可见，无横向溢出；以HMAC、计数和耗时记录，未保存原始正文截图。正常退出、归档完成、四个自有目录删除，ASAR保持。

**历史 frozen05 标准搜索**：当前包1万文件／500MB实测841次查询全部正确，名称P95冷／暖87／97ms，内容命中102.3／115.3ms，完整无结果93.7／89.9ms。初始索引20.49秒，新增／修改／删除P95为354.15／378.99／399.00ms。原脚本仅看第一场周期重扫，因其落在两个查询之间而将continuity判失败；同一次实际运行的第二场重扫存在独立完整的查询保留证据。按场判定修正及34项正反契约经独立审核，root通过单独回执`source/root-standard-adjudication-05.json`接受此项；原report仍为false、exit1，不冒称重新实测。压力集尚待最终包验证。

**历史 frozen05 真实执行链**：Codex写文件、Kimi只读复核、负责人汇总共3次真实调用完成；随后同资料UI重放完成工程链、任务归属、文件搜索预览及返回原会话草稿的3项检查。正常退出、36/36归档文件及精确profile清理已核验；3个Run各25个身份/关联/模型字段与原执行报告一致。独立审计33项及root单独回执`source/root-real-chain-adjudication-05.json`接受第13节链路。原执行报告因旧选择器超时、UI重放因额外守卫计数断言失败，二者仍为false。重放守卫还拒绝了5次偏好保存，截图红字保留；该证据不关闭视角/空间重启持久化，最终N/S另验。未增加模型调用。

## 08增量最终包检查状态

修正版07完成重新构建、产物完整性及N/S/H/F实际包交互验收；F在980宽度发现空间标题与Board重叠，当前08正在修正，并加入用户新要求的侧栏设置与创建者头像。旧07因此不交付。08需要完成源码视觉、全量回归、新包构建及全部最终包验收；05/06/07结果只作为历史证据。

## 修正与保留记录

frozen02发现损坏SQLite被误报为格式不支持；后续已分开损坏、格式不支持和来源不可用，并验证原资料修复后可重试。frozen03发现根级单文件更新扩展成整树扫描，新增／修改响应超过2秒；frozen04完成修正且标准集全过，但十万文件名称搜索P95为207.1／224.3ms，未达到150ms。当前frozen05使用名称投影索引，命中后读取详情；最终成绩以当前新包实测为准。

性能采样现使用异步单次在途ps，保留CPU、RSS、误差与索引DB/WAL/SHM大小；首次压力索引期间另测30次按键、30次滚动和真实索引进度重叠。压力重启5秒／首查询2秒按早期冻结证据作为记录项，不能缺失观测；标准门槛不变。512MiB使用健康采样的整个主进程绝对RSS作为同进程worker的保守充分判据，不以基线相减冒称独立worker精确峰值。采样间隙与启动前未覆盖范围明确保留，见性能报告。

原始失败不追改成通过：旧包第182次输入丢失未再复现但根因未知；迁移演练曾一次UNSAFE_PATH启动拒绝，后续同资料与12次补验未复现，最终包仍需验证；完整回归07遇一次会议目录锁拒绝，单文件26项和完整08通过，端口碰撞仅为可能解释。历史实测01额外假设某个真实项目超过30条导致测试停止；只读计数确认最大17，脚本随后分别验证真实项目目录与未归列表分页，02通过。各原件及范围保留在执行状态文件。

## 说明与使用边界

使用方式见 `unified-workspace-guide.md`；执行器与原生恢复能力见 `unified-workspace-capabilities.md`；性能、迁移恢复和已知问题分别见 `unified-workspace-performance.md`、`unified-workspace-recovery.md`、`unified-workspace-known-limitations.md`。最终逐项机器回执为 `unified-workspace-verification.json`。

本轮没有安装、替换或退出正式 `/Users/mac/Applications/OpenBot.app`，没有启动真实OpenBot资料目录，也没有发布到网站或生产服务。文件协作仅显示有据参与及历史；Human查看头像不代表任务接管，BOT引用文件不代表正在编辑。外部项目文件需独立备份。

修正版07包含撤权布局、迟到索引状态清除与归档检查点读取竞态修正。旧偏好分类修正仍保留，7项回归见`source/preference-categories-06.tap`；最终成绩以08新产物实测为准。
