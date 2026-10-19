'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { primaryIdentity } = require('../src/primary-identity');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');

test('primary role requires one explicit, existing Bot; active and list order never supply it', () => {
  const bots = [{ id: 'worker', name: 'WorkerBot' }, { id: 'brain', name: 'HarvisBrain' }];
  const cases = [
    [{ bots, activeId: 'brain' }, 'unconfigured'],
    [{ bots, primaryBotId: '../brain' }, 'invalid'],
    [{ bots, primaryBotId: 'gone' }, 'missing'],
    [{ bots: [...bots, bots[1]], primaryBotId: 'brain' }, 'ambiguous']
  ];
  for (const [state, status] of cases) assert.deepEqual(primaryIdentity(state), {
    primaryBotId: null, primaryBot: null, primaryStatus: status
  });
  assert.deepEqual(primaryIdentity({ bots, activeId: 'worker', primaryBotId: 'brain' }), {
    primaryBotId: 'brain', primaryBot: bots[1], primaryStatus: 'ready'
  });
});

test('authenticated Node, execution and external descriptors agree on primary independently of selected Bot', { timeout: 10000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-primary-'));
  const runtime = new NodeRuntime({ home, startChannels: false });
  runtime.replaceState({ version: 6, activeId: 'worker', primaryBotId: 'brain', shared: { files: [], skills: [] },
    bots: [{ id: 'worker', name: 'WorkerBot' }, { id: 'brain', name: 'HarvisBrain' }].map(bot => ({ ...bot,
      channels: { telegram: { token: 'PRIVATE_CHANNEL_TOKEN' } }, messages: [], files: [], skills: [] })) });
  runtime.enableExecution({ browserWindows: { describe: () => ({ available: false, warning: 'fixture has no browser' }), closeAll() {} } });
  const gateway = runtime.enableIntegrations({ executor: { execute() { assert.fail('identity checks must not run a model'); }, close() {} } });
  const main = gateway.createBinding({ id: 'main', channel: 'mcp', allowedUsers: ['owner'] });
  const fixed = gateway.createBinding({ id: 'fixed', channel: 'mcp', allowedUsers: ['owner'], botId: 'worker' });
  const node = createNodeServer({ runtime, rateLimit: 0 });
  const bound = await node.listen(0, '127.0.0.1');
  async function get(route, token = runtime.token) {
    const response = await fetch('http://127.0.0.1:' + bound.port + route, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
    return { status: response.status, body: await response.json() };
  }
  try {
    for (const [route, token] of [['health'], ['bots'], ['execution/describe'], ['integrations/identity', main.token], ['integrations/identity', fixed.token]]) {
      const response = await get('/api/v1/' + route, token);
      assert.equal(response.status, 200);
      assert.equal(response.body.primaryBotId, 'brain', route);
      assert.equal(response.body.primaryBot.name, 'HarvisBrain');
      assert.equal(response.body.primaryStatus, 'ready');
      assert(!JSON.stringify(response.body).includes('PRIVATE_CHANNEL_TOKEN'));
      if (Array.isArray(response.body.bots)) assert.deepEqual(response.body.bots.filter(bot => bot.isPrimary).map(bot => bot.id), ['brain']);
      if (route === 'integrations/identity') {
        assert.equal(response.body.bot.id, token === main.token ? 'brain' : 'worker');
        assert.equal(response.body.bot.isPrimary, token === main.token);
      }
    }
    for (const route of ['health', 'bots', 'execution/describe']) {
      assert.equal((await get('/api/v1/' + route, null)).status, 401);
      assert.equal((await get('/api/v1/' + route, fixed.token)).status, 401, 'role metadata grants no administrative permission');
    }
    assert.equal((await get('/api/v1/integrations/identity', null)).status, 401);
    runtime.state.primaryBotId = 'worker';
    assert.equal((await get('/api/v1/health')).body.primaryBotId, 'worker');
    assert.equal((await get('/api/v1/integrations/identity', main.token)).body.bot.id, 'worker');
    assert.equal((await get('/api/v1/integrations/identity', fixed.token)).body.bot.isPrimary, true);
    runtime.state.primaryBotId = 'gone';
    const directory = (await get('/api/v1/bots')).body;
    assert.equal(directory.primaryStatus, 'missing');
    assert.equal(directory.primaryBotId, null);
    assert(directory.bots.every(bot => !bot.isPrimary));
    assert.equal((await get('/api/v1/integrations/identity', main.token)).body.bot, null);
    assert.throws(() => gateway.route(gateway.binding('main')), { code: 'BOT_NOT_FOUND' });
    assert.equal((await get('/api/v1/integrations/identity', fixed.token)).body.bot.id, 'worker');
    runtime.state.bots.push({ ...runtime.state.bots[0] });
    assert.equal((await get('/api/v1/integrations/identity', fixed.token)).body.bot, null);
    assert.throws(() => gateway.route(gateway.binding('fixed')), { code: 'BOT_IDENTITY_AMBIGUOUS' });
  } finally {
    await node.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
