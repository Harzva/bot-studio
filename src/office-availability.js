'use strict';

const { summarizeQuota } = require('./agent-workspace/quota.cjs');
const { configRevision } = require('./agent-workspace-service');

const HEALTH_STATES = new Set(['unknown', 'checking', 'healthy', 'unavailable', 'stale']);
const time = value => value == null ? null : Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString() : null;
// These are labels, never connection identifiers or arbitrary diagnostic text.
function label(value) {
  if (typeof value !== 'string' || value.length > 160 || /:\/\/|[\\\n\r\0]|(?:\/Users\/|\/home\/|\/Volumes\/)|^(?:\/|~|sk-|xai-)|(?:api.?key|token|password|secret)\s*[:=]/i.test(value)) return '';
  return value.trim();
}
function healthView(receipt, now) {
  let state = HEALTH_STATES.has(receipt?.status) ? receipt.status : 'unknown';
  const checkedAt = time(receipt?.checkedAt), expiresAt = time(receipt?.expiresAt);
  if (['healthy', 'unavailable', 'stale'].includes(state) && (!checkedAt || !expiresAt ||
      Date.parse(expiresAt) <= Date.parse(checkedAt))) state = 'unknown';
  else if (['healthy', 'unavailable'].includes(state) && (now < Date.parse(checkedAt) || now >= Date.parse(expiresAt))) state = 'stale';
  return { state, checkedAt, expiresAt };
}
const unknownQuota = () => ({ state: 'unknown', remainingPercent: null, resetAt: null, observedAt: null });

function quotaView(host, snapshot, contextForAgent, now) {
  const unknown = unknownQuota();
  // Bind every cached pool to the exact local BOT route. A brand/model match
  // cannot establish quota ownership. Native login context is not an account ID.
  if (!snapshot || host.agentWorkspaceNeedsSetup === true || host.executionLocation === 'node' ||
      host.toolsEnabled !== false || host.agent?.id !== 'codex') return unknown;
  const core = snapshot.bots?.find(bot => host.workspaceBinding?.workspaceId === snapshot.id &&
    host.workspaceBinding.botId === bot.id && host.workspaceBinding.agentInstanceId === bot.binding?.agentInstanceId);
  if (!core || core.binding.agentId !== 'codex' || core.binding.transport !== host.agent.transport ||
      core.binding.scopeKey !== contextForAgent('codex') || !core.binding.scopeKey ||
      host.workspaceBinding.configRevision !== configRevision(core) ||
      (core.model || '') !== (host.agent.model || '')) return unknown;
  const agent = snapshot.agents?.find(row => row.id === core.binding.agentInstanceId);
  if (!agent || agent.agentId !== 'codex' || agent.scopeKey !== core.binding.scopeKey || !agent.installed) return unknown;
  const pool = snapshot.pools?.find(row => row.scopeKey === core.binding.scopeKey);
  const quota = pool?.quota;
  if (quota?.scopeKey !== core.binding.scopeKey) return unknown;
  const summary = summarizeQuota(quota, { now });
  if (!['available', 'low', 'exhausted'].includes(summary.state)) return unknown;
  return { state: summary.state === 'exhausted' ? 'depleted' : summary.state,
    remainingPercent: summary.remainingPercent, resetAt: time(summary.resetAt), observedAt: time(quota.observedAt) };
}
function lamp(health, quota) {
  if (quota.state === 'depleted') return ['off', 'quota-depleted'];
  if (health.state === 'unavailable') return ['off', 'health-unavailable'];
  if (health.state === 'checking') return ['dim', 'health-checking'];
  if (health.state === 'stale') return ['dim', 'health-stale'];
  if (quota.state === 'low') return ['dim', 'quota-low'];
  if (health.state === 'healthy') return ['on', 'health-healthy'];
  if (quota.state === 'available') return ['unknown', 'quota-available'];
  return ['unknown', 'not-observed'];
}
function modelView(value, limit = 100) {
  if (!Array.isArray(value) || limit < 1) return [];
  const rows = [], seen = new Set();
  for (const item of value) {
    if (rows.length >= limit) break;
    const id = label(item?.id || item?.model);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = label(item?.name || item?.displayName) || id;
    rows.push({ id, name });
  }
  return rows;
}
function magpieView(value) {
  const models = modelView(value?.models);
  const reportedCount = Number.isSafeInteger(value?.modelCount) && value.modelCount >= 0 ? value.modelCount : 0;
  return { installed: typeof value?.installed === 'boolean' ? value.installed : null,
    enabled: typeof value?.enabled === 'boolean' ? value.enabled : null,
    state: ['active', 'pending', 'failed', 'stopped'].includes(value?.state) ? value.state : 'unknown',
    modelCount: Math.max(reportedCount, models.length),
    models };
}
const evidenceState = value => value === true || value === 'yes' ? 'yes'
  : value === false || value === 'no' ? 'no' : 'unknown';
