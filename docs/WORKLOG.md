# OpenBot 开发与交接日志

本文件记录已实施的改动、验证和接手条件；协作分工见 [integration-coordination.md](integration-coordination.md)，产品定位见 [why-bot-engineering.md](why-bot-engineering.md)。不要用计划代替完成证据。

## 2026-10-19：Mac 常驻底座与主 Bot 身份

- 工作树：`work/external-gateway`；分支：`codex/openbot-external-gateway`；起点：`4e5a76b`。本轮为开发分支切片，不改应用版本，不发布、不上传 GitHub。
- 定位确认：Personal Bot Harness。Bot 是长期实体，执行 Harness 可按 Bot 选择；组织层负责委派和问责。界面保持简单，不把底层工具全部变成按钮。
- 复用选择：扩展既有 Node、渠道、TaskBoard 和外部网关；没有新建服务、账号系统或引入依赖。Hub 未提交开发内容只读，手机端不复制一套后台。

### 已实现

1. 统一角色描述：Node health/Bot 目录、execution describe 与外部 identity 从同一个显式 `primaryBotId` 返回主 Bot 元数据，不按当前选中、列表顺序或昵称猜测。固定目标与组织主 Bot 分别描述；缺失、无效、重复身份明确不可用。此项不迁移生产主 Bot。
2. CLI 单写边界：`serve`、`import` 在构造运行时之前获取规范化数据目录的独占锁。`token`、`export` 只读；导出目标不能进入 home 或通过链接覆盖原数据。
3. 真实关闭屏障：先停止接受请求，中断未收完的上传，阻止迟到请求体触发写入，等待已派发 HTTP、渠道、主任务与子任务完成收尾。取消不合作的依赖仍须等待，不能把 1500ms 超时当成功；CLI 5 秒清理失败则退出，保留锁记录供下次核实。

### 验证

最终在 Mac 完成：

| 命令 | 结果 | 证据范围 |
| --- | --- | --- |
| `npm test` | 910/910 通过 | 既有 903 项与新增 7 项渠道关闭；本地夹具 |
| `npm run test:integrations` | 50/50 通过 | MCP、网关、渠道和 CLI 的本地回归 |
| `npm run test:node-lifecycle` | 23/23 通过 | 实际 Mac 子进程锁竞争、SIGTERM/SIGKILL、挂起关闭、只读命令、HTTP/后台写入和主 Bot 角色 |
| `git diff --check` | 通过 | 补丁空白检查 |

脱敏验收回执见 [node-lifecycle-verification.json](node-lifecycle-verification.json)。没有调用付费模型、生产接口或安装新 App。

开发中发现并修正：未完成上传只有 aborted 事件时 readBody 不结算；旧测试把第二次失败关闭误计为成功；并行实现期间 hub.close 尚未落盘导致 CLI 过渡态失败。基础套件先通过 903/903，登记新渠道套件后最终为 910/910。保留这些发现，不将中间测试当最终结果。

### 接手范围与未完成项

- 右侧侧栏、`renderer/**`、`main.js`、`preload.js`、已安装 App 和生产服务均未修改。WorkBuddy 源码、PLAN、STATUS、工作锁保持其独占。
- 单写锁只保护 CLI 入口，不保护任意程序内嵌的 NodeRuntime、Electron 或不同网络命名空间下的其他写入器；调用方必须遵守同一权威运行时。固定 gate 端口占用、损坏元数据或跨主机/启动周期/namespace 会保守拒绝；核实旧进程已退出后人工恢复。Linux 容器及主机重启尚需实机验证，不能直接用于生产升级。
- 本轮单元/子进程测试不用付费模型；既有真实 Codex、双云浏览器、WX-1019 用户确认属于前一轮证据，未重算成本或冒称本轮重新执行。
- 手机同 Wi-Fi → Mac 尚未完成：Hub WIP 未进入已安装 App；WorkBuddy v1 客户端仍需真实 adapter、配对鉴权契约、授权目录过滤、同源 HTTPS 与真机验收。不能把独立 Node 数据目录说成已共享现有 App Bot。
- 生产仍为 0.9.1、primary=wave_scout；隔离云验证与 Mac 为 wave_brain。后端角色元数据已提供核对依据，生产身份和版本整合仍须明确迁移与回退。

### 下一棒

