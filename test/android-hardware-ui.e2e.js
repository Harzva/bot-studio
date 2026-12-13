'use strict';

// Source Electron with an IPC fixture. It never runs adb or touches a phone.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const harness = require('./full-integration-candidate-helper');
const { gracefulClose } = require('./org-chart-fixtures');

const root = path.resolve(__dirname, '..');
const evidenceParent = '/Volumes/酷狼/Benchmark/OpenBot/runs/android-connector-20261023-89611934';
const canonicalApp = path.join(os.homedir(), 'Applications', 'OpenBot.app');
const selectedApp = process.env.OPENBOT_E2E_APP ? path.resolve(process.env.OPENBOT_E2E_APP) : null;
const appPath = selectedApp ? fs.realpathSync(selectedApp) : null;
const sourceIdentity = fingerprint(root);
function verifyPackagedApp() {
  if (!appPath) return null;
  assert.equal(selectedApp, appPath, 'Packaged App cannot be reached through a symlink or alias');
  assert.notEqual(appPath, canonicalApp, 'Never launch the canonical App');
  if (fs.existsSync(canonicalApp)) assert.notEqual(appPath, fs.realpathSync(canonicalApp), 'Never launch an alias of the canonical App');
  const rootStat = fs.lstatSync(appPath);
  assert(rootStat.isDirectory() && !rootStat.isSymbolicLink() && rootStat.uid === process.getuid(), 'Packaged App must be an owned directory');
  assert(appPath.endsWith('.app'), 'OPENBOT_E2E_APP must select an App bundle');
  const executable = path.join(appPath, 'Contents/MacOS/OpenBot');
  const archive = path.join(appPath, 'Contents/Resources/app.asar');
  for (const file of [executable, archive]) {
    const stat = fs.lstatSync(file);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid() && fs.realpathSync(file) === file,
      'Packaged App files must be owned regular files without aliases');
  }
  fs.accessSync(executable, fs.constants.X_OK);

  // Reuse the strict full-integration verifier for its exact frozen artifact.
  // This App is built from native-full-integration, whereas this UI harness is
  // intentionally hosted by native-android-phone.
  if (appPath === harness.candidateApp) {
    return harness.validateFullIntegrationCandidate(appPath, harness.evidenceRoot, harness.sourceRoot);
  }
  const tempRoots = new Set([fs.realpathSync(os.tmpdir()), '/private/tmp']);
  const inTempBuild = Array.from(tempRoots).some(tempRoot => {
    const relativeTemp = path.relative(tempRoot, appPath);
    return !relativeTemp.startsWith('..' + path.sep) && relativeTemp !== '..' &&
      /^openbot-build\.[A-Za-z0-9]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/.test(relativeTemp);
  });
  const inEvidence = appPath.startsWith(evidenceParent + path.sep);
  const inResearch = appPath.startsWith(path.resolve(root, '..', 'research') + path.sep);
  const inBuildVolume = appPath.startsWith('/Volumes/酷狼/构建产物/OpenBot/');
  assert(inTempBuild || inEvidence || inResearch || inBuildVolume,
    'Only an owned task candidate or build output may be launched');

  const asar = require('@electron/asar');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  const pkg = JSON.parse(asar.extractFile(archive, 'package.json').toString());
  assert.equal(build.version, require('../package.json').version);
  assert.equal(pkg.version, build.version);
  assert.equal(build.sourceSha256, sourceIdentity.sourceSha256, 'Packaged source must match this checkout');
  assert.deepEqual(build.files, sourceIdentity.files, 'Packaged source files must match this checkout');
  return { app: appPath, version: build.version, sourceSha256: build.sourceSha256,
    asarSha256: crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex') };
}
const candidateBuild = verifyPackagedApp();
function assertCandidateSealed() {
  assert.deepEqual(fingerprint(root), sourceIdentity, 'Source inputs must remain unchanged during acceptance');
  if (appPath) assert.deepEqual(verifyPackagedApp(), candidateBuild, 'Packaged candidate must remain unchanged');
}
const evidenceRootStat = fs.lstatSync(evidenceParent);
assert(evidenceRootStat.isDirectory() && !evidenceRootStat.isSymbolicLink() && fs.realpathSync(evidenceParent) === evidenceParent,
  'The supplied evidence directory must be a real directory');
