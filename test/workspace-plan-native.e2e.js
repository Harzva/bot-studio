'use strict';
// Signed candidate + actual IPC/stores on a disposable T7 profile. No models.
// Native chooser/confirmation answers and relaunch are controlled test seams;
// the real confirmation arguments, shutdown, startup reset and archive are checked.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { gracefulClose } = require('./org-chart-fixtures');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const { verifyArchive } = require('../src/unified-workspace-recovery');
const backup = require('../src/unified-backup-location');
const R = path.resolve(__dirname, '..'), E = process.env.OPENBOT_PLAN_NATIVE_OUTPUT, target = process.env.OPENBOT_PLAN_NATIVE_APP;
assert(E && E.startsWith('/Volumes/T7/OpenBot/build-runs/workspace-plan-integration-qrte0eci/'));
assert(target && target.startsWith('/Volumes/T7/OpenBot/build-runs/') && target.endsWith('/OpenBot.app'));
const input = process.env.OPENBOT_PLAN_NATIVE_INPUT; assert(input && path.isAbsolute(input));
const lockFile = '/Users/mac/Applications/.OpenBot.canonical-install.lock/owner.json';
function owned() { const l = JSON.parse(fs.readFileSync(lockFile)); assert.equal(l.owner, 'WORKSPACE-PLAN-FLYWHEEL-20261026'); assert.equal(l.nonce, process.env.OPENBOT_PLAN_LOCK_NONCE); }
owned();
const xml = require('node:child_process').execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/T7'], { encoding: 'utf8' });
for (const value of [backup.VOLUME_UUID, '<string>apfs</string>', '<string>/Volumes/T7</string>']) assert(xml.includes(value));
assert.notEqual(fs.statSync('/Volumes/T7').dev, fs.statSync('/Volumes').dev);
assert(fs.statfsSync('/Volumes/T7').bavail * fs.statfsSync('/Volumes/T7').bsize > 10 * 1024 ** 3);
assert(!fs.existsSync(E)); fs.mkdirSync(E, { mode: 0o700 });
const home = path.join(E, 'profile'); fs.mkdirSync(home, { mode: 0o700 });
const recovery = path.join(backup.RECOVERY_BASE, 'workspace-plan-qa-' + crypto.randomUUID());
fs.mkdirSync(recovery, { mode: 0o700 });
fs.writeFileSync(home + backup.CONFIG_SUFFIX, JSON.stringify({ schema: backup.SCHEMA, home, root: recovery, mountPath: backup.MOUNT_PATH, volumeUUID: backup.VOLUME_UUID }), { mode: 0o600 });
backup.resolveBackupLocation(home).assertCurrent();
new Store(home).save({ primaryBotId: 'preserved_owner', activeId: 'preserved_owner', bots: [{ id: 'preserved_owner', name: '保留的原有 BOT', harness: 'dsh', model: 'unused', providerId: 'preserved', persona: 'PRESERVE', toolsEnabled: false, containerEnabled: false, messages: [], files: [], skills: [], memory: { profile: '', journal: [] } }], shared: { skills: [], files: [] } });
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ activeProfileId: 'preserved', profiles: [{ id: 'preserved', name: '保留配置', model: 'unused', baseUrl: 'https://unused.invalid/v1', apiKey: '' }] }), { mode: 0o600 });
fs.writeFileSync(path.join(home, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }));
const expected = fingerprint(R).sourceSha256, report = { status: 'running', sourceSha256: expected, profile: home, recovery, checks: [], screenshots: [], seams: ['native file chooser selects exact authorized fixture', 'native confirmation answers recorded/cancel then accept', 'relaunch and first quit held until test debugger detaches'], modelRuns: 0, nativeConfirmationPixelsReviewed: false };
let app, page, failure;
const write = () => fs.writeFileSync(path.join(E, 'result.json'), JSON.stringify(report, null, 2));
const pass = label => { report.checks.push(label); write(); };
const state = () => page.evaluate(() => window.grokbot.loadState());
const action = (name, input = {}) => page.evaluate(({ name, input }) => window.grokbot.workspacePlan(name, input), { name, input });
async function shot(name) { await page.screenshot({ path: path.join(E, name + '.png') }); report.screenshots.push(name + '.png'); write(); }
async function launch() {
  owned(); app = await _electron.launch({ executablePath: target + '/Contents/MacOS/OpenBot', args: ['--use-mock-keychain'], cwd: R, env: { ...process.env, OPENBOT_USERDATA: home, TMPDIR: process.env.TMPDIR }, timeout: 45000 });
  const end = Date.now() + 45000;
  while (!app.windows().some(p => p.url().includes('/renderer/index.html'))) { if (Date.now() > end) throw Error('Workbench startup timeout'); await new Promise(r => setTimeout(r, 100)); }
  page = app.windows().find(p => p.url().includes('/renderer/index.html')); page.setDefaultTimeout(15000); await page.locator('#btn-settings').waitFor();
  const identity = await app.evaluate(({ app }) => ({ source: app.getAppPath(), home: app.getPath('userData'), pid: process.pid, version: app.getVersion() }));
  assert.equal(identity.source, target + '/Contents/Resources/app.asar'); assert.equal(identity.home, home);
  const info = await page.evaluate(() => window.grokbot.info()); assert.equal(info.runtime.build.sourceSha256, expected);
  report.launches ||= []; report.launches.push(identity); write();
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('/renderer/index.html')); w.setSize(1440, 940); w.show(); });
}
async function close() {
  if (!app) return; const closing = app; app = null;
  const proof = await gracefulClose(closing, E, { timeoutMs: 60000 }); assert(proof.graceful);
  report.quits ||= []; report.quits.push(proof); write();
  const archive = await waitForProfileArchive({ home, timeoutMs: 60000 });
  if (archive.status === 'complete') assert.equal((await verifyArchive({ archiveDirectory: archive.archiveDirectory })).valid, true);
  report.archives ||= []; report.archives.push(archive); write();
}
(async () => {
  try {
    await launch(); const before = await state(), original = before.bots.find(b => b.id === 'preserved_owner');
    const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'))), originalProfile = config.profiles.find(p => p.id === 'preserved');
    await app.evaluate(({ dialog }, input) => { global.__planChooser = dialog.showOpenDialog; dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [input] }); }, input);
    await page.locator('#btn-settings').click(); await page.locator('#set-tab-data').click(); await page.locator('#set-fleet-import').click();
    await page.getByRole('button', { name: '初始化空间', exact: true }).waitFor();
    assert.equal((await state()).bots.length, before.bots.length); pass('Preview through existing settings import performs no BOT writes'); await shot('native-preview');
    await page.getByRole('button', { name: '初始化空间', exact: true }).click();
    await page.waitForFunction(() => window.grokbot.workspacePlan('list', {}).then(r => r.batches?.some(b => b.status === 'applied')));
    const batches = await action('list'), batch = batches.batches.find(b => b.status === 'applied'); assert.equal(batch.botIds.length, 9);
    const after = await state(); assert.equal(after.bots.length, before.bots.length + 9); assert.deepEqual(after.bots.find(b => b.id === original.id), original);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'config.json'))).profiles.find(p => p.id === 'preserved'), originalProfile);
    pass('Nine BOTs initialized; original BOT and configured profile preserved'); await shot('native-initialized');
    const detail = await action('inspect', { batchId: batch.batchId }); assert(detail.ok); report.inspect = { ok: detail.ok, keys: Object.keys(detail) };
    const preview = await action('reset-preview', { batchId: batch.batchId }); assert(preview.ok); assert.equal(preview.summary.backupRoot, recovery);
    await app.evaluate(({ dialog }) => { global.__planDialog = dialog.showMessageBox; dialog.showMessageBox = async (_window, options) => { global.__planWarning = options; return { response: 0 }; }; });
    const cancelled = await action('reset', { resetToken: preview.resetToken, confirmation: '确认重置这个空间' }); assert.equal(cancelled.canceled, true); assert.equal((await state()).bots.length, after.bots.length);
    const warning = await app.evaluate(() => global.__planWarning); assert.equal(warning.defaultId, 0); assert.equal(warning.cancelId, 0); assert(warning.detail.includes(recovery)); assert(warning.detail.includes('完整备份校验成功'));
    report.warning = warning; pass('Native confirmation defaults to cancel and names backup path; cancel preserves data');
    const next = await action('reset-preview', { batchId: batch.batchId });
    await app.evaluate(({ app, dialog }) => { global.__planQuit = app.quit.bind(app); global.__planRelaunch = app.relaunch.bind(app); app.quit = () => { global.__planQuitRequested = true; }; app.relaunch = () => { global.__planRelaunchRequested = true; }; dialog.showMessageBox = async () => ({ response: 1 }); });
    const scheduled = await action('reset', { resetToken: next.resetToken, confirmation: '确认重置这个空间' }); assert(scheduled.ok && scheduled.restartRequired);
    await new Promise(r => setTimeout(r, 250)); assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'bots.json'))).bots.length, after.bots.length);
    await app.evaluate(({ app, dialog }) => { if (!global.__planQuitRequested || !global.__planRelaunchRequested) throw Error('Reset did not request restart'); app.quit = global.__planQuit; app.relaunch = global.__planRelaunch; dialog.showMessageBox = global.__planDialog; dialog.showOpenDialog = global.__planChooser; });
    pass('Confirmed reset schedules startup transaction without early deletion'); await close(); await launch();
    const end = await state(); assert.equal(end.bots.length, before.bots.length); assert.deepEqual(end.bots.find(b => b.id === original.id), original);
    const result = await action('list'); assert.equal(result.lastResult.status, 'reset'); assert(result.lastResult.backupPath.startsWith(recovery + '/'));
    assert.equal((await verifyArchive({ archiveDirectory: result.lastResult.backupPath })).valid, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(result.lastResult.backupPath, 'data/profile/bots.json'))).bots.length, after.bots.length);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'config.json'))).profiles.find(p => p.id === 'preserved'), originalProfile);
    pass('Normal restart archives complete pre-reset data on T7 and removes only imported BOTs');
    report.resetReceipt = result.lastResult; await shot('native-after-reset'); report.status = 'passed';
  } catch (error) { failure = error; report.status = 'failed'; report.error = { message: error.message, stack: error.stack }; }
  finally { try { await close(); } catch (error) { report.closeError = error.message; report.status = 'failed'; failure ||= error; } write(); }
  if (failure) throw failure; console.log(JSON.stringify({ status: report.status, checks: report.checks.length, output: E }));
})().catch(e => { console.error(e.message); process.exitCode = 1; });
