'use strict';

// Real Electron / preload / persistence, using an owned, credential-free profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { revealInspector } = require('./ui-helpers');

const repo = path.resolve(__dirname, '..');
const appPath = process.argv[2] && path.resolve(process.argv[2]);
const out = process.env.OPENBOT_ADVANCED_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-advanced-evidence-'));
let profile = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-advanced-profile-'));
const profiles = [profile];
const workerId = 'advanced_worker', primaryId = 'advanced_brain';
const checks = [], errors = [], requests = [], screenshots = [];
let app, page, identity, failure;
fs.mkdirSync(out, { recursive: true });

function fixture(id, name) {
  return { id, name, avatar: 'pal-sprout', color: '#5b8cff', model: 'grok-4',
    temperature: .7, toolsEnabled: false, containerEnabled: false, permissionRevision: 0,
    agent: null, persona: 'Original owned fixture.', executionLocation: 'local',
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } };
}
const agentFixture = fixture('advanced_agent', 'OwnedAgentBot');
agentFixture.agent = { id: 'owned-cli', name: 'Owned CLI fixture', transport: 'cli', acpSupported: false };
assert.equal(new Store(profile).save({ bots: [fixture(primaryId, 'AdvancedBrain'), fixture(workerId, 'AdvancedWorker'), agentFixture],
  activeId: workerId, primaryBotId: primaryId, configOpen: false, orgMinimal: false, view: 'chat',
  shared: { files: [], skills: [] } }).ok, true);

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /^(?:ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/.test(key) ||
      /(?:API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD)$/.test(key)) delete env[key];
}
env.OPENBOT_USERDATA = profile;
const toggle = () => page.locator('#inspector-advanced-toggle');
const advanced = () => page.locator('#inspector-advanced');
const saved = () => JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8'));
const worker = () => saved().bots.find(bot => bot.id === workerId);
function check(name, ok) { assert.ok(ok, name); checks.push({ name, ok: true }); console.log('PASS | ' + name); }
async function until(fn, label) {
  const end = Date.now() + 5000;
  while (Date.now() < end) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 35)); }
  throw Error('Timeout: ' + label);
}
async function shot(name) {
  await page.screenshot({ path: path.join(out, name + '.png') });
  screenshots.push(name + '.png');
}
async function launch() {
  env.OPENBOT_USERDATA = profile;
  app = await _electron.launch({ executablePath: appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : require('electron'),
    args: appPath ? [] : [repo], cwd: repo, env, timeout: 30000 });
  page = await app.firstWindow(); page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await page.locator('#btn-more').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  identity = await app.evaluate(({ app }) => ({ appPath: app.getAppPath(), userData: app.getPath('userData'),
    packaged: app.isPackaged, version: app.getVersion() }));
  assert.equal(identity.userData, profile);
  assert.equal(identity.packaged, Boolean(appPath));
  const info = await page.evaluate(() => window.grokbot.info());
  assert.equal(info.runtime?.build.scope, 'desktop-source-v1');
  assert.equal(info.runtime.build.status, appPath ? 'manifest-recorded' : 'source-snapshot');
  assert.match(info.runtime.build.sourceSha256, /^[a-f0-9]{64}$/);
  identity.build = { scope: info.runtime.build.scope, status: info.runtime.build.status,
    sourceSha256: info.runtime.build.sourceSha256 };
  assert.equal((await page.evaluate(() => window.grokbot.getConfig())).hasKey, false);
}
async function openPanel() {
  if (!await page.locator('#cfg-name').isVisible()) {
    await page.locator('#btn-more').click(); await page.locator('#toggle-config').click();
  }
  await toggle().waitFor();
}
async function selectBot(id) {
  const button = page.locator('.bot-item[data-id="' + id + '"] .bot-select');
  await button.focus(); await button.press('Enter');
}
async function collapsed() {
  return await toggle().getAttribute('aria-expanded') === 'false' && await advanced().isHidden();
}
async function fits() {
  return page.locator('#config-panel').evaluate(panel => {
    const bounds = panel.getBoundingClientRect();
    return panel.scrollWidth <= panel.clientWidth + 1 && bounds.left >= 0 && bounds.right <= innerWidth + 1;
  });
}

