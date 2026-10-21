'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MarketSourceService } = require('../src/market-source');

const ENGINE = path.join(__dirname, '..', 'vendor', 'awesome-bot-engine');
const FIXTURE = path.join(__dirname, 'fixtures', 'market-registry');
// 单元测试把内置源的 URL 指向本地 fixture（引擎只放行 https，fetch 注入按路径读本地文件），
// 全程不联网；生产里该字段是真实的 GitHub Pages 地址。
const FIXTURE_URL = 'https://fixtures.test/registry/index.json';

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-market-source-' + name + '-'));
}

function fixtureFetch(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'fixtures.test') {
    return Promise.resolve({ ok: false, status: 403, headers: { get: () => null }, url, text: async () => '' });
  }
  const target = path.join(FIXTURE, parsed.pathname);
  const ok = fs.existsSync(target);
  return Promise.resolve({ ok, status: ok ? 200 : 404, headers: { get: () => null }, url, text: async () => fs.readFileSync(target, 'utf8') });
}

function seedSources(dir, sources) {
  fs.mkdirSync(path.join(dir, 'market'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'market', 'sources.json'),
    JSON.stringify({ schema: 1, sources, audit: [] }, null, 2) + '\n');
}

function service(dir, opts = {}) {
  let bots = opts.bots || [{ id: 'main', name: '主脑' }];
  const svc = new MarketSourceService({
    dir, engineRoot: ENGINE, appVersion: opts.appVersion || '0.10.24',
    getBots: () => bots,
    fetchImpl: fixtureFetch,
    importBundle: opts.importBundle || (bundle => {
      bots = [...bots, ...JSON.parse(JSON.stringify(bundle.bots))];
      return { ok: true, report: { added: bundle.bots.map(b => b.name), renamed: [] } };
    }),
    now: () => '2026-10-21T00:00:00.000Z'
  });
  svc._setBots = next => { bots = next; };
  return svc;
}

function freshService(dir, opts = {}) {
  seedSources(dir, [{ id: 'awesome-bot', url: FIXTURE_URL, label: '本地测试源', builtin: true, enabled: true }]);
  return service(dir, opts);
}

test('sources file defaults to Awesome Bot and persists enable/remove', async () => {
  const dir = tmpDir('basics');
  const svc = service(dir);
  const initial = svc.read();
  assert.equal(initial.sources.length, 1);
  assert.equal(initial.sources[0].id, 'awesome-bot');
  assert.equal(initial.sources[0].builtin, true);
  assert.equal(initial.sources[0].url, 'https://harzva.github.io/awesome-bot/registry/index.json');

  assert.throws(() => svc.remove('awesome-bot'), /默认市场源/);
  const after = svc.setEnabled('awesome-bot', false);
  assert.equal(after.find(s => s.id === 'awesome-bot').enabled, false);
  assert.equal(after.find(s => s.id === 'awesome-bot').status.state, 'disabled');
});

test('addSource requires clean https URLs and refuses duplicates', async () => {
  const dir = tmpDir('add');
  const svc = freshService(dir);
  await assert.rejects(() => svc.addAndVerify({ url: 'file:///tmp/x.json', label: 'x' }), /HTTPS/);
  await assert.rejects(() => svc.addAndVerify({ url: 'https://host/path?query=1', label: 'x' }), /查询/);
  await assert.rejects(() => svc.addAndVerify({ url: 'https://fixtures.test/missing.json', label: 'x' }), /无法读取该市场索引/);
  await assert.rejects(() => svc.addAndVerify({ url: FIXTURE_URL, label: '重复源' }), /已存在/);
  const added = await svc.addAndVerify({ url: 'https://fixtures.test/second/index.json', label: '第二个源' });
  assert.equal(added.length, 2);
  assert.ok(added.find(s => s.label === '第二个源' && !s.builtin));
  assert.throws(() => svc.remove('awesome-bot'), /默认市场源/);
  const removed = svc.remove(added.find(s => !s.builtin).id);
  assert.equal(removed.length, 1);
});

