'use strict';

// Headless renderer only. Existing CUA bridge plus owned SQLite workspace and
// explicitly released mock replies; no native App, desktop input or model.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright-core');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');

const source = path.resolve(__dirname, '..');
const runRoot = path.dirname(source);
const ownedTmp = path.join(runRoot, 'tmp/cross-ui-r1');
const ownedEvidence = path.join(runRoot, 'evidence/cross-ui-r1');
const id = process.argv[2] || 'run01';
assert.match(id, /^run\d{2}$/);
assert.equal(process.env.TMPDIR, ownedTmp, 'Use the exact owned TMPDIR');
const output = path.join(ownedEvidence, id);
fs.mkdirSync(ownedEvidence, { recursive: true, mode: 0o700 });
fs.mkdirSync(output, { mode: 0o700 }); // Failed runs are retained.
const tmp = fs.mkdtempSync(path.join(ownedTmp, 'fixture-'));
const baseFixture = path.join(__dirname, 'cua-computer-ui.e2e.js');
const harness = fs.readFileSync(baseFixture, 'utf8');
const boundary = '\n(async () => {\n  const browser = await chromium.launch';
assert.equal(harness.split(boundary).length, 2, 'Existing CUA fixture boundary changed');
// Load the production-renderer bridge declarations, never its standalone IIFE.
const { openFixture, chromiumPath, revealComputerControls } = vm.runInNewContext(harness.split(boundary)[0] + '\n({openFixture, chromiumPath, revealComputerControls});', {
  require, __dirname, process: { env: { ...process.env, OPENBOT_CUA_UI_EVIDENCE: output } }, URL, console
}, { filename: baseFixture });

const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim();
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const paths = ['renderer/index.html', 'renderer/openbot-unified-workspace.js', 'renderer/openbot-unified-workspace.css',
  'renderer/openbot-computer-capabilities.js', 'renderer/openbot-composer-drafts.js', 'renderer/openbot-org-workspaces.js',
  'src/unified-workspace-service.js', 'test/cua-computer-ui.e2e.js', 'test/release-convergence-ui.e2e.js'];
const fingerprints = () => Object.fromEntries(paths.map(file => [file, sha(path.join(source, file))]));
const before = { head: head(), files: fingerprints() };
const reports = [], images = [], externalRequests = [];
const scope = { spaceId: 'personal', scopeRevision: 1 };
const ids = { a: 'owned_cua', b: 'owned_local_b', remote: 'owned_remote' };
const snapshot = { bots: Object.entries(ids).map(([key, botId]) => ({ id: botId, name: 'Fixture ' + key,
  persona: '', memory: {}, files: [], skills: [] })), spaces: [], instances: [], legacyTasks: [] };
const copy = value => structuredClone(value);

function extendBridge({ ids }) {
  const f = window.__cuaFixture, bridge = window.grokbot;
  const local = structuredClone(f.snapshot);
  f.state.botMode = 'all';
  f.state.sidebarViews = ['bots', 'projects', 'files'];
  f.state.sidebarSwitchStyle = 'tabs';
  f.state.sidebarNavigationMode = 'views';
  f.state.bots.push(...[['b', 'Fixture local B'], ['remote', 'Fixture remote']].map(([key, name]) => ({
    ...structuredClone(f.state.bots[0]), id: ids[key], name, executionLocation: key === 'remote' ? 'node' : 'local',
    nodeHostId: key === 'remote' ? 'node-fixture' : ''
  })));
  f.holds = {};
  f.waiting = {};
  f.settled = {};
  f.stops = [];
  f.listeners = [];
  const delayed = (kind, result) => {
    const token = f.holds[kind];
    if (!token) return Promise.resolve(result);
    delete f.holds[kind];
    return new Promise((resolve, reject) => {
      f.waiting[token] = fail => {
        delete f.waiting[token];
        f.settled[token] = fail ? 'rejected' : 'resolved';
        if (fail) reject(new Error('Owned fixture rejected ' + token)); else resolve(result);
      };
    });
  };
  bridge.computerCapabilities = botId => {
    const result = structuredClone(local);
    if (botId === ids.remote) {
      result.target = { kind: 'node', id: 'node-fixture', name: 'Owned fixture node', verified: true };
      result.nativeMacSupported = false;
      result.nativeCuaSupported = false;
      result.cuaComputer = { state: 'unsupported', code: 'CUA_LOCAL_REQUIRED', enabled: false, reason: 'Verified local Bot required.' };
    }
    return delayed('cap:' + botId, result);
  };
  bridge.orgWorkspaceState = () => delayed('org', { ok: true, revision: 1, organizationRevision: 1,
    primaryBotId: ids.a, bots: [], spaces: [], organization: { primaryBotId: ids.a, botIds: [], spaces: [] } });
  bridge.llmStop = async streamId => { f.stops.push(streamId); return { ok: true }; };
  bridge.onUnifiedWorkspaceChanged = cb => { f.listeners.push(cb); return () => {}; };
  for (const method of ['State', 'Detail', 'Command', 'Preferences', 'Tree', 'Preview', 'ResolveFile', 'FileParticipation']) {
    bridge['unifiedWorkspace' + method] = input => window.__crossWorkspace(method, input).then(value => delayed('ws:' + method, value));
  }
}

