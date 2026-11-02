# 对外接入：默认主 Bot

本页描述开发分支中的接入预览。原生桌面新增“设置 → 应用连接”页：Telegram 复用桌面原配置，微信 ClawBot 与飞书展示下述自建节点接入方式；桌面尚未提供这两个适配器的扫码、启动或运行状态界面。2026-10-19 在隔离云实例完成的实际 Codex CLI、两家模型、双浏览器与本人扫码微信收发验收，仍不代表生产节点、桌面账号或手机入口已自动整合。实际安装与生产状态分别以验收回执为准，GitHub 暂不上传。

外部智能体把 OpenBot 当作一个子智能体：

```text
Codex / Claude Code ── MCP ──┐
飞书 ── 官方长连接 ──────────┼─ OpenBot 主 Bot → 内部 Bot 执行 → 主 Bot 汇总
微信 ClawBot ── 腾讯 iLink ──┘
```

默认目标保存为 `primary`，每次新任务解析当前 `primaryBotId`，不跟随桌面当前选中的 Bot。高级配置可以固定某个 Bot。已接受的任务记录实际 Bot 身份，切换主 Bot 不会把旧任务静默转交或重跑。

开发分支的已鉴权 `health`、`bots`、`execution/describe` 和接入 `identity` 统一返回 `primaryBotId`、`primaryBot: {id,name}` 与 `primaryStatus`；Bot 行的 `isPrimary` 由同一角色配置计算。`primaryStatus` 为 `ready / unconfigured / invalid / missing / ambiguous`，不可用时主 Bot 字段为 `null`，不猜列表第一项、昵称或当前选中项。固定入口的 `bot` 仍是固定目标，可以与 `primaryBot` 不同；目标不可用时 `identity.bot=null`，实际新交办拒绝执行。

这些字段供后续 Hub/手机 adapter 核对权威 Node 的角色，不增加管理或屏幕控制权限，也不代表手机 API 已接通。Hub 转发时必须先按设备允许的 Bot 目录过滤；主 Bot 不在授权范围内就不能转发其身份。不同 Node 上的同名或同 ID Bot 也不能据此自动合并，仍需节点身份绑定。

## 最短 MCP 接入

需要 Node.js 22.19+。在仓库根目录执行：

```bash
npm ci
npm ci --prefix integrations
# 使用已配置 Bot、模型与 Harness 的 Node 数据目录；不要与另一个写入实例共用目录。
node node/index.js serve --home /private/openbot-node --with-integrations
```

外部接入默认关闭，需显式加 `--with-integrations`。管理员在本机安全环境中提供 `OPENBOT_NODE_TOKEN`，通过运行中的 Node 创建入口，不启动第二个写入同目录的运行时：

```bash
node node/integration-cli.js create --id codex-owner --channel mcp \
  --user owner --out /private/openbot-codex.json --allow-text-delegation
```

`OPENBOT_NODE_URL` 默认 `http://127.0.0.1:4718`。管理凭据只用于创建、查看和撤销入口，不能放进 MCP 配置。命令将专用凭据写入 0600 文件，终端只显示文件位置。省略 `--allow-text-delegation` 时只有对话，不自动允许内部派单。高级选项 `--bot BOT_ID` 可以固定目标；省略时跟随主 Bot。

Codex 的 MCP 配置：

```toml
[mcp_servers.openbot]
command = "node"
args = ["/absolute/openbot/integrations/mcp.mjs", "--credentials", "/private/openbot-codex.json"]
```

Claude Code 的 `.mcp.json` 配置：

```json
{
  "mcpServers": {
    "openbot": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/openbot/integrations/mcp.mjs", "--credentials", "/private/openbot-claude.json"]
    }
  }
}
```