let out;
if (process.env.OPENBOT_E2E_OUT) {
  out = path.resolve(process.env.OPENBOT_E2E_OUT);
  assert.equal(path.dirname(out), evidenceParent, 'OPENBOT_E2E_OUT must be a fresh directory under the supplied evidence root');
  assert(!fs.existsSync(out), 'OPENBOT_E2E_OUT must be new for this run');
  fs.mkdirSync(out, { mode: 0o700 });
} else out = fs.mkdtempSync(path.join(evidenceParent, 'android-hardware-ui-'));
const isolated = harness.createIsolatedUiHome('openbot-android-hardware-ui-');
const { owned, profile, env } = isolated;
const primary = { id: 'phone_ui_primary', name: '桌面主 Bot', avatar: 'pal-sprout', color: '#5b8cff', model: 'fixture-model',
  temperature: .7, toolsEnabled: false, containerEnabled: false, permissionRevision: 0, executionLocation: 'local',
  providerId: '', harness: '', agent: null, persona: 'UI fixture only', messages: [], files: [], skills: [],
  channels: { telegram: { connected: false, token: '' } }, memory: { profile: '', journal: [] } };
const worker = { ...primary, id: 'phone_ui_worker', name: '配送测试 Bot' };
assert.equal(new Store(profile).save({ bots: [primary, worker], activeId: primary.id, primaryBotId: primary.id,
  orgMinimal: false, configOpen: false, view: 'chat', shared: { files: [], skills: [] } }).ok, true);
const devices = [
  { id: 'fixture-phone-online', name: '测试夹具 · Pixel 9 Pro', state: 'device', busy: true,
    grants: [{ botId: primary.id, packages: ['com.android.settings'] }] },
  { id: 'fixture-phone-unauthorized', name: '测试夹具 · USB 调试待确认', state: 'unauthorized', busy: false, grants: [] },
  { id: 'fixture-phone-offline', name: '测试夹具 · 离线 Android', state: 'offline', busy: false,
    grants: [{ botId: primary.id, packages: ['com.android.settings'] }] }
];
const bots = [{ id: primary.id, name: primary.name }, { id: worker.id, name: worker.name }];
const report = { ok: false, evidenceType: appPath ? 'packaged-electron-with-explicit-IPC-fixtures' : 'source-electron-with-explicit-IPC-fixtures', sourceRoot: root,
  evidenceDirectory: out, isolatedProfile: profile, selectedApp: appPath, candidateBuild, packaged: !!appPath,
  fixtureNotice: 'All phone rows are synthetic test fixtures; no adb call or phone operation ran.',
  screenshots: [], checks: [], ipcCalls: [] };
let app, page, failure;
function check(name, condition) { assert.ok(condition, name); report.checks.push(name); console.log('PASS | ' + name); }
async function waitFor(fn, description) {
  const end = Date.now() + 12000;
  while (Date.now() < end) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 40)); }
  throw new Error('Timeout: ' + description);
}
async function shot(name, options) {
  const details = await page.evaluate(() => ({
    language: document.documentElement.lang,
    dark: matchMedia('(prefers-color-scheme: dark)').matches,
    rootBackground: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
    scrollTop: document.querySelector('.settings-panels').scrollTop,
    scrollHeight: document.querySelector('.settings-panels').scrollHeight
  }));
  await page.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled', ...(options || {}) });
  report.screenshots.push({ name: name + '.png', ...details });
}
async function openApps() {
  await page.locator('#btn-settings').click();
  await page.locator('#set-mask').waitFor({ state: 'visible' });
  await page.locator('#set-tab-apps').click();
  await page.locator('#set-panel-apps').waitFor({ state: 'visible' });
}

