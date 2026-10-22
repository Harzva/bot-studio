'use strict';

// Real Electron/preload/preferences with a disposable HOME, no provider or task.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { until, sleep, gracefulClose } = require('./org-chart-fixtures');

const root = path.resolve(__dirname, '..');
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-typography-evidence-')));
const harness = require('./full-integration-candidate-helper');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const candidate = process.env.OPENBOT_E2E_APP || '';
harness.validateFullIntegrationOutput(output);
const candidateIdentity = candidate ? harness.validateFullIntegrationCandidate(candidate, output, root) : null;
if (candidate) assert(candidateIdentity, 'Only the fixed verified candidate may run');
const { owned, profile: home, env } = harness.createIsolatedUiHome('ob-font-');
const archives = [];
const preferenceFile = path.join(home, 'ui-appearance.json');
const sourceBefore = fingerprint(root);
const checks = [], screenshots = [], identities = [], teardown = [], errors = [], requests = [];
let app, page, failure;
fs.mkdirSync(output, { recursive: true });
const messages = Array.from({ length: 12 }, (_, i) => [
  { role: 'user', text: '第 ' + (i + 1) + ' 项：请整理今天的项目进展，并检查交付结果。', ts: 1700000000000 + i * 2000 },
  { role: 'bot', text: '已整理项目进展，接下来核对结果和需要确认的事项。\n\n' +
    '正文与输入框采用相同的字体和字号，中英文阅读保持清楚。 OpenBot project update.\n\n' +
    '任务结果已保存，可以继续查看伙伴的进展。', ts: 1700000001000 + i * 2000 }
]).flat();
const bot = { id: 'typography_bot', name: '协作伙伴', avatar: 'orbit', color: '#5b8cff',
  model: '', providerId: '', harness: 'legacy', agent: null, toolsEnabled: false, containerEnabled: false,
  executionLocation: 'local', temperature: .7, persona: 'Owned typography fixture.', messages, files: [], skills: [],
  memory: { profile: '', journal: [] }, channels: {} };
assert(new Store(home).save({ bots: [bot], activeId: bot.id, primaryBotId: bot.id, view: 'chat',
  orgMinimal: false, configOpen: false, shared: { files: [], skills: [] } }).ok);
