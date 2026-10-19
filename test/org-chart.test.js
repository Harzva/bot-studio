'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build } = require('../renderer/org-chart-model');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');

function snapshot() {
  return { revision: 7, primaryBotId: 'ceo',
    bots: [{ id: 'worker', name: '工程师', avatar: 'orbit', color: '#12ab34', model: 'code-model', harness: 'pi' },
      { id: 'ceo', name: '主脑' }, { id: 'lead', name: '组长' }, { id: 'spare', name: '待安排' }],
    spaces: [
      { id: 'engineering', name: '工程', leaderBotId: 'lead', memberBotIds: ['lead', 'worker'] },
      { id: 'design', name: '设计', leaderBotId: 'ceo', memberBotIds: ['ceo', 'worker'] }
    ] };
}

test('CEO comes from explicit identity even when it is not first; static role edges never become tasks', () => {
  const graph = build(snapshot());
  assert.equal(graph.ceo.botId, 'ceo');
  assert.equal(graph.groups.length, 2);
  assert.equal(graph.edges.filter(edge => edge.kind === 'oversight').length, 2);
  assert.equal(graph.edges.filter(edge => edge.kind === 'membership').length, 2);
  assert.equal(graph.stats.botCount, 4);
  assert.deepEqual(graph.unassigned.map(node => node.botId), ['spare']);
  assert(graph.edges.every(edge => !Object.hasOwn(edge, 'taskId') && !Object.hasOwn(edge, 'status')));
});

test('cross-space appearances preserve identity and role scope without duplicating leaders as employees', () => {
  const graph = build(snapshot());
  const workers = graph.nodes.filter(node => node.botId === 'worker');
  assert.equal(workers.length, 2);
  assert.notEqual(workers[0].id, workers[1].id);
  assert.deepEqual(workers.map(node => node.spaceId), ['engineering', 'design']);
  assert(workers.every(node => node.sharedSpaceCount === 2 && node.model === 'code-model' && node.harness === 'pi'));
  assert(graph.groups.every(group => group.members.every(member => member.botId !== group.leader.botId)));
  const design = graph.groups.find(group => group.id === 'design');
  assert.equal(design.isPrimaryLed, true);
  assert.equal(design.leader.isPrimary, true);
  assert.notEqual(design.leader.id, graph.ceo.id);
  const relation = graph.edges.find(edge => edge.target === design.leader.id);
  assert.equal(relation.sameIdentity, true);
  assert.notEqual(relation.source, relation.target);
});

test('no-space and missing-primary states do not invent groups, a leader or reporting lines', () => {
  const value = snapshot(); value.spaces = [];
  const graph = build(value);
  assert.equal(graph.groups.length, 0);
  assert.equal(graph.edges.length, 0);
  assert.equal(graph.ceo.botId, 'ceo');
  assert.equal(graph.unassigned.length, 3);
  delete value.primaryBotId;
  const missing = build(value);
  assert.equal(missing.ceo, null);
  assert.equal(missing.primaryBotId, '');
  assert.equal(missing.unassigned.length, 4);
  assert.equal(build({ ...value, primaryBotId: 'deleted' }).ceo, null);
});

test('duplicate membership and repeated snapshots remain stable without changing the source organization', () => {
  const value = snapshot();
  value.spaces[0].memberBotIds.push('worker', 'lead');
  value.spaces.push({ ...value.spaces[0] });
  const before = JSON.stringify(value), one = build(value), two = build(value);
  assert.equal(one.groups.length, 2);
  assert.equal(one.groups[0].members.length, 1);
  assert.equal(one.groups[0].memberCount, 2);
  assert.deepEqual(one, two);
  assert.equal(JSON.stringify(value), before);
  assert.equal(new Set(one.nodes.map(node => node.id)).size, one.nodes.length);
});

test('missing references stay visible and invalid memberships are not silently repaired', () => {
  const value = snapshot();
  value.spaces[0].leaderBotId = 'missing';
  const graph = build(value), group = graph.groups[0];
  assert.equal(group.leader.botId, 'missing');
  assert.equal(group.leader.missing, true);
  assert.equal(group.invalidMembership, true);
  assert.equal(group.memberCount, 2);
  assert.deepEqual(value.spaces[0].memberBotIds, ['lead', 'worker']);
  assert(!graph.nodes.some(node => node.botId === 'missing' && node.name === '组长'));
});

test('projection allowlist excludes private content; labels stay data and hostile ID keys do not corrupt lookup', () => {
  const value = snapshot();
  value.bots[0].name = '<img src=x onerror=alert(1)>';
  Object.assign(value.bots[0], { persona: 'PRIVATE_PERSONA', messages: ['PRIVATE_HISTORY'],
    memory: { profile: 'PRIVATE_MEMORY' }, apiKey: 'PRIVATE_CREDENTIAL' });
  value.bots.push({ id: '__proto__', name: '原型' });
  value.spaces[0].memberBotIds.push('__proto__');
  const graph = build(value), worker = graph.groups[0].members.find(node => node.botId === 'worker');
  assert.equal(worker.name, '<img src=x onerror=alert(1)>');
  assert.doesNotMatch(JSON.stringify(graph), /PRIVATE_/);
  assert(graph.groups[0].members.some(node => node.botId === '__proto__'));
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
});

test('all 100 spaces and 500 Bots remain discoverable without a hidden context-directory limit', () => {
  const bots = Array.from({ length: 500 }, (_, index) => ({ id: 'bot-' + index, name: 'Bot ' + index }));
  const spaces = Array.from({ length: 100 }, (_, index) => ({ id: 'space-' + index, name: '空间' + index,
    leaderBotId: 'bot-' + (index + 1), memberBotIds: ['bot-' + (index + 1), 'bot-499'] }));
  const graph = build({ primaryBotId: 'bot-0', bots, spaces });
  assert.equal(graph.groups.length, 100);
  assert.equal(graph.stats.botCount, 500);
  assert.equal(graph.groups[99].members[0].botId, 'bot-499');
  assert.equal(graph.groups[0].members[0].sharedSpaceCount, 100);
  assert.equal(graph.unassigned.length, 398);
});

test('real service exposes primary/config metadata without private content or model calls; read-only snapshots preserve disk', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-chart-'));
  let calls = 0;
  const bots = snapshot().bots;
  Object.assign(bots[0], { persona: 'PRIVATE_PERSONA', memory: { profile: 'PRIVATE_MEMORY' },
    messages: [{ role: 'user', text: 'PRIVATE_CHAT' }], apiKey: 'PRIVATE_KEY' });
  const service = await openOrgWorkspaceService({ home, getBots: () => bots, getPrimaryBotId: () => 'ceo',
    runText: async () => { calls++; throw Error('No execution allowed in chart'); } });
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const files = fs.readdirSync(home).filter(name => name.endsWith('.json'));
  const before = files.map(name => fs.readFileSync(path.join(home, name), 'utf8'));
  const state = service.state();
  assert.equal(state.primaryBotId, 'ceo');
  assert.equal(state.bots[0].model, 'code-model');
  assert.equal(state.bots[0].harness, 'pi');
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE_/);
  for (let index = 0; index < 5; index++) build(service.state());
  assert.equal(calls, 0);
  assert.deepEqual(files.map(name => fs.readFileSync(path.join(home, name), 'utf8')), before);
});
