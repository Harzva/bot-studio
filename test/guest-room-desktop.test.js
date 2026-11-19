'use strict';

const assert = require('node:assert/strict');
const { createCipheriv, createDecipheriv, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createGuestRoomDesktop } = require('../src/guest-room-desktop');
const { createHumanTeamModel } = require('../src/human-team-model');
const { PlatformAccountClient } = require('../src/platform-account-client');
const { createPlatformAccountServer } = require('../src/platform-account-server');
const { until } = require('./org-chart-fixtures');

const operation = () => ({ operationId: randomUUID() });
const secret = () => randomBytes(32).toString('base64url');
const packed = (key, value) => ({ [key]: value, ...operation() });

function safeStorageFixture() {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'keychain',
    encryptString(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const payload = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), payload]);
    },
    decryptString(value) {
      const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

async function providerFixture(label, chooseReply = () => label + ' 的合成模型回复') {
  const key = secret();
  const model = 'owned-room-model-' + label;
  const calls = [], errors = [];
  let hold, closed = false;
  const server = http.createServer(async (request, response) => {
    try {
      assert.ok(request.headers.authorization === 'Bearer ' + key, 'provider receives only its own synthetic credential');
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      const payload = [];
      for await (const chunk of request) payload.push(chunk);
      const body = JSON.parse(Buffer.concat(payload).toString('utf8'));
      assert.equal(body.model, model);
      assert.equal(body.stream, false);
      assert.equal(Object.hasOwn(body, 'tools'), false);
      assert.equal(Object.hasOwn(body, 'tool_choice'), false);
      assert.deepEqual(body.messages.map(message => Object.keys(message).sort()), [['content', 'role'], ['content', 'role']]);
      assert.deepEqual(body.messages.map(message => message.role), ['system', 'user']);
      const context = JSON.parse(body.messages[1].content);
      calls.push(context);
      const gate = hold;
      if (gate) await gate.promise;
      if (closed || response.destroyed) return;
      const content = chooseReply(context);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    } catch (error) {
      errors.push(error);
      if (!response.destroyed) response.writeHead(400).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    api: { apiKey: key, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model }, calls, errors,
    deferNextReply() {
      assert.equal(hold, undefined);
      let resolve;
      hold = { promise: new Promise(done => { resolve = done; }), release() { hold = undefined; resolve(); } };
      return hold.release;
    },
    close() {
      closed = true;
      hold?.release();
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

async function fixture(t, games = false) {
  const root = process.env.OPENBOT_GUEST_ROOM_DESKTOP_EVIDENCE || os.tmpdir();
  const directory = fs.mkdtempSync(path.join(root, 'room-desktop-'));
  const devices = [], providers = [];
  let clock = Date.now(), nextIdentity;
  const logins = new Map();
  let authority;
  t.after(async () => {
    await Promise.all(devices.map(device => device.desktop.close()));
    await Promise.all(devices.map(device => device.client.close()));
    await Promise.all(providers.map(provider => provider.close()));
    await authority?.close();
    if (!process.env.OPENBOT_GUEST_ROOM_DESKTOP_EVIDENCE) fs.rmSync(directory, { recursive: true, force: true });
  });
  authority = await createPlatformAccountServer({ directory: path.join(directory, 'authority'), now: () => clock,
    guestRooms: true, guestRoomGames: games, provider: {
      async beginDevice() {
        const deviceCode = randomUUID();
        logins.set(deviceCode, nextIdentity);
        return { deviceCode, userCode: 'OWND-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 1 };
      },
      async pollDevice({ deviceCode }) {
        return { status: 'authorized', accessToken: deviceCode, scopes: ['read:user'], tokenType: 'bearer', expiresIn: null };
      },
      async identify({ accessToken }) {
        const id = logins.get(accessToken);
        return { id, login: 'fixture-' + id, displayName: 'Fixture account ' + id };
      },
    },
  });
  async function register(label, identity, name, chooseReply) {
    const provider = await providerFixture(label, chooseReply);
    providers.push(provider);
    const requests = [];
    const client = new PlatformAccountClient({ directory: path.join(directory, label), url: authority.url,
      now: () => clock, safeStorage: safeStorageFixture(),
      async fetchImpl(url, options) {
        const target = new URL(url);
        assert.equal(target.origin, authority.url);
        const response = await fetch(url, options);
        requests.push({ route: target.pathname, status: response.status });
        return response;
      },
    });
    const bot = { id: label + '_private_device_bot', name, model: provider.api.model, harness: 'dsh', toolsEnabled: true };
    for (const key of ['messages', 'files', 'persona', 'memory', 'skills', 'projectFiles']) {
      Object.defineProperty(bot, key, { enumerable: true, get() { throw new Error('shared runner read private Bot field ' + key); } });
    }
    const model = createHumanTeamModel({ getBot: id => id === bot.id ? bot : null, getApi: () => provider.api,
      runNativeTask: () => assert.fail('Room text must use its bound API, never a local native tool') });
    const desktop = createGuestRoomDesktop({ getClient: () => client, getBots: () => [bot], model, assertOpen() {}, pollMs: 75 });
    const registered = { client, provider, desktop, action: desktop.action, botId: bot.id, requests };
    devices.push(registered);
    nextIdentity = identity;
    const start = await client.start({ deviceName: 'Owned ' + label });
    clock += 1001;
    const session = await client.poll({ flowId: start.flow.id });
    assert.equal(session.connected, true);
    registered.session = session;
    return registered;
  }
  async function browserPost(action, body, cookie, expected = 200) {
    const response = await fetch(authority.url + '/v1/rooms/' + action, { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Origin: authority.url, 'Sec-Fetch-Site': 'same-origin', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body) });
    assert.equal(response.status, expected, 'browser room route ' + action);
    return { body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  async function join(owner, roomId, displayName) {
    const published = await owner.action('invite', { roomId, role: 'member', hours: 1, allowAgent: true, ...operation() });
    const link = new URL(published.link);
    assert.equal(link.origin, authority.url);
    assert.equal(link.pathname, '/r/' + roomId);
    assert.equal(link.search, '');
    const proof = new URLSearchParams(link.hash.slice(1));
    assert.equal(proof.get('invite'), published.invite.id);
    assert.match(proof.get('token'), /^[A-Za-z0-9_-]{43}$/);
    const landing = await fetch(link, { redirect: 'error' });
    assert.equal(landing.status, 200);
    assert.match(landing.headers.get('content-type'), /^text\/html/);
    assert.equal((await landing.text()).includes(proof.get('token')), false);
    const { body: { member }, cookie } = await browserPost('redeem', { roomId, inviteId: proof.get('invite'),
      token: proof.get('token'), sessionToken: secret(), displayName, ...operation() });
    assert.equal(member.displayName, displayName);
    return { member, post: async (action, input, expected) => (await browserPost(action, { roomId, ...input }, cookie, expected)).body };
  }
  async function pair(roomId, guest, device) {
    const pairingId = randomUUID(), token = secret();
    await guest.post('bots/pair', { pairingId, token, ...operation() });
    const pairingLink = `${authority.url}/r/${roomId}#pair=${pairingId}&token=${token}`;
    const { binding } = await device.action('bots/redeem', { pairingLink, botId: device.botId, ...operation() });
    return binding;
  }
  function writeEvidence(label, document) {
    if (!process.env.OPENBOT_GUEST_ROOM_DESKTOP_EVIDENCE) return;
    const evidence = path.join(directory, label + '.json');
    fs.writeFileSync(evidence, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 });
    t.diagnostic('Evidence ' + evidence);
  }
  return { register, join, pair, writeEvidence };
}

test('real authority, two authenticated devices and separate model HTTP providers preserve room identity and revocation', async t => {
  const f = await fixture(t);
  const owner = await f.register('owner', '12345', '房主 Bot');
  const remote = await f.register('guest', '67890', '来访 Bot');
  assert.notEqual(owner.session.account.id, remote.session.account.id);
  assert.notEqual(owner.session.device.id, remote.session.device.id);
  const { room, member } = await owner.action('create', { kind: 'chat', title: '双人审阅室', displayName: '林青', ...operation() });
  const roomId = room.id;
  await owner.action('send', { roomId, ...packed('text', 'BEFORE_JOIN_PRIVATE_CANARY') });
  const { room: other } = await owner.action('create', { kind: 'chat', title: '另一个房间', displayName: '林青', ...operation() });
  await owner.action('send', { roomId: other.id, ...packed('text', 'OTHER_ROOM_PRIVATE_CANARY') });
  const guest = await f.join(owner, roomId, '闻远');
  await guest.post('events', { roomId: other.id }, 401);
  await assert.rejects(remote.action('events', { roomId }), { status: 404 });
  const { binding: localBinding } = await owner.action('bots/bind', { roomId, botId: owner.botId, ...operation() });
  const remoteBinding = await f.pair(roomId, guest, remote);
  assert.deepEqual((await guest.post('bots/list', {})).bindings.map(binding => binding.id).sort(),
    [localBinding.id, remoteBinding.id].sort());

  const ownerText = '我来审阅方法部分。', guestText = '我会核对样本说明。';
  const { event: sentOwner } = await owner.action('send', { roomId, ...packed('text', ownerText) });
  const { event: sentGuest } = await guest.post('send', packed('text', guestText));
  assert.equal(sentOwner.actor.id, member.id);
  assert.equal(sentGuest.actor.id, guest.member.id);
  const { event: requestedLocal } = await guest.post('bots/request', { bindingId: localBinding.id, ...packed('prompt', '请房主 Bot 检查。') });
  const visible = () => guest.post('events', {});
  const findBot = name => until(async () => (await visible()).events.find(event => event.actor.type === 'bot' && event.actor.displayName === name), name + ' response', 8000);
  const answerLocal = await findBot('房主 Bot');
  const { event: requestedRemote } = await owner.action('bots/request', { roomId, bindingId: remoteBinding.id, ...packed('prompt', '请来访 Bot 复查。') });
  const answerRemote = await findBot('来访 Bot');
  assert.equal(answerLocal.actor.memberId, member.id);
  assert.equal(answerLocal.replyToSeq, requestedLocal.seq);
  assert.equal(answerLocal.text, 'owner 的合成模型回复');
  assert.equal(answerRemote.actor.memberId, guest.member.id);
  assert.equal(answerRemote.replyToSeq, requestedRemote.seq);
  assert.equal(answerRemote.text, 'guest 的合成模型回复');
  assert.ok(owner.requests.some(entry => entry.route === '/v1/rooms/bots/claim' && entry.status === 200));
  assert.ok(remote.requests.some(entry => entry.route === '/v1/rooms/bots/claim' && entry.status === 200));
  const beforeRevoke = await visible();
  assert.deepEqual(beforeRevoke.events.map(event => [event.actor.type, event.actor.displayName]), [
    ['human', '林青'], ['human', '闻远'], ['human', '闻远'], ['bot', '房主 Bot'], ['human', '林青'], ['bot', '来访 Bot'],
  ]);
  for (const device of [owner, remote]) {
    assert.equal(device.provider.calls.length, 1);
    const [request] = device.provider.calls;
    assert.ok(request.conversation.some(event => event.text === ownerText));
    assert.ok(request.conversation.some(event => event.text === guestText));
    assert.doesNotMatch(JSON.stringify(request), /PRIVATE_CANARY|private_device_bot/);
    assert.deepEqual(device.provider.errors, []);
  }
  assert.doesNotMatch(JSON.stringify(beforeRevoke), /PRIVATE_CANARY|private_device_bot/);

  const release = remote.provider.deferNextReply();
  try {
    await owner.action('bots/request', { roomId, bindingId: remoteBinding.id, ...packed('prompt', '在模型返回前撤销成员。') });
    await until(() => remote.provider.calls.length === 2, 'revoked member Bot is awaiting its provider', 8000);
    await owner.action('revoke/member', { roomId, ...packed('memberId', guest.member.id) });
    await guest.post('events', { cursor: beforeRevoke.cursor }, 404);
    await guest.post('send', packed('text', '撤销后不能发言。'), 404);
  } finally { release(); }
  const remoteCompletions = () => remote.requests.filter(row => row.route === '/v1/rooms/bots/complete');
  await until(() => remoteCompletions().length === 2, 'server rejected the late model response', 8000);
  assert.deepEqual(remoteCompletions().map(row => row.status), [200, 404]);
  assert.deepEqual(await remote.client.guestRoom('bots/device', {}), { bindings: [] });
  const after = await owner.action('events', { roomId });
  assert.equal(after.events.filter(event => event.actor.type === 'bot').length, 2);
  assert.deepEqual(remote.provider.errors, []);
  f.writeEvidence('room-desktop-chat', { checks: ['Account identities differ', 'Browser redeems exact hosted invite',
    'Guest pairs a second device using exact link', 'Two operators and both separately hosted Bot replies',
    'Tools and private/cross-room context omitted', 'Revoked guest cannot read/send; pending reply rejected'],
  actors: beforeRevoke.events.map(event => ({ type: event.actor.type, name: event.actor.displayName })),
  providerCalls: { owner: owner.provider.calls.length, guest: remote.provider.calls.length },
  secondDeviceCompletionStatus: remoteCompletions().map(row => row.status) });
});

test('the real desktop runner submits only a legal private-seat move and relinquishing control fences its old claim', async t => {
  const f = await fixture(t, true);
  const owner = await f.register('owner-game', '12345', '房主的牌桌 Bot');
  const remote = await f.register('guest-game', '67890', '来访的牌桌 Bot', ({ actions }) => actions[0].id);
  const { room, member } = await owner.action('create', { kind: 'game', title: '真人与 Bot 牌桌', displayName: '林青', ...operation() });
  const roomId = room.id;
  const guest = await f.join(owner, roomId, '闻远');
  const third = await f.join(owner, roomId, '姚宁');
  const { game: lobby } = await owner.action('game/create', { roomId, ...operation() });
  const gameId = lobby.id;
  const ownerPost = (action, input) => owner.action(action, { roomId, ...input });
  const participantPosts = new Map([[member.id, ownerPost], [guest.member.id, guest.post], [third.member.id, third.post]]);
  for (const [index, post] of [...participantPosts.values()].entries()) await post('game/seat', { gameId, seatIndex: index, ...operation() });
  await f.pair(roomId, guest, remote);
  await owner.action('game/start', { roomId, gameId, ...operation() });

  const view = async post => (await post('game/view', { gameId })).game;
  const playHuman = async post => {
    const game = await view(post);
    assert.equal(game.mySeat.controller, 'human');
    assert.ok(game.actions.length > 0, 'the current local human sees legal moves');
    return post('game/move', { gameId, turn: game.observation.turn, controllerEpoch: game.mySeat.controllerEpoch,
      actionId: game.actions[0].id, ...operation() });
  };
  async function advanceToGuest() {
    for (let attempts = 0; attempts < 6; attempts++) {
      const { observation } = await view(ownerPost);
      if (observation.currentBotId === guest.member.id) return;
      const current = participantPosts.get(observation.currentBotId);
      assert.ok(current, 'only an assigned room member owns the turn');
      await playHuman(current);
    }
    assert.fail('Could not reach the guest seat');
  }
  const control = async mode => {
    const game = await view(guest.post);
    return (await guest.post('game/control', { gameId, mode, expectedEpoch: game.mySeat.controllerEpoch, ...operation() })).game;
  };
  const replay = () => owner.action('game/replay', { roomId, gameId });
  await advanceToGuest();
  const restoreFirst = remote.provider.deferNextReply();
  try {
    const agent = await control('agent');
    assert.equal(agent.mySeat.controller, 'agent');
    assert.deepEqual(agent.actions, []);
    await until(() => remote.provider.calls.length === 1, 'desktop claims the guest’s game turn', 8000);
    const human = await control('human');
    assert.equal(human.mySeat.controller, 'human');
    assert.equal(human.mySeat.controllerEpoch, agent.mySeat.controllerEpoch + 1);
    assert.ok(human.actions.length > 0);
  } finally { restoreFirst(); }
  const completed = () => remote.requests.filter(row => row.route === '/v1/rooms/game/complete');
  await until(() => completed().length === 1, 'server rejects the relinquished game claim', 8000);
  assert.equal(completed()[0].status, 409);
  assert.ok(!(await replay()).events.some(event => event.controller === 'agent'));
  await playHuman(guest.post);

  await advanceToGuest();
  await control('agent');
  await until(() => completed().length === 2, 'desktop submits a valid move for the linked seat', 8000);
  assert.deepEqual(completed().map(entry => entry.status), [409, 200]);
  for (const { table, actions } of remote.provider.calls) {
    assert.equal(table.currentBotId, guest.member.id);
    assert.deepEqual(table.players.filter(player => Object.hasOwn(player, 'hand')).map(player => player.botId), [guest.member.id]);
    assert.equal(Object.hasOwn(table, 'seed'), false);
    assert.ok(actions.length > 0 && actions.every(action => typeof action.id === 'string'));
  }
  const history = await replay();
  const agentMoves = history.events.filter(event => event.controller === 'agent');
  assert.equal(agentMoves.length, 1);
  assert.equal(agentMoves[0].memberId, guest.member.id);
  assert.ok(history.events.some(event => event.controller === 'human' && event.memberId === guest.member.id));
  assert.doesNotMatch(JSON.stringify(history), /"(hand|hands|seed|actionId|deviceBotId|leaseId)"/);
  assert.deepEqual(remote.provider.errors, []);
  f.writeEvidence('room-desktop-game', { checks: ['Human seats share the room membership', 'Remote model sees only its own seat and legal actions',
    'Taking control back rejects the pending model action', 'Live model move is appended to the public replay'],
  engine: history.rules, modelCalls: remote.provider.calls.length, moveCompletionStatus: completed().map(entry => entry.status),
  controllers: history.events.map(event => event.controller) });
});