| 责任方 | 下一项 | 完成标准 |
| --- | --- | --- |
| Hub 工作线 | 提交可审查的 Hub 基线，整合同一权威运行时；复用主 Bot 元数据 | App 与 Node 不双写；明确迁移或内嵌路径与回退 |
| WorkBuddy（待认领 WB-01/04） | 提交真实 Hub adapter/鉴权差异与 LAN 证书修复 | 不匿名签发会话，不推断主 Bot，不将 fake Hub 写成实测 |
| Codex/Hub 联调 | 同源手机入口与设备授权、撤销 | 真手机同 Wi-Fi 配对、交办、读回、撤销及休眠恢复验收 |

最新完成状态以本日志最终验证和本地 Git 提交为准；未提交 Hub 内容及另一个工作树的 UI 提交不在本轮交付中。

## 2026-10-19：荣耀 Android 真机接入准备

- 上一切片已提交为 `93d4935`，工作树干净；随后用户授权连接手机、安装 App 并与 Mac 联调。
- 已识别 HONOR ELP-AN00，安装并校验官方 ADB 37.0.1；USB 枚举只有 MTP/Mass Storage，ADB 列表为空，重启本轮 ADB 服务后仍未出现。用户已确认开启，实际手机接口尚未枚举，正等待手机端重新切换 USB 调试与拔插授权。
- 已核实移动端当前只有 WorkBuddy PWA 外壳，没有 APK；真实 Hub 页面可做配对/目录/撤销，尚无手机交办或结果正文。不会把外壳预览写成真实聊天联动。
- WorkBuddy 现为245项测试记录，LAN SAN 已修复；此前“仅127.0.0.1证书”请求更新为待真机信任验证，不重复要求修已完成的代码。
- 未在手机安装软件、未启动新的 Hub/Node、未修改 App 资料或运行中的其他服务。下一步与确切命令见 [android-device-debug.md](android-device-debug.md)。


## 2026-10-19：Android 主 Bot 对话原型与真实 Mac 联调（完成）

- 起点 `30f53dc`，仍在 `codex/openbot-external-gateway`；本切片未升级正式应用版本、未发标签、未上传 GitHub。
- 用户同意多个子智能体并行：android_build 负责聊天后端与执行权限，android_hub_preview 负责同源资源/隔离启动及关闭屏障，android_ui（Luna）负责手机页面和像素验收；根执行真实设备、订阅模型、统一验证和最终提交。改动范围均已收回根验收。
- ADB 已在用户重新开启调试/拔插并批准后成为 `device`。构建并安装自有 Java WebView APK `com.openbot.preview` 0.9.2-dev.1，Android 15 实机启动；只有 INTERNET 权限、禁止备份，API26兼容分支有显式保护。安装使用目标设备和 user0，不访问其他资料用户。

### 本轮实现

1. 新增 `integrations/android-preview/`：轻量自行编写的原生外壳、校验构建脚本、只读同源手机页面。工具来源、公开指纹与本地签名边界在该目录README；未复制参考App代码或素材。
2. 新增 `scripts/android-hub-preview.js`：显式隔离home、Node/Hub双锁、同源手机资源和 `/account` 原管理页；引用而不复制Hub WIP。关闭等待新chat与原Hub登录真正收尾，半包上传关闭不会迟到入队。兼容层在授权过滤前移除旧Hub不认识的全局主Bot字段。
3. 新增 `src/hub-chat-preview.js`：复用真实Hub账号/设备授权，提供显式主Bot、最近30回合、提交、状态、取消。账号由会话派生，严格Origin/CSRF；慢上传后再次认证，权限不足时不透露Bot。只读访问不创建绑定。
4. 复用ExternalGateway持久任务和既有Harness：账户隔离绑定，持久clientRequestId，同ID同内容回原任务、不同内容409；新提交每账号10/min和最多3项未终结。重启不重跑，分钟限流窗口会重置，回执与任务不重置。
5. 手机通道在执行器强制纯文字，主Bot即便开启工具也不暴露目录、派单、文件或浏览器工具。私有桌面对话不混入外部会话。设备撤销拒绝该设备访问，账号任务由其他获准设备继续读取。
6. 手机默认只有对话、真实进度、发送/停止，高级入口管理配对和设备。网络未知不重发POST，以clientRequestId读历史；401/403与主Bot变化清理旧私有内容。
7. 模型默认彻底禁用；显式 `--with-model` 仅接受专用home已有0600命名profile，校验key/baseUrl/model，不取环境兜底、不复制App节点凭据。根只将已有DeepSeek命名profile的三项连接数据私下暂存到专用home，未修改原App配置，密钥不进入手机/仓库。

### 真实设备及付费边界

