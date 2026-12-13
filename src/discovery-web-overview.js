'use strict';

// Local loopback interactive HTML overview server + standalone HTML generator
// for Local Project Discovery priority ranking, batch confirmation, and Bot handoff.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const controlPlaneSync = require('./control-plane-sync');
const { computeControlPlaneMerkle, buildSyncPlan } = controlPlaneSync;

let _sessionAssetSynthesizer = null;
function getSessionAssetSynthesizer() {
  if (_sessionAssetSynthesizer) return _sessionAssetSynthesizer;
  try {
    _sessionAssetSynthesizer = require('./session-asset-synthesizer');
  } catch {
    _sessionAssetSynthesizer = {};
  }
  return _sessionAssetSynthesizer;
}

let _evolutionCore = null;
function getEvolutionCore() {
  if (_evolutionCore) return _evolutionCore;
  try {
    _evolutionCore = require('./evolution-core');
  } catch {
    _evolutionCore = {};
  }
  return _evolutionCore;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForInlineScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function redactPreviewLine(line) {
  return String(line ?? '')
    .replace(/-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----[\s\S]*/g, '[redacted-private-key]')
    .replace(/(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|AIza|AKIA|xox[bpas]-)[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/(?:api[_ -]?key|token|password|secret|private[_ -]?key|credential|authorization)\s*[:=]\s*["']?[^\s"'\r\n]+/ig, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/ig, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/(?:\/(?:Users|home)\/[^\s"'`]+|[A-Za-z]:\\Users\\[^\s"'`]+)/g, '[private-path]');
}

function sanitizeDiffSummary(diff) {
  if (!diff || typeof diff !== 'object') return null;
  return {
    changed: Boolean(diff.changed),
    frontmatterChanged: Boolean(diff.frontmatterChanged),
    bodyChanged: Boolean(diff.bodyChanged),
    addedLines: Number.isFinite(diff.addedLines) ? diff.addedLines : 0,
    removedLines: Number.isFinite(diff.removedLines) ? diff.removedLines : 0,
    previewLines: (Array.isArray(diff.previewLines) ? diff.previewLines : []).slice(0, 24).map(redactPreviewLine),
  };
}

function sanitizeCapAssetItem(item) {
  if (!item || typeof item !== 'object') return null;
  const out = {
    name: redactPreviewLine(String(item.name || '')),
    kind: String(item.kind || ''),
    sharedLink: Boolean(item.sharedLink),
    origin: String(item.origin || 'user'),
  };
  if (item.kindLabel) out.kindLabel = String(item.kindLabel);
  if (typeof item.description === 'string' && item.description) out.description = redactPreviewLine(item.description);
  if (Array.isArray(item.accounts) && item.accounts.length) out.accounts = item.accounts.map(a => redactPreviewLine(String(a || '')));
  if (item.schedule) out.schedule = redactPreviewLine(String(item.schedule));
  if (item.projectId) out.projectId = String(item.projectId);
  if (item.projectName) out.projectName = redactPreviewLine(String(item.projectName));
  if (item.identity && typeof item.identity === 'object') {
    out.identity = {
      slug: String(item.identity.slug || ''),
      runtime: String(item.identity.runtime || ''),
      physicalIdHash: item.identity.physicalIdHash || null,
      inodeKey: item.identity.inodeKey || null,
    };
  }
  if (item.content && typeof item.content === 'object') {
    out.content = {
      canonicalHash: item.content.canonicalHash || null,
      frontmatterHash: item.content.frontmatterHash || null,
      bodyHash: item.content.bodyHash || null,
      hashAlgorithm: item.content.hashAlgorithm || 'sha256',
      normalizedBy: item.content.normalizedBy || 'crlf-bom-trim-v1',
    };
  }
  if (item.stat && typeof item.stat === 'object') {
    out.stat = {
      mtimeMs: Number.isFinite(item.stat.mtimeMs) ? item.stat.mtimeMs : null,
      size: Number.isFinite(item.stat.size) ? item.stat.size : null,
      dev: Number.isFinite(item.stat.dev) ? item.stat.dev : null,
      ino: Number.isFinite(item.stat.ino) ? item.stat.ino : null,
    };
  }
  return out;
}

function sanitizeCapCatalogEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const variants = Array.isArray(entry.variants)
    ? entry.variants.map(v => {
      if (!v || typeof v !== 'object') return null;
      return {
        runtime: String(v.runtime || ''),
        name: redactPreviewLine(String(v.name || '')),
        accounts: Array.isArray(v.accounts) ? v.accounts.map(a => redactPreviewLine(String(a || ''))) : [],
        origin: String(v.origin || 'user'),
        sharedLink: Boolean(v.sharedLink),
        physicalIdHash: v.physicalIdHash || null,
        inodeKey: v.inodeKey || null,
        canonicalHash: v.canonicalHash || null,
        mtimeMs: Number.isFinite(v.mtimeMs) ? v.mtimeMs : null,
      };
    }).filter(Boolean)
    : undefined;
  return {
    name: redactPreviewLine(String(entry.name || '')),
    kind: String(entry.kind || ''),
    ...(entry.kindLabel ? { kindLabel: String(entry.kindLabel) } : {}),
    ...(typeof entry.description === 'string' && entry.description ? { description: redactPreviewLine(entry.description) } : {}),
    ...(entry.schedule ? { schedule: redactPreviewLine(String(entry.schedule)) } : {}),
    agents: Array.isArray(entry.agents) ? entry.agents.map(a => ({
      runtime: String(a.runtime || ''),
      name: String(a.name || ''),
      origin: String(a.origin || 'user'),
      sharedLink: Boolean(a.sharedLink),
      ...(Array.isArray(a.accounts) && a.accounts.length ? { accounts: a.accounts.map(ac => redactPreviewLine(String(ac || ''))) } : {}),
    })) : [],
    agentNames: Array.isArray(entry.agentNames) ? [...entry.agentNames] : [],
    projects: Array.isArray(entry.projects) ? entry.projects.map(p => ({ id: String(p.id || ''), name: redactPreviewLine(String(p.name || '')) })) : [],
    shared: Boolean(entry.shared),
    scope: String(entry.scope || 'agent-only'),
    ...(entry.sharedPool !== undefined ? { sharedPool: Boolean(entry.sharedPool) } : {}),
    ...(Array.isArray(entry.suggestedRoles) ? { suggestedRoles: [...entry.suggestedRoles] } : {}),
    ...(entry.syncTopology ? { syncTopology: String(entry.syncTopology) } : {}),
    ...(entry.canonicalHash !== undefined ? { canonicalHash: entry.canonicalHash || null } : {}),
    ...(entry.latestMtimeMs !== undefined ? { latestMtimeMs: Number.isFinite(entry.latestMtimeMs) ? entry.latestMtimeMs : null } : {}),
    ...(variants ? { variants } : {}),
    ...(entry.diffSummary !== undefined ? { diffSummary: sanitizeDiffSummary(entry.diffSummary) } : {}),
  };
}

function sanitizeAgentCapabilities(caps) {
  if (!caps || typeof caps !== 'object') return null;
  const buckets = ['skills', 'workflows', 'rules', 'subagents', 'mcpServers', 'plugins'];
  const agents = Array.isArray(caps.agents)
    ? caps.agents.map(a => {
      if (!a || typeof a !== 'object') return null;
      const clean = {
        runtime: String(a.runtime || ''),
        name: String(a.name || ''),
        isSharedPool: Boolean(a.isSharedPool),
        accounts: Array.isArray(a.accounts) ? [...a.accounts] : [],
        counts: a.counts && typeof a.counts === 'object' ? { ...a.counts } : {},
      };
      for (const b of buckets) {
        clean[b] = Array.isArray(a[b]) ? a[b].map(sanitizeCapAssetItem).filter(Boolean) : [];
      }
      return clean;
    }).filter(Boolean)
    : [];
  const catalog = Array.isArray(caps.catalog) ? caps.catalog.map(sanitizeCapCatalogEntry).filter(Boolean) : [];
  const byProject = {};
  if (caps.byProject && typeof caps.byProject === 'object') {
    for (const [pid, pCaps] of Object.entries(caps.byProject)) {
      if (!pCaps || typeof pCaps !== 'object') continue;
      byProject[pid] = {
        skills: Array.isArray(pCaps.skills) ? pCaps.skills.map(sanitizeCapAssetItem).filter(Boolean) : [],
        workflows: Array.isArray(pCaps.workflows) ? pCaps.workflows.map(sanitizeCapAssetItem).filter(Boolean) : [],
      };
    }
  }
  return {
    summary: caps.summary && typeof caps.summary === 'object' ? { ...caps.summary } : null,
    agents,
    catalog,
    byProject,
  };
}

function sanitizeSyncBinding(b) {
  if (!b || typeof b !== 'object') return null;
  return {
    slug: String(b.slug || ''),
    legacy: Boolean(b.legacy),
    policy: String(b.policy || 'live-ref'),
    state: String(b.state || 'IN_SYNC'),
    baseContentHash: b.baseContentHash || null,
    desiredHash: b.desiredHash || null,
    observedHash: b.observedHash || null,
    materializedHash: b.materializedHash || null,
    unsafeReasons: Array.isArray(b.unsafeReasons) ? b.unsafeReasons.map(String) : [],
    summary: typeof b.summary === 'string' ? redactPreviewLine(b.summary) : '',
    changedSections: sanitizeDiffSummary(b.changedSections),
  };
}

function sanitizeBotSyncReport(rep) {
  if (!rep || typeof rep !== 'object') return null;
  return {
    ...(rep.botId ? { botId: String(rep.botId) } : {}),
    ...(rep.summary && typeof rep.summary === 'object' ? { summary: { ...rep.summary } } : {}),
    bindings: Array.isArray(rep.bindings) ? rep.bindings.map(sanitizeSyncBinding).filter(Boolean) : [],
  };
}

function sanitizeControlPlane(cp) {
  if (!cp || typeof cp !== 'object') return null;
  const botSyncByBot = {};
  if (cp.botSyncByBot && typeof cp.botSyncByBot === 'object') {
    for (const [botId, entry] of Object.entries(cp.botSyncByBot)) {
      const clean = sanitizeBotSyncReport(entry);
      if (clean) botSyncByBot[botId] = clean;
    }
  }
  return {
    epoch: Number.isFinite(cp.epoch) ? cp.epoch : 1,
    revision: Number.isFinite(cp.revision) ? cp.revision : 0,
    watcherMode: typeof cp.watcherMode === 'string' ? cp.watcherMode : '',
    merkleRoot: typeof cp.merkleRoot === 'string' ? cp.merkleRoot : '',
    driftCount: Number.isFinite(cp.driftCount) ? cp.driftCount : 0,
    sharedLiveCount: Number.isFinite(cp.sharedLiveCount) ? cp.sharedLiveCount : 0,
    replicatedSyncedCount: Number.isFinite(cp.replicatedSyncedCount) ? cp.replicatedSyncedCount : 0,
    watchedDirsCount: Number.isFinite(cp.watchedDirsCount) ? cp.watchedDirsCount : 0,
    degradedDirsCount: Number.isFinite(cp.degradedDirsCount) ? cp.degradedDirsCount : 0,
    lastRefreshedAt: cp.lastRefreshedAt || null,
    botSyncSummary: cp.botSyncSummary && typeof cp.botSyncSummary === 'object' ? { ...cp.botSyncSummary } : null,
    botSyncByBot: cp.botSyncByBot ? botSyncByBot : null,
  };
}

function sanitizeDiscoveredBotSources(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw.counts && typeof raw.counts === 'object' ? raw.counts : {};
  const counts = {
    sources: Number.isFinite(c.sources) ? c.sources : 0,
    detected: Number.isFinite(c.detected) ? c.detected : 0,
    available: Number.isFinite(c.available) ? c.available : 0,
    imported: Number.isFinite(c.imported) ? c.imported : 0,
    unsupported: Number.isFinite(c.unsupported) ? c.unsupported : 0,
    notDetected: Number.isFinite(c.notDetected) ? c.notDetected : 0,
    candidates: Number.isFinite(c.candidates) ? c.candidates : 0,
  };
  const sources = Array.isArray(raw.sources)
    ? raw.sources.map(src => {
      if (!src || typeof src !== 'object') return null;
      const vaults = Array.isArray(src.vaults)
        ? src.vaults.map(v => {
          if (!v || typeof v !== 'object') return null;
          return {
            id: String(v.id || ''),
            name: redactPreviewLine(String(v.name || '')),
            count: Number.isFinite(v.count) ? v.count : 0,
          };
        }).filter(Boolean)
        : [];
      const candidates = Array.isArray(src.candidates)
        ? src.candidates.map(cand => {
          if (!cand || typeof cand !== 'object') return null;
          return {
            id: String(cand.id || ''),
            name: redactPreviewLine(String(cand.name || '')),
            sourceId: String(cand.sourceId || src.id || ''),
            sourceName: String(cand.sourceName || src.name || ''),
            ...(cand.vaultName ? { vaultName: redactPreviewLine(String(cand.vaultName)) } : {}),
            ...(cand.avatar ? { avatar: String(cand.avatar) } : {}),
            ...(cand.executorId ? { executorId: String(cand.executorId) } : {}),
            ...(cand.model ? { model: redactPreviewLine(String(cand.model)) } : {}),
            skillCount: Number.isFinite(cand.skillCount) ? cand.skillCount : 0,
            ...(typeof cand.description === 'string' && cand.description ? { description: redactPreviewLine(cand.description) } : {}),
            imported: Boolean(cand.imported),
          };
        }).filter(Boolean)
        : [];
      return {
        id: String(src.id || ''),
        name: String(src.name || src.id || ''),
        status: String(src.status || 'not_detected'),
        ...(typeof src.appVersion === 'string' && src.appVersion ? { appVersion: redactPreviewLine(src.appVersion) } : {}),
        ...(typeof src.signedIn === 'boolean' ? { signedIn: src.signedIn } : {}),
        candidateCount: Number.isFinite(src.candidateCount) ? src.candidateCount : candidates.length,
        importedCount: Number.isFinite(src.importedCount) ? src.importedCount : 0,
        detectedRootsCount: Number.isFinite(src.detectedRootsCount) ? src.detectedRootsCount : 0,
        ...(typeof src.note === 'string' && src.note ? { note: redactPreviewLine(src.note) } : {}),
        vaults,
        candidates,
      };
    }).filter(Boolean)
    : [];
  return {
    generatedAt: Number.isFinite(raw.generatedAt) ? raw.generatedAt : null,
    counts,
    sources,
  };
}

function sanitizePreviewBots(bots) {
  if (!Array.isArray(bots)) return [];
  return bots.map(bot => {
    if (!bot || typeof bot !== 'object') return bot;
    const next = { ...bot };
    if (bot.syncReport) next.syncReport = sanitizeBotSyncReport(bot.syncReport);
    if (Array.isArray(bot.attachedLocalSkills)) {
      next.attachedLocalSkills = bot.attachedLocalSkills.map(att => {
        if (typeof att === 'string') return att;
        if (!att || typeof att !== 'object') return att;
        const { pinnedBody, raw, physicalPath, filePath, path: _p, ...safeAtt } = att;
        return safeAtt;
      });
    }
    return next;
  });
}

function sanitizeEvidenceRef(ref) {
  if (!ref || typeof ref !== 'object') return null;
  return {
    sessionId: String(ref.sessionId || ''),
    agentId: String(ref.agentId || ''),
    turnRange: String(ref.turnRange || ''),
    snippetHash: String(ref.snippetHash || ''),
    lineRef: String(ref.lineRef || ''),
  };
}

function sanitizeEvolutionAsset(asset) {
  if (!asset || typeof asset !== 'object') return null;
  const meta = asset.evolutionMeta && typeof asset.evolutionMeta === 'object' ? asset.evolutionMeta : {};
  const funnel = meta.funnel && typeof meta.funnel === 'object' ? meta.funnel : {};
  const stageRaw = String(meta.stage || asset.stage || 'draft').toLowerCase();
  const stage = ['draft', 'verified', 'managed', 'drifted'].includes(stageRaw) ? stageRaw : 'draft';
  return {
    id: String(asset.id || asset.slug || ''),
    slug: String(asset.slug || asset.id || ''),
    kind: ['skill', 'workflow', 'bot'].includes(asset.kind) ? asset.kind : 'skill',
    title: redactPreviewLine(String(asset.title || asset.name || asset.slug || '')),
    name: redactPreviewLine(String(asset.name || asset.title || asset.slug || '')),
    description: redactPreviewLine(String(asset.description || '')),
    filename: String(asset.filename || ''),
    content: typeof asset.content === 'string' ? redactPreviewLine(asset.content) : '',
    canonicalHash: asset.canonicalHash ? String(asset.canonicalHash) : '',
    targetRuntime: asset.targetRuntime ? String(asset.targetRuntime) : '',
    botId: asset.botId ? String(asset.botId) : '',
    driftState: String(asset.driftState || (stage === 'drifted' ? 'drifted' : 'clean')),
    degraded: asset.degraded ? String(asset.degraded) : null,
    evidence: Array.isArray(asset.evidence) ? asset.evidence.map(e => redactPreviewLine(String(e || ''))).slice(0, 8) : [],
    evolutionMeta: {
      stage,
      tier: meta.tier === 'T1' ? 'T1' : 'T0',
      version: Number.isFinite(meta.version) ? meta.version : 0,
      funnel: {
        rawSessions: Number.isFinite(funnel.rawSessions) ? funnel.rawSessions : 0,
        l1Patterns: Number.isFinite(funnel.l1Patterns) ? funnel.l1Patterns : 0,
        l2Rules: Number.isFinite(funnel.l2Rules) ? funnel.l2Rules : 0,
      },
      evidenceRefs: (Array.isArray(meta.evidenceRefs) ? meta.evidenceRefs : []).map(sanitizeEvidenceRef).filter(Boolean).slice(0, 12),
      holdout: meta.holdout && typeof meta.holdout === 'object' ? { ...meta.holdout } : null,
      managedMode: meta.managedMode === 'manual' ? 'manual' : 'auto',
      qualityTier: String(meta.qualityTier || 'T0-Deterministic'),
      updatedAt: meta.updatedAt || null,
    },
    ...(asset.botDraft && typeof asset.botDraft === 'object' ? { botDraft: { ...asset.botDraft, persona: redactPreviewLine(String(asset.botDraft.persona || '')) } } : {}),
    ...(asset.syncProposalAction && typeof asset.syncProposalAction === 'object' ? { syncProposalAction: { ...asset.syncProposalAction } } : {}),
  };
}

function sanitizeEvolution(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const starter = ev.starterScope && typeof ev.starterScope === 'object' ? ev.starterScope : {};
  return {
    starterScope: {
      projectIds: Array.isArray(starter.projectIds) ? starter.projectIds.map(String) : [],
      agentIds: Array.isArray(starter.agentIds) ? starter.agentIds.map(String) : [],
      sessionIds: Array.isArray(starter.sessionIds) ? starter.sessionIds.map(String) : [],
    },
    hasManagedAssets: Boolean(ev.hasManagedAssets),
    keyConfigured: ev.keyConfigured !== false,
    assets: (Array.isArray(ev.assets) ? ev.assets : []).map(sanitizeEvolutionAsset).filter(Boolean),
  };
}

function reportPreview(payload, { staticSnapshot = false } = {}) {
  const projects = Array.isArray(payload.projects) ? payload.projects : [];
  const projectRoots = new Map(projects.map(project => [project.id, new Set(
    (project.roots || []).filter(root => root.status !== 'changed').map(root => root.path)
  )]));
  const discoveredBots = Array.isArray(payload.discoveredBots) ? payload.discoveredBots.map(bot => ({
    id: bot.id, name: bot.name, avatar: bot.avatar, source: bot.source, sourceLabel: bot.sourceLabel,
    configAvailable: bot.configAvailable === true, projectIds: bot.projectIds,
    ...(Array.isArray(bot.matchedRoots) ? { matchedRoots: bot.matchedRoots
      .filter(root => projectRoots.get(root?.projectId)?.has(root.rootPath))
      .map(({ projectId, rootPath }) => ({ projectId, rootPath })) } : {}),
    reason: bot.reason, alreadyImportedBotId: bot.alreadyImportedBotId
  })) : [];
  return {
    ok: payload.ok !== false,
    scanId: payload.scanId || '',
    spaceId: payload.spaceId || 'personal',
    scopeRevision: payload.scopeRevision ?? 0,
    defaultBotId: payload.defaultBotId || '',
    bots: sanitizePreviewBots(payload.bots),
    discoveredBots,
    starterProfiles: Array.isArray(payload.starterProfiles) ? payload.starterProfiles : [],
    starterRoleGroups: Array.isArray(payload.starterRoleGroups) ? payload.starterRoleGroups : [],
    botBindings: Array.isArray(payload.botBindings) ? payload.botBindings : [],
    agentSources: Array.isArray(payload.agentSources) ? payload.agentSources : [],
    agentCoverage: Array.isArray(payload.agentCoverage) ? payload.agentCoverage : [],
    agentCapabilities: sanitizeAgentCapabilities(payload.agentCapabilities),
    agentAnalytics: payload.agentAnalytics && typeof payload.agentAnalytics === 'object' ? payload.agentAnalytics : null,
    machineSummary: payload.machineSummary && typeof payload.machineSummary === 'object' ? payload.machineSummary : null,
    controlPlane: sanitizeControlPlane(payload.controlPlane),
    discoveredBotSources: sanitizeDiscoveredBotSources(payload.discoveredBotSources),
    evolution: sanitizeEvolution(payload.evolution),
    relations: Array.isArray(payload.relations) ? payload.relations : [],
    generatedAt: payload.generatedAt || null,
    vaultName: payload.vaultName || '',
    deviceName: typeof payload.deviceName === 'string' ? payload.deviceName : '',
    dataSourceLabel: typeof payload.dataSourceLabel === 'string' ? payload.dataSourceLabel : '',
    templateReportFile: typeof payload.templateReportFile === 'string' && /^[^/\\]+\.html$/.test(payload.templateReportFile) ? payload.templateReportFile : '',
    // Optional report reference supplied by a device adapter. It is already
    // a projected, secret-free template payload and lets the standalone
    // report preserve the ground-truth ranking when a source provides one.
    reportData: payload.reportData && typeof payload.reportData === 'object' ? payload.reportData : null,
    templateData: payload.templateData && typeof payload.templateData === 'object' ? payload.templateData : null,
    originalReport: typeof payload.originalReport === 'string' ? payload.originalReport : '',
    referenceBinding: payload.referenceBinding && typeof payload.referenceBinding === 'object' ? payload.referenceBinding : null,
    coverage: payload.coverage ? {
      complete: payload.coverage.complete,
      entriesVisited: payload.coverage.entriesVisited,
      directoriesVisited: payload.coverage.directoriesVisited,
      filesRead: payload.coverage.filesRead,
      limitsReached: payload.coverage.limitsReached,
      exceptionCount: payload.coverage.exceptionCount ?? payload.coverage.exceptions?.length,
    } : null,
    projects: projects.map(project => {
      const { summary = {}, metrics = {}, reportDetails } = project;
      const { readmeTitle, readmeExcerpt, packageDescription, ...reportSummary } = summary;
      const profile = project.recommendedBotProfile;
      const recommendation = project.recommendedBot;
      const discovered = project.recommendedDiscoveredBot;
      return {
        id: project.id,
        name: project.name,
        type: project.type,
        tags: project.tags,
        workTags: project.workTags,
        status: project.status,
        canonicalPath: project.canonicalPath,
        roots: project.roots,
        existingProjects: project.existingProjects,
        priority: project.priority,
        recommendedBot: staticSnapshot && recommendation ? { ...recommendation, evidence: undefined } : recommendation,
        ...(discovered ? { recommendedDiscoveredBot: { id: discovered.id, name: discovered.name,
          source: discovered.source, sourceLabel: discovered.sourceLabel, reason: discovered.reason, matchKind: discovered.matchKind } } : {}),
        recommendedBotProfile: staticSnapshot && profile ? { ...profile, evidence: undefined } : profile,
        recommendedStarterProfileId: project.recommendedStarterProfileId,
        starterRecommendations: project.starterRecommendations,
        reportDetails,
        summary: staticSnapshot ? reportSummary : summary,
        metrics: {
          ...metrics,
          recentSessions: (Array.isArray(metrics.recentSessions) ? metrics.recentSessions : []).slice(0, 5).map(session => {
            const { title, ...reportSession } = session;
            return staticSnapshot ? reportSession : session;
          })
        }
      };
    })
  };
}

const RENDERER_ASSETS = path.join(__dirname, '..', 'renderer', 'assets');
const AGENT_LOGO_DIR = path.join(RENDERER_ASSETS, 'agent-logos');
const { starterProfiles } = require('./discovery-starter-profiles');
const STARTER_AVATARS = Object.freeze(Object.fromEntries(starterProfiles.map(profile => [profile.id, profile.avatar])));

function embeddedImage(mime, content) {
  return `data:${mime};base64,${Buffer.from(content).toString('base64')}`;
}
let reportLogos;
function getReportLogos() {
  if (reportLogos) return reportLogos;
  reportLogos = {};
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(AGENT_LOGO_DIR, 'manifest.json'), 'utf8'));
    for (const { brandId, file } of manifest.sources || []) {
      if (!/^[a-z0-9-]+\.(svg|png)$/.test(file)) continue;
      const asset = fs.readFileSync(path.join(AGENT_LOGO_DIR, file));
      const mime = file.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
      reportLogos[brandId] = embeddedImage(mime, asset);
    }
  } catch { /* Source labels stay available even when artwork is absent. */ }
  for (const extraId of ['workbuddy', 'hermes', 'zcode', 'openclaw']) {
    if (reportLogos[extraId]) continue;
    const candidates = [
      path.join(AGENT_LOGO_DIR, `${extraId}.png`),
      path.join(RENDERER_ASSETS, 'agent-hud', `${extraId}-light.png`),
      path.join(__dirname, '..', 'vendor', 'agent-hud-artwork', 'src', 'assets', `${extraId}.png`)
    ];
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          reportLogos[extraId] = embeddedImage('image/png', fs.readFileSync(candidate));
          break;
        }
      } catch { /* ignore unavailable extra artwork */ }
    }
  }
  try {
    const studioMark = path.join(RENDERER_ASSETS, 'openbot-mark.svg');
    if (!reportLogos.studio && fs.existsSync(studioMark)) {
      reportLogos.studio = embeddedImage('image/svg+xml', fs.readFileSync(studioMark));
    }
  } catch { /* ignore unavailable studio artwork */ }
  if (!reportLogos.t3 && reportLogos.codex) reportLogos.t3 = reportLogos.codex;
  return reportLogos;
}

function reportBotLogos(bots, discoveredBotSources) {
  const candAvatars = [];
  if (discoveredBotSources && Array.isArray(discoveredBotSources.sources)) {
    for (const src of discoveredBotSources.sources) {
      for (const cand of src?.candidates || []) {
        if (cand?.avatar) candAvatars.push(cand.avatar);
      }
    }
  }
  const ids = new Set([
    ...Object.values(STARTER_AVATARS),
    ...(Array.isArray(bots) ? bots.map(bot => bot.avatar) : []),
    ...candAvatars,
  ]);
  const artwork = {};
  try {
    const family = require('../renderer/openbot-characters');
    const studio = require('../renderer/openbot-studio-avatars');
    const agentAvatars = require('../renderer/openbot-agent-avatars');
    artwork.default = embeddedImage('image/svg+xml', fs.readFileSync(path.join(RENDERER_ASSETS, 'openbot-mark.svg')));
    for (const id of ids) {
      if (!id) continue;
      const display = agentAvatars.artworkFor(id);
      const vector = studio.svg(display, { size: 24 })
        || (display.startsWith('pal-') && family.svg(display.slice(4), { size: 24 }));
      if (vector) {
        artwork[id] = embeddedImage('image/svg+xml', vector);
      } else if (agentAvatars.ids.includes(display)) {
        const file = path.join(RENDERER_ASSETS, 'agent-hud', `${display.slice(6)}-light.png`);
        if (fs.existsSync(file)) artwork[id] = embeddedImage('image/png', fs.readFileSync(file));
      }
    }
  } catch { /* An unavailable avatar uses the Studio mark or text identity. */ }
  return artwork;
}

function renderDiscoveryOverviewHtml({
  payload = {},
  apiBaseUrl = '',
  token = '',
  staticSnapshot = false
} = {}) {
  const preview = reportPreview(payload, { staticSnapshot });
  const bootstrap = {
    payload: preview,
    logos: getReportLogos(),
    botLogos: reportBotLogos([...(preview.bots || []), ...(preview.discoveredBots || [])], payload.discoveredBotSources),
    starterAvatars: STARTER_AVATARS,
    apiBaseUrl: staticSnapshot ? '' : String(apiBaseUrl || ''),
    token: staticSnapshot ? '' : String(token || ''),
    staticSnapshot: Boolean(staticSnapshot)
  };

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'">
<title>工程发现与重点排序总览 · Bot Studio</title>
<style>
  :root {
    --bg: #f5f6f8;
    --surface: #ffffff;
    --surface-2: #f0f2f5;
    --text: #17191e;
    --text-2: #59606d;
    --text-3: #838a96;
    --border: #dfe2e8;
    --accent: #0b66d6;
    --accent-soft: rgba(11, 102, 214, 0.1);
    --high: #0f7b4c;
    --high-soft: rgba(15, 123, 76, 0.11);
    --warn: #a66208;
    --warn-soft: rgba(166, 98, 8, 0.11);
    --danger: #c6453d;
    --danger-soft: rgba(198, 69, 61, 0.1);
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #101216;
      --surface: #181b21;
      --surface-2: #21252e;
      --text: #eceff4;
      --text-2: #a0a8b5;
      --text-3: #767e8b;
      --border: #2c313b;
      --accent: #529dff;
      --primary-label: #101216;
      --accent-soft: rgba(82, 157, 255, 0.15);
      --high: #3cd08b;
      --high-soft: rgba(60, 208, 139, 0.15);
      --warn: #f0b04d;
      --warn-soft: rgba(240, 176, 77, 0.15);
      --danger: #ff7a70;
      --danger-soft: rgba(255, 122, 112, 0.15);
    }
  }
  :root[data-theme="dark"] {
    --bg: #101216;
    --surface: #181b21;
    --surface-2: #21252e;
    --text: #eceff4;
    --text-2: #a0a8b5;
    --text-3: #767e8b;
    --border: #2c313b;
    --accent: #529dff;
    --primary-label: #101216;
    --accent-soft: rgba(82, 157, 255, 0.15);
    --high: #3cd08b;
    --high-soft: rgba(60, 208, 139, 0.15);
    --warn: #f0b04d;
    --warn-soft: rgba(240, 176, 77, 0.15);
    --danger: #ff7a70;
    --danger-soft: rgba(255, 122, 112, 0.15);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif;
    line-height: 1.5;
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    background: color-mix(in srgb, var(--surface) 92%, transparent);
    backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--border);
    padding: 14px 20px;
  }
  .topbar-inner {
    max-width: 1120px;
    margin: 0 auto;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
  }
  .brand-title { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: -0.01em; }
  .brand-sub { font-size: 12px; color: var(--text-2); margin-top: 2px; }
  .top-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .conn-pill {
    font-size: 11.5px;
    font-weight: 600;
    padding: 3px 10px;
    border-radius: 999px;
    background: var(--high-soft);
    color: var(--high);
  }
  .conn-pill.offline { background: var(--surface-2); color: var(--text-2); }
  .conn-pill.sync-pill { background: var(--accent-soft); color: var(--accent); max-width: 100%; overflow-wrap: anywhere; }
  .conn-pill.sync-pill.is-drift { background: var(--warn-soft); color: var(--warn); }
  .container { max-width: 1120px; margin: 0 auto; padding: 18px 20px 64px; display: grid; gap: 14px; }
  .container > *, .view-panel > *, .toolbar > *, .bot-directory > details, .bot-roster-section { min-width: 0; max-width: 100%; }
  .kpi-row {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px), 1fr));
    align-items: stretch;
    gap: 10px;
  }
  .kpi {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
    min-width: 0;
    min-height: 96px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
  }
  .kpi-label { font-size: 11.5px; line-height: 1.4; color: var(--text-2); text-wrap: balance; }
  @media (min-width: 390px) and (max-width: 680px), (min-width: 1040px) { .kpi-workflows { grid-column: span 2; } }
  .kpi-value { font-size: clamp(18px, 1.45vw, 20px); line-height: 1.25; font-weight: 650; margin-top: 4px; font-variant-numeric: tabular-nums; text-wrap: balance; word-break: keep-all; line-break: strict; overflow-wrap: normal; }
  .kpi-sub { font-size: 11px; line-height: 1.4; color: var(--text-2); margin-top: 4px; overflow-wrap: anywhere; }
  .toolbar {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 12px 14px;
    display: grid;
    gap: 10px;
  }
  .toolbar-line { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
  .toolbar-group { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  input[type="search"], input[type="text"], select {
    min-height: 34px;
    padding: 6px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font: inherit;
    font-size: 12.5px;
    max-width: 100%;
    min-width: 0;
  }
  input[type="search"] { min-width: 248px; }
  .btn {
    min-height: 34px;
    padding: 6px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
  }
  .btn.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--primary-label, #fff);
    font-weight: 600;
  }
  .btn.tab { background: transparent; min-height: 30px; padding: 4px 10px; font-size: 12px; }
  .btn.tab.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
  .btn:disabled { opacity: 0.5; cursor: default; }
  .btn:hover:not(:disabled) { filter: brightness(0.96); }
  .status-banner {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
    display: none;
  }
  .status-banner.visible { display: grid; gap: 8px; }
  .status-banner.is-error { border-color: var(--danger); background: var(--danger-soft); }
  .status-banner.is-success { border-color: var(--high); }
  .receipt-list { display: grid; gap: 8px; }
  .receipt-item {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 8px;
    align-items: center;
    padding: 9px 12px;
    border-radius: 8px;
    background: var(--surface-2);
    border: 1px solid var(--border);
  }
  .projects-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; min-width: 0; }
  .project-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 15px 17px;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
    min-width: 0;
    max-width: 100%;
  }
  .project-card.is-selected {
    border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 22%, transparent);
  }
  .card-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 10px;
    min-width: 0;
    max-width: 100%;
  }
  .card-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; max-width: 100%; }
  .rank-tag {
    font-size: 11.5px;
    font-weight: 700;
    color: var(--text-2);
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 2px 7px;
    font-variant-numeric: tabular-nums;
  }
  .proj-name { font-size: 16px; font-weight: 650; }
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: var(--surface-2);
    color: var(--text-2);
    border: 1px solid var(--border);
    max-width: 100%;
    min-width: 0;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .pill.high { background: var(--high-soft); color: var(--high); border-color: transparent; }
  .pill.medium { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
  .pill.accent { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
  .pill.danger { background: var(--danger-soft); color: var(--danger); border-color: transparent; }
  .diff-preview, .synth-preview {
    margin: 6px 0 0;
    padding: 8px 10px;
    border-radius: 7px;
    background: var(--surface);
    border: 1px solid var(--border);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-width: 100%;
    overflow-x: auto;
  }
  .synth-preview { max-height: 300px; overflow-y: auto; background: var(--surface-2); }
  .mono-code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; overflow-wrap: anywhere; }
  .path-mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px;
    color: var(--text-2);
    word-break: break-all;
    overflow-wrap: anywhere;
    min-width: 0;
    max-width: 100%;
  }
  .metrics-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 8px;
    min-width: 0;
  }
  .metric-box {
    padding: 7px 10px;
    border-radius: 8px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    min-width: 0;
  }
  .metric-label { font-size: 11px; color: var(--text-2); }
  .metric-val { font-size: 12.5px; font-weight: 600; margin-top: 2px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .digest-text { font-size: 12.5px; color: var(--text-2); margin: 0; overflow-wrap: anywhere; }
  .chips { display: flex; flex-wrap: wrap; gap: 5px; min-width: 0; }
  .chip {
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 5px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--text-2);
    max-width: 100%;
  }
  .sessions-mini { display: grid; gap: 4px; font-size: 11.5px; color: var(--text-2); min-width: 0; }
  .card-footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
    min-width: 0;
  }
  .roots-inline { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 12px; }
  .root-opt { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
  .bot-assign { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; font-size: 12px; color: var(--text-2); min-width: 0; }
  .bot-assign select { max-width: 100%; }
  .proj-name, .chip, .root-opt, .receipt-item { overflow-wrap: anywhere; min-width: 0; }
  .discovery-note, .import-plan { margin: 0; font-size: 12.5px; color: var(--text-2); }
  #discovery-note:not([hidden]) {
    display: block;
    width: 100%;
    padding: 9px 12px;
    border: 1px solid var(--border);
    border-inline-start: 3px solid var(--accent);
    border-radius: 0 8px 8px 0;
    background: var(--surface-2);
    color: var(--text-2);
    font-size: 12px;
    line-height: 1.6;
    overflow-wrap: anywhere;
  }
  .scan-context { display: flex; flex-wrap: wrap; gap: 4px 18px; align-items: baseline; }
  .scan-context strong { color: var(--text); }
  .scan-details { margin-top: 4px; }
  .scan-details summary { width: fit-content; padding-block: 3px; color: var(--text); cursor: pointer; }
  .scan-details summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .scan-details ul { display: flex; flex-wrap: wrap; gap: 3px 18px; margin: 3px 0 0; padding: 0; list-style: none; }
  .import-plan { flex: 1 1 250px; }
  .card-detail { border-top: 1px solid var(--border); padding-top: 8px; min-width: 0; max-width: 100%; }
  .card-detail summary { cursor: pointer; font-size: 13px; padding: 2px 0; }
  .card-detail[open] summary { margin-bottom: 8px; }
  .detail-content { display: grid; gap: 10px; min-width: 0; max-width: 100%; }
  .detail-lines { display: grid; gap: 3px; font-size: 12px; color: var(--text-2); margin: 0; min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
  .source-list, .binding-list { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
  .identity { display: inline-flex; align-items: center; gap: 5px; min-width: 0; overflow-wrap: anywhere; }
  .identity img, .bot-mark { width: 17px; height: 17px; flex: 0 0 17px; }
  .bot-mark { display: grid; place-items: center; border-radius: 4px; background: var(--accent-soft); color: var(--accent); font-size: 10px; }
  .profile { margin: 0; padding: 10px 12px; background: var(--surface-2); border-radius: 8px; min-width: 0; max-width: 100%; }
  .profile dl { margin: 6px 0 0; display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 5px 12px; font-size: 12px; color: var(--text-2); min-width: 0; }
  .profile dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; min-width: 0; }
  .sessions-mini > div { display: flex; gap: 5px 12px; align-items: center; flex-wrap: wrap; }
  .graph { padding: 12px 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
  .graph > summary { font-size: 14px; cursor: pointer; }
  .graph-control { display: flex; flex-wrap: wrap; gap: 8px; margin-block: 10px; }
  .graph-control select { max-width: 100%; }
  .graph-layout { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); align-items: stretch; gap: 16px; }
  .graph-lane { position: relative; display: grid; align-content: center; gap: 6px; min-width: 0; padding: 8px; border-inline-start: 1px solid var(--border); }
  .graph-lane:first-child { border-inline-start: 0; }
  .graph-lane + .graph-lane::before { content: ''; position: absolute; width: 15px; inset-inline-start: -16px; top: 50%; border-top: 1px solid var(--border); }
  .graph-label { color: var(--text-2); font-size: 11px; }
  .graph-node { padding: 6px 8px; color: var(--text); background: var(--surface-2); border-radius: 6px; overflow-wrap: anywhere; font-size: 12px; }
  .graph-node button { width: 100%; text-align: start; justify-content: start; }
  .view-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; min-width: 0; }
  .view-panel[hidden] { display: none; }
  .bot-directory { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0; max-width: 100%; }
  .bot-directory > details { padding: 12px 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
  .bot-directory summary { cursor: pointer; font-size: 14px; overflow-wrap: anywhere; }
  .bot-directory summary .identity { margin-inline-start: 4px; }
  .bot-roster-section { margin-block: 10px 2px; }
  .bot-roster-section h3 { margin: 0 0 4px; font-size: 12px; font-weight: 600; }
  .bot-roster-section ul { list-style-type: none; margin: 0; padding: 0; }
  .bot-roster-section li { padding: 4px 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; font-size: 12px; overflow-wrap: anywhere; }
  .bot-roster-section .btn { padding-block: 3px; min-height: 26px; }
  .bot-roster-section label { display: inline-flex; align-items: center; gap: 4px; }
  .bot-roster-section input[type="checkbox"] { margin: 0 3px 0 0; }
  .cap-table-wrap { min-width: 0; max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
  .cap-table { width: 100%; border-collapse: collapse; font-size: 12.5px; text-align: left; }
  .cap-table th, .cap-table td { padding: 9px 12px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  .cap-table th { font-size: 11.5px; color: var(--text-2); background: var(--surface-2); font-weight: 600; white-space: nowrap; }
  .cap-table tr:last-child td { border-bottom: 0; }
  .cap-table td.num, .cap-table th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .cap-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr)); gap: 10px; }
  .cap-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 11px 13px; display: grid; gap: 6px; align-content: start; min-width: 0; }
  .cap-card-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .cap-card-name { font-size: 13.5px; font-weight: 650; overflow-wrap: anywhere; }
  .chip.skill-shared { background: var(--accent-soft); border-color: color-mix(in srgb, var(--accent) 30%, var(--border)); color: var(--accent); }
  .inline-skill-more { margin-top: 6px; }
  .inline-skill-more > summary { cursor: pointer; font-size: 12px; color: var(--accent); font-weight: 500; }
  .inline-skill-search { margin-block: 6px; width: 100%; max-width: 320px; min-height: 28px; padding: 4px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface-2); color: var(--text); font: inherit; font-size: 12px; }
  .agent-workbench { display: grid; grid-template-columns: 248px minmax(0, 1fr); gap: 14px; align-items: start; min-width: 0; }
  .agent-rail { position: sticky; top: 76px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 10px; display: grid; gap: 6px; min-width: 0; }
  .agent-rail-title { margin: 0 4px 2px; font-size: 11.5px; font-weight: 600; color: var(--text-2); }
  .agent-rail-list { display: grid; gap: 4px; min-width: 0; }
  .agent-rail-divider { border: 0; border-top: 1px solid var(--border); margin: 4px 2px; }
  .agent-rail-item { width: 100%; display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 9px; align-items: center; text-align: left; padding: 8px 9px; border-radius: 8px; border: 1px solid transparent; border-left: 3px solid transparent; background: transparent; color: var(--text); font: inherit; cursor: pointer; min-width: 0; }
  .agent-rail-item:hover { background: var(--surface-2); }
  .agent-rail-item[aria-pressed="true"] { background: var(--accent-soft); border-color: color-mix(in srgb, var(--accent) 28%, var(--border)); border-left-color: var(--accent); }
  .agent-rail-logo { width: 22px; height: 22px; object-fit: contain; display: block; border-radius: 4px; }
  .agent-rail-mono { width: 22px; height: 22px; display: grid; place-items: center; border-radius: 5px; background: var(--surface-2); border: 1px solid var(--border); color: var(--accent); font-size: 11.5px; font-weight: 700; }
  .agent-rail-text { display: grid; gap: 1px; min-width: 0; }
  .agent-rail-name { font-size: 13px; font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .agent-rail-meta { font-size: 11px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
  .agent-stage { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; min-width: 0; max-width: 100%; }
  .agent-stage-card, .agent-matrix-card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 15px 17px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; min-width: 0; max-width: 100%; }
  #agent-capability-matrix { min-width: 0; max-width: 100%; }
  .agent-stage-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; min-width: 0; }
  .agent-stage-title { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-width: 0; }
  .agent-stage-logo { width: 30px; height: 30px; object-fit: contain; border-radius: 6px; }
  .agent-stage-mono { width: 30px; height: 30px; display: grid; place-items: center; border-radius: 7px; background: var(--accent-soft); color: var(--accent); font-size: 14px; font-weight: 700; }
  .agent-stage-title h2 { margin: 0; font-size: 17px; font-weight: 700; }
  .agent-matrix-title { margin: 0; font-size: 13.5px; font-weight: 650; }
  .agent-session-matrix { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 248px), 1fr)); gap: 10px; min-width: 0; }
  .agent-proj-cell { background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; padding: 10px 12px; display: grid; gap: 7px; align-content: start; min-width: 0; }
  .agent-proj-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 6px; min-width: 0; }
  .agent-proj-head-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1 1 120px; }
  .agent-proj-head .chips { flex-shrink: 1; max-width: 100%; flex-wrap: wrap; }
  .agent-proj-head .pill { white-space: nowrap; }
  .agent-proj-btn { background: transparent; border: 0; padding: 0; font: inherit; font-size: 13.5px; font-weight: 650; color: var(--text); text-align: left; cursor: pointer; overflow-wrap: anywhere; }
  .agent-proj-btn:hover { color: var(--accent); text-decoration: underline; }
  .agent-proj-stats { display: flex; flex-wrap: wrap; gap: 4px 10px; font-size: 11.5px; color: var(--text-2); font-variant-numeric: tabular-nums; }
  .agent-bar { height: 5px; border-radius: 999px; background: color-mix(in srgb, var(--border) 65%, transparent); overflow: hidden; }
  .agent-bar-fill { height: 100%; border-radius: 999px; background: var(--accent); }
  .agent-account-matrix { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 160px), 1fr)); gap: 8px; min-width: 0; }
  .agent-acc-cell { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; display: grid; gap: 5px; min-width: 0; }
  .agent-acc-cell.is-btn { cursor: pointer; text-align: left; font: inherit; color: inherit; width: 100%; }
  .agent-acc-cell.is-btn:hover { border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }
  .agent-acc-cell.is-btn[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-soft); }
  .agent-acc-top { display: flex; justify-content: space-between; gap: 6px; font-size: 12px; font-variant-numeric: tabular-nums; min-width: 0; }
  .agent-acc-name { font-weight: 600; overflow-wrap: anywhere; }
  .agent-acc-cell.is-btn .agent-acc-top .pill.accent { flex: 0 0 auto; white-space: nowrap; }
  .agent-cap-matrix { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 195px), 1fr)); gap: 8px; min-width: 0; }
  .agent-cap-cell { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; display: grid; gap: 4px; align-content: start; min-width: 0; }
  .agent-cap-cell.is-shared { border-color: color-mix(in srgb, var(--accent) 42%, var(--border)); background: color-mix(in srgb, var(--accent-soft) 45%, var(--surface-2)); }
  .agent-cap-cell-head { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; min-width: 0; }
  .agent-cap-cell-name { font-size: 12.5px; font-weight: 650; overflow-wrap: anywhere; }
  .agent-cap-cell-desc { margin: 0; font-size: 11.5px; color: var(--text-2); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
  .comp-bar { display: flex; height: 8px; border-radius: 999px; overflow: hidden; background: var(--surface-2); border: 1px solid var(--border); gap: 1px; }
  .comp-seg { height: 100%; min-width: 2px; }
  .comp-seg-main { background: var(--high); }
  .comp-seg-delegated { background: var(--accent); }
  .comp-seg-auto { background: var(--warn); }
  .comp-seg-unknown { background: var(--text-3); }
  .comp-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 11.5px; color: var(--text-2); font-variant-numeric: tabular-nums; }
  .comp-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 5px; vertical-align: middle; }
  .unmatched-dirs { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
  .cross-agent-badge { white-space: nowrap; flex-shrink: 0; }
  .rail-search { width: 100%; min-width: 0 !important; min-height: 30px; padding: 4px 8px; font-size: 12px; border-radius: 7px; margin-bottom: 2px; }
  .proj-rail-row { display: flex; align-items: center; gap: 4px; min-width: 0; }
  .proj-rail-cb { flex: 0 0 auto; margin: 0 0 0 2px; cursor: pointer; }
  .proj-rail-row .agent-rail-item { flex: 1 1 auto; }
  .proj-rank-badge { width: 22px; height: 22px; display: grid; place-items: center; border-radius: 5px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text-2); font-size: 10.5px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .proj-rank-badge.high { background: var(--high-soft); color: var(--high); border-color: transparent; }
  .proj-rank-badge.medium { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
  .cap-kind-badge { flex: 0 0 auto; width: 24px; height: 24px; display: grid; place-items: center; border-radius: 6px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text-2); font-size: 10px; font-weight: 700; letter-spacing: -0.02em; }
  .cap-kind-badge.stage { width: 32px; height: 32px; border-radius: 8px; font-size: 11.5px; }
  .cap-kind-badge.high { background: var(--high-soft); color: var(--high); border-color: transparent; }
  .cap-kind-badge.accent { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
  .cap-kind-badge.medium { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
  .cap-table-wrap { max-width: 100%; overflow-x: auto; }
  .ev-pill {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 650;
    border: 1px solid transparent; max-width: 100%; overflow-wrap: anywhere;
  }
  .ev-pill.draft { background: color-mix(in srgb, var(--text-3) 14%, var(--surface-2)); color: var(--text-2); border-color: var(--border); }
  .ev-pill.verified { background: var(--high-soft); color: var(--high); }
  .ev-pill.managed { background: var(--accent-soft); color: var(--accent); border-color: color-mix(in srgb, var(--accent) 30%, transparent); }
  .ev-pill.drifted { background: var(--warn-soft); color: var(--warn); }
  .ev-strip {
    background: var(--surface); border: 1px solid color-mix(in srgb, var(--accent) 32%, var(--border));
    border-radius: 12px; padding: 13px 15px; display: grid; gap: 10px; min-width: 0; max-width: 100%;
  }
  .ev-degraded-banner {
    background: var(--warn-soft); color: var(--text); border: 1px solid color-mix(in srgb, var(--warn) 40%, var(--border));
    border-radius: 9px; padding: 10px 12px; display: grid; gap: 8px; min-width: 0; font-size: 12.5px;
  }
  .ev-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 11px;
    padding: 13px 15px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 9px;
    min-width: 0; max-width: 100%;
  }
  .ev-card-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 8px; min-width: 0; }
  .ev-card-title { margin: 0; font-size: 14px; font-weight: 650; overflow-wrap: anywhere; }
  .ev-metric-bar {
    min-height: 32px; width: 100%; padding: 5px 10px; border-radius: 7px;
    background: var(--surface-2); border: 1px solid var(--border); color: var(--text-2);
    font: inherit; font-size: 11.5px; cursor: pointer;
    display: flex; align-items: center; justify-content: space-between; gap: 8px; text-align: left;
    min-width: 0; max-width: 100%; overflow-wrap: anywhere;
  }
  .ev-metric-bar > span:last-child { white-space: nowrap; flex-shrink: 0; }
  .ev-metric-bar:hover { border-color: color-mix(in srgb, var(--accent) 40%, var(--border)); color: var(--text); }
  .ev-metric-detail {
    padding: 9px 11px; border-radius: 8px; background: var(--surface-2);
    border: 1px solid var(--border); display: grid; gap: 7px; font-size: 12px; min-width: 0;
  }
  .ev-card-actions {
    display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; align-items: center;
    position: relative; min-width: 0;
  }
  .ev-overflow-wrap { position: relative; }
  .ev-menu-popover {
    position: absolute; right: 0; bottom: calc(100% + 4px); min-width: 196px; max-width: calc(100vw - 32px);
    background: var(--surface); border: 1px solid var(--border); border-radius: 9px;
    padding: 5px; display: grid; gap: 3px; box-shadow: 0 8px 24px rgba(0,0,0,0.14); z-index: 40;
  }
  .ev-menu-popover button { width: 100%; justify-content: flex-start; text-align: left; min-height: 30px; font-size: 12px; }
  .ev-strip[hidden], .ev-metric-detail[hidden], .ev-menu-popover[hidden] { display: none; }
  .ev-sticky-bar {
    position: sticky; bottom: 10px; z-index: 25;
    background: var(--surface); border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--border));
    border-radius: 12px; padding: 10px 14px;
    display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px;
    box-shadow: 0 6px 20px rgba(0,0,0,0.08); min-width: 0; max-width: 100%;
  }
  .ev-sticky-bar[hidden] { display: none; }
  .ev-drawer-backdrop {
    position: fixed; inset: 0; background: rgba(10, 14, 22, 0.36); z-index: 60;
    display: flex; justify-content: flex-end; align-items: stretch;
  }
  .ev-drawer-backdrop[hidden] { display: none; }
  .ev-drawer-panel {
    width: min(440px, 100%); height: 100%; overflow-y: auto; background: var(--surface);
    border-left: 1px solid var(--border); padding: 16px; display: grid; align-content: start; gap: 12px;
    min-width: 0; max-width: 100%;
  }
  .ev-promise-box {
    padding: 8px 10px; border-radius: 8px; background: var(--accent-soft); color: var(--text);
    font-size: 12px; border: 1px solid color-mix(in srgb, var(--accent) 28%, transparent);
  }
  @media (max-width: 767px) {
    .ev-drawer-backdrop { align-items: flex-end; justify-content: stretch; }
    .ev-drawer-panel {
      width: 100%; height: auto; max-height: 82dvh; border-left: 0;
      border-top: 1px solid var(--border); border-radius: 16px 16px 0 0;
    }
  }
  @media (min-width: 781px) {
    .agent-rail { max-height: calc(100vh - 96px); overflow-y: auto; }
  }

  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  @media (max-width: 780px) {
    .agent-workbench { grid-template-columns: 1fr; }
    .agent-rail { position: static; padding: 8px; }
    .agent-rail-list { display: flex; overflow-x: auto; gap: 6px; padding-bottom: 4px; -webkit-overflow-scrolling: touch; }
    .agent-rail-divider { display: none; }
    .proj-rail-row { flex: 0 0 auto; }
    .agent-rail-item { flex: 0 0 auto; width: auto; min-width: 146px; max-width: 210px; border: 1px solid var(--border); border-left-width: 3px; }
  }
  @media (max-width: 680px) {
    .topbar { position: static; }
    .container { padding-inline: 12px; }
    input[type="search"], input[type="text"] { min-width: 0; width: 100%; }
    .project-card { padding: 12px; min-width: 0; }
    .kpi-row { grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr)); }
    .kpi { min-height: 88px; padding: 10px 11px; }
    .kpi-value { font-size: 18px; }
    .metrics-grid { grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr)); }
    .graph-layout { gap: 8px; }
    .graph-lane { padding: 4px; }
    .graph-lane + .graph-lane::before { width: 7px; inset-inline-start: -8px; }
  }
</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div>
        <h1 class="brand-title">工程发现与重点排序总览</h1>
        <div class="brand-sub" id="topbar-sub">按会话投入与活跃度查看本机工程</div>
      </div>
      <div class="top-actions">
        <span class="conn-pill${bootstrap.staticSnapshot ? ' offline' : ''}" id="conn-pill">${bootstrap.staticSnapshot ? '离线快照（只读）' : '已连接 Bot Studio'}</span>
        ${bootstrap.staticSnapshot ? '' : '<span class="conn-pill sync-pill" id="sync-status-pill" hidden></span>'}
        ${!bootstrap.staticSnapshot && bootstrap.apiBaseUrl && bootstrap.token && bootstrap.payload.templateReportFile
          ? `<a class="btn" id="link-template-report" target="_blank" rel="noopener" href="${escapeHtml(bootstrap.apiBaseUrl)}/report/template?token=${encodeURIComponent(bootstrap.token)}">打开完整分析报告</a><a class="btn" id="link-export-report" href="${escapeHtml(bootstrap.apiBaseUrl)}/report/template?token=${encodeURIComponent(bootstrap.token)}&amp;download=1">导出独立报告</a>`
          : (bootstrap.staticSnapshot && bootstrap.payload.templateReportFile
            ? `<a class="btn" id="link-template-report" href="./${escapeHtml(bootstrap.payload.templateReportFile)}">打开完整算法分析报告</a>`
            : '')}
        ${bootstrap.staticSnapshot ? '' : '<button type="button" class="btn" id="btn-refresh">刷新数据</button>'}
        <button type="button" class="btn" id="btn-theme">切换浅/深色</button>
      </div>
    </div>
  </header>

  <main class="container">
    <section class="kpi-row" id="kpi-row" aria-label="扫描概览"></section>
    <div class="discovery-note" id="discovery-note" hidden>
      <div class="scan-context" id="scan-context"></div>
      <details class="scan-details" id="scan-details" hidden><summary>扫描详情</summary><ul></ul></details>
    </div>

    <nav class="toolbar-group" aria-label="总览视图">
      <button type="button" class="btn tab active" id="btn-view-projects" aria-controls="view-projects" aria-pressed="true">工程视角</button>
      <button type="button" class="btn tab" id="btn-view-agents" aria-controls="view-agents" aria-pressed="false">Agent 视角</button>
      <button type="button" class="btn tab" id="btn-view-skills" aria-controls="view-skills" aria-pressed="false">Skill 与 Workflow</button>
      <button type="button" class="btn tab" id="btn-view-sessions" aria-controls="view-sessions" aria-pressed="false">Session 视角</button>
      <button type="button" class="btn tab" id="btn-view-bots" aria-controls="view-bots" aria-pressed="false">BOT 视角</button>
    </nav>
    <section class="toolbar" aria-label="导入计划">
      <div class="toolbar-line">
        <p class="import-plan" id="import-plan" role="status"></p>
        <div class="toolbar-group">
          ${bootstrap.staticSnapshot ? '' : '<input type="text" id="export-vault-name" placeholder="可选：新资料库名称（Vault）" aria-label="可选新资料库名称" style="min-width:220px;max-width:260px;">'}
          <button type="button" class="btn" id="btn-export-meta-profile">导出所选 Meta Profile</button>
          <button type="button" class="btn primary" id="btn-confirm-import" disabled>确认导入</button>
        </div>
      </div>
    </section>
    <section class="status-banner" id="status-banner" role="status" aria-live="polite"></section>
    <section class="ev-strip" id="cold-start-strip" aria-label="冷启动快速向导" hidden></section>
    <div class="view-panel" id="view-projects">
    <section class="toolbar">
      <div class="toolbar-line">
        <div class="toolbar-group">
          <input type="search" id="search-input" placeholder="搜索工程名、路径、Agent 或技术栈…" aria-label="搜索工程">
          <select id="sort-select" aria-label="排序方式">
            <option value="priority">综合重点优先（默认）</option>
            <option value="recent">最近活跃优先</option>
            <option value="sessions">会话数优先</option>
            <option value="tokens">Token 消耗优先</option>
            <option value="interventions">人干预次数优先</option>
            <option value="agents">Agent 数量优先</option>
          </select>
          <select id="agent-project-filter" aria-label="按 Agent 筛选工程">
            <option value="">全部 Agent</option>
          </select>
          <div class="toolbar-group" role="group" aria-label="工程筛选">
            <button type="button" class="btn tab active" data-filter="all">全部</button>
            <button type="button" class="btn tab" data-filter="new">未导入</button>
            <button type="button" class="btn tab" data-filter="unbound">当前 Bot 未绑定</button>
            <button type="button" class="btn tab" data-filter="high">核心重点</button>
            <button type="button" class="btn tab" data-filter="existing">已导入</button>
          </div>
        </div>
        <div class="toolbar-group">
          <button type="button" class="btn" id="btn-select-new">选筛选结果中的未导入</button>
          <button type="button" class="btn" id="btn-select-unbound">选当前 Bot 未绑定</button>
          <button type="button" class="btn" id="btn-select-top5">选当前前 5 项</button>
          <button type="button" class="btn" id="btn-clear">清空</button>
        </div>
      </div>
      <div class="toolbar-line">
        <div class="toolbar-group">
          <label for="batch-bot-select" style="font-size:12.5px;color:var(--text-2)">批量交接对象：</label>
          <select id="batch-bot-select"></select>
          <button type="button" class="btn" id="btn-apply-batch-bot">应用到已勾选</button>
        </div>
      </div>
    </section>

    <details class="graph" id="project-graph">
      <summary>工程关系图</summary>
      <div class="graph-control">
        <select id="graph-project-select" aria-label="查看工程关系"></select>
        <button type="button" class="btn" id="btn-view-graph-project">查看工程</button>
      </div>
      <div class="graph-layout" id="graph-layout" aria-label="工程来源与 BOT 关系"></div>
    </details>
    <section class="projects-list" id="projects-list"></section>
    </div>

    <div class="view-panel" id="view-agents" hidden>
      <div class="toolbar">
        <div class="toolbar-line">
          <p class="discovery-note" id="agent-directory-summary"></p>
          <div class="toolbar-group">
            <button type="button" class="btn" id="btn-apply-agent-scope">按已选 Agent 筛选/导入</button>
            <select id="agent-filter" aria-label="筛选 Agent 视图">
              <option value="all">全部 Agent</option>
              <option value="sessions">有会话记录</option>
              <option value="capabilities">有 Skill 或 Workflow</option>
              <option value="markers">仅工程标记或已发现来源</option>
            </select>
            <select id="agent-sort" aria-label="Agent 排序方式">
              <option value="sessions">按会话数排序</option>
              <option value="skills">按 Skill 数量排序</option>
              <option value="workflows">按 Workflow 数量排序</option>
              <option value="projects">按关联工程数排序</option>
              <option value="tokens">按 Token 消耗排序</option>
              <option value="recent">按最近活跃排序</option>
            </select>
          </div>
        </div>
      </div>
      <section class="bot-directory" id="agent-directory" aria-label="Agent 工程关系"></section>
    </div>

    <div class="view-panel" id="view-skills" hidden>
      <div class="toolbar">
        <div class="toolbar-line">
          <p class="discovery-note" id="skill-directory-summary"></p>
          <div class="toolbar-group">
            <input type="search" id="skill-search" placeholder="搜索 Skill、Workflow、MCP、描述或 Agent…" aria-label="搜索 Skill 与 Workflow">
            <select id="skill-kind-filter" aria-label="筛选能力类型">
              <option value="all">全部能力资产</option>
              <option value="skill">Skill</option>
              <option value="workflow">Workflow 与自动化</option>
              <option value="command">命令与提示词</option>
              <option value="rule">规则与子代理</option>
              <option value="tool">MCP 与插件</option>
            </select>
            <select id="skill-agent-filter" aria-label="按所属 Agent 筛选">
              <option value="">全部 Agent</option>
            </select>
            <select id="skill-scope-filter" aria-label="按共享范围筛选">
              <option value="all">全部来源</option>
              <option value="shared">跨 Agent 共享</option>
              <option value="agent-only">单一 Agent 独有</option>
              <option value="project">工程内置</option>
              <option value="drifted">存在版本漂移</option>
              <option value="draft">待纳管草案</option>
            </select>
            <button type="button" class="btn tab" id="btn-skill-draft-pill" aria-pressed="false">待纳管草案</button>
          </div>
        </div>
      </div>
      <section class="bot-directory" id="skill-directory" aria-label="Skill 与 Workflow 目录"></section>
    </div>

    <div class="view-panel" id="view-sessions" hidden>
      <div class="toolbar">
        <div class="toolbar-line">
          <p class="discovery-note" id="session-directory-summary"></p>
          <div class="toolbar-group">
            <input type="search" id="session-search" placeholder="搜索工程、Agent 或未归属目录…" aria-label="搜索 Session 视角">
            <select id="session-sort" aria-label="Session 排序方式">
              <option value="sessions">按会话数排序</option>
              <option value="main">按主会话数排序</option>
              <option value="tokens">按 Token 消耗排序</option>
              <option value="recent">按最近活跃排序</option>
            </select>
          </div>
        </div>
      </div>
      <section class="agent-matrix-card" id="session-evolution-workbench" aria-label="会话精炼工作台"></section>
      <section class="bot-directory" id="session-directory" aria-label="Session 分布与分析"></section>
    </div>

    <div class="view-panel" id="view-bots" hidden>
      <div class="toolbar">
        <div class="toolbar-line">
          <p class="discovery-note" id="bot-directory-summary"></p>
          <select id="bot-filter" aria-label="筛选 BOT 关系">
            <option value="all">全部 BOT</option>
            <option value="confirmed">已有 BOT</option>
            <option value="recommended">有推荐工程</option>
            <option value="planned">本次导入计划</option>
            <option value="discovered">本机发现的现有 BOT</option>
          </select>
        </div>
      </div>
      <section class="bot-directory" id="bot-directory" aria-label="BOT 工程关系"></section>
    </div>
    <aside class="ev-sticky-bar" id="scope-sticky-bar" aria-label="批量提炼范围" hidden></aside>
    <div id="unified-proposal-drawer" class="ev-drawer-backdrop" role="dialog" aria-modal="true" aria-label="统一变更提案抽屉" hidden></div>
  </main>

  <script>
    (function () {
      var BOOT = ${safeJsonForInlineScript(bootstrap)};
      var payload = BOOT.payload || { projects: [], bots: [] };
      var apiBaseUrl = BOOT.apiBaseUrl || '';
      var token = BOOT.token || '';
      var staticSnapshot = !!BOOT.staticSnapshot;

      var sortBy = 'priority';
      var filterBy = 'all';
      var agentFilterBy = '';
      var queryText = '';
      var importing = false;
      var importAttempts = new Map();
      var detailOpen = new Map();
      var graphProjectId = '';
      var activeView = 'projects';
      var selectedProjectId = '';
      var selectedBotKey = '';
      var botRailQuery = '';
      var sourceSelectedVault = new Map();
      var sourceSearchQuery = new Map();
      var selectedAgentKey = '';
      var selectedSkillKey = ':overview';
      var selectedSessionKey = ':all';
      var agentCapTab = 'all';
      var agentCapQuery = '';
      var agentCapExpanded = new Set();
      var selectedExtBots = new Map();
      var deselectedAgentRuntimes = new Set();
      var generatedBots = [];
      var evolutionAssets = [];
      var evolutionMetricOpen = new Set();
      var coldStartCollapsed = false;
      var coldStartDegradedBanner = null;
      var activeProposalDrawer = null;

      function syncEvolutionAssetsFromPayload() {
        var ev = payload.evolution && typeof payload.evolution === 'object' ? payload.evolution : null;
        if (ev && Array.isArray(ev.assets) && ev.assets.length > 0) {
          var byId = new Map(evolutionAssets.map(function (a) { return [a.id || a.slug, a]; }));
          ev.assets.forEach(function (a) {
            if (a && (a.id || a.slug)) byId.set(a.id || a.slug, JSON.parse(JSON.stringify(a)));
          });
          evolutionAssets = Array.from(byId.values());
        } else if (evolutionAssets.length === 0) {
          evolutionAssets = buildDefaultEvolutionDrafts();
        }
      }

      function computeStarterScope() {
        var ev = payload.evolution && typeof payload.evolution === 'object' ? payload.evolution : null;
        var ranked = typeof sortProjects === 'function' ? sortProjects(payload.projects || []) : (payload.projects || []);
        var projectIds = (ev && ev.starterScope && Array.isArray(ev.starterScope.projectIds) && ev.starterScope.projectIds.length)
          ? ev.starterScope.projectIds
          : ranked.slice(0, 5).map(function (p) { return p.id; }).filter(Boolean);
        var agentIds = (ev && ev.starterScope && Array.isArray(ev.starterScope.agentIds) && ev.starterScope.agentIds.length)
          ? ev.starterScope.agentIds
          : [];
        if (!agentIds.length) {
          var agentScores = new Map();
          ranked.slice(0, 8).forEach(function (p) {
            ((p.metrics && p.metrics.activeAgents) || []).forEach(function (a) {
              var rt = normalizeAgentRuntime(a && (a.runtime || a.label));
              if (rt) agentScores.set(rt, (agentScores.get(rt) || 0) + (Number(a.sessions) || 1));
            });
          });
          if (payload.agentAnalytics && typeof payload.agentAnalytics === 'object') {
            Object.keys(payload.agentAnalytics).forEach(function (k) {
              var rec = payload.agentAnalytics[k];
              var rt = normalizeAgentRuntime((rec && rec.runtime) || k);
              if (rt) agentScores.set(rt, Math.max(agentScores.get(rt) || 0, Number(rec && rec.totalSessions) || 1));
            });
          }
          (payload.agentCoverage || []).forEach(function (cov) {
            var rt = normalizeAgentRuntime(cov && (cov.runtime || cov.label));
            if (rt) agentScores.set(rt, Math.max(agentScores.get(rt) || 0, Number(cov && cov.sessions) || 1));
          });
          agentIds = Array.from(agentScores.entries()).sort(function (a, b) { return b[1] - a[1]; }).slice(0, 2).map(function (e) { return e[0]; });
        }
        var sessionIds = (ev && ev.starterScope && Array.isArray(ev.starterScope.sessionIds)) ? ev.starterScope.sessionIds : [];
        return { projectIds: projectIds, agentIds: agentIds, sessionIds: sessionIds };
      }

      function hasAnyManagedAsset() {
        if (payload.evolution && payload.evolution.hasManagedAssets) return true;
        if (Array.isArray(payload.bots) && payload.bots.length > 0) return true;
        return evolutionAssets.some(function (a) { return a && a.evolutionMeta && a.evolutionMeta.stage === 'managed'; });
      }

      function buildDefaultEvolutionDrafts() {
        var scope = computeStarterScope();
        var rt = scope.agentIds[0] || '';
        var pid = scope.projectIds[0] || '';
        if (!rt && !pid && !(payload.projects || []).length) return [];
        var rawSessions = Number((payload.machineSummary && payload.machineSummary.totalReadableSessions) || 0);
        if (!rawSessions) {
          rawSessions = (payload.projects || []).reduce(function (s, p) { return s + (Number(p?.metrics?.sessionCount) || 0); }, 0) || 1;
        }
        var out = [];
        ['skill', 'bot'].forEach(function (k) {
          var synth = synthesizeAssetOffline({
            targetType: k,
            scopeKind: pid ? 'project' : 'agent',
            runtime: rt,
            projectId: pid,
            label: rt ? canonicalAgentLabel(rt, rt) : '本机会话'
          });
          out.push(Object.assign({}, synth, {
            id: synth.slug,
            _clientSeed: true,
            evolutionMeta: {
              stage: 'draft',
              tier: 'T0',
              version: 0,
              funnel: { rawSessions: rawSessions, l1Patterns: Math.max(1, (synth.evidence || []).length), l2Rules: 1 },
              evidenceRefs: [{ sessionId: 'local-scan', agentId: rt || 'shared', turnRange: '1-4', snippetHash: String(synth.canonicalHash || '00000000').slice(0, 16), lineRef: 'L1' }],
              holdout: null,
              managedMode: 'auto',
              qualityTier: 'T0-Deterministic',
              updatedAt: null
            }
          }));
        });
        return out;
      }

      function holdoutCoverageRatio(h) {
        if (!h || typeof h !== 'object') return null;
        if (Number.isFinite(h.coverageRate)) return h.coverageRate;
        if (Number.isFinite(h.coverage)) return h.coverage;
        return null;
      }

      function assetStageMeta(asset) {
        var meta = (asset && asset.evolutionMeta) || {};
        var stage = meta.stage || (asset && asset.driftState === 'drifted' ? 'drifted' : 'draft');
        if (stage === 'drifted' || (asset && asset.driftState === 'drifted')) {
          return { stage: 'drifted', pillCls: 'drifted', pillText: '待对齐', primaryText: '解决漂移' };
        }
        if (stage === 'managed') {
          return { stage: 'managed', pillCls: 'managed', pillText: '已纳管', primaryText: '查看 / 同步' };
        }
        if (stage === 'verified') {
          var cr = holdoutCoverageRatio(meta.holdout);
          var cov = Number.isFinite(cr) ? Math.round(cr * 100) : 100;
          return { stage: 'verified', pillCls: 'verified', pillText: '已验 · ' + cov + '%', primaryText: '导入并纳管' };
        }
        return { stage: 'draft', pillCls: 'draft', pillText: '草案 · 本地', primaryText: '深度精炼并体检' };
      }

      async function runEvolutionDistill(opts) {
        var o = opts || {};
        var mode = o.mode === 't1' ? 't1' : 't0';
        var scope = o.scope || computeStarterScope();
        var resData = null;
        var liveDistillError = '';
        if (!staticSnapshot && apiBaseUrl && token) {
          try {
            var resp = await fetch(apiBaseUrl + '/api/evolution/distill?token=' + encodeURIComponent(token), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                scope: scope,
                mode: mode,
                targetAssetId: o.targetAssetId || undefined,
                assetKind: o.assetKind || undefined
              })
            });
            var json = null;
            try { json = await resp.json(); } catch {}
            if (resp.ok && json && json.ok !== false && Array.isArray(json.assets)) {
              resData = json;
            } else {
              liveDistillError = (json && json.message) || ('服务端精炼请求未完成（HTTP ' + resp.status + '）');
            }
          } catch (err) {
            liveDistillError = '连接 Bot Studio 精炼服务失败：' + ((err && err.message) || '网络异常');
          }
          if (!resData) {
            coldStartDegradedBanner = {
              mode: 'error',
              message: liveDistillError || '未能从 Bot Studio 获取会话提炼结果，请检查连接后重试。'
            };
            renderColdStartStrip();
            return { ok: false, error: liveDistillError };
          }
        }
        if (!resData) {
          var rt = (scope.agentIds && scope.agentIds[0]) || '';
          var pid = (scope.projectIds && scope.projectIds[0]) || '';
          var kinds = o.assetKind ? [o.assetKind] : ['skill', 'bot'];
          var rawSessions = Number((payload.machineSummary && payload.machineSummary.totalReadableSessions) || 0) || Math.max(1, (payload.projects || []).length);
          var offlineAssets = kinds.map(function (k) {
            var s = synthesizeAssetOffline({ targetType: k, scopeKind: pid ? 'project' : 'agent', runtime: rt, projectId: pid });
            return Object.assign({}, s, {
              id: o.targetAssetId || s.slug,
              degraded: 'offline',
              evolutionMeta: {
                stage: mode === 't1' ? 'verified' : 'draft',
                tier: mode === 't1' ? 'T1' : 'T0',
                version: mode === 't1' ? 1 : 0,
                funnel: { rawSessions: rawSessions, l1Patterns: Math.max(1, (s.evidence || []).length), l2Rules: 1 },
                evidenceRefs: [{ sessionId: 'local-distill', agentId: rt || 'shared', turnRange: '1-5', snippetHash: String(s.canonicalHash || '00000000').slice(0, 16), lineRef: 'L1' }],
                holdout: mode === 't1' ? { status: 'insufficient_holdout', coverageRate: 0.85, fpr: 0, lift: 2.0, tokenTax: 90 } : null,
                managedMode: 'auto',
                qualityTier: 'T0-Deterministic',
                updatedAt: null
              }
            });
          });
          resData = { ok: true, mode: mode, degraded: 'offline', assets: offlineAssets };
        }
        if (!o.targetAssetId && resData.assets.length > 0) {
          evolutionAssets = evolutionAssets.filter(function (a) { return !a || !a._clientSeed; });
        }
        var byId = new Map(evolutionAssets.map(function (a) { return [a.id || a.slug, a]; }));
        var upgradeMatched = false;
        resData.assets.forEach(function (a) {
          if (!a) return;
          var naturalKey = a.id || a.slug;
          var isUpgradeTarget = Boolean(
            o.targetAssetId && !upgradeMatched && (
              naturalKey === o.targetAssetId ||
              resData.assets.length === 1 ||
              (o.assetKind && a.kind === o.assetKind)
            )
          );
          var key = isUpgradeTarget ? o.targetAssetId : naturalKey;
          if (isUpgradeTarget) upgradeMatched = true;
          if (!key) return;
          var prev = byId.get(key) || (a.id ? byId.get(a.id) : null) || (a.slug ? byId.get(a.slug) : null);
          var merged = Object.assign({}, a, { id: key, _clientSeed: false });
          if (prev && prev.title && (!merged.title || merged.title === key || merged.title === merged.slug || /^project_[0-9a-f]+/i.test(merged.title))) {
            merged.title = prev.title;
            merged.name = prev.name || prev.title;
          }
          if (prev && prev.description && (!merged.description || merged.description === key)) {
            merged.description = prev.description;
          }
          byId.set(key, merged);
        });
        evolutionAssets = Array.from(byId.values());
        if (resData.degraded || staticSnapshot) {
          coldStartDegradedBanner = {
            mode: resData.degraded || (staticSnapshot ? 'offline' : 'no-key'),
            message: '离线 / 未配置模型 Key 模式：已生成可用基础版，可直接导入使用，配好 Key 后随时一键原地升级'
          };
        } else {
          coldStartDegradedBanner = null;
        }
        renderColdStartStrip();
        renderSessionEvolutionWorkbench();
        if (activeView === 'skills') renderSkillDirectory();
        if (activeView === 'bots') renderBotDirectory(buildSelectionEntries());
        return resData;
      }

      // projectId -> { checked: boolean, rootPaths: Set<string>, botChoice: string }
      var draftMap = new Map();

      function createEl(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function fmtDate(ts) {
        if (!ts) return '未知';
        var d = new Date(ts);
        if (!isFinite(d.valueOf())) return '未知';
        var pad = function (n) { return String(n).padStart(2, '0'); };
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
      }

      function knownCount(value) {
        return typeof value === 'number' && Number.isFinite(value) && value >= 0;
      }

      function fmtTokens(m) {
        if (!m || !knownCount(m.tokenTotal) || !m.tokenStatus || m.tokenStatus === 'unavailable') return '暂无统计';
        var total = m.tokenTotal;
        var str = total >= 1e9 ? (total / 1e9).toFixed(2) + 'B'
          : total >= 1e6 ? (total / 1e6).toFixed(1) + 'M'
          : total >= 1e3 ? (total / 1e3).toFixed(1) + 'K'
          : String(total);
        return m.tokenStatus === 'partial' ? str + '（部分覆盖）' : str;
      }

      function fmtInterventions(m) {
        if (!m || !knownCount(m.humanInterventions) || !m.humanInterventionsSource || m.humanInterventionsSource === 'unavailable') return '暂无统计';
        var count = m.humanInterventions + ' 次';
        if (m.humanInterventionsSource === 'session-floor') return '至少 ' + count + '（会话估算）';
        if (m.humanInterventionsSource === 'mixed') return '至少 ' + count + '（含会话估算）';
        return count;
      }

      function starterProfile(id) {
        return (payload.starterProfiles || []).find(function (row) { return row && row.id === id; });
      }

      function starterBot(id) {
        var group = (payload.starterRoleGroups || []).find(function (entry) { return entry.profileId === id; });
        return (payload.bots || []).find(function (bot) {
          return bot.available !== false && (bot.starterProfileId === id || (group && group.existingBotRef && bot.ref && bot.ref.id === group.existingBotRef.id));
        });
      }

      function botSourceLabel(bot) {
        if (!bot) return '';
        return bot.sourceLabel || ({ grokbot: '来自 GrokBot', market: '来自 BOT 市场', generated: '工程发现生成' })[bot.source] || '';
      }

      function discoveredBot(id) {
        return (payload.discoveredBots || []).find(function (bot) { return bot.id === id; });
      }

      function installedDiscoveredBot(bot) {
        return bot.alreadyImportedBotId && (payload.bots || []).find(function (saved) {
          return saved.botId === bot.alreadyImportedBotId && saved.available !== false && saved.ref?.id;
        });
      }

      function discoveredChoice(project, bot, rootPaths) {
        if (!bot) return '';
        var installed = installedDiscoveredBot(bot);
        if (installed) return installed.ref.id;
        if (!bot.configAvailable || bot.alreadyImportedBotId ||
            bot.projectIds?.length && !bot.projectIds.includes(project.id)) return '';
        if (bot.matchedRoots?.length && !bot.matchedRoots.some(function (match) {
          return match.projectId === project.id && rootPaths.has(match.rootPath);
        })) return '';
        return ':discovered:' + bot.id;
      }

      function targetBindings(project, existingProjectId) {
        var target = (project.existingProjects || []).find(function (row) { return row.id === existingProjectId; });
        return target && Array.isArray(target.bots) ? target.bots : [];
      }

      function resolveDefaultBotRefId() {
        var bots = payload.bots || [];
        var defId = String(payload.defaultBotId || '');
        if (!defId) return '';
        var found = bots.find(function (b) {
          return b && b.available !== false && ((b.ref && b.ref.id === defId) || b.botId === defId || b.id === defId);
        });
        return found && found.ref && found.ref.id ? String(found.ref.id) : '';
      }

      function isBoundToDefaultBot(proj) {
        var defRefId = resolveDefaultBotRefId();
        if (!defRefId || !proj || !Array.isArray(proj.existingProjects)) return false;
        return proj.existingProjects.some(function (dest) {
          return dest && Array.isArray(dest.bots) && dest.bots.some(function (b) {
            return b && b.ref && String(b.ref.id || '') === defRefId;
          });
        });
      }

      function resolveDefaultBotChoice(project, existingProjectId, rootPaths) {
        var visible = new Set((payload.bots || []).filter(function (b) { return b.available !== false; }).map(function (b) { return b.ref && b.ref.id; }).filter(Boolean));
        var recommended = project.recommendedBot;
        var bound = targetBindings(project, existingProjectId).filter(function (b) { return b.ref && visible.has(b.ref.id); });
        if (bound.length) {
          var picked = bound.find(function (b) {
            return recommended && recommended.matchKind === 'binding' && recommended.botRef && b.ref.id === recommended.botRef.id;
          }) || bound.find(function (b) { return b.role === 'owner'; }) || bound[0];
          return picked.ref.id;
        }
        if (recommended?.matchKind === 'path' && visible.has(recommended.botRef?.id)) return recommended.botRef.id;
        var discovered = project.recommendedDiscoveredBot;
        if (discovered?.matchKind === 'path') {
          var reusable = discoveredChoice(project, discoveredBot(discovered.id), rootPaths);
          if (reusable) return reusable;
        }
        var starter = starterProfile(project.recommendedStarterProfileId);
        return starter ? ':starter:' + starter.id : ':project-only';
      }

      function useDefaultBotChoice(project, draft) {
        draft.botChoice = resolveDefaultBotChoice(project, draft.existingProjectId, draft.rootPaths);
        draft.botChoiceExplicit = false;
      }

      function resolveDefaultExistingProjectId(proj, rootSet) {
        var existingList = Array.isArray(proj && proj.existingProjects) ? proj.existingProjects : [];
        if (!existingList.length) return '';
        var selectedRoots = (proj.roots || []).filter(function (r) { return r && rootSet && rootSet.has(r.path); });
        var exactProjIds = [];
        selectedRoots.forEach(function (r) {
          (r.existingProjects || []).forEach(function (ep) {
            if (ep && ep.id && exactProjIds.indexOf(ep.id) < 0) exactProjIds.push(ep.id);
          });
        });
        if (exactProjIds.length >= 1) return exactProjIds[0];
        return existingList[0] && existingList[0].id ? String(existingList[0].id) : '';
      }

      function initDrafts(resetChecked, importedProjectIds) {
        var projects = payload.projects || [];
        var activeIds = new Set(projects.map(function (p) { return p && p.id; }).filter(Boolean));
        Array.from(draftMap.keys()).forEach(function (key) {
          if (!activeIds.has(key)) draftMap.delete(key);
        });
        var importedSet = new Set(Array.isArray(importedProjectIds) ? importedProjectIds : []);
        var validBotRefs = new Set((payload.bots || []).filter(function (b) { return b?.available !== false; })
          .map(function (b) { return b?.ref?.id || ''; }).filter(Boolean));
        projects.forEach(function (proj) {
          var existing = draftMap.get(proj.id);
          var readyRoots = (proj.roots || []).filter(function (r) { return r && r.status !== 'changed'; });
          var readyPathSet = new Set(readyRoots.map(function (r) { return r.path; }));
          var unimportedReady = readyRoots.filter(function (r) { return !(r.existingProjects && r.existingProjects.length); });
          var defaultRootSet = new Set((unimportedReady.length ? unimportedReady : readyRoots).map(function (r) { return r.path; }));
          if (existing && !resetChecked) {
            var prunedRoots = new Set();
            existing.rootPaths.forEach(function (p) {
              if (readyPathSet.has(p)) prunedRoots.add(p);
            });
            if (!prunedRoots.size && defaultRootSet.size) {
              defaultRootSet.forEach(function (p) { prunedRoots.add(p); });
            }
            existing.rootPaths = prunedRoots;
            if (!prunedRoots.size) existing.checked = false;
            var epList = Array.isArray(proj.existingProjects) ? proj.existingProjects : [];
            if (!epList.length) {
              existing.existingProjectId = '';
            } else if (existing.existingProjectId !== ':new-project' && !epList.some(function (ep) { return ep && ep.id === existing.existingProjectId; })) {
              existing.existingProjectId = resolveDefaultExistingProjectId(proj, prunedRoots);
            }
            var choice = existing.botChoice;
            var updatedChoice = '';
            if (choice.indexOf(':discovered:') === 0) {
              updatedChoice = discoveredChoice(proj, discoveredBot(choice.slice(12)), prunedRoots);
              if (updatedChoice) existing.botChoice = choice = updatedChoice;
            }
            var validChoice = choice === ':create-bot' || choice === ':project-only' || validBotRefs.has(choice)
              || choice.indexOf(':discovered:') === 0 && !!updatedChoice
              || choice.indexOf(':starter:') === 0 && starterProfile(choice.slice(9));
            if (importedSet.has(proj.id)) {
              existing.checked = false;
              existing.existingProjectId = resolveDefaultExistingProjectId(proj, prunedRoots);
              useDefaultBotChoice(proj, existing);
            } else if (!existing.botChoiceExplicit || !validChoice) {
              useDefaultBotChoice(proj, existing);
            }
            return;
          }
          var draft = {
            checked: false,
            rootPaths: defaultRootSet,
            existingProjectId: resolveDefaultExistingProjectId(proj, defaultRootSet)
          };
          useDefaultBotChoice(proj, draft);
          draftMap.set(proj.id, draft);
        });
      }

      function sortProjects(list) {
        var out = list.slice();
        var num = function (p, k) { return Number(p && p.metrics && p.metrics[k]) || 0; };
        var prio = function (p) { return Number(p && p.priority && p.priority.score) || 0; };
        out.sort(function (a, b) {
          if (sortBy === 'recent') return (num(b, 'lastActiveAt') - num(a, 'lastActiveAt')) || (prio(b) - prio(a));
          if (sortBy === 'sessions') return (num(b, 'sessionCount') - num(a, 'sessionCount')) || (num(b, 'lastActiveAt') - num(a, 'lastActiveAt'));
          if (sortBy === 'tokens') return (num(b, 'tokenTotal') - num(a, 'tokenTotal')) || (num(b, 'lastActiveAt') - num(a, 'lastActiveAt'));
          if (sortBy === 'interventions') return (num(b, 'humanInterventions') - num(a, 'humanInterventions')) || (num(b, 'lastActiveAt') - num(a, 'lastActiveAt'));
          if (sortBy === 'agents') return (num(b, 'agentCount') - num(a, 'agentCount')) || (num(b, 'sessionCount') - num(a, 'sessionCount'));
          return (prio(b) - prio(a)) || (num(b, 'lastActiveAt') - num(a, 'lastActiveAt')) || String(a.name || '').localeCompare(String(b.name || ''));
        });
        return out;
      }

      function normalizeAgentRuntime(raw) {
        var s = String(raw || '').trim().toLowerCase();
        if (!s) return '';
        if (s === 'codex' || s === 'codex cli' || s.indexOf('codex ·') === 0 || s.indexOf('codex-') === 0) return 'codex';
        if (s === 'claude' || s === 'claude code' || s.indexOf('claude') === 0) return 'claude';
        if (s === 'kimi' || s === 'kimi code' || s.indexOf('kimi') === 0) return 'kimi';
        if (s === 'agy' || s === 'antigravity' || s === 'antigravity cli' || s === 'antigravity ide' || s.indexOf('antigravity') === 0) return 'agy';
        if (s === 'gemini' || s === 'gemini cli' || s.indexOf('gemini') === 0) return 'gemini';
        if (s === 'workbuddy' || s.indexOf('workbuddy') === 0) return 'workbuddy';
        if (s === 'codebuddy' || s.indexOf('codebuddy') === 0) return 'codebuddy';
        if (s === 'zcode' || s.indexOf('zcode') === 0) return 'zcode';
        if (s === 'opencode' || s.indexOf('opencode') === 0) return 'opencode';
        if (s === 'grok' || s.indexOf('grok') === 0) return 'grok';
        if (s === 'pi' || s === 'pi agent' || s === 'pi cli') return 'pi';
        if (s === 'hermes' || s.indexOf('hermes') === 0) return 'hermes';
        if (s === 't3' || s === 't3 code' || s.indexOf('t3 ') === 0) return 't3';
        if (s === 'cursor' || s === 'cursor-agent') return 'cursor-agent';
        if (s === 'harvis') return 'harvis';
        if (s === 'shared' || s.indexOf('共享池') >= 0) return 'shared';
        if (s === 'studio' || s === 'bot studio' || s === 'openbot') return 'studio';
        return s;
      }

      function canonicalAgentLabel(runtime, fallbackLabel) {
        var norm = normalizeAgentRuntime(runtime || fallbackLabel);
        var map = {
          codex: 'Codex',
          claude: 'Claude Code',
          kimi: 'Kimi Code',
          agy: 'Antigravity',
          gemini: 'Gemini CLI',
          workbuddy: 'WorkBuddy',
          codebuddy: 'CodeBuddy',
          zcode: 'ZCode',
          opencode: 'OpenCode',
          grok: 'Grok',
          pi: 'Pi',
          hermes: 'Hermes',
          t3: 'T3 Code',
          'cursor-agent': 'Cursor',
          harvis: 'Harvis',
          goose: 'Goose',
          copilot: 'Copilot',
          amp: 'Amp',
          aider: 'Aider',
          cline: 'Cline',
          dsh: 'DSH',
          qwen: 'Qwen',
          muse: 'Muse Code',
          openclaw: 'OpenClaw',
          hermespet: 'HermesPet',
          shared: '本机共享池 (~/.agents)',
          studio: 'Bot Studio'
        };
        return map[norm] || fallbackLabel || runtime || '未知 Agent';
      }

      function projectMatchesAgent(proj, targetRuntime) {
        if (!targetRuntime || !proj) return true;
        var m = proj.metrics || {};
        var details = proj.reportDetails || {};
        if ((m.activeAgents || []).some(function (a) { return normalizeAgentRuntime((a && (a.runtime || a.label)) || '') === targetRuntime; })) return true;
        if ((m.markerAgents || []).some(function (mk) { return normalizeAgentRuntime(mk) === targetRuntime; })) return true;
        if ((details.sourceRecords || []).some(function (sr) { return normalizeAgentRuntime((sr && (sr.runtime || sr.label)) || '') === targetRuntime; })) return true;
        return false;
      }

      function filterProjects(list) {
        var q = queryText.trim().toLowerCase();
        return list.filter(function (proj) {
          if (filterBy === 'new' && proj.status === 'existing') return false;
          if (filterBy === 'unbound' && isBoundToDefaultBot(proj)) return false;
          if (filterBy === 'existing' && proj.status !== 'existing') return false;
          if (filterBy === 'high' && ((proj.priority && proj.priority.score) || 0) < 65) return false;
          if (agentFilterBy && !projectMatchesAgent(proj, agentFilterBy)) return false;
          if (!q) return true;
          var hay = [
            proj.name,
            (proj.roots || []).map(function (r) { return r.path; }).join(' '),
            (proj.metrics && proj.metrics.activeAgents || []).map(function (a) { return a.label + ' ' + a.runtime; }).join(' '),
            proj.recommendedDiscoveredBot?.name,
            botSourceLabel(proj.recommendedDiscoveredBot),
            (proj.metrics && proj.metrics.markerAgents || []).join(' '),
            (proj.summary && proj.summary.manifests || []).join(' '),
            projectTags(proj).join(' '),
            proj.summary && proj.summary.gitBranch || ''
          ].join(' ').toLowerCase();
          return hay.indexOf(q) >= 0;
        });
      }

      function populateBatchBotSelect() {
        var sel = document.getElementById('batch-bot-select');
        if (!sel) return;
        var prev = sel.value;
        sel.replaceChildren();
        sel.appendChild(createEl('option', '', '恢复每项默认推荐')).value = ':recommended';
        (payload.starterProfiles || []).forEach(function (profile) {
          var opt = createEl('option', '', profile.name + '（本机共享角色）');
          opt.value = ':starter:' + profile.id;
          sel.appendChild(opt);
        });
        (payload.bots || []).forEach(function (bot) {
          if (bot.available === false || !bot.ref?.id) return;
          var opt = createEl('option', '', '绑定至：' + bot.name);
          opt.value = bot.ref && bot.ref.id || '';
          sel.appendChild(opt);
        });
        sel.appendChild(createEl('option', '', '仅导入工程，稍后关联')).value = ':project-only';
        if (prev) sel.value = prev;
      }

      function starterRecommendations(project) {
        if (Array.isArray(project.starterRecommendations)) return project.starterRecommendations;
        return project.recommendedStarterProfileId ? [{ profileId: project.recommendedStarterProfileId }] : [];
      }

      function projectTags(project) {
        var detail = project.reportDetails || {};
        var tags = [project.workTags, project.tags, detail.tags].filter(Array.isArray).flat().filter(Boolean);
        var labels = {
          engineering: ['工程开发'],
          research: ['论文调研', '科研'],
          content: ['内容运营'],
          quality: ['测试验收'],
          release: ['部署运维']
        };
        if (project.type === 'software') tags.push('工程开发');
        if (project.type === 'content-candidate') tags.push('内容运营');
        starterRecommendations(project).forEach(function (recommendation) {
          (labels[recommendation.profileId] || []).forEach(function (label) { tags.push(label); });
        });
        return Array.from(new Set(tags.length ? tags : ['类型待确认']));
      }

      function identity(runtime, label, isBot) {
        var item = createEl('span', 'identity');
        var assets = isBot ? BOOT.botLogos : BOOT.logos;
        var norm = !isBot ? normalizeAgentRuntime(runtime || label) : '';
        var logo = Object.hasOwn(assets, runtime) ? assets[runtime]
          : (!isBot && norm && Object.hasOwn(assets, norm)) ? assets[norm]
          : isBot ? assets.default : '';
        if (logo) {
          var img = createEl('img');
          img.src = logo;
          img.alt = '';
          item.appendChild(img);
        } else if (isBot) {
          var mark = createEl('span', 'bot-mark', (Array.from(label || 'B')[0] || 'B').toUpperCase());
          mark.setAttribute('aria-hidden', 'true');
          item.appendChild(mark);
        }
        item.appendChild(createEl('span', '', label));
        return item;
      }

      function displayBot(bot, label) {
        var saved = bot.ref && (payload.bots || []).find(function (candidate) { return candidate.ref && candidate.ref.id === bot.ref.id; });
        return identity(bot.avatar || (saved && saved.avatar) || BOOT.starterAvatars[bot.id] || '', label || bot.name || 'BOT', true);
      }

      function displaySource(agent, className) {
        var count = agent.sessions ?? agent.sessionCount;
        var label = agent.label || agent.runtimeLabel || ({ codex: 'Codex', claude: 'Claude Code', agy: 'Antigravity', gemini: 'Gemini', opencode: 'OpenCode', pi: 'Pi' })[agent.runtime] || agent.runtime || '未知来源';
        var account = agent.accountLabel || agent.accountName || agent.sourceLabel;
        var sourceName = account && account.indexOf(label + ' · ') === 0 ? account
          : label + (account && account !== label ? ' · ' + account : '');
        var row = identity(agent.runtime, sourceName + (knownCount(count) ? ' · ' + count + ' 个会话' : ''), false);
        if (className) row.classList.add(className);
        return row;
      }

      function addProfile(parent, profile, title, fallbackReason) {
        if (!profile) return;
        var box = createEl('div', 'profile');
        var heading = createEl('strong', '');
        heading.appendChild(displayBot(profile));
        heading.appendChild(document.createTextNode(' · ' + title));
        box.appendChild(heading);
        var fields = createEl('dl');
        [
          ['推荐依据', profile.reason || fallbackReason],
          ['用途', profile.description],
          ['角色提示词', profile.persona],
          ['推荐技能', Array.isArray(profile.skills) && profile.skills.length ? profile.skills.join('、') + '（可在 Studio 添加）' : '暂无技能建议'],
          ['推荐参考', Array.isArray(profile.evidence) ? profile.evidence.join('、') : '']
        ].forEach(function (row) {
          if (!row[1]) return;
          fields.appendChild(createEl('dt', '', row[0]));
          fields.appendChild(createEl('dd', '', row[1]));
        });
        box.appendChild(fields);
        parent.appendChild(box);
      }

      function createProjectDetails(proj) {
        var detail = createEl('details', 'card-detail');
        detail.open = !!detailOpen.get(proj.id);
        detail.addEventListener('toggle', function () { detailOpen.set(proj.id, detail.open); });
        detail.appendChild(createEl('summary', '', '工程证据、会话与 BOT Profile'));
        var content = createEl('div', 'detail-content');
        var lines = createEl('div', 'detail-lines');
        var summary = proj.summary || {};
        var report = proj.reportDetails || {};
        var branch = summary.gitBranch || (report.git && report.git.branch);
        var gitStatus = report.git === true || (report.git && report.git.present === true) || branch ? '已发现' : report.git === false ? '未观察到' : '暂无证据';
        [
          ['Git', gitStatus + (branch ? ' · ' + branch : '')],
          ['工程结构', (summary.manifests || report.manifests || []).concat(summary.ruleFiles || []).join('、') || '暂无入口或规则文件记录'],
          ['顶层目录与文件（样本）', (summary.topEntries || []).slice(0, 12).join('、')],
          ['根目录可见文件', knownCount(summary.rootVisibleFileCount) ? summary.rootVisibleFileCount + ' 个' : ''],
          ['文件数', knownCount(report.fileCount) ? String(report.fileCount) + (report.fileCountComplete === false ? '（已观察）' : '') : '暂无全量统计'],
          ['文件证据', knownCount(report.fileEvidenceCount) ? report.fileEvidenceCount + ' 条' : ''],
          ['发现证据', knownCount(report.evidenceCount) ? report.evidenceCount + ' 条' : ''],
          ['规范性', report.quality && knownCount(report.quality.score) ? report.quality.score + ' / 100（按目录证据）' : '暂无评分']
        ].forEach(function (row) {
          if (row[1]) lines.appendChild(createEl('span', '', row[0] + ' · ' + row[1]));
        });
        var signals = report.quality && report.quality.signals;
        var labels = { git: 'Git', manifest: '工程入口', readme: 'README', projectRules: '工程规则', structure: '目录结构' };
        if (Array.isArray(signals) && signals.length) {
          lines.appendChild(createEl('span', '', '评分依据 · ' + signals.map(function (signal) {
            return (labels[signal.id] || signal.id) + ' ' + (signal.present ? '+' + signal.weight : '未观察到');
          }).join('、')));
        }
        content.appendChild(lines);

        var m = proj.metrics || {};
        var sources = Array.isArray(report.sourceRecords) ? report.sourceRecords : [];
        if (sources.length) {
          var sourceList = createEl('div', 'source-list');
          sources.forEach(function (source) { sourceList.appendChild(displaySource(source, 'chip')); });
          if (sources.some(function (source) { return source.runtime === 'codex' && !source.accountLabel; })) {
            sourceList.appendChild(createEl('span', 'digest-text', '部分 Codex 历史无法归属账号'));
          }
          content.appendChild(sourceList);
        }

        if (!sources.length && (m.activeAgents || []).some(function (agent) { return agent.runtime === 'codex'; })) {
          content.appendChild(createEl('p', 'digest-text', 'Codex 账号归属暂无记录。'));
        }

        var samples = Array.isArray(m.recentSessions) ? m.recentSessions : [];
        var sampleBox = createEl('div', 'sessions-mini');
        sampleBox.appendChild(createEl('strong', '', '最近会话样本'));
        if (!samples.length) sampleBox.appendChild(createEl('span', '', '暂无详情'));
        samples.forEach(function (session) {
          var row = createEl('div', '');
          row.appendChild(identity(session.runtime, session.runtimeLabel || session.runtime || '未知来源', false));
          row.appendChild(createEl('span', '', fmtDate(session.updatedAtMs || session.updatedAt)));
          if (session.model) row.appendChild(createEl('span', '', session.model));
          if (session.accountLabel) row.appendChild(createEl('span', '', session.accountLabel));
          var usage = session.tokens == null ? session : { tokenTotal: session.tokens, tokenStatus: session.tokenStatus };
          var turns = knownCount(session.userTurns)
            ? session.userTurns + ' 次' + (session.userTurnsStatus === 'partial' ? '（部分覆盖）' : '')
            : fmtInterventions(session);
          row.appendChild(createEl('span', '', 'Token · ' + fmtTokens(usage)));
          row.appendChild(createEl('span', '', '用户输入 · ' + turns));
          sampleBox.appendChild(row);
        });
        content.appendChild(sampleBox);

        var projCaps = report.projectCapabilities;
        if (projCaps && ((projCaps.skills && projCaps.skills.length) || (projCaps.workflows && projCaps.workflows.length))) {
          var capSec = createEl('div', 'sessions-mini');
          capSec.appendChild(createEl('strong', '', '工程内置 Skill 与 Workflow'));
          var capChips = createEl('div', 'chips');
          (projCaps.skills || []).slice(0, 16).forEach(function (sk) {
            var c = createEl('span', 'chip skill-shared', 'Skill · ' + sk.name);
            if (sk.description) c.title = sk.description;
            capChips.appendChild(c);
          });
          (projCaps.workflows || []).slice(0, 16).forEach(function (wf) {
            var wc = createEl('span', 'chip', (wf.kind === 'command' ? '命令 · ' : wf.kind === 'rule' ? '规则 · ' : 'Workflow · ') + wf.name);
            if (wf.description) wc.title = wf.description;
            capChips.appendChild(wc);
          });
          capSec.appendChild(capChips);
          content.appendChild(capSec);
        }

        starterRecommendations(proj).forEach(function (recommendation) {
          var profile = starterProfile(recommendation.profileId);
          var reason = (recommendation.evidence || []).join('、') || '按工程类型推荐 · ' + projectTags(proj).join('、');
          addProfile(content, profile, '本机共享角色', reason);
        });
        addProfile(content, proj.recommendedBotProfile, '可选专属角色 · 工程发现生成', '采用本工程的建议配置');
        if (proj.recommendedDiscoveredBot) {
          var reusable = discoveredBot(proj.recommendedDiscoveredBot.id);
          if (reusable) {
            var hint = createEl('p', 'digest-text');
            hint.appendChild(displayBot(reusable));
            hint.appendChild(document.createTextNode(' · ' + botSourceLabel(reusable) + (reusable.reason ? ' · ' + reusable.reason : '')));
            content.appendChild(hint);
          }
        }
        if (proj.recommendedBot && proj.recommendedBot.matchKind !== 'binding') {
          content.appendChild(createEl('p', 'digest-text', '可考虑复用 · ' + (proj.recommendedBot.botName || '已有 BOT') + (proj.recommendedBot.reason ? ' · ' + proj.recommendedBot.reason : '')));
        }

        detail.appendChild(content);
        return detail;
      }

      // A source, a listed Bot, and a selectable import are different counts.
      // Use the same eligibility check for both summaries and both selectors.
      function canSelectExternalBot(source, candidate) {
        return Boolean(source && source.id && (source.status === 'available' || source.status === 'imported') &&
          candidate && candidate.id && !candidate.imported);
      }
      function externalBotTotals(sources) {
        var totals = { sources: 0, listed: 0, imported: 0, selectable: 0 };
        (sources || []).forEach(function (source) {
          if (!source || source.status === 'not_detected') return;
          totals.sources++;
          (source.candidates || []).forEach(function (candidate) {
            totals.listed++;
            if (candidate.imported) totals.imported++;
            else if (canSelectExternalBot(source, candidate)) totals.selectable++;
          });
        });
        return totals;
      }
      function renderKpis() {
        var row = document.getElementById('kpi-row');
        if (!row) return;
        row.replaceChildren();
        var projects = payload.projects || [];
        var readyCount = projects.filter(function (p) {
          return (p.roots || []).some(function (r) { return r.status !== 'changed'; });
        }).length;
        var highCount = projects.filter(function (p) { return (p.priority && p.priority.score || 0) >= 65; }).length;
        var measuredSessions = projects.filter(function (p) { return p.metrics && knownCount(p.metrics.sessionCount); });
        var totalSessions = measuredSessions.reduce(function (s, p) { return s + p.metrics.sessionCount; }, 0);
        var tokenProjects = projects.filter(function (p) { return p.metrics && knownCount(p.metrics.tokenTotal) && ['measured', 'partial'].includes(p.metrics.tokenStatus); });
        var totalTokens = tokenProjects.reduce(function (s, p) { return s + p.metrics.tokenTotal; }, 0);
        var partialTokens = tokenProjects.length < measuredSessions.filter(function (p) { return p.metrics.sessionCount > 0; }).length
          || tokenProjects.some(function (p) { return p.metrics.tokenStatus === 'partial'; });
        var agentSet = new Set();
        projects.forEach(function (p) {
          (p.metrics && p.metrics.activeAgents || []).forEach(function (a) {
            var norm = normalizeAgentRuntime(a && (a.runtime || a.label));
            if (norm) agentSet.add(norm);
          });
        });
        var capSum = payload.agentCapabilities && payload.agentCapabilities.summary;
        var kpis = capSum ? [
          ['已发现工程', String(projects.length)],
          ['目录可用，可导入', String(readyCount)],
          ['核心重点（≥65 分）', String(highCount)],
          ['已发现 Agent', capSum.agentCount ? (agentSet.size + ' 活跃 / ' + capSum.agentCount + ' 已配置') : String(agentSet.size)],
          ['发现 Skill（去重）', capSum.uniqueSkillCount + (capSum.sharedSkillCount ? '（' + capSum.sharedSkillCount + ' 共享）' : '')],
          ['Workflow 与工具', capSum.workflowCount + ' Workflow · ' + capSum.mcpAndPluginCount + ' MCP/插件', null, 'kpi-workflows'],
          ['扫描覆盖的会话', measuredSessions.length ? String(totalSessions) : '暂无记录'],
          ['已记录 Token', tokenProjects.length ? fmtTokens({ tokenTotal: totalTokens, tokenStatus: partialTokens ? 'partial' : 'measured' }) : '暂无统计']
        ] : [
          ['已发现工程', String(projects.length)],
          ['目录可用，可导入', String(readyCount)],
          ['核心重点（≥65 分）', String(highCount)],
          ['有会话记录的智能体', String(agentSet.size)],
          ['扫描覆盖的会话', measuredSessions.length ? String(totalSessions) : '暂无记录'],
          ['已记录 Token', tokenProjects.length ? fmtTokens({ tokenTotal: totalTokens, tokenStatus: partialTokens ? 'partial' : 'measured' }) : '暂无统计']
        ];
        var dbs = payload.discoveredBotSources && typeof payload.discoveredBotSources === 'object' ? payload.discoveredBotSources : null;
        var external = externalBotTotals(dbs && dbs.sources);
        if (external.sources > 0) {
          kpis.push([
            '本机 BOT',
            external.sources + ' 个来源',
            external.listed ? external.listed + ' 个 BOT · ' + external.selectable + ' 个可导入' : '待导出清单'
          ]);
        }
        kpis.forEach(function (pair) {
          var card = createEl('div', pair[3] ? 'kpi ' + pair[3] : 'kpi');
          card.appendChild(createEl('div', 'kpi-label', pair[0]));
          card.appendChild(createEl('div', 'kpi-value', pair[1]));
          if (pair[2]) card.appendChild(createEl('div', 'kpi-sub', pair[2]));
          row.appendChild(card);
        });
        var coverage = payload.coverage || {};
        var sources = payload.agentSources || [];
        var context = document.getElementById('scan-context');
        var details = document.getElementById('scan-details');
        var deviceFields = [['设备', payload.deviceName], ['数据来源', payload.dataSourceLabel], ['目标资料库', payload.vaultName]];
        context.replaceChildren();
        deviceFields.forEach(function (entry) {
          if (entry[1]) context.appendChild(createEl('span', '', entry[0] + ' · ' + entry[1]));
        });
        var limited = coverage.complete === false || (coverage.limitsReached || []).length || coverage.exceptionCount;
        if (limited || coverage.complete === true) {
          context.appendChild(createEl('strong', '', limited ? '部分覆盖' : '本轮扫描完成'));
        }
        var parts = [];
        if (payload.generatedAt) parts.push('记录于 ' + fmtDate(payload.generatedAt));
        if (knownCount(coverage.entriesVisited)) parts.push('检查 ' + coverage.entriesVisited + ' 个目录项');
        if (knownCount(coverage.filesRead)) parts.push('读取 ' + coverage.filesRead + ' 个文件');
        if (coverage.exceptionCount) parts.push(coverage.exceptionCount + ' 项读取异常');
        if (Array.isArray(coverage.limitsReached) && coverage.limitsReached.length) parts.push('达到 ' + coverage.limitsReached.length + ' 项扫描上限');
        if (sources.length) parts.push('发现 ' + sources.length + ' 个来源配置');
        var list = details.querySelector('ul');
        list.replaceChildren();
        parts.forEach(function (text) { list.appendChild(createEl('li', '', text)); });
        details.hidden = !parts.length;
        document.getElementById('discovery-note').hidden = !context.childElementCount && !parts.length;
        var graphEl = document.getElementById('project-graph');
        if (graphEl) graphEl.hidden = !projects.length;
      }

      function getSelectedAgentRuntimes() {
        var rows = typeof agentDirectoryRows === 'function' ? agentDirectoryRows() : [];
        return rows.filter(function (r) { return !r.isSharedPool && !deselectedAgentRuntimes.has(r.key); }).map(function (r) { return r.key; });
      }

      function refreshPlanBarText(entries) {
        var list = Array.isArray(entries) ? entries : buildSelectionEntries();
        var btn = document.getElementById('btn-confirm-import');
        var summary = document.getElementById('import-plan');
        var starterEntries = list.filter(function (e) { return e.starterProfileId; });
        var newStarters = new Set(starterEntries.filter(function (e) { return !starterBot(e.starterProfileId); })
          .map(function (e) { return e.starterProfileId; }));
        var reusedStarters = starterEntries.filter(function (e) { return !!starterBot(e.starterProfileId); }).length;
        var dedicated = list.filter(function (e) { return e.createBot; }).length;
        var existing = list.filter(function (e) { return e.botRef; }).length;
        var discoveredEntries = list.filter(function (e) { return e.discoveredBotId; });
        var discoveredCount = new Set(discoveredEntries.map(function (e) { return e.discoveredBotId; })).size;
        var bindings = existing + reusedStarters;
        var projectOnly = list.length - starterEntries.length - dedicated - existing - discoveredEntries.length;
        var count = newStarters.size + dedicated;
        var extCount = selectedExtBots.size;
        var selectedRts = getSelectedAgentRuntimes();
        var scopeHint = deselectedAgentRuntimes.size > 0 ? (' · 已选 Agent 范围 ' + selectedRts.length + ' 个') : '';
        var extHint = extCount > 0 ? (' · 已选外部 BOT ' + extCount + ' 个') : '';
        btn.disabled = importing || staticSnapshot || !list.length;
        btn.textContent = importing ? '正在导入…' : '确认导入' + (list.length ? ' ' + list.length + ' 个工程' : '');
        summary.textContent = staticSnapshot
          ? ('此报告可离线查看（仍可点击「导出所选 Meta Profile」迁移）' + extHint + scopeHint + '。导入请从 Bot Studio 打开网页版。')
          : (list.length || extCount)
            ? ('已选 ' + list.length + ' 个工程 · 计划新建 ' + count + ' 个 BOT（' + newStarters.size + ' 个共享，' + dedicated + ' 个专属）· ' + bindings + ' 个工程关联已有 BOT' +
              (discoveredCount ? ' · 导入并复用 ' + discoveredCount + ' 个 BOT Profile' : '') + ' · ' + projectOnly + ' 个仅登记' + extHint + scopeHint)
            : ('请选择要导入的工程、外部 BOT 或 Agent 范围。确认后写入资料库。' + scopeHint);
        document.getElementById('btn-apply-batch-bot').disabled = staticSnapshot || importing || !list.length;
      }

      function updateImportCta() {
        var entries = buildSelectionEntries();
        refreshPlanBarText(entries);
        renderScopeStickyBar();
        var graphNode = document.getElementById('project-graph');
        if (graphNode && graphNode.open) renderGraph();
        if (activeView === 'agents') renderAgentDirectory(entries);
        if (activeView === 'skills') renderSkillDirectory();
        if (activeView === 'sessions') renderSessionDirectory();
        if (activeView === 'bots') renderBotDirectory(entries);
      }

      function downloadTextFile(filename, content, mimeType) {
        try {
          var blob = new Blob([String(content || '')], { type: mimeType || 'text/plain;charset=utf-8' });
          var url = URL.createObjectURL(blob);
          var a = document.createElement('a');
          a.href = url;
          a.download = filename || 'export.txt';
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          setTimeout(function () {
            try { document.body.removeChild(a); } catch {}
            try { URL.revokeObjectURL(url); } catch {}
          }, 100);
        } catch {}
      }

      function sanitizeExportId(raw, fallback) {
        var clean = String(raw || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72);
        if (!clean || !/^[a-z0-9]/.test(clean)) clean = (fallback || 'bot') + '-' + (clean || 'item');
        return clean.slice(0, 80);
      }

      function redactClientSnippet(text) {
        return String(text || '')
          .replace(/(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|AIza|AKIA|xox[bpas]-)[A-Za-z0-9_-]{8,}/g, '[redacted]')
          .replace(/Bearer\\s+[A-Za-z0-9._~+\\/-]+/ig, 'Bearer [redacted]')
          .replace(/\\/(?:Users|home)\\/[^\\s"'\`]+/g, '[private-path]');
      }

      function quickClientHashHex(str) {
        var s = String(str || '');
        var h1 = 0x811c9dc5;
        var h2 = 0x9e3779b9;
        for (var i = 0; i < s.length; i++) {
          var c = s.charCodeAt(i);
          h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
          h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
        }
        return ('00000000' + h1.toString(16)).slice(-8) + ('00000000' + h2.toString(16)).slice(-8);
      }

      function buildBrowserSelectiveMetaProfile(options) {
        var opts = options || {};
        var entries = buildSelectionEntries();
        var selectedProjectSet = new Set(Array.isArray(opts.selectedProjectIds) ? opts.selectedProjectIds : entries.map(function (e) { return e.projectId; }));
        var selectedRts = new Set(Array.isArray(opts.selectedAgentRuntimes) ? opts.selectedAgentRuntimes : getSelectedAgentRuntimes());
        var extList = Array.isArray(opts.selectedExternalBots) ? opts.selectedExternalBots : Array.from(selectedExtBots.values());
        var genList = Array.isArray(opts.generatedBots) ? opts.generatedBots : generatedBots;
        var projects = (payload.projects || []);
        var botsOut = [];
        var seenBotIds = new Set();
        var pushBot = function (b) {
          if (!b || !b.name) return;
          var bid = sanitizeExportId(b.id || b.name, 'bot');
          var uniq = bid;
          var n = 2;
          while (seenBotIds.has(uniq)) uniq = (bid.slice(0, 74) + '-' + n++);
          seenBotIds.add(uniq);
          var skillArr = (Array.isArray(b.skills) ? b.skills : []).slice(0, 30).map(function (sk, idx) {
            var sObj = typeof sk === 'string' ? { name: sk, desc: '' } : (sk || {});
            var sName = redactClientSnippet(String(sObj.name || 'skill')).trim().slice(0, 40) || ('skill-' + (idx + 1));
            return {
              id: sanitizeExportId(sObj.id || sName, 'skill'),
              name: sName,
              desc: redactClientSnippet(String(sObj.desc || sObj.description || '')).slice(0, 600)
            };
          });
          var safeAvatar = b.avatar && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(String(b.avatar)) ? String(b.avatar) : 'pal-watermelon';
          botsOut.push({
            id: uniq,
            name: redactClientSnippet(String(b.name)).trim().slice(0, 40) || 'Imported Bot',
            avatar: safeAvatar,
            color: '#0b66d6',
            persona: redactClientSnippet(String(b.persona || b.description || ('基于 ' + b.name + ' 导出的协作 BOT'))).slice(0, 8000),
            model: String(b.model || 'gpt-5.4').slice(0, 160),
            providerId: 'default',
            harness: sanitizeExportId(b.executorId || b.harness || 'codex', 'codex').slice(0, 64),
            temperature: 0.7,
            skills: skillArr,
            agent: null,
            toolsEnabled: false,
            containerEnabled: false,
            channels: []
          });
        };

        extList.forEach(function (c) {
          pushBot({
            id: (c.sourceId || 'ext') + '-' + (c.candidateId || c.id || c.name),
            name: c.name,
            avatar: c.avatar,
            executorId: c.executorId,
            model: c.model,
            persona: c.description || ('从本机 ' + (c.sourceName || c.sourceId || '外部来源') + ' 迁移的 BOT')
          });
        });
        genList.forEach(function (g) { pushBot(g); });

        var targetProjs = selectedProjectSet.size > 0
          ? projects.filter(function (p) { return selectedProjectSet.has(p.id); })
          : projects.filter(function (p) {
            if (!selectedRts.size) return true;
            return ((p.metrics && p.metrics.activeAgents) || []).some(function (a) {
              return selectedRts.has(normalizeAgentRuntime(a.runtime || a.label));
            });
          }).slice(0, 8);
        targetProjs.forEach(function (p) {
          if (p.recommendedBotProfile && p.recommendedBotProfile.name) {
            pushBot({
              id: 'proj-' + p.id,
              name: p.recommendedBotProfile.name,
              avatar: p.recommendedBotProfile.avatar,
              persona: p.recommendedBotProfile.persona || p.recommendedBotProfile.description || '',
              skills: p.recommendedBotProfile.skills || []
            });
          } else if (p.recommendedStarterProfileId) {
            var sp = starterProfile(p.recommendedStarterProfileId);
            if (sp) pushBot({ id: 'starter-' + sp.id, name: sp.name, avatar: sp.avatar, persona: sp.persona, skills: sp.skills });
          }
        });
        if (!botsOut.length && starterProfiles.length) {
          var firstSp = starterProfiles[0];
          pushBot({ id: 'starter-' + firstSp.id, name: firstSp.name, avatar: firstSp.avatar, persona: firstSp.persona, skills: firstSp.skills });
        }

        var metaProfile = {
          schema: 'openbot.meta-profile/1',
          app: 'Bot Studio',
          appVersion: '1.0.34',
          exportedAt: Date.now(),
          mode: 'config',
          source: {
            platform: 'darwin',
            arch: 'arm64',
            device: String(payload.deviceName || 'bot-studio-overview').slice(0, 80)
          },
          primaryBotId: botsOut[0] ? botsOut[0].id : null,
          activeProfileId: 'default',
          bots: botsOut,
          profiles: [{ id: 'default', name: 'Default Profile', baseUrl: '', model: 'gpt-5.4' }],
          preferences: {
            orgMinimal: false,
            showProgress: true,
            showToolDetails: false,
            showBotInteractions: true,
            chatHistorySide: 'left',
            companionMode: 'natural',
            configOpen: true,
            view: 'chat',
            boardLayout: 'grid',
            workspacePerspectiveExperiment: false
          },
          shared: { skills: [] }
        };
        var vaultPart = opts.vaultName ? sanitizeExportId(opts.vaultName, 'vault') : 'selective';
        return {
          filename: 'botstudio-' + vaultPart + '-meta-profile.json',
          metaProfile: metaProfile,
          selectionSummary: { botCount: botsOut.length, projectCount: targetProjs.length, externalBotCount: extList.length }
        };
      }

      function synthesizeAssetOffline(req) {
        var targetType = (req && req.targetType) || 'skill';
        var scopeKind = (req && req.scopeKind) || 'agent';
        var rt = normalizeAgentRuntime(req && req.runtime);
        var proj = (req && req.projectId) ? (payload.projects || []).find(function (p) { return p.id === req.projectId; }) : null;
        var analytics = rt && payload.agentAnalytics && payload.agentAnalytics[rt] ? payload.agentAnalytics[rt] : null;
        var matchedProjects = proj
          ? [proj]
          : (payload.projects || []).filter(function (p) {
            if (!rt) return true;
            return ((p.metrics && p.metrics.activeAgents) || []).some(function (a) {
              return normalizeAgentRuntime(a.runtime || a.label) === rt;
            });
          }).slice(0, 6);
        var projNames = matchedProjects.map(function (p) { return p.name || p.id; });
        var manifests = Array.from(new Set(matchedProjects.flatMap(function (p) { return (p.summary && p.summary.manifests) || []; }))).slice(0, 6);
        var label = proj ? (proj.name || proj.id) : (rt ? canonicalAgentLabel(rt, rt) : ((req && req.label) || '整机会话'));
        var baseSlug = sanitizeExportId((proj ? proj.id : (rt || req.bucketKey || 'session')) + '-' + targetType, targetType);
        var evidence = [];
        if (projNames.length) evidence.push('关联工程：' + projNames.slice(0, 3).join('、'));
        if (manifests.length) evidence.push('技术栈：' + manifests.join('、'));
        if (analytics) {
          evidence.push('会话总盘：' + analytics.totalSessions + ' 条（可 Resume ' + (analytics.resumeReady || 0) + ' 条）');
          if (analytics.composition && analytics.composition.automated > 0) evidence.push('自动化会话 ' + analytics.composition.automated + ' 条');
        }
        if (proj && proj.metrics && knownCount(proj.metrics.sessionCount)) {
          evidence.push('工程会话：' + proj.metrics.sessionCount + ' 条');
        }
        if (!evidence.length) evidence.push('来自当前总览快照上下文');

        if (targetType === 'workflow') {
          var wfContent = '---\\nname: ' + baseSlug + '\\nkind: workflow\\nscope: ' + scopeKind + '\\n---\\n\\n# ' + label + ' 标准化工作流\\n\\n## 证据来源\\n' + evidence.map(function (e) { return '- ' + e; }).join('\\n') + '\\n\\n## 执行步骤\\n1. 核对前置工程状态与分支干净度。\\n2. 按既定门禁运行构建与测试套件。\\n3. 失败时保留回滚点并输出结构化验收摘要。\\n';
          return {
            schemaVersion: 'openbot.synthesized-asset/1',
            kind: 'workflow',
            scopeKind: scopeKind,
            targetRuntime: rt || '',
            slug: baseSlug,
            name: label + ' Workflow',
            title: label + ' 标准化工作流',
            filename: baseSlug + '.workflow.md',
            content: wfContent,
            canonicalHash: quickClientHashHex(wfContent),
            safety: { safe: true, reasons: [] },
            evidence: evidence
          };
        }
        if (targetType === 'bot') {
          var botDraft = {
            id: baseSlug,
            name: (label + ' 助手').slice(0, 40),
            avatar: 'pal-watermelon',
            executorId: rt || 'codex',
            persona: ('专注于 ' + label + ' 的会话蒸馏协作 BOT。依据：' + evidence.join('；')).slice(0, 1000),
            description: '基于 ' + label + ' 会话上下文生成',
            skills: [{ id: baseSlug + '-check', name: '上下文巡检', desc: '基于真实工程与会话轨迹执行检查' }],
            boundProjectIds: matchedProjects.map(function (p) { return p.id; })
          };
          var built = buildBrowserSelectiveMetaProfile({ generatedBots: [botDraft], selectedProjectIds: [] });
          var jsonContent = JSON.stringify(built.metaProfile, null, 2);
          return {
            schemaVersion: 'openbot.synthesized-asset/1',
            kind: 'bot',
            scopeKind: scopeKind,
            targetRuntime: rt || '',
            slug: baseSlug,
            name: botDraft.name,
            title: botDraft.name + ' Profile',
            filename: baseSlug + '-meta-profile.json',
            botDraft: botDraft,
            metaProfile: built.metaProfile,
            content: jsonContent,
            canonicalHash: quickClientHashHex(jsonContent),
            safety: { safe: true, reasons: [] },
            evidence: evidence
          };
        }
        var skContent = '---\\nname: ' + baseSlug + '\\ndescription: 基于 ' + label + ' 会话上下文蒸馏的可复用操作技能\\n---\\n\\n# ' + label + ' 协作规范\\n\\n## 适用场景\\n' + evidence.map(function (e) { return '- ' + e; }).join('\\n') + '\\n\\n## 执行步骤\\n1. 先定位受影响文件并核对依赖边界。\\n2. 完成改动后执行最小相关测试集合验证。\\n3. 保持只读预览与显式审批边界，不静默改写全局配置。\\n';
        return {
          schemaVersion: 'openbot.synthesized-asset/1',
          kind: 'skill',
          scopeKind: scopeKind,
          targetRuntime: rt || '',
          slug: baseSlug,
          name: label + ' Skill',
          title: label + ' 蒸馏 Skill',
          filename: baseSlug + '/SKILL.md',
          content: skContent,
          canonicalHash: quickClientHashHex(skContent),
          safety: { safe: true, reasons: [] },
          evidence: evidence,
          syncProposalAction: { type: 'promote-to-shared-pool', slug: baseSlug, sourceRuntime: rt || 'shared' }
        };
      }

      function openSynthesisWorkbench(opts) {
        var stage = opts.stage;
        if (!stage) return;
        var existing = document.getElementById('synthesis-workbench');
        if (existing) existing.remove();

        var wb = createEl('div', 'agent-matrix-card');
        wb.id = 'synthesis-workbench';
        var topRow = createEl('div', 'agent-stage-head');
        topRow.appendChild(createEl('h3', 'agent-matrix-title', '会话上下文能力生成工作台 · ' + (opts.label || '当前上下文')));
        var closeBtn = createEl('button', 'btn', '关闭');
        closeBtn.type = 'button';
        closeBtn.addEventListener('click', function () { wb.remove(); });
        topRow.appendChild(closeBtn);
        wb.appendChild(topRow);

        var typeRow = createEl('div', 'toolbar-group');
        var bodyHost = createEl('div', '');
        bodyHost.style.display = 'grid';
        bodyHost.style.gap = '10px';
        bodyHost.style.minWidth = '0';
        var activeType = opts.defaultType || 'skill';

        var renderAssetBody = async function (targetType) {
          activeType = targetType;
          Array.from(typeRow.querySelectorAll('button')).forEach(function (b) {
            var on = b.dataset.synthType === targetType;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', String(on));
          });
          bodyHost.replaceChildren();
          bodyHost.appendChild(createEl('p', 'digest-text', '正在分析真实上下文与安全校验…'));

          var asset = null;
          if (!staticSnapshot && apiBaseUrl && token) {
            try {
              var resp = await fetch(apiBaseUrl + '/api/synthesize-asset?token=' + encodeURIComponent(token), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  targetType: targetType,
                  scopeKind: opts.scopeKind || 'agent',
                  runtime: opts.runtime || '',
                  projectId: opts.projectId || '',
                  bucketKey: opts.bucketKey || ':all'
                })
              });
              var json = await resp.json();
              if (resp.ok && json && json.ok !== false && json.asset) asset = json.asset;
            } catch {}
          }
          if (!asset) {
            asset = synthesizeAssetOffline({
              targetType: targetType,
              scopeKind: opts.scopeKind,
              runtime: opts.runtime,
              projectId: opts.projectId,
              bucketKey: opts.bucketKey,
              label: opts.label
            });
          }

          bodyHost.replaceChildren();
          var metaRow = createEl('div', 'agent-cap-cell-head');
          metaRow.appendChild(createEl('strong', '', asset.title || asset.name || asset.slug));
          metaRow.appendChild(createEl('span', 'pill accent mono-code', asset.slug || 'asset'));
          var safeOk = !asset.safety || asset.safety.safe !== false;
          metaRow.appendChild(createEl('span', 'pill ' + (safeOk ? 'high' : 'danger'), safeOk ? '密钥扫描已通过' : '发现敏感信息'));
          if (asset.canonicalHash) metaRow.appendChild(createEl('span', 'pill mono-code', String(asset.canonicalHash).slice(0, 8)));
          bodyHost.appendChild(metaRow);

          if (Array.isArray(asset.evidence) && asset.evidence.length) {
            var evRow = createEl('div', 'chips');
            asset.evidence.slice(0, 6).forEach(function (ev) { evRow.appendChild(createEl('span', 'chip', ev)); });
            bodyHost.appendChild(evRow);
          }

          var pre = createEl('pre', 'synth-preview', asset.content || '');
          bodyHost.appendChild(pre);

          var actRow = createEl('div', 'toolbar-group');
          var copyBtn = createEl('button', 'btn', '复制内容');
          copyBtn.type = 'button';
          copyBtn.addEventListener('click', async function () {
            try {
              if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(asset.content || '');
              copyBtn.textContent = '已复制';
              setTimeout(function () { copyBtn.textContent = '复制内容'; }, 1500);
            } catch {}
          });
          actRow.appendChild(copyBtn);

          var dlBtn = createEl('button', 'btn', '下载文件');
          dlBtn.type = 'button';
          dlBtn.addEventListener('click', function () {
            var mime = targetType === 'bot' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
            downloadTextFile(asset.filename || 'asset.md', asset.content || '', mime);
          });
          actRow.appendChild(dlBtn);

          var inlineStatus = createEl('div', '');
          inlineStatus.style.minWidth = '0';

          if (targetType === 'bot' && asset.botDraft && !staticSnapshot && apiBaseUrl && token) {
            var impBotBtn = createEl('button', 'btn primary', '直接导入此 BOT 到当前资料库');
            impBotBtn.type = 'button';
            impBotBtn.addEventListener('click', async function () {
              impBotBtn.disabled = true;
              try {
                var r = await fetch(apiBaseUrl + '/api/import-bots?token=' + encodeURIComponent(token), {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ bots: [{ sourceId: 'synthesized', draft: asset.botDraft }] })
                });
                var j = await r.json();
                if (!r.ok || !j || j.ok === false) {
                  showBanner('error', (j && j.message) || '导入生成的 BOT 失败。');
                  return;
                }
                generatedBots.push(asset.botDraft);
                showBanner('ok', '已成功将「' + asset.botDraft.name + '」导入当前资料库。');
                await refreshPreview({ silentError: true });
              } catch (err) {
                showBanner('error', '导入请求失败：' + ((err && err.message) || '网络异常'));
              } finally {
                impBotBtn.disabled = false;
              }
            });
            actRow.appendChild(impBotBtn);
          } else if (targetType === 'skill' && asset.syncProposalAction && !staticSnapshot && apiBaseUrl && token) {
            var propBtn = createEl('button', 'btn primary', '生成受控同步提案 (Diff)');
            propBtn.type = 'button';
            propBtn.addEventListener('click', async function () {
              propBtn.disabled = true;
              inlineStatus.replaceChildren();
              try {
                var pr = await fetch(apiBaseUrl + '/api/control-plane/propose?token=' + encodeURIComponent(token), {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ actions: [asset.syncProposalAction] })
                });
                var pj = await pr.json();
                if (!pr.ok || !pj || pj.ok === false || !pj.plan) {
                  inlineStatus.appendChild(createEl('p', 'digest-text', (pj && pj.message) || '生成提案失败。'));
                  return;
                }
                var box = createEl('div', 'profile');
                box.appendChild(createEl('strong', '', '只读同步提案 · 需在 Studio 审批执行，绝不静默写本机配置'));
                var pLine = createEl('p', 'digest-text mono-code', 'planHash: ' + pj.plan.planHash + ' · 风险: ' + (pj.plan.riskLevel || 'high'));
                box.appendChild(pLine);
                inlineStatus.appendChild(box);
              } finally {
                propBtn.disabled = false;
              }
            });
            actRow.appendChild(propBtn);
          }

          bodyHost.appendChild(actRow);
          if (inlineStatus) bodyHost.appendChild(inlineStatus);
        };

        [
          ['skill', '生成 Skill (SKILL.md)'],
          ['workflow', '生成 Workflow (SOP)'],
          ['bot', '生成 BOT (Profile)']
        ].forEach(function (pair) {
          var tb = createEl('button', 'btn tab', pair[1]);
          tb.type = 'button';
          tb.dataset.synthType = pair[0];
          tb.addEventListener('click', function () { void renderAssetBody(pair[0]); });
          typeRow.appendChild(tb);
        });
        wb.appendChild(typeRow);
        wb.appendChild(bodyHost);

        if (opts.afterEl && opts.afterEl.parentElement === stage) {
          opts.afterEl.insertAdjacentElement('afterend', wb);
        } else {
          stage.prepend(wb);
        }
        void renderAssetBody(activeType);
      }

      function openBotCard(botKey) {
        if (botKey) selectedBotKey = botKey;
        var bf = document.getElementById('bot-filter');
        if (bf && bf.value !== 'all') bf.value = 'all';
        showView('bots');
        var host = document.getElementById('bot-directory');
        var item = host && host.querySelector('.agent-rail-item[data-bot-key="' + selectedBotKey + '"]');
        if (item) item.focus();
      }

      function openSkillOverviewForAgent(runtime) {
        selectedSkillKey = ':overview';
        var sSel = document.getElementById('skill-agent-filter');
        showView('skills');
        if (sSel) {
          sSel.value = runtime || '';
          renderSkillDirectory();
        }
      }

      function appendCompositionVisuals(parent, compMain, compDelegated, compAutomated, compUnknown) {
        var compTotal = compMain + compDelegated + compAutomated + compUnknown;
        if (compTotal <= 0) return;
        var compBar = createEl('div', 'comp-bar');
        [
          ['comp-seg-main', compMain, '主会话'],
          ['comp-seg-delegated', compDelegated, '子代理/委派'],
          ['comp-seg-auto', compAutomated, '自动化/Exec'],
          ['comp-seg-unknown', compUnknown, '未分类']
        ].forEach(function (seg) {
          if (seg[1] <= 0) return;
          var piece = createEl('span', 'comp-seg ' + seg[0]);
          piece.style.width = ((seg[1] / compTotal) * 100).toFixed(2) + '%';
          piece.title = seg[2] + '：' + seg[1] + ' 条';
          compBar.appendChild(piece);
        });
        parent.appendChild(compBar);

        var legend = createEl('div', 'comp-legend');
        [
          ['var(--high)', '主会话 ' + compMain],
          ['var(--accent)', '子代理 ' + compDelegated],
          ['var(--warn)', '自动化 ' + compAutomated],
          ['var(--text-3)', '未分类 ' + compUnknown]
        ].forEach(function (lg) {
          var item = createEl('span', '');
          var dot = createEl('span', 'comp-dot');
          dot.style.background = lg[0];
          item.appendChild(dot);
          item.appendChild(document.createTextNode(lg[1]));
          legend.appendChild(item);
        });
        parent.appendChild(legend);
      }

      function openProjectDetail(projectId) {
        selectedProjectId = projectId;
        detailOpen.set(projectId, true);
        showView('projects');
        var host = document.getElementById('projects-list');
        var item = host && host.querySelector('.agent-rail-item[data-project-id="' + projectId + '"]');
        if (!item) {
          queryText = '';
          agentFilterBy = '';
          var searchEl = document.getElementById('search-input');
          if (searchEl) searchEl.value = '';
          var agentSel = document.getElementById('agent-project-filter');
          if (agentSel) agentSel.value = '';
          if (filterBy !== 'all') {
            var allTab = document.querySelector('[data-filter="all"]');
            if (allTab) allTab.click();
            else renderProjects();
          } else {
            renderProjects();
          }
        } else {
          renderProjects();
        }
        var stage = document.getElementById('project-stage');
        var detail = stage && stage.querySelector('details.card-detail');
        if (detail) {
          detail.open = true;
          var summaryEl = detail.querySelector('summary');
          if (summaryEl) summaryEl.focus();
        }
      }

      function closeUnifiedProposalDrawer() {
        var host = document.getElementById('unified-proposal-drawer');
        if (!host) return;
        host.hidden = true;
        host.replaceChildren();
        activeProposalDrawer = null;
      }

      async function openUnifiedProposalDrawer(opts) {
        var host = document.getElementById('unified-proposal-drawer');
        if (!host) return;
        var isRollback = Boolean(opts && opts.rollback);
        var kind = (opts && opts.kind) || 'import';
        var asset = (opts && opts.asset) || null;
        var driftStrategy = (opts && opts.driftStrategy) || 'keep-managed';
        activeProposalDrawer = { kind: kind, asset: asset, driftStrategy: driftStrategy, rollback: isRollback };

        host.hidden = false;
        host.replaceChildren();
        var panel = createEl('section', 'ev-drawer-panel');
        var head = createEl('div', 'ev-card-head');
        var titleMap = {
          import: '导入并纳管提案',
          'promote-manual': '转为手工技能 (Promote to Manual)',
          'evolution-upgrade': '查看 / 同步受管资产',
          'drift-resolve': '解决外部改动漂移'
        };
        var drawerHeading = isRollback ? '回滚受管变更' : (titleMap[kind] || '变更提案');
        head.appendChild(createEl('h3', 'ev-card-title', drawerHeading + (asset && (asset.title || asset.name) ? ' · ' + (asset.title || asset.name) : '')));
        var closeBtn = createEl('button', 'btn', '关闭');
        closeBtn.type = 'button';
        closeBtn.id = 'btn-close-proposal-drawer';
        closeBtn.addEventListener('click', closeUnifiedProposalDrawer);
        head.appendChild(closeBtn);
        panel.appendChild(head);

        var promiseBox = createEl(
          'div',
          'ev-promise-box',
          isRollback
            ? '安全边界：仅回滚 Bot Studio 资料库本次事务，不改动原工程与外部 BOT'
            : '安全边界：仅写入 Bot Studio 资料库，不改动原工程与外部 BOT'
        );
        panel.appendChild(promiseBox);

        var bodyHost = createEl('div', '');
        bodyHost.style.display = 'grid';
        bodyHost.style.gap = '10px';
        bodyHost.style.minWidth = '0';
        panel.appendChild(bodyHost);
        host.appendChild(panel);
        host.onclick = function (e) { if (e.target === host) closeUnifiedProposalDrawer(); };

        if (isRollback) {
          bodyHost.appendChild(createEl('p', 'digest-text', '正在检索可回滚的事务时间线…'));
          var assetKey = (asset && (asset.id || asset.slug || asset.name)) || '';
          var targetTxId = (asset && asset.txId) || '';
          var targetBotId = (asset && asset.botId) || '';
          var latestEvent = null;
          if (!staticSnapshot && apiBaseUrl && token) {
            try {
              var tResp = await fetch(apiBaseUrl + '/api/evolution/timeline?assetId=' + encodeURIComponent(assetKey) + '&limit=10&token=' + encodeURIComponent(token));
              var tJson = await tResp.json();
              var events = (tResp.ok && tJson && Array.isArray(tJson.events)) ? tJson.events : [];
              for (var ei = events.length - 1; ei >= 0; ei--) {
                var ev = events[ei];
                if (ev && ev.txId && ev.action !== 'rollback' && ev.type !== 'rollback') {
                  latestEvent = ev;
                  break;
                }
              }
              if (latestEvent) {
                if (!targetTxId) targetTxId = latestEvent.txId;
                if (!targetBotId && latestEvent.botId) targetBotId = latestEvent.botId;
              }
            } catch {}
          }
          bodyHost.replaceChildren();
          var rbInfo = createEl('div', 'ev-metric-detail');
          rbInfo.appendChild(createEl('strong', '', '待回滚事务信息'));
          rbInfo.appendChild(createEl('span', 'digest-text mono-code', 'txId: ' + (targetTxId || '将按资产自动匹配最近已提交事务')));
          if (targetBotId) rbInfo.appendChild(createEl('span', 'digest-text mono-code', 'botId: ' + targetBotId));
          if (latestEvent && latestEvent.timestamp) rbInfo.appendChild(createEl('span', 'digest-text', '提交时间：' + fmtDate(latestEvent.timestamp)));
          bodyHost.appendChild(rbInfo);

          var rbFeedback = createEl('div', '');
          rbFeedback.id = 'proposal-drawer-feedback';
          bodyHost.appendChild(rbFeedback);

          var rbBtn = createEl('button', 'btn primary', '确认回滚');
          rbBtn.type = 'button';
          rbBtn.id = 'btn-confirm-proposal-apply';
          rbBtn.addEventListener('click', async function () {
            rbFeedback.replaceChildren();
            if (staticSnapshot || !apiBaseUrl || !token) {
              rbFeedback.appendChild(createEl('div', 'ev-degraded-banner', '当前为离线只读快照，仅展示回滚核对信息；请从 Bot Studio 打开网页版后点击「确认回滚」。'));
              return;
            }
            rbBtn.disabled = true;
            rbBtn.textContent = '正在回滚…';
            try {
              var rr = await fetch(apiBaseUrl + '/api/control-plane/rollback?token=' + encodeURIComponent(token), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  txId: targetTxId || undefined,
                  assetId: assetKey || undefined,
                  botId: targetBotId || '',
                  evolution: true
                })
              });
              var rj = null;
              try { rj = await rr.json(); } catch {}
              if (!rr.ok || !rj || rj.ok === false) {
                rbFeedback.appendChild(createEl('div', 'ev-degraded-banner', (rj && rj.message) || '回滚未成功，请检查该事务是否已回滚或连接状态。'));
                return;
              }
              if (asset) {
                asset.txId = '';
                if (asset.evolutionMeta) {
                  asset.evolutionMeta.stage = 'draft';
                  asset.evolutionMeta.managedMode = 'auto';
                }
              }
              showBanner('ok', '已回滚 Bot Studio 资料库变更（' + (asset && (asset.title || asset.name) || assetKey) + '）。');
              closeUnifiedProposalDrawer();
              renderColdStartStrip();
              renderSessionEvolutionWorkbench();
              if (activeView === 'skills') renderSkillDirectory();
              if (activeView === 'bots') renderBotDirectory(buildSelectionEntries());
            } finally {
              rbBtn.disabled = false;
              rbBtn.textContent = '确认回滚';
            }
          });
          bodyHost.appendChild(rbBtn);
          return;
        }

        var loadProposal = async function (chosenStrategy) {
          driftStrategy = chosenStrategy || driftStrategy;
          bodyHost.replaceChildren();
          bodyHost.appendChild(createEl('p', 'digest-text', '正在生成校验摘要与提案预览…'));

          var proposal = null;
          var proposalBlockErr = '';
          if (!staticSnapshot && apiBaseUrl && token) {
            try {
              var resp = await fetch(apiBaseUrl + '/api/evolution/propose?token=' + encodeURIComponent(token), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  kind: kind,
                  assetId: (asset && (asset.id || asset.slug || asset.name)) || 'asset',
                  botId: (asset && asset.botId) || '',
                  driftStrategy: kind === 'drift-resolve' ? driftStrategy : undefined,
                  assetPayload: asset ? { slug: asset.slug || asset.name, kind: asset.kind, content: asset.content || '' } : undefined
                })
              });
              var json = null;
              try { json = await resp.json(); } catch {}
              if (resp.ok && json && json.ok !== false && json.proposal) {
                proposal = json.proposal;
              } else {
                proposalBlockErr = (json && json.message) || ('生成提案被安全门禁或服务端拒绝（HTTP ' + resp.status + '）');
                if (json && json.proposal) proposal = json.proposal;
              }
            } catch (err) {
              proposalBlockErr = '连接 Bot Studio 提案服务失败：' + ((err && err.message) || '网络异常');
            }
          } else {
            var assetKey = (asset && (asset.id || asset.slug || asset.name)) || 'asset';
            proposal = {
              schemaVersion: 'openbot.evolution-proposal/1',
              kind: kind,
              assetId: assetKey,
              botId: (asset && asset.botId) || '',
              driftStrategy: kind === 'drift-resolve' ? driftStrategy : null,
              planHash: quickClientHashHex(kind + ':' + assetKey + ':' + driftStrategy).padEnd(64, '0'),
              riskLevel: kind === 'drift-resolve' ? 'high' : 'medium',
              requiresApproval: true,
              blocked: false,
              gateSummary: '密钥扫描已通过 · 仅写入 Bot Studio 资料库',
              safetyPromise: '仅写入 Bot Studio 资料库，不改动原工程与外部 BOT',
              actions: [{ type: kind === 'drift-resolve' ? 'align-agent-copy' : 'upgrade-bot-pin', slug: assetKey, driftStrategy: driftStrategy }]
            };
          }

          bodyHost.replaceChildren();
          var isBlocked = Boolean(proposalBlockErr || !proposal || proposal.blocked || !proposal.planHash);
          var gateBar = createEl('div', 'ev-metric-detail');
          gateBar.appendChild(createEl('strong', '', '3 秒门禁校验：' + (isBlocked ? '已拦截（未签名）' : ((proposal && proposal.gateSummary) || '安全检查通过'))));
          gateBar.appendChild(createEl('span', 'digest-text mono-code', 'planHash: ' + String((proposal && proposal.planHash) || '—')));
          bodyHost.appendChild(gateBar);

          if (isBlocked) {
            var reasons = (proposal && Array.isArray(proposal.blockReasons) && proposal.blockReasons.length)
              ? proposal.blockReasons.join('、')
              : '';
            bodyHost.appendChild(createEl('div', 'ev-degraded-banner', (proposalBlockErr || '提案未通过安全检查，已阻止写入') + (reasons ? '：' + reasons : '')));
          }

          if (kind === 'drift-resolve') {
            var driftBox = createEl('div', 'ev-metric-detail');
            driftBox.appendChild(createEl('strong', '', '选择漂移处理策略：'));
            var stratRow = createEl('div', 'toolbar-group');
            [
              ['keep-managed', '保留纳管版'],
              ['take-external', '采纳外部改动'],
              ['fork-draft', '另存为新草案']
            ].forEach(function (pair) {
              var sb = createEl('button', 'btn tab' + (driftStrategy === pair[0] ? ' active' : ''), pair[1]);
              sb.type = 'button';
              sb.dataset.driftStrategy = pair[0];
              sb.setAttribute('aria-pressed', String(driftStrategy === pair[0]));
              sb.addEventListener('click', function () { void loadProposal(pair[0]); });
              stratRow.appendChild(sb);
            });
            driftBox.appendChild(stratRow);
            bodyHost.appendChild(driftBox);
          }

          if (asset && asset.content) {
            bodyHost.appendChild(createEl('pre', 'synth-preview', asset.content));
          } else if (asset && asset.diffSummary && Array.isArray(asset.diffSummary.previewLines)) {
            bodyHost.appendChild(createEl('pre', 'diff-preview', asset.diffSummary.previewLines.join('\\n')));
          }

          var drawerFeedback = createEl('div', '');
          drawerFeedback.id = 'proposal-drawer-feedback';
          bodyHost.appendChild(drawerFeedback);

          var confirmBtn = createEl('button', 'btn primary', isBlocked ? '已拦截：无法写入' : '确认写入');
          confirmBtn.type = 'button';
          confirmBtn.id = 'btn-confirm-proposal-apply';
          if (isBlocked) confirmBtn.disabled = true;
          confirmBtn.addEventListener('click', async function () {
            drawerFeedback.replaceChildren();
            if (staticSnapshot || !apiBaseUrl || !token) {
              var offNote = createEl('div', 'ev-degraded-banner', '当前为离线只读快照，仅展示提案与校验摘要；请从 Bot Studio 打开网页版后点击「确认写入」，或使用顶部「导出所选 Meta Profile」迁移。');
              drawerFeedback.appendChild(offNote);
              return;
            }
            if (isBlocked) return;
            confirmBtn.disabled = true;
            confirmBtn.textContent = '正在提交…';
            try {
              var r = await fetch(apiBaseUrl + '/api/control-plane/apply?token=' + encodeURIComponent(token), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ proposal: proposal, planHash: proposal.planHash })
              });
              var j = null;
              try { j = await r.json(); } catch {}
              if (!r.ok || !j || j.ok === false) {
                var warnBox = createEl('div', 'ev-degraded-banner', (j && j.message) || '当前未接入宿主写入事务，已保留只读提案预览。');
                drawerFeedback.appendChild(warnBox);
                return;
              }
              if (asset) {
                var committedTx = (j.receipt && j.receipt.txId) || (j.timelineEvent && j.timelineEvent.txId) || '';
                if (committedTx) asset.txId = committedTx;
                if (asset.evolutionMeta) {
                  if (kind === 'drift-resolve' && driftStrategy === 'fork-draft') {
                    asset.evolutionMeta.stage = 'draft';
                  } else {
                    asset.evolutionMeta.stage = 'managed';
                    if (kind === 'promote-manual') asset.evolutionMeta.managedMode = 'manual';
                  }
                }
                asset.driftState = 'clean';
              }
              coldStartDegradedBanner = null;
              showBanner('ok', '已确认写入 Bot Studio 资料库（' + (asset && (asset.title || asset.name) || proposal.assetId) + '）。');
              closeUnifiedProposalDrawer();
              renderColdStartStrip();
              renderSessionEvolutionWorkbench();
              if (activeView === 'skills') renderSkillDirectory();
              if (activeView === 'bots') renderBotDirectory(buildSelectionEntries());
            } finally {
              if (!isBlocked) {
                confirmBtn.disabled = false;
                confirmBtn.textContent = '确认写入';
              }
            }
          });
          bodyHost.appendChild(confirmBtn);
        };
        await loadProposal(driftStrategy);
      }

      function renderEvolutionAssetCard(asset) {
        var info = assetStageMeta(asset);
        var meta = (asset && asset.evolutionMeta) || {};
        var funnel = meta.funnel || {};
        var evRefs = Array.isArray(meta.evidenceRefs) ? meta.evidenceRefs : [];
        var cardId = String((asset && (asset.id || asset.slug || asset.name)) || 'asset');

        var card = createEl('article', 'ev-card');
        card.dataset.evAssetId = cardId;
        card.dataset.evStage = info.stage;

        // 1. Top: 1-line title + single 3+1 status capsule + 1-line description (no badge stacking!)
        var head = createEl('div', 'ev-card-head');
        head.appendChild(createEl('h4', 'ev-card-title', (asset && (asset.title || asset.name || asset.slug)) || '能力资产'));
        head.appendChild(createEl('span', 'ev-pill ' + info.pillCls, info.pillText));
        card.appendChild(head);
        card.appendChild(createEl('p', 'digest-text', (asset && asset.description) || ('基于真实会话轨迹生成的 ' + ((asset && asset.kind) || 'skill') + ' 资产')));

        // 2. Middle: 32px collapsible 3-second metric bar
        var rawSessions = Number.isFinite(funnel.rawSessions) ? funnel.rawSessions : 0;
        var evCount = evRefs.length || (Array.isArray(asset && asset.evidence) ? asset.evidence.length : 0);
        var h = meta.holdout;
        var hCov = holdoutCoverageRatio(h);
        var holdoutSummary = h && h.status !== 'insufficient_holdout' && Number.isFinite(hCov)
          ? (Math.round(hCov * 100) + '% / ' + Math.round((h.fpr || 0) * 100) + '% / ' + (h.lift || 1) + 'x')
          : '待体检';
        var barOpen = evolutionMetricOpen.has(cardId);
        var metricBar = createEl('button', 'ev-metric-bar');
        metricBar.type = 'button';
        metricBar.setAttribute('aria-expanded', String(barOpen));
        metricBar.appendChild(createEl('span', '', '▸ 漏斗 ' + rawSessions + ' 会话 → ' + evCount + ' 证据 · Holdout ' + holdoutSummary));
        metricBar.appendChild(createEl('span', '', barOpen ? '[收起]' : '[展开]'));

        var detailBox = createEl('div', 'ev-metric-detail');
        detailBox.hidden = !barOpen;
        detailBox.appendChild(createEl('div', '', '折叠漏斗：' + rawSessions + ' 原始会话 → ' + (funnel.l1Patterns || 0) + ' L1 模式 → ' + (funnel.l2Rules || 1) + ' L2 规则'));
        if (evRefs.length) {
          var ptrRow = createEl('div', 'chips');
          evRefs.slice(0, 5).forEach(function (ref) {
            ptrRow.appendChild(createEl('span', 'chip mono-code', (ref.agentId || 'agent') + ':' + (ref.sessionId || 's') + '@' + (ref.turnRange || '1') + '#' + String(ref.snippetHash || '').slice(0, 6)));
          });
          detailBox.appendChild(ptrRow);
        }
        if (h) {
          var hPct = Number.isFinite(hCov) ? Math.round(hCov * 100) : 0;
          var hLine = 'Holdout：覆盖 ' + hPct + '% · 误伤 FPR ' + Math.round((h.fpr || 0) * 100) + '% · Lift ' + (h.lift || 1) + 'x' + (Number.isFinite(h.tokenTax) ? ' · Token税 ' + h.tokenTax : '');
          detailBox.appendChild(createEl('div', '', hLine));
        }
        if (meta.tier !== 'T1' && info.stage !== 'managed') {
          var upgSemBtn = createEl('button', 'btn', '升级语义版');
          upgSemBtn.type = 'button';
          upgSemBtn.style.justifySelf = 'start';
          upgSemBtn.addEventListener('click', function () {
            void runEvolutionDistill({ mode: 't1', targetAssetId: cardId, assetKind: asset.kind });
          });
          detailBox.appendChild(upgSemBtn);
        }
        metricBar.addEventListener('click', function () {
          var next = !detailBox.hidden;
          detailBox.hidden = next;
          if (next) evolutionMetricOpen.delete(cardId);
          else evolutionMetricOpen.add(cardId);
          metricBar.setAttribute('aria-expanded', String(!next));
          metricBar.lastChild.textContent = !next ? '[收起]' : '[展开]';
        });
        card.appendChild(metricBar);
        card.appendChild(detailBox);

        // 3. Bottom: strict grid-template-columns: 1fr auto (1 primary CTA + 1 overflow menu)
        var actionRow = createEl('div', 'ev-card-actions');
        var primaryBtn = createEl('button', 'btn primary', info.primaryText);
        primaryBtn.type = 'button';
        primaryBtn.addEventListener('click', function () {
          if (info.stage === 'draft') {
            void runEvolutionDistill({ mode: 't1', targetAssetId: cardId, assetKind: asset.kind });
          } else if (info.stage === 'verified') {
            void openUnifiedProposalDrawer({ kind: 'import', asset: asset });
          } else if (info.stage === 'managed') {
            void openUnifiedProposalDrawer({ kind: 'evolution-upgrade', asset: asset });
          } else {
            void openUnifiedProposalDrawer({ kind: 'drift-resolve', asset: asset });
          }
        });
        actionRow.appendChild(primaryBtn);

        var ovWrap = createEl('div', 'ev-overflow-wrap');
        var moreBtn = createEl('button', 'btn', '•••');
        moreBtn.type = 'button';
        moreBtn.setAttribute('aria-label', '更多操作');
        moreBtn.setAttribute('aria-expanded', 'false');
        var menu = createEl('div', 'ev-menu-popover');
        menu.hidden = true;
        [
          ['转为手工技能 (Promote to Manual)', function () { void openUnifiedProposalDrawer({ kind: 'promote-manual', asset: asset }); }],
          ['对比 Diff', function () { void openUnifiedProposalDrawer({ kind: 'drift-resolve', asset: asset }); }],
          ['回滚', function () { void openUnifiedProposalDrawer({ kind: 'evolution-upgrade', asset: asset, rollback: true }); }]
        ].forEach(function (item) {
          var mb = createEl('button', 'btn', item[0]);
          mb.type = 'button';
          mb.addEventListener('click', function () {
            menu.hidden = true;
            moreBtn.setAttribute('aria-expanded', 'false');
            item[1]();
          });
          menu.appendChild(mb);
        });
        moreBtn.addEventListener('click', function () {
          var nextHidden = !menu.hidden;
          menu.hidden = nextHidden;
          moreBtn.setAttribute('aria-expanded', String(!nextHidden));
        });
        ovWrap.appendChild(moreBtn);
        ovWrap.appendChild(menu);
        actionRow.appendChild(ovWrap);
        card.appendChild(actionRow);
        return card;
      }

      function renderColdStartStrip() {
        var host = document.getElementById('cold-start-strip');
        if (!host) return;
        syncEvolutionAssetsFromPayload();
        var shouldShow = !coldStartCollapsed && !hasAnyManagedAsset();
        if (!shouldShow) {
          host.hidden = true;
          host.replaceChildren();
          return;
        }
        host.hidden = false;
        host.replaceChildren();
        var starter = computeStarterScope();
        var head = createEl('div', 'ev-card-head');
        var left = createEl('div', '');
        left.style.display = 'grid';
        left.style.gap = '4px';
        left.appendChild(createEl('strong', '', '已扫描本机资产（只读扫描，未修改任何原文件）'));
        left.appendChild(createEl('span', 'digest-text', '默认预选活跃 Top ' + starter.agentIds.length + ' Agent · Top ' + starter.projectIds.length + ' 工程，一键即可生成可验证的基础版 Skill 与 BOT。'));
        head.appendChild(left);
        var foldBtn = createEl('button', 'btn', '收起');
        foldBtn.type = 'button';
        foldBtn.addEventListener('click', function () {
          coldStartCollapsed = true;
          renderColdStartStrip();
        });
        head.appendChild(foldBtn);
        host.appendChild(head);

        var actRow = createEl('div', 'toolbar-group');
        var goBtn = createEl('button', 'btn primary', '90 秒生成首个 Skill & BOT');
        goBtn.type = 'button';
        goBtn.id = 'btn-cold-start-generate';
        goBtn.addEventListener('click', async function () {
          goBtn.disabled = true;
          try {
            await runEvolutionDistill({ mode: 't0', scope: starter });
            showView('sessions');
          } finally {
            goBtn.disabled = false;
          }
        });
        actRow.appendChild(goBtn);

        var scopeBtn = createEl('button', 'btn', '修改选中范围');
        scopeBtn.type = 'button';
        scopeBtn.id = 'btn-cold-start-edit-scope';
        scopeBtn.addEventListener('click', function () {
          var pSet = new Set(starter.projectIds);
          (payload.projects || []).forEach(function (p) {
            var d = draftMap.get(p.id);
            if (d && d.rootPaths.size > 0 && pSet.has(p.id)) d.checked = true;
          });
          showView('projects');
          renderProjects();
        });
        actRow.appendChild(scopeBtn);
        host.appendChild(actRow);

        if (coldStartDegradedBanner) {
          var degBox = createEl('div', 'ev-degraded-banner');
          degBox.appendChild(createEl('div', '', coldStartDegradedBanner.message));
          var degBtns = createEl('div', 'toolbar-group');
          var impBaseBtn = createEl('button', 'btn primary', '先导入基础版立即使用');
          impBaseBtn.type = 'button';
          impBaseBtn.addEventListener('click', function () {
            var firstAsset = evolutionAssets[0];
            if (firstAsset) void openUnifiedProposalDrawer({ kind: 'import', asset: firstAsset });
          });
          degBtns.appendChild(impBaseBtn);
          var cfgKeyBtn = createEl('button', 'btn', '配置模型 Key 开启深度精炼');
          cfgKeyBtn.type = 'button';
          cfgKeyBtn.addEventListener('click', function () {
            showBanner('info', '请在 Bot Studio「设置 -> 模型与 API 配置」中配置模型 Key，即可原地一键升级为 T1 语义版。');
          });
          degBtns.appendChild(cfgKeyBtn);
          degBox.appendChild(degBtns);
          host.appendChild(degBox);
        }
      }

      function renderScopeStickyBar() {
        var bar = document.getElementById('scope-sticky-bar');
        if (!bar) return;
        if (activeView !== 'projects' && activeView !== 'agents') {
          bar.hidden = true;
          bar.replaceChildren();
          return;
        }
        var projCount = buildSelectionEntries().length;
        var agentCount = getSelectedAgentRuntimes().length;
        if (projCount === 0 && agentCount === 0) {
          bar.hidden = true;
          bar.replaceChildren();
          return;
        }
        bar.hidden = false;
        bar.replaceChildren();
        bar.appendChild(createEl('span', 'digest-text', '已选 ' + projCount + ' 工程 · ' + agentCount + ' Agent'));
        var distillBtn = createEl('button', 'btn primary', '提炼草案');
        distillBtn.type = 'button';
        distillBtn.id = 'btn-sticky-distill';
        distillBtn.addEventListener('click', async function () {
          var projIds = buildSelectionEntries().map(function (e) { return e.projectId; });
          var agentIds = getSelectedAgentRuntimes();
          await runEvolutionDistill({ mode: 't0', scope: { projectIds: projIds, agentIds: agentIds, sessionIds: [] } });
          showView('sessions');
        });
        bar.appendChild(distillBtn);
      }

      function renderSessionEvolutionWorkbench() {
        var host = document.getElementById('session-evolution-workbench');
        if (!host) return;
        syncEvolutionAssetsFromPayload();
        host.replaceChildren();
        var head = createEl('div', 'agent-stage-head');
        head.appendChild(createEl('h3', 'agent-matrix-title', '会话上下文精炼与体检工作台（' + evolutionAssets.length + '）'));
        var newDraftBtn = createEl('button', 'btn', '提炼最新草案');
        newDraftBtn.type = 'button';
        newDraftBtn.addEventListener('click', function () { void runEvolutionDistill({ mode: 't0' }); });
        head.appendChild(newDraftBtn);
        host.appendChild(head);
        if (!evolutionAssets.length) {
          host.appendChild(createEl('p', 'digest-text', '暂未检测到可用于提炼的会话或工程上下文。'));
          return;
        }
        var grid = createEl('div', 'agent-cap-matrix');
        evolutionAssets.forEach(function (asset) {
          grid.appendChild(renderEvolutionAssetCard(asset));
        });
        host.appendChild(grid);
      }

      function showView(view) {
        activeView = view;
        ['projects', 'agents', 'skills', 'sessions', 'bots'].forEach(function (id) {
          var current = view === id;
          var button = document.getElementById('btn-view-' + id);
          if (button) {
            button.classList.toggle('active', current);
            button.setAttribute('aria-pressed', String(current));
          }
          var panel = document.getElementById('view-' + id);
          if (panel) panel.hidden = !current;
        });
        if (view === 'agents') renderAgentDirectory(buildSelectionEntries());
        if (view === 'skills') renderSkillDirectory();
        if (view === 'sessions') renderSessionDirectory();
        if (view === 'bots') renderBotDirectory(buildSelectionEntries());
        renderScopeStickyBar();
      }

      function agentLogoSrc(runtime, label) {
        var assets = BOOT.logos || {};
        var norm = normalizeAgentRuntime(runtime || label);
        if (runtime && Object.hasOwn(assets, runtime)) return assets[runtime];
        if (norm && Object.hasOwn(assets, norm)) return assets[norm];
        return '';
      }

      function createAgentGraphic(runtime, label, sizeClass) {
        var logo = agentLogoSrc(runtime, label);
        if (logo) {
          var img = createEl('img', sizeClass === 'stage' ? 'agent-stage-logo' : 'agent-rail-logo');
          img.src = logo;
          img.alt = '';
          return img;
        }
        var mono = createEl('span', sizeClass === 'stage' ? 'agent-stage-mono' : 'agent-rail-mono', (Array.from(label || 'A')[0] || 'A').toUpperCase());
        mono.setAttribute('aria-hidden', 'true');
        return mono;
      }

      function botLogoSrc(bot) {
        var assets = BOOT.botLogos || {};
        var saved = bot && bot.ref && (payload.bots || []).find(function (candidate) { return candidate.ref && candidate.ref.id === bot.ref.id; });
        var key = (bot && bot.avatar) || (saved && saved.avatar) || (bot && BOOT.starterAvatars && BOOT.starterAvatars[bot.id]) || '';
        return (key && Object.hasOwn(assets, key)) ? assets[key] : (assets.default || '');
      }

      function createBotGraphic(bot, sizeClass) {
        var logo = botLogoSrc(bot);
        if (logo) {
          var img = createEl('img', sizeClass === 'stage' ? 'agent-stage-logo' : 'agent-rail-logo');
          img.src = logo;
          img.alt = '';
          return img;
        }
        var mono = createEl('span', sizeClass === 'stage' ? 'agent-stage-mono' : 'agent-rail-mono', (Array.from((bot && bot.name) || 'B')[0] || 'B').toUpperCase());
        mono.setAttribute('aria-hidden', 'true');
        return mono;
      }

      function openAgentCard(runtime) {
        var norm = normalizeAgentRuntime(runtime);
        if (!norm) return;
        selectedAgentKey = norm;
        agentCapTab = 'all';
        agentCapQuery = '';
        showView('agents');
        var host = document.getElementById('agent-directory');
        if (!host) return;
        var item = host.querySelector('.agent-rail-item[data-agent-key="' + norm + '"]');
        if (!item) {
          var af = document.getElementById('agent-filter');
          if (af) af.value = 'all';
          renderAgentDirectory(buildSelectionEntries());
          item = host.querySelector('.agent-rail-item[data-agent-key="' + norm + '"]');
        }
        if (item) item.focus();
      }

      function agentDirectoryRows() {
        var rows = new Map();
        var ensureRow = function (rawRuntime, fallbackLabel) {
          var runtime = normalizeAgentRuntime(rawRuntime || fallbackLabel);
          if (!runtime) return null;
          var label = canonicalAgentLabel(runtime, fallbackLabel);
          var existing = rows.get(runtime);
          if (!existing) {
            existing = {
              key: runtime,
              runtime: runtime,
              label: label,
              status: null,
              coverageTokens: null,
              coverageTokenStatus: 'unavailable',
              coverageUserInputs: null,
              coverageUserStatus: 'unavailable',
              coverageSessions: null,
              coverageMainSessions: null,
              coverageImported: null,
              sessionProjects: new Map(),
              markerProjects: new Map(),
              accounts: new Map(),
              sourceEvidence: [],
              isSharedPool: false,
              skills: [],
              workflows: [],
              rules: [],
              subagents: [],
              mcpServers: [],
              plugins: [],
              capabilityCounts: null
            };
            rows.set(runtime, existing);
          }
          return existing;
        };

        var capAgents = (payload.agentCapabilities && Array.isArray(payload.agentCapabilities.agents))
          ? payload.agentCapabilities.agents : [];
        capAgents.forEach(function (ca) {
          if (!ca) return;
          var row = ensureRow(ca.runtime || ca.name, ca.name);
          if (!row) return;
          if (ca.isSharedPool) row.isSharedPool = true;
          row.skills = Array.isArray(ca.skills) ? ca.skills : [];
          row.workflows = Array.isArray(ca.workflows) ? ca.workflows : [];
          row.rules = Array.isArray(ca.rules) ? ca.rules : [];
          row.subagents = Array.isArray(ca.subagents) ? ca.subagents : [];
          row.mcpServers = Array.isArray(ca.mcpServers) ? ca.mcpServers : [];
          row.plugins = Array.isArray(ca.plugins) ? ca.plugins : [];
          row.capabilityCounts = ca.counts || {
            skills: row.skills.length,
            workflows: row.workflows.length,
            rules: row.rules.length,
            subagents: row.subagents.length,
            mcpServers: row.mcpServers.length,
            plugins: row.plugins.length
          };
          (ca.accounts || []).forEach(function (accName) {
            if (accName && !row.accounts.has(accName)) row.accounts.set(accName, 0);
          });
        });

        (payload.agentCoverage || []).forEach(function (cov) {
          if (!cov) return;
          var row = ensureRow(cov.runtime || cov.name, cov.name);
          if (!row) return;
          if (cov.status) row.status = cov.status;
          if (knownCount(cov.sessions)) row.coverageSessions = (row.coverageSessions || 0) + cov.sessions;
          if (knownCount(cov.mainSessions)) row.coverageMainSessions = (row.coverageMainSessions || 0) + cov.mainSessions;
          if (knownCount(cov.imported)) row.coverageImported = (row.coverageImported || 0) + cov.imported;
          if (knownCount(cov.tokens) && cov.tokenStatus && cov.tokenStatus !== 'unavailable') {
            row.coverageTokens = (row.coverageTokens || 0) + cov.tokens;
            row.coverageTokenStatus = (row.coverageTokenStatus === 'unavailable' || cov.tokenStatus === 'measured')
              ? cov.tokenStatus
              : row.coverageTokenStatus;
          }
          if (knownCount(cov.userInputs) && cov.userStatus && cov.userStatus !== 'unavailable') {
            row.coverageUserInputs = (row.coverageUserInputs || 0) + cov.userInputs;
            row.coverageUserStatus = cov.userStatus;
          }
          (cov.accounts || []).forEach(function (acc) {
            if (!acc || !acc.label) return;
            row.accounts.set(acc.label, (row.accounts.get(acc.label) || 0) + (knownCount(acc.sessions) ? acc.sessions : 0));
          });
        });

        (payload.agentSources || []).forEach(function (src) {
          if (!src) return;
          var row = ensureRow(src.runtime || src.id || src.name, src.name);
          if (!row) return;
          var ev = src.evidence || src.label || '';
          if (ev && row.sourceEvidence.indexOf(ev) < 0) row.sourceEvidence.push(ev);
          if (src.accountLabel) {
            row.accounts.set(src.accountLabel, row.accounts.get(src.accountLabel) || 0);
          }
        });

        (payload.projects || []).forEach(function (proj) {
          if (!proj || !proj.id) return;
          var m = proj.metrics || {};
          var activeList = Array.isArray(m.activeAgents) ? m.activeAgents : [];
          var singleAgentProject = activeList.length === 1;
          var projectLastActive = Number(m.lastActiveAt) || 0;

          activeList.forEach(function (agent) {
            if (!agent) return;
            var row = ensureRow(agent.runtime || agent.label, agent.label);
            if (!row) return;
            var sessions = knownCount(agent.sessions ?? agent.sessionCount) ? Number(agent.sessions ?? agent.sessionCount) : null;
            var mainSessions = knownCount(agent.mainSessions) ? Number(agent.mainSessions) : null;
            var imported = knownCount(agent.imported) ? Number(agent.imported) : null;
            var tokens = knownCount(agent.tokens) && agent.tokenStatus && agent.tokenStatus !== 'unavailable'
              ? Number(agent.tokens)
              : (singleAgentProject && knownCount(m.tokenTotal) && m.tokenStatus && m.tokenStatus !== 'unavailable' ? Number(m.tokenTotal) : null);
            var tokenStatus = agent.tokenStatus && agent.tokenStatus !== 'unavailable'
              ? agent.tokenStatus
              : (singleAgentProject && m.tokenStatus && m.tokenStatus !== 'unavailable' ? m.tokenStatus : 'unavailable');
            var userInputs = knownCount(agent.userInputs) && agent.userStatus && agent.userStatus !== 'unavailable'
              ? Number(agent.userInputs)
              : (singleAgentProject && knownCount(m.humanInterventions) && m.humanInterventionsSource && m.humanInterventionsSource !== 'unavailable' ? Number(m.humanInterventions) : null);
            var userStatus = agent.userStatus && agent.userStatus !== 'unavailable'
              ? agent.userStatus
              : (singleAgentProject && m.humanInterventionsSource && m.humanInterventionsSource !== 'unavailable' ? m.humanInterventionsSource : 'unavailable');
            var prev = row.sessionProjects.get(proj.id);
            if (!prev) {
              row.sessionProjects.set(proj.id, {
                project: proj,
                sessions: sessions,
                mainSessions: mainSessions,
                imported: imported,
                tokens: tokens,
                tokenStatus: tokenStatus,
                userInputs: userInputs,
                userStatus: userStatus,
                lastActiveAt: projectLastActive
              });
            } else {
              if (sessions !== null) prev.sessions = (prev.sessions || 0) + sessions;
              if (mainSessions !== null) prev.mainSessions = (prev.mainSessions || 0) + mainSessions;
              if (imported !== null) prev.imported = (prev.imported || 0) + imported;
              if (tokens !== null) prev.tokens = (prev.tokens || 0) + tokens;
              if (userInputs !== null) prev.userInputs = (prev.userInputs || 0) + userInputs;
            }
            if (agent.accountLabel) {
              row.accounts.set(agent.accountLabel, (row.accounts.get(agent.accountLabel) || 0) + (sessions || 0));
            }
          });

          var records = Array.isArray(proj.reportDetails && proj.reportDetails.sourceRecords) ? proj.reportDetails.sourceRecords : [];
          records.forEach(function (rec) {
            if (!rec) return;
            var row = ensureRow(rec.runtime || rec.label, rec.label);
            if (!row) return;
            var sCount = knownCount(rec.sessionCount ?? rec.sessions) ? Number(rec.sessionCount ?? rec.sessions) : null;
            if (rec.accountLabel) {
              if (!row.accounts.has(rec.accountLabel) && sCount !== null) {
                row.accounts.set(rec.accountLabel, sCount);
              } else if (!row.accounts.has(rec.accountLabel)) {
                row.accounts.set(rec.accountLabel, 0);
              }
            }
            if (!row.sessionProjects.has(proj.id) && sCount !== null && sCount > 0) {
              row.sessionProjects.set(proj.id, {
                project: proj,
                sessions: sCount,
                mainSessions: null,
                imported: null,
                tokens: null,
                tokenStatus: 'unavailable',
                userInputs: null,
                userStatus: 'unavailable',
                lastActiveAt: projectLastActive
              });
            }
          });

          (m.markerAgents || []).forEach(function (marker) {
            var row = ensureRow(marker, marker);
            if (!row || row.sessionProjects.has(proj.id)) return;
            row.markerProjects.set(proj.id, { project: proj });
          });
        });

        var list = Array.from(rows.values()).map(function (row) {
          var projEntries = Array.from(row.sessionProjects.values());
          var projSessions = projEntries.reduce(function (sum, item) { return sum + (item.sessions || 0); }, 0);
          var hasProjSessions = projEntries.some(function (item) { return item.sessions !== null; });
          var projMain = projEntries.reduce(function (sum, item) { return sum + (item.mainSessions || 0); }, 0);
          var hasProjMain = projEntries.some(function (item) { return item.mainSessions !== null; });
          var projImported = projEntries.reduce(function (sum, item) { return sum + (item.imported || 0); }, 0);
          var hasProjImported = projEntries.some(function (item) { return item.imported !== null; });
          var tokenKnownEntries = projEntries.filter(function (item) { return item.tokens !== null && item.tokenStatus !== 'unavailable'; });
          var projTokens = tokenKnownEntries.reduce(function (sum, item) { return sum + item.tokens; }, 0);
          var userKnownEntries = projEntries.filter(function (item) { return item.userInputs !== null && item.userStatus !== 'unavailable'; });
          var projUsers = userKnownEntries.reduce(function (sum, item) { return sum + item.userInputs; }, 0);
          var lastActiveAt = projEntries.reduce(function (maxTs, item) { return Math.max(maxTs, item.lastActiveAt || 0); }, 0);

          row.sessionTotal = row.coverageSessions !== null ? row.coverageSessions : (hasProjSessions ? projSessions : null);
          row.mainTotal = row.coverageMainSessions !== null ? row.coverageMainSessions : (hasProjMain ? projMain : null);
          row.importedTotal = row.coverageImported !== null ? row.coverageImported : (hasProjImported ? projImported : null);
          if (row.coverageTokens !== null && row.coverageTokenStatus !== 'unavailable') {
            row.tokenTotal = row.coverageTokens;
            row.tokenStatus = row.coverageTokenStatus;
          } else if (tokenKnownEntries.length > 0) {
            row.tokenTotal = projTokens;
            row.tokenStatus = tokenKnownEntries.length < projEntries.length || tokenKnownEntries.some(function (e) { return e.tokenStatus === 'partial'; }) ? 'partial' : 'measured';
          } else {
            row.tokenTotal = null;
            row.tokenStatus = 'unavailable';
          }
          if (row.coverageUserInputs !== null && row.coverageUserStatus !== 'unavailable') {
            row.userInputs = row.coverageUserInputs;
            row.userStatus = row.coverageUserStatus;
          } else if (userKnownEntries.length > 0) {
            row.userInputs = projUsers;
            row.userStatus = userKnownEntries.some(function (e) { return e.userStatus === 'mixed' || e.userStatus === 'partial'; }) || userKnownEntries.length < projEntries.length
              ? 'mixed'
              : userKnownEntries[0].userStatus;
          } else {
            row.userInputs = null;
            row.userStatus = 'unavailable';
          }
          row.lastActiveAt = lastActiveAt;
          row.totalProjects = row.sessionProjects.size + row.markerProjects.size;
          row.skillCount = row.capabilityCounts ? (row.capabilityCounts.skills || 0) : (row.skills ? row.skills.length : 0);
          row.workflowCount = row.capabilityCounts ? (row.capabilityCounts.workflows || 0) : (row.workflows ? row.workflows.length : 0);
          row.toolCount = row.capabilityCounts ? ((row.capabilityCounts.mcpServers || 0) + (row.capabilityCounts.plugins || 0)) : 0;
          row.ruleCount = row.capabilityCounts ? ((row.capabilityCounts.rules || 0) + (row.capabilityCounts.subagents || 0)) : 0;
          return row;
        });

        list.sort(function (a, b) {
          if (a.isSharedPool !== b.isSharedPool) return a.isSharedPool ? 1 : -1;
          return ((b.sessionTotal || 0) - (a.sessionTotal || 0))
            || (b.skillCount - a.skillCount)
            || (b.totalProjects - a.totalProjects)
            || String(a.label).localeCompare(String(b.label));
        });
        return list;
      }

      function populateAgentProjectFilter() {
        var sel = document.getElementById('agent-project-filter');
        if (!sel) return;
        var prev = agentFilterBy || sel.value || '';
        var rows = agentDirectoryRows().filter(function (r) { return !r.isSharedPool; });
        sel.replaceChildren();
        sel.appendChild(createEl('option', '', '全部 Agent')).value = '';
        rows.forEach(function (row) {
          var opt = createEl('option', '', row.label + '（' + row.totalProjects + ' 个工程' + (row.sessionTotal ? ' · ' + row.sessionTotal + ' 会话' : '') + (row.skillCount ? ' · ' + row.skillCount + ' Skill' : '') + '）');
          opt.value = row.key;
          sel.appendChild(opt);
        });
        if (prev && rows.some(function (r) { return r.key === prev; })) {
          sel.value = prev;
          agentFilterBy = prev;
        } else {
          sel.value = '';
          agentFilterBy = '';
        }
      }

      function capabilityKindLabel(kind) {
        return ({
          skill: 'Skill',
          workflow: 'Workflow',
          automation: '自动化',
          command: '命令',
          prompt: '提示词',
          rule: '规则',
          subagent: '子代理',
          mcp: 'MCP',
          plugin: '插件'
        })[kind] || kind || '能力';
      }

      function renderAgentDirectory(entries) {
        var host = document.getElementById('agent-directory');
        if (!host) return;
        var filterEl = document.getElementById('agent-filter');
        var sortEl = document.getElementById('agent-sort');
        var summaryEl = document.getElementById('agent-directory-summary');
        var filter = filterEl ? filterEl.value : 'all';
        var agentSort = sortEl ? sortEl.value : 'sessions';
        var allRows = agentDirectoryRows();
        var nonShared = allRows.filter(function (r) { return !r.isSharedPool; });
        var withSessionsCount = nonShared.filter(function (r) { return r.sessionProjects.size > 0 || (r.sessionTotal && r.sessionTotal > 0); }).length;
        var markerOrSourceCount = nonShared.length - withSessionsCount;
        var linkedProjectIds = new Set();
        allRows.forEach(function (r) {
          r.sessionProjects.forEach(function (_v, pid) { linkedProjectIds.add(pid); });
          r.markerProjects.forEach(function (_v, pid) { linkedProjectIds.add(pid); });
        });
        var totalAgentSessions = allRows.reduce(function (sum, r) { return sum + (r.sessionTotal || 0); }, 0);
        if (summaryEl) {
          var summaryParts = [
            withSessionsCount + ' 个有会话记录的 Agent',
            markerOrSourceCount + ' 个仅工程标记或已发现来源',
            '共关联 ' + linkedProjectIds.size + ' 个工程'
          ];
          if (totalAgentSessions > 0) summaryParts.push('累计 ' + totalAgentSessions + ' 条会话归属');
          var capSummary = payload.agentCapabilities && payload.agentCapabilities.summary;
          if (capSummary) {
            summaryParts.push(capSummary.uniqueSkillCount + ' 个去重 Skill（' + capSummary.sharedSkillCount + ' 共享）');
            summaryParts.push(capSummary.workflowCount + ' 个 Workflow/自动化');
          }
          summaryEl.textContent = summaryParts.join(' · ');
        }

        var visible = allRows.filter(function (row) {
          if (filter === 'sessions') return row.sessionProjects.size > 0 || (row.sessionTotal !== null && row.sessionTotal > 0);
          if (filter === 'capabilities') return (row.skillCount + row.workflowCount + row.toolCount + row.ruleCount) > 0;
          if (filter === 'markers') return !row.isSharedPool && row.sessionProjects.size === 0 && !(row.sessionTotal && row.sessionTotal > 0);
          return true;
        });

        visible.sort(function (a, b) {
          if (a.isSharedPool !== b.isSharedPool) return a.isSharedPool ? 1 : -1;
          if (agentSort === 'skills') return (b.skillCount - a.skillCount) || (b.workflowCount - a.workflowCount) || ((b.sessionTotal || 0) - (a.sessionTotal || 0));
          if (agentSort === 'workflows') return (b.workflowCount - a.workflowCount) || (b.skillCount - a.skillCount) || ((b.sessionTotal || 0) - (a.sessionTotal || 0));
          if (agentSort === 'projects') return (b.totalProjects - a.totalProjects) || ((b.sessionTotal || 0) - (a.sessionTotal || 0));
          if (agentSort === 'tokens') return ((b.tokenTotal || 0) - (a.tokenTotal || 0)) || ((b.sessionTotal || 0) - (a.sessionTotal || 0));
          if (agentSort === 'recent') return ((b.lastActiveAt || 0) - (a.lastActiveAt || 0)) || ((b.sessionTotal || 0) - (a.sessionTotal || 0));
          return ((b.sessionTotal || 0) - (a.sessionTotal || 0)) || (b.skillCount - a.skillCount) || (b.totalProjects - a.totalProjects) || String(a.label).localeCompare(String(b.label));
        });

        host.replaceChildren();
        if (!visible.length) {
          host.appendChild(createEl('p', 'digest-text', '当前没有符合筛选条件的 Agent。'));
          return;
        }

        if (!selectedAgentKey || !visible.some(function (r) { return r.key === selectedAgentKey; })) {
          selectedAgentKey = visible[0].key;
        }

        var plannedByProject = new Map((entries || []).map(function (entry) { return [entry.projectId, entry]; }));
        var statusMap = {
          verified: '已完整采集',
          partial: '部分覆盖',
          error: '扫描受限或失败',
          unavailable: '未检测到会话索引'
        };

        var workbench = createEl('div', 'agent-workbench');
        var rail = createEl('aside', 'agent-rail');
        rail.setAttribute('aria-label', '本机 Agent 列表');
        rail.appendChild(createEl('div', 'agent-rail-title', '本机 Agent（' + visible.filter(function (r) { return !r.isSharedPool; }).length + '）'));
        var railList = createEl('div', 'agent-rail-list');
        var stage = createEl('section', 'agent-stage');
        stage.id = 'agent-stage';
        stage.setAttribute('aria-live', 'polite');

        function renderStageFor(row) {
          stage.replaceChildren();
          if (!row) return;

          // 1. Header + 4 KPI tiles
          var headerCard = createEl('div', 'agent-stage-card');
          var headRow = createEl('div', 'agent-stage-head');
          var titleWrap = createEl('div', 'agent-stage-title');
          titleWrap.appendChild(createAgentGraphic(row.runtime, row.label, 'stage'));
          titleWrap.appendChild(createEl('h2', '', row.label));
          if (row.isSharedPool) {
            titleWrap.appendChild(createEl('span', 'pill accent', '跨 Agent 共享池'));
          } else if (row.status && statusMap[row.status]) {
            titleWrap.appendChild(createEl('span', 'pill ' + (row.status === 'verified' ? 'high' : row.status === 'partial' ? 'medium' : ''), statusMap[row.status]));
          } else if (row.skillCount > 0 || row.workflowCount > 0 || row.toolCount > 0) {
            titleWrap.appendChild(createEl('span', 'pill high', '已配置能力'));
          }
          headRow.appendChild(titleWrap);

          var actions = createEl('div', 'toolbar-group');
          if (!row.isSharedPool && row.totalProjects > 0) {
            var filterProjBtn = createEl('button', 'btn', '在工程视角筛选此 Agent');
            filterProjBtn.type = 'button';
            filterProjBtn.dataset.filterAgent = row.key;
            filterProjBtn.addEventListener('click', function () {
              agentFilterBy = row.key;
              var sel = document.getElementById('agent-project-filter');
              if (sel) sel.value = row.key;
              showView('projects');
              renderProjects();
              if (sel) sel.focus();
            });
            actions.appendChild(filterProjBtn);
          }
          if (!row.isSharedPool && (row.skillCount > 0 || row.workflowCount > 0 || row.toolCount > 0)) {
            var viewCapsBtn = createEl('button', 'btn', '前往 Skill 与 Workflow 目录');
            viewCapsBtn.type = 'button';
            viewCapsBtn.addEventListener('click', function () {
              openSkillOverviewForAgent(row.key);
            });
            actions.appendChild(viewCapsBtn);
          }
          if (!staticSnapshot && !row.isSharedPool) {
            var selectable = Array.from(row.sessionProjects.values()).concat(Array.from(row.markerProjects.values()))
              .map(function (item) { return item.project; })
              .filter(function (proj) {
                var d = proj && draftMap.get(proj.id);
                return d && proj.status !== 'existing' && d.rootPaths.size > 0;
              });
            if (selectable.length) {
              var selectAgentProjs = createEl('button', 'btn', '勾选该 Agent 的 ' + selectable.length + ' 个未导入工程');
              selectAgentProjs.type = 'button';
              selectAgentProjs.disabled = importing || selectable.every(function (p) { return plannedByProject.has(p.id); });
              selectAgentProjs.addEventListener('click', function () {
                selectable.forEach(function (p) {
                  var d = draftMap.get(p.id);
                  if (d && d.rootPaths.size > 0) d.checked = true;
                });
                renderProjects();
              });
              actions.appendChild(selectAgentProjs);
            }
          }
          if (!row.isSharedPool) {
            var synthAgentBtn = createEl('button', 'btn primary', '从会话生成 Skill / Workflow / BOT');
            synthAgentBtn.type = 'button';
            synthAgentBtn.id = 'btn-synthesize-agent';
            synthAgentBtn.addEventListener('click', function () {
              openSynthesisWorkbench({
                stage: stage,
                afterEl: headerCard,
                scopeKind: 'agent',
                runtime: row.key,
                label: row.label
              });
            });
            actions.appendChild(synthAgentBtn);
          }
          if (actions.childElementCount > 0) headRow.appendChild(actions);
          headerCard.appendChild(headRow);

          var kpiGrid = createEl('div', 'metrics-grid');
          var tokenOrToolVal = (row.tokenTotal !== null && row.tokenStatus !== 'unavailable')
            ? (fmtTokens({ tokenTotal: row.tokenTotal, tokenStatus: row.tokenStatus }) + (row.toolCount ? ' · ' + row.toolCount + ' MCP/插件' : ''))
            : (row.toolCount ? (row.toolCount + ' 个 MCP/插件') : '暂无统计');
          [
            ['关联工程', row.isSharedPool ? '跨 Agent 共享池' : (row.sessionProjects.size + ' 有会话 · ' + row.markerProjects.size + ' 仅标记')],
            ['Session 汇总', row.sessionTotal !== null ? (row.sessionTotal + ' 条' + (row.mainTotal !== null ? '（主会话 ' + row.mainTotal + '）' : '')) : '暂无统计'],
            ['Skill / Workflow', row.skillCount + ' Skill · ' + row.workflowCount + ' Workflow'],
            ['Token / MCP·插件', tokenOrToolVal]
          ].forEach(function (pair) {
            var box = createEl('div', 'metric-box');
            box.appendChild(createEl('div', 'metric-label', pair[0]));
            box.appendChild(createEl('div', 'metric-val', pair[1]));
            kpiGrid.appendChild(box);
          });
          headerCard.appendChild(kpiGrid);
          if (row.sourceEvidence.length > 0) {
            headerCard.appendChild(createEl('p', 'digest-text', '来源证据 · ' + row.sourceEvidence.join('、')));
          }
          stage.appendChild(headerCard);

          // 1b. Session composition & whole-machine health analytics
          var analyticsMap = payload.agentAnalytics && typeof payload.agentAnalytics === 'object' ? payload.agentAnalytics : null;
          var analytics = !row.isSharedPool && analyticsMap ? (
            analyticsMap[row.key]
            || analyticsMap[row.runtime]
            || Object.values(analyticsMap).find(function (item) {
              return item && (normalizeAgentRuntime(item.runtime || item.name) === row.key || item.name === row.label);
            })
            || null
          ) : null;
          if (analytics) {
            var anaCard = createEl('div', 'agent-matrix-card');
            anaCard.id = 'agent-analytics-card';
            var anaHead = createEl('div', 'agent-stage-head');
            anaHead.appendChild(createEl('h3', 'agent-matrix-title', '会话构成与整机健康分析'));
            if (knownCount(analytics.totalSessions)) {
              anaHead.appendChild(createEl('span', 'pill accent', analytics.totalSessions + ' 条本机可读会话'));
            }
            anaCard.appendChild(anaHead);

            var comp = analytics.composition || {};
            var compMain = knownCount(comp.main) ? comp.main : 0;
            var compConfirmed = knownCount(comp.confirmedMain) ? comp.confirmedMain : compMain;
            var compDelegated = knownCount(comp.delegated) ? comp.delegated : 0;
            var compAutomated = knownCount(comp.automated) ? comp.automated : 0;
            var compUnknown = knownCount(comp.unknown) ? comp.unknown : 0;
            var compImportedT3 = knownCount(comp.importedT3) ? comp.importedT3 : 0;
            var compTotal = compMain + compDelegated + compAutomated + compUnknown;
            appendCompositionVisuals(anaCard, compMain, compDelegated, compAutomated, compUnknown);

            var anaGrid = createEl('div', 'metrics-grid');
            var resumeReady = knownCount(analytics.resumeReady) ? analytics.resumeReady : 0;
            var readOnlyCount = knownCount(analytics.readOnlyCount) ? analytics.readOnlyCount : 0;
            var resumeDenom = resumeReady + readOnlyCount;
            var resumePct = resumeDenom > 0 ? Math.round((resumeReady / resumeDenom) * 100) : null;
            [
              ['主会话（人工确认）', compMain + ' 条（确认 ' + compConfirmed + '）'],
              ['子代理 / 委派', compDelegated + ' 条'],
              ['自动化 / Exec', compAutomated + ' 条' + (compImportedT3 > 0 ? ' · T3 副本 ' + compImportedT3 : '')],
              ['Resume 可接管率', resumeReady + ' 条可续接 / ' + readOnlyCount + ' 条只读' + (resumePct !== null ? '（' + resumePct + '%）' : '')]
            ].forEach(function (pair) {
              var box = createEl('div', 'metric-box');
              box.appendChild(createEl('div', 'metric-label', pair[0]));
              box.appendChild(createEl('div', 'metric-val', pair[1]));
              anaGrid.appendChild(box);
            });
            anaCard.appendChild(anaGrid);

            if (knownCount(analytics.unmatchedSessions) && analytics.unmatchedSessions > 0) {
              anaCard.appendChild(createEl(
                'p',
                'digest-text',
                '整机未归属会话 · 另有 ' + analytics.unmatchedSessions + ' 条历史会话位于未选中的 ' + (analytics.unmatchedDirCount || 0) + ' 个工作目录'
              ));
              var topDirs = Array.isArray(analytics.unmatchedTopDirs) ? analytics.unmatchedTopDirs : [];
              if (topDirs.length > 0) {
                var dirWrap = createEl('div', 'unmatched-dirs');
                topDirs.slice(0, 5).forEach(function (d) {
                  if (!d || !d.label) return;
                  dirWrap.appendChild(createEl('span', 'pill' + (d.exists === false ? '' : ' medium'), d.label + ' · ' + (d.count || 0) + ' 会话'));
                });
                anaCard.appendChild(dirWrap);
              }
            }
            stage.appendChild(anaCard);
          }

          // 2. Projects × Sessions Matrix (aggregated — no raw session dump)
          if (!row.isSharedPool) {
            var sessCard = createEl('div', 'agent-matrix-card');
            var projItems = Array.from(row.sessionProjects.values()).sort(function (a, b) {
              return ((b.sessions || 0) - (a.sessions || 0))
                || ((Number(b.project.priority && b.project.priority.score) || 0) - (Number(a.project.priority && a.project.priority.score) || 0));
            });
            sessCard.appendChild(createEl('h3', 'agent-matrix-title', '工程 × Session 矩阵（' + projItems.length + ' 个有会话工程）'));
            var crossProjects = [];
            if (projItems.length > 0) {
              var maxProjSess = projItems.reduce(function (m, it) { return Math.max(m, Number(it.sessions) || 0); }, 0) || 1;
              var projMatrix = createEl('div', 'agent-session-matrix');
              projItems.forEach(function (item) {
                var proj = item.project;
                var cell = createEl('article', 'agent-proj-cell');
                var head = createEl('div', 'agent-proj-head');
                var headLeft = createEl('div', 'agent-proj-head-left');
                if (!staticSnapshot) {
                  var d = draftMap.get(proj.id);
                  if (d && d.rootPaths.size > 0) {
                    var cb = createEl('input');
                    cb.type = 'checkbox';
                    cb.checked = !!d.checked;
                    cb.disabled = importing;
                    cb.setAttribute('aria-label', '选择 ' + proj.name + '（来自 ' + row.label + '）');
                    cb.addEventListener('change', function () {
                      d.checked = cb.checked;
                      renderProjects();
                    });
                    headLeft.appendChild(cb);
                  }
                }
                var pBtn = createEl('button', 'agent-proj-btn', proj.name || proj.id);
                pBtn.type = 'button';
                pBtn.addEventListener('click', function () { openProjectDetail(proj.id); });
                headLeft.appendChild(pBtn);
                head.appendChild(headLeft);

                var badges = createEl('div', 'chips');
                var otherAgents = (Array.isArray(proj.metrics && proj.metrics.activeAgents) ? proj.metrics.activeAgents : [])
                  .filter(function (a) {
                    if (!a) return false;
                    var k = normalizeAgentRuntime(a.runtime || a.label);
                    var cnt = knownCount(a.sessions ?? a.sessionCount) ? Number(a.sessions ?? a.sessionCount) : 0;
                    return k && k !== row.key && cnt > 0;
                  })
                  .map(function (a) { return canonicalAgentLabel(normalizeAgentRuntime(a.runtime || a.label), a.label); });
                if (otherAgents.length > 0) {
                  crossProjects.push(proj.name || proj.id);
                  var crossBadge = createEl('span', 'pill accent cross-agent-badge', '多 Agent 交叉 +' + otherAgents.length);
                  crossBadge.title = '合作 Agent：' + otherAgents.join('、');
                  badges.appendChild(crossBadge);
                }
                var pScore = proj.priority && proj.priority.score;
                if (knownCount(pScore)) badges.appendChild(createEl('span', 'pill ' + (pScore >= 65 ? 'high' : pScore >= 40 ? 'medium' : ''), pScore + ' 分'));
                badges.appendChild(createEl('span', 'pill ' + (proj.status === 'existing' ? 'accent' : ''), proj.status === 'existing' ? '已登记' : '未导入'));
                head.appendChild(badges);
                cell.appendChild(head);

                var stats = createEl('div', 'agent-proj-stats');
                if (item.sessions !== null) stats.appendChild(createEl('span', '', '会话 ' + item.sessions));
                if (item.mainSessions !== null) stats.appendChild(createEl('span', '', '主会话 ' + item.mainSessions));
                if (item.imported !== null && item.imported > 0) stats.appendChild(createEl('span', '', 'T3 ' + item.imported));
                if (item.tokens !== null && item.tokenStatus !== 'unavailable') stats.appendChild(createEl('span', '', fmtTokens({ tokenTotal: item.tokens, tokenStatus: item.tokenStatus })));
                cell.appendChild(stats);

                if (item.sessions !== null && item.sessions > 0) {
                  var bar = createEl('div', 'agent-bar');
                  var fill = createEl('div', 'agent-bar-fill');
                  fill.style.width = Math.max(6, Math.round((item.sessions / maxProjSess) * 100)) + '%';
                  bar.appendChild(fill);
                  cell.appendChild(bar);
                }
                projMatrix.appendChild(cell);
              });
              sessCard.appendChild(projMatrix);
              if (crossProjects.length > 0) {
                sessCard.appendChild(createEl(
                  'p',
                  'digest-text',
                  '检测到 ' + crossProjects.length + ' 个多 Agent 交叉开发工程（如 ' + crossProjects.slice(0, 3).join('、') + (crossProjects.length > 3 ? ' 等' : '') + '），建议在 BOT 视角统一交接给共享 BOT 管理上下文。'
                ));
              }
            } else {
              sessCard.appendChild(createEl('p', 'digest-text', row.markerProjects.size > 0
                ? '暂未读取到逐工程 Session 索引，下方仅列出目录标记工程。'
                : '该 Agent 暂无与当前选中工程关联的 Session 索引。'));
            }

            if (row.accounts.size > 0) {
              sessCard.appendChild(createEl('h3', 'agent-matrix-title', '账号 × Session 分布（' + row.accounts.size + '）'));
              var acctEntries = Array.from(row.accounts.entries()).sort(function (a, b) { return b[1] - a[1]; });
              var maxAcctSess = acctEntries.reduce(function (m, a) { return Math.max(m, a[1] || 0); }, 0) || 1;
              var accMatrix = createEl('div', 'agent-account-matrix');
              acctEntries.forEach(function (acc) {
                var ac = createEl('div', 'agent-acc-cell');
                var top = createEl('div', 'agent-acc-top');
                top.appendChild(createEl('span', 'agent-acc-name', acc[0]));
                top.appendChild(createEl('span', '', acc[1] > 0 ? (acc[1] + ' 会话') : '已配置'));
                ac.appendChild(top);
                if (acc[1] > 0) {
                  var ab = createEl('div', 'agent-bar');
                  var af = createEl('div', 'agent-bar-fill');
                  af.style.width = Math.max(6, Math.round((acc[1] / maxAcctSess) * 100)) + '%';
                  ab.appendChild(af);
                  ac.appendChild(ab);
                }
                accMatrix.appendChild(ac);
              });
              sessCard.appendChild(accMatrix);
            }

            if (row.markerProjects.size > 0) {
              sessCard.appendChild(createEl('h3', 'agent-matrix-title', '仅检测到目录标记的工程（' + row.markerProjects.size + '）'));
              var mkWrap = createEl('div', 'chips');
              Array.from(row.markerProjects.values()).forEach(function (item) {
                var proj = item.project;
                var mb = createEl('button', 'btn tab', proj.name || proj.id);
                mb.type = 'button';
                mb.style.minHeight = '26px';
                mb.addEventListener('click', function () { openProjectDetail(proj.id); });
                mkWrap.appendChild(mb);
              });
              sessCard.appendChild(mkWrap);
            }
            stage.appendChild(sessCard);
          }

          // 3. Skill & Workflow Capability Matrix
          var capItems = []
            .concat(row.skills.map(function (s) { return Object.assign({}, s, { group: 'skill', badge: s.sharedLink ? '共享' : (s.origin && s.origin.indexOf('plugin:') === 0 ? s.origin.slice(7) : s.origin === 'builtin' ? '内置' : 'Skill') }); }))
            .concat(row.workflows.map(function (w) { return Object.assign({}, w, { group: 'workflow', badge: capabilityKindLabel(w.kind) }); }))
            .concat(row.mcpServers.map(function (m) { return Object.assign({}, m, { group: 'tool', badge: 'MCP' }); }))
            .concat(row.plugins.map(function (p) { return Object.assign({}, p, { group: 'tool', badge: '插件' }); }))
            .concat(row.rules.map(function (r) { return Object.assign({}, r, { group: 'tool', badge: '规则' }); }))
            .concat(row.subagents.map(function (s) { return Object.assign({}, s, { group: 'tool', badge: '子代理' }); }));

          var capCard = createEl('div', 'agent-matrix-card');
          capCard.appendChild(createEl('h3', 'agent-matrix-title', 'Skill & Workflow 能力矩阵（共 ' + capItems.length + ' 项）'));

          if (!capItems.length) {
            capCard.appendChild(createEl('p', 'digest-text', '该 Agent 未在已授权目录下发现 Skill、Workflow 或 MCP/插件配置。'));
          } else {
            var sharedCount = row.skills.filter(function (s) { return s.sharedLink; }).length;
            var uniqueCapCount = Math.max(0, capItems.length - sharedCount);
            var capRoleNames = {
              engineering: '工程开发 BOT',
              research: '科研与文献 BOT',
              content: '内容与运营 BOT',
              quality: '测试与验收 BOT',
              release: '发布与运维 BOT'
            };
            var roleFreq = new Map();
            ((payload.agentCapabilities && Array.isArray(payload.agentCapabilities.catalog)) ? payload.agentCapabilities.catalog : []).forEach(function (cat) {
              if (!cat || !Array.isArray(cat.suggestedRoles)) return;
              var belongs = row.isSharedPool || (Array.isArray(cat.agents) && cat.agents.some(function (a) { return normalizeAgentRuntime(a.runtime || a.name) === row.key; }));
              if (!belongs) return;
              cat.suggestedRoles.forEach(function (rId) {
                roleFreq.set(rId, (roleFreq.get(rId) || 0) + 1);
              });
            });
            var topRoleLabels = Array.from(roleFreq.entries())
              .sort(function (a, b) { return b[1] - a[1]; })
              .slice(0, 2)
              .map(function (entry) { return capRoleNames[entry[0]] || entry[0]; });
            capCard.appendChild(createEl(
              'p',
              'digest-text',
              '共 ' + capItems.length + ' 项能力 · ' + sharedCount + ' 项跨 Agent 共享 · ' + uniqueCapCount + ' 项为该 Agent 独有'
                + (topRoleLabels.length ? ' · 主要适配 BOT：' + topRoleLabels.join('、') : '')
            ));
            var toolTotal = row.mcpServers.length + row.plugins.length + row.rules.length + row.subagents.length;
            var capToolbar = createEl('div', 'toolbar-line');
            var capTabs = createEl('div', 'toolbar-group');
            var capSearchInput = createEl('input', '');
            capSearchInput.type = 'search';
            capSearchInput.id = 'agent-cap-search';
            capSearchInput.placeholder = '在 ' + row.label + ' 中筛选 Skill / Workflow…';
            capSearchInput.value = agentCapQuery;
            capSearchInput.setAttribute('aria-label', '在当前 Agent 中筛选能力');

            var capGridHost = createEl('div', 'agent-cap-matrix');
            var expandRow = createEl('div', 'toolbar-group');

            var drawCapGrid = function () {
              var needle = agentCapQuery.trim().toLowerCase();
              Array.from(capTabs.querySelectorAll('button')).forEach(function (b) {
                var active = b.dataset.capTab === agentCapTab;
                b.classList.toggle('active', active);
                b.setAttribute('aria-pressed', String(active));
              });
              var filteredCaps = capItems.filter(function (item) {
                if (agentCapTab === 'skill' && item.group !== 'skill') return false;
                if (agentCapTab === 'shared' && !(item.group === 'skill' && item.sharedLink)) return false;
                if (agentCapTab === 'workflow' && item.group !== 'workflow') return false;
                if (agentCapTab === 'tool' && item.group !== 'tool') return false;
                if (!needle) return true;
                var hay = [item.name, item.badge, item.description || '', item.schedule || '', (item.accounts || []).join(' ')].join(' ').toLowerCase();
                return hay.indexOf(needle) >= 0;
              });

              capGridHost.replaceChildren();
              expandRow.replaceChildren();
              if (!filteredCaps.length) {
                capGridHost.appendChild(createEl('p', 'digest-text', '当前筛选下没有匹配的能力项。'));
                return;
              }
              var isExpanded = Boolean(needle) || agentCapExpanded.has(row.key + ':' + agentCapTab);
              var limit = isExpanded ? filteredCaps.length : 36;
              filteredCaps.slice(0, limit).forEach(function (item) {
                var cell = createEl('div', 'agent-cap-cell' + (item.sharedLink ? ' is-shared' : ''));
                var cHead = createEl('div', 'agent-cap-cell-head');
                cHead.appendChild(createEl('span', 'agent-cap-cell-name', item.name));
                cHead.appendChild(createEl('span', 'pill ' + (item.sharedLink ? 'accent' : ''), item.badge));
                cell.appendChild(cHead);
                var desc = item.schedule ? ('定时：' + item.schedule) : (item.description || '');
                if (desc) cell.appendChild(createEl('p', 'agent-cap-cell-desc', desc));
                var tips = [];
                if (item.description) tips.push(item.description);
                if (Array.isArray(item.accounts) && item.accounts.length) tips.push('账号：' + item.accounts.join('、'));
                if (tips.length) cell.title = tips.join(' | ');
                capGridHost.appendChild(cell);
              });
              if (filteredCaps.length > 36 && !needle) {
                var toggleBtn = createEl('button', 'btn', isExpanded ? '收起列表' : ('展开全部 ' + filteredCaps.length + ' 项（当前显示 36 项）'));
                toggleBtn.type = 'button';
                toggleBtn.addEventListener('click', function () {
                  var k = row.key + ':' + agentCapTab;
                  if (agentCapExpanded.has(k)) agentCapExpanded.delete(k);
                  else agentCapExpanded.add(k);
                  drawCapGrid();
                });
                expandRow.appendChild(toggleBtn);
              }
            };

            [
              ['all', '全部（' + capItems.length + '）'],
              ['skill', 'Skills（' + row.skills.length + '）'],
              sharedCount > 0 ? ['shared', '跨 Agent 共享（' + sharedCount + '）'] : null,
              row.workflows.length > 0 ? ['workflow', 'Workflow·命令（' + row.workflows.length + '）'] : null,
              toolTotal > 0 ? ['tool', 'MCP·插件·规则（' + toolTotal + '）'] : null
            ].filter(Boolean).forEach(function (pair) {
              var tb = createEl('button', 'btn tab' + (agentCapTab === pair[0] ? ' active' : ''), pair[1]);
              tb.type = 'button';
              tb.dataset.capTab = pair[0];
              tb.setAttribute('aria-pressed', String(agentCapTab === pair[0]));
              tb.addEventListener('click', function () {
                agentCapTab = pair[0];
                drawCapGrid();
              });
              capTabs.appendChild(tb);
            });

            capSearchInput.addEventListener('input', function () {
              agentCapQuery = capSearchInput.value;
              drawCapGrid();
            });
            capToolbar.appendChild(capTabs);
            capToolbar.appendChild(capSearchInput);
            capCard.appendChild(capToolbar);
            capCard.appendChild(capGridHost);
            capCard.appendChild(expandRow);
            drawCapGrid();
          }
          stage.appendChild(capCard);
        }

        var dividerInserted = false;
        visible.forEach(function (row) {
          if (row.isSharedPool && !dividerInserted) {
            var hr = createEl('hr', 'agent-rail-divider');
            hr.setAttribute('aria-hidden', 'true');
            railList.appendChild(hr);
            dividerInserted = true;
          }
          var btn = createEl('button', 'agent-rail-item');
          btn.type = 'button';
          btn.dataset.agentKey = row.key;
          btn.setAttribute('aria-pressed', String(row.key === selectedAgentKey));
          btn.appendChild(createAgentGraphic(row.runtime, row.label, 'rail'));
          var textWrap = createEl('span', 'agent-rail-text');
          textWrap.appendChild(createEl('span', 'agent-rail-name', row.label));
          var metaText = row.isSharedPool
            ? (row.skillCount + ' 共享 Skill')
            : ([
                row.totalProjects ? (row.totalProjects + ' 工程') : null,
                row.skillCount ? (row.skillCount + ' Skill') : null,
                !row.skillCount && row.sessionTotal !== null ? (row.sessionTotal + ' 会话') : null,
                !row.totalProjects && !row.skillCount && row.toolCount ? (row.toolCount + ' 工具') : null
              ].filter(Boolean).slice(0, 2).join(' · ') || '已发现');
          textWrap.appendChild(createEl('span', 'agent-rail-meta', metaText));
          btn.appendChild(textWrap);
          btn.addEventListener('click', function () {
            selectedAgentKey = row.key;
            agentCapTab = 'all';
            agentCapQuery = '';
            Array.from(railList.querySelectorAll('.agent-rail-item')).forEach(function (el) {
              el.setAttribute('aria-pressed', String(el === btn));
            });
            renderStageFor(row);
          });
          if (!row.isSharedPool) {
            var wrapRow = createEl('div', 'proj-rail-row');
            var scopeCb = createEl('input', 'proj-rail-cb');
            scopeCb.type = 'checkbox';
            scopeCb.dataset.agentScopeCb = row.key;
            scopeCb.checked = !deselectedAgentRuntimes.has(row.key);
            scopeCb.setAttribute('aria-label', '纳入发现范围：' + row.label);
            scopeCb.addEventListener('change', function () {
              if (scopeCb.checked) deselectedAgentRuntimes.delete(row.key);
              else deselectedAgentRuntimes.add(row.key);
              refreshPlanBarText();
              renderScopeStickyBar();
            });
            wrapRow.appendChild(scopeCb);
            wrapRow.appendChild(btn);
            railList.appendChild(wrapRow);
          } else {
            railList.appendChild(btn);
          }
        });

        rail.appendChild(railList);
        workbench.appendChild(rail);
        workbench.appendChild(stage);
        host.appendChild(workbench);

        var initialRow = visible.find(function (r) { return r.key === selectedAgentKey; }) || visible[0];
        renderStageFor(initialRow);
      }

      function populateSkillAgentFilter() {
        var sel = document.getElementById('skill-agent-filter');
        if (!sel) return;
        var prev = sel.value || '';
        var rows = agentDirectoryRows().filter(function (r) {
          return !r.isSharedPool && (r.skillCount + r.workflowCount + r.toolCount + r.ruleCount) > 0;
        });
        sel.replaceChildren();
        sel.appendChild(createEl('option', '', '全部 Agent')).value = '';
        rows.forEach(function (row) {
          var opt = createEl('option', '', row.label + '（' + row.skillCount + ' Skill · ' + row.workflowCount + ' Workflow）');
          opt.value = row.key;
          sel.appendChild(opt);
        });
        sel.value = prev && rows.some(function (r) { return r.key === prev; }) ? prev : '';
      }

      function renderSkillDirectory() {
        var summaryEl = document.getElementById('skill-directory-summary');
        var host = document.getElementById('skill-directory');
        if (!host) return;

        var caps = payload.agentCapabilities || null;
        var capSum = caps && caps.summary;
        var catalog = (caps && Array.isArray(caps.catalog)) ? caps.catalog : [];
        var allAgentRows = agentDirectoryRows().filter(function (r) {
          return !r.isSharedPool && ((r.sessionTotal && r.sessionTotal > 0) || (r.skillCount + r.workflowCount + r.toolCount + r.ruleCount) > 0);
        });
        var agentRowByKey = new Map(allAgentRows.map(function (r) { return [r.key, r]; }));
        var projById = new Map((payload.projects || []).map(function (p) { return [p.id, p]; }));

        if (summaryEl) {
          if (capSum) {
            summaryEl.textContent = capSum.agentCount + ' 个已配置 Agent（' + capSum.agentsWithSkills + ' 个含 Skill）· '
              + capSum.uniqueSkillCount + ' 个去重 Skill（' + capSum.sharedSkillCount + ' 个跨 Agent 共享）· '
              + capSum.workflowCount + ' 个 Workflow/自动化/命令 · ' + capSum.mcpAndPluginCount + ' 个 MCP/插件'
              + (capSum.driftCount > 0 ? ' · ' + capSum.driftCount + ' 项存在版本漂移' : '');
          } else {
            summaryEl.textContent = '本轮扫描未授权读取 Agent Skill/Workflow 目录。';
          }
        }

        var qEl = document.getElementById('skill-search');
        var kindEl = document.getElementById('skill-kind-filter');
        var agentEl = document.getElementById('skill-agent-filter');
        var scopeEl = document.getElementById('skill-scope-filter');
        var draftPill = document.getElementById('btn-skill-draft-pill');
        var q = qEl ? qEl.value.trim().toLowerCase() : '';
        var kindFilter = kindEl ? kindEl.value : 'all';
        var agentFilter = agentEl ? agentEl.value : '';
        var scopeFilter = scopeEl ? scopeEl.value : 'all';
        if (draftPill) {
          var isDraftActive = scopeFilter === 'draft';
          draftPill.classList.toggle('active', isDraftActive);
          draftPill.setAttribute('aria-pressed', String(isDraftActive));
        }

        var filtered = scopeFilter === 'draft' ? [] : catalog.filter(function (item) {
          if (!item) return false;
          if (kindFilter === 'skill' && item.kind !== 'skill') return false;
          if (kindFilter === 'workflow' && item.kind !== 'workflow' && item.kind !== 'automation') return false;
          if (kindFilter === 'command' && item.kind !== 'command' && item.kind !== 'prompt') return false;
          if (kindFilter === 'rule' && item.kind !== 'rule' && item.kind !== 'subagent') return false;
          if (kindFilter === 'tool' && item.kind !== 'mcp' && item.kind !== 'plugin') return false;
          if (agentFilter && !(item.agents || []).some(function (a) { return a.runtime === agentFilter; })) return false;
          if (scopeFilter === 'shared' && !item.shared) return false;
          if (scopeFilter === 'agent-only' && item.scope !== 'agent-only') return false;
          if (scopeFilter === 'project' && !(item.projects && item.projects.length)) return false;
          if (scopeFilter === 'drifted' && item.syncTopology !== 'drifted') return false;
          if (!q) return true;
          var hay = [
            item.name,
            item.kindLabel || '',
            item.description || '',
            (item.agentNames || []).join(' '),
            (item.projects || []).map(function (p) { return p.name; }).join(' ')
          ].join(' ').toLowerCase();
          return hay.indexOf(q) >= 0;
        });

        var roleNames = {
          engineering: '工程开发 BOT',
          research: '科研与文献 BOT',
          content: '内容与运营 BOT',
          quality: '测试与验收 BOT',
          release: '发布与运维 BOT'
        };
        var skillKeyOf = function (item) {
          return String((item && item.kind) || 'cap') + ':' + String((item && item.name) || '');
        };
        var topologyBadgeMeta = function (item) {
          var t = item && item.syncTopology;
          if (t === 'shared-live') return { text: '实时共享', cls: 'high' };
          if (t === 'replicated-synced') return { text: '副本一致', cls: 'accent' };
          if (t === 'drifted') return { text: '版本漂移', cls: 'medium' };
          return null;
        };
        var kindBadgeMeta = function (item) {
          var k = item && item.kind;
          var shortMap = {
            skill: 'SK',
            workflow: 'WF',
            automation: '自',
            command: '令',
            prompt: '词',
            rule: '规',
            subagent: '代',
            mcp: 'MC',
            plugin: '插'
          };
          var cls = (item && item.shared) ? 'high'
            : (k === 'workflow' || k === 'automation') ? 'medium'
            : (k === 'mcp' || k === 'plugin') ? 'accent'
            : '';
          return { text: shortMap[k] || '能', cls: cls };
        };

        if (selectedSkillKey !== ':overview' && !filtered.some(function (it) { return skillKeyOf(it) === selectedSkillKey; })) {
          selectedSkillKey = ':overview';
        }

        host.replaceChildren();
        var workbench = createEl('div', 'agent-workbench');
        var rail = createEl('aside', 'agent-rail');
        rail.setAttribute('aria-label', 'Skill 与 Workflow 列表');
        rail.appendChild(createEl('div', 'agent-rail-title', '能力资产（' + filtered.length + '）'));
        var railList = createEl('div', 'agent-rail-list');
        var stage = createEl('section', 'agent-stage');
        stage.id = 'skill-stage';
        stage.setAttribute('aria-live', 'polite');

        function renderSkillOverviewStage() {
          stage.replaceChildren();
          if (allAgentRows.length > 0) {
            var matCard = createEl('div', 'agent-matrix-card');
            matCard.appendChild(createEl('h3', 'agent-matrix-title', 'Agent × 能力总览矩阵（' + allAgentRows.length + ' 个 Agent）'));
            var matrixHost = createEl('section', '');
            matrixHost.id = 'agent-capability-matrix';
            matrixHost.setAttribute('aria-label', 'Agent 能力总览矩阵');
            var wrap = createEl('div', 'cap-table-wrap');
            var table = createEl('table', 'cap-table');
            var thead = createEl('thead');
            var hr = createEl('tr');
            ['Agent', '会话数', '关联工程', 'Skill', 'Workflow / 命令', 'MCP / 插件', '规则 / 子代理'].forEach(function (h, idx) {
              hr.appendChild(createEl('th', idx > 0 ? 'num' : '', h));
            });
            thead.appendChild(hr);
            table.appendChild(thead);
            var tbody = createEl('tbody');
            allAgentRows.forEach(function (row) {
              var tr = createEl('tr');
              var tdAgent = createEl('td');
              var jumpBtn = createEl('button', 'btn tab', '');
              jumpBtn.type = 'button';
              jumpBtn.appendChild(identity(row.runtime, row.label, false));
              jumpBtn.addEventListener('click', function () { openAgentCard(row.key); });
              tdAgent.appendChild(jumpBtn);
              tr.appendChild(tdAgent);
              tr.appendChild(createEl('td', 'num', row.sessionTotal !== null ? String(row.sessionTotal) : '—'));
              tr.appendChild(createEl('td', 'num', String(row.totalProjects)));
              tr.appendChild(createEl('td', 'num', String(row.skillCount)));
              tr.appendChild(createEl('td', 'num', String(row.workflowCount)));
              tr.appendChild(createEl('td', 'num', String(row.toolCount)));
              tr.appendChild(createEl('td', 'num', String(row.ruleCount)));
              tbody.appendChild(tr);
            });
            table.appendChild(tbody);
            wrap.appendChild(table);
            matrixHost.appendChild(wrap);
            matCard.appendChild(matrixHost);
            stage.appendChild(matCard);
          }

          var catCard = createEl('div', 'agent-matrix-card');
          catCard.appendChild(createEl('h3', 'agent-matrix-title', 'Skill 与 Workflow 资产矩阵（' + filtered.length + '）'));
          var catalogHost = createEl('section', 'cap-grid');
          catalogHost.id = 'skill-catalog';
          catalogHost.setAttribute('aria-label', 'Skill 与 Workflow 资产目录');

          if (!filtered.length) {
            var emptyCard = createEl('div', 'cap-card');
            emptyCard.appendChild(createEl('p', 'digest-text', catalog.length ? '当前没有符合筛选条件的 Skill 或 Workflow。' : '暂未发现可读的 Skill 或 Workflow 资产。'));
            catalogHost.appendChild(emptyCard);
          } else {
            filtered.slice(0, 180).forEach(function (item) {
              var itemKey = skillKeyOf(item);
              var card = createEl('article', 'cap-card');
              var head = createEl('div', 'cap-card-head');
              var nameBtn = createEl('button', 'agent-proj-btn cap-card-name', item.name);
              nameBtn.type = 'button';
              nameBtn.addEventListener('click', function () { focusSkillItem(itemKey); });
              head.appendChild(nameBtn);
              head.appendChild(createEl('span', 'pill accent', item.kindLabel || capabilityKindLabel(item.kind)));
              if (item.shared) head.appendChild(createEl('span', 'pill high', '跨 Agent 共享'));
              else if (item.projects && item.projects.length && (!item.agents || !item.agents.length)) head.appendChild(createEl('span', 'pill medium', '工程内置'));
              var topoMeta = topologyBadgeMeta(item);
              if (topoMeta) head.appendChild(createEl('span', 'pill ' + topoMeta.cls, topoMeta.text));
              card.appendChild(head);

              if (item.description) card.appendChild(createEl('p', 'digest-text', item.description));
              if (item.schedule) card.appendChild(createEl('p', 'digest-text', '定时调度 · ' + item.schedule));

              if (item.agents && item.agents.length) {
                var agWrap = createEl('div', 'source-list');
                item.agents.forEach(function (ag) {
                  var agBtn = createEl('button', 'btn tab', '');
                  agBtn.type = 'button';
                  agBtn.style.minHeight = '24px';
                  agBtn.style.padding = '2px 7px';
                  agBtn.appendChild(identity(ag.runtime, ag.name, false));
                  agBtn.addEventListener('click', function () { openAgentCard(ag.runtime); });
                  agWrap.appendChild(agBtn);
                });
                card.appendChild(agWrap);
              }

              if (item.projects && item.projects.length) {
                var pWrap = createEl('div', 'chips');
                item.projects.slice(0, 4).forEach(function (pr) {
                  var pb = createEl('button', 'btn tab', '工程：' + pr.name);
                  pb.type = 'button';
                  pb.style.minHeight = '24px';
                  pb.style.padding = '2px 7px';
                  pb.addEventListener('click', function () { openProjectDetail(pr.id); });
                  pWrap.appendChild(pb);
                });
                card.appendChild(pWrap);
              }

              if (item.suggestedRoles && item.suggestedRoles.length) {
                var roleRow = createEl('div', 'chips');
                item.suggestedRoles.forEach(function (rid) {
                  roleRow.appendChild(createEl('span', 'chip', '适用于 ' + (roleNames[rid] || rid)));
                });
                card.appendChild(roleRow);
              }
              if (item.syncTopology === 'drifted') {
                var driftActBtn = createEl('button', 'btn', '解决漂移');
                driftActBtn.type = 'button';
                driftActBtn.dataset.resolveDriftFor = item.name;
                driftActBtn.addEventListener('click', function () {
                  void openUnifiedProposalDrawer({
                    kind: 'drift-resolve',
                    asset: {
                      id: item.name,
                      slug: item.name,
                      kind: item.kind,
                      title: item.name,
                      driftState: 'drifted',
                      diffSummary: item.diffSummary
                    }
                  });
                });
                card.appendChild(driftActBtn);
              }
              catalogHost.appendChild(card);
            });
            if (filtered.length > 180) {
              var moreCard = createEl('div', 'cap-card');
              moreCard.appendChild(createEl('p', 'digest-text', '已显示前 180 项（共 ' + filtered.length + ' 项），可使用上方搜索框或类型/Agent 筛选精准定位。'));
              catalogHost.appendChild(moreCard);
            }
          }
          if (scopeFilter === 'draft') {
            syncEvolutionAssetsFromPayload();
            var draftSkills = evolutionAssets.filter(function (a) {
              return a && a.kind !== 'bot' && (!a.evolutionMeta || a.evolutionMeta.stage !== 'managed');
            });
            catalogHost.replaceChildren();
            if (!draftSkills.length) {
              var noDraft = createEl('div', 'cap-card');
              noDraft.appendChild(createEl('p', 'digest-text', '当前暂无待纳管草案，可在 Session 视角一键提炼新草案。'));
              catalogHost.appendChild(noDraft);
            } else {
              draftSkills.forEach(function (da) { catalogHost.appendChild(renderEvolutionAssetCard(da)); });
            }
          }
          catCard.appendChild(catalogHost);
          stage.appendChild(catCard);
        }

        function renderSkillDetailStage(item) {
          stage.replaceChildren();
          if (!item) {
            renderSkillOverviewStage();
            return;
          }
          var badge = kindBadgeMeta(item);
          var agList = Array.isArray(item.agents) ? item.agents : [];
          var prList = Array.isArray(item.projects) ? item.projects : [];
          var isProjOnly = prList.length > 0 && agList.length === 0;
          var scopeLabel = item.shared ? '跨 Agent 共享' : isProjOnly ? '工程内置' : '单一 Agent 独有';

          // 1. Header + KPI card
          var headerCard = createEl('div', 'agent-stage-card');
          var headRow = createEl('div', 'agent-stage-head');
          var titleWrap = createEl('div', 'agent-stage-title');
          titleWrap.appendChild(createEl('span', 'cap-kind-badge stage' + (badge.cls ? ' ' + badge.cls : ''), badge.text));
          titleWrap.appendChild(createEl('h2', '', item.name));
          titleWrap.appendChild(createEl('span', 'pill accent', item.kindLabel || capabilityKindLabel(item.kind)));
          titleWrap.appendChild(createEl('span', 'pill ' + (item.shared ? 'high' : isProjOnly ? 'medium' : ''), scopeLabel));
          var detailTopo = topologyBadgeMeta(item);
          if (detailTopo) titleWrap.appendChild(createEl('span', 'pill ' + detailTopo.cls, detailTopo.text));
          headRow.appendChild(titleWrap);

          var backBtn = createEl('button', 'btn', '返回能力总览');
          backBtn.type = 'button';
          backBtn.dataset.skillBack = 'overview';
          backBtn.addEventListener('click', function () { focusSkillItem(':overview'); });
          var actWrap = createEl('div', 'toolbar-group');
          actWrap.appendChild(backBtn);
          headRow.appendChild(actWrap);
          headerCard.appendChild(headRow);

          if (item.description) headerCard.appendChild(createEl('p', 'digest-text', item.description));
          if (item.schedule) headerCard.appendChild(createEl('p', 'digest-text', '定时调度 · ' + item.schedule));

          var kpiGrid = createEl('div', 'metrics-grid');
          [
            ['能力类型', item.kindLabel || capabilityKindLabel(item.kind)],
            ['覆盖 Agent', agList.length + ' 个'],
            ['关联工程', prList.length + ' 个'],
            ['复用形态', scopeLabel]
          ].forEach(function (pair) {
            var box = createEl('div', 'metric-box');
            box.appendChild(createEl('div', 'metric-label', pair[0]));
            box.appendChild(createEl('div', 'metric-val', pair[1]));
            kpiGrid.appendChild(box);
          });
          headerCard.appendChild(kpiGrid);
          stage.appendChild(headerCard);

          // 1b. Cross-Agent Physical Source & Version Comparison Matrix
          var variants = Array.isArray(item.variants) ? item.variants : [];
          if (variants.length > 0 || item.diffSummary || (item.syncTopology && item.syncTopology !== 'single-source')) {
            var topoCard = createEl('div', 'agent-matrix-card');
            topoCard.id = 'skill-topology-matrix';
            topoCard.appendChild(createEl('h3', 'agent-matrix-title', '跨 Agent 物理真源与版本对比矩阵（' + variants.length + '）'));
            var topoDescMap = {
              'shared-live': '实时共享 · 多 Agent 指向同一物理真源（符号链接 / 硬链接）',
              'replicated-synced': '副本一致 · 多份独立副本的规范化内容哈希完全相同',
              'drifted': '存在版本漂移 · 不同 Agent 下的内容哈希存在差异，可生成只读同步提案后在 Studio 审批对齐',
              'single-source': '单一来源 · 当前仅在单个运行环境观测到该资产'
            };
            var leadHash = item.canonicalHash ? String(item.canonicalHash).slice(0, 8) : '';
            topoCard.appendChild(createEl('p', 'digest-text', (topoDescMap[item.syncTopology] || '物理来源拓扑摘要') + (leadHash ? ' · 主哈希 ' + leadHash : '')));

            if (variants.length > 0) {
              var varMatrix = createEl('div', 'agent-session-matrix');
              variants.forEach(function (v) {
                var vRt = normalizeAgentRuntime(v.runtime);
                var vCell = createEl('article', 'agent-proj-cell');
                var vHead = createEl('div', 'agent-proj-head');
                var vLeft = createEl('div', 'agent-proj-head-left');
                vLeft.appendChild(createAgentGraphic(vRt || v.runtime, v.runtime, 'rail'));
                var vTitle = canonicalAgentLabel(vRt, v.runtime) + (v.accounts && v.accounts.length ? ' · ' + v.accounts.join(', ') : '');
                vLeft.appendChild(createEl('span', 'agent-cap-cell-name', vTitle));
                vHead.appendChild(vLeft);
                var vChips = createEl('div', 'chips');
                var shortHash = v.canonicalHash ? String(v.canonicalHash).slice(0, 8) : '未知';
                vChips.appendChild(createEl('span', 'pill mono-code', shortHash));
                var vStateText = '单一来源';
                var vStateCls = '';
                if (item.syncTopology === 'shared-live') {
                  vStateText = '实时共享';
                  vStateCls = 'high';
                } else if (item.syncTopology === 'replicated-synced') {
                  vStateText = '副本一致';
                  vStateCls = 'accent';
                } else if (item.syncTopology === 'drifted') {
                  if (item.canonicalHash && v.canonicalHash === item.canonicalHash) {
                    vStateText = '基准版本';
                    vStateCls = 'high';
                  } else {
                    vStateText = '存在漂移';
                    vStateCls = 'medium';
                  }
                }
                vChips.appendChild(createEl('span', 'pill ' + vStateCls, vStateText));
                vHead.appendChild(vChips);
                vCell.appendChild(vHead);

                var vStats = createEl('div', 'agent-proj-stats');
                vStats.appendChild(createEl('span', '', v.sharedLink ? '软链 / 共享真源' : '独立副本'));
                if (v.mtimeMs) vStats.appendChild(createEl('span', '', '观测时间 ' + fmtDate(v.mtimeMs)));
                vCell.appendChild(vStats);
                varMatrix.appendChild(vCell);
              });
              topoCard.appendChild(varMatrix);
            }

            if (item.diffSummary && item.diffSummary.changed) {
              var diffDet = createEl('details', 'card-detail');
              diffDet.open = item.syncTopology === 'drifted';
              var diffLabel = '版本差异预览（+' + (item.diffSummary.addedLines || 0) + ' / -' + (item.diffSummary.removedLines || 0)
                + (item.diffSummary.frontmatterChanged ? ' · 含元数据变更' : '') + '）';
              diffDet.appendChild(createEl('summary', '', diffLabel));
              var diffPre = createEl('pre', 'diff-preview', (item.diffSummary.previewLines || []).join('\\n') || '（无可视差异行）');
              diffDet.appendChild(diffPre);
              topoCard.appendChild(diffDet);
            }

            if (!staticSnapshot && apiBaseUrl && token) {
              var proposeRow = createEl('div', 'toolbar-group');
              var proposeBtn = createEl('button', 'btn primary', '预览同步 Diff 方案');
              proposeBtn.type = 'button';
              proposeBtn.id = 'btn-propose-skill-sync';
              var proposeResult = createEl('div', '');
              proposeResult.id = 'skill-propose-result';
              proposeResult.setAttribute('role', 'status');
              proposeBtn.addEventListener('click', async function () {
                proposeBtn.disabled = true;
                proposeBtn.textContent = '正在生成提案…';
                proposeResult.replaceChildren();
                try {
                  var actions = [];
                  if (item.syncTopology === 'drifted' && variants.length >= 2) {
                    var lead = variants.find(function (v) { return item.canonicalHash && v.canonicalHash === item.canonicalHash; }) || variants[0];
                    variants.filter(function (v) { return v.canonicalHash !== lead.canonicalHash; }).forEach(function (dv) {
                      actions.push({
                        type: 'align-agent-copy',
                        slug: item.name,
                        kind: item.kind,
                        sourceRuntime: lead.runtime,
                        targetRuntime: dv.runtime
                      });
                    });
                  }
                  if (!actions.length) {
                    actions.push({
                      type: 'promote-to-shared-pool',
                      slug: item.name,
                      kind: item.kind,
                      sourceRuntime: (variants[0] && variants[0].runtime) || (agList[0] && agList[0].runtime) || ''
                    });
                  }
                  var resp = await fetch(apiBaseUrl + '/api/control-plane/propose?token=' + encodeURIComponent(token), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ actions: actions })
                  });
                  var resJson = await resp.json();
                  if (!resp.ok || !resJson || resJson.ok === false || !resJson.plan) {
                    proposeResult.appendChild(createEl('p', 'digest-text', (resJson && resJson.message) || '生成同步提案失败。'));
                    return;
                  }
                  var plan = resJson.plan;
                  var box = createEl('div', 'profile');
                  box.appendChild(createEl('strong', '', '只读同步提案已生成 · 需在 Studio 审批执行，绝不静默写本机配置'));
                  var dl = createEl('dl');
                  [
                    ['planHash', plan.planHash || '—'],
                    ['风险等级', plan.riskLevel || 'medium'],
                    ['审批要求', plan.requiresApproval ? '必须经 Studio 审批执行' : '只读'],
                    ['计划动作', (plan.actions || []).map(function (a) {
                      return a.type + ': ' + (a.slug || '') + (a.sourceRuntime ? ' (' + a.sourceRuntime + (a.targetRuntime ? ' -> ' + a.targetRuntime : '') + ')' : '');
                    }).join('；') || '—'],
                    ['阻断状态', plan.blocked ? ('已阻断：' + (plan.blockReasons || []).join('、')) : '未阻断']
                  ].forEach(function (pair) {
                    dl.appendChild(createEl('dt', '', pair[0]));
                    var dd = createEl('dd', pair[0] === 'planHash' ? 'mono-code' : '', pair[1]);
                    dl.appendChild(dd);
                  });
                  box.appendChild(dl);
                  if (Array.isArray(resJson.diffPreview) && resJson.diffPreview.length && resJson.diffPreview[0].diffSummary) {
                    var dp = resJson.diffPreview[0].diffSummary;
                    box.appendChild(createEl('pre', 'diff-preview', (dp.previewLines || []).join('\\n')));
                  }
                  proposeResult.appendChild(box);
                } catch (err) {
                  proposeResult.appendChild(createEl('p', 'digest-text', '生成提案请求失败：' + ((err && err.message) || '网络异常')));
                } finally {
                  proposeBtn.disabled = false;
                  proposeBtn.textContent = '预览同步 Diff 方案';
                }
              });
              proposeRow.appendChild(proposeBtn);
              if (item.syncTopology === 'drifted') {
                var drawerDriftBtn = createEl('button', 'btn', '解决漂移');
                drawerDriftBtn.type = 'button';
                drawerDriftBtn.addEventListener('click', function () {
                  void openUnifiedProposalDrawer({
                    kind: 'drift-resolve',
                    asset: {
                      id: item.name,
                      slug: item.name,
                      kind: item.kind,
                      title: item.name,
                      driftState: 'drifted',
                      diffSummary: item.diffSummary
                    }
                  });
                });
                proposeRow.appendChild(drawerDriftBtn);
              }
              topoCard.appendChild(proposeRow);
              topoCard.appendChild(proposeResult);
            } else {
              topoCard.appendChild(createEl('p', 'digest-text', '当前为离线静态快照；前往 Bot Studio 实时总览可生成只读同步 Diff 提案并审批执行。'));
            }
            stage.appendChild(topoCard);
          }

          // 2. Owning Agent Matrix
          var agCard = createEl('div', 'agent-matrix-card');
          agCard.appendChild(createEl('h3', 'agent-matrix-title', '所属 Agent 矩阵（' + agList.length + '）'));
          if (agList.length > 0) {
            var agMatrix = createEl('div', 'agent-session-matrix');
            agList.forEach(function (ag) {
              var rt = normalizeAgentRuntime(ag.runtime || ag.name);
              var row = agentRowByKey.get(rt);
              var cell = createEl('article', 'agent-proj-cell');
              var head = createEl('div', 'agent-proj-head');
              var left = createEl('div', 'agent-proj-head-left');
              left.appendChild(createAgentGraphic(rt || ag.runtime, ag.name, 'rail'));
              var btn = createEl('button', 'agent-proj-btn', ag.name || canonicalAgentLabel(rt, ''));
              btn.type = 'button';
              btn.addEventListener('click', function () { openAgentCard(rt || ag.runtime); });
              left.appendChild(btn);
              head.appendChild(left);
              if (row && row.sessionTotal !== null) {
                var badges = createEl('div', 'chips');
                badges.appendChild(createEl('span', 'pill accent', row.sessionTotal + ' 会话'));
                head.appendChild(badges);
              }
              cell.appendChild(head);
              if (row) {
                var stats = createEl('div', 'agent-proj-stats');
                stats.appendChild(createEl('span', '', row.totalProjects + ' 工程'));
                stats.appendChild(createEl('span', '', row.skillCount + ' Skill'));
                stats.appendChild(createEl('span', '', row.workflowCount + ' Workflow'));
                cell.appendChild(stats);
              }
              agMatrix.appendChild(cell);
            });
            agCard.appendChild(agMatrix);
          } else {
            agCard.appendChild(createEl('p', 'digest-text', '该能力归属于工程本地目录（如 .github/workflows 或仓库内 skills），未绑定到单一全局 Agent。'));
          }
          stage.appendChild(agCard);

          // 3. Linked Projects Matrix
          if (prList.length > 0) {
            var prCard = createEl('div', 'agent-matrix-card');
            prCard.appendChild(createEl('h3', 'agent-matrix-title', '关联工程矩阵（' + prList.length + '）'));
            var prMatrix = createEl('div', 'agent-session-matrix');
            prList.forEach(function (pr) {
              var fullProj = projById.get(pr.id);
              var cell = createEl('article', 'agent-proj-cell');
              var head = createEl('div', 'agent-proj-head');
              var left = createEl('div', 'agent-proj-head-left');
              var pb = createEl('button', 'agent-proj-btn', pr.name || pr.id);
              pb.type = 'button';
              pb.addEventListener('click', function () { openProjectDetail(pr.id); });
              left.appendChild(pb);
              head.appendChild(left);
              if (fullProj && fullProj.priority && knownCount(fullProj.priority.score)) {
                var bdg = createEl('div', 'chips');
                var sc = fullProj.priority.score;
                bdg.appendChild(createEl('span', 'pill ' + (sc >= 65 ? 'high' : sc >= 40 ? 'medium' : ''), sc + ' 分'));
                head.appendChild(bdg);
              }
              cell.appendChild(head);
              if (fullProj && fullProj.metrics) {
                var pStats = createEl('div', 'agent-proj-stats');
                if (knownCount(fullProj.metrics.sessionCount)) pStats.appendChild(createEl('span', '', '会话 ' + fullProj.metrics.sessionCount));
                if (knownCount(fullProj.metrics.tokenTotal) && fullProj.metrics.tokenStatus !== 'unavailable') pStats.appendChild(createEl('span', '', fmtTokens(fullProj.metrics)));
                if (pStats.childElementCount > 0) cell.appendChild(pStats);
              }
              prMatrix.appendChild(cell);
            });
            prCard.appendChild(prMatrix);
            stage.appendChild(prCard);
          }

          // 4. Suggested BOT Roles & Peer Capabilities Matrix
          if (item.suggestedRoles && item.suggestedRoles.length) {
            var roleCard = createEl('div', 'agent-matrix-card');
            roleCard.appendChild(createEl('h3', 'agent-matrix-title', '推荐适配 BOT 角色'));
            var roleRow = createEl('div', 'toolbar-group');
            item.suggestedRoles.forEach(function (rid) {
              var botObj = starterBot(rid);
              var targetKey = (botObj && botObj.ref && botObj.ref.id) ? botObj.ref.id : ('starter:' + rid);
              var rBtn = createEl('button', 'btn tab', '适用于 ' + (roleNames[rid] || rid));
              rBtn.type = 'button';
              rBtn.addEventListener('click', function () { openBotCard(targetKey); });
              roleRow.appendChild(rBtn);
            });
            roleCard.appendChild(roleRow);

            var roleSet = new Set(item.suggestedRoles);
            var peers = catalog.filter(function (c) {
              return c && skillKeyOf(c) !== skillKeyOf(item) && Array.isArray(c.suggestedRoles) && c.suggestedRoles.some(function (r) { return roleSet.has(r); });
            }).slice(0, 8);
            if (peers.length > 0) {
              roleCard.appendChild(createEl('h3', 'agent-matrix-title', '同角色协同能力（' + peers.length + '）'));
              var peerGrid = createEl('div', 'agent-cap-matrix');
              peers.forEach(function (peer) {
                var pKey = skillKeyOf(peer);
                var pCell = createEl('div', 'agent-cap-cell' + (peer.shared ? ' is-shared' : ''));
                var pHead = createEl('div', 'agent-cap-cell-head');
                var pBtn = createEl('button', 'agent-proj-btn agent-cap-cell-name', peer.name);
                pBtn.type = 'button';
                pBtn.addEventListener('click', function () { focusSkillItem(pKey); });
                pHead.appendChild(pBtn);
                pHead.appendChild(createEl('span', 'pill accent', peer.kindLabel || capabilityKindLabel(peer.kind)));
                pCell.appendChild(pHead);
                if (peer.description) pCell.appendChild(createEl('p', 'agent-cap-cell-desc', peer.description));
                peerGrid.appendChild(pCell);
              });
              roleCard.appendChild(peerGrid);
            }
            stage.appendChild(roleCard);
          }
        }

        function focusSkillItem(key) {
          selectedSkillKey = key || ':overview';
          Array.from(railList.querySelectorAll('.agent-rail-item')).forEach(function (el) {
            el.setAttribute('aria-pressed', String(el.dataset.skillKey === selectedSkillKey));
          });
          if (selectedSkillKey === ':overview') {
            renderSkillOverviewStage();
          } else {
            var found = filtered.find(function (it) { return skillKeyOf(it) === selectedSkillKey; });
            renderSkillDetailStage(found);
          }
        }

        // Fixed overview rail slot
        var ovBtn = createEl('button', 'agent-rail-item');
        ovBtn.type = 'button';
        ovBtn.dataset.skillKey = ':overview';
        ovBtn.setAttribute('aria-pressed', String(selectedSkillKey === ':overview'));
        ovBtn.appendChild(createEl('span', 'cap-kind-badge accent', '总览'));
        var ovText = createEl('span', 'agent-rail-text');
        ovText.appendChild(createEl('span', 'agent-rail-name', '全部能力总览'));
        ovText.appendChild(createEl('span', 'agent-rail-meta', allAgentRows.length + ' Agent · ' + filtered.length + ' 项资产'));
        ovBtn.appendChild(ovText);
        ovBtn.addEventListener('click', function () { focusSkillItem(':overview'); });
        railList.appendChild(ovBtn);

        if (filtered.length > 0) {
          var hr = createEl('hr', 'agent-rail-divider');
          hr.setAttribute('aria-hidden', 'true');
          railList.appendChild(hr);

          filtered.slice(0, 200).forEach(function (item) {
            var itemKey = skillKeyOf(item);
            var b = kindBadgeMeta(item);
            var btn = createEl('button', 'agent-rail-item');
            btn.type = 'button';
            btn.dataset.skillKey = itemKey;
            btn.setAttribute('aria-pressed', String(selectedSkillKey === itemKey));
            btn.appendChild(createEl('span', 'cap-kind-badge' + (b.cls ? ' ' + b.cls : ''), b.text));
            var tw = createEl('span', 'agent-rail-text');
            tw.appendChild(createEl('span', 'agent-rail-name', item.name));
            var metaStr = item.shared && item.agents && item.agents.length
              ? (item.agents.length + ' Agent · 共享')
              : ((item.agentNames && item.agentNames[0]) || (item.projects && item.projects.length ? '工程内置' : '')) + ' · ' + (item.kindLabel || capabilityKindLabel(item.kind));
            if (item.syncTopology === 'drifted') metaStr += ' · 版本漂移';
            else if (item.syncTopology === 'shared-live') metaStr += ' · 实时共享';
            tw.appendChild(createEl('span', 'agent-rail-meta', metaStr.replace(/^ · /, '')));
            btn.appendChild(tw);
            btn.addEventListener('click', function () { focusSkillItem(itemKey); });
            railList.appendChild(btn);
          });
          if (filtered.length > 200) {
            railList.appendChild(createEl('span', 'agent-rail-meta', '仅列前 200 项，可用筛选精准定位'));
          }
        }

        rail.appendChild(railList);
        workbench.appendChild(rail);
        workbench.appendChild(stage);
        host.appendChild(workbench);

        focusSkillItem(selectedSkillKey);
      }

      function renderSessionDirectory() {
        renderSessionEvolutionWorkbench();
        var summaryEl = document.getElementById('session-directory-summary');
        var host = document.getElementById('session-directory');
        if (!host) return;

        var searchEl = document.getElementById('session-search');
        var sortEl = document.getElementById('session-sort');
        var q = searchEl ? searchEl.value.trim().toLowerCase() : '';
        var sSort = sortEl ? sortEl.value : 'sessions';

        var ms = payload.machineSummary && typeof payload.machineSummary === 'object' ? payload.machineSummary : null;
        var analyticsMap = payload.agentAnalytics && typeof payload.agentAnalytics === 'object' ? payload.agentAnalytics : {};
        var agentRows = agentDirectoryRows().filter(function (r) { return !r.isSharedPool; });
        var projects = payload.projects || [];
        var projById = new Map(projects.map(function (p) { return [p.id, p]; }));

        var entryMap = new Map();
        var ensureEntry = function (rt, fallbackLabel) {
          var norm = normalizeAgentRuntime(rt || fallbackLabel);
          if (!norm) return null;
          if (!entryMap.has(norm)) {
            entryMap.set(norm, {
              runtime: norm,
              label: canonicalAgentLabel(norm, fallbackLabel),
              status: null,
              totalSessions: 0,
              matchedSessions: 0,
              unmatchedSessions: 0,
              unmatchedDirCount: 0,
              unmatchedTopDirs: [],
              compMain: 0,
              compConfirmedMain: 0,
              compDelegated: 0,
              compAutomated: 0,
              compUnknown: 0,
              compImportedT3: 0,
              hasComposition: false,
              resumeReady: 0,
              readOnlyCount: 0,
              hasResume: false,
              recent30d: 0,
              latestMs: 0,
              tokenTotal: null,
              tokenStatus: 'unavailable',
              projects: []
            });
          }
          return entryMap.get(norm);
        };

        agentRows.forEach(function (row) {
          var hasSess = (row.sessionTotal !== null && row.sessionTotal > 0) || row.sessionProjects.size > 0;
          var ana = analyticsMap[row.key] || analyticsMap[row.runtime] || null;
          if (!hasSess && !ana) return;
          var e = ensureEntry(row.key, row.label);
          if (!e) return;
          e.status = row.status;
          e.matchedSessions = row.sessionTotal !== null ? row.sessionTotal : row.sessionProjects.size;
          e.totalSessions = e.matchedSessions;
          e.compMain = row.mainTotal !== null ? row.mainTotal : 0;
          e.compImportedT3 = row.importedTotal !== null ? row.importedTotal : 0;
          e.latestMs = row.lastActiveAt || 0;
          e.tokenTotal = row.tokenTotal;
          e.tokenStatus = row.tokenStatus || 'unavailable';
          e.projects = Array.from(row.sessionProjects.values());
          if (ana) {
            if (knownCount(ana.totalSessions)) e.totalSessions = ana.totalSessions;
            if (knownCount(ana.matchedSessions)) e.matchedSessions = ana.matchedSessions;
            if (knownCount(ana.unmatchedSessions)) e.unmatchedSessions = ana.unmatchedSessions;
            if (knownCount(ana.unmatchedDirCount)) e.unmatchedDirCount = ana.unmatchedDirCount;
            if (Array.isArray(ana.unmatchedTopDirs)) e.unmatchedTopDirs = ana.unmatchedTopDirs;
            if (ana.composition) {
              e.hasComposition = true;
              e.compMain = knownCount(ana.composition.main) ? ana.composition.main : e.compMain;
              e.compConfirmedMain = knownCount(ana.composition.confirmedMain) ? ana.composition.confirmedMain : e.compMain;
              e.compDelegated = knownCount(ana.composition.delegated) ? ana.composition.delegated : 0;
              e.compAutomated = knownCount(ana.composition.automated) ? ana.composition.automated : 0;
              e.compUnknown = knownCount(ana.composition.unknown) ? ana.composition.unknown : 0;
              e.compImportedT3 = knownCount(ana.composition.importedT3) ? ana.composition.importedT3 : e.compImportedT3;
            }
            if (knownCount(ana.resumeReady) || knownCount(ana.readOnlyCount)) {
              e.hasResume = true;
              e.resumeReady = knownCount(ana.resumeReady) ? ana.resumeReady : 0;
              e.readOnlyCount = knownCount(ana.readOnlyCount) ? ana.readOnlyCount : 0;
            }
            if (knownCount(ana.recent30d)) e.recent30d = ana.recent30d;
            if (ana.latestMs) e.latestMs = Math.max(e.latestMs, ana.latestMs);
            if (knownCount(ana.tokenTotal) && ana.tokenStatus && ana.tokenStatus !== 'unavailable' && e.tokenStatus === 'unavailable') {
              e.tokenTotal = ana.tokenTotal;
              e.tokenStatus = ana.tokenStatus;
            }
          }
        });

        Object.values(analyticsMap).forEach(function (ana) {
          if (!ana) return;
          var e = ensureEntry(ana.runtime || ana.name, ana.name);
          if (!e || e.totalSessions > 0) return;
          e.totalSessions = knownCount(ana.totalSessions) ? ana.totalSessions : 0;
          e.matchedSessions = knownCount(ana.matchedSessions) ? ana.matchedSessions : 0;
          e.unmatchedSessions = knownCount(ana.unmatchedSessions) ? ana.unmatchedSessions : 0;
          e.unmatchedDirCount = knownCount(ana.unmatchedDirCount) ? ana.unmatchedDirCount : 0;
          e.unmatchedTopDirs = Array.isArray(ana.unmatchedTopDirs) ? ana.unmatchedTopDirs : [];
          if (ana.composition) {
            e.hasComposition = true;
            e.compMain = knownCount(ana.composition.main) ? ana.composition.main : 0;
            e.compConfirmedMain = knownCount(ana.composition.confirmedMain) ? ana.composition.confirmedMain : e.compMain;
            e.compDelegated = knownCount(ana.composition.delegated) ? ana.composition.delegated : 0;
            e.compAutomated = knownCount(ana.composition.automated) ? ana.composition.automated : 0;
            e.compUnknown = knownCount(ana.composition.unknown) ? ana.composition.unknown : 0;
            e.compImportedT3 = knownCount(ana.composition.importedT3) ? ana.composition.importedT3 : 0;
          }
          if (knownCount(ana.resumeReady) || knownCount(ana.readOnlyCount)) {
            e.hasResume = true;
            e.resumeReady = knownCount(ana.resumeReady) ? ana.resumeReady : 0;
            e.readOnlyCount = knownCount(ana.readOnlyCount) ? ana.readOnlyCount : 0;
          }
          if (knownCount(ana.recent30d)) e.recent30d = ana.recent30d;
          if (ana.latestMs) e.latestMs = Math.max(e.latestMs, ana.latestMs);
        });

        var agentEntries = Array.from(entryMap.values()).filter(function (e) {
          return e.totalSessions > 0 || e.matchedSessions > 0 || e.unmatchedSessions > 0;
        });
        agentEntries.sort(function (a, b) {
          if (sSort === 'main') return (b.compMain - a.compMain) || (b.totalSessions - a.totalSessions);
          if (sSort === 'tokens') return ((b.tokenTotal || 0) - (a.tokenTotal || 0)) || (b.totalSessions - a.totalSessions);
          if (sSort === 'recent') return (b.latestMs - a.latestMs) || (b.totalSessions - a.totalSessions);
          return (b.totalSessions - a.totalSessions) || (b.matchedSessions - a.matchedSessions) || String(a.label).localeCompare(String(b.label));
        });

        var totalReadable = ms && knownCount(ms.totalReadableSessions)
          ? ms.totalReadableSessions
          : agentEntries.reduce(function (s, e) { return s + e.totalSessions; }, 0);
        var totalMatched = ms && knownCount(ms.matchedSessions)
          ? ms.matchedSessions
          : agentEntries.reduce(function (s, e) { return s + e.matchedSessions; }, 0);
        var totalUnmatched = ms && knownCount(ms.unmatchedSessions)
          ? ms.unmatchedSessions
          : agentEntries.reduce(function (s, e) { return s + e.unmatchedSessions; }, 0);
        var totalUnmatchedDirs = ms && knownCount(ms.unmatchedDirCount)
          ? ms.unmatchedDirCount
          : agentEntries.reduce(function (s, e) { return s + e.unmatchedDirCount; }, 0);

        var hasComp = agentEntries.some(function (e) { return e.hasComposition; });
        var hasResume = agentEntries.some(function (e) { return e.hasResume; });
        var totalMain = agentEntries.reduce(function (s, e) { return s + e.compMain; }, 0);
        var totalConfirmedMain = agentEntries.reduce(function (s, e) { return s + e.compConfirmedMain; }, 0);
        var totalDelegated = agentEntries.reduce(function (s, e) { return s + e.compDelegated; }, 0);
        var totalAutomated = agentEntries.reduce(function (s, e) { return s + e.compAutomated; }, 0);
        var totalUnknown = agentEntries.reduce(function (s, e) { return s + e.compUnknown; }, 0);
        var totalImportedT3 = agentEntries.reduce(function (s, e) { return s + e.compImportedT3; }, 0);
        var totalResumeReady = agentEntries.reduce(function (s, e) { return s + e.resumeReady; }, 0);
        var totalReadOnly = agentEntries.reduce(function (s, e) { return s + e.readOnlyCount; }, 0);

        var t3Projects = projects.filter(function (p) {
          var m = p && p.metrics;
          return (m && Array.isArray(m.activeAgents) && m.activeAgents.some(function (a) { return normalizeAgentRuntime(a.runtime || a.label) === 't3'; }))
            || (m && knownCount(m.t3Imported) && m.t3Imported > 0)
            || (p && p.reportDetails && knownCount(p.reportDetails.t3Count) && p.reportDetails.t3Count > 0);
        });
        var t3AgentEntry = entryMap.get('t3') || null;
        var t3TotalCount = Math.max(totalImportedT3, t3AgentEntry ? t3AgentEntry.totalSessions : 0);

        var allUnmatchedDirs = [];
        agentEntries.forEach(function (e) {
          (e.unmatchedTopDirs || []).forEach(function (d) {
            if (!d || !d.label) return;
            allUnmatchedDirs.push({ runtime: e.runtime, label: e.label, dirLabel: d.label, count: d.count || 0, exists: d.exists !== false });
          });
        });
        allUnmatchedDirs.sort(function (a, b) { return b.count - a.count; });

        var allRecentSamples = [];
        projects.forEach(function (proj) {
          var recs = proj && proj.metrics && Array.isArray(proj.metrics.recentSessions) ? proj.metrics.recentSessions : [];
          recs.forEach(function (rs) {
            if (!rs) return;
            var rt = normalizeAgentRuntime(rs.runtime || rs.runtimeLabel);
            allRecentSamples.push({
              runtime: rt,
              runtimeLabel: canonicalAgentLabel(rt, rs.runtimeLabel),
              accountLabel: rs.accountLabel || '',
              projectId: proj.id,
              projectName: proj.name || proj.id,
              updatedAtMs: Number(rs.updatedAtMs) || 0,
              tokens: rs.tokens,
              tokenStatus: rs.tokenStatus,
              userTurns: rs.userTurns,
              userTurnsStatus: rs.userTurnsStatus
            });
          });
        });
        allRecentSamples.sort(function (a, b) { return b.updatedAtMs - a.updatedAtMs; });

        if (summaryEl) {
          var sumParts = [
            '整机可读 ' + totalReadable + ' 条 Session',
            '已归属工程 ' + totalMatched + ' 条',
            agentEntries.length + ' 个活跃 Agent'
          ];
          if (hasResume) sumParts.push('可 Resume 主会话 ' + totalResumeReady + ' 条');
          else if (totalMain > 0) sumParts.push('主会话 ' + totalMain + ' 条');
          if (totalUnmatched > 0) sumParts.push('未归属 ' + totalUnmatched + ' 条（' + totalUnmatchedDirs + ' 目录）');
          summaryEl.textContent = sumParts.join(' · ');
        }

        host.replaceChildren();
        if (!agentEntries.length && !projects.some(function (p) { return p && p.metrics && p.metrics.sessionCount > 0; })) {
          host.appendChild(createEl('p', 'digest-text', '暂未读取到可用的本机 Session 记录。'));
          return;
        }

        var bucketItems = [
          { key: ':all', badge: '全部', cls: 'accent', name: '全部 Session 总览', meta: totalReadable + ' 条可读 · ' + agentEntries.length + ' Agent' },
          { key: ':resume', badge: '续接', cls: 'high', name: '可 Resume 主会话', meta: hasResume ? (totalResumeReady + ' 可续接 · ' + totalReadOnly + ' 只读') : (totalMain + ' 主会话') },
          { key: ':automated', badge: '派生', cls: 'medium', name: '子代理与自动化', meta: hasComp ? ((totalDelegated + totalAutomated) + ' 条派生/定时') : '暂无细分统计' },
          { key: ':t3', badge: 'T3', cls: '', name: 'T3 导入与对账', meta: t3TotalCount + ' 条 · ' + t3Projects.length + ' 工程' },
          { key: ':unmatched', badge: '未归', cls: totalUnmatched > 0 ? 'medium' : '', name: '未归属散落会话', meta: totalUnmatched + ' 条 · ' + totalUnmatchedDirs + ' 目录' }
        ];

        var validSessionKeys = new Set(bucketItems.map(function (b) { return b.key; }).concat(agentEntries.map(function (e) { return 'agent:' + e.runtime; })));
        if (!selectedSessionKey || !validSessionKeys.has(selectedSessionKey)) {
          selectedSessionKey = ':all';
        }

        var workbench = createEl('div', 'agent-workbench');
        var rail = createEl('aside', 'agent-rail');
        rail.setAttribute('aria-label', 'Session 维度列表');
        rail.appendChild(createEl('div', 'agent-rail-title', 'Session 维度'));
        var railList = createEl('div', 'agent-rail-list');
        var stage = createEl('section', 'agent-stage');
        stage.id = 'session-stage';
        stage.setAttribute('aria-live', 'polite');

        function sortProjList(list) {
          var arr = list.slice();
          arr.sort(function (a, b) {
            var ma = (a.project && a.project.metrics) || a.metrics || {};
            var mb = (b.project && b.project.metrics) || b.metrics || {};
            var sa = knownCount(a.sessions) ? a.sessions : (Number(ma.sessionCount) || 0);
            var sb = knownCount(b.sessions) ? b.sessions : (Number(mb.sessionCount) || 0);
            var mna = knownCount(a.mainSessions) ? a.mainSessions : (Number(ma.mainSessions) || 0);
            var mnb = knownCount(b.mainSessions) ? b.mainSessions : (Number(mb.mainSessions) || 0);
            var ta = knownCount(a.tokens) ? a.tokens : (Number(ma.tokenTotal) || 0);
            var tb = knownCount(b.tokens) ? b.tokens : (Number(mb.tokenTotal) || 0);
            var ra = a.lastActiveAt || Number(ma.lastActiveAt) || 0;
            var rb = b.lastActiveAt || Number(mb.lastActiveAt) || 0;
            if (sSort === 'main') return (mnb - mna) || (sb - sa);
            if (sSort === 'tokens') return (tb - ta) || (sb - sa);
            if (sSort === 'recent') return (rb - ra) || (sb - sa);
            return (sb - sa) || (mnb - mna) || (rb - ra);
          });
          return arr;
        }

        function appendProjectMatrixCard(title, list) {
          var filteredList = list.filter(function (item) {
            var p = item.project || item;
            if (!p) return false;
            if (!q) return true;
            var hay = [p.name, (p.metrics && p.metrics.activeAgents || []).map(function (a) { return a.label + ' ' + a.runtime; }).join(' ')].join(' ').toLowerCase();
            return hay.indexOf(q) >= 0;
          });
          var card = createEl('div', 'agent-matrix-card');
          card.appendChild(createEl('h3', 'agent-matrix-title', title + '（' + filteredList.length + '）'));
          if (!filteredList.length) {
            card.appendChild(createEl('p', 'digest-text', '当前维度或筛选条件下暂无匹配工程。'));
            stage.appendChild(card);
            return;
          }
          var sortedList = sortProjList(filteredList).slice(0, 30);
          var maxSess = sortedList.reduce(function (m, it) {
            var p = it.project || it;
            var cnt = knownCount(it.sessions) ? it.sessions : (Number(p && p.metrics && p.metrics.sessionCount) || 0);
            return Math.max(m, cnt);
          }, 0) || 1;
          var matrix = createEl('div', 'agent-session-matrix');
          sortedList.forEach(function (item) {
            var p = item.project || item;
            var pm = p.metrics || {};
            var sCnt = knownCount(item.sessions) ? item.sessions : (knownCount(pm.sessionCount) ? pm.sessionCount : null);
            var mCnt = knownCount(item.mainSessions) ? item.mainSessions : (knownCount(pm.mainSessions) ? pm.mainSessions : null);
            var impCnt = knownCount(item.imported) ? item.imported : (knownCount(pm.t3Imported) ? pm.t3Imported : null);
            var tokVal = knownCount(item.tokens) && item.tokenStatus !== 'unavailable' ? item.tokens
              : (knownCount(pm.tokenTotal) && pm.tokenStatus && pm.tokenStatus !== 'unavailable' ? pm.tokenTotal : null);
            var tokStat = item.tokenStatus && item.tokenStatus !== 'unavailable' ? item.tokenStatus : (pm.tokenStatus || 'unavailable');

            var cell = createEl('article', 'agent-proj-cell');
            var head = createEl('div', 'agent-proj-head');
            var left = createEl('div', 'agent-proj-head-left');
            var pBtn = createEl('button', 'agent-proj-btn', p.name || p.id);
            pBtn.type = 'button';
            pBtn.addEventListener('click', function () { openProjectDetail(p.id); });
            left.appendChild(pBtn);
            head.appendChild(left);

            var badges = createEl('div', 'chips');
            var sc = p.priority && p.priority.score;
            if (knownCount(sc)) badges.appendChild(createEl('span', 'pill ' + (sc >= 65 ? 'high' : sc >= 40 ? 'medium' : ''), sc + ' 分'));
            if (sCnt !== null) badges.appendChild(createEl('span', 'pill accent', sCnt + ' 会话'));
            head.appendChild(badges);
            cell.appendChild(head);

            var stats = createEl('div', 'agent-proj-stats');
            if (mCnt !== null) stats.appendChild(createEl('span', '', '主会话 ' + mCnt));
            if (impCnt !== null && impCnt > 0) stats.appendChild(createEl('span', '', 'T3 ' + impCnt));
            if (tokVal !== null && tokStat !== 'unavailable') stats.appendChild(createEl('span', '', fmtTokens({ tokenTotal: tokVal, tokenStatus: tokStat })));
            if (pm.lastActiveAt) stats.appendChild(createEl('span', '', fmtDate(pm.lastActiveAt)));
            if (stats.childElementCount > 0) cell.appendChild(stats);

            if (sCnt !== null && sCnt > 0) {
              var bar = createEl('div', 'agent-bar');
              var fill = createEl('div', 'agent-bar-fill');
              fill.style.width = Math.max(6, Math.round((sCnt / maxSess) * 100)) + '%';
              bar.appendChild(fill);
              cell.appendChild(bar);
            }
            matrix.appendChild(cell);
          });
          card.appendChild(matrix);
          if (filteredList.length > 30) {
            card.appendChild(createEl('p', 'digest-text', '已展示前 30 个高频工程（共 ' + filteredList.length + ' 个），可用上方搜索框定位其余工程。'));
          }
          stage.appendChild(card);
        }

        function appendUnmatchedDirsCard(title, dirs) {
          var filteredDirs = dirs.filter(function (d) {
            if (!q) return true;
            return (d.dirLabel + ' ' + d.label).toLowerCase().indexOf(q) >= 0;
          });
          if (!filteredDirs.length) return;
          var card = createEl('div', 'agent-matrix-card');
          card.appendChild(createEl('h3', 'agent-matrix-title', title + '（' + filteredDirs.length + ' 个高频目录样本）'));
          var grid = createEl('div', 'agent-account-matrix');
          filteredDirs.slice(0, 18).forEach(function (d) {
            var cell = createEl('div', 'agent-acc-cell');
            var top = createEl('div', 'agent-acc-top');
            top.appendChild(createEl('span', 'agent-acc-name', d.dirLabel));
            top.appendChild(createEl('span', '', d.count + ' 条'));
            cell.appendChild(top);
            var sub = createEl('div', 'chips');
            sub.appendChild(createEl('span', 'pill accent', d.label));
            sub.appendChild(createEl('span', 'pill ' + (d.exists ? 'medium' : ''), d.exists ? '目录存在' : '历史目录'));
            cell.appendChild(sub);
            grid.appendChild(cell);
          });
          card.appendChild(grid);
          stage.appendChild(card);
        }

        function appendRecentSamplesCard(samples) {
          var filteredSamples = samples.filter(function (s) {
            if (!q) return true;
            return (s.projectName + ' ' + s.runtimeLabel + ' ' + s.accountLabel).toLowerCase().indexOf(q) >= 0;
          }).slice(0, 12);
          if (!filteredSamples.length) return;
          var card = createEl('div', 'agent-matrix-card');
          card.appendChild(createEl('h3', 'agent-matrix-title', '近期活跃会话样本（脱敏摘要 · ' + filteredSamples.length + '）'));
          var grid = createEl('div', 'agent-cap-matrix');
          filteredSamples.forEach(function (s) {
            var cell = createEl('div', 'agent-cap-cell');
            var head = createEl('div', 'agent-cap-cell-head');
            head.appendChild(createAgentGraphic(s.runtime, s.runtimeLabel, 'rail'));
            var pb = createEl('button', 'agent-proj-btn agent-cap-cell-name', s.projectName);
            pb.type = 'button';
            pb.addEventListener('click', function () { openProjectDetail(s.projectId); });
            head.appendChild(pb);
            cell.appendChild(head);
            var stats = createEl('div', 'agent-proj-stats');
            stats.appendChild(createEl('span', '', s.runtimeLabel));
            if (s.updatedAtMs) stats.appendChild(createEl('span', '', fmtDate(s.updatedAtMs)));
            if (knownCount(s.tokens) && s.tokenStatus !== 'unavailable') stats.appendChild(createEl('span', '', fmtTokens({ tokenTotal: s.tokens, tokenStatus: s.tokenStatus })));
            if (knownCount(s.userTurns) && s.userTurnsStatus !== 'unavailable') stats.appendChild(createEl('span', '', '用户输入 ' + s.userTurns));
            if (s.accountLabel) stats.appendChild(createEl('span', '', s.accountLabel));
            cell.appendChild(stats);
            grid.appendChild(cell);
          });
          card.appendChild(grid);
          stage.appendChild(card);
        }

        function renderSessionStage(key) {
          stage.replaceChildren();

          if (key.indexOf('agent:') === 0) {
            var rt = key.slice(6);
            var entry = agentEntries.find(function (e) { return e.runtime === rt; }) || agentEntries[0];
            if (!entry) return;

            var hCard = createEl('div', 'agent-stage-card');
            var hRow = createEl('div', 'agent-stage-head');
            var tw = createEl('div', 'agent-stage-title');
            tw.appendChild(createAgentGraphic(entry.runtime, entry.label, 'stage'));
            tw.appendChild(createEl('h2', '', entry.label + ' · Session 分析'));
            tw.appendChild(createEl('span', 'pill accent', entry.totalSessions + ' 条本机可读'));
            hRow.appendChild(tw);

            var acts = createEl('div', 'toolbar-group');
            var synthSessBtn = createEl('button', 'btn primary', '从当前 Session 生成 Skill / Workflow / BOT');
            synthSessBtn.type = 'button';
            synthSessBtn.id = 'btn-synthesize-session';
            synthSessBtn.addEventListener('click', function () {
              openSynthesisWorkbench({
                stage: stage,
                afterEl: hCard,
                scopeKind: 'agent',
                runtime: entry.runtime,
                label: entry.label + ' Session'
              });
            });
            acts.appendChild(synthSessBtn);
            var goAg = createEl('button', 'btn', '在 Agent 视角查看');
            goAg.type = 'button';
            goAg.addEventListener('click', function () { openAgentCard(entry.runtime); });
            acts.appendChild(goAg);
            if (entry.projects.length > 0) {
              var fltPr = createEl('button', 'btn', '在工程视角筛选');
              fltPr.type = 'button';
              fltPr.addEventListener('click', function () {
                agentFilterBy = entry.runtime;
                var sel = document.getElementById('agent-project-filter');
                if (sel) sel.value = entry.runtime;
                showView('projects');
                renderProjects();
              });
              acts.appendChild(fltPr);
            }
            hRow.appendChild(acts);
            hCard.appendChild(hRow);

            var rDenom = entry.resumeReady + entry.readOnlyCount;
            var rPct = entry.hasResume && rDenom > 0 ? Math.round((entry.resumeReady / rDenom) * 100) : null;
            var kpi = createEl('div', 'metrics-grid');
            [
              ['可读 / 已归属', entry.totalSessions + ' 条 / ' + entry.matchedSessions + ' 归属'],
              ['主会话（人工确认）', entry.hasComposition ? (entry.compMain + ' 条（确认 ' + entry.compConfirmedMain + '）') : (entry.compMain + ' 条')],
              ['Resume 可接管率', entry.hasResume ? (entry.resumeReady + ' 可续接 / ' + entry.readOnlyCount + ' 只读' + (rPct !== null ? '（' + rPct + '%）' : '')) : '暂无细分统计'],
              ['未归属 / 近30天', (entry.unmatchedSessions > 0 ? (entry.unmatchedSessions + ' 条（' + entry.unmatchedDirCount + ' 目录）') : '0 未归属') + (entry.recent30d > 0 ? ' · 近30天 ' + entry.recent30d : '')]
            ].forEach(function (pair) {
              var bx = createEl('div', 'metric-box');
              bx.appendChild(createEl('div', 'metric-label', pair[0]));
              bx.appendChild(createEl('div', 'metric-val', pair[1]));
              kpi.appendChild(bx);
            });
            hCard.appendChild(kpi);
            if (entry.hasComposition) {
              appendCompositionVisuals(hCard, entry.compMain, entry.compDelegated, entry.compAutomated, entry.compUnknown);
            }
            stage.appendChild(hCard);

            appendProjectMatrixCard(entry.label + ' 关联工程 × Session 矩阵', entry.projects);
            appendUnmatchedDirsCard(
              entry.label + ' 未归属工作目录',
              (entry.unmatchedTopDirs || []).map(function (d) { return { runtime: entry.runtime, label: entry.label, dirLabel: d.label, count: d.count || 0, exists: d.exists !== false }; })
            );
            appendRecentSamplesCard(allRecentSamples.filter(function (s) { return s.runtime === entry.runtime; }));
            return;
          }

          var meta = bucketItems.find(function (b) { return b.key === key; }) || bucketItems[0];
          var card = createEl('div', 'agent-stage-card');
          var head = createEl('div', 'agent-stage-head');
          var tWrap = createEl('div', 'agent-stage-title');
          tWrap.appendChild(createEl('span', 'cap-kind-badge stage' + (meta.cls ? ' ' + meta.cls : ''), meta.badge));
          tWrap.appendChild(createEl('h2', '', meta.name));
          tWrap.appendChild(createEl('span', 'pill accent', meta.meta));
          head.appendChild(tWrap);
          var bucketActs = createEl('div', 'toolbar-group');
          var synthBucketBtn = createEl('button', 'btn primary', '从当前 Session 生成 Skill / Workflow / BOT');
          synthBucketBtn.type = 'button';
          synthBucketBtn.id = 'btn-synthesize-session';
          synthBucketBtn.addEventListener('click', function () {
            openSynthesisWorkbench({
              stage: stage,
              afterEl: card,
              scopeKind: 'session-bucket',
              bucketKey: key,
              label: meta.name
            });
          });
          bucketActs.appendChild(synthBucketBtn);
          head.appendChild(bucketActs);
          card.appendChild(head);

          var gDenom = totalResumeReady + totalReadOnly;
          var gPct = hasResume && gDenom > 0 ? Math.round((totalResumeReady / gDenom) * 100) : null;
          var kpiPairs = key === ':resume' ? [
            ['可 Resume 主会话', hasResume ? (totalResumeReady + ' 条') : '暂无细分统计'],
            ['人工确认主会话', hasComp ? (totalConfirmedMain + ' / ' + totalMain + ' 条') : (totalMain + ' 条')],
            ['只读归档会话', hasResume ? (totalReadOnly + ' 条') : '暂无细分统计'],
            ['整机可续接率', gPct !== null ? (gPct + '%') : '暂无统计']
          ] : key === ':automated' ? [
            ['子代理 / 委派', hasComp ? (totalDelegated + ' 条') : '暂无细分统计'],
            ['自动化 / Exec', hasComp ? (totalAutomated + ' 条') : '暂无细分统计'],
            ['未分类 / 其他', hasComp ? (totalUnknown + ' 条') : '暂无细分统计'],
            ['涉及 Agent', agentEntries.filter(function (e) { return (e.compDelegated + e.compAutomated) > 0; }).length + ' 个']
          ] : key === ':t3' ? [
            ['T3 相关/导入会话', t3TotalCount + ' 条'],
            ['关联工程数', t3Projects.length + ' 个'],
            ['已归属会话总盘', totalMatched + ' 条'],
            ['整机可读总盘', totalReadable + ' 条']
          ] : key === ':unmatched' ? [
            ['整机未归属会话', totalUnmatched + ' 条'],
            ['未归属目录数', totalUnmatchedDirs + ' 个'],
            ['已归属工程会话', totalMatched + ' 条'],
            ['涉及 Agent', agentEntries.filter(function (e) { return e.unmatchedSessions > 0; }).length + ' 个']
          ] : [
            ['整机可读 Session', totalReadable + ' 条'],
            ['已归属工程 / 未归属', totalMatched + ' 归属 / ' + totalUnmatched + ' 未归属'],
            ['可 Resume / 人工确认', hasResume ? (totalResumeReady + ' 可续接 · 确认 ' + totalConfirmedMain) : (totalMain + ' 主会话')],
            ['跨 Agent / T3 对账', (ms && knownCount(ms.multiAgentProjectCount) ? ms.multiAgentProjectCount : 0) + ' 多 Agent 工程 · ' + t3TotalCount + ' T3']
          ];
          var kGrid = createEl('div', 'metrics-grid');
          kpiPairs.forEach(function (pair) {
            var bx = createEl('div', 'metric-box');
            bx.appendChild(createEl('div', 'metric-label', pair[0]));
            bx.appendChild(createEl('div', 'metric-val', pair[1]));
            kGrid.appendChild(bx);
          });
          card.appendChild(kGrid);
          if (hasComp) {
            appendCompositionVisuals(card, totalMain, totalDelegated, totalAutomated, totalUnknown);
          }
          stage.appendChild(card);

          // Agent × Session matrix for the chosen bucket
          var shownAgents = agentEntries.filter(function (e) {
            if (q && (e.label + ' ' + e.runtime).toLowerCase().indexOf(q) < 0) return false;
            if (key === ':resume') return e.resumeReady > 0 || e.compMain > 0;
            if (key === ':automated') return (e.compDelegated + e.compAutomated) > 0;
            if (key === ':t3') return e.runtime === 't3' || e.compImportedT3 > 0;
            if (key === ':unmatched') return e.unmatchedSessions > 0;
            return true;
          });
          var agMatCard = createEl('div', 'agent-matrix-card');
          agMatCard.appendChild(createEl('h3', 'agent-matrix-title', 'Agent × Session 分布矩阵（' + shownAgents.length + '）'));
          if (!shownAgents.length) {
            agMatCard.appendChild(createEl('p', 'digest-text', '当前维度下暂无匹配的 Agent 会话记录。'));
          } else {
            var maxVal = shownAgents.reduce(function (m, e) {
              var v = key === ':resume' ? (e.resumeReady || e.compMain)
                : key === ':automated' ? (e.compDelegated + e.compAutomated)
                : key === ':unmatched' ? e.unmatchedSessions
                : e.totalSessions;
              return Math.max(m, v);
            }, 0) || 1;
            var agMatrix = createEl('div', 'agent-session-matrix');
            shownAgents.forEach(function (e) {
              var focusVal = key === ':resume' ? (e.resumeReady || e.compMain)
                : key === ':automated' ? (e.compDelegated + e.compAutomated)
                : key === ':unmatched' ? e.unmatchedSessions
                : e.totalSessions;
              var cell = createEl('article', 'agent-proj-cell');
              var cHead = createEl('div', 'agent-proj-head');
              var left = createEl('div', 'agent-proj-head-left');
              left.appendChild(createAgentGraphic(e.runtime, e.label, 'rail'));
              var btn = createEl('button', 'agent-proj-btn', e.label);
              btn.type = 'button';
              btn.addEventListener('click', function () { focusSessionItem('agent:' + e.runtime); });
              left.appendChild(btn);
              cHead.appendChild(left);
              var bdg = createEl('div', 'chips');
              bdg.appendChild(createEl('span', 'pill accent', focusVal + ' 条'));
              cHead.appendChild(bdg);
              cell.appendChild(cHead);

              var st = createEl('div', 'agent-proj-stats');
              st.appendChild(createEl('span', '', '归属 ' + e.matchedSessions));
              if (e.hasComposition) st.appendChild(createEl('span', '', '主 ' + e.compMain + ' / 子 ' + e.compDelegated + ' / 自动 ' + e.compAutomated));
              if (e.hasResume) st.appendChild(createEl('span', '', '续接 ' + e.resumeReady + ' / 只读 ' + e.readOnlyCount));
              if (e.unmatchedSessions > 0) st.appendChild(createEl('span', '', '未归属 ' + e.unmatchedSessions + '（' + e.unmatchedDirCount + ' 目录）'));
              cell.appendChild(st);

              var bar = createEl('div', 'agent-bar');
              var fill = createEl('div', 'agent-bar-fill');
              fill.style.width = Math.max(6, Math.round((focusVal / maxVal) * 100)) + '%';
              bar.appendChild(fill);
              cell.appendChild(bar);
              agMatrix.appendChild(cell);
            });
            agMatCard.appendChild(agMatrix);
          }
          stage.appendChild(agMatCard);

          if (key === ':unmatched') {
            appendUnmatchedDirsCard('整机未归属工作目录矩阵', allUnmatchedDirs);
          } else if (key === ':t3') {
            appendProjectMatrixCard('T3 关联工程 × Session 矩阵', t3Projects);
          } else {
            var activeProjs = projects.filter(function (p) { return p && p.metrics && p.metrics.sessionCount > 0; });
            appendProjectMatrixCard('工程 Session 密度矩阵', activeProjs);
            if (key === ':all' && allUnmatchedDirs.length > 0) {
              appendUnmatchedDirsCard('整机未归属工作目录矩阵', allUnmatchedDirs);
            }
            if (key === ':all' || key === ':resume') {
              appendRecentSamplesCard(allRecentSamples);
            }
          }
        }

        function focusSessionItem(key) {
          selectedSessionKey = key || ':all';
          Array.from(railList.querySelectorAll('.agent-rail-item')).forEach(function (el) {
            el.setAttribute('aria-pressed', String(el.dataset.sessionKey === selectedSessionKey));
          });
          renderSessionStage(selectedSessionKey);
        }

        bucketItems.forEach(function (b) {
          var btn = createEl('button', 'agent-rail-item');
          btn.type = 'button';
          btn.dataset.sessionKey = b.key;
          btn.setAttribute('aria-pressed', String(selectedSessionKey === b.key));
          btn.appendChild(createEl('span', 'cap-kind-badge' + (b.cls ? ' ' + b.cls : ''), b.badge));
          var tw = createEl('span', 'agent-rail-text');
          tw.appendChild(createEl('span', 'agent-rail-name', b.name));
          tw.appendChild(createEl('span', 'agent-rail-meta', b.meta));
          btn.appendChild(tw);
          btn.addEventListener('click', function () { focusSessionItem(b.key); });
          railList.appendChild(btn);
        });

        if (agentEntries.length > 0) {
          var hr = createEl('hr', 'agent-rail-divider');
          hr.setAttribute('aria-hidden', 'true');
          railList.appendChild(hr);
          agentEntries.forEach(function (e) {
            var k = 'agent:' + e.runtime;
            var btn = createEl('button', 'agent-rail-item');
            btn.type = 'button';
            btn.dataset.sessionKey = k;
            btn.setAttribute('aria-pressed', String(selectedSessionKey === k));
            btn.appendChild(createAgentGraphic(e.runtime, e.label, 'rail'));
            var tw = createEl('span', 'agent-rail-text');
            tw.appendChild(createEl('span', 'agent-rail-name', e.label));
            var metaTxt = e.totalSessions + ' 会话' + (e.unmatchedSessions > 0 ? ' · ' + e.unmatchedSessions + ' 未归属' : (e.projects.length ? ' · ' + e.projects.length + ' 工程' : ''));
            tw.appendChild(createEl('span', 'agent-rail-meta', metaTxt));
            btn.appendChild(tw);
            btn.addEventListener('click', function () { focusSessionItem(k); });
            railList.appendChild(btn);
          });
        }

        rail.appendChild(railList);
        workbench.appendChild(rail);
        workbench.appendChild(stage);
        host.appendChild(workbench);

        focusSessionItem(selectedSessionKey);
      }

      function botDirectoryRows(entries) {
        var projects = new Map((payload.projects || []).map(function (project) { return [project.id, project]; }));
        var rows = new Map();
        var newRow = function (key, bot, kind) {
          if (!rows.has(key)) rows.set(key, { key: key, bot: bot, kind: kind, confirmed: new Map(), recommended: new Map(), planned: new Map() });
          return rows.get(key);
        };
        (payload.bots || []).forEach(function (bot) {
          if (bot.ref) newRow(bot.ref.id, bot, 'existing');
        });
        (payload.discoveredBots || []).forEach(function (bot) {
          var installed = installedDiscoveredBot(bot);
          var row = installed ? rows.get(installed.ref.id) : newRow(':discovered:' + bot.id, bot, 'discovered');
          row.discovery = bot;
          (bot.projectIds || []).forEach(function (projectId) {
            var project = projects.get(projectId);
            var draft = draftMap.get(projectId);
            var matched = (bot.matchedRoots || []).filter(function (root) { return root.projectId === projectId; });
            if (project) row.recommended.set(projectId, {
              name: project.name, scanId: projectId, reason: bot.reason,
              paths: matched.map(function (root) { return root.rootPath; }),
              choice: draft ? discoveredChoice(project, bot, draft.rootPaths) : ''
            });
          });
        });
        function starterRow(id) {
          var profile = starterProfile(id);
          if (!profile) return null;
          var prior = starterBot(id);
          var row = prior ? rows.get(prior.ref.id) : newRow('starter:' + id, profile, 'starter');
          if (row) row.starterProfile = profile;
          return row;
        }
        function addConfirmed(entry, project, scanId) {
          if (!entry || !project.id) return;
          var previous = entry.confirmed.get(project.id);
          var role = (previous && previous.role === 'owner') || project.role === 'owner' ? 'owner' : 'participant';
          entry.confirmed.set(project.id, { id: project.id, name: project.name, scanId: scanId || (previous && previous.scanId), role: role });
        }
        (payload.botBindings || []).forEach(function (binding) {
          var entry = binding.botRef && rows.get(binding.botRef.id);
          (binding.projects || []).forEach(function (project) {
            var scanId = (project.scanProjectIds || []).find(function (id) { return projects.has(id); });
            addConfirmed(entry, project, scanId);
          });
        });
        projects.forEach(function (project) {
          (project.existingProjects || []).forEach(function (registered) {
            (registered.bots || []).forEach(function (bot) {
              addConfirmed(bot.ref && rows.get(bot.ref.id), { id: registered.id, name: registered.name, role: bot.role }, project.id);
            });
          });
          var explicit = project.recommendedBot;
          if (explicit && explicit.botRef && ['analysis', 'path', 'name'].includes(explicit.matchKind)) {
            var saved = rows.get(explicit.botRef.id);
            if (saved && !Array.from(saved.confirmed.values()).some(function (known) { return known.scanId === project.id; })) {
              saved.recommended.set(project.id, { name: project.name, scanId: project.id, reason: explicit.reason, choice: saved.key });
            }
          }
          starterRecommendations(project).forEach(function (recommendation) {
            var entry = starterRow(recommendation.profileId);
            if (entry) entry.recommended.set(project.id, {
              name: project.name,
              scanId: project.id,
              reason: (recommendation.evidence || []).join('、'),
              choice: ':starter:' + recommendation.profileId
            });
          });
        });
        entries.forEach(function (entry) {
          var project = projects.get(entry.projectId);
          var row = entry.botRef ? rows.get(entry.botRef.id) : entry.starterProfileId ? starterRow(entry.starterProfileId)
            : entry.discoveredBotId ? rows.get(':discovered:' + entry.discoveredBotId) : null;
          if (entry.createBot && project) row = newRow('dedicated:' + project.id, project.recommendedBotProfile || { name: project.name + ' BOT' }, 'dedicated');
          if (row && project) row.planned.set(project.id, {
            name: project.name,
            scanId: project.id,
            choice: entry.botRef ? entry.botRef.id : entry.starterProfileId ? ':starter:' + entry.starterProfileId
              : entry.discoveredBotId ? ':discovered:' + entry.discoveredBotId : ':create-bot'
          });
        });
        return Array.from(rows.values());
      }

      function chooseRosterProject(row, project, status, checked) {
        var draft = draftMap.get(project.scanId);
        if (!draft || !draft.rootPaths.size) return;
        draft.checked = checked;
        if (!checked) return;
        draft.botChoice = project.choice || row.key;
        draft.botChoiceExplicit = true;
        if (status === 'confirmed' && project.id) {
          var candidate = (payload.projects || []).find(function (p) { return p.id === project.scanId; });
          var compatible = candidate && (candidate.existingProjects || []).some(function (p) { return p.id === project.id; });
          var exact = candidate && (candidate.roots || []).filter(function (root) { return draft.rootPaths.has(root.path); })
            .flatMap(function (root) { return root.existingProjects || []; });
          if (compatible && (!exact.length || exact.some(function (p) { return p.id === project.id; }))) {
            draft.existingProjectId = project.id;
          }
        }
      }

      function createRosterSelection(row, project, status) {
        if (staticSnapshot || !project.scanId) return null;
        if (status === 'recommended' && row.discovery && !project.choice) return null;
        var draft = draftMap.get(project.scanId);
        if (!draft || !draft.rootPaths.size) return null;
        var planned = row.planned.has(project.scanId);
        if (status === 'planned' && (row.recommended.has(project.scanId)
          || Array.from(row.confirmed.values()).some(function (known) { return known.scanId === project.scanId; }))) return null;
        var action = createEl('input');
        action.type = 'checkbox';
        action.setAttribute('aria-label', '选择 ' + project.name + ' 给 ' + row.bot.name);
        action.dataset.focusKey = row.key + ':' + status + ':' + (project.id || project.scanId);
        action.checked = planned && (status !== 'confirmed' || draft.existingProjectId === project.id);
        action.disabled = importing;
        action.addEventListener('change', function () {
          chooseRosterProject(row, project, status, action.checked);
          renderProjects();
        });
        return action;
      }

      function renderBotDirectory(entries) {
        var rows = botDirectoryRows(entries);
        var host = document.getElementById('bot-directory');
        var filter = document.getElementById('bot-filter').value;
        var focused = document.activeElement;
        var focusKey = host.contains(focused) && focused.dataset ? (focused.dataset.focusKey || '') : '';
        var existing = rows.filter(function (row) { return row.kind === 'existing'; }).length;
        var suggested = rows.filter(function (row) { return row.kind === 'starter' && row.recommended.size; }).length;
        var discovered = rows.filter(function (row) { return row.kind === 'discovered' && row.discovery.configAvailable && !row.discovery.alreadyImportedBotId; }).length;
        var discoveredRecords = rows.filter(function (row) { return row.kind === 'discovered' && !row.discovery.configAvailable; }).length;
        var plannedNew = rows.filter(function (row) { return ['starter', 'dedicated'].includes(row.kind) && row.planned.size; }).length;
        var plannedImports = rows.filter(function (row) { return row.kind === 'discovered' && row.planned.size; }).length;
        var plannedExisting = rows.filter(function (row) { return row.kind === 'existing' && row.planned.size; }).length;
        var dbs = payload.discoveredBotSources && typeof payload.discoveredBotSources === 'object' ? payload.discoveredBotSources : null;
        var detectedSources = (dbs && Array.isArray(dbs.sources) ? dbs.sources : []).filter(function (s) {
          return s && s.status !== 'not_detected';
        });
        var sourceRows = detectedSources.map(function (s) {
          return { key: 'source:' + s.id, kind: 'discovered-source', source: s };
        });
        var external = externalBotTotals(detectedSources);
        var summaryText = '目标资料库已有 ' + existing + ' 个 BOT · ' + suggested + ' 个建议新增共享角色' +
          (external.sources ? ' · ' + external.sources + ' 个本机来源，' + external.selectable + ' 个 BOT 可导入' : '') +
          (discovered || discoveredRecords ? ' · ' + discovered + ' 份可导入配置' : '') +
          (discoveredRecords ? ' · ' + discoveredRecords + ' 条本机 BOT 名录' : '') + ' · ' + plannedNew + ' 个计划新建 · ' +
          plannedExisting + ' 个计划复用' + (plannedImports ? ' · ' + plannedImports + ' 个计划导入并复用' : '');
        document.getElementById('bot-directory-summary').textContent = summaryText;
        var statuses = [
          ['confirmed', '已绑定工程', '已绑定'],
          ['recommended', '推荐工程', '推荐'],
          ['planned', '本次选中的工程', '本次选中']
        ];
        var visible = filter === 'discovered' ? [] : rows.filter(function (row) {
          if (filter === 'confirmed') return row.kind === 'existing';
          return filter === 'all' || row[filter].size;
        });
        var visibleSources = (filter === 'all' || filter === 'discovered') ? sourceRows : [];

        var totalAssoc = function (r) {
          var ids = new Set();
          [r.confirmed, r.recommended, r.planned].forEach(function (m) {
            m.forEach(function (p, k) { ids.add(p.scanId || k); });
          });
          return ids.size;
        };

        visible.sort(function (a, b) {
          var aActive = (totalAssoc(a) > 0 || a.kind !== 'existing') ? 0 : 1;
          var bActive = (totalAssoc(b) > 0 || b.kind !== 'existing') ? 0 : 1;
          if (aActive !== bActive) return aActive - bActive;
          return (b.planned.size - a.planned.size)
            || (b.confirmed.size - a.confirmed.size)
            || (b.recommended.size - a.recommended.size)
            || String((a.bot && a.bot.name) || '').localeCompare(String((b.bot && b.bot.name) || ''));
        });

        host.replaceChildren();
        if (!visible.length && !visibleSources.length) {
          host.appendChild(createEl('p', 'digest-text', '当前没有符合筛选条件的 BOT。'));
          if (focusKey) document.getElementById('bot-filter').focus();
          return;
        }

        var allRailKeys = visible.map(function (r) { return r.key; }).concat(visibleSources.map(function (s) { return s.key; }));
        if (!selectedBotKey || !allRailKeys.includes(selectedBotKey)) {
          selectedBotKey = allRailKeys[0];
        }

        var projById = new Map((payload.projects || []).map(function (p) { return [p.id, p]; }));
        var workbench = createEl('div', 'agent-workbench');
        var rail = createEl('aside', 'agent-rail');
        rail.setAttribute('aria-label', '本机 BOT 列表');
        rail.appendChild(createEl('div', 'agent-rail-title', '本机 BOT（' + allRailKeys.length + '）'));

        var railSearch = null;
        if (allRailKeys.length > 8) {
          railSearch = createEl('input', 'rail-search');
          railSearch.type = 'search';
          railSearch.id = 'bot-rail-search';
          railSearch.placeholder = '筛选 BOT 名称…';
          railSearch.value = botRailQuery;
          railSearch.setAttribute('aria-label', '在左侧列表中筛选 BOT');
          rail.appendChild(railSearch);
        } else {
          botRailQuery = '';
        }

        var railList = createEl('div', 'agent-rail-list');
        var stage = createEl('section', 'agent-stage');
        stage.id = 'bot-stage';
        stage.setAttribute('aria-live', 'polite');

        var botTypeLabel = function (row) {
          return row.kind === 'existing' ? (row.bot.starterProfileId ? '已有共享 BOT' : '已有 BOT')
            : row.kind === 'starter' ? '本机共享角色' : row.kind === 'discovered'
              ? (row.bot.configAvailable && !row.bot.alreadyImportedBotId ? '可导入配置' : '档案参考') : '计划新建专属';
        };

        var collectLinkedCapAgents = function (row) {
          var out = { linkedRts: new Set(), capAgents: [] };
          [row.confirmed, row.recommended, row.planned].forEach(function (m) {
            m.forEach(function (proj) {
              var pObj = projById.get(proj.scanId || proj.id);
              ((pObj && pObj.metrics && pObj.metrics.activeAgents) || []).forEach(function (ag) {
                var rt = normalizeAgentRuntime(ag && (ag.runtime || ag.label));
                if (rt) out.linkedRts.add(rt);
              });
            });
          });
          if (payload.agentCapabilities && Array.isArray(payload.agentCapabilities.agents)) {
            out.capAgents = payload.agentCapabilities.agents.filter(function (a) {
              return !a.isSharedPool && out.linkedRts.has(a.runtime) && (a.counts.skills + a.counts.workflows + a.counts.mcpServers + a.counts.plugins) > 0;
            });
          }
          return out;
        };

        function renderBotStage(row) {
          stage.replaceChildren();
          if (!row) return;

          var type = botTypeLabel(row);
          var sourceLabel = botSourceLabel(row.discovery || row.bot) ||
            (row.kind === 'dedicated' ? '工程发现生成' : row.kind === 'existing' ? '当前资料库' : '');
          var linkedCaps = collectLinkedCapAgents(row);

          // 1. BOT Header + 4 KPI Tiles
          var headerCard = createEl('div', 'agent-stage-card');
          var headRow = createEl('div', 'agent-stage-head');
          var titleWrap = createEl('div', 'agent-stage-title');
          titleWrap.appendChild(createBotGraphic(row.bot, 'stage'));
          titleWrap.appendChild(createEl('h2', '', (row.bot && row.bot.name) || '未命名 BOT'));
          titleWrap.appendChild(createEl('span', 'pill ' + (row.kind === 'starter' ? 'high' : row.kind === 'dedicated' ? 'medium' : 'accent'), type));
          if (sourceLabel) titleWrap.appendChild(createEl('span', 'pill', sourceLabel));
          headRow.appendChild(titleWrap);

          if (row.recommended.size > 0 && !staticSnapshot) {
            var candidates = Array.from(row.recommended.values()).filter(function (project) {
              var draft = draftMap.get(project.scanId);
              return draft && draft.rootPaths.size && (!row.discovery || project.choice);
            });
            if (candidates.length > 1) {
              var selectAll = createEl('button', 'btn', '选择全部 ' + candidates.length + ' 个可导入推荐工程');
              selectAll.type = 'button';
              selectAll.dataset.focusKey = row.key + ':select-recommended';
              selectAll.disabled = importing || candidates.every(function (project) { return row.planned.has(project.scanId); });
              selectAll.addEventListener('click', function () {
                candidates.forEach(function (project) { chooseRosterProject(row, project, 'recommended', true); });
                renderProjects();
              });
              var actions = createEl('div', 'toolbar-group');
              actions.appendChild(selectAll);
              headRow.appendChild(actions);
            }
          }
          headerCard.appendChild(headRow);

          var kpiGrid = createEl('div', 'metrics-grid');
          [
            ['已绑定工程', row.confirmed.size ? (row.confirmed.size + ' 个') : '0 个'],
            ['推荐工程', row.recommended.size ? (row.recommended.size + ' 个') : '0 个'],
            ['本次选中导入', row.planned.size ? (row.planned.size + ' 个') : '0 个'],
            ['关联执行 Agent', linkedCaps.capAgents.length ? linkedCaps.capAgents.map(function (a) { return a.name; }).join('、') : (linkedCaps.linkedRts.size ? (linkedCaps.linkedRts.size + ' 个') : '暂无')]
          ].forEach(function (pair) {
            var box = createEl('div', 'metric-box');
            box.appendChild(createEl('div', 'metric-label', pair[0]));
            box.appendChild(createEl('div', 'metric-val', pair[1]));
            kpiGrid.appendChild(box);
          });
          headerCard.appendChild(kpiGrid);
          stage.appendChild(headerCard);

          // 2. Project Ownership Matrix (confirmed / recommended / planned)
          var projCard = createEl('div', 'agent-matrix-card');
          var anyProjects = row.confirmed.size || row.recommended.size || row.planned.size;
          if (!anyProjects) {
            projCard.appendChild(createEl('h3', 'agent-matrix-title', '工程归属矩阵（0）'));
            projCard.appendChild(createEl('p', 'digest-text', '当前扫描目录中暂无与该 BOT 关联的工程。'));
          } else {
            statuses.forEach(function (entry) {
              var items = row[entry[0]];
              if (!items.size) return;
              projCard.appendChild(createEl('h3', 'agent-matrix-title', entry[1] + '（' + items.size + '）'));
              var matrix = createEl('div', 'agent-session-matrix');
              items.forEach(function (project) {
                var cell = createEl('article', 'agent-proj-cell');
                var head = createEl('div', 'agent-proj-head');
                var headLeft = createEl('div', 'agent-proj-head-left');
                var selection = createRosterSelection(row, project, entry[0]);
                if (selection) headLeft.appendChild(selection);
                if (project.scanId) {
                  var btn = createEl('button', 'agent-proj-btn', project.name);
                  btn.type = 'button';
                  btn.addEventListener('click', function () { openProjectDetail(project.scanId); });
                  headLeft.appendChild(btn);
                } else {
                  headLeft.appendChild(createEl('span', 'agent-proj-btn', project.name || project.id));
                }
                head.appendChild(headLeft);

                var badges = createEl('div', 'chips');
                if (project.role) badges.appendChild(createEl('span', 'pill accent', project.role === 'owner' ? '负责' : '参与'));
                else badges.appendChild(createEl('span', 'pill ' + (entry[0] === 'recommended' ? 'high' : ''), entry[2]));
                var pObj = project.scanId ? projById.get(project.scanId) : null;
                var pScore = pObj && pObj.priority && pObj.priority.score;
                if (knownCount(pScore)) badges.appendChild(createEl('span', 'pill ' + (pScore >= 65 ? 'high' : pScore >= 40 ? 'medium' : ''), pScore + ' 分'));
                head.appendChild(badges);
                cell.appendChild(head);

                if (pObj && pObj.metrics) {
                  var stats = createEl('div', 'agent-proj-stats');
                  if (knownCount(pObj.metrics.sessionCount)) stats.appendChild(createEl('span', '', '会话 ' + pObj.metrics.sessionCount));
                  if (knownCount(pObj.metrics.mainSessions)) stats.appendChild(createEl('span', '', '主会话 ' + pObj.metrics.mainSessions));
                  if (knownCount(pObj.metrics.tokenTotal) && pObj.metrics.tokenStatus && pObj.metrics.tokenStatus !== 'unavailable') {
                    stats.appendChild(createEl('span', '', fmtTokens(pObj.metrics)));
                  }
                  if (stats.childElementCount > 0) cell.appendChild(stats);
                }
                if (project.reason) cell.appendChild(createEl('p', 'agent-cap-cell-desc', project.reason));
                (project.paths || []).forEach(function (rootPath) {
                  cell.appendChild(createEl('span', 'path-mono', rootPath));
                });
                matrix.appendChild(cell);
              });
              projCard.appendChild(matrix);
            });
          }
          stage.appendChild(projCard);

          // 2b. BOT Skill Sync Contract & 3-Way Reconciliation Matrix
          var cpObj = payload.controlPlane && typeof payload.controlPlane === 'object' ? payload.controlPlane : null;
          var botSyncMap = cpObj && cpObj.botSyncByBot && typeof cpObj.botSyncByBot === 'object' ? cpObj.botSyncByBot : null;
          var botIdKeys = [];
          if (row.bot) {
            if (row.bot.id) botIdKeys.push(row.bot.id);
            if (row.bot.botId) botIdKeys.push(row.bot.botId);
            if (row.bot.ref && row.bot.ref.id) botIdKeys.push(row.bot.ref.id);
          }
          if (row.key) botIdKeys.push(row.key);
          var syncEntry = null;
          for (var bIdx = 0; bIdx < botIdKeys.length && !syncEntry; bIdx++) {
            if (botSyncMap && botSyncMap[botIdKeys[bIdx]]) syncEntry = botSyncMap[botIdKeys[bIdx]];
          }
          if (!syncEntry && row.bot && row.bot.syncReport) syncEntry = row.bot.syncReport;
          var syncBindings = syncEntry && Array.isArray(syncEntry.bindings) ? syncEntry.bindings : [];
          if (syncBindings.length > 0) {
            var syncCard = createEl('div', 'agent-matrix-card');
            syncCard.id = 'bot-skill-sync-matrix';
            syncCard.appendChild(createEl('h3', 'agent-matrix-title', 'BOT Skill 同步契约与状态矩阵（' + syncBindings.length + '）'));
            var policyBadgeMap = {
              'live-ref': { text: 'live-ref 实时跟随', cls: 'accent' },
              'pinned': { text: 'pinned 快照锁定', cls: 'high' },
              'forked-override': { text: 'forked-override 本地覆写', cls: 'medium' }
            };
            var stateBadgeMap = {
              IN_SYNC: { text: '已同步 IN_SYNC', cls: 'high' },
              LIVE_UPDATED: { text: '实时已更新 LIVE_UPDATED', cls: 'accent' },
              UPSTREAM_AHEAD: { text: '待升级 UPSTREAM_AHEAD', cls: 'medium' },
              LOCAL_AHEAD: { text: '本地超前 LOCAL_AHEAD', cls: 'accent' },
              CONFLICT: { text: '冲突待决 CONFLICT', cls: 'danger' },
              CONVERGED: { text: '已收敛 CONVERGED', cls: 'high' },
              UPSTREAM_NOTE: { text: '上游参考 UPSTREAM_NOTE', cls: 'accent' },
              BLOCKED_UNSAFE_UPSTREAM: { text: '安全拦截 BLOCKED_UNSAFE_UPSTREAM', cls: 'danger' },
              SOURCE_UNAVAILABLE: { text: '来源不可用 SOURCE_UNAVAILABLE', cls: 'medium' },
              MISSING_SOURCE: { text: '来源缺失 MISSING_SOURCE', cls: 'medium' }
            };
            var syncGrid = createEl('div', 'agent-cap-matrix');
            syncBindings.forEach(function (b) {
              var sCell = createEl('div', 'agent-cap-cell');
              var sHead = createEl('div', 'agent-cap-cell-head');
              sHead.appendChild(createEl('span', 'agent-cap-cell-name', b.slug || '未命名 Skill'));
              var pol = policyBadgeMap[b.policy] || { text: b.policy || 'live-ref', cls: 'accent' };
              var stMeta = stateBadgeMap[b.state] || { text: b.state || 'IN_SYNC', cls: '' };
              sHead.appendChild(createEl('span', 'pill ' + pol.cls, pol.text));
              sHead.appendChild(createEl('span', 'pill ' + stMeta.cls, stMeta.text));
              sCell.appendChild(sHead);
              if (b.summary) sCell.appendChild(createEl('p', 'digest-text', b.summary));
              var hashParts = [];
              if (b.desiredHash) hashParts.push('期望 ' + String(b.desiredHash).slice(0, 8));
              if (b.observedHash) hashParts.push('上游 ' + String(b.observedHash).slice(0, 8));
              if (b.baseContentHash) hashParts.push('基线 ' + String(b.baseContentHash).slice(0, 8));
              if (hashParts.length) sCell.appendChild(createEl('div', 'agent-proj-stats mono-code', hashParts.join(' · ')));
              if (Array.isArray(b.unsafeReasons) && b.unsafeReasons.length) {
                sCell.appendChild(createEl('p', 'digest-text', '安全拦截原因：' + b.unsafeReasons.join('、')));
              }
              if (b.changedSections && b.changedSections.changed) {
                var bDet = createEl('details', 'card-detail');
                bDet.appendChild(createEl('summary', '', '查看变更行摘要 (+' + (b.changedSections.addedLines || 0) + ' / -' + (b.changedSections.removedLines || 0) + ')'));
                bDet.appendChild(createEl('pre', 'diff-preview', (b.changedSections.previewLines || []).join('\\n')));
                sCell.appendChild(bDet);
              }
              syncGrid.appendChild(sCell);
            });
            syncCard.appendChild(syncGrid);
            stage.appendChild(syncCard);
          }

          // 3. Role Profile & Linked Agent / Skill Matrix
          var starterRoleId = row.starterProfile ? row.starterProfile.id : '';
          var roleSkills = [];
          if (payload.agentCapabilities && Array.isArray(payload.agentCapabilities.catalog)) {
            roleSkills = payload.agentCapabilities.catalog.filter(function (c) {
              if (c.kind !== 'skill') return false;
              if (starterRoleId && Array.isArray(c.suggestedRoles) && c.suggestedRoles.includes(starterRoleId)) return true;
              return (c.agents || []).some(function (a) { return linkedCaps.linkedRts.has(a.runtime); });
            }).slice(0, 12);
          }

          if (row.starterProfile || linkedCaps.capAgents.length || roleSkills.length) {
            var capCard = createEl('div', 'agent-matrix-card');
            if (row.starterProfile) {
              capCard.appendChild(createEl('h3', 'agent-matrix-title', '共享角色配置建议'));
              addProfile(capCard, row.starterProfile, '本机共享角色');
            }
            if (linkedCaps.capAgents.length) {
              capCard.appendChild(createEl('h3', 'agent-matrix-title', '关联 Agent 可用能力'));
              var capList = createEl('div', 'toolbar-group');
              linkedCaps.capAgents.forEach(function (a) {
                var btn = createEl('button', 'btn tab', '');
                btn.type = 'button';
                btn.appendChild(identity(a.runtime, a.name + '（' + a.counts.skills + ' Skill / ' + a.counts.workflows + ' Workflow）', false));
                btn.addEventListener('click', function () {
                  openSkillOverviewForAgent(a.runtime);
                });
                capList.appendChild(btn);
                var goAgBtn = createEl('button', 'btn', '在 Agent 视角查看 ' + a.name);
                goAgBtn.type = 'button';
                goAgBtn.addEventListener('click', function () { openAgentCard(a.runtime); });
                capList.appendChild(goAgBtn);
              });
              capCard.appendChild(capList);
            }
            if (roleSkills.length) {
              capCard.appendChild(createEl('h3', 'agent-matrix-title', '可复用 Skill 建议（' + roleSkills.length + '）'));
              var skGrid = createEl('div', 'agent-cap-matrix');
              roleSkills.forEach(function (sk) {
                var cell = createEl('div', 'agent-cap-cell' + (sk.shared ? ' is-shared' : ''));
                var cHead = createEl('div', 'agent-cap-cell-head');
                cHead.appendChild(createEl('span', 'agent-cap-cell-name', sk.name));
                cHead.appendChild(createEl('span', 'pill ' + (sk.shared ? 'accent' : ''), sk.shared ? '跨 Agent 共享' : 'Skill'));
                cell.appendChild(cHead);
                if (sk.description) cell.appendChild(createEl('p', 'agent-cap-cell-desc', sk.description));
                skGrid.appendChild(cell);
              });
              capCard.appendChild(skGrid);
            }
            stage.appendChild(capCard);
          }
        }

        function sourceLogoGraphic(source, sizeClass) {
          var sid = String((source && source.id) || '').toLowerCase();
          var logos = BOOT.logos || {};
          var botAssets = BOOT.botLogos || {};
          var mapped = sid === 'openbot' ? 'studio' : sid === 'grokbot' ? 'grok' : sid;
          var src = (mapped && Object.hasOwn(logos, mapped) && logos[mapped])
            || (sid === 'openbot' && botAssets.default)
            || (Object.hasOwn(logos, sid) && logos[sid])
            || '';
          if (src) {
            var img = createEl('img', sizeClass === 'stage' ? 'agent-stage-logo' : 'agent-rail-logo');
            img.src = src;
            img.alt = '';
            return img;
          }
          var mono = createEl('span', sizeClass === 'stage' ? 'agent-stage-mono' : 'agent-rail-mono', (Array.from((source && source.name) || sid || 'B')[0] || 'B').toUpperCase());
          mono.setAttribute('aria-hidden', 'true');
          return mono;
        }

        function renderDiscoveredSourceStage(source) {
          stage.replaceChildren();
          if (!source) return;
          var vaults = Array.isArray(source.vaults) ? source.vaults : [];
          var candidates = Array.isArray(source.candidates) ? source.candidates : [];

          // 1. Header + 4 KPIs
          var headerCard = createEl('div', 'agent-stage-card');
          var headRow = createEl('div', 'agent-stage-head');
          var titleWrap = createEl('div', 'agent-stage-title');
          titleWrap.appendChild(sourceLogoGraphic(source, 'stage'));
          titleWrap.appendChild(createEl('h2', '', source.name || source.id));
          var totals = externalBotTotals([source]);
          var statusMeta = totals.imported
            ? { text: totals.imported === totals.listed ? '已全部导入' : '已部分导入', cls: 'high' }
            : totals.selectable
              ? { text: '可导入', cls: 'accent' }
              : { text: '已检测到本机应用', cls: 'medium' };
          titleWrap.appendChild(createEl('span', 'pill ' + statusMeta.cls, statusMeta.text));
          if (source.appVersion) titleWrap.appendChild(createEl('span', 'pill', 'v' + source.appVersion));
          if (source.signedIn === true) titleWrap.appendChild(createEl('span', 'pill high', '已登录'));
          else if (source.signedIn === false) titleWrap.appendChild(createEl('span', 'pill', '未登录'));
          headRow.appendChild(titleWrap);
          headerCard.appendChild(headRow);

          var kpiGrid = createEl('div', 'metrics-grid');
          [
            ['发现 BOT 数', totals.listed + ' 个'],
            ['已导入当前资料库', totals.imported + ' 个'],
            ['资料库 / 目录源', vaults.length ? (vaults.length + ' 资料库') : ((source.detectedRootsCount || 0) + ' 目录源')],
            ['可导入', totals.listed ? totals.selectable + ' 个' : '待导出清单']
          ].forEach(function (pair) {
            var box = createEl('div', 'metric-box');
            box.appendChild(createEl('div', 'metric-label', pair[0]));
            box.appendChild(createEl('div', 'metric-val', pair[1]));
            kpiGrid.appendChild(box);
          });
          headerCard.appendChild(kpiGrid);
          if (source.note) headerCard.appendChild(createEl('p', 'digest-text', source.note));
          stage.appendChild(headerCard);

          var candCard = createEl('div', 'agent-matrix-card');
          candCard.id = 'bot-source-candidates';
          var activeVault = sourceSelectedVault.get(source.id) || '';
          var activeQuery = sourceSearchQuery.get(source.id) || '';

          var drawVaultMatrix = null;
          var drawCandidates = function () {
            candCard.replaceChildren();
            if (!candidates.length) {
              candCard.appendChild(createEl('h3', 'agent-matrix-title', '本机检测说明'));
              candCard.appendChild(createEl('p', 'digest-text', source.note || ('已检测到本机 ' + (source.name || source.id) + ' 应用，当前目录下未发现明文 bots.json / profiles.json 清单；如需迁移到 Bot Studio，可在对应客户端导出配置后导入。')));
              return;
            }
            var q = activeQuery.trim().toLowerCase();
            var filteredCands = candidates.filter(function (c) {
              if (activeVault && c.vaultName !== activeVault) return false;
              if (!q) return true;
              var hay = [c.name, c.vaultName || '', c.executorId || '', c.model || '', c.description || ''].join(' ').toLowerCase();
              return hay.indexOf(q) >= 0;
            });
            var titleRow = createEl('div', 'agent-stage-head');
            titleRow.appendChild(createEl('h3', 'agent-matrix-title', '本机已发现 BOT 名册（' + filteredCands.length + ' / ' + candidates.length + '）'));
            var extToolGroup = createEl('div', 'toolbar-group');
            var searchInput = createEl('input', '');
            searchInput.type = 'search';
            searchInput.id = 'bot-source-search';
            searchInput.placeholder = '筛选 BOT 名称、资料库或执行器…';
            searchInput.value = activeQuery;
            searchInput.setAttribute('aria-label', '筛选本机已发现 BOT');
            searchInput.addEventListener('input', function () {
              activeQuery = searchInput.value;
              sourceSearchQuery.set(source.id, activeQuery);
              drawCandidates();
              var nextInput = document.getElementById('bot-source-search');
              if (nextInput) {
                nextInput.focus();
                var len = nextInput.value.length;
                if (typeof nextInput.setSelectionRange === 'function') nextInput.setSelectionRange(len, len);
              }
            });
            extToolGroup.appendChild(searchInput);

            var selectAllExtBtn = createEl('button', 'btn', '全选当前列表');
            selectAllExtBtn.type = 'button';
            selectAllExtBtn.disabled = !filteredCands.some(function (cand) { return canSelectExternalBot(source, cand); });
            selectAllExtBtn.addEventListener('click', function () {
              filteredCands.forEach(function (cand) {
                if (!canSelectExternalBot(source, cand)) return;
                var k = source.id + ':' + cand.id;
                selectedExtBots.set(k, Object.assign({}, cand, { sourceId: source.id, candidateId: cand.id }));
              });
              drawCandidates();
              refreshPlanBarText();
            });
            extToolGroup.appendChild(selectAllExtBtn);

            var clearExtBtn = createEl('button', 'btn', '清空外部 BOT');
            clearExtBtn.type = 'button';
            clearExtBtn.addEventListener('click', function () {
              selectedExtBots.clear();
              drawCandidates();
              refreshPlanBarText();
            });
            extToolGroup.appendChild(clearExtBtn);

            var importExtBtn = createEl('button', 'btn primary', '导入已选外部 BOT (' + selectedExtBots.size + ')');
            importExtBtn.type = 'button';
            importExtBtn.id = 'btn-import-ext-bots';
            importExtBtn.disabled = importing || selectedExtBots.size === 0;
            importExtBtn.addEventListener('click', async function () {
              if (!selectedExtBots.size) return;
              if (staticSnapshot || !apiBaseUrl || !token) {
                showBanner('info', '可点击顶部「导出所选 Meta Profile」迁移到 Bot Studio，或在 Studio 实时页直接导入。');
                return;
              }
              importExtBtn.disabled = true;
              importExtBtn.textContent = '正在导入外部 BOT…';
              try {
                var items = Array.from(selectedExtBots.values()).map(function (b) {
                  return { sourceId: b.sourceId, candidateId: b.candidateId, executorId: b.executorId || '' };
                });
                var resp = await fetch(apiBaseUrl + '/api/import-bots?token=' + encodeURIComponent(token), {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ bots: items })
                });
                var data = null;
                try { data = await resp.json(); } catch {}
                if (!resp.ok || !data || data.ok === false) {
                  showBanner('error', (data && data.message) || '导入外部 BOT 失败。');
                  return;
                }
                var impCount = Array.isArray(data.imported) ? data.imported.length : items.length;
                selectedExtBots.clear();
                showBanner('ok', '已成功导入 ' + impCount + ' 个本机外部 BOT 到当前资料库。');
                await refreshPreview({ silentError: true });
              } catch (err) {
                showBanner('error', '导入外部 BOT 失败：' + ((err && err.message) || '连接异常'));
              } finally {
                drawCandidates();
                refreshPlanBarText();
              }
            });
            extToolGroup.appendChild(importExtBtn);
            titleRow.appendChild(extToolGroup);
            candCard.appendChild(titleRow);

            var updateExtImportButton = function () {
              var b = document.getElementById('btn-import-ext-bots');
              if (b) {
                b.textContent = '导入已选外部 BOT (' + selectedExtBots.size + ')';
                b.disabled = importing || selectedExtBots.size === 0;
              }
            };

            if (!filteredCands.length) {
              candCard.appendChild(createEl('p', 'digest-text', '当前筛选条件下暂无匹配的 BOT 候选。'));
              return;
            }
            var grid = createEl('div', 'agent-cap-matrix');
            filteredCands.slice(0, 180).forEach(function (c) {
              var cell = createEl('div', 'agent-cap-cell' + (c.imported ? ' is-shared' : ''));
              var cHead = createEl('div', 'agent-cap-cell-head');
              var selectable = canSelectExternalBot(source, c);
              if (selectable) {
                var extKey = source.id + ':' + c.id;
                var extCb = createEl('input', '');
                extCb.type = 'checkbox';
                extCb.dataset.extBotKey = extKey;
                extCb.checked = selectedExtBots.has(extKey);
                extCb.setAttribute('aria-label', '选择导入外部 BOT ' + (c.name || c.id));
                extCb.addEventListener('change', function () {
                  if (extCb.checked) selectedExtBots.set(extKey, Object.assign({}, c, { sourceId: source.id, candidateId: c.id }));
                  else selectedExtBots.delete(extKey);
                  updateExtImportButton();
                  refreshPlanBarText();
                });
                cHead.appendChild(extCb);
              }
              cHead.appendChild(createBotGraphic({ avatar: c.avatar, name: c.name }, 'rail'));
              cHead.appendChild(createEl('span', 'agent-cap-cell-name', c.name || '未命名 BOT'));
              cHead.appendChild(createEl('span', 'pill ' + (c.imported ? 'high' : selectable ? 'accent' : 'medium'), c.imported ? '已导入' : selectable ? '可导入' : '仅名录'));
              cell.appendChild(cHead);
              var metaChips = createEl('div', 'chips');
              if (c.vaultName) metaChips.appendChild(createEl('span', 'chip', c.vaultName));
              if (c.executorId) metaChips.appendChild(createEl('span', 'chip', c.executorId));
              if (c.model) metaChips.appendChild(createEl('span', 'chip', c.model));
              if (c.skillCount > 0) metaChips.appendChild(createEl('span', 'chip', c.skillCount + ' Skill'));
              if (metaChips.childElementCount > 0) cell.appendChild(metaChips);
              if (c.description) cell.appendChild(createEl('p', 'agent-cap-cell-desc', c.description));
              grid.appendChild(cell);
            });
            candCard.appendChild(grid);
            if (filteredCands.length > 180) {
              candCard.appendChild(createEl('p', 'digest-text', '已展示前 180 个 BOT，请使用上方搜索框或资料库卡片精准筛选。'));
            }
          };

          // 2. Vault distribution matrix (when vaults.length > 0)
          if (vaults.length > 0) {
            var vaultCard = createEl('div', 'agent-matrix-card');
            vaultCard.id = 'bot-source-vaults';
            drawVaultMatrix = function () {
              vaultCard.replaceChildren();
              var vHead = createEl('div', 'agent-stage-head');
              vHead.appendChild(createEl('h3', 'agent-matrix-title', '资料库分布矩阵（' + vaults.length + '）'));
              var resetBtn = createEl('button', 'btn tab', '全部资料库');
              resetBtn.type = 'button';
              resetBtn.setAttribute('aria-pressed', String(!activeVault));
              resetBtn.addEventListener('click', function () {
                activeVault = '';
                sourceSelectedVault.set(source.id, '');
                drawVaultMatrix();
                drawCandidates();
              });
              vHead.appendChild(resetBtn);
              vaultCard.appendChild(vHead);
              var vMatrix = createEl('div', 'agent-account-matrix');
              vaults.forEach(function (v) {
                var vBtn = createEl('button', 'agent-acc-cell is-btn');
                vBtn.type = 'button';
                vBtn.setAttribute('aria-pressed', String(activeVault === v.name));
                var top = createEl('div', 'agent-acc-top');
                top.appendChild(createEl('span', 'agent-acc-name', v.name || v.id));
                top.appendChild(createEl('span', 'pill accent', (v.count || 0) + ' BOT'));
                vBtn.appendChild(top);
                vBtn.addEventListener('click', function () {
                  activeVault = activeVault === v.name ? '' : v.name;
                  sourceSelectedVault.set(source.id, activeVault);
                  drawVaultMatrix();
                  drawCandidates();
                });
                vMatrix.appendChild(vBtn);
              });
              vaultCard.appendChild(vMatrix);
            };
            drawVaultMatrix();
            stage.appendChild(vaultCard);
          }

          drawCandidates();
          stage.appendChild(candCard);
        }

        function renderActiveBotSelection(key) {
          if (String(key || '').startsWith('source:')) {
            var srcRow = visibleSources.find(function (s) { return s.key === key; });
            if (srcRow) {
              renderDiscoveredSourceStage(srcRow.source);
              return;
            }
          }
          var botRow = visible.find(function (r) { return r.key === key; }) || visible[0];
          if (botRow) renderBotStage(botRow);
          else if (visibleSources[0]) renderDiscoveredSourceStage(visibleSources[0].source);
        }

        function drawRail() {
          var q = botRailQuery.trim().toLowerCase();
          railList.replaceChildren();
          var filteredRail = visible.filter(function (row) {
            if (!q) return true;
            var name = String((row.bot && row.bot.name) || '');
            var type = botTypeLabel(row);
            return (name + ' ' + type).toLowerCase().indexOf(q) >= 0;
          });
          var filteredSources = visibleSources.filter(function (srcRow) {
            if (!q) return true;
            var s = srcRow.source;
            var hay = [s.name, s.id, s.note || '', (s.vaults || []).map(function (v) { return v.name; }).join(' ')].join(' ').toLowerCase();
            return hay.indexOf(q) >= 0;
          });
          if (!filteredRail.length && !filteredSources.length) {
            railList.appendChild(createEl('p', 'digest-text', '无匹配 BOT'));
            return;
          }
          var dividerDone = false;
          filteredRail.forEach(function (row) {
            var assoc = totalAssoc(row);
            if (assoc === 0 && row.kind === 'existing' && !dividerDone && !q) {
              var hr = createEl('hr', 'agent-rail-divider');
              hr.setAttribute('aria-hidden', 'true');
              railList.appendChild(hr);
              dividerDone = true;
            }
            var btn = createEl('button', 'agent-rail-item');
            btn.type = 'button';
            btn.dataset.botKey = row.key;
            btn.setAttribute('aria-pressed', String(row.key === selectedBotKey));
            btn.appendChild(createBotGraphic(row.bot, 'rail'));
            var textWrap = createEl('span', 'agent-rail-text');
            textWrap.appendChild(createEl('span', 'agent-rail-name', (row.bot && row.bot.name) || '未命名 BOT'));
            var metaParts = [];
            if (row.kind === 'starter') metaParts.push('共享角色');
            else if (row.kind === 'dedicated') metaParts.push('计划新建');
            if (row.confirmed.size) metaParts.push(row.confirmed.size + ' 已绑定');
            if (row.recommended.size) metaParts.push(row.recommended.size + ' 推荐');
            if (row.planned.size) metaParts.push(row.planned.size + ' 选中');
            textWrap.appendChild(createEl('span', 'agent-rail-meta', metaParts.length ? metaParts.slice(0, 2).join(' · ') : '已有 BOT · 暂无工程'));
            btn.appendChild(textWrap);
            btn.addEventListener('click', function () {
              selectedBotKey = row.key;
              Array.from(railList.querySelectorAll('.agent-rail-item')).forEach(function (el) {
                el.setAttribute('aria-pressed', String(el === btn));
              });
              renderActiveBotSelection(row.key);
            });
            railList.appendChild(btn);
          });

          if (filteredSources.length > 0) {
            if (filteredRail.length > 0) {
              var srcHr = createEl('hr', 'agent-rail-divider');
              srcHr.setAttribute('aria-hidden', 'true');
              railList.appendChild(srcHr);
            }
            filteredSources.forEach(function (srcRow) {
              var s = srcRow.source;
              var sBtn = createEl('button', 'agent-rail-item');
              sBtn.type = 'button';
              sBtn.dataset.botKey = srcRow.key;
              sBtn.setAttribute('aria-pressed', String(srcRow.key === selectedBotKey));
              sBtn.appendChild(sourceLogoGraphic(s, 'rail'));
              var sWrap = createEl('span', 'agent-rail-text');
              sWrap.appendChild(createEl('span', 'agent-rail-name', s.name || s.id));
              var sMeta = '';
              if (s.candidateCount > 0) {
                sMeta = s.candidateCount + ' 个 BOT' + (s.vaults && s.vaults.length ? ' · ' + s.vaults.length + ' 资料库' : '');
              } else if (s.appVersion || typeof s.signedIn === 'boolean') {
                sMeta = [s.appVersion ? 'v' + s.appVersion : '', s.signedIn === true ? '已登录' : s.signedIn === false ? '未登录' : ''].filter(Boolean).join(' · ');
              } else {
                sMeta = '已检测到应用';
              }
              sWrap.appendChild(createEl('span', 'agent-rail-meta', sMeta));
              sBtn.appendChild(sWrap);
              sBtn.addEventListener('click', function () {
                selectedBotKey = srcRow.key;
                Array.from(railList.querySelectorAll('.agent-rail-item')).forEach(function (el) {
                  el.setAttribute('aria-pressed', String(el === sBtn));
                });
                renderActiveBotSelection(srcRow.key);
              });
              railList.appendChild(sBtn);
            });
          }
        }

        if (railSearch) {
          railSearch.addEventListener('input', function () {
            botRailQuery = railSearch.value;
            drawRail();
          });
        }

        drawRail();
        rail.appendChild(railList);
        workbench.appendChild(rail);
        workbench.appendChild(stage);
        host.appendChild(workbench);

        renderActiveBotSelection(selectedBotKey);
        syncEvolutionAssetsFromPayload();
        var botEvoAssets = evolutionAssets.filter(function (a) { return a && a.kind === 'bot'; });
        if (botEvoAssets.length > 0) {
          var botEvoCard = createEl('div', 'agent-matrix-card');
          botEvoCard.id = 'bot-evolution-cards';
          botEvoCard.appendChild(createEl('h3', 'agent-matrix-title', '会话提炼 / 精炼 BOT 资产（' + botEvoAssets.length + '）'));
          var botEvoGrid = createEl('div', 'agent-cap-matrix');
          botEvoAssets.forEach(function (ba) { botEvoGrid.appendChild(renderEvolutionAssetCard(ba)); });
          botEvoCard.appendChild(botEvoGrid);
          stage.appendChild(botEvoCard);
        }

        if (focusKey) {
          var next = Array.from(host.querySelectorAll('[data-focus-key]')).find(function (node) { return node.dataset.focusKey === focusKey; });
          if (next && !next.disabled) next.focus({ preventScroll: true });
          else (host.querySelector('.agent-rail-item[aria-pressed="true"]') || document.getElementById('bot-filter')).focus({ preventScroll: true });
        }
      }

      function renderGraph() {
        var pane = document.getElementById('project-graph');
        var selector = document.getElementById('graph-project-select');
        var layout = document.getElementById('graph-layout');
        var projects = sortProjects(payload.projects || []);
        pane.hidden = !projects.length;
        if (!projects.length) return;
        var project = projects.find(function (p) { return p.id === graphProjectId; }) || projects[0];
        graphProjectId = project.id;
        if (selector.options.length !== projects.length
          || projects.some(function (p, index) { return selector.options[index].value !== p.id || selector.options[index].text !== p.name; })) {
          selector.replaceChildren();
          projects.forEach(function (p) { selector.appendChild(createEl('option', '', p.name)).value = p.id; });
        }
        selector.value = project.id;
        layout.replaceChildren();
        var draft = draftMap.get(project.id);
        var sources = (project.metrics || {}).activeAgents || [];
        var related = new Set();
        var ownPaths = new Set((project.roots || []).map(function (row) { return row.path; }));
        (payload.relations || []).forEach(function (edge) {
          if (ownPaths.has(edge.parentPath)) related.add(edge.childPath);
          if (ownPaths.has(edge.childPath)) related.add(edge.parentPath);
        });
        var connected = projects.filter(function (row) {
          return row.id !== project.id && (row.roots || []).some(function (root) { return related.has(root.path); });
        });
        var seen = new Set();
        var bindings = (project.existingProjects || []).flatMap(function (row) { return row.bots || []; })
          .filter(function (bot) {
            if (!bot.ref || seen.has(bot.ref.id)) return false;
            seen.add(bot.ref.id);
            return true;
          });
        var left = createEl('div', 'graph-lane');
        left.appendChild(createEl('span', 'graph-label', '会话来源'));
        if (!sources.length) left.appendChild(createEl('span', 'graph-node', '暂无记录'));
        sources.forEach(function (source) { left.appendChild(displaySource(source, 'graph-node')); });
        var center = createEl('div', 'graph-lane');
        center.appendChild(createEl('span', 'graph-label', '工程'));
        center.appendChild(createEl('strong', 'graph-node', project.name));
        connected.forEach(function (target) {
          var btn = createEl('button', 'btn', target.name);
          btn.type = 'button';
          btn.title = '查看关联工程';
          btn.addEventListener('click', function () {
            graphProjectId = target.id;
            renderGraph();
            selector.focus();
          });
          center.appendChild(btn);
        });
        var right = createEl('div', 'graph-lane');
        right.appendChild(createEl('span', 'graph-label', 'BOT 关系'));
        bindings.forEach(function (bot) {
          right.appendChild(displayBot(bot, '已绑定 · ' + bot.name));
        });
        if (draft && draft.botChoice.indexOf(':starter:') === 0) {
          var profile = starterProfile(draft.botChoice.slice(9));
          if (profile) {
            var prior = starterBot(profile.id);
            if (!prior || !prior.ref || !seen.has(prior.ref.id)) {
              right.appendChild(displayBot(prior || profile, (prior ? '复用共享角色 · ' : '共享角色 · ') + (prior || profile).name));
            }
          }
        } else if (draft && draft.botChoice.indexOf(':discovered:') === 0) {
          var profile = discoveredBot(draft.botChoice.slice(12));
          if (profile) right.appendChild(displayBot(profile, '导入并复用 · ' + profile.name + ' · ' + botSourceLabel(profile)));
        } else if (draft && draft.botChoice === ':create-bot') {
          var dedicated = project.recommendedBotProfile;
          right.appendChild(displayBot(dedicated || {}, '新建专属 · ' + (dedicated ? dedicated.name : project.name + ' BOT')));
        } else if (draft && draft.botChoice !== ':project-only' && !seen.has(draft.botChoice)) {
          var existing = (payload.bots || []).find(function (bot) { return bot.ref && bot.ref.id === draft.botChoice; });
          if (existing) right.appendChild(displayBot(existing, '计划关联 · ' + existing.name));
        }
        if (right.childNodes.length === 1) right.appendChild(createEl('span', 'graph-node', '仅登记工程'));
        layout.append(left, center, right);
      }

      function renderProjects() {
        var host = document.getElementById('projects-list');
        if (!host) return;
        var focused = document.activeElement;
        var key = host.contains(focused) && focused.dataset ? (focused.dataset.focusKey || '') : '';
        host.replaceChildren();
        var ranked = sortProjects(payload.projects || []);
        var ranks = new Map(ranked.map(function (p, index) { return [p.id, index + 1]; }));
        var sorted = filterProjects(ranked);
        if (!sorted.length) {
          var empty = createEl('div', 'project-card');
          empty.appendChild(createEl('p', 'digest-text', '没有符合当前筛选条件的工程。'));
          host.appendChild(empty);
          updateImportCta();
          return;
        }

        if (!selectedProjectId || !sorted.some(function (p) { return p.id === selectedProjectId; })) {
          selectedProjectId = sorted[0].id;
        }
        graphProjectId = selectedProjectId;

        var workbench = createEl('div', 'agent-workbench');
        var rail = createEl('aside', 'agent-rail');
        rail.setAttribute('aria-label', '本机工程列表');
        rail.appendChild(createEl('div', 'agent-rail-title', '发现工程（' + sorted.length + '）'));
        var railList = createEl('div', 'agent-rail-list');
        var stage = createEl('section', 'agent-stage');
        stage.id = 'project-stage';
        stage.setAttribute('aria-live', 'polite');

        function renderProjectStage(proj) {
          stage.replaceChildren();
          if (!proj) return;
          var draft = draftMap.get(proj.id);

          // 1. Project Header + 4 KPIs + Import Footer Controls
          var card = createEl('article', 'agent-stage-card project-card' + (draft.checked ? ' is-selected' : ''));
          card.dataset.projectId = proj.id;

          var head = createEl('div', 'card-head');
          var titleRow = createEl('div', 'card-title-row');
          var cb = createEl('input');
          cb.type = 'checkbox';
          cb.checked = !!draft.checked;
          cb.disabled = staticSnapshot || !draft.rootPaths.size;
          cb.dataset.focusKey = proj.id + ':project';
          cb.setAttribute('aria-label', '选择导入 ' + proj.name);
          cb.addEventListener('change', function () {
            draft.checked = cb.checked;
            card.classList.toggle('is-selected', cb.checked);
            var railCb = railList.querySelector('input[data-rail-checkbox-for="' + proj.id + '"]');
            if (railCb) railCb.checked = !!draft.checked;
            updateImportCta();
          });
          titleRow.appendChild(cb);
          titleRow.appendChild(createEl('span', 'rank-tag', '#' + ranks.get(proj.id)));
          titleRow.appendChild(createEl('span', 'proj-name', proj.name || proj.id));

          var score = proj.priority && proj.priority.score || 0;
          var tier = proj.priority && proj.priority.tier || 'normal';
          titleRow.appendChild(createEl('span', 'pill ' + (tier === 'high' ? 'high' : tier === 'medium' ? 'medium' : ''),
            (tier === 'high' ? '核心重点' : tier === 'medium' ? '活跃重点' : '常规') + ' · ' + score + ' 分'));

          var ready = (proj.roots || []).some(function (root) { return root.status !== 'changed'; });
          titleRow.appendChild(createEl('span', 'pill ' + (proj.status === 'existing' ? 'accent' : !ready ? 'medium' : ''),
            proj.status === 'existing' ? '已登记工程' : ready ? '可导入' : '目录待核对'));

          if (proj.summary && proj.summary.gitBranch) {
            titleRow.appendChild(createEl('span', 'pill', '分支：' + proj.summary.gitBranch));
          }
          projectTags(proj).forEach(function (tag) { titleRow.appendChild(createEl('span', 'pill', tag)); });
          head.appendChild(titleRow);

          var projSynthActs = createEl('div', 'toolbar-group');
          var synthProjBtn = createEl('button', 'btn', '基于此工程生成 Skill / BOT');
          synthProjBtn.type = 'button';
          synthProjBtn.id = 'btn-synthesize-project';
          synthProjBtn.addEventListener('click', function () {
            openSynthesisWorkbench({
              stage: stage,
              afterEl: card,
              scopeKind: 'project',
              projectId: proj.id,
              label: proj.name || proj.id
            });
          });
          projSynthActs.appendChild(synthProjBtn);
          head.appendChild(projSynthActs);

          if (proj.priority && Array.isArray(proj.priority.reasons) && proj.priority.reasons.length) {
            var reasonGroup = createEl('div', 'chips');
            proj.priority.reasons.forEach(function (r) { reasonGroup.appendChild(createEl('span', 'chip', r)); });
            head.appendChild(reasonGroup);
          }
          card.appendChild(head);

          var primaryPath = (proj.summary && proj.summary.canonicalPath) || (proj.roots && proj.roots[0] && proj.roots[0].path) || '';
          if (primaryPath) card.appendChild(createEl('div', 'path-mono', primaryPath));

          var m = proj.metrics || {};
          var metricsGrid = createEl('div', 'metrics-grid');
          [
            ['最近活跃', fmtDate(m.lastActiveAt)],
            ['扫描会话', knownCount(m.sessionCount) ? m.sessionCount + ' 个' : '暂无统计'],
            ['用户输入', fmtInterventions(m)],
            ['已记录 Token', fmtTokens(m)]
          ].forEach(function (pair) {
            var box = createEl('div', 'metric-box');
            box.appendChild(createEl('div', 'metric-label', pair[0]));
            box.appendChild(createEl('div', 'metric-val', pair[1]));
            metricsGrid.appendChild(box);
          });
          card.appendChild(metricsGrid);

          var footer = createEl('div', 'card-footer');
          var rootsBox = createEl('div', 'roots-inline');
          (proj.roots || []).forEach(function (r, rootIndex) {
            var lbl = createEl('label', 'root-opt');
            var rCb = createEl('input');
            rCb.type = 'checkbox';
            rCb.checked = draft.rootPaths.has(r.path);
            rCb.disabled = staticSnapshot || r.status === 'changed';
            rCb.dataset.focusKey = proj.id + ':root:' + rootIndex;
            lbl.title = r.path;
            rCb.addEventListener('change', function () {
              if (rCb.checked) draft.rootPaths.add(r.path);
              else draft.rootPaths.delete(r.path);
              draft.existingProjectId = resolveDefaultExistingProjectId(proj, draft.rootPaths);
              if (!draft.rootPaths.size) draft.checked = false;
              if (draft.botChoice.indexOf(':discovered:') === 0 &&
                  !discoveredChoice(proj, discoveredBot(draft.botChoice.slice(12)), draft.rootPaths)) draft.botChoiceExplicit = false;
              if (!draft.botChoiceExplicit) useDefaultBotChoice(proj, draft);
              renderProjects();
            });
            lbl.appendChild(rCb);
            lbl.appendChild(createEl('span', '', r.name || r.path));
            if (r.status === 'changed') lbl.appendChild(createEl('span', 'pill medium', '目录已变化'));
            if (r.existingProjects && r.existingProjects.length) {
              lbl.appendChild(createEl('span', 'pill accent', '已登记'));
            }
            rootsBox.appendChild(lbl);
          });
          footer.appendChild(rootsBox);

          var existingList = Array.isArray(proj.existingProjects) ? proj.existingProjects : [];
          if (existingList.length > 0) {
            var selectedRootsForCard = (proj.roots || []).filter(function (r) { return r && draft.rootPaths.has(r.path); });
            var hasBoundSelectedRoot = selectedRootsForCard.some(function (r) { return Array.isArray(r.existingProjects) && r.existingProjects.length > 0; });
            var targetWrap = createEl('div', 'bot-assign');
            targetWrap.appendChild(createEl('span', '', '目标工程：'));
            var targetSel = createEl('select');
            targetSel.setAttribute('aria-label', '为 ' + proj.name + ' 选择目标工程');
            targetSel.dataset.existingTargetFor = proj.id;
            targetSel.dataset.focusKey = proj.id + ':target';
            targetSel.disabled = staticSnapshot;
            var exactIdsForCard = new Set();
            selectedRootsForCard.forEach(function (r) {
              (r.existingProjects || []).forEach(function (ep) { if (ep && ep.id) exactIdsForCard.add(ep.id); });
            });
            var targetCandidates = exactIdsForCard.size > 0
              ? existingList.filter(function (ep) { return ep && exactIdsForCard.has(ep.id); })
              : existingList;
            if (!targetCandidates.length) targetCandidates = existingList;
            targetCandidates.forEach(function (ep) {
              var epOpt = createEl('option', '', '并入：' + (ep.name || ep.id));
              epOpt.value = ep.id;
              targetSel.appendChild(epOpt);
            });
            if (!hasBoundSelectedRoot) {
              var newOpt = createEl('option', '', '作为独立新工程登记');
              newOpt.value = ':new-project';
              targetSel.appendChild(newOpt);
            }
            var validTargetVals = new Set(Array.from(targetSel.options).map(function (o) { return o.value; }));
            if (!validTargetVals.has(draft.existingProjectId)) {
              draft.existingProjectId = targetCandidates[0] && targetCandidates[0].id ? targetCandidates[0].id : '';
              if (!draft.botChoiceExplicit) useDefaultBotChoice(proj, draft);
            }
            targetSel.value = draft.existingProjectId;
            targetSel.addEventListener('change', function () {
              draft.existingProjectId = targetSel.value;
              if (!draft.botChoiceExplicit) useDefaultBotChoice(proj, draft);
              renderProjects();
            });
            targetWrap.appendChild(targetSel);
            footer.appendChild(targetWrap);
          }

          var botWrap = createEl('div', 'bot-assign');
          botWrap.appendChild(createEl('span', '', '导入后的 BOT'));
          var botSel = createEl('select');
          botSel.setAttribute('aria-label', '为 ' + proj.name + ' 选择目标 Bot');
          botSel.dataset.focusKey = proj.id + ':bot';
          botSel.disabled = staticSnapshot;
          var defaultChoice = resolveDefaultBotChoice(proj, draft.existingProjectId, draft.rootPaths);
          var confirmedIds = new Set(targetBindings(proj, draft.existingProjectId).map(function (b) { return b.ref && b.ref.id; }));
          (payload.bots || []).forEach(function (bot) {
            if (!bot.ref || !bot.ref.id) return;
            var source = botSourceLabel(bot);
            var label = (confirmedIds.has(bot.ref.id) ? '沿用已绑定 · ' : '关联已有 · ') + bot.name + (source ? ' · ' + source : '');
            var option = createEl('option', '', label);
            option.value = bot.ref.id;
            option.disabled = bot.available === false;
            botSel.appendChild(option);
          });
          (payload.discoveredBots || []).forEach(function (bot) {
            var choice = discoveredChoice(proj, bot, draft.rootPaths);
            if (choice.indexOf(':discovered:') !== 0) return;
            var label = '导入并复用 · ' + bot.name + ' · ' + botSourceLabel(bot);
            botSel.appendChild(createEl('option', '', label + (choice === defaultChoice ? '（首选）' : ''))).value = choice;
          });
          var suggested = new Set(starterRecommendations(proj).map(function (item) { return item.profileId; }));
          (payload.starterProfiles || []).forEach(function (profile) {
            var prior = starterBot(profile.id);
            var label = prior ? '复用本机共享 · ' + prior.name : '本机共享 · ' + profile.name;
            var annotation = defaultChoice === ':starter:' + profile.id ? '（首选）' : suggested.has(profile.id) ? '（推荐）' : '';
            var opt = createEl('option', '', label + annotation);
            opt.value = ':starter:' + profile.id;
            botSel.appendChild(opt);
          });
          botSel.appendChild(createEl('option', '', '新建本工程专属 BOT')).value = ':create-bot';
          botSel.appendChild(createEl('option', '', '仅登记工程，稍后关联')).value = ':project-only';
          botSel.value = draft.botChoice;
          botSel.addEventListener('change', function () {
            draft.botChoice = botSel.value;
            draft.botChoiceExplicit = true;
            updateImportCta();
          });
          botWrap.appendChild(botSel);
          footer.appendChild(botWrap);
          card.appendChild(footer);
          stage.appendChild(card);

          // 2. Source Agent × Session Matrix
          var agentMatrixCard = createEl('div', 'agent-matrix-card');
          var agents = Array.isArray(m.activeAgents) ? m.activeAgents.slice().sort(function (a, b) {
            return ((Number(b.sessions ?? b.sessionCount) || 0) - (Number(a.sessions ?? a.sessionCount) || 0));
          }) : [];
          agentMatrixCard.appendChild(createEl('h3', 'agent-matrix-title', '来源 Agent × Session 矩阵（' + agents.length + ' 个活跃 Agent）'));
          if (agents.length > 0) {
            var maxAgSess = agents.reduce(function (mx, ag) { return Math.max(mx, Number(ag.sessions ?? ag.sessionCount) || 0); }, 0) || 1;
            var agMatrix = createEl('div', 'agent-session-matrix');
            agents.forEach(function (ag) {
              var rt = normalizeAgentRuntime(ag.runtime || ag.label);
              var label = canonicalAgentLabel(rt || ag.runtime, ag.label);
              var sess = Number(ag.sessions ?? ag.sessionCount);
              var cell = createEl('article', 'agent-proj-cell');
              var aHead = createEl('div', 'agent-proj-head');
              var aLeft = createEl('div', 'agent-proj-head-left');
              aLeft.appendChild(createAgentGraphic(rt || ag.runtime, label, 'rail'));
              var aBtn = createEl('button', 'agent-proj-btn', label);
              aBtn.type = 'button';
              aBtn.addEventListener('click', function () { openAgentCard(rt || ag.runtime); });
              aLeft.appendChild(aBtn);
              aHead.appendChild(aLeft);
              if (knownCount(ag.mainSessions)) {
                var aBadges = createEl('div', 'chips');
                aBadges.appendChild(createEl('span', 'pill accent', '主 ' + ag.mainSessions));
                aHead.appendChild(aBadges);
              }
              cell.appendChild(aHead);

              var stats = createEl('div', 'agent-proj-stats');
              if (knownCount(sess)) stats.appendChild(createEl('span', '', '会话 ' + sess));
              if (knownCount(ag.imported) && ag.imported > 0) stats.appendChild(createEl('span', '', 'T3 ' + ag.imported));
              if (knownCount(ag.tokens) && ag.tokenStatus && ag.tokenStatus !== 'unavailable') {
                stats.appendChild(createEl('span', '', fmtTokens({ tokenTotal: ag.tokens, tokenStatus: ag.tokenStatus })));
              }
              cell.appendChild(stats);

              if (knownCount(sess) && sess > 0) {
                var bar = createEl('div', 'agent-bar');
                var fill = createEl('div', 'agent-bar-fill');
                fill.style.width = Math.max(6, Math.round((sess / maxAgSess) * 100)) + '%';
                bar.appendChild(fill);
                cell.appendChild(bar);
              }
              agMatrix.appendChild(cell);
            });
            agentMatrixCard.appendChild(agMatrix);
          } else {
            var markers = m.markerAgents || [];
            agentMatrixCard.appendChild(createEl('p', 'digest-text', markers.length ? '仅有智能体标记 · ' + markers.join('、') : '暂无会话来源'));
          }

          var sourceRecs = Array.isArray((proj.reportDetails || {}).sourceRecords) ? proj.reportDetails.sourceRecords : [];
          if (sourceRecs.length > 0) {
            agentMatrixCard.appendChild(createEl('h3', 'agent-matrix-title', '账号归属分布（' + sourceRecs.length + '）'));
            var maxSrc = sourceRecs.reduce(function (mx, s) { return Math.max(mx, Number(s.sessionCount ?? s.sessions) || 0); }, 0) || 1;
            var accMat = createEl('div', 'agent-account-matrix');
            sourceRecs.forEach(function (src) {
              var ac = createEl('div', 'agent-acc-cell');
              var top = createEl('div', 'agent-acc-top');
              var sName = src.accountLabel || canonicalAgentLabel(src.runtime, src.label) || '未知账号';
              var sCnt = Number(src.sessionCount ?? src.sessions);
              top.appendChild(createEl('span', 'agent-acc-name', sName));
              top.appendChild(createEl('span', '', knownCount(sCnt) ? sCnt + ' 会话' : '已关联'));
              ac.appendChild(top);
              if (knownCount(sCnt) && sCnt > 0) {
                var sb = createEl('div', 'agent-bar');
                var sf = createEl('div', 'agent-bar-fill');
                sf.style.width = Math.max(6, Math.round((sCnt / maxSrc) * 100)) + '%';
                sb.appendChild(sf);
                ac.appendChild(sb);
              }
              accMat.appendChild(ac);
            });
            agentMatrixCard.appendChild(accMat);
          }
          stage.appendChild(agentMatrixCard);

          // 3. Project Details, Built-in Capabilities & BOT Bindings / Profiles
          var detailCard = createEl('div', 'agent-matrix-card');
          var bindings = createEl('div', 'binding-list');
          (proj.existingProjects || []).forEach(function (target) {
            (target.bots || []).forEach(function (bot) {
              bindings.appendChild(displayBot(bot, (bot.name || 'BOT') + ' · ' + (bot.role === 'owner' ? '负责' : '参与') + ' ' + (target.name || '工程')));
            });
          });
          if (bindings.childNodes.length) detailCard.appendChild(bindings);
          var detailNode = createProjectDetails(proj);
          detailCard.appendChild(detailNode);
          stage.appendChild(detailCard);
        }

        sorted.forEach(function (proj) {
          var draft = draftMap.get(proj.id);
          var rowWrap = createEl('div', 'proj-rail-row');
          if (!staticSnapshot) {
            var rCb = createEl('input', 'proj-rail-cb');
            rCb.type = 'checkbox';
            rCb.checked = !!draft.checked;
            rCb.disabled = !draft.rootPaths.size;
            rCb.dataset.railCheckboxFor = proj.id;
            rCb.setAttribute('aria-label', '快速选择导入 ' + proj.name);
            rCb.addEventListener('change', function () {
              draft.checked = rCb.checked;
              var stCard = stage.querySelector('.project-card[data-project-id="' + proj.id + '"]');
              if (stCard) {
                stCard.classList.toggle('is-selected', rCb.checked);
                var stCb = stCard.querySelector('input[aria-label^="选择导入 "]');
                if (stCb) stCb.checked = rCb.checked;
              }
              updateImportCta();
            });
            rowWrap.appendChild(rCb);
          }
          var btn = createEl('button', 'agent-rail-item');
          btn.type = 'button';
          btn.dataset.projectId = proj.id;
          btn.setAttribute('aria-pressed', String(proj.id === selectedProjectId));
          var rankNum = ranks.get(proj.id);
          var pTier = proj.priority && proj.priority.tier || 'normal';
          var badge = createEl('span', 'proj-rank-badge' + (pTier === 'high' ? ' high' : pTier === 'medium' ? ' medium' : ''), String(rankNum));
          badge.setAttribute('aria-hidden', 'true');
          btn.appendChild(badge);
          var textWrap = createEl('span', 'agent-rail-text');
          textWrap.appendChild(createEl('span', 'agent-rail-name', proj.name || proj.id));
          var scoreVal = (proj.priority && knownCount(proj.priority.score)) ? (proj.priority.score + ' 分') : null;
          var sessVal = (proj.metrics && knownCount(proj.metrics.sessionCount)) ? (proj.metrics.sessionCount + ' 会话') : (proj.status === 'existing' ? '已登记' : '待统计');
          textWrap.appendChild(createEl('span', 'agent-rail-meta', [scoreVal, sessVal].filter(Boolean).join(' · ')));
          btn.appendChild(textWrap);
          btn.addEventListener('click', function () {
            selectedProjectId = proj.id;
            graphProjectId = proj.id;
            Array.from(railList.querySelectorAll('.agent-rail-item')).forEach(function (el) {
              el.setAttribute('aria-pressed', String(el === btn));
            });
            renderProjectStage(proj);
            var gn = document.getElementById('project-graph');
            if (gn && gn.open) renderGraph();
          });
          rowWrap.appendChild(btn);
          railList.appendChild(rowWrap);
        });

        rail.appendChild(railList);
        workbench.appendChild(rail);
        workbench.appendChild(stage);
        host.appendChild(workbench);

        var initialProj = sorted.find(function (p) { return p.id === selectedProjectId; }) || sorted[0];
        renderProjectStage(initialProj);

        if (key) {
          var next = Array.from(host.querySelectorAll('[data-focus-key]')).find(function (node) { return node.dataset.focusKey === key; });
          if (next) next.focus({ preventScroll: true });
        }
        updateImportCta();
      }

      function showBanner(kind, title, items) {
        var banner = document.getElementById('status-banner');
        if (!banner) return;
        banner.className = 'status-banner visible ' + (kind === 'error' ? 'is-error' : 'is-success');
        banner.replaceChildren();
        banner.appendChild(createEl('strong', '', title));
        if (Array.isArray(items) && items.length) {
          var list = createEl('div', 'receipt-list');
          items.forEach(function (p) {
            var row = createEl('div', 'receipt-item');
            var botStatus = p.botRef ? (p.discoveredBotId ? '已导入并复用 ' : p.botCreated ? '已新建并关联 ' : '已关联 ') +
              (p.botName || 'BOT') : '仅登记工程';
            var handoffStatus = p.handoff && p.handoff.delivered === true ? '交接材料已送达'
              : p.handoff && p.handoff.projectId ? '交接材料可查看'
                : p.botRef ? '交接材料待核查' : '';
            var info = createEl('div', '', p.name + ' · ' + botStatus + (handoffStatus ? ' · ' + handoffStatus : '') + (p.botProfileApplied === false ? ' · 建议配置待核查' : ''));
            row.appendChild(info);
            var links = createEl('div', 'toolbar-group');
            if (p.handoff && p.handoff.projectId && apiBaseUrl) {
              var htmlLink = createEl('a', 'btn', '打开交接网页 (HTML)');
              htmlLink.href = apiBaseUrl + '/handoff/' + encodeURIComponent(p.handoff.projectId) + '?token=' + encodeURIComponent(token) + '&format=html';
              htmlLink.target = '_blank';
              htmlLink.rel = 'noopener noreferrer';
              links.appendChild(htmlLink);
              var mdLink = createEl('a', 'btn', '查看交接文档 (MD)');
              mdLink.href = apiBaseUrl + '/handoff/' + encodeURIComponent(p.handoff.projectId) + '?token=' + encodeURIComponent(token) + '&format=md';
              mdLink.target = '_blank';
              mdLink.rel = 'noopener noreferrer';
              links.appendChild(mdLink);
            }
            if (links.childNodes.length) row.appendChild(links);
            list.appendChild(row);
          });
          banner.appendChild(list);
        }
      }

      function buildSelectionEntries() {
        var entries = [];
        (payload.projects || []).forEach(function (proj) {
          var d = draftMap.get(proj.id);
          if (!d || !d.checked || !d.rootPaths.size) return;
          var entry = {
            projectId: proj.id,
            rootPaths: Array.from(d.rootPaths).sort()
          };
          var selectedRoots = (proj.roots || []).filter(function (r) { return d.rootPaths.has(r.path); });
          var exactProjIds = new Set();
          selectedRoots.forEach(function (r) {
            (r.existingProjects || []).forEach(function (ep) { if (ep && ep.id) exactProjIds.add(ep.id); });
          });
          var existingList = Array.isArray(proj.existingProjects) ? proj.existingProjects : [];
          if (existingList.length > 0) {
            if (d.existingProjectId === ':new-project' && exactProjIds.size === 0) {
              entry.existingProjectId = null;
            } else if (d.existingProjectId && existingList.some(function (ep) { return ep && ep.id === d.existingProjectId; }) && (exactProjIds.size === 0 || exactProjIds.has(d.existingProjectId))) {
              entry.existingProjectId = d.existingProjectId;
            } else if (exactProjIds.size >= 1) {
              entry.existingProjectId = Array.from(exactProjIds)[0];
            } else {
              entry.existingProjectId = existingList[0].id;
            }
          }
          if (d.botChoice === ':create-bot') {
            entry.createBot = true;
            if (proj.recommendedBotProfile) {
              entry.useRecommendedProfile = true;
              if (proj.recommendedBotProfile.revision) entry.profileRevision = proj.recommendedBotProfile.revision;
            }
          } else if (d.botChoice.indexOf(':starter:') === 0) {
            entry.starterProfileId = d.botChoice.slice(9);
          } else if (d.botChoice.indexOf(':discovered:') === 0) {
            var template = discoveredBot(d.botChoice.slice(12));
            if (discoveredChoice(proj, template, d.rootPaths) === d.botChoice) entry.discoveredBotId = template.id;
          } else if (d.botChoice && d.botChoice !== ':project-only') entry.botRef = { type: 'BotInstanceRef', id: d.botChoice };
          entries.push(entry);
        });
        return entries;
      }

      function syncUnboundControls() {
        var hasDefBot = !!resolveDefaultBotRefId();
        var unboundTab = document.querySelector('[data-filter="unbound"]');
        if (unboundTab) unboundTab.style.display = hasDefBot ? '' : 'none';
        if (!hasDefBot && filterBy === 'unbound') {
          filterBy = 'all';
          document.querySelectorAll('[data-filter]').forEach(function (t) {
            t.classList.toggle('active', t.dataset.filter === 'all');
            t.setAttribute('aria-pressed', String(t.dataset.filter === 'all'));
          });
        }
        var selUnbound = document.getElementById('btn-select-unbound');
        if (selUnbound) selUnbound.style.display = hasDefBot ? '' : 'none';
      }

      async function importAttemptStorageKey(requestKey) {
        var bytes = new TextEncoder().encode(requestKey);
        var hash = await crypto.subtle.digest('SHA-256', bytes);
        return 'studio-discovery-import:' + Array.from(new Uint8Array(hash), function (byte) {
          return byte.toString(16).padStart(2, '0');
        }).join('');
      }

      async function runImport() {
        if (importing || staticSnapshot) return;
        var entries = buildSelectionEntries();
        if (!entries.length) {
          showBanner('error', '请至少勾选一个可导入的工程和目录。');
          return;
        }
        importing = true;
        updateImportCta();
        try {
          var scanId = payload.scanId;
          var requestKey = JSON.stringify([payload.spaceId, payload.scopeRevision, scanId, entries]);
          var storageKey = await importAttemptStorageKey(requestKey);
          var opId = importAttempts.get(requestKey);
          if (!opId) {
            try { opId = sessionStorage.getItem(storageKey); } catch (_) {}
            if (!opId) opId = 'web_import_' + crypto.randomUUID();
            importAttempts.set(requestKey, opId);
            try { sessionStorage.setItem(storageKey, opId); } catch (_) {}
          }
          var resp = await fetch(apiBaseUrl + '/api/import?token=' + encodeURIComponent(token), {
            method: 'POST',
            referrerPolicy: 'no-referrer',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              scanId: scanId,
              operationId: opId,
              projects: entries
            })
          });
          var data = await resp.json();
          if (!resp.ok || !data || data.ok === false || !Array.isArray(data.receipt && data.receipt.projects)) {
            showBanner('error', ((data && data.message) || '未收到确认回执。') + ' 可用同一选择重试，也可返回 Studio 检查资料库与目录授权后刷新。');
            if (data?.code === 'DPI_DISCOVERED_BOT_UNAVAILABLE') await refreshPreview({ importedProjectIds: [] });
            return;
          }
          var selectedSources = entries.filter(function (entry) { return entry.discoveredBotId; });
          var confirmedSources = new Map();
          var matchedSources = selectedSources.every(function (entry) {
            var rows = data.receipt.projects.filter(function (row) { return row.scanProjectId === entry.projectId; });
            var expectedBotRef = confirmedSources.get(entry.discoveredBotId);
            var row = rows[0];
            if (rows.length !== 1 || row.discoveredBotId !== entry.discoveredBotId || row.botRef?.type !== 'BotInstanceRef' ||
                !row.botRef.id || expectedBotRef && expectedBotRef !== row.botRef.id) return false;
            confirmedSources.set(entry.discoveredBotId, row.botRef.id);
            return true;
          });
          if (!matchedSources) {
            showBanner('error', '回执中的 BOT 与所选配置不一致。可用原选择重试，或回到 Studio 核对工程绑定。');
            return;
          }
          importAttempts.delete(requestKey);
          try { sessionStorage.removeItem(storageKey); } catch (_) {}
          var receiptProjects = data.receipt.projects;
          var created = new Set(receiptProjects.filter(function (p) { return p.botCreated && p.botRef; }).map(function (p) { return p.botRef.id; })).size;
          showBanner('success', '已确认导入 ' + receiptProjects.length + ' 个工程 · 实际新建 ' + created + ' 个 BOT', receiptProjects);
          var importedIds = receiptProjects.map(function (p) { return p && p.scanProjectId; }).filter(Boolean);
          importedIds.forEach(function (id) {
            var draft = draftMap.get(id);
            if (draft) draft.checked = false;
          });
          renderProjects();
          await refreshPreview({ importedProjectIds: importedIds, silentError: true });
        } catch (err) {
          showBanner('error', '暂未取得 Bot Studio 回执。可用同一选择重试，或回到 Studio 重新打开工程报告。');
        } finally {
          importing = false;
          updateImportCta();
        }
      }

      var lastControlPlaneRev = Number((payload.controlPlane && payload.controlPlane.revision) || 0);
      var controlPlaneEventSource = null;
      var controlPlaneRefreshTimer = null;

      function renderSyncStatusPill(statusOverride) {
        var pill = document.getElementById('sync-status-pill');
        if (!pill || staticSnapshot) return;
        var st = (statusOverride && typeof statusOverride === 'object') ? statusOverride : payload.controlPlane;
        if (!st || typeof st !== 'object') {
          pill.hidden = true;
          return;
        }
        var rev = Number.isFinite(st.revision) ? st.revision : lastControlPlaneRev;
        var mode = st.watcherMode === 'degraded-polling'
          ? '外置盘降级轮询'
          : st.watcherMode === 'native-watch'
            ? '实时监听'
            : '控制面就绪';
        var drift = Number.isFinite(st.driftCount)
          ? st.driftCount
          : ((payload.agentCapabilities && payload.agentCapabilities.summary && payload.agentCapabilities.summary.driftCount) || 0);
        pill.textContent = mode + ' · rev ' + rev + (drift > 0 ? ' · 漂移 ' + drift + ' 项' : '');
        pill.classList.toggle('is-drift', drift > 0);
        pill.hidden = false;
      }

      async function refreshPreview(options) {
        if (staticSnapshot || !apiBaseUrl) return;
        var opts = (options && typeof options === 'object' && !options.type) ? options : {};
        if (importing && !opts.importedProjectIds) return;
        try {
          var resp = await fetch(apiBaseUrl + '/api/preview?token=' + encodeURIComponent(token));
          var data = null;
          try { data = await resp.json(); } catch (_) { data = null; }
          if (!resp.ok || !data || data.ok === false || !Array.isArray(data.projects)) {
            if (!opts.silentError) {
              showBanner('error', (data && data.message) || '刷新数据失败，请返回 Bot Studio 检查状态后重试。');
            }
            return;
          }
          if (payload.scanId !== data.scanId) importAttempts.clear();
          payload = data;
          if (payload.controlPlane && Number.isFinite(payload.controlPlane.revision)) {
            lastControlPlaneRev = Math.max(lastControlPlaneRev, payload.controlPlane.revision);
          }
          renderSyncStatusPill();
          renderColdStartStrip();
          populateBatchBotSelect();
          populateAgentProjectFilter();
          populateSkillAgentFilter();
          syncUnboundControls();
          initDrafts(false, opts.importedProjectIds);
          renderKpis();
          renderProjects();
          renderScopeStickyBar();
          if (activeView === 'agents') renderAgentDirectory(buildSelectionEntries());
          if (activeView === 'skills') renderSkillDirectory();
          if (activeView === 'sessions') renderSessionDirectory();
          if (activeView === 'bots') renderBotDirectory(buildSelectionEntries());
        } catch (err) {
          if (!opts.silentError) {
            showBanner('error', '刷新数据失败：' + ((err && err.message) || '连接 Bot Studio 异常'));
          }
        }
      }

      var projectGraphEl = document.getElementById('project-graph');
      if (projectGraphEl) {
        projectGraphEl.addEventListener('toggle', function (event) {
          if (event.currentTarget.open) renderGraph();
        });
      }
      var graphSelectEl = document.getElementById('graph-project-select');
      if (graphSelectEl) {
        graphSelectEl.addEventListener('change', function (event) {
          graphProjectId = event.target.value;
          renderGraph();
        });
      }
      var viewGraphBtn = document.getElementById('btn-view-graph-project');
      if (viewGraphBtn) viewGraphBtn.addEventListener('click', function () { openProjectDetail(graphProjectId); });
      var viewProjectsBtn = document.getElementById('btn-view-projects');
      if (viewProjectsBtn) viewProjectsBtn.addEventListener('click', function () { showView('projects'); });
      var viewAgentsBtn = document.getElementById('btn-view-agents');
      if (viewAgentsBtn) viewAgentsBtn.addEventListener('click', function () { showView('agents'); });
      var viewSkillsBtn = document.getElementById('btn-view-skills');
      if (viewSkillsBtn) viewSkillsBtn.addEventListener('click', function () { showView('skills'); });
      var viewSessionsBtn = document.getElementById('btn-view-sessions');
      if (viewSessionsBtn) viewSessionsBtn.addEventListener('click', function () { showView('sessions'); });
      var viewBotsBtn = document.getElementById('btn-view-bots');
      if (viewBotsBtn) viewBotsBtn.addEventListener('click', function () { showView('bots'); });
      var sessionSearchEl = document.getElementById('session-search');
      if (sessionSearchEl) sessionSearchEl.addEventListener('input', function () { renderSessionDirectory(); });
      var sessionSortEl = document.getElementById('session-sort');
      if (sessionSortEl) sessionSortEl.addEventListener('change', function () { renderSessionDirectory(); });
      var skillSearchEl = document.getElementById('skill-search');
      if (skillSearchEl) skillSearchEl.addEventListener('input', function () { renderSkillDirectory(); });
      var skillKindEl = document.getElementById('skill-kind-filter');
      if (skillKindEl) skillKindEl.addEventListener('change', function () { renderSkillDirectory(); });
      var skillAgentEl = document.getElementById('skill-agent-filter');
      if (skillAgentEl) skillAgentEl.addEventListener('change', function () { renderSkillDirectory(); });
      var skillScopeEl = document.getElementById('skill-scope-filter');
      if (skillScopeEl) skillScopeEl.addEventListener('change', function () { renderSkillDirectory(); });
      var skillDraftPillEl = document.getElementById('btn-skill-draft-pill');
      if (skillDraftPillEl && skillScopeEl) {
        skillDraftPillEl.addEventListener('click', function () {
          skillScopeEl.value = skillScopeEl.value === 'draft' ? 'all' : 'draft';
          renderSkillDirectory();
        });
      }
      document.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape' && activeProposalDrawer) closeUnifiedProposalDrawer();
      });
      var agentFilterEl = document.getElementById('agent-filter');
      if (agentFilterEl) agentFilterEl.addEventListener('change', function () { renderAgentDirectory(buildSelectionEntries()); });
      var agentSortEl = document.getElementById('agent-sort');
      if (agentSortEl) agentSortEl.addEventListener('change', function () { renderAgentDirectory(buildSelectionEntries()); });
      var agentProjFilterEl = document.getElementById('agent-project-filter');
      if (agentProjFilterEl) {
        agentProjFilterEl.addEventListener('change', function (e) {
          agentFilterBy = e.target.value || '';
          renderProjects();
        });
      }
      var botFilterEl = document.getElementById('bot-filter');
      if (botFilterEl) botFilterEl.addEventListener('change', function () { renderBotDirectory(buildSelectionEntries()); });
      document.getElementById('search-input').addEventListener('input', function (e) {
        queryText = e.target.value || '';
        renderProjects();
      });
      document.getElementById('sort-select').addEventListener('change', function (e) {
        sortBy = e.target.value || 'priority';
        renderProjects();
      });
      document.querySelectorAll('[data-filter]').forEach(function (tab) {
        tab.setAttribute('aria-pressed', String(tab.dataset.filter === filterBy));
        tab.addEventListener('click', function () {
          filterBy = tab.dataset.filter || 'all';
          document.querySelectorAll('[data-filter]').forEach(function (t) {
            t.classList.toggle('active', t === tab);
            t.setAttribute('aria-pressed', String(t === tab));
          });
          renderProjects();
        });
      });
      document.getElementById('btn-select-new').addEventListener('click', function () {
        filterProjects(payload.projects || []).forEach(function (p) {
          var d = draftMap.get(p.id);
          if (d && p.status !== 'existing' && d.rootPaths.size > 0) d.checked = true;
        });
        renderProjects();
      });

      var selectUnboundEl = document.getElementById('btn-select-unbound');
      if (selectUnboundEl) {
        selectUnboundEl.addEventListener('click', function () {
          var defRefId = resolveDefaultBotRefId();
          (payload.projects || []).forEach(function (p) {
            var d = draftMap.get(p.id);
            if (d && !isBoundToDefaultBot(p) && d.rootPaths.size > 0) {
              d.checked = true;
              if (defRefId) {
                d.botChoice = defRefId;
                d.botChoiceExplicit = true;
              }
            }
          });
          renderProjects();
        });
      }
      document.getElementById('btn-select-top5').addEventListener('click', function () {
        var ranked = filterProjects(sortProjects(payload.projects || []));
        draftMap.forEach(function (d) { d.checked = false; });
        var picked = 0;
        for (var i = 0; i < ranked.length && picked < 5; i++) {
          var d = draftMap.get(ranked[i].id);
          if (d && d.rootPaths.size > 0) { d.checked = true; picked++; }
        }
        renderProjects();
      });
      document.getElementById('btn-clear').addEventListener('click', function () {
        draftMap.forEach(function (d) { d.checked = false; });
        renderProjects();
      });
      document.getElementById('btn-apply-batch-bot').addEventListener('click', function () {
        var val = document.getElementById('batch-bot-select').value;
        if (!val) return;
        (payload.projects || []).forEach(function (project) {
          var draft = draftMap.get(project.id);
          if (!draft.checked) return;
          if (val === ':recommended') useDefaultBotChoice(project, draft);
          else {
            draft.botChoice = val;
            draft.botChoiceExplicit = true;
          }
        });
        renderProjects();
      });
      document.getElementById('btn-confirm-import').addEventListener('click', runImport);
      var exportMetaBtn = document.getElementById('btn-export-meta-profile');
      if (exportMetaBtn) {
        exportMetaBtn.addEventListener('click', async function () {
          var entries = buildSelectionEntries();
          var vaultInput = document.getElementById('export-vault-name');
          var vaultName = vaultInput ? vaultInput.value.trim() : '';
          var selectedProjectIds = entries.map(function (e) { return e.projectId; });
          var selectedAgentRuntimes = getSelectedAgentRuntimes();
          var selectedExternalBots = Array.from(selectedExtBots.values());
          if (!selectedProjectIds.length && !selectedExternalBots.length && !generatedBots.length && !selectedAgentRuntimes.length) {
            selectedProjectIds = (payload.projects || []).slice(0, 6).map(function (p) { return p.id; });
          }
          if (!staticSnapshot && apiBaseUrl && token) {
            exportMetaBtn.disabled = true;
            try {
              var resp = await fetch(apiBaseUrl + '/api/export-meta-profile?token=' + encodeURIComponent(token), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  vaultName: vaultName,
                  createVault: Boolean(vaultName),
                  selectedProjectIds: selectedProjectIds,
                  selectedAgentRuntimes: selectedAgentRuntimes,
                  selectedExternalBots: selectedExternalBots,
                  generatedBots: generatedBots
                })
              });
              var data = null;
              try { data = await resp.json(); } catch {}
              if (resp.ok && data && data.ok !== false && data.metaProfile) {
                downloadTextFile(data.filename || 'botstudio-selective-meta-profile.json', JSON.stringify(data.metaProfile, null, 2), 'application/json;charset=utf-8');
                var botCnt = (data.metaProfile.bots || []).length;
                var msg = '已导出 Meta Profile（含 ' + botCnt + ' 个 BOT，格式 ' + data.metaProfile.schema + '）。';
                if (data.vaultCreated && data.vaultCreated.vaultName) {
                  msg = '已生成 Meta Profile 并创建新资料库「' + data.vaultCreated.vaultName + '」（' + botCnt + ' 个 BOT）。';
                }
                showBanner('ok', msg);
                return;
              }
            } catch {} finally {
              exportMetaBtn.disabled = false;
            }
          }
          var localBuilt = buildBrowserSelectiveMetaProfile({
            vaultName: vaultName,
            selectedProjectIds: selectedProjectIds,
            selectedAgentRuntimes: selectedAgentRuntimes,
            selectedExternalBots: selectedExternalBots,
            generatedBots: generatedBots
          });
          downloadTextFile(localBuilt.filename, JSON.stringify(localBuilt.metaProfile, null, 2), 'application/json;charset=utf-8');
          showBanner('ok', '已导出便携 Meta Profile：' + localBuilt.filename + '（含 ' + localBuilt.metaProfile.bots.length + ' 个 BOT）。');
        });
      }
      var applyAgentScopeBtn = document.getElementById('btn-apply-agent-scope');
      if (applyAgentScopeBtn) {
        applyAgentScopeBtn.addEventListener('click', async function () {
          var selectedIds = getSelectedAgentRuntimes();
          var rtSet = new Set(selectedIds);
          var matchedCount = 0;
          (payload.projects || []).forEach(function (p) {
            var d = draftMap.get(p.id);
            if (!d || p.status === 'existing' || d.rootPaths.size === 0) return;
            var hasRt = ((p.metrics && p.metrics.activeAgents) || []).some(function (a) {
              return rtSet.has(normalizeAgentRuntime(a.runtime || a.label));
            });
            if (hasRt) {
              d.checked = true;
              matchedCount++;
            } else if (deselectedAgentRuntimes.size > 0) {
              d.checked = false;
            }
          });
          if (!staticSnapshot && apiBaseUrl && token) {
            applyAgentScopeBtn.disabled = true;
            try {
              var resp = await fetch(apiBaseUrl + '/api/select-agents?token=' + encodeURIComponent(token), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ selectedAgentIds: selectedIds })
              });
              var data = null;
              try { data = await resp.json(); } catch {}
              if (resp.ok && data && data.ok !== false) {
                showBanner('ok', '已按所选 ' + selectedIds.length + ' 个 Agent 更新发现范围，并勾选 ' + matchedCount + ' 个关联待导入工程。');
                updateImportCta();
                return;
              }
            } catch {} finally {
              applyAgentScopeBtn.disabled = false;
            }
          }
          showBanner('ok', '已筛选 ' + selectedIds.length + ' 个 Agent（勾选 ' + matchedCount + ' 个关联工程；可点击「导出所选 Meta Profile」导出便携包）。');
          updateImportCta();
        });
      }
      var refreshBtn = document.getElementById('btn-refresh');
      if (refreshBtn) refreshBtn.addEventListener('click', function () { return refreshPreview(); });
      document.getElementById('btn-theme').addEventListener('click', function () {
        var root = document.documentElement;
        var cur = root.getAttribute('data-theme');
        var darkSys = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        root.setAttribute('data-theme', cur ? (cur === 'dark' ? 'light' : 'dark') : (darkSys ? 'light' : 'dark'));
      });

      populateBatchBotSelect();
      populateAgentProjectFilter();
      populateSkillAgentFilter();
      syncUnboundControls();
      if (staticSnapshot) {
        ['btn-select-new', 'btn-select-unbound', 'btn-select-top5', 'btn-clear', 'batch-bot-select'].forEach(function (id) {
          document.getElementById(id).disabled = true;
        });
      }
      initDrafts(true);
      renderSyncStatusPill();
      renderColdStartStrip();
      renderKpis();
      renderProjects();
      renderScopeStickyBar();

      if (!staticSnapshot && apiBaseUrl && token && typeof EventSource === 'function') {
        var scheduleControlPlaneRefresh = function () {
          if (controlPlaneRefreshTimer) clearTimeout(controlPlaneRefreshTimer);
          controlPlaneRefreshTimer = setTimeout(function () {
            controlPlaneRefreshTimer = null;
            refreshPreview({ silentError: true });
          }, 300);
        };
        try {
          controlPlaneEventSource = new EventSource(apiBaseUrl + '/api/control-plane/events?token=' + encodeURIComponent(token));
          controlPlaneEventSource.addEventListener('control-plane-status', function (evt) {
            try {
              var st = JSON.parse(evt.data || '{}');
              if (!st || typeof st !== 'object') return;
              if (payload.controlPlane || st.revision > 0 || st.driftCount > 0 || (st.watcherMode && st.watcherMode !== 'snapshot')) {
                renderSyncStatusPill(st);
              }
              if (Number.isFinite(st.revision) && st.revision > lastControlPlaneRev) {
                lastControlPlaneRev = st.revision;
                scheduleControlPlaneRefresh();
              }
            } catch {}
          });
          controlPlaneEventSource.addEventListener('control-plane-delta', function (evt) {
            try {
              var delta = JSON.parse(evt.data || '{}');
              if (!delta || typeof delta !== 'object') return;
              var prevRev = lastControlPlaneRev;
              if (Number.isFinite(delta.revision) && delta.revision > lastControlPlaneRev) {
                lastControlPlaneRev = delta.revision;
              }
              renderSyncStatusPill(delta.status || Object.assign({}, payload.controlPlane || {}, delta));
              if (delta.changed || (Number.isFinite(delta.revision) && delta.revision > prevRev)) {
                scheduleControlPlaneRefresh();
              }
            } catch {}
          });
          controlPlaneEventSource.onerror = function () {
            /* Keep static fallback cleanly; EventSource auto-reconnects when host is alive. */
          };
          var closeControlPlaneSse = function () {
            if (controlPlaneRefreshTimer) {
              clearTimeout(controlPlaneRefreshTimer);
              controlPlaneRefreshTimer = null;
            }
            if (controlPlaneEventSource) {
              try { controlPlaneEventSource.close(); } catch {}
              controlPlaneEventSource = null;
            }
          };
          window.addEventListener('pagehide', closeControlPlaneSse);
          window.addEventListener('beforeunload', closeControlPlaneSse);
        } catch {}
      }
    })();
  </script>
</body>
</html>`;
}

function writeStaticOverviewReport(reportsDir, payload) {
  if (typeof reportsDir !== 'string' || !path.isAbsolute(reportsDir)) return null;
  const resolvedDir = path.resolve(reportsDir);
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const scanPart = String(payload?.scanId || 'latest').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48) || 'latest';
  const target = path.join(resolvedDir, `discovery-overview-${scanPart}.html`);
  const tmp = path.join(resolvedDir, `.tmp-${process.pid}-${crypto.randomUUID()}.html`);
  const html = renderDiscoveryOverviewHtml({ payload, staticSnapshot: true });
  const file = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(file, html, 'utf8'); }
    finally { fs.closeSync(file); }
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return target;
}

class DiscoveryOverviewServer {
  constructor({
    getPreview,
    onImport,
    resolveHandoff,
    resolveReport,
    getControlPlaneStatus,
    getControlPlaneDiff,
    proposeControlPlaneSync,
    subscribeControlPlane,
    onImportBots,
    onSelectAgents,
    onExportMetaProfile,
    onSynthesizeAsset,
    onEvolutionDistill,
    onEvolutionPropose,
    onControlPlaneApply,
    onControlPlaneRollback,
    onEvolutionTimeline,
  } = {}) {
    if (typeof getPreview !== 'function' || typeof onImport !== 'function') {
      throw new TypeError('DiscoveryOverviewServer requires getPreview and onImport handlers');
    }
    this.getPreview = getPreview;
    this.onImport = onImport;
    this.resolveHandoff = typeof resolveHandoff === 'function' ? resolveHandoff : () => null;
    this.resolveReport = typeof resolveReport === 'function' ? resolveReport : () => null;
    this.getControlPlaneStatus = typeof getControlPlaneStatus === 'function' ? getControlPlaneStatus : null;
    this.getControlPlaneDiff = typeof getControlPlaneDiff === 'function' ? getControlPlaneDiff : null;
    this.proposeControlPlaneSync = typeof proposeControlPlaneSync === 'function' ? proposeControlPlaneSync : null;
    this.subscribeControlPlane = typeof subscribeControlPlane === 'function' ? subscribeControlPlane : null;
    this.onImportBots = typeof onImportBots === 'function' ? onImportBots : null;
    this.onSelectAgents = typeof onSelectAgents === 'function' ? onSelectAgents : null;
    this.onExportMetaProfile = typeof onExportMetaProfile === 'function' ? onExportMetaProfile : null;
    this.onSynthesizeAsset = typeof onSynthesizeAsset === 'function' ? onSynthesizeAsset : null;
    this.onEvolutionDistill = typeof onEvolutionDistill === 'function' ? onEvolutionDistill : null;
    this.onEvolutionPropose = typeof onEvolutionPropose === 'function' ? onEvolutionPropose : null;
    this.onControlPlaneApply = typeof onControlPlaneApply === 'function' ? onControlPlaneApply : null;
    this.onControlPlaneRollback = typeof onControlPlaneRollback === 'function' ? onControlPlaneRollback : null;
    this.onEvolutionTimeline = typeof onEvolutionTimeline === 'function' ? onEvolutionTimeline : null;
    this.token = crypto.randomBytes(24).toString('hex');
    this.server = null;
    this.baseUrl = '';
    this._sseClients = new Set();
    this._sseUnsub = null;
  }

  _checkJsonPostSecurity(req, res, forbiddenMessage) {
    if (req.headers.origin && req.headers.origin !== this.baseUrl) {
      this._sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: forbiddenMessage });
      return false;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
      this._sendJson(res, 415, { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: '请使用 application/json 请求体' });
      return false;
    }
    return true;
  }

  async ensureStarted() {
    if (this.server && this.baseUrl) return this.baseUrl;
    const server = http.createServer((req, res) => {
      void this._handleRequest(req, res);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    this.server = server;
    const addr = server.address();
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
    if (typeof this.subscribeControlPlane === 'function' && !this._sseUnsub) {
      try {
        const unsub = this.subscribeControlPlane(delta => {
          this._broadcastSse('control-plane-delta', this._sanitizeControlPlaneDelta(delta));
        });
        if (typeof unsub === 'function') this._sseUnsub = unsub;
      } catch {}
    }
    return this.baseUrl;
  }

  _sanitizeControlPlaneDelta(delta) {
    if (!delta || typeof delta !== 'object') return { changed: false };
    return {
      epoch: Number.isFinite(delta.epoch) ? delta.epoch : 1,
      revision: Number.isFinite(delta.revision) ? delta.revision : 0,
      changed: Boolean(delta.changed),
      ...(delta.reason ? { reason: String(delta.reason) } : {}),
      ...(delta.watcherMode ? { watcherMode: String(delta.watcherMode) } : {}),
      ...(Number.isFinite(delta.driftCount) ? { driftCount: delta.driftCount } : {}),
      ...(Number.isFinite(delta.sharedLiveCount) ? { sharedLiveCount: delta.sharedLiveCount } : {}),
      ...(Number.isFinite(delta.replicatedSyncedCount) ? { replicatedSyncedCount: delta.replicatedSyncedCount } : {}),
      ...(delta.merkleRoot ? { merkleRoot: String(delta.merkleRoot) } : {}),
      ...(Array.isArray(delta.changedAssets)
        ? {
          changedAssets: delta.changedAssets.map(a => ({
            key: String(a?.key || ''),
            change: String(a?.change || ''),
            prevHash: a?.prevHash || null,
            nextHash: a?.nextHash || null,
          })),
        }
        : {}),
      ...(delta.summary && typeof delta.summary === 'object' ? { summary: { ...delta.summary } } : {}),
      ...(delta.status && typeof delta.status === 'object' ? { status: sanitizeControlPlane(delta.status) } : {}),
    };
  }

  async _resolveControlPlaneStatus() {
    if (this.getControlPlaneStatus) {
      const raw = await this.getControlPlaneStatus();
      if (raw && typeof raw === 'object') {
        const clean = sanitizeControlPlane(raw);
        return { ok: true, ...clean };
      }
    }
    const payload = await this.getPreview();
    const cp = sanitizeControlPlane(payload?.controlPlane) || {};
    const caps = sanitizeAgentCapabilities(payload?.agentCapabilities);
    const capSum = caps?.summary || {};
    const fallbackMerkle = caps ? computeControlPlaneMerkle(caps).merkleRoot : '';
    return {
      ok: true,
      epoch: cp.epoch ?? 1,
      revision: cp.revision ?? 0,
      watcherMode: cp.watcherMode || 'snapshot',
      merkleRoot: cp.merkleRoot || capSum.merkleRoot || fallbackMerkle || '',
      driftCount: cp.driftCount ?? capSum.driftCount ?? 0,
      sharedLiveCount: cp.sharedLiveCount ?? capSum.sharedLiveCount ?? 0,
      replicatedSyncedCount: cp.replicatedSyncedCount ?? capSum.replicatedSyncedCount ?? 0,
      watchedDirsCount: cp.watchedDirsCount ?? 0,
      degradedDirsCount: cp.degradedDirsCount ?? 0,
      lastRefreshedAt: cp.lastRefreshedAt || payload?.generatedAt || null,
      botSyncSummary: cp.botSyncSummary || null,
      botSyncByBot: cp.botSyncByBot || null,
    };
  }

  _sanitizePlanResponse(rawResult, catalog = []) {
    const rawPlan = (rawResult && rawResult.plan && typeof rawResult.plan === 'object')
      ? rawResult.plan
      : (rawResult && typeof rawResult === 'object' ? rawResult : {});
    const actions = Array.isArray(rawPlan.actions)
      ? rawPlan.actions.map(action => {
        if (!action || typeof action !== 'object') return {};
        const { raw, content, physicalPath, filePath, path: _p, ...safe } = action;
        return safe;
      })
      : [];
    const cleanPlan = {
      schemaVersion: String(rawPlan.schemaVersion || 'openbot.control-plane-sync-plan/1'),
      createdAt: rawPlan.createdAt || new Date().toISOString(),
      planHash: String(rawPlan.planHash || ''),
      riskLevel: String(rawPlan.riskLevel || 'low'),
      requiresApproval: Boolean(rawPlan.requiresApproval),
      blocked: Boolean(rawPlan.blocked),
      blockReasons: (Array.isArray(rawPlan.blockReasons) ? rawPlan.blockReasons : []).map(redactPreviewLine),
      actions,
    };
    let diffPreview = [];
    if (Array.isArray(rawResult?.diffPreview)) {
      diffPreview = rawResult.diffPreview.map(entry => ({
        slug: String(entry?.slug || ''),
        kind: String(entry?.kind || ''),
        syncTopology: entry?.syncTopology ? String(entry.syncTopology) : '',
        diffSummary: sanitizeDiffSummary(entry?.diffSummary || entry?.diff),
      }));
    } else if (Array.isArray(catalog) && catalog.length) {
      const seen = new Set();
      for (const act of actions) {
        const slug = String(act?.slug || '').toLowerCase();
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        const match = catalog.find(c => String(c?.name || '').toLowerCase() === slug);
        if (match && match.diffSummary) {
          diffPreview.push({
            slug: match.name,
            kind: match.kind,
            syncTopology: match.syncTopology || '',
            diffSummary: sanitizeDiffSummary(match.diffSummary),
          });
        }
      }
    }
    return { ok: true, plan: cleanPlan, diffPreview };
  }

  _broadcastSse(eventName, data) {
    if (!this._sseClients.size) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of [...this._sseClients]) {
      try {
        if (!client.res.writableEnded && !client.res.destroyed) {
          client.res.write(frame);
        }
      } catch {
        this._dropSseClient(client);
      }
    }
  }

  _dropSseClient(client) {
    if (!client) return;
    this._sseClients.delete(client);
    if (client.heartbeat) clearInterval(client.heartbeat);
    try {
      if (!client.res.writableEnded) client.res.end();
    } catch {}
  }

  async overviewUrl() {
    const base = await this.ensureStarted();
    return `${base}/overview?token=${encodeURIComponent(this.token)}`;
  }

  _sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer'
    });
    res.end(body);
  }

  async _readJsonBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Request body too large');
        err.statusCode = 413;
        throw err;
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw.trim()) return {};
    try {
      return JSON.parse(raw);
    } catch {
      const err = new Error('Invalid JSON payload');
      err.statusCode = 400;
      throw err;
    }
  }

  async _handleRequest(req, res) {
    try {
      const url = new URL(req.url || '/', this.baseUrl || 'http://127.0.0.1');
      if (req.headers.host !== new URL(this.baseUrl).host || url.origin !== this.baseUrl) {
        return this._sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: '请从 Bot Studio 打开本机报告' });
      }
      const providedToken = url.searchParams.get('token') || '';
      if (!timingSafeEqualStr(providedToken, this.token)) {
        return this._sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: '无效或已过期的访问令牌' });
      }

      if (req.method === 'GET' && url.pathname === '/overview') {
        const payload = await this.getPreview();
        const html = renderDiscoveryOverviewHtml({
          payload,
          apiBaseUrl: this.baseUrl,
          token: this.token,
          staticSnapshot: false
        });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/preview') {
        const payload = await this.getPreview();
        return this._sendJson(res, 200, reportPreview(payload));
      }

      if (req.method === 'GET' && url.pathname === '/api/control-plane/status') {
        const status = await this._resolveControlPlaneStatus();
        return this._sendJson(res, 200, status);
      }

      if (req.method === 'GET' && url.pathname === '/api/control-plane/diff') {
        const since = Number.parseInt(url.searchParams.get('since') || '0', 10) || 0;
        if (this.getControlPlaneDiff) {
          const rawDiff = await this.getControlPlaneDiff(since);
          const deltas = Array.isArray(rawDiff?.deltas)
            ? rawDiff.deltas.map(d => this._sanitizeControlPlaneDelta(d))
            : [];
          return this._sendJson(res, 200, {
            ok: true,
            epoch: Number.isFinite(rawDiff?.epoch) ? rawDiff.epoch : 1,
            currentRevision: Number.isFinite(rawDiff?.currentRevision) ? rawDiff.currentRevision : 0,
            sinceRevision: since,
            truncated: Boolean(rawDiff?.truncated),
            deltas,
          });
        }
        const status = await this._resolveControlPlaneStatus();
        return this._sendJson(res, 200, {
          ok: true,
          epoch: status.epoch ?? 1,
          currentRevision: status.revision ?? 0,
          sinceRevision: since,
          truncated: false,
          deltas: [],
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/control-plane/events') {
        const status = await this._resolveControlPlaneStatus();
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          'Connection': 'keep-alive',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        const client = { req, res, heartbeat: null };
        client.heartbeat = setInterval(() => {
          try {
            if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n');
            else this._dropSseClient(client);
          } catch {
            this._dropSseClient(client);
          }
        }, 25000);
        if (typeof client.heartbeat.unref === 'function') client.heartbeat.unref();
        this._sseClients.add(client);
        const cleanup = () => this._dropSseClient(client);
        req.on('close', cleanup);
        res.on('close', cleanup);
        res.write(`event: control-plane-status\ndata: ${JSON.stringify(status)}\n\n`);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/control-plane/propose') {
        if (req.headers.origin && req.headers.origin !== this.baseUrl) {
          return this._sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: '请在本机报告页面预览同步方案' });
        }
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
          return this._sendJson(res, 415, { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: '请使用 application/json 请求体' });
        }
        const body = await this._readJsonBody(req);
        if (!Array.isArray(body.actions) || body.actions.length === 0) {
          return this._sendJson(res, 400, { ok: false, code: 'INVALID_ACTIONS', message: 'actions 必须是非空数组' });
        }
        const payload = await this.getPreview();
        const catalog = sanitizeAgentCapabilities(payload?.agentCapabilities)?.catalog || [];
        let rawResult;
        if (this.proposeControlPlaneSync) {
          rawResult = await this.proposeControlPlaneSync(body.actions);
        } else {
          rawResult = buildSyncPlan(body.actions, { requiresApproval: true });
        }
        return this._sendJson(res, 200, this._sanitizePlanResponse(rawResult, catalog));
      }

      if (req.method === 'POST' && url.pathname === '/api/import') {
        if (!this._checkJsonPostSecurity(req, res, '请在本机报告页面确认导入')) return;
        const body = await this._readJsonBody(req);
        const receipt = await this.onImport(body);
        return this._sendJson(res, 200, { ok: true, receipt });
      }

      if (req.method === 'POST' && url.pathname === '/api/import-bots') {
        if (!this._checkJsonPostSecurity(req, res, '请在本机报告页面导入外部 BOT')) return;
        const body = await this._readJsonBody(req);
        if (!this.onImportBots) {
          return this._sendJson(res, 501, {
            ok: false,
            code: 'BOT_IMPORT_UNAVAILABLE',
            message: '当前总控台未接入实时 BOT 导入，可点击「导出所选 Meta Profile」后在 Bot Studio 导入。',
          });
        }
        const receipt = await this.onImportBots(body);
        return this._sendJson(res, 200, { ok: true, ...(receipt && typeof receipt === 'object' ? receipt : { receipt }) });
      }

      if (req.method === 'POST' && url.pathname === '/api/select-agents') {
        if (!this._checkJsonPostSecurity(req, res, '请在本机报告页面更新 Agent 发现范围')) return;
        const body = await this._readJsonBody(req);
        if (this.onSelectAgents) {
          const result = await this.onSelectAgents(body);
          return this._sendJson(res, 200, { ok: true, ...(result && typeof result === 'object' ? result : { state: result }) });
        }
        const selected = Array.isArray(body.selectedAgentIds) ? body.selectedAgentIds : [];
        return this._sendJson(res, 200, { ok: true, selectedAgentIds: selected, fallback: true });
      }

      if (req.method === 'POST' && url.pathname === '/api/export-meta-profile') {
        if (!this._checkJsonPostSecurity(req, res, '请在本机报告页面导出 Meta Profile')) return;
        const body = await this._readJsonBody(req);
        if (this.onExportMetaProfile) {
          const exported = await this.onExportMetaProfile(body);
          if (exported && exported.ok === false) {
            return this._sendJson(res, 400, exported);
          }
          return this._sendJson(res, 200, { ok: true, ...(exported && typeof exported === 'object' ? exported : {}) });
        }
        const synth = getSessionAssetSynthesizer();
        if (typeof synth.buildSelectiveMetaProfile !== 'function') {
          return this._sendJson(res, 501, { ok: false, code: 'META_PROFILE_BUILDER_UNAVAILABLE', message: 'Meta Profile 构建模块不可用' });
        }
        const payload = await this.getPreview();
        const built = await synth.buildSelectiveMetaProfile({ ...body, payload });
        if (built && built.ok === false) {
          return this._sendJson(res, 400, built);
        }
        return this._sendJson(res, 200, {
          ok: true,
          filename: built.filename || 'botstudio-selective-meta-profile.json',
          metaProfile: built.metaProfile,
          selectionSummary: built.selectionSummary || null,
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/synthesize-asset') {
        if (!this._checkJsonPostSecurity(req, res, '请在本机报告页面生成会话能力资产')) return;
        const body = await this._readJsonBody(req);
        if (this.onSynthesizeAsset) {
          const result = await this.onSynthesizeAsset(body);
          return this._sendJson(res, 200, { ok: true, ...(result && typeof result === 'object' && result.asset ? result : { asset: result }) });
        }
        const synth = getSessionAssetSynthesizer();
        if (typeof synth.synthesizeFromSessionContext !== 'function') {
          return this._sendJson(res, 501, { ok: false, code: 'SYNTHESIZER_UNAVAILABLE', message: '会话蒸馏引擎不可用' });
        }
        const payload = await this.getPreview();
        const asset = await synth.synthesizeFromSessionContext({ ...body, payload });
        return this._sendJson(res, 200, { ok: true, asset });
      }

      if (req.method === 'POST' && url.pathname === '/api/evolution/distill') {
        if (!this._checkJsonPostSecurity(req, res, '请在本机报告页面执行会话提炼')) return;
        const body = await this._readJsonBody(req);
        if (this.onEvolutionDistill) {
          const out = await this.onEvolutionDistill(body);
          if (out && out.ok === false) return this._sendJson(res, 400, out);
          return this._sendJson(res, 200, {
            ok: true,
            ...(out && typeof out === 'object' ? out : {}),
            ...(Array.isArray(out?.assets) ? { assets: out.assets.map(sanitizeEvolutionAsset).filter(Boolean) } : {}),
          });
        }
        const payload = await this.getPreview();
        const synth = getSessionAssetSynthesizer();
        const scope = body.scope && typeof body.scope === 'object' ? body.scope : {};
        const projIds = Array.isArray(scope.projectIds) ? scope.projectIds : [];
        const agentIds = Array.isArray(scope.agentIds) ? scope.agentIds : [];
        const targetRuntime = agentIds[0] || '';
        const targetProjectId = projIds[0] || '';
        const kinds = body.assetKind ? [body.assetKind] : ['skill', 'bot'];
        const assets = [];
        const mode = body.mode === 't1' ? 't1' : 't0';
        const core = getEvolutionCore();
        if (typeof synth.synthesizeFromSessionContext === 'function') {
          for (const k of kinds) {
            const rawAsset = await synth.synthesizeFromSessionContext({
              targetType: k,
              scopeKind: targetProjectId ? 'project' : 'agent',
              runtime: targetRuntime,
              projectId: targetProjectId,
              payload,
            });
            if (!rawAsset) continue;
            const rawSessions = Number(payload?.machineSummary?.totalReadableSessions) || Math.max(1, (payload?.projects || []).length);
            const evCount = Array.isArray(rawAsset.evidence) ? rawAsset.evidence.length : 1;
            const baseMeta = typeof core.normalizeEvolutionMeta === 'function'
              ? core.normalizeEvolutionMeta({
                stage: mode === 't1' ? 'verified' : 'draft',
                tier: mode === 't1' ? 'T1' : 'T0',
                version: mode === 't1' ? 1 : 0,
                funnel: { rawSessions, l1Patterns: Math.max(1, evCount), l2Rules: 1 },
                evidenceRefs: [{ sessionId: 'local-distill', agentId: targetRuntime || 'shared', turnRange: '1-5', snippetHash: String(rawAsset.canonicalHash || '').slice(0, 64), lineRef: 'L1' }],
                holdout: mode === 't1' ? { status: 'insufficient_holdout', coverage: 0, fpr: 0, lift: 1.0 } : null,
              })
              : {
                stage: 'draft',
                tier: 'T0',
                version: 0,
                funnel: { rawSessions, l1Patterns: Math.max(1, evCount), l2Rules: 1 },
                evidenceRefs: [{ sessionId: 'local-distill', agentId: targetRuntime || 'shared', turnRange: '1-5', snippetHash: String(rawAsset.canonicalHash || '').slice(0, 64), lineRef: 'L1' }],
                holdout: null,
                managedMode: 'auto',
                qualityTier: 'T0-Deterministic',
                updatedAt: new Date().toISOString(),
              };
            assets.push(sanitizeEvolutionAsset({
              ...rawAsset,
              id: body.targetAssetId || rawAsset.slug,
              degraded: mode === 't1' ? 'no-key' : null,
              evolutionMeta: baseMeta,
            }));
          }
        }
        return this._sendJson(res, 200, {
          ok: true,
          mode,
          degraded: mode === 't1' ? 'no-key' : null,
          assets,
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/evolution/propose') {
        if (!this._checkJsonPostSecurity(req, res, '请在本机报告页面生成变更提案')) return;
        const body = await this._readJsonBody(req);
        if (this.onEvolutionPropose) {
          const out = await this.onEvolutionPropose(body);
          if (out && out.ok === false) return this._sendJson(res, 400, out);
          return this._sendJson(res, 200, { ok: true, ...(out && typeof out === 'object' ? out : {}) });
        }
        const kind = ['import', 'promote-manual', 'evolution-upgrade', 'drift-resolve'].includes(body.kind) ? body.kind : 'import';
        const assetId = String(body.assetId || body.assetPayload?.slug || 'asset');
        const payload = await this.getPreview();
        const targetBotId = String(body.botId || payload?.defaultBotId || payload?.bots?.[0]?.botId || payload?.bots?.[0]?.ref?.id || 'studio-default-bot');
        if (typeof controlPlaneSync.buildEvolutionProposal === 'function') {
          const out = controlPlaneSync.buildEvolutionProposal({
            kind,
            assetId,
            botId: targetBotId,
            driftStrategy: body.driftStrategy || 'keep-managed',
            gateSummary: '密钥扫描已通过 · 仅写入 Bot Studio 资料库',
            skillPayload: body.assetPayload || null,
          });
          if (out && out.ok === false) return this._sendJson(res, 400, out);
          const proposalObj = out.proposal || out;
          return this._sendJson(res, 200, {
            ok: true,
            proposal: {
              ...proposalObj,
              gateSummary: proposalObj.gateSummary || '密钥扫描已通过 · 仅写入 Bot Studio 资料库',
              safetyPromise: '仅写入 Bot Studio 资料库，不改动原工程与外部 BOT',
            },
          });
        }
        const actions = [{
          type: kind === 'drift-resolve' ? 'align-agent-copy' : 'upgrade-bot-pin',
          slug: assetId,
          kind,
          botId: body.botId || '',
          driftStrategy: body.driftStrategy || 'keep-managed',
        }];
        const plan = buildSyncPlan(actions, { requiresApproval: true });
        return this._sendJson(res, 200, {
          ok: true,
          proposal: {
            schemaVersion: 'openbot.evolution-proposal/1',
            kind,
            assetId,
            botId: body.botId || '',
            driftStrategy: body.driftStrategy || null,
            planHash: plan.planHash,
            riskLevel: plan.riskLevel,
            requiresApproval: true,
            blocked: plan.blocked,
            blockReasons: plan.blockReasons,
            gateSummary: '密钥扫描已通过 · 仅写入 Bot Studio 资料库',
            safetyPromise: '仅写入 Bot Studio 资料库，不改动原工程与外部 BOT',
            actions: plan.actions,
          },
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/control-plane/apply') {
        if (!this._checkJsonPostSecurity(req, res, '请在本机报告页面审批写入')) return;
        const body = await this._readJsonBody(req);
        const proposal = body.proposal && typeof body.proposal === 'object' ? body.proposal : null;
        const planHash = typeof body.planHash === 'string' ? body.planHash : '';
        if (!proposal || !planHash || !timingSafeEqualStr(planHash, String(proposal.planHash || ''))) {
          return this._sendJson(res, 400, { ok: false, code: 'PLAN_HASH_MISMATCH', message: '提案校验摘要 (planHash) 不一致，已拒绝写入。' });
        }
        if (this.onControlPlaneApply) {
          const receipt = await this.onControlPlaneApply(body);
          if (receipt && receipt.ok === false) return this._sendJson(res, 400, receipt);
          return this._sendJson(res, 200, { ok: true, ...(receipt && typeof receipt === 'object' ? receipt : { receipt }) });
        }
        return this._sendJson(res, 501, {
          ok: false,
          code: 'APPLY_UNAVAILABLE',
          message: '当前总控台未连接宿主写入事务，请在 Bot Studio 内执行审批写入。',
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/control-plane/rollback') {
        if (!this._checkJsonPostSecurity(req, res, '请在本机报告页面审批回滚')) return;
        const body = await this._readJsonBody(req);
        const txId = typeof body.txId === 'string' && body.txId.trim()
          ? body.txId.trim()
          : (typeof body.operationId === 'string' && body.operationId.trim() ? body.operationId.trim() : '');
        const hasAssetTarget = body.evolution === true && typeof body.assetId === 'string' && body.assetId.trim().length > 0;
        if (!txId && !hasAssetTarget) {
          return this._sendJson(res, 400, { ok: false, code: 'INVALID_ROLLBACK_INPUT', message: '缺少待回滚的事务编号 (txId)。' });
        }
        if (this.onControlPlaneRollback) {
          const receipt = await this.onControlPlaneRollback({ ...body, txId, evolution: body.evolution !== false });
          if (receipt && receipt.ok === false) return this._sendJson(res, 400, receipt);
          return this._sendJson(res, 200, { ok: true, ...(receipt && typeof receipt === 'object' ? receipt : { receipt }) });
        }
        return this._sendJson(res, 501, {
          ok: false,
          code: 'ROLLBACK_UNAVAILABLE',
          message: '当前总控台未连接宿主回滚事务，请在 Bot Studio 内执行回滚。',
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/evolution/timeline') {
        const assetId = url.searchParams.get('assetId') || null;
        const limitRaw = Number.parseInt(url.searchParams.get('limit') || '50', 10);
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;
        if (this.onEvolutionTimeline) {
          const out = await this.onEvolutionTimeline({ assetId, limit });
          return this._sendJson(res, 200, {
            ok: true,
            events: Array.isArray(out?.events) ? out.events : (Array.isArray(out) ? out : []),
          });
        }
        return this._sendJson(res, 200, { ok: true, events: [] });
      }

      if (req.method === 'GET' && (url.pathname === '/report/template' || url.pathname === '/report/overview')) {
        const kind = url.pathname === '/report/template' ? 'template' : 'overview';
        const filePath = await this.resolveReport(kind);
        if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
          return this._sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '未找到对应的本地报告文件' });
        }
        let content = null;
        try {
          const stat = fs.lstatSync(filePath);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            content = fs.readFileSync(filePath, 'utf8');
          }
        } catch (_) {}
        if (content === null) {
          return this._sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '报告文件不存在或不可读取' });
        }
        const download = url.searchParams.get('download') === '1';
        const filename = kind === 'template' ? 'discovery-report.html' : 'discovery-overview.html';
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
          ...(download ? { 'Content-Disposition': `attachment; filename="${filename}"` } : {})
        });
        res.end(content);
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/handoff/')) {
        const projectId = decodeURIComponent(url.pathname.slice('/handoff/'.length));
        const format = url.searchParams.get('format') === 'md' ? 'md' : 'html';
        const filePath = this.resolveHandoff(projectId, format);
        if (!filePath) return this._sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '未找到该工程的交接文件' });
        const content = fs.readFileSync(filePath, 'utf8');
        res.writeHead(200, {
          'Content-Type': format === 'html' ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        });
        res.end(content);
        return;
      }

      return this._sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Unknown endpoint' });
    } catch (error) {
      const status = error?.statusCode || (error?.code?.startsWith('DPI_') || error?.code?.startsWith('DISCOVERY_') ? 400 : 500);
      return this._sendJson(res, status, {
        ok: false,
        code: error?.code || 'OVERVIEW_SERVER_ERROR',
        message: error?.message || '处理请求失败'
      });
    }
  }

  async close() {
    if (typeof this._sseUnsub === 'function') {
      try { this._sseUnsub(); } catch {}
      this._sseUnsub = null;
    }
    for (const client of [...this._sseClients]) {
      if (client.heartbeat) clearInterval(client.heartbeat);
      try { if (!client.res.writableEnded) client.res.end(); } catch {}
      try { client.res.socket?.destroy(); } catch {}
    }
    this._sseClients.clear();
    const srv = this.server;
    this.server = null;
    this.baseUrl = '';
    if (!srv) return;
    await new Promise(resolve => {
      try {
        srv.close(() => resolve());
        if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      } catch { resolve(); }
    });
  }
}

module.exports = {
  DiscoveryOverviewServer,
  reportPreview,
  renderDiscoveryOverviewHtml,
  writeStaticOverviewReport,
  escapeHtml,
  // Reuse the exact local artwork projection for the standalone template
  // report. Keeping this in one module prevents the live overview and the
  // saved HTML report from drifting into different logo sets.
  getReportLogos,
  reportBotLogos
};
