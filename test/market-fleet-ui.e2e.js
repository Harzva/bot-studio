'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { until, gracefulClose } = require('./org-chart-fixtures');
const { revealInspector } = require('./ui-helpers');

const root = path.resolve(__dirname, '..');
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-fleet-market-evidence-')));
const appPath = process.env.OPENBOT_E2E_APP || '';
const harness = require('./full-integration-candidate-helper');
harness.validateFullIntegrationOutput(output);
const candidateIdentity = appPath ? harness.validateFullIntegrationCandidate(appPath, output, root) : null;
if (appPath) assert(candidateIdentity, 'Only the fixed verified full-integration candidate may run');
if (fs.existsSync(path.join(output, 'verification.json'))) throw new Error('Use a fresh evidence directory');
fs.mkdirSync(output, { recursive: true });
const { owned, profile, env } = harness.createIsolatedUiHome('openbot-fleet-market-owned-');
const archives = [];
const checks = [], exits = [], screenshots = [], errors = [], outbound = [], identities = [];
const transport = [];
const source = fingerprint(root);
let application, page, market, failure;
const email = 'market-closeout@example.invalid', password = 'Owned-Only-Example-2026';
const persona = '这是本机修改过的人设；市场升级与回退都必须保留这段文字。';
const record = name => { checks.push(name); console.log('PASS', name); };
const disk = () => JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8'));
const ledger = id => disk().marketInstalled.find(item => item.id === id);
const invoke = (method, input) => {
  if (method === 'marketPlan' || method === 'marketList') return application.evaluate(async ({ app }, { method, input }) => {
    const require = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json');
    const path = require('node:path'), root = app.getAppPath();
    const { MarketFleetService } = require(path.join(root, 'src/market-fleet-service'));
    const { Store } = require(path.join(root, 'src/store'));
    const service = new MarketFleetService({ root: path.join(root, 'vendor/fleet-market'),
      home: app.getPath('userData'), appVersion: app.getVersion(),
      getState: () => new Store(app.getPath('userData')).load(),
      commitState: () => { throw Error('Read-only package observation cannot commit'); } });
    return method === 'marketPlan' ? service.plan(input) : service.list();
  }, { method, input });
  return page.evaluate(({ method, input }) => window.grokbot[method](input), { method, input });
};
const shot = async (target, name) => {
  await target.screenshot({ path: path.join(output, name + '.png') });
  screenshots.push(name + '.png');
};

async function launch() {
  if (appPath) assert.deepEqual(harness.validateFullIntegrationCandidate(appPath, output, root), candidateIdentity);
  application = await _electron.launch({
    executablePath: appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : require('electron'),
    args: appPath ? [] : [root], cwd: root, env, timeout: 45000
  });
  page = await application.firstWindow();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) outbound.push(request.url()); });
  await page.locator('#btn-more').waitFor();
  const identity = await application.evaluate(({ app }) => ({
    appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged, version: app.getVersion()
  }));
  assert.equal(identity.userData, profile);
  assert.equal(identity.packaged, Boolean(appPath));
  assert.equal(identity.appPath, appPath ? path.join(appPath, 'Contents/Resources/app.asar') : root);
  const info = await invoke('info');
  identity.sourceSha256 = info.runtime.build.sourceSha256;
  assert.equal(identity.sourceSha256, source.sourceSha256);
  identities.push(identity);
}

async function openMarket() {
  const pending = application.waitForEvent('window');
  await page.locator('#btn-more').click();
  await page.locator('#btn-market').click();
  await page.locator('#ob-market-fleet-open').click();
  market = await pending;
  market.setDefaultTimeout(10000);
  market.on('pageerror', error => errors.push(error.message));
  await market.waitForURL(/http:\/\/127\.0\.0\.1:\d+\/login/);
  const preferences = await (await application.browserWindow(market)).evaluate(window => window.webContents.getLastWebPreferences());
  assert.equal(preferences.nodeIntegration, false);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.sandbox, true);
  assert(!preferences.preload);
  assert.equal(await market.evaluate(() => typeof window.grokbot), 'undefined');
  const denied = await fetch(new URL('/healthz', market.url()));
  assert.equal(denied.status, 403);
  await application.evaluate(() => {
    globalThis.__marketTransport = [];
    const http = process.getBuiltinModule('node:http');
    for (const handle of process._getActiveHandles()) {
      if (!(handle instanceof http.Server)) continue;
      handle.prependListener('request', req => {
        globalThis.__marketTransport.push({ method: req.method, path: new URL(req.url, 'http://127.0.0.1').pathname,
          host: req.headers.host, origin: req.headers.origin || '', capabilityLength: (req.headers['x-openbot-market-window'] || '').length });
      });
    }
  });
}

