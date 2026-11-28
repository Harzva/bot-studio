'use strict';

// Read-only projections for the health center's Harness and provider/model
// tabs. These functions never persist anything and never expose credentials:
// provider rows carry only a stable identityKey (a SHA-256 fingerprint) and a
// boolean for key presence.

const { DSH_VERSION, DSH_RUNTIME_VERSION, describeDshCoreStatus } = require('./dsh-core-compat');

const LAYER_STATUS = Object.freeze({
  healthy: 'ok',
  degraded: 'warn',
  unhealthy: 'bad',
  unchecked: 'unknown',
  unverified: 'unknown',
  stale: 'warn',
  checking: 'unknown',
  not_applicable: 'unknown',
});

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function uniqueNames(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    if (!row || !row.botId || seen.has(row.botId)) continue;
    seen.add(row.botId);
    out.push({ botId: row.botId, name: text(row.name) || row.botId });
  }
  return out;
}

function lampOf(statuses) {
  if (!statuses.length) return 'unknown';
  const set = new Set(statuses.map((status) => LAYER_STATUS[status] || 'unknown'));
  if (set.has('bad')) return 'bad';
  if (set.has('warn')) return 'warn';
  if (set.has('unknown')) return 'unknown';
  return 'ok';
}

function receiptView(receipt) {
  const row = asObject(receipt);
  return {
    status: text(row.status) || 'unprobed',
    overall: text(row.overall) || null,
    score: Number.isFinite(row.score) ? row.score : null,
    checkedAt: Number.isFinite(row.checkedAt) && row.checkedAt > 0 ? row.checkedAt : null,
    expiresAt: Number.isFinite(row.expiresAt) && row.expiresAt > 0 ? row.expiresAt : null,
    cooling: row.cooling === true,
    identityKey: text(row.identityKey),
  };
}

// One provider card per configured profile. profile.model is always listed so
// configured-but-unused models appear honestly as "unprobed" instead of
// disappearing. Additional models used by Bots on the same profile are merged
// by identity fingerprint, never by model name alone.
function providerViews(input) {
  const source = asObject(input);
  const profiles = asArray(source.profiles);
  const bots = asArray(source.bots);
  const describe = typeof source.describe === 'function' ? source.describe : () => null;
  const inspect = typeof source.inspect === 'function' ? source.inspect : () => null;
  const described = new Map();
  for (const bot of bots) {
    if (!bot || typeof bot.id !== 'string') continue;
    let info = null;
    try { info = describe(bot); } catch (_) { info = null; }
    described.set(bot.id, info);
  }
  const providers = [];
  for (const profile of profiles) {
    if (!profile || typeof profile.id !== 'string' || !profile.id) continue;
    const usedBy = [];
    const models = new Map();
    const addModel = (modelName, receipt, bot) => {
      const model = text(modelName).trim();
      if (!model) return;
      const view = receiptView(receipt);
      const mapKey = model + '\u0000' + view.identityKey;
      if (!models.has(mapKey)) {
        models.set(mapKey, {
          model,
          identityKey: view.identityKey,
          status: view.status,
          overall: view.overall,
          score: view.score,
          checkedAt: view.checkedAt,
          expiresAt: view.expiresAt,
          cooling: view.cooling,
          sharedBots: [],
        });
      }
      if (bot && bot.id) models.get(mapKey).sharedBots.push({ botId: bot.id, name: text(bot.name) || bot.id });
    };
    for (const bot of bots) {
      if (!bot || typeof bot.id !== 'string') continue;
      const info = described.get(bot.id);
      if (asObject(info).external === true) continue;
      const providerId = text(asObject(info).providerId) || text(bot.providerId);
      if (providerId !== profile.id) continue;
      usedBy.push({ botId: bot.id, name: text(bot.name) || bot.id });
      const model = text(asObject(info).model) || text(bot.model) || text(profile.model);
      const identity = asObject(asObject(info).identity);
      let receipt = null;
      if (identity.apiKey || identity.baseUrl || identity.model) {
        try { receipt = inspect(identity); } catch (_) { receipt = null; }
      }
      addModel(model, receipt, bot);
    }
    // The configured model appears even when no Bot currently uses it, but
    // only once: if a Bot already reported that model, its real receipt wins.
    const configuredModel = text(profile.model).trim();
    if (configuredModel && ![...models.values()].some((row) => row.model === configuredModel)) {
      addModel(configuredModel, null, null);
    }
    const rows = [...models.values()];
    for (const row of rows) row.sharedBots = uniqueNames(row.sharedBots);
    const statuses = rows.map((row) => row.status === 'unprobed' ? 'unchecked' : row.status);
    providers.push({
      id: profile.id,
      name: text(profile.name) || profile.id,
      hasKey: profile.hasKey === true,
      configuredModel: text(profile.model),
      usedBy: uniqueNames(usedBy),
      models: rows,
      lamp: lampOf(statuses),
    });
  }
  return providers;
}