test('catalog merges enabled sources with attribution and failure states', async () => {
  const dir = tmpDir('catalog');
  const svc = freshService(dir);
  const catalog = await svc.catalog();
  assert.equal(catalog.entries.length, 1);
  const supervisor = catalog.entries[0];
  assert.equal(supervisor.id, 'awesome/supervisor');
  assert.equal(supervisor.sourceLabel, '本地测试源');
  assert.equal(supervisor.verified, false);
  assert.equal(catalog.failures.length, 0);
  const broken = tmpDir('catalog-broken');
  seedSources(broken, [
    { id: 'awesome-bot', url: FIXTURE_URL, label: '本地测试源', builtin: true, enabled: true },
    { id: 'src-broken', url: 'https://fixtures.test/missing.json', label: '坏源', builtin: false, enabled: true }
  ]);
  const withFailure = await service(broken).catalog();
  assert.equal(withFailure.entries.length, 1);
  assert.equal(withFailure.failures.length, 1);
  assert.match(withFailure.failures[0].error, /HTTP 404/);
});

test('planTemplate refuses old host and returns requirements plus guidance', async () => {
  const dir = tmpDir('plan-old');
  const rejected = await freshService(dir, { appVersion: '0.10.17' }).planTemplate({ entryId: 'awesome/supervisor' });
  assert.equal(rejected.ok, false);
  assert.ok(rejected.errors.join().includes('0.10.24'), JSON.stringify(rejected.errors));

  const svc = freshService(tmpDir('plan-new'), { appVersion: '0.10.24' });
  const plan = await svc.planTemplate({ entryId: 'awesome/supervisor' });
  assert.equal(plan.ok, true, plan.errors && plan.errors.join(';'));
  assert.equal(plan.bots.length, 1);
  assert.equal(plan.bots[0].name, '任务监督 BOT');
  assert.ok(plan.requirements.some(r => r.includes('API 模型')));
  assert.equal(plan.needs.tools, true);
  assert.ok(plan.guidance && plan.guidance.welcome.includes('监督'));
});

test('install records actual bot id, retries dedupe, re-allows after bot deletion', async () => {
  const dir = tmpDir('install');
  const svc = freshService(dir);
  let imported = [];
  svc._import = bundle => {
    imported.push(JSON.parse(JSON.stringify(bundle)));
    svc._setBots([...svc.getBots(), ...JSON.parse(JSON.stringify(bundle.bots))]);
    return { ok: true, report: { added: bundle.bots.map(b => b.name), renamed: [] } };
  };
  // service 的 importBundle 是构造时注入的；这里用可替换的间接层重造一个 service。
  const dir2 = tmpDir('install2');
  let bots = [{ id: 'main', name: '主脑' }];
  const svc2 = new MarketSourceService({ dir: dir2, engineRoot: ENGINE, appVersion: '0.10.24',
    getBots: () => bots, fetchImpl: fixtureFetch,
    importBundle: bundle => {
      imported.push(JSON.parse(JSON.stringify(bundle)));
      bots = [...bots, ...JSON.parse(JSON.stringify(bundle.bots))];
      return { ok: true, report: { added: bundle.bots.map(b => b.name), renamed: [] } };
    }, now: () => '2026-10-21T00:00:00.000Z' });
  seedSources(dir2, [{ id: 'awesome-bot', url: FIXTURE_URL, label: '本地测试源', builtin: true, enabled: true }]);

  const first = await svc2.installTemplate({ entryId: 'awesome/supervisor' });
  assert.equal(first.ok, true);
  assert.equal(first.botId, 'supervisor');
  assert.equal(first.permissionsWithheld, true);
  assert.equal(first.guidance.welcome.includes('监督'), true);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].schema, 'openbot.fleet/1');
  // 权限收回：安装包显式关闭工具/容器授权。
  assert.equal(imported[0].bots[0].toolsEnabled, false);
  assert.equal(imported[0].bots[0].containerEnabled, false);
  assert.equal(imported[0].bots[0].persona.includes('监督'), true);

  const retry = await svc2.installTemplate({ entryId: 'awesome/supervisor' });
  assert.equal(retry.alreadyInstalled, true);
  assert.equal(retry.botId, 'supervisor');
  assert.equal(imported.length, 1, '重复安装不得再次导入');

  bots = [{ id: 'main', name: '主脑' }];
  assert.equal(svc2.installStatus()[0].botAlive, false);
  const reinstall = await svc2.installTemplate({ entryId: 'awesome/supervisor' });
  assert.equal(reinstall.ok, true);
  assert.equal(imported.length, 2, 'Bot 被删除后允许重装');
  assert.equal(svc2.installStatus()[0].botAlive, true);
});

