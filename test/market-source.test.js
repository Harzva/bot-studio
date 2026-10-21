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

test('import rejection or id mismatch leaves no receipt', async () => {
  const dir = tmpDir('reject');
  let bots = [{ id: 'main', name: '主脑' }];
  const svc = new MarketSourceService({ dir, engineRoot: ENGINE, appVersion: '0.10.24',
    getBots: () => bots, fetchImpl: fixtureFetch,
    importBundle: () => ({ ok: false, message: '配置包无效' }), now: () => '2026-10-21T00:00:00.000Z' });
  seedSources(dir, [{ id: 'awesome-bot', url: FIXTURE_URL, label: '本地测试源', builtin: true, enabled: true }]);
  await assert.rejects(() => svc.installTemplate({ entryId: 'awesome/supervisor' }), /宿主导入未完成/);
  assert.equal(svc.receipts().installs.length, 0);

  const dir2 = tmpDir('mismatch');
  let bots2 = [{ id: 'main', name: '主脑' }];
  const svc2 = new MarketSourceService({ dir: dir2, engineRoot: ENGINE, appVersion: '0.10.24',
    getBots: () => bots2, fetchImpl: fixtureFetch,
    importBundle: () => ({ ok: true, report: { added: [], renamed: [] } }), now: () => '2026-10-21T00:00:00.000Z' });
  seedSources(dir2, [{ id: 'awesome-bot', url: FIXTURE_URL, label: '本地测试源', builtin: true, enabled: true }]);
  await assert.rejects(() => svc2.installTemplate({ entryId: 'awesome/supervisor' }), /导入回报与实际 Bot 不一致/);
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