async function run() {
  await launch(); await openPanel();
  check('Advanced settings starts collapsed while name, appearance and model stay reachable',
    await collapsed() && await page.locator('#cfg-name').isVisible() &&
    await page.locator('#inspector-appearance-toggle').isVisible() && await page.locator('#cfg-model').isVisible());
  const advancedControls = ['#cfg-persona', '#cfg-harness', '#cfg-temp', '#cfg-tools-enabled', '#inspector-connection', '#cfg-execution-location', '#btn-del'];
  check('Low-frequency controls exist behind the advanced entrance without being visible',
    (await Promise.all(advancedControls.map(selector => page.locator(selector).count()))).every(count => count === 1) &&
    (await Promise.all(advancedControls.map(selector => page.locator(selector).isHidden()))).every(Boolean) &&
    await toggle().getAttribute('aria-controls') === 'inspector-advanced');
  await page.locator('#cfg-name').focus();
  const leakedFocus = [];
  for (let i = 0; i < 16; i++) {
    await page.keyboard.press('Tab');
    if (await advanced().evaluate(element => element.contains(document.activeElement))) leakedFocus.push(i);
  }
  check('Collapsed advanced controls are excluded from actual keyboard Tab navigation', !leakedFocus.length);

  await page.locator('#cfg-name').fill('简洁伙伴'); await page.locator('#cfg-name').press('Enter');
  await page.locator('#cfg-model').selectOption('grok-4-fast');
  await until(() => worker().name === '简洁伙伴' && worker().model === 'grok-4-fast', 'basic settings on disk');
  check('Basic name and model edits persist to the intended Bot with advanced settings closed',
    await collapsed() && saved().bots.find(bot => bot.id === primaryId).name === 'AdvancedBrain');
  await shot('basic-light');

  await toggle().focus(); await page.keyboard.press('Enter');
  check('Enter expands the real advanced button and updates aria-expanded',
    await toggle().getAttribute('aria-expanded') === 'true' && await advanced().isVisible());
  await page.keyboard.press('Space');
  check('Space collapses the advanced button with keyboard focus retained',
    await collapsed() && await toggle().evaluate(element => element === document.activeElement));
  await page.keyboard.press('Enter');

  await revealInspector(page, '#cfg-harness');
  check('Harness selector exposes DSH as default and Pi as an explicit auxiliary option',
    await page.locator('#cfg-harness').inputValue() === '' &&
    (await page.locator('#cfg-harness option[value=""]').innerText()).includes('DeepSeek Harness') &&
    (await page.locator('#cfg-harness option[value="pi"]').innerText()).includes('辅助') &&
    await page.locator('#cfg-harness option[value="dsh"]').count() === 1);
  await page.locator('#cfg-harness').selectOption('pi');
  await until(() => worker().harness === 'pi', 'explicit Pi selection');
  await page.locator('#cfg-harness').selectOption('dsh');
  await until(() => worker().harness === 'dsh', 'explicit DSH selection');
  check('Explicit Pi and DSH choices persist only to the selected BOT',
    worker().harness === 'dsh' && !saved().bots.find(bot => bot.id === primaryId).harness);
  await shot('dsh-core-selector');
  await page.locator('#cfg-harness').selectOption('');
  await until(() => worker().harness === '', 'return to DSH application default');

  await page.locator('#cfg-persona').fill('用简洁中文回答，保留验收约定。');
  await revealInspector(page, '#cfg-temp');
  await page.locator('#cfg-temp').focus(); await page.keyboard.press('ArrowLeft');
  await revealInspector(page, '#cfg-harness'); await page.locator('#cfg-harness').selectOption('legacy');
  await page.locator('#cfg-tools-enabled').check();
  await until(() => worker().persona === '用简洁中文回答，保留验收约定。' && worker().temperature === .6 &&
    worker().harness === 'legacy' && worker().toolsEnabled === true && worker().permissionRevision === 1, 'advanced persistence');
  await toggle().click(); await toggle().click();
  check('Advanced edits survive fold and reopen through actual main-process persistence',
    await page.locator('#cfg-persona').inputValue() === '用简洁中文回答，保留验收约定。' &&
    await page.locator('#cfg-temp').inputValue() === '0.6' && await page.locator('#cfg-harness').inputValue() === 'legacy' &&
    await page.locator('#cfg-tools-enabled').isChecked());

  await selectBot(primaryId);
  check('Opening another Bot does not inherit the first Bot advanced expansion', await collapsed());
  await toggle().click(); await toggle().click();
  await selectBot(workerId);
  check('Returning to a Bot restores only its own in-session advanced expansion',
    await toggle().getAttribute('aria-expanded') === 'true' && await advanced().isVisible());
  await toggle().click();
  await page.evaluate(() => window.OpenBotInspector.reveal(document.querySelector('#cfg-harness')));
  check('Existing reveal opens the advanced ancestor and inner disclosure before focusing the target',
    await advanced().isVisible() && await toggle().getAttribute('aria-expanded') === 'true' &&
    await page.locator('#inspector-tools').getAttribute('open') !== null &&
    await page.locator('#cfg-harness').evaluate(element => element === document.activeElement));
  await toggle().evaluate(button => button.click());
  check('Collapsing while focus is inside returns focus to the advanced button',
    await collapsed() && await toggle().evaluate(element => element === document.activeElement));

  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await (await app.browserWindow(page)).evaluate(win => win.setSize(1024, 780));
    check('Compact ' + theme + ' basic panel stays inside the window without horizontal overflow', await fits());
    await shot('compact-basic-' + theme);
    await toggle().click();
    check('Compact ' + theme + ' advanced panel stays inside the window without horizontal overflow', await fits());
    await shot('compact-advanced-' + theme);
    if (theme === 'light') await toggle().click();
  }

  await app.close(); app = null; await launch(); await openPanel();
  check('A real app restart resets advanced expansion while preserving Bot settings',
    await collapsed() && worker().name === '简洁伙伴' && worker().model === 'grok-4-fast' &&
    worker().persona === '用简洁中文回答，保留验收约定。' && worker().temperature === .6 &&
    worker().harness === 'legacy' && worker().toolsEnabled === true);
  await selectBot(primaryId);
  await page.locator('#btn-more').click(); await page.locator('#btn-jarvis-toggle').click();
  assert.ok(await collapsed(), 'primary advanced settings starts closed');
  await page.locator('#btn-more').click(); await page.locator('#btn-task').click();
  check('The real More-to-Dispatch route reveals the disabled primary tool setting instead of a hidden target',
    await advanced().isVisible() && await toggle().getAttribute('aria-expanded') === 'true' &&
    await page.locator('#cfg-tools-enabled').isVisible() &&
    await page.locator('#cfg-tools-enabled').evaluate(element => element === document.activeElement) &&
    await page.locator('#task-mask').isHidden());
  await page.locator('#btn-more').click(); await page.locator('#btn-jarvis-toggle').click();
  await selectBot(agentFixture.id); await openPanel();
  await revealInspector(page, '#cfg-primary'); await page.locator('#cfg-primary').click();
  await until(async () => /已有工作空间绑定了主 Bot/.test(await page.locator('#toast').textContent()), 'workspace primary rejection');
  check('Existing workspace rejects changing its primary and preserves the original primary', saved().primaryBotId === primaryId);
  await app.close(); app = null;
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-advanced-agent-profile-')); profiles.push(profile);
  assert.equal(new Store(profile).save({ bots: [agentFixture], activeId: agentFixture.id, primaryBotId: agentFixture.id, configOpen: false, orgMinimal: false, view: 'chat', shared: { files: [], skills: [] } }).ok, true);
  await launch(); await openPanel();
  await page.locator('#btn-more').click(); await page.locator('#btn-jarvis-toggle').click();
  if (await toggle().getAttribute('aria-expanded') === 'true') await toggle().click();
  await page.locator('#btn-more').click(); await page.locator('#btn-task').click();
  check('An Agent primary without API profiles reveals the connection section instead of a missing selector',
    await page.locator('#cfg-provider').count() === 0 && await advanced().isVisible() &&
    await page.locator('#inspector-connection > summary').isVisible() &&
    await page.locator('#inspector-connection > summary').evaluate(element => element === document.activeElement) &&
    await page.locator('#task-mask').isHidden());
  const screens = await page.evaluate(() => window.grokbot.screenList());
  const tasks = await page.evaluate(() => window.grokbot.listTasks());
  check('Editing settings starts no screen or task and uses no external service',
    screens.length === 0 && tasks.tasks.length === 0 && requests.length === 0 && errors.length === 0);
}

(async () => {
  try { await run(); }
  catch (error) { failure = error; console.error(error.stack); if (page) await shot('failure').catch(() => {}); }
  finally {
    if (app) await app.close().catch(error => { failure ||= error; app.process().kill('SIGKILL'); });
    for (const ownedProfile of profiles) fs.rmSync(ownedProfile, { recursive: true, force: true });
    const receipt = { ok: !failure, at: new Date().toISOString(), sourceRoot: repo, selectedApp: appPath || null,
      environment: 'Real isolated Electron, DOM, preload, main-process persistence; no credentials or models',
      identity, temporaryProfileRemoved: profiles.every(ownedProfile => !fs.existsSync(ownedProfile)), passed: checks.length, failed: failure ? 1 : 0,
      checks, errors, requests, screenshots, limitation: 'Geometry and behavior checks; screenshot visual acceptance belongs to CX Luna.' };
    if (failure) receipt.failure = failure.message;
    fs.writeFileSync(path.join(out, 'bot-settings-advanced-verification.json'), JSON.stringify(receipt, null, 2) + '\n');
    console.log(checks.length + (failure ? ' checks passed before failure' : '/' + checks.length + ' passed'));
    if (failure) process.exitCode = 1;
  }
})();
