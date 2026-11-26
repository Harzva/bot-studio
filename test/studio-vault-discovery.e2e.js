'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { _electron, chromium } = require('playwright-core');
const { gracefulClose, until, write } = require('./org-chart-fixtures');
const { fingerprint } = require('../src/build-fingerprint');
const { VaultAgentConnections } = require('../src/vault-agent-connections');

const checkout = path.resolve(__dirname, '..');
const evidence = process.env.OPENBOT_VAULT_DISCOVERY_E2E;
assert(evidence && path.isAbsolute(evidence) && fs.realpathSync(evidence) === evidence);
assert.deepEqual(fs.readdirSync(evidence), [], 'Use a fresh test-owned evidence directory');
const sourceStart = fingerprint(checkout).sourceSha256;
const owned = fs.mkdtempSync(path.join(evidence, 'vault-discovery-'));
const depot = mkdir(owned, 'depot');
const codex = mkdir(owned, 'fixture-engineering-account');
const sourceVault = mkdir(depot, 'source-vault');
const home = mkdir(sourceVault, 'home');
const oldData = mkdir(sourceVault, 'data');
const temp = mkdir(home, 'tmp');
const launchArgs = ['--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver'];
const title = '新用户工程资料库';
const projectNames = ['fixture-alpha-api', 'fixture-beta-api'];
const report = { ok: false, sourceStart, checks: [], pageErrors: [], quits: [] };
const scope = { spaceId: 'personal', scopeRevision: 0 };
let app, browser, activeChild, oldPage, oldRoster;

function mkdir(parent, name) {
  const directory = path.join(parent, name);
  fs.mkdirSync(directory, { mode: 0o700 });
  return directory;
}

function read(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function digest(file) { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function pass(label) { report.checks.push(label); console.log('PASS ' + label); }
function watch(page) { page.on('pageerror', error => report.pageErrors.push(error.message)); return page; }

function seedHistory() {
  const sessions = mkdir(codex, 'sessions');
  const projects = mkdir(owned, 'projects');
  const stateFile = path.join(codex, 'state_5.sqlite');
  const historyFile = path.join(codex, 'thread_history_1.sqlite');
  const stateDb = new DatabaseSync(stateFile);
  const historyDb = new DatabaseSync(historyFile);
  stateDb.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(61,1);
    CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
    CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER,tokens_used INTEGER);`);
  historyDb.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(8,1);
    CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER DEFAULT 0);
    CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);`);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const files = [stateFile, historyFile];
  projectNames.forEach((name, index) => {
    const cwd = mkdir(projects, name);
    write(path.join(cwd, 'package.json'), { name, scripts: { test: 'MUST_NOT_EXECUTE' } });
    fs.writeFileSync(path.join(cwd, 'README.md'), '# Fixture README\nPRIVATE_FIXTURE_README_BODY\n', { mode: 0o600 });
    fs.writeFileSync(path.join(cwd, name + '.ts'), 'export const fixture = true;\n', { mode: 0o600 });
    execFileSync('/usr/bin/git', ['-C', cwd, 'init', '-q'], { env: { PATH: '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1' } });
    const projectId = 'fixture-project-' + index;
    stateDb.prepare('INSERT INTO projects VALUES(?,?,?)').run(projectId, name, index);
    stateDb.prepare('INSERT INTO project_roots VALUES(?,?,?)').run(projectId, 0, cwd);
    for (let n = 0; n <= index; n++) {
      const id = 'fixture-session-' + index + '-' + n;
      const sessionTitle = name + ' chat ' + (n + 1);
      const rollout = path.join(sessions, 'rollout-2026-11-26T00-00-00-' + id + '.jsonl');
      const tokens = { input_tokens: 30, output_tokens: 12, cached_input_tokens: 5, reasoning_output_tokens: 3, total_tokens: 42 };
      const lines = [
        { type: 'session_meta', payload: { id, cwd, model_provider: 'fixture' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'PRIVATE_FIXTURE_SESSION_BODY' } },
        { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: tokens, last_token_usage: tokens } } }
      ];
      fs.writeFileSync(rollout, lines.map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
      stateDb.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, rollout, projectId,
        sessionTitle, sessionTitle, nowSeconds - 60, nowSeconds - index - n, 'fixture-model', 'fixture', cwd, 'cli', 'paginated', 0, 42);
      historyDb.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)').run(id, 'turn_1', id + '-user', 1,
        nowSeconds * 1000, JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: 'PRIVATE_FIXTURE_SESSION_BODY' }] }), 'userMessage', 1);
      historyDb.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)').run(id, fs.statSync(rollout).size, lines.length);
      files.push(rollout);
    }
  });
  stateDb.close();
  historyDb.close();
  return files.map(file => [file, digest(file)]);
}

