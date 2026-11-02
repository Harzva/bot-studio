'use strict';

// Real Electron/preload/main/disk with owned histories and no model, channel,
// node endpoint, real credentials, task, or user's installed profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { appAction, more } = require('./ui-helpers');
const packageVersion = require('../package.json').version;

const repo = path.resolve(__dirname, '..');
const appPath = process.argv[2] && path.resolve(process.argv[2]);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-appearance-data-'));
const out = process.env.OPENBOT_APPEARANCE_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-appearance-evidence-'));
const primaryId = 'appearance_primary', alphaId = 'appearance_alpha', betaId = 'appearance_beta';
const checks = [], errors = [], requests = [], screenshots = [], identities = [], geometry = [];
let app, page, failure;
fs.mkdirSync(out, { recursive: true });

function fixture(id, name, avatar, prefix) {
  const messages = Array.from({ length: 18 }, (_, index) => [
    { role: 'user', text: prefix + '问题 ' + (index + 1) + '：请保存原来的结论。', ts: 1700000000000 + index * 2000 },
    { id: id + '_reply_' + index, role: 'bot', text: prefix + '答复 ' + (index + 1) + '\n\n' +
      ('这段自有历史用于阅读导航，不能被外观偏好或切换会话修改。\n').repeat(4), ts: 1700000001000 + index * 2000 }
  ]).flat();
  return { id, name, avatar, color: '#5b8cff', model: 'grok-4', temperature: .7,
    persona: prefix + '原始职责', providerId: '', harness: '', agent: null,
    toolsEnabled: false, containerEnabled: false, permissionRevision: 0, executionLocation: 'local',
    channels: { telegram: { connected: false, token: '' } }, messages, files: [], skills: [],
    memory: { profile: prefix + '独立记忆', journal: [{ ts: 1700000100000, text: prefix + '保留记事' }] },
    summary: { text: prefix + '固定历史摘要', upTo: messages.length, ts: 1700000101000 } };
}
const fixtureBots = [fixture(primaryId, '外观主脑', 'orbit', '主脑'),
  fixture(alphaId, '资料伙伴', 'pal-sprout', '资料'), fixture(betaId, '写作伙伴', 'pal-jelly', '写作')];
assert.equal(new Store(data).save({ bots: fixtureBots, activeId: alphaId, primaryBotId: primaryId,
  orgMinimal: false, configOpen: false, view: 'chat', shared: { files: [], skills: [] } }).ok, true);
// Omit the new preference to exercise an existing profile's default migration.
const initial = JSON.parse(fs.readFileSync(path.join(data, 'bots.json'), 'utf8'));
delete initial.chatHistorySide;
fs.writeFileSync(path.join(data, 'bots.json'), JSON.stringify(initial) + '\n');
fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ device: 'Owned appearance fixture',
  node: { url: '', token: 'OWNED_INERT_APPEARANCE_FIXTURE_NO_ENDPOINT' } }) + '\n', { mode: 0o600 });
fs.writeFileSync(path.join(data, 'secrets.json'), '{}\n', { mode: 0o600 });
const credentialFiles = ['config.json', 'secrets.json'];
const credentialBytes = credentialFiles.map(file => fs.readFileSync(path.join(data, file)));
const original = JSON.stringify(fixtureBots.map(bot => ({ id: bot.id, name: bot.name, avatar: bot.avatar,
  persona: bot.persona, messages: bot.messages, memory: bot.memory, toolsEnabled: bot.toolsEnabled,
  containerEnabled: bot.containerEnabled, permissionRevision: bot.permissionRevision, channels: bot.channels })));
