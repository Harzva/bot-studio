'use strict';

// Deliberately finite UI intents. Neither action IDs nor model data are IPC,
// executable paths, shell commands, browser URLs or arbitrary state patches.
const { randomUUID, createHash } = require('node:crypto');
const { validBotId } = require('./persistence');
const { primaryIdentity } = require('./primary-identity');
const { normalizeHiddenBotIds } = require('./bot-scope');
const { safeName } = require('./store');
const { normalizeBotSettings, LIMITS: PROFILE_LIMITS } = require('./workspace-bot-instance');
const { SETTINGS_CATALOG, SETTINGS_DEFINITIONS, CREATION_PAGE_SIZE, settingDefinition, validateSettingArgs } = require('./agent-settings-catalog');

function fixedSet(values) {
  const set = new Set(values);
  for (const method of ['add', 'delete', 'clear']) Object.defineProperty(set, method, { value() { throw new TypeError('This set is read-only'); } });
  return Object.freeze(set);
}
const OWNER_SETTING_CHANNELS = fixedSet([
  ...SETTINGS_CATALOG.map(entry => entry.channel),
  'magpie:status', 'magpie:install', 'magpie:configure', 'magpie:enable', 'magpie:disable', 'magpie:sync', 'magpie:useModel',
  'config:get', 'config:profile-upsert', 'config:profile-select', 'config:set', 'llm:test', 'llm:summarize',
  'node:get', 'node:set', 'node:test', 'agents:list', 'agents:workspace-snapshot', 'agents:workspace-configure', 'agents:workspace-onboard',
  'channel:status', 'channel:bind', 'channel:unbind', 'channel:access', 'channel:set-access',
  'meta-profile:export', 'meta-profile:import', 'primary:set', 'companion:status', 'companion:set-enabled',
  'vault:info', 'vault:pick', 'vault:push', 'vault:pull', 'cloud:choices', 'cloud:prepare'
]);
const UNSUPPORTED = Object.freeze({
  'cli.unbind': '当前智能体工作空间没有安全的解绑事务；不能直接清除受信绑定。',
  'cloud.deploy': 'SSH 部署宿主尚未提供 Agent 的取消与提交前身份复核边界，请在现有用户界面完成。',
  'state.export': '完整资料导出包含私有会话与文件；Agent 配置迁移请使用 meta.export。',
  'state.import': '完整资料迁移尚无 Agent 事务边界；Bot 配置请使用 settings_import 或现有用户界面。',
  'state.reset': '重置私有资料没有 Agent 可逆事务，未开放。'
});
const CHANNELS = Object.freeze({
  'magpie.status': ['magpie:status'], 'magpie.install': ['magpie:install'],
  'magpie.configure': ['magpie:configure'], 'magpie.enable': ['magpie:enable'],
  'magpie.disable': ['magpie:disable'], 'magpie.sync': ['magpie:sync'], 'magpie.use-model': ['magpie:useModel'],
  'connections.list': ['config:get'], 'connections.upsert': ['config:profile-upsert'],
  'connections.select': ['config:profile-select'], 'connections.test': ['llm:test'],
  'connections.models': ['llm:test'], 'connections.summary-model': ['config:set'],
  'node.status': ['node:get'], 'node.configure': ['node:set'], 'node.test': ['node:test'],
  'cli.list': ['agents:list'], 'cli.configure': ['agents:workspace-configure'], 'cli.bind': ['agents:workspace-onboard'],
  'channels.status': ['channel:status'], 'channels.bind': ['channel:bind'], 'channels.unbind': ['channel:unbind'],
  'channels.access': ['channel:access', 'channel:set-access'],
  'meta.export': ['meta-profile:export'], 'meta.import': ['meta-profile:import'],
  'primary.change': ['primary:set'], 'companion.status': ['companion:status'],
  'companion.set-enabled': ['companion:set-enabled'], 'vault.status': ['vault:info'],
  'vault.configure': ['vault:pick'], 'vault.sync': ['vault:push', 'vault:pull'],
  'cloud.status': ['cloud:choices'], 'cloud.prepare': ['cloud:prepare'], 'memory.summarize': ['llm:summarize']
});
const DIRECT = fixedSet(['bot.create', 'bot.remove', 'bot.hide', 'bot.restore', 'files.list', 'files.read', 'files.import',
  'files.remove', 'files.share', 'skills.list', 'skills.add', 'skills.update', 'skills.remove', 'skills.share',
  'control-plane.status', 'control-plane.diff', 'control-plane.propose-sync', 'control-plane.apply-sync', 'control-plane.rollback-sync',
  'memory.clear']);
const MAX_TEXT = 512 * 1024;