function nodeInspector(inspector, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(inspector);
    const timer = setTimeout(() => finish(new Error('Owned Electron inspector did not reply')), 7000);
    const finish = (error, value) => {
      clearTimeout(timer);
      ws.close();
      if (error) reject(error);
      else resolve(value);
    };
    ws.addEventListener('error', () => finish(new Error('Could not attach to owned Electron inspector')), { once: true });
    ws.addEventListener('open', () => ws.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true }
    })), { once: true });
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      if (message.error || message.result.exceptionDetails) {
        return finish(new Error(message.result?.result?.description || message.error?.message || 'Owned Electron inspector rejected command'));
      }
      finish(null, message.result.result.value);
    });
  });
}

async function attachChild(index) {
  const readLaunch = () => app.evaluate(() => globalThis.__vaultDiscoveryFixture.launches, null).then(rows => rows[index]);
  activeChild = await until(async () => {
    const child = await readLaunch();
    if (child?.exit) throw new Error('Vault desktop exited before inspection: ' + JSON.stringify(child.exit) + '\n' + child.stderr);
    return child?.inspector && child;
  }, 'test-owned child inspector', 25000);
  activeChild.readLaunch = readLaunch;
  const { data, inspector } = activeChild;
  await nodeInspector(inspector, `(() => {
    const { app, BrowserWindow, dialog, shell } = process.mainModule.require('electron');
    const fixture = globalThis.__fixtureInputs = { allowed: false, requests: [], urls: [] };
    dialog.showOpenDialog = async (_window, options) => {
      fixture.requests.push({ picker: options.properties });
      return { canceled: false, filePaths: [${JSON.stringify(codex)}] };
    };
    dialog.showMessageBox = async (_window, options) => {
      fixture.requests.push({ confirmation: options.detail, defaultId: options.defaultId });
      return { response: fixture.allowed ? 0 : 1 };
    };
    shell.openExternal = async url => fixture.urls.push(String(url));
    app.setActivationPolicy?.('prohibited');
    const window = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/renderer/index.html'));
    if (window) window.setSize(1180, 820);
    return true;
  })()`);
  const portFile = path.join(data, 'DevToolsActivePort');
  const port = await until(() => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]),
    'owned Vault Chromium debugging port', 20000);
  const desktop = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 15000 });
  activeChild.desktop = desktop;
  const window = await until(() => desktop.contexts().flatMap(context => context.pages()).find(page => page.url().endsWith('/renderer/index.html')),
    'Vault renderer loaded', 25000).catch(async error => {
      throw new Error(error.message + '\n' + (await readLaunch()).stderr);
    });
  assert.equal(await nodeInspector(inspector, "process.mainModule.require('electron').app.getPath('userData')"), data);
  await window.emulateMedia({ reducedMotion: 'reduce' });
  window.setDefaultTimeout(15000);
  return watch(window);
}

