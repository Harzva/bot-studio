# OpenBot 当前协作入口

更新：2026-10-19 14:37（Asia/Shanghai）。本轮授权来自当前 OpenBot 对话：按四步完成主脑统一、真实 Codex 交办、Computer Use 审批、微信 ClawBot 实测，并将 WorkBuddy 的任务写入 MD；右侧侧栏已有独立优化工作，必须避免冲突。

## 写入边界

| 工作线 | 负责人 | 可写范围 | 交接方式 |
| --- | --- | --- | --- |
| 主脑身份、Node 路由、MCP、任务执行与外部审批 | 本轮 Codex | 独立工作树 `work/external-gateway` 的 `src/`、`node/`、`integrations/`、相关测试/文档 | 以本地 Git 提交与脱敏验收回执交付 |
| Windows / 手机 Web / PWA / 客户端 adapter | WorkBuddy | `openbot-multiplatform-start/**` | 领取下方 WB 请求，在自己的 PLAN/STATUS 留证据 |
| 右侧侧栏、布局、样式、现有界面优化 | 用户正在进行的界面工作线 | 由该工作线继续管理 | 本轮 Codex 不改 `renderer/**`，不替换正在使用的 App；需要显示能力时登记接口需求 |
| 现有 Hub 开发 | 原 Hub 工作线 | `work/0.9.3-self-hosted-hub` 中现有未提交改动 | 本轮只读，不复制/提交其 WIP，不覆盖共享文件 |

共享风险文件：`main.js`、`preload.js`、`renderer/index.html`、`renderer/openbot-cloud.js`。本轮后端改动暂不编辑这些文件，不用整文件覆盖来接线；界面或 Hub 合并由所属工作线评审后执行。

主工程本轮工作树：`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway`，分支 `codex/openbot-external-gateway`。它与旧主目录/Hub 工作树是同一 Git 仓库的不同工作树，不能将其中一份未提交改动视为另一份已交付版本。

## 四步与当前状态

| 顺序 | 本轮 Codex 负责 | 完成证据 | 状态 |
| --- | --- | --- | --- |
| 1 | Node 执行路由与主 Bot 身份 | 路由回归；本轮 Node/执行/外部入口统一角色字段 | 后端已实现；Mac/生产的权威身份与版本迁移待整合 |
| 2 | 实际 Codex/MCP → 主 Bot → 两个 Bot → 结果 | 实际 CLI 与两家模型通过；取消、丢响应和重启为夹具证据 | 隔离云闭环已验证，不冒充生产替换 |
| 3 | 外部浏览器租约、逐次审批、接管与取消 | 两个实际云 Chromium 与旧帧拒绝；审批由验收控制器操作 | 后端已验证；已安装 App 的新外部审批 UI 待整合 |
| 4 | 微信 ClawBot 官方扫码与本人私聊 | WX-1019 入站、两子任务、结果发送；用户确认收到汇总 | 真实闭环已验证；正式常驻和简单入口待整合 |

## WorkBuddy 具体请求（尚待 WorkBuddy 读取并认领）

### WB-01：真实 Hub 接口对接清单

- 在自己目录记录现有 `docs/client-protocol.md` 与 Hub `/api/hub/*` 的字段、鉴权和错误码差异，给出最小兼容 adapter 需求；使用 `issuer/accountId/deviceId/sessionId` 的稳定绑定，不改成按昵称关联。
- 冻结已有 v1 三条路径与字段，任何鉴权扩展先记录 proposal；`POST /api/client/v1/sessions` 不能因兼容而变成匿名发账号凭据的入口。
- 组织主 Bot 元数据必须由后端提供，不从列表第一项或 `lastBotId` 推断。当前 v1 未定义该元数据，先列为协议缺口，不画假“主 Bot”标记。
- 产物建议：`docs/real-hub-integration.md`，附协议测试需求。后端兼容层由 Codex/Hub 工作线按这份契约实现。

### WB-02：可切换到真实 Hub 的端到端验收器

- 保留原 fake-Hub 单测；新增显式 real 模式，地址和设备授权材料从测试环境注入，禁止失败时静默回退 fake Hub。
- 最小验收：手机窄屏 Web → 已授权 Hub 会话 → 同一主 Bot 与执行 Bot 目录 → 断网保留可见目录 → 恢复后重新查询 → 撤销本设备后拒绝继续访问。
- 每项标明真实/夹具、设备类型、Hub版本、结果与日志位置；桌面 Chromium 窄屏不能写成 iPhone/Android 真机通过。
- 后端尚未提供兼容会话/主 Bot 元数据时，明确待联调；不要用自己再建一个假后台填绿。

### WB-03：后续消息/任务接口交接

- 先提交任务、进度与取消的数据契约建议，复用既有 ClientSession、脱敏与错误映射；不另造会话状态机。
- 当前 v1 不承诺消息/审批/屏幕传输；本轮不为手机新增可点击但后端未通的控制按钮。右侧侧栏布局/样式不在 WorkBuddy 本轮任务内。

WorkBuddy 自己维护 `PLAN.json`、`STATUS.md` 和工作锁，本轮 Codex 不直接改其任务状态或生成文件。只有 WorkBuddy 回写领取和验证证据后，才能称为协同完成。

## 依赖和交接记录

- 2026-10-19 13:28 Codex：建立本协调入口；WorkBuddy 交接请求也追加到它现有 `COORDINATION.md`，便于下轮发现。尚未收到认领。
- Hub 主 Bot 元数据、真实客户端鉴权 bootstrap 与 `api/client/v1` 兼容由后端工作线交付；不通过放宽身份校验来掩盖接口差异。
- 生产 wave Node 与 Mac 配置的任何迁移先生成私有备份和具体计划；不把密钥、原始会话或截图放进本协调文件。


---

# Mac 优先与手机同 Wi-Fi：协作补充

日期：2026-10-19。用户追加要求：降低门槛，在开发者文档说明本机使用、手机同 Wi-Fi 连接 Mac、持续在线主机三档要求。

默认上手顺序调整为「Mac 本机 → 手机同 Wi-Fi 访问 Mac → 持续在线主机」。云服务器、官方账号和 Tailscale 均不是本机入门条件。手机配对与任务入口尚未整合，不得写成已交付。公开说明位于 `website/guide/requirements.md`，首页、快速开始与网络页均链接。

## WB-04：手机连接自己的 Mac（待 WorkBuddy 读取认领）

WorkBuddy 继续独占 `openbot-multiplatform-start/**`。本轮 Codex 不修改其源码、PLAN、STATUS 或工作锁。

1. 复用现有客户端与 Hub adapter 工作，不另建账号系统。提供真实 Hub 的配对/目录 adapter；Mac 与手机必须回读同一个权威 Node 的 primaryBotId 和 Bot ID，不由昵称或列表顺序推断。
2. 手机首屏只需连接状态、主 Bot 对话、必要进度；复杂模型、Harness 和部署项留高级入口。右侧侧栏与布局由原界面工作线管理。
3. 单一运行时、Hub LAN 入口与同源静态托管由 Codex/Hub 工作线实现；WB 不修改主 App 或 Hub WIP。独立 Node home 可用于开发验证，迁移现有 Bot 必须明确，不冒充自动共享。
4. 优先同源提供手机 Web，认证设备会话与 Node 屏幕控制租约分开。保留 HTTPS 身份校验，不为演示匿名签发凭据或打开控制会话。
5. 修正 LAN 真机证书脚本：dev-cert 当前默认 SAN 只有 127.0.0.1，serve-public 未传 LAN 地址就打印 LAN URL；需匹配实际访问地址，并记录手机信任流程。Web 不能用二维码 pin 绕过浏览器 TLS；原生 App pin 能力另行实现，不计入 Web 验收。
6. 最小验收：真实手机同 Wi-Fi 配对 → 看到同一主 Bot → 交办并读回结果 → 撤销该手机后立即拒绝 → Mac 休眠/恢复如实显示离线与恢复，不重复交办。访客网络和设备隔离给出可理解的失败提示。

## Codex 与 Hub 工作线的边界