// Discovery is data, not an executable router. Keep the exact argument shapes
// alongside this reviewed finite directory so an Agent can use UI parity
// capabilities without guessing request fields or IPC method names.
const stringArg = (description, maxLength = 200) => ({ type: 'string', description, maxLength });
const botArg = () => ({ ...stringArg('已存在的全局 Bot 类标识；先读取目录确认。', 80), pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$' });
const booleanArg = description => ({ type: 'boolean', description });
const stringsArg = (description, maxItems, maxLength = 160) => ({ type: 'array', description, maxItems, uniqueItems: true, items: stringArg('列表项', maxLength) });
const argumentShape = (properties = {}, required = [], extra = {}) => ({ type: 'object', properties, required, additionalProperties: false, ...extra });
const connectionArg = () => ({ ...stringArg('已保存的模型连接 ID；空字符串选择旧版默认连接。', 64), pattern: '^$|^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' });
const filenameArg = () => stringArg('文件名，不接受绝对路径、目录分隔符或控制字符。', 120);
const entryChoice = { anyOf: [{ required: ['id'] }, { required: ['name'] }] };
const fileEntry = () => ({ botId: botArg(), id: stringArg('Bot 文件目录中的条目标识。', 80), name: filenameArg() });
const OWNER_ACTION_ARGUMENTS = Object.freeze({
  'magpie.status': argumentShape(),
  'magpie.install': argumentShape(),
  'magpie.configure': argumentShape({ gatewayUrl: stringArg('本机HTTP网关根地址，例如http://127.0.0.1:3425；不能包含路径或凭据。', 2048), apiKey: stringArg('用户明确提供的Magpie网关密钥；不读取或返回订阅登录。', 16384) }, [], { minProperties: 1 }),
  'magpie.enable': argumentShape(), 'magpie.disable': argumentShape(), 'magpie.sync': argumentShape(),
  'magpie.use-model': argumentShape({ modelId: stringArg('已同步的精确模型ID；仅创建连接，不切换其他BOT。', 160) }, ['modelId']),
  'connections.list': argumentShape(),
  'connections.upsert': argumentShape({ id: { ...stringArg('新建或更新的连接 ID。', 64), pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
    name: stringArg('连接显示名称。', 80), baseUrl: stringArg('HTTP(S) API 地址，不能含凭据、查询参数或片段。', 2048),
    apiKey: stringArg('用户明确交给主脑的 API Key；结果和审计不会回显。', 16384), model: stringArg('模型 ID；可空。', 160), clearKey: booleanArg('明确清除这个连接保存的密钥。'),
    syncToMagpie: booleanArg('是否同时同步加入本机 Magpie 模型供应商路由池（默认 false；为 true 时自动推送到 Magpie 并刷新模型目录）。') }, ['id']),
  'connections.select': argumentShape({ profileId: connectionArg() }, ['profileId']),
  'connections.test': argumentShape({ profileId: connectionArg() }),
  'connections.models': argumentShape({ profileId: connectionArg() }),
  'connections.summary-model': argumentShape({ model: stringArg('用于摘要的模型 ID。', 160) }, ['model']),
  'node.status': argumentShape(),
  'node.configure': argumentShape({ url: stringArg('HTTP(S)节点地址；空字符串清除地址。', 2048), token: stringArg('节点凭据；不回显。', 16384),
    clearToken: booleanArg('清除节点凭据。'), device: stringArg('设备显示名称。', 40) }, [], { minProperties: 1 }),
  'node.test': argumentShape({ url: stringArg('可选HTTP(S)测试地址。', 2048), token: stringArg('可选测试凭据；不回显。', 16384) }),
  'cli.list': argumentShape(),
  'cli.configure': argumentShape({ botId: botArg(), model: { type: ['string', 'null'], maxLength: 160, description: '执行器模型；null清除覆盖。' },
    reasoningEffort: { type: ['string', 'null'], maxLength: 80, description: '执行器支持的思考强度；null清除覆盖。' },
    specialties: stringsArg('执行器擅长的任务说明。', 24) }, ['botId'], { minProperties: 2 }),
  'cli.bind': argumentShape({ botId: botArg() }),
  'channels.status': argumentShape({ botId: botArg() }),
  'channels.bind': argumentShape({ botId: botArg(), token: stringArg('用户明确提供的 Bot 渠道凭据；不回显。', 16384) }, ['botId', 'token']),
  'channels.unbind': argumentShape({ botId: botArg() }, ['botId']),
  'channels.access': argumentShape({ botId: botArg(), allowedChatIds: stringsArg('省略时读取；提供列表时替换访问名单。', 500, 80) }, ['botId']),
  'meta.export': argumentShape(),
  'meta.import': argumentShape({ json: { type: 'object', description: '完整受信Meta配置数据；省略时使用现有用户文件选择器及确认。最大512KiB，不接受路径。' } }),
  'bot.create': argumentShape({ name: stringArg('新Bot显示名称。', 24), persona: stringArg('工作说明或角色设定。', 8000), model: stringArg('模型ID。', 160),
    agentId: stringArg('已接纳执行器标识。', 80), transport: { type: 'string', enum: ['cli', 'acp'], description: '执行器传输方式。' },
    toolsEnabled: booleanArg('是否开启实际工具权限，需要用户批准。'), containerEnabled: booleanArg('是否开启实际容器权限，需要用户批准。') }, ['name']),
  'bot.remove': argumentShape({ botId: botArg() }, ['botId']),
  'primary.change': argumentShape({ botId: botArg() }, ['botId']),
  'companion.status': argumentShape(),
  'companion.set-enabled': argumentShape({ enabled: booleanArg('是否显示桌面伙伴。') }, ['enabled']),
  'bot.hide': argumentShape({ botId: botArg() }, ['botId']),
  'bot.restore': argumentShape({ botId: botArg() }, ['botId']),
  'files.list': argumentShape({ botId: botArg() }, ['botId']),
  'files.read': argumentShape(fileEntry(), ['botId'], entryChoice),
  'files.import': argumentShape({ botId: botArg(), name: filenameArg(), content: stringArg('要写入的文本正文，最大512KiB。', MAX_TEXT) }, ['botId', 'name', 'content']),
  'files.remove': argumentShape(fileEntry(), ['botId'], entryChoice),
  'files.share': argumentShape({ ...fileEntry(), includeContent: booleanArg('默认只共享目录元数据；true明确共享已有正文。') }, ['botId'], entryChoice),
  'skills.list': argumentShape({ botId: botArg() }, ['botId']),
  'skills.add': argumentShape({ botId: botArg(), id: stringArg('可选新技能ID；省略自动生成。', 80), name: stringArg('技能名称。', 120), desc: stringArg('技能说明；省略为空。', 4000) }, ['botId', 'name']),
  'skills.update': argumentShape({ botId: botArg(), id: stringArg('现有技能ID。', 80), name: stringArg('新的技能名称。', 120), desc: stringArg('新的技能说明。', 4000) }, ['botId', 'id'], { minProperties: 3 }),
  'skills.remove': argumentShape({ botId: botArg(), id: stringArg('现有技能ID。', 80) }, ['botId', 'id']),
  'skills.share': argumentShape({ botId: botArg(), id: stringArg('现有技能ID。', 80), includeDefinition: booleanArg('默认只共享名称；true明确共享技能说明。') }, ['botId', 'id']),
  'memory.clear': argumentShape({ botId: botArg(), kind: { type: 'string', enum: ['profile', 'journal', 'summary'], description: '只清除选中的全局记忆字段。空间私有记忆请使用settings_memory。' } }, ['botId', 'kind']),
  'memory.summarize': argumentShape({ botId: botArg(), count: { type: 'integer', minimum: 0, maximum: 1000, description: '压缩实际对话的前N条；省略时保留最后12条。' } }, ['botId']),
  'vault.status': argumentShape(),
  'vault.configure': argumentShape(),
  'vault.sync': argumentShape({ direction: { type: 'string', enum: ['push', 'pull'], description: 'push推送到节点，pull从节点拉取。' }, name: filenameArg() }, ['direction', 'name']),
  'cloud.status': argumentShape(),
  'cloud.prepare': argumentShape({ inspectionId: stringArg('现有用户界面已完成的检查标识。', 64), copyModels: { const: true, description: '明确同意复制模型连接。' },
    botIds: { ...stringsArg('选择1至2个现有Bot。', 2, 80), minItems: 1 } }, ['inspectionId', 'copyModels', 'botIds']),
  'control-plane.status': argumentShape(),
  'control-plane.diff': argumentShape({
    sinceRevision: { type: 'integer', minimum: 0, description: '起始修订版本号（可选）。' }
  }),
  'control-plane.propose-sync': argumentShape({
    actions: {
      type: 'array', minItems: 1, maxItems: 50, description: '待预览的控制平面同步动作列表。',
      items: { type: 'object', description: '单条控制平面同步动作。' }
    },
    allowExternalVolumeWrite: { type: 'boolean', description: '是否预检外置卷写入（只读计划，不落盘）。' }
  }, ['actions']),
  'control-plane.apply-sync': argumentShape({
    plan: { type: 'object', description: '由 control-plane.propose-sync 生成的同步计划对象。' },
    expectedPlanHash: stringArg('同步计划 SHA256 哈希。', 64),
    operationId: stringArg('幂等操作标识（仅允许字母、数字、下划线、点、短横线）。', 120),
    allowExternalVolumeWrite: { type: 'boolean', description: '是否显式允许写入外置卷（默认 false）。' }
  }, ['plan', 'expectedPlanHash', 'operationId']),
  'control-plane.rollback-sync': argumentShape({
    operationId: stringArg('待回滚的同步操作标识。', 120)
  }, ['operationId'])
});

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function plain(value, allowed, required = []) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')) ||
      required.some(key => !Object.hasOwn(value, key))) fail('SETTINGS_INVALID', '设置参数包含不支持的字段或不是普通数据。');
  return value;
}
function text(value, max, label, empty = false) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > max || !empty && !value.trim()) fail('SETTINGS_INVALID', label + '无效或超过长度上限。');
  return value;
}
function bool(value, label) { if (typeof value !== 'boolean') fail('SETTINGS_INVALID', label + '必须是布尔值。'); return value; }
function id(value) { if (!validBotId(value)) fail('SETTINGS_INVALID', 'Bot 或条目标识无效。'); return value; }
function connectionId(value, empty = false) {
  if (empty && value === '') return value;
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) || ['constructor', 'prototype', '__proto__'].includes(value)) {
    fail('SETTINGS_INVALID', '模型连接标识无效。');
  }
  return value;
}
function url(value) {
  text(value, 2048, '连接地址');
  let parsed; try { parsed = new URL(value); } catch (_) { fail('SETTINGS_INVALID', '连接地址格式不正确。'); }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    fail('SETTINGS_INVALID', '连接地址不能包含凭据、查询参数或片段。');
  }
  return value;
}
function noControlText(value, max, label, empty = false) {
  text(value, max, label, empty);
  if (/[\u0000-\u001f\u007f]/.test(value)) fail('SETTINGS_INVALID', label + '不能包含换行或控制字符。');
  return value;
}

