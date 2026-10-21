#!/usr/bin/env node
'use strict';
// Isolated source-Electron UI acceptance for the supervisor permission panel.
// Uses a local HTTPS market fixture and a private OPENBOT_USERDATA directory.
// It never touches the installed application, the user's real home, or a real account.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../scripts/build-manifest');
const { revealInspector } = require('./ui-helpers');

const root = path.resolve(__dirname, '..');
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-supervision-permission-ui-'));
const home = path.join(owned, 'home');
const out = path.resolve(process.env.OPENBOT_E2E_OUT || path.join(root, '..', 'native-mainline-evidence', '20261021-supervisor-longtask', 'delegated-supervisor-final', 'ui'));
const sourceSha256 = fingerprint().sourceSha256;
const runId = new Date().toISOString().replace(/[-:.TZ]/g, '') + '-' + process.pid;
const receiptName = 'supervisor-permission-ui-' + runId + '.json';
const fixture = path.join(__dirname, 'fixtures', 'market-registry');
const checks = [], shots = [], launches = [];
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
fs.mkdirSync(out, { recursive: true, mode: 0o700 });

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  throw new Error('Timeout: ' + label);
}

const tlsKey = path.join(owned, 'key.pem');
const tlsCert = path.join(owned, 'cert.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', tlsKey,
  '-out', tlsCert, '-days', '2', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
const registryServer = https.createServer({ key: fs.readFileSync(tlsKey), cert: fs.readFileSync(tlsCert) }, (req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'https://localhost').pathname); }
  catch (_) { res.writeHead(400); res.end('bad path'); return; }
  const target = path.resolve(fixture, '.' + pathname);
  if (!target.startsWith(fixture + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(fs.readFileSync(target));
});

let app, page, failure, primaryId, supervisorId;
const api = async (expression, ...args) => page.evaluate(async ({ expression, args }) => {
  const fn = new Function('api', 'args', 'return (' + expression + ').apply(null, args)');
  return await fn(window.grokbot, args);
}, { expression, args });
const readPermission = async () => {
  const result = await page.evaluate(id => window.grokbot.supervisionPermissionGet({ botId: id }), supervisorId);
  assert.equal(result.ok, true, result.message);
  return result.data;
};
const readInstall = async () => {
  const result = await page.evaluate(() => window.grokbot.marketInstallStatus());
  assert.equal(result.ok, true, result.message);
  return result.data.find(row => row.entryId === 'awesome/supervisor');
};
async function screenshot(name) {
  const file = path.join(out, Date.now() + '-' + name + '.png');
  await page.screenshot({ path: file, animations: 'disabled', fullPage: false });
  shots.push(path.basename(file));
  return file;
}
async function launch(extraArgs = []) {
  const env = { ...process.env, OPENBOT_USERDATA: home, NODE_EXTRA_CA_CERTS: path.join(owned, 'ca.pem') };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'GROKBOT_USERDATA']) delete env[key];
  app = await _electron.launch({ executablePath: require('electron'), args: [root, ...extraArgs], cwd: root, env, timeout: 30000 });
  page = await app.firstWindow();
  await page.waitForFunction(() => !!window.grokbot && !!document.querySelector('#btn-new-bot'));
  const info = await app.evaluate(({ app }) => {
    const req = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    return { appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged,
      sourceSha256: req(app.getAppPath() + '/scripts/build-manifest').fingerprint().sourceSha256 };
  });
  assert.equal(info.appPath, root);
  assert.equal(info.userData, home);
  assert.equal(info.packaged, false);
  assert.equal(info.sourceSha256, sourceSha256);
  launches.push(info);
}
async function quit() {
  if (!app) return;
  const child = app.process();
  await app.evaluate(({ app }) => app.quit());
  await until(() => child.exitCode !== null, 'normal source Electron exit', 30000);
  assert.equal(child.exitCode, 0);
  app = null; page = null;
}
async function openMarket(tab = 'installed') {
  if (!await page.locator('#ob-market[open]').count()) {
    if (!await page.locator('#btn-market').isVisible()) await page.click('#btn-more');
    await page.click('#btn-market');
  }
  await page.waitForSelector('#ob-market[open]');
  await page.click('#ob-market [data-tab="' + tab + '"]');
  await until(() => page.locator('#ob-market > .ob-market-status').textContent().then(text => !/正在读取市场|Loading market/.test(text)), 'market load completes');
}
async function closeMarket() {
  if (await page.locator('#ob-market[open]').count()) {
    await page.locator('#ob-market header button').first().click();
    await page.waitForSelector('#ob-market[open]', { state: 'hidden' });
  }
}
async function selectSupervisorRow() {
  const row = page.locator('#ob-market .ob-market-row[data-market-id="awesome/supervisor"]');
  await row.waitFor({ state: 'visible' });
  await row.click();
  await until(() => page.locator('#ob-market-supervision-permission-grant, #ob-market-supervision-permission-revoke').count().then(count => count === 1), 'permission panel action appears');
}

