'use strict';

// Uses native Electron, owned Vault directories and only synthetic Bot configuration.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron, chromium } = require('playwright-core');
const { Store } = require('../src/store');
const { exportProfile } = require('../src/meta-profile');
const { preflightUnifiedProfileWhenReady, prepareUnifiedProfile } = require('../src/unified-workspace-profile');
const { gracefulClose, until } = require('./org-chart-fixtures');
const { fingerprint } = require('../src/build-fingerprint');

const checkout = path.resolve(__dirname, '..');
const evidence = process.env.OPENBOT_STUDIO_VAULT_E2E;
assert(evidence && path.isAbsolute(evidence) && fs.realpathSync(evidence) === evidence);
assert.equal(fs.readdirSync(evidence).length, 0, 'Use a fresh owned evidence directory');
const start = fingerprint(checkout).sourceSha256;
const depot = process.env.OPENBOT_STUDIO_VAULT_FIXTURE;
assert(depot && path.isAbsolute(depot) && fs.realpathSync(depot) === depot);
assert.equal(fs.readdirSync(depot).length, 0, 'Use a fresh owned Vault depot');
const profilePath = path.join(evidence, 'test-profile.json');

function bot(id, name) {
  return { id, name, avatar: 'orbit', color: '#075bff', model: 'owned-fixture', providerId: '',
    harness: 'dsh', toolsEnabled: false, containerEnabled: false, agent: null, channels: {},
    messages: [], files: [], skills: [], memory: { profile: '', journal: [] } };
}
function state(entry) {
  return { version: 7, bots: [entry], primaryBotId: entry.id, activeId: entry.id,
    shared: { files: [], skills: [] }, view: 'chat', workspacePerspectiveExperiment: true };
}
function write(file, value) {
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}
async function seed(id, name, entry) {
  const vault = path.join(depot, id);
  for (const dir of [vault, path.join(vault, 'home'), path.join(vault, 'data')]) fs.mkdirSync(dir, { mode: 0o700 });
  const data = path.join(vault, 'data');
  assert.equal(new Store(data).save(state(entry)).ok, true);
  write(path.join(data, 'config.json'), {});
  write(path.join(data, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
  const boundary = { home: data, isBoundaryHeld: () => true };
  await prepareUnifiedProfile({ ...boundary, upgradeOwnerStores: true });
  await preflightUnifiedProfileWhenReady(boundary);
  write(path.join(vault, 'vault.json'), { schema: 'botstudio.vault/1', vaultId: id, name, bots: 1 });
  return { vault, data, home: path.join(vault, 'home') };
}

const report = { ok: false, checks: [], pageErrors: [], launches: [], sourceStart: start };
const output = path.join(evidence, 'acceptance.json');
const record = value => { report.checks.push(value); console.log('PASS ' + value); };
const connected = new Map();
let app, page;

async function getLaunched(vaultId) {
  const data = path.join(depot, vaultId, 'data');
  const launched = await until(() => app.evaluate((_electron, dataDir) =>
    globalThis.__studioVaultTest.launches.find(entry => entry.data === dataDir), data), 'process requested for ' + vaultId);
  const portFile = path.join(data, 'DevToolsActivePort');
  const port = await until(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]),
    'browser debug port for ' + vaultId, 20000);
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 15000 });
  connected.set(vaultId, browser);
  const target = await until(() => browser.contexts().flatMap(context => context.pages()).find(item => item.url().endsWith('/renderer/index.html')),
    'actual window for ' + vaultId, 20000);
  await target.locator('#btn-studio-vault').waitFor({ state: 'visible', timeout: 15000 });
  report.launches.push({ vaultId, pid: launched.pid, data });
  return target;
}

