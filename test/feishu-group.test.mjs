import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sendGroupNotification } from '../integrations/channels/feishu-group.mjs';
import { DeliveryStore } from '../integrations/channels/delivery-store.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-feishu-group-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const client = { im: { message: { create: async p => { calls.push(p); return { code: 0, data: { message_id: 'om_sent' } }; } } } };
  const options = { dir, appId: 'cli_1234567890abcdef', allowedGroups: ['oc_group', 'oc_other'], client,
    input: { requestId: 'github:delivery/001', chatId: 'oc_group', text: 'PR updated' } };
  return { dir, calls, client, options, send: extra => sendGroupNotification({ ...options, ...extra }) };
}

test('message-only group delivery is private, stable, and deduplicated after reopening', async t => {
  const f = fixture(t), result = await f.send();
  assert.equal(result.status, 'accepted'); assert.equal(result.messageId, 'om_sent'); assert.equal(result.ok, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].params.receive_id_type, 'chat_id');
  assert.equal(f.calls[0].data.receive_id, 'oc_group');
  assert.equal(JSON.parse(f.calls[0].data.content).text, 'PR updated');
  assert.match(f.calls[0].data.uuid, /^[a-f0-9]{32}$/);
  assert.equal((await f.send()).duplicate, true); assert.equal(f.calls.length, 1);
  assert.equal(fs.statSync(path.join(f.dir, 'deliveries.json')).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(f.dir, 'channel.lock')), false);
  for (const input of [{ ...f.options.input, text: 'changed' }, { ...f.options.input, chatId: 'oc_other' }]) {
    await assert.rejects(f.send({ input }), { code: 'FEISHU_GROUP_REQUEST_CONFLICT' });
  }
});

test('explicit SDK and HTTP business rejection is durable and never resent', async t => {
  for (const thrown of [false, true]) {
    const f = fixture(t);
    f.client.im.message.create = async () => {
      f.calls.push(true);
      if (thrown) throw { response: { status: 400, data: { code: 230002 } } };
      return { code: 230002 };
    };
    const result = await f.send();
    assert.equal(result.status, 'rejected'); assert.equal(result.providerCode, 230002);
    assert.equal((await f.send()).duplicate, true); assert.equal(f.calls.length, 1);
  }
});

test('timeout, malformed response, and post-send guard fence remain unknown without retries', async t => {
  for (const kind of ['timeout', 'malformed', 'guard']) {
    const f = fixture(t); let sent = false;
    f.client.im.message.create = async p => {
      f.calls.push(p); sent = true;
      if (kind === 'timeout') throw Error('private provider details');
      return kind === 'malformed' ? { code: 0 } : { code: 0, data: { message_id: 'om_sent' } };
    };
    const guard = () => { if (sent && kind === 'guard') throw Error('revoked'); };
    const result = await f.send({ guard }); assert.equal(result.status, 'unknown'); assert.equal(result.ok, false);
    assert(!JSON.stringify(result).includes('private provider'));
    assert.equal((await f.send()).status, 'unknown'); assert.equal(f.calls.length, 1);
  }
});

test('in-flight journal recovery is unknown, queued recovery interrupted, neither is resent', async t => {
  for (const state of ['sending', 'queued']) {
    const f = fixture(t), store = new DeliveryStore({ dir: f.dir, namespace: 'feishu-group:' + f.options.appId });
    const { receipt } = store.enqueue({ messageId: f.options.input.requestId, senderId: 'oc_group', conversationId: 'oc_group', text: f.options.input.text, reply: {} });
    store.update(receipt, { status: state }); store.close();
    assert.equal((await f.send()).status, state === 'sending' ? 'unknown' : 'interrupted');
    assert.equal(f.calls.length, 0);
  }
});

test('single-writer lock prevents concurrent duplicate sends', async t => {
  const f = fixture(t); let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  f.client.im.message.create = async p => { f.calls.push(p); started(); await pending; return { code: 0, data: { message_id: 'om_sent' } }; };
  const first = f.send(); await ready;
  await assert.rejects(f.send(), { code: 'CHANNEL_LOCKED' });
  release(); await first;
  assert.equal((await f.send()).duplicate, true); assert.equal(f.calls.length, 1);
});

test('dead process lock and in-flight receipt recover without a second delivery', async t => {
  const f = fixture(t);
  const moduleUrl = new URL('../integrations/channels/delivery-store.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DeliveryStore } from ${JSON.stringify(moduleUrl)};
    const store = new DeliveryStore({dir: process.argv[1], namespace: 'feishu-group:cli_1234567890abcdef'});
    const {receipt} = store.enqueue({messageId: 'github:delivery/001', senderId: 'oc_group', conversationId: 'oc_group', text: 'PR updated', reply: {}});
    store.update(receipt, {status: 'sending'});
    // Exit without closing, as after a terminated in-flight worker.
  `, f.dir], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const result = await f.send();
  assert.equal(result.status, 'unknown'); assert.equal(result.duplicate, true);
  assert.equal(f.calls.length, 0); assert.equal(fs.existsSync(path.join(f.dir, 'channel.lock')), false);
});

test('allowlists, bounds, private state, and pre-send guard fail without delivery', async t => {
  const f = fixture(t);
  await assert.rejects(f.send({ allowedGroups: [] }), { code: 'FEISHU_GROUP_RECIPIENT_DENIED' });
  for (const input of [{ ...f.options.input, chatId: 'ou_person' }, { ...f.options.input, text: 'x'.repeat(12001) },
    { ...f.options.input, text: '中'.repeat(7000) }, { ...f.options.input, requestId: '../bad' }]) {
    await assert.rejects(f.send({ input }), { code: 'FEISHU_GROUP_INVALID_REQUEST' });
  }
  await assert.rejects(f.send({ guard: () => { throw Object.assign(Error('revoked'), { code: 'REVOKED' }); } }), { code: 'REVOKED' });
  fs.chmodSync(f.dir, 0o755);
  await assert.rejects(f.send(), { code: 'PRIVATE_STATE_REQUIRED' });
  assert.equal(f.calls.length, 0);
});
