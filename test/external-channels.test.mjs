import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DeliveryStore, DeliveryQueue, channelReplyPreview, coded } from '../integrations/channels/delivery-store.mjs';
import { createFeishuChannel, runFeishu, boundedLarkHttp } from '../integrations/channels/feishu.mjs';
import { APP_VERSION, WEIXIN_PROTOCOL_VERSION, createWeixinApi, createWeixinChannel, loginWeixin, loadWeixinCredentials,
  saveWeixinCredentials } from '../integrations/channels/weixin.mjs';

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-channels-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function until(check) {
  const deadline = Date.now() + 3000;
  while (!check()) { if (Date.now() > deadline) throw new Error('fixture state did not converge'); await delay(5); }
}
function gatewayFixture() {
  const calls = [], tasks = new Map();
  return { calls, tasks, clientForSender: userId => ({
    async submit(args) {
      calls.push({ method: 'submit', userId, args });
      assert.deepEqual(Object.keys(args).sort(), ['conversationId', 'requestId', 'text']);
      const id = 'task-' + args.requestId;
      if (!tasks.has(id)) tasks.set(id, { id, status: 'done', text: '真实 fixture 结果' });
      return { ok: true, request: tasks.get(id) };
    },
    async get(id) { calls.push({ method: 'get', userId, id }); return { ok: true, request: tasks.get(id) }; },
    async wait(id) { calls.push({ method: 'wait', userId, id }); return { ok: true, request: tasks.get(id) }; }
  }) };
}
const event = (changes = {}) => ({ sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
  message: { message_type: 'text', message_id: 'om_message', chat_id: 'oc_chat', chat_type: 'p2p', content: JSON.stringify({ text: '执行并汇总' }), ...changes } });
const credentials = { accountId: 'bot@im.bot', ownerId: 'owner@im.wechat', token: 'FIXTURE-WEIXIN-SECRET', baseUrl: 'https://ilinkai.weixin.qq.com' };
const wxMessage = (changes = {}) => ({ message_id: 101, message_type: 1, from_user_id: credentials.ownerId,
  to_user_id: credentials.accountId, context_token: 'FIXTURE-CONTEXT', item_list: [{ type: 1, text_item: { text: '请完成任务' } }], ...changes });
const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

test('Feishu persists inbound before callback ACK, binds trusted sender, defaults Bot selection to Gateway and deduplicates', async t => {
  const dir = temporary(t), f = gatewayFixture(), replies = [];
  const channel = createFeishuChannel({ dir, appId: 'cli_fixture', allowedUsers: ['ou_owner'],
    clientForSender: f.clientForSender, sendReply: async (...args) => replies.push(args) });
  t.after(() => channel.stop());
  const accepted = channel.receive(event());
  assert.equal(accepted.accepted, true);
  assert.equal(f.calls.length, 0, 'no network/model wait in callback');
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'deliveries.json'))).receipts).length, 1);
  assert.equal(channel.receive(event()).duplicate, true);
  await until(() => channel.store.list()[0].status === 'sent');
  assert.equal(f.calls.filter(c => c.method === 'submit').length, 1);
  assert.equal(f.calls[0].userId, 'ou_owner');
  assert.deepEqual(replies, [['om_message', '真实 fixture 结果']]);
  assert.equal(fs.statSync(path.join(dir, 'deliveries.json')).mode & 0o777, 0o600);
});

