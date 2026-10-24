'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { readConfig, main, startRuntime } = require('../integrations/gitops/run.cjs');
const { sendWebhookNotification, validateTarget } = require('../integrations/gitops/feishu-webhook.cjs');
const { createGitOpsServer } = require('../integrations/gitops/server.cjs');
const target = { url: 'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-1234-1234-1234-123456789abc', signingSecret: 'private-signing-fixture' };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-gitops-cli-'));
  const stateDir = path.join(root, 'state'); fs.mkdirSync(stateDir, { mode: 0o700 });
  const file = path.join(root, 'config.json');
  const config = { version: 1, port: 4840, repositories: ['owner/repo'], githubSecret: 'g'.repeat(32), relayToken: 'r'.repeat(32), feishuWebhook: target, stateDir };
  const write = c => fs.writeFileSync(file, JSON.stringify(c), { mode: 0o600 }); write(config);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, file, config, write };
}
const fakeSdk = { Domain: { Feishu: 'feishu' }, defaultHttpInstance: { request() { throw Error('unexpected network'); } }, Client: class { constructor(options) { this.options = options; } } };
function fakeServer(capture) { return opts => { capture.options = opts; return { listen: async () => { capture.listening = true; }, status: () => ({ state: 'listening' }), close: async opts => { capture.closed = opts; } }; }; }

test('check validates webhook mode without SDK/network/listener and excludes secret values', async t => {
  const f = fixture(t), outputs = [];
  await main({ args: ['--check', '--config', f.file], output: x => outputs.push(x), createServer() { throw Error('listener used'); } });
  assert.deepEqual(outputs, [{ ok: true, checked: true, networkUsed: false }]);
  assert(!JSON.stringify(outputs).includes(target.signingSecret));
  assert.equal(readConfig(f.file).port, 4840);
});

test('private config, symlinks, oversized files, exclusive outputs and credentials fail closed', async t => {
  const f = fixture(t);
  assert.throws(() => readConfig('relative.json'), { code: 'ABSOLUTE_CONFIG_REQUIRED' });
  fs.chmodSync(f.file, 0o644); assert.throws(() => readConfig(f.file), { code: 'PRIVATE_CONFIG_REQUIRED' }); fs.chmodSync(f.file, 0o600);
  fs.chmodSync(f.root, 0o755); assert.throws(() => readConfig(f.file), { code: 'PRIVATE_CONFIG_REQUIRED' }); fs.chmodSync(f.root, 0o700);
  const link = path.join(f.root, 'link.json'); fs.symlinkSync(f.file, link); assert.throws(() => readConfig(link), { code: 'PRIVATE_CONFIG_REQUIRED' });
  for (const c of [{ ...f.config, port: 0 }, { ...f.config, relayToken: f.config.githubSecret }, { ...f.config, unknown: true },
    { ...f.config, feishu: { appId: 'cli_1234567890abcdef', appSecret: 'x', chatId: 'oc_group' } },
    { ...f.config, feishuWebhook: { url: 'https://example.com/hook' } }]) {
    f.write(c); assert.throws(() => readConfig(f.file));
  }
  fs.writeFileSync(f.file, ' '.repeat(65537)); assert.throws(() => readConfig(f.file), { code: 'CONFIG_TOO_LARGE' });
});

test('CLI subprocess errors never expose bad config or credentials', t => {
  const f = fixture(t); f.write({ ...f.config, port: 'private-port-and-secret' });
  const child = spawnSync(process.execPath, [path.resolve(__dirname, '../integrations/gitops/run.cjs'), '--config', f.file], { encoding: 'utf8' });
  assert.equal(child.status, 1); assert.deepEqual(JSON.parse(child.stderr), { ok: false, code: 'INVALID_CONFIG' });
  assert(!child.stderr.includes('private-port')); assert.equal(child.stdout, '');
});

test('SDK mode fixes group, serializes server work, constrains HTTP and aborts on shutdown', async t => {
  const f = fixture(t), capture = {}; delete f.config.feishuWebhook;
  f.config.feishu = { appId: 'cli_1234567890abcdef', appSecret: 'private-sdk-secret', chatId: 'oc_group' };
  const network = [], sdk = { ...fakeSdk, defaultHttpInstance: { request: cfg => { network.push(cfg); return Promise.resolve({}); } } };
  let sent;
  const runtime = await startRuntime(f.config, { sdk, createServer: fakeServer(capture), sendGroup: async options => {
    sent = options; await options.client.options.httpInstance.post('https://open.feishu.cn/test', {});
    return { ok: true, status: 'accepted', messageId: 'om_fixture' };
  } });
  assert.equal(capture.options.host, '127.0.0.1'); assert.equal(capture.options.maxConcurrency, 1);
  await capture.options.deliver({ requestId: 'delivery-001', text: 'test', signal: new AbortController().signal });
  assert.equal(sent.input.chatId, 'oc_group'); assert.deepEqual(sent.allowedGroups, ['oc_group']);
  assert.equal(network[0].timeout, 15000); assert.equal(network[0].maxRedirects, 0);
  await runtime.close(); assert.equal(network[0].signal.aborted, true); assert.throws(sent.guard, { code: 'SERVICE_STOPPED' });
  assert.deepEqual(capture.closed, { drain: true, timeoutMs: 16000 });
});