// Compose the existing page initializer and our fixture extension in a single
// init script so Playwright's unspecified multi-script order is irrelevant.
function withBridge(browser, service) {
  return { async newContext(options) {
    const context = await browser.newContext(options);
    await context.exposeBinding('__crossWorkspace', async (_, method, input) => {
      try {
        switch (method) {
          case 'State': return service.state(input);
          case 'Detail': return await service.detail(input);
          case 'Command': return await service.command(input);
          case 'Preferences': return { ok: true, ...input };
          case 'Tree': return { ok: true, ...await service.files.tree(input) };
          case 'Preview': return { ok: true, ...await service.files.preview(input) };
          case 'ResolveFile': return { ok: true, ...await service.files.resolve(input) };
          case 'FileParticipation': return { ok: true, ...service.fileParticipation(input) };
          default: throw new Error('Unrecognized bridge method ' + method);
        }
      } catch (error) { return { ok: false, spaceId: input?.spaceId, scopeRevision: input?.scopeRevision, code: error.code, message: error.message }; }
    });
    return { async newPage() {
      const page = await context.newPage();
      // Observe even requests aborted by the inherited page route at boot.
      page.on('request', request => { if (/^https?:/.test(request.url())) externalRequests.push(request.url()); });
      return new Proxy(page, { get(target, key) {
        if (key === 'addInitScript') return (initialize, input) => target.addInitScript(
          '(' + initialize.toString() + ')(' + JSON.stringify(input) + ');(' + extendBridge.toString() + ')(' + JSON.stringify({ ids }) + ');');
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    }, close: () => context.close() };
  } };
}

async function run() {
  let browser, service, page, fixture, op = 0;
  const capture = async name => {
    const file = name + '.png';
    await page.screenshot({ path: path.join(output, file), animations: 'disabled', timeout: 10000 });
    images.push({ file, sha256: sha(path.join(output, file)) });
  };
  const step = async (name, action) => {
    try { await action(); reports.push({ name, pass: true }); console.log('PASS ' + name); }
    catch (error) { reports.push({ name, pass: false, error: error.stack }); throw error; }
  };
  try {
    service = new UnifiedWorkspaceService({ dir: path.join(tmp, 'workspace'), getSnapshot: () => copy(snapshot),
      getBot: ({ botId }) => copy(snapshot.bots.find(bot => bot.id === botId)), getLegacyMessages: () => [],
      describeExecution: () => ({ adapterId: 'cross-ui', hostId: 'local', transport: 'cli', configIdentity: 'fixture', spec: { cli: {} } }),
      execute: async () => { throw new Error('Workspace execution is out of scope'); }, fileOptions: { watch: false } });
    await service.files.ready();
    service.state(scope);
    const ref = service.botReference(scope.spaceId, ids.a);
    const cmd = (action, fields) => service.command({ ...scope, operationId: 'cross-ui-' + ++op, action, ...fields });
    const task = cmd('createTask', { goal: 'Cross UI fixture task', ownerBotRef: ref }).entity;
    const thread = cmd('createThread', { title: 'Cross UI fixture session', taskId: task.id, botRef: ref }).entity;
    const fileRoot = path.join(tmp, 'files');
    fs.mkdirSync(fileRoot);
    fs.writeFileSync(path.join(fileRoot, 'fixture.txt'), 'CROSS_UI_FILE_MARKER');
    const root = service.bindRoot({ ...scope, operationId: 'cross-ui-' + ++op }, fileRoot).entity;
    cmd('relate', { subjectRef: ref, predicate: 'bot_owns_root', objectRef: { type: root.type, id: root.id } });
    await service.files.startIndex({ ...scope, rootId: root.id });
    const files = await service.files.search({ ...scope, rootId: root.id, queryId: 'cross-ui-' + ++op, query: 'CROSS_UI_FILE_MARKER', kind: 'content' });
    assert(files.items.length > 0);
    await cmd('attachArtifact', { taskId: task.id, rootId: root.id, fileId: files.items[0].fileId, revision: files.items[0].revision });

    browser = await chromium.launch({ executablePath: chromiumPath(), headless: true, chromiumSandbox: true,
      args: ['--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-background-networking'] });
    fixture = await openFixture(withBridge(browser, service), { language: 'en', width: 1280 });
    ({ page } = fixture);
    const mode = page.locator('#native-computer-mode'), arm = page.locator('#native-browser-toggle');
    const draft = page.locator('#chat-input'), send = page.locator('#btn-send');
    const tab = name => page.locator('button[data-ouw-view="' + name + '"]');
    const bot = botId => page.locator('#bot-list [data-id="' + botId + '"] .bot-select');
    const wait = (fn, input) => page.waitForFunction(fn, input);
    const inspectMode = () => arm.evaluate(button => ({ bot: button.dataset.browserBot,
      armed: button.getAttribute('aria-pressed'), mode: document.querySelector('#native-computer-mode').value,
      cua: button.dataset.cuaReady }));
    const ready = (botId, cua) => wait(({ botId, cua }) => {
      const button = document.querySelector('#native-browser-toggle');
      return button?.dataset.browserBot === botId && button.dataset.cuaReady === String(cua) && !document.querySelector('#native-computer-mode').disabled;
    }, { botId, cua });
    const armCua = async () => {
      await revealComputerControls(page);
      await mode.selectOption('cua');
      await arm.click();
      assert.equal((await inspectMode()).armed, 'true');
    };
    const hold = (kind, token) => page.evaluate(([kind, token]) => { window.__cuaFixture.holds[kind] = token; }, [kind, token]);
    const pending = token => wait(token => !!window.__cuaFixture.waiting[token], token);
    const release = ([token, fail]) => page.evaluate(([token, fail]) => {
      window.__cuaFixture.waiting[token](fail);
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, [token, fail]);
    const pushSidebar = () => page.evaluate(() => window.__cuaFixture.listeners.forEach(listener => listener({ spaceId: 'personal', source: 'fixture' })));
    const sendOrdinary = async (botId, text) => {
      const n = await page.evaluate(() => window.__cuaFixture.requests.length);
      await draft.fill(text);
      await send.click();
      await wait(n => window.__cuaFixture.requests.length === n + 1, n);
      const reply = await page.evaluate(() => {
        const f = window.__cuaFixture, r = f.requests.at(-1);
        f.callbacks.done.forEach(fn => fn({ streamId: r.streamId, botId: r.botId, text: 'Owned bridge fixture' }));
        return { botId: r.botId, hasComputerUse: Object.hasOwn(r, 'computerUse') };
      });
      assert.deepEqual(reply, { botId, hasComputerUse: false });
      await wait(() => !document.querySelector('#btn-send').classList.contains('stop'));
    };

    await step('Armed CUA does not cross into another local Bot or a remote Bot', async () => {
      await ready(ids.a, true); await armCua();
      await bot(ids.b).press('Enter'); await ready(ids.b, true);
      assert.equal((await inspectMode()).armed, 'false');
      await sendOrdinary(ids.b, 'Local B ordinary fixture');
      await bot(ids.a).click(); await ready(ids.a, true); await armCua();
      await bot(ids.remote).click(); await ready(ids.remote, false);
      assert.deepEqual(await inspectMode(), { bot: ids.remote, armed: 'false', mode: 'browser', cua: 'false' });
      assert.equal(await mode.locator('option[value="cua"]').evaluate(option => option.disabled), true);
      await capture('remote-no-inherited-cua');
      await bot(ids.a).click(); await ready(ids.a, true);
      assert.equal((await inspectMode()).armed, 'false');
    });

    await step('BOT, session and file controls preserve the correct native and session drafts', async () => {
      await draft.fill('Native A draft remains here');
      await bot(ids.b).click(); await ready(ids.b, true); await draft.fill('Native B separate draft');
      await bot(ids.a).click(); await ready(ids.a, true);
      assert.equal(await draft.inputValue(), 'Native A draft remains here');
      await tab('projects').click();
      const threadRow = page.locator('[data-ouw-row-ref="Thread:' + thread.id + '"]').first();
      await threadRow.click();
      const sessionDraft = page.locator('.ouw-composer-input:visible');
      await sessionDraft.fill('Separate workspace session draft');
      await sessionDraft.press('Home'); await sessionDraft.press('Shift+End');
      await tab('bots').press('Home');
      assert.equal(await tab('bots').getAttribute('aria-selected'), 'true');
      assert.equal(await sessionDraft.inputValue(), 'Separate workspace session draft');
      await tab('bots').press('End');
      const link = page.locator('.ouw-context-link[data-ouw-context-ref^="FileRef:"]').first();
      await link.click();
      await page.locator('.ouw-file-content:visible').waitFor();
      assert.match(await page.locator('.ouw-file-content:visible').innerText(), /CROSS_UI_FILE_MARKER/);
      await tab('projects').click();
      await page.locator('.ouw-context-link[data-ouw-context-ref="Thread:' + thread.id + '"]').click();
      assert.equal(await sessionDraft.inputValue(), 'Separate workspace session draft');
      await capture('session-draft-after-file-return');
      await tab('bots').click(); await bot(ids.a).click(); await ready(ids.a, true);
      assert.equal(await draft.inputValue(), 'Native A draft remains here');
      await bot(ids.b).click(); await ready(ids.b, true);
      assert.equal(await draft.inputValue(), 'Native B separate draft');
      await bot(ids.a).click(); await ready(ids.a, true);
    });

    await step('Delayed success and failure from older capability probes cannot restore canceled or other-Bot modes during sidebar refresh', async () => {
      await armCua(); await arm.click(); // Explicitly cancel before forcing two stale A reads.
      assert.equal((await inspectMode()).armed, 'false');
      await hold('cap:' + ids.a, 'old-success'); await bot(ids.a).click(); await pending('old-success');
      await hold('cap:' + ids.a, 'old-failure'); await bot(ids.a).click(); await pending('old-failure');
      await hold('ws:State', 'sidebar-refresh'); await pushSidebar(); await pending('sidebar-refresh');
      await bot(ids.remote).click(); await ready(ids.remote, false);
      await release(['old-success', false]); await release(['sidebar-refresh', false]); await release(['old-failure', true]);
      assert.deepEqual(await inspectMode(), { bot: ids.remote, armed: 'false', mode: 'browser', cua: 'false' });
      assert.equal(await mode.isEnabled(), true, 'old failure cannot hide or disable remote Browser mode');
      await bot(ids.a).click(); await ready(ids.a, true);
      assert.equal((await inspectMode()).armed, 'false');
    });

    await step('Stopped pre-dispatch turn and closed Space menu stay closed after both replies', async () => {
      await armCua();
      const before = await page.evaluate(() => window.__cuaFixture.requests.length);
      await hold('cap:' + ids.a, 'turn-recheck');
      await draft.fill('Cancel this CUA fixture before dispatch'); await send.click(); await pending('turn-recheck');
      await hold('org', 'space-menu');
      await page.locator('#btn-more').click(); await page.locator('#btn-space-mode').click(); await pending('space-menu');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#space-mode-menu').isHidden(), true);
      assert.equal(await send.getAttribute('aria-label'), 'Stop generating');
      await send.click();
      await wait(() => window.__cuaFixture.stops.length === 1 && !document.querySelector('#btn-send').classList.contains('stop'));
      await release(['space-menu', false]); await release(['turn-recheck', false]);
      assert.equal(await page.locator('#space-mode-menu').isHidden(), true);
      assert.equal(await page.locator('#btn-more').getAttribute('aria-expanded'), 'false');
      assert.equal((await inspectMode()).armed, 'false');
      assert.equal(await page.evaluate(() => window.__cuaFixture.requests.length), before, 'stopped turn must not call chat');
      await capture('stopped-and-menu-still-closed');
    });
    assert.equal(fixture.errors.length, 0, fixture.errors.join('\n'));
    assert.deepEqual(externalRequests, []);
  } catch (error) {
    process.exitCode = 1;
    console.error(error.stack || error);
    if (page) {
      await capture('failed').catch(() => {});
      const observation = await page.evaluate(() => ({
        mode: document.querySelector('#native-computer-mode')?.value,
        ready: document.querySelector('#native-browser-toggle')?.outerHTML,
        rows: [...document.querySelectorAll('#bot-list .bot-item')].map(n => [n.dataset.id, n.classList.contains('active')]),
        view: document.body.dataset.ouwView, held: Object.keys(window.__cuaFixture.waiting), settled: window.__cuaFixture.settled,
        menu: document.querySelector('#space-mode-menu')?.outerHTML.slice(0, 600)
      })).catch(() => null);
      fs.writeFileSync(path.join(output, 'failure-observation.json'), JSON.stringify(observation, null, 2));
    }
  } finally {
    if (browser) await browser.close().catch(error => { console.error(error); process.exitCode = 1; });
    if (service) await service.close().catch(error => { console.error(error); process.exitCode = 1; });
    const after = { head: head(), files: fingerprints() };
    // Metadata/test commits by parallel owners may move HEAD. The actual
    // reviewed product and fixture byte identities must remain unchanged.
    if (JSON.stringify(before.files) !== JSON.stringify(after.files)) process.exitCode = 1;
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ ok: !process.exitCode, before, after,
      fixture: 'Real index.html and renderer modules; existing CUA bridge; temporary SQLite service/file; synthetic capability, Space, chat and stop receipts; no live account, app, model or OS input.',
      tmp, reports, images, pageErrors: fixture?.errors || [], externalRequests }, null, 2) + '\n');
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
