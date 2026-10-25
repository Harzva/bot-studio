# 外部 AG-UI 文字执行器

> 最新状态（2026-10-25）：真实模型与正式更新已验收，OpenBot 1.0.3 已安装到 `/Users/mac/Applications/OpenBot.app` 并普通重开。下方“独立候选”“首阶段未安装”段落为保留的历史记录；当前交付以 `external-agui-formal-verification.json` 和文末正式交付记录为准。

AG-UI 统一的是应用与 Agent 之间的运行输入和事件流。LangGraph、Google ADK 等框架通过适配器把各自的状态、消息和执行过程转换成协议事件；应用因此能复用对话、进度与人工交互界面。它不会自动把任意框架变成可控制电脑的助手，也不自动提供认证、远端取消、工具授权或本地数据隔离。

OpenBot 保留现有 Bot 和 ExecutorService，在执行器目录中新增已保存的外部 AG-UI HTTP 服务。现有原生 CLI/ACP、API 执行器继续使用原来的实现。外部 Agent 的模型与工具由远端管理；本版只接收文字，不授权远端调用 OpenBot 本机工具。

## 使用

1. 在「设置 → 应用连接 → 外部 AG-UI 智能体」添加名称、完整 endpoint 和可选 Bearer 令牌。远端必须 HTTPS；本机 HTTP 使用 `127.0.0.1` 或 `[::1]`。地址不能带账号、密码、查询参数或 fragment。保存只验证配置，不发测试模型请求。
2. 新建 Bot 或从聊天顶部切换执行器，选择该连接。远端选择模型，本地不显示模型选择。切换复用原有绑定修订、排他执行和未知结果核查流程。
3. 发送文字。仅本轮文字与当前 Bot、连接版本、绑定代次下已确认完成的对话会发送；私人记忆、系统提示、附件、本机工具和旧执行器历史不参与投影。
4. 「停止等待」终止本地流。协议没有通用远端取消接口，远端可能继续运行；核查原服务与执行记录后再解除未知结果，不自动重发。

更改连接会递增版本，使旧绑定失效。重新选择连接后开始新会话。已保存令牌不回显；编辑时明确保留、重新设置或清除。更改 endpoint 且原来有令牌时，必须重新输入或清除，不能把旧令牌无声发送到新地址。停用立即阻止后续请求和迟到结果提交。

## 协议边界

- 依赖锁定 `@ag-ui/client@1.0.3`。使用官方 HttpAgent 的 HTTP/SSE、事件约束与校验，薄子类先检查未经过兼容转换的原始事件。
- 支持 `RUN_STARTED`、`TEXT_MESSAGE_START/CONTENT/END` 与匹配 thread/run 的 `RUN_FINISHED`。缺省 outcome 按规范为成功；明确 success 可成功；null、未知值、乱序、未闭合消息、空回复、截断均不算成功。
- producer cancelled 与本地停止分别诊断。interrupt/resume、tool calls、reasoning、step、subagent 和 text chunks 本版不支持。state/messages snapshots、custom/raw 事件丢弃，不写入宿主状态或展示。
- 不跟随 HTTP 重定向，不自动重试、不回放事件。默认及最大等待120秒；总流2MiB、单帧256KiB、输出512KiB、请求1MiB、事件20000条。宿主历史另有64条/128KiB上限，单次出站历史最多64KiB，超限明确要求重新绑定。
- 成功文本及其摘要回执与会话投影在同一 bots.json 提交中完成。UI partial 不作为历史。TaskBoard 每个任务独立 thread，只发任务指令，不混入普通聊天。
- 凭据复用宿主安全加密存储，不明文降级。对 renderer 只返回 hasCredential；Bot 绑定和任务公开记录不包含 endpoint/token。保存、流事件、结束提交都重验连接版本与权限。

## 验证与交付

执行目标包含协议、宿主、原生 UI、真实框架和独立包五项证据。真实 LangGraph 测试使用 StateGraph、MemorySaver 和官方 EventEncoder；回复是确定合成文本，证明框架互通，不代表真实模型能力或任意框架均已验证。

