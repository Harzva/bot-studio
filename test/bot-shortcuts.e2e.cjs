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
  out = fs.mkdtempSync(path.join(fs.realpathSync(tmp), 'bot-shortcuts-'));
}
assert(!out.startsWith(fs.realpathSync(os.homedir()) + path.sep), 'Output must not be inside the real home directory');
fs.chmodSync(out, 0o700);
const data = path.join(out, 'data'), home = path.join(out, 'home'), scratch = path.join(out, 'tmp');
const fixtures = path.join(out, 'fixtures'), shots = path.join(out, 'screenshots');
for (const dir of [data, home, scratch, fixtures, shots]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const checks = [], errors = [], launches = [], teardowns = [];
const report = { schema: 'openbot.bot-shortcuts-driver/1', ok: false,
  mode: candidate ? 'packaged-local-fixture' : 'development-local-fixture', candidate,
  expectedAsar: options['--expected-asar'] || null, expectedSource: options['--expected-source'] || null,
  source: root, out, data, home, scratch, checks, errors, launches, teardowns, effects: null, screenshots: [], failure: null,
  limitations: ['Fixture OS adapters: dialog.showOpenDialog, shell.openPath and shell.openExternal are replaced inside the owned main process; no real browser or file manager is opened.',
    'No provider, credential or non-loopback network is used.',
    'Screenshots are recorded by SHA-256 only; visual judgment is left to the parent reviewer.'] };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const WAIT = 120000;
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

const BOT_A = { id: 'shortcut_a', name: 'Shortcut A' }, BOT_B = { id: 'shortcut_b', name: 'Shortcut B' };
function seed() {
  const bot = (meta, index) => ({ id: meta.id, name: meta.name, avatar: 'pal-peek', color: '#5b8cff', model: '', temperature: 0.7,
    toolsEnabled: false, messages: [], files: [], skills: [], persona: '', channels: {}, memory: { profile: '', journal: [] },
    harness: 'dsh', providerId: 'blank', createdAt: 1700000000000 + index, pinnedShortcuts: [], pinnedShortcutsRevision: 0 });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ activeProfileId: 'blank',
    profiles: [{ id: 'blank', name: 'Unconfigured', baseUrl: '', apiKey: '', model: '' }] }, null, 2));
  fs.writeFileSync(path.join(data, 'bots.json'), JSON.stringify({ version: 6, bots: [bot(BOT_A, 0), bot(BOT_B, 1)],
    activeId: BOT_A.id, primaryBotId: BOT_A.id, botMode: 'all', sidebarNavigationMode: 'views', configOpen: false, view: 'chat', companionMode: 'natural',
    shared: { files: [], skills: [] } }));
  for (const name of ['note-a.txt', 'note-b.txt', 'page.html', 'gone.txt']) fs.writeFileSync(path.join(fixtures, name), 'fixture ' + name + '\n', { mode: 0o600 });
}

