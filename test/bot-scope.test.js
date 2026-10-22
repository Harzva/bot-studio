'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const scope = require('../src/bot-scope');
const { Store } = require('../src/store');
const { mergeTaskResults } = require('../src/state');
const { exportBundle, importBundle } = require('../src/fleet');
const bots = [{ id: 'brain' }, { id: 'designer' }, { id: 'reviewer' }];
const organization = { spaces: [
  { id: 'design', name: '设计', leaderBotId: 'designer', memberBotIds: ['designer', 'reviewer'] },
  { id: 'audit', name: '评审', leaderBotId: 'reviewer', memberBotIds: ['reviewer'] }
] };

test('hidden Bot preference keeps the primary visible without changing identity or scoped execution projections', () => {
  const input = { bots, primaryBotId: 'brain', activeId: 'reviewer', botMode: 'space', activeSpaceId: 'design', organization,
    hiddenBotIds: ['reviewer', 'brain', 'missing', 'reviewer', null, 'designer'] };
  const before = JSON.stringify(input);
  assert.deepEqual(scope.normalizeHiddenBotIds(input), ['reviewer', 'designer']);
  assert.deepEqual(scope.project(input), scope.project({ ...input, hiddenBotIds: [] }));
  assert.equal(scope.project(input).activeBotId, 'reviewer', 'hiding cannot move a scoped conversation or remove its execution identity');
  assert.deepEqual(scope.normalizeHiddenBotIds({ ...input, primaryBotId: 'reviewer' }), ['brain', 'designer']);
  assert.deepEqual(scope.normalizeHiddenBotIds({ ...input, primaryBotId: 'missing' }), ['reviewer', 'designer']);
  assert.deepEqual(scope.normalizeHiddenBotIds({ bots, hiddenBotIds: 'reviewer' }), []);
  assert.equal(JSON.stringify(input), before);
});

test('hidden display collection survives Store restart without changing Bot data and excludes a newly promoted primary', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hidden-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const state = { bots: [{ id: 'brain', messages: [], memory: { profile: 'brain memory' } },
    { id: 'designer', toolsEnabled: true, containerEnabled: false, messages: [{ id: 'task_done', kind: 'task', taskId: 'done', taskResultSaved: true }],
      memory: { profile: 'design memory' } }], primaryBotId: 'brain', activeId: 'designer', hiddenBotIds: ['designer', 'unknown', 'designer', 'brain'] };
  assert.equal(store.save(state).ok, true);
  const restored = new Store(dir).load();
  assert.deepEqual(restored.hiddenBotIds, ['designer']);
  assert.deepEqual(restored.bots, state.bots.map(bot=>({...bot,supervisionEnabled:false})));
  assert(restored.bots.every(bot=>bot.supervisionEnabled===false),'Display preferences cannot grant supervision');
  assert.equal(restored.activeId, 'designer');
  assert.equal(fs.existsSync(store.spacesDir), false, 'saving a display preference does not allocate execution or file spaces');
  restored.primaryBotId = 'designer';
  assert.equal(store.save(restored).ok, true);
  assert.deepEqual(store.load().hiddenBotIds, []);
});

test('space mode projects actual membership, shares identity across spaces and selects the leader', () => {
  const input = { bots, primaryBotId: 'brain', botMode: 'space', organization, activeSpaceId: 'design', activeId: 'brain' };
  const design = scope.project(input);
  assert.deepEqual(design.visibleBotIds, ['designer', 'reviewer']);
  assert.equal(design.activeBotId, 'designer');
  assert.equal(scope.project({ ...input, activeId: 'reviewer' }).activeBotId, 'reviewer');
  assert.deepEqual(scope.project({ ...input, activeSpaceId: 'audit' }).visibleBotIds, ['reviewer']);
  for (const activeSpaceId of ['', 'removed']) {
    const missing = scope.project({ ...input, activeSpaceId });
    assert.deepEqual(missing.visibleBotIds, []);
    assert.equal(missing.activeBotId, null);
  }
  assert.deepEqual(scope.project({ ...input, organization: null }).visibleBotIds, []);
});