function harnessesView(catalog, detection, workspace = null) {
  const rows = new Map();
  for (const descriptor of catalog) {
    const id = label(descriptor?.id), kind = descriptor?.kind;
    if (!id || !/^(?:[a-z0-9][a-z0-9_-]{0,79}|agent:[a-z0-9][a-z0-9_-]{0,79})$/.test(id) ||
        !['api', 'native'].includes(kind) || (kind === 'native') !== id.startsWith('agent:') || rows.has(id)) continue;
    const found = kind === 'native' && detection.find(row => row?.id === id.slice(6));
    // Only cached Codex model discovery is safe to expose here. API and ACP
    // model lists are scoped to a selected BOT/connection and are read on
    // demand by the executor dialog; inventing a shared list would mislabel
    // what the provider actually offers.
    const agents = kind === 'native' && id === 'agent:codex'
      ? (Array.isArray(workspace?.agents) ? workspace.agents.filter(agent => agent?.agentId === 'codex' && agent.installed === true) : [])
      : [];
    const models = modelView(agents.flatMap(agent => Array.isArray(agent.models) ? agent.models : []));
    const modelStatus = models.length
      ? agents.some(agent => agent.modelStatus === 'live') ? 'live' : 'cached'
      : 'unknown';
    rows.set(id, { id, name: label(descriptor.name) || id, kind,
      installed: kind === 'api' ? 'yes' : evidenceState(found?.installed),
      // A saved BOT binding is occupancy, not credential/configuration evidence.
      // Only the host may supply this explicit cached configuration fact.
      configured: evidenceState(descriptor.configured),
      // Installation and declared capabilities cannot prove login/protocol/run readiness.
      readiness: 'unknown', modelStatus, models });
  }
  return [...rows.values()];
}
/** All dependencies read local saved/cache state; no probes or lifecycle calls. */
function officeAvailability({ getState, bindingForBot, describeHarness, inspectHealth,
  getWorkspaceSnapshot = () => null, contextForAgent = () => null, peekMagpie = () => null,
  getHarnessCatalog, getAgentDetection = () => null, now = Date.now } = {}) {
  const observed = now();
  let workspace, magpie;
  try { workspace = getWorkspaceSnapshot(); } catch (_) { workspace = null; }
  try { magpie = peekMagpie(); } catch (_) { magpie = null; }
  const boundDescriptions = [];
  const bots = (getState()?.bots || []).map(bot => {
    let binding, description, receipt;
    try { binding = bindingForBot(bot); description = describeHarness(binding.executorId); } catch (_) {}
    const harnessId = label(binding?.executorId) || 'unknown';
    const harnessName = label(description?.name) || harnessId;
    if (description && binding) boundDescriptions.push({ ...description, id: binding.executorId });
    const model = label(binding?.model) || null;
    // Existing native health fingerprints omit account/context and cannot prove
    // availability for one account. Keep those receipts unknown until scoped.
    if (binding && description?.kind === 'api' && bot.executionLocation !== 'node') {
      try { receipt = inspectHealth(bot); } catch (_) {}
    }
    const health = healthView(receipt, observed);
    let quota;
    try { quota = binding?.executorId === 'agent:codex' ? quotaView(bot, workspace, contextForAgent, observed) : unknownQuota(); }
    catch (_) { quota = unknownQuota(); }
    const [light, reason] = binding ? lamp(health, quota) : ['unknown', 'binding-unavailable'];
    return { botId: bot.id, bindingRevision: Number.isSafeInteger(bot.settingsRevision) && bot.settingsRevision >= 0 ? bot.settingsRevision : 0,
      harnessId, harnessName, model, health, quota, light, reason };
  });
  let catalog, detection;
  try { catalog = typeof getHarnessCatalog === 'function' ? getHarnessCatalog() : null; } catch (_) {}
  try { detection = getAgentDetection(); } catch (_) {}
  // Compatibility fallback for older callers only. Production supplies the full
  // admitted catalog; an explicitly empty catalog stays empty, even with BOTs.
  if (!Array.isArray(catalog)) catalog = boundDescriptions;
  return { observedAt: time(observed), bots,
    harnesses: harnessesView(catalog, Array.isArray(detection) ? detection : [], workspace), magpie: magpieView(magpie) };
}
// Observe only operations explicitly requested through the existing Magpie host.
// Keeping this adapter here preserves the byte-pinned upstream host untouched.
function withMagpieAvailabilityCache(host) {
  let cached = null;
  const observe = operation => async (...args) => {
    try {
      const result = await operation(...args);
      const status = result?.status;
      cached = status ? magpieView({ installed: !!status.installed, enabled: status.enabled,
        state: status.state, models: status.models, modelCount: Array.isArray(status.models) ? status.models.length : 0 }) : null;
      return result;
    } catch (error) { cached = null; throw error; }
  };
  return Object.freeze({ ...host, invoke: observe(host.invoke),
    importSelectedBundle: observe(host.importSelectedBundle),
    peekStatus: () => cached ? { ...cached } : null,
    close: (...args) => { cached = null; return host.close(...args); } });
}
module.exports = { officeAvailability, healthView, quotaView, magpieView, withMagpieAvailabilityCache };
