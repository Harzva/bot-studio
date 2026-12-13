#!/usr/bin/env node
'use strict';
// Electron UI driver for pinned Bot shortcuts. Local fixtures only: no provider,
// no credential, no real browser open, no non-loopback network.
// Dev:     node test/bot-shortcuts.e2e.cjs [--output <absolute-owned-empty-dir>]
// Managed: node test/bot-shortcuts.e2e.cjs --app <build-runs OpenBot.app> --expected-asar <sha256> [--expected-source <sha256>] [--output <dir>]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron: electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const argv = process.argv.slice(2), options = {};
for (let i = 0; i < argv.length; i++) {
  const key = argv[i];
  assert(['--app', '--expected-asar', '--expected-source', '--output'].includes(key) && !Object.hasOwn(options, key), 'Unknown or duplicate option: ' + key);
  assert(argv[i + 1] && !argv[i + 1].startsWith('--'), 'Missing value for ' + key);
  options[key] = argv[++i];
}
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const candidate = options['--app'] ? fs.realpathSync(options['--app']) : null;
let asar = null, executable;
if (candidate) {
  assert.match(candidate, /^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[\w-]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/);
  assert.match(options['--expected-asar'] || '', /^[a-f0-9]{64}$/, '--expected-asar is required with --app');
  if (options['--expected-source']) assert.match(options['--expected-source'], /^[a-f0-9]{64}$/);
  asar = path.join(candidate, 'Contents/Resources/app.asar');
  executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  assert.equal(sha(fs.readFileSync(asar)), options['--expected-asar'], 'ASAR digest mismatch');
  if (options['--expected-source']) assert.equal(require('../src/build-fingerprint').fingerprint().sourceSha256, options['--expected-source'], 'Source tree digest mismatch');
} else {
  assert(!options['--expected-asar'] && !options['--expected-source'], 'Digests require --app');
  executable = require('electron');
}

