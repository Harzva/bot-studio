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
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { defaultProfile } = require('../src/workspace-meta-profile');
const { previewPackage } = require('../src/profile-package');

const checkout = path.resolve(__dirname, '..');
const shareOnly = process.env.OPENBOT_STUDIO_VAULT_SHARE_ONLY === '1';
const verifySharing = shareOnly || process.env.OPENBOT_STUDIO_VAULT_SHARE === '1';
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
    persona: 'This synthetic Bot checks fixture documents.', harness: 'dsh', toolsEnabled: false, containerEnabled: false, agent: null, channels: {},
    messages: [], files: [], skills: [], memory: { profile: '', journal: [] } };
}
function state(entry) {
  return { version: 7, bots: [entry], primaryBotId: entry.id, activeId: entry.id,
    shared: { files: [], skills: [] }, view: 'chat', workspacePerspectiveExperiment: true };
}
function write(file, value) {
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}
async function seed(id, name, entry, others = [], appearance = {}) {
  const vault = path.join(depot, id);
  for (const dir of [vault, path.join(vault, 'home'), path.join(vault, 'data')]) fs.mkdirSync(dir, { mode: 0o700 });
  const data = path.join(vault, 'data');
  assert.equal(new Store(data).save({ ...state(entry), bots: [entry, ...others] }).ok, true);
  write(path.join(data, 'config.json'), {});
  write(path.join(data, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN', ...appearance });
  const boundary = { home: data, isBoundaryHeld: () => true };
  await prepareUnifiedProfile({ ...boundary, upgradeOwnerStores: true });
  await preflightUnifiedProfileWhenReady(boundary);
  write(path.join(vault, 'vault.json'), { schema: 'botstudio.vault/1', vaultId: id, name, bots: others.length + 1 });
  return { vault, data, home: path.join(vault, 'home') };
}

async function seedSpaces(data, entries) {
  const organization = await openOrgWorkspaceService({ home: path.join(data, 'org-workspaces'), getBots: () => entries,
    getPrimaryBotId: () => entries[0].id, runText: async () => assert.fail('No execution in profile acceptance') });
  try {
    const [main, reviewer] = entries;
    const first = organization.createSpace({ name: '编辑组', leaderBotId: main.id, memberBotIds: [main.id, reviewer.id] }).spaces[0];
    const second = organization.createSpace({ name: '审阅组', leaderBotId: reviewer.id,
      memberBotIds: [reviewer.id, main.id] }).spaces.find(space => space.name === '审阅组');
    const firstProfile = { ...defaultProfile('编辑规则'), roles: [{ id: 'reviewer', name: '审稿人', instructions: 'Check the evidence' }] };
    organization.saveProfile({ spaceId: first.id, expectedRevision: 0, profile: firstProfile, bindings: { reviewer: reviewer.id } });
    organization.saveInstance({ spaceId: second.id, botId: reviewer.id, expectedRevision: 1, patch: { persona: 'Scoped review' } });
    return [first.id, second.id];
  } finally { await organization.close(); }
}

const report = { ok: false, profileShareScenario: verifySharing, shareOnly, checks: [], pageErrors: [], launches: [], sourceStart: start };
const output = path.join(evidence, 'acceptance.json');
const record = value => { report.checks.push(value); console.log('PASS ' + value); };
const connected = new Map();
let app, page, shareAuthority;
const shareBotName = '独立 Bot · 用于核对分享关系与交接的长名称样本';

async function startShareAuthority() {
  const { createPlatformAccountServer } = require('../src/platform-account-server');
  let offset = 0;
  const provider = {
    async beginDevice() { return { deviceCode: 'owned-device-code', userCode: 'OWND-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 1 }; },
    async pollDevice() { return { status: 'authorized', accessToken: 'owned-provider-result', scopes: ['read:user'], tokenType: 'bearer', expiresIn: null }; },
    async identify() { return { id: '12345678', login: 'owned-publisher', displayName: 'Owned publisher' }; }
  };
  const authority = await createPlatformAccountServer({ directory: path.join(evidence, 'account-authority'),
    profileSharing: true, provider, now: () => Date.now() + offset });
  return { ...authority, advance(ms) { offset += ms; } };
}

async function maskShareEvidence(target, name) {
  const masks = ['#profile-share-url', '#studio-vault-share-link'].map(selector => target.locator(selector));
  await target.screenshot({ path: path.join(evidence, name + '.png'), mask: masks, maskColor: '#777781' });
}

async function waitForSharePreview(target) {
  const summary = target.locator('#studio-vault-share-summary');
  const error = target.locator('#studio-vault-status[data-state="error"]');
  await target.locator('#studio-vault-share-summary:visible, #studio-vault-status[data-state="error"]:visible').first().waitFor();
  if (await error.isVisible()) assert.fail(await error.textContent());
  return summary;
}

async function shareProfileLifecycle(research) {
  const shareDialog = page.locator('#profile-package-dialog');
  const shareCreate = page.locator('#profile-share-create');
  const openBotShare = async () => {
    const botRow = page.locator('#bot-list .bot-item[data-id="solo"]').first();
    await botRow.hover();
    await botRow.locator('.bot-association-menu-trigger').click();
    await botRow.locator('[data-sidebar-action="export-profile"]').click();
    await shareDialog.waitFor({ state: 'visible' });
    await page.waitForFunction(() => !document.querySelector('#profile-package-share').disabled);
  };
  const openImport = async (target, link) => {
    await target.locator('#btn-studio-vault').click();
    await target.locator('#studio-vault-import').click();
    await target.locator('#studio-vault-import-link').click();
    await target.locator('#studio-vault-share-link').fill(link);
    await target.locator('#studio-vault-share-preview').press('Enter');
  };
  const loadState = target => target.evaluate(() => window.grokbot.loadState());
  const calls = (action, input) => page.evaluate(({ action, input }) =>
    window.grokbot.platformAccountAction({ action, input }), { action, input });

  await openBotShare();
  await page.locator('#profile-package-share').press('Enter');
  await page.locator('#profile-share-signin').waitFor({ state: 'visible' });
  assert.equal(await shareCreate.isVisible(), false);
  await page.locator('#profile-package-close').click();
  assert.equal((await calls('status')).status.connected, false);
  const signingIn = await calls('start', { deviceName: 'Owned publisher desktop' });
  assert.equal(signingIn.ok, true, signingIn.code);
  const flowId = signingIn.status.flow.id;
  await until(async () => (await calls('poll', { flowId })).status?.connected === true, 'owned platform sign-in', 15000);
  assert.equal((await research.evaluate(() => window.grokbot.platformAccountAction({ action: 'status' }))).status.connected, false);
  record('A sign-in is required to publish; the receiving Vault stays signed out');

  await openBotShare();
  assert.equal(await shareDialog.locator('[data-profile-package-bot="solo"]').isChecked(), true);
  assert.equal(await shareDialog.locator('[data-profile-package-bot="alpha_bot"]').isChecked(), false);
  await page.locator('#profile-package-share').click();
  await shareCreate.waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.querySelector('#profile-share-create').disabled);
  assert.equal(await page.locator('#profile-share-days').inputValue(), '7');
  await page.screenshot({ path: path.join(evidence, 'share-review-light.png') });
  await page.locator('#profile-share-days').selectOption('1');
  await shareCreate.press('Enter');
  await page.locator('#profile-share-copy').waitFor({ state: 'visible' });
  const link = await page.locator('#profile-share-url').inputValue();
  const parts = new URL(link);
  assert.ok(parts.origin === shareAuthority.url && /^\/s\/[0-9a-f-]{36}$/.test(parts.pathname) &&
    /^#token=[A-Za-z0-9_-]{43}$/.test(parts.hash), 'generated link has the local hosting origin and fragment token');
  assert.match(await page.locator('#profile-share-expiry').textContent(), /到期/);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
    value: { writeText: async text => { window.ownedCopiedProfileLink = text; } } }));
  await page.locator('#profile-share-copy').press('Enter');
  assert.ok(await page.evaluate(expected => window.ownedCopiedProfileLink === expected, link), 'copy writes exactly the generated link');
  await maskShareEvidence(page, 'share-created-light');

  const landing = await fetch(parts);
  assert.equal(landing.status, 200);
  assert.match(landing.headers.get('content-type'), /^text\/html/);
  assert.equal(landing.headers.get('referrer-policy'), 'no-referrer');
  const markup = await landing.text();
  assert.ok(markup.includes('Bot Studio') && !markup.includes(parts.hash.slice(7)), 'landing serves instructions without exposing the token');
  const landingWindow = await app.evaluate(async ({ BrowserWindow }, url) => {
    const host = new BrowserWindow({ width: 680, height: 480, show: false,
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } });
    await host.loadURL(url);
    return host.id;
  }, link);
  try {
    const humanLanding = await until(() => app.windows().find(window => window.url() === link), 'hosted share landing');
    const readyLink = humanLanding.locator('#share-link');
    await readyLink.waitFor({ state: 'visible' });
    assert.ok(await readyLink.inputValue() === link, 'hosted page preserves the fragment for the recipient');
    await humanLanding.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
      value: { writeText: async text => { window.ownedCopiedProfileLink = text; } } }));
    await humanLanding.locator('#copy-link').press('Enter');
    assert.ok(await humanLanding.evaluate(expected => window.ownedCopiedProfileLink === expected, link), 'landing copy retains the exact import link');
    await humanLanding.screenshot({ path: path.join(evidence, 'share-hosted-landing.png'), mask: [readyLink], maskColor: '#777781' });
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.close(), landingWindow);
  }
  const download = await fetch(shareAuthority.url + '/v1/profile/shares/read', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: parts.pathname.split('/').at(-1), token: parts.hash.slice(7) })
  });
  assert.equal(download.status, 200);
  const published = await download.json();
  assert.equal(published.share.expiresAt - published.share.createdAt, 86400000);
  assert.deepEqual(published.profilePackage.profile.bots.map(entry => entry.id), ['solo']);
  assert.deepEqual(published.profilePackage.workspaces, []);
  assert.doesNotMatch(JSON.stringify(published.profilePackage), /OWNED_PRIVATE_MESSAGE|OWNED_MODEL_KEY|SOLO_PRIVATE_MESSAGE/);
  record('Single Bot publishes one Profile with a one-day hosted link and a working copy action');

  await research.setViewportSize({ width: 980, height: 740 });
  await research.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  assert.equal(await research.locator('html').getAttribute('lang'), 'en');
  const before = (await loadState(research)).bots.map(entry => entry.id).sort();
  const originalBot = (await loadState(research)).bots.find(entry => entry.id === 'research_bot');
  await openImport(research, link);
  const importedSummary = await waitForSharePreview(research);
  assert.ok((await importedSummary.textContent()).includes(shareBotName));
  assert.match(await research.locator('#studio-vault-share-publisher').textContent(), /Owned publisher/);
  assert.deepEqual((await loadState(research)).bots.map(entry => entry.id).sort(), before, 'preview writes no Bots');
  await maskShareEvidence(research, 'share-preview-dark');
  await research.locator('#studio-vault-import-submit').click();
  const openBot = research.locator('#studio-vault-share-open-bot');
  await openBot.waitFor({ state: 'visible' });
  const imported = await loadState(research);
  assert.deepEqual(imported.bots.map(entry => entry.id).sort(), [...before, 'solo'].sort());
  assert.equal(imported.bots.find(entry => entry.id === 'solo').name, shareBotName);
  assert.equal(imported.bots.find(entry => entry.id === 'solo').messages.length, 0);
  assert.equal(imported.bots.find(entry => entry.id === 'solo').profileSource.shareId, published.share.id);
  assert.equal(imported.bots.find(entry => entry.id === 'solo').profileSource.publisherName, 'Owned publisher');
  assert.deepEqual(imported.bots.find(entry => entry.id === 'research_bot').messages, originalBot.messages);
  assert.equal(imported.primaryBotId, 'research_bot');
  await maskShareEvidence(research, 'share-imported-dark');
  await openBot.press('Enter');
  await research.locator('#studio-vault-dialog').waitFor({ state: 'hidden' });
  await research.locator('#bot-list .bot-item.active[data-id="solo"]').waitFor();
  record('An unsigned receiving Vault previews without writes, imports one Bot, and opens it');

  await openImport(research, link);
  await waitForSharePreview(research);
  assert.deepEqual((await loadState(research)).bots.find(entry => entry.id === 'research_bot').messages, originalBot.messages);
  await research.locator('#studio-vault-import-submit').click();
  await research.locator('#studio-vault-share-result').waitFor({ state: 'visible' });
  assert.deepEqual((await loadState(research)).bots.map(entry => entry.id).sort(), [...before, 'solo'].sort());
  await research.locator('#studio-vault-share-done').click();
  record('Repeating redemption keeps exactly one imported Bot');

  await page.locator('#profile-share-manage').click();
  const revoke = page.locator('[data-profile-share-revoke]').first();
  await revoke.waitFor();
  await page.screenshot({ path: path.join(evidence, 'share-management-light.png') });
  await page.locator('#profile-package-close').click();
  await openImport(page, link);
  await waitForSharePreview(page);
  await page.locator('[name=studio-vault-destination][value=new]').check();
  await page.locator('#studio-vault-name').fill('链接导入资料库');
  await page.locator('#studio-vault-import-submit').click();
  const vaultId = await until(async () => {
    const fault = page.locator('#studio-vault-status[data-state="error"]');
    if (await fault.isVisible()) assert.fail(await fault.textContent());
    return fs.readdirSync(depot).find(id => {
      const marker = path.join(depot, id, 'vault.json');
      return fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8')).name === '链接导入资料库';
    });
  }, 'new Vault imported from link');
  const linkedVault = await getLaunched(vaultId);
  const newVaultState = await loadState(linkedVault);
  assert.deepEqual(newVaultState.bots.filter(entry => entry.id !== 'bot_meeting_presenter_anxiaoxin').map(entry => entry.id), ['solo']);
  assert.equal(newVaultState.bots.find(entry => entry.id === 'solo').profileSource.shareId, published.share.id);
  record('The same hosted link creates and opens a new Vault with the selected imported Bot');
  await openImport(linkedVault, link);
  await waitForSharePreview(linkedVault);
  await linkedVault.locator('#studio-vault-import-submit').click();
  await linkedVault.locator('#studio-vault-share-result').waitFor({ state: 'visible' });
  assert.deepEqual((await loadState(linkedVault)).bots.map(entry => entry.id), newVaultState.bots.map(entry => entry.id));
  await linkedVault.locator('#studio-vault-share-done').click();
  record('The fresh Vault keeps the original share identity and deduplicates a repeat import');

  if (await page.locator('#studio-vault-dialog').isVisible()) await page.locator('#studio-vault-dialog-close').click();
  await openBotShare();
  await page.locator('#profile-package-api').press('Enter');
  await page.locator('#bot-service-publish-form').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#bot-service-bot-select')?.value === 'solo');
  const services = await page.evaluate(() => window.grokbot.botServiceStatus());
  assert.deepEqual(services.publications || services.status?.publications, []);
  await page.screenshot({ path: path.join(evidence, 'share-api-settings-light.png') });
  await page.locator('#set-back').click();
  record('The API shortcut opens the existing publication form for the correct Bot without publishing');

  await openBotShare();
  await page.locator('#profile-package-share').click();
  await page.locator('#profile-share-manage').click();
  await revoke.click();
  await page.locator('#profile-share-revoke-confirm').click();
  await revoke.waitFor({ state: 'hidden' });
  await openImport(research, link);
  await research.locator('#studio-vault-status').filter({ hasText: /expired|revoked|unavailable/i }).waitFor();
  assert.deepEqual((await loadState(research)).bots.map(entry => entry.id).sort(), [...before, 'solo'].sort());
  await research.locator('#studio-vault-dialog-close').click();
  record('Revocation blocks new previews and keeps the receiving Vault’s local copy');

  await page.locator('#profile-share-list-back').click();
  await page.locator('#profile-share-days').selectOption('1');
  await shareCreate.click();
  await page.locator('#profile-share-copy').waitFor({ state: 'visible' });
  const expiring = await page.locator('#profile-share-url').inputValue();
  await openImport(research, expiring);
  await waitForSharePreview(research);
  shareAuthority.advance(86401000);
  await research.locator('#studio-vault-import-submit').click();
  await research.locator('#studio-vault-status').filter({ hasText: /expired|revoked|unavailable/i }).waitFor();
  assert.deepEqual((await loadState(research)).bots.map(entry => entry.id).sort(), [...before, 'solo'].sort());
  record('An already-previewed link is checked again before import and fails cleanly after expiry');
}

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
  const exits = await Promise.allSettled(children.map(async child => {
    const exit = await until(() => app.evaluate((_electron, pid) =>
      globalThis.__studioVaultTest.launches.find(entry => entry.pid === pid)?.exit, child.pid),
    'test-owned Vault exit for ' + child.pid, 60000);
    assert.deepEqual(exit, { code: 0, signal: null });
    return { ...exit, pid: child.pid };
  }));
  report.childExits = exits.filter(exit => exit.status === 'fulfilled').map(exit => exit.value);
  const missing = exits.find(exit => exit.status === 'rejected');
  if (missing) throw missing.reason;
}

