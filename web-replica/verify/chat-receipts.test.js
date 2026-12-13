'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createWebServer } = require('../server');
const { mediaId } = require('../server/routes/bot-services');

async function profile(t, bot, testEchoLlm = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'web-chat-receipts-'));
  const dataDir = path.join(root, 'profile');
  const options = { host:'127.0.0.1', port:0, dataDir, stateDir:path.join(root, 'state'),
    desktopDataDir:path.join(root, 'other'), isolated:true, runtimeRoot:root, testEchoLlm };
  await fs.mkdir(dataDir, { mode:0o700 });
  await fs.writeFile(path.join(dataDir, 'bots.json'), JSON.stringify({ version:1, bots:[bot], activeId:bot.id }));
  const instances = [];
  t.after(async () => {
    for (const app of instances) if (app.server.listening) await app.close();
    await fs.rm(root, { recursive:true, force:true });
  });
  async function start() {
    const app = await createWebServer(options);
    instances.push(app);
    const { baseUrl } = await app.listen();
    const events = [];
    const send = app.sseHub.publish.bind(app.sseHub);
    app.sseHub.publish = message => { events.push(message); return send(message); };
    async function chat(body) {
      const response = await fetch(baseUrl + '/api/v1/bots/' + bot.id + '/chat', {
        method:'POST', signal:AbortSignal.timeout(4000),
        headers:{ Authorization:'Bearer ' + app.security.secret, 'Content-Type':'application/json' },
        body:JSON.stringify({ text:'Synthetic local receipt test', ...body })
      });
      return { status:response.status, body:await response.json() };
    }
    async function finished() {
      for (let n=0;n<300;n++) {
        if (!app.releaseDrainStatus().backgroundWrites) return;
        await delay(10);
      }
      assert.fail('Chat receipt still pending');
    }
    const messages = () => app.facade.readBotsDocWithHash().state.bots[0]?.messages || [];
    return { app, events, chat, finished, messages, start };
  }
  return start();
}

test('missing account bindings never select the default connection or accept client-supplied test mode', async t => {
  const h = await profile(t, { id:'bot-missing', name:'Missing', providerId:'missing-profile' });
  const attempts = [];
  h.app.facade.getConfig = () => ({ effective(id) {
    attempts.push(id);
    throw Object.assign(new Error('Profile unavailable'), { code:'PROFILE_NOT_FOUND', status:409 });
  } });
  const response = await h.chat({ testEcho:true });
  assert.equal(response.status,409);
  assert.equal(response.body.code,'PROFILE_NOT_FOUND');
  assert.deepEqual(attempts,['missing-profile']);
  assert.equal(h.messages().length,0);
  assert.equal(h.events.length,0);
});

test('a disabled media Bot never dispatches to the default model', async t => {
  const previous = process.env.BOTSTUDIO_WEB_BOT_SERVICES;
  process.env.BOTSTUDIO_WEB_BOT_SERVICES = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.BOTSTUDIO_WEB_BOT_SERVICES;
    else process.env.BOTSTUDIO_WEB_BOT_SERVICES = previous;
  });
  const h = await profile(t, { id:mediaId, name:'Media' });
  h.app.facade.getConfig = () => assert.fail('The disabled service cannot select a model');
  const response = await h.chat({ testEcho:true });
  assert.equal(response.status,409);
  assert.equal(response.body.code,'BOT_SERVICE_DISABLED');
  assert.equal(h.messages().length,0);
});

test('a failed final write never emits success and the persisted request survives restart without replay', async t => {
  const h = await profile(t, { id:'bot-test', name:'Synthetic' }, true);
  const write = h.app.facade.mutateBotsState.bind(h.app.facade);
  let count = 0;
  h.app.facade.mutateBotsState = (...args) => {
    if (++count === 2) throw Object.assign(new Error('Storage unavailable'), { code:'WRITE_FAILED' });
    return write(...args);
  };
  const request = { requestId:'idempotent-1' };
  const receipt = await h.chat(request);
  assert.equal(receipt.status,202);
  await h.finished();
  assert.equal(count,2);
  assert.equal(h.events.some(x => x.topic === 'chat.done' || x.payload?.status === 'done'),false);
  assert(h.events.some(x => x.topic === 'chat.error' && x.payload.code === 'WRITE_FAILED'));
  assert.deepEqual(h.messages().map(m => m.role),['user']);
  await h.app.close();
  const next = await h.start();
  const repeated = await next.chat(request);
  assert.equal(repeated.status,409);
  assert.equal(repeated.body.code,'CHAT_ALREADY_ACCEPTED');
  assert.deepEqual(next.messages().map(m => m.role),['user']);
  assert.equal(next.events.length,0);
});

test('a replaced conversation cannot receive the prior bot reply', async t => {
  const h = await profile(t, { id:'bot-replaced', name:'Original' }, true);
  assert.equal((await h.chat({requestId:'original'})).status,202);
  await h.app.facade.mutateBotsState(draft => {
    draft.bots = [{id:'bot-replaced',name:'Replacement',messages:[]}];
    return draft;
  });
  await h.finished();
  assert.equal(h.messages().length,0);
  assert(h.events.some(x => x.topic === 'chat.error' && x.payload.code === 'CHAT_CONTEXT_CHANGED'));
  assert(!h.events.some(x => x.topic === 'chat.done'));
});
