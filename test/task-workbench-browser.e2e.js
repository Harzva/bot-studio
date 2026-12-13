'use strict';

// Independent source/browser acceptance. Production renderer, SQLite repository,
// transcript store and service; controlled executor only. Never starts Electron,
// a provider, or the installed App. The surrounding native shell is a fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { UnifiedWorkspaceService, fields } = require('../src/unified-workspace-service');
let playwright;
try { playwright = require('playwright-core'); } catch (_) {
  playwright = require(require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "openbot-consolidated/node_modules/playwright-core"));
}
const W = path.resolve(__dirname, '..');
const E = path.resolve(process.env.OPENBOT_UI_EVIDENCE || path.join(W, '../evidence/browser-' + new Date().toISOString().replace(/[:.]/g, '-')));
assert(E.startsWith(path.resolve(W, '..') + path.sep), 'evidence must remain inside the owned isolated run');
const disk = JSON.parse(execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/SanDisk']).toString().startsWith('{') ? '{}' : execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/SanDisk']) }).toString());
assert.equal(disk.VolumeUUID, 'D7B5671D-0661-4446-8AEF-08F7345F662B');
assert.equal(disk.FilesystemType, 'apfs');
fs.mkdirSync(E, { recursive: true, mode: 0o700 });
process.env.TMPDIR = path.join(E, 'tmp');
fs.mkdirSync(process.env.TMPDIR, { recursive: true, mode: 0o700 });
const profile = fs.mkdtempSync(path.join(E, 'profile-'));
const scope = { spaceId: 'personal', scopeRevision: 1 };
const reports = [], screenshots = [], errors = [], requests = [], executorCalls = [], pending = new Map();
const browserErrors = [], externalRequests = [];
const snapshot = { bots: [{ id: 'workbench-worker', name: 'Research partner · 可验收的长任务名称', persona: '', memory: { profile: '', journal: [] }, skills: [], files: [] }], spaces: [{ id: 'other-space', name: 'Other isolated space', memberBotIds: ['workbench-worker'] }], instances: [], legacyTasks: [] };
const sourceFiles = ['renderer/openbot-unified-workspace.js', 'renderer/openbot-session-execution-view.js', 'renderer/openbot-thread-workbench.css', 'renderer/index.html', 'src/unified-workspace-service.js'];
const sourceDigest = () => sourceFiles.filter(file => fs.existsSync(path.join(W, file))).map(file => ({ file, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(W, file))).digest('hex') }));
const sourceStart = sourceDigest();
let page, browser, service, op = 0, commandFault = null, detailGate = null, detailFailure = null, artifactRoot = null, artifactFile = null;
const operation = () => 'browser-acceptance-' + (++op);
const ref = x => ({ type: x.type, id: x.id });
const clone = x => structuredClone(x);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (fn, why, ms = 12000) => { const start = Date.now(); while (Date.now() - start < ms) { if (await fn()) return; await sleep(35); } throw Error('Timed out: ' + why); };
const command = (action, input = {}) => service.command({ ...scope, action, operationId: operation(), ...input });
const read = (type, id) => service.read('personal', type, id);
const emit = event => { if (page && !page.isClosed()) page.evaluate(event => window.__listeners?.forEach(listener => listener(event)), event).catch(error => errors.push('event delivery: ' + error.message)); };
const latestRun = thread => service.repository.listEntities({ spaceId: 'personal', type: 'Run' }).filter(run => run.threadId === thread.id).sort((a, b) => service.repository.getHistory({ spaceId: 'personal', ref: ref(a) })[0].revision - service.repository.getHistory({ spaceId: 'personal', ref: ref(b) })[0].revision).at(-1);
const settled = async thread => { const runtime = service.active.get(latestRun(thread)?.id); if (runtime) await runtime.promise; await sleep(50); return latestRun(thread); };
const capture = async name => { const file = path.join(E, name + '.png'); await page.screenshot({ path: file, animations: 'disabled' }); screenshots.push(file); return file; };
const check = async (name, fn) => { try { await fn(); reports.push({ name, ok: true }); console.log('PASS ' + name); } catch (error) { reports.push({ name, ok: false, error: error.stack }); await capture('failure-' + reports.length).catch(() => {}); fs.writeFileSync(path.join(E, 'failure-' + reports.length + '.html'), await page.content()); console.error('FAIL ' + name + ': ' + error.stack); } };
const open = async entity => { await page.evaluate(entity => window.controller.open({ type: entity.type, id: entity.id }), entity); await page.locator('.ouw-page[data-ouw-page="' + entity.type + ':' + entity.id + '"]:visible').waitFor(); await until(async () => !(await page.locator('.ouw-page:visible .ouw-loading').count()), 'page loaded'); };
const refresh = async () => { await page.evaluate(() => controller.refresh()); await sleep(120); };
const review = () => page.locator('[data-uw-thread-complete]:visible');
const output = () => page.locator('.ouw-message[data-uw-thread-result]:visible');

