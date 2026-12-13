'use strict';

// Desktop-owner port only. Never hand this object to an executor or model tool.
// Human acceptance records an observation, not measured autonomous improvement.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { writeJson, validBotId } = require('./persistence');
const { normalizeContent } = require('./bot-class-assets');
const { assertReflectionClassChangeCurrent, reflectionSkillDigest } = require('./reflection-class-skill');
const DIGEST = /^[a-f0-9]{64}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,199}$/;
const VERIFICATION_FIELDS = ['kind', 'status', 'reviewerId', 'receiptId', 'taskId', 'sourceRunId', 'outputDigest', 'reflectionId', 'evidenceDigest'];
const SCHEMA = 'openbot.workspace-experience/1';
const FILE_NAME = 'workspace-experience.json';
const clone = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fail(code, message, details) { throw Object.assign(new Error(message), { code }, details); }
function object(value, fields, required = fields) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).some(key => typeof key !== 'string' || !fields.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')) || required.some(key => !Object.hasOwn(value, key))) fail('EXPERIENCE_INVALID', '经验请求包含缺失或不支持的字段。');
  return value;
}
function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail('EXPERIENCE_INVALID', '请填写有界的候选内容、适用范围和验收标准。');
  return value;
}
function material(raw) {
  const content = normalizeContent({ knowledge: raw.knowledge, skills: raw.skills });
  if (!isDeepStrictEqual(content, { knowledge: raw.knowledge, skills: raw.skills }) || !content.knowledge.length && !content.skills.length) fail('EXPERIENCE_INVALID', '候选需要准确、非空的知识或文本技能。');
  return { title: text(raw.title, 120), scope: text(raw.scope, 2000), criteria: text(raw.criteria, 4000), ...content };
}
function candidateDigest(candidate) {
  return hash({ source: candidate.source, ...material(candidate),
    ...(Object.hasOwn(candidate, 'reflection') ? { reflection: candidate.reflection } : {}) });
}
function isDigest(value) { return typeof value === 'string' && DIGEST.test(value); }
function isRef(value) { return typeof value === 'string' && REF.test(value); }
function unverified() { fail('EXPERIENCE_INDEPENDENT_REVIEW_REQUIRED', '类技能复盘需要能核对来源和证据的独立验收回执。'); }
function validateVerification(verification, source, reflectionId) {
  if (!verification) unverified();
  object(verification, VERIFICATION_FIELDS);
  if (verification.kind !== 'independent' || verification.status !== 'passed' ||
      !isRef(verification.reviewerId) || verification.reviewerId === source.botId ||
      verification.reviewerId === source.instanceId || !isRef(verification.receiptId) ||
      verification.taskId !== source.taskId || verification.sourceRunId !== source.runId ||
      verification.outputDigest !== source.sourceOutputDigest || verification.reflectionId !== reflectionId ||
      !isDigest(verification.evidenceDigest)) unverified();
  return Object.fromEntries(VERIFICATION_FIELDS.map(field => [field, verification[field]]));
}
function fullPlan(item) {
  return { ...item.reflection.plan, knowledge: item.knowledge, skills: item.skills };
}
function sourceBinding({ output, ...binding }) { return binding; }
function syncResult(result) {
  if (result && typeof result.then === 'function') {
    Promise.resolve(result).catch(() => {});
    fail('EXPERIENCE_INVALID', '复盘来源和独立验收必须由宿主同步核对。');
  }
  return result;
}
function createWorkspaceExperienceService({ home, port, persist = writeJson }) {
  const file = path.join(home, FILE_NAME);
  let sealed = false, state = { schema: SCHEMA, revision: 0, candidates: [] };
  function stat(target, directory = false) {
    let s;
    try { s = fs.lstatSync(target); } catch (error) { if (!directory && error.code === 'ENOENT') return null; throw error; }
    if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) || s.uid !== process.getuid() || s.mode & 0o077) fail('EXPERIENCE_RECOVERY_REQUIRED', '经验记录必须属于本人且保持私有。');
    return s;
  }
  const directory = stat(home, true), stamp = s => s && [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');
  let mainStamp = stamp(stat(file)), backupStamp = stamp(stat(file + '.bak'));
  function normalize(value) {
    object(value, ['schema', 'revision', 'candidates']);
    if (value.schema !== SCHEMA || !Number.isSafeInteger(value.revision) || value.revision < 0 || !Array.isArray(value.candidates) || value.candidates.length > 500) throw new Error('invalid experience document');
    const ids = new Set();
    for (const item of value.candidates) {
      if (!validBotId(item.id) || ids.has(item.id) || !Number.isSafeInteger(item.revision) || item.revision < 1 || !['draft', 'accepted', 'failed', 'rejected', 'cancelled', 'publishing', 'published', 'publish_unknown'].includes(item.status) || item.digest !== candidateDigest(item)) throw new Error('invalid experience candidate');
      if (Object.hasOwn(item, 'reflection')) {
        const { id, plan, priorSkill, verification } = object(item.reflection, ['id', 'plan', 'priorSkill', 'verification']);
        if (!isRef(id) || plan.sourceRef !== id || plan.botId !== item.source.botId ||
            !isDigest(item.source.sourceOutputDigest) || !isDigest(item.source.contentDigest) ||
            plan.beforeSkillDigest !== (priorSkill ? reflectionSkillDigest(priorSkill) : null) ||
            (priorSkill && priorSkill.id !== plan.skillId)) throw new Error('invalid reflection candidate');
        validateVerification(verification, item.source, id);
      }
      ids.add(item.id);
    }
    return value;
  }
  function disk() {
    const current = stat(file), backup = stat(file + '.bak');
    if (current && current.size > 16 * 1024 * 1024) throw new Error('experience limit');
    const value = current ? normalize(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
    if (stamp(current) !== stamp(stat(file)) || stamp(backup) !== stamp(stat(file + '.bak'))) throw new Error('experience replaced');
    return { value, main: stamp(current), backup: stamp(backup) };
  }
  try { const loaded = disk(); if (loaded.value) state = loaded.value; else if (backupStamp) throw new Error('missing main'); }
  catch (_) { fail('EXPERIENCE_RECOVERY_REQUIRED', '无法确认经验记录，未自动恢复旧备份。'); }
  function ready() {
    port.assertOpen();
    if (sealed) fail('EXPERIENCE_RECOVERY_REQUIRED', '经验写入未确认，已停止访问，请核查实际记录。');
    try {
      const current = stat(home, true), saved = disk();
      if (current.dev !== directory.dev || current.ino !== directory.ino || saved.main !== mainStamp || saved.backup !== backupStamp || saved.value && !isDeepStrictEqual(saved.value, state)) throw new Error('external edit');
    } catch (_) { sealed = true; fail('EXPERIENCE_RECOVERY_REQUIRED', '经验记录在宿主之外变化，已停止访问。'); }
  }
  function save(next) {
    ready(); normalize(next);
    if (Buffer.byteLength(JSON.stringify(next)) > 16 * 1024 * 1024) fail('EXPERIENCE_LIMIT', '经验队列已达上限。');
    try {
      const result = persist(file, next);
      if (result && typeof result.then === 'function') { Promise.resolve(result).catch(() => {}); throw new Error('asynchronous persistence'); }
      const fd = fs.openSync(home, fs.constants.O_RDONLY); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      const loaded = disk();
      if (!isDeepStrictEqual(loaded.value, next)) throw new Error('write mismatch');
      state = loaded.value; mainStamp = loaded.main; backupStamp = loaded.backup;
    } catch (_) { sealed = true; fail('EXPERIENCE_RECOVERY_REQUIRED', '经验写入结果未知，请核查，不要直接重试。', { commitUncertain: true, readbackRequired: true }); }
  }
  function commit(item) {
    const next = clone(state); next.revision++;
    const index = next.candidates.findIndex(value => value.id === item.id);
    if (index < 0) next.candidates.push(item); else next.candidates[index] = item;
    save(next); return clone(item);
  }
  function source(target, runId) {
    const result = port.source(target, runId);
    if (!result || result.status !== 'done' || result.mode !== 'private' || !result.instanceId || !Number.isSafeInteger(result.instanceRevision) || !result.output) fail('EXPERIENCE_SOURCE_UNAVAILABLE', '请选择有宿主实例版本记录的已完成私聊运行。');
    return { ...result, outputDigest: hash({ runId: result.runId, instanceId: result.instanceId, instanceRevision: result.instanceRevision, output: result.output }) };
  }
  function reflectionSource(target, runId) {
    const raw = syncResult(port.reflectionSource?.(target, runId));
    if (!raw || raw.status !== 'done' || !['private', 'unified', 'team'].includes(raw.mode) ||
        raw.spaceId !== target.spaceId || raw.botId !== target.botId || raw.runId !== runId ||
        !isRef(raw.taskId) || !isRef(raw.instanceId) || !Number.isSafeInteger(raw.instanceRevision) ||
        raw.instanceRevision < 1 || typeof raw.output !== 'string' || !raw.output.trim() ||
        !isDigest(raw.outputDigest) || !isDigest(raw.sourceOutputDigest)) {
      fail('EXPERIENCE_SOURCE_UNAVAILABLE', '无法确认复盘来源的终态、输出或宿主实例。');
    }
    const { spaceId, botId, taskId, instanceId, instanceRevision, status, mode, output, outputDigest, sourceOutputDigest } = raw;
    const metadata = {};
    if (typeof raw.title === 'string') metadata.title = raw.title.slice(0, 120);
    if (isRef(raw.conversationId)) metadata.conversationId = raw.conversationId;
    for (const field of ['startedAt', 'endedAt']) if (Number.isSafeInteger(raw[field])) metadata[field] = raw[field];
    return { spaceId, botId, runId, taskId, instanceId, instanceRevision, status, mode, ...metadata,
      output, outputDigest, sourceOutputDigest, contentDigest: hash(output) };
  }
  function assertSource(item, target) {
    const current = item.reflection ? reflectionSource(target, item.source.runId) : source(target, item.source.runId);
    if (!isDeepStrictEqual(item.source, sourceBinding(current))) fail('EXPERIENCE_SOURCE_CHANGED', '准确来源已变化，请重新提炼。');
    return current;
  }
  function assertIndependent(item) {
    const { id: reflectionId, plan, verification: stored } = item.reflection;
    const { spaceId, botId, instanceId, instanceRevision, taskId, runId, sourceOutputDigest } = item.source;
    const verification = validateVerification(stored, item.source, reflectionId);
    const binding = { spaceId, botId, instanceId, instanceRevision, taskId, runId, reflectionId, sourceOutputDigest,
      planDigest: plan.planDigest, verification };
    if (syncResult(port.verifyReflectionEvidence?.(binding)) !== true) unverified();
  }
  function assertReflectionCurrent(item, target) {
    assertIndependent(item);
    return assertReflectionClassChangeCurrent(fullPlan(item), port.reflectionBase(target));
  }
  function createReflectionExperience(input) {
    ready();
    object(input, ['spaceId', 'botId', 'runId', 'title', 'scope', 'criteria', 'plan', 'reflectionId', 'sourceOutputDigest', 'verification']);
    const target = { spaceId: input.spaceId, botId: input.botId }, instance = port.instance(target);
    if (!isRef(input.reflectionId) || !isRef(input.runId) || !isDigest(input.sourceOutputDigest)) {
      fail('EXPERIENCE_INVALID', '复盘候选缺少来源标识或输出摘要。');
    }
    const binding = sourceBinding(reflectionSource(target, input.runId));
    if (binding.instanceId !== instance.instanceId || binding.sourceOutputDigest !== input.sourceOutputDigest) {
      fail('EXPERIENCE_SOURCE_CHANGED', '复盘来源实例或输出摘要已变化，请重新核对。');
    }
    const verification = validateVerification(input.verification, binding, input.reflectionId);
    const prior = state.candidates.find(item => item.reflection?.id === input.reflectionId &&
      item.source.spaceId === target.spaceId && item.source.botId === target.botId &&
      item.source.instanceId === instance.instanceId && item.source.runId === input.runId &&
      item.reflection.plan.planDigest === input.plan?.planDigest);
    if (prior) {
      if (!isDeepStrictEqual(prior.source, binding) || !isDeepStrictEqual(prior.reflection.verification, verification) ||
          !isDeepStrictEqual(fullPlan(prior), input.plan) || prior.title !== input.title || prior.scope !== input.scope ||
          prior.criteria !== input.criteria) fail('EXPERIENCE_REFLECTION_CONFLICT', '这个复盘引用已绑定另一份候选或证据。');
      assertIndependent(prior);
      return clone(prior);
    }
    if (state.candidates.length >= 500) fail('EXPERIENCE_LIMIT', '经验队列已达上限。');
    const base = port.reflectionBase(target);
    const { knowledge, skills, ...plan } = assertReflectionClassChangeCurrent(input.plan, base);
    if (plan.sourceRef !== input.reflectionId) fail('EXPERIENCE_REFLECTION_CONFLICT', '类技能草案来源与复盘引用不一致。');
    const priorSkill = base.skills.find(skill => skill.id === plan.skillId) || null;
    const item = { id: 'experience_' + randomUUID(), revision: 1, status: 'draft', source: binding,
      ...material({ title: input.title, scope: input.scope, criteria: input.criteria, knowledge, skills }),
      reflection: { id: input.reflectionId, plan, priorSkill, verification }, review: null, publication: null, createdAt: Date.now() };
    item.digest = candidateDigest(item);
    assertIndependent(item);
    return commit(item);
  }
  function invoke(input) {
    ready();
    const common = ['action', 'spaceId', 'botId'];
    const fields = { list: [], source: ['runId'], create: ['runId', 'title', 'scope', 'criteria', 'knowledge', 'skills'], update: ['candidateId', 'expectedRevision', 'patch'], review: ['candidateId', 'expectedRevision', 'expectedDigest', 'outputDigest', 'decision', 'note'], publish: ['candidateId', 'expectedRevision', 'expectedDigest', 'expectedClassRevision', 'shareConfirmed'] };
    if (!input || !Object.hasOwn(fields, input.action)) fail('EXPERIENCE_INVALID', '不支持此经验操作。');
    object(input, [...common, ...fields[input.action]]);
    const target = { spaceId: input.spaceId, botId: input.botId };
    const instance = port.instance(target); // Always checks current membership.
    if (input.action === 'list') return { candidates: clone(state.candidates.filter(item => item.source.spaceId === target.spaceId && item.source.botId === target.botId && item.source.instanceId === instance.instanceId)), sources: port.sources(target).map(runId => source(target, runId)) };
    if (input.action === 'source') {
      const linked = state.candidates.find(item => item.reflection && item.source.runId === input.runId &&
        item.source.spaceId === target.spaceId && item.source.botId === target.botId && item.source.instanceId === instance.instanceId);
      const selected = linked ? assertSource(linked, target) : source(target, input.runId);
      if (selected.instanceId !== instance.instanceId) fail('EXPERIENCE_SOURCE_UNAVAILABLE', '来源不属于当前空间的这个实例。');
      return { source: selected };
    }
    if (input.action === 'create') {
      if (state.candidates.length >= 500) fail('EXPERIENCE_LIMIT', '经验队列已达上限。');
      const { output, ...binding } = source(target, input.runId);
      if (binding.instanceId !== instance.instanceId) fail('EXPERIENCE_SOURCE_UNAVAILABLE', '来源不属于当前实例身份。');
      const item = { id: 'experience_' + randomUUID(), revision: 1, status: 'draft', source: binding, ...material(input), review: null, publication: null, createdAt: Date.now() };
      item.digest = candidateDigest(item); return commit(item);
    }
    const found = state.candidates.find(item => item.id === input.candidateId && item.source.spaceId === target.spaceId && item.source.botId === target.botId && item.source.instanceId === instance.instanceId);
    if (!found) fail('EXPERIENCE_NOT_FOUND', '当前实例没有此候选。');
    if (input.expectedRevision !== found.revision) fail('STALE_REVISION', '经验候选已变化，请刷新后核对。');
    if (['publishing', 'published', 'publish_unknown'].includes(found.status)) fail('EXPERIENCE_FROZEN', '发布已经提交或结果未知，不可重放；请核对类版本。');
    const item = clone(found);
    assertSource(item, target);
    if (input.action === 'update') {
      if (item.reflection) fail('EXPERIENCE_FROZEN', '复盘类技能候选已固定。如需更改，请重新提炼并核对。');
      object(input.patch, ['title', 'scope', 'criteria', 'knowledge', 'skills'], []);
      Object.assign(item, material({ ...item, ...input.patch }), { status: 'draft', review: null });
      item.digest = candidateDigest(item); item.revision++; return commit(item);
    }
    if (input.expectedDigest !== item.digest) fail('STALE_REVISION', '候选内容指纹已变化，请重新核对。');
    if (input.action === 'review') {
      if (!['accepted', 'failed', 'rejected', 'cancelled'].includes(input.decision) || input.outputDigest !== item.source.outputDigest) fail('EXPERIENCE_REVIEW_INVALID', '验收必须绑定准确输出和候选内容。');
      if (item.reflection && input.decision === 'accepted') assertReflectionCurrent(item, target);
      item.status = input.decision;
      item.review = { kind: 'desktop-owner-human-review', decision: input.decision, candidateDigest: item.digest,
        outputDigest: input.outputDigest, criteria: item.criteria, note: text(input.note, 4000), at: Date.now(),
        ...(item.reflection ? { planDigest: item.reflection.plan.planDigest, receiptId: item.reflection.verification.receiptId } : {}) };
      item.revision++; return commit(item);
    }
    if (item.status !== 'accepted' || item.review?.candidateDigest !== item.digest) fail('EXPERIENCE_REVIEW_REQUIRED', '须先由桌面拥有者明确人工验收。');
    if (input.shareConfirmed !== true) fail('EXPERIENCE_SHARE_REQUIRED', '须明确确认仅分享当前知识和技能内容。');
    if (port.catalog(target.botId).revision !== input.expectedClassRevision) fail('STALE_REVISION', '类版本目录已变化，请重新核对。');
    if (item.reflection) {
      if (item.review.planDigest !== item.reflection.plan.planDigest || item.review.receiptId !== item.reflection.verification.receiptId ||
          item.review.outputDigest !== item.source.outputDigest) fail('EXPERIENCE_REVIEW_REQUIRED', '须明确验收当前复盘证据和完整类快照。');
      assertReflectionCurrent(item, target);
    }
    // Persist intent before crossing the class-store commit boundary. Any
    // failure or restart freezes this attempt; never infer absence and replay.
    item.status = 'publishing'; item.revision++;
    item.publication = { candidateDigest: item.digest, expectedClassRevision: input.expectedClassRevision, at: Date.now() };
    commit(item);
    try {
      const currentInstance = port.instance(target);
      if (currentInstance.instanceId !== item.source.instanceId) fail('EXPERIENCE_SOURCE_CHANGED', '来源实例已变化。');
      assertSource(item, target);
      const content = item.reflection ? assertReflectionCurrent(item, target) : item;
      const saved = port.publish({ botId: target.botId, expectedRevision: input.expectedClassRevision,
        knowledge: content.knowledge, skills: content.skills });
      item.status = 'published'; item.revision++;
      item.publication = { ...item.publication, version: saved.version, releaseDigest: saved.release.digest, classRevision: saved.revision };
      return commit(item);
    } catch (error) {
      if (!sealed) { item.status = 'publish_unknown'; item.revision++; commit(item); }
      throw error;
    }
  }
  return Object.freeze({ invoke, createReflectionExperience });
}
module.exports = { createWorkspaceExperienceService, FILE_NAME, SCHEMA };
