import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { sendPhoneNotification, runPhoneCli } from '../integrations/channels/feishu-phone.mjs';
const require = createRequire(import.meta.url);
const { createToolPolicy, runToolLoop } = require('../src/tools');
const { runDshAgent } = require('../src/dsh-agent');
const appId = 'cli_1234567890abcdef';
const input = { requestId: 'request-0001', recipientOpenId: 'ou_alice', text: '任务已完成，请查看飞书消息。' };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-phone-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const calls = [];
  const client = { im: { message: {
    create: async p => { calls.push(['message', p]); return { code: 0, data: { message_id: 'om_message1' } }; },
    urgentPhone: async p => { calls.push(['phone', p]); return { code: 0, data: { invalid_user_id_list: [] } }; }
  } } };
  const options = { dir, appId, allowedUsers: ['ou_alice', 'ou_bob'], input, client };
  return { dir, calls, client, options, send: extra => sendPhoneNotification({ ...options, ...extra }) };
}

test('message then phone, durable dedup, payload conflicts, quota cooldown and private receipts', async t => {
  const f = fixture(t), result = await f.send();
  assert.equal(result.ok, true); assert.equal(result.status, 'accepted'); assert.equal(result.answered, null);
  assert.deepEqual(f.calls.map(c => c[0]), ['message', 'phone']);
  assert.equal(JSON.parse(f.calls[0][1].data.content).text, input.text);
  assert.equal(f.calls[0][1].params.receive_id_type, 'open_id');
  assert.deepEqual(f.calls[1][1], { path: { message_id: 'om_message1' }, params: { user_id_type: 'open_id' }, data: { user_id_list: ['ou_alice'] } });
  assert.equal((await f.send()).duplicate, true); assert.equal(f.calls.length, 2);
  assert.equal(fs.statSync(path.join(f.dir, 'deliveries.json')).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(f.dir, 'channel.lock')), false);
  await assert.rejects(f.send({ input: { ...input, text: 'changed' } }), { code: 'FEISHU_PHONE_REQUEST_CONFLICT' });
  await assert.rejects(f.send({ input: { ...input, requestId: 'request-0002' } }), { code: 'FEISHU_PHONE_COOLDOWN' });
});

test('explicit API failures and invalid users are not successful phone calls', async t => {
  for (const stage of ['message', 'phone', 'invalid']) {
    const f = fixture(t);
    if (stage === 'message') f.client.im.message.create = async () => ({ code: 230027 });
    if (stage === 'phone') f.client.im.message.urgentPhone = async () => ({ code: 230024 });
    if (stage === 'invalid') f.client.im.message.urgentPhone = async () => ({ code: 0, data: { invalid_user_id_list: ['ou_alice'] } });
    const result = await f.send(); assert.equal(result.ok, false); assert.equal(result.status, 'rejected');
    assert.equal((await f.send()).duplicate, true);
    if (stage === 'message') assert.equal(f.calls.length, 0);
    if (stage === 'phone') assert.equal(result.providerCode, 230024);
  }
});

test('lost responses never resend and do not expose provider secrets', async t => {
  for (const stage of ['create', 'urgentPhone']) {
    const f = fixture(t); let calls = 0;
    f.client.im.message[stage] = async () => { calls++; throw new Error('SECRET Bearer TOPSECRET'); };
    const result = await f.send(); assert.equal(result.status, 'unknown'); assert.equal(result.ok, false);
    assert(!JSON.stringify(result).includes('SECRET'));
    assert.equal((await f.send()).status, 'unknown'); assert.equal(calls, 1);
  }
});

test('SDK HTTP 400 business rejection reports quota code without raw provider text', async t => {
  const f = fixture(t);
  f.client.im.message.urgentPhone = async () => { throw Object.assign(new Error('SECRET'), {
    response: { status: 400, data: { code: 230024, msg: 'SECRET' } }
  }); };
  const result = await f.send();
  assert.equal(result.status, 'rejected'); assert.equal(result.providerCode, 230024);
  assert(!JSON.stringify(result).includes('SECRET'));
});

test('restart after dispatch and after message persist refuses replay', async t => {
  for (const status of ['sending', 'queued']) {
    const f = fixture(t); await f.send();
    const file = path.join(f.dir, 'deliveries.json'), data = JSON.parse(fs.readFileSync(file));
    Object.values(data.receipts)[0].status = status; fs.writeFileSync(file, JSON.stringify(data));
    assert.equal((await f.send()).status, status === 'sending' ? 'unknown' : 'interrupted');
    assert.equal(f.calls.length, 2);
  }
});

test('cancellation between steps records sent message and skips phone', async t => {
  const f = fixture(t);
  const result = await f.send({ guard: () => { if (f.calls.length) throw Error('stopped'); } });
  assert.equal(result.status, 'interrupted'); assert.equal(result.stage, 'phone');
  assert.equal(result.messageId, 'om_message1'); assert.equal(f.calls.length, 1);
});