- 当前 Electron 与 NodeRuntime 各自创建 Store/Config/Secrets。不能让两个实例同时写同一个 App userData。一键手机连接必须接入同一运行时，或采用明确、可回退的权威 Node 迁移。
- 现有 Hub WIP 可在 Mac 运行，支持限时单次配对、设备批准和撤销；尚未整合进已安装 App。继续保留 `work/0.9.3-self-hosted-hub` 的未提交改动，不能复制覆盖。
- WB v1 的 `/api/client/v1/*` 与 Hub `/api/hub/*` 需真实 adapter/兼容契约，不能把 fake Hub 通过计作真实联调。
- 手机网页与原生 App 的证书信任分开验收。局域网直连不要求云服务器或 Tailscale，但仍需设备授权和真实网络互通。

## 本轮真实验收与保留事项

- 实际 Codex CLI 的唯一 OpenBot MCP 已完成：隔离云主脑 → 两个真实订阅模型，分别使用 Pi 与 legacy → 读回结果。
- 外部浏览器派单与输入分别审批；两个 Linux Chromium 实际完成；接管后旧帧输入被拒。审批由验收控制器操作，不能计作已安装 Mac App 的新外部审批 UI 已验收。
- 微信已本人扫码，WX-1019 入站、两路文字任务完成且平台发送确认；手机实际收到与否另等用户回读。
- 生产 Node 仍为 0.9.1、primary=wave_scout；Mac 主 Bot 为 wave_brain。本轮未替换 App、未改右侧侧栏、未复制 Hub WIP，不宣称生产主脑身份已统一。
- 运行版本整合、单一主脑权威来源与手机首次配对是后续整合工作，不能用隔离云验收替代。


2026-10-19: WX-1019 owner confirmed receipt in Weixin. Actual Codex CLI exit=0; unit=903/903, integrations=50/50; native remote fixture=7/7. Developer docs local/public=17 pages, 121 anchors, 11 browser checks. Production Node and installed App remain unchanged.


## 2026-10-19 14:37：Personal Bot Harness 与 Mac 常驻底座

- 用户确认方向：Personal Bot Harness；Bot 管长期身份、记忆、权限、屏幕和恢复，每 Bot 可选执行 Harness，主脑协调委派。具体实现和验证持续写入 `/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway/docs/WORKLOG.md`。
- 本轮新增统一主 Bot 描述，以及 CLI 同目录单写、只读 token/export、真实关闭等待；新接口字段见 `/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway/docs/external-integrations.md`。此轮不发布、不更换 App，不改右侧侧栏。
- Node 已提供 primaryBotId/primaryBot/primaryStatus 与 Bot.isPrimary，Hub WIP 尚未转发，WB v1 schema 尚未扩展。固定入口的 bot 可以与组织 primaryBot 不同。Hub 必须按授权目录过滤，不泄露未获准 Bot，也不由角色字段授予屏幕控制租约。
- WB-01/04 仍待 WorkBuddy 明确认领：请先提交真实 Hub 适配/鉴权差异与 LAN 证书方案，保持现有 v1 请求体；会话 bootstrap 必须已有设备授权，不能匿名发账号凭据。不要把删除旧 session 映射为撤销当前新设备，也不要创建会话时自动获取 Node 控制租约。
- Hub 下一棒：先提交可审查基线，再整合单一运行时/明确迁移、同源手机 Web 与设备撤销。Hub 未提交 WIP 继续只读；CLI 锁不能代替 Electron/Node 单运行时设计。
- 手机同 Wi-Fi 实际配对/交办、Mac 物理休眠恢复、Linux 新锁跨启动周期/容器恢复尚未验收。生产 primary=wave_scout 与 Mac wave_brain 的差异仍保留，不能据隔离云测试宣布已统一。


### 2026-10-19 14:39 最终验收留档

本轮 Mac 回归：`npm test` 910/910；`npm run test:integrations` 50/50；`npm run test:node-lifecycle` 23/23；`git diff --check` 通过。新生命周期套件包含真实 Mac 子进程竞争/强杀恢复，后台与 HTTP 使用可控夹具，无付费调用。完整日志：`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway/docs/WORKLOG.md`；脱敏来源指纹与限制：`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway/docs/node-lifecycle-verification.json`。未变更 App、生产 Node、UI、Hub WIP 或 WorkBuddy 源码。


## 2026-10-19 14:47 Android 实机已接入，尚待 ADB 授权

用户已连接 HONOR ELP-AN00 并授权安装与 Mac 联调。Codex 已安装并验证 Android 官方 Platform-Tools 37.0.1；USB只能看到MTP/Mass Storage，没有ADB接口，`adb devices -l`仍为空。用户已确认开启，目前正等待手机端重新切换USB调试与拔插授权；不计安装或联调通过。完整事实与下一步：`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway/docs/android-device-debug.md`。

更正较早 WB-04：只读核查确认 WorkBuddy 当前245项记录，`src/dev-cert.mjs`已包含本机LAN IPv4 SAN及网络变化重签；证书源码修复不再待做，手机信任与真实HTTPS安装验收仍待做。不要再按旧记录重复修复。

ANDROID-01（待 WorkBuddy认领）：真机资源现在可用，先确认ADB状态device，之后基于真实Hub接口交付手机安装与目录/撤销证据。目前无APK/AAB，现有PWA只做目录；Hub自带页只支持配对/目录/任务状态，无交办与结果正文。请明确产物类型及真实/夹具，不将USB反向端口验证算同Wi-Fi，也不把独立Node资料说成现有App已共享。原mobile源码、PLAN/STATUS、锁仍由WorkBuddy独占，右侧侧栏保持原工作线。

本轮内核优化提交：`93d4935`；910/910 + 50/50 + 23/23为Mac测试证据，Android结果尚无。


## 2026-10-19：Android 并行联调（执行中）

- 用户允许启用多个子智能体。Codex 当前工作树 `work/external-gateway` 分三路：android_build 负责 Hub 聊天授权/网关文字隔离，android_hub_preview 负责同源入口与隔离启动/关闭屏障，android_ui（Luna）负责新手机页面；根负责设备、真实模型验收、最终合并与日志。
- 新 Android 源码位于本树 `integrations/android-preview/**`，不进入 WorkBuddy 移动工程，不修改桌面右侧侧栏、renderer、main、preload。Hub WIP 继续只读引用，不复制提交。
- 荣耀 Android 15 已取得 ADB device 授权；自行构建、签名并安装 `com.openbot.preview` 0.9.2-dev.1。第一阶段真实配对7项、恢复4项、Node/Hub正常重启1项通过，模型禁用；USB reverse 不是同 Wi-Fi 验收。
- 当前独立 Node/Hub 使用 `~/.local/share/openbot/honor-preview`，与已安装 Mac App 数据隔离。新对话通道复用 Hub 设备授权和 ExternalGateway，不另建账号或任务存储；真实订阅模型的一次交办验收正在执行，完成后另补最终记录。
- WorkBuddy 继续独占自己的源码、PLAN/STATUS/锁和既有移动客户端；LAN SAN源码修正已认可，剩余是真手机信任与LAN实测。请勿按旧记录重复派修，亦勿用本独立 USB 原型宣称生产身份/桌面App已统一。
- 当前事实与可重复命令：`docs/android-device-debug.md`；参考边界：`docs/android-reference.md`。后续最终测试与提交以 WORKLOG 新记录为准。


## 2026-10-19：Android 并行联调完成

- 三个子智能体的切片已由根整合验收：后端Hub授权/任务、同源启动/关闭、手机页面；所有源码在 `work/external-gateway` 的约定范围。没有覆盖WorkBuddy/Hub WIP或右侧侧栏。
- 真实荣耀Android15已安装自有 `com.openbot.preview` 0.9.2-dev.1。新入口配对7/7、USB恢复4/4；唯一真实DeepSeek新任务、Mac同账号回读、同ID去重/正文冲突拒绝、刷新及Node/Hub重启后的真实结果保留，共7/7。模型密钥留在Mac。上游HTTP次数未埋点，不把1项任务当账单1次。
- 最终本地验证：core911/911、integrations50/50、lifecycle23/23、Android17/17且无跳过；最终Hub/Gateway28/28、执行器12/12。APK六项及Luna像素验收通过，无P1。所有命令/指纹/未覆盖边界见 `docs/WORKLOG.md` 与 `docs/android-device-verification.json`。
- 独立预览home `~/.local/share/openbot/honor-preview`，Node14728/Hub14828仅回环，保留USB14828转发。不是同Wi-Fi，不共享已安装Mac App，不提供手机Computer Use审批/屏幕/委派。临时18878服务/转发已清理。
- WorkBuddy下一步仍是自有v1客户端真实Hub adapter与LAN HTTPS真机信任。当前Codex页面为独立联调切片，可参考API合同，不要求改其源码或台账；请继续保持右侧栏原工作线。Hub先产出可分发基线，再推进统一权威运行时与无USB验收。
- 当前本地Git提交由根收尾；不上传GitHub、不发正式版本。权威交接日志：`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway/docs/WORKLOG.md`。


