#!/usr/bin/env node
'use strict';

// Real source/packaged Electron acceptance for the Codex Home settings flow.
// Uses only an isolated profile and empty owned Homes. Never begins sign-in or
// sends a model turn. This file is intentionally prepared but not auto-run.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../src/build-fingerprint');
const { checkUiBaseline } = require('../scripts/check-ui-baseline');
const fullHarness = require('./full-integration-candidate-helper');
const { gracefulClose } = require('./org-chart-fixtures');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const { verifyGuiWindow } = require('./superterminal-gui-window');

const root = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(root, '../..');
const sourceMode = process.argv.includes('--source');
const candidateApp = process.env.OPENBOT_MULTI_CODEX_NATIVE_APP
  ? path.resolve(process.env.OPENBOT_MULTI_CODEX_NATIVE_APP) : '';
const candidateIdentityFile = process.env.OPENBOT_MULTI_CODEX_NATIVE_IDENTITY
  ? path.resolve(process.env.OPENBOT_MULTI_CODEX_NATIVE_IDENTITY) : '';
const expectedAsarSha256 = process.env.OPENBOT_MULTI_CODEX_NATIVE_EXPECTED_ASAR_SHA256 || '';
const expectedOwner = 'MULTI-CODEX-HOME-20261023';
const expectedNonce = process.env.OPENBOT_SUPERTERMINAL_GUI_LOCK_NONCE || '';
const evidenceRoot = '/Volumes/酷狼/Benchmark/OpenBot/runs/multi-codex-home-20261023';
const nonce = crypto.randomUUID();
const evidence = process.env.OPENBOT_MULTI_CODEX_NATIVE_EVIDENCE
  ? path.resolve(process.env.OPENBOT_MULTI_CODEX_NATIVE_EVIDENCE)
  : path.join(evidenceRoot, `native-${sourceMode ? 'source' : 'candidate'}-${nonce}`);
const defaultCodexBin = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const requestedCodexBin = process.env.OPENBOT_CODEX_APP_SERVER_BIN || defaultCodexBin;
const uiText = (zh, en) => en;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

assert(sourceMode || candidateApp, 'Run with --source, or provide an exact packaged candidate and identity.');
assert(!sourceMode || (!candidateApp && !candidateIdentityFile && !expectedAsarSha256),
  'Source mode cannot silently ignore packaged candidate inputs.');
assert(expectedNonce, 'Set OPENBOT_SUPERTERMINAL_GUI_LOCK_NONCE to the nonce issued for this GUI reservation.');
assert.match(expectedNonce, /^[a-f0-9-]{36}$/i, 'A UUID GUI reservation nonce is required.');
assert(!expectedNonce.toLowerCase().startsWith('8930cff0'), 'The existing 8930cff0 GUI reservation cannot authorize this run.');
assert.equal(evidence, path.resolve(evidence), 'Evidence directory must be normalized.');
assert(evidence === evidenceRoot || evidence.startsWith(evidenceRoot + path.sep), 'Evidence must stay in the task evidence tree.');
assert(!fs.existsSync(evidence), 'Evidence output must be fresh.');

function verifyReservation() {
  const reservation = verifyGuiWindow({ expectedNonce });
  assert.equal(reservation.reserved, true, 'The coordinated GUI reservation must exist before Electron launches.');
  assert.equal(reservation.owner, expectedOwner, 'A foreign GUI reservation cannot authorize this test.');
  assert.notEqual(reservation.owner, '8930cff0', 'The current foreign GUI owner is not this test.');
  return reservation;
}

function regularFile(file, label) {
  assert(path.isAbsolute(file) && path.resolve(file) === file, label + ' must be an absolute normalized path.');
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && !stat.isSymbolicLink(), label + ' must be a regular non-symlink file.');
  assert.equal(fs.realpathSync(file), file, label + ' must not follow an alias.');
  return stat;
}

function verifyPackagedCandidate(source) {
  assert(candidateApp && candidateIdentityFile, 'Packaged acceptance requires explicit candidate and identity paths.');
  assert.match(expectedAsarSha256, /^[a-f0-9]{64}$/, 'Packaged acceptance requires an explicit expected ASAR SHA-256.');
  assert(candidateApp.endsWith('.app'), 'Packaged candidate must be an App bundle.');
  assert.notEqual(candidateApp, path.join(os.homedir(), 'Applications', 'OpenBot.app'), 'The canonical installed App is never a candidate.');
  const ownedArtifactTree = candidateApp.startsWith(workspaceRoot + path.sep) ||
    candidateApp.startsWith('/Volumes/酷狼/构建产物/OpenBot/') ||
    candidateApp.startsWith('/Volumes/酷狼/Benchmark/OpenBot/runs/multi-codex-home-20261023/');
  if (!ownedArtifactTree) {
    // Reuse the existing strict private-staging admission used by the other
    // packaged UI suites. The parent verifies the complete copy manifest;
    // this additionally pins the private root, exact App, source and ASAR.
    assert.equal(process.env.OPENBOT_MULTI_CODEX_HOME_ACCEPTANCE, '1',
      'Private staging requires the explicit multi-Home task mode.');
    assert.match(process.env.OPENBOT_SUPERTERMINAL_RELEASE_BUILD_ROOT || '',
      /^\/private\/tmp\/openbot-superterminal-build-[A-Za-z0-9_-]{1,120}$/,
      'Internal acceptance requires the fixed private staging root.');
    const admission = require('./superterminal-mainline-acceptance');
    assert.equal(admission.taskOwner, expectedOwner);
    const staged = admission.validateTaskCandidate(candidateApp, evidence, root);
    assert.equal(staged.sourceSha256, source.sourceSha256);
    assert.equal(staged.asarSha256, expectedAsarSha256);
  }
  const appStat = fs.lstatSync(candidateApp);
  assert(appStat.isDirectory() && !appStat.isSymbolicLink() && fs.realpathSync(candidateApp) === candidateApp,
    'Packaged candidate must be a physical owned directory.');
  assert.equal(appStat.uid, process.getuid());
  const identityStat = regularFile(candidateIdentityFile, 'candidate identity');
  assert.equal(identityStat.uid, process.getuid());
  assert.equal(identityStat.mode & 0o777, 0o600, 'Candidate identity must be private.');
  assert.equal(identityStat.nlink, 1, 'Candidate identity must have one link.');
  const identity = JSON.parse(fs.readFileSync(candidateIdentityFile, 'utf8'));
  assert.equal(identity.candidateApp, candidateApp);
  assert.equal(identity.sourceRoot, root);
  assert.equal(identity.sourceSha256, source.sourceSha256);
  assert.equal(identity.asarSha256, expectedAsarSha256, 'Candidate receipt must match the explicit expected ASAR hash.');
  const archive = path.join(candidateApp, 'Contents/Resources/app.asar');
  const executable = path.join(candidateApp, 'Contents/MacOS/OpenBot');
  regularFile(archive, 'candidate ASAR'); regularFile(executable, 'candidate executable');
  fs.accessSync(executable, fs.constants.X_OK);
  const actualAsarSha256 = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  assert.equal(actualAsarSha256, expectedAsarSha256, 'Packaged App ASAR must match the explicit expected hash.');
  const asar = require('@electron/asar');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  const packageJson = require('../package.json');
  assert.equal(identity.version, packageJson.version);
  assert.equal(build.version, packageJson.version);
  assert.equal(build.product, packageJson.productName);
  assert.equal(build.sourceSha256, source.sourceSha256);
  assert.deepEqual(build.files, source.files);
  const baseline = checkUiBaseline(root);
  assert.deepEqual(build.uiBaseline, baseline, 'Packaged acceptance requires a passing current UI baseline.');
  assert.equal(identity.uiProtectedSha256, baseline.protectedSha256);
  const release = require('../scripts/release-check').verifyPackagedApp(
    asar, archive, build, packageJson, require('../package-lock.json'));
  return { app: candidateApp, executable, sourceSha256: source.sourceSha256, asarSha256: actualAsarSha256, release };
}

