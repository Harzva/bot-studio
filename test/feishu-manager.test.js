'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { Config } = require('../src/config');
const { FeishuManager } = require('../src/feishu-manager');
const secret = 'NEVER_EXPOSE_FEISHU_SECRET';
async function until(fn) { for (let i = 0; i < 150; i++) { const v = fn(); if (v) return v; await delay(20); } assert.fail('fixture timed out'); }
function event(id, user = 'ou_alice', chat = 'chat1', extra = {}) {
  return { sender: { sender_type: 'user', sender_id: { open_id: user } }, message: {
    message_id: id, chat_id: chat, chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hello ' + id }), ...extra } };
}
async function fixture(t, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-feishu-manager-'));
  const f = { home, calls: [], replies: [], phones: [], notifications: [], sockets: [], slow: [], managers: [] };
  const model = http.createServer(async (req, res) => {
    const parts = []; for await (const p of req) parts.push(p);
    const body = JSON.parse(Buffer.concat(parts)); f.calls.push(body);
    if (body.messages.at(-1).content.includes('SLOW')) { f.slow.push(res); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'fixture reply' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  f.config = new Config(home);
  f.config.upsertProfile({ id: 'fixture', baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', apiKey: 'owned-key', model: 'fixture-model' });
  f.state = { version: 6, primaryBotId: 'support', shared: { files: [{ name: 'PRIVATE_SHARED' }], skills: [] }, bots: [
    { id: 'support', name: 'Support', model: 'fixture-model', harness: 'legacy', providerId: 'fixture', persona: 'VISIBLE_PERSONA', toolsEnabled: true,
      messages: [{ role: 'user', text: 'PRIVATE_HISTORY' }], memory: { profile: 'PRIVATE_MEMORY' }, files: [{ name: 'PRIVATE_FILE' }], skills: [{ name: 'PRIVATE_SKILL' }] },
    { id: 'other', name: 'PRIVATE_OTHER_BOT', providerId: 'fixture', harness: 'legacy', persona: 'OTHER_PERSONA' }
  ] };
  f.sdk = {
    Domain: { Feishu: 'official-domain' }, defaultHttpInstance: { request() { throw Error('unexpected real HTTP'); } },
    Client: class {
      constructor(options) { this.options = options;
        this.auth = { v3: { tenantAccessToken: { internal: async () => ({ code: 0, tenant_access_token: 'PRIVATE_TOKEN' }) } } };
        this.im = { message: {
          create: async params => { f.notifications.push(params); await f.afterNotification?.(); return { code: 0, data: { message_id: 'om_notification' } }; },
          urgentPhone: async params => { f.phones.push(params); return { code: 0, data: { invalid_user_id_list: [] } }; },
          reply: async params => { assert.equal(options.httpInstance !== undefined, true); f.replies.push(params); return { code: 0 }; } } };
      }
    },
    WSClient: class {
      constructor(options) { this.options = options; this.state = 'connecting'; this.closed = 0; f.sockets.push(this); }
      async start({ eventDispatcher }) { this.dispatcher = eventDispatcher; if (!f.holdReady) { this.state = 'connected'; this.options.onReady(); } }
      close() { this.closed++; this.state = 'idle'; }
      getConnectionStatus() { return { state: this.state }; }
    },
    EventDispatcher: class { register(handlers) { this.handlers = handlers; return this; } }
  };
  f.newManager = opts => { const manager = new FeishuManager({ home, config: f.config, getState: () => f.state, loadSdk: () => f.sdk, ...overrides, ...opts }); f.managers.push(manager); return manager; };
  f.manager = f.newManager();
  f.save = async (extra = {}) => {
    const result = await f.manager.save({ name: 'Support Feishu', appId: 'cli_1234567890abcdef', appSecret: secret,
      botId: 'support', allowedUsers: ['ou_alice', 'ou_bob'], allowedGroups: [], ...extra });
    return result.status.connections.at(-1).id;
  };
  f.receive = e => f.sockets.at(-1).dispatcher.handlers['im.message.receive_v1'](e);
  t.after(async () => {
    for (const res of f.slow) res.destroy(); model.closeAllConnections();
    await Promise.allSettled(f.managers.map(m => m.close()));
    await new Promise(resolve => model.close(resolve)); fs.rmSync(home, { recursive: true, force: true });
  });
  return f;
}

test('phone manager scopes application and recipients, requires connected state, and persists dedup across restart', async t => {
  const f = await fixture(t), id = await f.save();
  const targets = f.manager.phoneTargets('support');
  assert.equal(f.manager.phoneTargets('other').connections.length, 0);
  assert(!JSON.stringify(targets).includes(secret));
  const args = { connectionId: id, connectionRevision: targets.connections[0].connectionRevision,
    requestId: 'phone-request-001', recipientOpenId: 'ou_alice', text: 'fixture reminder' };
  await assert.rejects(f.manager.phoneNotify(args, { botId: 'support' }), { code: 'HTTP_403' });
  await f.manager.connect({ id });
  await assert.rejects(f.manager.phoneNotify(args, { botId: 'other' }), { code: 'FEISHU_PHONE_BOT_DENIED' });
  await assert.rejects(f.manager.phoneNotify({ ...args, connectionRevision: 'changed' }, { botId: 'support' }), { code: 'FEISHU_PHONE_CONNECTION_CHANGED' });
  await assert.rejects(f.manager.phoneNotify({ ...args, recipientOpenId: 'ou_unknown' }, { botId: 'support' }), { code: 'FEISHU_PHONE_RECIPIENT_DENIED' });
  const result = await f.manager.phoneNotify(args, { botId: 'support' });
  assert.equal(result.status, 'accepted'); assert.equal(f.phones.length, 1);
  assert.equal(f.notifications.length, 1); assert.equal(f.calls.length, 0);
  await f.manager.close(); f.manager = f.newManager(); await f.manager.connect({ id });
  assert.equal((await f.manager.phoneNotify(args, { botId: 'support' })).duplicate, true);
  assert.equal(f.phones.length, 1); assert.equal(f.notifications.length, 1);
});

test('manual pilot reads only one configured Feishu conversation and fences automatic or stale replies', async t => {
  const f = await fixture(t);
  const chatId = 'oc_owned', otherChat = 'oc_other';
  const id = await f.save({ allowedGroups: [chatId], botOpenId:'ou_app' });
  const manager = f.newManager({ manualPilotConnectionId:id });
  const selection = {connectionId:id,botId:'support',chatId,operatorIds:['ou_alice'],customerIds:['ou_bob']};
  await assert.rejects(manager.connect({id}), {code:'FEISHU_PILOT_MANUAL_ONLY'});
  assert.equal(f.sockets.length,0);
  assert.throws(()=>manager.manualPilotBinding({...selection,chatId:otherChat}), {code:'FEISHU_PILOT_SCOPE'});
  assert.throws(()=>manager.manualPilotBinding({...selection,customerIds:['ou_alice']}), {code:'FEISHU_PILOT_SCOPE'});
  assert.throws(()=>manager.manualPilotBinding({...selection,customerIds:['ou_unlisted']}), {code:'FEISHU_PILOT_SCOPE'});
  const binding = manager.manualPilotBinding(selection);
  const configuration = {spaceId:'personal',botId:'support',connectionId:id+':'+binding.version,chatId,mode:'live'};
  const transport = manager.pilotTransport({getBinding:()=>binding});
  const row = (id, who, chat=chatId, fields={}) => ({
    message_id:id,chat_id:chat,msg_type:'text',create_time:'1794567000000',
    sender:{id:who,id_type:'open_id',sender_type:'user'},body:{content:JSON.stringify({text:'message '+id})},...fields
  });
  const rows = [row('om_c','ou_bob'),row('om_h','ou_alice'),row('om_other','ou_bob',otherChat),
    row('om_stranger','ou_unlisted'),row('om_thread','ou_bob',chatId,{thread_id:'thread_elsewhere'})];
  const posts = [], pages = [];
  let repeatToken = false, hitLimit = false;
  f.sdk.Client = class {
    constructor() {
      this.im = {message:{
        list:async ({params})=>{
          pages.push(params);
          assert.equal(params.container_id,chatId);
          assert.match(params.start_time,/^\d+$/);
          if (hitLimit) return {code:0,data:{items:[],has_more:true,page_token:'next_'+pages.length}};
          return !params.page_token ? {code:0,data:{items:rows.slice(0,1),has_more:true,page_token:'next_1'}} :
            {code:0,data:{items:rows.slice(1),has_more:repeatToken,page_token:'next_1'}};
        },
        get:async ({path})=>({code:0,data:{items:rows.filter(item=>item.message_id===path.message_id)}}),
        reply:async args=>{posts.push(args);return {code:0,data:{chat_id:chatId,message_id:'om_sent'}};}
      }};
    }
  };
  assert.deepEqual((await transport.list({configuration})).map(r=>[r.id,r.actor]),[['om_c','customer'],['om_h','human']]);
  assert.deepEqual(pages.map(p=>p.page_token),[undefined,'next_1']);
  const customerOnly = manager.manualPilotBinding({...selection,operatorIds:[]});
  const customerOnlyTransport = manager.pilotTransport({getBinding:()=>customerOnly});
  assert.deepEqual((await customerOnlyTransport.list({configuration})).map(r=>[r.id,r.actor]),[['om_c','customer']]);
  assert.throws(()=>manager.manualPilotBinding({...selection,operatorIds:[],customerIds:[]}), {code:'FEISHU_ALLOWLIST_REQUIRED'});
  repeatToken = true;
  await assert.rejects(transport.list({configuration}),{code:'FEISHU_PILOT_HISTORY_CURSOR'});
  hitLimit = true;
  const beforeLimit = pages.length;
  await assert.rejects(transport.list({configuration}),{code:'FEISHU_PILOT_HISTORY_LIMIT'});
  assert.equal(pages.length - beforeLimit,20);
  const send = {configuration,anchorId:'om_c',anchorText:'message om_c',text:'explicit',operationId:'unique'};
  await assert.rejects(transport.send({...send,anchorId:'om_h'}),{code:'FEISHU_PILOT_ANCHOR_STALE'});
  await assert.rejects(transport.send({...send,anchorText:'before edit'}),{code:'FEISHU_PILOT_ANCHOR_STALE'});
  await assert.rejects(transport.send({...send,beforeSend:()=>{throw Object.assign(Error('stale'),{code:'DRAFT_STALE'});}}),{code:'DRAFT_STALE'});
  assert.equal(posts.length,0);
  assert.deepEqual(await transport.send(send),{id:'om_sent'});
  assert.deepEqual(posts,[{path:{message_id:'om_c'},data:{msg_type:'text',content:'{"text":"explicit"}',uuid:'unique'}}]);
});

test('disconnect while notification is in flight fences phone stage', async t => {
  const f = await fixture(t), id = await f.save(); await f.manager.connect({ id });
  const connectionRevision = f.manager.phoneTargets('support').connections[0].connectionRevision;
  let stopping;
  f.afterNotification = () => { stopping = f.manager.disconnect({ id }); };
  const result = await f.manager.phoneNotify({ connectionId: id, connectionRevision,
    requestId: 'phone-request-stop', recipientOpenId: 'ou_alice', text: 'fixture reminder' }, { botId: 'support' });
  await stopping;
  assert.equal(result.status, 'interrupted'); assert.equal(result.messageId, 'om_notification');
  assert.equal(f.notifications.length, 1); assert.equal(f.phones.length, 0);
});

test('private settings, explicit allowlist, no autostart, probe leaks no credentials', async t => {
  const f = await fixture(t);
  await assert.rejects(f.save({ allowedUsers: [] }), { code: 'FEISHU_ALLOWLIST_REQUIRED' });
  const id = await f.save();
  assert.equal(fs.statSync(f.manager.home).mode & 0o777, 0o700);
  assert.equal(fs.statSync(f.manager.file).mode & 0o777, 0o600);
  assert.equal(f.manager.status().connections[0].state, 'disconnected');
  const probed = await f.manager.probe({ id }); assert.equal(probed.health, true); assert.equal(f.sockets.length, 0);
  assert.ok(!JSON.stringify(probed).includes(secret)); assert.ok(!JSON.stringify(probed).includes('PRIVATE_TOKEN'));
  await f.manager.save({ ...f.manager.status().connections[0], appSecret: '' }).catch(e => assert.equal(e.code, 'INVALID_ARGUMENT'));
  const config = { id, name: 'Renamed', appId: 'cli_1234567890abcdef', appSecret: '', botId: 'support', allowedUsers: ['ou_alice'] };
  await f.manager.save(config); assert.equal(JSON.parse(fs.readFileSync(f.manager.file)).connections[0].appSecret, secret);
  await assert.rejects(f.save(), { code: 'FEISHU_APP_EXISTS' });
  await f.manager.close(); const restarted = f.newManager();
  assert.equal(restarted.status().connections[0].state, 'disconnected'); assert.equal(f.sockets.length, 0);
});

test('SDK receive → real isolated gateway/executor/model → SDK reply, dedup and sessions', async t => {
  const f = await fixture(t), id = await f.save(); await f.manager.connect({ id });
  assert.equal(f.manager.status().connections[0].state, 'connected'); assert.equal(f.manager.isBusy(), true);
  await f.receive(event('first')); await until(() => f.replies.length === 1);
  await f.receive(event('first')); await delay(80); assert.equal(f.replies.length, 1); assert.equal(f.calls.length, 1);
  assert.equal(JSON.parse(f.replies[0].data.content).text, 'fixture reply');
  const prompt = JSON.stringify(f.calls[0]); assert.ok(prompt.includes('VISIBLE_PERSONA'));
  for (const privateValue of ['PRIVATE_HISTORY', 'PRIVATE_MEMORY', 'PRIVATE_SHARED', 'PRIVATE_FILE', 'PRIVATE_SKILL', 'PRIVATE_OTHER_BOT', 'OTHER_PERSONA']) assert.ok(!prompt.includes(privateValue), privateValue);
  assert.deepEqual(f.calls[0].tools || [], []);
  await f.receive(event('second', 'ou_bob')); await until(() => f.replies.length === 2);
  await f.receive(event('third', 'ou_alice', 'chat2')); await until(() => f.replies.length === 3);
  const gateway = f.manager.host.gateway;
  assert.equal(new Set(gateway.data.jobs.map(j => j.sessionKey)).size, 3);
  await f.manager.disconnect({ id }); assert.equal(f.manager.isBusy(), false);
  await f.manager.connect({ id }); await f.receive(event('first')); await delay(80); assert.equal(f.replies.length, 3);
});

test('unauthorized users, groups without explicit permission or mention are rejected', async t => {
  const f = await fixture(t), id = await f.save({ allowedGroups: ['group1'], botOpenId: 'ou_bot' });
  await f.manager.connect({ id });
  assert.equal((await f.receive(event('bad-user', 'ou_unknown'))).reason, 'sender_not_allowed');
  assert.equal((await f.receive(event('bad-group', 'ou_alice', 'group2', { chat_type: 'group' }))).reason, 'group_not_allowed');
  assert.equal((await f.receive(event('no-mention', 'ou_alice', 'group1', { chat_type: 'group' }))).reason, 'no_mention');
  await f.receive(event('group-ok', 'ou_alice', 'group1', { chat_type: 'group', mentions: [{ key: '@bot', id: { open_id: 'ou_bot' } }] }));
  await until(() => f.replies.length === 1); assert.equal(f.calls.length, 1);
});

test('connecting state waits for real SDK readiness and errors remain sanitized', async t => {
  const f = await fixture(t), id = await f.save(); f.holdReady = true;
  await f.manager.connect({ id }); assert.equal(f.manager.status().connections[0].state, 'connecting');
  f.sockets[0].options.onError(new Error(secret));
  await until(() => !f.manager.entry(id).run);
  const status = f.manager.status(); assert.equal(status.connections[0].state, 'failed'); assert.ok(!JSON.stringify(status).includes(secret));
  await f.manager.connect({ id });
  f.sockets[0].options.onError(new Error('late old callback'));
  assert.equal(f.manager.status().connections[0].state, 'connecting');
  f.sockets[1].options.onReady(); assert.equal(f.manager.status().connections[0].state, 'connected');
});

test('disconnect cancels in-flight execution and never replies or resumes after restart', async t => {
  const f = await fixture(t), id = await f.save(); await f.manager.connect({ id });
  await f.receive(event('SLOW')); await until(() => f.slow.length);
  await f.manager.disconnect({ id }); assert.equal(f.replies.length, 0);
  assert.equal(f.manager.status().connections[0].counts.interrupted, 1);
  await f.manager.connect({ id }); await f.receive(event('SLOW')); await delay(100);
  assert.equal(f.calls.length, 1); assert.equal(f.replies.length, 0);
  await f.manager.close(); const restarted = f.newManager(); await restarted.connect({ id }); await delay(60);
  assert.equal(f.calls.length, 1); assert.equal(f.replies.length, 0);
});

test('stop tombstone cancels queued/deferred connect and bot availability changes stop ingress', async t => {
  const f = await fixture(t), id = await f.save();
  const connecting = f.manager.connect({ id }); const disconnecting = f.manager.disconnect({ id });
  await assert.rejects(connecting); await disconnecting; assert.equal(f.sockets.length, 0);
  await f.manager.connect({ id }); f.state.bots[0].executionLocation = 'node'; f.manager.sync();
  await until(() => !f.manager.entry(id).run); assert.equal(f.manager.status().connections[0].state, 'failed');
  await assert.rejects(f.manager.connect({ id }), { code: 'REMOTE_BOT_UNSUPPORTED' });
  assert.equal(f.calls.length, 0);
});

test('uncertain outbound send is unknown and never retried after reconnect', async t => {
  const f = await fixture(t), id = await f.save(); await f.manager.connect({ id });
  const run = f.manager.entry(id).run;
  // The request wrapper propagates connection cancellation even for SDK HTTP calls.
  let observed;
  const http = f.manager.http({ request: cfg => { observed = cfg; return Promise.resolve(); } }, run.controller.signal);
  await http.post('https://open.feishu.cn/fixture', { x: 1 }); assert.equal(observed.timeout, 15000);
  assert.equal(observed.signal, run.controller.signal);
  // Hold a send then fence the connection: delivery outcome is conservatively unknown.
  const original = run.channel.store.update.bind(run.channel.store);
  run.channel.store.update = (r, patch) => { original(r, patch); if (patch.status === 'sending') f.manager.fence(id); };
  await f.receive(event('uncertain')); await until(() => f.manager.status().connections[0].counts.unknown === 1);
  assert.equal(f.replies.length, 0); await f.manager.disconnect({ id }); await f.manager.connect({ id });
  await f.receive(event('uncertain')); await delay(80); assert.equal(f.replies.length, 0); assert.equal(f.calls.length, 1);
});

test('invalid mutations cannot fence or misreport a healthy connection', async t => {
  const f = await fixture(t), id = await f.save(); await f.manager.connect({ id });
  const socket = f.sockets[0];
  await assert.rejects(f.manager.save({ id, name: 'bad', unexpected: true }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.manager.disconnect({ id, unexpected: true }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.manager.remove({ id, unexpected: true }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.save({ id, botId: 'absent' }), { code: 'BOT_NOT_FOUND' });
  assert.equal(socket.closed, 0); assert.equal(f.manager.status().connections[0].state, 'connected');
  await f.receive(event('valid-after-invalid')); await until(() => f.replies.length);
});

test('owner result view returns bounded full output across disconnect/restart and rejects cross-connection lookup', async t => {
  const f = await fixture(t), id = await f.save(); await f.manager.connect({ id });
  await f.receive(event('view')); await until(() => f.replies.length);
  const requestId = f.manager.status().connections[0].recent[0].requestId;
  const job = f.manager.host.gateway.data.jobs[0];
  // Stand-in for a model output that exceeds the platform preview limit.
  job.text = 'LONG_RESULT'.repeat(300); f.manager.host.gateway.persist();
  let viewed = await f.manager.view({ id, requestId });
  assert.equal(viewed.request.text, job.text); assert.ok(viewed.request.input.includes('hello view'));
  assert.ok(!JSON.stringify(viewed).includes(secret));
  await f.manager.disconnect({ id }); viewed = await f.manager.view({ id, requestId }); assert.equal(viewed.request.text, job.text);
  const other = await f.save({ appId: 'cli_2234567890abcdef' });
  await assert.rejects(f.manager.view({ id: other, requestId }), { code: 'FEISHU_RESULT_NOT_FOUND' });
  await assert.rejects(f.manager.view({ id, requestId: job.id }), { code: 'FEISHU_RESULT_NOT_FOUND' });
  await f.manager.close(); const restarted = f.newManager();
  assert.equal(restarted.status().connections[0].recent[0].requestId, requestId);
  viewed = await restarted.view({ id, requestId }); assert.equal(viewed.request.text, job.text);
  assert.equal(restarted.status().connections[0].state, 'disconnected');
  restarted.host.gateway.data.jobs = []; restarted.host.gateway.persist();
  await assert.rejects(restarted.view({ id, requestId }), { code: 'FEISHU_RESULT_NOT_FOUND' });
});

test('remote socket loss transitions to failed and queued module-load connect is fenced', async t => {
  const f = await fixture(t), id = await f.save(); await f.manager.connect({ id });
  f.sockets[0].state = 'idle'; await until(() => f.manager.status().connections[0].state === 'failed');
  await until(() => !f.manager.entry(id).run);
  let resolveSdk; f.manager.loadSdk = () => new Promise(resolve => { resolveSdk = resolve; });
  const pending = f.manager.connect({ id }); await until(() => resolveSdk);
  const stop = f.manager.disconnect({ id }); resolveSdk(f.sdk);
  await assert.rejects(pending, { code: 'FEISHU_CONNECTION_FAILED' }); await stop;
  assert.equal(f.sockets.length, 1); assert.equal(f.manager.isBusy(), false);
});

test('private state fails closed and SDK errors never reach owner status or errors', async t => {
  const f = await fixture(t), id = await f.save();
  f.sdk.Client = class { constructor() { throw new Error(secret); } };
  await assert.rejects(f.manager.probe({ id }), e => e.code === 'FEISHU_CREDENTIALS_FAILED' && !e.message.includes(secret));
  await assert.rejects(f.manager.connect({ id }), e => e.code === 'FEISHU_CONNECTION_FAILED' && !e.message.includes(secret));
  assert.ok(!JSON.stringify(f.manager.status()).includes(secret));
  await f.manager.close(); fs.chmodSync(f.manager.file, 0o644);
  const broken = f.newManager(); assert.equal(broken.status().ok, false);
  await assert.rejects(broken.connect({ id }), { code: 'STATE_UNAVAILABLE' }); assert.equal(f.sockets.length, 0);
});


test('two named connections isolate identical message/sender/chat identifiers and connect is single-flight', async t => {
  const f = await fixture(t), first = await f.save(), second = await f.save({ name: 'Second', appId: 'cli_2234567890abcdef' });
  await Promise.all([f.manager.connect({ id: first }), f.manager.connect({ id: first })]);
  assert.equal(f.sockets.length, 1);
  await f.manager.connect({ id: second }); assert.equal(f.sockets.length, 2);
  await f.sockets[0].dispatcher.handlers['im.message.receive_v1'](event('same'));
  await f.sockets[1].dispatcher.handlers['im.message.receive_v1'](event('same'));
  await until(() => f.replies.length === 2);
  const jobs = f.manager.host.gateway.data.jobs;
  assert.equal(new Set(jobs.map(j => j.bindingId)).size, 2); assert.equal(new Set(jobs.map(j => j.sessionKey)).size, 2);
  const firstRequest = f.manager.status().connections.find(c => c.id === first).recent[0].requestId;
  await assert.rejects(f.manager.view({ id: second, requestId: firstRequest }), { code: 'FEISHU_RESULT_NOT_FOUND' });
  await f.manager.disconnect({ id: first }); assert.equal(f.manager.status().connections.find(c => c.id === second).state, 'connected');
});

test('installed official SDK uses only official credential/reply endpoints with bounded requests', async t => {
  const f = await fixture(t), id = await f.save(), requests = [];
  const official = require('@larksuiteoapi/node-sdk');
  f.manager.loadSdk = () => ({ ...official, WSClient: f.sdk.WSClient, EventDispatcher: f.sdk.EventDispatcher,
    defaultHttpInstance: { request: async cfg => {
      requests.push(cfg); assert.equal(cfg.timeout, 15000); assert.ok(cfg.signal);
      assert.ok(cfg.url.startsWith('https://open.feishu.cn/open-apis/'));
      if (cfg.url.endsWith('/auth/v3/tenant_access_token/internal')) return { code: 0, tenant_access_token: 'owned-sdk-token', expire: 7200 };
      if (/\/im\/v1\/messages\/official\/reply$/.test(cfg.url)) return { code: 0, data: {} };
      assert.fail('unexpected SDK endpoint: ' + cfg.url);
    } }
  });
  assert.equal((await f.manager.probe({ id })).health, true);
  assert.ok(requests.length >= 1); assert.ok(requests.every(r => r.url.endsWith('/auth/v3/tenant_access_token/internal'))); assert.equal(f.replies.length, 0);
  await f.manager.connect({ id }); await f.receive(event('official'));
  await until(() => f.manager.status().connections[0].counts.sent === 1);
  assert.ok(requests.some(r => r.url.endsWith('/im/v1/messages/official/reply')));
  await f.manager.disconnect({ id }); assert.ok(requests.filter(r => !r.signal.aborted).length <= 1);
});


test('stop/configuration/close during an old channel drain cannot activate a new run', async t => {
  for (const action of ['disconnect', 'save', 'remove', 'close']) await t.test(action, async subtest => {
    const f = await fixture(subtest), id = await f.save(); await f.manager.connect({ id });
    const old = f.manager.entry(id).run, originalStop = old.channel.stop.bind(old.channel);
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const draining = new Promise(resolve => { entered = resolve; });
    old.channel.stop = async options => { entered(); await gate; return originalStop(options); };
    f.manager.fence(id);
    let moduleLoads = 0;
    const originalModules = f.manager.modules.bind(f.manager);
    f.manager.modules = () => { moduleLoads++; return originalModules(); };
    const connecting = f.manager.connect({ id });
    const rejected = assert.rejects(connecting, { code: action === 'close' ? 'FEISHU_CLOSED' : 'HTTP_403' });
    await draining;
    let mutation;
    if (action === 'save') mutation = f.save({ id, name: 'Updated while draining' });
    else if (action === 'close') mutation = f.manager.close();
    else mutation = f.manager[action]({ id });
    release(); await rejected; await mutation;
    assert.equal(moduleLoads, 0, 'SDK/module setup must not start after the stop fence');
    assert.equal(f.sockets.length, 1, 'only the original socket was constructed');
    assert.equal(f.manager.entries.get(id)?.run || null, null);
    assert.equal(f.manager.isBusy(), false);
    if (action !== 'remove') assert.equal(f.manager.status().connections[0].state, 'disconnected');
  });
});

test('Feishu publication rejects executor drift while retaining its separate gateway authority', async t => {
  const { executorBindingFromBot } = require('../src/executor-catalog');
  const f = await fixture(t, { bindingForBot: executorBindingFromBot });
  const bot = f.state.bots[0];
  bot.executorBinding = { schema: 1, executorId: 'legacy', model: bot.model, transport: null, revision: 2, generation: 1 };
  const id = await f.save();
  assert.equal(f.manager.host.availability(bot), '');
  bot.harness = 'pi';
  assert.equal(f.manager.host.availability(bot), 'EXECUTOR_BINDING_CHANGED');
  await assert.rejects(f.manager.connect({ id }), { code: 'EXECUTOR_BINDING_CHANGED' });
  assert.equal(f.calls.length, 0); assert.equal(f.sockets.length, 0);
  bot.harness = 'legacy'; bot.executorState = { status: 'unknown', runId: 'personal-private-run' };
  assert.equal(f.manager.host.availability(bot), '', 'private chat outcome must not become the external gateway authority');
});

test('Agent-started connection outlives the settings turn while pending startup is canceled before opening a socket', async t => {
  const { createSettingsCommitContext } = require('../src/agent-settings-commit-context');
  const context = createSettingsCommitContext();
  const f = await fixture(t, { beforeMutation: context.assertCurrent }), id = await f.save();
  const controller = new AbortController(), ctx = { signal: controller.signal, assertAuthorized() {} };
  await context.run(ctx, () => f.manager.connect({ id }));
  controller.abort();
  await f.receive(event('after-settings-turn'));
  await until(() => f.replies.length === 1);
  assert.equal(f.manager.status().connections[0].state, 'connected');
  await f.manager.disconnect({ id });
  const next = new AbortController(); let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const modules = f.manager.modules.bind(f.manager);
  f.manager.modules = async () => { started(); await gate; return modules(); };
  const pending = context.run({ signal: next.signal, assertAuthorized() {} }, () => f.manager.connect({ id }));
  const rejected = assert.rejects(pending, { code: 'FEISHU_CONNECTION_FAILED' });
  await entered; next.abort(); release(); await rejected;
  assert.equal(f.sockets.length, 1, 'canceled startup must not open a second socket');
  assert.equal(f.manager.entry(id).run, null);
});
