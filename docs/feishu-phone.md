# 飞书电话提醒

状态（2026-10-23）：独立源码候选，基于正式主线 `ad34688e97340643527d3039afb189670c4de353`，分支 `codex/feishu-phone-20261023`。已接入本机个人聊天的 Legacy/DSH 工具策略与现有飞书管理器；未安装到正式 App，未完成真实飞书租户或电话接听验收。本机尚无飞书连接凭据。正式 App 安装窗口当前由 MAGPIE-UPGRADE 任务持有，本候选不覆盖它；合流时保留其最新主线增量。

## 能力

OpenBot 负责思考与执行，飞书企业自建应用机器人负责消息入口和通知出口。已有长连接将允许用户的文字交给绑定的本机 API Bot，再把结果发回飞书。本增量直接复用官方 SDK，无需新增 MCP 服务、公网回调或消息平台。

电话提醒的链路是：本机 Bot 工具 → 应用机器人发送文字 → 对该机器人刚发出的消息调用 `im.message.urgentPhone` → 飞书通过客户端及电话提醒收件人。需要企业自建应用；只有群 Webhook 地址不能替代 App ID / App Secret。

它不接通人与 AI 的实时语音对话，不能向任意电话号码外呼，也不能自定义电话语音或取得接听状态。电话加急会消耗企业额度；折叠会话等飞书限制仍适用。`accepted` 仅表示接口受理，不证明手机响铃、接听或消息已读。

官方依据：[电话加急 API](https://open.feishu.cn/document/server-docs/im-v1/buzz-messages/urgent_phone)、[机器人类型](https://open.feishu.cn/document/client-docs/bot-v3/bot-overview)、[官方 SDK](https://github.com/larksuite/node-sdk)。

## 应用配置与真实验收

1. 在飞书开放平台创建或选用企业自建应用，启用机器人。配置发消息权限（例如 `im:message:send_as_bot`）、`im:message.urgent:phone`；双向聊天继续订阅 `im.message.receive_v1` 和相应消息接收权限，以后台当次要求为准。发布应用版本并将测试用户加入可用范围。
2. 在 OpenBot 已有「设置 → 应用连接 → 飞书」填写 App ID / App Secret，绑定本机 API Bot，填写该应用下测试用户的 open_id，测试凭据并手动连接。密钥只填本机设置，不提交到源码或聊天。凭据测试不证明加急权限或额度可用。
3. 安装本候选增量后，在绑定 Bot 的本机个人聊天里要求「给已允许的飞书用户发送电话提醒，内容：……」。Bot 先调用 `feishu_phone_targets`，取得连接、修订和允许的收件人，再调用 `feishu_phone_notify`。现有宿主确认流程展示收件人和内容。
4. 核对文字消息到达、手机实际响铃、用户接听反馈和接口回执，分别记录。没有真实反馈不能标作实拨成功。先只测试自己的账号；收件人和内容必须明确。

远程飞书入站仍保持现有隔离文字网关，不自动开放私人文件、记忆、电脑控制或本机电话工具。CLI/ACP 执行器和空间内 Bot 没有新增电话权限。电话工具没有新增 renderer 控件。

## 独立 CLI

安装窗口被占用时，可以用同一适配模块独立联调，无需替换运行中的 App。凭据由调用进程的环境注入：

```text
OPENBOT_FEISHU_APP_ID
OPENBOT_FEISHU_APP_SECRET
OPENBOT_FEISHU_ALLOWED_USERS       允许的 open_id，逗号或空白分隔
OPENBOT_FEISHU_PHONE_DIR           绝对路径；独立私有回执目录，0700
```

在候选仓库执行：

```sh
node integrations/channels/feishu-phone.mjs --check
node integrations/channels/feishu-phone.mjs --request /absolute/request.json
```

第一条仅验证凭据；第二条实际发出一条消息并申请电话加急，消耗企业额度。请求文件内容示例（替换收件人）：

```json
{
  "requestId": "phone-reminder-20261023-001",
  "recipientOpenId": "ou_REPLACE_WITH_YOUR_OPEN_ID",
  "text": "OpenBot 电话提醒联调，请查看这条飞书消息。"
}
```

CLI 使用企业应用接口，不要求建立接收事件的长连接；桌面工具要求连接处于已连接状态。CLI 与桌面各使用自己的回执目录；不要从两个入口重复提交同一通知。不要删除回执后重试。

## 回执与恢复

每个应用连接独立记账；`requestId` 必须为 8–64 位字母、数字、下划线或连字符。同一 ID 与同一请求只读回旧回执；改收件人或正文会报冲突。每位接收人每 60 秒最多一个新请求，含失败或未知结果。达到 5000 条后停止接受新请求，保留记录供核查。

跨进程复用现有 `DeliveryStore` 单写锁，先写回执再执行外部动作。超时、中断或结果落盘失败记录 `unknown`；发送消息后、拨号前停止记录 `interrupted` 并保留消息 ID。重启不会补发。禁止通过更换 ID 自动重拨。

`rejected` 表示飞书明确拒绝或目标无效。常见 `providerCode`：230024 加急额度不足；230027 缺少权限；230006 机器人能力未启用；230023 未读加急过多。原始 SDK 报错不回传给模型或 CLI，以免泄露凭据。无明确结果的 HTTP/网络故障保持 `unknown`。

桌面工具绑定宿主提供的当前 Bot 身份，仅允许该 Bot 对应的连接和名单。`connectionRevision` 固定用户确认前所查看的配置；配置变化后拒绝旧请求。断开、移除、配置更新、Bot 失效、关闭或取消均在消息与电话步骤之间重新检查。

## 验证与合流

运行 `npm run test:feishu`。新增用例覆盖官方 SDK 请求构造（HTTP 替身）、消息和电话顺序、名单/跨 Bot/修订限制、批准与拒绝、Legacy/DSH 工具回路、断开和重启去重、并发单写锁、未知结果、无效用户、额度错误及 CLI 预检。网络边界是测试替身，不能代称真实租户验收。

构建快照和源码指纹已纳入 `integrations/channels/feishu-phone.mjs`。合流时只移植本候选文件增量；先跑 UI 基线、专项回归，再按最新 CURRENT 和独占安装规则构建、隔离实际 App 验收、备份与安装。此次未生成 App/DMG，未做实际 App 交互或视觉验收，不声称源码测试替代这些验收。

证据目录：`/Volumes/酷狼/Benchmark/OpenBot/runs/20261023-feishu-phone`。早期测试失败与修复后日志均保留。

最终源码验证：飞书整组37/37；工具/宿主/发布相关180/180；UI149保护项保持。全量core在external-browser关闭处以未处理ABORTED中断，未记录为通过；该模块单独重跑11/11通过，根因未确定。没有全量重跑或整包验收。精确回执见[feishu-phone-verification.json](feishu-phone-verification.json)。
