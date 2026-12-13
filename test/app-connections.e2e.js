'use strict';

// Real Electron, preload, main and disk. Owned fixtures never bind a channel,
// open an external link, call a model, or use the installed App's user profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { appAction, more, revealInspector } = require('./ui-helpers');

const { gracefulClose } = require('./org-chart-fixtures');
const { waitForProfileArchive, MARKER, PENDING } = require('../src/unified-workspace-profile');
const { verifyArchive } = require('../src/unified-workspace-recovery');
const { validateConsolidatedCandidate } = require('./consolidation-candidate-helper');
const { fingerprint } = require('../src/build-fingerprint');
const repo = path.resolve(__dirname, '..');
const appPath = process.argv[2] && path.resolve(process.argv[2]);
const out = process.env.OPENBOT_APPS_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-apps-evidence-'));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-apps-profile-'));
const primaryId = 'apps_primary', workerId = 'apps_worker';
const primaryName = '主脑<b>& "plain"';
const checks = [], errors = [], requests = [], screenshots = [], identities = [], sensitiveCalls = [];
let emptyProfile;
let app, page, failure, draftProfile, activeProfile;
let activeEmptyFixtureProof;
if (process.env.OPENBOT_APPS_EVIDENCE) { assert(path.isAbsolute(out)); fs.mkdirSync(out, { recursive: false, mode: 0o700 }); }
const sourceStart = fingerprint(repo);
const candidateIdentity = appPath ? validateConsolidatedCandidate(appPath, out, repo) : null;
if (appPath) { assert(process.env.OPENBOT_APPS_EVIDENCE, 'Packaged run requires a fresh explicit evidence directory'); assert(candidateIdentity, 'Package must pass exact candidate verification'); }
const teardown = [], profileArchives = [];
const sourceSealed = () => assert.deepEqual(fingerprint(repo), sourceStart, 'Product source changed during acceptance');
const candidateSealed = () => { sourceSealed(); if (appPath) assert.deepEqual(validateConsolidatedCandidate(appPath, out, repo), candidateIdentity); };
const isolatedRoot = fs.mkdtempSync('/private/tmp/ob-apps-env-');
const isolated = Object.fromEntries(Object.entries({ HOME: 'home', CODEX_HOME: 'codex', XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'share', XDG_CACHE_HOME: 'cache', XDG_STATE_HOME: 'state', CLAUDE_CONFIG_DIR: 'claude', KIMI_HOME: 'kimi', TMPDIR: 'tmp' }).map(([key, dir]) => [key, path.join(isolatedRoot, dir)]));
for (const directory of Object.values(isolated)) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

function fixture(id, name) {
  return { id, name, avatar: 'pal-sprout', color: '#5b8cff', model: 'grok-4',
    temperature: .7, toolsEnabled: false, containerEnabled: false, permissionRevision: 0,
    executionLocation: 'local', providerId: '', harness: '', agent: null, persona: 'Owned application-connections fixture.',
    messages: [{ id: id + '_user', role: 'user', text: '保留这段历史。', ts: 1700000000000 },
      { id: id + '_bot', role: 'bot', text: '这是已有消息，不应触发重放。', ts: 1700000001000 }],
    files: [], skills: [], channels: { telegram: { connected: false, token: '' } },
    memory: { profile: '保持原有记忆。', journal: [] } };
}
const bots = [fixture(workerId, '应用页伙伴'), fixture(primaryId, primaryName)];
assert.equal(new Store(profile).save({ bots, activeId: workerId, primaryBotId: primaryId,
  orgMinimal: false, configOpen: false, view: 'chat', shared: { files: [], skills: [] } }).ok, true);
// An inert, owned node credential with no URL proves that reading the page does
// not rewrite credentials. Telegram has no token, and cannot start polling.
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({
  node: { url: '', token: 'OWNED_INERT_APPS_FIXTURE_NO_ENDPOINT' }, device: 'Owned apps fixture'
}, null, 2) + '\n', { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'secrets.json'), '{}\n', { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'channels.json'), '{"version":1,"bots":{}}\n', { mode: 0o600 });
const credentialFiles = ['config.json', 'secrets.json', 'channels.json'];
const credentialBytes = credentialFiles.map(file => fs.readFileSync(path.join(profile, file)));
const originalHistory = bots.map(bot => ({ id: bot.id, messages: bot.messages, memory: bot.memory }));