async function quitLaunched() {
  if (!app) return;
  const children = await app.evaluate(() => globalThis.__studioVaultTest?.launches || []).catch(() => []);
  for (const child of children) {
    if (!child.inspector) continue;
    try {
      const ws = new WebSocket(child.inspector);
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { ws.close(); reject(new Error('inspector close timeout')); }, 3000);
        ws.addEventListener('open', () => ws.send(JSON.stringify({
          id: 1, method: 'Runtime.evaluate',
          params: { expression: "setTimeout(() => { process.getBuiltinModule('node:inspector').close(); process.mainModule.require('electron').app.quit(); }, 500).unref(); true" }
        })), { once: true });
        ws.addEventListener('message', () => { clearTimeout(timeout); ws.close(); resolve(); }, { once: true });
        ws.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('child already closed')); }, { once: true });
      });
    } catch (_) { /* A repeat open usually exits immediately under the same Vault's instance lock. */ }
  }
  for (const browser of connected.values()) await browser.close().catch(() => {});
  report.childExits = await Promise.all(children.map(async child => {
    const exit = await until(() => app.evaluate((_electron, pid) =>
      globalThis.__studioVaultTest.launches.find(entry => entry.pid === pid)?.exit, child.pid),
    'test-owned Vault exit', 30000);
    assert.deepEqual(exit, { code: 0, signal: null });
    return { ...exit, pid: child.pid };
  }));
}