async function run() {
  assertCandidateSealed();
  app = await _electron.launch({ executablePath: appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : require('electron'),
    args: appPath ? [] : [root], cwd: root,
    env: { ...env, OPENBOT_USERDATA: profile, PATH: '/usr/bin:/bin', LANG: 'zh_CN.UTF-8', TZ: 'Asia/Shanghai' }, timeout: 45000 });
  page = await app.firstWindow(); page.setDefaultTimeout(10000);
  page.on('pageerror', error => { (report.pageErrors ||= []).push(error.message); });
  await page.locator('#chat-input').waitFor({ state: 'attached' });
  const identity = await app.evaluate(({ app }) => ({ appPath: app.getAppPath(), userData: app.getPath('userData'), home: process.env.HOME,
    executable: process.execPath, version: app.getVersion(), packaged: app.isPackaged }));
  assert.equal(identity.userData, profile, 'Electron uses only the isolated UI profile');
  assert.equal(identity.home, env.HOME, 'Electron HOME remains isolated');
  assert.equal(identity.packaged, !!appPath, 'The selected launch mode must match Electron package identity');
  assert.equal(identity.appPath, appPath ? path.join(appPath, 'Contents/Resources/app.asar') : root);
  assert.equal(identity.version, candidateBuild ? candidateBuild.version : require('../package.json').version);
  if (appPath) assert.equal(fs.realpathSync(identity.executable), path.join(appPath, 'Contents/MacOS/OpenBot'));
  report.identity = identity;
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  await waitFor(() => page.locator('#set-theme').isEnabled(), 'theme preference ready');
  await page.evaluate(() => window.grokbot.setAppearance('light'));
  await waitFor(() => page.evaluate(() => !matchMedia('(prefers-color-scheme: dark)').matches), 'light appearance applied');

  await app.evaluate(({ ipcMain }, fixture) => {
    const handlers = ipcMain._invokeHandlers;
    const listHandler = handlers.get('android-phone:list');
    const grantHandler = handlers.get('android-phone:grant');
    const stopHandler = handlers.get('android-phone:stop');
    if (!listHandler || !grantHandler || !stopHandler) throw new Error('Android phone IPC handlers are missing');
    global.__androidUiFixture = { mode: 'wrapped', devices: fixture.devices, bots: fixture.bots, calls: [] };
    handlers.set('android-phone:list', async () => {
      global.__androidUiFixture.calls.push({ action: 'list' });
      if (global.__androidUiFixture.mode === 'error') return { ok: false, message: '测试夹具：USB 调试桥不可用' };
      const devices = structuredClone(global.__androidUiFixture.devices);
      return { ok: true, devices: global.__androidUiFixture.mode === 'flat' ? devices : { devices }, bots: structuredClone(global.__androidUiFixture.bots) };
    });
    handlers.set('android-phone:grant', async (_event, request) => {
      global.__androidUiFixture.calls.push({ action: 'grant', request: structuredClone(request) });
      const device = global.__androidUiFixture.devices.find(item => item.id === request.deviceId);
      if (!device || (request.enabled && device.state !== 'device')) return { ok: false, message: '测试夹具：设备不可用' };
      device.grants = device.grants.filter(item => item.botId !== request.botId);
      if (request.enabled) device.grants.push({ botId: request.botId, packages: request.packages.slice() });
      return { ok: true, deviceId: device.id, grants: structuredClone(device.grants) };
    });
    handlers.set('android-phone:stop', async (_event, request) => {
      global.__androidUiFixture.calls.push({ action: 'stop', request: structuredClone(request) });
      const device = global.__androidUiFixture.devices.find(item => item.id === request.deviceId);
      if (device) device.busy = false;
      return { ok: true, deviceId: request.deviceId, stopped: true, draining: false };
    });
  }, { devices, bots });

  await openApps();
  const apps = page.locator('#set-panel-apps');
  const hardware = apps.locator('#apps-hardware');
  check('Hardware settings are mounted before the desktop Main Bot target and keep the five planned catalog entries',
    await hardware.count() === 1 && await apps.locator('.apps-hardware').evaluate(el => el.compareDocumentPosition(document.querySelector('.apps-target')) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
    await apps.locator('.hardware-device[data-support-level="planned"]').count() === 5);
  check('Opening App connections does not discover phones automatically',
    (await app.evaluate(() => global.__androidUiFixture.calls.filter(call => call.action === 'list').length)) === 0);

  await page.locator('#apps-hardware-open').click();
  await page.locator('#hardware-phone-refresh').click();
  await waitFor(() => apps.locator('.hardware-phone-device').count().then(count => count === 3), 'synthetic phone rows rendered');
  check('Explicit Refresh shows online, unauthorized, and offline states as distinct text',
    /1 部在线/.test(await page.locator('#hardware-phone-status').innerText()) &&
    await page.locator('[data-device-id="fixture-phone-online"] .hardware-phone-device-state').innerText() === '在线' &&
    /待在手机上允许 USB 调试/.test(await page.locator('[data-device-id="fixture-phone-unauthorized"] .hardware-phone-device-state').innerText()) &&
    await page.locator('[data-device-id="fixture-phone-offline"] .hardware-phone-device-state').innerText() === '离线');
  const online = page.locator('[data-device-id="fixture-phone-online"]');
  const unauthorized = page.locator('[data-device-id="fixture-phone-unauthorized"]');
  const offline = page.locator('[data-device-id="fixture-phone-offline"]');
  check('Only returned Bots are selectable; unauthorized and offline phones cannot be granted access',
    JSON.stringify(await online.locator('.hardware-phone-bot option').evaluateAll(options => options.map(option => option.value))) === JSON.stringify(['', primary.id, worker.id]) &&
    await unauthorized.locator('.hardware-phone-app input').evaluateAll(inputs => inputs.every(input => input.disabled)) &&
    await online.locator('.hardware-phone-save').innerText() === '选择 Bot' &&
    await offline.locator('.hardware-phone-save').innerText() === '撤销授权' &&
    await offline.locator('.hardware-phone-save').isEnabled());
  check('An offline phone preselects its saved, returned Bot and allows revocation while app edits stay disabled',
    await offline.locator('.hardware-phone-bot').inputValue() === primary.id &&
    await offline.locator('.hardware-phone-app input').evaluateAll(inputs => inputs.every(input => input.disabled)));
  await shot('light1440');
  await offline.locator('.hardware-phone-save').click();
  await waitFor(async () => (await app.evaluate(() => global.__androidUiFixture.calls.filter(call => call.action === 'grant').length)) === 1, 'offline revoke sent');
  const offlineRevoke = await app.evaluate(() => global.__androidUiFixture.calls.find(call => call.action === 'grant'));
  check('Offline revoke sends one disabled grant update with an empty package set',
    offlineRevoke.request.deviceId === 'fixture-phone-offline' && offlineRevoke.request.botId === primary.id &&
    offlineRevoke.request.enabled === false && offlineRevoke.request.packages.length === 0);
  check('Stop stays visible for online, unauthorized, and offline device rows',
    await online.locator('.hardware-phone-stop').isVisible() && await online.locator('.hardware-phone-stop').isEnabled() &&
    await unauthorized.locator('.hardware-phone-stop').isVisible() && await offline.locator('.hardware-phone-stop').isVisible());
  check('Phone-specific labels distinguish Bot and Stop controls across rows',
    (await online.locator('.hardware-phone-bot').getAttribute('aria-label')).includes('Pixel 9 Pro') &&
    (await online.locator('.hardware-phone-stop').getAttribute('aria-label')).includes('Pixel 9 Pro'));
  check('Active task status is reported without inventing a task title',
    await online.locator('.hardware-phone-task').innerText() === '有任务正在使用此手机。' &&
    await online.locator('.hardware-phone-task').getAttribute('data-active') === 'true');

  await online.locator('.hardware-phone-bot').selectOption(primary.id);
  await online.locator('.hardware-phone-app input[value="com.sankuai.meituan"]').check();
  const save = online.locator('.hardware-phone-save');
  check('A changed app grant has one inline save action', await online.locator('.hardware-phone-save').count() === 1 && await save.innerText() === '保存授权' && await save.isEnabled());
  await save.focus(); await page.keyboard.press('Enter');
  await waitFor(() => online.locator('.hardware-phone-feedback').innerText().then(text => text === '手机应用授权已保存。'), 'grant saved');
  let calls = await app.evaluate(() => global.__androidUiFixture.calls);
  let grantCall = calls.find(call => call.action === 'grant' && call.request.deviceId === 'fixture-phone-online');
  check('Grant sends only the selected returned Bot, device, and supported app package',
    grantCall.request.deviceId === 'fixture-phone-online' && grantCall.request.botId === primary.id && grantCall.request.enabled === true &&
    grantCall.request.packages.includes('com.android.settings') && grantCall.request.packages.includes('com.sankuai.meituan') &&
    !grantCall.request.packages.includes('com.sankuai.meituan.takeoutnew'));
  await online.locator('.hardware-phone-app input[value="com.android.settings"]').uncheck();
  await online.locator('.hardware-phone-app input[value="com.sankuai.meituan"]').uncheck();
  const revoke = online.locator('.hardware-phone-save');
  check('The same inline save action becomes Revoke when no supported apps remain', await revoke.innerText() === '撤销授权' && await revoke.isEnabled());
  await revoke.click();
  await waitFor(async () => (await app.evaluate(() => global.__androidUiFixture.calls.filter(call => call.action === 'grant' && call.request.deviceId === 'fixture-phone-online').length)) === 2, 'revoke sent');
  calls = await app.evaluate(() => global.__androidUiFixture.calls);
  check('Revoke clears the selected Bot grant in one call',
    calls.filter(call => call.action === 'grant' && call.request.deviceId === 'fixture-phone-online')[1].request.enabled === false &&
    calls.filter(call => call.action === 'grant' && call.request.deviceId === 'fixture-phone-online')[1].request.packages.length === 0);

  await online.locator('.hardware-phone-stop').click();
  await waitFor(() => online.locator('.hardware-phone-task').innerText().then(text => text === '当前没有活动任务。'), 'stop returned idle state');
  calls = await app.evaluate(() => global.__androidUiFixture.calls);
  check('Stop is actionable and reports the returned idle result', calls.some(call => call.action === 'stop' && call.request.deviceId === 'fixture-phone-online'));

  await app.evaluate(() => { global.__androidUiFixture.mode = 'flat'; });
  await page.locator('#hardware-phone-refresh').click();
  await waitFor(() => page.locator('#hardware-phone-status').innerText().then(text => text.includes('已发现 3 部手机')), 'flat phone list normalized');
  check('The renderer also accepts the flat phone list shape', await online.count() === 1 && await online.locator('.hardware-phone-device-state').innerText() === '在线');
  await app.evaluate(() => { global.__androidUiFixture.mode = 'error'; });
  await page.locator('#hardware-phone-refresh').click();
  await waitFor(() => page.locator('#hardware-phone-status').innerText().then(text => text.includes('刷新失败：测试夹具：USB 调试桥不可用')), 'refresh error surfaced');
  check('Refresh errors are visible and stale rows are explicitly marked',
    await page.locator('#hardware-phone-status').getAttribute('data-state') === 'error' &&
    /上次读取/.test(await page.locator('[data-device-id="fixture-phone-online"] .hardware-phone-device-state').innerText()));
  await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 800));
  await page.evaluate(() => window.grokbot.setAppearance('dark'));
  await waitFor(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), 'dark appearance applied');
  await shot('dark980');

  const search = page.locator('#set-search');
  await search.fill('Android phone');
  await waitFor(() => page.locator('#set-search-list button').count().then(count => count === 1), 'hardware search result appears');
  check('Settings search finds the hardware section by Android phone terms',
    await page.locator('#set-search-list button').innerText().then(text => text.includes('硬件设备')));
  await page.locator('#set-search-list button').click();
  const hardwareSummary = page.locator('#apps-hardware-open');
  await hardwareSummary.focus();
  if (await hardware.getAttribute('open') !== null) await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  check('Selecting the search result returns to App connections and opens the hardware section by keyboard',
    !(await page.locator('#set-search-results').isVisible()) && await hardware.getAttribute('open') !== null);
  await shot('android-search-opened');

  await page.locator('.settings-panels').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await shot('apps-page-bottom');
  check('The existing software application section remains available below hardware',
    await page.locator('#apps-software-title').count() === 1 && await page.locator('.apps-card').count() > 0);

  report.ipcCalls = await app.evaluate(() => global.__androidUiFixture.calls);
  report.pageErrors = report.pageErrors || [];
  check('No renderer errors occurred during the UI interactions', report.pageErrors.length === 0);
  assertCandidateSealed();
  report.finalSourceSha256 = fingerprint(root).sourceSha256;
  report.ok = true;
}

async function close() {
  if (app) {
    const closing = app; app = null;
    const proof = await gracefulClose(closing, out, { timeoutMs: 60000 });
    report.lifecycle = proof;
  }
  if (fs.existsSync(owned)) harness.removeOwnedUiHome(owned);
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}

run().catch(error => { failure = error; report.error = { message: error.message, stack: error.stack }; }).finally(async () => {
  try { assertCandidateSealed(); report.finalSourceSha256 = fingerprint(root).sourceSha256; }
  catch (error) { report.sourceSealError = { message: error.message, stack: error.stack }; failure ||= error; }
  try { await close(); } catch (error) { report.teardownError = { message: error.message, stack: error.stack }; failure ||= error; }
  console.log(JSON.stringify(report, null, 2));
  if (failure || report.teardownError) process.exitCode = 1;
});
