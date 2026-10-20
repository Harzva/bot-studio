'use strict';

// Static, owned histories exercise the actual native keyboard path. No model,
// account, transport mock or installation is required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { appAction } = require('./ui-helpers');
const root = path.resolve(__dirname, '..');
const evidence = process.env.OPENBOT_HISTORY_KEYBOARD_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-history-keyboard-'));
fs.mkdirSync(evidence, { recursive: true });
const profile = fs.mkdtempSync(path.join(evidence, 'owned-profile-'));
const source = fingerprint(root);
const report = { checks: [], screenshots: [], errors: [], requests: [], sourceSha256: source.sourceSha256 };
const history = Array.from({ length: 120 }, (_, i) => [
  { role: 'user', text: '问题 ' + (i + 1) + '：请核对设计稿、实现与验收结果。', ts: 1700000000000 + i * 2000 },
  { role: 'bot', text: '第 ' + (i + 1) + ' 项核对结果\n\n' + ('已检查界面尺寸与交互边界，记录结果后继续下一项。\n').repeat(5), ts: 1700000001000 + i * 2000 }
]).flat();
function bot(id, name, messages) {
  return { id, name, avatar: 'orbit', color: '#075bff', model: 'owned-unconfigured', harness: 'legacy', toolsEnabled: false,
    containerEnabled: false, persona: '', messages, files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } };
}
const bots = [bot('keyboard-main', 'HarvisBrain', history), bot('keyboard-empty', '空白伙伴', []),
  bot('keyboard-single', '单问伙伴', [{ role: 'user', text: '只有一条问题。' }])];
