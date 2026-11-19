# BOT API 与 MCP 服务

OpenBot 设置 → 应用连接 → BOT API 与 MCP 服务。

1. 选择已配置模型的本机 API BOT，创建发布。发布固定到该 BOT，不随主 BOT 切换。
2. 为每个调用方创建独立凭据，选择只读或可调用权限及每分钟配额。令牌只展示一次，关闭后不能找回；丢失时撤销旧凭据并创建新凭据。
3. 启动本机服务，复制此发布的 API 或 MCP 地址。默认仅监听 `127.0.0.1:4818`，端口可在停服时修改。
4. 在客户端的 `Authorization: Bearer <token>` 请求头中设置凭据。MCP 使用 Streamable HTTP；客户端须支持自定义 Bearer 请求头。
5. 页面可查看运行状态、当前进程调用计数、最近任务状态，撤销调用者或停止整个服务。退出 OpenBot 会停止服务及在途任务；重新打开保留配置，默认需手动启动，不会重放中断任务。

## 窄域自动启动（可选）

本机 owner CLI 只提供 `setAutoStart` 自动启动偏好开关；CLI 不能直接启动服务。开启前必须满足：当前只有一个发布、该 Bot 仍可发布、服务已在本机监听默认端口 `4818`，且 AG-UI 观察接口保持关闭。满足条件后写入：

```sh
printf '%s\n' '{"action":"setAutoStart","args":{"publicationId":"<发布ID>"}}' | openbot publication --stdin --json
```

关闭使用严格负载 `{"publicationId":null}`。偏好保存在 `userData/bot-service/auto-start.json`（0600，版本1，仅 `version`、`publicationId`）。Studio 完成启动后只尝试恢复一次；配置缺失或损坏、发布不唯一/不可用、端口漂移或 AG-UI 开启时一律保持关闭，不读取备份、不重试、不额外授权。显式停止服务会先持久化关闭偏好，下次打开不会自动恢复；正常退出只停止监听，不改变该偏好。开启期间拒绝创建另一个发布、修改端口或启用 AG-UI；移除被配置的发布会先清除偏好。`status.autoStart.publicationId` 只显示目标 ID 或 `null`，不包含令牌。

API 示例中的 `<publication>` 与 `<token>` 分别来自发布列表和一次性令牌窗口：

```http
POST /v1/bots/<publication>/requests
Authorization: Bearer <token>
Content-Type: application/json

{"requestId":"order-001","conversationId":"customer-001","text":"请介绍售后流程"}
```

返回 `request.id` 后用 `GET /v1/bots/<publication>/requests/<id>` 查询；取消为 `POST /v1/bots/<publication>/requests/<id>/cancel`，body 为 `{}`。重试提交须保持原 `requestId`、会话和文字，避免重复执行。HTTP 与 MCP 共用请求回执；MCP 工具名为 `openbot_status`、`openbot_submit`、`openbot_result`、`openbot_cancel`，实际可见工具受凭据权限限制。

每个调用者拥有独立会话。外部会话使用该 BOT 的人设与模型配置，不自动带入桌面私人聊天、记忆、附件、技能或工具；当前桌面入口仅支持文字。CLI/ACP、工作空间智能体及远端 Node BOT 不在本机发布范围。只读凭据不能提交新任务，也不能查看其他调用者的任务。

飞书、微信与小程序需要各自的消息适配器或后端，将消息转为上述请求；此页面不会自动完成平台授权。不要把服务令牌放进小程序或网页前端。此桌面地址不是公网地址，电脑休眠/退出时不能承担常驻客服。阿里云常驻运行使用独立 `@openbot/bot-service` 模块及既有 OpenBot Node，配合 TLS 反向代理；部署配置与验证方法见模块 `INTEGRATION.md`，本次桌面接入不代表已部署公网服务。

## 实现与维护