const saved = () => JSON.parse(fs.readFileSync(path.join(data, 'bots.json'), 'utf8'));
function originalsIntact() {
  return JSON.stringify(saved().bots.map(bot => ({ id: bot.id, name: bot.name, avatar: bot.avatar,
    persona: bot.persona, messages: bot.messages, memory: bot.memory, toolsEnabled: bot.toolsEnabled,
    containerEnabled: bot.containerEnabled, permissionRevision: bot.permissionRevision, channels: bot.channels }))) === original;
}
function credentialsIntact() {
  return credentialFiles.every((file, index) => fs.readFileSync(path.join(data, file)).equals(credentialBytes[index]));
}
function check(name, condition, detail) {
  assert.ok(condition, name + (detail ? '\n' + JSON.stringify(detail) : ''));
  checks.push({ name, ok: true });
  console.log('PASS | ' + name);
}
async function until(fn, label) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error('Timeout: ' + label);
}
async function settle() { await page.waitForTimeout(160); }
async function shot(name) {
  await page.screenshot({ path: path.join(out, name + '.png') });
  screenshots.push(name + '.png');
}
async function launch() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /^(?:ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/.test(key) ||
        /(?:API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD)$/.test(key)) delete env[key];
  }
  env.OPENBOT_USERDATA = data;
  app = await _electron.launch({ executablePath: appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : require('electron'),
    args: appPath ? [] : [repo], cwd: repo, env, timeout: 45000 });
  page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const identity = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, version: app.getVersion(),
    appPath: app.getAppPath(), userData: app.getPath('userData') }));
  assert.equal(identity.userData, data);
  assert.equal(identity.packaged, Boolean(appPath));
  assert.equal(identity.version, packageVersion);
  const info = await page.evaluate(() => window.grokbot.info());
  assert.equal(info.runtime?.build.scope, 'desktop-source-v1');
  assert.equal(info.runtime.build.status, appPath ? 'manifest-recorded' : 'source-snapshot');
  assert.match(info.runtime.build.sourceSha256, /^[a-f0-9]{64}$/);
  identity.build = { scope: info.runtime.build.scope, status: info.runtime.build.status,
    sourceSha256: info.runtime.build.sourceSha256 };
  identities.push(identity);
  assert.equal((await page.evaluate(() => window.grokbot.getConfig())).hasKey, false);
  await settle();
}
const option = id => page.locator('#header-bot-switcher .header-bot-option[data-bot-id="' + id + '"]');
const sidebarOption = id => page.locator('#bot-list .bot-item[data-id="' + id + '"] .bot-select');
const tick = index => page.locator('#chat-history-rail .chat-history-rail-item[data-question-index="' + index + '"]');
async function avatarSize(id) {
  return option(id).locator('.ob-avatar').first().evaluate(element => {
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  });
}
async function selected(id) {
  await until(() => saved().activeId === id, 'selected Bot saved: ' + id);
  return await page.locator('#bot-list .bot-item.active').getAttribute('data-id') === id &&
    await page.locator('#bot-list .bot-item.active').count() === 1;
}
async function setSide(side) {
  if (await page.locator('#org-drawer').isVisible()) await page.locator('#org-close').click();
  await appAction(page, '#btn-settings');
  await page.locator('#set-tab-general').click();
  await page.locator('#s-history-side').selectOption(side);
  await until(() => saved().chatHistorySide === side, 'history side saved: ' + side);
  assert.equal(await page.locator('body').getAttribute('data-history-side'), side);
  await page.locator('#set-close').click();
  await settle();
}
async function safeGeometry(side, kind) {
  return page.evaluate(({ side, kind }) => {
    const box = selector => {
      const element = document.querySelector(selector), rect = element.getBoundingClientRect();
      return { x: rect.x, y: rect.y, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
        width: rect.width, height: rect.height, visible: !!element.getClientRects().length && (!element.checkVisibility || element.checkVisibility()) };
    };
    const surface = box('#chat-history-surface'), composer = box('.chat-input-bar'), rail = box('#chat-history-rail');
    const drawer = box('#org-drawer'), toggle = box('#chat-history-toggle');
    const target = box(kind === 'preview' ? '#chat-history-preview' : '#chat-history-panel');
    const availableRight = drawer.visible ? Math.min(surface.right, drawer.left) : surface.right;
    const middle = (surface.left + availableRight) / 2;
    const overlap = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
    const correctSide = side === 'left' ? rail.left + rail.width / 2 < middle && toggle.left + toggle.width / 2 < middle
      : rail.left + rail.width / 2 > middle && toggle.left + toggle.width / 2 > middle;
    const safe = target.visible && rail.visible && correctSide && target.width > 120 && target.height > 40 &&
      target.left >= surface.left - 1 && target.right <= availableRight + 1 && target.top >= surface.top - 1 &&
      target.bottom <= surface.bottom + 1 && rail.bottom <= composer.top + 1 &&
      !overlap(target, composer) && (!drawer.visible || (!overlap(target, drawer) && !overlap(rail, drawer) && !overlap(toggle, drawer))) &&
      document.body.scrollWidth <= innerWidth + 1;
    return { side, kind, viewport: { width: innerWidth, height: innerHeight }, safe, correctSide,
      surface, composer, rail, drawer, toggle, target };
  }, { side, kind });
}
async function verifyNavigation(side, width, withDrawer) {
  await (await app.browserWindow(page)).evaluate((win, size) => win.setSize(size.width, size.height), { width, height: 820 });
  if (withDrawer) await page.locator('#btn-organize').click();
  await settle();
  await tick(7).hover();
  await page.locator('#chat-history-preview').waitFor({ state: 'visible' });
  const preview = await safeGeometry(side, 'preview');
  geometry.push(preview);
  check(side + ' history rail and preview fit ' + width + 'px' + (withDrawer ? ' beside the open workspace' : ''),
    preview.safe && (await page.locator('#chat-history-preview').innerText()).includes('资料问题 8') &&
    (await page.locator('#chat-history-preview').innerText()).includes('资料答复 8'), preview);
  await shot(side + '-preview-' + width + (withDrawer ? '-workspace' : ''));
  await page.locator('#chat-history-toggle').click();
  await page.locator('#chat-history-panel').waitFor({ state: 'visible' });
  const directory = await safeGeometry(side, 'directory');
  geometry.push(directory);
  const target = page.locator('#chat-history-list .chat-history-item[data-question-index="3"]');
  check(side + ' full directory fits ' + width + 'px' + (withDrawer ? ' without covering workspace or composer' : ' within the conversation'),
    directory.safe && await page.locator('#chat-history-list .chat-history-item').count() === 18, directory);
  await shot(side + '-directory-' + width + (withDrawer ? '-workspace' : ''));
  await target.click();
  await settle();
  const destination = await page.locator('#messages .msg.user[data-question-index="3"]').evaluate(element => {
    const rect = element.getBoundingClientRect(), box = document.querySelector('#messages').getBoundingClientRect();
    return rect.top >= box.top - 2 && rect.bottom <= box.bottom + 2 && document.activeElement === element;
  });
  assert.equal(destination, true, side + ' directory reaches and focuses the original message');
  if (withDrawer) await page.locator('#org-close').click();
}

