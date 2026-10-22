'use strict';

// Host-only execution evidence. No model tool can mint a validation result or
// select another instance, run identity, task family or adaptation allowance.
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { RsiEngine, JsonJournal, OpenBotHost, snapshot } = require('@rsi-bot/core');
const { normalizeBotSettings } = require('./workspace-bot-instance');
const { normalizeContent } = require('./bot-class-assets');
const clone = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function same(a, b) { return a.spaceId === b.spaceId && a.botId === b.botId; }

function createRsiWorkspaceHost({ home, service, getRunStatus }) {
  if (typeof getRunStatus !== 'function') throw new TypeError('Host task status is required');
  const journal = new JsonJournal(path.join(home, 'rsi', 'actions.json'));
  const evidence = new JsonJournal(path.join(home, 'rsi', 'executions.json'));
  function read(store) {
    const data = store.read();
    if (!Object.keys(data).length) return { schema: 1, sequence: 0, runs: {}, outcomes: {} };
    if (data.schema !== 1 || !Number.isSafeInteger(data.sequence) || !data.runs || !data.outcomes) fail('RSI_EVIDENCE_INVALID', 'RSI执行记录无法读取');
    return data;
  }
  function readOutcome(id) { return evidence.withLock(store => clone(read(store).outcomes[id] || null)); }
  function action(id) { return journal.withLock(store => clone(store.read().actions?.[id] || null)); }
  function engineFor(port, authorize, approveShare = () => false) {
    const host = new OpenBotHost({ service: port, authorize, approveShare, readOutcome });
    return { host, engine: new RsiEngine({ host, journal }) };
  }
  function start({ target, runId, guard, port, refresh }) {
    const taskFamily = 'workspace-text';
    const binding = { target: clone(target), taskRunId: runId, rootTaskId: runId, taskFamily, changeLimit: 3 };
    let grant = null;
    const { host, engine } = engineFor(port, ({ target: destination, operation }) => {
      guard();
      return same(target, destination) && (!['publish', 'adopt'].includes(operation) || grant !== null);
    }, ({ source, skills }) => grant?.name === 'rsi_publish' && same(source.context.target, target) && hash(skills) === grant.materialDigest);
    const session = engine.session(binding);
    evidence.withLock(store => {
      const data = read(store);
      if (data.runs[runId]) fail('RSI_RUN_CONFLICT', 'RSI执行标识已存在');
      data.runs[runId] = { binding, dispatches: [], actionIds: [] };
      store.save(data);
    });
    const previews = new Map();
    function exactProfile(patch) {
      const normalized = normalizeBotSettings(patch, { partial: true });
      if (!isDeepStrictEqual(normalized, patch)) fail('RSI_INVALID_PROFILE', '请使用规范的技能名称，不能依靠宿主静默修正内容');
    }
    function preflight(name, args) {
      if (name !== 'rsi_adapt') return;
      // Reject host-specific limits before the core writes its mutation intent.
      // Core validation still owns the tool schema, CAS and action allowance.
      if (args.upsertSkills !== undefined && !Array.isArray(args.upsertSkills) ||
          args.removeSkillIds !== undefined && !Array.isArray(args.removeSkillIds)) return;
      const current = host.inspect(target), skills = new Map(current.profile.skills.map(skill => [skill.id, skill]));
      for (const id of args.removeSkillIds || []) skills.delete(id);
      for (const skill of args.upsertSkills || []) {
        if (!skill || typeof skill !== 'object') return;
        skills.set(skill.id, skill);
      }
      exactProfile({ ...args.set, skills: [...skills.values()] });
    }
    function material(name, args) {
      guard();
      if (name === 'rsi_publish') {
        const source = action(args.sourceActionId);
        if (!source || source.kind !== 'adapt' || source.status !== 'applied' || !same(source.context.target, target)) fail('INVALID_SOURCE', '只能共享本实例已保存的技能');
        if (!Array.isArray(args.skillIds) || !args.skillIds.length) fail('INVALID_ARGUMENT', '请选择共享技能');
        const skills = args.skillIds.map(id => source.after.profile.skills.find(skill => skill.id === id));
        if (skills.some(skill => !skill)) fail('INVALID_SOURCE', '技能来源无效');
        const catalog = port.classAssetCatalog({ botId: target.botId });
        const latest = catalog.releases.filter(release => !release.revoked).at(-1);
        const inherited = latest ? port.classAssetRelease({ botId: target.botId, version: latest.version }).skills : [];
        const merged = new Map(inherited.map(skill => [skill.id, skill]));
        for (const skill of skills) merged.set(skill.id, skill);
        const content = { skills: [...merged.values()], knowledge: [] };
        if (!isDeepStrictEqual(normalizeContent(content), content)) fail('RSI_INVALID_PROFILE', '共享技能内容需要规范化');
        return { skills, materialDigest: hash(skills), sourceActionId: source.id, taskFamilies: args.taskFamilies,
          expectedClassRevision: args.expectedClassRevision, classId: target.botId };
      }
      if (name === 'rsi_adopt') {
        const release = action(args.releaseActionId);
        if (!release || release.kind !== 'publish' || release.status !== 'applied' || release.after.classId !== target.botId) fail('INVALID_SOURCE', '共享版本不属于当前Bot类');
        return { release: release.after.release, materialDigest: hash(release.after.release), target: clone(target), expectedRevision: args.expectedRevision };
      }
      fail('UNKNOWN_TOOL', '这项RSI操作不需要共享审批');
    }
    return Object.freeze({
      definitions: session.definitions,
      refresh,
      preview(name, args) {
        const selected = material(name, args), key = hash([name, args]);
        previews.set(key, hash(selected));
        return { name, title: name === 'rsi_publish' ? '共享经过验证的技能' : '采用类共享技能', risk: 'confirm',
          summary: name === 'rsi_publish' ? '将以下技能提供给这个Bot类的其他空间实例' : '在当前实例中引用以下共享版本',
          desc: '请核对完整技能内容与适用范围。实例私有信息仅在你明确同意分享这些内容后进入类版本。', args: selected };
      },
      invoke(name, args, context = {}) {
        guard();
        preflight(name, args);
        if (name === 'rsi_publish' || name === 'rsi_adopt') {
          const selected = material(name, args), key = hash([name, args]);
          if (typeof context.approvalId !== 'string' || !context.approvalId || previews.get(key) !== hash(selected)) fail('RSI_APPROVAL_REQUIRED', '需要宿主对当前准确内容的批准');
          previews.delete(key);
          grant = { name, materialDigest: selected.materialDigest };
        }
        try {
          const result = session.invoke(name, args);
          if (['adapt', 'adopt'].includes(result?.kind)) evidence.withLock(store => {
            const data = read(store), run = data.runs[runId];
            if (!run.actionIds.includes(result.id)) run.actionIds.push(result.id);
            store.save(data);
          });
          return result;
        } finally { grant = null; }
      },
      dispatched() {
        guard();
        const config = snapshot(host.inspect(target));
        evidence.withLock(store => {
          const data = read(store), run = data.runs[runId];
          if (run.dispatches.length >= 64) fail('RSI_DISPATCH_LIMIT', '本轮模型调用已达记录上限');
          run.dispatches.push({ index: run.dispatches.length, revision: config.revision, configDigest: config.configDigest });
          store.save(data);
        });
      }
    });
  }
  return Object.freeze({ start,
    // This method belongs to the trusted host validation pipeline. It is not
    // exposed through IPC or an agent tool. Completion alone never calls it.
    recordValidation({ runId, dispatchIndex, actionId, status, validator, cost }) {
      if (!['passed', 'failed'].includes(status) || typeof validator !== 'string' || !validator.trim() || validator.length > 200 ||
          !Number.isFinite(cost) || cost < 0 || !Number.isSafeInteger(dispatchIndex) || dispatchIndex < 0) fail('RSI_INVALID_VALIDATION', '验证结果无效');
      const source = action(actionId);
      if (!source || source.status !== 'applied' || !['adapt', 'adopt'].includes(source.kind)) fail('INVALID_SOURCE', '未找到已保存的实例变更');
      const outcome = evidence.withLock(store => {
        const data = read(store), run = data.runs[runId], dispatched = run?.dispatches[dispatchIndex];
        if (!run || !['done', 'failed'].includes(getRunStatus(runId)) || !dispatched || !same(run.binding.target, source.context.target) ||
            dispatched.configDigest !== source.after.configDigest || dispatched.revision !== source.after.revision) fail('EVIDENCE_MISMATCH', '结果必须对应实际执行过的准确配置');
        if (data.sequence >= Number.MAX_SAFE_INTEGER) fail('RSI_EVIDENCE_LIMIT', '结果序号已达上限');
        const sequence = ++data.sequence, outcome = { id: 'outcome_' + sequence, sequence, taskRunId: runId,
          target: clone(run.binding.target), taskFamily: run.binding.taskFamily, revision: dispatched.revision,
          configDigest: dispatched.configDigest, status, validator, cost };
        data.outcomes[outcome.id] = outcome; store.save(data); return outcome;
      });
      return engineFor(service, () => false).engine.recordOutcome({ actionId, outcomeId: outcome.id });
    },
    run(runId) { return evidence.withLock(store => {
      const run = read(store).runs[runId];
      // The conversation store alone owns terminal status, including stop,
      // close and restart recovery. There is no second terminal commit to tear.
      return run ? { ...clone(run), status: getRunStatus(runId) || 'interrupted' } : null;
    }); }
  });
}

module.exports = { createRsiWorkspaceHost };