运行本地定向测试：

```sh
npm run test:external-agui
```

方案及真实 CXF/Kimi 回执位于父工作区 `research/external-agui-20261025/`；`decisions-v1.md` 记录评审取舍。LangGraph 复跑见其 `interop/README.md`，独立锁文件无需改变产品依赖。实际 UI、产物和未验证入口分别记录，不把 headless bridge 夹具算作 Electron 全链路或正式安装。正式 App、真实用户资料和生产服务不由这个独立候选替换。

## 2026-10-25 独立候选验收记录

本节依据父工作区 `research/external-agui-20261025/` 的现存证据记录；源码、目标页视觉、框架互通与独立包分别验收。源码、签名候选包、目标 UI 和无 debugger 普通生命周期均已通过下列有界验收；本次交付为独立可审阅候选，未安装替换正式 App。

### 真实评审与实施取舍

`reviews/external-agui-plan-cxf-r1/` 与 `reviews/external-agui-plan-kimi-r1/` 均有 exit 0 和非空回复；两者为 CONDITIONAL，最终取舍见 `decisions-v1.md`。实际路由分别为既有 CXF `deepseek-flash/deepseek_probe/low` 与 Kimi 原生 CLI `kimi-code/kimi-for-coding`；路由回执不独立证明服务端模型权重或计费。

采纳了原始终态与官方 SDK 双重验证、宿主持久回执同事务历史、固定 Bot/连接/修订/generation/thread scope、纯文字能力和安全加密存储。实测 SDK middleware 位于兼容转换之后，可能看不到被转换的 `outcome:null`；最终用薄 HttpAgent 子类在 `super.run(input)` 的原始 Observable 上先检查，再沿官方 enforcement/verify/apply 处理。CXF 对 outcome 字段与 cancelled 的判断按实际规范校正；没有采用 Kimi 的双倍等待建议，因为额外等待不能证明远端已取消。停止仍沿既有有界清理、unknown 和人工核查，不自动重发。

独立宿主复核发现同 ID renderer 消息可污染真实结果回执，现已对 AG-UI 同 ID 碰撞直接拒绝，原消息保留、结果 unknown、新历史不提交。还修正了空 token 到 transport 的窄投影、字面 loopback 地址规则、`botLive` 漏接 AG-UI，以及 companion 在回执提交前误报完成；companion 现等待 ExecutorService 成功结算后才发布完成。

### 已取得的独立证据

| 范围 | 结果与证据 | 适用边界 |
| --- | --- | --- |
| 协议与宿主 focused | 52/52，`agui-focused-native-fixes.tap` | 包含真实 HTTP、scope/历史、取消与迟到结果等定向检查 |
| 宿主回归 | 135/135，`host-regression-r1.tap` | 原 API/native 与宿主契约回归 |
| UI 基线与相关回归 | 370/370，`ui-baseline-tests.tap` | 基线和相关检查，不替代实际包交互 |
| 真实 LangGraph 互通 | 5/5，`interop/test.log`、`interop/receipt.json` | LangGraph 1.5.2、EventEncoder/HttpAgent 1.0.3；合成确定回复，零模型调用 |
| 源 Electron 功能 | `native-source-04/result.json`：5 组、5 次本机合成 HTTP、0 renderer errors，两次正常退出且归档校验完成 | 隔离合成 profile、mock keychain；不是实用钥匙串提示或真实远端模型验收 |
| 最终原生目标页视觉 | `native-ui-review-final.json` 接受英语、中文各 11 张，共 22 张原生图；`ui-registration.json` 记录登记 | 审核源码 SHA `2e5909ebdc70a4e210c6adfa51fde7e554e7292a0fee6094f5bf9968b156f1f4`；浅色 1440/深色 980；设置、执行器选择/创建、聊天、停止等待与 unknown 核查目标状态 |

52、135、370 是不同批次且存在交集，不能加总为一个测试总数。LangGraph 的 5/5 也不等于五个真实模型能力项或任意 AG-UI 框架均已通过。最后 22 张图由 Luna 接受的是列明目标范围；U01 不适用，U04/U06/U08 仍为部分覆盖，不是全 App 逐页、全翻译、手机或 Android 验收。980 窄侧栏的绑定副标签略有截断，识别前缀和页头仍可见；已有非 AG-UI 设置中文未作为全量翻译通过。

