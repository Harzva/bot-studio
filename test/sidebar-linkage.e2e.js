'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const W = path.resolve(__dirname, '..');
const ROOT = path.resolve(process.env.OPENBOT_LINKAGE_EVIDENCE || path.join(W, '../evidence'));
const E = path.resolve(process.argv[2] || path.join(ROOT, 'ui-initial'));
assert(E.startsWith(ROOT + path.sep), 'evidence must stay in the owned candidate');
const diskInfo = execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/SanDisk']);
const disk = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: diskInfo }).toString());
assert.equal(disk.VolumeUUID, 'D7B5671D-0661-4446-8AEF-08F7345F662B');
assert.equal(disk.FilesystemType, 'apfs');
assert(!fs.existsSync(E), 'Use a fresh evidence directory');
fs.mkdirSync(E, { recursive: true, mode: 0o700 });
const tmpRoot = path.join(E, 'tmp');
fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
process.env.TMPDIR = tmpRoot;
const profile = fs.mkdtempSync(path.join(tmpRoot, 'profile-'));
const playwright = require(path.join(W, 'node_modules/playwright-core'));
const { UnifiedWorkspaceService } = require(path.join(W, 'src/unified-workspace-service'));
const jarvisOnly = process.env.OPENBOT_JARVIS_ATTENTION_ONLY === '1';
const scope = { spaceId: 'personal', scopeRevision: 1 };
const secondScope = { spaceId: 'isolated-attention-team', scopeRevision: 2 };
const snapshot = { bots: [
  { id: 'session-owner', name: 'Lighthouse', persona: '', memory: {}, skills: [], files: [] },
  { id: 'session-helper', name: 'Tern', persona: '', memory: {}, skills: [], files: [] }
], spaces: [{ id: secondScope.spaceId, name: 'Isolated team', memberBotIds: ['session-owner'] }], instances: [], legacyTasks: [] };
const clone = value => structuredClone(value);
const operations = [];
let operationN = 0;
const operation = () => 'session-ui-' + (++operationN);
let service, browser, page, holdNextState = false, releaseHeldState = null, holdDetailId = '', releaseHeldDetail = null;
const reports = [], screenshots = [], browserErrors = [], externalRequests = [], hostCalls = [];
const attentionApprovalId = 'approval-jarvis-rehearsal';
let resolveAttentionApproval, attentionApprovalDone, runningChildDone, runningChildDispatched, relayWorkspaceEvent;
const addScreenshot = async name => {
  const filename = path.join(E, name + '.png');
  await page.screenshot({ path: filename, animations: 'disabled', fullPage: false });
  screenshots.push(filename);
  return filename;
};
const check = async (name, fn) => {
  try { await fn(); reports.push({ name, ok: true }); console.log('PASS ' + name); }
  catch (error) {
    reports.push({ name, ok: false, error: error.stack });
    if (page && !page.isClosed()) await addScreenshot('failure-' + reports.length).catch(() => {});
    console.error('FAIL ' + name + ': ' + error.message);
  }
};
const waitFor = async (fn, label, timeout = 10000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await fn()) return;
    await new Promise(resolve => setTimeout(resolve, 35));
  }
  throw new Error('Timed out: ' + label);
};
const ref = entity => ({ type: entity.type, id: entity.id });
const runCommand = (action, data = {}) => service.command({ ...scope, action, operationId: operation(), ...data });
const readEntity = (type, id) => service.read('personal', type, id);
const sendRun = async (thread, text) => {
  const receipt = runCommand('sendThread', { threadId: thread.id, text });
  const runtime = service.active.get(receipt.runId);
  if (runtime) await runtime.promise;
  return readEntity('Run', receipt.runId);
};
let mainThread, otherThread, mainTask, runRecords, childTasks, fileRef, extraFileRef, approvalId, linkedRoot, ownershipRelation;
async function seed() {
  const ownerRef = service.botReference('personal', 'session-owner');
  const helperRef = service.botReference('personal', 'session-helper');
  mainTask = runCommand('createTask', { goal: 'Deliver the audit-ready rollout plan', ownerBotRef: ownerRef }).entity;
  mainThread = runCommand('createThread', { title: 'Rollout readiness · session review', taskId: mainTask.id, botRef: ownerRef }).entity;
  otherThread = runCommand('createThread', { title: 'Separate draft to preserve', botRef: ownerRef }).entity;
  const first = await sendRun(mainThread, 'First recorded attempt');
  const failed = await sendRun(mainThread, 'FIXTURE_FAIL_BEFORE_DISPATCH');
  const unknown = await sendRun(mainThread, 'FIXTURE_UNKNOWN_AFTER_DISPATCH');
  const latest = await sendRun(mainThread, 'Verified final result');
  runRecords = { first, failed, unknown, latest };
  for (let index = 0; index < 5; index++) {
    const delegated = runCommand('delegateTask', { taskId: mainTask.id, goal: 'Review workstream ' + (index + 1) + ' and return evidence', assigneeBotRef: helperRef, returnThreadId: mainThread.id });
    const child = delegated.entity;
    const thread = delegated.thread;
    childTasks.push({ task: child, thread });
    if (index === 0) await sendRun(thread, 'First helper attempt');
    await sendRun(thread, 'Helper result ' + (index + 1));
  }
  const actor = ownerRef;
  approvalId = 'approval-session-review-2026-long-reference';
  service.repository.appendActivity({ spaceId: scope.spaceId, operationId: operation(), actorRef: actor,
    event: { action: 'approval_requested', objectRef: ref(runRecords.unknown), runRef: ref(runRecords.unknown), approvalId, evidence: { kind: 'approval', approvalId } } });
  const fileRoot = path.join(profile, 'owned-files');
  fs.mkdirSync(fileRoot, { recursive: true });
  fs.writeFileSync(path.join(fileRoot, 'rollout-checklist.txt'), 'SESSION_FILE_NAVIGATION_FIXTURE');
  fs.writeFileSync(path.join(fileRoot, 'second-result.txt'), 'SECOND_FILE_NAVIGATION_FIXTURE');
  const root = service.bindRoot({ ...scope, operationId: operation() }, fileRoot).entity;
  linkedRoot = root;
  ownershipRelation = runCommand('relate', {subjectRef: ownerRef, predicate: 'bot_owns_root', objectRef: ref(root)}).entity;
  await service.files.startIndex({ ...scope, rootId: root.id });
  const search = await service.files.search({ ...scope, rootId: root.id, queryId: operation(), query: 'SESSION_FILE_NAVIGATION_FIXTURE', kind: 'content' });
  assert(search.items.length > 0, 'fixture file should be indexed');
  fileRef = search.items[0];
  extraFileRef = (await service.files.search({...scope,rootId:root.id,queryId:operation(),query:'SECOND_FILE_NAVIGATION_FIXTURE',kind:'content'})).items[0];
  assert(extraFileRef);
  await runCommand('attachArtifact', { taskId: mainTask.id, rootId: root.id, fileId: fileRef.fileId, revision: fileRef.revision });
  const filler = Array.from({ length: 22 }, (_, index) => ({
    id: 'session-ui-filler-' + String(index + 1).padStart(2, '0'),
    role: index % 2 ? 'bot' : 'user',
    text: 'Conversation history line ' + (index + 1) + ' · ' + 'Context retained for scroll and draft checks. '.repeat(5),
    ts: Date.now() + index
  }));
  service.transcripts.append({ ...scope, threadId: mainThread.id, operationId: operation(), messages: filler });
}
childTasks = [];

