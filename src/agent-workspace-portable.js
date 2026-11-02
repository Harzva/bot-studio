'use strict';

const fail = () => { throw Object.assign(new Error('智能体工作空间期望配置无效'), { code: 'INVALID_AGENT_WORKSPACE_PROFILE' }); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
function validatePortableProfile(value) {
  if (!plain(value) || Object.keys(value).length !== (value.schema === 2 ? 6 : 5) ||
    Object.keys(value).some(key => !['schema', 'agentId', 'model', 'reasoningEffort', 'specialties', ...(value.schema === 2 ? ['transport'] : [])].includes(key)) ||
    ![1, 2].includes(value.schema) || (value.schema === 2 && !['cli', 'acp'].includes(value.transport)) || typeof value.agentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value.agentId) ||
    !Object.hasOwn(value, 'model') || !Object.hasOwn(value, 'reasoningEffort') ||
    (value.model !== null && (typeof value.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value.model))) ||
    (value.reasoningEffort !== null && (typeof value.reasoningEffort !== 'string' || !/^[a-z_]{1,30}$/.test(value.reasoningEffort))) ||
    !Array.isArray(value.specialties) || value.specialties.length > 30 ||
    value.specialties.some(text => typeof text !== 'string' || !text.trim() || text.length > 200)) fail();
  return structuredClone(value);
}
function portableProfile(bot) {
  return validatePortableProfile({ schema: bot.binding.transport === 'acp' ? 2 : 1, ...(bot.binding.transport === 'acp' ? { transport: 'acp' } : {}), agentId: bot.binding.agentId, model: bot.model ?? null,
    reasoningEffort: bot.reasoningEffort ?? null, specialties: bot.specialties || [] });
}
module.exports = { portableProfile, validatePortableProfile };
