'use strict';

// Read-only projections for the health center's Harness and provider/model
// tabs. These functions never persist anything and never expose credentials:
// provider rows carry only a stable identityKey (a SHA-256 fingerprint) and a
// boolean for key presence.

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
    if (![...models.values()].some((row) => row.model === text(profile.model))) {
      addModel(profile.model, null, null);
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
    out.push({
      id,
      name: id,
      kind: native ? 'native' : 'api',
      recon,
      lamp: lampOf(layers),
      counts,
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

function latencyBand(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  if (ms < 500) return 'fast';
  if (ms < 2000) return 'normal';
  if (ms < 8000) return 'slow';
  return 'very_slow';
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
      const layer = asObject(layers[id]);
      const summary = asObject(asObject(historyFor(sourceRow.id, id)).summary);
      return {
        status: text(layer.status) || 'unchecked',
        score: Number.isFinite(layer.score) ? layer.score : null,
        availability24h: Number.isFinite(summary.availability24h) ? summary.availability24h : null,
        availability72h: Number.isFinite(summary.availability72h) ? summary.availability72h : null,
        samples24h: Number.isFinite(summary.samples24h) ? summary.samples24h : 0,
        latencyBand: latencyBand(summary.latencyP95Ms24h),
      };
    };
    const model = layerView('model');
    const stale = sourceRow.stale === true || (Number.isFinite(sourceRow.expiresAt) && sourceRow.expiresAt <= now);
    const dispatchHint = model.status === 'unhealthy' ? 'blocked'
      : (stale || model.status === 'unchecked' || model.status === 'unverified') ? 'recheck'
        : model.status === 'degraded' ? 'caution' : 'ok';
    return {
      botId: text(sourceRow.id),
      name: text(sourceRow.name) || text(sourceRow.id),
      status: text(sourceRow.status) || 'unchecked',
      overall: text(sourceRow.overall) || text(sourceRow.status) || 'unchecked',
      stale,
      checkedAt: Number.isFinite(sourceRow.checkedAt) ? sourceRow.checkedAt : null,
      freshUntil: Number.isFinite(sourceRow.expiresAt) ? sourceRow.expiresAt : null,
      layers: {
        binding: layerView('binding'),
        harness: layerView('harness'),
        model,
      },
      dispatchHint,
    };
  });
}

module.exports = { providerViews, harnessViews, agentProjection, lampOf, latencyBand, LAYER_STATUS };