### 包与普通生命周期

`native-source-01` 和 `native-source-05` 的 debugger 退出检查超过原 60 秒界限，原始 quit/child-exit/归档失败证据保留。两次最终均观察到 code 0、无 signal 的较晚自行退出，但不把晚退改记为期限内通过，也没有证明共同根因。source03 的 fixture 归一化和 disposed 句柄失败同样保留；source04 及后续语言矩阵的正常退出证据独立记录，不能覆盖前述失败。

冻结候选的 `release-check.json` 已通过源码、448 项 UI 基线保护资源、707 项生产依赖闭包及 ad-hoc 签名核对。源码 SHA `9566dd4e20731fcee61d36cb3e0c054f8c7192ec541777ec8ab6a52a934a03e6`，ASAR SHA `d64a509dcf08e26436806e3cab92b737fee6a01ec6c974f1825cd7da6dcd37b2`；路径和生产依赖摘要见 `package-identity.json`。文档与测试脚本不在产品源码摘要范围，最终记录更新未改变候选运行字节。

实际包 `native-package-01/result.json` 通过 5 组检查、4 次本机 HTTP、0 renderer errors：两轮聊天、TaskBoard 独立 thread、本地停止后 unknown、无私人 Bot 数据出站，并正常退出和归档。Luna 逐张接受该包 10 张中文目标页面图，深色 980 控件未裁切；见 `native-package-review.json`。这不是英文包矩阵或全 App 视觉验收。

`plain-package-02/result.json` 在同一签名候选、既有合成 profile 上，不附加 debugger，完成两次精确 PID 的原生菜单正常退出：退出约 2.93 秒和 14.35 秒，退出码均为 0、无 signal；资料归档各约 0.65 秒和 1.17 秒，均通过。Bot IDs/messages/aguiConversation 与加密连接 SHA 保持不变，30/60/60 秒原始时限未延长。它验证持久数据未新增，不是网络审计。

初次 `plain-package-01` 仅匹配英文菜单，实际系统菜单为“退出 OpenBot”，因此窗口已出现仍报 readiness 超时。修正为精确英文/中文正常退出白名单，不匹配“退出并保留窗口”；旧失败保留。其 driver 结束后 PID 在人工清理前已经消失，退出原因和 code 未观察到，不声称正常退出；持久历史和加密连接摘要未变，见该目录 `post-failure-observation.json`。随后独立新目录的两次普通生命周期通过。

最终机器可读清单见 `docs/external-agui-verification.json`；临时运行登记已按本任务精确路径注销，GUI reservation 按 owner/nonce 释放，见 `runtime-cleanup.json`、`gui-release.json`。正式 App、用户 home 和生产服务未由本任务替换；真实外部模型账户及真实钥匙串授权提示仍未验收。自托管 OpenBot 不代表连接的远端 Agent 或其模型也在本机，发送内容仍会按上述范围到达配置的服务。