// Owned output: explicit absolute --output (empty), or a fresh directory below TMPDIR. Never inside the real home.
let out;
if (options['--output']) {
  assert(path.isAbsolute(options['--output']), '--output must be absolute');
  fs.mkdirSync(options['--output'], { recursive: true, mode: 0o700 });
  out = fs.realpathSync(options['--output']);
  assert.equal(fs.readdirSync(out).length, 0, '--output must be an empty owned directory');
} else {
  const tmp = process.env.TMPDIR;
  assert(tmp && path.isAbsolute(tmp), 'TMPDIR or --output is required');
  out = fs.mkdtempSync(path.join(fs.realpathSync(tmp), 'fixed-executor-ui-'));
}
assert(!out.startsWith(fs.realpathSync(os.homedir()) + path.sep), 'Output must not be inside the real home directory');
fs.chmodSync(out, 0o700);
const data = path.join(out, 'data'), home = path.join(out, 'home'), scratch = path.join(out, 'tmp');
const fixtures = path.join(out, 'fixtures'), shots = path.join(out, 'screenshots');
for (const dir of [data, home, scratch, fixtures, shots]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const checks = [], errors = [], launches = [], teardowns = [];
const report = { schema: 'openbot.fixed-executor-ui-driver/1', ok: false,
  mode: candidate ? 'packaged-local-fixture' : 'development-local-fixture', candidate,
  expectedAsar: options['--expected-asar'] || null, expectedSource: options['--expected-source'] || null,
  source: root, out, data, home, scratch, checks, errors, launches, teardowns, effects: null, screenshots: [], failure: null,
  limitations: ['Fixture OS adapters: dialog.showOpenDialog, shell.openPath and shell.openExternal are replaced inside the owned main process; no real browser or file manager is opened.',
    'No provider, credential or non-loopback network is used.',
    'Screenshots are recorded by SHA-256 only; visual judgment is left to the parent reviewer.'] };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const WAIT = 45000;
let app = null, page = null, winHandle = null;

function save() {
  report.screenshots = fs.readdirSync(shots).filter(name => name.endsWith('.png')).sort()
    .map(name => ({ file: path.join(shots, name), sha256: sha(fs.readFileSync(path.join(shots, name))) }));
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}
function check(name, value) {
  assert.ok(value, name);
  checks.push(name); save(); console.log('PASS ' + name);
}

const BOT_A = { id: 'fixed_a', name: 'Fixed A', text: 'PRIVATE-INSTRUCTION-A-7f3c' }, BOT_B = { id: 'fixed_b', name: 'Fixed B', text: 'PRIVATE-INSTRUCTION-B-9d1e' };
const BOT_C = { id: 'fixed_c', name: 'Fixed C', text: 'PRIVATE-INSTRUCTION-C-4a20' };
const MODELS = ['synthetic-model-one', 'synthetic-model-two'];
const DSH_KEY = 'synthetic-key-not-real';
const http = require('node:http');
const counts = { get: 0, other: [], models: 0 };
let server = null, endpoint = '';
async function startFixtureServer() {
  server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      counts.get++; counts.models++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: MODELS.map(id => ({ id, object: 'model' })) }));
      return;
    }
    counts.other.push(req.method + ' ' + req.url); res.writeHead(405); res.end('{}');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
}
const digestTree = dir => {
  const h = crypto.createHash('sha256');
  const walk = d => { for (const name of fs.readdirSync(d).sort()) { const f = path.join(d, name); const st = fs.statSync(f);
    h.update(path.relative(dir, f) + ':' + st.size + '\n'); if (st.isDirectory()) walk(f); else h.update(fs.readFileSync(f)); } };
  if (fs.existsSync(dir)) walk(dir);
  return h.digest('hex');
};
let homeDescriptor = null;
// Native Codex Home: metadata only (no auth, no CLI launch, no native turn). Shared by Bot A and Bot B.
async function seedNativeHome() {
  const { CodexHomeBridge } = require('../src/codexhome-bridge');
  const profile = data, homeRoot = path.join(out, 'codex-homes'), registry = path.join(home, '.codexhome', 'registry.json');
  const homeManager = fs.realpathSync(path.join(root, 'vendor/codexhome-manager/bin/darwin-arm64/codexhome'));
  fs.accessSync(homeManager, fs.constants.X_OK);
  const env = { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: scratch, LANG: 'zh_CN.UTF-8',
    CODEXHOME_REGISTRY: registry, CODEXHOME_PATHS: homeRoot };
  const bridge = new CodexHomeBridge({ home: profile, userHome: home, registryPath: registry, managedRoot: homeRoot, bin: homeManager, env });
  try {
    const plan = await bridge.plan({ kind: 'create', alias: 'fixedshared', label: 'Fixed UI shared Home' });
    assert(!fs.existsSync(plan.path));
    const result = await bridge.apply(plan.id);
    homeDescriptor = await bridge.resolveHome(result.homeId);
    assert(!fs.existsSync(path.join(homeDescriptor.path, 'auth.json')));
  } finally { await bridge.close(); }
}
function seed() {
  const bot = (meta, index, binding) => ({ id: meta.id, name: meta.name, avatar: 'pal-peek', color: '#5b8cff', model: '', temperature: 0.7,
    toolsEnabled: false, containerEnabled: false, executionLocation: 'local', messages: [], files: [], persona: '',
    skills: meta.text ? [{ id: meta.id + '-instruction', name: meta.text, enabled: true }] : [], channels: {}, memory: { profile: '', journal: [] },
    harness: binding.executorId === 'dsh' ? 'dsh' : '',
    agent: binding.executorId === 'agent:codex' ? {id:'codex',name:'Codex',transport:'appserver',model:'',codexHomeId:homeDescriptor.id,acpSupported:true} : null, providerId: binding.executorId === 'dsh' ? 'fixture-dsh' : '', createdAt: 1700000000000 + index,
    executorBinding: binding, executorState: { status: 'idle' }, pinnedShortcuts: [], pinnedShortcutsRevision: 0 });
  const nativeBinding = { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: '', codexHomeId: homeDescriptor.id,
    codexHomeIdentity: homeDescriptor.identity, revision: 0, generation: 0 };
  const dshBinding = { schema: 1, executorId: 'dsh', transport: null, model: MODELS[0], revision: 0, generation: 0 };
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ activeProfileId: 'fixture-dsh',
    profiles: [{ id: 'fixture-dsh', name: 'Fixture DSH loopback', baseUrl: endpoint, apiKey: DSH_KEY, model: MODELS[0] }] }, null, 2));
  fs.writeFileSync(path.join(data, 'bots.json'), JSON.stringify({ version: 6,
    bots: [bot(BOT_A, 0, nativeBinding), bot(BOT_B, 1, nativeBinding), bot(BOT_C, 2, dshBinding)],
    activeId: BOT_A.id, primaryBotId: BOT_A.id, botMode: 'all', sidebarNavigationMode: 'views', configOpen: false, view: 'chat',
    companionMode: 'natural', shared: { files: [], skills: [] } }, null, 2));
  fs.writeFileSync(path.join(data, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }), { mode: 0o600 });
}
async function launch() {
  const env = { HOME: home, USERPROFILE: home, TMPDIR: scratch, OPENBOT_USERDATA: data, OPENBOT_ACCOUNT_URL: '',
    PATH: [path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8', CODEXHOME_REGISTRY:path.join(home,'.codexhome','registry.json'), CODEXHOME_PATHS:path.join(out,'codex-homes'),
    OPENBOT_CODEX_APP_SERVER_BIN:path.join(root,'test/fixtures/core-codex-app-server.cjs'), OPENBOT_CODEX_BIN:path.join(root,'test/fixtures/core-codex-app-server.cjs'),
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]',OPENBOT_CODEX_HISTORY_SOURCES:'[]',OPENBOT_AGENT_HISTORY_SOURCES:'[]' };
  if (candidate) assert.equal(sha(fs.readFileSync(asar)), options['--expected-asar']);
  try {
  app = await electron.launch({ executablePath: executable, args: candidate ? ['--use-mock-keychain'] : [root, '--use-mock-keychain'],
    cwd: root, env, timeout: WAIT });
  } catch (error) { throw new Error('App launch blocked or failed: ' + error.message.split('\n')[0]); }
  app.process().stdout?.on('data', () => {}); app.process().stderr?.on('data', () => {});
  const renderer = path.join(asar || root, 'renderer/index.html');
  for (let index = 0; index < 240 && !page; index += 1) {
    page = app.windows().find(candidatePage => {
      try { const url = new URL(candidatePage.url()); return url.protocol === 'file:' && decodeURIComponent(url.pathname) === renderer; }
      catch (_) { return false; }
    });
    if (!page) await delay(500);
  }
  if (!page) throw new Error('main window did not appear');
  page.on('pageerror', error => { errors.push(error.message); save(); });
  await page.waitForSelector('#bot-header .hd-name', { timeout: WAIT });
  winHandle = await app.browserWindow(page);
  await winHandle.evaluate(handle => { handle.setSize(1440, 900); handle.setFocusable(false); handle.showInactive(); });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  page.setDefaultTimeout(15000);
  const identity = await app.evaluate(({ app }) => ({ pid: process.pid, packaged: app.isPackaged, executable: process.execPath,
    appPath: app.getAppPath(), userData: app.getPath('userData'), home: process.env.HOME, version: app.getVersion() }));
  assert.equal(identity.pid, app.process().pid); assert.equal(identity.packaged, !!candidate);
  assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(executable));
  assert.equal(identity.appPath, asar || root); assert.equal(identity.userData, data); assert.equal(identity.home, home);
  if (candidate) {
    const files = execFileSync('/usr/sbin/lsof', ['-p', String(identity.pid), '-Fn'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\n');
    assert(files.includes('n' + asar), 'Owned main process must hold the expected ASAR');
  }
  launches.push(identity); save();
  await installFixtures();
}

// Fixture OS adapters installed in the owned main process. They record and return fixture results only.
async function installFixtures() {
  await app.evaluate(({ dialog, shell }) => {
    const fs = process.getBuiltinModule('node:fs');
    const fx = globalThis.__obShortcutFx = { answers: [], picks: [], opens: [], external: [], pickCalls: 0, gate: null, release: null };
    dialog.showOpenDialog = async (_win, options) => {
      fx.pickCalls++;
      const gate = fx.gate; if (gate) await gate;
      const answer = fx.answers.shift() || null;
      fx.picks.push({ title: options && options.title, filePaths: answer });
      return answer ? { canceled: false, filePaths: answer } : { canceled: true, filePaths: [] };
    };
    shell.openPath = async target => { fx.opens.push(target); return fs.existsSync(target) ? '' : 'fixture OS adapter: no such file'; };
    shell.openExternal = async url => { fx.external.push(url); return true; };
  });
}
async function fixture(action, arg) {
  return app.evaluate(({}, input) => {
    const state = globalThis.__obShortcutFx;
    if (input.action === 'answer') state.answers.push([].concat(input.arg));
    if (input.action === 'hold') state.gate = new Promise(resolve => { state.release = resolve; });
    if (input.action === 'release') { state.gate = null; if (state.release) state.release(); }
    return { pickCalls: state.pickCalls, picks: state.picks.slice(), opens: state.opens.slice(), external: state.external.slice() };
  }, { action, arg });
}

async function close() {
  if (!app) return;
  const closing = app, child = closing.process(), entry = { pid: child.pid, graceful: false, processSignalSent: false };
  teardowns.push(entry);
  const exited = new Promise(resolve => child.exitCode !== null || child.signalCode !== null
    ? resolve({ code: child.exitCode, signal: child.signalCode }) : child.once('exit', (code, signal) => resolve({ code, signal })));
  const file = path.join(out, 'quit-' + child.pid + '.jsonl');
  try {
    assert.equal(require('playwright-core/package.json').version, '1.62.1');
    const impl = closing._connection?.toImpl?.(closing), nodeSocket = impl?._nodeConnection?._transport?._ws;
    const browserSocket = impl?._browserContext?._browser?._connection?._transport?._ws;
    assert.equal(typeof nodeSocket?.terminate, 'function'); assert.equal(typeof browserSocket?.terminate, 'function');
    await closing.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) =>
        fs.appendFileSync(file, JSON.stringify({ event, code: code ?? null, at: Date.now() }) + '\n'));
      setTimeout(() => { inspector.close(); app.quit(); }, 500);
    }, file);
    nodeSocket.terminate();
    const deadline = Date.now() + WAIT;
    while (!(fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row => row.event === 'quit'))) {
      assert(Date.now() < deadline, 'Timed out waiting for actual quit event'); await delay(80);
    }
    browserSocket.terminate();
    let timer; entry.exit = await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Owned app did not quit')), WAIT); timer.unref(); })]).finally(() => clearTimeout(timer));
    assert.deepEqual(entry.exit, { code: 0, signal: null });
    entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const event of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === event));
    entry.graceful = true; await closing.close();
  } catch (error) {
    entry.failure = error.message;
    if (child.exitCode === null && child.signalCode === null) { entry.processSignalSent = true; child.kill('SIGKILL'); entry.failureCleanup = await exited; }
    throw error;
  } finally { app = null; page = null; winHandle = null; save(); }
}