test('SIGTERM closes and removes signal handlers without logging secrets', async t => {
  const f = fixture(t), capture = {}, signals = new EventEmitter(), outputs = [];
  const runtime = await main({ args: ['--config', f.file], signals, output: x => outputs.push(x), createServer: fakeServer(capture) });
  signals.emit('SIGTERM'); await runtime.close();
  assert.equal(signals.listenerCount('SIGTERM'), 0); assert.equal(signals.listenerCount('SIGINT'), 0);
  assert.equal(outputs[0].host, '127.0.0.1'); assert(!JSON.stringify(outputs).includes(target.signingSecret));
});

test('custom webhook signs exact text, accepts provider ACK without inventing message ID, deduplicates and conflicts', async t => {
  const f = fixture(t), calls = [], input = { requestId: 'event-0001', text: 'OpenBot PR changed\nhttps://github.com/owner/repo/pull/1' };
  const options = { dir: f.stateDir, target, input, now: () => 1700000000000, fetchImpl: async (url, opts) => {
    calls.push({ url, opts }); return { ok: true, status: 200, text: async () => '{"code":0}' };
  } };
  const result = await sendWebhookNotification(options);
  assert.equal(result.ok, true); assert.equal(result.providerAcknowledged, true); assert.equal(result.receiptId, input.requestId);
  assert.equal(result.messageId, undefined);
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.content.text, input.text); assert.equal(body.timestamp, '1700000000');
  assert.equal(body.sign, crypto.createHmac('sha256', '1700000000\n' + target.signingSecret).update('').digest('base64'));
  assert.equal(calls[0].opts.redirect, 'error'); assert(calls[0].opts.signal instanceof AbortSignal);
  assert.equal((await sendWebhookNotification(options)).duplicate, true); assert.equal(calls.length, 1);
  await assert.rejects(sendWebhookNotification({ ...options, input: { ...input, text: 'changed' } }), { code: 'FEISHU_REQUEST_CONFLICT' });
  const changed = { ...target, url: target.url.replace('123456789abc', '123456789abd') };
  await assert.rejects(sendWebhookNotification({ ...options, target: changed }), { code: 'FEISHU_REQUEST_CONFLICT' });
  assert(!fs.readFileSync(path.join(f.stateDir, 'deliveries.json'), 'utf8').includes(target.url));
});

test('webhook rejection, network errors and oversized response never retry', async t => {
  for (const mode of ['reject', 'network', 'oversize', 'invalid']) {
    const f = fixture(t); let calls = 0;
    const options = { dir: f.stateDir, target, input: { requestId: 'event-0002', text: 'changed' }, fetchImpl: async () => {
      calls++; if (mode === 'network') throw Error('private remote details');
      return { ok: true, status: 200, text: async () => mode === 'reject' ? '{"code":19024}' : mode === 'oversize' ? 'x'.repeat(16385) : 'bad json' };
    } };
    const result = await sendWebhookNotification(options);
    assert.equal(result.status, mode === 'reject' ? 'rejected' : 'unknown'); assert.equal(result.ok, false);
    await sendWebhookNotification(options); assert.equal(calls, 1);
  }
  for (const url of ['http://open.feishu.cn/hook', target.url + '?key=private', target.url.replace('open.feishu.cn', 'evil.example')]) assert.throws(() => validateTarget({ url }));
});

test('webhook cancellation fences success, persisted in-flight receipt is not resent', async t => {
  const f = fixture(t), controller = new AbortController(); let calls = 0;
  const options = { dir: f.stateDir, target, input: { requestId: 'event-0003', text: 'changed' }, signal: controller.signal,
    fetchImpl: async () => { calls++; controller.abort(); return { ok: true, status: 200, text: async () => '{"code":0}' }; } };
  assert.equal((await sendWebhookNotification(options)).status, 'unknown');
  assert.equal((await sendWebhookNotification({ ...options, signal: undefined })).status, 'unknown');
  assert.equal(calls, 1);
  const journal = path.join(f.stateDir, 'deliveries.json'), data = JSON.parse(fs.readFileSync(journal));
  Object.values(data.receipts)[0].status = 'sending'; fs.writeFileSync(journal, JSON.stringify(data));
  assert.equal((await sendWebhookNotification({ ...options, signal: undefined })).status, 'unknown');
  assert.equal(calls, 1);
});

