'use strict';

// Built-in read-only adapter for skill-center onto UnifiedCasPackSubstrate & PluginSlotBus.
// Strictly read-only: wraps buildSkillCenterCatalog & readSkillLinks with zero DB lock grabbing.
const { buildSkillCenterCatalog, readSkillLinks } = require('../skill-center');
const { SUBSTRATE_SCHEMA, OFFICIAL_PUBLISHER } = require('../unified-cas-pack-substrate');

const PLUGIN_ID = 'skill-center';
const HTML_TAG_RE = /<\/?[a-z][^>]*>/gi;
const SECRET_RE = /(?:sk-[A-Za-z0-9_-]{8,}|gh[po]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|private[_-]?key)\s*[:=]\s*["']?[^\s"',;}{]+["']?)/gi;

const PACK_DESCRIPTOR = Object.freeze({
  schema: SUBSTRATE_SCHEMA,
  packKind: 'declarative-asset',
  packId: PLUGIN_ID,
  name: 'Skill Center',
  version: '1.0.0',
  stateSchemaMajor: 1,
  publisher: OFFICIAL_PUBLISHER,
  slots: Object.freeze(['right-pane']),
  capabilities: Object.freeze(['skill-center.catalog.read', 'skill-center.links.read']),
});

const EMPTY_OBJECT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {},
});