// ---- UI helpers: existing DOM only; every action is a real click or key press ----
const shortcutRoot = () => page.locator('#bot-shortcuts');
const rowWith = text => page.locator('#bot-shortcuts .bot-shortcut-row').filter({ hasText: text }).first();
async function openPane() {
  if (await page.locator('#bot-right-pane').isVisible()) return;
  for (const selector of ['#btn-bot-sessions', '#btn-bot-files', '#btn-workspace-associations']) {
    const button = page.locator(selector).filter({ visible: true }).first();
    if (await button.count()) { await button.click(); break; }
  }
  await page.waitForSelector('#bot-shortcuts:not([hidden])', { timeout: WAIT });
}
async function waitIdle() {
  await page.waitForFunction(() => { const r = document.querySelector('#bot-shortcuts'); return r && r.getAttribute('aria-busy') !== 'true'; }, null, { timeout: WAIT });
}
async function switchBot(bot) {
  console.log('ACTION switchBot '+bot.id);
  await page.locator('.bot-item[data-id="' + bot.id + '"] .bot-select, .header-bot-option[data-bot-id="' + bot.id + '"]').filter({ visible: true }).first().press('Enter');
  await page.waitForFunction(name => document.querySelector('#bot-header .hd-name')?.textContent.includes(name), bot.name, { timeout: WAIT });
  await openPane(); await waitIdle();
}
async function clickWhenReady(locator) {
  await locator.waitFor({ state: 'visible', timeout: WAIT });
  await page.waitForFunction(el => el && !el.disabled, await locator.elementHandle(), { timeout: WAIT });
  await locator.click();
}
async function statusText() { return (await shortcutRoot().locator('.bot-shortcut-status').textContent()).trim(); }
async function waitError() {
  await waitIdle();
  await page.waitForFunction(() => (document.querySelector('#bot-shortcuts .bot-shortcut-status')?.textContent || '').trim().length > 0, null, { timeout: WAIT });
  return statusText();
}
async function hostBot(id) {
  const state = await page.evaluate(() => window.grokbot.loadState());
  return state.bots.find(row => row.id === id);
}
async function rowLabels() { return shortcutRoot().locator('.bot-shortcut-label').allTextContents(); }
async function addFile(paths) {
  await fixture('answer', paths);
  await clickWhenReady(shortcutRoot().locator('[data-shortcut-key="add-file"]'));
  await waitIdle();
}
async function submitForm(fields) {
  const form = shortcutRoot().locator('.bot-shortcut-form');
  await form.waitFor({ state: 'visible', timeout: WAIT });
  if (fields.url !== undefined) await form.locator('input[type="url"]').fill(fields.url);
  if (fields.label !== undefined) await form.locator('input[type="text"]').fill(fields.label);
  await form.locator('button[type="submit"]').click();
}
async function shot(name) {
  await delay(300);
  await page.screenshot({ path: path.join(shots, name + '.png'), animations: 'disabled' });
}

