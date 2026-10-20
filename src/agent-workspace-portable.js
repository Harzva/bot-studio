'use strict';

const fail = () => { throw Object.assign(new Error('智能体工作空间期望配置无效'), { code: 'INVALID_AGENT_WORKSPACE_PROFILE' }); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
function validatePortableProfile(value) {
  if (!plain(value) || Object.keys(value).length !== 5 ||
    Object.keys(value).some(key => !['schema', 'agentId', 'model', 'reasoningEffort', 'specialties'].includes(key)) ||
    value.schema !== 1 || typeof value.agentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value.agentId) ||
    !Object.hasOwn(value, 'model') || !Object.hasOwn(value, 'reasoningEffort') ||
    (value.model !== null && (typeof value.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value.model))) ||
    (value.reasoningEffort !== null && (typeof value.reasoningEffort !== 'string' || !/^[a-z_]{1,30}$/.test(value.reasoningEffort))) ||
    !Array.isArray(value.specialties) || value.specialties.length > 30 ||
    value.specialties.some(text => typeof text !== 'string' || !text.trim() || text.length > 200)) fail();
  return structuredClone(value);
}
function portableProfile(bot) {
  return validatePortableProfile({ schema: 1, agentId: bot.binding.agentId, model: bot.model ?? null,
    reasoningEffort: bot.reasoningEffort ?? null, specialties: bot.specialties || [] });
}
module.exports = { portableProfile, validatePortableProfile };
