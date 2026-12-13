'use strict';

const { executorBindingFromBot, assertFixedExecutorSelection } = require('./executor-catalog');

/**
 * Supported delivery channels separating how DSH capabilities reach Bot Studio.
 * @type {Readonly<{ HUB_AUTO_INSTALL: string, CURATED_MANUAL: string, HOST_INJECTED: string }>}
 */
const DELIVERY_CHANNELS = Object.freeze({
  HUB_AUTO_INSTALL: 'hub-auto-install',
  CURATED_MANUAL: 'curated-manual',
  HOST_INJECTED: 'host-injected',
});

/**
 * Orthogonal mapping from DSH runtime concepts to Bot Studio product concepts,
 * AI API layers (L1-L4), and installation/configuration rules.
 */
const DSH_CONCEPT_LAYERS = Object.freeze({
  bundle: Object.freeze({
    id: 'bundle',
    studioName: '能力包 (Bundle)',
    apiLevel: 'L2/L3',
    scope: 'installable-capability-package',
    dshHubAutoInstallSupported: true,
    catalogConfigMustBeEmpty: true,
    defaultDeliveryChannel: DELIVERY_CHANNELS.HUB_AUTO_INSTALL,
    description: '可安装能力包；dsh.fish 匿名 Hub 自动安装仅允许单一 add-package 步骤且 catalog config 为空 {}。',
  }),
  profile: Object.freeze({
    id: 'profile',
    studioName: 'Bot 装配档案 (Profile)',
    apiLevel: 'L4',
    scope: 'cordis-bot-identity',
    dshHubAutoInstallSupported: false,
    catalogConfigMustBeEmpty: false,
    defaultDeliveryChannel: DELIVERY_CHANNELS.CURATED_MANUAL,
    description: '对应 L4 Bot 长期身份、固定执行器绑定与宿主装配边界。',
  }),
  preset: Object.freeze({
    id: 'preset',
    studioName: '角色预设 (Agent Preset)',
    apiLevel: 'L3',
    scope: 'harness-plan-selection',
    dshHubAutoInstallSupported: false,
    catalogConfigMustBeEmpty: false,
    defaultDeliveryChannel: DELIVERY_CHANNELS.CURATED_MANUAL,
    description: '绑定到 Bot 的运行时选择，决定 HarnessPlan 中 activeInPlan 的实际工具集合。',
  }),
  workbench: Object.freeze({
    id: 'workbench',
    studioName: '插件工作台 (Workbench)',
    apiLevel: 'L4-UI',
    scope: 'harness-ui-projection',
    dshHubAutoInstallSupported: false,
    catalogConfigMustBeEmpty: false,
    zeroLLMOnAction: true,
    defaultDeliveryChannel: DELIVERY_CHANNELS.HOST_INJECTED,
    description: '从 HarnessPlan 投影出的无脚本纯 JSON 工具面板，点击动作零 LLM 调用执行。',
  }),
});

/**
 * Classify a descriptor or entry into its DSH conceptual layer without conflating L2/L3/L4 objects.
 *
 * @param {unknown} entry
 * @returns {'bundle'|'profile'|'preset'|'workbench'|'l2-tool'|'unknown'}
 */
function layerOf(entry) {
  if (!entry) return 'unknown';
  if (typeof entry === 'string') {
    const normalized = entry.trim().toLowerCase();
    if (Object.hasOwn(DSH_CONCEPT_LAYERS, normalized)) return normalized;
    if (normalized === 'tool-panel' || normalized === 'panel') return 'workbench';
    if (normalized === 'l2-tool' || normalized === 'l2') return 'l2-tool';
    return 'unknown';
  }
  if (typeof entry !== 'object') return 'unknown';
  const raw = String(entry.layer || entry.conceptLayer || entry.kind || '').trim().toLowerCase();
  if (Object.hasOwn(DSH_CONCEPT_LAYERS, raw)) return raw;
  if (raw === 'tool-panel' || raw === 'panel' || Array.isArray(entry.panels) || Array.isArray(entry.actions)) {
    return 'workbench';
  }
  if (raw === 'module' || Array.isArray(entry.tools) || entry.deliveryChannel === DELIVERY_CHANNELS.HOST_INJECTED) {
    return entry.tools && !entry.plugins ? 'bundle' : 'unknown';
  }
  if (entry.executorBinding || entry.profileRevision) return 'profile';
  if (entry.endpoint && String(entry.endpoint).startsWith('/v1/tools/')) return 'l2-tool';
  return 'unknown';
}

function makeCodeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function normalizeReasons(reasonValue) {
  if (reasonValue == null) return [];
  if (Array.isArray(reasonValue)) {
    return reasonValue.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim());
  }
  return typeof reasonValue === 'string' && reasonValue.trim() ? [reasonValue.trim()] : [];
}

function normalizeBlockedMap(blockedReasons) {
  const map = new Map();
  if (!blockedReasons) return map;
  const entries = blockedReasons instanceof Map
    ? Array.from(blockedReasons.entries())
    : (typeof blockedReasons === 'object' ? Object.entries(blockedReasons) : []);
  for (const [key, value] of entries) {
    const list = normalizeReasons(value);
    if (list.length > 0) map.set(String(key), list);
  }
  return map;
}

function uniqueSorted(values) {
  return Array.from(new Set(values.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function collectPlanCapabilityIds(harnessPlan) {
  const ids = [];
  if (!harnessPlan || typeof harnessPlan !== 'object') return ids;
  for (const listKey of ['allowedTools', 'capabilityIds', 'tools', 'capabilities']) {
    const items = harnessPlan[listKey];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (typeof item === 'string') ids.push(item);
      else if (item && typeof item === 'object' && typeof (item.id || item.tool || item.name) === 'string') {
        ids.push(item.id || item.tool || item.name);
      }
    }
  }
  return ids;
}

/**
 * Project D24 five-state capability truth (installed, bound, activeInPlan, invoked, blocked)
 * together with D25 fixed-executor isolation metadata.
 *
 * @param {object} [params]
 * @param {object} params.bot Bot record accepted by executorBindingFromBot
 * @param {object} [params.inventory] Snapshot from inspectDshCapabilities
 * @param {object} [params.bindingSelection] Optional runtime selection asserted via assertFixedExecutorSelection
 * @param {string[]} [params.invokedToolIds] Observed executed tool/action IDs
 * @param {Map<string, string|string[]>|Record<string, string|string[]>} [params.blockedReasons] Explicit host blocks
 * @param {Record<string, string>} [params.installChannels] Map of capability/plugin id -> delivery channel
 * @param {string|null} [params.instanceId] Instance execution id (triggers text-only restriction if set)
 * @returns {Readonly<object>} Frozen EffectiveCapabilityManifest
 */
function projectBotCapabilityManifest({
  bot,
  inventory = null,
  bindingSelection = null,
  invokedToolIds = [],
  blockedReasons = {},
  installChannels = {},
  instanceId = null,
} = {}) {
  const binding = executorBindingFromBot(bot);
  if (bindingSelection && typeof bindingSelection === 'object') {
    assertFixedExecutorSelection(binding, bindingSelection);
  }

  const instanceTextOnly = typeof instanceId === 'string' && instanceId.trim().length > 0;
  const profileRevision = typeof inventory?.profileRevision === 'string' && inventory.profileRevision.trim()
    ? inventory.profileRevision.trim()
    : null;
  const profileRevisionValid = profileRevision !== null;
  const dshPluginFlowAllowed = binding.executorId === 'dsh' && !instanceTextOnly && profileRevisionValid;

  let isolationBlockCode = null;
  if (binding.executorId !== 'dsh') isolationBlockCode = 'DSH_PLUGIN_FLOW_UNAVAILABLE';
  else if (instanceTextOnly) isolationBlockCode = 'DSH_INSTANCE_TEXT_ONLY';
  else if (!profileRevisionValid) isolationBlockCode = 'DSH_PROFILE_REVISION_MISSING';

  const plugins = Array.isArray(inventory?.plugins) ? inventory.plugins : [];
  const rawCaps = Array.isArray(inventory?.capabilities) ? inventory.capabilities : [];
  const workbenchPanels = Array.isArray(inventory?.workbench?.panels) ? inventory.workbench.panels : [];

  const installedIds = new Set();
  for (const p of plugins) {
    if (p && typeof p.id === 'string' && p.id.trim()) installedIds.add(p.id.trim());
  }
  for (const c of rawCaps) {
    const cid = typeof c === 'string' ? c : c?.id || c?.capabilityId;
    if (typeof cid === 'string' && cid.trim()) installedIds.add(cid.trim());
  }
  for (const panel of workbenchPanels) {
    if (panel && typeof panel.capabilityId === 'string' && panel.capabilityId.trim()) {
      installedIds.add(panel.capabilityId.trim());
    }
    if (Array.isArray(panel?.actions)) {
      for (const action of panel.actions) {
        if (action && typeof action.tool === 'string' && action.tool.trim()) installedIds.add(action.tool.trim());
      }
    }
  }

  const planIds = new Set(collectPlanCapabilityIds(inventory?.harnessPlan));
  for (const panel of workbenchPanels) {
    if (panel?.capabilityId) planIds.add(panel.capabilityId);
    for (const action of panel?.actions || []) {
      if (action?.tool) planIds.add(action.tool);
    }
  }

  const invokedSet = new Set(uniqueSorted(Array.isArray(invokedToolIds) ? invokedToolIds : []));
  const blockedMap = normalizeBlockedMap(blockedReasons);

  const allIds = uniqueSorted([
    ...installedIds,
    ...planIds,
    ...invokedSet,
    ...blockedMap.keys(),
  ]);

  const installed = [];
  const bound = [];
  const activeInPlan = [];
  const invoked = [];
  const blocked = [];
  const entries = {};

  for (const id of allIds) {
    const explicitReasons = blockedMap.get(id) || [];
    const reasons = [...explicitReasons];
    const isHostControlledBridge = Object.hasOwn(installChannels, id) && installChannels[id] === DELIVERY_CHANNELS.HOST_INJECTED;
    if (!dshPluginFlowAllowed && isolationBlockCode && !isHostControlledBridge && !reasons.includes(isolationBlockCode)) {
      reasons.push(isolationBlockCode);
    }

    const isInstalled = installedIds.has(id);
    const isBound = isInstalled && (dshPluginFlowAllowed || isHostControlledBridge);
    const isActive = (planIds.has(id) || (dshPluginFlowAllowed && rawCaps.includes(id))) && reasons.length === 0;
    const isInvoked = invokedSet.has(id);
    const isBlocked = reasons.length > 0;

    if (isInstalled) installed.push(id);
    if (isBound) bound.push(id);
    if (isActive) activeInPlan.push(id);
    if (isInvoked) invoked.push(id);
    if (isBlocked) {
      blocked.push(Object.freeze({ id, reasons: Object.freeze([...reasons]) }));
    }

    entries[id] = Object.freeze({
      id,
      deliveryChannel: installChannels[id] || (isInstalled ? DELIVERY_CHANNELS.HUB_AUTO_INSTALL : DELIVERY_CHANNELS.CURATED_MANUAL),
      states: Object.freeze({
        installed: isInstalled,
        bound: isBound,
        activeInPlan: isActive,
        invoked: isInvoked,
        blocked: isBlocked,
      }),
      effectiveStatus: isBlocked
        ? 'blocked'
        : isInvoked
          ? 'invoked'
          : isActive
            ? 'activeInPlan'
            : isBound
              ? 'bound'
              : 'installed',
      blockedReasons: Object.freeze(reasons),
      evidence: Object.freeze({
        executorId: binding.executorId,
        profileRevision,
        planRevision: inventory?.harnessPlan?.revision || inventory?.workbench?.planRevision || null,
        workbenchRevision: inventory?.workbench?.revision || null,
      }),
    });
  }

  return Object.freeze({
    schema: 'openbot.effective-capability-manifest/1',
    botId: typeof bot.id === 'string' ? bot.id : null,
    executorIsolation: Object.freeze({
      executorId: binding.executorId,
      transport: binding.transport || null,
      dshPluginFlowAllowed,
      instanceTextOnly,
      profileRevisionValid,
      blockCode: dshPluginFlowAllowed ? null : isolationBlockCode,
    }),
    states: Object.freeze({
      installed: Object.freeze(installed),
      bound: Object.freeze(bound),
      activeInPlan: Object.freeze(activeInPlan),
      invoked: Object.freeze(invoked),
      blocked: Object.freeze(blocked),
    }),
    entries: Object.freeze(entries),
  });
}

module.exports = {
  DELIVERY_CHANNELS,
  DSH_CONCEPT_LAYERS,
  layerOf,
  projectBotCapabilityManifest,
  buildEffectiveCapabilityManifest: projectBotCapabilityManifest,
  makeCodeError,
};
