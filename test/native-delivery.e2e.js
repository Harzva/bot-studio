'use strict';

// Exercise the actual source or packaged UI with an owned, credential-free
// profile. No real account, model, channel, or cloud node is configured.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { more } = require('./ui-helpers');
const root = path.resolve(__dirname, '..');
const target = process.argv[2] && path.resolve(process.argv[2]);
const evidence = process.env.OPENBOT_DELIVERY_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-delivery-'));
fs.mkdirSync(evidence, { recursive: true });
const profile = fs.mkdtempSync(path.join(evidence, 'owned-profile-'));
const report = { checks: [], screenshots: [], errors: [], requests: [], identities: [], exits: [] };
const source = fingerprint(root);
let app, page, exit;
const bot = { id: 'delivery-brain', name: 'HarvisBrain', avatar: 'orbit', color: '#075bff',
  model: 'owned-no-provider', harness: 'legacy', toolsEnabled: false, containerEnabled: false,
  persona: '用户人设保留原文', messages: [{ role: 'user', text: '这段中文聊天保持原文。', ts: 1700000000000 }],
  files: [], skills: [], channels: {}, memory: { profile: '原始记忆', journal: [] } };
assert.equal(new Store(profile).save({ bots: [bot], activeId: bot.id, primaryBotId: bot.id,
  configOpen: false, botMode: 'all', view: 'chat' }).ok, true);