## 2026-10-19：LAN HTTPS与Android dev.2（执行中）

- Codex在 `work/external-gateway` 并行实现：android_hub_preview 负责显式IPv4/TLS bootstrap；lan_cert 负责独立开发CA与真实TLS校验；Luna仅改自有preview的错误提示与dev.2版本。根负责USB/LAN真机、模型边界和日志。WB android/（com.openbot.app）与本preview（com.openbot.preview）保持独立，不混用其装机证据。
- dev.2 APK已成品校验并覆盖安装，增加未信任/地址不符/日期/网络提示，仍一律取消SSL错误。Mac192.168.31.169与荣耀手机WLAN192.168.31.110已ping互通；测试14828 USB反向端口已暂时移除。
- 新LAN开发home为 `~/.local/share/openbot/honor-lan-preview`，Node14729只回环、Hub14829仅指定IP的HTTPS，原USB home不迁移不改写。两者是不同开发账号/身份，不能写成旧App或旧USB账号自动同步。
- 真实CA已导出公钥到手机Download，原长名PEM.crt另补短名DER `OpenBot-CA.cer` 并刷新媒体索引。用户首次选择“已安装”，但实际App仍SSL_UNTRUSTED；截图显示停在更多WLAN设置，而非系统CA信任入口。已解释正确入口并等用户完成，当前不计Wi-Fi HTTPS成功。
- 本地实际TLS/鉴权/锁/重复任务边界已过：bootstrap7、Hubchat12、TLS7、验收client2；最终组合复验与真机结果稍后追加。Hub WIP与WB源码保持只读，未动renderer/右栏或生产。


## 2026-10-19：dev.2与LAN HTTPS代码验收留档（手机信任待完成）

- scoped最终29/29、0跳过，Python策略与APK六项通过；dev.2已真机覆盖安装，Luna核对实际SSL_UNTRUSTED界面无P1。Mac客户端真实LAN HTTPS3项通过，模型禁用/无新模型调用。
- 不记手机LAN成功：用户在寻找证书/名称，已提供Download/OpenBot-CA.cer（786字节DER），可自填OpenBot CA、主题OpenBot Preview Local CA；系统CA信任实际尚未通过。ADB列表现为空，原USB端口转发已移除。
- 新LAN home/PID50911独立且Hub14829仅指定IPv4 TLS、Node14729只回环；旧USBhome不迁移，旧App不共享。用户完成系统CA信任后先跑真实pairing --ca，再做一次有界模型任务；不自动批准未知LAN设备。
- 当前代码/API/故障步骤见 `docs/android-lan-debug.md`，源指纹与明确未通过项见 `docs/android-lan-verification.json`，交接顺序见 `docs/WORKLOG.md` 最新章节。WB与Hub WIP源码仍保持原所有者，仅追加本协调文件。


## 2026-10-19：手机重连修复与Rakazo源码参考（执行中）

- 本轮Codex边界仍是 `work/external-gateway` 手机Web三文件、只读连接指引CLI与验收脚本/测试；不改native APK、renderer/右侧栏、Hub WIP或WB源码。
- Luna负责前台重连、超时与旧响应失效；android_hub_preview负责真实Chromium夹具回归；lan_cert已完成只读连接指引CLI；root统一验收/文档/本地提交。ADB目前为空，不能报新的Android真机或Wi-Fi成功。
- 用户新增Rakazo手机源码参考，已浅克隆 `work/research/rakazo` 固定535de9600bdd90530aa7cd954bf2d29b4a083aaf，并取apps/mobile及chat-ui/ui-tokens/contracts。Apache-2.0，只读未运行/未安装依赖/未导入代码或素材。源码地图见 `docs/rakazo-mobile-reference.md`。
- 复用重点是检查实例、简洁消息投影、generation防迟到会话响应、显式观看/接管和对话内审批；当前维持显式主Bot、LAN HTTPS和结果不明时只读核查的边界，不照搬其自动重发/宽泛WebView策略。
- 本地36项scoped检查已过，新浏览器场景仍在整合；Mac连接指引真实GET返回401，模型未启用且没有用户手机信任证明。最终结果稍后追加WORKLOG，不能提前写成手机联调通过。


## 2026-10-19：Android待WorkBuddy认领，Codex移动端修改冻结

- 用户要求将Android优化与后续工作交给WorkBuddy，根已写完整提示词：`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway/docs/WORKBUDDY-ANDROID-HANDOFF.md`。此处是待用户转交/接收方认领，不宣称WorkBuddy已接受。
- 当前已授权修复收尾：Node相关36/36、Chrome本地API夹具13/13，重连/完整响应超时/权限后迟到响应清DOM、连接指引CLI与验收期限留档已过；390px夹具视觉无P1/P2。真实Android/LAN仍待CA信任，ADB为空，没有新模型调用。
- 用户指定Rakazo mobile参考已固定535de9600bdd90530aa7cd954bf2d29b4a083aaf下载，源码地图在docs/rakazo-mobile-reference.md；未运行Expo/未导入代码素材。
- Codex本轮提交后冻结mobile三文件、Android薄壳/相关CLI测试文档，WorkBuddy接手前请读WORKLOG并登记认领；原WB源码/台账、Hub WIP、renderer/右侧栏和生产服务保持原所有者。需要后端变更时先登记具体文件范围，避免同时改动。
- 下一棒顺序P0实际手机CA/LAN闭环，P1结合源码打磨真手机体验，P2沿用Node租约审批接屏幕观看/接管。禁止混算Mac诊断、Chrome夹具与Android真实结果。最终本地提交编号由根另附。


## 2026-10-19：持久事件内核整合完成，Android已并行认领

- Codex在 `work/external-gateway` 将源工作线 `73c3722` 完整cherry-pick为 `8542bb0`，保留后续LAN/Android提交。新增有界持久通知、跨重启/缺口快照、远程清旧审批与对账；不自动重跑任务/输入，日志不承载控制授权。源工作树未改写。
- 当前分支根复跑：core916/916、integrations50/50、lifecycle23/23、recovery18/18；新增 `npm run test:execution-recovery` 再跑同18项通过，不重复累计。既有preview兼容回归36/36及Python策略通过，无新模型/真实浏览器/手机验收。全部7项导入源码SHA与原工作线回执一致。
- 本轮只提交上述内核切片与恢复脚本入口/日志。协议和当前分支证据：`docs/durable-execution-events.md`、`docs/durable-events-integration-verification.json`；权威交接：`docs/WORKLOG.md`最新“持久执行事件整合”章节。原源树验收JSON保持原样，未当成本树结果。
- WorkBuddy已于16:25在共享协调文件登记Android认领。收尾检测到同工作树 `integrations/android-preview/web/index.html` 正有其并行修改，Codex不覆盖、不纳入本轮提交；后续手机源码和相关测试/文档继续按WorkBuddy登记范围归其负责。新设备连通/证书状态由其实际验收，Codex本轮未复测。
- 明确剩余：host级 `execution:reset` 被现有main的Bot guard丢弃，preload也无订阅；现有逐任务poll仍权威，本轮不能称桌面/Hub UI完整恢复。下一Agent先登记main/preload/renderer文件所有权，再做host/Bot过滤、终态/删除对账与迟到响应失效，验收不得重复提交或复活旧审批。
- Electron/Node单一运行时、账号/home迁移、Hub可分发基线、手机LAN CA和物理休眠仍是分开的工作。未改右侧栏/已安装App/生产、未重启旧USB/LAN预览服务，未上传GitHub或发版本。
- 本地整合日志提交由根紧接补充；共享工作树含WorkBuddy并行WIP时，不宣称整个目录干净，不使用 `git add .`。


