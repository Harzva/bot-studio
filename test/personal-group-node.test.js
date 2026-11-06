'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { boot } = require('./node-execution.test');
const { openMeetingService } = require('../src/meeting-service');
const { RemoteExecutionPool } = require('../src/remote-execution-pool');
const { NodeClient } = require('../src/remote');
const { operation } = require('../src/device-network-protocol');

test('owner group → authenticated node → node-owned HTTP model; offline enrollment, merged peers and late revocation', async t => {
  const calls = [], waiters = [];
  const model = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer node-only-owned-key');
    const input = JSON.parse(raw);
    calls.push(input);
    if (waiters.length) return waiters.shift()(res);
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '发言来自节点' } }] }));
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');

  const node = await boot({ baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1' });

  await node.call('POST', 'session/close', { sessionId: node.sessionId });
  const hostId = node.execution.host.describe().id;
  const client = new NodeClient({ url: node.url, token: node.runtime.token });
  const pool = new RemoteExecutionPool({ getNodes: () => [{ id: 'owned', name: 'Owned', hostId, url: node.url, token: node.runtime.token }],
    getDefaultNodeId: () => 'owned', getBotHost: botId => botId === 'alpha' ? hostId : null, getClient: () => client });

  const scout = node.runtime.state.bots.find(bot => bot.id === 'alpha');
  scout.toolsEnabled = false; scout.persona = 'PUBLIC_NODE_SELF'; scout.messages = [{ role: 'user', content: 'NODE_DM_CANARY' }];
  const bots = [{ id: 'alpha', name: 'ScoutBot', executionLocation: 'node', harness: 'legacy', persona: 'DESKTOP_PERSONA_CANARY',
    groupChatUnsupportedReason: '', unsupportedReason: '会议不支持节点' }, { id: 'beta', name: 'Review' }, { id: 'other', name: 'Other' }];
  const service = await openMeetingService({ home: path.join(node.home, 'desktop-test-meetings'),
    getBots: () => bots, getSidebarDropBotIds: () => bots.map(bot => bot.id),
    runText: input => input.bot.executionLocation === 'node' ? pool.groupChatTurn(input) : Promise.resolve({ text: '本机成员发言' }) });
  t.after(async () => {
    await service.close(); await pool.disconnectAll(); await node.stop();
    model.closeAllConnections(); await new Promise(resolve => model.close(resolve));
  });
  await assert.rejects(service.create({ title: '会议', topic: '测试', chairBotId: 'alpha', requestId: 'legacy', participantBotIds: ['alpha','beta'] }), { code: 'MEETING_EXECUTOR_UNSUPPORTED' });
  const left = await service.create({ kind: 'group-chat', title: '原小组', requestId: 'group1', participantBotIds: ['alpha','beta'] });
  const right = await service.create({ kind: 'group-chat', title: '别的小组', requestId: 'group2', participantBotIds: ['beta','other'] });
  const run = async (meetingId, requestId) => service.wait(service.send({ meetingId, requestId, text: '群里问候' }).runId);
  const offline = await run(left.meetingId, 'offline');
  assert.equal(offline.status, 'failed'); assert.match(offline.error, /节点|REMOTE_DISCONNECTED/);
  assert.equal(calls.length, 0);
  const describe = node.execution.describe.bind(node.execution);
  node.execution.describe = () => { const result = describe(); delete result.groupChatVersion; return result; };
  await pool.connect('owned');
  const legacyNode = await run(left.meetingId, 'legacy-node');
  assert.equal(legacyNode.status, 'failed'); assert.match(legacyNode.error, /版本|REMOTE_GROUP_CHAT_UNAVAILABLE/);
  assert.equal(calls.length, 0);
  await pool.disconnect('owned');
  node.execution.describe = describe;
  await pool.connect('owned');
  const merged = await service.mergeGroupChats({ sourceRoomId: left.meetingId, targetRoomId: right.meetingId, requestId: 'merge12' });
  const roomId = merged.meetingId;
  const done = await run(roomId, 'online');
  assert.equal(done.status, 'done', done.error);
  assert.equal(calls.length, 1);
  const prompt = calls[0], input = JSON.parse(prompt.messages.at(-1).content);
  assert.equal(prompt.tools, undefined);
  assert.equal(prompt.model, 'owned-model');
  assert.ok(JSON.stringify(prompt.messages).includes('PUBLIC_NODE_SELF'));
  assert.ok(!JSON.stringify(prompt).includes('DESKTOP_PERSONA_CANARY') && !JSON.stringify(prompt).includes('NODE_DM_CANARY'));
  assert.deepEqual(input.meeting.previousGroups, [{ roomId: left.meetingId, title: '原小组', formerPeerBotIds: ['beta'] }]);
  assert.ok(service.view({ meetingId: roomId }).messages.some(message => message.speakerBotId === 'alpha' && message.text === '发言来自节点'));
  const waiting = new Promise(resolve => waiters.push(resolve));
  const second = run(roomId, 'revoked'), pendingResponse = await waiting;
  await pool.disconnect('owned');
  pendingResponse.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'LATE_CANARY' } }] }));
  assert.equal((await second).status, 'failed');
  assert.ok(!JSON.stringify(service.view({ meetingId: roomId })).includes('LATE_CANARY'));
  assert.equal(calls.length, 2);
  assert.ok(!fs.readFileSync(path.join(node.home, 'desktop-test-meetings', 'meetings.json'), 'utf8').includes('node-only-owned-key'));
});
test('account relay allowlist only permits the two group conversation operations', () => {
  for (const action of ['turn', 'cancel']) assert.equal(operation({ method: 'POST', path: '/api/v1/execution/group-chat/' + action }).method, 'POST');
  for (const spec of [{ method:'GET', path:'/api/v1/execution/group-chat/turn' },
    { method:'POST', path:'/api/v1/execution/group-chat/tools' }]) assert.throws(() => operation(spec));
});
