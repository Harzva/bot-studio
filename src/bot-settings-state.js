'use strict';

const { normalizeRoleLabels } = require('./bot-role-labels');
const { snapshotBotSettings, normalizeBotSettings, PROFILE_FIELDS } = require('./workspace-bot-instance');
const { nextPermissionRevision } = require('./bot-permissions');
const { validBotId } = require('./persistence');
const { assertExecutorSettingsPatch } = require('./executor-state');
const { normalizeSidebarPreferences } = require('./sidebar-preferences');
const clone = value => structuredClone(value);
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function revision(bot) {
  if (bot.settingsRevision === undefined) return 0;
  if (!Number.isSafeInteger(bot.settingsRevision) || bot.settingsRevision < 0) fail('BOT_SETTINGS_RECOVERY_REQUIRED', 'Bot配置版本无效。');
  return bot.settingsRevision;
}
function find(state, botId) {
  if (!validBotId(botId)) fail('BOT_SETTINGS_INVALID', 'Bot标识无效。');
  const matches = state.bots.filter(bot => bot && bot.id === botId);
  if (matches.length !== 1) fail('BOT_SETTINGS_NOT_FOUND', 'Bot已不存在。');
  return matches[0];
}
function readClassSettings(state, botId) {
  const bot = find(state, botId);
  return { botId, revision: revision(bot), profile: snapshotBotSettings(bot, { includeSkills: true }) };
}
function applyClassSettings(state, input) {
  const bot = find(state, input.botId), current = revision(bot);
  if (input.expectedRevision !== current) fail('STALE_REVISION', 'Bot配置已变化，请重新读取后修改。');
  if (current === Number.MAX_SAFE_INTEGER) fail('BOT_SETTINGS_LIMIT', 'Bot配置版本已达上限。');
  const patch = normalizeBotSettings(input.patch, { partial: true });
  assertExecutorSettingsPatch(bot, patch);
  const replacement = { ...clone(bot), ...patch, settingsRevision: current + 1 };
  if (['toolsEnabled', 'containerEnabled'].some(key => Object.hasOwn(patch, key) && (bot[key] === true) !== patch[key])) {
    replacement.permissionRevision = nextPermissionRevision(bot);
  }
  return { ...state, bots: state.bots.map(item => item.id === bot.id ? replacement : item) };
}
function applyTaskReflectionSetting(state, { botId, enabled, expectedRevision }) {
  const bot = find(state, botId), current = revision(bot);
  if (typeof enabled !== 'boolean' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    fail('BOT_SETTINGS_INVALID', '任务复盘设置参数无效。');
  }
  if (expectedRevision !== current) fail('STALE_REVISION', 'Bot配置已变化，请重新读取后修改。');
  if ((bot.taskReflectionEnabled !== false) === enabled) return { state, enabled, revision: current };
  if (current === Number.MAX_SAFE_INTEGER) fail('BOT_SETTINGS_LIMIT', 'Bot配置版本已达上限。');
  const next = { ...bot, taskReflectionEnabled: enabled, taskReflectionChangedAt: Date.now(), settingsRevision: current + 1 };
  return { state: { ...state, bots: state.bots.map(item => item.id === botId ? next : item) },
    enabled, revision: next.settingsRevision };
}
function sameSettings(a, b) {
  return PROFILE_FIELDS.every(key => key === 'roleLabelOverrides'
    ? JSON.stringify(normalizeRoleLabels(a[key])) === JSON.stringify(normalizeRoleLabels(b[key]))
    : JSON.stringify(a[key]) === JSON.stringify(b[key]));
}
// An already queued renderer snapshot must not undo an acknowledged Agent
// patch. Keep its chat/drafts, but retain the host's newer settings projection.
// Fresh human edits also advance the same revision used by Agent CAS.
function protectRendererBotSettings(incoming, current) {
  let stale = false;
  const bots = incoming.bots.map(value => {
    if (Object.hasOwn(value,'roleLabelOverrides')) value = { ...value, roleLabelOverrides: normalizeRoleLabels(value.roleLabelOverrides) };
    const previous = current.bots.find(bot => bot && bot.id === value.id);
    // This owner setting has its own acknowledged IPC. A whole-renderer
    // snapshot, including a clone or a queued old value, cannot change it.
    for (const key of ['taskReflectionEnabled', 'taskReflectionChangedAt']) {
      if (Object.hasOwn(value, key) || previous && Object.hasOwn(previous, key)) {
        value = { ...value };
        delete value[key];
        if (previous && Object.hasOwn(previous, key)) value[key] = previous[key];
      }
    }
    if (!previous) return { ...value, settingsRevision: 0 };
    if (!Object.hasOwn(value, 'roleLabelOverrides') && Object.hasOwn(previous, 'roleLabelOverrides')) value = { ...value, roleLabelOverrides: clone(previous.roleLabelOverrides) };
    const expected = revision(previous), received = revision(value);
    if (received !== expected) {
      stale = true;
      const result = { ...value, settingsRevision: expected };
      for (const key of PROFILE_FIELDS) {
        if (Object.hasOwn(previous, key)) result[key] = clone(previous[key]);
        else delete result[key];
      }
      return result;
    }
    if (!sameSettings(value, previous)) {
      if (expected === Number.MAX_SAFE_INTEGER) fail('BOT_SETTINGS_LIMIT', 'Bot配置版本已达上限。');
      return { ...value, settingsRevision: expected + 1 };
    }
    return { ...value, settingsRevision: expected };
  });
  return { state: { ...incoming, bots }, stale };
}

const PREFERENCE_FIELDS = Object.freeze(['showProgress', 'showBotInteractions', 'showToolDetails', 'developerMode', 'chatHistorySide', 'companionMode', 'boardLayout', 'sidebarViews', 'sidebarSwitchStyle', 'sidebarNavigationMode', 'workspacePerspectiveExperiment', 'botRoleLabels']);
function protectRendererPreferences(incoming, current) {
  const expected = current.settingsPreferencesRevision || 0, received = incoming.settingsPreferencesRevision || 0;
  if (!Number.isSafeInteger(expected) || expected < 0 || !Number.isSafeInteger(received) || received < 0) fail('SETTINGS_INVALID', '显示偏好版本无效。');
  const currentSidebar = normalizeSidebarPreferences(current);
  const state = { ...incoming, settingsPreferencesRevision: expected };
  if (expected !== received) {
    for (const field of PREFERENCE_FIELDS) {
      if (Object.hasOwn(current, field)) state[field] = clone(current[field]); else delete state[field];
    }
    Object.assign(state, currentSidebar);
    return { state, stale: true };
  }
  // An older renderer may omit newly introduced display fields. Retain those
  // fields, while rejecting explicit invalid edits from a current renderer.
  Object.assign(state, currentSidebar, normalizeSidebarPreferences(incoming, { partial: true }));
  if (Object.hasOwn(incoming,'botRoleLabels')) state.botRoleLabels = normalizeRoleLabels(incoming.botRoleLabels);
  else if (Object.hasOwn(current,'botRoleLabels')) state.botRoleLabels = clone(current.botRoleLabels);
  const previous = { ...current, ...currentSidebar };
  if (PREFERENCE_FIELDS.some(field => JSON.stringify(state[field]) !== JSON.stringify(previous[field]))) {
    if (expected === Number.MAX_SAFE_INTEGER) fail('SETTINGS_INVALID', '显示偏好版本已达上限。');
    state.settingsPreferencesRevision++;
  }
  return { state, stale: false };
}
module.exports = { readClassSettings, applyClassSettings, applyTaskReflectionSetting, protectRendererBotSettings, protectRendererPreferences };