test('install reconciles renamed ids from the import report', async () => {
  const dir = tmpDir('rename');
  let bots = [{ id: 'main', name: '主脑' }];
  const svc = new MarketSourceService({ dir, engineRoot: ENGINE, appVersion: '0.10.24',
    getBots: () => bots, fetchImpl: fixtureFetch,
    // 模拟宿主 fleet.importBundle 在撞车时改名：包内 id 在导入时被替换并回报。
    importBundle: bundle => {
      const renamed = bundle.bots.map(b => ({ from: b.id, to: b.id + '-2', name: b.name }));
      bots = [...bots, ...bundle.bots.map(b => ({ ...JSON.parse(JSON.stringify(b)), id: b.id + '-2' }))];
      return { ok: true, report: { added: [], renamed } };
    }, now: () => '2026-10-21T00:00:00.000Z' });
  seedSources(dir, [{ id: 'awesome-bot', url: FIXTURE_URL, label: '本地测试源', builtin: true, enabled: true }]);
  const result = await svc.installTemplate({ entryId: 'awesome/supervisor' });
  assert.equal(result.botId, 'supervisor-2');
  assert.equal(svc.installStatus()[0].botAlive, true);
});

test('import rejection or id mismatch leaves no receipt and blocks ambiguous retries', async () => {
  const dir = tmpDir('reject');
  let bots = [{ id: 'main', name: '主脑' }];
  const svc = new MarketSourceService({ dir, engineRoot: ENGINE, appVersion: '0.10.24',
    getBots: () => bots, fetchImpl: fixtureFetch,
    importBundle: () => ({ ok: false, message: '配置包无效' }), now: () => '2026-10-21T00:00:00.000Z' });
  seedSources(dir, [{ id: 'awesome-bot', url: FIXTURE_URL, label: '本地测试源', builtin: true, enabled: true }]);
  await assert.rejects(() => svc.installTemplate({ entryId: 'awesome/supervisor' }), e => e.code === 'MARKET_INSTALL_NEEDS_RECONCILE');
  assert.equal(svc.receipts().installs.length, 0);

  const dir2 = tmpDir('mismatch');
  let bots2 = [{ id: 'main', name: '主脑' }];
  const svc2 = new MarketSourceService({ dir: dir2, engineRoot: ENGINE, appVersion: '0.10.24',
    getBots: () => bots2, fetchImpl: fixtureFetch,
    importBundle: () => ({ ok: true, report: { added: [], renamed: [] } }), now: () => '2026-10-21T00:00:00.000Z' });
  seedSources(dir2, [{ id: 'awesome-bot', url: FIXTURE_URL, label: '本地测试源', builtin: true, enabled: true }]);
  await assert.rejects(() => svc2.installTemplate({ entryId: 'awesome/supervisor' }), e => e.code === 'MARKET_INSTALL_NEEDS_RECONCILE');
  assert.equal(svc2.receipts().installs.length, 0);
});

test('uninstall removes the receipt but keeps the bot; source with installs cannot be removed', async () => {
  const dir = tmpDir('uninstall');
  let bots = [{ id: 'main', name: '主脑' }];
  const svc = new MarketSourceService({ dir, engineRoot: ENGINE, appVersion: '0.10.24',
    getBots: () => bots, fetchImpl: fixtureFetch,
    importBundle: bundle => { bots = [...bots, ...JSON.parse(JSON.stringify(bundle.bots))]; return { ok: true, report: { added: bundle.bots.map(b => b.name), renamed: [] } }; },
    now: () => '2026-10-21T00:00:00.000Z' });
  seedSources(dir, [
    { id: 'awesome-bot', url: 'https://fixtures.test/empty/index.json', label: '空源', builtin: true, enabled: true },
    { id: 'src-user', url: FIXTURE_URL, label: '用户源', builtin: false, enabled: true }
  ]);
  const first = await svc.installTemplate({ entryId: 'awesome/supervisor' });
  assert.equal(first.sourceId, 'src-user');
  assert.throws(() => svc.remove('src-user'), /先卸载/);
  const out = svc.uninstall({ entryId: 'awesome/supervisor' });
  assert.equal(out.ok, true);
  assert.equal(bots.length, 2, '卸载只移除关联，不删 Bot');
  assert.equal(svc.receipts().installs.length, 0);
  const status = await svc.remove('src-user');
  assert.equal(status.length, 1);
});