// Harness cards group Bots by the executor id that the health center already
// probed. A harness is only "ok" when every member Bot's Harness layer is ok;
// unprobed native/remote harnesses stay "unknown", never a guess of failure.
function harnessViews(rows) {
  const groups = new Map();
  const harnessStatus = (row) => {
    const layers = asObject(asObject(row).layers);
    const harness = asObject(layers.harness);
    return text(harness.status) || 'unchecked';
  };
  for (const row of asArray(rows)) {
    if (!row || typeof row.id !== 'string') continue;
    const wiring = asArray(row.checks).find((check) => check && check.id === 'wiring');
    const harness = text(wiring && wiring.harness) || text(row.harness) || 'unknown';
    if (!groups.has(harness)) groups.set(harness, []);
    groups.get(harness).push(row);
  }
  const out = [];
  for (const [id, members] of groups) {
    const layers = members.map(harnessStatus);
    const checks = members.map((row) => asArray(row.checks).find((check) => check && check.id === 'wiring')).filter(Boolean);
    const detailCodes = new Set(checks.map((check) => text(check.detailCode)).filter(Boolean));
    const native = id.startsWith('agent:') || members.some((row) => row.external === true);
    let recon = 'unknown';
    if (detailCodes.has('harness_locked') || detailCodes.has('harness_unavailable')) recon = 'blocked';
    else if (detailCodes.has('harness_missing')) recon = 'missing';
    else if (detailCodes.has('native_login_unverified')) recon = 'installed';
    else if (detailCodes.has('wiring_ok')) recon = 'configured';
    else if (detailCodes.has('remote_unprobed') || detailCodes.has('native_unprobed') || detailCodes.has('external_unsupported')) recon = 'unprobed';
    const counts = { ok: 0, warn: 0, bad: 0, unknown: 0 };
    for (const status of layers) counts[LAYER_STATUS[status] || 'unknown'] += 1;
    const dshMeta = id === 'dsh' ? describeDshCoreStatus() : null;
    out.push({
      id,
      name: id,
      kind: native ? 'native' : 'api',
      recon,
      lamp: lampOf(layers),
      counts,
      ...(dshMeta ? {
        coreVersion: dshMeta.dshVersion || DSH_VERSION,
        runtimeVersion: dshMeta.runtimeVersion || DSH_RUNTIME_VERSION,
        coreBadge: dshMeta.badgeLabel
      } : {}),
      members: members.map((row) => ({
        botId: row.id,
        name: text(row.name) || row.id,
        status: harnessStatus(row),
      })),
      detailCodes: [...detailCodes].slice(0, 8),
      lastCheckedAt: members.reduce((latest, row) => Math.max(latest, Number(row.checkedAt) || 0), 0) || null,
    });
  }
  out.sort((a, b) => {
    const rank = { bad: 0, warn: 1, unknown: 2, ok: 3 };
    return (rank[a.lamp] - rank[b.lamp]) || a.name.localeCompare(b.name);
  });
  return out;
}

function observedCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function harnessWorkspaceViews(health, input) {
  const development = asObject(input);
  const groups = new Map();
  const get = id => {
    if (!groups.has(id)) groups.set(id, { id, health: null, installation: null, history: null, execution: null });
    return groups.get(id);
  };
  for (const row of asArray(health)) if (row?.id) get(row.id).health = row;
  for (const row of asArray(development.installations?.agents)) if (row?.harnessId) get(row.harnessId).installation = row;
  for (const row of asArray(development.history?.harnesses)) if (row?.id) get(row.id).history = row;
  for (const row of asArray(development.harnesses)) if (row?.id) get(row.id).execution = row;
  const directoryFacts = development.directoryFacts;
  const directoryByRoot = new Map();
  for (const directory of asArray(directoryFacts?.directories)) {
    for (const rootId of asArray(directory.rootIds)) directoryByRoot.set(rootId, directory.id);
  }
  const runsByHarness = new Map();
  for (const run of asArray(development.runs)) {
    if (run?.observation !== 'confirmed' || !run.harnessId) continue;
    if (!runsByHarness.has(run.harnessId)) runsByHarness.set(run.harnessId, []);
    runsByHarness.get(run.harnessId).push(run);
  }
  const executionStatus = development.coverage?.status ?? 'unavailable';
  const executionComplete = executionStatus === 'observed' && Array.isArray(development.harnesses) &&
    !development.harnesses.some(row => row?.id == null);
  const historyStatus = development.history?.status ?? 'unavailable';
  for (const group of groups.values()) {
    const { history, execution } = group;
    const runs = runsByHarness.get(group.id) ?? [];
    const sources = asArray(history?.sources);
    const historyComplete = historyStatus === 'available' && history?.coverage === 'complete';
    const executionCount = value => execution ? observedCount(value) : executionComplete ? 0 : null;
    const runsComplete = executionComplete && Array.isArray(development.runs) && runs.length === executionCount(execution?.runCount);
    const directoryIds = new Set();
    const addDirectory = rootId => {
      const directoryId = directoryByRoot.get(rootId);
      if (directoryId == null) return false;
      directoryIds.add(directoryId);
      return true;
    };
    let directoriesComplete = Array.isArray(directoryFacts?.directories) && historyComplete && runsComplete && sources.length > 0;
    for (const run of runs) if (!addDirectory(run.rootId)) directoriesComplete = false;
    for (const source of sources) {
      const projects = asArray(source.projects);
      if (projects.length !== source.projectCount) directoriesComplete = false;
      for (const project of projects) {
        if (!project.rootIds?.length) directoriesComplete = false;
        for (const rootId of asArray(project.rootIds)) if (!addDirectory(rootId)) directoriesComplete = false;
      }
    }

    const historySessionCount = observedCount(history?.sessionCount);
    const runNativeSessionCount = executionCount(execution?.nativeSessionCount);
    // History inventory provides totals per source, but no session IDs to join
    // against Run receipts or another history source. A single nonempty source
    // can provide the total when all other sources have an observed zero.
    let uniqueNativeCount = null;
    if (historyComplete && runsComplete && runs.every(run => run.nativeSession != null) &&
        sources.length && historySessionCount !== null && runNativeSessionCount !== null &&
        sources.every(source => source.coverage === 'complete' && observedCount(source.sessionCount) !== null) &&
        sources.filter(source => source.sessionCount > 0).length + Number(runNativeSessionCount > 0) <= 1) {
      uniqueNativeCount = historySessionCount + runNativeSessionCount;
    }
    group.workspace = {
      spaceId: development.spaceId ?? null,
      scopeRevision: development.scopeRevision ?? null,
      coverage: { history: historyStatus, historyHarness: history?.coverage ?? null,
        historyObservedAt: development.history?.observedAt ?? null,
        execution: executionComplete ? 'observed' : executionStatus === 'observed' ? 'partial' : executionStatus },
      directories: { ids: [...directoryIds].sort(), count: directoryIds.size || (directoriesComplete ? 0 : null),
        coverage: directoriesComplete ? 'complete' : directoryIds.size ? 'partial' : 'unavailable' },
      projects: { historyCount: observedCount(history?.projectCount), workspaceCount: executionCount(execution?.projectIds?.length) },
      sessions: { historyCount: historySessionCount, runNativeCount: runNativeSessionCount, uniqueNativeCount },
    };
  }
  return [...groups.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function latencyBand(value) {
  // A missing latency is not a fast 0ms response.
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'unknown';
  const ms = value;
  if (ms < 500) return 'fast';
  if (ms < 2000) return 'normal';
  if (ms < 8000) return 'slow';
  return 'very_slow';
}

function layerIdentityKey(row, id) {
  const source = asObject(row);
  const layers = asObject(source.layers);
  const layer = asObject(layers[id === 'binding' ? 'bot' : id] || layers[id]);
  const identities = asObject(source.layerIdentityKeys);
  if (typeof identities[id] === 'string') return identities[id];
  if (typeof layer.identityKey === 'string') return layer.identityKey;
  // Model evidence may be shared; binding and Harness identities are owned
  // independently. Missing identities cannot borrow a model fingerprint.
  return id === 'model' ? text(source.identityKey) : '';
}

// Agent-facing read-only projection. Deliberately excludes credentials,
// base URLs, raw errors, token details and personality annotations. `unknown`
// must be consumed as unknown, never as healthy or down.
function agentProjection(input) {
  const source = asObject(input);
  const rows = asArray(source.rows);
  const historyFor = typeof source.history === 'function' ? source.history : () => ({});
  const now = Number.isFinite(source.now) ? source.now : Date.now();
  return rows.map((row) => {
    const sourceRow = asObject(row);
    const layers = asObject(sourceRow.layers);
    const layerView = (id) => {
      const layer = asObject(layers[id === 'binding' ? 'bot' : id] || layers[id]);
      const identityKey = layerIdentityKey(sourceRow, id);
      let rawHistory = null;
      try { rawHistory = historyFor(sourceRow.id, id, { modelIdentityKey: identityKey }); } catch (_) { rawHistory = null; }
      const reported = asObject(asObject(rawHistory).summary);
      const summary = identityKey && reported.identityKey === identityKey && reported.identityScope === 'selected_identity' ? reported : {};
      return {
        status: text(layer.status) || 'unchecked',
        score: Number.isFinite(layer.score) ? layer.score : null,
        availability24h: Number.isFinite(summary.availability24h) ? summary.availability24h : null,
        availability72h: Number.isFinite(summary.availability72h) ? summary.availability72h : null,
        samples24h: Number.isFinite(summary.samples24h) ? summary.samples24h : 0,
        latencyBand: latencyBand(summary.latencyP95Ms24h),
        statistics: text(summary.statistics) || 'unavailable',
        sourceEvidence: text(summary.sourceEvidence) || 'unobserved',
      };
    };
    const binding = layerView('binding');
    const harness = layerView('harness');
    const model = layerView('model');
    const resource = asObject(sourceRow.agentHealth);
    const resourceStatus = text(resource.status) || 'unverified';
    const resourceDispatchHint = resourceStatus === 'unhealthy' ? 'blocked'
      : resourceStatus === 'degraded' ? 'constrained' : resourceStatus === 'healthy' ? 'ok' : 'recheck';
    const agentHealth = {
      status: resourceStatus,
      score: Number.isFinite(resource.score) ? resource.score : null,
      bottleneck: text(resource.bottleneck),
      checkedAt: Number.isFinite(resource.checkedAt) ? resource.checkedAt : null,
      dispatchHint: resourceDispatchHint,
      identityKey: text(resource.identityKey),
    };
    const stale = sourceRow.stale === true || (Number.isFinite(sourceRow.expiresAt) && sourceRow.expiresAt <= now);
    const owner = asObject(sourceRow.execution);
    const blockingReasons = [];
    if (owner.blocked === true) blockingReasons.push('execution_blocked');
    if (owner.unknownOutcome === true) blockingReasons.push('execution_unknown');
    if (owner.pendingApproval === true) blockingReasons.push('pending_approval');
    for (const [id, layer] of [['binding', binding], ['harness', harness], ['model', model]]) {
      if (layer.status === 'unhealthy') blockingReasons.push(id + '_unhealthy');
    }
    const layerStates = [binding, harness, model].map((item) => item.status);
    const dispatchHint = blockingReasons.length ? 'blocked'
      : (stale || layerStates.some((status) => !['healthy', 'degraded'].includes(status))) ? 'recheck'
        : layerStates.includes('degraded') ? 'caution' : 'ok';
    return {
      botId: text(sourceRow.id),
      name: text(sourceRow.name) || text(sourceRow.id),
      status: text(sourceRow.status) || 'unchecked',
      overall: text(sourceRow.overall) || text(sourceRow.status) || 'unchecked',
      stale,
      checkedAt: Number.isFinite(sourceRow.checkedAt) ? sourceRow.checkedAt : null,
      freshUntil: Number.isFinite(sourceRow.expiresAt) ? sourceRow.expiresAt : null,
      layers: {
        binding,
        harness,
        model,
      },
      agentHealth,
      dispatchHint,
      dispatchAuthority: 'owner_only',
      blockingReasons,
    };
  });
}

module.exports = { providerViews, harnessViews, harnessWorkspaceViews, agentProjection, lampOf, latencyBand, layerIdentityKey, LAYER_STATUS };