async function login() {
  await market.locator('#email').fill(email);
  await market.locator('#password').fill(password);
  await market.getByRole('button', { name: '登录', exact: true }).click();
  await market.locator('h1').filter({ hasText: '市场' }).waitFor();
}

async function appPage(id) {
  await market.locator('a[href="/"]').first().click();
  await market.locator('a[href="/app/' + encodeURIComponent(id) + '"]').first().click();
  await market.locator('form[action="/install"]').first().waitFor();
}

async function action(action, id, version) {
  const form = market.locator('form[action="/' + action + '"]')
    .filter({ has: market.locator('input[name="id"][value="' + id + '"]') })
    .filter({ has: market.locator('input[name="version"][value="' + version + '"]') }).first();
  await form.getByRole('button').click();
  await until(() => {
    const item = ledger(id);
    return item && item.version === version;
  }, action + ' actual desktop record');
  assert.equal(await market.locator('.msg.err').count(), 0);
}

async function close() {
  if (!application) return;
  transport.push(...await application.evaluate(() => globalThis.__marketTransport || []).catch(() => []));
  const pid = application.process().pid;
  exits.push(await gracefulClose(application, output, { timeoutMs: 60000 }));
  application = null; page = null; market = null;
  archives.push(await require('./unified-ui-archive-helper').preserveProfileArchive({ home: profile, output, pid }));
}