test('allowlist and argument validation happen before any network or journal write', async t => {
  const f = fixture(t);
  for (const change of [{ recipientOpenId: 'ou_unknown' }, { recipientOpenId: '+86123456' }, { requestId: '../oops' }, { text: '' }, { text: 'x'.repeat(1801) }, { url: 'https://attacker.invalid' }]) {
    await assert.rejects(f.send({ input: { ...input, ...change } }));
  }
  assert.equal(f.calls.length, 0); assert.deepEqual(fs.readdirSync(f.dir), []);
});

test('concurrent process owner cannot duplicate phone request', async t => {
  const f = fixture(t); let release, entered;
  const started = new Promise(r => entered = r);
  f.client.im.message.create = async () => { entered(); await new Promise(r => release = r); return { code: 0, data: { message_id: 'om_1' } }; };
  const pending = f.send(); await started;
  await assert.rejects(f.send(), { code: 'CHANNEL_LOCKED' });
  release(); assert.equal((await pending).status, 'accepted');
});

test('real official SDK generates auth, message and phone HTTP requests', async t => {
  const f = fixture(t), sdk = require('@larksuiteoapi/node-sdk'), calls = [];
  const client = new sdk.Client({ appId, appSecret: 'TEST_PRIVATE_SECRET', domain: sdk.Domain.Feishu,
    logger: { error() {}, warn() {}, info() {}, debug() {}, trace() {} },
    httpInstance: { post: async () => ({ code: 0, tenant_access_token: 'TEST_TOKEN', expire: 7200 }), request: async request => {
      calls.push(request);
      if (request.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 'TEST_TOKEN', expire: 7200 };
      if (request.url.endsWith('/urgent_phone')) return { code: 0, data: { invalid_user_id_list: [] } };
      return { code: 0, data: { message_id: 'om_sdk' } };
    } } });
  assert.equal((await f.send({ client })).status, 'accepted');
  assert(calls.some(c => c.url === 'https://open.feishu.cn/open-apis/im/v1/messages' && c.method === 'POST'));
  assert(calls.some(c => c.url === 'https://open.feishu.cn/open-apis/im/v1/messages/om_sdk/urgent_phone' && c.method === 'PATCH'));
});

test('CLI help and preflight do not send messages or phones or expose credentials', async t => {
  const f = fixture(t); let auth = 0;
  const sdk = { Domain: { Feishu: '' }, defaultHttpInstance: { request() {} }, Client: class {
    auth = { v3: { tenantAccessToken: { internal: async () => { auth++; return { code: 0, tenant_access_token: 'SECRET_TOKEN' }; } } } };
  } };
  assert.match((await runPhoneCli({ args: ['--help'] })).help, /--check/);
  const result = await runPhoneCli({ args: ['--check'], sdk, env: { OPENBOT_FEISHU_APP_ID: appId,
    OPENBOT_FEISHU_APP_SECRET: 'SECRET', OPENBOT_FEISHU_ALLOWED_USERS: 'ou_alice', OPENBOT_FEISHU_PHONE_DIR: f.dir } });
  assert.equal(result.ok, true); assert.equal(result.phonePermissionsVerified, false); assert.equal(auth, 1);
  assert(!JSON.stringify(result).includes('SECRET')); assert.equal(f.calls.length, 0);
});

test('tool hidden without host capability; approval required and denied calls never reach service', async () => {
  const callModel = async () => ({ content: 'done' });
  assert(!createToolPolicy({ callModel }).available.some(t => t.name.startsWith('feishu_phone_')));
  for (const approve of [undefined, async () => ({ ok: false })]) {
    let calls = 0, turns = 0;
    await runToolLoop({ approve, context: { botId: 'support', feishuPhone: { notify: async () => { calls++; } } },
      allowedTools: ['feishu_phone_notify'], callModel: async () => turns++ ? { content: 'done' } : {
        content: '', tool_calls: [{ id: 'call1', type: 'function', function: { name: 'feishu_phone_notify', arguments: JSON.stringify({ connectionId: 'owned', connectionRevision: 'a'.repeat(64), ...input }) } }] } });
    assert.equal(calls, 0);
  }
});

test('legacy and DSH model tool round trip reaches approved phone service', async t => {
  for (const runner of [runToolLoop, runDshAgent]) {
    const f = fixture(t); let turns = 0, approvals = 0;
    const out = await runner({ botId: 'support', dshRuntimeRoot: path.join(f.dir, 'dsh'),
      context: { botId: 'support', feishuPhone: { targets: () => ({ ok: true }), notify: () => f.send() } },
      allowedTools: ['feishu_phone_notify'], approve: async () => { approvals++; return { ok: true }; },
      callModel: async ({ tools }) => {
        assert(tools.some(t => t.function.name === 'feishu_phone_notify'));
        return turns++ ? { content: '飞书已受理，接听状态未知。' } : { content: '', tool_calls: [
          { id: 'call1', type: 'function', function: { name: 'feishu_phone_notify', arguments: JSON.stringify({ connectionId: 'owned', connectionRevision: 'a'.repeat(64), ...input }) } }
        ] };
      } });
    assert.equal(approvals, 1); assert.equal(f.calls.length, 2); assert.match(out.text, /已受理/);
  }
});