async function closeChild() {
  if (!activeChild) return;
  const child = activeChild;
  activeChild = null;
  const latest = await child.readLaunch();
  if (!latest.exit) {
    await nodeInspector(child.inspector, `setTimeout(() => {
      process.getBuiltinModule('node:inspector').close();
      process.mainModule.require('electron').app.quit();
    }, 500).unref(); true`);
  }
  const exit = latest.exit || await until(async () => (await child.readLaunch()).exit, 'normal Vault desktop quit', 45000);
  await child.desktop?.close();
  assert.deepEqual(exit, { code: 0, signal: null });
  // Chromium can leave this test-only debug rendezvous file after normal exit.
  fs.rmSync(path.join(child.data, 'DevToolsActivePort'), { force: true });
  report.quits.push({ pid: child.pid, ...exit });
}

async function loadRoster(window) { return window.evaluate(() => window.grokbot.loadState()); }
async function loadWorkspace(window) { return window.evaluate(input => window.grokbot.unifiedWorkspaceState(input), scope); }

async function verifyImported(window, previousBotId) {
  const roster = await loadRoster(window);
  assert.equal(roster.bots.length, 1);
  assert.equal(roster.primaryBotId, roster.bots[0].id);
  if (previousBotId) assert.equal(roster.primaryBotId, previousBotId);
  assert.match(roster.bots[0].creationRequest?.id || '', /^starter_bot_/);
  assert.deepEqual(roster.bots[0].skills, []);
  const state = await loadWorkspace(window);
  assert.equal(state.ok, true, JSON.stringify({ code: state.code, message: state.message }));
  assert.deepEqual(state.projects.map(project => project.name).sort(), projectNames);
  const botRef = state.bots.find(bot => bot.botId === roster.primaryBotId)?.id;
  assert.match(botRef || '', /^botref_/);
  for (const project of state.projects) {
    const detail = await window.evaluate(input => window.grokbot.unifiedWorkspaceDetail(input),
      { ...scope, ref: { type: 'Project', id: project.id } });
    assert.equal(detail.ok, true, JSON.stringify({ code: detail.code, message: detail.message }));
    const relations = detail.relations.filter(relation => !relation.endedAt && relation.objectRef.id === project.id &&
      ['bot_owns_project', 'bot_participates_project'].includes(relation.predicate));
    assert.deepEqual([...new Set(relations.map(relation => relation.subjectRef.id))], [botRef]);
    assert.equal(detail.roots.length, 1);
  }
  return roster.primaryBotId;
}

async function verifyRightPane(window) {
  const pane = window.locator('#bot-right-pane');
  const opener = window.locator('#btn-bot-files:visible, #btn-workspace-associations:visible');
  await pane.locator('visible=true').or(opener).first().waitFor();
  if (!await pane.isVisible()) {
    await opener.first().click();
  }
  if (await pane.getAttribute('data-active-tab') !== 'files') await pane.locator('#bot-pane-tab-files').click();
  const groups = pane.locator('[data-ouw-project-folder-group]');
  await groups.first().waitFor();
  assert.equal(await groups.count(), 2);
  for (const name of projectNames) {
    const group = groups.filter({ has: window.getByText(name, { exact: true }) });
    assert.equal(await group.count(), 1);
    const rootFolder = group.locator('details.ouw-project-folder-root');
    if (!await rootFolder.evaluate(node => node.open)) await rootFolder.locator(':scope > summary').click();
    const files = rootFolder.locator('button[data-ouw-tree-item-kind="file"]');
    await rootFolder.getByRole('button', { name: name + '.ts', exact: true }).waitFor().catch(async error => {
      throw new Error(error.message + '\n' + await pane.innerText());
    });
    const otherFile = projectNames.find(project => project !== name) + '.ts';
    assert.equal(await files.getByText(otherFile, { exact: true }).count(), 0);
  }
}