(async () => {
  await new Promise(resolve => registryServer.listen(0, '127.0.0.1', resolve));
  fs.copyFileSync(tlsCert, path.join(owned, 'ca.pem'));
  await launch();

  // Use the visible creation flow so renderer state has completed its normal host flush.
  await page.locator('#btn-new-bot').press('Enter');
  await page.fill('#m-name', 'Fixture API BOT');
  await page.waitForFunction(() => document.querySelector('#m-executor-trigger')?.disabled === false);
  await page.locator('#m-model').selectOption('custom');
  await page.locator('#m-model-custom').fill('fixture-model');
  await page.click('#m-create');
  await page.locator('#modal-mask').waitFor({ state: 'hidden', timeout: 30000 });
  let state = await page.evaluate(() => window.grokbot.loadState());
  primaryId = state.primaryBotId;
  assert.ok(primaryId && state.bots.some(bot => bot.id === primaryId), 'capture the real primary after initial BOT creation');
  assert.equal(state.primaryBotId, primaryId);
  checks.push('fresh source home starts with a separate primary API BOT');

  const sourceState = await page.evaluate(() => window.grokbot.marketSources());
  assert.equal(sourceState.ok, true, sourceState.message);
  for (const source of sourceState.data) {
    if (source.enabled !== false) {
      const disabled = await page.evaluate(id => window.grokbot.marketSetSourceEnabled({ id, enabled: false }), source.id);
      assert.equal(disabled.ok, true, disabled.message);
    }
  }
  const registryUrl = 'https://127.0.0.1:' + registryServer.address().port + '/registry/index.json';
  const sourceAdded = await page.evaluate(url => window.grokbot.marketAddSource({ url, label: 'Local supervisor fixture' }), registryUrl);
  assert.equal(sourceAdded.ok, true, sourceAdded.message);
  assert.equal(sourceAdded.data.find(row => row.label === 'Local supervisor fixture').status.state, 'ok');
  const catalog = await page.evaluate(() => window.grokbot.marketTemplates());
  assert.equal(catalog.ok, true, catalog.message);
  assert.ok(catalog.data.entries.some(row => row.id === 'awesome/supervisor'));
  checks.push('local HTTPS fixture is the only enabled source; no public market or account is used');

  await openMarket('templates');
  await page.fill('#ob-market .ob-market-toolbar input[type="search"]', '监督');
  await page.locator('#ob-market .ob-market-row[data-market-id="awesome/supervisor"]').click();
  await page.click('#ob-market-install');
  await page.waitForSelector('#ob-market-plan[open]');
  await page.click('#ob-market-plan .ob-market-primary');
  await until(async () => (await page.locator('#ob-market > .ob-market-status').textContent()).includes('已安装为 BOT'), 'supervisor market install');
  const installResult = await page.evaluate(() => window.grokbot.marketInstallStatus());
  assert.equal(installResult.ok, true, installResult.message);
  const receipt = installResult.data.find(row => row.entryId === 'awesome/supervisor');
  assert.ok(receipt && receipt.botAlive);
  supervisorId = receipt.botId;
  assert.equal(receipt.supervisionPermission.enabled, false, 'install receipt must start unauthorized');
  assert.equal(receipt.supervisionPermission.eligible, true);
  assert.equal(receipt.bot.toolsEnabled, false, 'install does not enable tools');
  let permission = await readPermission();
  assert.equal(permission.botId, supervisorId);
  assert.equal(permission.enabled, false, 'Get starts false; no permission was seeded');
  assert.equal(permission.eligible, true);
  assert.equal(permission.revision, receipt.supervisionPermission.revision);
  state = await page.evaluate(() => window.grokbot.loadState());
  assert.equal(state.primaryBotId, primaryId, 'install must not replace the primary BOT');
  assert.notEqual(state.primaryBotId, supervisorId);
  checks.push('actual market install creates a non-primary supervisor receipt with enabled=false and tools off');

  await page.click('#ob-market [data-tab="installed"]');
  await selectSupervisorRow();
  await until(() => page.locator('#ob-market .ob-market-permission-state').getAttribute('data-state').then(v => v === 'disabled'), 'unauthorized state shown');
  assert.ok((await page.locator('#ob-market .ob-market-row[data-market-id="awesome/supervisor"]').textContent()).includes('任务监督授权'));
  const ungrantedReady = await page.locator('#ob-market .ob-market-detail').innerText();
  assert.match(ungrantedReady, /待配置|Needs setup/);
  assert.doesNotMatch(ungrantedReady, /已可使用|Ready/);
  await screenshot('zh-ungranted-permission-panel');

  // Grant dialog: inspecting it and cancelling must not make any host write.
  await page.click('#ob-market-supervision-permission-grant');
  await page.waitForSelector('#ob-market-supervision-permission-dialog[open]');
  const grantText = await page.locator('#ob-market-supervision-permission-dialog').innerText();
  assert.match(grantText, /逐项|单独明确批准/);
  assert.match(grantText, /工具/);
  assert.match(grantText, /无需更换主 BOT/);
  await screenshot('zh-grant-confirmation');
  await page.click('#ob-market-supervision-permission-cancel');
  await page.waitForSelector('#ob-market-supervision-permission-dialog[open]', { state: 'hidden' });
  let afterCancel = await readPermission();
  assert.equal(afterCancel.enabled, false);
  assert.equal(afterCancel.revision, permission.revision);
  checks.push('grant confirmation cancel leaves durable permission=false at the same revision');

  await page.click('#ob-market-supervision-permission-grant');
  await page.click('#ob-market-supervision-permission-confirm');
  await until(async () => (await readPermission()).enabled === true, 'confirmed host permission grant');
  permission = await readPermission();
  assert.ok(permission.revision > afterCancel.revision);
  let install = await readInstall();
  assert.equal(install.supervisionPermission.enabled, true);
  assert.equal(install.supervisionPermission.revision, permission.revision);
  assert.equal(install.bot.toolsEnabled, false, 'grant must not enable tools');
  await until(() => page.locator('#ob-market .ob-market-permission-state').getAttribute('data-state').then(v => v === 'enabled'), 'confirmed permission refresh');
  let detailsText = await page.locator('#ob-market .ob-market-detail').innerText();
  assert.match(detailsText, /待配置|Needs setup/);
  assert.doesNotMatch(detailsText, /已可使用|Ready/);
  await screenshot('zh-authorized-tools-still-off');
  checks.push('confirmed grant refreshes Get and install receipt; permission alone does not mark Ready or enable tools');

  // Configure the model and tools through the normal BOT settings UI to prove readiness gating.
  await page.locator('#ob-market .ob-market-primary').click();
  await page.waitForSelector('#ob-market[open]', { state: 'hidden' });
  await until(async () => (await page.evaluate(id => window.grokbot.loadState().then(s => s.activeId === id), supervisorId)), 'open the installed supervisor BOT');
  await revealInspector(page, '#cfg-model');
  await page.locator('#cfg-model').selectOption('custom');
  await page.locator('#cfg-model-custom').fill('fixture-supervisor-model');
  await until(async () => page.evaluate(id => window.grokbot.loadState().then(s => s.bots.find(b => b.id === id)?.model === 'fixture-supervisor-model'), supervisorId), 'supervisor model saved');
  await revealInspector(page, '#cfg-tools-enabled');
  await page.locator('#cfg-tools-enabled').check();
  await until(async () => page.evaluate(id => window.grokbot.loadState().then(s => s.bots.find(b => b.id === id)?.toolsEnabled === true), supervisorId), 'supervisor tools enabled separately');
  state = await page.evaluate(() => window.grokbot.loadState());
  assert.equal(state.primaryBotId, primaryId);
  await openMarket('installed');
  await selectSupervisorRow();
  await until(async () => (await page.locator('#ob-market .ob-market-detail').innerText()).includes('已可使用'), 'ready after permission, model, and tools');
  install = await readInstall();
  assert.equal(install.supervisionPermission.enabled, true);
  assert.equal(install.bot.model, 'fixture-supervisor-model');
  assert.equal(install.bot.toolsEnabled, true);
  await screenshot('zh-ready-with-explicit-permission-tools-model');
  checks.push('Ready appears only after host permission, a configured model, and separately enabled tools');

  // Revoke confirmation cancel must preserve the grant; confirmed revoke must update the receipt.
  await page.click('#ob-market-supervision-permission-revoke');
  await page.waitForSelector('#ob-market-supervision-permission-dialog[open]');
  const revokeText = await page.locator('#ob-market-supervision-permission-dialog').innerText();
  assert.match(revokeText, /持久停止/);
  assert.match(revokeText, /不会恢复/);
  await screenshot('zh-revoke-confirmation-stops-hosted-missions');
  await page.click('#ob-market-supervision-permission-cancel');
  await page.waitForSelector('#ob-market-supervision-permission-dialog[open]', { state: 'hidden' });
  afterCancel = await readPermission();
  assert.equal(afterCancel.enabled, true);
  checks.push('revoke confirmation cancel leaves durable permission=true');

  await page.click('#ob-market-supervision-permission-revoke');
  await page.click('#ob-market-supervision-permission-confirm');
  await until(async () => (await readPermission()).enabled === false, 'confirmed host permission revoke');
  permission = await readPermission();
  assert.ok(permission.revision > afterCancel.revision);
  install = await readInstall();
  assert.equal(install.supervisionPermission.enabled, false);
  assert.equal(install.supervisionPermission.revision, permission.revision);
  await until(() => page.locator('#ob-market .ob-market-permission-state').getAttribute('data-state').then(v => v === 'disabled'), 'revoked state refresh');
  detailsText = await page.locator('#ob-market .ob-market-detail').innerText();
  assert.match(detailsText, /待配置|Needs setup/);
  assert.doesNotMatch(detailsText, /已可使用|Ready/);
  checks.push('confirmed revoke persists false, advances revision, refreshes receipt, and removes Ready');

  // CAS race: a separate host write changes the revision after the dialog opened.
  await page.click('#ob-market-supervision-permission-grant');
  await page.click('#ob-market-supervision-permission-confirm');
  await until(async () => (await readPermission()).enabled === true, 'second confirmed grant for CAS test');
  permission = await readPermission();
  await page.click('#ob-market-supervision-permission-revoke');
  await page.waitForSelector('#ob-market-supervision-permission-dialog[open]');
  const racingWrite = await page.evaluate(({ botId, expectedRevision }) => window.grokbot.supervisionPermissionSet({
    botId, enabled: false, expectedRevision
  }), { botId: supervisorId, expectedRevision: permission.revision });
  assert.equal(racingWrite.ok, true, racingWrite.message);
  await page.click('#ob-market-supervision-permission-confirm');
  await until(async () => !await page.locator('#ob-market-supervision-permission-dialog[open]').count(), 'stale CAS dialog closes with error');
  await until(async () => (await readPermission()).enabled === false, 'CAS error refreshes durable false state');
  await until(() => page.locator('#ob-market > .ob-market-status').getAttribute('data-error').then(v => v === 'true'), 'CAS conflict visibly reported');
  const conflictText = await page.locator('#ob-market > .ob-market-status').textContent();
  assert.match(conflictText, /权限已变化|重新确认|Permission has changed|confirm again/i);
  await screenshot('zh-cas-conflict-visible-refresh');
  const refreshedConflict = await readPermission();
  assert.equal(refreshedConflict.enabled, false);
  assert.equal(await page.locator('#ob-market-supervision-permission-grant').isEnabled(), true,
    'fresh Get after CAS conflict should allow a deliberate retry');
  await page.click('#ob-market-supervision-permission-grant');
  await page.click('#ob-market-supervision-permission-confirm');
  await until(async () => (await readPermission()).enabled === true, 'explicit retry against fresh revision succeeds');
  assert.ok((await readPermission()).revision > refreshedConflict.revision);
  await page.click('#ob-market-supervision-permission-revoke');
  await page.click('#ob-market-supervision-permission-confirm');
  await until(async () => (await readPermission()).enabled === false, 'retry grant can be explicitly revoked');
  checks.push('stale CAS revoke is rejected and surfaced; refreshed revision permits explicit retry, then normal revoke');

  // Ineligible host state: use the normal execution-location control; no node is connected or contacted.
  await closeMarket();
  await revealInspector(page, '#cfg-execution-location');
  await page.locator('#cfg-execution-location').selectOption('node');
  await until(async () => page.evaluate(id => window.grokbot.loadState().then(s => s.bots.find(b => b.id === id)?.executionLocation === 'node'), supervisorId), 'ineligible node setting saved');
  permission = await readPermission();
  assert.equal(permission.enabled, false);
  assert.equal(permission.eligible, false);
  assert.ok(permission.reason);
  await openMarket('installed');
  await selectSupervisorRow();
  await until(() => page.locator('#ob-market .ob-market-permission-state').getAttribute('data-state').then(v => v === 'disabled'), 'ineligible state rendered');
  assert.match((await page.locator('#ob-market .ob-market-permission-state').textContent()).trim(), /暂不可用|Unavailable/);
  assert.equal(await page.locator('#ob-market-supervision-permission-grant').isDisabled(), true);
  assert.ok((await page.locator('#ob-market .ob-market-permission-reason').textContent()).trim());
  await screenshot('zh-ineligible-disabled-with-host-reason');
  checks.push('node execution location returns eligible=false and UI disables grant while showing host reason');

  // Restore local execution, then capture a compact light UI; the grant remains off.
  await closeMarket();
  await revealInspector(page, '#cfg-execution-location');
  await page.locator('#cfg-execution-location').selectOption('local');
  await until(async () => page.evaluate(id => window.grokbot.loadState().then(s => s.bots.find(b => b.id === id)?.executionLocation === 'local'), supervisorId), 'local execution restored');
  await page.setViewportSize({ width: 680, height: 780 });
  await openMarket('installed');
  await selectSupervisorRow();
  const light = await page.evaluate(() => window.grokbot.setAppearance('light'));
  assert.equal(light.ok, true, light.message);
  await screenshot('zh-compact-light-ungranted');

  // Save English as a device preference and restart source Electron against the same private home.
  const language = await page.evaluate(() => window.grokbot.setLanguage('en'));
  assert.equal(language.ok, true, language.message);
  await quit();
  await launch(['--openbot-ui-language=en']);
  await page.setViewportSize({ width: 680, height: 780 });
  await openMarket('installed');
  await selectSupervisorRow();
  const englishText = await page.locator('#ob-market .ob-market-detail').innerText();
  assert.match(englishText, /Task supervision permission/);
  assert.match(englishText, /Not authorized/);
  assert.match(englishText, /no primary bot switch is needed/i);
  await screenshot('en-compact-light-ungranted');
  const primaryAfter = await page.evaluate(() => window.grokbot.loadState().then(s => s.primaryBotId));
  assert.equal(primaryAfter, primaryId);
  checks.push('English localization survives relaunch; compact light panel still shows the independent authorization scope');

  await quit();
  console.log(JSON.stringify({ ok: true, runId, receipt: path.join(out, receiptName), sourceSha256, primaryId, supervisorId, checks, screenshots: shots, output: out }, null, 2));
})().catch(error => {
  failure = error;
  console.error(error && error.stack || error);
}).finally(async () => {
  if (app) try { await app.close(); } catch (_) {}
  await new Promise(resolve => registryServer.close(resolve));
  const report = { ok: !failure, runId, sourceSha256, primaryId, supervisorId, checks, screenshots: shots,
    error: failure ? String(failure.message || failure) : null,
    note: 'Source Electron only; OPENBOT_USERDATA is an isolated temporary directory; market content comes from a local HTTPS fixture; no real account, canonical app, build, or server is used. Screenshots cover light appearance only.' };
  try { fs.writeFileSync(path.join(out, receiptName), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); } catch (writeError) { console.error('Could not write evidence receipt: ' + writeError.message); }
  try { fs.rmSync(owned, { recursive: true, force: true }); } catch (_) {}
  if (failure) process.exitCode = 1;
});