const env = { ...isolated, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', TZ: process.env.TZ || 'UTC', OPENBOT_NO_FOREGROUND: process.env.OPENBOT_NO_FOREGROUND || '1' };
env.OPENBOT_USERDATA = profile;
const saved = () => JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8'));
const apps = () => page.locator('#set-panel-apps');
const telegram = () => page.locator('button#apps-telegram, #apps-telegram button');
function check(name, condition) {
  assert.ok(condition, name);
  checks.push({ name, ok: true });
  console.log('PASS | ' + name);
}
async function until(fn, label) {
  const end = Date.now() + 6000;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise(resolve => setTimeout(resolve, 35));
  }
  throw new Error('Timeout: ' + label);
}
async function shot(name) {
  await page.screenshot({ path: path.join(out, name + '.png') });
  screenshots.push(name + '.png');
}
async function launch(targetProfile = profile) {
  candidateSealed(); activeProfile = targetProfile;
  activeEmptyFixtureProof = null;
  if (targetProfile === emptyProfile) {
    // Only this freshly created, zero-Bot fixture can legitimately quit before
    // the lazy workspace service creates a database. Retain its launch evidence.
    assert.deepEqual(fs.readdirSync(targetProfile), ['bots.json']);
    const initial = JSON.parse(fs.readFileSync(path.join(targetProfile, 'bots.json'), 'utf8'));
    assert.deepEqual(initial.bots, []);
    assert.equal(initial.activeId, null); assert.equal(initial.primaryBotId, null);
    assert.equal(fs.existsSync(targetProfile + '.unified-recovery'), false);
    activeEmptyFixtureProof = { emptyOwnedFixture: true, initialBotCount: 0,
      workspaceAbsentBeforeLaunch: true, pendingAbsentBeforeLaunch: true, markerAbsentBeforeLaunch: true };
  }
  app = await _electron.launch({
    executablePath: appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : require('electron'),
    args: appPath ? ['--use-mock-keychain'] : [repo, '--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver'], cwd: repo, env: { ...env, OPENBOT_USERDATA: targetProfile }, timeout: 45000
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await page.locator('#btn-settings').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const identity = await app.evaluate(({ app }) => ({ packaged: app.isPackaged,
    appPath: app.getAppPath(), userData: app.getPath('userData'), version: app.getVersion() }));
  assert.equal(identity.userData, targetProfile);
  assert.equal(identity.packaged, Boolean(appPath));
  assert.equal(identity.appPath, appPath ? path.join(appPath, 'Contents/Resources/app.asar') : repo);
  if (candidateIdentity) assert.equal(identity.version, candidateIdentity.version);
  const info = await page.evaluate(() => window.grokbot.info());
  assert.equal(info.runtime?.build.scope, 'desktop-source-v1');
  assert.equal(info.runtime.build.status, appPath ? 'manifest-recorded' : 'source-snapshot');
  assert.match(info.runtime.build.sourceSha256, /^[a-f0-9]{64}$/);
  assert.equal(info.runtime.build.sourceSha256, sourceStart.sourceSha256);
  identity.build = { scope: info.runtime.build.scope, status: info.runtime.build.status,
    sourceSha256: info.runtime.build.sourceSha256 };
  identities.push(identity);
  assert.equal((await page.evaluate(() => window.grokbot.getConfig())).hasKey, false);
  // Observe the existing main handlers without replacing their behavior or the
  // preload bridge. An accidental channel/action request remains a test failure.
  await app.evaluate(({ ipcMain }) => {
    global.__appsAcceptanceCalls = [];
    const channels = ['channel:bind', 'channel:unbind', 'channel:probe', 'channel:set-access',
      'llm:chat', 'llm:test', 'llm:summarize', 'task:dispatch', 'screen:open',
      'node:test', 'node:execution-connect', 'config:set', 'config:profile-upsert', 'node:set'];
    for (const channel of channels) {
      const handler = ipcMain._invokeHandlers.get(channel);
      if (!handler) throw new Error('Missing main IPC handler: ' + channel);
      ipcMain._invokeHandlers.set(channel, (...args) => {
        global.__appsAcceptanceCalls.push(channel);
        return handler(...args);
      });
    }
  });
}
async function closeApp() {
  if (!app) return;
  const closing = app, home = activeProfile; app = null; page = null;
  const emptyFixtureProof = activeEmptyFixtureProof;
  const workspacePath = path.join(home, 'unified-workspace');
  const pendingPath = path.join(home + '.unified-recovery', PENDING);
  const workspaceAbsentBeforeQuit = !fs.existsSync(workspacePath);
  const pendingAbsentBeforeQuit = !fs.existsSync(pendingPath);
  let observationError;
  try { sensitiveCalls.push(...await closing.evaluate(() => global.__appsAcceptanceCalls || [])); }
  catch (error) { observationError = error; }
  try {
    const quitProof = await gracefulClose(closing, out, { timeoutMs: 60000 });
    teardown.push(quitProof);
    const startedAt = new Date().toISOString();
    try { const result = await waitForProfileArchive({ home, archiveRoot: home + '.unified-recovery', timeoutMs: 30000 });
      let unusedProof;
      if (result.status === 'unused') {
        assert(emptyFixtureProof, 'Only the fresh empty owned fixture may have an unused workspace');
        assert.equal(quitProof.graceful, true); assert.equal(quitProof.exitCode, 0); assert.equal(quitProof.signalCode, null);
        assert(workspaceAbsentBeforeQuit && !fs.existsSync(workspacePath), 'Unused workspace must be absent before and after normal quit');
        assert(pendingAbsentBeforeQuit && !fs.existsSync(pendingPath), 'Unused workspace must have no shutdown lease before or after quit');
        const marker = JSON.parse(fs.readFileSync(path.join(home, MARKER), 'utf8'));
        assert.equal(marker.schema, 'openbot.unified-profile/1');
        assert.deepEqual(marker.originalBusinessEntries, ['bots.json']);
        assert.equal(path.dirname(marker.preUpgradeArchive), home + '.unified-recovery');
        const startupArchive = await verifyArchive({ archiveDirectory: marker.preUpgradeArchive });
        assert.equal(startupArchive.valid, true); assert.equal(startupArchive.kind, 'backup');
        const helperCommand = '--archive-after-exit ' + home + ' ' + home + '.unified-recovery ';
        const helpers = execFileSync('/bin/ps', ['-ww', '-axo', 'pid=,command='], { encoding: 'utf8' })
          .split('\n').filter(line => line.includes(helperCommand));
        assert.deepEqual(helpers, [], 'Unused owned profile must have no archive helper');
        unusedProof = { ...emptyFixtureProof, startupArchiveVerified: true, startupArchive,
          workspaceAbsentBeforeAndAfterQuit: true, pendingAbsentBeforeAndAfterQuit: true,
          helperAbsent: true, normalExit: { pid: quitProof.pid, code: quitProof.exitCode, signal: quitProof.signalCode } };
      } else if (appPath) assert.equal(result.status, 'complete');
      profileArchives.push({ ok: true, home, startedAt, finishedAt: new Date().toISOString(), helperAbsent: true, result, ...(unusedProof ? { unusedProof } : {}) });
    } catch (error) { profileArchives.push({ ok: false, home, startedAt, code: error.code, message: error.message }); throw error; }
  } catch (error) { if (error.quitProof) teardown.push(error.quitProof); throw error; }
  if (observationError) throw observationError;
}
async function openApps() {
  await appAction(page, '#btn-settings');
  await page.locator('#set-mask').waitFor({ state: 'visible' });
  await page.locator('#set-tab-apps').click();
  await apps().waitFor({ state: 'visible' });
}
async function openChannels() {
  await appAction(page, '#btn-settings');
  await page.locator('#set-mask').waitFor({ state: 'visible' });
  await page.locator('#set-tab-channels').click();
  await apps().waitFor({ state: 'visible' });
}
async function selectBot(id) {
  const button = page.locator('.bot-item[data-id="' + id + '"] .bot-select');
  await button.focus();
  await button.press('Enter');
}
function credentialsUnchanged() {
  return credentialFiles.every((file, index) => fs.readFileSync(path.join(profile, file)).equals(credentialBytes[index]));
}
function historyUnchanged() {
  return JSON.stringify(saved().bots.map(bot => ({ id: bot.id, messages: bot.messages, memory: bot.memory }))) === JSON.stringify(originalHistory);
}

async function run() {
  await launch();
  await appAction(page, '#btn-settings');
  check('Ordinary sidebar settings exposes a real Application Connections tab and associated panel',
    await page.locator('#set-tab-apps').isVisible() &&
    await page.locator('#set-tab-apps').getAttribute('role') === 'tab' &&
    await page.locator('#set-tab-apps').getAttribute('aria-controls') === 'set-panel-apps' &&
    await apps().getAttribute('aria-labelledby') === 'set-tab-apps');
  await page.locator('#set-tab-apps').click();
  const grid = apps().locator('.apps-grid');
  const cardTypes = await grid.locator('.apps-card[data-app]').evaluateAll(cards => cards.map(card => card.dataset.app).sort());
  const expectedCardTypes = ['telegram','weixin','feishu','aliyundrive','baidu-netdisk','quark-drive'].sort();
  check('Slimmed service grid cards preserve live channels and web-backed netdisks without placeholder clutter',
    JSON.stringify(cardTypes) === JSON.stringify(expectedCardTypes) && new Set(cardTypes).size === 6 &&
    await grid.getAttribute('data-catalog-hidden-count') === '21' &&
    await page.locator('#apps-primary-name').textContent() === primaryName &&
    saved().primaryBotId === primaryId && saved().activeId === workerId);
  await until(() => apps().locator('.apps-card img.app-connection-logo').evaluateAll(images =>
    images.length === 6 && images.every(image => image.complete && image.naturalWidth > 0)), 'all local application logos decode');
  const logos = await apps().locator('.apps-card img.app-connection-logo').evaluateAll(images => images.map(image => ({
    source: image.getAttribute('src'), alt: image.getAttribute('alt'), width: image.naturalWidth, height: image.naturalHeight
  })));
  check('Each application has its own locally loaded recognizable logo with a nonempty image alternative',
    new Set(logos.map(logo => logo.source)).size === 6 && logos.every(logo =>
      /^assets\/app-logos\/[a-z0-9-]+\.(?:svg|png)$/.test(logo.source) && logo.alt && logo.width > 0 && logo.height > 0));
  const planned = apps().locator('.apps-catalog-card');
  check('The three web-backed planned netdisk integrations state pending availability and offer guidance without fake authorization',
    await planned.count() === 3 && await planned.locator('button, input').count() === 0 &&
    await planned.locator('.apps-status').evaluateAll(statuses => statuses.every(status => status.textContent === '待接入')) &&
    await planned.locator('.apps-guide').count() === 3 && await planned.locator('a.apps-developer-link').count() === 3 &&
    (await app.evaluate(() => global.__appsAcceptanceCalls)).length === 0);
  const netdiskLinks = await planned.locator('.apps-web-link').evaluateAll(links => links.map(link => ({
    id: link.closest('[data-app]').dataset.app, href: link.getAttribute('href'), target: link.target,
    rel: link.rel, label: link.getAttribute('aria-label')
  })));
  check('Chinese netdisks expose their exact official web pages without treating browser access as file authorization',
    JSON.stringify(netdiskLinks.map(link => [link.id, link.href])) === JSON.stringify([
      ['aliyundrive', 'https://www.alipan.com/'], ['baidu-netdisk', 'https://pan.baidu.com/'], ['quark-drive', 'https://pan.quark.cn/']
    ]) && netdiskLinks.every(link => link.target === '_blank' && /noopener/.test(link.rel) && /外部浏览器/.test(link.label)) &&
    await apps().locator('[data-category="网盘"]').count() === 3 &&
    await apps().locator('[data-app="quark-drive"] .apps-developer-link').getAttribute('href') === 'https://www.quark.cn/documents/help/quark-drive-skill');
  check('The primary name is rendered literally as plain text with no injected markup',
    await page.locator('#apps-primary-name').textContent() === primaryName &&
    await page.locator('#apps-primary-name b, #apps-primary-name img, #apps-primary-name script').count() === 0);
  await page.locator('#set-tab-channels').click();
  check('Unbound Telegram reports its real state and global settings contains no duplicate channel controls',
    /未绑定|未连接/.test(await page.locator('#apps-telegram-status').innerText()) &&
    /连接/.test(await telegram().innerText()) && await telegram().isEnabled() &&
    await apps().locator('#ch-telegram, #ch-tg-ids, #ch-tg-connect').count() === 0 &&
    await page.locator('#ch-telegram').count() === 1);
  const weixinCard = apps().locator('[data-app="weixin"]'), feishuCard = apps().locator('[data-app="feishu"]');
  check('Weixin retains its node guide and Feishu exposes an unconnected native setup without credentials',
    /自建节点/.test(await weixinCard.innerText()) &&
    !/已连接|Connected/.test(await page.locator('#feishu-status').innerText()) &&
    await weixinCard.locator('button').count() === 0 &&
    await page.locator('#feishu-save').count() === 1 && await page.locator('#feishu-app-secret').inputValue() === '' &&
    await page.locator('#apps-weixin-guide').getAttribute('open') === null &&
    await page.locator('#feishu-guide').getAttribute('open') === null);
  await shot('apps-light');
  await page.locator('#set-close').click();
  const draft = '无需连接也可以关闭应用页。';
  await page.locator('#chat-input').fill(draft);
  await openApps();
  await page.locator('#set-close').click();
  check('The page closes without configuring a channel, preserves the draft and restores its sidebar trigger',
    await page.locator('#set-mask').isHidden() && await page.locator('#chat-input').inputValue() === draft &&
    await page.locator('#btn-settings').evaluate(element => document.activeElement === element) && credentialsUnchanged());
  await page.locator('#chat-input').fill('');

  await openApps();
  await page.locator('#set-tab-apps').focus();
  await page.keyboard.press('Home');
  const tabs = await page.locator('[data-settings-tab]').evaluateAll(items => items.map(item => item.id));
  const keyboardVisited = [];
  for (let index = 0; index < tabs.length; index++) {
    keyboardVisited.push(await page.evaluate(() => document.activeElement.id));
    const selected = page.locator('[data-settings-tab][aria-selected="true"]');
    assert.equal(await selected.count(), 1);
    assert.equal(await selected.evaluate(element => document.activeElement === element), true);
    await page.keyboard.press('ArrowDown');
  }
  await page.keyboard.press('End');
  check('Application Connections participates in the existing keyboard tab order, selection and Home/End navigation',
    JSON.stringify(keyboardVisited) === JSON.stringify(tabs) && keyboardVisited.includes('set-tab-apps') &&
    await page.locator('#' + tabs.at(-1)).evaluate(element => document.activeElement === element));

  await page.locator('#set-search').fill('apps');
  await page.locator('#set-search-list button').first().waitFor();
  await page.locator('#set-search').press('ArrowDown');
  await page.keyboard.press('Enter');
  check('Searching apps finds the application page through the real keyboard search-result path',
    await apps().isVisible() && await page.locator('#set-tab-apps').getAttribute('aria-selected') === 'true' &&
    await page.locator('#set-search').inputValue() === '');
  await page.locator('#set-search').fill('网盘');
  check('Searching netdisks finds all three mounted web-backed cloud drives through the existing settings search',
    await page.locator('#set-search-list button').count() === 3);
  await page.locator('#set-search').fill('百度云');
  await page.locator('#set-search-list button').filter({ hasText: '百度网盘' }).click();
  await page.keyboard.press('Enter');
  check('The familiar Baidu Cloud search name focuses the real disclosure and shows the unavailable file-access boundary',
    await page.locator('#apps-baidu-netdisk-guide').getAttribute('open') !== null &&
    /暂不能搜索、下载或上传/.test(await page.locator('#apps-baidu-netdisk-guide').innerText()) &&
    (await app.evaluate(() => global.__appsAcceptanceCalls)).length === 0 && credentialsUnchanged());
  await page.locator('#set-search').fill('飞书');
  await page.locator('#set-search-list button').filter({ hasText: '飞书' }).first().click();
  check('Searching Feishu focuses the native connection selector without connecting or exposing credentials',
    await apps().isVisible() &&
    await page.locator('#feishu-connection-list').evaluate(element => document.activeElement === element) &&
    await page.locator('#feishu-app-secret').inputValue() === '' &&
    (await page.evaluate(() => window.grokbot.feishuStatus())).connections.length === 0);
  await page.locator('#apps-weixin-open').focus();
  await page.keyboard.press('Enter');
  check('The Weixin disclosure opens an actual self-host guide with no credential or access-list write',
    await page.locator('#apps-weixin-guide').getAttribute('open') !== null &&
    /节点/.test(await page.locator('#apps-weixin-guide').innerText()) && credentialsUnchanged() &&
    (await app.evaluate(() => global.__appsAcceptanceCalls)).length === 0);
  await page.locator('#set-search').fill('飞书');
  await page.locator('#set-search').press('Escape');
  const searchCleared = await page.locator('#set-search').inputValue() === '' && await apps().isVisible();
  await page.keyboard.press('Escape');
  check('Escape clears a search first, then closes settings and returns keyboard focus to the sidebar',
    searchCleared && await page.locator('#set-mask').isHidden() &&
    await page.locator('#btn-settings').evaluate(element => document.activeElement === element));

  // Exercise the Jarvis More entrance as well as the ordinary sidebar entrance.
  await more(page, '#btn-jarvis-toggle');
  await page.locator('#sidebar').waitFor({ state: 'hidden' });
  await openApps();
  await page.locator('#set-close').click();
  check('Jarvis More opens Application Connections and closing restores the visible More trigger',
    await page.locator('#sidebar').isHidden() && await page.locator('#set-mask').isHidden() &&
    await page.locator('#btn-more').evaluate(element => document.activeElement === element));
  await more(page, '#btn-jarvis-toggle');
  await selectBot(workerId);
  await openChannels();
  await telegram().click();
  await page.locator('#ch-telegram').waitFor({ state: 'visible' });
  await until(() => saved().activeId === primaryId, 'Telegram route selects the primary Bot');
  check('Telegram opens the primary Bot existing advanced channel editor and focuses its original empty token field',
    await page.locator('#set-mask').isHidden() && await page.locator('#cfg-name').inputValue() === primaryName &&
    await page.locator('#inspector-advanced-toggle').getAttribute('aria-expanded') === 'true' &&
    await page.locator('#inspector-advanced').isVisible() && await page.locator('#ch-telegram').count() === 1 &&
    await page.locator('#ch-telegram').inputValue() === '' &&
    await page.locator('#ch-telegram').evaluate(element => document.activeElement === element) &&
    (await app.evaluate(() => global.__appsAcceptanceCalls)).length === 0 && credentialsUnchanged());

  await more(page, '#btn-jarvis-toggle');
  await more(page, '#menu-chat-focus');
  assert.equal(await page.locator('body').getAttribute('data-chat-focus'), 'true');
  await page.locator('#btn-more').click();
  assert.equal(await page.locator('#menu-chat-focus').innerText(), '退出专注');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#config-panel').isHidden(), true);
  await appAction(page, '#btn-settings');
  await page.locator('#set-tab-channels').click();
  await telegram().click();
  await page.locator('#ch-telegram').waitFor({ state: 'visible' });
  check('Focused conversation Settings-to-Apps Telegram exits focus and reveals the original primary advanced channel editor',
    await page.locator('body').getAttribute('data-chat-focus') === 'false' &&
    await page.locator('#btn-more').getAttribute('aria-expanded') === 'false' &&
    await page.locator('#set-mask').isHidden() && await page.locator('#config-panel').isVisible() &&
    await page.locator('#cfg-name').inputValue() === primaryName && saved().activeId === primaryId &&
    await page.locator('#inspector-advanced-toggle').getAttribute('aria-expanded') === 'true' &&
    await page.locator('#inspector-advanced').isVisible() && await page.locator('#ch-telegram').count() === 1 &&
    await page.locator('#ch-telegram').inputValue() === '' &&
    await page.locator('#ch-telegram').evaluate(element => document.activeElement === element) &&
    (await app.evaluate(() => global.__appsAcceptanceCalls)).length === 0 &&
    requests.length === 0 && credentialsUnchanged());
  await shot('apps-focused-telegram-route');
  await more(page, '#btn-jarvis-toggle');

  await closeApp();
  await launch();
  await openChannels();
  await page.emulateMedia({ colorScheme: 'dark' });
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1024, 780));
  await shot('apps-compact-dark');
  check('Cold restart preserves both histories, memories, primary identity and credential bytes without claiming a connection',
    historyUnchanged() && credentialsUnchanged() && saved().primaryBotId === primaryId &&
    await page.locator('#apps-primary-name').textContent() === primaryName &&
    /未绑定|未连接/.test(await page.locator('#apps-telegram-status').innerText()) &&
    identities.length === 2 && identities[0].build.sourceSha256 === identities[1].build.sourceSha256);

  // Existing workspace identity is protected; empty-state coverage owns another profile.
  await page.locator('#set-close').click();
  await selectBot(primaryId); await revealInspector(page, '#btn-del');
  await page.locator('#btn-del').click(); await page.locator('#del-yes').click();
  const protectedState = await page.evaluate(() => window.grokbot.loadState());
  assert.equal(protectedState.primaryBotId, primaryId);
  assert(protectedState.bots.some(bot => bot.id === primaryId));
  check('Workspace-bound primary deletion is rejected and retains its identity', saved().primaryBotId === primaryId && saved().bots.some(bot => bot.id === primaryId));
  await closeApp();
  emptyProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-apps-empty-profile-'));
  assert.equal(new Store(emptyProfile).save({ bots: [], activeId: null, primaryBotId: null, orgMinimal: false, configOpen: false, view: 'chat', shared: { files: [], skills: [] } }).ok, true);
  await launch(emptyProfile);
  await openChannels();
  const seededState = JSON.parse(fs.readFileSync(path.join(emptyProfile, 'bots.json'), 'utf8'));
  const seededBot = seededState.bots[0];
  const validDefault = seededState.bots.length === 1 && seededBot.name === '我的 OpenBot' && seededBot.avatar === 'pal-peek' && seededBot.toolsEnabled === false && seededBot.messages.length === 0 && seededState.primaryBotId === seededBot.id;
  const defaultConfigurable = await apps().locator('.apps-empty').isHidden() && !await telegram().isDisabled() && /未绑定|未连接/.test(await page.locator('#apps-telegram-status').innerText());
  const screens = await page.evaluate(() => window.grokbot.screenList());
  const tasks = await page.evaluate(() => window.grokbot.listTasks());
  const calls = [...sensitiveCalls, ...await app.evaluate(() => global.__appsAcceptanceCalls)];
  check('Empty owned startup creates the exact default primary, leaves Telegram configurable but offline, and starts no channel, model, task or screen',
    validDefault && defaultConfigurable && screens.length === 0 && tasks.tasks.length === 0 &&
    calls.length === 0 && errors.length === 0 && requests.length === 0 && credentialsUnchanged());
  await shot('apps-default-primary');

  // A second isolated cold-start fixture exercises the legacy connected mirror
  // without any Telegram token. The real hub stays offline with an empty list.
  await closeApp();
  draftProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-apps-draft-profile-'));
  const draftBot = fixture(primaryId, '访问名单草稿夹具');
  draftBot.channels.telegram = { connected: true, username: 'owned_offline_fixture' };
  assert.equal(new Store(draftProfile).save({ bots: [draftBot], activeId: primaryId, primaryBotId: primaryId,
    orgMinimal: false, configOpen: false, view: 'chat', shared: { files: [], skills: [] } }).ok, true);
  fs.writeFileSync(path.join(draftProfile, 'secrets.json'), '{}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(draftProfile, 'channels.json'), JSON.stringify({ version: 1,
    bots: { [primaryId]: { offset: 0, info: null, chats: {}, allowedChatIds: [] } } }) + '\n', { mode: 0o600 });
  const channelsBefore = fs.readFileSync(path.join(draftProfile, 'channels.json'));
  await launch(draftProfile);
  await revealInspector(page, '#ch-tg-ids');
  // This real preload/main read also lets the earlier renderConfig read settle
  // before the user starts typing. No handler, DOM, or cache is replaced.
  assert.deepEqual(await page.evaluate(id => window.grokbot.getChannelAccess(id), primaryId),
    { ok: true, allowedChatIds: [] });
  await until(async () => await page.locator('#ch-tg-ids').inputValue() === '', 'empty fixture access list');
  const unsavedIds = '123456789, -100987654321';
  await page.locator('#ch-tg-ids').fill(unsavedIds);
  const accessStatus = await page.locator('#ch-tg-access-status').textContent();
  await openChannels();
  const actualAccess = await page.evaluate(id => window.grokbot.getChannelAccess(id), primaryId);
  await page.locator('#set-close').click();
  check('Refreshing Application Connections preserves the original unsaved Telegram access-list draft and status',
    await page.locator('#ch-tg-ids').isVisible() &&
    await page.locator('#ch-tg-ids').inputValue() === unsavedIds &&
    await page.locator('#ch-tg-access-status').textContent() === accessStatus &&
    actualAccess.ok === true && actualAccess.allowedChatIds.length === 0 &&
    fs.readFileSync(path.join(draftProfile, 'channels.json')).equals(channelsBefore) &&
    fs.readFileSync(path.join(draftProfile, 'secrets.json'), 'utf8') === '{}\n' &&
    (await app.evaluate(() => global.__appsAcceptanceCalls)).length === 0 &&
    errors.length === 0 && requests.length === 0);
  await shot('apps-preserved-access-draft');
}