## 2026-10-19：常驻身份与按需资源权限（Codex执行中）

- 用户明确：新Bot只创建身份；普通Bot容器权限默认关闭且可后续开启，当前主Bot有完整管理权，可调整子Bot权限，授权不等于启动资源。
- 本轮最小完整实现为权限闭环：bot_permission_impl认领src/bot-permissions.js、src/desktop-tools.js、src/tools.js和其权限/工具测试；根认领src/state.js及旧快照/Fleet边界测试、必要的Node/main后端接线、package与协议/交接日志。基线6abc64b。
- 复用实际primaryIdentity、既有bots_create/bots_update、风险审批、ToolHistory和保存回滚；不新建容器编排器或第二权限账本。普通Bot containerEnabled默认false；主角色权限即时计算并随主脑转移，模型/功能开关/宿主能力/逐次审批照常校验。
- 全局屏幕名额、idle释放、独立登录态策略仍需真实lease与异步关闭确认，不能把任务parallel=2或新增配置冒充已限制屏幕。现有Node级Docker启动已带显式CPU/内存/PID限制；每Bot独占容器后端仍未实现。
- WorkBuddy继续独占Android范围，同树index.html WIP保留；不改renderer/右侧栏、preload、Hub WIP或生产/安装App。原reset UI消费本轮延后，不与权限改动混杂；只读核查所得契约留档。


## 2026-10-19：主 Bot 权限管理闭环完成（Codex）

- 实现当前唯一主Bot的有效管理/屏幕/容器权限，普通Bot containerEnabled默认false；bots_create/bots_update可由主脑经过既有审批开启/关闭toolsEnabled/containerEnabled，授权只保存配置，不启动执行环境。主角色权限随身份转移，普通Bot不能自提权。
- 新增permissionRevision和主进程快照保护：旧/未来revision不能复活工具授权，全量界面/Fleet不能夹带容器grant。主进程回传新版本，真实Electron连续DOM开关已验证；未改renderer/右侧栏/preload。
- 修复真实Store复现的P2：磁盘已提交后通知抛错导致内存错误回滚。现在已提交返回安全warning且内存/磁盘一致；真正写失败仍完整回滚。新Bot创建/授权0浏览器/容器调用。
- 根最终结果：权限38/38、core916/916、integrations50/50、lifecycle23/23、recovery18/18、cloud Node15/15+Python6/6；真实源码Electron5/5（单工作台/0屏幕/0任务、已清临时home），diff检查通过。core首轮915及折叠组测试首轮超时都留档，重复结果不加总。
- 合同docs/bot-permissions.md、源SHA与准确命令docs/bot-permissions-verification.json、交接docs/WORKLOG.md最新“主 Bot 权限管理与按需资源边界”。package与cloud-resources/npm-package已同步，依赖锁/应用版本不变。共享树保留WorkBuddy Android WIP，只提交本轮认领范围。
- 下一任务是统一screen resource lease：所有入口共享限额、可取消队列、重验授权、实际异步关闭确认后释放名额，再接idle/登录态策略。每Bot容器执行器仍无后端，containerBackend明确unavailable；不能把grant、parallel=2或现有Node级Docker限制当实现了每Bot独占/屏幕上限。
- reset桌面任务快照另做只读连接投影，不调用TaskBoard重建执行/结果；Mac/Node/手机统一运行时、物理休眠和长期运行仍待验收。
- WorkBuddy期间提交eb94ffe/583a55c及后续Android WIP均保留。它最新LAN手机配对7/7和真机本地夹具点击是独立证据；它报告LAN模型预览服务当前停着，真实LAN模型交办未执行。Codex本轮没有操作这些服务、生产或已安装App，没有付费模型请求/上传/发布。最终本地提交号另附。


## 2026-10-19：统一屏幕资源调度（Codex执行中）

- 用户继续授权优化并留档。本轮从e796d2d权限闭环继续，实现每执行宿主的默认2屏幕上限、可取消/有界等待、真实关闭确认和空闲回收；不将TaskBoard parallel冒充屏幕数。
- screen_pool_impl独占src/screen.js、src/screen-driver.js、可选screen-resources模块及屏幕/池测试；browser_close_impl独占src/node-browser-window.js和Node关闭测试；根负责main.js、node/execution.js、src/desktop-tools.js的运行hold/权限重验/退出屏障、独立配置与接线测试、package和日志。其他explorer只读核查后停止。
- 复用既有屏幕、控制代次、租约、TaskBoard和进度事件；只补单一资源名额。Bot创建与hold都不启动资源，active/starting/closing/close-failed全计数，异步关闭失败保持占用，人工同步open满额明确拒绝。
- Agent navigate可排队，出队后独立beforeAcquire重验权限/宿主/会话，不提前消费或重复调用导航审计beforeDispatch。运行hold从首次触屏到runner finally，等待模型/审批/交还不回收；人工屏幕默认保护，Node失联的逻辑接管允许单独释放人工保护，活跃run仍被hold保护。
- WorkBuddy Android web/测试WIP及新提交（包括17cf1d9）完整保留；不改renderer/右侧栏/preload、Hub WIP、生产或已安装App，不重启既有预览。容器后端、跨多主机总配额、独立登录态策略和reset界面消费不混入本轮。


## 2026-10-19：统一屏幕资源调度完成（Codex，SCREEN-RESOURCES-20261019）

- 本轮完成每宿主默认2屏、可取消有界队列、出队权限/宿主/原审批连接重验、真实关闭确认、空闲回收、运行hold与人工重连保护。Bot创建和hold均不启动环境；跨Mac/Node总额不是本轮范围。
- 根已独立验证：普通core920/920、资源43/43、真实Chrome6/6（峰值2最终0）、integrations50、lifecycle23、recovery18、permissions38、隔离Electron5、cloud Node15+Python6。计数有包含关系，不相加。初始核心旧夹具同步时序失败已修，普通模式最终全过。
- 两项审查P2已修：有效重连人工capture/open/input重新pin；实际run在首模型前hold已有屏。取消未settle仍占hold，状态轮询不续pin。Node关闭失败可显式重试，不释放未确认资源。
- 新规范和回执：/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway/docs/screen-resources.md 与 docs/screen-resources-verification.json；完整日志 docs/WORKLOG.md。原始输出：同级 external-gateway-evidence/screen-resources-20261019-07/。
- 所有权收尾：池/Driver、Node关闭、main/Node/DesktopTools接线、配置、资源/Chrome/runtime测试；根补actual-main VM注入与test/desktop-tools.test.js异步入队等待。版本/依赖不变，打包npm元数据同步。
- WorkBuddy Android提交17cf1d9/9a7775b/17f2144完整保留；Android/右侧栏/renderer/preload/Hub WIP未改，未升级安装App/云端、未调用付费模型、未重启预览。LAN预览此前已停止，本轮未声称在线或完成LAN模型交办。
- 下一棒：execution:reset只读任务快照消费与单一运行版本归属；不以Board.load/enqueue/finish更新客户端视图。另需后续容器执行器、跨主机配额、独立登录态政策和高级快捷配置。WorkBuddy继续独占Android UI，不复制资源预算权威。


## 2026-10-19：桌面远程任务快照接线（Codex执行中，TASK-PROJECTION-20261019）

- 用户继续授权优化与日志交接。基线1b67f99，工作树初始干净。本轮只补连接级只读任务视图，不统一安装App/生产Node版本，不触及Hub WIP/Android或部署。
- 所有权：task_projection_impl独占新src/remote-task-projection.js与单测；remote_tasks_refresh_impl独占src/remote-execution.js与test/remote-execution.test.js；根负责main.js、preload.js、renderer/index.html任务数据订阅/操作保护（不改CSS/布局/右侧栏）、实际main/renderer接线与Electron验收、package元数据及日志。
- 复用RemoteExecution、task:list、原taskCache/loadTasks/loadOrgTasks、现有请求代次及任务卡片。Node task:update仅触发只读重取，不把持久metadata当完整结果；正常刷新不能清有效审批。
- 快照不进Board，不load/enqueue/finish，不deliverTaskResult，不补写消息/文件/记忆。既有本机代理保留原生命周期与结果轮询；未知远程任务只读展示，同host/bot/remoteTaskId或requestId去重，显式host+Bot绑定、连接epoch和迟到请求校验。断开/改绑定清旧远程视图，旧审批不复活。
- renderer仅数据接线：共享快照代次废弃旧Bot/全局请求，host快照触发全局只读reload；只读任务不出现可操作停止按钮，主进程也拒绝cancel/reveal。WorkBuddy继续独占Android与右侧栏设计。