test('Feishu denies empty allowlists, other humans, bot loops and groups without its own mention', async t => {
  const dir = temporary(t), f = gatewayFixture();
  assert.throws(() => createFeishuChannel({ dir, appId: 'cli_fixture', clientForSender: f.clientForSender, sendReply() {} }), { code: 'FEISHU_ALLOWLIST_REQUIRED' });
  assert.throws(() => createFeishuChannel({ dir, appId: 'cli_fixture', allowedGroups: ['oc_allowed'], botOpenId: 'ou_bot',
    clientForSender: f.clientForSender, sendReply() {} }), { code: 'FEISHU_ALLOWLIST_REQUIRED' });
  const channel = createFeishuChannel({ dir, appId: 'cli_fixture', botOpenId: 'ou_bot', allowedGroups: ['oc_allowed'],
    allowedUsers: ['ou_owner'],
    clientForSender: f.clientForSender, sendReply: async () => {} });
  t.after(() => channel.stop());
  const stranger = event(); stranger.sender.sender_id.open_id = 'ou_stranger';
  assert.equal(channel.receive(stranger).accepted, false);
  const bot = event({ chat_type: 'group', chat_id: 'oc_allowed' }); bot.sender.sender_type = 'bot';
  assert.equal(channel.receive(bot).accepted, false);
  assert.equal(channel.receive(event({ chat_type: 'group', chat_id: 'oc_allowed', mentions: [{ id: { open_id: 'ou_someone_else' } }] })).accepted, false);
  assert.equal(channel.receive(event({ chat_type: 'group', chat_id: 'oc_denied', mentions: [{ id: { open_id: 'ou_bot' } }] })).accepted, false);
  const groupStranger = event({ chat_type: 'group', chat_id: 'oc_allowed', mentions: [{ id: { open_id: 'ou_bot' } }] });
  groupStranger.sender.sender_id.open_id = 'ou_stranger';
  assert.equal(channel.receive(groupStranger).accepted, false);
  assert.equal(channel.receive(event({ chat_type: 'group', chat_id: 'oc_allowed', content: '{not json' })).accepted, false);
  const allowed = channel.receive(event({ chat_type: 'group', chat_id: 'oc_allowed', mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }], content: JSON.stringify({ text: '@_user_1 做任务' }) }));
  assert.equal(allowed.accepted, true);
  await until(() => channel.store.list()[0].status === 'sent');
  assert.equal(f.calls[0].args.text, '做任务');
});

test('Feishu official SDK wiring uses im.message.receive_v1, reply API and explicit shutdown without live network', async t => {
  const dir = temporary(t), calls = [];
  const sdk = {
    Domain: { Feishu: 'feishu' },
    defaultHttpInstance: { request() {} },
    Client: class { constructor(config) { calls.push(['client', config.appId]); this.im = { message: { reply: async args => { calls.push(['reply', args]); return { code: 0 }; } } }; } },
    WSClient: class { async start(args) { calls.push(['start', Object.keys(args.eventDispatcher.handlers)]); } close(args) { calls.push(['close', args]); } },
    EventDispatcher: class { register(handlers) { this.handlers = handlers; return this; } }
  };
  const handle = await runFeishu({ sdk, env: { OPENBOT_NODE_URL: 'http://127.0.0.1:4718', OPENBOT_INTEGRATION_TOKEN: 'FIXTURE',
    OPENBOT_FEISHU_APP_ID: 'cli_fixture', OPENBOT_FEISHU_APP_SECRET: 'APPSECRET', OPENBOT_FEISHU_ALLOWED_USERS: 'ou_owner', OPENBOT_FEISHU_DIR: dir } });
  await handle.close();
  assert.deepEqual(calls, [['client', 'cli_fixture'], ['start', ['im.message.receive_v1']], ['close', { force: true }]]);
});

test('single-writer receipts reject parallel adapters and corrupt journal instead of losing deduplication', t => {
  const dir = temporary(t), store = new DeliveryStore({ dir, namespace: 'fixture' });
  assert.throws(() => new DeliveryStore({ dir, namespace: 'fixture' }), { code: 'CHANNEL_LOCKED' });
  store.close();
  fs.writeFileSync(path.join(dir, 'deliveries.json'), '{corrupt');
  assert.throws(() => new DeliveryStore({ dir, namespace: 'fixture' }), { code: 'CHANNEL_STORE_INVALID' });
  assert.equal(fs.existsSync(path.join(dir, 'channel.lock')), false);
});