test('real loopback receiver forwards authenticated relay to custom Bot and closes cleanly', async t => {
  const f = fixture(t); let service, sends = 0;
  const runtime = await startRuntime(f.config, { createServer: opts => service = createGitOpsServer({ ...opts, port: 0 }),
    fetchImpl: async () => { sends++; return { ok: true, status: 200, text: async () => '{"code":0}' }; } });
  t.after(() => runtime.close());
  const base = 'http://127.0.0.1:' + service.address().port;
  const payload = { event: 'push', repository: 'owner/repo', actor: 'person', title: 'updated', url: 'https://github.com/owner/repo/commit/' + 'a'.repeat(40), delivery_id: 'fixture-delivery-01', ref: 'refs/heads/main', sha: 'a'.repeat(40) };
  const send = () => fetch(base + '/relay', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + f.config.relayToken, 'X-GitHub-Delivery': payload.delivery_id }, body: JSON.stringify(payload) });
  const first = await send(); assert.equal(first.status, 200); assert.equal((await first.json()).ok, true);
  const second = await send(); assert.equal(second.status, 200); assert.equal((await second.json()).duplicate, true);
  assert.equal(sends, 1); await runtime.close(); assert.equal(runtime.status().state, 'closed');
});

test('stale recovery guard blocks check and runtime before listener or sending, preserving all files', async t => {
  for (const mode of ['feishu-webhook', 'feishu-group']) {
    const f = fixture(t);
    if (mode === 'feishu-group') {
      delete f.config.feishuWebhook;
      f.config.feishu = { appId: 'cli_1234567890abcdef', appSecret: 'private-sdk-secret', chatId: 'oc_group' };
      f.write(f.config);
    }
    const dir = path.join(f.stateDir, mode); fs.mkdirSync(dir, { mode: 0o700 });
    const guard = path.join(dir, 'channel.lock.recovering');
    const content = JSON.stringify({ pid: 9999999, host: 'private-fixture-host' });
    fs.writeFileSync(guard, content, { mode: 0o600 });
    const outputs = []; let listeners = 0, sends = 0;
    const overrides = { sdk: fakeSdk, output: value => outputs.push(value), createServer() { listeners++; throw Error('must not listen'); },
      sendGroup: async () => { sends++; throw Error('must not send'); }, fetchImpl: async () => { sends++; throw Error('must not send'); } };
    await assert.rejects(main({ ...overrides, args: ['--check', '--config', f.file] }), { code: 'RECEIPT_LOCK_RECOVERY_REQUIRED' });
    await assert.rejects(startRuntime(f.config, overrides), { code: 'RECEIPT_LOCK_RECOVERY_REQUIRED' });
    assert.equal(listeners, 0); assert.equal(sends, 0); assert.deepEqual(outputs, []);
    assert.equal(fs.readFileSync(guard, 'utf8'), content);
    fs.chmodSync(guard, 0o644);
    await assert.rejects(startRuntime(f.config, overrides), { code: 'RECEIPT_LOCK_RECOVERY_REQUIRED' });
    assert.equal(fs.statSync(guard).mode & 0o777, 0o644);
  }
});

test('CLI recovery error is fixed and secret-free; recovery guard symlink is not followed or deleted', async t => {
  const f = fixture(t), dir = path.join(f.stateDir, 'feishu-webhook'); fs.mkdirSync(dir, { mode: 0o700 });
  const guard = path.join(dir, 'channel.lock.recovering'); fs.symlinkSync(f.file, guard);
  const child = spawnSync(process.execPath, [path.resolve(__dirname, '../integrations/gitops/run.cjs'), '--check', '--config', f.file], { encoding: 'utf8' });
  assert.equal(child.status, 1); assert.equal(child.stdout, '');
  assert.deepEqual(JSON.parse(child.stderr), { ok: false, code: 'RECEIPT_LOCK_RECOVERY_REQUIRED' });
  assert.ok(fs.lstatSync(guard).isSymbolicLink());
  assert.ok(!child.stderr.includes(target.url)); assert.ok(!child.stderr.includes(target.signingSecret));
});

test('no recovery guard permits check and startup without touching the normal lock or journal', async t => {
  const f = fixture(t), dir = path.join(f.stateDir, 'feishu-webhook'); fs.mkdirSync(dir, { mode: 0o700 });
  const normal = path.join(dir, 'channel.lock'), content = JSON.stringify({ host: 'private-fixture-host', pid: 9999999, nonce: 'fixture' });
  fs.writeFileSync(normal, content, { mode: 0o600 });
  const outputs = [], capture = {};
  await main({ args: ['--check', '--config', f.file], output: value => outputs.push(value), createServer() { throw Error('check must not listen'); } });
  assert.deepEqual(outputs, [{ ok: true, checked: true, networkUsed: false }]);
  const runtime = await startRuntime(f.config, { createServer: fakeServer(capture), fetchImpl() { throw Error('startup must not send'); } });
  assert.equal(capture.listening, true); await runtime.close();
  assert.equal(fs.readFileSync(normal, 'utf8'), content);
  assert.equal(fs.existsSync(path.join(dir, 'channel.lock.recovering')), false);
  assert.equal(fs.existsSync(path.join(dir, 'deliveries.json')), false);
});