async function verifyCleanBoot() {
  const firstRun = mkdir(owned, 'first-run');
  const cleanData = mkdir(firstRun, 'data');
  const cleanHome = mkdir(firstRun, 'home');
  const cleanTemp = mkdir(cleanHome, 'tmp');
  assert.deepEqual(fs.readdirSync(cleanData), []);
  const env = {
    PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', HOME: cleanHome, CFFIXED_USER_HOME: cleanHome, TMPDIR: cleanTemp,
    OPENBOT_USERDATA: cleanData, OPENBOT_NO_FOREGROUND: '1', OPENBOT_ACCOUNT_URL: '',
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]'
  };
  for (const stage of ['initial', 'restart']) {
    app = await _electron.launch({ executablePath: require('electron'), args: [checkout, ...launchArgs], cwd: checkout, env, timeout: 45000 });
    await app.evaluate(({ app: host }) => { host.setActivationPolicy?.('prohibited'); });
    const window = watch(await until(() => app.windows().find(page => page.url().endsWith('/renderer/index.html')), 'clean ' + stage + ' renderer'));
    await window.evaluate(directory => window.grokbot.info().then(value => {
      if (value.userData !== directory) throw new Error('Clean boot mounted the wrong profile');
    }), cleanData);
    await window.locator('#empty-discover-projects').click();
    await window.locator('[data-owld-action="choose-roots"]:visible').first().waitFor();
    const roster = await loadRoster(window);
    assert.deepEqual(roster.bots, []);
    assert.equal(roster.studioVaultInitialization, 'empty');
    assert.equal((await window.evaluate(() => window.grokbot.getConfig())).hasKey, false);
    const workspace = await loadWorkspace(window);
    assert.equal(workspace.ok, true, JSON.stringify({ code: workspace.code, message: workspace.message }));
    assert.deepEqual(workspace.bots, []);
    assert.equal(read(path.join(cleanData, 'config.json')).studioVaultInitialization, 'empty');
    await window.screenshot({ path: path.join(evidence, '00-first-run-' + stage + '.png'), animations: 'disabled' });
    report.quits.push(await gracefulClose(app, evidence));
    app = null;
  }
  pass('Clean native install with no saved profile or credentials reaches Discovery with zero Bots on first start and restart');
}

