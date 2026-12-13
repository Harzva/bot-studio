'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createBotClassAssetsStore } = require('../src/bot-class-assets');
const {
  prepareReflectionClassChange, assertReflectionClassChangeCurrent, reflectionSkillDigest, reflectionClassDigest,
} = require('../src/reflection-class-skill');

const target = { id: 'verify', name: 'Verify', desc: 'Read the existing evidence.' };
const unrelated = { id: 'record', name: 'Record', desc: 'Save the result.' };
const revised = { ...target, desc: 'Read the existing evidence. Verify the revision.' };
const knowledge = [{ id: 'guidance', title: 'Guidance', text: 'Keep this guidance.\n' }];
const sourceRef = 'reflection:approved-method';
const invalid = { code: 'REFLECTION_CLASS_CHANGE_INVALID' };
const stale = { code: 'STALE_REVISION' };

function snapshot(overrides = {}) {
  const base = { botId: 'reviewer', version: 1, revision: 1, knowledge, skills: [target, unrelated], ...overrides };
  return { ...base, digest: reflectionClassDigest(base) };
}

function update(skill = revised, expectedSkillDigest = reflectionSkillDigest(target)) {
  return { kind: 'update-skill', sourceRef, skill, expectedSkillDigest };
}

function add(skill = revised) {
  return { kind: 'new-skill', sourceRef, skill };
}

test('same-ID update preserves complete knowledge and unrelated skills without aliasing inputs', () => {
  const base = snapshot();
  const plan = prepareReflectionClassChange({ base, change: update() });
  assert.deepEqual(plan, {
    botId: 'reviewer', baseVersion: 1, baseRevision: 1, baseDigest: base.digest, sourceRef, kind: 'update-skill',
    skillId: target.id, beforeSkillDigest: reflectionSkillDigest(target), afterSkillDigest: reflectionSkillDigest(revised),
    knowledge, skills: [revised, unrelated], planDigest: plan.planDigest,
  });
  assert.match(plan.planDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(assertReflectionClassChangeCurrent(JSON.parse(JSON.stringify(plan)), base), plan);
  plan.knowledge[0].text = 'attempted replacement';
  plan.skills[1].name = 'attempted rename';
  assert.equal(base.knowledge[0].text, 'Keep this guidance.\n');
  assert.equal(base.skills[1].name, 'Record');
});

test('adds skills at the end and accepts a version-zero empty class', () => {
  const skill = { id: 'confirm', name: 'Confirm', desc: 'Check the final state.' };
  const base = snapshot();
  const plan = prepareReflectionClassChange({ base, change: add(skill) });
  assert.deepEqual(plan.skills, [target, unrelated, skill]);
  assert.deepEqual(plan.knowledge, knowledge);
  assert.equal(plan.beforeSkillDigest, null);
  const empty = { botId: base.botId, version: 0, revision: 0, skills: [], knowledge: [] };
  const initialPlan = prepareReflectionClassChange({ base: empty, change: add(skill) });
  assert.equal(initialPlan.baseDigest, null);
  assert.deepEqual(initialPlan.skills, [skill]);
  assert.deepEqual(assertReflectionClassChangeCurrent(initialPlan, empty), initialPlan);
});

test('rejects collision, missing target and changed target, and requires an update digest', () => {
  const base = snapshot();
  assert.throws(() => prepareReflectionClassChange({ base, change: add(revised) }), stale);
  assert.throws(() => prepareReflectionClassChange({ base, change: update({ ...revised, id: 'absent' }) }), stale);
  assert.throws(() => prepareReflectionClassChange({ base, change: update(revised, reflectionSkillDigest(unrelated)) }), stale);
  assert.throws(() => prepareReflectionClassChange({ base, change: { ...update(), expectedSkillDigest: null } }), invalid);
});

test('requires a current class identity, version, revision, and verified complete content digest', () => {
  const base = snapshot();
  const plan = prepareReflectionClassChange({ base, change: update() });
  for (const drift of [
    snapshot({ botId: 'other' }),
    snapshot({ version: 2, revision: 2 }),
    snapshot({ revision: 2 }),
    snapshot({ skills: [target] }),
    { ...base, knowledge: [] },
  ]) {
    assert.throws(() => assertReflectionClassChangeCurrent(plan, drift), stale);
  }
  assert.throws(() => prepareReflectionClassChange({ base: { ...base, skills: [target] }, change: update() }), stale);
});

test('rejects changes to the approved plan and unrelated changes with a recomputed checksum', () => {
  const base = snapshot();
  const plan = prepareReflectionClassChange({ base, change: update() });
  assert.throws(() => assertReflectionClassChangeCurrent({ ...plan, sourceRef: 'other' }, base), invalid);
  assert.throws(() => assertReflectionClassChangeCurrent({ ...plan, afterSkillDigest: '0'.repeat(64) }, base), invalid);
  const { planDigest, ...changed } = { ...plan, skills: [revised] };
  const changedDigest = createHash('sha256').update(JSON.stringify(changed)).digest('hex');
  assert.notEqual(changedDigest, planDigest);
  assert.throws(() => assertReflectionClassChangeCurrent({ ...changed, planDigest: changedDigest }, base), invalid);
});

test('reads real class asset digests and prepares a full optional version while retaining the prior release', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'reflection-class-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = createBotClassAssetsStore({ home });
  const { botId } = snapshot();
  const previous = store.publish({ botId, expectedRevision: 0, knowledge, skills: [target, unrelated] });
  const { version, digest } = previous.release;
  const base = { botId, revision: previous.revision, version, digest, knowledge: previous.release.knowledge, skills: previous.release.skills };
  assert.equal(reflectionClassDigest(base), digest);
  const plan = assertReflectionClassChangeCurrent(prepareReflectionClassChange({ base, change: update() }), base);
  const next = store.publishOptional({ botId, expectedRevision: plan.baseRevision, knowledge: plan.knowledge, skills: plan.skills });
  assert.equal(next.defaultVersion, version);
  assert.deepEqual(store.release({ botId, version: next.version }).skills, [revised, unrelated]);
  assert.deepEqual(store.release({ botId, version: next.version }).knowledge, knowledge);
  assert.deepEqual(store.release({ botId, version }), previous.release);
  assert.throws(() => assertReflectionClassChangeCurrent(plan, { ...base, revision: next.revision }), stale);
});