test('crash during delivery becomes unknown and cannot resubmit or resend automatically', async t => {
  const dir = temporary(t), f = gatewayFixture();
  let store = new DeliveryStore({ dir, namespace: 'fixture' });
  const { receipt } = store.enqueue({ messageId: 'm1', senderId: 'owner', conversationId: 'c1', text: 'hello', reply: {} });
  store.update(receipt, { status: 'sending', gatewayId: 'existing-task' });
  store.close();
  store = new DeliveryStore({ dir, namespace: 'fixture' });
  let sends = 0;
  const queue = new DeliveryQueue({ store, clientForSender: f.clientForSender, send: async () => sends++ });
  queue.kick(); await queue.running; await queue.stop();
  assert.equal(store.list()[0].status, 'unknown'); assert.equal(sends, 0); assert.equal(f.calls.length, 0);
  store.close();
});

test('restart with durable Gateway ID only queries old work and preserves interrupted state', async t => {
  const dir = temporary(t), f = gatewayFixture();
  let store = new DeliveryStore({ dir, namespace: 'fixture' });
  const { receipt } = store.enqueue({ messageId: 'm1', senderId: 'owner', conversationId: 'c1', text: 'hello', reply: {} });
  store.update(receipt, { status: 'waiting', gatewayId: 'old-task' }); store.close();
  f.tasks.set('old-task', { id: 'old-task', status: 'interrupted', text: '' });
  store = new DeliveryStore({ dir, namespace: 'fixture' });
  const deliveries = [];
  const queue = new DeliveryQueue({ store, clientForSender: f.clientForSender, send: async (rec, text) => deliveries.push(text) });
  queue.kick(); await until(() => store.list()[0].status === 'sent'); await queue.stop();
  assert.equal(f.calls.some(c => c.method === 'submit'), false);
  assert.match(deliveries[0], /已中断/); store.close();
});

test('lost Gateway acknowledgement recovers with the exact same requestId, executing one logical task', async t => {
  const dir = temporary(t), requests = [], tasks = new Map(); let executions = 0;
  const clientForSender = () => ({
    async submit(args) {
      requests.push(args.requestId);
      if (!tasks.has(args.requestId)) {
        executions++; tasks.set(args.requestId, { id: 'ack-task', status: 'done', text: 'done' });
        throw coded('GATEWAY_UNREACHABLE');
      }
      return { request: tasks.get(args.requestId) };
    },
    async get() { return { request: [...tasks.values()][0] }; }
  });
  let store = new DeliveryStore({ dir, namespace: 'fixture' });
  store.enqueue({ messageId: 'm1', senderId: 'owner', conversationId: 'c1', text: 'hello', reply: {} });
  let queue = new DeliveryQueue({ store, clientForSender, send: async () => {} });
  queue.kick(); await until(() => store.list()[0].status === 'submit_unknown'); await queue.stop(); store.close();
  store = new DeliveryStore({ dir, namespace: 'fixture' });
  queue = new DeliveryQueue({ store, clientForSender, send: async () => {} });
  queue.kick(); await until(() => store.list()[0].status === 'sent'); await queue.stop(); store.close();
  assert.equal(executions, 1); assert.equal(requests.length, 2); assert.equal(requests[0], requests[1]);
});

test('transient Gateway 429 before an ID retains stable requestId and recovers instead of rejecting the task', async t => {
  const dir = temporary(t), requests = []; let limited = true, executions = 0;
  const clientForSender = () => ({
    async submit(args) {
      requests.push(args.requestId);
      if (limited) { limited = false; throw coded('HTTP_429'); }
      executions++; return { request: { id: 'rate-task' } };
    },
    async get() { return { request: { id: 'rate-task', status: 'done', text: 'recovered' } }; }
  });
  let store = new DeliveryStore({ dir, namespace: 'fixture' });
  store.enqueue({ messageId: 'm1', senderId: 'owner', conversationId: 'c1', text: 'hello', reply: {} });
  let queue = new DeliveryQueue({ store, clientForSender, send: async () => {} });
  queue.kick(); await until(() => store.list()[0].status === 'submit_unknown'); await queue.stop(); store.close();
  store = new DeliveryStore({ dir, namespace: 'fixture' });
  queue = new DeliveryQueue({ store, clientForSender, send: async () => {} });
  queue.kick(); await until(() => store.list()[0].status === 'sent'); await queue.stop(); store.close();
  assert.equal(executions, 1); assert.equal(requests.length, 2); assert.equal(requests[0], requests[1]);
});

