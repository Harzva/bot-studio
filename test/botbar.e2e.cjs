'use strict';
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const {_electron: electron} = require('playwright-core');
const {pack} = require('../scripts/desktop-plugin-release.cjs');
const {keys, sign} = require('./desktop-plugin-fixture');
const evidence = process.env.OPENBOT_BOTBAR_EVIDENCE;
if (!evidence) throw Error('OPENBOT_BOTBAR_EVIDENCE must name an isolated directory');
fs.mkdirSync(evidence, {recursive: true});
const home = fs.realpathSync(fs.mkdtempSync('/tmp/obb-native-')), root = path.resolve(__dirname, '..');
const packed = pack(path.join(root, 'plugins/botbar'), evidence, 'https://example.org/botbar');
const signing = keys(); signing.keys[0].pluginIds = ['botbar'];
const trust = {schema: 1, keys: signing.keys, catalogs: [{publisher: 'test-publisher', channel: 'stable', url: 'https://example.org/catalog.json'}]};
const fixture = path.join(evidence, 'fixture.json');
fs.writeFileSync(fixture, JSON.stringify({trust, catalog: sign(signing.privateKey, [packed.release]), archive: packed.file}));
let app, page; const checks = [], shots = [], errors = [];
async function launch(language = 'zh-CN') {
  const env = {...process.env, OPENBOT_BOTBAR_TEST_HOME: home, OPENBOT_BOTBAR_FIXTURE: fixture,
    OPENBOT_BOTBAR_NODE: process.execPath, OPENBOT_BOTBAR_LANGUAGE: language};
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  app = await electron.launch({executablePath: require('electron'), args: [path.join(root, 'test/fixtures/botbar-host.cjs')], env, timeout: 30000});
  app.process().stderr.on('data', bytes => fs.appendFileSync(path.join(evidence, 'electron-stderr.log'), bytes));
  fs.writeFileSync(path.join(evidence, 'profile-path.txt'), home);
  page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message));
  await page.waitForSelector('.bar-bot-button');
  await page.waitForTimeout(850);
}
async function shot(name) {
  await page.waitForTimeout(120); const file = path.join(evidence, name + '.png');
  await page.screenshot({path: file, animations: 'disabled'}); shots.push({file, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')});
}
async function within(selector) {
  const box = await page.locator(selector).boundingBox(), size = await page.evaluate(() => ({width: innerWidth, height: innerHeight}));
  assert(box && box.width > 0 && box.height > 0, selector + ' must be visible');
  assert(box.x >= -1 && box.y >= -1 && box.x + box.width <= size.width + 1 && box.y + box.height <= size.height + 1, selector + ' clipped: ' + JSON.stringify({box, size}));
}
async function dock(edge) {
  await page.evaluate(edge => window.openbotBotBar.dock(edge), edge);
  await page.waitForFunction(edge => document.body.dataset.edge === edge, edge);
  const native = await app.evaluate(({screen}) => {
    const window = globalThis.botbarTest.window(), bounds = window.getBounds();
    return {bounds, area: screen.getDisplayMatching(bounds).workArea};
  });
  const b = native.bounds, a = native.area;
  assert(b.x >= a.x && b.y >= a.y && b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height);
  if (edge === 'left') assert.equal(b.x, a.x); if (edge === 'right') assert.equal(b.x + b.width, a.x + a.width);
  if (edge === 'top') assert.equal(b.y, a.y); if (edge === 'bottom') assert.equal(b.y + b.height, a.y + a.height);
}
(async () => {
  await launch();
  assert.equal(await page.evaluate(() => typeof require), 'undefined'); assert.equal(await page.evaluate(() => typeof window.grokbot), 'undefined');
  const state = await page.evaluate(() => window.openbotBotBar.state());
  assert.equal(state.bots.length, 12); assert(!JSON.stringify(state).includes('PRIVATE-'));
  assert.equal(await app.evaluate(() => globalThis.botbarTest.window().isVisible()), false);
  checks.push('Actual signed package admitted through production manager, real worker, isolated native window and sandboxed renderer; private data excluded');
  await page.emulateMedia({colorScheme: 'light'}); await shot('01-bottom-light');
  await page.locator('[data-bot-id="bot-3"]').click(); assert.equal(await app.evaluate(() => globalThis.botbarTest.opened()), 'bot-3');
  assert.match(await page.locator('[data-bot-id="bot-3"] .bar-bot-status').innerText(), /审批/);
  await page.locator('[data-bot-id="bot-1"]').focus(); await page.keyboard.press('ArrowRight');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.botId), 'bot-2');
  await page.waitForTimeout(850); assert.equal(await page.evaluate(() => document.activeElement.dataset.botId), 'bot-2');
  await page.locator('#bar-next').click(); await page.locator('[data-bot-id="bot-9"]').click();
  assert.equal(await app.evaluate(() => globalThis.botbarTest.opened()), 'bot-9');
  await page.locator('#bar-attention').click(); assert.equal(await page.evaluate(() => document.activeElement.dataset.botId), 'bot-3');
  checks.push('Correct BOT navigation, visible approval/error states, paging, attention shortcut and keyboard focus retained across updates');
  for (const edge of ['top', 'right', 'bottom', 'left']) {
    await dock(edge); await within('#bar-more'); await within('#bar-next');
    await within('.bar-bot-item:first-child'); await within('.bar-bot-item:last-child'); await shot('02-' + edge);
    const overflow = await page.locator('#bar-bots').evaluate(el => ({height: el.scrollHeight - el.clientHeight, width: el.scrollWidth - el.clientWidth}));
    assert(overflow.height <= 1 && overflow.width <= 1, 'Compact BOT list must not crop names/status: ' + JSON.stringify(overflow));
  }
  checks.push('All four real native dock bounds/orientations and visible BOTs/controls fit the current work area');
  await dock('bottom'); await page.locator('#bar-more').click(); await page.waitForSelector('#bar-settings:not([hidden])');
  await page.locator('#bar-name-input').fill('我的 BotBar'); await page.locator('#bar-motion').uncheck(); await shot('03-settings-light');
  await page.locator('#bar-save').click(); await page.waitForFunction(() => document.querySelector('#bar-name').textContent === '我的 BotBar' && document.body.dataset.expanded === 'false');
  assert.equal(await page.locator('.bar-bot-avatar .ob-avatar').first().evaluate(el => getComputedStyle(el).animationName), 'none');
  await page.locator('#bar-more').click(); await page.locator('#bar-name-input').fill('不保存'); await page.keyboard.press('Escape');
  assert.equal((await page.evaluate(() => window.openbotBotBar.state())).settings.name, '我的 BotBar');
  checks.push('Display name and reduced animation save; Escape dismisses an unsaved edit without renaming a BOT');
  await page.evaluate(() => window.openbotBotBar.configure({motion: true}));
  await page.emulateMedia({colorScheme: 'dark', reducedMotion: 'reduce'});
  assert.equal(await page.locator('.bar-bot-avatar .ob-avatar').first().evaluate(el => getComputedStyle(el).animationName), 'none');
  await shot('04-bottom-dark-reduced-motion');
  await page.emulateMedia({reducedMotion: 'no-preference'});
  const beforeDrag = await page.evaluate(() => window.openbotBotBar.state());
  const points = await app.evaluate(({screen}) => { const b = globalThis.botbarTest.window().getBounds(), a = screen.getDisplayMatching(b).workArea;
    return {start: {x: b.x + 20, y: b.y + 18}, target: {x: a.x + 2, y: a.y + Math.floor(a.height / 2)}}; });
  // Exercise production drag IPC and actual native window movement. These pointer
  // coordinates are injected, not a claim of physical mouse/trackpad acceptance.
  await page.evaluate(p => window.openbotBotBar.dragStart(p), points.start);
  await page.evaluate(p => window.openbotBotBar.dragMove(p), points.target);
  assert.equal((await page.evaluate(() => window.openbotBotBar.state())).layout.edge, 'left');
  await page.evaluate(() => window.openbotBotBar.dragEnd(true));
  assert.equal((await page.evaluate(() => window.openbotBotBar.state())).layout.edge, beforeDrag.layout.edge);
  await page.evaluate(p => window.openbotBotBar.dragStart(p), points.start);
  await page.evaluate(p => window.openbotBotBar.dragMove(p), points.target);
  await page.evaluate(() => window.openbotBotBar.dragEnd(false));
  assert.equal((await page.evaluate(() => window.openbotBotBar.state())).layout.edge, 'left');
  checks.push('Production drag IPC updates a real native window continuously; cancel restores and release persists placement (injected coordinates)');
  await dock('bottom');
  for (const release of ['document-up', 'capture-release', 'escape']) {
    const before = await app.evaluate(() => globalThis.botbarTest.window().getBounds());
    await page.mouse.move(25, 24); await page.mouse.down(); await page.mouse.move(85, 24, {steps: 5});
    await page.waitForFunction(() => document.body.dataset.dragging === 'true');
    if (release === 'escape') await page.keyboard.press('Escape');
    else await page.evaluate(release => {
      const target = release === 'document-up' ? document : document.querySelector('#bar-drag');
      target.dispatchEvent(new PointerEvent(release === 'document-up' ? 'pointerup' : 'lostpointercapture',
        {pointerId: 1, button: 0, buttons: 0, bubbles: true}));
    }, release);
    await page.waitForFunction(() => document.body.dataset.dragging === 'false');
    await page.mouse.up();
    if (release === 'escape') assert.deepEqual(await app.evaluate(() => globalThis.botbarTest.window().getBounds()), before);
    else assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'botbar.json'))).placement.edge, 'bottom');
  }
  checks.push('Renderer mouse gesture ends after document-level release or lost capture with buttons up; Escape restores the prior native bounds');
  await dock('left');
  await app.close(); app = null;
  await launch('en'); await page.emulateMedia({colorScheme: 'dark'});
  assert.equal((await page.evaluate(() => window.openbotBotBar.state())).layout.edge, 'left');
  assert.equal((await page.evaluate(() => window.openbotBotBar.state())).settings.name, '我的 BotBar');
  await app.evaluate(() => { globalThis.botbarTest.state.bots[0].name = 'A very long BOT name that must remain bounded'; });
  await page.waitForFunction(() => document.querySelector('.bar-bot-label').textContent.startsWith('A very long'));
  await shot('05-left-english-long-dark'); await within('#bar-more');
  await page.locator('#bar-more').click(); await within('#bar-hide'); await within('#bar-save'); await shot('06-left-settings-english');
  await page.keyboard.press('Escape');
  checks.push('Real host restart retains name/placement, English long names and settings remain reachable');
  await app.evaluate(() => globalThis.botbarTest.remove('bot-0'));
  await page.waitForFunction(() => !document.querySelector('[data-bot-id="bot-0"]'));
  await app.evaluate(() => globalThis.botbarTest.empty()); await page.waitForSelector('#bar-empty:not([hidden])');
  await page.locator('#bar-create').click(); assert.equal(await app.evaluate(() => globalThis.botbarTest.opened()), null); await shot('07-empty');
  checks.push('Deleted BOTs disappear and the empty state opens host creation navigation');
  const closed = page.waitForEvent('close');
  await app.evaluate(() => globalThis.botbarTest.host.perform('botbar', 'disable'));
  await closed;
  assert.equal(await app.evaluate(() => globalThis.botbarTest.window().isDestroyed()), true);
  checks.push('Disabling the real plugin destroys the native window');
  assert.deepEqual(errors, []); await app.close(); app = null;
  fs.writeFileSync(path.join(evidence, 'verification.json'), JSON.stringify({ok: true, checks, screenshots: shots, errors,
    package: packed, scope: 'Hidden native Electron on isolated data; real production plugin lifecycle, synthetic BOT state and injected drag coordinates. Not physical mouse, full App or formal installation acceptance.'}, null, 2));
  console.log(JSON.stringify({ok: true, checks: checks.length, evidence}, null, 2));
})().catch(async error => {
  fs.writeFileSync(path.join(evidence, 'failure.txt'), error.stack); console.error(error); process.exitCode = 1;
  if (fs.existsSync(path.join(home, 'startup-failure.txt'))) fs.copyFileSync(path.join(home, 'startup-failure.txt'), path.join(evidence, 'startup-failure.txt'));
  if (page && !page.isClosed()) {
    await page.screenshot({path: path.join(evidence, 'failure.png')}).catch(() => {});
    fs.writeFileSync(path.join(evidence, 'failure-state.json'), JSON.stringify(await page.evaluate(async () => ({view: await window.openbotBotBar.state(), body: {...document.body.dataset}})).catch(() => null), null, 2));
  }
}).finally(async () => { if (app) await app.close().catch(() => {}); });
