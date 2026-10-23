'use strict';

// One transport contract; all authority, persistence and readback stay in the
// existing settings service. This directory never accepts a caller identity,
// IPC channel or method from a model.
const { SETTINGS_CAPABILITIES } = require('./agent-settings-service');
const { describeOwnerSettingsAction } = require('./agent-settings-owner-actions');
const MAX_JSON_BYTES = 64 * 1024;
const routes = new Map([['settings.describe', { tool: 'settings_describe', fixed: {} }]]);
for (const entry of SETTINGS_CAPABILITIES) {
  const [group, action] = entry.id.split('.');
  if (entry.adapter === 'ownerAction') routes.set(entry.id, { tool: 'settings_action', owner: true });
  else if (['class', 'instance', 'workspace', 'preferences'].includes(group)) {
    routes.set(entry.id, { tool: 'settings_' + action, fixed: { target: group } });
  } else {
    const tool = { plugins: 'settings_plugins', memory: 'settings_memory', shared: 'settings_shared', 'instance-files': 'settings_files' }[group];
    if (!tool) throw new Error('Missing unified settings route: ' + entry.id);
    routes.set(entry.id, { tool, fixed: { action } });
  }
}
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function checkData(value, depth = 0) {
  if (depth > 12) fail('SETTINGS_INVALID', '设置数据嵌套过深。');
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (['__proto__', 'prototype', 'constructor', 'toJSON'].includes(key)) fail('SETTINGS_INVALID', '设置不能包含原型字段。');
    checkData(item, depth + 1);
  }
}
function parseRequest(input) {
  if (!input || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
      Reflect.ownKeys(input).some(key => !['actionId', 'json'].includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(input, key), 'value')) ||
      typeof input.actionId !== 'string' || !routes.has(input.actionId)) fail('SETTINGS_INVALID', '请先查询并使用明确的设置动作 ID。');
  if (input.json !== undefined && (typeof input.json !== 'string' || Buffer.byteLength(input.json) > MAX_JSON_BYTES)) {
    fail('SETTINGS_INVALID', '设置参数必须为不超过 64 KiB 的 JSON 对象文本。');
  }
  let args;
  try { args = JSON.parse(input.json === undefined ? '{}' : input.json); }
  catch (_) { fail('SETTINGS_INVALID', '设置参数不是合法 JSON。'); }
  if (!args || Array.isArray(args) || typeof args !== 'object') fail('SETTINGS_INVALID', '设置参数必须为 JSON 对象。');
  checkData(args);
  return args;
}
function describeRoute(id, definitions) {
  const route = routes.get(id);
  if (!route) return null;
  if (route.owner) return describeOwnerSettingsAction(id);
  const definition = definitions.find(item => item.name === route.tool);
  if (!definition) fail('SETTINGS_UNAVAILABLE', '当前执行宿主未接通此设置入口。');
  const schema = structuredClone(definition.params);
  for (const key of Object.keys(route.fixed)) delete schema.properties[key];
  schema.required = (schema.required || []).filter(key => !Object.hasOwn(route.fixed, key));
  return schema;
}
async function manageSettings(input, deps, context, definitions) {
  const args = parseRequest(input), route = routes.get(input.actionId);
  const definition = definitions.find(item => item.name === route.tool);
  if (!definition) fail('SETTINGS_UNAVAILABLE', '当前执行宿主未接通此设置入口。');
  for (const key of Object.keys(route.fixed || {})) {
    if (Object.hasOwn(args, key)) fail('SETTINGS_INVALID', '动作 ID 已确定 ' + key + '，请勿重复或覆盖。');
  }
  const request = route.owner ? { actionId: input.actionId, args } : { ...args, ...route.fixed };
  // Detailed discovery is bounded even on transports with small result windows.
  if (input.actionId === 'settings.describe' && request.limit === undefined) request.limit = 5;
  const result = await definition.run(request, deps, context);
  if (input.actionId !== 'settings.describe') return result;
  return { ...result, entrypoint: { tool: 'settings_manage', actionId: 'settings.describe',
    argumentEncoding: 'json-object-string', maxArgumentBytes: MAX_JSON_BYTES,
    example: { actionId: 'settings.describe', json: '{"query":"主题"}' } },
    items: result.items?.map(item => ({ ...item,
      ...(args.actionId && describeRoute(item.id, definitions) ? { argsSchema: describeRoute(item.id, definitions) } : {}) })) };
}

module.exports = { manageSettings, describeRoute, MAX_JSON_BYTES };
