'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runToolLoop, getTool } = require('../src/tools');
const call = (name, args) => ({ id: 'owned-feedback', type: 'function', function: { name, arguments: JSON.stringify(args) } });
async function feedback(name, args, service) {
  let content;
  const result = await runToolLoop({ messages: [], allowedTools: [name], context: { botId: 'brain', appConnections: service },
    callModel: async request => {
      const reply = request.messages.find(m => m.role === 'tool');
      if (reply) { content = reply.content; return { content: 'done' }; }
      return { tool_calls: [call(name, args)] };
    } });
  assert.equal(result.calls[0].ok, true);
  assert(content.length <= 4000); return { content, data: JSON.parse(content).data };
}
test('model receives actual connection actions and stable pagination in valid bounded JSON', async () => {
  const connections = Array.from({ length: 100 }, (_, i) => ({ id: 'ac_' + i.toString(16).padStart(32, '0'), providerId: 'github',
    label: '"'.repeat(160), login: 'owned-user', status: 'connected', actions: ['github.profile.read','github.repos.list'],
    unexpectedSecret: 'OWNED_NOT_PUBLIC' }));
  const service = { listForBot: () => ({ ok: true, connections }) };
  const first = await feedback('app_connections_list', { limit: 20 }, service);
  assert(first.data.connections.length > 0); assert(first.data.connections.length < 20);
  assert.deepEqual(first.data.connections[0].actions, ['github.profile.read','github.repos.list']);
  assert(!first.content.includes('[过深]')); assert(!first.content.includes('OWNED_NOT_PUBLIC'));
  assert.equal(first.data.nextOffset, first.data.connections.length);
  assert.equal(first.data.total, 100); assert.equal(first.data.resultTruncated, true);
  const second = await feedback('app_connections_list', { offset: first.data.nextOffset }, service);
  assert.equal(second.data.connections[0].id, connections[first.data.nextOffset].id);
});
test('repository fields survive the feedback depth and long pages are marked without breaking JSON', async () => {
  const repositories = Array.from({ length: 30 }, (_, i) => ({ id: String(i + 1), name: 'repo' + i, fullName: 'owned/repo' + i,
    private: false, htmlUrl: 'https://github.com/owned/repo' + i, description: '"'.repeat(1024), accessToken: 'OWNED_NOT_PUBLIC' }));
  const service = { call: async () => ({ ok: true, connectionId: 'owned', action: 'github.repos.list', result: { repositories, page: 1, perPage: 30 } }) };
  const result = await feedback('app_connection_call', { connectionId: 'owned', action: 'github.repos.list' }, service);
  assert.equal(result.data.result.repositories[0].fullName, 'owned/repo0');
  assert.equal(result.data.result.repositories[0].private, false);
  assert(result.data.result.repositories.length > 0 && result.data.result.repositories.length < 30);
  assert.equal(result.data.resultTruncated, true); assert(!result.content.includes('[过深]'));
  assert(!result.content.includes('OWNED_NOT_PUBLIC')); assert(!result.content.includes('accessToken'));
});
test('known secrets are removed before app feedback truncates long strings', async () => {
  const secret = 'OWNED_COMPLETE_SECRET_' + 'x'.repeat(700);
  const service = { call: async () => ({ ok: true, connectionId: 'owned', action: 'github.profile.read',
    result: { id: '1', login: 'owned', displayName: secret + ' finish', htmlUrl: 'https://github.com/owned' } }) };
  const result = await feedback('app_connection_call', { connectionId: 'owned', action: 'github.profile.read', params: { api_key: secret } }, service);
  assert(!result.content.includes('OWNED_COMPLETE_SECRET_')); assert.match(result.content, /已隐藏/);
});
test('invalid app pagination fails before calling the service', async () => {
  let reads = 0;
  const context = { botId: 'brain', appConnections: { listForBot: () => { reads++; return { ok: true, connections: [] }; } } };
  for (const args of [{ offset: -1 }, { offset: 100 }, { limit: 0 }, { limit: 21 }, { offset: 1.5 }]) {
    await assert.rejects(getTool('app_connections_list').run(args, {}, context), { code: 'INVALID_PARAMS' });
  }
  assert.equal(reads, 0);
});
