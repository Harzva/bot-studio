'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createSidebarGroupSuggestions } = require('../src/sidebar-group-suggestions');

const complete = JSON.stringify({ groups: [{ name: 'Studio', botIds: ['b2', 'b1'] }] });
function fixture(t, options = {}) {
  const bots = [
    { id: 'private_brain_id', name: 'Renamed desk', model: 'bound-model', providerId: 'owned' },
    { id: 'private_artist_id', name: 'Twin', role: 'Illustrator', tags: [{ type: 'role', label: 'Artist' }, { type: 'custom', label: 'PRIVATE' }] },
    { id: 'private_hidden_id', name: 'PRIVATE HIDDEN' }
  ];
  for (const bot of bots) {
    for (const field of ['messages', 'memory', 'persona', 'files', 'skills', 'channels']) {
      Object.defineProperty(bot, field, { get() { throw Error('Private context read: ' + field); } });
    }
  }
  const api = { apiKey: 'local-fixture-key', model: 'bound-model', baseUrl: 'http://127.0.0.1:1/v1' };
  const state = { primaryBotId: bots[0].id, bots, hiddenBotIds: [bots[2].id] };
  const space = { id: 'studio', memberBotIds: bots.slice(1).map(bot => bot.id) };
  const input = { language: 'en', scope: { mode: 'all', spaceId: '' }, botIds: bots.slice(0, 2).map(bot => bot.id) };
  const calls = [];
  const host = createSidebarGroupSuggestions({ getState: () => state, getOrganization: () => ({ spaces: [space] }),
    assertOpen: () => {}, getApi: bot => { assert.equal(bot.id, state.primaryBotId); return api; },
    chatOnce: async request => { calls.push(request); return { text: complete }; }, ...options });
  t.after(() => host.close());
  return { api, state, input, space, calls, host, run: () => host.suggest(input) };
}

test('configured main Bot makes one HTTP request with aliases and only visible role metadata; confirm is read-only', async t => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    requests.push({ url: req.url, auth: req.headers.authorization, payload: JSON.parse(Buffer.concat(chunks)) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: complete }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const f = fixture(t, { chatOnce: undefined });
  f.api.baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  const res = await f.run();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.brain, { id: f.input.botIds[0], name: 'Renamed desk' });
  assert.deepEqual(res.groups, [{ name: 'Studio', botIds: f.input.botIds.slice().reverse() }]);
  assert.equal(requests[0].auth, 'Bearer ' + f.api.apiKey);
  assert.equal(requests[0].url, '/v1/chat/completions');
  const body = requests[0].payload;
  assert.equal(body.model, f.api.model);
  assert.ok(!Object.hasOwn(body, 'tools'));
  assert.equal(body.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE|private_(?:brain|artist|hidden)_id|local-fixture-key/);
  assert.deepEqual(JSON.parse(body.messages[1].content), { bots: [
    { id: 'b1', name: 'Renamed desk' }, { id: 'b2', name: 'Twin', role: 'Illustrator', roleTags: ['Artist'] }
  ] });
  const check = { ...f.input, botIds: f.input.botIds.slice().reverse(), validateOnly: true, expectedBrainId: res.brain.id, expectedScopeRevision: res.scopeRevision };
  assert.deepEqual(await f.host.suggest(check), { ok: true, scopeRevision: res.scopeRevision });
  f.state.bots[0].name = 'Renamed again';
  assert.equal((await f.host.suggest(check)).code, 'SIDEBAR_GROUP_SCOPE_CHANGED');
  f.state.bots[0].name = 'Renamed desk';
  f.state.bots[1].tags[0].label = 'Different';
  assert.equal((await f.host.suggest(check)).code, 'SIDEBAR_GROUP_SCOPE_CHANGED');
  assert.equal(requests.length, 1);
});

test('rejects scope drift, omitted pinned Bots, duplicate or hidden IDs and arbitrary renderer-supplied context before inference', async t => {
  const f = fixture(t);
  for (const patch of [{ botIds: [f.input.botIds[1]] }, { botIds: [f.input.botIds[0], f.input.botIds[0]] },
    { botIds: [f.input.botIds[0], f.state.bots[2].id] }, { messages: ['PRIVATE'] }, { scope: { mode: 'space', spaceId: 'studio' } }]) {
    assert.equal((await f.host.suggest({ ...f.input, ...patch })).ok, false);
  }
  f.state.botMode = 'space';
  f.state.activeSpaceId = 'studio';
  assert.equal((await f.run()).code, 'SIDEBAR_GROUP_SCOPE_CHANGED');
  f.input.scope = { mode: 'space', spaceId: 'studio' };
  assert.equal((await f.run()).code, 'SIDEBAR_GROUP_SCOPE_CHANGED');
  assert.equal(f.calls.length, 0);
  f.input.botIds = [f.state.bots[1].id];
  await f.run();
  assert.deepEqual(JSON.parse(f.calls[0].messages[1].content).bots.map(b => b.name), ['Twin']);
});

test('all model groups must exactly partition the roster; model data is never returned as error text', async t => {
  let reply;
  const f = fixture(t, { chatOnce: async () => ({ text: reply }) });
  for (const groups of [[], [{ name: 'a', botIds: ['b1'] }], [{ name: 'a', botIds: ['b1', 'outside'] }],
    [{ name: 'a', botIds: ['b1', 'b1'] }], [{ name: 'a', botIds: ['b1'] }, { name: 'Ａ', botIds: ['b2'] }],
    [{ name: 'A'.repeat(65), botIds: ['b1', 'b2'] }], [{ name: 'a\nb', botIds: ['b1', 'b2'] }],
    [{ name: 'A', botIds: ['b1', 'b2'], injection: 'SECRET' }]]) {
    reply = JSON.stringify({ groups });
    const res = await f.run();
    assert.equal(res.code, 'SIDEBAR_GROUP_INVALID_RESULT');
    assert.equal(res.groups, undefined);
    assert.doesNotMatch(res.message, /SECRET|outside/);
  }
  reply = '```json\n' + complete + '\n```';
  assert.equal((await f.run()).ok, true);
});

test('membership, role metadata, primary, or executor changes during inference discard the result', async t => {
  for (const change of [
    f => f.state.hiddenBotIds.push(f.input.botIds[1]),
    f => { f.state.bots[1].name = 'Changed'; },
    f => { f.state.primaryBotId = f.input.botIds[1]; },
    f => { f.state.bots[0].model = 'changed'; }
  ]) {
    let f;
    f = fixture(t, { getApi: () => f.api, chatOnce: async () => { change(f); return { text: complete }; } });
    const result = await f.run();
    assert.equal(result.code, 'SIDEBAR_GROUP_SCOPE_CHANGED');
    assert.equal(result.groups, undefined);
  }
});

test('unsupported, remote or account/workspace-bound executors fail without fallback to another connection', async t => {
  for (const fields of [{ agent: { id: 'claude' } }, { agent: { id: 'codex', transport: 'cli' } }, { executionLocation: 'node' }, { workspaceBinding: {} },
    { agent: { id: 'codex', transport: 'appserver' } }, { executorBinding: { executorId: 'agui:aaa', transport: 'agui' } },
    { executorBinding: { codexHomeId: 'bound' }, agent: { id: 'codex', transport: 'cli' } }]) {
    const f = fixture(t);
    Object.assign(f.state.bots[0], fields);
    assert.equal((await f.run()).code, 'SIDEBAR_GROUP_UNAVAILABLE');
    assert.equal(f.calls.length, 0);
  }
});