async function setupPage(lang, width, dark, jarvis = false) {
  if (page && !page.isClosed()) await page.close();
  page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: dark ? 'dark' : 'light' });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => browserErrors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'openbot.test') { externalRequests.push(url.href); return route.abort(); }
    const file = path.resolve(W, 'renderer', '.' + decodeURIComponent(url.pathname));
    if (file.startsWith(path.join(W, 'renderer') + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      return route.fulfill({ path: file });
    }
    return route.abort();
  });
  await page.exposeBinding('__hostCall', async (_, method, input) => {
    hostCalls.push({ method, input: clone(input) });
    try {
      if (method === 'state') {
        const result = clone(service.state(input));
        if (holdNextState) { holdNextState=false; await new Promise(resolve => {releaseHeldState=resolve;}); }
        return result;
      }
      if (method === 'detail') {
        const result = await service.detail(input);
        if (input.ref.id === holdDetailId) {holdDetailId=''; await new Promise(resolve => {releaseHeldDetail=resolve;});}
        return result;
      }
      if (method === 'command') return await service.command(input);
      if (method === 'stop') return service.command({ ...input, action: 'cancelRun' });
      if (method === 'preferences') return { ok: true, ...input };
      if (method === 'preview') return { ok: true, ...await service.files.preview(input) };
      if (method === 'resolve') return { ok: true, ...await service.files.resolve(input) };
      if (method === 'tree') return { ok: true, ...await service.files.tree(input) };
      if (method === 'participation') return { ok: true, ...await service.fileParticipation(input) };
      throw new Error('Unexpected host method: ' + method);
    } catch (error) {
      return { ok: false, spaceId: input.spaceId, scopeRevision: input.scopeRevision, code: error.code || 'FIXTURE_ERROR', message: error.message };
    }
  });
  const html = fs.readFileSync(path.join(W, 'renderer/index.html'), 'utf8');
  const nativeBody = html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  await page.setContent('<base href="http://openbot.test/">' + html.match(/<style\b[^>]*>[\s\S]*?<\/style>/i)[0] + nativeBody);
  for (const match of html.matchAll(/<link[^>]+href="([^"]+\.css)"/g)) {
    const stylesheet = path.join(W, 'renderer', match[1]);
    if (fs.existsSync(stylesheet)) await page.addStyleTag({ path: stylesheet });
  }
  await page.addScriptTag({ path: path.join(W, 'renderer/openbot-markdown.js') });
  await page.addScriptTag({ path: path.join(W, 'renderer/openbot-session-execution-view.js') });
  await page.addScriptTag({ path: path.join(W, 'renderer/openbot-unified-workspace.js') });
  await page.evaluate(({ lang, dark, scope, jarvis }) => {
    document.documentElement.lang = lang;
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    document.body.classList.add('desktop');
    document.body.dataset.theme = dark ? 'dark' : 'light';
    document.body.dataset.view = 'chat';
    document.body.dataset.botMode = jarvis ? 'jarvis' : 'all';
    if (jarvis) document.body.dataset.jarvisMode = 'true';
    const configPanel = document.querySelector('#config-panel');
    if (configPanel) configPanel.classList.add('collapsed'); // Mirrors renderConfig() with the native default configOpen=false.
    const orgDrawer = document.querySelector('#org-drawer');
    if (orgDrawer) orgDrawer.classList.add('hidden'); // The native first render starts with the organization drawer closed.
    const projectCollaborationShell = { open: false, view: '' };
    function setProjectCollaborationOpen(open) {
      projectCollaborationShell.open = !!open;
      document.body.classList.toggle('opc-native-engineering-open', projectCollaborationShell.open);
      const mount = document.querySelector('#project-collaboration-engineering');
      const entry = document.querySelector('#project-collaboration-entry');
      if (mount) mount.hidden = !projectCollaborationShell.open;
      if (entry) {
        entry.hidden = !projectCollaborationShell.open && projectCollaborationShell.view !== 'projects';
        entry.textContent = projectCollaborationShell.open
          ? window.OpenBotI18n.t('返回工程视图', 'Back to projects')
          : window.OpenBotI18n.t('工程协作', 'Project collaboration');
      }
      if (projectCollaborationShell.open) {
        document.querySelector('#workspace')?.classList.remove('hidden');
        document.querySelector('#empty-state')?.classList.add('hidden');
      }
    }
    const sidebar = document.querySelector('#sidebar');
    sidebar.style.width = '212px'; sidebar.style.minWidth = '212px'; sidebar.style.maxWidth = '212px';
    document.querySelectorAll('[data-i18n-zh]').forEach(node => {
      const value = node.getAttribute('data-i18n-' + lang);
      if (value !== null) node.textContent = value;
    });
    document.querySelectorAll('[data-i18n-aria-label-zh]').forEach(node => {
      const value = node.getAttribute('data-i18n-aria-label-' + lang);
      if (value !== null) node.setAttribute('aria-label', value);
    });
    window.OpenBotI18n = { t: (zh, en) => lang === 'zh' ? zh : en };
    window.__scope = scope;
    window.__listeners = [];
    window.__detailSettled = [];
    window.__legacyState = {};
    const bridge = {
      unifiedWorkspaceTree: input => __hostCall('tree', input),
      unifiedWorkspaceState: input => __hostCall('state', input),
      unifiedWorkspaceDetail: input => __hostCall('detail', input).then(result => {__detailSettled.push(input.ref.id);return result;}),
      unifiedWorkspaceCommand: input => __hostCall('command', input),
      unifiedWorkspaceStop: input => __hostCall('stop', input),
      unifiedWorkspacePreferences: input => __hostCall('preferences', input),
      unifiedWorkspacePreview: input => __hostCall('preview', input),
      unifiedWorkspaceResolveFile: input => __hostCall('resolve', input),
      unifiedWorkspaceFileParticipation: input => __hostCall('participation', input),
      onUnifiedWorkspaceChanged: listener => { __listeners.push(listener); return () => {}; }
    };
    window.controller = OpenBotUnifiedWorkspace.init({
      sidebarMount: document.querySelector('[data-openbot-unified-workspace-sidebar]'),
      contentMount: document.querySelector('[data-openbot-unified-workspace-content]'),
      getScope: () => __scope,
      getLegacyState: () => __legacyState,
      bridge,
      onViewChange: view => {
        // Mirror renderer/index.html's onViewChange shell effects. The project
        // collaboration module itself is intentionally absent here, matching
        // syncProjectCollaboration()'s native no-op when that module is absent.
        document.body.dataset.ouwView = view;
        projectCollaborationShell.view = view;
        setProjectCollaborationOpen(false);
        if (configPanel) configPanel.classList.add('collapsed');
      },
      showLegacyContent: visible => {
        document.body.classList.toggle('ouw-detail-open', !visible);
        if (!visible) {
          document.querySelector('#workspace').classList.remove('hidden');
          document.querySelector('#empty-state').classList.add('hidden');
        }
      }
    });
  }, { lang, dark, scope, jarvis });
  await page.locator('.ouw-switcher-tab').first().waitFor({ state: jarvis ? 'attached' : 'visible' });
  await page.evaluate(() => controller.refresh());
  if (!jarvis) await page.evaluate(() => controller.setView('projects'));
}
async function open(entity) {
  await page.evaluate(entity => controller.open({ type: entity.type, id: entity.id }), entity);
  await page.locator('.ouw-page[data-ouw-page="' + entity.type + ':' + entity.id + '"]:visible').waitFor();
  await waitFor(async () => (await page.locator('.ouw-page:visible .ouw-loading').count()) === 0, 'page loaded');
}
async function currentRef() {
  return page.evaluate(() => controller.getState().currentRef);
}
async function captureEightViews() {
  for (const lang of ['zh', 'en']) for (const width of [1440, 980]) for (const dark of [false, true]) {
    await setupPage(lang, width, dark);
    await open(mainThread);
    await page.locator('[data-ouw-session-view="execution"]:visible').evaluate(node => node.click());
    await page.locator('.uw-session-chart-scroll:visible').waitFor();
    const name = 'execution-' + lang + '-' + width + '-' + (dark ? 'dark' : 'light');
    const geometry = await page.evaluate(() => {
      const box = node => {
        if (!node) return null;
        const rect = node.getBoundingClientRect();
        return { x: rect.x, y: rect.y, left: rect.left, right: rect.right, width: rect.width, height: rect.height,
          scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
      };
        const primaryGroup = document.querySelector('.uw-session-task-group');
        const primaryRuns = Array.from(primaryGroup?.querySelectorAll('.uw-session-run-summary') || []).map(node => {
          const rect = node.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
        });
        const shellBox = node => {
          const rect = node.getBoundingClientRect();
          return { x: rect.x, y: rect.y, right: rect.right, width: rect.width, height: rect.height,
            display: getComputedStyle(node).display, hidden: !!node.hidden, className: node.className || '' };
        };
        return {
        viewport: { width: innerWidth, height: innerHeight },
        document: { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth },
        shell: {
          app: shellBox(document.querySelector('#app')),
          main: shellBox(document.querySelector('#main')),
          chatPanel: shellBox(document.querySelector('#chat-panel')),
          configPanel: shellBox(document.querySelector('#config-panel')),
          orgDrawer: shellBox(document.querySelector('#org-drawer')),
          projectCollaborationEntry: shellBox(document.querySelector('#project-collaboration-entry')),
          projectCollaborationEngineering: shellBox(document.querySelector('#project-collaboration-engineering'))
        },
        taskEventsOpen: Array.from(document.querySelectorAll('.uw-session-task-events')).map(node => node.open),
        primaryRunSummaries: primaryRuns,
        content: box(document.querySelector('.ouw-content')),
        pageHost: box(document.querySelector('.ouw-page-host')),
        experience: box(document.querySelector('.uw-session-experience')),
        timeline: box(document.querySelector('.uw-session-chart-scroll')),
        chart: box(document.querySelector('.uw-session-chart-scroll')),
        runSummary: box(document.querySelector('.uw-session-run-summary'))
      };
    });
    fs.writeFileSync(path.join(E, name + '.json'), JSON.stringify(geometry, null, 2));
    assert.equal(geometry.shell.app.width, width, 'native app shell should fill the viewport at ' + name);
    assert.equal(geometry.shell.configPanel.display, 'none', 'default Bot settings panel should be collapsed at ' + name);
    assert.equal(geometry.primaryRunSummaries.length, 4, 'primary task should show four Run summaries at ' + name);
    assert(geometry.primaryRunSummaries.every(rect => rect.top >= geometry.pageHost.y && rect.bottom <= geometry.pageHost.y + geometry.pageHost.height + 1),
      'all four primary Run summaries should fit in the first screen at ' + name);
    assert(geometry.taskEventsOpen.every(open => !open), 'task-wide events should be collapsed by default at ' + name);
    assert(geometry.document.scrollWidth <= width + 1, 'document must not overflow at ' + name);
    assert(geometry.content.scrollWidth <= geometry.content.clientWidth + 1, 'workspace content must not overflow at ' + name);
    await addScreenshot(name);
  }
}
async function captureExpandedRun() {
  await setupPage('zh', 1440, false); await open(mainThread);
  await page.locator('[data-ouw-session-view="execution"]:visible').click();
  const run = page.locator('.uw-session-run[data-ouw-session-run="' + runRecords.latest.id + '"]');
  await run.locator(':scope > summary').click();
  await waitFor(async () => run.evaluate(node => node.open), 'expanded Run details');
  await run.scrollIntoViewIfNeeded();
  const state = await page.evaluate(() => ({
    appWidth: document.querySelector('#app').getBoundingClientRect().width,
    viewportWidth: innerWidth,
    configPanelDisplay: getComputedStyle(document.querySelector('#config-panel')).display,
    taskEventsOpen: Array.from(document.querySelectorAll('.uw-session-task-events')).some(node => node.open),
    openRuns: Array.from(document.querySelectorAll('.uw-session-run[open]')).map(node => node.dataset.ouwSessionRun)
  }));
  assert.equal(state.appWidth, state.viewportWidth, 'expanded Run screenshot should show the full-width app shell');
  assert.equal(state.configPanelDisplay, 'none', 'expanded Run screenshot should not reserve the collapsed config panel');
  assert.deepEqual(state.openRuns, [runRecords.latest.id], 'only the selected Run should be expanded');
  await addScreenshot('execution-expanded-run-zh-1440-light');
  return state;
}
async function runLinkageChecks() {
  await check('three views retain the active thread and draft; links traverse BOT/file and back', async () => {
    await setupPage('zh', 1440, false); await open(mainThread);
    await page.locator('.ouw-context-link').first().waitFor();
    const draft = '跨视角草稿，保留光标位置';
    await page.locator('.ouw-composer-input:visible').fill(draft);
    await page.locator('.ouw-composer-input:visible').evaluate(n => n.setSelectionRange(2, 5));
    for (const view of ['bots', 'files', 'projects']) {
      await page.locator('button[data-ouw-view="' + view + '"]').click();
      assert.equal((await currentRef()).id, mainThread.id);
      assert.equal(await page.locator('.ouw-composer-input:visible').inputValue(), draft);
    }
    await page.locator('button[data-ouw-view="bots"]').click();
    const bot = page.locator('.ouw-context-link[data-ouw-context-ref^="BotInstanceRef:"]').first();
    await bot.click();
    await page.locator('.ouw-bot-related-thread').first().waitFor();
    assert.equal((await currentRef()).type, 'BotInstanceRef');
    await page.locator('button[data-ouw-view="files"]').click();
    const file = page.locator('.ouw-context-link[data-ouw-context-ref^="FileRef:"]').first();
    await file.waitFor(); await file.click();
    await page.locator('.ouw-file-content:visible').waitFor();
    assert.equal((await currentRef()).type, 'FileRef');
    await page.locator('.ouw-file-collaboration .ouw-file-collab-history').filter({ hasText: '参与记录 · 1' }).waitFor();
    assert.equal(await page.locator('.ouw-file-collab-status.is-error').count(), 0, 'the matching file participation response must render without an error state');
    await addScreenshot('linkage-file-zh-1440');
    await page.locator('.ouw-file-collaboration .ouw-file-collab-history').click();
    const confirmedDeliverable = page.locator('.ouw-file-collab-record').filter({ hasText: '用户确认交付文件' });
    await confirmedDeliverable.waitFor();
    assert.equal(await page.locator('.ouw-file-collab-status.is-error').count(), 0, 'successful participation history must not show a stale error');
    await addScreenshot('linkage-file-history-zh-1440');
    await page.locator('button[data-ouw-view="projects"]').click();
    await page.locator('.ouw-context-link[data-ouw-context-ref="Thread:' + mainThread.id + '"]').click();
    await page.locator('.ouw-composer-input:visible').waitFor();
    assert.equal(await page.locator('.ouw-composer-input:visible').inputValue(), draft);
    await addScreenshot('linkage-return-zh-1440');
    await page.locator('.ouw-context-link[data-ouw-context-ref="WorkTask:' + mainTask.id + '"]').focus();
    await page.keyboard.press('Enter');
    assert.equal((await currentRef()).id, mainTask.id);
    assert.equal(await page.evaluate(() => document.activeElement.hasAttribute('data-ouw-title')), true);
  });
  await check('sidebar focus and independent scroll survive refresh and tab keyboard switching', async () => {
    await setupPage('en', 980, true); await open(mainThread);
    await page.locator('.ouw-context-link').first().waitFor();
    const row = page.locator('[data-ouw-row-ref="Thread:' + mainThread.id + '"]').first();
    await row.focus();
    const key = await row.getAttribute('data-ouw-focus-key');
    await page.evaluate(() => controller.refresh());
    assert.equal(await page.evaluate(() => document.activeElement.dataset.ouwFocusKey), key);
    // Give the same production list a bounded viewport to exercise overflow.
    const scroll = await page.locator('.ouw-sidebar-list').evaluate(n => { n.style.maxHeight = '120px'; n.scrollTop = 60; return n.scrollTop; });
    assert(scroll > 0);
    await page.locator('button[data-ouw-view="files"]').click();
    await page.locator('button[data-ouw-view="projects"]').click();
    assert.equal(await page.locator('.ouw-sidebar-list').evaluate(n => n.scrollTop), scroll);
    await page.locator('button[data-ouw-view="projects"]').focus();
    await page.keyboard.press('End');
    assert.equal(await page.evaluate(() => controller.getState().view), 'files');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.ouwView), 'files');
    await page.keyboard.press('Home');
    assert.equal(await page.evaluate(() => controller.getState().view), 'bots');
    await addScreenshot('linkage-keyboard-en-980-dark');
  });
  await check('native BOT selection supplies scoped related sessions and files without changing the central page', async () => {
    await setupPage('zh',1440,false);
    holdDetailId=service.botReference('personal','session-owner').id;releaseHeldDetail=null;
    await page.evaluate(() => {__legacyState={activeBotId:'session-owner'};controller.syncSidebarPreferences();});
    await waitFor(() => !!releaseHeldDetail,'old BOT detail captured');
    await page.evaluate(() => {__legacyState={activeBotId:'session-helper'};controller.syncSidebarPreferences();});
    await page.locator('.ouw-context-title').filter({hasText:'Tern'}).waitFor();
    releaseHeldDetail();
    await page.waitForFunction(id => __detailSettled.includes(id), service.botReference('personal','session-owner').id);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    assert.equal(await page.locator('.ouw-context-title').textContent(),'Tern');
    assert.equal(await page.locator('.ouw-page:visible').count(),0);
    await page.evaluate(() => {__legacyState={activeBotId:'session-owner'};controller.syncSidebarPreferences();});
    await page.locator('.ouw-context-title').filter({hasText:'Lighthouse'}).waitFor();
    assert.equal((await currentRef()),null);
    await page.locator('button[data-ouw-view="files"]').click();
    await page.locator('.ouw-context-link[data-ouw-context-ref="RootBinding:' + linkedRoot.id + '"]').waitFor();
    await page.evaluate(() => {__legacyState={activeBotId:'session-helper'};controller.syncSidebarPreferences();});
    await page.locator('.ouw-context-title').filter({hasText:'Tern'}).waitFor();
    assert.equal(await page.locator('.ouw-context-link').count(),0);
    assert.equal((await currentRef()),null);
    await addScreenshot('linkage-native-bot-files-zh-1440');
  });
  await check('delayed state reply cannot undo a newer view selection; stored view still hydrates normally', async () => {
    await setupPage('en',1440,false); await open(mainThread);
    await page.locator('.ouw-context-link').first().waitFor();
    await page.locator('.ouw-composer-input:visible').fill('pending refresh draft');
    holdNextState=true; releaseHeldState=null;
    await page.evaluate(() => {window.__pendingRefresh=controller.refresh();});
    await waitFor(() => !!releaseHeldState,'state request captured');
    await page.locator('button[data-ouw-view="files"]').click();
    releaseHeldState(); await page.evaluate(() => window.__pendingRefresh);
    assert.equal(await page.evaluate(() => controller.getState().view),'files');
    assert.equal(await page.locator('button[data-ouw-view="files"]').getAttribute('aria-selected'),'true');
    assert.equal((await currentRef()).id,mainThread.id);
    assert.equal(await page.locator('.ouw-composer-input:visible').inputValue(),'pending refresh draft');
    runCommand('savePreferences',{patch:{navigationView:'projects'}});
    await page.evaluate(() => controller.refresh());
    assert.equal(await page.evaluate(() => controller.getState().view),'projects');
  });
  await check('all related sessions remain reachable through keyboard expansion', async () => {
    const owner=service.botReference('personal','session-owner');
    for(let i=0;i<6;i++) runCommand('createThread',{title:'Additional related session '+i,botRef:owner});
    await setupPage('en',980,true); await open({type:'BotInstanceRef',id:owner.id});
    const more=page.locator('[data-ouw-context-ref="more"]'); await more.waitFor();
    assert.equal(await page.locator('.ouw-context-link').count(),4);
    await more.focus(); await page.keyboard.press('Enter');
    assert((await page.locator('.ouw-context-link').count())>=8);
    assert.equal(await more.getAttribute('aria-expanded'),'true');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.ouwContextRef),'more');
    await addScreenshot('linkage-expanded-en-980-dark');
    await page.keyboard.press('Enter'); assert.equal(await page.locator('.ouw-context-link').count(),4);
  });
  await check('unrelated and scoped context clears; closing a page clears stale back history', async () => {
    await setupPage('en', 1440, false); await open(otherThread);
    await page.locator('.ouw-context-link').first().waitFor();
    await page.locator('button[data-ouw-view="files"]').click();
    assert.equal(await page.locator('.ouw-context-link[data-ouw-context-ref^="FileRef:"]').count(), 0);
    await open(mainThread); await open(otherThread);
    await page.evaluate(() => controller.close());
    assert.deepEqual(await page.evaluate(() => controller.getState().backStack), []);
    await open(mainThread);
    await page.evaluate(() => { __scope = { spaceId: 'missing-scope', scopeRevision: 2 }; controller.handleScopeChange(); });
    assert.equal(await page.locator('.ouw-context').isVisible(), false);
    assert.equal(await page.locator('[data-ouw-context-ref]').count(), 0);
  });
  await check('file context refreshes provenance both while active and after following a link', async () => {
    await runCommand('attachArtifact', {taskId:mainTask.id,rootId:linkedRoot.id,fileId:extraFileRef.fileId,revision:extraFileRef.revision});
    await setupPage('en', 1440, false);
    for (const retained of [false,true]) {
      const file = {type:'FileRef',id:(retained ? extraFileRef : fileRef).fileId};
      await open(file); await page.locator('.ouw-file-content:visible').waitFor();
      await page.locator('button[data-ouw-view="projects"]').click();
      const link = page.locator('.ouw-context-link[data-ouw-context-ref="Thread:' + mainThread.id + '"]');
      await link.waitFor();
      if (retained) { await link.click(); await page.locator('.ouw-composer-input:visible').waitFor(); }
      const detail = await service.detail({...scope,ref:file});
      const relation = detail.relations.find(r => !r.endedAt && r.predicate === 'file_produced_by_task' && r.objectRef.id === mainTask.id);
      assert(relation); runCommand('endRelation', {relationId:relation.id});
      await page.evaluate(() => controller.refresh());
      await waitFor(async () => await page.locator('.ouw-context').isVisible(), 'file context reload');
      assert.equal(await page.locator('.ouw-context-link[data-ouw-context-ref="Thread:' + mainThread.id + '"]').count(), 0);

    }
  });
  await check('retained BOT context updates after ended ownership and file revocation', async () => {
    await setupPage('en', 1440, false);
    const owner = service.botReference('personal', 'session-owner');
    await open({ type: 'BotInstanceRef', id: owner.id });
    await page.locator('.ouw-context-link[data-ouw-context-ref="Thread:' + mainThread.id + '"]').waitFor();
    await page.locator('.ouw-context-link[data-ouw-context-ref="Thread:' + mainThread.id + '"]').click();
    await page.locator('button[data-ouw-view="files"]').click();
    await page.locator('.ouw-context-link[data-ouw-context-ref="RootBinding:' + linkedRoot.id + '"]').waitFor();
    runCommand('endRelation', { relationId: ownershipRelation.id });
    await page.evaluate(() => controller.refresh());
    await waitFor(async () => await page.locator('.ouw-context').isVisible(), 'origin reload settles');
    assert.equal(await page.locator('.ouw-context-link').count(), 0);
    ownershipRelation = runCommand('relate', {subjectRef: owner, predicate: 'bot_owns_root', objectRef: ref(linkedRoot)}).entity;
    await page.evaluate(() => controller.refresh());
    await page.locator('.ouw-context-link[data-ouw-context-ref="RootBinding:' + linkedRoot.id + '"]').waitFor();
    runCommand('revokeRoot', {rootId: linkedRoot.id});
    await page.evaluate(id => __listeners.forEach(fn => fn({spaceId:'personal',source:'files',fileEvent:{type:'revoked',rootId:id}})), linkedRoot.id);
    await waitFor(async () => await page.locator('.ouw-context').isVisible(), 'revoked origin settles');
    assert.equal(await page.locator('.ouw-context-link').count(), 0);
    assert.equal((await currentRef()).id, mainThread.id);
  });
}
async function runInteractionChecks() {
  await check('task groups and Runs start compact; projection order is preserved and selection survives refresh', async () => {
    await setupPage('en', 1440, false); await open(mainThread);
    await page.locator('[data-ouw-session-view="execution"]:visible').click();
    const primary = page.locator('.uw-session-task-group[data-ouw-session-task="' + mainTask.id + '"]');
    assert.equal(await primary.getAttribute('data-expanded'), 'true');
    const expected = [runRecords.first.id, runRecords.failed.id, runRecords.unknown.id, runRecords.latest.id];
    const runList = primary.locator('.uw-session-run');
    assert.deepEqual(await runList.evaluateAll(nodes => nodes.map(node => node.dataset.ouwSessionRun)), expected);
    assert.equal(await runList.evaluateAll(nodes => nodes.filter(node => node.open).length), 0, 'no Run waterfall opens by default');
    assert.equal(await primary.locator('.uw-session-task-events').evaluateAll(nodes => nodes.filter(node => node.open).length), 0, 'task events stay folded by default');
    assert.equal(await runList.locator('.uw-session-run-summary:visible').count(), 4, 'the four Run status summaries are visible');
    const child = page.locator('.uw-session-task-group[data-ouw-session-task="' + childTasks[0].task.id + '"]');
    assert.equal(await child.getAttribute('data-expanded'), 'false', 'delegated task is folded by default');
    await runList.nth(0).locator('summary').click();
    await waitFor(() => runList.nth(0).evaluate(n => n.open), 'first run expanded');
    await runList.nth(3).locator('summary').click();
    await waitFor(() => runList.nth(3).evaluate(n => n.open), 'last run expanded');
    assert.equal(await runList.nth(0).evaluate(node => node.open), true, 'first attempt stays open independently');
    assert.equal(await runList.nth(3).evaluate(node => node.open), true, 'later attempt opens independently');
    assert.equal(await page.locator('.uw-session-run[data-selected="true"]').count(), 1);
    assert.equal(await runList.nth(3).getAttribute('data-selected'), 'true');
    await page.evaluate(() => controller.refresh()); await new Promise(resolve => setTimeout(resolve, 150));
    const refreshed = page.locator('.uw-session-task-group[data-ouw-session-task="' + mainTask.id + '"] .uw-session-run');
    assert.equal(await refreshed.nth(0).evaluate(node => node.open), true);
    assert.equal(await refreshed.nth(3).evaluate(node => node.open), true);
    assert.equal(await page.locator('.uw-session-run[data-selected="true"]').count(), 1);
  });
  await check('conversation and execution scroll positions and the unsent draft survive round trips', async () => {
    await setupPage('en', 980, true); await open(mainThread);
    const composer = page.locator('.ouw-composer-input:visible');
    const draft = 'UNSENT session draft · keep across subviews';
    await composer.fill(draft);
    const host = page.locator('.ouw-page-host');
    const conversationTop = await host.evaluate(node => { node.scrollTop = 120; return node.scrollTop; });
    await page.locator('[data-ouw-session-view="execution"]:visible').click();
    await page.locator('.uw-session-chart-scroll:visible').waitFor();
    for (const item of childTasks) {
      await page.locator('.uw-session-task-group[data-ouw-session-task="' + item.task.id + '"] [data-ouw-session-task-toggle]').click();
      const firstRun = page.locator('.uw-session-task-group[data-ouw-session-task="' + item.task.id + '"] .uw-session-run').first();
      if (await firstRun.count()) await firstRun.locator('summary').click();
    }
    await page.locator('[data-ouw-session-view="execution"]:visible').click();
    await page.locator('.uw-session-chart-scroll:visible').waitFor();
    const executionTop = await host.evaluate(node => { node.scrollTop = 220; return node.scrollTop; });
    await page.locator('[data-ouw-session-view="conversation"]:visible').evaluate(node => node.click());
    assert(Math.abs(await host.evaluate(node => node.scrollTop) - conversationTop) <= 1, 'conversation position restored');
    await page.locator('[data-ouw-session-view="execution"]:visible').evaluate(node => node.click());
    assert(Math.abs(await host.evaluate(node => node.scrollTop) - executionTop) <= 1, 'execution position restored');
    await open(otherThread); await open(mainThread);
    assert.equal(await page.locator('.ouw-composer-input:visible').inputValue(), draft);
  });
  await check('attention opens its exact Run; result, approval and file steps reach their existing targets', async () => {
    await setupPage('en', 1440, false); await open(mainThread);
    const attention = page.locator('.uw-session-attention:visible');
    await attention.locator('summary').click();
    await attention.locator('.uw-session-attention-row').filter({ hasText: 'Needs review' }).first().locator('.uw-session-attention-link').click();
    await waitFor(async () => (await currentRef())?.id === runRecords.unknown.id, 'unknown Run attention deep link');
    await open(mainThread); await page.locator('[data-ouw-session-view="execution"]:visible').click();
    await page.locator('[data-ouw-session-run-result="' + runRecords.latest.id + '"]').click();
    await waitFor(async () => (await currentRef())?.type === 'Thread' && (await currentRef())?.id === mainThread.id, 'result message Thread');
    await page.locator('[data-ouw-session-message-id="' + runRecords.latest.outputMessageId + '"]').waitFor();
    await waitFor(async () => await page.evaluate(() => document.activeElement?.dataset?.ouwSessionMessageId) === runRecords.latest.outputMessageId, 'result message focus');
    assert.equal(await page.evaluate(() => document.activeElement?.dataset?.ouwSessionMessageId), runRecords.latest.outputMessageId);
    await page.locator('[data-ouw-session-view="execution"]:visible').click();
    const approvalRun = page.locator('.uw-session-run[data-ouw-session-run="' + runRecords.unknown.id + '"]');
    await approvalRun.locator('summary').click();
    await approvalRun.locator('.uw-session-step-open').filter({ hasText: 'Approval requested' }).click();
    await waitFor(async () => (await currentRef())?.type === 'Run' && (await currentRef())?.id === runRecords.unknown.id, 'approval Run details');
    await page.locator('[data-ouw-session-approval-id="' + approvalId + '"]').waitFor();
    await waitFor(async () => await page.evaluate(() => document.activeElement?.dataset?.ouwSessionApprovalId) === approvalId, 'approval detail focus');
    assert.equal(await page.evaluate(() => document.activeElement?.dataset?.ouwSessionApprovalId), approvalId);
    await open(mainThread); await page.locator('[data-ouw-session-view="execution"]:visible').click();
    await page.locator('.uw-session-task-events:visible summary').click();
    await page.locator('.uw-session-task-events:visible .uw-session-step-open').filter({ hasText: 'Deliverable confirmed' }).click();
    await waitFor(async () => (await currentRef())?.type === 'FileRef', 'file step FileRef navigation');
    await page.locator('.ouw-file-content:visible').waitFor();
    assert((await page.locator('.ouw-file-content:visible').innerText()).includes('SESSION_FILE_NAVIGATION_FIXTURE'));
  });
}