async function run() {
  await launch();
  check('An existing profile defaults to left history navigation without rewriting its conversation or memory',
    await page.locator('body').getAttribute('data-history-side') === 'left' && originalsIntact() &&
    await page.locator('#chat-history-rail .chat-history-rail-item').count() === 18);
  await appAction(page, '#btn-settings');
  await page.locator('#set-tab-general').click();
  check('General chat settings exposes an accessible left/right preference with the existing-profile default',
    await page.locator('#s-history-side').isVisible() && await page.locator('#s-history-side').inputValue() === 'left' &&
    JSON.stringify(await page.locator('#s-history-side option').evaluateAll(options => options.map(item => item.value).sort())) === JSON.stringify(['left', 'right']) &&
    await page.locator('label[for="s-history-side"]').count() === 1);
  await page.locator('#set-close').click();
  check('Ordinary chat keeps Bot navigation in the visible left list without a duplicate header avatar strip',
    await page.locator('#header-bot-switcher').count() === 0 && await page.locator('#sidebar').isVisible() &&
    await page.locator('#bot-list .bot-item').count() === 3 && await selected(alphaId) &&
    await page.locator('#bot-list .bot-item[data-id="' + primaryId + '"] .primary-mark').count() === 1 &&
    saved().primaryBotId === primaryId);
  const draft = '保留当前输入框里尚未发送的草稿。';
  await page.locator('#chat-input').fill(draft);
  // The name has its own rename button; use the real selection area at the
  // row's leading edge rather than the overlapping name affordance.
  await sidebarOption(betaId).click({ position: { x: 8, y: 8 } });
  check('Clicking an ordinary sidebar Bot selects its actual existing conversation while retaining the current DOM draft',
    await selected(betaId) && (await page.locator('#messages').innerText()).includes('写作问题 18') &&
    !(await page.locator('#messages').innerText()).includes('资料问题') && await page.locator('#chat-input').inputValue() === draft &&
    await page.locator('#header-bot-switcher').count() === 0 && originalsIntact() && saved().primaryBotId === primaryId);
  await sidebarOption(primaryId).focus();
  await page.keyboard.press('Enter');
  const primarySelected = await page.locator('#btn-avatar .ob-avatar').first().boundingBox();
  const idleWorker = await page.locator('#bot-list .bot-item[data-id="' + betaId + '"] .ob-avatar').first().boundingBox();
  check('Enter on the primary sidebar Bot opens its existing conversation with a prominent header identity',
    await selected(primaryId) && (await page.locator('#messages').innerText()).includes('主脑问题 18') &&
    primarySelected.width > idleWorker.width + 1 && primarySelected.height > idleWorker.height + 1 &&
    await page.locator('#chat-input').inputValue() === draft && originalsIntact(), { primarySelected, idleWorker });
  await sidebarOption(alphaId).focus();
  await page.keyboard.press('Space');
  check('Space on the ordinary sidebar activates another Bot without sending the draft or changing identity or permissions',
    await selected(alphaId) && (await page.locator('#messages').innerText()).includes('资料问题 18') &&
    await page.locator('#chat-input').inputValue() === draft && originalsIntact() && saved().primaryBotId === primaryId);
  await shot('ordinary-sidebar-light');

  for (const side of ['left', 'right']) {
    await setSide(side);
    check('Choosing ' + side + ' saves the preference through preload/main and keeps the current draft',
      saved().chatHistorySide === side && await page.locator('body').getAttribute('data-history-side') === side &&
      await page.locator('#chat-input').inputValue() === draft && originalsIntact() && credentialsIntact());
    await verifyNavigation(side, 1440, false);
    await verifyNavigation(side, 1024, true);
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot('right-navigation-compact-dark');
  await more(page, '#btn-jarvis-toggle');
  await settle();
  const visibleWorkers = await page.locator('#header-bot-switcher .header-bot-option').evaluateAll(options =>
    options.filter(element => element.dataset.botId !== 'appearance_primary' && element.getClientRects().length &&
      (!element.checkVisibility || element.checkVisibility())).length);
  const jarvisSize = await page.locator('#btn-avatar .ob-avatar').first().evaluate(element => {
    const rect = element.getBoundingClientRect(); return { width: rect.width, height: rect.height };
  });
  const primaryStripSize = await avatarSize(primaryId), workerStripSize = await avatarSize(betaId);
  check('Only Jarvis shows the complete top Bot avatar group with the primary Bot selected and larger than its partners',
    await page.locator('#sidebar').isHidden() && visibleWorkers === 2 && saved().activeId === primaryId &&
    saved().primaryBotId === primaryId && await page.locator('#header-bot-switcher').getAttribute('role') === 'group' &&
    await page.locator('#header-bot-switcher .header-bot-option').count() === 3 &&
    await option(primaryId).getAttribute('aria-pressed') === 'true' && await option(primaryId).getAttribute('data-primary') === 'true' &&
    primaryStripSize.width > workerStripSize.width + 1 && jarvisSize.width > workerStripSize.width + 1 &&
    (await page.locator('#bot-header .bot-name-text').innerText()) === '外观主脑' &&
    await page.locator('#chat-input').inputValue() === draft && originalsIntact(), { visibleWorkers, jarvisSize, primaryStripSize, workerStripSize });
  await option(betaId).click();
  await page.locator('#org-drawer').waitFor({ state: 'visible' });
  check('Clicking a Jarvis partner opens and focuses its workspace entry while preserving the primary conversation and draft',
    await page.locator('[data-org-bot-open="' + betaId + '"]').evaluate(element => document.activeElement === element) &&
    saved().orgMinimal === true && saved().activeId === primaryId &&
    (await page.locator('#messages').innerText()).includes('主脑问题 18') &&
    !(await page.locator('#messages').innerText()).includes('写作问题') &&
    await page.locator('#chat-input').inputValue() === draft && originalsIntact());
  await page.locator('#org-close').click();
  await option(alphaId).focus();
  await page.keyboard.press('Space');
  await page.locator('#org-drawer').waitFor({ state: 'visible' });
  check('Space on a Jarvis partner exposes its workspace through the same authorized route without switching hidden chats',
    await page.locator('[data-org-bot-open="' + alphaId + '"]').evaluate(element => document.activeElement === element) &&
    saved().orgMinimal === true && saved().activeId === primaryId && saved().primaryBotId === primaryId &&
    await page.locator('#chat-input').inputValue() === draft && originalsIntact());
  await page.locator('#org-close').click();
  await option(primaryId).focus();
  await page.keyboard.press('Enter');
  check('Enter on the primary Jarvis avatar keeps the real primary identity selected and retains its draft',
    await option(primaryId).getAttribute('aria-pressed') === 'true' && saved().activeId === primaryId &&
    await page.locator('#chat-input').inputValue() === draft && originalsIntact());
  await shot('jarvis-primary-avatar');
  const beforeRuntime = saved(), activeBeforeRuntime = beforeRuntime.activeId;
  await option(activeBeforeRuntime).focus();
  // Explicit owned main→preload runtime snapshot fixture: this exercises the
  // actual state subscription without replacing a bridge, handler or DOM.
  await (await app.browserWindow(page)).evaluate((win, snapshot) => win.webContents.send('state:changed', snapshot),
    { ...beforeRuntime, chatHistorySide: 'left' });
  await until(() => saved().savedAt > beforeRuntime.savedAt, 'runtime snapshot redraw saved');
  check('A real runtime snapshot cannot overwrite the local right-side preference or steal the existing avatar keyboard focus',
    saved().chatHistorySide === 'right' && await page.locator('body').getAttribute('data-history-side') === 'right' &&
    saved().activeId === activeBeforeRuntime && saved().orgMinimal === true &&
    await option(activeBeforeRuntime).getAttribute('aria-pressed') === 'true' && originalsIntact() &&
    await option(activeBeforeRuntime).evaluate(element => document.activeElement === element));
  await app.close(); app = null;
  await launch();
  await appAction(page, '#btn-settings');
  await page.locator('#set-tab-general').click();
  check('A real cold restart preserves the right-side setting in disk, body projection and General settings',
    saved().chatHistorySide === 'right' && await page.locator('body').getAttribute('data-history-side') === 'right' &&
    await page.locator('#s-history-side').inputValue() === 'right' && identities.length === 2 &&
    identities[0].build.sourceSha256 === identities[1].build.sourceSha256);
  await page.locator('#set-close').click();
  const tasks = await page.evaluate(() => window.grokbot.listTasks());
  const screens = await page.evaluate(() => window.grokbot.screenList());
  check('Appearance changes and Bot switching preserve exact histories, memories and credentials and start no task or screen',
    originalsIntact() && credentialsIntact() && saved().primaryBotId === primaryId &&
    tasks.tasks.length === 0 && screens.length === 0 && errors.length === 0 && requests.length === 0);
}

(async () => {
  try { await run(); }
  catch (error) {
    failure = error;
    console.error(error.stack);
    if (page) await shot('failure').catch(() => {});
  } finally {
    if (app) await app.close().catch(error => { failure ||= error; app.process().kill('SIGKILL'); });
    fs.rmSync(data, { recursive: true, force: true });
    const receipt = { ok: !failure, at: new Date().toISOString(), sourceRoot: repo, selectedApp: appPath || null,
      environment: 'Real isolated Electron DOM/preload/main/disk; three owned Bots with long histories and one explicit main-to-preload runtime snapshot fixture; no provider or channel credentials',
      identities, temporaryProfileRemoved: !fs.existsSync(data), passed: checks.length, failed: failure ? 1 : 0,
      checks, errors, requests, geometry, screenshots,
      limitation: 'Geometry and behavior acceptance; screenshots require CX Luna visual review. No real model, account or packet-capture claim.' };
    if (failure) receipt.failure = failure.message;
    fs.writeFileSync(path.join(out, 'chat-appearance-verification.json'), JSON.stringify(receipt, null, 2) + '\n');
    console.log(checks.length + (failure ? ' checks passed before failure' : '/' + checks.length + ' passed'));
    if (failure) process.exitCode = 1;
  }
})();
