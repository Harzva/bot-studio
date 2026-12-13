'use strict';

// Built-in adapter wiring src/reflection-class-skill.js onto PluginSlotBus onTaskSettled
// (read-only deep-frozen snapshot, ZERO raw SQLite handle exposure) + health-center card.
const {
  prepareReflectionClassChange,
  assertReflectionClassChangeCurrent,
  reflectionSkillDigest,
  reflectionClassDigest,
} = require('../reflection-class-skill');
const { validBotId } = require('../persistence');
const { SUBSTRATE_SCHEMA, OFFICIAL_PUBLISHER } = require('../unified-cas-pack-substrate');

const PLUGIN_ID = 'reflection-class-skill';
const MAX_RECENT = 64;
const HTML_TAG_RE = /<\/?[a-z][^>]*>/gi;
const SECRET_RE = /(?:sk-[A-Za-z0-9_-]{8,}|gh[po]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|private[_-]?key)\s*[:=]\s*["']?[^\s"',;}{]+["']?)/gi;

const PACK_DESCRIPTOR = Object.freeze({
  schema: SUBSTRATE_SCHEMA,
  packKind: 'trusted-plugin',
  packId: PLUGIN_ID,
  name: 'Reflection Class Skill',
  version: '1.0.0',
  stateSchemaMajor: 1,
  publisher: OFFICIAL_PUBLISHER,
  slots: Object.freeze(['health-center']),
  hooks: Object.freeze(['onTaskSettled']),
  capabilities: Object.freeze(['reflection.class-skill.observe', 'reflection.class-skill.plan']),
});

const EMPTY_OBJECT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {},
});

const SKILL_DIGEST_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['id', 'name', 'desc'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 64 },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    desc: { type: 'string', minLength: 1, maxLength: 8000 },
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

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