async function runJarvisAttentionChecks() {
  const owner = service.botReference(scope.spaceId, 'session-owner');
  const worker = service.botReference(scope.spaceId, 'session-helper');
  const parallelWorker = service.botReference(scope.spaceId, 'session-observer');
  const task = runCommand('createTask', { goal: 'Review the rollout rehearsal', ownerBotRef: owner }).entity;
  const thread = runCommand('createThread', { title: 'Rollout rehearsal', taskId: task.id, botRef: owner }).entity;
  const delegate = (goal, assigneeBotRef = worker) => runCommand('delegateTask', { taskId: task.id, goal, assigneeBotRef, returnThreadId: thread.id });
  const reviewRun = await sendRun(thread, 'Rehearsal findings');
  assert.equal(reviewRun.status, 'done');
  const pending = delegate('Approve the rehearsal handoff');
  const needsInput = delegate('Clarify the deployment window');
  const running = delegate('Collect baseline timings', parallelWorker);
  assert(runCommand('updateTask', { id: needsInput.entity.id, expectedRevision: needsInput.entity.revision, patch: { status: 'waiting_input' } }).ok);
  const waiting = runCommand('createThread', { title: 'Wait for a scheduled Bot reply', botRef: worker }).entity;
  assert(runCommand('scheduleThreadContinuation', { threadId: waiting.id, reason: 'bot-message' }).ok);
  let finishAttentionApproval, finishRunningChild;
  attentionApprovalDone = new Promise(resolve => { finishAttentionApproval = resolve; });
  runningChildDone = new Promise(resolve => { finishRunningChild = resolve; });
  const pendingRunId = runCommand('sendThread', { threadId: pending.thread.id, text: 'FIXTURE_JARVIS_APPROVAL' }).runId;
  const runningRunId = runCommand('sendThread', { threadId: running.thread.id, text: 'FIXTURE_JARVIS_RUNNING' }).runId;

  try {
    await waitFor(() => !!resolveAttentionApproval && runningChildDispatched, 'native approval pending and child executing');
    const hostSnapshot = service.state(scope);
    for (const expectedThread of [thread, pending.thread]) {
      assert(hostSnapshot.sessionSummaries[expectedThread.id].attention.some(item =>
        item.kind === 'approval' && item.target?.approvalId === attentionApprovalId && item.target?.ref?.id === pendingRunId),
      'both authorized summaries carry the same approval evidence');
    }
    for (const expectedThread of [thread, needsInput.thread]) {
      assert(hostSnapshot.sessionSummaries[expectedThread.id].attention.some(item =>
        item.kind === 'waiting_input' && item.target?.ref?.id === needsInput.entity.id),
      'both authorized summaries carry the same input request');
    }
    assert.equal(hostSnapshot.sessionSummaries[thread.id].status, 'awaiting_review');
    assert.equal(hostSnapshot.sessionSummaries[running.thread.id].status, 'running');
    assert(hostSnapshot.botWaits.some(item => item.threadId === waiting.id));

    await setupPage('zh', 1440, false, true);
    relayWorkspaceEvent = event => page.evaluate(event => __listeners.forEach(listener => listener(event)), event)
      .catch(error => browserErrors.push('Workspace event delivery: ' + error.message));
    const entry = page.locator('#app-rail #btn-jarvis-attention');
    const count = entry.locator('[data-jarvis-attention-count]');
    const dialog = page.locator('#jarvis-attention-dialog[popover="auto"]');
    const rows = dialog.locator('[data-jarvis-attention-kind]');
    const filter = kind => dialog.locator('[data-attention-filter="' + kind + '"]');
    const item = (kind, id) => dialog.locator('[data-jarvis-attention-kind="' + kind + '"][data-jarvis-attention-target="' + id + '"]');
    const waitCount = number => waitFor(async () => await count.isVisible() && await count.textContent() === String(number), 'Jarvis attention count ' + number);
    const approval = item('approval', pendingRunId);
    const input = item('waiting_input', needsInput.entity.id);
    const review = item('awaiting_review', task.id);

    await check('Jarvis rail shows three deduplicated human actions while the sidebar is hidden', async () => {
      assert.equal(await page.locator('body').getAttribute('data-bot-mode'), 'jarvis');
      assert.equal(await page.locator('body').getAttribute('data-jarvis-mode'), 'true');
      assert.equal(await page.locator('#sidebar').isVisible(), false);
      await entry.waitFor();
      await waitCount(3);
      assert.equal(await dialog.isVisible(), false);
      await addScreenshot('jarvis-attention-closed');
      await entry.click();
      await dialog.waitFor();
      await waitFor(async () => await rows.count() === 3, 'initial inbox results rendered');
      for (const row of [approval, input, review]) assert.equal(await row.count(), 1);
      for (const id of [runningRunId, running.entity.id, waiting.id]) {
        assert.equal(await dialog.locator('[data-jarvis-attention-target="' + id + '"]').count(), 0);
      }
      await addScreenshot('jarvis-attention-open');
    });
    await check('Jarvis inbox filters retain keyboard focus, and Escape and outside click dismiss the panel', async () => {
      await waitFor(async () => await entry.getAttribute('aria-expanded') === 'true', 'open inbox aria state');
      assert.equal(await filter('all').getAttribute('aria-pressed'), 'true');
      for (const [kind, total] of [['all', '3'], ['approval', '1'], ['input', '1'], ['review', '1']]) {
        assert.equal(await filter(kind).locator('span').textContent(), total);
      }
      await filter('input').focus();
      await page.keyboard.press('Enter');
      assert.equal(await filter('input').getAttribute('aria-pressed'), 'true');
      assert.equal(await rows.count(), 1);
      assert.equal(await input.isVisible(), true);
      assert.equal(await page.evaluate(() => document.activeElement.dataset.attentionFilter), 'input');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await waitFor(() => page.evaluate(() => document.activeElement?.id === 'btn-jarvis-attention'), 'Escape restores rail focus');
      await waitFor(async () => await entry.getAttribute('aria-expanded') === 'false', 'closed inbox aria state');
      await entry.press('Enter');
      await waitFor(async () => await filter('all').getAttribute('aria-pressed') === 'true', 'reopened inbox resets the filter');
      assert.equal(await rows.count(), 3);
      const canvas = page.locator('#main');
      const canvasBox = await canvas.boundingBox();
      const inboxBox = await dialog.boundingBox();
      assert(canvasBox && inboxBox && canvasBox.x + canvasBox.width > inboxBox.x + inboxBox.width + 24);
      await page.mouse.click(canvasBox.x + canvasBox.width - 24, canvasBox.y + canvasBox.height / 2);
      await dialog.waitFor({ state: 'hidden' });
      await entry.click();
      await approval.waitFor();
    });
    await check('Jarvis links to the original Run and focuses its exact approval record', async () => {
      await approval.click();
      await dialog.waitFor({ state: 'hidden' });
      await waitFor(async () => (await currentRef())?.type === 'Run' && (await currentRef())?.id === pendingRunId, 'original approval Run');
      await waitFor(() => page.evaluate(id => document.activeElement?.dataset?.ouwSessionApprovalId === id, attentionApprovalId), 'original approval record focus');
    });
    await check('Jarvis count updates when the host confirms approval resolution', async () => {
      await entry.click();
      await approval.waitFor();
      resolveAttentionApproval();
      await waitCount(2);
      assert.equal(await approval.count(), 0);
      assert.equal(await rows.count(), 2);
      assert.equal(await filter('approval').count(), 0);
      assert.equal(await filter('all').locator('span').textContent(), '2');
      await input.click();
      await waitFor(async () => (await currentRef())?.type === 'WorkTask' && (await currentRef())?.id === needsInput.entity.id, 'original input task');
      await entry.click();
      await review.click();
      await waitFor(async () => (await currentRef())?.type === 'WorkTask' && (await currentRef())?.id === task.id, 'original review task');
    });
    await check('Jarvis clears old attention while the authorized next space snapshot is pending', async () => {
      await entry.click();
      await dialog.waitFor();
      holdNextState = true;
      releaseHeldState = null;
      await page.evaluate(next => { __scope = next; controller.handleScopeChange(); }, secondScope);
      await waitFor(() => !!releaseHeldState, 'next space snapshot captured');
      try {
        await dialog.waitFor({ state: 'hidden' });
        await waitFor(async () => (await rows.count()) === 0, 'old attention rows cleared');
        assert.equal(await count.isVisible(), false);
        assert.equal(await currentRef(), null);
        assert.deepEqual(hostCalls.filter(call => call.method === 'state').at(-1).input, secondScope);
      } finally {
        releaseHeldState();
      }
      await entry.waitFor();
      assert.equal(await count.isVisible(), false);
      await entry.click();
      await dialog.locator('[data-jarvis-attention-empty]').waitFor();
      assert.equal(await rows.count(), 0);
    });
    await check('Jarvis keeps a long inbox within a resized narrow viewport and can open its last item', async () => {
      relayWorkspaceEvent = null;
      let lastTask;
      for (let index = 1; index <= 12; index++) {
        const child = delegate('Need a reply for rehearsal checkpoint ' + index + ' covering the maintenance schedule and regional handoff windows').entity;
        const result = runCommand('updateTask', { id: child.id, expectedRevision: child.revision, patch: { status: 'waiting_input' } });
        assert(result.ok);
        lastTask = child;
      }
      await setupPage('en', 980, true, true);
      const narrowEntry = page.locator('#app-rail #btn-jarvis-attention');
      const narrowPanel = page.locator('#jarvis-attention-dialog[popover="auto"]');
      const narrowRows = narrowPanel.locator('[data-jarvis-attention-kind]');
      assert.equal(await narrowEntry.locator('[data-jarvis-attention-count]').textContent(), '14');
      await narrowEntry.click();
      await waitFor(async () => await narrowRows.count() === 14, 'all long inbox results rendered');
      await page.setViewportSize({ width: 360, height: 440 });
      await waitFor(async () => {
        const box = await narrowPanel.boundingBox();
        const listHeight = await narrowPanel.locator('.ouw-attention-body').evaluate(body => body.clientHeight);
        return box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 360 && box.y + box.height <= 440 && listHeight >= 100;
      }, 'inbox fits narrow viewport after resize');
      const scrollState = await narrowPanel.locator('.ouw-attention-body').evaluate(body => ({
        clientHeight: body.clientHeight, scrollHeight: body.scrollHeight, clientWidth: body.clientWidth, scrollWidth: body.scrollWidth,
      }));
      assert(scrollState.clientHeight > 0);
      assert(scrollState.scrollHeight > scrollState.clientHeight);
      assert.equal(scrollState.scrollWidth, scrollState.clientWidth);
      const more = narrowPanel.locator('[data-jarvis-attention-more]');
      assert.match(await more.innerText(), /Show more/);
      await addScreenshot('jarvis-attention-narrow-dark');
      await more.click();
      assert((await narrowPanel.locator('.ouw-attention-body').evaluate(body => body.scrollTop)) > 0);
      await narrowPanel.locator('[data-attention-filter="input"]').click();
      assert.equal(await narrowRows.count(), 13);
      const last = narrowRows.and(narrowPanel.locator('[data-jarvis-attention-target="' + lastTask.id + '"]'));
      await last.click();
      await waitFor(async () => (await currentRef())?.type === 'WorkTask' && (await currentRef())?.id === lastTask.id, 'last item remains actionable');
    });
  } finally {
    relayWorkspaceEvent = null;
    finishAttentionApproval();
    finishRunningChild();
    await Promise.all([service.active.get(pendingRunId)?.promise, service.active.get(runningRunId)?.promise]);
  }
}