async function run() {
  await verifyCleanBoot();
  const sourceDigests = seedHistory();
  write(path.join(sourceVault, 'vault.json'), { schema: 'botstudio.vault/1', vaultId: 'source-vault', name: '源资料库' });
  write(path.join(oldData, 'bots.json'), { version: 3, bots: [{ id: 'fixture_old_bot', name: '原库工程 BOT', model: 'fixture',
    harness: 'dsh', persona: 'Source profile only', skills: [], files: [], messages: [], channels: {}, createdAt: 1 }],
  primaryBotId: 'fixture_old_bot', activeId: 'fixture_old_bot', shared: { files: [], skills: [] } });
  write(path.join(oldData, 'config.json'), { apiKey: 'PRIVATE_FIXTURE_SOURCE_KEY', profiles: [] });
  write(path.join(oldData, 'ui-appearance.json'), { schema: 1, language: 'zh-CN', theme: 'light' });
  const bootstrap = path.join(owned, 'isolate-vault-depot.cjs');
  fs.writeFileSync(bootstrap, `'use strict';
const path = require('node:path');
const depot = ${JSON.stringify(depot)};
if (path.dirname(path.dirname(process.env.OPENBOT_USERDATA || '')) === depot) {
  const history = require(${JSON.stringify(path.join(checkout, 'src/vault-history-library'))});
  const original = history.canonicalDesktopVaultPaths;
  history.canonicalDesktopVaultPaths = () => ({ ...original(), depot });
}
`, { mode: 0o600 });
  const env = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', HOME: home, CFFIXED_USER_HOME: home, TMPDIR: temp,
    OPENBOT_USERDATA: oldData, OPENBOT_NO_FOREGROUND: '1', OPENBOT_DISABLE_BG_DISCOVERY: '1', OPENBOT_ACCOUNT_URL: '',
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]',
    NODE_OPTIONS: JSON.stringify('--require=' + bootstrap) };
  app = await _electron.launch({ executablePath: require('electron'), args: [checkout, ...launchArgs], cwd: checkout, env, timeout: 45000 });
  await app.evaluate(({ app: host }, inputs) => {
    host.setActivationPolicy?.('prohibited');
    const fixture = globalThis.__vaultDiscoveryFixture = { launches: [] };
    const childProcess = process.getBuiltinModule('node:child_process');
    const path = process.getBuiltinModule('node:path');
    const spawn = childProcess.ChildProcess.prototype.spawn;
    childProcess.ChildProcess.prototype.spawn = function (options) {
      const data = options.envPairs?.find(value => value.startsWith('OPENBOT_USERDATA='))?.slice('OPENBOT_USERDATA='.length);
      if (!data || path.dirname(path.dirname(data)) !== inputs.depot || data === inputs.oldData || options.file !== process.execPath) {
        return spawn.call(this, options);
      }
      options.envPairs.push('NODE_OPTIONS=' + inputs.bootstrap, 'OPENBOT_NO_FOREGROUND=1', 'OPENBOT_DISABLE_BG_DISCOVERY=1');
      options.args.push('--remote-debugging-port=0', '--inspect=0', ...inputs.launchArgs);
      options.stdio = ['ignore', 'ignore', 'pipe'];
      const result = spawn.call(this, options);
      const launch = { data, pid: this.pid, stderr: '' };
      fixture.launches.push(launch);
      this.once('exit', (code, signal) => { launch.exit = { code, signal }; });
      this.stderr?.on('data', chunk => {
        launch.stderr = (launch.stderr + String(chunk)).slice(-4000);
        launch.inspector ||= launch.stderr.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:[0-9]+\/[a-f0-9-]+)/)?.[1];
      });
      return result;
    };
  }, { depot, oldData, bootstrap: env.NODE_OPTIONS, launchArgs });
  oldPage = watch(await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'source Vault renderer'));
  oldPage.setDefaultTimeout(15000);
  oldRoster = (await loadRoster(oldPage)).bots.map(bot => bot.id);
  const sourceSwitcher = oldPage.locator('#app-rail #btn-studio-vault');
  await until(async () => (await sourceSwitcher.getAttribute('aria-label'))?.endsWith(' · 源资料库'), 'current Vault named on the rail');
  assert.equal(await oldPage.locator('#sidebar [aria-controls="studio-vault-dialog"]').count(), 0);
  await sourceSwitcher.focus();
  await oldPage.keyboard.press('Alt+Shift+KeyV');
  const vaultSearch = oldPage.locator('#studio-vault-search');
  await vaultSearch.waitFor();
  assert.equal(await vaultSearch.evaluate(field => field === document.activeElement), true);
  await oldPage.locator('[data-studio-vault-id="source-vault"][aria-current="true"]').waitFor();
  await vaultSearch.fill('no-matching-fixture-vault');
  await oldPage.locator('#studio-vault-list-status').filter({ hasText: '没有匹配的资料库' }).waitFor();
  await oldPage.keyboard.press('Escape');
  await oldPage.locator('#studio-vault-dialog').waitFor({ state: 'hidden' });
  assert.equal(await sourceSwitcher.evaluate(button => button === document.activeElement), true);
  pass('The current Vault is visible, the quick-switch shortcut focuses search, and Escape returns focus');

  await sourceSwitcher.click();
  await oldPage.locator('#studio-vault-create').click();
  const nameInput = oldPage.locator('#studio-vault-empty-name');
  assert.equal(await nameInput.evaluate(field => field === document.activeElement), true);
  await nameInput.fill(title);
  await oldPage.screenshot({ path: path.join(evidence, '01-create-empty-vault.png'), animations: 'disabled' });
  await oldPage.locator('#studio-vault-empty-submit').click();

  const fresh = await attachChild(0);
  const { data, inspector } = activeChild;
  const vaultId = path.basename(path.dirname(data));
  assert.deepEqual((await loadRoster(fresh)).bots, []);
  assert.deepEqual(read(path.join(data, 'config.json')), { profiles: [], studioVaultInitialization: 'empty' });
  assert.equal(new VaultAgentConnections({ userData: data, depot }).snapshot().connections.length, 0);
  pass('Vault picker creates and opens a separate workspace with no Bot, imported credentials, or agent grant');

  await fresh.locator('#empty-discover-projects').click();
  const connect = fresh.locator('[data-owld-action="connect-agent"]');
  await connect.click();
  await until(async () => await nodeInspector(inspector, 'globalThis.__fixtureInputs.requests.length') >= 2, 'native consent prompt');
  assert.equal(fs.existsSync(path.join(data, 'agent-connections.json')), false);
  await fresh.screenshot({ path: path.join(evidence, '02-vault-connect.png'), animations: 'disabled' });
  await nodeInspector(inspector, 'globalThis.__fixtureInputs.allowed = true');
  await connect.click();
  const reviewButton = fresh.locator('[data-owld-action="onboarding-open-report"]');
  await reviewButton.waitFor({ state: 'visible', timeout: 30000 });
  const snapshot = new VaultAgentConnections({ userData: data, depot }).snapshot();
  assert.equal(snapshot.connections[0]?.path, codex);
  assert.equal(snapshot.connections[0]?.available, true);
  const stateFile = path.join(data, 'local-discovery', 'discovery.json');
  const discovered = read(stateFile);
  assert.equal(discovered.overviewReport?.status, 'saved');
  assert.equal(discovered.inventory.projects.length, 2);
  const reportPath = path.join(data, 'local-discovery', 'reports', 'discovery-overview-' + discovered.inventory.id + '.html');
  const staticHtml = fs.readFileSync(reportPath, 'utf8');
  assert.equal(fs.lstatSync(reportPath).mode & 0o777, 0o600);
  assert.match(staticHtml, /fixture-alpha-api/);
  assert.match(staticHtml, /fixture-beta-api/);
  assert.doesNotMatch(staticHtml, /PRIVATE_FIXTURE_|127\.0\.0\.1:[0-9]+/);
  pass('Native source consent starts discovery and saves a private report before opening the browser');

  await reviewButton.click();
  const url = await until(async () => (await nodeInspector(inspector, 'globalThis.__fixtureInputs.urls'))[0], 'browser launch URL');
  assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+\/overview\?token=/);
  browser = await chromium.launch({ headless: true });
  const reportView = watch(await browser.newPage({ viewport: { width: 1360, height: 960 } }));
  const origin = new URL(url).origin;
  await reportView.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const response = await reportView.goto(url);
  assert.equal(response.status(), 200);
  assert.equal(response.headers()['referrer-policy'], 'no-referrer');
  assert.match(await reportView.title(), /工程|discovery/i);
  assert.match(await reportView.locator('#discovery-note').innerText(), new RegExp(title));
  const submit = reportView.locator('#btn-confirm-import');
  assert(await submit.isDisabled());
  await reportView.screenshot({ path: path.join(evidence, '03-report-before-confirmation.png'), animations: 'disabled' });
  for (const [index, name] of projectNames.entries()) {
    const card = reportView.locator('.project-card[data-project-id]').filter({ hasText: name });
    assert.equal(await card.count(), 1);
    await card.locator('details.card-detail summary').click();
    const details = card.locator('details.card-detail');
    assert.match(await details.innerText(), /Git · 已发现/);
    assert.match(await details.innerText(), /规范性 · 85 \/ 100/);
    assert.match(await details.innerText(), /Codex · fixture-engineering-account/);
    assert.equal(await details.locator('.sessions-mini').getByText('Token · 42', { exact: true }).count(), index + 1);
    assert.equal(await details.locator('.sessions-mini').getByText('用户输入 · 1 次', { exact: true }).count(), index + 1);
    assert.equal(await details.getByText('角色提示词', { exact: true }).count(), 2);
    assert.equal(await card.locator('select[aria-label$=" 选择目标 Bot"]').inputValue(), ':starter:engineering');
    await card.locator('input[aria-label^="选择导入 "]').check();
  }
  await reportView.locator('#project-graph > summary').click();
  await reportView.locator('#graph-layout .graph-lane').last().waitFor();
  assert.match(await reportView.locator('#graph-layout').innerText(), /Codex/);
  await reportView.emulateMedia({ colorScheme: 'dark' });
  await reportView.setViewportSize({ width: 760, height: 980 });
  await reportView.locator('#project-graph').scrollIntoViewIfNeeded();
  await reportView.screenshot({ path: path.join(evidence, '04-relationship-graph-narrow-dark.png'), animations: 'disabled' });
  pass('Report shows real fixture session counts, per-session tokens and turns, Codex account, Git score, BOT profiles and relationship graph');
  await reportView.setViewportSize({ width: 1360, height: 960 });
  await reportView.emulateMedia({ colorScheme: 'light' });
  assert.match(await reportView.locator('#import-plan').innerText(), /2 个工程.*1 个 BOT/);
  assert.equal((await loadRoster(fresh)).bots.length, 0);
  await submit.click();
  const receipt = reportView.locator('#status-banner.is-success');
  await receipt.waitFor({ state: 'visible', timeout: 30000 });
  assert.match(await receipt.innerText(), /已确认导入 2 个工程.*实际新建 1 个 BOT/);
  assert.equal(await receipt.locator('.receipt-item').count(), 2);
  await reportView.screenshot({ path: path.join(evidence, '05-shared-bot-import-receipt.png'), animations: 'disabled' });
  const botId = await verifyImported(fresh);
  pass('Browser confirmation creates one shared engineering Bot and attaches both projects in the live Vault');

  await fresh.locator('[data-owld-action="close"]').click();
  await verifyRightPane(fresh);
  await fresh.screenshot({ path: path.join(evidence, '06-studio-project-files.png'), animations: 'disabled' });
  pass('Studio right sidebar shows each bound project with its own real directory tree and files');

  await browser.close();
  browser = null;
  await closeChild();
  const toolRunId = 'fixture-local-agent-401';
  const messageId = 'msg_tool_' + toolRunId;
  const toolError = 'AGENT_AUTH_REQUIRED';
  const savedRosterFile = path.join(data, 'bots.json');
  const savedRoster = read(savedRosterFile);
  savedRoster.bots.find(bot => bot.id === botId).messages.push({
    id: messageId, runId: toolRunId, role: 'bot', kind: 'tool-run', ts: Date.now(),
    text: '本机智能体鉴权失败，请查看任务恢复信息。',
    toolRemediations: [{ agentId: 'codex', category: 'auth_401', code: toolError }]
  });
  write(savedRosterFile, savedRoster);
  const toolHistoryFile = path.join(data, 'tool-history.json');
  const toolHistory = fs.existsSync(toolHistoryFile) ? read(toolHistoryFile) : { version: 1, runs: [], events: [] };
  toolHistory.runs.push({ id: toolRunId, botId, status: 'stopped', startedAt: Date.now(), endedAt: Date.now() });
  toolHistory.events.push({ id: toolRunId + '-result', runId: toolRunId, botId, type: 'result',
    name: 'local_agent_run', code: toolError, ok: false, at: Date.now() });
  write(toolHistoryFile, toolHistory);
  await oldPage.keyboard.press('Alt+Shift+KeyV');
  await vaultSearch.waitFor();
  await vaultSearch.fill('工程资料库');
  const targetVault = oldPage.locator('button[data-studio-vault-id="' + vaultId + '"]');
  await targetVault.waitFor();
  assert.equal(await oldPage.locator('#studio-vault-list .studio-vault-row:visible').count(), 1);
  await vaultSearch.press('ArrowDown');
  assert.equal(await targetVault.evaluate(button => button === document.activeElement), true);
  await targetVault.press('ArrowUp');
  assert.equal(await vaultSearch.evaluate(field => field === document.activeElement), true);
  await vaultSearch.press('Enter');
  const restarted = await attachChild(1);
  const targetSwitcher = restarted.locator('#app-rail #btn-studio-vault');
  await until(async () => (await targetSwitcher.getAttribute('aria-label'))?.endsWith(' · ' + title), 'target Vault identity shown');
  assert.match(await sourceSwitcher.getAttribute('aria-label'), / · 源资料库$/);
  await restarted.locator('#btn-studio-vault').click();
  await restarted.locator('[data-studio-vault-id="' + vaultId + '"][aria-current="true"]').waitFor();
  await restarted.screenshot({ path: path.join(evidence, '08-vault-switcher-light.png'), animations: 'disabled' });
  await restarted.keyboard.press('Escape');
  pass('Keyboard search opens the exact isolated Vault and keeps the source Vault’s visible identity');
  assert.equal(await verifyImported(restarted, botId), botId);
  await restarted.evaluate(() => window.grokbot.setAppearance('dark'));
  await restarted.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await restarted.setViewportSize({ width: 980, height: 760 });
  await verifyRightPane(restarted);
  await restarted.screenshot({ path: path.join(evidence, '07-studio-project-files-restarted-dark.png'), animations: 'disabled' });
  await restarted.locator('#btn-studio-vault').click();
  await restarted.locator('[data-studio-vault-id="' + vaultId + '"][aria-current="true"]').waitFor();
  await restarted.screenshot({ path: path.join(evidence, '09-vault-switcher-narrow-dark.png'), animations: 'disabled' });
  await restarted.keyboard.press('Escape');
  const recovery = restarted.locator('#messages [data-ob-task-recovery]:visible');
  await recovery.waitFor({ state: 'visible' });
  assert.equal(await recovery.count(), 1);
  const result = await restarted.evaluate(request => window.grokbot.projectTaskRecovery(request), {
    ...scope, botId, ref: { type: 'ToolRun', id: messageId }
  });
  assert.equal(result.ok, true);
  assert.equal(result.recovery?.messageId, messageId);
  assert.equal(result.recovery?.runId, toolRunId);
  assert.equal(result.recovery?.status, 'needs-review');
  assert.equal(await recovery.locator('[data-recovery-action="retry"]').count(), 0);
  assert.match(await recovery.innerText(), /待核查/);
  await recovery.getByRole('button', { name: '检查登录或切换账号' }).waitFor();
  await recovery.locator('[data-recovery-action="inspect-run"]').click();
  await recovery.getByText(toolRunId, { exact: true }).waitFor({ state: 'visible' });
  await recovery.scrollIntoViewIfNeeded();
  await restarted.screenshot({ path: path.join(evidence, '10-native-agent-recovery-card.png'), animations: 'disabled' });
  pass('Native chat reads the persisted Agent failure through IPC and offers inspection without replaying an uncertain run');
  assert.equal(new VaultAgentConnections({ userData: data, depot }).snapshot().connections.length, 1);
  assert.equal(read(stateFile).overviewReport?.status, 'saved');
  assert.deepEqual((await loadRoster(oldPage)).bots.map(bot => bot.id), oldRoster);
  for (const [file, sha] of sourceDigests) assert.equal(digest(file), sha);
  pass('Normal restart preserves the report, grant, shared Bot and project relationships without changing the source history');
  assert.deepEqual(report.pageErrors, []);
}

(async () => {
  let failure;
  try { await run(); } catch (error) { failure = error; }
  try { await browser?.close(); } catch (error) { failure ||= error; }
  try { await closeChild(); } catch (error) { failure ||= error; }
  try { if (app) report.quits.push(await gracefulClose(app, evidence)); } catch (error) { failure ||= error; }
  report.sourceEnd = fingerprint(checkout).sourceSha256;
  if (report.sourceEnd !== sourceStart) failure ||= new Error('Product source changed during test');
  report.ok = !failure;
  if (failure) {
    report.error = failure.stack || String(failure);
    console.error(report.error);
    process.exitCode = 1;
  }
  write(path.join(evidence, 'acceptance.json'), report);
})();