function nonWhitespaceOptionalSecret(value, max, label) {
  noControlText(value, max, label, true);
  if (value.length > 0 && !value.trim()) fail('SETTINGS_INVALID', label + '不能为空白字符。');
  return value;
}
function fileName(value) {
  text(value, 120, '文件名');
  if (value !== safeName(value) || value === '.' || value === '..' || /[\u0000-\u001f\u007f]/.test(value)) fail('SETTINGS_INVALID', '文件名不能是路径或包含控制字符。');
  return value;
}
function denseStrings(value, maximum, item, label) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > maximum || Reflect.ownKeys(value).length !== value.length + 1) {
    fail('SETTINGS_INVALID', label + '必须是有界列表。');
  }
  const result = value.map((entry, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('SETTINGS_INVALID', label + '必须只含普通数据。');
    return item(entry);
  });
  if (new Set(result).size !== result.length) fail('SETTINGS_INVALID', label + '不能重复。');
  return result;
}
function jsonData(value, depth = 0) {
  if (depth > 12) fail('SETTINGS_INVALID', '设置数据过深。');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (value.length > 1000 || Reflect.ownKeys(value).length !== value.length + 1) fail('SETTINGS_INVALID', '设置数据列表无效。');
    return Array.from({ length: value.length }, (_, i) => {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (!d || !Object.hasOwn(d, 'value')) fail('SETTINGS_INVALID', '设置数据不能含访问器或空项。');
      return jsonData(d.value, depth + 1);
    });
  }
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length > 100) fail('SETTINGS_INVALID', '设置必须是普通数据。');
  const out = {};
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor', 'toJSON'].includes(key) || !Object.hasOwn(d, 'value')) fail('SETTINGS_INVALID', '设置数据包含不支持的字段。');
    out[key] = jsonData(d.value, depth + 1);
  }
  return out;
}
function publicResult(value, depth = 0) {
  if (depth > 12) return '[过深]';
  if (Array.isArray(value)) return value.slice(0, 500).map(item => publicResult(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) continue;
      if (/api.?key|token|secret|password|authorization|credential|^auth$|^login$|^keys$|^env$|^configPath$|^vaultDir$|^modulePath$|^bundlePath$|^filePath$|^executable$|^command$|^cwd$|^path$|^dir$|^home$/i.test(key)) {
        if (typeof item === 'boolean' && /^has/i.test(key)) out[key] = item;
        continue;
      }
      out[key] = publicResult(item, depth + 1);
    }
    return out;
  }
  return typeof value === 'string' ? value.replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [已隐藏]') : value;
}
function digest(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
const clone = value => structuredClone(value);

function pickFields(value, fields) {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}

function creationCatalog(result, { executorId, offset = 0, limit = CREATION_PAGE_SIZE }) {
  if (result?.ok !== true || !Array.isArray(result.executors)) {
    return { ok: false, code: result?.code || 'BOT_CREATION_UNAVAILABLE', message: '创建 BOT 的执行器目录暂不可用，请刷新重试。' };
  }
  const matching = executorId ? result.executors.filter(row => row.id === executorId) : result.executors;
  const executors = matching.slice(offset, offset + limit).map(row => ({
    ...pickFields(row, ['id', 'name', 'kind', 'available', 'transport', 'transports', 'authentication', 'verification', 'detection', 'capabilities']),
    ...(typeof row.description === 'string' ? { description: row.description.slice(0, 240) } : {})
  }));
  const end = offset + executors.length;
  return { ok: true, defaultExecutorId: result.defaultExecutorId, executors, total: matching.length,
    nextOffset: end < matching.length ? end : null };
}

function creationReceipt(result) {
  if (result?.ok === false) return pickFields(result, ['ok', 'code', 'message']);
  if (result?.ok !== true || !validBotId(result.botId)) return { ok: false, code: 'BOT_CREATION_UNCONFIRMED' };
  const bot = result.state?.bots?.find(row => row.id === result.botId);
  const receipt = { ok: true, committed: true, botId: result.botId, reused: result.reused === true };
  if (!bot?.executorBinding) return { ...receipt, readbackRequired: true };
  return { ...receipt, ...pickFields(bot, ['toolsEnabled', 'containerEnabled']),
    binding: pickFields(bot.executorBinding, ['executorId', 'transport', 'model', 'codexHomeId', 'codexHomeMode', 'revision', 'generation']) };
}

function importReceipt(result) {
  if (result?.ok === false) {
    const code = typeof result.code === 'string' && /^(?:ADAPTER_[A-Z_]+|MANIFEST_[A-Z_]+|INVALID_MANIFEST|ABORTED|SETTINGS_SCOPE_DENIED)$/.test(result.code)
      ? result.code : 'ADAPTER_IMPORT_FAILED';
    return { ok: false, code, message: '适配器导入未完成。请在智能体设置中核查状态后重试。' };
  }
  const receipt = result?.adapterImport;
  if (result?.cancelled === true) return { ok: true, cancelled: true, committed: false };
  if (receipt?.cancelled === true) return { ok: true, cancelled: true, committed: false, adapterImport: { cancelled: true } };
  if (receipt?.cancelled !== false || !validBotId(receipt.id) || !/^[a-f0-9]{64}$/.test(receipt.sha256 || '')) {
    return { ok: false, code: 'ADAPTER_IMPORT_UNCONFIRMED' };
  }
  return { ok: true, committed: true, ...(result.readbackRequired ? { readbackRequired: true } : {}),
    adapterImport: pickFields(receipt, ['cancelled', 'id', 'sha256', 'restartRequired', 'activation']) };
}

function createOwnerSettingsActions({ invoke, getState, commitState, config, store, getDesktopDeps, getAgentWorkspace, getCompanion, getVault,
  getLocalDiscoveryHost, getAgSetWorkspace, isAgSetWorkspaceEligible } = {}) {
  function hasChannel(channel) {
    if (!OWNER_SETTING_CHANNELS.has(channel) || typeof invoke !== 'function') return false;
    if (typeof invoke.supports === 'function') return invoke.supports(channel) === true;
    if (invoke.channels instanceof Set) return invoke.channels.has(channel);
    if (Array.isArray(invoke.channels)) return invoke.channels.includes(channel);
    return true;
  }
  function state() {
    if (typeof getState !== 'function') fail('SETTINGS_UNAVAILABLE', '宿主没有接入当前 Bot 状态。');
    const value = getState();
    if (!value || !Array.isArray(value.bots)) fail('SETTINGS_HOST_INVALID', '宿主状态不可用。');
    return value;
  }
  function bot(botId) {
    id(botId); const matches = state().bots.filter(value => value?.id === botId);
    if (matches.length !== 1) fail('SETTINGS_NOT_FOUND', '没有这个 Bot。');
    return matches[0];
  }
  function guard(ctx) {
    if (ctx?.signal?.aborted) fail('ABORTED', '设置操作已取消。');
    if (typeof ctx?.assertAuthorized !== 'function') fail('SETTINGS_HOST_INVALID', '设置操作缺少可信宿主授权。');
    const value = ctx.assertAuthorized();
    if (value && typeof value.then === 'function') fail('SETTINGS_HOST_INVALID', '提交前授权检查必须同步完成。');
    return value;
  }
  function after(ctx, result, mutating = false) {
    try { guard(ctx); }
    catch (error) {
      if (result?.cancelled === true) return { ok: result.ok !== false, cancelled: true, committed: false };
      if (mutating && result?.ok !== false) return { ok: true, committed: true, accessRevoked: true, readbackRequired: true };
      throw error;
    }
    return publicResult(result);
  }
  async function call(channel, params, ctx, mutating = false, project) {
    if (!hasChannel(channel)) fail('SETTINGS_UNAVAILABLE', '当前宿主没有注册这项设置处理器。');
    guard(ctx); const result = typeof invoke.withContext === 'function'
      ? await invoke.withContext(ctx, channel, ...params) : await invoke(channel, ...params);
    return after(ctx, project ? project(result) : result, mutating);
  }
  function knownConnection(profileId) {
    connectionId(profileId, true);
    if (profileId !== '' && config && typeof config.view === 'function' && !config.view().profiles?.some(profile => profile.id === profileId)) {
      fail('SETTINGS_NOT_FOUND', '没有这个已保存的模型连接。');
    }
    return profileId;
  }
  function deps(ctx) {
    guard(ctx);
    if (typeof getDesktopDeps !== 'function' || !validBotId(ctx.actor?.botId)) fail('SETTINGS_UNAVAILABLE', '宿主没有接入现有 Bot 管理器。');
    const value = getDesktopDeps(ctx.actor.botId, ctx);
    if (!value || typeof value !== 'object' || typeof value.then === 'function') fail('SETTINGS_HOST_INVALID', 'Bot 管理器必须同步绑定当前执行者。');
    return value;
  }
  async function direct(method, params, ctx, mutating) {
    const value = deps(ctx);
    if (typeof value[method] !== 'function') fail('SETTINGS_UNAVAILABLE', '现有 Bot 管理器尚未接入此设置。');
    guard(ctx); const result = await value[method](...params, ctx);
    return after(ctx, result, mutating);
  }
  async function commit(next, ctx) {
    if (typeof commitState !== 'function') fail('SETTINGS_UNAVAILABLE', '宿主未提供受控设置提交。');
    guard(ctx); const result = await commitState(next, ctx);
    return after(ctx, result || { ok: true }, true);
  }
  async function changeBot(botId, fn, ctx) {
    bot(botId); guard(ctx);
    const next = clone(state()), selected = next.bots.find(value => value.id === botId);
    const previousSkills = digest(selected.skills || []), result = fn(selected, next);
    if (digest(selected.skills || []) !== previousSkills) {
      // Skill buttons and settings_update share one class revision. Otherwise
      // a queued renderer save could silently undo an acknowledged Agent edit.
      normalizeBotSettings({ skills: (selected.skills || []).map(skill => ({ id: skill.id, name: skill.name, desc: skill.desc || '' })) }, { partial: true });
      const revision = selected.settingsRevision === undefined ? 0 : selected.settingsRevision;
      if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) fail('SETTINGS_LIMIT', 'Bot 配置版本无效或已达上限。');
      selected.settingsRevision = revision + 1;
    }
    guard(ctx); const saved = await commit(next, ctx);
    if (saved?.ok === false || saved?.accessRevoked) return saved;
    return { ok: true, botId, ...result };
  }
  function controlPlaneScope(ctx) {
    return {
      spaceId: ctx?.actor?.spaceId || 'personal',
      scopeRevision: Number.isSafeInteger(ctx?.actor?.scopeRevision) && ctx.actor.scopeRevision >= 0
        ? ctx.actor.scopeRevision
        : 0
    };
  }
  async function requireDiscoveryHost(methodName) {
    if (typeof getLocalDiscoveryHost !== 'function') fail('SETTINGS_UNAVAILABLE', '当前宿主没有接入本地发现控制平面。');
    const discoveryHost = await getLocalDiscoveryHost();
    if (!discoveryHost || typeof discoveryHost[methodName] !== 'function') {
      fail('SETTINGS_UNAVAILABLE', `当前宿主控制平面接口不可用：${methodName}`);
    }
    return discoveryHost;
  }
  function nextBotSettingsRevision(b) {
    const revision = b.settingsRevision === undefined ? 0 : b.settingsRevision;
    if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) fail('SETTINGS_LIMIT', 'Bot 配置版本无效或已达上限。');
    b.settingsRevision = revision + 1;
  }
  function buildPinnedSkillEntry(act, existing) {
    const baseObj = existing && typeof existing === 'object' ? { ...existing } : {};
    const targetHash = act.pinnedContentHash || act.targetHash || baseObj.pinnedContentHash || null;
    return {
      ...baseObj,
      slug: act.slug,
      syncPolicy: 'pinned',
      ...(act.sourceRuntime ? { sourceRuntime: act.sourceRuntime } : {}),
      baseContentHash: act.baseContentHash || targetHash || baseObj.baseContentHash || null,
      pinnedContentHash: targetHash,
      materializedHash: act.materializedHash || targetHash || baseObj.materializedHash || null,
      ...(typeof act.pinnedBody === 'string' ? { pinnedBody: act.pinnedBody } : {}),
      pinnedAt: new Date().toISOString()
    };
  }
  function createControlPlaneBotUpdater(ctx) {
    return async payload => {
      guard(ctx);
      if (payload?.type === 'upgrade-bot-pin' && payload.action) {
        const act = payload.action;
        return changeBot(act.botId, b => {
          const currentList = Array.isArray(b.attachedLocalSkills) ? b.attachedLocalSkills : [];
          const previousState = clone(currentList);
          const slugLower = String(act.slug || '').trim().toLowerCase();
          const sourceRt = act.sourceRuntime ? String(act.sourceRuntime).trim().toLowerCase() : '';
          let replaced = false;
          const nextList = currentList.map(entry => {
            const entrySlug = (typeof entry === 'string' ? entry : (entry?.slug || entry?.name || '')).trim().toLowerCase();
            const entryRt = typeof entry === 'object' && entry?.sourceRuntime ? String(entry.sourceRuntime).trim().toLowerCase() : '';
            if (!replaced && entrySlug === slugLower && (!sourceRt || !entryRt || entryRt === sourceRt)) {
              replaced = true;
              return buildPinnedSkillEntry(act, entry);
            }
            return entry;
          });
          if (!replaced) nextList.push(buildPinnedSkillEntry(act, null));
          b.attachedLocalSkills = nextList;
          nextBotSettingsRevision(b);
          return { previousState };
        }, ctx);
      }
      if (payload?.type === 'rollback-bot' && payload.botId) {
        const prevList = Array.isArray(payload.snapshot?.previousState) ? clone(payload.snapshot.previousState) : [];
        return changeBot(payload.botId, b => {
          b.attachedLocalSkills = prevList;
          nextBotSettingsRevision(b);
          return { rolledBack: true };
        }, ctx);
      }
      fail('SETTINGS_INVALID', '不支持的 BOT 控制平面提交类型。');
    };
  }
  function item(botId, collection, args) {
    const b = bot(botId), list = Array.isArray(b[collection]) ? b[collection] : [];
    let found;
    if (args.id !== undefined) found = list.find(value => value?.id === id(args.id));
    else if (args.name !== undefined) found = list.find(value => value?.name === text(args.name, 120, '名称'));
    else fail('SETTINGS_INVALID', '请提供条目标识或名称。');
    if (!found) fail('SETTINGS_NOT_FOUND', '找不到这个条目。');
    return found;
  }
  function allowsActor(actionId, actor) {
    if (settingDefinition(actionId)?.delegate !== 'workspace-execution') return true;
    if (!validBotId(actor?.botId) || actor.spaceId !== null || actor.mode !== 'private') return false;
    if (isAgSetWorkspaceEligible === undefined) return true;
    try {
      const eligible = isAgSetWorkspaceEligible(actor.botId);
      if (eligible instanceof Promise) eligible.catch(() => {});
      return eligible === true;
    } catch (_) { return false; }
  }
  function reason(actionId) {
    if (typeof actionId !== 'string') return '未知设置意图，不能直接调用 IPC。';
    const definition = settingDefinition(actionId);
    if (definition?.delegate === 'workspace-execution') return typeof getAgSetWorkspace === 'function' ? '' : '当前宿主没有接入个人会话的工作目录选择。';
    if (definition) return [definition, ...(definition.readback ? [settingDefinition(definition.readback)] : [])]
      .every(entry => entry && hasChannel(entry.channel)) ? '' : '当前宿主没有接入这项设置及其回读入口。';
    if (Object.hasOwn(UNSUPPORTED, actionId)) return UNSUPPORTED[actionId];
    if (Object.hasOwn(CHANNELS, actionId)) {
      const missing = CHANNELS[actionId].filter(channel => !hasChannel(channel));
      if (missing.length) {
        if (actionId.startsWith('cli.') && typeof getAgentWorkspace === 'function') return '';
        if (actionId.startsWith('companion.') && typeof getCompanion === 'function') return '';
        if (actionId === 'vault.status' && typeof getVault === 'function') return '';
        return '当前宿主未注册对应的现有设置入口。';
      }
      if (actionId === 'memory.summarize' && (typeof getState !== 'function' || typeof commitState !== 'function')) return '摘要设置尚未接入受控状态提交。';
      return '';
    }
    if (!DIRECT.has(actionId)) return '未知设置意图，不能直接调用 IPC。';
    if (typeof getState !== 'function') return '当前宿主没有接入 Bot 状态。';
    if (actionId.startsWith('control-plane.') && typeof getLocalDiscoveryHost !== 'function') return '当前宿主没有接入本地发现控制平面。';
    if (['bot.create', 'bot.remove', 'files.read', 'files.import'].includes(actionId) && typeof getDesktopDeps !== 'function') return '当前宿主没有接入现有 Bot 管理器。';
    if (!['bot.create', 'bot.remove', 'files.list', 'files.read', 'files.import', 'skills.list',
      'control-plane.status', 'control-plane.diff', 'control-plane.propose-sync'].includes(actionId) && typeof commitState !== 'function') return '当前宿主没有接入受控状态提交。';
    return '';
  }
  async function action(actionId, args = {}, ctx = {}) {
    if (typeof actionId !== 'string' || !settingDefinition(actionId) && !Object.hasOwn(CHANNELS, actionId) && !DIRECT.has(actionId) && !Object.hasOwn(UNSUPPORTED, actionId)) fail('SETTINGS_INVALID', '未知设置意图，不能直接调用 IPC。');
    const unavailable = reason(actionId); if (unavailable) fail('SETTINGS_UNAVAILABLE', unavailable);
    guard(ctx);
    const definition = settingDefinition(actionId);
    if (definition) {
      validateSettingArgs(definition, args);
      if (definition.delegate === 'workspace-execution') {
        if (!allowsActor(actionId, ctx.actor)) fail('SETTINGS_SCOPE_DENIED', '只有符合条件的本机主脑个人会话可以使用此工作目录操作。');
        const workspace = await getAgSetWorkspace();
        if (typeof workspace?.run !== 'function') fail('SETTINGS_UNAVAILABLE', '当前宿主没有接入个人会话的工作目录选择。');
        guard(ctx);
        return workspace.run(actionId, clone(args), ctx);
      }
      if (actionId === 'bot.creation-options') return call(definition.channel, [], ctx, false, result => creationCatalog(result, args));
      if (actionId === 'bot.create-with-executor') return call(definition.channel, [clone(args)], ctx, true, creationReceipt);
      if (actionId === 'cli.adapter-import') return call(definition.channel, [], ctx, true, importReceipt);
      // Catalog routes keep the same endpoint and credential restrictions as
      // the public Magpie adapter, while retaining normal settings readback.
      if (actionId === 'magpie.configure') {
        if (args.gatewayUrl !== undefined) {
          url(args.gatewayUrl); const u = new URL(args.gatewayUrl);
          if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || u.pathname !== '/') fail('SETTINGS_INVALID', '仅支持本机HTTP网关根地址。');
        }
        if (args.apiKey !== undefined) text(args.apiKey, 16384, '网关密钥', true);
      }
      if (actionId === 'magpie.use-model') text(args.modelId, 160, '模型ID');
      if (actionId === 'magpie.provider-upsert') {
        connectionId(args.id);
        if (args.name !== undefined) noControlText(args.name, 80, 'name', true);
        if (args.baseUrl !== undefined) url(args.baseUrl);
        if (args.apiKey !== undefined) nonWhitespaceOptionalSecret(args.apiKey, 16384, 'API Key');
        if (args.model !== undefined) noControlText(args.model, 160, 'model', true);
        if (args.syncToMagpie !== undefined) bool(args.syncToMagpie, '同步到 Magpie 路由池');
      }
      if (args.botId !== undefined) bot(args.botId);
      const params = definition.argument ? [args[definition.argument]] : Object.keys(args).length ? [clone(args)] : [];
      const result = await call(definition.channel, params, ctx, definition.operation === 'write');
      if (!definition.readback || result?.ok === false || result?.accessRevoked || result?.cancelled) return result;
      const readArgs = Object.fromEntries((definition.readbackFields || []).map(key => [key, args[key]]));
      try {
        const readback = await action(definition.readback, readArgs, ctx);
        if (readback?.ok === false) return { ...result, committed: true, readbackRequired: true, readbackAction: definition.readback };
        return { ...result, committed: true, readbackAction: definition.readback, readback };
      } catch (_) {
        // Once the write has committed, a failed read must not invite the model
        // to repeat a publication, restart a service or overwrite a newer value.
        try { guard(ctx); } catch (_) { return { ok: true, committed: true, accessRevoked: true, readbackRequired: true }; }
        return { ...result, committed: true, readbackRequired: true, readbackAction: definition.readback };
      }
    }
    // Top-level key sets are checked independently for every reviewed intent.
    switch (actionId) {
      case 'magpie.status': plain(args, []); return call('magpie:status', [], ctx);
      case 'magpie.install': plain(args, []); return call('magpie:install', [{ kind: 'bundled' }], ctx, true);
      case 'magpie.enable': case 'magpie.disable': case 'magpie.sync':
        plain(args, []); return call('magpie:' + actionId.split('.')[1], [], ctx, true);
      case 'magpie.configure': {
        plain(args, ['gatewayUrl', 'apiKey']);
        if (!Object.keys(args).length) fail('SETTINGS_INVALID', '请指定要修改的网关配置。');
        if (args.gatewayUrl !== undefined) {
          url(args.gatewayUrl); const u = new URL(args.gatewayUrl);
          if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || u.pathname !== '/') fail('SETTINGS_INVALID', '仅支持本机HTTP网关根地址。');
        }
        if (args.apiKey !== undefined) text(args.apiKey, 16384, '网关密钥', true);
        return call('magpie:configure', [{ ...args }], ctx, true);
      }
      case 'magpie.use-model': plain(args, ['modelId'], ['modelId']); text(args.modelId, 160, '模型ID'); return call('magpie:useModel', [{ ...args }], ctx, true);
      case 'connections.list': plain(args, []); return call('config:get', [], ctx);
      case 'connections.upsert': {
        plain(args, ['id', 'name', 'baseUrl', 'apiKey', 'model', 'clearKey', 'syncToMagpie'], ['id']); connectionId(args.id);
        for (const key of ['name', 'model']) if (args[key] !== undefined) noControlText(args[key], key === 'name' ? 80 : 160, key, true);
        if (args.baseUrl !== undefined) url(args.baseUrl);
        if (args.apiKey !== undefined) nonWhitespaceOptionalSecret(args.apiKey, 16384, 'API Key');
        if (args.clearKey !== undefined) bool(args.clearKey, '清除密钥');
        if (args.syncToMagpie !== undefined) bool(args.syncToMagpie, '同步到 Magpie 路由池');
        if (args.syncToMagpie === true) {
          if (args.clearKey === true) fail('SETTINGS_INVALID', '清除密钥时不能同时同步到 Magpie 路由池。');
          return call('magpie:provider-upsert', [{
            id: args.id,
            ...(args.name !== undefined ? { name: args.name } : {}),
            ...(args.baseUrl !== undefined ? { baseUrl: args.baseUrl } : {}),
            ...(args.apiKey !== undefined ? { apiKey: args.apiKey } : {}),
            ...(args.model !== undefined ? { model: args.model } : {}),
            syncToMagpie: true
          }], ctx, true);
        }
        const profilePatch = { ...args };
        delete profilePatch.syncToMagpie;
        return call('config:profile-upsert', [profilePatch], ctx, true);
      }
      case 'connections.select': plain(args, ['profileId'], ['profileId']); return call('config:profile-select', [knownConnection(args.profileId)], ctx, true);
      case 'connections.test': case 'connections.models': {
        plain(args, ['profileId']); if (args.profileId !== undefined) knownConnection(args.profileId);
        return call('llm:test', [{ ...(args.profileId === undefined ? {} : { profileId: args.profileId }) }], ctx);
      }
      case 'connections.summary-model': plain(args, ['model'], ['model']); return call('config:set', [{ summaryModel: text(args.model, 160, '摘要模型') }], ctx, true);
      case 'node.status': plain(args, []); return call('node:get', [], ctx);
      case 'node.configure': {
        plain(args, ['url', 'token', 'clearToken', 'device']);
        if (!Object.keys(args).length) fail('SETTINGS_INVALID', '没有要修改的节点设置。');
        if (args.url !== undefined && args.url !== '') url(args.url);
        if (args.url !== undefined) text(args.url, 2048, '节点地址', true);
        if (args.token !== undefined) text(args.token, 16384, '节点凭据', true);
        if (args.clearToken !== undefined) bool(args.clearToken, '清除凭据');
        if (args.device !== undefined) text(args.device, 40, '设备名');
        return call('node:set', [{ ...args }], ctx, true);
      }
      case 'node.test': {
        plain(args, ['url', 'token']); if (args.url !== undefined) url(args.url);
        if (args.token !== undefined) text(args.token, 16384, '节点凭据', true);
        return call('node:test', [{ ...args }], ctx);
      }
      case 'cli.list': {
        plain(args, []);
        if (hasChannel('agents:list')) return call('agents:list', [], ctx);
        const workspace = getAgentWorkspace();
        if (!workspace || typeof workspace.snapshot !== 'function') fail('SETTINGS_UNAVAILABLE', '智能体工作空间不可用。');
        const result = await workspace.snapshot(); return after(ctx, result);
      }
      case 'cli.configure': {
        plain(args, ['botId', 'model', 'reasoningEffort', 'specialties'], ['botId']); bot(args.botId);
        if (args.model !== undefined && args.model !== null) text(args.model, 160, '执行器模型', true);
        if (args.reasoningEffort !== undefined && args.reasoningEffort !== null) text(args.reasoningEffort, 80, '思考强度', true);
        if (args.specialties !== undefined) denseStrings(args.specialties, 24, value => text(value, 160, '擅长任务'), '擅长任务');
        if (Object.keys(args).length < 2) fail('SETTINGS_INVALID', '没有要修改的执行器配置。');
        if (hasChannel('agents:workspace-configure')) return call('agents:workspace-configure', [{ ...args }], ctx, true);
        const workspace = getAgentWorkspace(); if (!workspace || typeof workspace.configure !== 'function') fail('SETTINGS_UNAVAILABLE', '智能体设置尚未接入。');
        guard(ctx); const result = await workspace.configure({ ...args }); return after(ctx, result, true);
      }
      case 'cli.bind': {
        plain(args, ['botId']); if (args.botId !== undefined) bot(args.botId);
        if (hasChannel('agents:workspace-onboard')) return call('agents:workspace-onboard', [{ ...args }], ctx, true);
        const workspace = getAgentWorkspace(); if (!workspace || typeof workspace.onboard !== 'function') fail('SETTINGS_UNAVAILABLE', '智能体接入尚未接入。');
        guard(ctx); const result = await workspace.onboard({ ...args }); return after(ctx, result, true);
      }
      case 'channels.status': {
        plain(args, ['botId']); if (args.botId !== undefined) bot(args.botId);
        const result = await call('channel:status', [], ctx);
        return args.botId ? publicResult(result?.[args.botId] || {}) : result;
      }
      case 'channels.bind': {
        plain(args, ['botId', 'token'], ['botId', 'token']); bot(args.botId); text(args.token, 16384, '渠道凭据');
        // Main binds this context across awaited first-party handlers so their
        // actual secrets/state commit can recheck role and cancellation.
        if (typeof invoke?.withContext === 'function' && hasChannel('channel:bind')) return call('channel:bind', [{ ...args }], ctx, true);
        if (typeof getDesktopDeps === 'function') return direct('bindChannel', [{ ...args }], ctx, true);
        return call('channel:bind', [{ ...args }], ctx, true);
      }
      case 'channels.unbind': plain(args, ['botId'], ['botId']); bot(args.botId); return call('channel:unbind', [args.botId], ctx, true);
      case 'channels.access': {
        plain(args, ['botId', 'allowedChatIds'], ['botId']); bot(args.botId);
        if (args.allowedChatIds === undefined) return call('channel:access', [args.botId], ctx);
        denseStrings(args.allowedChatIds, 500, value => text(value, 80, '会话标识'), '访问名单');
        return call('channel:set-access', [{ botId: args.botId, allowedChatIds: args.allowedChatIds.slice() }], ctx, true);
      }
      case 'meta.export': plain(args, []); return call('meta-profile:export', [], ctx, true);
      case 'meta.import': {
        plain(args, ['json']); const request = args.json === undefined ? {} : { json: jsonData(args.json) };
        if (Buffer.byteLength(JSON.stringify(request)) > MAX_TEXT) fail('SETTINGS_INVALID', '配置包超过 Agent 设置大小上限。');
        return call('meta-profile:import', [request], ctx, true);
      }
      case 'bot.create': {
        plain(args, ['name', 'persona', 'model', 'agentId', 'transport', 'toolsEnabled', 'containerEnabled'], ['name']);
        text(args.name, 24, 'Bot 名称'); if (args.persona !== undefined) text(args.persona, 8000, '工作说明', true);
        if (args.model !== undefined) text(args.model, 160, '模型', true);
        if (args.agentId !== undefined) id(args.agentId);
        if (args.transport !== undefined && !['cli', 'acp'].includes(args.transport)) fail('SETTINGS_INVALID', '执行器传输方式无效。');
        for (const key of ['toolsEnabled', 'containerEnabled']) if (args[key] !== undefined) bool(args[key], key);
        return direct('createBot', [{ ...args }], ctx, true);
      }
      case 'bot.remove': plain(args, ['botId'], ['botId']); bot(args.botId); return direct('removeBot', [args.botId], ctx, true);
      case 'primary.change': plain(args, ['botId'], ['botId']); bot(args.botId); return call('primary:set', [args.botId], ctx, true);
      case 'companion.status': {
        plain(args, []); if (hasChannel('companion:status')) return call('companion:status', [], ctx);
        const companion = getCompanion(); if (!companion || typeof companion.status !== 'function') fail('SETTINGS_UNAVAILABLE', '桌面伙伴不可用。');
        return after(ctx, companion.status());
      }
      case 'companion.set-enabled': {
        plain(args, ['enabled'], ['enabled']); bool(args.enabled, '桌面伙伴开关');
        if (hasChannel('companion:set-enabled')) return call('companion:set-enabled', [args.enabled], ctx, true);
        const companion = getCompanion(); if (!companion || typeof companion.setEnabled !== 'function') fail('SETTINGS_UNAVAILABLE', '桌面伙伴不可用。');
        guard(ctx); return after(ctx, companion.setEnabled(args.enabled), true);
      }
      case 'bot.hide': case 'bot.restore': {
        plain(args, ['botId'], ['botId']); bot(args.botId);
        if (actionId === 'bot.hide' && primaryIdentity(state()).primaryBotId === args.botId) fail('SETTINGS_SCOPE_DENIED', '当前主脑始终可见。');
        return changeBot(args.botId, (_bot, next) => {
          const old = normalizeHiddenBotIds(next);
          next.hiddenBotIds = actionId === 'bot.hide' ? [...new Set([...old, args.botId])] : old.filter(value => value !== args.botId);
          return { hidden: actionId === 'bot.hide' };
        }, ctx);
      }
      case 'files.list': {
        plain(args, ['botId'], ['botId']); const b = bot(args.botId);
        return { ok: true, botId: b.id, files: (b.files || []).slice(0, 500).map(file => ({ id: file.id, name: file.name,
          ...(Number.isFinite(file.size) ? { size: file.size } : {}), ...(Number.isFinite(file.ts) ? { ts: file.ts } : {}) })) };
      }
      case 'files.read': {
        plain(args, ['botId', 'id', 'name'], ['botId']); const selected = item(args.botId, 'files', args); fileName(selected.name);
        if (typeof selected.content === 'string') return after(ctx, { ok: true, name: selected.name, content: selected.content });
        return direct('readFile', [args.botId, selected.name], ctx, false);
      }
      case 'files.import': {
        plain(args, ['botId', 'name', 'content'], ['botId', 'name', 'content']); bot(args.botId); fileName(args.name); text(args.content, MAX_TEXT, '文件内容', true);
        return direct('writeFile', [{ ...args }], ctx, true);
      }
      case 'files.remove': case 'files.share': {
        plain(args, ['botId', 'id', 'name', ...(actionId === 'files.share' ? ['includeContent'] : [])], ['botId']);
        const selected = item(args.botId, 'files', args); if (args.includeContent !== undefined) bool(args.includeContent, '共享正文');
        return changeBot(args.botId, (b, next) => {
          if (actionId === 'files.remove') { b.files = (b.files || []).filter(file => file.id !== selected.id); return { fileId: selected.id, filesRetained: true }; }
          next.shared = next.shared || { files: [], skills: [] }; next.shared.files = next.shared.files || [];
          if (next.shared.files.length >= 500) fail('SETTINGS_LIMIT', '共享文件目录已达上限。');
          const shared = { id: 'shared_' + randomUUID(), name: selected.name, from: b.name,
            ...(args.includeContent === true && typeof selected.content === 'string' ? { content: selected.content } : {}) };
          next.shared.files.unshift(shared);
          return { sharedId: shared.id, contentIncluded: Object.hasOwn(shared, 'content') };
        }, ctx);
      }
      case 'skills.list': {
        plain(args, ['botId'], ['botId']); const b = bot(args.botId);
        return { ok: true, botId: b.id, skills: (b.skills || []).slice(0, 100).map(skill => ({ id: skill.id, name: skill.name, hasDefinition: !!skill.desc })) };
      }
      case 'skills.add': case 'skills.update': {
        plain(args, ['botId', 'id', 'name', 'desc'], ['botId', ...(actionId === 'skills.update' ? ['id'] : ['name'])]); bot(args.botId);
        if (args.id !== undefined) id(args.id);
        if (args.name !== undefined) text(args.name, 120, '技能名');
        if (args.desc !== undefined) text(args.desc, 4000, '技能说明', true);
        if (actionId === 'skills.update' && args.name === undefined && args.desc === undefined) fail('SETTINGS_INVALID', '没有要修改的技能字段。');
        return changeBot(args.botId, b => {
          b.skills = b.skills || [];
          if (actionId === 'skills.add') {
            if (b.skills.length >= PROFILE_LIMITS.skills) fail('SETTINGS_LIMIT', 'Bot 技能已达上限。');
            const skill = { id: args.id || 'skill_' + randomUUID(), name: args.name, desc: args.desc || '' };
            if (b.skills.some(value => value.id === skill.id)) fail('SETTINGS_INVALID', '技能标识已存在。');
            b.skills.unshift(skill); return { skillId: skill.id };
          }
          const skill = b.skills.find(value => value.id === args.id); if (!skill) fail('SETTINGS_NOT_FOUND', '找不到这个技能。');
          for (const key of ['name', 'desc']) if (args[key] !== undefined) skill[key] = args[key];
          return { skillId: skill.id };
        }, ctx);
      }
      case 'skills.remove': case 'skills.share': {
        plain(args, ['botId', 'id', ...(actionId === 'skills.share' ? ['includeDefinition'] : [])], ['botId', 'id']);
        const selected = item(args.botId, 'skills', args); if (args.includeDefinition !== undefined) bool(args.includeDefinition, '共享技能说明');
        return changeBot(args.botId, (b, next) => {
          if (actionId === 'skills.remove') { b.skills = (b.skills || []).filter(skill => skill.id !== selected.id); return { skillId: selected.id }; }
          next.shared = next.shared || { files: [], skills: [] }; next.shared.skills = next.shared.skills || [];
          if (next.shared.skills.length >= 500) fail('SETTINGS_LIMIT', '共享技能目录已达上限。');
          const shared = { id: 'shared_' + randomUUID(), name: selected.name, from: b.name,
            ...(args.includeDefinition === true && typeof selected.desc === 'string' ? { desc: selected.desc } : {}) };
          next.shared.skills.unshift(shared); return { sharedId: shared.id, definitionIncluded: Object.hasOwn(shared, 'desc') };
        }, ctx);
      }
      case 'control-plane.status': {
        plain(args, []);
        const discoveryHost = await requireDiscoveryHost('getControlPlaneStatus');
        guard(ctx);
        return publicResult({ ok: true, status: discoveryHost.getControlPlaneStatus() });
      }
      case 'control-plane.diff': {
        plain(args, ['sinceRevision']);
        if (args.sinceRevision !== undefined && (!Number.isSafeInteger(args.sinceRevision) || args.sinceRevision < 0)) {
          fail('SETTINGS_INVALID', 'sinceRevision 必须是非负整数。');
        }
        const discoveryHost = await requireDiscoveryHost('getControlPlaneDiff');
        guard(ctx);
        return publicResult({ ok: true, diff: discoveryHost.getControlPlaneDiff(args.sinceRevision ?? 0) });
      }
      case 'control-plane.propose-sync': {
        plain(args, ['actions', 'allowExternalVolumeWrite'], ['actions']);
        const actions = jsonData(args.actions);
        if (!Array.isArray(actions) || !actions.length || actions.length > 50) {
          fail('SETTINGS_INVALID', 'actions 必须是长度为 1–50 的数组。');
        }
        if (args.allowExternalVolumeWrite !== undefined) bool(args.allowExternalVolumeWrite, '允许外置卷写入');
        const discoveryHost = await requireDiscoveryHost('proposeControlPlaneSync');
        const scope = controlPlaneScope(ctx);
        const plan = await discoveryHost.proposeControlPlaneSync(scope, actions, {
          allowExternalVolumeWrite: args.allowExternalVolumeWrite === true
        });
        if (plan?.blocked && Array.isArray(plan.actions)) {
          plan.actions = plan.actions.map(item => {
            if (!item || typeof item !== 'object') return item;
            const scrubbed = { ...item };
            if (typeof scrubbed.raw === 'string') scrubbed.raw = '[已阻止：包含敏感或越界内容]';
            if (typeof scrubbed.content === 'string') scrubbed.content = '[已阻止：包含敏感或越界内容]';
            return scrubbed;
          });
        }
        guard(ctx);
        return publicResult({ ok: true, plan });
      }
      case 'control-plane.apply-sync': {
        plain(args, ['plan', 'expectedPlanHash', 'operationId', 'allowExternalVolumeWrite'], ['plan', 'expectedPlanHash', 'operationId']);
        const plan = jsonData(args.plan);
        if (!plan || typeof plan !== 'object' || Array.isArray(plan) || !Array.isArray(plan.actions)) {
          fail('SETTINGS_INVALID', 'plan 必须是包含 actions 数组的同步计划对象。');
        }
        text(args.expectedPlanHash, 64, '同步计划哈希');
        text(args.operationId, 120, '操作标识');
        if (args.allowExternalVolumeWrite !== undefined) bool(args.allowExternalVolumeWrite, '允许外置卷写入');
        const discoveryHost = await requireDiscoveryHost('applyControlPlaneSync');
        const scope = controlPlaneScope(ctx);
        const receipt = await discoveryHost.applyControlPlaneSync(scope, {
          plan,
          expectedPlanHash: args.expectedPlanHash,
          operationId: args.operationId,
          allowExternalVolumeWrite: args.allowExternalVolumeWrite === true,
          commitBotUpdate: createControlPlaneBotUpdater(ctx)
        });
        return after(ctx, receipt, true);
      }
      case 'control-plane.rollback-sync': {
        plain(args, ['operationId'], ['operationId']);
        text(args.operationId, 120, '操作标识');
        const discoveryHost = await requireDiscoveryHost('rollbackControlPlaneSync');
        const scope = controlPlaneScope(ctx);
        const receipt = await discoveryHost.rollbackControlPlaneSync(scope, {
          operationId: args.operationId,
          commitBotUpdate: createControlPlaneBotUpdater(ctx)
        });
        return after(ctx, receipt, true);
      }
      case 'memory.clear': {
        plain(args, ['botId', 'kind'], ['botId', 'kind']);
        if (!['profile', 'journal', 'summary'].includes(args.kind)) fail('SETTINGS_INVALID', '请选择清除偏好、事件或摘要；不允许隐式清除全部资料。');
        return changeBot(args.botId, b => {
          if (args.kind === 'summary') b.summary = { text: '', upTo: 0, invalidated: true };
          else {
            b.memory = require('./personal-memory').clearPersonalMemory(b.memory, b.id, args.kind);
            b.summary = { text: '', upTo: 0, invalidated: true };
          }
          return { cleared: args.kind };
        }, ctx);
      }
      case 'memory.summarize': {
        plain(args, ['botId', 'count'], ['botId']); const b = bot(args.botId), messages = Array.isArray(b.messages) ? b.messages : [];
        const count = args.count === undefined ? Math.max(0, messages.length - 12) : args.count;
        if (!Number.isSafeInteger(count) || count < 0 || count > Math.min(messages.length, 1000)) fail('SETTINGS_INVALID', '摘要消息数量无效。');
        if (!count) return { ok: false, code: 'NOTHING_TO_SUMMARIZE', message: '没有需要压缩的较早对话。' };
        const selected = messages.slice(0, count).map(message => ({ role: message.role === 'user' ? 'user' : 'assistant', text: String(message.text || '').slice(0, 32000) }));
        const memoryRevision = require('./personal-memory').personalMemoryRevision(b.memory, b.id);
        const stamp = digest(messages), result = await call('llm:summarize', [{ botId: args.botId, messages: selected }], ctx);
        if (result?.ok === false) return result;
        guard(ctx); if (digest(bot(args.botId).messages || []) !== stamp) fail('SETTINGS_STALE', '对话已变化，摘要未写入，请重新核对。');
        if (require('./personal-memory').personalMemoryRevision(bot(args.botId).memory, args.botId) !== memoryRevision) {
          fail('SETTINGS_STALE', '记忆已纠正或删除，旧摘要未写入，请重新核对。');
        }
        text(result?.text, 32000, '模型摘要', true);
        return changeBot(args.botId, next => { next.summary = { text: result.text, upTo: count, memoryRevision }; return { summarized: count }; }, ctx);
      }
      case 'vault.status': {
        plain(args, []);
        const value = hasChannel('vault:info') ? await call('vault:info', [], ctx) : getVault();
        const files = typeof value?.list === 'function' ? value.list() : value?.files;
        guard(ctx); return { ok: value?.ok !== false, files: (Array.isArray(files) ? files : []).slice(0, 500).map(file => ({ name: file.name, size: file.size, sha256: file.sha256, updatedAt: file.updatedAt })), warning: String(value?.warning || '').slice(0, 240) };
      }
      case 'vault.configure': plain(args, []); return call('vault:pick', [], ctx, true);
      case 'vault.sync': {
        plain(args, ['direction', 'name'], ['direction', 'name']); fileName(args.name);
        if (!['push', 'pull'].includes(args.direction)) fail('SETTINGS_INVALID', '请选择 push 或 pull。');
        return call(args.direction === 'push' ? 'vault:push' : 'vault:pull', [args.name], ctx, true);
      }
      case 'cloud.status': plain(args, []); return call('cloud:choices', [], ctx);
      case 'cloud.prepare': {
        plain(args, ['inspectionId', 'copyModels', 'botIds'], ['inspectionId', 'copyModels', 'botIds']);
        text(args.inspectionId, 64, '检查标识'); if (args.copyModels !== true) fail('SETTINGS_INVALID', '复制模型连接需要明确确认。');
        const botIds = denseStrings(args.botIds, 2, value => { bot(value); return value; }, '执行 Bot');
        if (!botIds.length) fail('SETTINGS_INVALID', '请选择执行 Bot。');
        return call('cloud:prepare', [{ inspectionId: args.inspectionId, copyModels: true, botIds }], ctx, true);
      }
      default: fail('SETTINGS_UNAVAILABLE', reason(actionId) || '这个设置入口尚未接入。');
    }
  }
  Object.defineProperties(action, { supports: { value: actionId => typeof actionId === 'string' && !reason(actionId) },
    reason: { value: reason }, describe: { value: describeOwnerSettingsAction }, allowsActor: { value: allowsActor },
    supportedActions: { get: () => [...SETTINGS_DEFINITIONS.map(entry => entry.id), ...Object.keys(CHANNELS), ...DIRECT].filter(actionId => !reason(actionId)) } });
  return action;
}

function describeOwnerSettingsAction(actionId) {
  return settingDefinition(actionId) ? clone(settingDefinition(actionId).argsSchema)
    : typeof actionId === 'string' && Object.hasOwn(OWNER_ACTION_ARGUMENTS, actionId) ? clone(OWNER_ACTION_ARGUMENTS[actionId]) : null;
}
module.exports = { OWNER_SETTING_CHANNELS, createOwnerSettingsActions, describeOwnerSettingsAction };