async function launch() {
  const env = { HOME: home, USERPROFILE: home, TMPDIR: scratch, OPENBOT_USERDATA: data, OPENBOT_ACCOUNT_URL: '',
    PATH: [path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8' };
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
  await winHandle.evaluate(handle => { handle.setSize(1440, 940); handle.setFocusable(false); handle.showInactive(); });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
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
  await page.locator('.bot-item[data-id="' + bot.id + '"], .header-bot-option[data-bot-id="' + bot.id + '"]').filter({ visible: true }).first().click();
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

async function journey() {
  await launch();
  await openPane();
  await waitIdle();
  check('seeded Bot A and Bot B have no pinned shortcuts', (await hostBot(BOT_A.id)).pinnedShortcuts.length === 0 && (await hostBot(BOT_B.id)).pinnedShortcutsRevision === 0);

  // Regular file pin from the picker, in Bot A.
  await addFile([path.join(fixtures, 'note-a.txt')]);
  check('file pin appears in Bot A right pane', (await rowLabels()).includes('note-a.txt'));
  check('file pin writes only Bot A', (await hostBot(BOT_A.id)).pinnedShortcuts.length === 1 && (await hostBot(BOT_B.id)).pinnedShortcuts.length === 0);

  // Delayed picker: start in A, switch to B while the picker is held, then release.
  await fixture('hold');
  await fixture('answer', [path.join(fixtures, 'note-b.txt')]);
  const pickBefore = (await fixture('read')).pickCalls;
  await clickWhenReady(shortcutRoot().locator('[data-shortcut-key="add-file"]'));
  for (let i = 0; i < 100 && (await fixture('read')).pickCalls <= pickBefore; i++) await delay(100);
  await switchBot(BOT_B);
  await fixture('release');
  await delay(800); await waitIdle();
  const afterA = await hostBot(BOT_A.id), afterB = await hostBot(BOT_B.id);
  check('delayed picker writes only the original Bot A', afterA.pinnedShortcuts.some(row => row.target.endsWith('note-b.txt')) && afterB.pinnedShortcuts.length === 0);
  await switchBot(BOT_A);
  check('Bot A pane shows its own delayed pin', (await rowLabels()).includes('note-b.txt'));

  // URL pin, then duplicate, malicious and userinfo URLs: each shows an error and writes nothing.
  await clickWhenReady(shortcutRoot().locator('[data-shortcut-key="add-url"]'));
  await submitForm({ url: 'http://127.0.0.1:9/console', label: 'Local console' });
  await waitIdle();
  check('URL pin appears in Bot A', (await rowLabels()).includes('Local console'));
  const countA = (await hostBot(BOT_A.id)).pinnedShortcuts.length;
  await clickWhenReady(shortcutRoot().locator('[data-shortcut-key="add-url"]'));
  await submitForm({ url: 'http://127.0.0.1:9/console', label: 'Duplicate' });
  check('duplicate URL shows an error and writes nothing', (await waitError()).length > 0 && (await hostBot(BOT_A.id)).pinnedShortcuts.length === countA);
  await submitForm({ url: 'javascript:alert(1)', label: 'Bad' });
  check('javascript URL is rejected with an error and writes nothing', (await waitError()).length > 0 && (await hostBot(BOT_A.id)).pinnedShortcuts.length === countA);
  await submitForm({ url: 'http://user:pass@127.0.0.1:9/x', label: 'Userinfo' });
  check('URL with userinfo is rejected with an error and writes nothing', (await waitError()).length > 0 && (await hostBot(BOT_A.id)).pinnedShortcuts.length === countA);
  await shortcutRoot().locator('.bot-shortcut-form button[type="button"]').first().click();

  // Missing picker file: error, nothing written.
  await addFile([path.join(fixtures, 'missing-' + Date.now() + '.txt')]);
  check('missing picker file shows an error and writes nothing', (await waitError()).length > 0 && (await hostBot(BOT_A.id)).pinnedShortcuts.length === countA);

  // Rename in place.
  await rowWith('Local console').locator('[data-shortcut-key^="rename:"]').click();
  await submitForm({ label: 'Renamed console' });
  await waitIdle();
  check('rename updates the label in place', (await rowLabels()).includes('Renamed console') && (await hostBot(BOT_A.id)).pinnedShortcuts.some(row => row.label === 'Renamed console'));

  // Open routes (fixture adapters record only).
  await addFile([path.join(fixtures, 'page.html')]);
  await addFile([path.join(fixtures, 'gone.txt')]);
  await rowWith('page.html').locator('.bot-shortcut-open').click(); await waitIdle();
  await rowWith('note-a.txt').locator('.bot-shortcut-open').click(); await waitIdle();
  await rowWith('Renamed console').locator('.bot-shortcut-open').click(); await waitIdle();
  const effects = await fixture('read');
  check('HTML pin routes to the openExternal fixture adapter', effects.external.some(url => url.startsWith('file://') && url.endsWith('page.html')));
  check('regular file pin routes to the openPath fixture adapter', effects.opens.some(target => target.endsWith('note-a.txt')));
  check('URL pin routes to the openExternal fixture adapter', effects.external.includes('http://127.0.0.1:9/console'));

  // Pinned file deleted from disk: only this owned fixture is removed; open must fail visibly.
  await fs.promises.unlink(path.join(fixtures, 'gone.txt'));
  await rowWith('gone.txt').locator('.bot-shortcut-open').click();
  check('open of a file deleted after pinning shows an error', (await waitError()).length > 0);
  check('sibling fixtures are untouched', fs.existsSync(path.join(fixtures, 'note-a.txt')) && fs.existsSync(path.join(fixtures, 'page.html')));

  // Remove one pin: Bot B must be unchanged.
  const bRevision = (await hostBot(BOT_B.id)).pinnedShortcutsRevision;
  await rowWith('Renamed console').locator('[data-shortcut-key^="remove:"]').click();
  await waitIdle();
  check('remove deletes only the selected Bot A pin', !(await rowLabels()).includes('Renamed console') && (await hostBot(BOT_B.id)).pinnedShortcutsRevision === bRevision);

  // Stale renderer snapshot must not erase host pins.
  const hostBefore = await hostBot(BOT_A.id);
  const snapshot = JSON.parse(JSON.stringify(await page.evaluate(() => window.grokbot.loadState())));
  for (const row of snapshot.bots) { row.pinnedShortcuts = []; row.pinnedShortcutsRevision = 0; }
  const saved = await page.evaluate(next => window.grokbot.saveState(next), snapshot);
  const afterStale = await hostBot(BOT_A.id);
  check('stale snapshot save preserves host pins and revision', saved && saved.ok !== false &&
    JSON.stringify(afterStale.pinnedShortcuts) === JSON.stringify(hostBefore.pinnedShortcuts) && afterStale.pinnedShortcutsRevision === hostBefore.pinnedShortcutsRevision);

  // Screenshots: wide/narrow x light/dark (SHA-256 recorded only).
  for (const [name, width, scheme] of [['wide-light', 1440, 'light'], ['wide-dark', 1440, 'dark'], ['narrow-light', 900, 'light'], ['narrow-dark', 900, 'dark']]) {
    await winHandle.evaluate((handle, w) => handle.setSize(w, 940), width);
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await delay(500); await shot(name);
  }

  // Quit, reopen the same profile, verify persistence.
  await close();
  await launch();
  await openPane(); await waitIdle();
  const persistedA = await hostBot(BOT_A.id), persistedB = await hostBot(BOT_B.id);
  check('pins persist after quit and reopen of the same profile', persistedA.pinnedShortcuts.length === afterStale.pinnedShortcuts.length && persistedA.pinnedShortcutsRevision === afterStale.pinnedShortcutsRevision);
  check('Bot B stays empty after reopen', persistedB.pinnedShortcuts.length === 0);
  check('reopened right pane lists the persisted Bot A pins', (await shortcutRoot().locator('.bot-shortcut-row').count()) === persistedA.pinnedShortcuts.length);
  await shot('reopen-wide-light');
  await close();
  assert.deepEqual(errors, [], 'No renderer page errors');
  report.ok = true;
}

process.on('unhandledRejection', error => { report.failure = report.failure || ('unhandled: ' + (error && error.message)); save(); process.exitCode = 1; });
(async () => {
  console.log('EVIDENCE ' + out); save();
  seed();
  try {
    await journey();
    console.log('PASS bot shortcuts UI driver');
  } catch (error) {
    report.failure = error.message;
    console.error('FAIL', error.message);
    if (page) report.failureDom = await page.evaluate(() => ({ active:document.querySelector('#bot-header .hd-name')?.textContent, bots:Array.from(document.querySelectorAll('.bot-item')).map(el=>({id:el.dataset.id,visible:!!el.getClientRects().length})), shortcuts:document.querySelector('#bot-shortcuts')?.outerHTML.slice(0,5000) })).catch(()=>null);
    if (page) await page.screenshot({ path: path.join(shots, 'failure.png') }).catch(() => {});
    if (app) await fixture('release').catch(() => {});
    await close().catch(closeError => { report.failure += ' | close: ' + closeError.message; });
    process.exitCode = 1;
  } finally {
    report.errors = errors; save();
    console.log('REPORT ' + path.join(out, 'report.json'));
  }
})();