(async () => {
  try {
    const alpha = await seed('alpha', '验收主库', bot('alpha_bot', '主库 Bot'));
    await seed('research', '研究库', bot('research_bot', '研究 Bot'));
    write(profilePath, exportProfile(state(bot('imported_bot', '导入 Bot')), {}, {
      platform: process.platform, arch: process.arch, appVersion: '1.0.33', device: 'Local test', defaultHarness: 'dsh'
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/OPENBOT|GROKBOT|API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|MOONSHOT|KIMI|CLAUDE|CODEX_HOME|NODE_OPTIONS|ELECTRON_RUN_AS_NODE/i.test(key)));
    delete env.CFFIXED_USER_HOME;
    const temp = path.join(depot, 'tmp');
    fs.mkdirSync(temp, { mode: 0o700 });
    Object.assign(env, { HOME: alpha.home, USERPROFILE: alpha.home, TMPDIR: temp, PATH: '/usr/bin:/bin', OPENBOT_USERDATA: alpha.data,
      OPENBOT_ACCOUNT_URL: '', OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' });
    console.log('Starting isolated Vault desktop.');
    app = await _electron.launch({ executablePath: require('electron'), args: [checkout, '--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver'],
      cwd: checkout, env, timeout: 45000 });
    console.log('Connected to the isolated Vault desktop.');
    page = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'initial owned window');
    page.setDefaultTimeout(15000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    page.on('pageerror', error => report.pageErrors.push(error.message));
    await app.evaluate(({ app: electron, dialog, BrowserWindow }, fixture) => {
      if (electron.getPath('userData') !== fixture.alpha) throw new Error('Wrong initial Vault');
      const port = globalThis.__studioVaultTest = { launches: [], response: 0, confirmations: [] };
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture.file] });
      dialog.showMessageBox = async (_window, settings) => {
        port.confirmations.push(settings.buttons);
        return { response: port.response, checkboxChecked: false };
      };
      const childProcess = process.getBuiltinModule('node:child_process');
      const original = childProcess.ChildProcess.prototype.spawn;
      childProcess.ChildProcess.prototype.spawn = function (options) {
        const data = options.envPairs?.find(value => value.startsWith('OPENBOT_USERDATA='))?.slice('OPENBOT_USERDATA='.length);
        if (!data || !data.startsWith(fixture.depot + '/') || data === fixture.alpha || options.file !== process.execPath) {
          return original.call(this, options);
        }
        const launch = { data };
        options.args = [...options.args, '--remote-debugging-port=0', '--inspect=0', '--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver'];
        options.stdio = ['ignore', 'ignore', 'pipe'];
        const result = original.call(this, options);
        launch.pid = this.pid;
        port.launches.push(launch);
        this.once('exit', (code, signal) => { launch.exit = { code, signal }; });
        this.stderr?.on('data', data => {
          const match = String(data).match(/Debugger listening on (ws:\/\/127\.0\.0\.1:[0-9]+\/[a-f0-9-]+)/);
          if (match) launch.inspector = match[1];
        });
        return result;
      };
      const window = BrowserWindow.getAllWindows().find(value => value.webContents.getURL().endsWith('/renderer/index.html'));
      window.setSize(1180, 820);
      window.show();
    }, { alpha: alpha.data, file: profilePath, depot });
    const opener = page.locator('#btn-studio-vault');
    const modal = page.locator('#studio-vault-dialog');
    await opener.waitFor({state:'visible'});
    await opener.press('Enter');
    await modal.waitFor({state:'visible'});
    await page.locator('[data-studio-vault-id="research"]').waitFor();
    assert.equal(await page.locator('[data-studio-vault-id="alpha"][aria-current="true"]').count(), 1);
    await page.screenshot({ path: path.join(evidence, 'vault-picker.png') });
    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'hidden' });
    assert.equal(await opener.evaluate(node => node === document.activeElement), true);
    record('Vault list identifies the current Vault and returns keyboard focus');

    await opener.click();
    await page.locator('button[data-studio-vault-id="research"]').click();
    const research = await getLaunched('research');
    const researchState = await research.evaluate(() => window.grokbot.loadState());
    assert.ok(researchState.bots.some(entry => entry.id === 'research_bot'));
    assert.ok(!researchState.bots.some(entry => entry.id === 'alpha_bot'));
    record('Existing Vault opens an actual window with its own Bot roster');

    async function chooseNew(name) {
      await opener.click();
      await page.locator('#studio-vault-import').click();
      await page.locator('[name=studio-vault-destination][value=new]').check();
      await page.locator('#studio-vault-name').fill(name);
    }
    await chooseNew('隔离导入');
    await page.screenshot({ path: path.join(evidence, 'profile-destination.png') });
    await page.locator('#studio-vault-import-submit').click();
    await page.locator('#studio-vault-status').filter({hasText:'已取消导入'}).waitFor();
    assert.deepEqual(fs.readdirSync(depot).sort(), ['alpha', 'research', 'tmp']);
    assert.equal((await page.evaluate(() => window.grokbot.loadState())).bots.some(entry => entry.id === 'imported_bot'), false);
    record('Canceling the native confirmation leaves both existing Vaults intact');
    await page.locator('#studio-vault-dialog-close').click();
    await modal.waitFor({state:'hidden'});

    await app.evaluate(() => { globalThis.__studioVaultTest.response = 1; });
    await chooseNew('隔离导入');
    await page.locator('#studio-vault-import-submit').click();
    const created = await until(() => fs.readdirSync(depot).find(id => !['alpha', 'research'].includes(id) &&
      fs.existsSync(path.join(depot, id, 'vault.json'))), 'published new Vault');
    const newPage = await getLaunched(created);
    const createdState = await newPage.evaluate(() => window.grokbot.loadState());
    assert.ok(createdState.bots.some(entry => entry.id === 'imported_bot' && entry.messages.length === 0));
    assert.ok(!createdState.bots.some(entry => entry.id === 'alpha_bot'));
    assert.ok(!(await page.evaluate(() => window.grokbot.loadState())).bots.some(entry => entry.id === 'imported_bot'));
    record('Profile import publishes a separate Vault and launches its actual Bot window');

    if (await modal.isVisible()) await page.locator('#studio-vault-dialog-close').click();
    await opener.click();
    await page.locator('#studio-vault-import').click();
    await page.locator('#studio-vault-import-submit').click();
    await until(async () => (await page.evaluate(() => window.grokbot.loadState())).bots.some(entry => entry.id === 'imported_bot'), 'existing Vault merge');
    assert.ok((await page.evaluate(() => window.grokbot.loadState())).bots.some(entry => entry.id === 'alpha_bot'));
    assert.equal(fs.readdirSync(depot).length, 4);
    assert.ok(!(await newPage.evaluate(() => window.grokbot.loadState())).bots.some(entry => entry.id === 'alpha_bot'));
    assert.deepEqual(report.pageErrors, []);
    record('Current Vault import keeps its original Bot and preserves the other Vault');
    report.ok = true;
  } catch (error) {
    report.error = error.stack || error.message;
    if (page) await page.screenshot({ path: path.join(evidence, 'failure.png') }).catch(() => {});
  } finally {
    try { await quitLaunched(); } catch (error) { report.ok = false; report.childCloseError = error.message; }
    if (app) {
      try { report.close = await gracefulClose(app, evidence, { timeoutMs: 60000 }); }
      catch (error) { report.ok = false; report.closeError = error.message; }
    }
    report.sourceEnd = fingerprint(checkout).sourceSha256;
    if (report.sourceEnd !== start) report.ok = false;
    write(output, report);
    if (!report.ok) { console.error(report.error || report.childCloseError || report.closeError || 'Source changed during verification'); process.exitCode = 1; }
    else console.log('VAULT PICKER ACCEPTANCE PASS ' + evidence);
  }
})();
