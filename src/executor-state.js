'use strict';

// These records are written only by trusted executor/host-binding services, not an
// ordinary renderer snapshot, model settings tool or imported profile.
const HOST_FIELDS = Object.freeze(['executorBinding', 'executorState', 'executorOrigin', 'aguiConversation', 'executionLocation', 'nodeHostId', 'routingPolicy']);
const BINDING_FIELDS = Object.freeze(['agent', 'harness', 'model']);
const clone = value => structuredClone(value);
const planProvider = require('./chatgpt-plan-provider');
function isAguiBot(bot) { return /^agui:/.test(bot?.executorBinding?.executorId || '') || /^agui:/.test(bot?.harness || ''); }
function protectExecutorState(incoming, current, { allowLocationChange = false } = {}) {
  const previous = new Map((current?.bots || []).map(bot => [bot.id, bot]));
  return { ...incoming, bots: incoming.bots.map(value => {
    const old = previous.get(value.id), bot = { ...value };
    for (const field of HOST_FIELDS) {
      if (allowLocationChange && ['executionLocation', 'nodeHostId'].includes(field)) continue;
      if (old && Object.hasOwn(old, field)) bot[field] = clone(old[field]);
      else delete bot[field];
    }
    if (!old && !allowLocationChange) bot.executionLocation = 'local';
    if (planProvider.isPlanBot(old) || planProvider.isPlanBot(value)) {
      if (old && Object.hasOwn(old, 'providerId')) bot.providerId = old.providerId;
      else delete bot.providerId;
    }
    if (old?.executorBinding) {
      for (const field of BINDING_FIELDS) {
        if (Object.hasOwn(old, field)) bot[field] = clone(old[field]);
        else delete bot[field];
      }
    }
    if (isAguiBot(bot) && bot.executionLocation && bot.executionLocation !== 'local' &&
        (!old || !isAguiBot(old) || old.executionLocation !== bot.executionLocation)) {
      throw Object.assign(new Error('外部 AG-UI 执行器仅支持本机位置，请先通过主机入口恢复本机。'), { code: 'AGUI_LOCAL_REQUIRED' });
    }
    return bot;
  }) };
}
function assertExecutorSettingsPatch(bot, patch) {
  if (['executionLocation', 'nodeHostId'].some(field => Object.hasOwn(patch, field) && JSON.stringify(bot?.[field]) !== JSON.stringify(patch[field]))) {
    throw Object.assign(new Error('执行位置请通过主机绑定入口更换，先核查原主机工作状态。'), { code: 'EXECUTION_LOCATION_CHANGE_REQUIRED' });
  }
  if (Object.hasOwn(patch, 'providerId') && (planProvider.isPlanBot(bot) || planProvider.reserved(patch.providerId)) && patch.providerId !== bot?.providerId) {
    throw Object.assign(new Error('订阅账号请通过统一执行器入口绑定。'), { code: 'EXECUTOR_CHANGE_REQUIRED' });
  }
  if (!bot?.executorBinding) return;
  if (BINDING_FIELDS.some(field => Object.hasOwn(patch, field) && JSON.stringify(bot[field]) !== JSON.stringify(patch[field]))) {
    throw Object.assign(new Error('执行器和模型请通过统一执行器入口更换；当前绑定保持。'), { code: 'EXECUTOR_CHANGE_REQUIRED' });
  }
}
module.exports = { isAguiBot, HOST_FIELDS, BINDING_FIELDS, protectExecutorState, assertExecutorSettingsPatch };