async function setupPage(lang = 'en', width = 1440, dark = false) {
  if (page) await page.close();
  page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: dark ? 'dark' : 'light' });
  page.setDefaultTimeout(7000);
  page.on('pageerror', error => browserErrors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'openbot.test') { externalRequests.push(url.href); return route.abort(); }
    const file = path.resolve(W, 'renderer', '.' + decodeURIComponent(url.pathname));
    if (file.startsWith(path.join(W, 'renderer') + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
    return route.abort();
  });
  await page.exposeBinding('__hostCall', async (_, method, input) => {
    requests.push({ method, input: clone(input), at: Date.now() });
    try {
      if (method === 'detail') {
        if (detailFailure && input.ref?.type === detailFailure.type && input.ref?.id === detailFailure.id) return { ok: false, spaceId: input.spaceId, scopeRevision: input.scopeRevision, code: 'UW_FORBIDDEN', message: 'Controlled authoritative task read unavailable' };
        const result = await service.detail(input);
        if (detailGate && detailGate.type === input.ref?.type && (!detailGate.id || detailGate.id === input.ref.id)) {
          const gate = detailGate; detailGate = null; gate.started = true; await gate.promise;
        }
        return result;
      }
      if (method === 'preview') return { ok: true, spaceId: input.spaceId, scopeRevision: input.scopeRevision, ...await service.files.preview(input) };
      if (method === 'resolve') return { ok: true, spaceId: input.spaceId, scopeRevision: input.scopeRevision, ...await service.files.resolve(input) };
      if (method === 'participation') return { ok: true, spaceId: input.spaceId, scopeRevision: input.scopeRevision, ...await service.fileParticipation(input) };
      if (method === 'state') return service.state(input);
      if (method === 'preferences') return { ok: true, ...input };
      if (method === 'stop') return service.command({ ...input, action: 'cancelRun' });
      if (method === 'command') {
        const fault = commandFault;
        if (fault && input.action === fault.action) {
          commandFault = null;
          if (fault.before) fault.before(input);
          if (fault.commit) service.command(input);
          return { ok: false, spaceId: input.spaceId, scopeRevision: input.scopeRevision, code: fault.code || 'UW_COMMIT_UNCERTAIN', message: fault.message || 'Controlled uncertain host receipt', unknownOutcome: true };
        }
        return await service.command(input);
      }
      throw Error('Unsupported isolated host method ' + method);
    } catch (error) { return { ok: false, spaceId: input.spaceId, scopeRevision: input.scopeRevision, code: error.code || 'HOST_ERROR', message: error.message }; }
  });
  const html = fs.readFileSync(path.join(W, 'renderer/index.html'), 'utf8');
  const nativeBody = html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  await page.setContent('<base href="http://openbot.test/">' + html.match(/<style\b[^>]*>[\s\S]*?<\/style>/i)[0] + nativeBody);
  for (const m of html.matchAll(/<link[^>]+href="([^"]+\.css)"/g)) { const file = path.join(W, 'renderer', m[1]); if (fs.existsSync(file)) await page.addStyleTag({ path: file }); }
  await page.addScriptTag({ path: path.join(W, 'renderer/openbot-markdown.js') });
  await page.addScriptTag({ path: path.join(W, 'renderer/openbot-session-execution-view.js') });
  await page.addScriptTag({ path: path.join(W, 'renderer/openbot-unified-workspace.js') });
  await page.evaluate(({ lang, scope, version }) => {
    document.documentElement.lang = lang;
    document.querySelector('#app-ver').textContent = 'v' + version;
    document.body.classList.add('desktop');
    const sidebar = document.querySelector('#sidebar');
    sidebar.style.width = '212px'; sidebar.style.minWidth = '212px'; sidebar.style.maxWidth = '212px';
    document.querySelectorAll('[data-i18n-zh]').forEach(node => { const text = node.getAttribute('data-i18n-' + lang); if (text !== null) node.textContent = text; });
    document.querySelectorAll('[data-i18n-aria-label-zh]').forEach(node => { const text = node.getAttribute('data-i18n-aria-label-' + lang); if (text !== null) node.setAttribute('aria-label', text); });
    window.OpenBotI18n = { t: (zh, en) => lang === 'zh' ? zh : en };
    window.__scope = scope;
    window.__listeners = [];
    const bridge = {
      unifiedWorkspaceState: input => __hostCall('state', input),
      unifiedWorkspaceDetail: input => __hostCall('detail', input),
      unifiedWorkspaceCommand: input => __hostCall('command', input),
      unifiedWorkspaceStop: input => __hostCall('stop', input),
      unifiedWorkspacePreferences: input => __hostCall('preferences', input),
      unifiedWorkspacePreview: input => __hostCall('preview', input),
      unifiedWorkspaceResolveFile: input => __hostCall('resolve', input),
      unifiedWorkspaceFileParticipation: input => __hostCall('participation', input),
      onUnifiedWorkspaceChanged: listener => { __listeners.push(listener); return () => { window.__listeners = __listeners.filter(x => x !== listener); }; }
    };
    window.controller = OpenBotUnifiedWorkspace.init({ sidebarMount: document.querySelector('[data-openbot-unified-workspace-sidebar]'), contentMount: document.querySelector('[data-openbot-unified-workspace-content]'), getScope: () => __scope, bridge,
      onViewChange: view => { document.body.dataset.ouwView = view; },
      showLegacyContent: visible => { document.body.classList.toggle('ouw-detail-open', !visible); if (!visible) { document.querySelector('#workspace').classList.remove('hidden'); document.querySelector('#empty-state').classList.add('hidden'); } }
    });
  }, { lang, scope, version: require('../package.json').version });
  await page.locator('.ouw-switcher-tab').first().waitFor();
  await refresh();
  await page.evaluate(() => { controller.setView('projects'); });
}