为 Claude 单独创建 `claude-owner` 入口与凭据文件，便于单独撤销。配置方式依据 [OpenAI Docs](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) 与 [Claude Code 官方文档](https://code.claude.com/docs/en/mcp)。实际 Codex CLI 已用一次运行配置验证，不修改用户全局配置；Claude Code 客户端尚未实测。

无人值守的 Codex CLI 若拒绝未预授权的 MCP 工具，可按官方配置为这四个工具逐一设置 `mcp_servers.openbot.tools.<工具名>.approval_mode="approve"`，保留 `enabled_tools` 白名单与其他工具默认询问。它只允许调用网关，不批准 OpenBot 的屏幕动作。不要把桌面内部模型名直接当作 CLI 可用模型；此次使用 CLI 默认模型和现有登录认证。

| 工具 | 行为 |
| --- | --- |
| `openbot_status` | 查看此入口和当前实际目标 Bot |
| `openbot_submit` | 交办任务，返回持久请求 ID |
| `openbot_result` | 查询原任务进度与真实结果，不重新执行 |
| `openbot_cancel` | 停止原任务及其未完成子任务 |

提交参数为 `conversation_id`、`request_id`、`text`。同一逻辑任务重用 `request_id`，内容和会话必须一致；不确定是否提交成功时读取原回执，不换 ID 重做。后续查询、取消使用返回的 `request.id`。MCP 参数不能选择用户身份、目标 Bot、模型或执行器。

## 飞书

采用官方 SDK 的应用机器人长连接，支持接收和回复文本，不是只发送消息的自定义 Webhook。先在飞书应用中启用机器人、消息权限与 `im.message.receive_v1` 事件，选择长连接；管理员和应用可见范围仍需在飞书侧配置。参考[官方 SDK](https://github.com/larksuite/node-sdk)。

为 `feishu` 创建独立入口，`--user` 使用允许的 sender `open_id`，多个用户重复指定 `--user`。运行适配器时配置：

```text
OPENBOT_NODE_URL
OPENBOT_INTEGRATION_TOKEN        专用飞书入口凭据，不是节点管理凭据
OPENBOT_FEISHU_APP_ID
OPENBOT_FEISHU_APP_SECRET
OPENBOT_FEISHU_ALLOWED_USERS     允许的 open_id，逗号或空格分隔
```

```bash
node integrations/channels/feishu.mjs run
```

私聊要求 sender 名单。群聊额外配置 `OPENBOT_FEISHU_ALLOWED_GROUPS` 和 `OPENBOT_FEISHU_BOT_OPEN_ID`，只有名单内用户在允许的群中 @ 本机器人时才处理。忽略机器人消息和不支持的附件。回到原消息回复，不混用其他会话。

## 微信 ClawBot

采用 [Tencent 公开的 iLink 协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md) 做文本适配，不引入 OpenClaw 内核。兼容参考固定 2.4.10，OpenBot 自身版本另行标识。

```bash
node integrations/channels/weixin.mjs login
```

此命令显示官方二维码链接，等待用户在微信里确认，再将账号凭据保存到私有目录；默认 `~/.openbot/integrations/weixin`，可用 `OPENBOT_WEIXIN_DIR` 指定。成功后终端只显示用于配置的 `ownerId`，用它作为 `--user` 创建 `weixin` 入口，不需要打开含 token 的凭据文件。配置 Node 地址和专用接入凭据后启动：

```bash
node integrations/channels/weixin.mjs run
```

默认只接受扫码的 owner；新增用户需同时加入适配器 `OPENBOT_WEIXIN_ALLOWED_USERS` 与 Node 入口的允许名单。每个微信账号使用独立目录。本预览仅处理文字私聊，尚不处理媒体、群聊、验证码和跨机房二维码重定向；遇到这些状态明确停止。会话过期暂停并要求重新登录。

状态查询使用长轮询；有限的网络错误只查询原二维码，不重新发起登录。官方消息编号可能是 uint64，适配器从 JSON 原始整数词元保留精确编号后再去重，不使用已经被 JavaScript 舍入的数字。

## 外部任务使用浏览器（开发预览）

管理员需另行创建带 `--allow-browser-delegation` 的入口，Node 同时使用 `--with-integrations --with-browser`，并已连接受信任的桌面控制会话。文字委派授权与浏览器委派授权分开，缺省均关闭。一轮文字与浏览器合计最多两个子任务。

主 Bot 的派单先请求 `delegation` 审批；执行 Bot 的每次屏幕修改继续请求独立的 `screen` 审批。外部调用者没有批准工具，入口凭据不能调用 Node 管理、审批或屏幕接口。目标、配置、主脑身份、连接或权限变化时重新核查；取消能停止本轮子任务，即使控制租约已失联。

后端复用既有 Node 队列、ScreenManager、动作账本和接管协议。首次开屏审批不要求尚未存在的输入版本；已存在屏幕的输入仍严格校验旧帧。排队导航在真正发出前复核权限。

云端实测已通过两家模型与两个实际 Chromium、独立派单/开屏审批、接管和旧输入拒绝。审批由验收控制器完成；已安装 Mac App 未替换，外部任务列表、关系图与新审批接线仍需和界面工作线整合，不能计作最终 App 验收。

## 权限与长期运行

- 专用入口凭据不能管理节点、浏览器、其他入口或 Bot 配置。撤销：`node node/integration-cli.js revoke --id codex-owner`。
- 一个入口凭据代表受信任适配器，持有它的人可查看或取消该入口的任务。因此 MCP 按调用者独立建入口；渠道 sender 只能来自官方事件，不能来自消息正文。
- 会话按入口、用户、会话与实际 Bot 隔离；不会自动带入桌面私聊、摘要、记忆或文件。主 Bot 仍保留自己的人设。
- 主 Bot 开启工具且入口显式授权后，一轮最多两个 API 子任务，各用自己的模型与 Harness。文字子任务没有工具，浏览器子任务只操作自己的屏幕，均不能递归派单。
- 浏览器操作只在上述开发预览的独立授权通道内进行；CLI、Bot 管理和文件操作继续拒绝。
- 接受消息前持久保存回执；重启将未完成任务标记中断，不自动重放。渠道恢复查询原任务；出站发送状态不明时记 `unknown`，不自动重发。
- 渠道单条回复显示最多 1800 个 Unicode 字符，长结果提示回 OpenBot 查询；这是本预览的产品限制。出站有有限超时，不靠重复发送恢复不明状态。
- 存储失败会停止执行并拒绝新任务，不把无法保存的操作当成功。原始消息与账号凭据只保存在私有数据目录，不进入公开文档或源码。
- 当前内核与协议夹具通过，实际 Codex、微信与隔离云双屏另有回执；飞书应用与 Claude Code 客户端仍未实测。手机同 Wi-Fi 连 Mac 是后续入口整合，见[Mac 优先交接](mac-local-first-handoff.md)。

## 开发检查

```bash
npm test
npm run test:integrations
```

集成测试含官方 SDK stdio → 真实 Node → 主 Bot 工具循环 → 两个 HTTP 模型夹具 → 汇总，另测权限、会话隔离、重复请求、取消、重启、磁盘失败和渠道协议。全部使用独立临时目录，没有真实收费模型或消息发送。

独立的真实云验收与上述自动测试分开记录，见[验收记录](external-integrations-verification.json)。

## Grok Bot 参考的边界

外部智能体调用常驻 Bot 是可行的组合方式，已有[社区 Grok Bot MCP 桥接](https://github.com/quabug/grok-bot-mcp#agent-bridge)。该项目通过邮箱与 Grok Bot 端转发协调任务，不代表官方已向所有客户端提供开箱即用的远程派单 API。OpenBot 对外接入使用自己的运行时与权限记录，不调用私有 Grok Bot 接口，也不将 Grok Build 编程执行器与 Grok Bot 常驻实体混为同一入口。
