'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { JevAdvisor } = require('../src/jev-advisor');
const j = require('../src/jev-client');
function answer(request, patch = {}) {
  return { model: j.MODEL, answers: Object.fromEntries(Object.keys(request.questions).map(kind => {
    const choice = { memory: 'keep', routing: 'coding', quality: 'pass' }[kind];
    return [kind, { type: 'choice', choice, confidence: 1,
      probabilities: Object.fromEntries(Object.keys(j.criteria[kind]).map(key => [key, key === choice ? 1 : 0])) }];
  })), usage: { input_tokens: 1000, output_tokens: 10 }, ...patch };
}
function fixture(t, factory) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-owned-'));
  const state = { bots: [{ id: 'a', name: '主 BOT', memory: { profile: '我习惯使用中文。', journal: [] } },
    { id: 'b', name: '工程助手', memory: { profile: 'PRIVATE_B_MEMORY' } }] };
  const calls = [];
  const service = new JevAdvisor({ home, getState: () => state, clientFactory: factory || (() => ({
    systemOne: async request => { calls.push(request); return answer(request); }
  })) });
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const save = patch => service.save({ revision: service.data.revision, target: 'global', enabled: true,
    features: { memory: true, routing: true, quality: true }, apiKey: 'fixture-secret', ...patch });
  return { home, state, service, calls, save };
}
test('disabled default is inert, no requests or storage creation', async t => {
  const f = fixture(t); assert.equal(f.service.status().settings.enabled, false);
  assert.deepEqual(await f.service.advise({ botId: 'a', text: '记住我喜欢中文' }), { ok: true, skipped: 'disabled' });
  assert.equal(f.calls.length, 0); assert(!fs.existsSync(f.service.dir));
});
test('inherit, per-BOT off/custom and restoring inheritance persist without secrets in status', async t => {
  const f = fixture(t); f.save();
  f.service.save({ revision: 1, target: 'a', mode: 'off', features: f.service.data.features });
  assert.equal(f.service.effective('a').enabled, false); assert.equal(f.service.effective('b').enabled, true);
  f.save({ enabled: false, apiKey: '' });
  f.service.save({ revision: 3, target: 'a', mode: 'custom', features: { memory: true, routing: false, quality: false } });
  assert.equal(f.service.effective('a').enabled, true);
  assert.equal((await f.service.advise({ botId: 'a', text: '记住我的中文偏好' })).ok, true);
  assert.deepEqual(Object.keys(f.calls[0].questions), ['memory']);
  f.service.save({ revision: 4, target: 'a', mode: 'inherit' });
  assert.equal(f.service.effective('a').enabled, false);
  const restarted = new JevAdvisor({ home: f.home, getState: () => f.state });
  assert.equal(restarted.data.revision, 5); assert(restarted.status().hasKey);
  assert(!JSON.stringify(restarted.status()).includes('fixture-secret'));
  assert.equal(fs.statSync(f.service.file).mode & 0o777, 0o600);
});
test('stale and malformed settings are rejected without altering saved state', t => {
  const f = fixture(t); f.save(); const before = fs.readFileSync(f.service.file, 'utf8');
  for (const patch of [{ revision: 0 }, { model: 'jev-latest' }, { features: { memory: true } }, { target: 'missing' }]) {
    assert.throws(() => f.save(patch)); assert.equal(fs.readFileSync(f.service.file, 'utf8'), before);
  }
  assert.throws(() => f.service.save({ revision: 1, target: 'a', mode: 'custom', apiKey: 'x', features: f.service.data.features }));
});
test('explicit key removal and receipt clearing remove their old private backups', async t => {
  const f = fixture(t); f.save(); f.save({ apiKey: '' });
  assert(fs.readFileSync(f.service.file + '.bak', 'utf8').includes('fixture-secret'));
  await f.service.advise({ botId: 'a', text: '实现一个计算器' });
  await f.service.advise({ botId: 'a', text: '实现第二个计算器' });
  assert(fs.existsSync(f.service.recordsFile + '.bak'));
  f.service.clear();
  assert.deepEqual(JSON.parse(fs.readFileSync(f.service.recordsFile, 'utf8')), []);
  assert(!fs.existsSync(f.service.recordsFile + '.bak'));
  f.save({ clearKey: true, apiKey: '' });
  assert(!f.service.status().hasKey);
  assert(!fs.existsSync(f.service.file + '.bak'));
  assert(!fs.readFileSync(f.service.file, 'utf8').includes('fixture-secret'));
});
test('private backup symlinks cannot redirect writes outside the module', t => {
  const f = fixture(t); f.save();
  const external = path.join(f.home, 'unrelated-file');
  fs.writeFileSync(external, 'preserve unrelated content', { mode: 0o600 });
  fs.symlinkSync(external, f.service.file + '.bak');
  const before = fs.readFileSync(f.service.file, 'utf8');
  assert.throws(() => f.save(), { code: 'JEV_STORAGE_INVALID' });
  assert.equal(fs.readFileSync(external, 'utf8'), 'preserve unrelated content');
  assert.equal(fs.readFileSync(f.service.file, 'utf8'), before);
  assert.throws(() => new JevAdvisor({ home: f.home, getState: () => f.state }).status(), { code: 'JEV_STORAGE_INVALID' });
});
test('save failure retains configuration and recognizes committed atomic rename', t => {
  const f = fixture(t); f.save(); const write = f.service.write;
  f.service.write = () => { throw Error('disk'); };
  assert.throws(() => f.save({ enabled: false }), { code: 'JEV_SAVE_FAILED' }); assert.equal(f.service.data.enabled, true);
  f.service.write = (file, data) => { write(file, data); throw Error('postrename'); };
  assert.throws(() => f.save({ enabled: false }), { code: 'JEV_SAVE_FAILED' }); assert.equal(f.service.data.enabled, false);
});
test('advice uses only current BOT memory and never mutates tasks or memory', async t => {
  const f = fixture(t); f.save(); const before = JSON.stringify(f.state);
  const result = await f.service.advise({ botId: 'a', text: '我以后默认用中文。', eventId: 'm1' });
  assert.equal(result.ok, true); assert.equal(JSON.stringify(f.state), before);
  assert(!JSON.stringify(f.calls).includes('PRIVATE_B_MEMORY'));
  assert.equal(result.receipt.estimatedCostUsd, 0.000042);
  assert(!JSON.stringify(f.service.records).includes('我以后默认用中文'));
  assert.equal((await f.service.advise({ botId: 'a', text: 'repeat', eventId: 'm1' })).skipped, 'duplicate');
});
test('closing, disabling or clearing discards late responses even if transport ignores cancellation', async t => {
  for (const action of ['close', 'disable', 'clear']) {
    let resolve; const f = fixture(t, () => ({ systemOne: request => new Promise(done => { resolve = () => done(answer(request)); }) }));
    f.save(); const promise = f.service.advise({ botId: 'a', text: '做一个计算器' });
    if (action === 'disable') f.save({ enabled: false }); else await f.service[action]();
    resolve(); assert.equal((await promise).code, 'JEV_CANCELLED'); assert.equal(f.service.records.length, 0);
  }
});
test('timeouts/auth/limits never expose provider error payloads or pretend usage is zero', async t => {
  for (const status of [401, 429, 529, 500]) {
    const f = fixture(t, () => ({ systemOne: async () => { throw Object.assign(Error('PRIVATE_KEY_AND_CONTENT'), { status }); } }));
    f.save(); const result = await f.service.advise({ botId: 'a', text: '测试' });
    assert.equal(result.ok, false); assert(!JSON.stringify(f.service.status()).includes('PRIVATE_KEY_AND_CONTENT'));
    assert.equal(f.service.records[0].usage, null); assert.equal(f.service.records[0].estimatedCostUsd, null);
  }
});
test('no implicit model upgrade and malformed distributions/usage are rejected', () => {
  const req = j.makeRequest({ text: '测试' }, ['routing']);
  for (const response of [answer(req, { model: 'jev-latest' }), answer(req, { usage: {} }), answer(req, { answers: {} })]) assert.throws(() => j.normalize(response, req));
  const response = answer(req); response.answers.routing.probabilities.coding = 0.2;
  assert.throws(() => j.normalize(response, req));
});
test('missing evidence remains unknown despite a confident quality pass', () => {
  const req = j.makeRequest({ text: '完成并验证功能', output: '全部完成了' }, ['quality']);
  assert.equal(j.normalize(answer(req), req).advice.quality.recommendation, 'unknown');
});
test('credential patterns are removed before network requests', () => {
  const request = j.makeRequest({ text: 'apikey_SYNTHETIC_KEY_123456 sk-TESTKEY1234567890 Bearer SECRET123456' }, ['memory']);
  assert(!JSON.stringify(request.state).includes('SECRET123456'));
  assert(!JSON.stringify(request.state).includes('SYNTHETIC_KEY'));
});
test('SDK requests use pinned model, fixed endpoint, no retry and cancellable signal', async () => {
  let count = 0;
  const client = j.createClient({ apiKey: 'fixture-only', fetch: async (url, options) => {
    count++; assert.equal(String(url), 'https://api.typesafe.ai/v1/systemone');
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer fixture-only');
    const request = JSON.parse(options.body); assert.equal(request.model, j.MODEL); assert(options.signal);
    return new Response(JSON.stringify(answer(request)), { status: 200, headers: { 'content-type': 'application/json' } });
  }});
  const result = await j.evaluate(client, { text: '实现功能' }, ['routing']);
  assert.equal(count, 1); assert.equal(result.advice.routing.choice, 'coding');
});
test('bounded concurrency and hourly budget do not create an automatic retry queue', async t => {
  const resolvers = []; const f = fixture(t, () => ({ systemOne: request => new Promise(resolve => resolvers.push(() => resolve(answer(request)))) }));
  f.save(); const a = f.service.advise({ botId: 'a', text: '一' }), b = f.service.advise({ botId: 'a', text: '二' });
  assert.equal((await f.service.advise({ botId: 'a', text: '三' })).code, 'JEV_BUDGET_LIMIT');
  resolvers.forEach(resolve => resolve()); await Promise.all([a, b]);
  f.service.hourCalls = Array(60).fill(Date.now());
  assert.equal((await f.service.advise({ botId: 'a', text: '四' })).code, 'JEV_BUDGET_LIMIT');
});
test('private storage rejects symlinks/corruption without overwriting them', t => {
  const f = fixture(t); fs.mkdirSync(f.service.dir, { mode: 0o700 }); fs.writeFileSync(f.service.file, '{invalid', { mode: 0o600 });
  const broken = new JevAdvisor({ home: f.home, getState: () => f.state });
  assert.throws(() => broken.status(), { code: 'JEV_STORAGE_INVALID' }); assert.equal(fs.readFileSync(f.service.file, 'utf8'), '{invalid');
});
test('shutdown and observer paths cannot write memory or invoke any executor', async t => {
  const f = fixture(t); f.save(); const before = JSON.stringify(f.state);
  f.service.observeTask({ id: 'task_a', botId: 'a', status: 'done', instruction: '实现功能', output: '已完成' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.service.records[0].advice.quality.recommendation, 'unknown');
  assert.equal(JSON.stringify(f.state), before);
  await f.service.close(); assert.throws(() => f.service.status(), { code: 'JEV_CLOSED' });
});