- 最终APK21,063字节，SHA-256 `014540efab840c022b62cdf771fe490fa71d8f9fa8653eb8236f815006d8061e`；六项成品校验通过，源码指纹与已安装APK回执一致。
- 第一阶段模型禁用：配对7/7、USB中断/后台恢复4/4，另一次Node/Hub正常重启身份验证1/1。新手机入口整合后再次配对7/7、恢复4/4。
- 唯一真实DeepSeek新任务通过手机表单发送，模型 `deepseek-flash`、legacy Harness、无工具/无委派。实际回复在手机展示；同ID原回执、改正文409；Mac同账号读相同结果；刷新和Node/Hub正常重启后身份/正文保留，任务数与任务更新时间不变。对话验收7/7。
- 没有额外发付费任务测试取消，也不把新任务数1当上游HTTP或账单调用数1；上游请求次数未单独埋点。取消、迟到结果和重启中断用可控本地执行器覆盖。
- Luna只读像素验收无P1：真实用户气泡、回复、完成状态、输入、发送与高级入口均可见；长标题的“联调”后缀可能省略，属P2。恢复空态图没有历史，真实历史恢复的证据来自实际任务GET与重启后截图，不能混用。

### 最终验证

| 命令/检查 | 结果 | 范围 |
| --- | --- | --- |
| `npm test` | 911/911 | 本地内核与执行器，包括新增Hub强制无工具 |
| `npm run test:integrations` | 50/50 | 既有网关/MCP/渠道/CLI回归；最终权限hook后相关28项再验 |
| `npm run test:node-lifecycle` | 23/23 | 本机子进程、独占写与真实关闭 |
| `OPENBOT_HUB_SOURCE=… npm run test:android-preview` | 17/17，0跳过 | 真实本地HubStore/HTTP，受控执行器，无付费请求；含Origin/CSRF、跨账号、撤权、配额、重启去重、半包关闭 |
| `node --test test/hub-chat-preview.test.js test/external-gateway.test.js` | 28/28 | 最终scope hook及Gateway回归，子智能体执行 |
| `node test/external-executor.test.js` | 12/12 | 执行器切片，子智能体执行；同项也由911套件覆盖 |
| Android配置/成品/补丁 | 通过 | Python源码策略、APK六项、语法及diff空白 |

并行复核发现并修正：主Bot开启tools时只读目录仍可能暴露给手机；主Bot换代且设备缩权后旧clientRequestId的冲突先于权限检查。现已在执行层强制Hub无工具，旧回执/冲突先校验实际Bot权限。原生初次签名EOF、初版APK与早期无ADB阻碍保留历史，不当作未发生。

### 交接与运行状态

- 代码与脱敏来源指纹：[android-device-verification.json](android-device-verification.json)。可重复命令、API与限制：[android-device-debug.md](android-device-debug.md)。公开Android参考：[android-reference.md](android-reference.md)。
- 私有证据在工作树旁 `external-gateway-evidence/android-20261019-02/`；APK、截图、原始序列号、模型/账号/签名文件均不提交Git。设备验收脚本为 `verify-android-pairing.mjs`、`verify-android-recovery.mjs`、`verify-android-chat.mjs`；最后一个只允许显式付费且同输出已有回执拒绝重跑。
- 留运行中的专用home：`~/.local/share/openbot/honor-preview`，Node14728、Hub14828均只回环；根本轮结束前PID44088（以后以receipt核实）。保留ADB14828反向端口方便用户继续试用。已停掉本轮临时18878静态服务并移除其反向端口，清除本项目临时UI XML。
- 未改renderer/main/preload/右侧栏/已安装App或生产Node；WorkBuddy源码、PLAN/STATUS/锁保持其独占，只追加COORDINATION交接。Hub WIP不复制、不提交。
- 下一棒顺序：提交可分发Hub基线并整合同一权威运行时 → 真手机LAN HTTPS/信任/无USB验收 → 物理Mac休眠与长后台 → 手机浏览器审批/虚拟屏幕观看与接管。当前是隔离USB文字原型，不能写成已共享桌面Bot或已完成多屏手机控制。


## 2026-10-19：LAN HTTPS与Android dev.2（代码完成，手机CA待确认）

