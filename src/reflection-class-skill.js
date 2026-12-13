'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { normalizeContent } = require('./bot-class-assets');
const { validBotId } = require('./persistence');

const DIGEST = /^[a-f0-9]{64}$/;
const BASE_FIELDS = ['botId', 'version', 'revision', 'digest', 'knowledge', 'skills'];
const PLAN_FIELDS = ['botId', 'baseVersion', 'baseRevision', 'baseDigest', 'sourceRef', 'kind',
  'skillId', 'beforeSkillDigest', 'afterSkillDigest', 'knowledge', 'skills', 'planDigest'];

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'REFLECTION_CLASS_CHANGE_INVALID' });
}

function stale() {
  throw Object.assign(new Error('类技能发布基线已变化，请重新核对草案。'), { code: 'STALE_REVISION' });
}

function record(value, fields, required = fields) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) invalid('类技能草案必须是普通数据对象。');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).some(key => !fields.includes(key) || !Object.hasOwn(descriptors[key], 'value')) ||
      required.some(key => !Object.hasOwn(descriptors, key))) invalid('类技能草案含有不支持或缺失的字段。');
  return Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function normalizedSkill(skill) {
  return normalizeContent({ knowledge: [], skills: [skill] }).skills[0];
}

function reflectionSkillDigest(skill) {
  return digest(normalizedSkill(skill));
}

function validVersion(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function reflectionClassDigest({ botId, version, knowledge, skills }) {
  if (!validBotId(botId) || !validVersion(version)) invalid('类技能基线标识或版本无效。');
  const content = normalizeContent({ knowledge, skills });
  if (version === 0) {
    if (content.knowledge.length || content.skills.length) invalid('未发布的类技能版本不能含共享资产。');
    return null;
  }
  // Match the existing class asset store's release digest, including array order.
  return digest({ botId, version, ...content });
}

function normalizeBase(input) {
  const { botId, version, revision, digest: baseDigest, knowledge, skills } =
    record(input, BASE_FIELDS, ['botId', 'version', 'revision', 'knowledge', 'skills']);
  if (!validVersion(revision) || revision < version) invalid('类技能基线目录版本无效。');
  const content = normalizeContent({ knowledge, skills });
  const verifiedDigest = reflectionClassDigest({ botId, version, ...content });
  if (!isDeepStrictEqual(content, { knowledge, skills }) || verifiedDigest !== (baseDigest ?? null)) stale();
  return { botId, version, revision, digest: verifiedDigest, ...content };
}

function prepareChange(base, input) {
  const { sourceRef, kind, skill: rawSkill, expectedSkillDigest } =
    record(input, ['sourceRef', 'kind', 'skill', 'expectedSkillDigest'], ['sourceRef', 'kind', 'skill']);
  if (typeof sourceRef !== 'string' || !sourceRef.trim() || sourceRef.length > 512 || /[\u0000-\u001f\u007f]/.test(sourceRef)) {
    invalid('类技能草案缺少有效的来源引用。');
  }
  if (kind !== 'new-skill' && kind !== 'update-skill') invalid('类技能草案动作无效。');
  const skill = normalizedSkill(rawSkill);
  const current = base.skills.find(item => item.id === skill.id);
  const beforeSkillDigest = current ? digest(current) : null;
  let skills;
  if (kind === 'new-skill') {
    if (expectedSkillDigest != null) invalid('新增类技能不能指定原技能摘要。');
    if (current) stale();
    skills = [...base.skills, skill];
  } else {
    if (typeof expectedSkillDigest !== 'string' || !DIGEST.test(expectedSkillDigest)) invalid('更新类技能必须绑定原技能摘要。');
    if (beforeSkillDigest !== expectedSkillDigest) stale();
    skills = base.skills.map(item => item === current ? skill : item);
  }
  const content = normalizeContent({ knowledge: base.knowledge, skills });
  const plan = { botId: base.botId, baseVersion: base.version, baseRevision: base.revision, baseDigest: base.digest,
    sourceRef, kind, skillId: skill.id, beforeSkillDigest, afterSkillDigest: digest(skill), ...content };
  return { ...plan, planDigest: digest(plan) };
}

function prepareReflectionClassChange({ base, change }) {
  return prepareChange(normalizeBase(base), change);
}

function assertReflectionClassChangeCurrent(input, currentBase) {
  const plan = record(input, PLAN_FIELDS);
  const base = normalizeBase(currentBase);
  if (plan.botId !== base.botId || plan.baseVersion !== base.version || plan.baseRevision !== base.revision ||
      plan.baseDigest !== base.digest) stale();
  const { skills } = normalizeContent({ knowledge: plan.knowledge, skills: plan.skills });
  const skill = skills.find(item => item.id === plan.skillId);
  if (!skill) invalid('类技能草案缺少目标技能。');
  const verified = prepareChange(base, { sourceRef: plan.sourceRef, kind: plan.kind, skill,
    expectedSkillDigest: plan.beforeSkillDigest });
  if (!isDeepStrictEqual(verified, plan)) invalid('类技能草案的完整快照或摘要已变化，请重新核对。');
  return verified;
}

module.exports = { prepareReflectionClassChange, assertReflectionClassChangeCurrent, reflectionSkillDigest, reflectionClassDigest };
