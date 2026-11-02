'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMobileWebHost } = require('../src/mobile-web-host');
const { createMobileWebAuth } = require('../src/mobile-web-auth');
const { mergeTaskResults } = require('../src/state');
function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-mobile-host-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let state = { bots: [{ id: 'a', name: 'Alpha', secret: 'PRIVATE', memory: { profile: 'PRIVATE' }, messages: [] }, { id: 'remote', executionLocation: 'node', messages: [] }] }, calls = 0, stopped;
  const records = [];
  const options = { receiptFile: path.join(dir, 'receipts.json'), authorize: () => {}, getState: () => state, saveState: next => { state = next; return { ok: true }; },
    prepareMessages: bot => ({ messages: bot.messages.map(message => ({ role: message.role, content: message.text })) }),
    acceptChat: async (_event, req) => { calls++; records.push({ botId: req.botId, streamId: req.streamId, status: 'running' }); return { ok: true, status: 'running' }; },
    stopChat: async streamId => { stopped = streamId; records.find(row => row.streamId === streamId).status = 'canceled'; return { ok: true }; }, snapshot: () => ({ records }), ...overrides };
  return { options, make: () => createMobileWebHost(options), state: () => state, calls: () => calls, stopped: () => stopped, records };
}
const p = { id: 'phone1', botIds: ['a', 'remote'] };
const input = { botId: 'a', requestId: 'r1', text: 'Hello' };
test('durable reservation, host history and duplicate identity survive host recreation without replay', async t => {
  const f = fixture(t), h = f.make();
  const result = await h.submit(p, input);
  assert.equal(f.calls(), 1); assert.equal(f.state().bots[0].messages[0].kind, 'mobile-user');
  assert.equal(fs.statSync(f.options.receiptFile).mode & 0o777, 0o600);
  h.close(); const next = f.make();
  assert.equal((await next.submit(p, input)).duplicate, true); assert.equal(f.calls(), 1);
  await assert.rejects(next.submit(p, { ...input, text: 'different' }), { code: 'MOBILE_REQUEST_CONFLICT' });
  const streamId = result.request.streamId;
  f.state().bots[0].messages.push({ id: 'answer', role: 'bot', kind: 'executor-result', runId: streamId, text: 'done' });
  assert.equal(next.request(p, input).request.text, 'done'); assert.equal(next.request(p, input).request.status, 'succeeded');
  assert.equal(JSON.stringify(next.history(p, input)).includes('PRIVATE'), false);
});
test('unauthorized bots and cross-device requests cannot be read or canceled', async t => {
  const f = fixture(t), h = f.make(); await h.submit(p, input);
  assert.throws(() => h.history({ id: 'x', botIds: [] }, input), { code: 'MOBILE_FORBIDDEN' });
  const other = { id: 'phone2', botIds: ['a'] };
  assert.throws(() => h.request(other, input), { code: 'MOBILE_REQUEST_NOT_FOUND' });
  await assert.rejects(h.cancel(other, input), { code: 'MOBILE_REQUEST_NOT_FOUND' });
  const canceled = await h.cancel(p, input); assert.equal(canceled.request.status, 'canceled'); assert.ok(f.stopped().startsWith('mobile_'));
});
test('local-only sending, busy lanes and same-Bot concurrent submits reject safely', async t => {
  let release; const waiting = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { acceptChat: async () => { await waiting; return { ok: true, status: 'running' }; } }), h = f.make();
  await assert.rejects(h.submit(p, { ...input, botId: 'remote' }), { code: 'MOBILE_REMOTE_UNSUPPORTED' });
  assert.equal(h.listBots(p).bots.find(bot => bot.id === 'remote').canSend, false);
  const first = h.submit(p, input);
  await assert.rejects(h.submit(p, { ...input, requestId: 'r2' }), { code: 'MOBILE_BOT_BUSY' });
  release(); await first;
});
test('failed acceptance leaves saved message and reserved identity; retry never executes', async t => {
  let attempts = 0;
  const f = fixture(t, { acceptChat: async () => { attempts++; throw Object.assign(new Error('/private/path and key'), { code: 'EXECUTOR_FAIL' }); } }), h = f.make();
  await assert.rejects(h.submit(p, input), { code: 'EXECUTOR_FAIL' });
  assert.equal(f.state().bots[0].messages.length, 1);
  const restarted = f.make(); const retried = await restarted.submit(p, input);
  assert.equal(retried.duplicate, true); assert.equal(attempts, 1); assert.equal(retried.request.status, 'unconfirmed');
  assert.equal(JSON.stringify(retried).includes('/private/path'), false);
});
test('corrupt receipt and closed host fail closed', async t => {
  const f = fixture(t); fs.writeFileSync(f.options.receiptFile, '{bad');
  const h = f.make(); assert.throws(() => h.listBots(p), { code: 'MOBILE_STORAGE_UNAVAILABLE' });
  h.close(); await assert.rejects(h.submit(p, input), { code: 'MOBILE_CLOSED' });
});
test('old renderer snapshot cannot delete or rewrite host-owned mobile messages', () => {
  const original = { id: 'm', role: 'user', kind: 'mobile-user', text: 'actual' };
  const current = { bots: [{ id: 'a', messages: [original] }] };
  assert.deepEqual(mergeTaskResults({ bots: [{ id: 'a', messages: [] }] }, current).bots[0].messages, [original]);
  assert.equal(mergeTaskResults({ bots: [{ id: 'a', messages: [{ ...original, text: 'stale' }] }] }, current).bots[0].messages[0].text, 'actual');
});
test('reservation interrupted before desktop admission survives recreation and never replays', async t => {
  const f = fixture(t, { saveState: () => { throw new Error('disk failed'); } });
  const h = f.make(); await assert.rejects(h.submit(p, input));
  assert.equal(f.calls(), 0);
  const result = await f.make().submit(p, input);
  assert.equal(result.duplicate, true); assert.equal(result.request.status, 'unconfirmed'); assert.equal(f.calls(), 0);
});
test('sender progress stays private and completion requires persisted executor result', async t => {
  let captured;
  const f = fixture(t, { acceptChat: async (event, req) => { captured = { event, req }; return { ok: true }; } });
  const h = f.make(); await h.submit(p, input);
  captured.event.sender.send('llm:delta', { streamId: captured.req.streamId, text: 'partial' });
  captured.event.sender.send('llm:done', { streamId: captured.req.streamId, text: 'not persisted' });
  assert.equal(h.request(p, input).request.progress, 'partial');
  assert.equal(h.request(p, input).request.text, undefined);
  h.close(); captured.event.sender.send('llm:delta', { streamId: captured.req.streamId, text: 'late' });
  assert.equal(captured.event.sender.isDestroyed(), true);
});
test('device revoked during asynchronous user-message save cannot reach desktop admission or replay', async t => {
  const f = fixture(t), auth = createMobileWebAuth({ home: path.dirname(f.options.receiptFile) });
  const pairing = auth.createPairing({ botIds: ['a'] }, { baseUrl: 'https://phone.example.test' });
  const session = auth.exchange(new URL(pairing.url).hash.slice(6), 'Phone');
  let release, entered;
  const waiting = new Promise(resolve => { release = resolve; }), saving = new Promise(resolve => { entered = resolve; });
  const save = f.options.saveState;
  f.options.saveState = async next => { const result = save(next); entered(); await waiting; return result; };
  f.options.authorize = principal => auth.assertPrincipal(principal);
  const h = f.make(), submitted = h.submit(session.principal, input);
  await saving; auth.revoke(session.principal.id); release();
  await assert.rejects(submitted, { code: 'MOBILE_UNAUTHORIZED' }); assert.equal(f.calls(), 0);
  assert.equal(f.state().bots[0].messages[0].kind, 'mobile-user');
  const receipts = JSON.parse(fs.readFileSync(f.options.receiptFile, 'utf8'));
  assert.equal(receipts.requests[0].status, 'unconfirmed');
  assert.throws(() => h.history(session.principal, input), { code: 'MOBILE_UNAUTHORIZED' });
  h.close(); f.options.authorize = () => {};
  assert.equal((await f.make().submit(session.principal, input)).duplicate, true); assert.equal(f.calls(), 0);
  auth.close();
});
test('admission receives a live guard that rejects revoked or closed hosts', async t => {
  let guard;
  const f = fixture(t, { acceptChat: async (_event, _request, authorize) => { guard = authorize; return { ok: true, status: 'running' }; } });
  let authorized = true;
  f.options.authorize = () => { if (!authorized) throw Object.assign(Error('revoked'), { code: 'MOBILE_UNAUTHORIZED', status: 401 }); };
  const h = f.make(); await h.submit(p, input); guard(); authorized = false;
  assert.throws(() => guard(), { code: 'MOBILE_UNAUTHORIZED' });
  authorized = true; h.close(); assert.throws(() => guard(), { code: 'MOBILE_CLOSED' });
});
