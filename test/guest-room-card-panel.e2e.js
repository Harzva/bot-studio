'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { chromium } = require('playwright-core');
const { createPlatformAccountServer } = require('../src/platform-account-server');
const { createGuestRoomDesktop } = require('../src/guest-room-desktop');
const { createHumanTeamModel } = require('../src/human-team-model');
const { until } = require('./org-chart-fixtures');

const evidence = process.env.OPENBOT_GUEST_CARD_WEB_EVIDENCE;
const chrome = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const token = () => randomBytes(32).toString('base64url');

function fixtureAccount(directory, name) {
  const db = new DatabaseSync(path.join(directory, 'platform-account.sqlite'));
  const id = randomUUID(), deviceId = randomUUID(), key = token(), now = Date.now();
  try {
    db.prepare('INSERT INTO accounts (id, display_name, login) VALUES (?, ?, ?)').run(id, name, 'fixture-' + id);
    db.prepare('INSERT INTO devices (id, owner, name, created_at) VALUES (?, ?, ?, ?)').run(deviceId, id, 'Synthetic device', now);
    db.prepare('INSERT INTO sessions (digest, device_id, expires_at) VALUES (?, ?, ?)')
      .run(createHash('sha256').update(key).digest('hex'), deviceId, now + 3600000);
  } finally {
    db.close();
  }
  return key;
}