(async () => {
  try {
    const alphaBot = bot('alpha_bot', '主库 Bot'), reviewer = bot('reviewer', '审稿 Bot'), solo = bot('solo', verifySharing ? shareBotName : '独立 Bot');
    alphaBot.messages = [{ role: 'user', text: 'OWNED_PRIVATE_MESSAGE', ts: 1 }];
    if (verifySharing) solo.messages = [{ role: 'user', text: 'SOLO_PRIVATE_MESSAGE', ts: 1 }];
    const alpha = await seed('alpha', '验收主库', alphaBot, [reviewer, solo]);
    const sourceSpaces = await seedSpaces(alpha.data, [alphaBot, reviewer, solo]);
    const researchBot = bot('research_bot', '研究 Bot');
    if (verifySharing) researchBot.messages = [{ role: 'user', text: 'OWNED_RECIPIENT_HISTORY', ts: 1 }];
    await seed('research', '研究库', researchBot, [], verifySharing ? { theme: 'dark', language: 'en' } : {});
    if (verifySharing) {
      shareAuthority = await startShareAuthority();
      write(path.join(alpha.data, 'config.json'), { baseUrl: shareAuthority.url, apiKey: 'OWNED_MODEL_KEY', model: 'owned-fixture' });
    }
    write(profilePath, exportProfile(state(bot('imported_bot', '导入 Bot')), {}, {
      platform: process.platform, arch: process.arch, appVersion: '1.0.33', device: 'Local test', defaultHarness: 'dsh'
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/OPENBOT|GROKBOT|API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|MOONSHOT|KIMI|CLAUDE|CODEX_HOME|NODE_OPTIONS|ELECTRON_RUN_AS_NODE/i.test(key)));
    delete env.CFFIXED_USER_HOME;
    const temp = path.join(depot, 'tmp');
    fs.mkdirSync(temp, { mode: 0o700 });
    Object.assign(env, { HOME: alpha.home, USERPROFILE: alpha.home, TMPDIR: temp, PATH: '/usr/bin:/bin', OPENBOT_USERDATA: alpha.data,
      OPENBOT_ACCOUNT_URL: shareAuthority?.url || '', OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' });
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
      const port = globalThis.__studioVaultTest = { launches: [], response: 0, confirmations: [],
        openFile: fixture.file, saveFile: '' };
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [port.openFile] });
      dialog.showSaveDialog = async () => ({ canceled: !port.saveFile, filePath: port.saveFile });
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
        let inspectorOutput = '';
        this.stderr?.on('data', data => {
          if (launch.inspector) return;
          inspectorOutput = (inspectorOutput + String(data)).slice(-2048);
          const match = inspectorOutput.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:[0-9]+\/[a-f0-9-]+)\n/);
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

    if (shareOnly) {
      await page.bringToFront();
      if (await modal.isVisible()) await page.locator('#studio-vault-dialog-close').click();
      await app.evaluate(() => { globalThis.__studioVaultTest.response = 1; });
      await shareProfileLifecycle(research);
      assert.deepEqual(report.pageErrors, []);
      report.ok = true;
      return;
    }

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

    await page.bringToFront();
    if (await modal.isVisible()) await page.locator('#studio-vault-dialog-close').click();
    await opener.click();
    await page.locator('#studio-vault-import').click();
    await page.locator('#studio-vault-import-submit').press('Enter');
    await until(async () => (await page.evaluate(() => window.grokbot.loadState())).bots.some(entry => entry.id === 'imported_bot'), 'existing Vault merge');
    assert.ok((await page.evaluate(() => window.grokbot.loadState())).bots.some(entry => entry.id === 'alpha_bot'));
    assert.equal(fs.readdirSync(depot).length, 4);
    assert.ok(!(await newPage.evaluate(() => window.grokbot.loadState())).bots.some(entry => entry.id === 'alpha_bot'));
    assert.deepEqual(report.pageErrors, []);
    record('Current Vault import keeps its original Bot and preserves the other Vault');

    async function openProfileExport() {
      const panel = page.locator('#profile-package-dialog');
      if (!await panel.isVisible()) {
        if (!await modal.isVisible()) await opener.click();
        await page.locator('#studio-vault-export').click();
      }
      await panel.waitFor({ state: 'visible' });
      return panel;
    }
    const profileDialog = await openProfileExport();
    await modal.waitFor({ state: 'hidden' });
    const centered = await profileDialog.evaluate(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return Math.abs(x + width / 2 - innerWidth / 2) < 2 && Math.abs(y + height / 2 - innerHeight / 2) < 2;
    });
    assert.equal(centered, true, 'the vault hands off to one centered export dialog');
    assert.equal(await profileDialog.locator('[name="profile-package-scope"][value="vault"]').isChecked(), true);
    await page.locator('#profile-package-save').waitFor();
    await page.waitForFunction(() => !document.querySelector('#profile-package-save').disabled);
    await page.screenshot({ path: path.join(evidence, 'profile-export-vault.png') });
    record('Vault starts from the complete Profile selection');
    await page.locator('#profile-package-close').click();
    if (await modal.isVisible()) await page.locator('#studio-vault-dialog-close').click();

    const botRow = page.locator('#bot-list .bot-item[data-id="solo"]').first();
    await botRow.hover();
    await botRow.locator('.bot-association-menu-trigger').click();
    await botRow.locator('[data-sidebar-action="export-profile"]').click();
    await profileDialog.waitFor({ state: 'visible' });
    await profileDialog.locator('[data-profile-package-bot="solo"]').waitFor();
    assert.equal(await profileDialog.locator('[name="profile-package-scope"][value="custom"]').isChecked(), true);
    assert.equal(await profileDialog.locator('[data-profile-package-bot="solo"]').isChecked(), true);
    await page.locator('#profile-package-close').click();

    await page.evaluate(() => window.OpenBotOrgWorkspaces.open());
    await page.evaluate(spaceId => window.OpenBotOrgWorkspaces.select({ spaceId }), sourceSpaces[0]);
    await page.locator('#org-workspaces-profile-open').click();
    await page.locator('#org-workspaces-profile-export').click();
    await profileDialog.waitFor({ state: 'visible' });
    const spaceChoice = profileDialog.locator('[data-profile-package-space="' + sourceSpaces[0] + '"]');
    await spaceChoice.waitFor();
    assert.equal(await spaceChoice.isChecked(), true);
    await page.keyboard.press('Escape');
    await profileDialog.waitFor({ state: 'hidden' });
    await page.locator('#org-workspaces-profile-export').waitFor({ state: 'visible' });
    await page.evaluate(() => window.OpenBotOrgWorkspaces.close());
    record('Bot and Space actions preselect their scope in one dialog');

    async function selectMixedScope() {
      const panel = await openProfileExport();
      await panel.locator('[name="profile-package-scope"][value="custom"]').check();
      for (const id of sourceSpaces) await panel.locator('[data-profile-package-space="' + id + '"]').check();
      await panel.locator('[data-profile-package-bot="solo"]').check();
      await page.waitForFunction(() => !document.querySelector('#profile-package-save').disabled);
    }
    await selectMixedScope();
    await page.screenshot({ path: path.join(evidence, 'profile-export-scope.png') });
    const stale = await page.evaluate(spaceIds => window.grokbot.profilePackage('export', {
      selection: { scope: 'custom', spaceIds, botIds: ['solo'] }, digest: 'obsolete', destination: 'file'
    }), sourceSpaces);
    assert.equal(stale.code, 'PROFILE_PREVIEW_STALE');
    const sharePath = path.join(evidence, 'scoped-profile-share.json');
    await app.evaluate((_electron, file) => { globalThis.__studioVaultTest.saveFile = file; }, sharePath);
    await page.locator('#profile-package-save').click();
    await until(() => fs.existsSync(sharePath), 'scoped file saved');
    const share = JSON.parse(fs.readFileSync(sharePath, 'utf8'));
    assert.deepEqual(share.profile.bots.map(entry => entry.id).sort(), ['alpha_bot', 'reviewer', 'solo']);
    assert.equal(share.workspaces.length, 2);
    assert.equal(share.workspaces.find(space => space.id === sourceSpaces[1]).members.find(member => member.botId === 'reviewer').patch.persona, 'Scoped review');
    assert.doesNotMatch(JSON.stringify(share), /OWNED_PRIVATE_MESSAGE/);
    record('Custom export keeps selected standalone and shared members once without private history');

    if (await profileDialog.isVisible()) await page.keyboard.press('Escape');
    await selectMixedScope();
    const draftPath = path.join(evidence, 'scoped-profile-market-draft.json');
    await app.evaluate((_electron, file) => { globalThis.__studioVaultTest.saveFile = file; }, draftPath);
    await page.locator('#profile-package-market').click();
    await until(() => fs.existsSync(draftPath), 'market draft saved');
    const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
    assert.equal(previewPackage(draft.profilePackage).digest, previewPackage(share).digest);
    assert.equal(draft.templates.length, 3);
    record('Market draft and share file use the same selected configuration');

    if (await profileDialog.isVisible()) await page.keyboard.press('Escape');
    await app.evaluate((_electron, file) => { globalThis.__studioVaultTest.openFile = file; }, draftPath);
    const organization = () => page.evaluate(() => window.grokbot.orgWorkspaceState());
    if (!await modal.isVisible()) await opener.click();
    await page.locator('#studio-vault-import').click();
    await page.locator('#studio-vault-import-submit').click();
    await until(async () => (await organization()).spaces.length === 4, 'two imported workspaces');
    const importedSpaces = (await organization()).spaces.filter(space => !sourceSpaces.includes(space.id));
    assert.equal(importedSpaces.length, 2);
    const importedReview = importedSpaces.find(space => space.name === '审阅组');
    const importedEdit = importedSpaces.find(space => space.name === '编辑组');
    assert.ok(importedEdit.memberBotIds.includes(importedReview.leaderBotId));
    const importedInstance = await page.evaluate(input => window.grokbot.orgWorkspaceInstanceRead(input),
      { spaceId: importedReview.id, botId: importedReview.leaderBotId });
    assert.equal(importedInstance.instance?.profile?.persona || importedInstance.profile?.persona, 'Scoped review');
    assert.equal((await page.evaluate(() => window.grokbot.loadState())).primaryBotId, 'alpha_bot');
    assert.deepEqual(report.pageErrors, []);
    record('Current Vault restores the workspace roles and instance settings through the common import');

    await modal.waitFor({ state: 'hidden' });
    await opener.click();
    await page.locator('#studio-vault-import').click();
    await page.locator('#studio-vault-import-submit').click();
    await modal.waitFor({ state: 'hidden' });
    assert.deepEqual((await organization()).spaces.map(space => space.id).sort(),
      [...sourceSpaces, ...importedSpaces.map(space => space.id)].sort());
    record('Repeating the same Profile import does not duplicate a committed workspace');

    await chooseNew('独立空间资料库');
    await page.locator('#studio-vault-import-submit').click();
    const scopedVault = await until(() => fs.readdirSync(depot).find(id => {
      const marker = path.join(depot, id, 'vault.json');
      return fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8')).name === '独立空间资料库';
    }), 'new Vault with scoped Profile');
    const scopedWindow = await getLaunched(scopedVault);
    const scopedOrganization = await scopedWindow.evaluate(() => window.grokbot.orgWorkspaceState());
    assert.deepEqual(scopedOrganization.spaces.map(space => space.name).sort(), ['审阅组', '编辑组'].sort());
    assert.equal(scopedOrganization.spaces[0].memberBotIds.filter(id => scopedOrganization.spaces[1].memberBotIds.includes(id)).length, 2);
    record('New Vault opens its own window with both restored workspaces');
    if (verifySharing) {
      if (await modal.isVisible()) await page.locator('#studio-vault-dialog-close').click();
      await shareProfileLifecycle(research);
    }
    report.ok = true;
  } catch (error) {
    report.error = (error.stack || error.message).replace(/#token=[A-Za-z0-9_-]+/g, '#token=[fixture redacted]');
    if (page) await maskShareEvidence(page, 'failure').catch(() => {});
  } finally {
    try { await quitLaunched(); } catch (error) { report.ok = false; report.childCloseError = error.message; }
    if (app) {
      try { report.close = await gracefulClose(app, evidence, { timeoutMs: 60000 }); }
      catch (error) { report.ok = false; report.closeError = error.message; }
    }
    if (shareAuthority) {
      try { await shareAuthority.close(); }
      catch (error) { report.ok = false; report.shareAuthorityCloseError = error.message; }
    }
    report.sourceEnd = fingerprint(checkout).sourceSha256;
    if (report.sourceEnd !== start) report.ok = false;
    write(output, report);
    if (!report.ok) { console.error(report.error || report.childCloseError || report.closeError || report.shareAuthorityCloseError || 'Source changed during verification'); process.exitCode = 1; }
    else console.log('VAULT PICKER ACCEPTANCE PASS ' + evidence);
  }
})();
