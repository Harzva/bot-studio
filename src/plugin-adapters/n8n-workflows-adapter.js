'use strict';

// Built-in business adapter for n8n-workflows onto UnifiedCasPackSubstrate & PluginSlotBus.
const { SUBSTRATE_SCHEMA, OFFICIAL_PUBLISHER } = require('../unified-cas-pack-substrate');

const { createN8nWorkflowsHost } = require('../desktop-plugin-generic-host');
const loadCreateN8nWorkflowsHost = () => createN8nWorkflowsHost;

const PLUGIN_ID = 'n8n-workflows';
const HTML_TAG_RE = /<\/?[a-z][^>]*>/gi;
const SECRET_RE = /(?:sk-[A-Za-z0-9_-]{8,}|gh[po]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:x-n8n-api-key|api[_-]?key|token|secret|password|passwd|authorization|cookie|private[_-]?key)\s*[:=]\s*["']?[^\s"',;}{]+["']?)/gi;

const PACK_DESCRIPTOR = Object.freeze({
  schema: SUBSTRATE_SCHEMA,
  packKind: 'trusted-plugin',
  packId: PLUGIN_ID,
  name: 'n8n Workflows',
  version: '1.0.0',
  stateSchemaMajor: 1,
  publisher: OFFICIAL_PUBLISHER,
  slots: Object.freeze(['right-pane', 'health-center']),
  capabilities: Object.freeze(['n8n.workflows.read', 'n8n.workflows.health', 'n8n.workflows.draft']),
});

const EMPTY_OBJECT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {},
});