(async () => {
  if (jarvisOnly) snapshot.bots.push({ id: 'session-observer', name: 'Piper', persona: '', memory: {}, skills: [], files: [] });
  service = new UnifiedWorkspaceService({
    dir: path.join(profile, 'workspace'),
    getSnapshot: () => clone(snapshot),
    getBot: ({ botId }) => clone(snapshot.bots.find(bot => bot.id === botId)),
    getLegacyMessages: () => [],
    onChanged: event => relayWorkspaceEvent?.(event),
    describeExecution: () => ({ adapterId: 'isolated-session-ui', hostId: 'local', transport: 'cli', configIdentity: 'session-fixture', spec: { cli: {} } }),
    execute: async input => {
      input.beforeExecute();
      const text = input.messages.filter(message => message.role === 'user').at(-1)?.content || '';
      if (text.includes('FIXTURE_FAIL_BEFORE_DISPATCH')) throw Object.assign(new Error('Fixture failed before dispatch'), { code: 'FIXTURE_FAILURE' });
      input.onDispatch();
      if (text.includes('FIXTURE_UNKNOWN_AFTER_DISPATCH')) throw Object.assign(new Error('Fixture outcome is unknown'), { code: 'FIXTURE_UNKNOWN', outcomeUnknown: true });
      if (text === 'FIXTURE_JARVIS_APPROVAL') {
        input.onApproval({ phase: 'pending', approvalId: attentionApprovalId, title: 'Approve rehearsal handoff' });
        resolveAttentionApproval = () => input.onApproval({ phase: 'resolved', approvalId: attentionApprovalId, decision: 'allowed' });
        await attentionApprovalDone;
      }
      if (text === 'FIXTURE_JARVIS_RUNNING') {
        runningChildDispatched = true;
        await runningChildDone;
      }
      return { text: 'Recorded fixture result for: ' + text, transport: 'cli', sessionMode: 'oneshot', usage: { input_tokens: 8, output_tokens: 6, total_tokens: 14 } };
    },
    fileOptions: { watch: false, rescanIntervalMs: 60000 }
  });
  await service.files.ready();
  service.state(scope);
  browser = await playwright.chromium.launch({ executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--disable-background-networking'], chromiumSandbox: true });
  let expandedRun = null;
  if (jarvisOnly) {
    await runJarvisAttentionChecks();
  } else {
    await seed();
    await setupPage('zh', 1440, false);
    await open(mainThread);
    await page.locator('[data-ouw-session-view="execution"]:visible').click();
    await page.locator('.uw-session-chart-scroll:visible').waitFor();
    if (!process.env.OPENBOT_LINKAGE_INTERACTIONS_ONLY) {
      await captureEightViews();
      expandedRun = await captureExpandedRun();
    }
    await runInteractionChecks();
    await runLinkageChecks();
    await setupPage('en', 980, true);
    await open(mainThread);
    await page.locator('[data-ouw-session-view="execution"]:visible').click();
    const tree = page.locator('.uw-session-task-group');
    assert.equal(await tree.count(), 6, 'primary and five delegated task groups');
  }
  const result = { scope: 'production renderer with full index DOM/styles, real isolated UnifiedWorkspaceService/store/transcripts, controlled in-process executor; never starts Electron, formal App, live provider, real Home or GUI', mode: jarvisOnly ? 'jarvis-attention' : 'sidebar-linkage', runIds: Object.fromEntries(Object.entries(runRecords || {}).map(([key, run]) => [key, run.id])),
    childTaskIds: childTasks.map(item => item.task.id), screenshots, geometry: E, source: ['renderer/openbot-unified-workspace.js', 'renderer/openbot-session-execution-view.js','renderer/openbot-unified-workspace.css','renderer/openbot-session-execution.css','renderer/index.html','src/session-execution-projection.js','src/unified-workspace-service.js'].map(file => ({ file, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(W, file))).digest('hex') })),
    harnessSha256: crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
    shellSimulation: { configPanel: 'collapsed to match native renderConfig() with default configOpen=false', projectCollaboration: 'onViewChange shell effects mirrored from renderer/index.html; the module is not loaded, so syncProjectCollaboration() follows its native early return', organizationDrawer: 'closed to match the native first render' },
    expandedRun, browserErrors, externalRequests, reports, passed: reports.filter(item => item.ok).length, failed: reports.filter(item => !item.ok).length,
    final: true, note: 'Final browser screenshots use synthetic isolated service fixtures; they do not represent installed App acceptance. The earlier ui-final-02/initial-result.json remains preserved as the pre-edit capture.' };
  fs.writeFileSync(path.join(E, 'final-result.json'), JSON.stringify(result, null, 2));
  const ok = result.failed === 0 && browserErrors.length === 0 && externalRequests.length === 0;
  process.exitCode = ok ? 0 : 1;
  console.log(JSON.stringify({ ok, evidence: E, screenshots: screenshots.length }));
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
}).finally(async () => {
  if (page && !page.isClosed()) await page.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (service) await service.close().catch(() => {});
  if (fs.existsSync(profile)) fs.rmSync(profile, { recursive: true, force: true });
});