- `src/bot-service-manager.js` 是仅工作台主 frame 可调用的拥有者控制层，凭据保存在 `userData/bot-service` 私有目录，API令牌只保存 SHA-256；模型凭据不复制到服务配置。
- 每个 caller 对应一个独立 `ExternalGateway` 固定绑定。主进程用只读 runtime facade 复用现有 `ExternalExecutor`，强制文字模式；不再创建 NodeRuntime 或第二个桌面 Store。
- 官方 MCP SDK 负责协议处理；`@openbot/bot-service` 0.2.0 来自本地独立原型，固定归档位于 `vendor/openbot-bot-service-0.2.0.tgz`。SHA-256：`f94a3882c7986e310444b62a9e579781b9d0cdf3abdd0626cc9f65e694966bc7`。
- 桌面注入可信 `openbotRequest` 函数直接访问网关，配置中的 `https://desktop.openbot.invalid` 只作为稳定路由身份，绝不发送网络请求。公网独立服务仍使用 HTTP Node 适配器；两者共用 HMAC 句柄、隔离命名空间、鉴权和撤权。
- MCP SDK 1.32.1 和 Zod 4.6.7 的 MIT 许可随生产依赖保留。模块为用户自有私有代码，没有发布 npm。
- 配额为服务进程内每 caller 每分钟的操作次数，查询也计数；重启重新计数。`metrics` 仅存计数/时间，不含令牌、输入或输出。持久回执和会话由网关管理，配置损坏时关闭入口，不自动回退可能恢复旧授权的备份。

测试入口：`npm run test:bot-service`、`npm run test:bot-service-ui`。真实 GUI 与包的结果、源码摘要和部署边界见 `bot-service-verification.json`。

## 可选 AG-UI 观察接口

0.12.6 独立候选使用 `@openbot/bot-service` 0.3.0。设置页新增“启用 AG-UI 观察接口”，旧配置默认关闭；仅服务停止时可改。启用并启动后，发布列表显示可复制的 AG-UI 地址。API/MCP 仍负责提交和取消；AG-UI 只观察已提交的原请求，不接收私人历史或新任务。原组件、配色和布局保留。

该地址为 `POST /v1/bots/<publication>/ag-ui/observe`，Bearer 使用同一调用者凭据，要求 `bot:read`。请求为协议1.0的 RunAgentInput，`messages: []`、`forwardedProps.openbot: {operation: "observe", requestHandle: "<原request.id>"}`。官方 core/encoder/client 固定1.0.3；完整字段、终态、配额和回滚契约见 vendored 模块的 `AG-UI.md`。它是明确的 OpenBot 观察扩展，不能宣称完整多轮 AG-UI 会话或内部全端接线。

默认每5秒读取、每调用者/发布1条流、单流5分钟，全局32条，查询继续计配额。观察超时、断线或429不会取消或重跑任务；新观察run或原result按同一句柄对账。消费者必须读取 `outcome.type=cancelled`，不能把所有 RUN_FINISHED 显示成成功；任务与连接状态须分开。停服再关闭开关可退回原 API/MCP，关闭时移除新增设置字段，回退旧二进制前先完成这两步。模块归档标识与实际候选验收另见 `ag-ui-service-verification.json`。

## 公开网页工具（按发布启用）

先在既有设置发布一个已绑定 Pi 或 legacy 的研究 Bot，保留默认的文字调用凭据。使用本机 owner CLI 更新该发布；旧发布默认关闭工具。选择已保存的 DeepSeek 官方连接作为网页工具后端，它可以不同于 Bot 的模型连接。此设置只引用已有配置，不读取浏览器登录态，也不把供应商密钥交给调用方。

```sh
printf '%s\n' '{"action":"status"}' | openbot publication --stdin --json
printf '%s\n' '{"action":"setWebPolicy","args":{"publicationId":"<发布ID>","expectedRevision":0,"profileId":"<DeepSeek官方连接ID>","modelTools":["web_search","web_read"],"directTools":[]}}' | openbot publication --stdin --json
```