test('transient Gateway 408 with a saved ID recovers by querying existing work and never resubmits', async t => {
  const dir = temporary(t); let timedOut = true, queries = 0, submissions = 0, sends = 0;
  const clientForSender = () => ({
    async submit() { submissions++; throw new Error('must not submit'); },
    async get(id) {
      queries++; assert.equal(id, 'saved-task');
      if (timedOut) { timedOut = false; throw coded('HTTP_408'); }
      return { request: { id, status: 'done', text: 'recovered' } };
    }
  });
  let store = new DeliveryStore({ dir, namespace: 'fixture' });
  const { receipt } = store.enqueue({ messageId: 'm1', senderId: 'owner', conversationId: 'c1', text: 'hello', reply: {} });
  store.update(receipt, { status: 'waiting', gatewayId: 'saved-task' });
  let queue = new DeliveryQueue({ store, clientForSender, send: async () => sends++ });
  queue.kick(); await until(() => store.list()[0].errorCode === 'HTTP_408');
  assert.equal(store.list()[0].status, 'waiting'); await queue.stop(); store.close();
  store = new DeliveryStore({ dir, namespace: 'fixture' });
  queue = new DeliveryQueue({ store, clientForSender, send: async () => sends++ });
  queue.kick(); await until(() => store.list()[0].status === 'sent'); await queue.stop(); store.close();
  assert.equal(submissions, 0); assert.equal(queries, 2); assert.equal(sends, 1);
});

test('different senders with the same platform message ID never collapse into one request', t => {
  const dir = temporary(t), store = new DeliveryStore({ dir, namespace: 'weixin:fixture' });
  const first = store.enqueue({ messageId: '101', senderId: 'owner', conversationId: 'c1', text: 'one', reply: {} });
  const second = store.enqueue({ messageId: '101', senderId: 'peer', conversationId: 'c2', text: 'two', reply: {} });
  assert.notEqual(first.receipt.requestId, second.receipt.requestId);
  assert.equal(store.list().length, 2); store.close();
});

test('provider response loss records unknown without replaying task or message', async t => {
  const dir = temporary(t), f = gatewayFixture(); let sends = 0;
  const store = new DeliveryStore({ dir, namespace: 'fixture' });
  store.enqueue({ messageId: 'm1', senderId: 'owner', conversationId: 'c1', text: 'hello', reply: {} });
  const queue = new DeliveryQueue({ store, clientForSender: f.clientForSender,
    send: async () => { sends++; throw new Error('response lost'); } });
  queue.kick(); await until(() => store.list()[0].status === 'unknown'); queue.kick(); await queue.stop();
  assert.equal(sends, 1); assert.equal(f.calls.filter(c => c.method === 'submit').length, 1); store.close();
});

test('disk failure after provider success never reclassifies receipt as waiting', async t => {
  const dir = temporary(t), f = gatewayFixture(); let sends = 0;
  const store = new DeliveryStore({ dir, namespace: 'fixture' });
  store.enqueue({ messageId: 'm1', senderId: 'owner', conversationId: 'c1', text: 'hello', reply: {} });
  const queue = new DeliveryQueue({ store, clientForSender: f.clientForSender, send: async () => {
    sends++; store.persist = () => { throw coded('DISK_FULL'); };
  } });
  queue.kick(); await until(() => sends === 1); await queue.stop();
  assert.equal(store.list()[0].status, 'sending');
  assert.equal(Object.values(JSON.parse(fs.readFileSync(store.file)).receipts)[0].status, 'sending');
  store.close();
});

