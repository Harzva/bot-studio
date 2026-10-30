'use strict';

const { isDeepStrictEqual } = require('node:util');
const { validBotId } = require('./persistence');
const { describeAgentDriver } = require('./agent-driver');
const { mergeRoleLabels } = require('./bot-role-labels');
const { PROFILE_FIELDS, normalizeBotSettings, snapshotBotSettings, normalizeExecution } = require('./workspace-bot-instance');

const EDITABLE_FIELDS = Object.freeze(['name', 'persona', 'avatar', 'color', 'role', 'style', 'title', 'section',
  'tags', 'skills', 'model', 'providerId', 'temperature', 'harness', 'roleLabelOverrides']);
const COMMIT_FLAGS = ['committed', 'readbackRequired', 'commitUncertain', 'commitState'];
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function invalid(message) { fail('WORKSPACE_INSTANCE_INVALID', message); }
function dataObject(value, allowed, required = allowed) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) invalid('实例设置必须是普通数据对象。');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).some(key => typeof key !== 'string' || !allowed.includes(key) || !Object.hasOwn(descriptors[key], 'value')) ||
      required.some(key => !Object.hasOwn(descriptors, key))) invalid('实例设置含有不支持或缺失的字段。');
  return Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
}
// Project before validating: no class/private fields, getters or toJSON hooks
// are copied across the host boundary.
function project(value, fields) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) invalid('实例设置来源无效。');
  return Object.fromEntries(fields.flatMap(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) return [];
    if (!Object.hasOwn(descriptor, 'value')) invalid('实例设置不能含可执行属性。');
    return [[key, descriptor.value]];
  }));
}
function scopeOf(input) {
  if (!validBotId(input.spaceId) || !validBotId(input.botId)) invalid('工作空间或 Bot 标识无效。');
  return { spaceId: input.spaceId, botId: input.botId };
}
function normalizedRecord(record) {
  return { instanceId: record.instanceId, spaceId: record.spaceId, botId: record.botId, revision: record.revision,
    profile: normalizeBotSettings(project(record.profile, PROFILE_FIELDS)),
    execution: normalizeExecution(project(record.execution, ['kind', 'agentId', 'transport', 'nodeHostId'])) };
}
function flagged(error, flags) {
  // A separate error also works for frozen host errors. Retain the original
  // cause/code and any authoritative storage receipt rather than hiding it.
  return Object.assign(new Error(error?.message || '实例设置保存结果无法确认。', { cause: error }),
    error?.code ? { code: error.code } : {},
    Object.fromEntries(COMMIT_FLAGS.filter(key => Object.hasOwn(error || {}, key)).map(key => [key, error[key]])), flags);
}

