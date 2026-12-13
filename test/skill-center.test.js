'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSkillCenterCatalog, readSkillLinks, updateSkillLinks } = require('../src/skill-center');

test('skill center groups the same library skill across Bots and preserves a separate project definition', async () => {
  const library = { slug: 'launch', name: '发布检查', sourceKind: 'pool', realPath: '/private/library/SKILL.md',
    summary: 'App release', rawMarkdown: 'PRIVATE BODY' };
  const project = { ...library, sourceKind: 'project', realPath: '/private/project/SKILL.md' };
  const attached = { ...library, sourceKind: 'attached-local', syncPolicy: 'live-ref', attached: true };
  const unavailable = { slug: 'old-tool', sourceKind: 'agent-native', sourceRuntime: 'codex', state: 'MISSING_SOURCE' };
  const snapshots = {
    one: {
      layers: { enabled: [attached, project], pool: [library], agentNative: [] }, disabled: [],
      syncReport: { bindings: [{ slug: 'launch', state: 'CONFLICT' }] },
    },
    two: {
      layers: { enabled: [], pool: [library], agentNative: [] }, disabled: [attached],
      syncReport: { bindings: [unavailable] },
    },
  };
  const reusedCaches = new Set();
  const catalog = await buildSkillCenterCatalog({
    bots: [{ id: 'one', name: '一号' }, { id: 'two', name: '二号' }, { id: 'offline', name: 'Unavailable' }],
    listBotSkills: async (id, cache) => {
      reusedCaches.add(cache);
      if (id === 'offline') throw new Error('unavailable');
      return snapshots[id];
    },
  });
  assert.equal(reusedCaches.size, 1);
  assert.deepEqual(catalog.coverage, { totalBots: 3, completedBots: 2 });
  assert.equal(catalog.skills.length, 3);
  const shared = catalog.skills.find(skill => skill.source === 'library');
  assert.deepEqual(shared.bots.map(({ id, state }) => [id, state]), [['one', 'enabled'], ['two', 'disabled']]);
  assert.deepEqual(shared.issues, ['version-conflict']);
  assert.notEqual(shared.id, catalog.skills.find(skill => skill.source === 'project').id);
  const missing = catalog.skills.find(skill => skill.slug === 'old-tool');
  assert.deepEqual(missing.issues, ['missing-source']);
  assert.deepEqual(missing.bots.map(({ state }) => state), ['missing']);
  assert.doesNotMatch(JSON.stringify(catalog), /PRIVATE BODY|\/private\//);
});

test('catalog stops if the desktop owner guard is revoked', async () => {
  let live = true;
  await assert.rejects(buildSkillCenterCatalog({
    bots: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }],
    guard: () => assert.ok(live, 'window replaced'),
    listBotSkills: () => { live = false; throw new Error('closed'); },
  }), /window replaced/);
});

test('manual associations are persisted by instance and deduplicated', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-center-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const one = { skillId: 'ab'.repeat(16), instanceId: 'desk', workflowId: 'flow-1' };
  const two = { ...one, instanceId: 'cloud' };
  assert.deepEqual(readSkillLinks(home), []);
  assert.deepEqual(updateSkillLinks(home, 'link', one), [one]);
  assert.deepEqual(updateSkillLinks(home, 'link', one), [one]);
  assert.deepEqual(updateSkillLinks(home, 'link', two), [one, two]);
  assert.deepEqual(readSkillLinks(home), [one, two]);
  assert.deepEqual(updateSkillLinks(home, 'unlink', one), [two]);
  const invalid = { ...two, workflowId: '../outside' };
  assert.throws(() => updateSkillLinks(home, 'link', invalid), { code: 'SKILL_LINK_INVALID' });
  assert.deepEqual(readSkillLinks(home), [two]);
});

test('malformed association file is preserved when a link update fails', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-center-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const target = path.join(home, 'skill-center-links.json');
  fs.writeFileSync(target, 'invalid data', { mode: 0o600 });
  assert.throws(() => updateSkillLinks(home, 'link', {
    skillId: 'ab'.repeat(16), instanceId: 'desk', workflowId: 'flow-1',
  }), { code: 'SKILL_LINK_READ' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'invalid data');
});