test('hung outgoing send has a bounded wait and remains unknown without an automatic retry', async t => {
  const dir = temporary(t), f = gatewayFixture(); let sends = 0;
  const store = new DeliveryStore({ dir, namespace: 'fixture' });
  store.enqueue({ messageId: 'm1', senderId: 'owner', conversationId: 'c1', text: 'hello', reply: {} });
  const queue = new DeliveryQueue({ store, clientForSender: f.clientForSender, sendTimeoutMs: 15,
    send: async () => { sends++; await new Promise(() => {}); } });
  queue.kick(); await until(() => store.list()[0].status === 'unknown'); await queue.stop();
  assert.equal(sends, 1); assert.equal(store.list()[0].errorCode, 'DELIVERY_UNCERTAIN'); store.close();
});

test('channel previews bound Unicode text with a full-result pointer and Lark requests have finite scoped timeouts', async () => {
  const long = '😀'.repeat(20000), preview = channelReplyPreview(long), calls = [];
  assert(Array.from(preview).length <= 1800); assert.match(preview, /完整结果请在 Bot Studio 查看/);
  assert.equal(channelReplyPreview('短结果'), '短结果');
  const source = Object.fromEntries(['request', 'get', 'post', 'delete', 'head', 'options', 'put', 'patch']
    .map(method => [method, async (...args) => calls.push([method, ...args])]));
  const http = boundedLarkHttp(source);
  await http.request({ url: 'https://open.feishu.cn/fixture', timeout: 0 });
  await http.get('fixture', { timeout: 0 }); await http.post('fixture', { value: 1 }, { timeout: 0 });
  assert.equal(calls[0][1].timeout, 15000); assert.equal(calls[1][2].timeout, 15000); assert.equal(calls[2][3].timeout, 15000);
});

test('Weixin HTTP uses compatible protocol version, separate App identity, cursor and reply context', async () => {
  const calls = [];
  const api = createWeixinApi({ token: credentials.token, fetchImpl: async (url, options) => { calls.push({ url, ...options }); return jsonResponse({ ret: 0, msgs: [], get_updates_buf: 'next' }); } });
  await api.getQr(); await api.getQrStatus('qr/fixture'); await api.getUpdates('old');
  await api.sendText({ to: 'owner', contextToken: 'ctx-fixture', clientId: 'stable-id', text: 'hello' });
  assert.equal(calls[0].headers.Authorization, undefined); assert.deepEqual(JSON.parse(calls[0].body), { local_token_list: [] });
  assert.equal(calls[1].headers.AuthorizationType, undefined); assert.equal(calls[1].headers['X-WECHAT-UIN'], undefined);
  assert.match(calls[1].url, /qrcode=qr%2Ffixture$/);
  assert.equal(calls[2].headers.Authorization, 'Bearer ' + credentials.token);
  assert.equal(calls[2].headers.AuthorizationType, 'ilink_bot_token');
  assert.match(Buffer.from(calls[2].headers['X-WECHAT-UIN'], 'base64').toString(), /^\d+$/);
  assert.equal(calls[2].headers['iLink-App-Id'], 'bot');
  assert.equal(calls[2].headers['iLink-App-ClientVersion'], '132106');
  assert.equal(JSON.parse(calls[2].body).base_info.channel_version, WEIXIN_PROTOCOL_VERSION);
  assert.equal(JSON.parse(calls[2].body).base_info.bot_agent, 'OpenBot/' + APP_VERSION);
  assert.equal(JSON.parse(calls[2].body).get_updates_buf, 'old');
  assert.equal(JSON.parse(calls[3].body).msg.context_token, 'ctx-fixture');
  assert.equal(JSON.parse(calls[3].body).msg.client_id, 'stable-id');
  assert(calls.every(c => c.redirect === 'error'));
});

