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