assert.equal(new Store(profile).save({ bots, activeId: bots[0].id, primaryBotId: bots[0].id, configOpen: false, botMode: 'all', view: 'chat' }).ok, true);
fs.writeFileSync(path.join(profile, 'config.json'), '{}\n');
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'dark', language: 'en' }));
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
env.OPENBOT_USERDATA = profile;
let app, page, exit, child;
const check = name => report.checks.push(name);
const railItem = i => page.locator('.chat-history-rail-item[data-question-index="' + i + '"]');
const directoryItem = i => page.locator('.chat-history-item[data-question-index="' + i + '"]');
async function activeIndex(selector) {
  return page.evaluate(s => document.activeElement.matches(s) ? Number(document.activeElement.dataset.questionIndex) : -1, selector);
}
async function singleEntry(selector, index) {
  assert.deepEqual(await page.locator(selector).evaluateAll(nodes => nodes.filter(n => n.tabIndex >= 0).map(n => Number(n.dataset.questionIndex))), [index]);
}
async function shot(name) {
  await page.screenshot({ path: path.join(evidence, name + '.png'), animations: 'disabled' }); report.screenshots.push(name + '.png');
}
async function latestHasSpace() {
  await page.locator('#chat-history-latest').waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const button = document.querySelector('#chat-history-latest').getBoundingClientRect();
    const messages = document.querySelector('#messages').getBoundingClientRect();
    const composer = document.querySelector('.chat-input-bar').getBoundingClientRect();
    return button.top >= messages.bottom - 1 && button.bottom <= composer.top + 1;
  });
}
async function snapshot() {
  await page.evaluate(() => { window.__ownedPreviousTick = document.activeElement; });
  const value = await page.evaluate(() => window.grokbot.loadState());
  await (await app.browserWindow(page)).evaluate((win, state) => win.webContents.send('state:changed', state), value);
  await page.waitForFunction(() => !window.__ownedPreviousTick.isConnected);
}
async function selectBot(id) {
  const control = page.locator('#bot-list .bot-item[data-id="' + id + '"] .bot-select');
  await control.focus(); await control.press('Enter');
  await page.waitForFunction(value => document.querySelector('#bot-list .bot-item.active')?.dataset.id === value, id);
}
(async () => {
  try {
    app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 45000 });
    child = app.process();
    exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    page = await app.firstWindow(); page.setDefaultTimeout(10000);
    page.on('pageerror', e => report.errors.push(e.message));
    page.on('request', q => { if (/^https?:/.test(q.url())) report.requests.push(q.url()); });
    await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.setSize(1440, 940); win.show(); });
    await page.locator('#chat-input').waitFor(); await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
    report.identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), data: app.getPath('userData'), version: app.getVersion() }));
    assert.equal(report.identity.path, root); assert.equal(report.identity.data, profile);
    const info = await page.evaluate(() => window.grokbot.info()); assert.equal(info.runtime.build.sourceSha256, source.sourceSha256);
    assert.equal(info.runtime.build.status, 'source-snapshot');

    await railItem(0).focus(); await page.keyboard.press('Tab');
    assert.equal(await activeIndex('.chat-history-rail-item'), -1, 'One Tab leaves the first tick instead of traversing all 120 questions');
    await page.keyboard.press('Shift+Tab'); assert.equal(await activeIndex('.chat-history-rail-item'), 0);
    check('One Tab leaves the first history tick and Shift-Tab returns to that same entry');
    await singleEntry('.chat-history-rail-item', 0);
    await page.keyboard.press('ArrowDown'); assert.equal(await activeIndex('.chat-history-rail-item'), 1);
    await page.keyboard.press('End'); assert.equal(await activeIndex('.chat-history-rail-item'), 119);
    await singleEntry('.chat-history-rail-item', 119);
    await page.keyboard.press('Home'); assert.equal(await activeIndex('.chat-history-rail-item'), 0);
    await railItem(40).focus(); await singleEntry('.chat-history-rail-item', 40);
    check('Direction keys, Home, End and direct focus retain exactly one rail entry');
    await snapshot(); assert.equal(await activeIndex('.chat-history-rail-item'), 40);
    await singleEntry('.chat-history-rail-item', 40); await page.locator('#chat-history-preview').waitFor({ state: 'visible' });
    await shot('dark-keyboard-preview');
    check('An actual same-Bot native snapshot preserves rail focus, preview and its unique Tab entry');
    await page.keyboard.press('Escape'); assert.equal(await page.locator('#chat-history-preview').isVisible(), false);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement.matches('#messages .msg.user[data-question-index="40"]'));
    assert.equal(await page.locator('#chat-history-preview').isVisible(), false);
    await singleEntry('.chat-history-rail-item', 40); await latestHasSpace(); await shot('dark-reading');
    check('Escape dismisses preview and Enter focuses the matching actual message without moving its Tab entry');
    check('The wide dark window reserves space for Back to latest outside the message viewport');

    await page.locator('#chat-history-toggle').focus(); await page.keyboard.press('ArrowDown');
    await page.locator('#chat-history-panel').waitFor({ state: 'visible' });
    assert.equal(await activeIndex('.chat-history-item'), 40); await singleEntry('.chat-history-item', 40);
    await directoryItem(0).focus(); await page.keyboard.press('Tab'); assert.equal(await activeIndex('.chat-history-item'), -1);
    await page.keyboard.press('Shift+Tab'); assert.equal(await activeIndex('.chat-history-item'), 0);
    check('The full directory has one entry and Tab/Shift-Tab can leave and return from its first question');
    await page.keyboard.press('End'); assert.equal(await activeIndex('.chat-history-item'), 119);
    await singleEntry('.chat-history-item', 119); await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown'); assert.equal(await activeIndex('.chat-history-item'), 1);
    await snapshot(); assert.equal(await activeIndex('.chat-history-item'), 1); await singleEntry('.chat-history-item', 1);
    await shot('dark-directory'); await page.keyboard.press('Escape');
    assert.equal(await page.locator('#chat-history-toggle').evaluate(n => n === document.activeElement), true);
    check('Directory keys and same-Bot snapshot preserve focus; Escape returns to the real toggle');

    await appAction(page, '#btn-settings'); await page.click('#set-tab-general');
    await page.selectOption('#set-theme', 'light'); await page.selectOption('#s-history-side', 'right');
    await page.waitForFunction(async () => (await window.grokbot.getAppearance()).effective === 'light'); await page.click('#set-close');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 800));
    await railItem(40).focus(); await page.locator('#chat-history-preview').waitFor({ state: 'visible' });
    await page.keyboard.press('Tab'); assert.equal(await activeIndex('.chat-history-rail-item'), -1);
    await page.keyboard.press('Shift+Tab'); assert.equal(await activeIndex('.chat-history-rail-item'), 40);
    await singleEntry('.chat-history-rail-item', 40); await latestHasSpace(); await shot('light-right-980-preview');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    check('Right-side navigation in the 980px light window retains one keyboard entry and fits');

    for (const id of ['keyboard-empty', 'keyboard-single']) {
      await selectBot(id); assert.equal(await page.locator('#chat-history-rail').isVisible(), false);
      assert.equal(await page.locator('#chat-history-navigation').isVisible(), false);
    }
    await selectBot('keyboard-main'); await page.locator('#chat-history-rail').waitFor({ state: 'visible' });
    await singleEntry('.chat-history-rail-item', 40); await singleEntry('.chat-history-item', 40);
    check('Zero/single-question Bots hide navigation; returning restores the reading-position entry');
    await latestHasSpace();
    await page.locator('#chat-history-latest').focus(); await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const messages = document.querySelector('#messages');
      return document.querySelector('#chat-history-latest').hidden && messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 3;
    });
    assert.equal(await page.locator('#chat-input').evaluate(n => n === document.activeElement), true);
    assert.equal(await page.locator('#chat-history-surface').evaluate(n => getComputedStyle(n).paddingBottom), '0px');
    await shot('light-980-back-at-latest');
    check('Back to latest restores the actual bottom and input focus, then releases its temporary space');
    const saved = await page.evaluate(() => window.grokbot.loadState());
    assert.deepEqual(saved.bots.map(b => b.messages), bots.map(b => b.messages));
    assert.deepEqual(report.errors, []); assert.deepEqual(report.requests, []);
    assert.equal(fingerprint(root).sourceSha256, source.sourceSha256); report.ok = true;
  } catch (e) {
    report.ok = false; report.error = e.stack; process.exitCode = 1;
    if (page) await shot('failure').catch(() => {});
  } finally {
    if (app) {
      try {
        await app.close(); report.exit = await exit;
        assert.deepEqual(report.exit, { code: 0, signal: null });
      } catch (e) { report.ok = false; report.closeError = e.stack; process.exitCode = 1; }
    }
    if (!child || child.exitCode !== null || child.signalCode !== null) fs.rmSync(profile, { recursive: true, force: true });
    report.ownedProfileRemoved = !fs.existsSync(profile);
    fs.writeFileSync(path.join(evidence, 'chat-history-keyboard.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks, error: report.error, exit: report.exit, evidence }, null, 2));
  }
})();