test('Weixin rejects HTTP/business errors and credential-bearing redirects with safe error text', async () => {
  assert.throws(() => createWeixinApi({ baseUrl: 'https://evil.example' }), { code: 'WEIXIN_UNTRUSTED_HOST' });
  for (const [response, code] of [[jsonResponse({ errmsg: 'SECRET' }, 403), 'WEIXIN_HTTP_403'],
    [jsonResponse({ ret: 9, errmsg: 'SECRET' }), 'WEIXIN_API_REJECTED'],
    [jsonResponse({ errcode: -14, errmsg: 'SECRET' }), 'WEIXIN_SESSION_EXPIRED']]) {
    const api = createWeixinApi({ token: credentials.token, fetchImpl: async () => response });
    await assert.rejects(api.getUpdates(''), error => error.code === code && !error.message.includes('SECRET'));
  }
});

test('Weixin confirmed QR stores credentials privately, and never silently replaces account identity', async t => {
  const dir = temporary(t), qr = [], response = { status: 'confirmed', bot_token: credentials.token,
    ilink_bot_id: credentials.accountId, ilink_user_id: credentials.ownerId, baseurl: credentials.baseUrl };
  const api = { getQr: async () => ({ qrcode: 'fixture', qrcode_img_content: 'https://weixin.qq.com/fixture-qr' }), getQrStatus: async () => response };
  const result = await loginWeixin({ dir, api, onQr: value => qr.push(value) });
  assert.deepEqual(result, { accountId: credentials.accountId, ownerId: credentials.ownerId, connected: true });
  assert.deepEqual(loadWeixinCredentials(dir), credentials);
  assert.equal(fs.statSync(path.join(dir, 'credentials.json')).mode & 0o777, 0o600);
  assert.equal(qr.length, 1);
  assert.throws(() => saveWeixinCredentials(dir, { ...response, ilink_bot_id: 'other-account' }), { code: 'WEIXIN_ACCOUNT_DIR_IN_USE' });
  assert.throws(() => saveWeixinCredentials(dir, { ...response, baseurl: 'https://outside.example' }), { code: 'WEIXIN_UNTRUSTED_HOST' });
});

test('Weixin QR status uses a long-poll deadline while honoring a shorter caller deadline', async t => {
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', milliseconds => { timeouts.push(milliseconds); return new AbortController().signal; });
  const api = createWeixinApi({ fetchImpl: async () => jsonResponse({ status: 'wait' }) });
  await api.getQrStatus('same-qr');
  await api.getQrStatus('same-qr', { timeoutMs: 700 });
  assert.deepEqual(timeouts, [60000, 700]);
});

test('Weixin login retries only status on the same displayed QR after transient failures', async t => {
  const dir = temporary(t), displayed = [], queries = [];
  let creations = 0;
  const response = { status: 'confirmed', bot_token: credentials.token, ilink_bot_id: credentials.accountId,
    ilink_user_id: credentials.ownerId, baseurl: credentials.baseUrl };
  const api = {
    getQr: async () => { creations++; return { qrcode: 'owned-stable-qr', qrcode_img_content: 'https://weixin.qq.com/owned' }; },
    getQrStatus: async (qr, options) => {
      queries.push({ qr, timeoutMs: options.timeoutMs });
      if (queries.length === 1) throw coded('WEIXIN_NETWORK_UNCERTAIN');
      if (queries.length === 2) throw coded('WEIXIN_HTTP_503');
      return response;
    }
  };
  const out = await loginWeixin({ dir, api, onQr: value => displayed.push(value), timeoutMs: 3000, pollMs: 1 });
  assert.equal(out.connected, true);
  assert.equal(creations, 1); assert.equal(displayed.length, 1); assert.equal(queries.length, 3);
  assert(queries.every(query => query.qr === 'owned-stable-qr' && query.timeoutMs > 0 && query.timeoutMs <= 3000));
  assert(queries[2].timeoutMs < queries[0].timeoutMs, 'retry requests share the original overall deadline');
  assert.deepEqual(loadWeixinCredentials(dir), credentials);
});