const sourceStart = fingerprint(root, 'desktop', { rejectSymlinks: true });
const candidateIdentity = sourceMode ? null : verifyPackagedCandidate(sourceStart);
const initialReservation = verifyReservation();
const codexStat = fs.statSync(requestedCodexBin);
assert(codexStat.isFile(), 'Selected Codex App Server binary must be an existing regular file.');
fs.accessSync(requestedCodexBin, fs.constants.X_OK);
const codexBin = fs.realpathSync(requestedCodexBin);
const codexBinSha256 = crypto.createHash('sha256').update(fs.readFileSync(codexBin)).digest('hex');

fs.mkdirSync(path.dirname(evidence), { recursive: true, mode: 0o700 });
fs.mkdirSync(evidence, { mode: 0o700 });
fs.chmodSync(evidence, 0o700);
const evidenceStat = fs.lstatSync(evidence);
assert(evidenceStat.isDirectory() && !evidenceStat.isSymbolicLink() && fs.realpathSync(evidence) === evidence);
assert.equal(evidenceStat.uid, process.getuid());

const ownedRun = fullHarness.createIsolatedUiHome('ob-multi-codex-native-');
const profile = ownedRun.profile;
const userHome = ownedRun.env.HOME;
// macOS secure storage belongs to the logged-in OS user, independently of the
// test's business profile and every native-agent credential/config directory.
const systemHome = fs.realpathSync(os.homedir());
assert.notEqual(systemHome, userHome);
const homeRoot = profile + '.codex-homes';
const registryPath = path.join(userHome, '.codexhome', 'registry.json');
const importedHome = path.join(ownedRun.owned, 'synthetic-import-home');
fs.mkdirSync(importedHome, { mode: 0o700 });
// Import admits an existing Codex Home, not an arbitrary empty directory.
const importedConfiguration = 'model = "fixture-model"\n';
fs.writeFileSync(path.join(importedHome, 'config.toml'), importedConfiguration, { mode: 0o600 });
fs.mkdirSync(path.dirname(registryPath), { recursive: true, mode: 0o700 });
assert.equal(fs.existsSync(path.join(importedHome, 'auth.json')), false);

const botSpecs = [
  { id: 'mch_research', name: 'Research BOT', avatar: 'orbit', homeAlias: '@research' },
  { id: 'mch_writing', name: 'Writing BOT', avatar: 'nook', homeAlias: '@writing' }
];
const bots = botSpecs.map(bot => ({
  id: bot.id, name: bot.name, avatar: bot.avatar, color: '#4b89dc', harness: 'legacy', providerId: '', model: '',
  temperature: 0.4, toolsEnabled: false, containerEnabled: false, executionLocation: 'local',
  agent: { id: 'codex', name: 'Codex', transport: 'cli', acpSupported: false, model: '' },
  executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'cli', model: '', revision: 0, generation: 0 },
  executorState: { status: 'idle' }, persona: '', messages: [], files: [], skills: [], channels: {},
  memory: { profile: '', journal: [] }, createdAt: 1761000000000
}));
const { Store } = require('../src/store');
const seedResult = new Store(profile).save({
  bots, activeId: botSpecs[0].id, primaryBotId: botSpecs[0].id, configOpen: false, botMode: 'all', activeSpaceId: '',
  view: 'chat', sidebarViews: ['bots', 'projects', 'files'], sidebarSwitchStyle: 'tabs', showProgress: true,
  showToolDetails: false, showBotInteractions: true, chatHistorySide: 'left', companionMode: 'quiet',
  boardLayout: 'grid', boardDrafts: {}, shared: { files: [], skills: [] }
});
assert.equal(seedResult.ok, true, 'The isolated profile must seed only two owned local Bots.');
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({
  apiKey: '', baseUrl: '', model: '', profiles: [], activeProfileId: ''
}), { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'en' }), { mode: 0o600 });