function safeSkillId(taskId) {
  const cleaned = String(taskId || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
    .slice(0, 48);
  const candidate = `refl-${cleaned || 'task'}`;
  return validBotId(candidate) ? candidate : 'refl-task';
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

function createReflectionClassSkillAdapter(deps = {}) {
  // Explicitly enforce zero raw SQLite handle exposure: ignore/never hold db/sqlite references.
  const getClassBase = typeof deps.getClassBase === 'function' ? deps.getClassBase : null;
  const extractCandidate = typeof deps.extractCandidate === 'function' ? deps.extractCandidate : null;
  const onCandidatePrepared = typeof deps.onCandidatePrepared === 'function' ? deps.onCandidatePrepared : null;

  const observations = [];
  const candidates = [];
  let observedCount = 0;
  let candidateCount = 0;
  let rejectedCount = 0;
  let lastSettledAt = null;
  let latestRevision = null;

  function defaultBase(botId) {
    return { botId, version: 0, revision: 0, digest: null, knowledge: [], skills: [] };
  }

  async function onTaskSettled(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || !Object.isFrozen(snapshot)) {
      throw Object.assign(new Error('onTaskSettled payload must be a deep-frozen read-only snapshot'), { code: 'REFLECTION_SNAPSHOT_UNSAFE' });
    }
    observedCount += 1;
    lastSettledAt = typeof snapshot.finishedAt === 'string' ? snapshot.finishedAt : lastSettledAt;
    latestRevision = typeof snapshot.revision === 'string' ? snapshot.revision : latestRevision;

    const cleanSummary = scrubText(snapshot.summary || '', 480);
    const cleanBotName = scrubText(snapshot.botName || snapshot.botId || '', 120);
    const obs = deepFreeze({
      taskId: scrubText(snapshot.taskId || '', 128),
      botId: scrubText(snapshot.botId || '', 96),
      botName: cleanBotName,
      status: snapshot.status,
      durationMs: snapshot.durationMs,
      toolCount: snapshot.toolCount,
      revision: snapshot.revision,
      finishedAt: snapshot.finishedAt,
    });
    observations.push(obs);
    if (observations.length > MAX_RECENT) observations.shift();

    if (snapshot.status !== 'completed' || !validBotId(snapshot.botId) || !cleanSummary) {
      return;
    }

    try {
      const base = (getClassBase ? await getClassBase(snapshot.botId) : null) || defaultBase(snapshot.botId);
      const extracted = extractCandidate ? await extractCandidate(snapshot, base) : null;
      const skill = extracted?.skill || {
        id: safeSkillId(snapshot.taskId),
        name: scrubText(`${cleanBotName || snapshot.botId} 任务复盘`, 120),
        desc: cleanSummary,
      };
      const existing = Array.isArray(base.skills) ? base.skills.find(s => s?.id === skill.id) : null;
      const change = {
        sourceRef: `task-settled:${obs.taskId || snapshot.revision.slice(0, 12)}`,
        kind: extracted?.kind || (existing ? 'update-skill' : 'new-skill'),
        skill,
        ...(existing ? { expectedSkillDigest: reflectionSkillDigest(existing) } : {}),
      };
      const plan = prepareReflectionClassChange({ base, change });
      const verified = assertReflectionClassChangeCurrent(plan, base);
      const summary = deepFreeze({
        taskId: obs.taskId,
        botId: verified.botId,
        skillId: verified.skillId,
        kind: verified.kind,
        planDigest: verified.planDigest,
        afterSkillDigest: verified.afterSkillDigest,
        baseVersion: verified.baseVersion,
        baseRevision: verified.baseRevision,
        sourceRef: verified.sourceRef,
        snapshotRevision: snapshot.revision,
        sqliteExposed: false,
      });
      candidateCount += 1;
      candidates.push(summary);
      if (candidates.length > MAX_RECENT) candidates.shift();
      if (onCandidatePrepared) await onCandidatePrepared(summary);
    } catch (_) {
      rejectedCount += 1;
    }
  }

  function getStatusView() {
    const latest = candidates.length ? candidates[candidates.length - 1] : null;
    return {
      observedCount,
      candidateCount,
      rejectedCount,
      latestRevision,
      lastSettledAt,
      latestPlanDigest: latest?.planDigest || null,
      recentCandidates: candidates.slice(-8),
      sqliteExposed: false,
    };
  }

  function makeHealthCenterProvider(substrate) {
    return async () => {
      const pack = resolvePackState(substrate || deps.substrate);
      const view = getStatusView();
      const status = view.rejectedCount > 0 ? 'warn' : 'ok';
      const summary = view.observedCount === 0
        ? '任务复盘类技能钩子已挂载（只读快照，零 SQLite 句柄暴露）'
        : `已监听 ${view.observedCount} 次结算任务，生成 ${view.candidateCount} 份已校验类技能草案${view.rejectedCount > 0 ? `（${view.rejectedCount} 份已拦截）` : ''}`;
      return {
        id: 'reflection-class-skill-health',
        title: '复盘类技能钩子',
        status,
        summary: scrubText(summary, 600),
        badge: pack.active ? `cas:${pack.version}` : 'no-sqlite-handle',
        ...(view.lastSettledAt ? { updatedAt: view.lastSettledAt } : {}),
        metrics: [
          { label: '已结算任务', value: String(view.observedCount), tone: view.observedCount > 0 ? 'ok' : 'neutral' },
          { label: '校验草案', value: String(view.candidateCount), tone: view.candidateCount > 0 ? 'ok' : 'neutral' },
          { label: '拦截异常', value: String(view.rejectedCount), tone: view.rejectedCount > 0 ? 'warn' : 'ok' },
          { label: '最新指纹', value: view.latestPlanDigest ? view.latestPlanDigest.slice(0, 12) : 'none', tone: 'neutral' },
        ],
      };
    };
  }

  const rpcMethods = Object.freeze({
    status: Object.freeze({
      description: 'Read reflection-class-skill hook statistics and recent verified plan digests',
      inputSchema: EMPTY_OBJECT_SCHEMA,
      handler: () => getStatusView(),
    }),
    skillDigest: Object.freeze({
      description: 'Compute deterministic reflection skill digest for a candidate skill declaration',
      inputSchema: SKILL_DIGEST_SCHEMA,
      handler: args => ({ digest: reflectionSkillDigest(args) }),
    }),
    classDigest: Object.freeze({
      description: 'Compute deterministic class baseline digest for a versioned skill/knowledge set',
      inputSchema: Object.freeze({
        type: 'object',
        additionalProperties: false,
        required: ['botId', 'version'],
        properties: {
          botId: { type: 'string', minLength: 1, maxLength: 64 },
          version: { type: 'integer', minimum: 0, maximum: 100000 },
        },
      }),
      handler: async args => {
        const base = (getClassBase ? await getClassBase(args.botId) : null) || defaultBase(args.botId);
        return {
          botId: args.botId,
          version: args.version,
          digest: reflectionClassDigest({
            botId: args.botId,
            version: args.version,
            knowledge: args.version === 0 ? [] : base.knowledge,
            skills: args.version === 0 ? [] : base.skills,
          }),
        };
      },
    }),
  });

  function register({ substrate, slotBus, registry } = {}) {
    const cleanups = [];
    if (slotBus) {
      cleanups.push(slotBus.registerSlotProvider({ pluginId: PLUGIN_ID, slotId: 'health-center', provider: makeHealthCenterProvider(substrate) }));
      cleanups.push(slotBus.subscribeTaskSettled({ pluginId: PLUGIN_ID, handler: onTaskSettled }));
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

  return Object.freeze({
    id: PLUGIN_ID,
    descriptor: PACK_DESCRIPTOR,
    rpcMethods,
    onTaskSettled,
    getStatusView,
    register,
    resolvePackState,
  });
}

module.exports = {
  PLUGIN_ID,
  PACK_DESCRIPTOR,
  createReflectionClassSkillAdapter,
};