test('corrupt sources or receipt files fail closed', async () => {
  const dir = tmpDir('corrupt');
  const svc = freshService(dir);
  await svc.installTemplate({ entryId: 'awesome/supervisor' }).catch(() => {});
  fs.writeFileSync(path.join(dir, 'market', 'sources.json'), '{oops');
  assert.throws(() => svc.read(), /无法读取/);
  fs.writeFileSync(path.join(dir, 'market', 'sources.json'), '[]');
  assert.throws(() => svc.read(), /无效/);
  const dir2 = tmpDir('corrupt2');
  const svc2 = freshService(dir2);
  fs.writeFileSync(path.join(dir2, 'market', 'installed-templates.json'), '{oops');
  assert.throws(() => svc2.receipts(), /无法读取/);
});

const reconcile = error => error.code === 'MARKET_INSTALL_NEEDS_RECONCILE';
const request = { entryId: 'awesome/supervisor' };

function transactionHarness(t, label) {
  const dir = tmpDir(label);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let bots = [{ id: 'main', name: '主脑' }];
  let calls = 0;
  const opts = { importBundle: async bundle => {
    calls++;
    // A host remap that cannot be inferred from template ID or display name.
    const renamed = bundle.bots.map((b, i) => ({ from: b.id, to: 'host-actual-' + calls + '-' + i }));
    bots.push(...bundle.bots.map((b, i) => ({ ...b, id: renamed[i].to })));
    return { ok: true, report: { renamed } };
  } };
  seedSources(dir, [{ id: 'awesome-bot', url: FIXTURE_URL, label: '测试源', builtin: true, enabled: true }]);
  const make = () => { const svc = service(dir, opts); svc.getBots = () => bots; return svc; };
  return { dir, make, calls: () => calls, bots: () => bots };
}

test('concurrent installs across service objects converge on one actual import', async t => {
  const h = transactionHarness(t, 'concurrent');
  const a = h.make(), b = h.make();
  const [first, second] = await Promise.all([a.installTemplate(request), b.installTemplate(request)]);
  assert.equal(h.calls(), 1);
  assert.equal(first.botId, 'host-actual-1-0');
  assert.equal(second.botId, first.botId);
  assert.equal(second.alreadyInstalled, true);
  assert.equal(h.make().installStatus()[0].botId, first.botId);
  assert.deepEqual(a.marketTransactions().transactions, []);
});

test('persisted intent after host side effect blocks retries and uninstall across restart', async t => {
  const h = transactionHarness(t, 'interrupted');
  const svc = h.make();
  const real = svc.importBundle;
  svc.importBundle = async bundle => { await real(bundle); throw new Error('process exited before report'); };
  await assert.rejects(svc.installTemplate(request), reconcile);
  assert.equal(h.calls(), 1);
  assert.equal(svc.marketTransactions().transactions[0].status, 'importing');
  const restart = h.make();
  await assert.rejects(restart.installTemplate(request), reconcile);
  assert.throws(() => restart.installStatus(), reconcile);
  assert.throws(() => restart.uninstall(request), reconcile);
  assert.equal(h.calls(), 1);
  assert.equal(restart.receipts().installs.length, 0);
});

test('intent written before import survives an exit before host invocation without replay', async t => {
  const h = transactionHarness(t, 'intent-exit');
  const svc = h.make(), write = svc.marketWrite.bind(svc);
  svc.marketWrite = (file, value) => { write(file, value); if (file === svc.transactionFile) throw new Error('exit after intent'); };
  await assert.rejects(svc.installTemplate(request), /exit after intent/);
  assert.equal(h.calls(), 0);
  await assert.rejects(h.make().installTemplate(request), reconcile);
  assert.equal(h.calls(), 0, 'unknown import boundary must not be replayed');
});

