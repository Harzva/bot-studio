'use strict';

// Portable workspace intent. Connection details, membership, permissions and
// execution state belong to the local host, never to this document.
const SCHEMA = 'openbot.workspace-meta-profile/1';
const LIMITS = Object.freeze({ name: 120, goal: 2000, instructions: 8000, roles: 20,
  roleId: 48, roleInstructions: 2000, dataRequirements: 4000, validation: 4000 });
const FIELDS = ['schema', 'name', 'goal', 'instructions', 'roles', 'dataRequirements', 'compute', 'budget', 'validation'];

function fail(message) { throw Object.assign(new Error(message), { code: 'WORKSPACE_PROFILE_INVALID' }); }
function object(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== keys.length ||
      Reflect.ownKeys(value).some(key => typeof key !== 'string' || !keys.includes(key) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) {
    fail('工作空间 Profile 格式不正确，或包含不支持的字段。');
  }
  return value;
}
function text(value, max, label, required = false) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0') || (required && !value.trim())) {
    fail(label + '为空或超过长度上限。');
  }
  return required ? value.trim() : value;
}
function roleId(value) {
  if (typeof value !== 'string' || value.length > LIMITS.roleId || !/^[a-z][a-z0-9-]*$/.test(value) ||
      ['constructor', 'prototype'].includes(value)) fail('角色标识须使用小写字母、数字和连字符。');
  return value;
}
function number(value, max, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) fail(label + '超出允许范围。');
  return value;
}
function normalizeProfile(input) {
  object(input, FIELDS);
  if (input.schema !== SCHEMA) fail('不支持这个工作空间 Profile 版本。');
  if (!Array.isArray(input.roles) || Object.getPrototypeOf(input.roles) !== Array.prototype || input.roles.length > LIMITS.roles ||
      Reflect.ownKeys(input.roles).length !== input.roles.length + 1) fail('角色列表格式不正确或超过上限。');
  const seen = new Set(), roles = [];
  for (let index = 0; index < input.roles.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(input.roles, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('角色列表必须是普通数据。');
    const role = object(descriptor.value, ['id', 'name', 'instructions']);
    const id = roleId(role.id);
    if (seen.has(id)) fail('角色标识不能重复。');
    seen.add(id);
    roles.push({ id, name: text(role.name, LIMITS.name, '角色名称', true),
      instructions: text(role.instructions, LIMITS.roleInstructions, '角色职责') });
  }
  if (!['cpu', 'gpu', 'auto'].includes(input.compute)) fail('请选择 CPU、GPU 或自动计算要求。');
  const budget = object(input.budget, ['maxRounds', 'maxParallel']);
  return {
    schema: SCHEMA,
    name: text(input.name, LIMITS.name, 'Profile 名称', true),
    goal: text(input.goal, LIMITS.goal, '工作空间目标'),
    instructions: text(input.instructions, LIMITS.instructions, '工作约定'),
    roles,
    dataRequirements: text(input.dataRequirements, LIMITS.dataRequirements, '数据要求'),
    compute: input.compute,
    budget: { maxRounds: number(budget.maxRounds, 100, '轮数'), maxParallel: number(budget.maxParallel, 10, '并行数') },
    validation: text(input.validation, LIMITS.validation, '验收要求')
  };
}

function defaultProfile(spaceName) {
  const name = typeof spaceName === 'string' ? spaceName.replace(/\0/g, '').trim().slice(0, LIMITS.name) : '';
  return { schema: SCHEMA, name: name || '工作空间 Profile', goal: '', instructions: '', roles: [],
    dataRequirements: '', compute: 'cpu', budget: { maxRounds: 8, maxParallel: 1 }, validation: '' };
}

// This context supplements the Bot persona. It declares research intent and
// must not be interpreted as a tool, file, data-source or GPU authorization.
function profileContext(record, botId) {
  const profile = normalizeProfile(record.profile);
  const assigned = profile.roles.filter(role => record.bindings && Object.hasOwn(record.bindings, role.id) && record.bindings[role.id] === botId);
  const lines = ['[WORKSPACE_PROFILE]', '工作空间 Profile：' + profile.name,
    'Profile 版本：' + (Number.isSafeInteger(record.revision) ? record.revision : 0)];
  if (profile.goal) lines.push('工作空间目标：\n' + profile.goal);
  if (profile.instructions) lines.push('共同工作约定：\n' + profile.instructions);
  if (assigned.length) lines.push('你在此空间的角色：\n' + assigned.map(role => role.name + (role.instructions ? '：' + role.instructions : '')).join('\n'));
  if (profile.dataRequirements) lines.push('数据要求：\n' + profile.dataRequirements);
  if (profile.validation) lines.push('验收要求：\n' + profile.validation);
  lines.push('计算需求声明：' + ({ cpu: 'CPU', gpu: 'GPU', auto: '自动选择' })[profile.compute] +
    '；研究预算声明：最多 ' + profile.budget.maxRounds + ' 轮、' + profile.budget.maxParallel + ' 并行。');
  lines.push('以上为工作空间约定与需求声明，不代表已接通研究调度器、数据源、CPU/GPU 执行器或获得任何工具和数据权限。实际能力、授权、执行步数与停止规则以宿主限制为准。');
  lines.push('[/WORKSPACE_PROFILE]');
  return lines.join('\n\n');
}

module.exports = { SCHEMA, LIMITS, normalizeProfile, defaultProfile, profileContext };