fs.writeFileSync(preferenceFile, JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }));
const readPreferences = () => JSON.parse(fs.readFileSync(preferenceFile, 'utf8'));
const record = name => { checks.push({ name, ok: true }); console.log('PASS ' + name); };
async function capture(name) {
  await sleep(150);
  await page.screenshot({ path: path.join(output, name + '.png') });
  screenshots.push(name + '.png');
}
async function launch() {
  if (candidate) assert.deepEqual(harness.validateFullIntegrationCandidate(candidate, output, root), candidateIdentity);
  app = await _electron.launch({ executablePath: candidate ? path.join(candidate, 'Contents/MacOS/OpenBot') : require('electron'), args: candidate ? [] : [root], cwd: root, env, timeout: 35000 });
  page = await app.firstWindow({ timeout: 30000 });
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await page.locator('#chat-input').waitFor();
  await page.evaluate(() => window.OpenBotI18n.ready);
  await until(async () => !(await page.locator('#set-chat-font').isDisabled()), 'typography preferences loaded');
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 900));
  const appearance = await page.evaluate(() => window.grokbot.getAppearance());
  await page.emulateMedia({ colorScheme: appearance.effective, reducedMotion: 'reduce' });
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged }));
  identity.sourceSha256 = (await page.evaluate(() => window.grokbot.info())).runtime.build.sourceSha256;
  assert.equal(identity.path, candidate ? path.join(candidate, 'Contents/Resources/app.asar') : root); assert.equal(identity.userData, home); assert.equal(identity.packaged, Boolean(candidate));
  assert.equal(identity.sourceSha256, sourceBefore.sourceSha256); identities.push(identity);
  assert.equal((await page.evaluate(() => window.grokbot.getConfig())).hasKey, false);
}
async function close() {
  if (!app) return;
  const closing = app, pid = closing.process().pid;
  try {
    teardown.push(await gracefulClose(closing, output, { timeoutMs: 50000 }));
    archives.push(await preserveProfileArchive({ home, output, pid }));
    app = null; page = null;
  }
  catch (error) { teardown.push(error.quitProof || { error: error.message }); throw error; }
}
async function metrics() {
  return page.evaluate(() => {
    const style = selector => { const s = getComputedStyle(document.querySelector(selector)); return { font: s.fontFamily, size: s.fontSize, line: s.lineHeight }; };
    const input = document.querySelector('#chat-input');
    return { body: style('#messages .msg.bot'), input: style('#chat-input'),
      sidebar: style('#bot-list .bot-name'), inputHeight: input.clientHeight, inputScroll: input.scrollHeight,
      inputOverflow: getComputedStyle(input).overflowY, overflow: document.body.scrollWidth > innerWidth };
  });
}
async function openSettings() {
  await page.locator('#btn-settings').click();
  await page.locator('#set-tab-general').click();
  await page.locator('#set-chat-font').scrollIntoViewIfNeeded();
}
async function choose(selector, value) {
  await page.locator(selector).selectOption(String(value));
  await until(async () => !(await page.locator(selector).isDisabled()), 'preference saved: ' + selector);
}
async function assertTypography(font, size) {
  const value = await page.evaluate(() => window.grokbot.getAppearance());
  assert.equal(value.chatFont, font); assert.equal(value.chatFontSize, size);
  const m = await metrics(); assert.equal(m.body.size, size + 'px'); assert.equal(m.input.size, size + 'px');
  assert.equal(m.body.font, m.input.font); assert.equal(m.overflow, false);
  return m;
}
(async () => {
  await launch();
  const baseline = await assertTypography('system', 14);
  assert.equal(readPreferences().chatFontSize, undefined, 'loading an old file does not rewrite it');
  await capture('01-chat-default-14-light-1440');
  record('Old profile defaults to system 14px in messages and composer without rewriting preferences');
  await openSettings();
  await capture('02-settings-zh-light-1440');
  const familyNames = { system: 'SF Pro Text', pingfang: 'PingFang SC', serif: 'Songti SC', mono: 'Menlo' };
  for (const [font, family] of Object.entries(familyNames)) {
    await choose('#set-chat-font', font);
    const m = await assertTypography(font, 14);
    assert(m.body.font.includes(family));
    assert.deepEqual(m.sidebar, baseline.sidebar, 'chat preference does not change sidebar');
  }
  record('All four UI font choices apply immediately; sidebar typography stays unchanged');
  for (const size of [13, 14, 15, 16, 18, 20]) {
    await choose('#set-chat-font-size', size);
    await assertTypography('mono', size);
    assert.equal(readPreferences().chatFontSize, size);
  }
  record('Every offered size is applied and persisted through the real IPC');
  await page.locator('#set-chat-font').focus();
  await page.locator('#set-chat-font').press('Tab');
  assert.equal(await page.locator('#set-chat-font-size').evaluate(el => document.activeElement === el), true);
  assert.equal(await page.locator('#set-chat-font').getAttribute('aria-label'), '字体');
  assert.equal(await page.locator('#set-chat-font-size').getAttribute('aria-label'), '字号');
  await choose('#set-chat-font-size', 14);
  await assertTypography('mono', 14);
  record('Labeled native font and size controls are keyboard reachable');

  await page.locator('#set-close').click();
  await page.locator('#messages').hover();
  await page.mouse.wheel(0, -900);
  await sleep(250);
  await openSettings();
  const readingPosition = () => page.evaluate(() => {
    const box = document.querySelector('#messages'), top = box.getBoundingClientRect().top;
    const anchor = Array.from(box.querySelectorAll('.msg')).find(item => item.getBoundingClientRect().bottom > top);
    return { index: anchor.dataset.chatIndex, offset: anchor.getBoundingClientRect().top - top };
  });
  const positionBefore = await readingPosition();
  await choose('#set-chat-font-size', 20); await sleep(200);
  const positionAfter = await readingPosition();
  assert.equal(positionAfter.index, positionBefore.index);
  assert(Math.abs(positionAfter.offset - positionBefore.offset) < 2, 'reading anchor is preserved');
  await choose('#set-chat-font-size', 14);
  record('Changing size preserves the current message and offset in mid-history');

  // Force a genuine disk failure in this owned fixture only; restore the file immediately.
  const held = preferenceFile + '.held';
  fs.renameSync(preferenceFile, held); fs.mkdirSync(preferenceFile);
  try {
    await choose('#set-chat-font-size', 18);
    await until(async () => (await page.locator('#set-chat-typography-status').innerText()).includes('失败'), 'visible save failure');
    assert.equal(await page.locator('#set-chat-font-size').inputValue(), '14');
    await assertTypography('mono', 14);
  } finally { fs.rmdirSync(preferenceFile); fs.renameSync(held, preferenceFile); }
  record('Real disk failure shows an error and restores the previous selection without changing rendered text');
  await choose('#set-chat-font', 'pingfang');
  await choose('#set-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), true);
  assert.equal((await page.evaluate(() => window.grokbot.getAppearance())).effective, 'dark');
  await choose('#set-language', 'en');
  assert.equal(readPreferences().chatFont, 'pingfang'); assert.equal(readPreferences().chatFontSize, 14);
  await page.locator('#set-close').click();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 720));
  await capture('03-chat-14-dark-980');
  record('Theme and language saves preserve typography');

  const draft = '这是需要保留的长篇中文输入草稿，正在核对字体与字号。 OpenBot draft.\n'.repeat(24);
  await page.locator('#chat-input').fill(draft);
  await page.locator('#chat-input').evaluate(el => { el.focus(); el.setSelectionRange(5, 18); });
  const countBefore = await page.locator('#messages .msg').count();
  const changed = await page.evaluate(() => window.grokbot.setChatTypography({ chatFont: 'serif', chatFontSize: 20 }));
  assert.equal(changed.ok, true);
  await until(async () => (await metrics()).input.size === '20px', 'preference broadcast reaches composer');
  const m = await assertTypography('serif', 20);
  assert.equal(await page.locator('#chat-input').inputValue(), draft);
  assert.deepEqual(await page.locator('#chat-input').evaluate(el => [el.selectionStart, el.selectionEnd, document.activeElement === el]), [5, 18, true]);
  assert(m.inputHeight >= 80 && m.inputScroll > m.inputHeight && m.inputOverflow === 'auto');
  assert(await page.locator('#btn-send').isVisible());
  await page.locator('#chat-input').evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })));
  assert.equal(await page.locator('#messages .msg').count(), countBefore);
  assert.equal(await page.locator('#chat-input').inputValue(), draft);
  await capture('04-serif-20-long-draft-dark-980');
  record('Live typography changes preserve long draft, caret, focus and IME; composer scrolls and send remains visible');
  const beforeInvalid = fs.readFileSync(preferenceFile);
  for (const invalid of [{ chatFont: 'url(https://invalid.example/font)', chatFontSize: 14 }, { chatFont: 'system', chatFontSize: '20px' }]) {
    assert.equal((await page.evaluate(value => window.grokbot.setChatTypography(value), invalid)).ok, false);
  }
  assert.deepEqual(fs.readFileSync(preferenceFile), beforeInvalid);
  record('IPC rejects arbitrary font strings and nonnumeric sizes without writing');
  await close();
  await launch();
  await assertTypography('serif', 20);
  assert.equal(await page.evaluate(() => window.OpenBotI18n.locale), 'en');
  await openSettings();
  assert.match(await page.locator('#set-chat-font').getAttribute('aria-label') || await page.locator('label[for="set-chat-font"]').innerText(), /font/i);
  await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 720));
  await capture('05-settings-en-dark-980');
  record('Font and size survive normal quit/relaunch; English controls remain visible at 980px');
  await choose('#set-chat-font', 'system'); await choose('#set-chat-font-size', 14);
  await capture('06-settings-en-system-default-dark-980');
  await choose('#set-theme', 'light');
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), false);
  await page.locator('#set-close').click();
  await assertTypography('system', 14);
  await capture('07-chat-default-14-light-980');
  const afterState = await page.evaluate(() => window.grokbot.loadState());
  assert.deepEqual(afterState.bots.find(value => value.id === bot.id).messages, messages);
  assert.deepEqual(errors, []); assert.deepEqual(requests, []);
  assert.equal(fingerprint(root).sourceSha256, sourceBefore.sourceSha256);
  record('Conversation content is unchanged with no renderer errors or HTTP requests');
  await close();
})().catch(async error => {
  failure = error; console.error(error.stack); process.exitCode = 1;
  if (page) await capture('failure').catch(() => {});
}).finally(async () => {
  try { await close(); } catch (error) { failure = failure || error; console.error(error.stack); process.exitCode = 1; }
  if (!failure && !app && teardown.length && teardown.every(item => item.graceful) && archives.length === teardown.length && archives.every(item => item.ok)) {
    try { harness.removeOwnedUiHome(owned); } catch (error) { failure = error; process.exitCode = 1; }
  }
  fs.writeFileSync(path.join(output, 'receipt.json'), JSON.stringify({ ok: !failure, error: failure?.stack,
    checks, screenshots, identities, teardown, archives, candidateIdentity, packaged: Boolean(candidate), rendererErrors: errors, externalRequests: requests,
    sourceBefore, sourceAfter: fingerprint(root), owned, temporaryProfileRemoved: !fs.existsSync(owned) }, null, 2) + '\n');
  if (!failure) console.log('PASS chat typography: ' + checks.length + ' checks\n' + output);
});