使用原 requests 提交自然语言。已完成回执可能包含 `request.sources`，其中每项来自本轮成功工具响应；正文里的模型链接不算服务核验。未使用工具或结果为空时没有来源。只开放工具名单中的操作，不能授权桌面私有上下文。未支持工具的执行器不会自动切换。

工具直调用途不同：先在该发布设置 `directTools`，再用 owner CLI 创建仅含指定工具的凭据。只直调的凭据不能提交 Bot 任务。输出中的 token 只展示一次，请直接存入受保护的凭据存储。

```json
{"action":"grant","args":{"publicationId":"<发布ID>","name":"research-client","directTools":["web_search"],"requestsPerMinute":30}}
```

HTTP：`POST /v1/bots/<发布ID>/tools/web_search`，参数 `{"query":"HTTP semantics RFC"}`；`web_read` 参数为 `{"url":"https://www.rfc-editor.org/rfc/rfc9110"}`。MCP 在原发布地址按授权显示 `web_search` 和 `web_read`。两者返回同样的结构化数据、都不调用模型。独立 Search/Fetch 有供应商用量；超时没有自动重试。

撤销时以最新 `expectedRevision` 更新名单，或使用原「撤销调用者」。撤销会中止受影响的旧运行；撤掉直调工具后，旧凭据失去相应 scope，重新开放发布也不会恢复它。首次给旧配置加权限前保留可核回退；若回退到不识别工具策略的旧版，应先完整退出并使用原版本配置，不要手改运行中的资料。

## 在 OpenAI Agent 中调用审稿 Bot

先将审稿 Bot 发布为固定服务，给每个好友发独立的可调用凭据。为这个发布选择可用的网页搜索和读取权限，核对审稿所需材料已通过该发布的输入路径提供。外部请求使用发布的 Bot 人设和模型。桌面私人记忆、附件及工具维持现有访问边界。

- **有出处的审稿**可以把发布的 Streamable HTTP MCP 地址配置到好友的 Agent。主 Agent 用 `openbot_submit` 交办，再用 `openbot_result` 按返回的 `request.id` 取结果。可在主 Agent 中包装成名为 `review_manuscript` 的函数工具。返回正文、同一 Run 句柄和 `request.sources`。没有已核实的来源时，保留待核实状态。
- **纯文字审稿**可以使用 OpenAI SDK 的 Chat Completions。启用发布端的 OpenAI Chat 兼容入口，`baseURL` 使用服务根地址加 `/v1`，`apiKey` 填独立调用令牌，`model` 填发布 ID。Chat 返回正文和 `X-OpenBot-Run-Id`；结构化来源可凭同一个句柄从原生结果端点读取。提交结果不明时，先查询回执，或保持原 `Idempotency-Key` 与请求内容重试。
- **使用 OpenAI Responses 的好友**可在 OpenAI 请求中配置本发布的远程 MCP。Bot Studio 自身的 `/v1/responses` 兼容服务属于另一个接口目标。外网使用前，发布者要提供好友可达的 HTTPS 服务和在线运行端。

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: process.env.BOT_STUDIO_OPENAI_BASE_URL,
  apiKey: process.env.BOT_STUDIO_REVIEW_TOKEN,
  maxRetries: 0,
});

export async function reviewManuscript(text, operationId) {
  const { data, response } = await client.chat.completions.create({
    model: process.env.BOT_STUDIO_REVIEW_PUBLICATION,
    messages: [{ role: 'user', content: text }],
  }, { headers: { 'Idempotency-Key': operationId } }).withResponse();
  return { text: data.choices[0].message.content, runId: response.headers.get('X-OpenBot-Run-Id') };
}
```

评审结果应区分参考文献核实、行文修改建议和模拟审稿意见。逐条提供可核对的 DOI 或出版方页面，并标明核实状态。指出可定位的模板化措辞、衔接或证据问题。将模拟审稿意见标为模拟，保留作者自己的判断和修改选择。