function writeResult() {
  fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({ ok: !failure, checks, exits, screenshots, identities, archives, candidateIdentity,
    sourceSha256: source.sourceSha256, errors, outbound, transport, owned, profileRemoved: !fs.existsSync(profile),
    fixture: { isolated: true, profile, account: email, providerRequests: 0 }, error: failure?.stack }, null, 2) + '\n', { mode: 0o600 });
}
(async () => {
  try {
    const bots = [
      { id: 'brain', name: '本机主脑', avatar: 'orbit', color: '#54bff3' },
      { id: 'bookkeeper', name: '原有记账伙伴', avatar: 'nook', color: '#a38af7' }
    ].map(bot => ({ ...bot, persona: '既有机器人，市场不能覆盖。', toolsEnabled: false,
      containerEnabled: false, messages: [], files: [], skills: [], channels: {},
      memory: { profile: '保留本机记忆', journal: [] }, createdAt: 1 }));
    assert(new Store(profile).save({ bots, activeId: 'brain', primaryBotId: 'brain',
      botMode: 'classic', view: 'chat', configOpen: false, shared: { skills: [], files: [] } }).ok);
    await launch();
    const before = disk();
    const plan = await invoke('marketPlan', { id: 'openbot/bookkeeper' });
    assert.equal(plan.ok, true); assert.equal(plan.bots.length, 1);
    assert.deepEqual(disk(), before);
    record('real packaged service plan succeeds without changing state');
    await openMarket();
    record('single market toolbar entry opens sandboxed market window; other loopback clients receive 403');
    await market.getByRole('link', { name: '还没有账号？注册' }).click();
    await market.locator('#email').fill(email);
    await market.locator('#displayName').fill('收尾验收账号');
    await market.locator('#password').fill(password);
    await market.locator('#password2').fill(password);
    await market.getByRole('button', { name: '创建账号', exact: true }).click();
    await login();
    await appPage('openbot/bookkeeper');
    await market.getByRole('button', { name: '安装到 OpenBot', exact: true }).click();
    await until(() => disk().bots.length === 3, 'installed Bot on disk');
    const installed = ledger('openbot/bookkeeper');
    assert.equal(installed.bots.length, 1);
    assert.notEqual(installed.bots[0].botId, 'bookkeeper');
    const bookId = installed.bots[0].botId;
    await page.locator('.bot-item[data-id="' + bookId + '"]').waitFor({ state: 'visible' });
    assert.deepEqual(disk().bots.find(bot => bot.id === 'bookkeeper'), before.bots.find(bot => bot.id === 'bookkeeper'));
    assert.equal(disk().bots.find(bot => bot.id === bookId).toolsEnabled, false);
    assert.equal(disk().bots.find(bot => bot.id === bookId).containerEnabled, false);
    record('market button imports a real collision-safe Fleet Bot; native list and durable ledger agree, grants stay false');
    await shot(market, 'market-installed');
    await shot(page, 'native-instance-visible');
    await market.getByRole('button', { name: '再次安装', exact: true }).first().click();
    await until(() => ledger('openbot/bookkeeper').times === 2, 'repeat install counted');
    assert.equal(disk().bots.length, 3);
    assert.equal(disk().marketInstalled.length, 1);
    record('repeat install increments times without duplicating the Bot or ledger record');
    await market.locator('a[href="/account"]').first().click();
    assert.match(await market.locator('main').innerText(), /openbot\/bookkeeper/);
    assert.match(await market.locator('main').innerText(), /1 个实例/);
    record('account My Apps shows the successful desktop record');
    await appPage('openbot/code-reviewer');
    await action('install', 'openbot/code-reviewer', '1.0.0');
    const reviewerId = ledger('openbot/code-reviewer').bots[0].botId;
    await page.locator('#ob-market > header').getByRole('button', { name: '关闭', exact: true }).click();
    await page.locator('.bot-item[data-id="' + reviewerId + '"] .bot-select').click();
    await revealInspector(page, '#cfg-persona');
    await page.locator('#cfg-persona').fill(persona);
    await page.locator('#cfg-name').click();
    await until(() => disk().bots.find(bot => bot.id === reviewerId).persona === persona, 'user persona edit saved');
    const editedRevision = disk().bots.find(bot => bot.id === reviewerId).settingsRevision;
    await action('upgrade', 'openbot/code-reviewer', '1.1.0');
    assert.equal(disk().bots.find(bot => bot.id === reviewerId).persona, persona);
    assert.equal(ledger('openbot/code-reviewer').bots[0].botId, reviewerId);
    assert(disk().bots.find(bot => bot.id === reviewerId).settingsRevision >= editedRevision);
    record('real UI upgrade changes version and preserves the user-edited persona and Bot identity');
    await market.locator('a[href="/account"]').first().click();
    await shot(market, 'account-upgraded');
    await action('rollback', 'openbot/code-reviewer', '1.0.0');
    assert.equal(disk().bots.find(bot => bot.id === reviewerId).persona, persona);
    record('account rollback action changes the actual Bot version without replacing local persona');
    await market.locator('a[href="/connections"]').first().click();
    const connectorIds = await market.locator('form[action="/connections"] input[name="id"]').evaluateAll(nodes => nodes.map(node => node.value).sort());
    assert.deepEqual(connectorIds, ['openbot/feishu', 'openbot/notion', 'openbot/wechat-mp']);
    await shot(market, 'connections-supported');
    await (await application.browserWindow(market)).evaluate(window => window.setSize(680, 800));
    await shot(market, 'connections-narrow');
    record('only Notion, Feishu and WeChat MP have real probe forms; unsupported connectors have none');
    const durable = disk().marketInstalled;
    await close();
    await launch();
    assert.deepEqual((await invoke('marketList')).installed, durable);
    await page.locator('.bot-item[data-id="' + reviewerId + '"]').waitFor({ state: 'visible' });
    await openMarket();
    await login();
    await market.locator('a[href="/account"]').first().click();
    assert.match(await market.locator('main').innerText(), /openbot\/code-reviewer/);
    assert.match(await market.locator('main').innerText(), /桌面已安装 2 个/);
    record('normal restart retains both native installations and account records; login session is renewed');
    assert.deepEqual(errors, []);
    assert.deepEqual(outbound, []);
    await close();
  } catch (error) {
    failure = error; writeResult();
    console.error(error.stack);
    if (market && !market.isClosed()) await shot(market, 'failure-market').catch(() => {});
    if (page && !page.isClosed()) await shot(page, 'failure-native').catch(() => {});
  } finally {
    writeResult();
    if (application) {
      try { await close(); } catch (error) { failure ||= error; console.error(error.message); }
    }
    try { assert.deepEqual(fingerprint(root), source); if (appPath) assert.deepEqual(harness.validateFullIntegrationCandidate(appPath, output, root), candidateIdentity); }
    catch (error) { failure ||= error; }
    writeResult();
    if (!failure && !application && archives.length && archives.every(receipt => receipt.ok) && exits.every(exit => exit.graceful)) {
      try { fs.rmSync(owned, { recursive: true, force: true }); } catch (error) { failure ||= error; }
    }
    writeResult();
    console.log(JSON.stringify({ ok: !failure, checks: checks.length, output }));
    if (failure) process.exitCode = 1;
  }
})();
