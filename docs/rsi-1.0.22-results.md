# OpenBot 1.0.22 实测与交付记录

更新：2026-11-01。**正式 1.0.22 已完成 A–H 安装、两次正常退出归档及最终普通重开验收。用户新增的完整 Harness 项目开发/编译验证正在执行，不能用 CLI 小工具成绩代表完整 App 能力。**

产品冻结 `296b300b`；文档后续提交不改变产品摘要。受管构建 `build.16glcsw5` 位于已核验 SanDisk。source `072557a4a44499f4a4dfb5689f0410aa5a37eab1188200fda36e77c96900d815`；ASAR `4f7b2c73592e0d45d95f27aeb254748e0e2b00624f1568e6d386d6e5a933a559`。

## 本轮改进

- 基准复用真实 TaskBoard 与执行绑定，终态进入待验收；独立检查真实网页行为、CLI 输出及退出码，不用回复长度或模型自评评分。
- 修正文字派单仍限制 4096 输出 token 的路径，统一为既有 16384 上限，并保持原任务剩余时间内的有界预算；结果未知仍不自动重放。
- 结构化交付优先于默认结论格式；验收器按实际列表判断删除，避免把独立提示文字误判为残留条目。
- 桌面与外部执行器输入压缩保留必要上下文关系，摘录维持低信任；原始历史独立保存。
- 备份位置允许两个固定 UUID 的 APFS 卷，正式恢复路径已迁至 SanDisk，两次正常退出归档均验证通过。

## 十轮真实任务（appgen 当前仅为 CLI 工具）

同一 dsh/deepseek-flash 绑定的十个预规划 Bot，各执行一题；未重放未知任务。以下时间为任务执行时间，不含排队与验收；token 仅列实际保留的用量，未知不算零。

| 题目 | 难度 | 结果 | 执行秒 | 已知总 token |
| --- | --- | --- | ---: | ---: |
| appgen-1 | medium | 输出超限，结果未知 | 83.6 | 未知 |
| appgen-2 | medium | 通过 | 74.7 | 22081 |
| appgen-3 | medium | 通过 | 50.7 | 16403 |
| appgen-4 | hard | 通过 | 11.4 | 9315 |
| appgen-5 | hard | 输出超限，结果未知 | 84.3 | 未知 |
| webgen-1 | medium | 通过 | 36.0 | 14317 |
| webgen-2 | medium | 通过 | 51.7 | 17601 |
| webgen-3 | medium | 通过 | 50.1 | 17896 |
| webgen-4 | hard | 通过 | 55.7 | 19592 |
| webgen-5 | hard | 通过 | 52.8 | 17335 |

网页 5/5 通过；工具 3/5 通过，另 2 次明确输出超限、结果未知。十题均留在分母中。hard 为显式探测；本批没有单独采集自动升级事件。有限 CRUD 题族不足以确定难度天花板，也不证明同一 Bot 已自动学习。

基线的两次实际模型任务都碰到 4096 输出上限，其余八次被未知守卫拒绝而未调用模型。修复后原网页失败题和新工具题通过；16384 下仍有两次超限，保留为后续改进依据。五个旧网页输出用新验收器重新核对，仅纠正两次误判，原产物、任务和旧账本均未改，不算新增实测。

另通过 OpenBot 生成 1182 字、4 标签的媒体草稿，结构检查通过；未验平台账号、事实来源或真实发布，不能称媒体运营闭环。

## 长会话、求助与实际包

M3 两轮真实主 Bot → Pi API helper → 等待 → 回复，分别得到 391 和 551，并保留早期目标。原测试只同步主进程的长史夹具被 renderer 旧快照覆盖；无模型 probe 已复现原因。按正常状态通知同步后恢复 185 条，经过界面保存、重载、正常退出及 SanDisk 归档，父代理逐字段独立核对一致。原失败和修复过程保留，不重算为新的模型成功。

候选包经自带 CLI 完成一题新网页任务，浏览器行为与评分通过。两次真实包启动、UI/IPC、93 条启动前持久化夹具、两次 `app.quit`/exit 0、两份不同 nonce 的 SanDisk 完整归档均通过；实际任务结果及 passed 状态重开后保持。450 份受保护 UI 资源、705 项依赖闭包和深严签名已验证。

Luna 查看最终网页和原生界面截图：主要信息可读、980 窄窗无横向溢出；生成网页有移动端大间距、一页重复标题等质量问题。所给截图均为浅色；功能通过不等于设计质量满分。夹具、实际模型、源码、包和正式安装证据分别记录。

## 仍未完成的范围

自动 Harness/模型路由未实现。独立审查发现 Super 模式开关、订阅与续接接线缺陷，正式 1.0.21 源码也有相同关键模式；安全修复候选 17 项回归通过但未合入本包。它保留待续办消息，不代表完整自动续接。

用户指定的原生 PiAgent 确实以 `qwen-token-plan-cn/glm-5.3` 写出了扩题模块，原生 Kimi CLI 以 `kimi-code/kimi-for-coding` 写出了回执审计模块和测试。两次原生任务均在 660 秒有界期限结束，终态为 unknown；不重发，也不将其写文件行为宣称为完整任务成功。原始代码、执行流和 SHA 单独保留。协调者补完必要修正与入口后，父代理独立复跑 44 项测试和 3 项 CLI 检查全部通过。

独立工具位于证据根 `agents/benchmark-expansion/tools/openbot-benchmark/`，提供 `list/create/audit/summary`。共 12 个题族：网页、工具各 3 个开发题族与 2 个保留题族，媒体各 1 个；包含流程、输入文件、可测条件和错误输入，按种子确定性生成。新题族的真实执行验收器尚未接入，因此生成结果明确为 blocked；不把离线观察重放视为 live 通过。dev/holdout 是题族划分，不能代表已经建立访问隔离或防泄题保障。