test('receipt failure recovers durable confirmed mapping after restart without import', async t => {
  const h = transactionHarness(t, 'receipt-failure');
  const svc = h.make(), write = svc.marketWrite.bind(svc);
  svc.marketWrite = (file, value) => { if (file === svc.receiptFile) throw new Error('receipt EIO'); return write(file, value); };
  await assert.rejects(svc.installTemplate(request), reconcile);
  assert.equal(svc.receipts().installs.length, 0);
  const journal = svc.marketTransactions().transactions[0];
  assert.equal(journal.status, 'confirmed');
  assert.equal(journal.rows[0].botId, 'host-actual-1-0');
  const restart = h.make();
  const status = restart.installStatus();
  assert.equal(status[0].botId, 'host-actual-1-0');
  assert.equal(status[0].botAlive, true);
  const retried = await restart.installTemplate(request);
  assert.equal(retried.alreadyInstalled, true);
  assert.equal(h.calls(), 1);
});

test('failure to persist confirmed mapping remains ambiguous and never guesses by bot name', async t => {
  const h = transactionHarness(t, 'mapping-failure');
  const svc = h.make(), write = svc.marketWrite.bind(svc);
  svc.marketWrite = (file, value) => {
    if (file === svc.transactionFile && value.transactions.some(tx => tx.status === 'confirmed')) throw new Error('mapping EIO');
    return write(file, value);
  };
  await assert.rejects(svc.installTemplate(request), reconcile);
  assert.equal(h.bots().length, 2, 'host committed actual Bot');
  assert.equal(svc.marketTransactions().transactions[0].status, 'importing');
  await assert.rejects(h.make().installTemplate(request), reconcile);
  assert.equal(h.calls(), 1);
});

test('intent persistence failure before rename does not import and can safely retry', async t => {
  const h = transactionHarness(t, 'intent-failure');
  const svc = h.make();
  svc.marketWrite = () => { throw new Error('disk unavailable'); };
  await assert.rejects(svc.installTemplate(request), /disk unavailable/);
  assert.equal(h.calls(), 0);
  assert.equal((await h.make().installTemplate(request)).botId, 'host-actual-1-0');
  assert.equal(h.calls(), 1);
});

test('confirmed mapping with missing actual Bot does not recreate it or claim installed', async t => {
  const h = transactionHarness(t, 'missing-confirmed');
  const svc = h.make(), write = svc.marketWrite.bind(svc);
  svc.marketWrite = (file, value) => { if (file === svc.receiptFile) throw new Error('receipt EIO'); return write(file, value); };
  await assert.rejects(svc.installTemplate(request), reconcile);
  h.bots().pop();
  const restart = h.make();
  assert.throws(() => restart.installStatus(), reconcile);
  await assert.rejects(restart.installTemplate(request), reconcile);
  assert.equal(h.calls(), 1);
});


test('receipt rename failure is recoverable and post-rename chmod error uses exact readback', async t => {
  const h = transactionHarness(t, 'filesystem-failure');
  const svc = h.make();
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => { if (to === svc.receiptFile) throw Object.assign(new Error('injected rename EIO'), { code: 'EIO' }); return rename(from, to); };
  try { await assert.rejects(svc.installTemplate(request), reconcile); }
  finally { fs.renameSync = rename; }
  assert.equal(svc.marketTransactions().transactions[0].status, 'confirmed');
  assert.equal(svc.receipts().installs.length, 0);
  const restart = h.make();
  const chmod = fs.chmodSync;
  fs.chmodSync = (file, mode) => { if (file === restart.receiptFile) throw Object.assign(new Error('post-rename chmod EIO'), { code: 'EIO' }); return chmod(file, mode); };
  try { assert.equal(restart.installStatus()[0].botId, 'host-actual-1-0'); }
  finally { fs.chmodSync = chmod; }
  assert.equal(h.calls(), 1);
  assert.equal((await h.make().installTemplate(request)).alreadyInstalled, true);
});