function scrubText(value, maxLen = 240) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '[stripped]')
    .replace(HTML_TAG_RE, '')
    .replace(/javascript\s*:/gi, '')
    .replace(SECRET_RE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function resolvePackState(substrate) {
  if (!substrate || typeof substrate.resolveActive !== 'function') {
    return { active: false, status: 'builtin', version: PACK_DESCRIPTOR.version, releaseDigest: null };
  }
  const active = substrate.resolveActive(PACK_DESCRIPTOR.packKind, PACK_DESCRIPTOR.packId);
  return {
    active: active.active === true,
    status: active.active ? 'cas-active' : (active.status || 'not-installed'),
    version: active.version || PACK_DESCRIPTOR.version,
    releaseDigest: active.releaseDigest || null,
  };
}

function createSkillCenterAdapter(deps = {}) {
  const guard = typeof deps.guard === 'function' ? deps.guard : () => {};

  async function readCatalogReadOnly() {
    if (typeof deps.getCatalog === 'function') {
      return deps.getCatalog();
    }
    const bots = typeof deps.getBots === 'function' ? deps.getBots() : deps.bots;
    if (!Array.isArray(bots) || typeof deps.listBotSkills !== 'function') {
      return { bots: [], skills: [], coverage: { totalBots: 0, completedBots: 0 }, unconfigured: true };
    }
    return buildSkillCenterCatalog({ bots, listBotSkills: deps.listBotSkills, guard });
  }

  function readLinksReadOnly() {
    if (!deps.linksDirectory || typeof deps.linksDirectory !== 'string') return [];
    try {
      return readSkillLinks(deps.linksDirectory);
    } catch (_) {
      return [];
    }
  }

  function summarizeCatalog(catalog, links) {
    const skills = Array.isArray(catalog?.skills) ? catalog.skills : [];
    const coverage = catalog?.coverage || { totalBots: 0, completedBots: 0 };
    let enabledCount = 0;
    let issueCount = 0;
    const preview = [];
    for (const skill of skills) {
      const hasEnabled = Array.isArray(skill.bots) && skill.bots.some(b => b?.state === 'enabled');
      if (hasEnabled) enabledCount += 1;
      const issues = Array.isArray(skill.issues) ? skill.issues : [];
      if (issues.length > 0) issueCount += 1;
      if (preview.length < 24) {
        preview.push({
          id: scrubText(String(skill.id || ''), 64),
          slug: scrubText(String(skill.slug || ''), 100),
          name: scrubText(String(skill.name || skill.slug || ''), 120),
          source: scrubText(String(skill.source || 'library'), 32),
          summary: scrubText(String(skill.summary || ''), 240),
          enabledBots: Array.isArray(skill.bots) ? skill.bots.filter(b => b?.state === 'enabled').length : 0,
          issues: issues.map(i => scrubText(String(i), 48)).filter(Boolean),
        });
      }
    }
    return {
      totalSkills: skills.length,
      enabledSkills: enabledCount,
      issueSkills: issueCount,
      linkedWorkflows: links.length,
      coverage: {
        totalBots: Number.isSafeInteger(coverage.totalBots) ? coverage.totalBots : 0,
        completedBots: Number.isSafeInteger(coverage.completedBots) ? coverage.completedBots : 0,
      },
      skills: preview,
      unconfigured: Boolean(catalog?.unconfigured),
    };
  }

  function makeRightPaneProvider(substrate) {
    return async () => {
      const pack = resolvePackState(substrate || deps.substrate);
      const catalog = await readCatalogReadOnly();
      const links = readLinksReadOnly();
      const view = summarizeCatalog(catalog, links);
      let status = 'ok';
      if (view.unconfigured) status = 'unknown';
      else if (view.coverage.totalBots > 0 && view.coverage.completedBots === 0) status = 'bad';
      else if (view.issueSkills > 0 || view.coverage.completedBots < view.coverage.totalBots) status = 'warn';
      const topNames = view.skills.slice(0, 3).map(s => s.name).filter(Boolean).join('、');
      const summary = view.unconfigured
        ? '技能中心只读摘要等待 Bot 目录接入'
        : view.totalSkills === 0
          ? `已扫描 ${view.coverage.completedBots}/${view.coverage.totalBots} 个 Bot，暂无已注册技能`
          : `共 ${view.totalSkills} 项技能（${view.enabledSkills} 项已启用，${view.issueSkills} 项待处理）${topNames ? `：${topNames}` : ''}`;
      return {
        id: 'skill-center-summary',
        title: '技能中心',
        status,
        summary: scrubText(summary, 600),
        badge: pack.active ? `cas:${pack.version}` : 'read-only',
        ...(typeof deps.updatedAt === 'string' ? { updatedAt: deps.updatedAt } : {}),
        metrics: [
          { label: '技能总数', value: String(view.totalSkills), tone: view.totalSkills > 0 ? 'ok' : 'neutral' },
          { label: '已启用', value: String(view.enabledSkills), tone: view.enabledSkills > 0 ? 'ok' : 'neutral' },
          { label: '待处理', value: String(view.issueSkills), tone: view.issueSkills > 0 ? 'warn' : 'ok' },
          { label: '工作流关联', value: String(view.linkedWorkflows), tone: 'neutral' },
        ],
      };
    };
  }

  const rpcMethods = Object.freeze({
    summary: Object.freeze({
      description: 'Read sanitized read-only skill center catalog summary without DB locks',
      inputSchema: EMPTY_OBJECT_SCHEMA,
      async handler() {
        const catalog = await readCatalogReadOnly();
        const links = readLinksReadOnly();
        return summarizeCatalog(catalog, links);
      },
    }),
    listLinks: Object.freeze({
      description: 'Read saved skill-to-workflow links (read-only O_RDONLY)',
      inputSchema: EMPTY_OBJECT_SCHEMA,
      async handler() {
        const links = readLinksReadOnly();
        return { count: links.length, links };
      },
    }),
  });

  function register({ substrate, slotBus, registry } = {}) {
    const cleanups = [];
    if (slotBus) {
      cleanups.push(slotBus.registerSlotProvider({ pluginId: PLUGIN_ID, slotId: 'right-pane', provider: makeRightPaneProvider(substrate) }));
    }
    if (registry && typeof registry.register === 'function') {
      cleanups.push(registry.register({
        id: PLUGIN_ID,
        name: PACK_DESCRIPTOR.name,
        packKind: PACK_DESCRIPTOR.packKind,
        version: PACK_DESCRIPTOR.version,
        enabled: true,
        slots: [...PACK_DESCRIPTOR.slots],
        allowedSlots: [...PACK_DESCRIPTOR.slots],
        rpcMethods,
      }));
    }
    return () => { for (const fn of cleanups) if (typeof fn === 'function') fn(); };
  }

  return Object.freeze({ id: PLUGIN_ID, descriptor: PACK_DESCRIPTOR, rpcMethods, register, resolvePackState });
}

module.exports = {
  PLUGIN_ID,
  PACK_DESCRIPTOR,
  createSkillCenterAdapter,
};
