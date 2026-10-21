# 智能体适配器与 Harness 扩展

0.10.20 引入的适配器能力，现由 0.10.22 源码候选继续。[新建 Bot 的统一执行器选择](executor-creation.md)已把 DSH、Pi、原有工具循环和本机适配器放进同一个初始化入口。借鉴 CodexHost 的原生执行器与会话分层、AionUi 的扩展注册与能力协商，独立实现；没有复制上游代码或引入其运行依赖。[固定参考与 WorkBuddy 调研](heterogeneous-agent-references.md)。

## 当前可用入口

打开「智能体工作空间 → 适配器与扩展 → 导入本机适配器」。选择本地 JSON，原生确认窗口展示智能体 ID、程序名、CLI/ACP 参数、能力声明及 SHA-256。取消不保存、不注册；确认仅注册本机已有程序的启动方式。之后由原来的「一键接入已安装智能体」创建独立 Bot。原 Bot 的身份、资料和绑定保持。

清单不是安装脚本。不会自动下载安装包、执行 npm/npx、导入 JavaScript、写入智能体全局配置或搬运登录凭据。无对应程序就显示未检测到；程序已检测到仍不能证明已登录、协议兼容、额度可用或任务成功。授权错误由原生智能体返回，用户在其官方入口完成登录。

| 执行器 | 本轮接入行为 | 会话与模型边界 |
| --- | --- | --- |
| Qwen Code | 官方 `qwen --acp`；新绑定默认 ACP，原 CLI 绑定保持 | ACP 协商和原有复用/恢复路径；当前模型沿用本机配置 |
| CodeBuddy Code | 新增独立 `codebuddy --acp`，仅 ACP，默认创建 ACP Bot | 原生认证；支持流式、权限、取消及协商后的恢复；模型配置 UI 未接 |
| OpenCode | 保留 `opencode acp` 和原 CLI 入口 | 实际安装版本与握手决定能力，未冒称 V2 所有扩展已接 |
| Codex / Claude Code | 保留原 CLI、认证与绑定，Codex 原有只读模型/额度查询保持 | 原有个人浏览器工具桥保持，不给新 ACP 绑定自动开放浏览器 |
| 其余原有 CLI | 保留其启动与输出适配 | 不因进入目录而宣称全部支持模型切换、恢复或 MCP |
| WorkBuddy | 单独列为尚未接通，不与 CodeBuddy 混名 | 产品内置 CLI 认证、官方云端 OAuth/ACP 通道须分别实现并验收 |

本轮真实进程与界面验收使用本机确定性协议夹具。没有使用真实 Qwen、CodeBuddy、WorkBuddy 账号或模型；没有 Windows 实机、云端 WorkBuddy 或新安装包验收。

## 清单 v1

例如一个已自行安装、提供 ACP stdio 的智能体：

```json
{
  "schema": "openbot.agent-adapter",
  "version": 1,
  "id": "my-local-agent",
  "name": "My local agent",
  "command": "my-agent",
  "transports": {
    "acp": { "args": ["--acp"], "protocolVersion": 1 }
  },
  "capabilities": {
    "models": "native-default",
    "sessions": "acp-load",
    "mcp": "none"
  }
}
```

CLI 支持 `args`、`prompt: "stdin" | "argument"`、`output: "events" | "text"`。argument 模式必须含且仅含一个独立的 `{prompt}` 参数；stdin 模式不含该占位符。显式 `models: "cli-flag"` 须提供合法的 `modelFlag`，由可信任务宿主传入模型值；工作空间当前仍只给原有 Codex 提供模型设置 UI。

`sessions: "oneshot"`（默认）强制单次运行，不持久化、复用或加载 ACP 会话；`acp-load` 才允许持久队列与当前会话复用，跨进程加载还要求服务端明确返回 `loadSession: true`。配置、可执行文件身份、工作目录或登录配置目录变化会创建独立会话；错误不会自动重发 prompt。旧版恢复索引没有安装与登录目录身份摘要，首次升级会创建新 ACP 原生会话，不加载旧原生 ID；OpenBot 对话记录仍保留，之后按新身份恢复。显式未知协议直接拒绝，不能静默回退 CLI。

`mcp` 为声明，不授予工具权限。仍需可信宿主单轮授权、原审批和工具配置；`none` 不能注入 MCP。清单支持的 `models: "acp"` 仅声明协议策略，本轮任务入口尚不支持 ACP 模型切换，传入非空模型会明确拒绝。模式、模型和配置选项分别观察，不混为一个下拉框，也不会把未知能力补成支持。

规范化、不可变注册和声明/协商/宿主允许投影在 `src/agent-adapter-manifest.js`；宿主审核与持久目录在 `src/agent-adapter-store.js`。外部清单不能覆盖内置或已注册 ID，不接受 shell、环境变量、运行时脚本、URL 启动参数、安装器或内嵌绝对执行路径。v1 不提供任意 SDK 插件执行、自动升级或删除已绑定适配器的 UI；新增原生 SDK 仍需可信宿主驱动实现。

批准目录位于应用隔离资料目录的 `agent-adapters/approved.json`，每项保存规范化清单与摘要。重启先完整校验再整体准入，坏目录停用外部适配器并明确提示，不部分恢复。审核期间文件变化或目录变化须重新导入。适配器目录属于本机安装配置，不会随 Bot/Fleet/Meta Profile 导出；ACP Bot 的 portable schema 2 只额外固定 `transport`，导入后仍须明确重新绑定，不能由配置文件取得本机执行权。

## 统一执行器与工作能力

| 类型 | 回答的问题 | 现有接入层 |
| --- | --- | --- |
| 执行器 | 由谁执行 Bot 的任务 | DSH / Pi / OpenBot 循环与本机 CLI/ACP 统一选择；JSON registry 扩展启动方式，未来可信 SDK 驱动仍需实现 |
| 工作能力 | 智能体能处理哪些业务 | 现有插件、MCP 连接器、Skill；会议、文档等按业务权限和产物验收 |

执行器在产品中不按内部、外部分成不同等级；协议与运行位置仍按各自方式实现。市场可以共用搜索、版本与安装审核体验，但不能把“连接器装进 WorkBuddy”当成“OpenBot 能驱动 WorkBuddy”，也不能把工作模板当作执行器。后续每个适配包应分别验证安装、认证、流式输出、取消、权限、会话恢复、模型配置和工具注入，并按平台与版本出具结果；清单声明、协议夹具通过和真实账号通过是三种不同证据。
