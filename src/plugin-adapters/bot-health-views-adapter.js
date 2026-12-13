'use strict';

// Built-in read-only adapter wrapping src/bot-health-views.js onto PluginSlotBus health-center
// with deterministic SHA-256 revision and strict XSS/secret scrubbing.
const crypto = require('node:crypto');
const { providerViews, harnessViews, agentProjection, lampOf } = require('../bot-health-views');
const { canonical } = require('../desktop-plugin-contract');
const { SUBSTRATE_SCHEMA, OFFICIAL_PUBLISHER } = require('../unified-cas-pack-substrate');

const PLUGIN_ID = 'bot-health-views';
const HTML_TAG_RE = /<\/?[a-z][^>]*>/gi;
const SECRET_RE = /(?:sk-[A-Za-z0-9_-]{8,}|gh[po]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|private[_-]?key)\s*[:=]\s*["']?[^\s"',;}{]+["']?)/gi;
const SECRET_KEY_RE = /(?:token|secret|password|passwd|apikey|api_key|authorization|cookie|privatekey|private_key|credential)/i;

const PACK_DESCRIPTOR = Object.freeze({
  schema: SUBSTRATE_SCHEMA,
  packKind: 'trusted-plugin',
  packId: PLUGIN_ID,
  name: 'Bot Health Views',
  version: '1.0.0',
  stateSchemaMajor: 1,
  publisher: OFFICIAL_PUBLISHER,
  slots: Object.freeze(['health-center']),
  capabilities: Object.freeze(['bot-health.views.read']),
});

const EMPTY_OBJECT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {},
});

const AGENT_PROJECTION_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    botId: { type: 'string', minLength: 1, maxLength: 96 },
  },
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

function scrubTree(node) {
  if (typeof node === 'string') return scrubText(node, 400);
  if (node === null || typeof node === 'boolean' || typeof node === 'number') return node;
  if (Array.isArray(node)) return node.map(scrubTree);
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (SECRET_KEY_RE.test(k)) continue;
      out[k] = scrubTree(v);
    }
    return out;
  }
  return null;
}

function lampToLayerStatus(lamp) {
  if (lamp === 'ok') return 'healthy';
  if (lamp === 'warn') return 'degraded';
  if (lamp === 'bad') return 'unhealthy';
  return 'unchecked';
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

function createBotHealthViewsAdapter(deps = {}) {
  async function computeView() {
    const source = typeof deps.getSnapshot === 'function' ? await deps.getSnapshot() : deps;
    const profiles = Array.isArray(source?.profiles) ? source.profiles : [];
    const bots = Array.isArray(source?.bots) ? source.bots : [];
    const rows = Array.isArray(source?.rows) ? source.rows : [];
    const rawProviders = providerViews({
      profiles,
      bots,
      describe: source?.describe,
      inspect: source?.inspect,
    });
    const rawHarnesses = harnessViews(rows);
    const fixedNow = Number.isFinite(source?.now) ? source.now : 0;
    const rawAgents = agentProjection({ rows, history: source?.history, now: fixedNow });

    const providers = scrubTree(rawProviders);
    const harnesses = scrubTree(rawHarnesses);
    const agents = scrubTree(rawAgents);

    const statusInputs = [
      ...providers.map(p => lampToLayerStatus(p.lamp)),
      ...harnesses.map(h => lampToLayerStatus(h.lamp)),
      ...agents.map(a => a.status),
    ];
    const overallStatus = statusInputs.length ? lampOf(statusInputs) : 'unknown';
    const blockedCount = agents.filter(a => a.dispatchHint === 'blocked').length;
    const latestCheckedAt = Math.max(
      0,
      ...harnesses.map(h => (Number.isFinite(h.lastCheckedAt) ? h.lastCheckedAt : 0)),
      ...agents.map(a => (Number.isFinite(a.checkedAt) ? a.checkedAt : 0))
    );
    const payload = {
      status: overallStatus,
      counts: {
        providers: providers.length,
        harnesses: harnesses.length,
        agents: agents.length,
        blocked: blockedCount,
      },
      latestCheckedAt: latestCheckedAt > 0 ? latestCheckedAt : null,
      providers,
      harnesses,
      agents,
    };
    const revision = crypto.createHash('sha256').update(canonical(payload)).digest('hex');
    return { revision, ...payload };
  }

  function makeHealthCenterProvider(substrate) {
    return async () => {
      const pack = resolvePackState(substrate || deps.substrate);
      const view = await computeView();
      const topHarnesses = view.harnesses.slice(0, 3).map(h => `${h.name}(${h.lamp})`).join('、');
      const summary = view.counts.agents === 0 && view.counts.providers === 0
        ? '健康中心只读视图已就绪，等待探针数据'
        : `监测 ${view.counts.agents} 个 Bot、${view.counts.harnesses} 个 Harness、${view.counts.providers} 个模型通道${view.counts.blocked > 0 ? `，${view.counts.blocked} 个受阻` : ''}${topHarnesses ? `：${topHarnesses}` : ''}`;
      return {
        id: 'bot-health-summary',
        title: 'Bot 健康总览',
        status: view.status,
        summary: scrubText(summary, 600),
        badge: pack.active ? `cas:${view.revision.slice(0, 8)}` : `rev:${view.revision.slice(0, 8)}`,
        ...(view.latestCheckedAt ? { updatedAt: new Date(view.latestCheckedAt).toISOString() } : {}),
        metrics: [
          { label: 'Bot 总数', value: String(view.counts.agents), tone: view.counts.agents > 0 ? 'ok' : 'neutral' },
          { label: '受阻 Bot', value: String(view.counts.blocked), tone: view.counts.blocked > 0 ? 'bad' : 'ok' },
          { label: 'Harness', value: String(view.counts.harnesses), tone: 'neutral' },
          { label: '模型通道', value: String(view.counts.providers), tone: 'neutral' },
          { label: '视图指纹', value: view.revision.slice(0, 12), tone: 'neutral' },
        ],
      };
    };
  }

  const rpcMethods = Object.freeze({
    summary: Object.freeze({
      description: 'Read deterministic scrubbed bot health views summary',
      inputSchema: EMPTY_OBJECT_SCHEMA,
      handler: () => computeView(),
    }),
    agentProjection: Object.freeze({
      description: 'Read agent-facing read-only health projection without credentials',
      inputSchema: AGENT_PROJECTION_SCHEMA,
      async handler(args) {
        const view = await computeView();
        const agents = args.botId ? view.agents.filter(a => a.botId === args.botId) : view.agents;
        return { revision: view.revision, status: view.status, agents };
      },
    }),
  });

  function register({ substrate, slotBus, registry } = {}) {
    const cleanups = [];
    if (slotBus) {
      cleanups.push(slotBus.registerSlotProvider({ pluginId: PLUGIN_ID, slotId: 'health-center', provider: makeHealthCenterProvider(substrate) }));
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
  scrubText,
  createBotHealthViewsAdapter,
};