test('receipt committed before journal cleanup failure remains idempotent after restart', async t => {
  const h = transactionHarness(t, 'cleanup-failure');
  const svc = h.make(), write = svc.marketWrite.bind(svc);
  svc.marketWrite = (file, value) => { if (file === svc.transactionFile && !value.transactions.length) throw new Error('cleanup EIO'); return write(file, value); };
  await assert.rejects(svc.installTemplate(request), reconcile);
  assert.equal(svc.receipts().installs[0].botId, 'host-actual-1-0');
  const restart = h.make();
  const result = await restart.installTemplate(request);
  assert.equal(result.alreadyInstalled, true);
  assert.equal(h.calls(), 1);
  assert.deepEqual(restart.marketTransactions().transactions, []);
});


test('uninstall and source removal cannot erase coordination during an in-flight install', async t => {
  const h = transactionHarness(t, 'inflight');
  const svc = h.make();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const real = svc.importBundle;
  svc.importBundle = async bundle => { entered(); await gate; return real(bundle); };
  const installing = svc.installTemplate(request);
  await started;
  try {
    assert.throws(() => h.make().uninstall(request), e => e.code === 'MARKET_INSTALL_BUSY');
    assert.throws(() => h.make().remove('awesome-bot'), e => e.code === 'MARKET_INSTALL_BUSY');
  } finally { release(); }
  await installing;
  assert.equal(h.calls(), 1);
});


function deferredMarketStep() {
  let release, enter;
  const started = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  return { started, release: () => release(), wait: async () => { enter(); await gate; } };
}

test('closed market refuses installs at entry and queued work never imports after close', async t => {
  const h = transactionHarness(t, 'closed-entry');
  const svc = h.make(); svc.close();
  await assert.rejects(svc.installTemplate(request), e => e.code === 'MARKET_SOURCE_CLOSED');
  assert.equal(h.calls(), 0);
  assert.equal(fs.existsSync(svc.transactionFile), false);
});

test('close during deferred planning fences install before intent or import', async t => {
  const h = transactionHarness(t, 'closed-plan'), svc = h.make(), gate = deferredMarketStep();
  const realPlan = svc.planTemplate.bind(svc);
  svc.planTemplate = async req => { await gate.wait(); return realPlan(req); };
  const installing = svc.installTemplate(request);
  const queued = svc.installTemplate(request);
  // Attach handlers immediately: both failures are expected lifecycle results.
  const first = assert.rejects(installing, e => e.code === 'MARKET_SOURCE_CLOSED');
  const second = assert.rejects(queued, e => e.code === 'MARKET_SOURCE_CLOSED');
  await gate.started; svc.close(); gate.release(); await Promise.all([first, second]);
  assert.equal(h.calls(), 0);
  assert.equal(fs.existsSync(svc.transactionFile), false);
});

test('close during deferred install engine load fences import', async t => {
  const h = transactionHarness(t, 'closed-engine'), svc = h.make(), gate = deferredMarketStep();
  // Plan is already resolved, so defer exactly the installSerial engine await boundary.
  const plan = await svc.planTemplate(request), engine = await svc.eng();
  svc.planTemplate = async () => plan;
  svc.eng = async () => { await gate.wait(); return engine; };
  const installing = svc.installTemplate(request);
  const rejected = assert.rejects(installing, e => e.code === 'MARKET_SOURCE_CLOSED');
  await gate.started; svc.close(); gate.release(); await rejected;
  assert.equal(h.calls(), 0);
  assert.equal(fs.existsSync(svc.transactionFile), false);
});

test('close after import invocation still persists actual mapping and receipt without replay', async t => {
  const h = transactionHarness(t, 'closed-import'), svc = h.make(), gate = deferredMarketStep();
  const realImport = svc.importBundle;
  svc.importBundle = async bundle => { await gate.wait(); return realImport(bundle); };
  const installing = svc.installTemplate(request);
  await gate.started;
  assert.equal(svc.marketTransactions().transactions[0].status, 'importing');
  svc.close(); gate.release();
  const installed = await installing;
  assert.equal(installed.botId, 'host-actual-1-0');
  assert.equal(svc.receipts().installs[0].botId, installed.botId);
  assert.deepEqual(svc.marketTransactions().transactions, []);
  await assert.rejects(svc.installTemplate(request), e => e.code === 'MARKET_SOURCE_CLOSED');
  assert.equal((await h.make().installTemplate(request)).alreadyInstalled, true);
  assert.equal(h.calls(), 1);
});