const reportPath = path.join(evidence, 'multi-codex-native-ui.json');
const report = {
  schema: 'openbot.multi-codex-native-ui-e2e/1', ok: false, status: 'running', evidenceDirectory: evidence,
  mode: sourceMode ? 'source-electron-native-ipc' : 'packaged-electron-native-ipc', candidate: candidateIdentity,
  source: { sourceSha256: sourceStart.sourceSha256, sourceFileCount: Object.keys(sourceStart.files).length, stable: null },
  appServer: { executable: codexBin, executableSha256: codexBinSha256, authentication: 'empty managed Homes; file credential store; no login or turn' },
  isolation: { profile, home: userHome, osSecurityHome: systemHome, managedHomeRoot: homeRoot, registryPath, importedHome,
    hostConstructorFixtureEnvironment: true, unrelatedAgentDiscoveryFixtureEnvironment: true,
    rendererNetworkBlocked: true, appServerMethodAllowlist: ['initialize', 'initialized', 'account/read'] },
  guiReservation: [initialReservation], checks: [], screenshots: [], multiCodexActions: [],
  rendererRequests: [], rendererErrors: [], serverPids: [], launches: [], lifecycles: [], archive: null, cleanup: {}, failure: null,
  startedAt: new Date().toISOString()
};
function saveReport() { fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); }
function check(name, evidenceValue) {
  report.checks.push({ name, ok: true, evidence: evidenceValue }); saveReport(); console.log('PASS ' + name);
}
function verifyFrozen() {
  const current = fingerprint(root, 'desktop', { rejectSymlinks: true });
  assert.equal(current.sourceSha256, sourceStart.sourceSha256, 'Source tree changed during native acceptance.');
  if (!sourceMode) assert.deepEqual(verifyPackagedCandidate(current), candidateIdentity, 'Packaged candidate identity changed.');
  return current;
}
async function until(predicate, label, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    if (page) await page.waitForTimeout(100); else await wait(100);
  }
  throw new Error('Timed out waiting for ' + label + ' after ' + timeoutMs + 'ms.');
}
async function capture(name) {
  verifyReservation(); verifyFrozen();
  await page.waitForTimeout(160);
  const file = name + '.png';
  await page.screenshot({ path: path.join(evidence, file), fullPage: true, animations: 'disabled' });
  const dimensions = await page.evaluate(() => ({
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    document: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
    theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    colorScheme: getComputedStyle(document.documentElement).colorScheme,
    page: location.protocol + '//' + location.host + location.pathname
  }));
  report.screenshots.push({ file, ...dimensions }); saveReport();
}
async function setWindowSize(width, height) {
  await (await app.browserWindow(page)).evaluate((window, size) => window.setSize(size.width, size.height), { width, height });
  await page.waitForTimeout(180);
}
async function setTheme(theme) {
  assert(['light', 'dark'].includes(theme), 'Native UI acceptance only selects explicit light and dark themes.');
  await page.locator('#set-tab-general').click();
  await page.locator('#set-panel-general').waitFor({ state: 'visible' });
  const picker = page.locator('#set-theme');
  await until(async () => !(await picker.isDisabled()), 'native appearance preferences');
  await picker.selectOption(theme);
  const nativeAppearance = await until(async () => {
    const value = await page.evaluate(() => window.grokbot.getAppearance());
    return value.theme === theme && value.effective === theme ? value : null;
  }, theme + ' native appearance save');
  // Playwright supplies its own renderer media preference. Match it only after
  // verifying that the real UI persisted the native preference, as in other
  // native acceptance harnesses; retain this distinction in the evidence.
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  const appearance = await until(async () => {
    const value = await page.evaluate(() => ({
      selected: document.querySelector('#set-theme')?.value,
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      background: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
    }));
    return value.selected === theme && value.dark === (theme === 'dark') ? value : null;
  }, theme + ' theme application');
  assert(appearance.background, 'The selected native theme must expose its active background token.');
  check('Native appearance preference saves ' + theme + ' and the renderer displays matching media', {
    ...appearance, nativeAppearance, rendererMediaSource: 'playwright-matched-to-verified-native-preference'
  });
  await page.locator('#set-tab-apps').click();
  await page.locator('#set-panel-apps').waitFor({ state: 'visible' });
}
async function homeStatus() {
  const result = await page.evaluate(() => window.grokbot.multiCodexHomeAction({ action: 'status', input: {} }));
  assert.equal(result?.ok, true, 'Real Home status IPC must succeed: ' + JSON.stringify(result));
  return result.status;
}
async function appCall(method, input) {
  return page.evaluate(async ({ method, input }) => {
    try { return await window.grokbot[method](input); }
    catch (error) { return { rejected: true, code: error.code || '', message: error.message || String(error) }; }
  }, { method, input });
}
async function openApps() {
  await page.locator('#btn-settings').click();
  await page.locator('#set-mask:not(.hidden)').waitFor({ state: 'visible' });
  await page.locator('#set-tab-apps').click();
  await page.locator('#set-panel-apps').waitFor({ state: 'visible' });
  await until(async () => (await page.locator('#multi-codex-home-status').innerText()).length > 0, 'Codex Home status');
}
async function openHomeEditor() {
  const editor = page.locator('.multi-home-editor');
  if (!(await editor.evaluate(element => element.open))) await editor.locator('summary').click();
  await page.locator('#multi-codex-home-kind').waitFor({ state: 'visible' });
}
async function previewAndApplyCreate(alias, label) {
  const rowCount = await page.locator('#multi-codex-home-list .multi-home-row').count();
  await openHomeEditor();
  await page.locator('#multi-codex-home-kind').selectOption('create');
  await page.locator('#multi-codex-home-alias').fill(alias);
  await page.locator('#multi-codex-home-label').fill(label);
  await page.getByRole('button', { name: 'Preview changes' }).click();
  await until(async () => !(await page.locator('#multi-codex-home-plan-preview').evaluate(element => element.hidden)), alias + ' preview');
  const pathText = await page.locator('.multi-home-plan-summary').innerText();
  const expectedPath = path.join(homeRoot, alias);
  assert(pathText.includes(expectedPath), 'Create preview must show its exact isolated path.');
  assert.equal(fs.existsSync(expectedPath), false, 'Create preview must not create a Home before confirmation.');
  const planPreview = page.locator('#multi-codex-home-plan-preview');
  await planPreview.scrollIntoViewIfNeeded();
  const confirmButton = planPreview.locator('[data-mc-action="apply-plan"]');
  await confirmButton.scrollIntoViewIfNeeded();
  assert(await confirmButton.isVisible(), 'The preview confirmation must be visible in its screenshot.');
  const confirmBounds = await confirmButton.boundingBox();
  const viewportHeight = await page.evaluate(() => innerHeight);
  assert(confirmBounds && confirmBounds.y >= 0 && confirmBounds.y + confirmBounds.height <= viewportHeight,
    'The preview confirmation must fit within the captured viewport.');
  await capture(`U0${rowCount + 2}-${alias}-create-preview`);
  await confirmButton.click();
  await until(async () => (await page.locator('#multi-codex-home-list .multi-home-row').count()) === rowCount + 1, alias + ' create apply');
  const status = await homeStatus();
  const home = status.homes.find(item => item.alias === '@' + alias);
  assert(home, 'Created Home must appear in real registry-backed status.');
  assert.equal(home.path, expectedPath);
  assert.equal(fs.existsSync(path.join(home.path, 'auth.json')), false, 'Created Home must have no auth file.');
  assert.equal(path.dirname(home.path), homeRoot, 'Managed Homes must default to profile + .codex-homes.');
  return home;
}
async function bindBot(home, bot) {
  const row = page.locator('.multi-home-row[data-home-id="' + home.id + '"]');
  const selector = row.locator('[data-mc-bind-bot]');
  await selector.selectOption(bot.id);
  await until(async () => row.locator('.multi-home-bind-preview').evaluate(element => !element.hidden), bot.name + ' binding preview');
  assert((await row.locator('.multi-home-bind-preview-copy').innerText()).includes(bot.name));
  assert((await row.locator('.multi-home-bind-preview-copy').innerText()).includes('Home default model'));
  await row.locator('[data-mc-action="bind"]').click();
  await until(async () => (await row.locator('.multi-home-bound-list').innerText()).includes(bot.name), bot.name + ' binding');
  const state = await appCall('loadState');
  assert(!state?.rejected, 'The real profile state must remain readable after binding.');
  const savedBot = state.bots.find(item => item.id === bot.id);
  assert.equal(savedBot.executorBinding.codexHomeId, home.id);
  assert.equal(savedBot.executorBinding.transport, 'appserver');
  assert.equal(savedBot.agent.codexHomeId, home.id);
  check('Selected ' + bot.name + ' is durably bound to ' + home.alias, {
    botId: bot.id, homeId: home.id, transport: savedBot.executorBinding.transport,
    revision: savedBot.executorBinding.revision, model: savedBot.executorBinding.model
  });
}

let app = null;
let page = null;
let ownedArchive;
let failure;
let serverPids = [];
let cleanupAllowed = false;

