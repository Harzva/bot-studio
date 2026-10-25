'use strict';

// These records are written only by the trusted executor service, not by an
// ordinary renderer snapshot, model settings tool or imported profile.
const HOST_FIELDS = Object.freeze(['executorBinding', 'executorState', 'executorOrigin', 'aguiConversation']);
const BINDING_FIELDS = Object.freeze(['agent', 'harness', 'model']);
const clone = value => structuredClone(value);
function protectExecutorState(incoming, current) {
  const previous = new Map((current?.bots || []).map(bot => [bot.id, bot]));
  return { ...incoming, bots: incoming.bots.map(value => {
    const old = previous.get(value.id), bot = { ...value };
    for (const field of HOST_FIELDS) {
      if (old && Object.hasOwn(old, field)) bot[field] = clone(old[field]);
      else delete bot[field];
    }
    if (old?.executorBinding) {
      for (const field of BINDING_FIELDS) {
        if (Object.hasOwn(old, field)) bot[field] = clone(old[field]);
        else delete bot[field];
      }
    }
    return bot;
  }) };
}
function assertExecutorSettingsPatch(bot, patch) {
  if (!bot?.executorBinding) return;
  if (BINDING_FIELDS.some(field => Object.hasOwn(patch, field) && JSON.stringify(bot[field]) !== JSON.stringify(patch[field]))) {
    throw Object.assign(new Error('执行器和模型请通过统一执行器入口更换；当前绑定保持。'), { code: 'EXECUTOR_CHANGE_REQUIRED' });
  }
}
module.exports = { HOST_FIELDS, BINDING_FIELDS, protectExecutorState, assertExecutorSettingsPatch };