协议依据：[运行生命周期](https://docs.ag-ui.com/spec/1.0/events/lifecycle)、[运行输入](https://docs.ag-ui.com/spec/1.0/basic/run-input)、[HTTP/SSE](https://docs.ag-ui.com/spec/1.0/basic/transports/http-sse)。

## 真实模型与正式更新（后续轮次）

用户已明确授权真实模型端到端、合入最新主线与正式更新。首阶段 `research/external-agui-live-20261025/host-01/parent-verification.json` 已通过：生产 Store/ExecutorService/TaskBoard → 官方 HttpAgent → 真实 StateGraph/MemorySaver → 既有 DeepSeek `deepseek-flash`，4 次调用、0 重试、727 provider-reported tokens。Alpha 两轮随机词续聊、Beta 新会话和独立任务隔离均通过，成功回执与宿主确认历史一致，私人 persona/memory/旧执行器历史未投影出站；证据文本未发现 API key。

这轮是实际模型后端验收，连接凭据使用隔离内存夹具，不替代正式 App/keychain 验收。模型响应 ID/raw finish_reason 未由既有 helper 暴露，如实记录为空。GUI/安装窗口仍由云共享桌面任务持有；须等其完成后重新核对最新主线和正式数据，再合流、构建并完成实际包与正式更新。机器可读状态见 `external-agui-live-verification.json`，不把本阶段通过记为已经安装。

### 与共享云桌面的组合约束

AG-UI 连接由本机 OpenBot 宿主发起，不继承默认云主机。AG-UI Bot 的云位置选项不可用；已有 Node Bot 须先结束或核查节点工作，在设置中显式切回本机，再更换为 AG-UI。切回本机走宿主任务、忙碌和屏幕检查，保留原云主机 pin、历史和 unknown 记录，后者仍需原人工核查流程。普通 renderer 保存或配置导入不能伪造位置字段，同 ID 云连接覆盖和远端委派会在执行前拒绝 AG-UI。

组合源基于云桌面提交 `81b9730`，最终相关后端 108/108 回归通过，详见后续证据目录 `combined-backend-final.json`。这是组合源码证据，实际签名包实模、正式更新和资料保留仍须独立通过。


## 2026-10-25 正式交付

已合流最新共享云桌面主线，保留现有执行器与云主机行为。组合运行提交 c9232f9，最新交付记录合流 5468d3f；本节为后续文档提交，不改变已验收产品字节。正式 App 为 1.0.3，source `e30c5fd220b27cfdf50b76c99c80aa1b6d40dfc22658a6d358a30d89343411df`，ASAR `3d8d4456e7d4b5625b0cdd005930d78383ba8515a5cfd01a1000529cf554e557`。

真实 DeepSeek flash 共 8 次调用：宿主链路 4 次，实际签名 App + 原生钥匙串 4 次。两轮续聊、跨 Bot 和任务隔离、零模型重开、加密连接保持均通过。用户亲自允许系统钥匙串。native-02 原始结果因把正常任务 journal 追加算作私人 memory 改动而 false；原报告保留，生产源码/ASAR及持久回执的独立核对通过，不称原始单次报告全绿。

正式原生设置入口、原 Bot/聊天选择、应用菜单正常退出及完整退出归档通过；再次普通启动为 parent1、无调试参数。两条原有 SSH 连接分别只做一次认证 GET，传输、认证、可用状态与原主机 pin 均通过；没有启动云浏览器、取得执行控制或修改云服务。正式 AG-UI 连接列表保持空，由用户配置自己的服务。

原 12 个 Bot、35 条消息、全部原 Bot 字段和选择保持，三份现存数据库 schema/typed rows 一致。凭据、默认/逐 Bot 云 pin、旧连接和其他配置保持。启动产生的两个本地隧道端口、savedAt、硬件 lastSeenAt、退出标记与对应 .bak 已逐项核对；Electron 缓存、DIPS、LevelDB/session日志变化单列，未声称全 home 字节或全部浏览器存储逻辑相同。

原 App 两份回滚副本及双 home 备份保留在 `~/Library/Application Support/OpenBot Backups/20261025022142313-agui-1.0.3/`。安装时完整备份通过，随后该目录下历史恢复副本缺失，原因未确定；原 43 份归档的 6092 文件/7021217857 字节仍与旧 manifest 完全一致。已另建 `openbot.unified-recovery-after-verified-quit` 完整当前快照，11681项/6288文件/7207670626字节逐模式/类型/链接/哈希通过。旧604字节退出状态元数据未找回，不称原恢复副本逐字复原；旧 marker 与新 pending 不可盲目混搭回滚。原严格失败、首次磁盘不足安装失败及旧退出观察器失败均保留。

验收证据位于父工作区 `research/external-agui-live-20261025/formal-install/`，包含资料裁决、实际包、原生操作、重开和主机只读检查。本版只提供外部 AG-UI 文字执行，不包含通用远端工具授权；远端模型仍可能使用云服务。交付为 arm64/ad-hoc App，未公证、无新 DMG。