test('Weixin login timeout and caller cancellation do not create replacement QR codes', async t => {
  for (const cancel of [false, true]) {
    const dir = temporary(t), controller = new AbortController(); let creations = 0, queries = 0;
    const api = {
      getQr: async () => { creations++; return { qrcode: 'owned-one-qr', qrcode_img_content: 'https://weixin.qq.com/owned' }; },
      getQrStatus: async () => { queries++; if (cancel) controller.abort(); throw coded('WEIXIN_NETWORK_UNCERTAIN'); }
    };
    await assert.rejects(loginWeixin({ dir, api, signal: controller.signal, timeoutMs: 30, pollMs: 1 }),
      { code: cancel ? 'ABORTED' : 'WEIXIN_QR_TIMEOUT' });
    assert.equal(creations, 1); assert.equal(queries, 1);
    assert.equal(fs.existsSync(path.join(dir, 'credentials.json')), false);
  }
});

test('Weixin login stops after five consecutive transient failures and does not retry permanent errors', async t => {
  for (const code of ['WEIXIN_HTTP_429', 'WEIXIN_HTTP_403']) {
    const dir = temporary(t); let creations = 0, queries = 0;
    const api = {
      getQr: async () => { creations++; return { qrcode: 'owned-one-qr', qrcode_img_content: 'https://weixin.qq.com/owned' }; },
      getQrStatus: async () => { queries++; throw coded(code); }
    };
    await assert.rejects(loginWeixin({ dir, api, timeoutMs: 5000, pollMs: 1 }), { code });
    assert.equal(creations, 1); assert.equal(queries, code === 'WEIXIN_HTTP_403' ? 1 : 5);
    assert.equal(fs.existsSync(path.join(dir, 'credentials.json')), false);
  }
});

test('Weixin QR verification/redirect/expiry/already-bound statuses stop explicitly and do not fabricate credentials', async t => {
  const dir = temporary(t);
  for (const [status, code] of [['need_verifycode', 'WEIXIN_VERIFICATION_REQUIRED'], ['scaned_but_redirect', 'WEIXIN_QR_REDIRECT_UNSUPPORTED'],
    ['expired', 'WEIXIN_QR_EXPIRED'], ['binded_redirect', 'WEIXIN_ALREADY_BOUND_NO_NEW_CREDENTIAL']]) {
    const api = { getQr: async () => ({ qrcode: 'fixture', qrcode_img_content: 'https://weixin.qq.com/fixture' }), getQrStatus: async () => ({ status }) };
    await assert.rejects(loginWeixin({ dir, api }), { code });
    assert.equal(fs.existsSync(path.join(dir, 'credentials.json')), false);
  }
});

test('Weixin text owner DM gets one task and one contextual reply; bots, groups, missing context and unknown senders are ignored', async t => {
  const dir = temporary(t), f = gatewayFixture(), replies = [], cursors = [];
  const api = { getUpdates: async cursor => { cursors.push(cursor); return { msgs: [wxMessage(), wxMessage({ message_id: 102, from_user_id: 'stranger' }),
    wxMessage({ message_id: 103, group_id: 'group' }), wxMessage({ message_id: 104, message_type: 2 }), wxMessage({ message_id: 105, context_token: '' })], get_updates_buf: 'next' }; },
    sendText: async data => replies.push(data) };
  const channel = createWeixinChannel({ dir, credentials, api, clientForSender: f.clientForSender });
  t.after(() => channel.stop());
  await channel.pollOnce(); await until(() => channel.store.list()[0].status === 'sent');
  await channel.pollOnce();
  assert.equal(channel.store.list().length, 1); assert.equal(f.calls.filter(c => c.method === 'submit').length, 1);
  assert.equal(f.calls[0].userId, credentials.ownerId); assert.deepEqual(cursors, ['', 'next']);
  assert.equal(replies.length, 1); assert.equal(replies[0].contextToken, 'FIXTURE-CONTEXT');
  assert.equal(replies[0].to, credentials.ownerId); assert.match(replies[0].clientId, /^openbot-/);
});

