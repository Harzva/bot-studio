// Shared by the desktop settings and the static product page. Keep the public copy in sync.
(function (root) {
  'use strict';
  function scenario(id, name, description, status, instruction, action, en) {
    return { id, name, description, status, instruction, action,
      english: { name: en[0], description: en[1], status: en[2], instruction: en[3] } };
  }
  root.BotAsScenarios = [
    { id: 'subagent', label: 'Subagent', zh: '子智能体', en: 'Subagent', interaction: '支持 MCP Apps 的主客户端可显示子任务卡，刷新进度、查看结果或申请取消。其他客户端可用任务 ID 查询。',
      interactionEn: 'MCP Apps hosts can show a task card to refresh status, read results or request cancellation. Other clients can query the task ID.', scenarios: [
      scenario('codex', 'Codex', '把专项任务交给指定 Bot，在 Codex 里接着工作。', '本机派单桥', '将 openbot-mcp 添加到 Codex。按名称查找 Bot，派单后按原请求 ID 查看进度和结果。', 'codex',
        ['Codex', 'Delegate a task to a specialist Bot from Codex.', 'Local dispatch bridge', 'Add openbot-mcp to Codex. Look up the Bot by name, submit a task, then use its original request ID to follow the result.']),
      scenario('gemini', 'Gemini CLI', '让 Gemini 在需要时请桌面 Bot 协作。', '协议兼容 · 待联测', '将本机 openbot-mcp 注册为 stdio MCP 服务，再从 Gemini CLI 查找并调用指定 Bot。', 'gemini',
        ['Gemini CLI', 'Bring a desktop Bot into a Gemini CLI task.', 'Compatible · client test pending', 'Register openbot-mcp as a local stdio MCP server in Gemini CLI, then find and call a Bot by name.']),
      scenario('antigravity', 'Antigravity', '让 Antigravity 在需要时请桌面 Bot 协作。', '协议兼容 · 待联测', '将本机 openbot-mcp 配置写入 ~/.gemini/config/mcp_config.json，或运行 agy mcp add 注册，再从 Antigravity 按名称查找并调用指定 Bot。', 'antigravity',
        ['Antigravity', 'Bring a desktop Bot into an Antigravity task.', 'Compatible · client test pending', 'Add local openbot-mcp to ~/.gemini/config/mcp_config.json or register it with agy mcp add, then find and call a Bot by name from Antigravity.'])
    ] },
    { id: 'api', label: 'Chat API', zh: '聊天与消息', en: 'Chat & messaging', interaction: '聊天窗口和消息控件由客户端提供。使用 Chat Completions 时，客户端负责显示 Bot 的文字回复。',
      interactionEn: 'The client supplies the chat interface. With Chat Completions, it displays the text reply from the Bot.', scenarios: [
      scenario('chatbox', 'Chatbox', '在熟悉的聊天窗口里和自己的 Bot 对话。', '协议兼容 · 待联测', '发布 Bot 并开启 OpenAI Chat。在 Chatbox 添加 OpenAI 兼容提供商，填入调用密钥和发布 ID。核对请求地址只含一次 /v1/chat/completions。', 'chat',
        ['Chatbox', 'Chat with your Bot in your usual chat window.', 'Compatible · client test pending', 'Publish your Bot and enable OpenAI Chat. Add a compatible provider in Chatbox with the caller key and publication ID. Check that the final URL contains /v1/chat/completions exactly once.']),
      scenario('cherry-studio', 'Cherry Studio', '把已发布的 Bot 加入聊天客户端的模型列表。', '协议兼容 · 待联测', '在 Cherry Studio 添加 OpenAI 兼容提供商，按发布设置填写服务地址和调用密钥，手动添加以发布 ID 命名的模型。', 'chat',
        ['Cherry Studio', 'Add a published Bot to the model list in your chat client.', 'Compatible · client test pending', 'Add an OpenAI-compatible provider in Cherry Studio. Use the service URL and caller key from publication settings, then add the publication ID as a model.']),
      scenario('feishu', '飞书', '把群聊或私聊消息交给为这条连接选定的 Bot。', '内置消息渠道', '在飞书连接中配置应用、选择 Bot，按需要设置允许访问的用户和群聊。此入口使用飞书消息渠道。', 'feishu',
        ['Feishu', 'Route private or group messages to the Bot assigned to this connection.', 'Built-in channel', 'Open Feishu connections, configure the app and target Bot, and choose who can use it. This route uses the native Feishu channel.']),
      scenario('clawbot', '微信 ClawBot', '在个人微信里给选定的 Bot 发消息。', '内置消息渠道', '进入微信 ClawBot 设置，扫码绑定微信并选择接收消息的 Bot。', 'weixin',
        ['WeChat ClawBot', 'Message a selected Bot from your personal WeChat.', 'Built-in channel', 'Open WeChat ClawBot settings, pair your account by QR code, and select the Bot that receives messages.']),
      scenario('wechat-kf', '微信客服', '让客服会话调用 Bot 准备答复。', '待接入', '此场景需要企业微信的微信客服接收消息、关联会话并回传回复。目前没有内置连接器。', '',
        ['WeChat Customer Service', 'Use a Bot to prepare replies in customer conversations.', 'Adapter needed', 'This scenario needs a WeCom customer service adapter to receive events, map conversations and send replies. There is currently no built-in connector.'])
    ] },
    { id: 'agent-api', label: 'Agent API', zh: '任务与分享', en: 'Tasks & sharing', interaction: '业务 App 可用任务 ID 接入查询、结果和取消按钮；启用 AG-UI 观察后，还可显示进度事件。',
      interactionEn: 'Applications can bind status, result and cancellation controls to the task ID. Optional AG-UI observation supplies progress events.', scenarios: [
      scenario('friends', '好友调用', '让朋友使用你发布的 Bot，单独管理每个人的权限。', '可配置', '为每位朋友创建独立调用凭据，设置限额或到期时间。异地使用时提供对方可达的服务地址。', 'grants',
        ['Friend access', 'Share a Bot with a friend and manage their access independently.', 'Configurable', 'Create a caller credential per person, set limits or expiry, and provide a reachable service URL for remote use.']),
      scenario('subscription', '朋友订阅', '让朋友按期续订同一个 Bot。', '订阅规划', '目前可用独立凭据和有效期管理一段时间的访问。自动续订、收款与订阅管理仍属规划。', 'grants',
        ['Friend subscriptions', 'Let friends renew access to a Bot over time.', 'Planned', 'Today, caller credentials with expiry provide time-limited access. Automatic renewal, billing and subscription management are planned scenarios.']),
      scenario('workflow', '工单与自动化', '让业务系统交办任务，稍后按单号取回结果。', '原生任务 API', '发布 Bot，给业务系统签发可调用凭据。提交后保存请求 ID，凭同一 ID 查询状态和结果。', 'service',
        ['Tickets & automation', 'Submit work from a business system and retrieve the result later.', 'Native task API', 'Publish a Bot and issue a caller credential. Save the request ID on submission and use it to look up status and results.'])
    ] },
    { id: 'mcp', label: 'MCP', zh: 'MCP 服务', en: 'MCP service', interaction: '本机 stdio 桥提供可交互的目录卡和任务卡。远程发布地址提供任务工具，客户端可用结果自行绘制界面。',
      interactionEn: 'The local stdio bridge provides interactive directory and task cards. Remote publications expose task tools whose results can be rendered by the client.', scenarios: [
      scenario('apps', 'MCP Apps 宿主', '在支持界面的宿主里查看 Bot 目录和任务卡。', '本机 stdio', '通过本机 openbot-mcp 接入支持 MCP Apps 的宿主。工具声明界面资源，宿主负责显示并转发卡片操作。', 'bridge',
        ['MCP Apps hosts', 'View the Bot directory and task cards inside a UI-capable host.', 'Local stdio', 'Connect a host with MCP Apps support to local openbot-mcp. Tools declare UI resources and the host renders them and forwards card actions.']),
      scenario('remote', '远程 MCP 客户端', '从另一个支持 MCP 的应用调用已发布的 Bot。', 'Streamable HTTP', '发布 Bot 并启动服务，将该 Bot 的 MCP 地址和独立 Bearer 凭据填入客户端。远程发布提供任务工具。', 'service',
        ['Remote MCP clients', 'Call a published Bot from another MCP application.', 'Streamable HTTP', 'Publish a Bot, start the service, and give the client the MCP endpoint and its own Bearer credential. This endpoint exposes task tools.'])
    ] },
    { id: 'tool', label: 'Tool', zh: '工具直调', en: 'Direct tools', interaction: '工具返回结构化数据。接入应用可以把搜索结果做成可点的列表，把网页内容显示在阅读视图里。',
      interactionEn: 'Tools return structured data. The calling application can render clickable search results or a reader view.', scenarios: [
      scenario('search', '资料检索', '让工作流按关键词检索网页。', '按权限开放', '在发布的工具权限中启用 web_search，再给指定调用者授予搜索权限。', 'tools',
        ['Web research', 'Search the web by keyword from a workflow.', 'Grant required', 'Enable web_search for the publication, then grant search access to this caller.']),
      scenario('read', '网页阅读', '把指定网页的内容交给下游应用处理。', '按权限开放', '在发布的工具权限中启用 web_read，再给调用者授予读取权限。', 'tools',
        ['Web reading', 'Read a page for use in a downstream application.', 'Grant required', 'Enable web_read for the publication, then grant read access to this caller.'])
    ] }
  ];
})(globalThis);