async function openConfig() {
  if (await page.locator('#cfg-harness').isVisible()) return;
  await openPane();
  await page.locator('#bot-pane-tab-profile').click();
  if(await page.locator('#inspector-advanced').getAttribute('hidden')!==null)await page.locator('#inspector-advanced-toggle').click();
  if(!await page.locator('#inspector-tools').evaluate(el=>el.open))await page.locator('#inspector-tools > summary').click();
  await page.locator('#cfg-harness').waitFor({state:'visible',timeout:15000});
}
const assetsSummary = () => page.locator('#cfg-executor-assets > details > summary');
async function readAssets() {
  await page.waitForFunction(() => /PRIVATE|尚未添加|未配置|未核验|尚未核验|unverified/.test(document.querySelector('#cfg-executor-assets [data-assets-content]')?.textContent || '') || /未核验|unverified/.test(document.querySelector('#cfg-executor-assets [data-assets-status]')?.textContent || ''), null, { timeout: WAIT });
  return page.locator('#cfg-executor-assets').textContent();
}
async function setAssetsOpen(open) {
  const details = page.locator('#cfg-executor-assets > details');
  console.log('ACTION assets '+open);
  const isOpen = await details.evaluate(el => el.open);
  if (isOpen !== open) await assetsSummary().click();
  await page.waitForFunction(v => document.querySelector('#cfg-executor-assets > details').open === v, open, { timeout: WAIT });
}
async function journey() {
  // Launch and observe the packaged or development App through the owned profile.
  const seeded = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(data, 'bots.json'), 'utf8')).bots.map(row => [row.id, row]));
  check('fixture seeded: A/B share native Home metadata, C is DSH fixed binding', seeded[BOT_A.id].executorBinding.codexHomeId === homeDescriptor.id &&
    seeded[BOT_B.id].executorBinding.codexHomeId === homeDescriptor.id && seeded[BOT_C.id].executorBinding.executorId === 'dsh');
  await launch();
  const health=await page.evaluate(()=>window.grokbot.botHealthSchedulerState());report.healthScheduler=health;
  check('new profile automatic health monitoring is disabled',health.enabled===false&&health.inFlight===0);
  check('owned App launched with expected identity', launches.length >= 1 && launches[launches.length - 1].pid > 0);
  // ---- Bot A (native) ----
  await switchBot(BOT_A); await openConfig();
  const bindingA = (await hostBot(BOT_A.id)).executorBinding;
  check('native readonly fields: #cfg-harness and #cfg-transport are readonly', await page.locator('#cfg-harness').getAttribute('readonly') !== null &&
    await page.locator('#cfg-transport').getAttribute('readonly') !== null);
  await page.evaluate(() => { for (const id of ['cfg-harness', 'cfg-transport']) { const el = document.getElementById(id); el.value = 'synthetic-injected'; el.dispatchEvent(new Event('change', { bubbles: true })); } });
  await delay(300);
  const afterInject = (await hostBot(BOT_A.id)).executorBinding;
  check('synthetic #cfg-harness/#cfg-transport injection does not change host binding', JSON.stringify(afterInject) === JSON.stringify(bindingA));
  await page.locator('#cfg-unbind').click();
  await page.locator('.ob-executor-switch-dialog').waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelectorAll('.ob-executor-switch-option[data-executor-id]').length===1);
  check('native settings list only the current Codex executor',await page.locator('.ob-executor-switch-option').getAttribute('data-executor-id')==='agent:codex');
  const transport=page.locator('.ob-executor-switch-dialog select').filter({visible:true});
  const locked=await page.locator('.ob-executor-switch-dialog select').evaluateAll(rows=>rows.filter(row=>Array.from(row.options).some(o=>o.value==='appserver')).map(row=>({disabled:row.disabled,value:row.value,options:row.options.length})));
  check('native connection selector is locked to App Server',locked.length===1&&locked[0].disabled&&locked[0].value==='appserver'&&locked[0].options===1);
  await shot('native-fixed-settings');await page.keyboard.press('Escape');
  const digestBefore = {dsh:digestTree(path.join(data,'dsh')),home:digestTree(homeDescriptor.path)};
  await setAssetsOpen(true);
  const textA = await readAssets();
  check('native Bot hides DSH capabilities panel while keeping unified Plugins tab',!await page.locator('#bot-dsh-capabilities-panel').isVisible());
  check('native Skill and MCP are explicitly unobserved',textA.includes('尚未取得加载回执'));
  check('reading assets leaves DSH and native Home files unchanged',digestTree(path.join(data,'dsh'))===digestBefore.dsh && digestTree(homeDescriptor.path)===digestBefore.home);
  check('A assets show A instruction only', textA.includes(BOT_A.text) && !textA.includes(BOT_B.text));
  await shot('light-1440x900-bot-a-assets');
  const ipcA = await page.evaluate(id => window.grokbot.getExecutorAssets(id).then(r => ({ ok: r.ok, botId: r.botId, readOnly: r.readOnly }), e => ({ error: e.code || e.message })), BOT_A.id);
  check('getExecutorAssets(A) through IPC is readonly and scoped to A', ipcA.ok === true && ipcA.botId === BOT_A.id && ipcA.readOnly === true);
  await setAssetsOpen(false); await switchBot(BOT_B); await openConfig();
  await setAssetsOpen(true);
  const textB = await readAssets();
  check('B assets show B instruction only', textB.includes(BOT_B.text) && !textB.includes(BOT_A.text));
  await shot('light-1440x900-bot-b-assets');
  const ipcStale = await page.evaluate(id => window.grokbot.getExecutorAssets(id).then(r => ({ ok: r.ok, error:r.code }), e => ({ error: e.code || e.message })), BOT_A.id);
  check('getExecutorAssets(A) while B is active fails with EXECUTOR_ASSETS_SCOPE', ipcStale.error === 'EXECUTOR_ASSETS_SCOPE');
  check('B read also preserves DSH and native Home files',digestTree(path.join(data,'dsh'))===digestBefore.dsh && digestTree(homeDescriptor.path)===digestBefore.home);
  // ---- Bot C (DSH) ----
  await setAssetsOpen(false); await switchBot(BOT_C); await openConfig();
  const bindingC = (await hostBot(BOT_C.id)).executorBinding;
  check('DSH Bot retains its capability tab',await page.locator('#bot-pane-tab-dsh').isVisible());
  check('chat has one executor settings trigger, under the composer',
    await page.locator('[data-executor-switch-trigger]').count() === 1 &&
    await page.locator('#composer-executor-mount [data-executor-switch-trigger]').isVisible());
  await page.locator('#composer-executor-mount [data-executor-switch-trigger]').click();
  const dialog = page.locator('.ob-executor-switch-dialog').first();
  await dialog.waitFor({ state: 'visible', timeout: WAIT });
  const select = page.locator('.ob-executor-switch-api-model').first();
  await select.waitFor({ state: 'visible', timeout: WAIT });
  await page.waitForFunction(model=>Array.from(document.querySelector('#ob-executor-switch-api-model').options).some(o=>o.value===model),MODELS[1]);
  const listed = await page.locator('[data-executor-id]').evaluateAll(rows=>rows.map(row=>row.dataset.executorId));
  check('daily menu shows only this Bot fixed DSH executor',listed.length===1&&listed[0]==='dsh');
  const offered = await select.locator('option').evaluateAll(opts => opts.map(o => o.value).filter(Boolean));
  check('DSH model menu offers the two synthetic models from loopback GET /v1/models', MODELS.every(m => offered.includes(m)));
  await select.selectOption(MODELS[1]);
  await shot('light-1440x900-bot-c-model-menu');
  await page.locator('.ob-executor-switch-submit').click();
  await page.waitForFunction(async ({id,model})=>(await window.grokbot.inspectExecutor(id)).binding.model===model,{id:BOT_C.id,model:MODELS[1]});
  await page.keyboard.press('Escape');
  await delay(400);
  const bindingC2 = (await hostBot(BOT_C.id)).executorBinding;
  check('DSH save changes model only: executor/transport stable, generation stable, revision increments',
    bindingC2.executorId === 'dsh' && bindingC2.transport === null && bindingC2.generation === bindingC.generation &&
    bindingC2.model === MODELS[1] && bindingC2.revision === bindingC.revision + 1);
  check('no POST or other request reached the loopback fixture', counts.other.length === 0 && counts.get > 0);
  // ---- close and reopen ----
  await close();
  await launch();
  await switchBot(BOT_C); await openConfig();
  check('saved DSH model and binding retained after close/reopen', (await hostBot(BOT_C.id)).executorBinding.model === MODELS[1]);
  await switchBot(BOT_A); await openConfig(); await setAssetsOpen(true);
  check('A instruction retained after close/reopen', (await readAssets()).includes(BOT_A.text));
  for(const [theme,width] of [['light',1440],['dark',1440],['light',900],['dark',900]]) {
    await winHandle.evaluate((handle,width)=>handle.setSize(width,940),width);
    await page.evaluate(theme=>window.grokbot.setAppearance(theme),theme);
    await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
    await page.waitForFunction(theme=>matchMedia('(prefers-color-scheme: dark)').matches===(theme==='dark'),theme);
    await openConfig();await setAssetsOpen(true);await readAssets();
    await shot(theme+'-'+width+'-bot-a-assets');
  }
  report.counts = counts; report.effects = { dshGet: counts.get, dshOther: counts.other };
  await fixture('release').catch(() => {});
  await close();
  assert.deepEqual(errors,[],'no renderer page errors');report.ok=true;
}

process.on('unhandledRejection', error => { report.failure = report.failure || ('unhandled: ' + (error && error.message)); save(); process.exitCode = 1; });
(async () => {
  console.log('EVIDENCE ' + out); save();
  await startFixtureServer();
  await seedNativeHome();
  seed();
  try {
    await journey();
    console.log('PASS fixed executor UI driver');
  } catch (error) {
    report.failure = error.message;
    console.error('FAIL', error.message);
    if (page) report.failureDom = await page.evaluate(() => ({ active:document.querySelector('#bot-header .hd-name')?.textContent, bots:Array.from(document.querySelectorAll('.bot-item')).map(el=>({id:el.dataset.id,visible:!!el.getClientRects().length})), shortcuts:document.querySelector('#bot-shortcuts')?.outerHTML.slice(0,5000) })).catch(()=>null);
    if (page) await page.screenshot({ path: path.join(shots, 'failure.png') }).catch(() => {});
    if (app) await fixture('release').catch(() => {});
    await close().catch(closeError => { report.failure += ' | close: ' + closeError.message; });
    process.exitCode = 1;
  } finally {
    report.errors = errors; if (server) server.close(); save();
    console.log('REPORT ' + path.join(out, 'report.json'));
  }
})();