test('legacy Jarvis preferences migrate without inventing a missing primary identity', () => {
  assert.equal(scope.mode({ orgMinimal: true }), 'jarvis');
  assert.equal(scope.mode({ orgMinimal: true, botMode: 'all' }), 'all');
  assert.deepEqual(scope.project({ bots, orgMinimal: true, primaryBotId: 'brain' }).visibleBotIds, ['brain']);
  assert.deepEqual(scope.project({ bots, botMode: 'jarvis', primaryBotId: 'missing' }).visibleBotIds, []);
});

test('typed tags are bounded metadata; ordinary text cannot create a space membership', () => {
  const source = { id: 'reviewer', tags: [{ type: 'role', label: '评审' }, { type: 'style', label: '严谨' },
    { type: 'role', label: '评审' }, { type: 'space', id: 'secret', label: '秘密空间' }] };
  assert.deepEqual(scope.normalizeTags(source.tags), [{ type: 'role', label: '评审' }, { type: 'style', label: '严谨' }]);
  assert.deepEqual(scope.tagsForBot(source, organization).filter(tag => tag.type === 'space').map(tag => tag.id), ['design', 'audit']);
  assert.equal(scope.validTags(source.tags), false);
  assert.equal(scope.validTags([{ label: '评审', type: 'role' }]), true);
  assert.equal(scope.validTags([{ type: 'role', label: '评审', permission: 'admin' }]), false);
  assert.equal(scope.validTags([{ type: 'custom', label: 'x\n' }]), false);
  assert.equal(scope.normalizeTags(Array.from({ length: 100 }, (_, i) => ({ type: 'custom', label: String(i) }))).length, 24);
});

test('space preference and portable typed tags persist through Store, while task receipts survive a tag edit', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir), tags = [{ type: 'skill', label: '写作' }];
  assert.equal(store.save({ bots: [{ id: 'brain', tags }], primaryBotId: 'brain', activeId: 'brain', botMode: 'space', activeSpaceId: 'design', orgMinimal: true }).ok, true);
  const saved = store.load();
  assert.equal(saved.botMode, 'space'); assert.equal(saved.activeSpaceId, 'design'); assert.equal(saved.orgMinimal, false);
  assert.deepEqual(saved.bots[0].tags, tags);
  const receipt = { id: 'task_done', kind: 'task', taskId: 'done', taskResultSaved: true };
  const current = { bots: [{ id: 'brain', tags, title: '主脑', messages: [receipt] }] };
  const merged = mergeTaskResults({ bots: [{ id: 'brain', tags: [{ type: 'style', label: '简洁' }], messages: [] }] }, current);
  assert.equal(merged.bots[0].title, '主脑');
  assert.deepEqual(merged.bots[0].messages, [receipt]);
  assert.deepEqual(merged.bots[0].tags, [{ type: 'style', label: '简洁' }]);
  assert.deepEqual(mergeTaskResults({ bots: [{ id: 'brain', messages: [] }] }, current).bots[0].tags, tags);
});

test('Fleet replace updates and clears explicit tags, while older bundles preserve receiving metadata', () => {
  const target = { bots: [{ id: 'brain', name: 'Brain', tags: [{ type: 'style', label: '严谨' }], messages: [{ id: 'keep', text: 'existing history' }] }] };
  for (const tags of [[{ type: 'role', label: '设计' }], []]) {
    const bundle = exportBundle({ bots: [{ id: 'brain', name: 'Brain', tags }] }, { mode: 'config' });
    const result = importBundle(bundle, target, { strategy: 'replace' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.state.bots[0].tags, tags);
    assert.deepEqual(result.state.bots[0].messages, target.bots[0].messages);
  }
  const older = exportBundle({ bots: [{ id: 'brain', name: 'Brain' }] }, { mode: 'config' });
  assert.deepEqual(importBundle(older, target, { strategy: 'replace' }).state.bots[0].tags, target.bots[0].tags);
});