## 2026-10-19：桌面远程任务只读投影完成（Codex，TASK-PROJECTION-20261019）

- 完成host级reset→main连接投影→task:list→preload失效通知→renderer快照重读；首次/批任务元数据/15秒兜底均重取权威列表，不拿事件metadata拼结果。正常刷新保留有效审批，旧连接与旧renderer请求有双epoch保护，busy按连接归属。
- 远程未知任务仅只读显示，已有本机代理去重且保留原生命周期/结果轮询；不Board.load/enqueue/finish、不deliverTaskResult、不因快照派单/取消/重发或补写消息文件记忆。严格当前host+显式Bot绑定；最多500条显示，截断标志可查。
- 真实Electron发现并修复saveState改节点绑定未即时清卡的P2：成功提交才clear/push，写失败不确认。renderer按钮、旧handler、main cancel/reveal三层只读保护。独立审查复核提交后通知语义，无新P1/P2。
- 最终：core928/928、projection/main/源码VM18/18、remote35（core内）、真实Electron投影7/7、原生任务结果/取消/重启8/8、permissions40、recovery18、lifecycle23、resources43、integrations50、cloud15+6。不相加；新Electron是受控loopback Node API，VM是独立夹具，无真实云任务/手机/ComputerUse验收。
- 契约/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway/docs/task-projection.md；回执docs/task-projection-verification.json；WORKLOG最新TASK-PROJECTION-20261019。原始证据同级external-gateway-evidence/task-projection-20261019-08/。
- 所有权：根main/preload/renderer任务数据接线与只读操作条件、main-permission-save两项及task-results折叠组测试修复；子Agent纯投影、远程刷新、独立Electron新测试。未改右侧栏布局/CSS、Android/Hub WIP、生产或安装App；本地版本仍0.9.2候选，无依赖升级。
- WorkBuddy的Android源/测试/验收JSON/WORKLOG未提交追加保留，若仍有WIP，根只暂存自己日志段，不打包他人修改。下一棒先做实际运行版本/构建/主Bot归属可见性，账号/运行时统一、容器/跨机配额另验。


## 2026-10-19：运行版本与主Bot归属（Codex执行中，RUNTIME-IDENTITY-20261019）

- 用户继续授权优化与留档。基线821f1c2（含WorkBuddy Android停止最新交办更新），初始工作树干净。本轮只读运行描述/连接检查/既有节点页简要信息，不升级安装App/云端/Hub，不合并账号或自动主角色。
- 发现Node legacy version=1来自NodeIdentity存储/旧协议常量，不能当软件版本。保留旧字段兼容，新增明确appVersion与identitySchemaVersion、runtime有限描述；UI只取appVersion，不推断legacy version。
- 所有权：runtime_info_impl独占src/runtime-info.js、可选共享build-fingerprint模块、build-manifest薄提取及新单测；node_runtime_identity_impl独占node/runtime.js/node/execution.js/node/server.js与新NodeHTTP单测。根负责RemoteExecution显示信息/迟到守卫、main app:info、既有节点页只读摘要/高级运行信息、接线测试/真实Electron验收、package与日志。Android/右侧栏样式/Hub WIP保留WorkBuddy范围。
- 复用构建清单与primaryIdentity。源运行忽略残留build-info，启动内容快照明确scope；Node包不含Mac renderer，不能对比两者SHA相等。打包清单只标recorded，不冒充发布校验或签名已过，完整产物校验仍属release-check。
- session/heartbeat沿既有认证与租约附加当前host/runtime/primary显示信息，无额外写操作；客户端await后核对连接。主Bot改变更新显示，不授权/改写本机角色；已知host或进程runtimeId变化封闭原控制通道，旧节点缺元数据标未报告。不同产品版本可连接，协议与产品版本分开。


## 2026-10-19：运行版本与主 Bot 归属完成（Codex，RUNTIME-IDENTITY-20261019）

- 仍为 0.9.2 源码候选：旧 Node version:1 保留，明确 appVersion/identitySchemaVersion/protocol；有限 runtime 固定启动实例与分范围内容摘要，打包只标 manifest-recorded。Mac/Node 主 Bot 分别报告，不自动合并。
- 认证 session/heartbeat 更新主角色显示；普通 identity 事件不清审批/只读任务投影，host/runtime/版本矛盾关闭旧控制通道；迟到响应有连接代次/身份修订保护。节点页只增简短版本摘要及默认折叠运行信息，不改右侧栏/Android 样式。
- 最终 core928、identity29、实际 Electron+Node HTTP7、projection18、recovery18、lifecycle23、integrations50、cloud15+6，均通过且不相加。审查发现的缺 runtime 冲突 appVersion P2 已修并窄复核；恢复窄夹具接口补齐。CX Luna 只读确认两张1024×900截图可读、按钮可见，无明显溢出。
- 契约 docs/runtime-identity.md，精确回执 docs/runtime-identity-verification.json，完整交接 docs/WORKLOG.md 最新 RUNTIME-IDENTITY-20261019；原始证据同级 external-gateway-evidence/runtime-identity-20261019-09/。
- WorkBuddy 的 2b54754 及后续 Android 测试 WIP 保留，根只提交认领文件/自己的日志段。未更新安装 App/生产/Hub、未重启预览/真机测试、无付费模型或真实任务/浏览器、未上传/发版。
- 下一棒先只读核对实际安装 Mac/生产 Node 的运行版本与主角色，再做有产物校验的受控整合和真实路由验收；元数据可见性不等于账号/运行时已统一。Android 系统字号真机和 LAN 模型交办继续归 WorkBuddy。


## 2026-10-19：实际运行版本盘点与受控候选产物（Codex执行中，RUNTIME-ROLLOUT-20261019）

- 从0e368b4继续，WorkBuddy仍独占Android web/app.js与手机UI测试WIP；本轮不改Android/右侧栏/Hub。根负责只读wave生产盘点、候选产物/有限回执和日志；子Agent只读核对安装Mac与现有发布路径。
- wave-aliyun连接已核对严格host key及固定ED25519指纹。生产openbot-node healthy、实际包0.9.1、home=/var/lib/openbot、disk primary=wave_scout，describe协议1、两个Bot，tasks两个done；旧health/describe不报告新runtime/primary字段。仅GET和读文件，不构造第二runtime，不打印token或完整配置。
- openbot-external-verify / openbot-weixin-verify仍独立运行，本轮不重启/替换、不混用验收与生产home。不自动改主脑身份、账号或授权。先复用现有build/release-check，任何切换前先明确产物和运行中任务；不能把新源码快照当安装/生产已更新。

- CLI所有权补充：node_cli_readonly_flags独占node/index.js与test/node-cli-lifecycle.test.js，修复 --help/--version 被默认serve误处理的具体缺陷，只增加无副作用信息入口与实际CLI回归；根不并行编辑这两文件。候选App需等其freeze后构建/产物校验，尚未切换安装或云端。


## 2026-10-19：实际运行盘点与候选包验收完成（Codex，RUNTIME-ROLLOUT-20261019）

