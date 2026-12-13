'use strict';

// Unified wiring index for the 4 built-in business module adapters onto
// UnifiedCasPackSubstrate, PluginSlotBus, and the 4-gate pluginBridge registry.
const n8nWorkflows = require('./n8n-workflows-adapter');
const skillCenter = require('./skill-center-adapter');
const botHealthViews = require('./bot-health-views-adapter');
const reflectionClassSkill = require('./reflection-class-skill-adapter');

const BUILTIN_BUSINESS_ADAPTER_IDS = Object.freeze([
  n8nWorkflows.PLUGIN_ID,
  skillCenter.PLUGIN_ID,
  botHealthViews.PLUGIN_ID,
  reflectionClassSkill.PLUGIN_ID,
]);

const BUILTIN_PACK_DESCRIPTORS = Object.freeze({
  [n8nWorkflows.PLUGIN_ID]: n8nWorkflows.PACK_DESCRIPTOR,
  [skillCenter.PLUGIN_ID]: skillCenter.PACK_DESCRIPTOR,
  [botHealthViews.PLUGIN_ID]: botHealthViews.PACK_DESCRIPTOR,
  [reflectionClassSkill.PLUGIN_ID]: reflectionClassSkill.PACK_DESCRIPTOR,
});

function registerBuiltinBusinessAdapters({ substrate = null, slotBus = null, registry = null, deps = {} } = {}) {
  const adapters = Object.freeze({
    [n8nWorkflows.PLUGIN_ID]: n8nWorkflows.createN8nWorkflowsAdapter({ substrate, ...(deps.n8nWorkflows || deps['n8n-workflows'] || {}) }),
    [skillCenter.PLUGIN_ID]: skillCenter.createSkillCenterAdapter({ substrate, ...(deps.skillCenter || deps['skill-center'] || {}) }),
    [botHealthViews.PLUGIN_ID]: botHealthViews.createBotHealthViewsAdapter({ substrate, ...(deps.botHealthViews || deps['bot-health-views'] || {}) }),
    [reflectionClassSkill.PLUGIN_ID]: reflectionClassSkill.createReflectionClassSkillAdapter({ substrate, ...(deps.reflectionClassSkill || deps['reflection-class-skill'] || {}) }),
  });

  const cleanups = Object.values(adapters).map(adapter => adapter.register({ substrate, slotBus, registry }));

  return Object.freeze({
    adapterIds: BUILTIN_BUSINESS_ADAPTER_IDS,
    descriptors: BUILTIN_PACK_DESCRIPTORS,
    adapters,
    unregister() {
      for (const cleanup of cleanups) {
        if (typeof cleanup === 'function') cleanup();
      }
    },
  });
}

module.exports = {
  BUILTIN_BUSINESS_ADAPTER_IDS,
  BUILTIN_PACK_DESCRIPTORS,
  registerBuiltinBusinessAdapters,
  createN8nWorkflowsAdapter: n8nWorkflows.createN8nWorkflowsAdapter,
  createSkillCenterAdapter: skillCenter.createSkillCenterAdapter,
  createBotHealthViewsAdapter: botHealthViews.createBotHealthViewsAdapter,
  createReflectionClassSkillAdapter: reflectionClassSkill.createReflectionClassSkillAdapter,
};