(async () => {
  try { await run(); }
  catch (error) {
    failure = error;
    console.error(error.stack);
    if (page) await shot('failure').catch(() => {});
  } finally {
    try { await closeApp(); candidateSealed(); } catch (error) { failure ||= error; }
    try { if (!failure) {
      for (const home of [profile, emptyProfile, draftProfile].filter(Boolean)) {
        assert(profileArchives.some(proof => proof.ok && proof.home === home && proof.helperAbsent));
        fs.rmSync(home, { recursive: true });
      }
      fs.rmSync(isolatedRoot, { recursive: true });
    } } catch (error) { failure ||= error; }
    const receipt = { ok: !failure, sourceSha256: sourceStart.sourceSha256, candidateIdentity, packaged: Boolean(appPath), normalQuit: teardown, profileArchives, at: new Date().toISOString(), sourceRoot: repo, selectedApp: appPath || null,
      environment: 'Real isolated Electron DOM/preload/main/disk; owned inert fixtures; no Telegram token or model API key',
      identities, temporaryProfileRemoved: (!emptyProfile || !fs.existsSync(emptyProfile)) && !fs.existsSync(profile) && (!draftProfile || !fs.existsSync(draftProfile)), passed: checks.length, failed: failure ? 1 : 0,
      checks, errors, requests, sensitiveCalls, screenshots,
      limitation: 'No-Bot startup is unreachable under current ensureData/primary invariants; the package verifies protected primary plus default initialization. ' + 'No third-party OAuth, real channel connectivity, or packet-capture claim. Screenshot visual acceptance belongs to CX Luna.' };
    if (failure) receipt.failure = failure.message;
    fs.writeFileSync(path.join(out, 'app-connections-verification.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(checks.length + (failure ? ' checks passed before failure' : '/' + checks.length + ' passed'));
    if (failure) process.exitCode = 1;
  }
})();