审计器拒绝缺任务/回执、未支持检查、自报通过、重复记录膨胀，并使 unknown 与通过记录的处理不受输入顺序影响。它只检查所提交观察的一致性，不证明观察真实性。新增严格确认门要求 `confirmed/not-required`；原十轮中 8 个 done 任务的完整原件缺该字段，故新门下为证据不足，另 2 个原 unknown 留在分母；这不推翻已经独立检查的产物行为，也未修改旧 8/10 评分。新工具保持独立候选，不进入已冻结 App。

用户明确批准一次 T7 例外后，旧版正常退出并完成最后归档，仅复制两份恢复记录引用的归档，T7 原件保留。逐阶段执行器已完成 A–H，正式 App 为 1.0.22。配对 App/资料备份、迁移映射、源码/UI/依赖和深严签名均核对通过。正式两次正常退出分别生成不同 SanDisk 归档，每份 273 文件由独立审查者逐 SHA 复验；最终普通重开 PID 93529，版本、CLI 和真实窗口均匹配。

341 个资料文件全部保留，19 个 Bot、48 条有序消息、凭据和任务保持；26 个变化文件的 46 项差异已逐项核实，涉及保存时间、SSH 隧道本机端口、已有任务投影及 Chromium 维护状态，不声称所有字节相同。首次打开约 83 秒，后两次约 3/5 秒；最初瞬时句柄停止与 provenance 属性变化证据均保留，不猜测根因。原生图审覆盖首页、会话导航、1440/980 窗口和重开首页，设置、工作区及深色未验。本次为 ad-hoc 签名 app-only 升级，无 DMG、未公证、未公开下载发布。

源码非强推至 GitHub 的 `codex/consolidation-20261022`，分叉的远端 main 未覆盖。对比页本地文案已更新；实际核查发现官网 `/openbot/compare/` 为 404，线上同步仍待完成。

## 新增优先项：完整 Harness 项目开发与编译

用户明确要求 Bot 能写与编译真正的 App 和网页，应复用 Codex 等已有 Harness。原生桌面任务和统一工作空间已传递 cwd、模型绑定、权限及 native 执行；普通 `openbot exec` 却经 text-only 外部入口，拒绝 native Bot，当前 appgen 又限定 Node CLI/全文 JSON 代码。因此上述十轮不是完整 App 项目能力验收。

两次新任务实际通过隔离 OpenBot 原生入口调用 Codex，因独立 CLI 缺少 `codex-code-mode-host`，连文件与命令工具都未能运行；虽返回 done，实际产物验收均失败。改用本机已有桌面包内的完整 Codex 运行时后，真实 OpenBot 任务写出网页项目并运行 build，独立浏览器 12 项行为检查通过；另一实际任务写出 Swift/AppKit 工程并编译为 arm64 `.app`，持久化自测通过。Mac GUI 已显示输入文字，但保存受该生成 App 的 SanDisk 权限提示阻塞，等待用户决定；未记为保存或重开通过。

owner CLI 到原 TaskBoard/native/workspace 的薄接线已合源码，不放宽外部 grant。一次实际 owner CLI 任务写入精确 nonce 并构建，三个产物 SHA 与已验网页一致，结果与 Bot 执行回执一致。另一同 Bot/Thread 的三轮真实 App Server 执行复用相同原生 session ID 和 NativeSessionLink，模式为 start/resume/正常退出重开后 resume，文件三行逐字正确；原生 Home 配置和凭据 SHA 未变，三个源码实例均正常退出并通过完整 SanDisk 归档验证。会话创建与发送由公开命令驱动，不冒称模型自主决定会话生命周期。

独立源码审查发现 App Server 自动发现仍可能优先不完整旧安装，已改为自动优先同安装 binary/helper 完整者；显式覆盖不回退，无完整安装时保留旧兼容顺序。最终针对回归 18 项通过，UI 基线 450 资源保持。源码升为 1.0.23，尚待新包与正式安装验收；原正式 1.0.22 证据仍独立保留。详见 `docs/native-project-development.md`。

## 证据入口

证据根：`/Volumes/SanDisk/OpenBot/rsi-1.0.22-20261101-_a1cyd84`。

- `evidence/candidate-admission.json`：父代理最终候选复核，包含真实包、签名、源码与归档。
- `agents/benchmark/m2-independent-acceptance.json`：十轮原始任务/产物/回执独立复核及分母、用量限制。
- `evidence/m3-final-history-independent.json`：185 条历史磁盘/归档深比较。
- `packaged-runtime/packaged-acceptance.json`：实际包两轮退出重开与持久化。
- `agents/visual-final/report.json`：独立像素审查。
- `agents/routing/REPORT.md`：路由分层现状及未合入候选。
- `agents/benchmark-expansion/`：PiAgent 与 Kimi 原生执行及候选。
- `agents/benchmark-expansion/parent-independent-tests.tap`、`parent-independent-smoke.json`：父代理复验可运行工具；`real-receipt-compatibility.json` 为只读原件兼容性审计。
- `agents/install/formal-native.json`、`ceremony-journal.json`、`final-review/acceptance-ready.json`：正式 A–H、两次退出、业务保留及独立验收。
- `agents/install/install-plan.json`、`evidence/retention.json`：原冻结迁移方案与当前保留清单。
- `agents/harness-build-probe/actual-attempt-receipt.json`：完整项目开发首次实测失败及原始事件。