test('mobile guest card panel seats both guests, takes back AI, plays, observes, reconnects and opens replay', async t => {
  assert.ok(evidence && path.isAbsolute(evidence) && fs.realpathSync(evidence) === evidence);
  assert.deepEqual(fs.readdirSync(evidence), []);
  const directory = path.join(evidence, 'authority');
  const authority = await createPlatformAccountServer({ directory, guestRooms:true, guestRoomGames:true });
  t.after(() => authority.close());
  const ownerKey = fixtureAccount(directory, '梁夏');
  const visitorKey = fixtureAccount(directory, '林青');
  const origin = authority.url;
  const endpoint = origin + '/v1/rooms/';
  async function account(key, action, payload, expected = 200) {
    const response = await fetch(endpoint + action, { method:'POST',
      headers:{ 'Content-Type':'application/json', Authorization:'Bearer ' + key }, body:JSON.stringify(payload) });
    const result = await response.json();
    assert.equal(response.status, expected, action + ' ' + (result.error || ''));
    return result;
  }
  const owner = (action, payload, expected) => account(ownerKey, action, payload, expected);
  const visitor = (action, payload, expected) => account(visitorKey, action, payload, expected);
  const { room, member: ownerMember } = await owner('create', { kind:'game', title:'星期六牌桌', displayName:'梁夏', operationId:randomUUID() });
  const roomId = room.id;
  const browser = await chromium.launch({ executablePath:chrome });
  t.after(() => browser.close());
  const pageErrors = [];

  async function guest(name, { role = 'member', colorScheme = 'light' } = {}) {
    const context = await browser.newContext({ colorScheme, viewport:{ width:390, height:844 }, deviceScaleFactor:1, isMobile:true, hasTouch:true });
    const inviteId = randomUUID(), proof = token();
    await owner('invite', { roomId, inviteId, token:proof, role, allowAgent:role === 'member', hours:1, operationId:randomUUID() });
    const page = await context.newPage();
    page.setDefaultTimeout(14000);
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(origin + '/r/' + roomId + '#invite=' + inviteId + '&token=' + proof);
    await page.locator('#join-name').fill(name);
    await page.getByRole('button', { name:'加入房间' }).click();
    await page.getByRole('heading', { name:'星期六牌桌' }).waitFor();
    const call = async (action, input = {}) => {
      const response = await context.request.post(endpoint + action, {
        data:{ roomId, ...input }, headers:{ Origin:origin, 'Sec-Fetch-Site':'same-origin' },
      });
      const result = await response.json();
      assert.equal(response.status(), 200, action + ' ' + (result.error || ''));
      return result;
    };
    const result = await call('details');
    return { page, call, member:result.member };
  }

  const first = await guest('林青');
  const second = await guest('庄晔');
  const watcher = await guest('周南', { role:'spectator', colorScheme:'dark' });

  async function showCard(guestPage) {
    const panel = guestPage.locator('.room-card-panel');
    if (!(await panel.isVisible())) await guestPage.getByRole('button', { name:'牌桌', exact:true }).click();
    await panel.getByRole('heading', { name:'斗地主' }).waitFor();
    return panel;
  }

  const gameId = (await owner('game/create', { roomId, operationId:randomUUID() })).game.id;
  await owner('game/seat', { roomId, gameId, seatIndex:0, operationId:randomUUID() });

  const firstPanel = await showCard(first.page);
  const secondPanel = await showCard(second.page);
  const watcherPanel = await showCard(watcher.page);
  await firstPanel.getByRole('button', { name:'加入第 2 个座位' }).click();
  await firstPanel.getByText('林青（你）', { exact:true }).waitFor();
  await secondPanel.getByRole('button', { name:'加入第 3 个座位' }).click();
  await secondPanel.getByText('庄晔（你）', { exact:true }).waitFor();
  assert.equal(await watcherPanel.getByRole('button', { name:/入座|加入第/ }).count(), 0);
  await owner('game/start', { roomId, gameId, operationId:randomUUID() });

  const pairingId = randomUUID(), proof = token();
  await first.call('bots/pair', { pairingId, token:proof, operationId:randomUUID() });
  await visitor('bots/redeem', { roomId, pairingId, token:proof, deviceBotId:'guest-card-bot',
    displayName:'林青的牌友 Bot', operationId:randomUUID() });
  await firstPanel.getByRole('button', { name:'AI 托管', exact:true }).click();
  await firstPanel.getByRole('button', { name:'接回控制', exact:true }).waitFor();
  const firstHand = firstPanel.getByRole('list', { name:'你的手牌' });
  assert.equal(await firstHand.getByRole('listitem').count(), 17);
  await first.page.screenshot({ path:path.join(evidence, 'player-390.png') });

  const ownerBoard = (await owner('game/view', { roomId, gameId })).game;
  await owner('game/move', { roomId, gameId, actionId:ownerBoard.actions[0].id, turn:ownerBoard.observation.turn,
    controllerEpoch:ownerBoard.mySeat.controllerEpoch, operationId:randomUUID() });
  const claim = (await visitor('game/claim', { roomId, operationId:randomUUID() })).job;
  assert.equal(claim.game.id, gameId);
  assert.equal(claim.deviceBotId, 'guest-card-bot');
  assert.deepEqual(claim.game.observation.players.filter(player => player.hand).map(player => player.botId), [first.member.id]);
  await firstPanel.getByRole('button', { name:'接回控制', exact:true }).click();
  await firstPanel.getByRole('button', { name:'AI 托管', exact:true }).waitFor();
  assert.equal((await visitor('game/complete', { roomId, gameId, actionId:claim.game.actions[0].id,
    controllerEpoch:claim.controllerEpoch, turn:claim.turn, leaseId:claim.leaseId, operationId:randomUUID() }, 409)).error, 'game_state_changed');
  await firstPanel.getByRole('button', { name:'不叫', exact:true }).click();
  await secondPanel.getByRole('button', { name:'不叫', exact:true }).click();

  assert.equal(await watcherPanel.getByRole('list', { name:'你的手牌' }).count(), 0);
  assert.equal(await watcherPanel.getByRole('button', { name:/出牌|AI 托管|接回控制/ }).count(), 0);
  const publicState = (await watcher.call('game/view', { gameId })).game;
  assert(publicState.observation.players.every(player => !Object.hasOwn(player, 'hand')));
  assert.deepEqual(publicState.actions, []);
  await watcher.page.screenshot({ path:path.join(evidence, 'spectator-390-dark.png') });

  await first.page.reload();
  const returning = await showCard(first.page);
  await returning.getByRole('list', { name:'你的手牌' }).waitFor();
  assert.equal(await returning.getByRole('button', { name:'AI 托管', exact:true }).count(), 1);

  const modelRequests = [];
  const replies = [];
  const modelServer = http.createServer((req, res) => {
    req.setEncoding('utf8');
    let raw = '';
    req.on('data', value => { raw += value; });
    req.on('end', () => {
      try {
        assert.equal(req.headers.authorization, 'Bearer owned-card-model-fixture');
        const body = JSON.parse(raw);
        const input = JSON.parse(body.messages.at(-1).content);
        assert.deepEqual(input.table.players.filter(player => player.hand).map(player => player.botId), [first.member.id]);
        assert.ok(!body.tools?.length);
        const action = input.actions.find(row => row.type === 'pass') || input.actions[0];
        modelRequests.push(action.id);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices:[{ message:{ content:action.id }, finish_reason:'stop' }] }));
      } catch (error) { res.writeHead(400); res.end(); }
    });
  });
  await new Promise((resolve, reject) => modelServer.listen(0, '127.0.0.1', resolve).once('error', reject));
  const modelUrl = 'http://127.0.0.1:' + modelServer.address().port + '/v1';
  t.after(() => new Promise(resolve => { modelServer.close(resolve); modelServer.closeAllConnections(); }));
  const accountClient = { url:origin, async guestRoom(action, payload) {
    if (action === 'capability') return { available:true, signedIn:true, games:true };
    const result = await visitor(action, payload);
    if (action === 'game/complete') replies.push(result.event);
    return result;
  } };
  const bot = { id:'guest-card-bot', name:'林青的牌友 Bot', harness:'dsh' };
  const runner = createGuestRoomDesktop({ getClient:() => accountClient, getBots:() => [bot], assertOpen() {}, pollMs:45,
    model:createHumanTeamModel({ getBot:() => bot, getApi:() => ({ apiKey:'owned-card-model-fixture', baseUrl:modelUrl, model:'guest-card-model' }) }) });
  t.after(() => runner.close());
  assert.equal((await runner.action('resume')).active, 1);
  await returning.getByRole('button', { name:'AI 托管', exact:true }).click();
  await returning.getByRole('button', { name:'接回控制', exact:true }).waitFor();

  const ownerCall = (action, body) => owner(action, { roomId, ...body });
  const players = new Map([[ownerMember.id,ownerCall],[first.member.id,first.call],[second.member.id,second.call]]);
  for (let i = 0; i < 170; i++) {
    const { game } = await ownerCall('game/view', { gameId });
    if (game.status === 'finished') break;
    if (game.observation.currentBotId === first.member.id) {
      await until(async () => (await ownerCall('game/view', { gameId })).game.observation.turn > game.observation.turn,
        'paired desktop model completes the guest seat turn', 10000);
      continue;
    }
    const who = players.get(game.observation.currentBotId);
    const own = (await who('game/view', { gameId })).game;
    const action = own.actions.find(row => row.type === 'pass') || own.actions[0];
    await who('game/move', { gameId, actionId:action.id, turn:own.observation.turn,
      controllerEpoch:own.mySeat.controllerEpoch, operationId:randomUUID() });
  }

  await watcherPanel.getByText(/获胜/).waitFor();
  await watcherPanel.getByText('查看回放', { exact:true }).click();
  await watcherPanel.locator('.card-replay-list li').first().waitFor();
  const replay = await watcher.call('game/replay', { gameId });
  assert.equal(await watcherPanel.locator('.card-replay-list li').count(), replay.events.length);
  assert(replay.events.length > 3);
  assert.ok(modelRequests.length > 0 && replies.length > 0, 'The guest-owned model completed legal moves in the same finished round');
  assert(replay.result.winnerBotIds.length);
  assert(!JSON.stringify(replay).match(/"(?:hand|seed|leaseId|actionId)"/));
  assert.equal(await watcher.page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await watcher.page.screenshot({ path:path.join(evidence, 'replay-390-dark.png') });

  await owner('revoke/member', { roomId, memberId:first.member.id, operationId:randomUUID() });
  await first.page.getByText('房间权限已结束。请向房主索取新的邀请。').waitFor();
  assert.equal(await returning.isVisible(), false);
  assert.equal(await returning.getByRole('list', { name:'你的手牌' }).count(), 0);
  assert.deepEqual(pageErrors, []);

  fs.writeFileSync(path.join(evidence, 'acceptance.json'), JSON.stringify({ ok:true,
    environment:'loopback platform authority, actual Chromium with three isolated mobile-width guest contexts, and the real desktop runner using a separate model HTTP fixture',
    checks:['guest seats, spectator permission', 'AI takeover uses guest bound device', 'human take-back rejects late bot response',
      'human bid through browser', 'reload restores guest seat', 'same finished round includes accepted moves from the paired desktop model', 'spectator reads complete replay without hand or lease',
      'member revocation clears table'], hostModelRequests:modelRequests.length, acceptedModelMoves:replies.length }, null, 2), { mode:0o600 });
});