(async () => {
  service = new UnifiedWorkspaceService({ dir: path.join(profile, 'workspace'), getSnapshot: () => clone(snapshot), getBot: ({ botId }) => clone(snapshot.bots.find(x => x.id === botId)), getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'isolated-controlled-cli', hostId: 'local', transport: 'cli', configIdentity: 'controlled-binding-1', requestedModel: 'requested-only', resolvedModel: 'fixture-resolved', spec: { cli: {} } }),
    execute: async input => {
      input.beforeExecute();
      executorCalls.push({ threadId: input.thread.id, runId: input.runId, taskId: input.taskId, messages: clone(input.messages) });
      await input.onSession({ transport: 'cli', sessionId: null, sessionMode: 'oneshot' }); input.onDispatch();
      const last = input.messages.filter(m => m.role === 'user').at(-1)?.content || '';
      if (String(last).includes('FAIL_BEFORE_RESULT')) throw Object.assign(Error('Controlled result unavailable after dispatch'), { code: 'ISOLATED_FAILURE' });
      return new Promise((resolve, reject) => {
        pending.set(input.runId, { resolve: text => { pending.delete(input.runId); resolve({ text, transport: 'cli', sessionId: null, sessionMode: 'oneshot' }); } });
        input.signal.addEventListener('abort', () => { pending.delete(input.runId); reject(Object.assign(Error('Stopped by owner'), { code: 'ABORTED' })); }, { once: true });
      });
    }, onChanged: emit, fileOptions: { watch: false, rescanIntervalMs: 60000 } });
  await service.files.ready(); service.state(scope);
  const owner = service.botReference('personal', 'workbench-worker');
  const task = command('createTask', { ownerBotRef: owner, goal: 'Prepare a verifiable migration plan · 交付可核对的迁移计划', acceptanceCriteria: 'Keep the exact source; explain rollback; never infer generated files.' }).entity;
  const thread = command('createThread', { botRef: owner, taskId: task.id, title: 'Migration plan · Exact workbench thread' }).entity;
  const otherThread = command('createThread', { botRef: owner, title: 'Independent draft preservation thread' }).entity;
  browser = await playwright.chromium.launch({ executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--disable-background-networking'], chromiumSandbox: true });
  await setupPage();

  await check('open exact Thread from rendered Sessions navigation; associated task goal and criteria', async () => {
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    const item = page.getByRole('button', { name: new RegExp('Migration plan · Exact workbench thread') }).first();
    await item.click();
    await page.locator('.ouw-composer-input:visible').waitFor();
    assert.equal(await page.evaluate(() => controller.getState().currentRef.id), thread.id);
    await until(async () => (await page.locator('.ouw-page:visible').innerText()).includes(task.acceptanceCriteria), 'fresh associated task');
    assert((await page.locator('.ouw-page:visible').innerText()).includes(task.goal));
    assert.equal(await review().count(), 0);
    await capture('01-thread-ready');
  });
  await check('send uses exact Thread; running stop visible; busy dispatch prevented by real host', async () => {
    await page.locator('.ouw-composer-input').fill('Draft the migration plan from the exact thread.');
    await page.locator('[data-ouw-thread-send]').click();
    await until(() => !!latestRun(thread) && pending.has(latestRun(thread).id), 'executor running');
    await page.locator('[data-ouw-thread-stop]:visible').waitFor();
    const run = latestRun(thread); assert.equal(run.status, 'running'); assert.equal(run.threadId, thread.id); assert.equal(run.taskRef.id, task.id);
    assert.throws(() => command('sendThread', { threadId: thread.id, text: 'Must not enter another run while busy' }), e => e.code === 'UW_THREAD_BUSY');
    assert.equal(await review().count(), 0);
    await capture('02-thread-running-stop');
  });
  await check('done exact bot output remains awaiting review; later unrelated bot text cannot own result', async () => {
    const run = latestRun(thread); pending.get(run.id).resolve('Verified migration plan\n\n1. Preserve source identities.\n2. Check rollback before replacement.\n\nNo generated files are claimed.');
    await settled(thread);
    service.transcripts.append({ ...scope, threadId: thread.id, operationId: operation(), messages: [{ id: 'unrelated-later-output', role: 'bot', text: 'UNRELATED LATER BOT TEXT', ts: Date.now(), runId: run.id }] });
    service.changed('personal');
    await until(async () => (await review().count()) === 1, 'explicit completion control');
    assert.equal(read('WorkTask', task.id).status, 'awaiting_review');
    const actual = read('Run', run.id); assert.equal(actual.status, 'done');
    const associated = page.locator('[data-uw-thread-result="' + run.id + '"]');
    await associated.waitFor({ state: 'visible' });
    assert.equal(await associated.count(), 1, 'exact output article ' + run.id + ' DOM=' + await page.locator('.uw-thread-delivery').evaluateAll(nodes => nodes.map(node => node.outerHTML)));
    assert((await associated.innerText()).includes('Verified migration plan'));
    assert(!(await associated.innerText()).includes('UNRELATED LATER BOT TEXT'));
    assert.equal(requests.filter(x => x.input?.action === 'updateTask' && x.input.patch?.status === 'completed').length, 0);
    await capture('03-thread-awaiting-review');
  });
  await check('explicit completion uses fresh task revision, then correction focuses same composer without dispatch', async () => {
    const before = executorCalls.length;
    await review().click();
    await page.locator('[data-uw-thread-complete-confirm]:visible').waitFor();
    await capture('03b-completion-confirmation');
    await page.locator('[data-uw-thread-complete-confirm]:visible').click();
    await until(() => read('WorkTask', task.id).status === 'completed', 'task explicit completion');
    const completed = requests.filter(x => x.input?.action === 'updateTask' && x.input.patch?.status === 'completed').at(-1);
    assert.equal(completed.input.id, task.id); assert(Number.isInteger(completed.input.expectedRevision));
    assert.deepEqual(Object.keys(completed.input.patch), ['status']);
    assert.equal(completed.input.expectedRunId, latestRun(thread).id);
    assert.equal(completed.input.expectedOutputMessageId, latestRun(thread).outputMessageId);
    assert.equal(executorCalls.length, before);
    const correction = page.locator('[data-uw-thread-revise]:visible').last();
    await correction.click();
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'ouw-composer-input');
    assert.equal(await page.locator('.ouw-composer-host').getAttribute('data-ouw-thread-id'), thread.id);
    assert.equal(executorCalls.length, before);
    await page.locator('.ouw-composer-input').fill('Add an explicit rollback decision and revise this same thread.');
    await page.locator('[data-ouw-thread-send]').click();
    await until(() => executorCalls.length === before + 1, 'second run');
    const run = latestRun(thread); assert.equal(run.threadId, thread.id);
    pending.get(run.id).resolve('## Revised migration plan\n\nRollback decision: retain the original source until all identity checks pass.\n\n- Check exact source\n- Keep rollback evidence\n\n1. Preserve `source-id`\n2. Confirm rollback\n\n| Check | Outcome |\n| --- | --- |\n| Identity | Confirmed |\n| Rollback | Retained |\n\n```text\n' + 'explicit-source-reference-'.repeat(15) + '\n```\n\n<script>window.BAD_SCRIPT=true</script>\n[Unsafe](javascript:alert(1))');
    await settled(thread); await until(async () => (await review().count()) === 1, 'second review');
    assert.equal(read('WorkTask', task.id).status, 'awaiting_review');
    assert.equal((await service.detail({ ...scope, ref: ref(thread) })).runs.length, 2);
  });

  // More failure/scope cases below are independent of provider implementation.
  await check('draft remains on exact Thread through evidence navigation and asynchronous refresh', async () => {
    const text = 'UNSENT correction · 保留草稿\n' + 'Long context '.repeat(24);
    await page.locator('.ouw-composer-input').fill(text);
    await page.locator('.ouw-composer-input').evaluate(input => input.setSelectionRange(8, 21));
    await open(otherThread); await open(thread);
    await until(async () => await page.locator('.ouw-composer-input').inputValue() === text, 'original draft restored');
    await refresh();
    assert.equal(await page.locator('.ouw-composer-input').inputValue(), text);
    const stored = service.transcripts.read({ ...scope, threadId: thread.id });
    assert.equal(stored.drafts.text.text, text);
  });

  async function completedFixture(name) {
    const t = command('createTask', { ownerBotRef: owner, goal: name, acceptanceCriteria: 'Exact original output and owner decision.' }).entity;
    const th = command('createThread', { botRef: owner, taskId: t.id, title: name + ' thread' }).entity;
    const receipt = command('sendThread', { threadId: th.id, text: 'Controlled fixture for ' + name });
    await until(() => pending.has(receipt.runId), name + ' executor');
    pending.get(receipt.runId).resolve('## Exact saved output\n\n- First verified step\n- Second verified step\n\n<script>window.BAD_SCRIPT=true</script>\n[unsafe](javascript:alert(1))');
    await settled(th); await refresh(); await open(th);
    await until(async () => (await review().count()) === 1, name + ' eligible review');
    return { task: t, thread: th, run: read('Run', receipt.runId) };
  }

  await check('rendered Stop cancels actual running executor and does not mark task complete', async () => {
    const th = command('createThread', { botRef: owner, title: 'Stop acceptance thread' }).entity;
    await refresh(); await open(th);
    await page.locator('.ouw-composer-input').fill('Wait for owner Stop.');
    await page.locator('[data-ouw-thread-send]').click();
    await until(() => pending.has(latestRun(th)?.id), 'stop executor');
    await page.locator('[data-ouw-thread-stop]:visible').click();
    await settled(th); await refresh();
    assert.equal(latestRun(th).status, 'canceled');
    assert.equal(await review().count(), 0);
    await page.locator('.uw-thread-progress[data-state="unknown"],.uw-thread-progress[data-state="canceled"]').waitFor();
    assert.equal(latestRun(th).outcomeUnknown, true, 'post-dispatch cancel retains uncertainty about side effects');
    await capture('04-stopped');
  });
  await check('queued run exposes Stop; canceled queue never dispatches to executor', async () => {
    const blocker = command('createThread', { botRef: owner, title: 'Queue blocker fixture' }).entity;
    const waiting = command('createThread', { botRef: owner, title: 'Queued owner-controlled work' }).entity;
    const first = command('sendThread', { threadId: blocker.id, text: 'Hold this executor lane' });
    await until(() => pending.has(first.runId), 'blocker executing');
    await refresh(); await open(waiting);
    await page.locator('.ouw-composer-input').fill('Queued instruction, must remain cancellable.');
    await page.locator('[data-ouw-thread-send]').click();
    await until(() => latestRun(waiting)?.status === 'queued', 'queue persisted');
    await page.locator('.uw-thread-progress[data-state="queued"] [data-ouw-thread-stop]:visible').waitFor();
    await capture('05-waiting-queue-stop');
    const queued = latestRun(waiting);
    await page.locator('[data-ouw-thread-stop]:visible').click();
    pending.get(first.runId).resolve('Blocker completed, canceled queued run must not dispatch.');
    await settled(blocker); await settled(waiting); await refresh();
    assert.equal(read('Run', queued.id).status, 'canceled');
    assert(!executorCalls.some(call => call.runId === queued.id));
  });
  await check('missing output, wrong message/run identity, corrupt and unknown results never offer completion', async () => {
    const f = await completedFixture('Output evidence guard');
    const user = service.transcripts.read({ ...scope, threadId: f.thread.id }).messages.find(x => x.role === 'user');
    const variants = [
      ['missing', { outputMessageId: 'absent-exact-output' }],
      ['wrong-role', { outputMessageId: user.id }],
      ['wrong-run', { outputMessageId: 'unrelated-later-output' }],
      ['corrupt', { outputStatus: 'corrupt' }],
      ['output-error', { outputError: { code: 'UW_OUTPUT_MISSING', message: 'Controlled missing output evidence' } }],
      ['unknown', { outcomeUnknown: true }],
      ['needs-review', { status: 'needs_review', outcomeUnknown: true }],
      ['failed', { status: 'failed' }]
    ];
    for (const [name, patch] of variants) {
      const current = read('Run', f.run.id);
      service.put('personal', operation(), { ...fields(f.run), ...patch }, current);
      await refresh(); await open(f.thread); await sleep(90);
      assert.equal(await review().count(), 0, name + ' must not have completion');
      assert.equal(await page.locator('[data-uw-thread-result]:visible').count(), 0, name + ' must not claim a confirmed output');
      if (name === 'missing' || name === 'unknown' || name === 'failed') await capture('guard-' + name);
    }
  });
  await check('team governed and legacy surfaces keep generic completion unavailable and host rejects writes', async () => {
    const f = await completedFixture('Governed team output');
    let current = read('WorkTask', f.task.id);
    service.put('personal', operation(), { ...fields(current), asyncTeam: { fixture: true } }, current);
    await refresh(); await open(f.thread); await sleep(90);
    assert.equal(await review().count(), 0);
    assert.throws(() => command('sendThread', { threadId: f.thread.id, text: 'disallowed' }), error => error.code === 'UW_TEAM_COORDINATOR_REQUIRED');
    assert.throws(() => command('updateTask', { id: f.task.id, expectedRevision: read('WorkTask', f.task.id).revision, patch: { status: 'completed' } }), error => error.code === 'UW_TEAM_COORDINATOR_REQUIRED');
    snapshot.legacyTasks.push({ id: 'legacy-browser-fixture', botId: 'workbench-worker', status: 'done', title: 'Legacy original-store task', reply: 'Retained original output' });
    const state = service.state(scope); const legacy = state.threads.find(x => x.kind === 'legacy-task' && x.title === 'Legacy original-store task');
    assert(legacy, 'real legacy projection must exist'); await refresh(); await open(legacy); await sleep(90);
    assert.equal(await review().count(), 0);
    assert.equal(await page.locator('.ouw-composer-input:visible').count(), 0);
    assert.throws(() => command('sendThread', { threadId: legacy.id, text: 'disallowed' }), error => error.code === 'UW_LEGACY_NAVIGATION');
  });
  await check('stale criteria while completion confirmation is open blocks write and requires another review', async () => {
    const f = await completedFixture('CAS review');
    await review().click();
    await page.locator('[data-uw-thread-complete-confirm]:visible').waitFor();
    const count = requests.filter(x => x.input?.action === 'updateTask').length;
    const current = read('WorkTask', f.task.id);
    command('updateTask', { id: current.id, expectedRevision: current.revision, patch: { acceptanceCriteria: 'CHANGED criteria require a fresh owner review.' } });
    await page.locator('[data-uw-thread-complete-confirm]:visible').click();
    await until(async () => (await page.locator('.uw-thread-completion-status:visible').innerText()).includes('changed'), 'stale review rejection');
    assert.equal(read('WorkTask', current.id).status, 'awaiting_review');
    assert.equal(requests.filter(x => x.input?.action === 'updateTask').length, count);
    await capture('06-stale-review-error');
  });
  await check('late completion detail cannot migrate to another Thread or overwrite its draft', async () => {
    const f = await completedFixture('Delayed completion detail');
    let release; detailGate = { type: 'WorkTask', id: f.task.id, promise: new Promise(resolve => { release = resolve; }) };
    const gate = detailGate;
    await review().click(); await until(() => gate.started, 'completion task read gated');
    await open(otherThread);
    await page.locator('.ouw-composer-input').fill('OTHER_THREAD_UNSENT_DRAFT');
    release(); await sleep(200);
    assert.equal(await page.evaluate(() => controller.getState().currentRef.id), otherThread.id);
    assert.equal(await page.locator('.ouw-composer-input').inputValue(), 'OTHER_THREAD_UNSENT_DRAFT');
    assert.equal(await page.locator('[data-uw-thread-complete-confirm]:visible').count(), 0);
    assert.equal(read('WorkTask', f.task.id).status, 'awaiting_review');
  });
  await check('late old-scope completion read cannot render confirmation or dispatch a cross-space update', async () => {
    const f = await completedFixture('Scope guarded review');
    let release; detailGate = { type: 'WorkTask', id: f.task.id, promise: new Promise(resolve => { release = resolve; }) };
    const gate = detailGate, before = requests.filter(x => x.input?.action === 'updateTask').length;
    await review().click(); await until(() => gate.started, 'old scope detail gated');
    await page.evaluate(() => { __scope = { spaceId: 'other-space', scopeRevision: 2 }; controller.handleScopeChange(); });
    release(); await sleep(250);
    assert.equal(await page.evaluate(() => controller.getState().scope.spaceId), 'other-space');
    assert.equal(await page.locator('[data-uw-thread-complete-confirm]:visible').count(), 0);
    assert.equal(requests.filter(x => x.input?.action === 'updateTask').length, before);
    assert.equal(read('WorkTask', f.task.id).status, 'awaiting_review');
    await page.evaluate(scope => { __scope = scope; controller.handleScopeChange(); }, scope); await refresh();
  });
  await check('fresh task read failure hides stale snapshot eligibility and recovers only after authoritative read succeeds', async () => {
    const f = await completedFixture('Authoritative task read guard');
    detailFailure = { type: 'WorkTask', id: f.task.id };
    await refresh(); await open(f.thread);
    await page.locator('.uw-thread-task-error[role="alert"]:visible').waitFor();
    assert.equal(await review().count(), 0);
    assert.equal(await page.locator('.uw-thread-task-goal:visible').count(), 0);
    assert.equal(read('WorkTask', f.task.id).status, 'awaiting_review');
    await capture('task-authority-read-error');
    detailFailure = null; await refresh(); await open(f.thread);
    await until(async () => await review().count() === 1, 'eligibility after successful task read');
  });
  await check('a newer sibling Thread run and its unknown outcome block completion on an older visible output', async () => {
    const f = await completedFixture('Cross-thread task review');
    const blocker = command('createThread', { botRef: owner, title: 'Sibling review queue blocker' }).entity;
    const blocking = command('sendThread', { threadId: blocker.id, text: 'Hold the owner lane so the task remains awaiting review while its sibling queues.' });
    await until(() => pending.has(blocking.runId), 'sibling lane blocked');
    const sibling = command('createThread', { botRef: owner, taskId: f.task.id, title: 'Newer sibling run for the same exact task' }).entity;
    const receipt = command('sendThread', { threadId: sibling.id, text: 'A newer sibling run supersedes the older review target.' });
    assert.equal(read('Run', receipt.runId).status, 'queued');
    assert.equal(read('WorkTask', f.task.id).status, 'awaiting_review', 'the queued sibling does not bump the task lifecycle yet');
    await refresh(); await open(f.thread); await sleep(100);
    assert.equal(await review().count(), 0, 'queued sibling run must block earlier output review even while task is awaiting_review');
    pending.get(blocking.runId).resolve('Owner lane released.'); await settled(blocker);
    await until(() => pending.has(receipt.runId), 'newer sibling executing');
    command('cancelRun', { runId: receipt.runId }); await settled(sibling);
    assert.equal(read('Run', receipt.runId).outcomeUnknown, true);
    const current = read('WorkTask', f.task.id);
    command('updateTask', { id: current.id, expectedRevision: current.revision, patch: { status: 'awaiting_review' } });
    await refresh(); await open(f.thread); await sleep(100);
    assert.equal(await review().count(), 0, 'unknown sibling outcome must block earlier output review even after a manual status change');
  });
  await check('unknown completion receipt stays locked through re-render/navigation and readback never replays write', async () => {
    const f = await completedFixture('Unknown completion receipt');
    await review().click(); await page.locator('[data-uw-thread-complete-confirm]:visible').waitFor();
    commandFault = { action: 'updateTask', commit: false };
    const before = requests.filter(x => x.input?.action === 'updateTask').length;
    await page.locator('[data-uw-thread-complete-confirm]:visible').click();
    await page.locator('[data-uw-thread-complete-readback]:visible').waitFor();
    assert(await review().isDisabled());
    await refresh(); await open(otherThread); await open(f.thread);
    await page.locator('[data-uw-thread-complete-readback]:visible').click(); await sleep(200);
    assert(await review().isDisabled());
    assert.equal(requests.filter(x => x.input?.action === 'updateTask').length, before + 1);
    assert.equal(read('WorkTask', f.task.id).status, 'awaiting_review');
    await capture('07-unknown-completion-locked');
  });
  await check('execution details summary supports keyboard toggle, retains focus and disclosure after refresh', async () => {
    await open(thread);
    const details = page.locator('[data-uw-thread-technical]:visible');
    const summary = details.locator('summary').first();
    assert.equal(await details.getAttribute('open'), null);
    await summary.focus(); await page.keyboard.press('Enter');
    await until(async () => (await details.getAttribute('open')) !== null, 'details opened with Enter');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'SUMMARY');
    await refresh();
    assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-uw-thread-focus="technical"]')), true, 'refresh must preserve the real focused technical summary');
    assert.notEqual(await details.getAttribute('open'), null);
    await summary.focus(); await page.keyboard.press('Enter');
    await until(async () => (await details.getAttribute('open')) === null, 'details closed with Enter');
  });
  await check('production markdown renders safe structure without executable HTML or unsafe link', async () => {
    const f = await completedFixture('Safe rich output');
    const result = page.locator('[data-uw-thread-result="' + f.run.id + '"] .uw-thread-markdown');
    assert.equal(await result.getByRole('heading', { level: 2 }).count(), 1);
    assert.equal(await result.locator('li').count(), 2);
    assert.equal(await result.locator('script').count(), 0);
    assert.equal(await result.locator('a[href^="javascript:"]').count(), 0);
    assert.equal(await page.evaluate(() => window.BAD_SCRIPT), undefined);
    await result.scrollIntoViewIfNeeded(); await capture('safe-rich-output');
  });
  await check('View task reaches the existing manually attested FileRef relation without inferring a file writer', async () => {
    const ownedRoot = path.join(profile, 'owned-files'); fs.mkdirSync(ownedRoot);
    fs.writeFileSync(path.join(ownedRoot, 'confirmed-migration-plan.txt'), 'OWNER_CONFIRMED_ARTIFACT');
    const root = service.bindRoot({ ...scope, operationId: operation() }, ownedRoot).entity;
    await service.files.startIndex({ ...scope, rootId: root.id });
    const hit = (await service.files.search({ ...scope, rootId: root.id, queryId: operation(), query: 'OWNER_CONFIRMED_ARTIFACT', kind: 'content' })).items[0];
    assert(hit, 'file worker should return an exact indexed owned file');
    const receipt = await command('attachArtifact', { taskId: task.id, rootId: root.id, fileId: hit.fileId, revision: hit.revision });
    artifactRoot = root; artifactFile = receipt.entity;
    assert.equal(receipt.relation.evidence.kind, 'manual_attestation');
    assert.equal(receipt.relation.evidence.attribution, 'owner-confirmed-deliverable; actual-file-writer-not-inferred');
    await refresh(); await open(thread);
    const directFile = page.locator('[data-uw-thread-file="' + hit.fileId + '"]:visible');
    await directFile.waitFor();
    assert.equal(await page.locator('[data-uw-thread-files]:visible').getAttribute('data-uw-thread-files'), task.id);
    await directFile.click();
    await page.locator('.ouw-file-content:visible').waitFor();
    assert((await page.locator('.ouw-file-content:visible').innerText()).includes('OWNER_CONFIRMED_ARTIFACT'));
    assert.equal(await page.evaluate(() => controller.getState().currentRef.id), hit.fileId);
    await capture('08a-exact-file-preview');
    await open(thread);
    await page.locator('[data-uw-thread-view-task]:visible').last().click();
    await page.locator('.ouw-page[data-ouw-page="WorkTask:' + task.id + '"]:visible').waitFor();
    await page.locator('[data-ouw-relation-predicate="file_produced_by_task"][data-ouw-relation-target="FileRef:' + hit.fileId + '"]:visible').waitFor();
    assert((await page.locator('.ouw-page:visible').innerText()).includes('manual_attestation'));
    assert.equal(service.repository.queryRelations({ spaceId: 'personal', predicate: 'run_modifies_file' }).length, 0);
    await capture('08-task-existing-file-evidence');
  });

  for (const lang of ['zh', 'en']) for (const width of [1440, 980]) for (const dark of [false, true]) {
    await check('screenshot ' + [lang, width, dark ? 'dark' : 'light'].join('-'), async () => {
      await setupPage(lang, width, dark); await open(thread);
      await until(async () => (await page.locator('.ouw-page:visible').innerText()).includes(task.acceptanceCriteria), 'task for screenshot');
      await page.locator('.uw-thread-task-goal:visible').scrollIntoViewIfNeeded();
      const geometry = await page.evaluate(() => {
        const box = selector => { const node = document.querySelector(selector); const b = node.getBoundingClientRect(); return { x:b.x, y:b.y, width:b.width, height:b.height, viewport: b.right > 0 && b.bottom > 0 && b.left < innerWidth && b.top < innerHeight }; };
        return { sidebar: box('#sidebar'), main: box('#main'), right: box('#config-panel'), task: box('.ouw-page:not([hidden]) .uw-thread-task-goal'), progress: box('.ouw-page:not([hidden]) .uw-thread-progress'), message: box('.ouw-page:not([hidden]) .ouw-message-list'), composer: box('.ouw-composer-host') };
      });
      fs.writeFileSync(path.join(E, 'geometry-' + [lang, width, dark ? 'dark' : 'light'].join('-') + '.json'), JSON.stringify(geometry, null, 2));
      assert.equal(Math.round(geometry.sidebar.width), 212);
      assert(geometry.task.viewport && geometry.task.width >= 300 && geometry.task.height >= 16, 'task heading must be readable inside the viewport');
      assert(geometry.progress.viewport && geometry.message.viewport && geometry.composer.viewport, 'task progress, conversation and composer must intersect the viewport');
      assert(geometry.main.x >= 212 && geometry.right.x < width && geometry.right.width > 0, 'native main and right boundaries must fit the window');
      const overflow = await page.evaluate(() => ({ document: document.documentElement.scrollWidth > innerWidth + 1, content: document.querySelector('.ouw-content').scrollWidth > document.querySelector('.ouw-content').clientWidth + 1 }));
      assert.deepEqual(overflow, { document: false, content: false });
      await capture('review-' + [lang, width, dark ? 'dark' : 'light'].join('-'));
      await page.locator('[data-uw-thread-result]:visible').last().scrollIntoViewIfNeeded();
      assert.equal(await page.locator('.ouw-page:visible .uw-thread-markdown pre').count(), 1);
      assert.equal(await page.locator('.ouw-page:visible .uw-thread-markdown table').count(), 1);
      await capture('result-' + [lang, width, dark ? 'dark' : 'light'].join('-'));
      if ((lang === 'zh' && width === 1440 && !dark) || (lang === 'en' && width === 980 && dark)) {
        await review().click();
        await page.locator('[data-uw-thread-complete-confirm]:visible').waitFor();
        await capture('confirmation-' + [lang, width, dark ? 'dark' : 'light'].join('-'));
        await page.locator('[data-uw-thread-complete-cancel]:visible').click();
        assert.equal(read('WorkTask', task.id).status, 'awaiting_review');
      }
    });
  }
  await check('revoked root removes previously attested FileRef from Thread without using a stale relation cache', async () => {
    assert(artifactRoot && artifactFile, 'owned artifact fixture should exist');
    command('revokeRoot', { rootId: artifactRoot.id });
    await refresh(); await open(thread);
    await until(async () => await page.locator('[data-uw-thread-file="' + artifactFile.id + '"]:visible').count() === 0, 'revoked file removed');
    assert.equal(await page.locator('[data-uw-thread-files]:visible').count(), 0);
    assert(!(await page.locator('.ouw-page:visible').innerText()).includes('OWNER_CONFIRMED_ARTIFACT'));
  });
})().catch(error => { errors.push(error.stack); console.error(error); }).finally(async () => {
  if (page && !page.isClosed()) await capture('final-state').catch(() => {});
  if (service) await service.close();
  if (browser) await browser.close();
  const source = sourceDigest();
  const sourceUnchanged = JSON.stringify(sourceStart) === JSON.stringify(source);
  const result = { ok: sourceUnchanged && reports.length > 0 && reports.every(r => r.ok) && !errors.length && !browserErrors.length && !externalRequests.length, scope: 'source production controller in the full static native index body with actual isolated service/stores; native lifecycle scripts removed, deterministic executor, headless Chrome; not native/package/all-App acceptance', profile, reports, passed: reports.filter(r => r.ok).length, failed: reports.filter(r => !r.ok).length, screenshots, errors, browserErrors, externalRequests, executorCalls, requests, sourceStart, sourceUnchanged, source };
  fs.writeFileSync(path.join(E, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ ok: result.ok, passed: result.passed, failed: result.failed, evidence: E }));
  if (!result.ok) process.exitCode = 1;
});
