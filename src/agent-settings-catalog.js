'use strict';

// A reviewed directory shared by discovery and execution. Model arguments can
// select an action, never a channel, method, identity or executable path.
const string = (description, maxLength = 160) => ({ type: 'string', description, maxLength });
const choice = (description, values) => ({ type: 'string', description, enum: values });
const boolean = description => ({ type: 'boolean', description });
const integer = (description, minimum = 0, maximum = Number.MAX_SAFE_INTEGER - 1) => ({ type: 'integer', description, minimum, maximum });
const botId = { ...string('现有 BOT 的 ID；通过 settings_describe domain=targets 查询。', 80), pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$' };
const id = string('先从状态目录读取的条目标识。', 80);
const list = description => ({ type: 'array', description, maxItems: 500, uniqueItems: true, items: string('访问名单中的标识。', 160) });
const shape = (properties = {}, required = [], minProperties) => ({ type: 'object', properties, required, additionalProperties: false,
  ...(minProperties === undefined ? {} : { minProperties }) });
const row = (id, domain, title, channel, schema = shape(), options = {}) => ({ id, domain, title, channel,
  operation: 'read', sensitive: false, argsSchema: schema, ...options });
const write = { operation: 'write', sensitive: true };
const bot = shape({ botId }, ['botId']);
const entry = shape({ id }, ['id']);
const startup = '启动的是持久连接，状态以回读为准；connecting 不等于 connected。';
const proposalId = { ...string('workspace.execution-propose 返回的原提案 ID。', 36),
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' };
const workspaceExecution = { access: 'primary-personal', delegate: 'workspace-execution' };
const CREATION_PAGE_SIZE = 8;
const manualExecutorId = { ...string('人工创建目录中的确切执行器 ID。', 100), pattern: '^(?!auto$)[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$' };
const creationRows = [
  row('bot.creation-options', 'execution', '创建 BOT 时可选的执行器与可用状态', 'bots:creation-options',
    shape({ executorId: manualExecutorId, offset: integer('从 nextOffset 继续读取。'),
      limit: integer('每页条目数，默认 8。', 1, CREATION_PAGE_SIZE) }),
    { note: '与人工创建目录同源。可按确切 ID 查询，或用 nextOffset 逐页读取。available 表示可选；认证与真实任务状态以执行器回执为准。' }),
  row('bot.create-with-executor', 'bot', '使用选定的执行器创建 BOT', 'bots:create',
    shape({ name: { ...string('BOT 显示名称。', 40), pattern: '\\S' },
      executorId: manualExecutorId,
      requestId: { ...string('创建请求的唯一 ID。回查或重试同一请求时复用。', 100), pattern: '^(?!project_bot_[a-f0-9]{64}$)[A-Za-z0-9_-]{1,100}$' },
      persona: string('工作说明或角色设定。', 8000), model: string('执行器支持的模型 ID。', 120),
      transport: choice('只有显式指定 Codex 账号时使用 appserver。', ['appserver']),
      codexHomeId: { ...string('已登记的 Codex 账号 ID。与 appserver 一起提供。', 12), pattern: '^[a-f0-9]{12}$' } },
    ['name', 'executorId', 'requestId']), { ...write, note: '仅接受 bot.creation-options 中的可用执行器 ID。宿主重新核对可用性并回传实际保存的绑定。' }),
  row('cli.adapter-import', 'execution', '打开本机智能体适配器导入与审核', 'agents:adapter-import', shape(),
    { ...write, note: '由用户通过系统窗口选择 JSON 并确认适配器摘要。已保存的更新可能需要正常重启才能生效。' })
];
const workspaceRows = [
  row('workspace.execution-read', 'workspace', '查询下一轮个人会话的只读工作目录与当前 Vault 的可用目录', null, shape(), workspaceExecution),
  row('workspace.execution-propose', 'workspace', '预览下一轮个人会话的只读工作目录选择', null,
    shape({ rootId: { ...string('workspace.execution-read 返回的已登记目录 ID。', 128), pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' },
      expectedRevision: { ...string('workspace.execution-read 返回的 snapshot.revision。', 128), minLength: 1 } }, ['rootId', 'expectedRevision']),
    { ...workspaceExecution, operation: 'write', note: '只创建待审核提案。' }),
  row('workspace.execution-apply', 'workspace', '确认并保存下一轮个人会话的只读目录', null,
    shape({ proposalId }, ['proposalId']), { ...workspaceExecution, ...write, note: '保存后等待下一轮个人会话使用。使用原提案 ID 回查。' }),
  row('workspace.execution-status', 'workspace', '使用原提案 ID 回查工作目录选择与使用状态', null,
    shape({ proposalId }, ['proposalId']), workspaceExecution)
];
const rows = [
  row('appearance.read', 'appearance', '外观：主题、界面语言、聊天字体与字号 / appearance theme language chat font size typography', 'appearance:get'),
  row('appearance.theme', 'appearance', '设置主题：深色、浅色、跟随系统 / dark light system theme', 'appearance:set',
    shape({ theme: choice('界面主题。', ['system', 'light', 'dark']) }, ['theme']),
    { operation: 'write', argument: 'theme', readback: 'appearance.read' }),
  row('appearance.language', 'appearance', '设置界面语言：中文、英文 / language Chinese English', 'appearance:set-language',
    shape({ language: choice('界面语言；requiresRestart=true 表示保存成功但需正常重启后生效。', ['system', 'zh-CN', 'en']) }, ['language']),
    { operation: 'write', argument: 'language', readback: 'appearance.read' }),
  row('appearance.chat-typography', 'appearance', '设置聊天字体与字号 / chat font size typography', 'appearance:set-chat-typography',
    shape({ chatFont: choice('聊天字体：跟随系统、苹方、衬线、等宽 / system PingFang serif monospace。', ['system', 'pingfang', 'serif', 'mono']),
      chatFontSize: { ...integer('聊天字号（像素）/ chat font size in pixels。', 13, 20), enum: [13, 14, 15, 16, 18, 20] } }, ['chatFont', 'chatFontSize']),
    { operation: 'write', readback: 'appearance.read', note: '设备全局聊天偏好，保存后立即生效；先回读当前值，保留未要求修改的字体或字号。 / Device-wide chat preferences apply immediately; read current values first and preserve the field the user did not ask to change.' }),
  row('executors.list', 'execution', '可用执行器与运行环境 / executor harness CLI ACP', 'executors:list'),
  row('executors.inspect', 'execution', 'BOT 执行器、当前绑定版本与任务状态 / executor binding revision', 'executors:inspect', bot, { argument: 'botId' }),
  row('executors.configuration', 'execution', 'ACP 原生模型选项与初始化状态 / native session model options', 'executors:configuration', bot, { argument: 'botId' }),
  row('executors.initialize', 'execution', '初始化 ACP 配置会话 / initialize configuration', 'executors:initialize',
    shape({ botId, expectedRevision: integer('先读取执行器绑定版本。') }, ['botId', 'expectedRevision']),
    { ...write, readback: 'executors.configuration', readbackFields: ['botId'] }),
  row('executors.switch', 'execution', '更新 BOT 当前执行器的模型 / update fixed executor model', 'executors:switch',
    shape({ botId, expectedRevision: integer('先读取执行器绑定版本；不是 BOT 配置版本。'),
      executorId: { ...string('executors.list 返回的执行器 ID。'), pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$' },
      requestId: { ...string('本次切换的唯一请求 ID；重试同一次请求必须复用。'), pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$' },
      model: string('当前固定执行器支持的模型 ID。'), transport: choice('如提供，必须与当前固定绑定一致。', ['cli', 'acp', 'appserver']) },
    ['botId', 'expectedRevision', 'executorId', 'requestId']),
    { ...write, readback: 'executors.inspect', readbackFields: ['botId'], note: '执行器及其入口在创建时固定；这里只能修改当前执行器的模型。忙碌的 BOT 不能修改。' }),
  row('supervision.read', 'permissions', 'BOT 监督权限与权限版本 / supervision permissions', 'supervision-permission:get', bot),
  row('supervision.update', 'permissions', '修改 BOT 监督权限 / supervision permission grant revoke', 'supervision-permission:set',
    shape({ botId, enabled: boolean('开启或关闭监督授权。'), expectedRevision: integer('supervision.read 返回的权限版本。') }, ['botId', 'enabled', 'expectedRevision']),
    { ...write, readback: 'supervision.read', readbackFields: ['botId'] }),
  row('feishu.status', 'connections', '飞书连接、应用、BOT 绑定与访问名单 / Feishu Lark', 'feishu:status'),
  row('feishu.save', 'connections', '保存飞书应用连接和访问名单 / Feishu credentials users groups', 'feishu:save',
    shape({ id, name: string('连接名称。', 80), appId: { ...string('飞书应用 App ID。', 20), pattern: '^cli_[0-9a-fA-F]{16}$' },
      appSecret: string('用户提供的 App Secret；结果不会回显。更新时省略保留原值。', 512), botId,
      botOpenId: string('群聊所需机器人的 open_id；不用群聊时可省略。'), allowedUsers: { ...list('允许访问的用户 open_id，至少一项。'), minItems: 1 },
      allowedGroups: list('允许访问的群聊 ID。') }, ['name', 'appId', 'botId', 'allowedUsers']),
    { ...write, readback: 'feishu.status', note: '更新完整连接配置；先读状态并保留未要求修改的字段。保存会停止原连接，再明确调用 connect。' }),
  ...['probe', 'connect', 'disconnect', 'remove'].map((operation, index) => row('feishu.' + operation, 'connections',
    ['检查飞书凭据 / test Feishu', '连接飞书 / connect Feishu', '断开飞书 / disconnect Feishu', '移除飞书连接 / remove Feishu'][index],
    'feishu:' + operation, entry, { ...(operation === 'probe' ? { operation: 'read', sensitive: true } : { ...write, readback: 'feishu.status' }),
      ...(operation === 'connect' ? { note: startup } : {}) })),
  row('bot-service.status', 'connections', 'BOT API / MCP 服务、发布记录、调用授权状态', 'bot-service:status'),
  row('bot-service.configure', 'connections', '设置 BOT API / MCP 服务端口 / port', 'bot-service:configure',
    shape({ port: integer('本机监听端口，先停止运行中的服务。', 1024, 65535) }, ['port']), { ...write, readback: 'bot-service.status' }),
  row('bot-service.publish', 'connections', '选择要发布为 API / MCP 服务的 BOT', 'bot-service:publish', bot, { ...write, readback: 'bot-service.status' }),
  row('bot-service.revoke', 'connections', '撤销 API / MCP 调用授权 / revoke grant', 'bot-service:revoke',
    shape({ grantId: id }, ['grantId']), { ...write, readback: 'bot-service.status' }),
  row('bot-service.remove', 'connections', '取消 BOT API / MCP 发布 / remove publication', 'bot-service:remove',
    shape({ publicationId: id }, ['publicationId']), { ...write, readback: 'bot-service.status' }),
  ...['start', 'stop'].map(operation => row('bot-service.' + operation, 'connections',
    (operation === 'start' ? '启动' : '停止') + ' BOT API / MCP 服务 / ' + operation,
    'bot-service:' + operation, shape(), { ...write, readback: 'bot-service.status' })),
  row('magpie.status', 'plugins', 'Magpie 插件、模型目录与网关状态 / gateway', 'magpie:status'),
  row('magpie.configure', 'plugins', '配置 Magpie 网关与密钥 / gateway key', 'magpie:configure',
    shape({ gatewayUrl: string('本机 HTTP 网关根地址；由现有管理器验证。', 2048), apiKey: string('网关密钥；结果不会回显。', 16384) }, [], 1),
    { ...write, readback: 'magpie.status' }),
  ...['enable', 'disable', 'sync'].map((operation, index) => row('magpie.' + operation, 'plugins',
    ['启用 Magpie 插件 / enable', '停用 Magpie 插件 / disable', '同步 Magpie 模型目录 / sync models'][index],
    'magpie:' + operation, shape(), { ...write, readback: 'magpie.status' })),
  row('magpie.use-model', 'plugins', '把 Magpie 模型保存为模型连接 / use model', 'magpie:useModel',
    shape({ modelId: string('已同步模型目录中的 ID。') }, ['modelId']), { ...write, readback: 'magpie.status' }),
  row('claude.route-status', 'execution', '检查指定 Bot 的 Claude Code 连接与 Magpie 中的 OpenRouter 模型', 'claude-route:status', bot,
    { access: 'primary-personal', note: '仅检查本机目录，不发送聊天内容。目录可见不代表模型已回复。' }),
  row('claude.route-select', 'execution', '更换或恢复指定 Bot 的 Claude Code 连接', 'claude-route:select',
    shape({ botId, modelId: { ...string('只允许上一步目录中的 OpenRouter Claude 模型，或 native 恢复原连接。', 118),
      pattern: '^(?:native|openrouter/anthropic/claude-(?:haiku|sonnet|opus)-[0-9]+(?:[.-][0-9]+)*(?:-[a-z0-9]+)*)$' },
      selection: { ...string('使用 claude.route-status 返回的 selection，恢复原连接时使用 restore。', 64), pattern: '^[a-f0-9]{64}$' } },
    ['botId', 'modelId', 'selection']), { ...write, access: 'primary-personal', readback: 'claude.route-status', readbackFields: ['botId'],
      note: '先说明新请求及附带的上下文会经本机 Magpie 转到 OpenRouter，可能按用量计费。只改此 Bot 的后续执行，不重试旧任务。' }),
  row('magpie.hub-status', 'connections', '查看 Magpie 模型供应商路由器状态与已接入供应商列表 / Magpie model provider router hub status', 'magpie:hub-summary', shape()),
  row('magpie.provider-upsert', 'connections', '添加或更新模型供应商到 Bot Studio 模型连接并同步进 Magpie 路由器 / add or update model provider in Bot Studio and Magpie router', 'magpie:provider-upsert',
    shape({
      id: { ...string('新建或更新的模型连接/供应商 ID（1-64 位字母数字下划线连字符）。', 64), pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
      name: string('供应商显示名称。', 80),
      baseUrl: string('OpenAI 兼容 HTTP(S) API Base URL（新建时必填；更新已有同源连接时可省略），不能含凭据、查询参数或片段。', 2048),
      apiKey: string('用户明确提供的 API Key（新建或更换地址时必填；更新同源连接时可省略）；不回显。', 16384),
      model: string('默认模型 ID；可省略或留空。', 160),
      syncToMagpie: boolean('是否同步加入本机 Magpie 模型供应商路由池；默认 true。')
    }, ['id']),
    { ...write, readback: 'magpie.hub-status', note: '同时保存至 Bot Studio 模型连接并同步写入本机 Magpie 供应商路由池，随后刷新模型目录；model 可省略，密钥不回显。' }),
  row('magpie.providers-sync', 'connections', '将已保存的模型连接与本机订阅汇总同步到 Magpie 供应商路由器 / sync all Studio model connections and local subscriptions to Magpie router', 'magpie:providers-sync',
    shape(), { ...write, readback: 'magpie.hub-status', note: '将 Bot Studio 已保存的全部非回环模型连接与已登录本机订阅汇总同步到 Magpie 供应商路由池并刷新模型目录。' }),
  ...creationRows
];
function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
const SETTINGS_CATALOG = freeze(rows);
const SETTINGS_DEFINITIONS = freeze([...SETTINGS_CATALOG, ...workspaceRows]);
const directory = new Map(SETTINGS_DEFINITIONS.map(row => [row.id, row]));
function settingDefinition(id) { return typeof id === 'string' ? directory.get(id) : undefined; }

// The catalog deliberately uses only this small, flat schema vocabulary.
// Unknown types fail closed so adding a definition cannot skip validation.
function validateSettingArgs(entry, input) {
  const invalid = () => { throw Object.assign(new Error('设置参数不符合 ' + entry.id + ' 的字段定义。'), { code: 'SETTINGS_INVALID' }); };
  const validate = (schema, value) => {
    if (schema.enum && !schema.enum.includes(value)) invalid();
    if (schema.type === 'string') {
      if (typeof value !== 'string' || value.includes('\0') || value.length < (schema.minLength || 0) ||
        value.length > (schema.maxLength || 200) || schema.pattern && !new RegExp(schema.pattern).test(value)) invalid();
    } else if (schema.type === 'boolean') { if (typeof value !== 'boolean') invalid(); }
    else if (schema.type === 'integer') { if (!Number.isSafeInteger(value) || value < schema.minimum || value > schema.maximum) invalid(); }
    else if (schema.type === 'array') {
      if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > schema.maxItems || value.length < (schema.minItems || 0) ||
        Reflect.ownKeys(value).length !== value.length + 1) invalid();
      for (let i = 0; i < value.length; i++) {
        const d = Object.getOwnPropertyDescriptor(value, String(i));
        if (!d || !Object.hasOwn(d, 'value')) invalid();
        validate(schema.items, d.value);
      }
      if (schema.uniqueItems && new Set(value).size !== value.length) invalid();
    } else if (schema.type === 'object') {
      if (!value || Object.getPrototypeOf(value) !== Object.prototype) invalid();
      const keys = Reflect.ownKeys(value);
      if (keys.length < (schema.minProperties || 0) || schema.required.some(key => !Object.hasOwn(value, key))) invalid();
      for (const key of keys) {
        const d = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== 'string' || !Object.hasOwn(schema.properties, key) || !Object.hasOwn(d, 'value')) invalid();
        validate(schema.properties[key], d.value);
      }
    } else invalid();
  };
  validate(entry.argsSchema, input);
  if (entry.id === 'bot.create-with-executor' && (Object.hasOwn(input, 'transport') || Object.hasOwn(input, 'codexHomeId')) &&
      (input.executorId !== 'agent:codex' || input.transport !== 'appserver' || !input.codexHomeId)) invalid();
}
module.exports = { SETTINGS_CATALOG, SETTINGS_DEFINITIONS, CREATION_PAGE_SIZE, settingDefinition, validateSettingArgs };