test('Weixin preserves raw uint64 message IDs before durable deduplication without merging adjacent IDs', async t => {
  const dir = temporary(t), f = gatewayFixture(), replies = [], ids = ['18446744073709551614', '18446744073709551615'];
  const msgs = ids.map(id => JSON.stringify(wxMessage({ message_id: 'OWNED_RAW_UINT64' })).replace('"OWNED_RAW_UINT64"', id));
  const raw = '{"ret":0,"msgs":[' + msgs.join(',') + '],"get_updates_buf":"next"}';
  assert.equal(JSON.parse(raw).msgs[0].message_id, JSON.parse(raw).msgs[1].message_id, 'ordinary Number parsing would collapse these distinct wire IDs');
  const api = createWeixinApi({ token: credentials.token, fetchImpl: async () => new Response(raw, { status: 200 }) });
  const channel = createWeixinChannel({ dir, credentials, api: { getUpdates: api.getUpdates, sendText: async reply => replies.push(reply) },
    clientForSender: f.clientForSender });
  t.after(() => channel.stop());
  await channel.pollOnce(); await until(() => channel.store.list().filter(rec => rec.status === 'sent').length === 2);
  assert.deepEqual(channel.store.list().map(rec => rec.messageId), ids);
  await channel.pollOnce();
  assert.equal(channel.store.list().length, 2); assert.equal(f.calls.filter(call => call.method === 'submit').length, 2);
  assert.equal(replies.length, 2); assert.notEqual(replies[0].clientId, replies[1].clientId);
});

test('Weixin unsafe numeric message IDs require an exact unsigned uint64 source token', async t => {
  for (const id of ['18446744073709551616', '-9007199254740992', '1e30', '9007199254740992.5']) {
    const api = createWeixinApi({ token: credentials.token, fetchImpl: async () => new Response('{"msgs":[{"message_id":' + id + '}]}', { status: 200 }) });
    await assert.rejects(api.getUpdates(''), { code: 'WEIXIN_RESPONSE_INVALID' });
  }
  const channel = createWeixinChannel({ dir: temporary(t), credentials, api: {}, clientForSender: gatewayFixture().clientForSender });
  t.after(() => channel.stop());
  assert.throws(() => channel.receive(wxMessage({ message_id: Number('18446744073709551615') })), { code: 'WEIXIN_MESSAGE_ID_INVALID' },
    'receive must not recover an already-rounded Number by stringifying it');
  assert.equal(channel.store.list().length, 0);
});

test('Weixin does not advance cursor when durable receipt creation fails', async t => {
  const dir = temporary(t), f = gatewayFixture();
  const api = { getUpdates: async () => ({ msgs: [wxMessage()], get_updates_buf: 'next' }), sendText: async () => {} };
  const channel = createWeixinChannel({ dir, credentials, api, clientForSender: f.clientForSender });
  t.after(() => channel.stop());
  channel.store.enqueue = () => { throw coded('DISK_FULL'); };
  await assert.rejects(channel.pollOnce(), { code: 'DISK_FULL' });
  assert.equal(channel.store.data.cursor, ''); assert.equal(f.calls.length, 0);
});

test('Weixin -14 persistently pauses account and never replays an execution on restart', async t => {
  const dir = temporary(t), f = gatewayFixture(); let polls = 0;
  const api = { getUpdates: async () => { polls++; throw coded('WEIXIN_SESSION_EXPIRED'); }, sendText: async () => {} };
  let channel = createWeixinChannel({ dir, credentials, api, clientForSender: f.clientForSender });
  await assert.rejects(channel.pollOnce(), { code: 'WEIXIN_SESSION_EXPIRED' }); await channel.stop();
  channel = createWeixinChannel({ dir, credentials, api, clientForSender: f.clientForSender });
  await assert.rejects(channel.pollOnce(), { code: 'WEIXIN_SESSION_EXPIRED' }); await channel.stop();
  assert.equal(polls, 1); assert.equal(f.calls.length, 0);
});