const LIST_INPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['instanceId'],
  properties: {
    instanceId: { type: 'string', minLength: 1, maxLength: 100 },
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

function safeOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`.slice(0, 160);
  } catch (_) {
    return '';
  }
}

function sanitizeInstance(row) {
  return {
    id: scrubText(String(row?.id || ''), 100),
    label: scrubText(String(row?.label || row?.id || 'n8n'), 80) || 'n8n',
    url: safeOrigin(row?.url),
    ...(typeof row?.connection === 'string' ? { connection: scrubText(row.connection, 32) } : {}),
    ...(typeof row?.historyState === 'string' ? { historyState: scrubText(row.historyState, 32) } : {}),
    ...(Array.isArray(row?.workflows) ? {
      workflowCount: row.workflows.length,
      activeWorkflowCount: row.workflows.filter(w => w?.active === true).length,
    } : {}),
  };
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

function createN8nWorkflowsAdapter(deps = {}) {
  let hostInstance = deps.host || null;
  const guard = typeof deps.guard === 'function' ? deps.guard : () => {};

  function getHost() {
    if (!hostInstance && deps.hostOptions && typeof deps.hostOptions === 'object') {
      hostInstance = loadCreateN8nWorkflowsHost()(deps.hostOptions);
    }
    return hostInstance;
  }

  async function readStatus() {
    if (typeof deps.getStatus === 'function') return deps.getStatus();
    const host = getHost();
    if (!host) return { instances: [], unconfigured: true };
    return host.action({ action: 'status', input: {} }, { guard });
  }

  async function readHealth() {
    if (typeof deps.getHealth === 'function') return deps.getHealth();
    const host = getHost();
    if (!host) return { availability: 'unconfigured', instances: [] };
    return host.action({ action: 'health', input: {} }, { guard });
  }

  function makeRightPaneProvider(substrate) {
    return async () => {
      const pack = resolvePackState(substrate || deps.substrate);
      const res = await readStatus();
      const instances = Array.isArray(res?.instances) ? res.instances.map(sanitizeInstance) : [];
      const labels = instances.slice(0, 3).map(i => i.label).join('、');
      const status = res?.unconfigured ? 'unknown' : 'ok';
      const summary = res?.unconfigured
        ? 'n8n 工作流主机尚未绑定实例目录'
        : instances.length
          ? `已接入 ${instances.length} 个 n8n 实例：${labels}`
          : 'n8n 工作流适配已就绪，尚未添加外部实例';
      return {
        id: 'n8n-workflows-pane',
        title: 'n8n 工作流',
        status,
        summary: scrubText(summary, 600),
        badge: pack.active ? `cas:${pack.version}` : 'builtin',
        ...(typeof deps.updatedAt === 'string' ? { updatedAt: deps.updatedAt } : {}),
        metrics: [
          { label: '连接实例', value: String(instances.length), tone: instances.length > 0 ? 'ok' : 'neutral' },
          { label: '包状态', value: pack.status, tone: pack.active ? 'ok' : 'neutral' },
          { label: '版本', value: scrubText(pack.version, 32), tone: 'neutral' },
        ],
      };
    };
  }

  function makeHealthCenterProvider(substrate) {
    return async () => {
      const pack = resolvePackState(substrate || deps.substrate);
      const res = await readHealth();
      const rows = Array.isArray(res?.instances) ? res.instances.map(sanitizeInstance) : [];
      const online = rows.filter(r => r.connection === 'online').length;
      const authErr = rows.filter(r => r.connection === 'auth').length;
      const offline = rows.length - online;
      const totalWf = rows.reduce((sum, r) => sum + (r.workflowCount || 0), 0);
      const activeWf = rows.reduce((sum, r) => sum + (r.activeWorkflowCount || 0), 0);
      let status = 'ok';
      if (res?.availability === 'unconfigured') status = 'unknown';
      else if (authErr > 0 || (rows.length > 0 && online === 0)) status = 'bad';
      else if (offline > 0) status = 'warn';
      const summary = res?.availability === 'unconfigured'
        ? 'n8n 健康探针未配置实例主机'
        : rows.length === 0
          ? 'n8n 健康检查就绪（当前 0 个已连接实例）'
          : `在线 ${online}/${rows.length} 实例，活跃工作流 ${activeWf}/${totalWf}`;
      return {
        id: 'n8n-workflows-health',
        title: 'n8n 工作流引擎',
        status,
        summary: scrubText(summary, 600),
        badge: `${online}/${rows.length} online`,
        ...(typeof deps.updatedAt === 'string' ? { updatedAt: deps.updatedAt } : {}),
        metrics: [
          { label: '在线实例', value: `${online}/${rows.length}`, tone: status === 'bad' ? 'bad' : status === 'warn' ? 'warn' : 'ok' },
          { label: '活跃流程', value: `${activeWf}/${totalWf}`, tone: activeWf > 0 ? 'ok' : 'neutral' },
          { label: 'CAS 包', value: pack.status, tone: pack.active ? 'ok' : 'neutral' },
        ],
      };
    };
  }

  const rpcMethods = Object.freeze({
    status: Object.freeze({
      description: 'Read connected n8n workflow instances without credentials',
      inputSchema: EMPTY_OBJECT_SCHEMA,
      async handler() {
        const res = await readStatus();
        return { instances: (res?.instances || []).map(sanitizeInstance) };
      },
    }),
    health: Object.freeze({
      description: 'Read n8n instance connection and workflow health summary',
      inputSchema: EMPTY_OBJECT_SCHEMA,
      async handler() {
        const res = await readHealth();
        return { availability: scrubText(String(res?.availability || 'ready'), 32), instances: (res?.instances || []).map(sanitizeInstance) };
      },
    }),
    list: Object.freeze({
      description: 'List workflows for a connected n8n instance',
      inputSchema: LIST_INPUT_SCHEMA,
      async handler(args) {
        const host = getHost();
        if (!host) throw Object.assign(new Error('n8n host unavailable'), { code: 'N8N_UNAVAILABLE' });
        const out = await host.action({ action: 'list', input: { instanceId: args.instanceId } }, { guard });
        return {
          historyAvailable: Boolean(out.historyAvailable),
          historyState: scrubText(String(out.historyState || 'unavailable'), 32),
          truncated: Boolean(out.truncated),
          workflows: (out.workflows || []).map(w => ({
            id: scrubText(String(w.id || ''), 100),
            name: scrubText(String(w.name || ''), 240),
            active: Boolean(w.active),
            updatedAt: typeof w.updatedAt === 'string' ? w.updatedAt.slice(0, 40) : null,
          })),
        };
      },
    }),
    skillReferences: Object.freeze({
      description: 'Inspect declared openbot-skill references across n8n workflows',
      inputSchema: EMPTY_OBJECT_SCHEMA,
      async handler() {
        const host = getHost();
        if (!host) return { availability: 'unconfigured', instances: [] };
        const out = await host.action({ action: 'skill-references', input: {} }, { guard });
        return { availability: scrubText(String(out.availability || 'ready'), 32), instances: (out.instances || []).map(sanitizeInstance) };
      },
    }),
  });

  function register({ substrate, slotBus, registry } = {}) {
    const cleanups = [];
    if (slotBus) {
      cleanups.push(slotBus.registerSlotProvider({ pluginId: PLUGIN_ID, slotId: 'right-pane', provider: makeRightPaneProvider(substrate) }));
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
  createN8nWorkflowsAdapter,
};
