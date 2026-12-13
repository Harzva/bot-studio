'use strict';

const { discoverGrokBots, readGrokBotCandidate } = require('./grokbot-discovery');
const { exportProfile, planImport } = require('./meta-profile');
const { normalizeMarketInstalled } = require('./market-installed');

const active = bot => bot.deleted !== true && !bot.archivedAt && !bot.deletedAt && !bot.revokedAt && !bot.unsupportedReason &&
  !bot.nodeHostId && !['node', 'remote'].includes(bot.executionLocation);
const sourceOf = bot => bot.localDiscoverySource?.schema === 1 && bot.localDiscoverySource.source === 'grokbot' &&
  /^grokbot_[a-f0-9]{40}$/.test(bot.localDiscoverySource.id)
  ? bot.localDiscoverySource.id : null;

function botOrigins(state, installedMarketBotIds = []) {
  const installed = new Set(installedMarketBotIds);
  for (const record of normalizeMarketInstalled(state.marketInstalled)) for (const bot of record.bots) installed.add(bot.botId);
  return new Map(state.bots.map(bot => {
    if (sourceOf(bot)) return [bot.id, { source: 'grokbot', sourceLabel: '本机 GrokBot' }];
    if (installed.has(bot.id)) return [bot.id, { source: 'market', sourceLabel: 'BOT 市场' }];
    const request = bot.creationRequest?.id || '';
    if (/^(?:(?:starter|project)_bot_[a-f0-9]{64}|discovery_[a-f0-9]{48})$/.test(request)) {
      return [bot.id, { source: 'generated', sourceLabel: '根据工程及 Agent 生成' }];
    }
    return [bot.id, { source: 'local', sourceLabel: '现有资料库' }];
  }));
}

function createDiscoveryBotImport({ appData, getState, getConfig, getReservedBotIds, getMarketBots, commit }) {
  function eligible({ id, projectId, rootPaths }, projects) {
    if (!projects.some(project => project.id === projectId)) return null;
    const state = getState();
    if (!state.bots.some(bot => bot.id === state.primaryBotId && active(bot))) return null;
    const existing = state.bots.find(bot => sourceOf(bot) === id);
    if (existing) return active(existing) ? { existing } : null;
    if (!appData) return null;
    const candidate = readGrokBotCandidate({ appData, bots: state.bots, projects, id });
    if (candidate?.matchedRoots.length && !candidate.matchedRoots.some(match =>
      match.projectId === projectId && rootPaths.includes(match.rootPath))) return null;
    return candidate?.row?.configAvailable === true && candidate.profile ? candidate : null;
  }

  return {
    origins: () => botOrigins(getState(), getMarketBots()),
    catalog: projects => appData ? discoverGrokBots({ appData, bots: getState().bots, projects }) : [],
    resolve(input, projects) { return eligible(input, projects) ? { ok: true, eligible: true } : null; },
    import(input, projects) {
      input.guard();
      const candidate = eligible(input, projects);
      if (!candidate) return { ok: false, code: 'DPI_BOT_SOURCE_UNAVAILABLE' };
      if (candidate.existing) return { ok: true, botId: candidate.existing.id, reused: true };
      const state = getState();
      const id = input.id;
      const profile = exportProfile({ bots: [{
        id, name: candidate.profile.name,
        ...(candidate.profile.avatar ? { avatar: candidate.profile.avatar } : {}),
        ...(candidate.profile.title ? { title: candidate.profile.title } : {}),
        ...(candidate.profile.section ? { section: candidate.profile.section } : {}),
        ...(candidate.profile.color ? { color: candidate.profile.color } : {}),
        persona: candidate.profile.persona || '', skills: candidate.profile.skills || [],
        model: 'auto', harness: 'dsh', toolsEnabled: false, containerEnabled: false
      }], primaryBotId: null }, {});
      const plan = planImport(profile, state, getConfig(), { useImportedPrimary: false,
        applyPreferences: false, reservedBotIds: getReservedBotIds() });
      if (!plan.ok) return plan;
      const botId = plan.report.botIdMap[id];
      const imported = plan.state.bots.find(bot => bot.id === botId);
      // The imported role uses the Vault's own model connection. Foreign
      // provider configuration, permissions and login state never enter it.
      imported.providerId = '';
      imported.localDiscoverySource = { schema: 1, source: 'grokbot', id };
      plan.state.ownerSettingsRevision = (state.ownerSettingsRevision || 0) + 1;
      input.guard();
      if (getState() !== state) return { ok: false, code: 'DPI_BOT_SOURCE_CHANGED' };
      const saved = commit(plan.state);
      return saved?.ok ? { ok: true, botId, reused: false } : { ok: false, code: 'DPI_BOT_CREATE_FAILED' };
    }
  };
}

module.exports = { createDiscoveryBotImport, botOrigins };
