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
function magpieView(value) {
  return { installed: typeof value?.installed === 'boolean' ? value.installed : null,
    enabled: typeof value?.enabled === 'boolean' ? value.enabled : null,
    state: ['active', 'pending', 'failed', 'stopped'].includes(value?.state) ? value.state : 'unknown',
    modelCount: Number.isSafeInteger(value?.modelCount) && value.modelCount >= 0 ? value.modelCount : 0 };
}
/** All dependencies read local saved/cache state; no probes or lifecycle calls. */
function officeAvailability({ getState, bindingForBot, describeHarness, inspectHealth,
  getWorkspaceSnapshot = () => null, contextForAgent = () => null, peekMagpie = () => null, now = Date.now } = {}) {
  const observed = now();
  let workspace, magpie;
  try { workspace = getWorkspaceSnapshot(); } catch (_) { workspace = null; }
  try { magpie = peekMagpie(); } catch (_) { magpie = null; }
  const bots = (getState()?.bots || []).map(bot => {
    let binding, description, receipt;
    try { binding = bindingForBot(bot); description = describeHarness(binding.executorId); } catch (_) {}
    const harnessId = label(binding?.executorId) || 'unknown';
    const harnessName = label(description?.name) || harnessId;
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
    return { botId: bot.id, harnessId, harnessName, model, health, quota, light, reason };
  });
  return { observedAt: time(observed), bots,
    harnesses: [...new Map(bots.filter(bot => bot.harnessId !== 'unknown').map(bot =>
      [bot.harnessId, { id: bot.harnessId, name: bot.harnessName }])).values()], magpie: magpieView(magpie) };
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
        state: status.state, modelCount: Array.isArray(status.models) ? status.models.length : 0 }) : null;
      return result;
    } catch (error) { cached = null; throw error; }
  };
  return Object.freeze({ ...host, invoke: observe(host.invoke),
    importSelectedBundle: observe(host.importSelectedBundle),
    peekStatus: () => cached ? { ...cached } : null,
    close: (...args) => { cached = null; return host.close(...args); } });
}
module.exports = { officeAvailability, healthView, quotaView, magpieView, withMagpieAvailabilityCache };