/** Synchronous owner-host adapter; the organization service remains the sole store/CAS authority. */
function createWorkspaceInstanceSettings({ organization, getBots, getProviders, assertOpen } = {}) {
  if (!organization || ['instance', 'effectiveBot', 'saveInstance', 'state'].some(key => typeof organization[key] !== 'function') ||
      [getBots, getProviders, assertOpen].some(fn => typeof fn !== 'function')) {
    fail('WORKSPACE_INSTANCE_INVALID_HOST', '实例设置宿主配置无效。');
  }
  function ready() {
    const allowed = assertOpen();
    if (allowed && typeof allowed.then === 'function') {
      Promise.resolve(allowed).catch(() => {});
      fail('WORKSPACE_INSTANCE_INVALID_HOST', '实例设置宿主检查必须同步完成。');
    }
  }
  function providers() {
    const list = getProviders();
    if (!Array.isArray(list) || list.length > 500) fail('WORKSPACE_INSTANCE_INVALID_HOST', '模型连接目录无效。');
    const seen = new Set();
    return Array.from(list, provider => {
      const item = project(provider, ['id', 'name']);
      if (!validBotId(item.id) || item.id.length > 64 || seen.has(item.id) || typeof item.name !== 'string' ||
          !item.name.trim() || item.name.length > 160 || item.name.includes('\0')) {
        fail('WORKSPACE_INSTANCE_INVALID_HOST', '模型连接目录无效。');
      }
      seen.add(item.id);
      return item;
    });
  }
  function inspect(scope) {
    ready();
    const state = organization.state();
    const space = state.spaces.find(item => item.id === scope.spaceId);
    if (!space || !space.memberBotIds.includes(scope.botId)) fail('ORG_SCOPE_DENIED', '这个 Bot 不是当前空间成员。');
    const bots = getBots();
    if (!Array.isArray(bots)) fail('WORKSPACE_INSTANCE_INVALID_HOST', 'Bot 类目录无效。');
    const bot = bots.find(item => item.id === scope.botId);
    if (!bot) fail('ORG_BOT_NOT_FOUND', '这个 Bot 类已不可用。');
    const record = normalizedRecord(organization.instance(scope));
    if (record.spaceId !== scope.spaceId || record.botId !== scope.botId) fail('ORG_SCOPE_DENIED', '实例与当前空间身份不符。');
    return { record, bot, state };
  }
  function result(scope, inspected) {
    const { record, bot, state } = inspected;
    const profile = project(record.profile, EDITABLE_FIELDS);
    // Never includeSkills: true: class-private skill descriptions are not defaults.
    const defaults = project(snapshotBotSettings(bot), EDITABLE_FIELDS);
    const effective = organization.effectiveBot(scope.spaceId, scope.botId);
    const visible = state.instances.find(item => item.instanceId === record.instanceId);
    let reason = visible?.unsupportedReason || effective.unsupportedReason || '';
    if (!reason && record.execution.kind === 'native') reason = '此空间暂不支持 CLI 或本地智能体会话，请选择 API Bot';
    if (!reason && record.execution.kind === 'node') reason = '此空间暂不支持节点 Bot 会话，请选择本机 API Bot';
    if (!reason) {
      try {
        if (!['dsh', 'pi', 'legacy'].includes(describeAgentDriver(effective.harness || undefined).id)) reason = '此空间不支持所选 Harness，请重新选择';
      } catch (error) {
        if (error.code !== 'UNKNOWN_AGENT_ENGINE') throw error;
        reason = '此空间不支持所选 Harness，请重新选择';
      }
    }
    return { instance: { ...record, profile }, classDefaults: { botId: scope.botId, name: defaults.name, profile: defaults },
      // Cosmetic role labels alone retain per-language fallback. Missing an
      // override is not a difference from the class label it actually displays.
      changedFields: EDITABLE_FIELDS.filter(key => key === 'roleLabelOverrides'
        ? !isDeepStrictEqual(mergeRoleLabels(defaults[key], profile[key]), mergeRoleLabels(defaults[key]))
        : !isDeepStrictEqual(profile[key], defaults[key])),
      editableFields: [...EDITABLE_FIELDS], providers: providers(),
      execution: { kind: record.execution.kind, supported: !reason, reason } };
  }
  function read(input) {
    const scope = scopeOf(dataObject(input, ['spaceId', 'botId']));
    return result(scope, inspect(scope));
  }
  function save(input) {
    const args = dataObject(input, ['spaceId', 'botId', 'expectedRevision', 'patch']);
    const scope = scopeOf(args);
    if (!Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 0) invalid('Bot 实例版本无效。');
    const patch = normalizeBotSettings(dataObject(args.patch, EDITABLE_FIELDS, []), { partial: true });
    if (Object.hasOwn(patch, 'harness') && !['', 'dsh', 'pi', 'legacy'].includes(patch.harness)) invalid('不支持所选 Harness。');
    const before = inspect(scope).record;
    const expectedProfile = normalizeBotSettings({ ...before.profile, ...patch });
    if (Object.hasOwn(patch, 'roleLabelOverrides') && !Object.keys(patch.roleLabelOverrides).length) delete expectedProfile.roleLabelOverrides;
    // Validate the resulting connection on every save, including unrelated
    // edits, against a fresh catalog. Empty means the host default connection.
    const catalog = providers();
    if (expectedProfile.providerId && !catalog.some(item => item.id === expectedProfile.providerId)) {
      fail('WORKSPACE_INSTANCE_PROVIDER_UNAVAILABLE', '所选模型连接已不可用，请重新选择。');
    }
    ready();
    try {
      // Org commits before acknowledgement/abort/notify. Its notify currently
      // swallows callback errors; only failures escaping the service can be
      // annotated here. This owner adapter supplies no Agent caller/runId.
      organization.saveInstance({ ...scope, expectedRevision: args.expectedRevision, patch });
    } catch (error) {
      if (COMMIT_FLAGS.some(key => Object.hasOwn(error || {}, key))) {
        throw flagged(error, error.committed || error.commitUncertain ? { readbackRequired: true } : {});
      }
      // The original CAS rejects before any write. Never turn a stale request
      // into a retry or infer that another writer's revision is our commit.
      if (error?.code === 'STALE_REVISION') throw error;
      let observed;
      try {
        ready();
        observed = normalizedRecord(organization.instance(scope));
      } catch (_) { /* A sealed or closed host cannot establish commit evidence. */ }
      if (observed && before.revision === args.expectedRevision && observed.instanceId === before.instanceId &&
          observed.spaceId === scope.spaceId && observed.botId === scope.botId && observed.revision === before.revision + 1 &&
          isDeepStrictEqual(observed.profile, expectedProfile) && isDeepStrictEqual(observed.execution, before.execution)) {
        throw flagged(error, { committed: true, readbackRequired: true, commitState: 'observed-on-disk' });
      }
      // instances.commit seals the organization on unconfirmed disk writes;
      // its current error carries no receipt. A failed read cannot prove rollback.
      throw flagged(error, { commitUncertain: true, readbackRequired: true });
    }
    try {
      return { ...read(scope), committed: true };
    } catch (error) {
      throw flagged(error, { committed: true, readbackRequired: true });
    }
  }
  return Object.freeze({ read, save });
}

module.exports = { createWorkspaceInstanceSettings };