fs.writeFileSync(path.join(profile, 'config.json'), '{}\n');
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'dark', language: 'en' }));
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
env.OPENBOT_USERDATA = profile;
const check = text => report.checks.push(text);
async function shot(name) {
  await page.screenshot({ path: path.join(evidence, name + '.png'), animations: 'disabled' });
  report.screenshots.push(name + '.png');
}
async function launch() {
  app = await _electron.launch({ executablePath: target ? path.join(target, 'Contents/MacOS/OpenBot') : require('electron'),
    args: target ? [] : [root], cwd: root, env, timeout: 45000 });
  exit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  page = await app.firstWindow(); page.setDefaultTimeout(10000);
  page.on('pageerror', error => report.errors.push(error.message));
  page.on('request', req => { if (/^https?:/.test(req.url())) report.requests.push(req.url()); });
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.setSize(1440, 940); win.show(); });
  await page.locator('#chat-input').waitFor();
  await page.waitForFunction(() => !document.querySelector('#set-theme').disabled);
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), data: app.getPath('userData'), packaged: app.isPackaged, version: app.getVersion() }));
  assert.equal(identity.data, profile); assert.equal(identity.packaged, Boolean(target));
  assert.equal(identity.path, target ? path.join(target, 'Contents/Resources/app.asar') : root);
  const info = await page.evaluate(() => window.grokbot.info());
  assert.equal(info.runtime.build.sourceSha256, source.sourceSha256);
  assert.equal(info.runtime.build.status, target ? 'manifest-recorded' : 'source-snapshot');
  report.identities.push({ ...identity, build: info.runtime.build });
}
async function close() {
  if (!app) return;
  await app.close(); app = null;
  const value = await exit; report.exits.push(value); assert.equal(value.code, 0); assert.equal(value.signal, null);
}
async function theme(value) {
  await page.click('#btn-settings'); await page.click('#set-tab-general');
  await page.selectOption('#set-theme', value);
  await page.waitForFunction(async v => (await window.grokbot.getAppearance()).effective === v, value);
  await page.click('#set-close');
}
async function apps(prefix) {
  await page.click('#btn-settings'); await page.click('#set-tab-apps');
  const panel = page.locator('#set-panel-apps');
  assert.equal(await panel.locator('.apps-card[data-app]').count(), 27);
  await page.waitForFunction(() => Array.from(document.querySelectorAll('#set-panel-apps .apps-card img.app-connection-logo')).every(n => n.complete && n.naturalWidth > 0));
  assert.equal(await panel.locator('.apps-card img.app-connection-logo').count(), 27);
  assert(await panel.locator('#apps-telegram-status').innerText());
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await panel.locator('.apps-card[data-app]').last().scrollIntoViewIfNeeded();
  assert.equal(await panel.locator('.apps-card[data-app]').last().isVisible(), true);
  await shot(prefix + '-apps-bottom');
  await panel.locator('[data-app="telegram"]').scrollIntoViewIfNeeded();
  await shot(prefix + '-apps');
  if (await panel.locator('#apps-weixin-guide').evaluate(n => n.open)) await page.click('#apps-weixin-open');
  const compactHeight = await panel.locator('[data-app="telegram"]').evaluate(n => n.getBoundingClientRect().height);
  await page.click('#apps-weixin-open');
  assert.equal(await panel.locator('#apps-weixin-guide').evaluate(n => n.open), true);
  assert.equal(await panel.locator('[data-app="telegram"]').evaluate(n => n.getBoundingClientRect().height), compactHeight);
  assert.equal(await panel.evaluate(n => n.scrollWidth <= n.clientWidth + 1), true);
  await shot(prefix + '-apps-guide');
  await page.click('#set-close');
  check(prefix + ': 27 real logos and honest connection states; expandable guide fits');
}
(async () => {
  try {
    await launch();
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal(await page.locator('#config-panel').isVisible(), false);
    assert.equal(await page.locator('#messages .msg.user').innerText(), bot.messages[0].text);
    await page.fill('#chat-input', 'A draft kept while exploring settings');
    await shot('en-dark-chat');
    await more(page, '#toggle-config');
    assert.equal(await page.locator('#inspector-advanced-toggle').innerText(), 'Advanced');
    assert.equal(await page.locator('#inspector-advanced-toggle').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('#cfg-persona').isVisible(), false);
    await shot('en-dark-bot-settings');
    await page.click('#inspector-advanced-toggle');
    assert.equal(await page.locator('#inspector-advanced-toggle').getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('#cfg-persona').inputValue(), bot.persona);
    await page.click('#inspector-advanced-toggle');
    check('English simple Bot settings retain advanced disclosure and original persona');
    await more(page, '#toggle-config');
    await apps('en-dark');
    assert.equal(await page.locator('#chat-input').inputValue(), 'A draft kept while exploring settings');
    await theme('light'); await shot('en-light-chat'); await apps('en-light');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 800));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await shot('en-light-980');
    check('Dark/light settings and 980px retain the current draft and fit');
    await page.click('#btn-settings'); await page.click('#set-tab-general');
    await page.selectOption('#set-language', 'zh-CN');
    await page.waitForFunction(() => /重启|restart/i.test(document.querySelector('#set-language-status').textContent));
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    await page.click('#set-close'); await close();
    await launch();
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    assert.equal(await page.locator('#messages .msg.user').innerText(), bot.messages[0].text);
    await shot('zh-light-chat'); await apps('zh-light');
    await theme('dark'); await shot('zh-dark-chat');
    check('Saved language applies on actual restart; user text and memory remain original');
    const saved = await page.evaluate(() => window.grokbot.loadState());
    assert.equal(saved.bots[0].persona, bot.persona); assert.equal(saved.bots[0].memory.profile, bot.memory.profile);
    assert.deepEqual(saved.bots[0].messages, bot.messages);
    assert.equal(saved.bots[0].toolsEnabled, false); assert.equal(saved.bots[0].containerEnabled, false);
    assert.deepEqual(report.errors, []); assert.deepEqual(report.requests, []);
    assert.equal(fingerprint(root).sourceSha256, source.sourceSha256);
    await close(); report.ok = true;
  } catch (error) {
    report.ok = false; report.error = error.stack; process.exitCode = 1;
    if (page) await shot('failure').catch(() => {});
  } finally {
    await close().catch(error => { report.closeError = error.message; process.exitCode = 1; });
    fs.rmSync(profile, { recursive: true, force: true });
    report.ownedProfileRemoved = !fs.existsSync(profile); report.sourceSha256 = source.sourceSha256;
    fs.writeFileSync(path.join(evidence, 'native-delivery.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks, error: report.error, evidence }, null, 2));
  }
})();