- 修复CLI信息长参数误启动，代码提交4bb3062；从此固定提交独立checkout构建0.9.2候选，未替换正在运行的Mac App或云Node。原安装App虽同为0.9.2，build摘要2433c187…、缺近期内核；新候选4107bd7d…包含primary/runtime/projection/resource模块。
- 最终core928、lifecycle26、源码upgrade8、真实打包App upgrade8均通过且不相加；build:mac与test:release通过，88生产依赖、逐文件源码/lock/签名/DMG校验。冷启动保留主角色/hostId，runtimeId更新；旧任务interrupted不重放，0模型/真实任务。
- 交付DMG：同级external-gateway-evidence/runtime-rollout-20261019-10/artifacts/OpenBot-0.9.2-4bb3062-arm64.dmg，SHA256 0b331a32911df6da62b14c65b73185b2ffda267afbae50c809a50b6da45cb105。ad-hoc候选未公证/未发版；候选源码保留在同目录candidate-source。
- 生产Node仍0.9.1；Mac磁盘wave_brain与生产wave_scout未改、不自动合并。旧Mac PID及manifest、三个OpenBot容器ID/启动时间和生产MainPID回读一致。未动微信验收home/进程、预览服务、安装App/生产、公开文档站，无GitHub上传。
- 完整WORKLOG检查点A/B；契约docs/upgrading.md、docs/self-host.md，准确回执docs/runtime-rollout-verification.json。WorkBuddy的5ec221d及之后Android样式WIP保留，不混入本轮提交。
- 下一棒先任务静止/正常退出/整目录私有备份后安装该Mac候选并回读runtime；Node先隔离home验收再受控切换，保留原身份/token/host/角色，禁止验收home覆盖生产。Android/右侧栏、LAN真机和长期运行另验。不要重跑已绿矩阵，除非新代码/失败/未解问题。


## 2026-10-19：回到安装版原生 UI 主线（Codex执行中，NATIVE-MAINLINE-20261019）

- 用户明确以 /Users/mac/Applications/OpenBot.app 的新版原生UI为权威。已只读证实安装manifest全部102个源文件与干净codex/0.9.2-native-ui@6bbd00a匹配，指纹2433c187…；此前external-gateway/4107bd7d候选虽然内核更新，视觉并非这套基线，不再作为安装推荐。不能把“内核较旧”混称为“UI旧”。
- 新隔离整合树：/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline，分支codex/openbot-native-mainline-20261019；从6bbd00a起合入external-gateway@b421d7f，保留完整UI谱系，不能拷贝旧renderer覆盖。只有CHANGELOG/self-host文字冲突已人工保留双方记录；代码自动合并后仍须测试/视觉验收。
- 根认领整合、main/preload数据接线核对、构建入口、实际App/升级/内核验收和日志；ui_baseline_origin/ui_kernel_port_map只读；CX Luna只读基线截图与整合后视觉复核。即将补字节级UI基线构建守卫，保护CSS/角色/布局模块及原生样式，明确基线更新流程。
- WorkBuddy Android仍留external-gateway的styles.css/测试WIP；原grok-bot-desktop主树及0.9.3Hub存在独立WIP，不复制、不覆盖。已安装App/用户数据/生产/微信验收节点不修改。最终验证后若0.9.2-native-ui仍干净且HEAD未移动，再将已验证整合提交快进回该UI主线；否则保留独立结果，避免覆盖并行工作。


## 2026-10-19：原生主线打包验收完成（NATIVE-MAINLINE-20261019，检查点B）

- **明确基线**：安装包的新版原生 UI 为权威；源码合并提交 cd8129998296235d618809bdcf8665041d095a96 同时包含原生 UI 6bbd00a 和冻结内核 b421d7f 两条谱系。构建/发布守卫已启用，防止再次从独立内核旧界面直接交付。同为0.9.2不表示同一构建。
- **实际候选**：从干净整合提交构建并保留独立产物，builtAt=2026-10-19T10:50:06.447Z，desktop-source-v1 SHA=2f9a67629e2cfd2c1a8e8b3ef3e6ef6eba64207d49ff71b552d9a811d5d94542。DMG为同级 native-mainline-evidence/20261019-01/artifacts/OpenBot-0.9.2-native-mainline-cd81299-arm64.dmg，SHA256=87ad7587e5d549a79b68c67adfd4960603f6820231dbfad125b21dbbafb7068d。交付副本与原始DMG一致，ad-hoc签名、未公证，状态 verified-native-ui-candidate-not-installed。
- **最终验证（不相加）**：core928/928、guard13/13；资源43、身份29、投影18、恢复18、生命周期26、integrations50、cloud Node15+Python6；源码Electron投影7、runtime7、权限5。真实打包App：原生UI24、工作区22、改名20、旧数据升级8、双浏览器节点7全部通过。build:mac及release通过，源码/ASAR逐文件、88个生产依赖锁及内容、UI基线、codesign deep strict和DMG均核验。
- **执行证据边界**：本轮双浏览器确为打包Electron+独立loopback Node+实际Chromium屏幕，使用自有本地模型/页面HTTP夹具，两个任务真实完成后主脑才汇总；审批前页面访问为零，旧帧输入拒绝，新帧接管点击有效，取消传播至在途请求，断开后不重放。付费模型、用户账号及生产云端未调用。不能把本地受控流程宣称为生产模型或手机/合盖/长期运行验收。
- **视觉与交互**：CX Luna只读对照实际聊天、深色空间、云连接、矩阵、Bot设置和工作区屏幕/任务/审计截图，未见旧UI、旧角色、明显裁切或布局溢出。任务/审计无对应旧截图，仅按原生外壳判断；静态图不证明动态/键盘/滚动。真实打包行为另验32角色可达与动画、reduced-motion、焦点、IME、工作区键盘和不同宽度布局。
- **入口与限制**：屏幕调度/排队/接管在工作区；权限在Bot设置；运行主角色/版本/指纹在云连接高级信息。主Bot完整管理权限与“启用工具执行”的模式开关分开，复核后未将checkbox误改成权限推导。容器仍只有授权边界，尚非完整容器执行器；账号统一、跨主机配额和新的扫码UI不在本次声明内。外部适配器已合入后端，生产入口未切换。
- **并行工作**：WorkBuddy后续Android4435ae4/295c2d4/cdd6c69及app.js/styles.css/测试WIP留在external-gateway，未复制、回退或混进此Mac验收包。原旧主树、Hub和右栏设计WIP保持。修正过的integrations依赖缺失与旧截图硬编码问题见检查点A及回执，保留初轮结果，不伪造旧证据。
- **运行与交接**：最终只读回看安装App仍PID39879/17:42:13启动，manifest时间08:58:43.267Z、SHA2433c187…未变；未退出/替换安装包或用户home，未改生产Node/微信、未上传GitHub。完整命令/实际结果/产物/范围见 docs/native-mainline-verification.json，原始日志在同级 native-mainline-evidence/20261019-01/。最终文档提交后，仅在原native-ui仍干净且HEAD=6bbd00a时快进；实际结果、最终commit及两树摘要另留该证据目录 promotion.json 和工作区 OPENBOT-CURRENT.md。后续桌面开发回到 codex/0.9.2-native-ui，先核对这些入口，不能再从旧 grok-bot-desktop 或外部内核 renderer 开始。


## 2026-10-19：BOT-SETTINGS-ADVANCED 开工与所有权

- 用户明确授权简化右侧Bot设置，新增高级设置按钮。基于权威 codex/0.9.2-native-ui@96348b3，开工树clean且UI基线通过。
- CX Luna独占openbot-inspector.js与其CSS内inspector限定片段；根负责必要index数据接线、独立行为测试、明确审阅后的UI基线更新、实际App构建与日志；ui_kernel_port_map只读审查行为路径。
- 默认仅名称/形象/模型；低频连接、Harness、权限、人设、生成参数、浏览器、渠道等进入高级区。保留保存/审批/reveal功能。未经视觉与行为验收不更新baseline。
- WorkBuddy Android/Hub/其他右侧栏设计仍保留，本轮仅该主线Bot设置内部；不替换运行App/用户home/生产服务，不推GitHub。证据另存 native-mainline-evidence/20261019-advanced/，不覆盖上一轮。


## 2026-10-19：Bot 高级设置实际包验收完成（BOT-SETTINGS-ADVANCED，完成）