- 起点 `fad29ee`，原分支保留；未发正式版本或上传GitHub。并行分工：android_hub_preview负责启动器与协议测试，lan_cert负责开发CA/DER导出与真实TLS验证，Luna负责自有native提示与像素验收，根负责实际构建/装机/网络、验收客户端与文档。未触WorkBuddy源码、Hub WIP、桌面右栏或生产。
- 新增 `src/preview-tls.js` 与证书CLI：使用现有OpenSSL和Node X509Certificate，没有新依赖。私有目录、单IPv4 SAN、CA/leaf链、serverAuth、有效期与私钥匹配均校验；生成/导出不得在Git树内，已有材料只读复用，不覆盖未知文件。`--export-ca`导出短名DER公钥，同内容不改写；两个私钥从不传手机。
- bootstrap增加 `--hub-host`、`--tls-cert`、`--tls-key`，默认为原USB回环；非回环需明确IPv4+TLS，拒绝通配监听。Node管理端仍只回环。receipt含脱敏TLS和独立配置说明；旧issuer不可就地自动变更，失败不改原home。
- 真实设备验收脚本通过新 `preview-verification-api.mjs` 支持 `--ca`，保持正常证书链与地址验证；未使用TLS校验关闭参数或系统trust修改。模型真实验收仍需显式 `--allow-model`，本轮尚未发起任何模型任务。
- Android提升为0.9.2-dev.2/versionCode2，错误提示区分未信任/地址不符/日期无效/USB与远程网络；所有SSL分支继续cancel。实际构建25,159字节，SHA-256 `ec7353c4524fe359aa08f56cd14d58e34c4f9b01e6b8c83d3aae8f5577f4e333`，沿用原调试签名；六项成品检查通过，已覆盖安装。Luna核对连接页及实际SSL_UNTRUSTED截图，地址、两行提示和重试按钮无截断/遮挡，无P1。

### 最终本地与真实网络证据

- `OPENBOT_HUB_SOURCE=… npm run test:android-preview`：29/29、0失败/0跳过，另Python策略校验通过。拆分为bootstrap7、Hub chat12、TLS8、验证客户端2。测试使用真实本地HTTP/HTTPS与HubStore，模型为可控执行器，无付费请求。
- 实际Mac LAN HTTPS检查3/3：指定CA正常链/地址验证、未登录401、授权后读显式主Bot且模型未配置、历史为空不生成任务。此项是Mac客户端，不是Android成功。
- 手机WLAN与Mac实际ping互通；已移除本项目14828 adb reverse。自有App实际访问LAN URL后显示SSL_UNTRUSTED，不能计作HTTPS连接成功。
- 用户先确认安装，但回读截图实际停在“更多WLAN设置”；已说明与系统CA入口不同。核对下载中原PEM公钥1119字节，另导出DER `OpenBot-CA.cer` 786字节并刷新媒体索引，指纹相同，未传私钥。用户询问证书名称时已说明：文件OpenBot-CA.cer、自填名称OpenBot CA、真实主题OpenBot Preview Local CA。
- 最后ADB列表为空，调试连接已中断；不能据此断言手机离线或已物理拔线。手机系统CA信任、LAN配对/聊天/撤销/恢复均仍待实际验收。本轮真实模型调用0；上一轮USB真实DeepSeek任务结果保留，不重复报为本轮Wi-Fi成果。
- 中间失败保留：热启动未回到native连接表单导致首次验收0项超时，随后冷启动纠正；第二次停在SSL_UNTRUSTED，之后ADB丢失。没有把这些失败写成通过。证书测试中macOS /var与/private/var规范路径差异已修测试预期后再过。

### 接手与下一步

- 说明与精确命令：[android-lan-debug.md](android-lan-debug.md)。脱敏构建、源指纹和状态：[android-lan-verification.json](android-lan-verification.json)。原始证据位于Git外 `external-gateway-evidence/android-lan-20261019-03/`，含APK、错误截图、Mac-only验收与失败尝试。
- 新LAN专用home `~/.local/share/openbot/honor-lan-preview`，Node14729回环，Hub14829仅Mac指定LAN IP，模型禁用，PID50911（以receipt核实）；原USBhome/PID44088保留，但其14828 reverse已移除。两套开发账号/实体独立，未自动同步，更未接入已安装App。
- 下一位Agent先确认手机CA在“受信任的凭据→用户”中且App真正通过TLS；重新连接调试设备后再跑pairing `--ca`。如用户只用WLAN，可手动连接完整地址并回读实际配对码，不能自动批准未知LAN请求。
- 只有配对成功后才准备LAN私有模型profile并显式启用一次真实任务；不要重发上一轮已完成任务。随后做正常重启、授权撤销与停止，再评估统一权威运行时、物理Mac休眠和手机Computer Use审批/屏幕。
- WorkBuddy已另增com.openbot.app工程与311项历史记录，装机仍属它自己的工作线；本preview不混用其代码/测试或替它改台账。协同记录只追加COORDINATION。