async function closeOwnedApp(phase) {
  const closing = app;
  if (!closing) return;
  app = null; page = null;
  const child = closing.process();
  const pid = child.pid;
  const quit = await gracefulClose(closing, evidence, { timeoutMs: 60000 });
  report.shutdown = quit;
  assert.equal(quit.graceful, true);
  assert.equal(child.exitCode, 0);
  assert.equal(child.signalCode, null);
  ownedArchive = await preserveProfileArchive({ home: profile, output: evidence, pid });
  report.archive = ownedArchive;
  assert.equal(ownedArchive.ok, true);
  assert.equal(ownedArchive.status.status, 'complete', 'A complete business archive is required before restart or cleanup.');
  assert.equal(ownedArchive.copiedVerification.valid, true);
  const manifest = JSON.parse(fs.readFileSync(path.join(ownedArchive.preservedArchive, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.sources.map(source => source.path), [profile], 'Only the business profile is archived.');
  assert(manifest.files.every(file => !/(?:^|\/)accounts\.enc$|\.codex-homes\/|\.chatgpt-plan\//.test(file.path)),
    'Codex Homes and encrypted OAuth sidecar must stay outside the business-profile archive.');
  ownedArchive.credentialsExcluded = true;
  for (const serverPid of serverPids) {
    await until(async () => {
      try { process.kill(serverPid, 0); return false; }
      catch (error) { if (error.code === 'ESRCH') return true; throw error; }
    }, 'owned Codex App Server ' + serverPid + ' shutdown', 12000);
  }
  assert.equal(fs.existsSync(path.join(profile + '.chatgpt-plan', '.node-instance.lock')), false,
    'Normal App exit must release the authorization sidecar writer lock.');
  report.lifecycles.push({ phase, pid, quit, archive: ownedArchive, authorizationWriterReleased: true });
  cleanupAllowed = true;
  saveReport();
}

(async () => {
  verifyFrozen();
  assert.equal(fs.realpathSync(ownedRun.owned), ownedRun.owned, 'Isolated fixture root must be physical.');
  const env = { ...ownedRun.env, HOME: systemHome, USERPROFILE: userHome, LANG: 'en_US.UTF-8', TZ: 'Asia/Shanghai',
    OPENBOT_USERDATA: profile, OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]',
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', CODEXHOME_REGISTRY: registryPath, CODEXHOME_PATHS: homeRoot,
    OPENBOT_CODEX_APP_SERVER_BIN: codexBin };
  const agentEnvironment = { ...env, HOME: userHome, PATH: ownedRun.env.PATH };
  report.environment = { HOME: env.HOME, OPENBOT_USERDATA: env.OPENBOT_USERDATA,
    CODEXHOME_REGISTRY: env.CODEXHOME_REGISTRY, OPENBOT_CODEX_APP_SERVER_BIN: env.OPENBOT_CODEX_APP_SERVER_BIN,
    PATH: env.PATH };
  saveReport();
  const executable = sourceMode ? require('electron') : candidateIdentity.executable;
  async function launchOwnedApp(phase) {
    verifyReservation(); verifyFrozen(); cleanupAllowed = false;
    app = await _electron.launch({ executablePath: executable, args: sourceMode ? [root] : [], cwd: root, env, timeout: 45000 });
    app.process().stderr?.on('data', () => {}); // Credential-bearing diagnostics are not retained.
    const probeInstalled = await app.evaluate(async ({ app, ipcMain, session }, isolation) => {
      const nativeRequire = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json');
      const assert = nativeRequire('node:assert/strict');
      const managerModule = nativeRequire('./src/multi-codex-home-manager');
      const Manager = managerModule.MultiCodexHomeManager;
      globalThis.__multiCodexEnvironment = { managers: [], children: [], versionProbes: [], scans: 0, forbiddenInspectorCalls: 0 };
      managerModule.MultiCodexHomeManager = class extends Manager {
        constructor(options) {
          // Use the real implementation with its supported environment inputs;
          // only Electron keeps the actual OS home for native Keychain access.
          super({ ...options, userHome: isolation.home, env: isolation.env,
            registryPath: isolation.registry, managedRoot: isolation.managedRoot });
          globalThis.__multiCodexEnvironment.managers.push({ userHome: this.bridge.userHome,
            registry: this.bridge.registryPath, managedRoot: this.bridge.managedRoot });
        }
      };
      const agents = nativeRequire('./src/agents');
      const detectAgents = agents.detectAgents;
      agents.detectAgents = async options => {
        const detected = await detectAgents({ ...options, pathEnv: isolation.env.PATH, env: isolation.env });
        globalThis.__multiCodexEnvironment.versionProbes.push(...detected.filter(agent => agent.installed).map(agent => ({
          path: agent.path, version: agent.version, home: isolation.env.HOME,
          userProfile: isolation.env.USERPROFILE, scope: 'Real --version child using the explicit fixture environment'
        })));
        return detected;
      };
      const { AgentWorkspace } = nativeRequire('./src/agent-workspace/index.cjs');
      const scan = AgentWorkspace.prototype.scan;
      AgentWorkspace.prototype.scan = function() {
        this.env = { ...isolation.env }; globalThis.__multiCodexEnvironment.scans++;
        return scan.call(this);
      };
      AgentWorkspace.prototype.inspect = async function() {
        globalThis.__multiCodexEnvironment.forbiddenInspectorCalls++;
        throw new Error('Unrelated native agent inspection is outside Home acceptance.');
      };
      const { CodexAppServerClient } = nativeRequire('./src/codex-app-server');
      const initialize = CodexAppServerClient.prototype._initialize;
      CodexAppServerClient.prototype._initialize = function() {
        assert.equal(this.env.HOME, isolation.home);
        assert.equal(this.env.USERPROFILE, isolation.home);
        assert(this.env.CODEX_HOME.startsWith(isolation.managedRoot + '/'));
        assert.equal(this.env.CODEX_SQLITE_HOME, this.env.CODEX_HOME);
        assert(this.launchArgs.includes('cli_auth_credentials_store="file"'));
        globalThis.__multiCodexEnvironment.children.push({ home: this.env.HOME, codexHome: this.env.CODEX_HOME,
          sqliteHome: this.env.CODEX_SQLITE_HOME, fileCredentialStore: true });
        return initialize.call(this);
      };
      const { ChatGPTPlanAuth } = nativeRequire('./src/chatgpt-plan-auth');
      globalThis.__multiCodexPlanRequests = [];
      ChatGPTPlanAuth.prototype.request = async function(url) {
        globalThis.__multiCodexPlanRequests.push(String(url));
        throw new Error('Remote ChatGPT account requests are outside this synthetic acceptance.');
      };
      const write = CodexAppServerClient.prototype.write;
      globalThis.__multiCodexProtocol = [];
      CodexAppServerClient.prototype.write = function(message) {
        const method = message.method;
        globalThis.__multiCodexProtocol.push({ method, pid: this.child?.pid || null });
        if (!['initialize', 'initialized', 'account/read'].includes(method)) throw new Error('Unexpected Codex RPC during empty-account acceptance: ' + method);
        return write.call(this, message);
      };
      globalThis.__multiCodexBlockedRequests = [];
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && !ipcMain._invokeHandlers?.has('multi-codex-home:action')) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const handlers = ipcMain._invokeHandlers;
      const original = handlers instanceof Map && handlers.get('multi-codex-home:action');
      if (typeof original !== 'function') throw new Error('The real Home IPC handler is unavailable.');
      // Creating a Chromium session before startup preflight would lock its databases.
      // IPC registration proves that the real profile preflight has finished.
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
        globalThis.__multiCodexBlockedRequests.push(details.url);
        callback({ cancel: true });
      });
      globalThis.__multiCodexHomeActions = [];
      handlers.set('multi-codex-home:action', function(event, request) {
        globalThis.__multiCodexHomeActions.push(JSON.parse(JSON.stringify(request || {})));
        if (['login', 'planSignIn', 'planModels', 'planUsage', 'planSignOut'].includes(request?.action)) {
          throw new Error('Authentication or remote account action is outside this synthetic acceptance.');
        }
        return original.call(this, event, request);
      });
      return true;
    }, { home: userHome, registry: registryPath, managedRoot: homeRoot, env: agentEnvironment });
    assert.equal(probeInstalled, true);
    page = await app.firstWindow();
    page.setDefaultTimeout(20000);
    page.on('pageerror', error => { report.rendererErrors.push(String(error.message || error)); saveReport(); });
    page.on('request', request => {
      if (/^https?:/i.test(request.url())) { report.rendererRequests.push(request.url()); saveReport(); }
    });
    await page.locator('#chat-input').waitFor();
    // A restart restores the Projects navigation, where the loaded BOT list is
    // intentionally hidden. Its attached rows establish renderer-state readiness.
    await page.locator('.bot-item[data-id="mch_research"]').waitFor({ state: 'attached' });
    await page.locator('.bot-item[data-id="mch_writing"]').waitFor({ state: 'attached' });
    await page.bringToFront();
    await (await app.browserWindow(page)).evaluate(window => window.setSize(1440, 960));
    const nativeAppearance = await until(async () => {
      const value = await page.evaluate(() => window.grokbot.getAppearance());
      return value?.effective ? value : null;
    }, phase + ' native appearance');
    assert(['light', 'dark'].includes(nativeAppearance.effective),
      'The real native appearance must report a concrete effective theme before media is emulated.');
    await page.emulateMedia({ colorScheme: nativeAppearance.effective, reducedMotion: 'reduce' });
    const rendererAppearance = await until(async () => {
      const value = await page.evaluate(() => ({
        selected: document.querySelector('#set-theme')?.value,
        dark: matchMedia('(prefers-color-scheme: dark)').matches,
        background: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
      }));
      return value.selected === nativeAppearance.theme && value.dark === (nativeAppearance.effective === 'dark') && value.background ? value : null;
    }, phase + ' renderer media matching native appearance');
    assert.equal(rendererAppearance.selected, nativeAppearance.theme,
      'The renderer preference must match the real persisted native preference.');
    const appearance = { nativeAppearance, rendererAppearance,
      rendererMediaSource: 'Playwright colorScheme matched to native getAppearance().effective' };
    check('App ' + phase + ' renderer media matches native ' + nativeAppearance.effective + ' appearance', appearance);
    const runtime = await app.evaluate(({ app }) => ({
      packaged: app.isPackaged, appPath: app.getAppPath(), userData: app.getPath('userData'),
      home: process.env.HOME, nodeHome: process.getBuiltinModule('node:os').homedir(), registry: process.env.CODEXHOME_REGISTRY,
      codexBinary: process.env.OPENBOT_CODEX_APP_SERVER_BIN
    }));
    assert.equal(runtime.packaged, !sourceMode);
    assert.equal(runtime.appPath, sourceMode ? root : path.join(candidateApp, 'Contents/Resources/app.asar'));
    assert.equal(runtime.userData, profile); assert.equal(runtime.home, systemHome); assert.equal(runtime.nodeHome, systemHome);
    assert.equal(runtime.registry, registryPath); assert.equal(runtime.codexBinary, codexBin);
    report.runtime ||= runtime;
    report.launches.push({ phase, pid: app.process().pid, runtime, appearance }); saveReport();
    return appearance;
  }
  await launchOwnedApp('initial');

  await openApps();
  let status = await homeStatus();
  assert.equal(status.available, true, 'Vendored Home registry CLI must be available in the real app.');
  assert.equal(status.runtime.available, true, 'The separate Codex execution program must be detected.');
  assert.equal(status.runtime.path, codexBin, 'Status must report the same actual binary selected for account servers.');
  assert.equal(status.registryPath, registryPath, 'CODEXHOME_REGISTRY must select the owned registry.');
  assert.deepEqual(status.homes, []); assert.deepEqual(status.servers, []);
  assert.equal(fs.existsSync(registryPath), false, 'A read-only empty registry check must not create a user account.');
  assert.equal(fs.existsSync(path.join(userHome, '.codexhome', 'registry.json')), false, 'No default real-user registry may be touched.');
  const homeTitle = page.locator('#multi-codex-home-title');
  const emptyHomeState = page.locator('#multi-codex-home-list .multi-home-empty');
  await homeTitle.scrollIntoViewIfNeeded();
  await emptyHomeState.scrollIntoViewIfNeeded();
  const titleBounds = await homeTitle.boundingBox();
  const emptyBounds = await emptyHomeState.boundingBox();
  const viewportHeight = await page.evaluate(() => innerHeight);
  assert(titleBounds && titleBounds.y >= 0 && titleBounds.y + titleBounds.height <= viewportHeight &&
    emptyBounds && emptyBounds.y >= 0 && emptyBounds.y + emptyBounds.height <= viewportHeight,
  'The empty Home registry screenshot must include both the Codex accounts title and empty state.');
  await capture('U01-app-connections-light');
  check('App Connections reads the isolated empty registry without starting a server or login', {
    available: status.available, registryPath: status.registryPath, homes: status.homes.length, servers: status.servers.length,
    screenshotViewport: { title: titleBounds, emptyState: emptyBounds }
  });

  const firstHome = await previewAndApplyCreate('research', 'Research Home');
  const secondHome = await previewAndApplyCreate('writing', 'Writing Home');
  assert.equal(fs.existsSync(path.join(firstHome.path, 'auth.json')), false);
  assert.equal(fs.existsSync(path.join(secondHome.path, 'auth.json')), false);
  assert.equal(fs.existsSync(path.join(importedHome, 'auth.json')), false);
  status = await homeStatus();
  assert.deepEqual(status.homes.map(home => home.alias).sort(), ['@research', '@writing']);
  assert.equal(path.dirname(firstHome.path), homeRoot); assert.equal(path.dirname(secondHome.path), homeRoot);
  assert.equal(fs.existsSync(path.join(profile, '..', path.basename(profile) + '.codex-homes')), true);
  check('Two managed Homes are real, separate, empty credential stores under profile + .codex-homes', {
    managedHomeRoot: homeRoot, homes: status.homes.map(home => ({ id: home.id, alias: home.alias, path: home.path, hasAuth: home.hasAuth }))
  });

  await setTheme('dark');
  await setWindowSize(970, 740);
  await openHomeEditor();
  await page.locator('#multi-codex-home-kind').selectOption('import');
  await page.locator('#multi-codex-home-alias').fill('synthetic-import');
  await page.locator('#multi-codex-home-label').fill('Synthetic import Home');
  await page.locator('#multi-codex-home-path').fill(importedHome);
  await page.getByRole('button', { name: 'Preview changes' }).click();
  await until(async () => !(await page.locator('#multi-codex-home-plan-preview').evaluate(element => element.hidden)), 'import preview');
  assert((await page.locator('.multi-home-plan-summary').innerText()).includes(importedHome));
  assert.equal(fs.existsSync(path.join(importedHome, 'auth.json')), false);
  await capture('U04-synthetic-import-preview-dark-compact');
  await page.locator('[data-mc-action="apply-plan"]').click();
  await until(async () => (await page.locator('#multi-codex-home-list .multi-home-row').count()) === 3, 'synthetic Home import');
  status = await homeStatus();
  const imported = status.homes.find(home => home.alias === '@synthetic-import');
  assert(imported); assert.equal(imported.path, importedHome); assert.equal(imported.hasAuth, false);
  assert.equal(fs.readFileSync(path.join(importedHome, 'config.toml'), 'utf8'), importedConfiguration);
  assert.equal(fs.existsSync(path.join(imported.path, 'auth.json')), false);
  check('An owned synthetic empty Home imports only after preview and retains no auth file', {
    homeId: imported.id, path: imported.path, hasAuth: imported.hasAuth, available: imported.available
  });

  await page.locator('[data-mc-action="refresh"]').click();
  await until(async () => (await page.locator('#multi-codex-home-message').innerText()).includes('Status refreshed'), 'manual status refresh');
  status = await homeStatus();
  assert.equal(status.servers.length, 0, 'Refresh status must not start any account server.');
  check('Explicit Refresh reads registry status without starting account processes', {
    actions: report.multiCodexActions.filter(call => call.action === 'status').length,
    servers: status.servers.length
  });

  await capture('U05-homes-dark-compact');
  const compactLayout = await page.evaluate(() => ({ viewportWidth: innerWidth,
    pageWidth: document.documentElement.scrollWidth,
    homeRows: Array.from(document.querySelectorAll('#multi-codex-home-list .multi-home-row')).map(row => {
      const box = row.getBoundingClientRect(); return { left: box.left, right: box.right, width: box.width };
    }) }));
  assert(compactLayout.homeRows.length === 3 && compactLayout.homeRows.every(row => row.width > 0 && row.right <= compactLayout.viewportWidth + 2),
    'Compact Home cards must remain within the App window width.');
  check('Dark compact App Connections: all three Home cards fit compact width', compactLayout);

  const managedHomes = [firstHome, secondHome];
  for (const home of managedHomes) {
    verifyReservation(); verifyFrozen();
    const row = page.locator('.multi-home-row[data-home-id="' + home.id + '"]');
    await row.locator('[data-mc-action="start"]').click();
    await until(async () => (await row.locator('.multi-home-server-state').innerText()) === 'Running', home.alias + ' App Server');
    status = await homeStatus();
    const running = status.servers.find(server => server.id === home.id);
    assert.equal(running?.state, 'running'); assert(Number.isInteger(running.pid) && running.pid > 0);
    assert.equal(running.login?.status || 'idle', 'idle');
    serverPids.push(running.pid); report.serverPids = serverPids.slice(); saveReport();
  }
  check('Both fresh managed Homes start independent official Codex App Servers without sign-in', {
    serverPids: serverPids.slice(), homes: managedHomes.map(home => home.id), importedHomeStarted: false
  });
  await setTheme('light');
  await setWindowSize(1440, 960);
  for (const home of managedHomes) {
    const row = page.locator('.multi-home-row[data-home-id="' + home.id + '"]');
    await row.scrollIntoViewIfNeeded();
    await capture('U06-' + home.alias.slice(1) + '-server-light');
  }

  for (const home of managedHomes) {
    verifyReservation();
    const row = page.locator('.multi-home-row[data-home-id="' + home.id + '"]');
    await row.locator('[data-mc-action="refresh-account"]').click();
    await until(async () => (await page.locator('#multi-codex-home-message').innerText()).includes('Account details refreshed'), home.alias + ' account read');
    status = await homeStatus();
    const server = status.servers.find(item => item.id === home.id);
    assert(server && server.state === 'running' && server.account === null);
    assert.equal(server.login?.status || 'idle', 'idle');
  }
  assert.equal(fs.existsSync(path.join(firstHome.path, 'auth.json')), false);
  assert.equal(fs.existsSync(path.join(secondHome.path, 'auth.json')), false);
  await setTheme('dark');
  await setWindowSize(970, 740);
  for (const home of managedHomes) {
    const row = page.locator('.multi-home-row[data-home-id="' + home.id + '"]');
    await row.scrollIntoViewIfNeeded();
    await capture('U07-' + home.alias.slice(1) + '-empty-account-dark');
  }
  check('Account refresh leaves both empty file-store Homes signed out and makes no login or model request', {
    homes: managedHomes.map(home => home.id), accountState: status.servers.map(server => ({ id: server.id, account: server.account, login: server.login?.status || 'idle' })),
    loginActions: report.multiCodexActions.filter(call => call.action === 'login').length,
    rendererRequests: report.rendererRequests.length
  });
  assert.equal(report.multiCodexActions.some(call => call.action === 'login'), false, 'No login IPC may run in this acceptance.');
  assert.equal(report.rendererRequests.length, 0, 'No renderer HTTP request may leave the isolated app.');

  await bindBot(firstHome, botSpecs[0]);
  await bindBot(secondHome, botSpecs[1]);
  const boundState = await appCall('loadState');
  assert.equal(boundState.bots.find(bot => bot.id === botSpecs[0].id).executorBinding.codexHomeId, firstHome.id);
  assert.equal(boundState.bots.find(bot => bot.id === botSpecs[1].id).executorBinding.codexHomeId, secondHome.id);
  await page.locator('#set-close').click();
  await until(async () => !(await page.locator('#set-mask').isVisible()), 'settings close');

  const projectResult = await page.evaluate(async operationId => window.grokbot.unifiedWorkspaceCommand({
    spaceId: 'personal', scopeRevision: 1, operationId, action: 'createProject',
    name: 'Owned multi-Codex project', description: 'Synthetic acceptance project; no task execution.'
  }), 'multi-codex-native:' + crypto.randomUUID());
  assert.equal(projectResult?.ok, true, 'An owned project fixture must be created through the real Unified Workspace API.');
  const projectId = projectResult.entity?.id;
  assert(projectId);
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const catalog = await page.evaluate(scope => window.grokbot.unifiedWorkspaceThreadExecutors(scope), scope);
  assert.equal(catalog?.ok, true, 'Real thread execution catalog IPC must succeed.');
  const homeChoices = catalog.choices.filter(choice => choice.id.startsWith('codex-home:'));
  assert.deepEqual(homeChoices.map(choice => choice.id).sort(), [firstHome, secondHome, imported].map(home => 'codex-home:' + home.id).sort());
  assert(homeChoices.every(choice => choice.available === true));
  check('Actual main-process thread catalog includes every registered Codex Home choice', {
    choices: homeChoices.map(choice => ({ id: choice.id, label: choice.label, available: choice.available }))
  });

  await page.locator('[data-ouw-view="projects"]').click();
  await until(async () => await page.locator('[data-ouw-project-id="' + projectId + '"]').count() === 1, 'owned project navigation');
  await page.locator('[data-ouw-new-task-thread="true"]').click();
  await page.locator('[data-ouw-thread-create-form="true"]').waitFor({ state: 'visible' });
  const projectPicker = page.locator('[data-ouw-thread-project-choice="true"]');
  await projectPicker.selectOption(projectId);
  const executionPicker = page.locator('[data-ouw-thread-executor-choice="true"]');
  await until(async () => await executionPicker.locator('option[value^="codex-home:"]').count() === 3, 'thread Home picker choices');
  await executionPicker.selectOption('codex-home:' + firstHome.id);
  assert.equal(await executionPicker.inputValue(), 'codex-home:' + firstHome.id);
  await capture('U08-unified-workspace-thread-home-picker-compact');
  check('New thread project and execution pickers select the owned project and its Codex Home', {
    projectId, projectName: await projectPicker.locator('option:checked').innerText(),
    choiceId: await executionPicker.inputValue(), choiceLabel: await executionPicker.locator('option:checked').innerText()
  });

  await page.locator('[data-ouw-thread-create-form="true"] .ouw-close-form').click();
  await openApps();
  const planHome = await previewAndApplyCreate('plan-fixture', 'Synthetic ChatGPT Home');
  const encryption = await app.evaluate(async ({ app, safeStorage }, rawHome) => {
    const nativeRequire = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json');
    const fs = process.getBuiltinModule('node:fs');
    const { homeDescriptor } = nativeRequire('./src/codexhome-bridge');
    const { ChatGPTPlanHost } = nativeRequire('./src/chatgpt-plan-host');
    const managedRoot = app.getPath('userData') + '.codex-homes';
    const home = homeDescriptor(rawHome, managedRoot), destination = app.getPath('userData') + '.chatgpt-plan';
    const directory = destination + '-synthetic-staging';
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Electron safeStorage is unavailable.');
    if (fs.existsSync(directory) || fs.existsSync(destination)) throw new Error('Synthetic authorization requires an untouched owned sidecar.');
    const create = () => new ChatGPTPlanHost({ directory, safeStorage, managedRoot,
      resolveHome: async id => id === home.id ? home : null,
      openExternal: async () => { throw new Error('No real login is authorized by this fixture.'); },
      fetchImpl: async () => { throw new Error('No network is authorized by this fixture.'); } });
    const first = create(); let reopened;
    try {
      await first.load(true);
      first.auth.commit({ ...first.auth.state, selectedAccountId: 'cccccccccccc', accounts: [{ id: 'cccccccccccc',
        clientId: 'oaiapp_synthetic_native_ui', subject: 'synthetic-native-ui-subject', issuer: 'https://auth.openai.com', authEpoch: 1,
        status: 'connected', planEnabled: true, scopes: ['resource.invoke', 'chatgpt.tokens.use.direct'],
        tokens: { accessToken: 'SYNTHETIC-NATIVE-UI-NOT-A-CREDENTIAL', idToken: 'SYNTHETIC-ID', refreshToken: null,
          expiresAt: Date.now() + 3600000, earliestRefreshAt: Date.now() + 3300000 },
        homeBinding: { codexHomeId: home.id, codexHomeIdentity: home.identity },
        email: 'synthetic@example.test', label: 'Synthetic acceptance account', welcomeSeen: false }] });
      const encrypted = fs.readFileSync(first.store.file, 'utf8');
      if (/SYNTHETIC|synthetic@example/.test(encrypted)) throw new Error('Synthetic authorization was stored in plaintext.');
      await first.close();
      reopened = create();
      const status = await reopened.describeHome(home.id);
      if (status.authKind !== 'chatgpt-plan' || status.planAccount?.email !== 'synthetic@example.test') throw new Error('safeStorage roundtrip failed.');
      await reopened.close();
      // Publish the completed closed fixture atomically. The product's polling
      // host must never observe another writer's half-created credential store.
      fs.renameSync(directory, destination);
      return { nativeSafeStorage: true, ciphertextOnly: true, reopenedHost: true,
        accountId: status.planAccount.id, homeId: home.id, verifiedUseAt: status.planAccount.verifiedUseAt,
        scope: 'Synthetic encrypted account reopened by the real host; no OAuth or inference.' };
    } finally { await reopened?.close(); await first.close(); }
  }, planHome);
  assert.equal(encryption.verifiedUseAt, null);
  await page.locator('[data-mc-action="refresh"]').click();
  const planRow = page.locator('.multi-home-row[data-home-id="' + planHome.id + '"]');
  await until(async () => (await planRow.locator('.multi-home-plan-account').count()) === 1, 'native safeStorage account projection');
  status = await homeStatus();
  const associated = status.homes.find(home => home.id === planHome.id);
  assert.equal(associated.authKind, 'chatgpt-plan'); assert.equal(associated.planAccount.verifiedUseAt, null);
  assert.doesNotMatch(JSON.stringify(status), /SYNTHETIC-NATIVE|accessToken|refreshToken|clientId|synthetic-native-ui-subject/);
  assert.equal(await planRow.locator('[data-mc-action="login-browser"]').count(), 0);
  assert.equal(await planRow.locator('.multi-home-plan-welcome').count(), 1);
  await setTheme('light');
  await setWindowSize(1100, 820);
  await planRow.scrollIntoViewIfNeeded();
  await capture('U09-native-safestorage-plan-account-light');
  await setTheme('dark');
  await setWindowSize(970, 740);
  await planRow.scrollIntoViewIfNeeded();
  await capture('U10-native-safestorage-plan-account-dark-compact');
  check('Actual Electron safeStorage and the same Home IPC project a synthetic subscription without native-login fallback', encryption);
  report.planAuthorization = encryption;

  const pageNetwork = await app.evaluate(() => globalThis.__multiCodexBlockedRequests || []);
  assert.deepEqual(await app.evaluate(() => globalThis.__multiCodexPlanRequests || []), []);
  assert.deepEqual(report.rendererRequests, []); assert.deepEqual(pageNetwork, []);
  const calls = await app.evaluate(() => globalThis.__multiCodexHomeActions || []);
  const protocol = await app.evaluate(() => globalThis.__multiCodexProtocol || []);
  assert(calls.filter(call => call.action === 'start').length === 2, 'The probe must observe both real server starts.');
  assert(protocol.filter(call => call.method === 'initialize').length === 2);
  assert(protocol.filter(call => call.method === 'account/read').length === 2);
  assert(protocol.every(call => ['initialize', 'initialized', 'account/read'].includes(call.method)));
  report.isolation.observed = await app.evaluate(() => globalThis.__multiCodexEnvironment);
  assert.equal(report.isolation.observed.managers.length, 1);
  assert.equal(report.isolation.observed.children.length, 2);
  assert(report.isolation.observed.versionProbes.length >= 2, 'Binding must exercise real Codex version probes.');
  assert(report.isolation.observed.versionProbes.every(row => row.path === codexBin && row.version &&
    row.home === userHome && row.userProfile === userHome), 'Version probes must use the fixture Home.');
  assert.equal(report.isolation.observed.forbiddenInspectorCalls, 0);
  assert(report.isolation.observed.managers.every(row => row.userHome === userHome && row.registry === registryPath && row.managedRoot === homeRoot));
  report.appServer.protocol = protocol;
  report.multiCodexActions = calls;
  assert.equal(calls.some(call => ['login', 'planSignIn', 'planModels', 'planUsage', 'planSignOut'].includes(call.action)), false);
  assert.equal(calls.some(call => call.action === 'start' && call.input?.homeId === imported.id), false,
    'The imported Home must not use the system credential store.');
  assert.equal(calls.some(call => call.action === 'refreshAccount' && call.input?.homeId === imported.id), false,
    'Account refresh is limited to the empty managed file-store Homes.');
  assert.equal(calls.some(call => call.action === 'login' || call.action === 'refreshAccount' && !managedHomes.some(home => home.id === call.input?.homeId)), false);
  assert.equal(report.rendererErrors.length, 0, 'No renderer exception is allowed.');
  report.multiCodexActions = calls;
  report.network = { rendererRequests: report.rendererRequests, blockedMainRequests: pageNetwork };
  report.authentication = { loginActions: 0, modelTurns: 0,
    checkedHomes: managedHomes.map(home => home.id), importedHomeAccountRead: false,
    authFiles: [firstHome.path, secondHome.path, importedHome].map(home => ({ path: home, exists: fs.existsSync(path.join(home, 'auth.json')) })) };

  const registryBytes = fs.readFileSync(registryPath);
  const authorizationFile = path.join(profile + '.chatgpt-plan', 'accounts.enc');
  const authorizationDigest = crypto.createHash('sha256').update(fs.readFileSync(authorizationFile)).digest('hex');
  const beforeRestart = await appCall('loadState');
  const nativeAppearanceBeforeRestart = await page.evaluate(() => window.grokbot.getAppearance());
  assert.equal(nativeAppearanceBeforeRestart.theme, 'dark', 'The last native appearance selection must be dark before restart.');
  assert.equal(nativeAppearanceBeforeRestart.effective, 'dark', 'The native effective appearance must be dark before restart.');
  const bindings = beforeRestart.bots.map(bot => ({ id: bot.id, binding: bot.executorBinding }));
  const initialPid = app.process().pid;
  await closeOwnedApp('before-restart');
  check('Normal App exit completes its archive and releases the encrypted authorization writer before restart', {
    pid: initialPid, authorizationWriterReleased: true, ownedServersExited: true,
    businessArchive: report.archive.preservedArchive, credentialsExcluded: true
  });
  const restartAppearance = await launchOwnedApp('restart');
  assert.equal(restartAppearance.nativeAppearance.theme, nativeAppearanceBeforeRestart.theme,
    'A real App restart must preserve the persisted native theme preference.');
  assert.equal(restartAppearance.nativeAppearance.effective, nativeAppearanceBeforeRestart.effective,
    'A real App restart must preserve the native effective theme.');
  check('Actual App restart preserves native appearance before matching renderer media', {
    beforeRestart: nativeAppearanceBeforeRestart,
    afterRestart: restartAppearance.nativeAppearance,
    rendererAppearance: restartAppearance.rendererAppearance,
    rendererMediaSource: restartAppearance.rendererMediaSource
  });
  assert.notEqual(app.process().pid, initialPid, 'Restart must use a new actual Electron process.');
  await openApps();
  const restartedStatus = await homeStatus();
  assert.equal(restartedStatus.registryPath, registryPath);
  assert.equal(restartedStatus.runtime.available, true); assert.equal(restartedStatus.runtime.path, codexBin);
  assert.deepEqual(fs.readFileSync(registryPath), registryBytes, 'Restart must retain the same registry.');
  assert.deepEqual(restartedStatus.homes.map(home => ({ id: home.id, path: home.path })).sort((a, b) => a.id.localeCompare(b.id)),
    status.homes.map(home => ({ id: home.id, path: home.path })).sort((a, b) => a.id.localeCompare(b.id)));
  assert.deepEqual(restartedStatus.servers, [], 'Restart must not automatically start account servers.');
  const restartedPlan = restartedStatus.homes.find(home => home.id === planHome.id);
  assert.equal(restartedPlan.authKind, 'chatgpt-plan');
  assert.equal(restartedPlan.planAccount.id, encryption.accountId);
  assert.equal(restartedPlan.planAccount.email, 'synthetic@example.test');
  assert.equal(restartedPlan.planAccount.verifiedUseAt, null);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(authorizationFile)).digest('hex'), authorizationDigest,
    'Read-only restart must not rewrite encrypted authorization.');
  assert.doesNotMatch(JSON.stringify(restartedStatus), /SYNTHETIC-NATIVE|accessToken|refreshToken|clientId|synthetic-native-ui-subject/);
  const afterRestart = await appCall('loadState');
  assert.deepEqual(afterRestart.bots.map(bot => ({ id: bot.id, binding: bot.executorBinding })), bindings);
  const restartedRow = page.locator('.multi-home-row[data-home-id="' + planHome.id + '"]');
  await until(async () => await restartedRow.locator('.multi-home-plan-account').count() === 1, 'restarted native encrypted account');
  assert.equal(await restartedRow.locator('[data-mc-action="login-browser"]').count(), 0);
  assert.equal(await restartedRow.locator('.multi-home-plan-welcome').count(), 1);
  await setWindowSize(1100, 820);
  await restartedRow.scrollIntoViewIfNeeded();
  await capture('U11-restarted-encrypted-plan-account');
  const restartObserved = await app.evaluate(() => ({
    protocol: globalThis.__multiCodexProtocol || [], planRequests: globalThis.__multiCodexPlanRequests || [],
    network: globalThis.__multiCodexBlockedRequests || [], actions: globalThis.__multiCodexHomeActions || [],
    environment: globalThis.__multiCodexEnvironment
  }));
  assert.deepEqual(restartObserved.protocol, []);
  assert.deepEqual(restartObserved.environment.children, []);
  assert(restartObserved.environment.versionProbes.every(row => row.path === codexBin &&
    row.home === userHome && row.userProfile === userHome));
  assert.equal(restartObserved.environment.forbiddenInspectorCalls, 0);
  assert.equal(restartObserved.environment.managers.length, 1);
  assert.equal(restartObserved.environment.managers[0].userHome, userHome);
  assert.deepEqual(restartObserved.planRequests, []); assert.deepEqual(restartObserved.network, []);
  assert.deepEqual(report.rendererRequests, []); assert.deepEqual(report.rendererErrors, []);
  assert(restartObserved.actions.every(call => call.action === 'status'), 'Restart only reads the existing Home list.');
  report.restart = { initialPid, restartedPid: app.process().pid, sameProfile: true, sameRegistry: true,
    sameHomes: true, sameBotBindings: true, encryptedAuthorizationUnchanged: true,
    sameAccountId: encryption.accountId, nativeFallback: false, observed: restartObserved,
    scope: 'Real Electron process restart and safeStorage decryption of synthetic authorization; no real OAuth, model call or filled-session continuation.' };
  check('The same actual App restarts with the encrypted account, Home and BOT bindings and makes no account or model request', report.restart);
  report.ok = true; report.status = 'accepted'; report.finishedAt = new Date().toISOString(); saveReport();
})().catch(async error => {
  failure = error;
  if (page && !page.isClosed()) {
    try {
      report.failureUi = await page.evaluate(() => ({
        maskClass: document.querySelector('#set-mask')?.className,
        appsHidden: document.querySelector('#set-panel-apps')?.hidden,
        selectedTab: document.querySelector('[data-settings-tab][aria-selected="true"]')?.id,
        botIds: [...document.querySelectorAll('.bot-item[data-id]')].map(item => item.dataset.id),
        status: document.querySelector('#multi-codex-home-status')?.textContent,
        dialogText: [...document.querySelectorAll('[role="dialog"]')].filter(item => item.checkVisibility()).map(item => item.innerText.slice(0,4000))
      }));
      await page.screenshot({ path: path.join(evidence, 'failure-ui.png'), fullPage: true, timeout: 5000 });
    } catch (captureError) { report.failureUiCaptureError = captureError.message; }
  }
  report.failure = { message: error.message, stack: error.stack };
  report.status = 'failed';
  try { saveReport(); } catch (_) {}
}).finally(async () => {
  try {
    if (app) await closeOwnedApp('final');
  } catch (error) {
    report.shutdownFailure = { message: error.message, ...(error.quitProof ? { proof: error.quitProof } : {}) };
    failure ||= error; report.failure ||= { message: error.message, stack: error.stack }; report.status = 'failed';
  }
  try {
    if (!failure && cleanupAllowed && ownedRun && fs.existsSync(ownedRun.owned)) {
      fullHarness.removeOwnedUiHome(ownedRun.owned);
      report.cleanup.ownedProfileRemoved = !fs.existsSync(ownedRun.owned);
    } else if (ownedRun && fs.existsSync(ownedRun.owned)) {
      report.cleanup.retainedForInspection = ownedRun.owned;
    }
  } catch (error) { failure ||= error; report.failure ||= { message: error.message, stack: error.stack }; report.status = 'failed'; }
  try {
    const sourceEnd = fingerprint(root, 'desktop', { rejectSymlinks: true });
    report.source.sourceSha256End = sourceEnd.sourceSha256;
    report.source.stable = sourceEnd.sourceSha256 === sourceStart.sourceSha256;
    assert.equal(report.source.stable, true, 'Source changed during native acceptance.');
  } catch (error) { failure ||= error; report.failure ||= { message: error.message, stack: error.stack }; report.status = 'failed'; }
  report.ok = !failure && report.status === 'accepted'; report.status = report.ok ? 'accepted' : 'failed';
  report.finishedAt = new Date().toISOString();
  try { saveReport(); } catch (error) { failure ||= error; }
  if (failure) { console.error(failure.stack || failure); process.exitCode = 1; }
  else console.log(JSON.stringify({ ok: true, evidence, checks: report.checks.length, screenshots: report.screenshots.length,
    sourceSha256: sourceStart.sourceSha256, archive: report.archive?.status?.status || null }, null, 2));
});