- 最终代码冻结为c43040b2627896fe86bf4d642c38b83f719a4152，包含初次API配置缺selector时的可见连接summary引导。仍为0.9.2开发改进，未冒充正式发布。权威开发分支继续codex/0.9.2-native-ui；独立构建树native-settings-advanced固定此代码，文档提交后App源码摘要仍应完全相同。
- 最终实际App sourceSha256=280c176e2ed76f6a26224377cc3373e8fec61c7a01a87f70b9d5fc90eb94519f，UI保护摘要58611f16…；DMG SHA256=5d22173463d4458fac74cc374a82b0c7f1c9b407961c6c32e518e45fbb77737d。交付同级native-mainline-evidence/20261019-advanced/artifacts-r2-final/OpenBot-0.9.2-advanced-c43040b-arm64.dmg，ad-hoc签名、未公证、未安装。为避免磁盘满重复复制，以同盘已核验硬链接保留；构建脚本对dist原子替换，不原地改写交付inode。
- 最终core928/928、源码高级19/19、实际包高级19/19与工作区22项通过；守卫13/13、源码权限5/5/改名20项和首包原生UI24项单独记录，不把不同源码/包或重跑相加。实际包19项核对manifest-recorded/desktop-source-v1/sourceSha280c…，真实保存/冷重启与两种主脑引导都过，无模型/屏幕/任务。source/build/ASAR、88锁定生产依赖、UI基线、deep strict签名和DMG验收通过；源码及两树tracked状态干净。
- CX Luna复核最终实际App五图：1440浅色基础区及1024浅/深基础/高级，未见原生布局回退、遮挡、越界或横向溢出；高级区下方正常纵向滚动，测试toast未遮控件。Bot数/名字/模型为自有夹具，不冒充用户真实状态。静态图的键盘/保存限制由19项行为验收另覆盖。
- 构建r2首轮因ENOSPC失败，甚至runner JSON写失败；只保留原始log并另记failure回执，不编造成功。复制初包DMG的113704960字节半文件已删除；初包完整DMG另以哈希核验硬链接保留。仅清理3个manifest明确匹配本轮8f8e/280c源码的可重建临时snapshot/stage，原始记录temporary-build-cleanup.json；安装App、用户home、Git源码和历史证据未删。清出空间后重试25.995秒通过，最终产物重新验收，不交付截断文件。其余测试fixture修正见前段和完整JSON。
- 完整机器回执docs/bot-settings-advanced-verification.json、设计规则DESIGN/quiet-ui/mainline与CHANGELOG已留档；原始证据同级native-mainline-evidence/20261019-advanced。安装App仍由原PID39879运行，未替换/退出；无生产Node/微信/手机/付费模型/GitHub变更。WorkBuddy Android/Hub/其他右栏WIP保留。后续Agent先读工作区OPENBOT-CURRENT.md和本主线AGENTS，再按UI守卫与真实App验收继续，不能从旧主树覆盖renderer。


## 2026-10-19：卸载重装与重复入口清理（DESKTOP-INSTALL-20261019，完成）

- 用户明确授权卸载旧版、安装最新并继续。实际安装目录原本仅一份；独立审计发现5个仓库/临时验收App的LaunchServices注册造成重复入口。仅注销注册，不删验收证据。最终独立回读仅canonical一条，无旧Dock项或挂载OpenBot卷。
- 安装前无运行OpenBot。完整备份openbot/grok-bot-desktop两套数据目录并逐文件验证；旧App压ZIP后完整验证。私有备份：/Users/mac/Library/Application Support/OpenBot Backups/20261019-201138，不提交Git、不输出凭据。
- 已校验候选复制stage，ASAR一致与codesign deep strict通过后原子替换 /Users/mac/Applications/OpenBot.app；真实启动成功后才卸载旧bundle，ZIP回滚保留。版本0.9.2，实际builtAt=2026-10-19T11:15:07.791Z，源码SHA280c176e…，包含简洁Bot设置和高级按钮。
- 实际安装App使用原默认home，packaged与运行指纹正确；5 Bot/4消息/主脑身份、模型与Agent绑定、权限、记忆、文件等原字段保留，配置凭据字节未改。真实高级按钮可开关，无renderer错误；没有模型或任务交办。
- 关闭验收实例后普通open重启，最终mainPID44605、parent1、canonical路径，不留自动化/调试flag。独立审计确认唯一安装、唯一注册、唯一主进程。完整回执docs/installed-desktop-verification.json；有限原始证据/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/installed-20261019-201138。
- 云Node/微信/Android/WorkBuddy WIP/GitHub未改；历史候选“未安装”声明保留为当时事实。文档记录曾因stdin编码和补丁上下文失败，未改App或数据，后已修正。后续从原生主线继续，别用旧主树或注册验收App造成重复入口。


## 2026-10-19：JARVIS-SIDEBAR 开工与所有权

- 用户截图建议贾维斯模式不再显示左侧对话/Bot列表，按此模式隐藏整左栏，伙伴/任务/屏幕仍经现有工作区展开，全局设置与连接转入更多；退出恢复普通模式。以最新5cdd4c7原生主线开工，clean且guard通过。
- CX Luna jarvis_sidebar_visual负责renderer/index布局/menu与必要CSS限定片段；根负责测试、基线审核、构建及交接，jarvis_layout_map只读探索。不得覆盖WorkBuddy Android/Hub/其他右栏WIP，不改身份/权限/执行协议或自动派任务。
- 证据独立放native-mainline-evidence/20261019-jarvis-sidebar/；暂不替换运行安装App、用户home或生产服务，不注册额外候选App系统入口。


## 2026-10-19：贾维斯隐藏左栏完成并覆盖安装（JARVIS-SIDEBAR）

- 功能提交89224bc；实际包builtAt12:46:39.452Z，sourceSHA9d5f4d101e7bae865f03eaca40bea0840d3baa55f432a9e30298ede73e148b34。UI保护摘要660a6d8b…，仅3保护文件变化，其余32与inline样式保留。独立树native-jarvis-sidebar固定该功能，主线继续codex/0.9.2-native-ui。
- 最终源码原生31、高级19、工作区22、升级8、core928、guard13；实际包原生31/31、升级8/8与release通过，计数不相加。CX Luna复核六张实际包图，无新增可见问题；窗口按钮本身不在CDP截图，安全区以DOM几何另验。完整命令、初次失败/修正及限制见docs/jarvis-sidebar-verification.json。
- 固定覆盖/Users/mac/Applications/OpenBot.app，未增加并行安装。正常退出后私有完整备份两数据目录，逐文件核验；旧App ZIP验证保留。备份/Users/mac/Library/Application Support/OpenBot Backups/20261019205551。新包签名/ASAR与候选相符，真实默认home启动保留5Bot/4消息、主脑及所有原字段和凭据，左栏隐藏、全局入口与工作区可用，renderer异常0。
- 验收后才卸载旧bundle，ZIP可回滚。当前普通启动mainPID71989、parent1、无调试flag。独立审计仅canonical有效注册和正式安装，本轮候选无注册、证据保留；另有一条launch-disabled历史记录。AGENTS和升级说明固定以后覆盖同一App，防止验收产物成为日常入口。
- 首次10s退出观察未完成，未备份/替换；后经原生菜单正常退出，无强杀。ASAR库旧路径缓存导致替换后读取JSON失败，独立新进程确认候选字节完全一致，修正脚本清缓存，无第二次替换。重复注销-10814因候选已不在注册表。最终收据进程过滤曾误计Helper，修正为完整可执行路径，失败未改变App或数据。
- WorkBuddy Android/Hub/其他右栏WIP、生产Node/微信、模型与任务、GitHub均未动。用户新增下一项：Bot聊天窗口侧边消息导航，按当前Bot问题锚点跳转，作为下一独立代码检查点推进，不恢复Jarvis左侧Bot列表。


## 2026-10-19：CHAT-HISTORY-NAV 开工与所有权

- 从原生主线a3f40fb（当前安装SHA9d5f4d10）继续，开工clean且UI守卫通过。用户要求Bot聊天窗口侧边消息导航，索引当前Bot的用户问题，点击定位，当前阅读位置与回到最新；保持Jarvis隐藏Bot列表。
- root独占renderer/index.html与openbot-chat-layout.js功能/滚动接线、package脚本/测试挂接、基线审核和交付文档；CX Luna仅openbot-chat-layout.css导航样式和真实视觉验收；jarvis_sidebar_test仅新test/chat-history-navigation.e2e.js。不改WorkBuddy工作区/Android/Hub及其他WIP。
- 阅读状态仅UI会话内存，不改历史消息ID、权限、身份或持久化格式。沿用当前正式App，先源码和真实包验收，再正常退出并覆盖同一canonical位置；不额外安装并行App。


## 2026-10-19：CHAT-HISTORY-NAV 范围澄清与应用连接页

- 用户第二张Codex截图明确要求聊天左缘细刻度、悬停问答预览、点击跳转；原大目录仅保留为键盘/触屏备用入口，默认采用rail。第一张应用卡片图经用户确认是OpenBot内的应用连接页，并非另建独立App。
- root继续独占index/chat-layout.js，新增dialogs.js和package脚本语义；Luna负责chat-layout.css与settings.css中apps限定样式；history worker只history新E2E，app_connections_test只app-connections.e2e.js。WorkBuddy右工作区、Android、Hub不动。
- 页面复用现有Settings shell/search与Telegram原高级配置，不复制渠道DOM，不创建新OAuth/账号系统。微信ClawBot/飞书现只有独立Node适配器，卡片真实标注自建要求并展开指南；桌面主Bot与自建节点主Bot分别说明，不能把MCP交办入口冒充读取Codex/Claude项目历史的数据连接。
- 最终source-rail-r3/r4均22/22（含原18滚动与真实SSE），Apps-source-r2 15/15。初期CSS hidden特异性和Apps英文搜索alias已修，失败原件保留；rail-r2预览组合瞬态失败后两轮未重现，不臆造另一已定位bug。最终视觉/构建/安装待后续检查点。


### CHAT-HISTORY-APPS 最终交接（2026-10-19）

Mac原生主线功能7b01894，sourceSHA c0d96f2293c3a383a0e3692a98664ee3005a5f57a334fe6e7b4f44a5e6428c85已覆盖canonical。聊天导航与应用连接代码/测试所有权本轮完成释放。后续先读docs/chat-history-apps-verification.json和工作区OPENBOT-CURRENT.md；只沿本原生主线继续，不从旧grok-bot-desktop整树搬renderer。WorkBuddy继续Android/Hub/其他右栏各自WIP。Apps自建接入指南不表示云端或微信服务升级；真实互通需另验。不推GitHub。


## CHAT-APPEARANCE + OPEN-SOURCE 开工（2026-10-19）

从最新原生主线16878d8/实际安装c0d96f继续，开工clean且UI guard通过。用户授权聊天导航左右位置、顶部选中Bot头像放大、主Bot更突出，并在完成后开源。root独占renderer/index.html与openbot-chat-layout.js、src/store.js、脚本/基线/构建交付；Luna限chat-layout.css/settings.css/必要新switcher CSS与真实视觉；test worker只新chat-appearance.e2e.js；public_readiness只开源文档/只读远程与凭据审计，不发布。保持WorkBuddy Android/Hub/其他右栏WIP，不改权限或自动执行。新证据/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261019-avatar-position；最终先实际包验收、canonical覆盖保留数据，再发布经检查的公开源码，不直接推未审私有历史。


### 0.9.3交付与开源完成

功能e422438/实际App a0d26c18已覆盖canonical；public main bd0aa7e9c2808afe0d3101433744ab8355ea8959 / tree 91fa60e982af1bfd2725172d905e0d4ec5062091、v0.9.3预览已发布，CI通过。root/Luna/新测试/公有文档切片完成释放，WorkBuddy Android/Hub/其他右栏WIP未改。下一公开贡献从远程main开始，私有N保留操作日志，不推该完整历史。完整交接docs/chat-appearance-verification.json。


## HISTORY-MOTION 开工（2026-10-19）

基于当前原生262fc8b/0.9.3已安装a0d26c18，用户要求聊天记录侧导航更精致并参考Codex动效。开工clean且guard通过。root独占chat-layout.js行为/微小必要index/测试脚本/版本/基线/构建交付；Luna独占chat-layout.css中的history rail/preview/directory部分与实际多帧视觉，不动顶部头像或WorkBuddy右栏；测试worker只新chat-history-motion.e2e.js。保持左右选择、keyboard/Escape/问题跳转和阅读跟随。方向紧凑短刻度、移除满高尺线、邻项柔和展开、预览连续与可打断/无迟到复活，reduced-motion与长聊天有界。动效仅CSS/WAAPI、无依赖与持续rAF循环。证据native-mainline-evidence/20261019-history-motion。不能覆盖已发布0.9.3标签；本轮完成后新源码/候选与安装分别验收、再按既有授权同步公开更新，不推内部日志历史。

### HISTORY-MOTION 安装与源码公开检查点

- 0.9.4冻结9dfe819、source7f6a5584…；实际包motion22/appearance21/release与Luna像素均通过。canonical已覆盖、普通启动PID53236；独立安装20项通过，数据完整备份且保留5Bot/8消息/凭据/显示偏好。只保留canonical有效入口，本轮候选注销且证据保留。
- 公有main已增量更新e1690852703762ae68927c66466b64c5b05bdce7/treeeee8f983…（15文件）；public core928/guard13和最终GitHub CI39275684899成功，旧网站/Pages/历史版本50文件与v0.9.2/0.9.3 tag未动。新0.9.4下载附件单独验证，不从源码公开推断已上传。
- 发现并行untracked src/file-viewer.js/test/file-viewer.test.js：不触碰、不stage、不导入公有/安装。本轮产物从独立work/native-history-motion冻结树构建；不能把当前工作目录全部fingerprint声称等于已装包。WorkBuddy右栏/Android/Hub仍归原任务。root后续仅写交付文档/回执，history JS/CSS和新测试所有权释放。

最终下载状态：0.9.4新tag/release均未创建、附件未上传（REST quota+官方浏览器DOM超时）；旧0.9.3保持。本地冻结包与3附件manifest留E供后续发布。另一个Agent的file-viewer/markdown WIP现含main/preload及renderer/src/test新文件，全部保留并排除本次交付。

## CODEX-PARITY / APPS-24 / BOT-CONTEXT 开工（2026-10-19）

用户明确要求1:1 Codex聊天刻度导航、至少20应用独立Logo、头像条仅贾维斯显示、模型认识其他Bot及机器。为保护FILE-VIEWER 0.9.5并行WIP，建立干净同原生谱系work/native-codex-parity / codex/0.9.6-codex-parity，base719f2d3，初始guard通过；本轮拟0.9.6，不含未验的file-viewer/markdown，不替换/覆盖其源码。root只在P负责index/header/chatJS、main desktop context、appsCSS、基线/版本/测试/交付；Luna仅P chat-layout.css history块及像素证据；apps worker仅新catalog/assets/test/provenance；context worker仅context/new目录模块/tests+已批准Node/channel/external/tasks的context小hunks。所有文件所有权在P生效，N文件viewer/main/preload/tools/package/index WIP继续由WorkBuddy保留。最终只合审过的hunks，不整树覆盖renderer。实际包/安装/公有分别验，不自动更新生产节点或手机。

## CODEX-PARITY / BOT-CONTEXT ownership（2026-10-19）

子代理bot_machine_context在隔离native-codex-parity负责src/context.js、新bot-directory-context.js及新测试，并经root批准仅context小hunks扩至src/channel-hub.js、src/external-executor.js、src/tasks.js、src/delegation.js、node/runtime.js、node/execution.js。不改tools/auth、main/preload/index/package，不碰WorkBuddy FILE-VIEWER WIP。目录只用调用方授权集合与白名单身份元数据；真实执行runtime、配置目标和来源分别记录，未知机器不猜。root负责桌面模型入口权威注入及renderer预览接线。

## CODEX-PARITY 0.9.6 交接完成（2026-10-20）

四项需求及已完成的FILE-VIEWER已整合验收，source47f533e4…/冻结b1e586e，canonical已覆盖、正常启动，5Bot/8消息/配置与偏好保留，独立安装18/18。只canonical有效注册，所有候选保留文件但注销入口；完整私有备份20261020001116。实际包和源码证据见docs/codex-parity-verification.json，公有/云/手机版本本轮未发布。

N已ff到41bf353并保留MOBILE-FILES并行WIP，原生UI最新；最终交接MD将再ff合入无交集文档，或在有冲突时由OPENBOT-CURRENT指向P保留，不覆盖他人WORKLOG。当前所有本轮renderer/main/context/catalog/fileviewer测试所有权释放；后续继续原生主线，按OPENBOT-CURRENT核源码摘要与运行实例。不要从0.9.5旧包或中间f404回退，也不要把N未提交手机文件接口混入当前冻结包。原生Codex读取受限的1:1限制、21连接器待接入边界均明确记录。
