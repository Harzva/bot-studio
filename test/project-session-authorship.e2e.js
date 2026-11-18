'use strict';

// Native source Electron, private profile and owned loopback response. Only the
// account DTO and old transcript rows are seeded; the composer, IPC, admission,
// execution, delegate navigation and persistence are the production paths.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../src/build-fingerprint');
const { Store } = require('../src/store');
const { openUnifiedThreadStore } = require('../src/unified-thread-store');
const { stableId } = require('../src/unified-workspace-service');
const { prepareUnifiedProfile, waitForProfileArchive } = require('../src/unified-workspace-profile');
const { gracefulClose, until } = require('./org-chart-fixtures');

const root = path.resolve(__dirname, '..');
const evidence = process.env.OPENBOT_PROJECT_SESSION_EVIDENCE;
assert(evidence && path.isAbsolute(evidence) && path.dirname(evidence) === path.dirname(root),
  'Set OPENBOT_PROJECT_SESSION_EVIDENCE to a new sibling of the test checkout');
assert.equal(fs.realpathSync(path.dirname(evidence)), path.dirname(root));
fs.mkdirSync(evidence, { mode: 0o700 });
const dir = name => {
  const target = path.join(evidence, name);
  fs.mkdirSync(target, { mode: 0o700 });
  return target;
};
const profile = dir('profile');
const home = dir('home');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/OPENBOT|GROKBOT|API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|MOONSHOT|KIMI|CLAUDE|CODEX_HOME|NODE_OPTIONS|ELECTRON_RUN_AS_NODE/i.test(key)));
Object.assign(env, {
  HOME: home, USERPROFILE: home, XDG_DATA_HOME: dir('data'), XDG_CONFIG_HOME: dir('config'),
  XDG_CACHE_HOME: dir('cache'), TMPDIR: dir('tmp'), PATH: '/usr/bin:/bin',
  OPENBOT_USERDATA: profile, OPENBOT_ACCOUNT_URL: '', OPENBOT_CODEX_HISTORY_SOURCES: '[]',
  OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]',
});
const scope = { spaceId: 'personal', scopeRevision: 1 };
const model = 'owned-project-session-loopback';
const bots = [
  { id: 'owned-project-lead', name: '工程伙伴', avatar: 'orbit', color: '#075bff' },
  { id: 'owned-review-worker', name: '验收 Bot', avatar: 'sprout', color: '#3c8150' },
].map(bot => ({ ...bot, harness: 'dsh', model, toolsEnabled: false, containerEnabled: false,
  persona: 'Owned test profile', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } }));
assert(new Store(profile).save({ bots, activeId: bots[0].id, primaryBotId: bots[0].id,
  botMode: 'all', view: 'chat', configOpen: false, sidebarNavigationMode: 'focused', sidebarViews: ['bots'] }).ok);
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }), { mode: 0o600 });

const portrait = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAA00lEQVR42u3WPQoCMRDF8XcZOxstvIOFR7ATPIZX8wq2tiuWnsFiYYmZnZeXSRYRhCm2yf8HC/nA4/VU5jbc7SgLEehWSWhMFxl0SRMGfevWgFjf7zZ2FAPhumiUAVLnxgcQrheNCuB6OaZTASh/P6tnBilIwGw9Nb4K8C2TAof1aupO3z8FLP6LFgFGgwN8OZTTkeyD4lqIJ/DsTlYWotcd0ARsT2dvWgGSFhl2mop1YrDjuqruGe6NFqhbw70yw/XMcF8VXQD3XdRYH4c9vP6AAd4z0xyS58kA1AAAAABJRU5ErkJggg==';
const account = { id: 'e0c0fd22-7fd2-4517-a734-c116b7a7fb17', provider: 'github', login: 'owned-fixture',
  displayName: '林予', avatarDataUrl: portrait };
const other = { ...account, id: 'a1941838-5c39-43e3-8ee4-7b08db399209', login: 'other-fixture', displayName: '周岚' };
const oldInput = '旧记录：人工身份没有留档。';
const autoInput = '定时续办：核查尚未完成的条目。';
const humanText = '请继续核查工程 A，只验收刚才改过的内容。';
const replyText = '已完成本轮核查。建议复核会话归属和消息发送者。';
const delegateGoal = '请独立复核选中的一条原消息';
const delegateReply = '验收 Bot 已复核收到的单条消息。';
const handoffInput = '只选取这条独立工程会话的消息。';
const threadAOperation = 'project-session-e2e:thread-a';
const threadAId = stableId('thread', threadAOperation);
const seeded = openUnifiedThreadStore({ dir: path.join(profile, 'unified-workspace', 'transcripts'), authorize: () => true });
seeded.append({ ...scope, threadId: threadAId, operationId: 'project-session-e2e:historical-fixtures', messages: [
  { id: 'owned-old-input', role: 'user', text: oldInput, ts: Date.now() - 4000, runId: null },
  { id: 'owned-continuation', role: 'user', kind: 'continuation', text: autoInput, ts: Date.now() - 3000, runId: null },
] });

const source = fingerprint(root).sourceSha256;
const report = { ok: false, source, sourceStable: null, checks: [], screenshots: [], runtime: [],
  pageErrors: [], rendererRequests: [], requests: [], exits: [], archives: [],
  fixture: 'Native source Electron; fake account snapshot only, two preexisting transcript rows, owned loopback model, no user account or real provider.' };
const save = () => fs.writeFileSync(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
const pass = (check, detail = {}) => {
  report.checks.push({ check, ...detail }); save(); console.log('PASS ' + check);
};
const server = http.createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer OWNED_PROJECT_SESSION_LOOPBACK');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      assert(bytes < 65536, 'owned fixture does not accept large prompts');
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(body.model, model);
    const lastUser = body.messages.findLast(item => item.role === 'user');
    const sent = JSON.stringify(body.messages);
    const responseText = sent.includes(delegateGoal) ? delegateReply : replyText;
    report.requests.push({ model: body.model, lastUser: lastUser?.content, stream: body.stream,
      sentSelected: sent.includes(humanText), sentOld: sent.includes(oldInput),
      sentAutomated: sent.includes(autoInput), sentOriginalReply: sent.includes(replyText) }); save();
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const choices of [[{ index: 0, delta: { role: 'assistant', content: responseText }, finish_reason: null }],
        [{ index: 0, delta: {}, finish_reason: 'stop' }]]) {
        res.write('data: ' + JSON.stringify({ id: 'owned-reply', model, choices }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'owned-reply', model, choices: [
        { index: 0, message: { role: 'assistant', content: responseText }, finish_reason: 'stop' },
      ] }));
    }
  } catch (error) {
    report.loopbackError = error.message;
    res.writeHead(400).end();
  }
});
let app, page;

async function launch() {
  app = await _electron.launch({ executablePath: require('electron'), args: [root, '--use-mock-keychain',
    '--disable-features=DeclarativePerformanceObserver'], cwd: home, env, timeout: 45000 });
  app.process().stderr?.on('data', bytes => fs.appendFileSync(path.join(evidence, 'electron-stderr.log'), bytes));
  page = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')),
    'isolated main Electron renderer', 30000);
  page.setDefaultTimeout(13000);
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) report.rendererRequests.push(request.url()); });
  const runtime = await app.evaluate(({ app, BrowserWindow, session }, allowedLoopback) => {
    const win = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL().endsWith('/renderer/index.html'));
    win.setSize(1440, 940); win.show();
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
      (details, callback) => callback({ cancel: details.method !== 'POST' || details.url !== allowedLoopback }));
    return { pid: process.pid, userData: app.getPath('userData'), home: process.env.HOME,
      source: app.getAppPath(), packaged: app.isPackaged };
  }, 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions');
  assert.equal(runtime.userData, profile);
  assert.equal(runtime.home, home);
  assert.equal(runtime.source, root);
  assert.equal(runtime.packaged, false);
  await page.locator('#chat-input').waitFor();
  const info = await page.evaluate(() => window.grokbot.info());
  assert.equal(info.runtime.build.sourceSha256, source);
  report.runtime.push(runtime);
}

async function setAccount(person) {
  const status = { configured: true, connected: Boolean(person), account: person,
    sync: { state: 'idle', enabledKinds: [] }, devices: [] };
  // The account adapter alone is synthetic. Commands still use the real preload,
  // sender check and workspace service. No fake renderer-supplied authorship.
  await app.evaluate(({ app }, status) => {
    const load = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json');
    const { PlatformAccountClient } = load('./src/platform-account-client');
    globalThis.__ownedAccount = status;
    PlatformAccountClient.prototype.snapshot = async function () { return structuredClone(globalThis.__ownedAccount); };
  }, status);
  await page.evaluate(status => document.dispatchEvent(new CustomEvent('openbot:platform-account-status', { detail: status })), status);
}

async function close() {
  if (!app) return;
  const closing = app;
  app = null;
  const proof = await gracefulClose(closing, evidence, { timeoutMs: 35000 });
  assert.equal(proof.graceful, true);
  assert.equal(proof.exitCode, 0);
  assert.equal(proof.signalCode, null);
  report.exits.push({ pid: proof.pid, graceful: proof.graceful, exitCode: proof.exitCode, signalCode: proof.signalCode });
  const archive = await waitForProfileArchive({ home: profile, archiveRoot: profile + '.unified-recovery', timeoutMs: 60000 });
  assert.equal(archive.status, 'complete');
  report.archives.push(archive.status); save();
}

async function invoke(method, payload = {}) {
  const result = await page.evaluate(({ method, input }) => window.grokbot[method](input), { method, input: { ...scope, ...payload } });
  assert.equal(result?.ok, true, JSON.stringify(result));
  return result;
}
const command = (action, payload, operationId = 'project-session-e2e:' + crypto.randomUUID()) =>
  invoke('unifiedWorkspaceCommand', { action, operationId, ...payload });
const ref = value => ({ type: value.type, id: value.id });
const workspace = () => invoke('unifiedWorkspaceState');
const detail = value => invoke('unifiedWorkspaceDetail', { ref: ref(value) });
const pageFor = value => page.locator('[data-ouw-page-ref="' + value.type + ':' + value.id + '"]');
const composer = () => page.locator('.ouw-composer-input');
const message = (thread, id) => pageFor(thread).locator('[data-ouw-session-message-id="' + id + '"]');
const portraitIn = (thread, id) => message(thread, id).locator('[data-ouw-account-avatar] img');
async function openProject(project) {
  await page.locator('#bot-pane-tab-sessions').click();
  await page.locator('[data-bot-related-project="' + project.id + '"]').click();
  await pageFor(project).waitFor({ state: 'visible' });
}
async function openThread(project, thread) {
  await openProject(project);
  await pageFor(project).locator('[data-ouw-project-thread="' + thread.id + '"]').click();
  await pageFor(thread).waitFor({ state: 'visible' });
  await page.waitForFunction(id => document.querySelector('.ouw-composer-host')?.dataset.threadId === id, thread.id);
}
async function capture(name) {
  await page.screenshot({ path: path.join(evidence, name + '.png'), animations: 'disabled' });
  report.screenshots.push(name + '.png'); save();
}
function visibleWithinScrollHost(locator, label) {
  return until(async () => locator.evaluate(node => {
    const host = node.closest('.ouw-page-host');
    const box = node.getBoundingClientRect();
    const clip = host.getBoundingClientRect();
    const topElement = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const inside = box.width > 0 && box.height > 0 && box.top >= Math.max(0, clip.top) &&
      box.bottom <= Math.min(innerHeight, clip.bottom) && box.left >= Math.max(0, clip.left) &&
      box.right <= Math.min(innerWidth, clip.right);
    return inside && node.contains(topElement) && {
      rect: { top: box.top, bottom: box.bottom, left: box.left, right: box.right },
      scrollViewport: { top: clip.top, bottom: clip.bottom, left: clip.left, right: clip.right },
      scrollTop: host.scrollTop, hit: topElement.tagName,
    };
  }), label, 5000);
}
async function counts(thread) {
  const [state, threadData] = await Promise.all([workspace(), detail(thread)]);
  return { messages: threadData.messages.length, runs: threadData.runs.length, threads: state.threads.length,
    tasks: state.tasks.length, botMessages: state.botMessages.length, waits: state.botWaits.length };
}
function assertPortrait(node, src) {
  return until(async () => (await node.count()) === 1 && await node.evaluate((image, expected) =>
    image.complete && image.naturalWidth > 0 && image.getAttribute('src') === expected && image.alt === '', src),
  'loaded matching account portrait with decorative alt');
}

(async () => {
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({
      apiKey: 'OWNED_PROJECT_SESSION_LOOPBACK', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      model, profiles: [], activeProfileId: '',
    }), { mode: 0o600 });
    await prepareUnifiedProfile({ home: profile, archiveRoot: profile + '.unified-recovery',
      upgradeOwnerStores: true, isBoundaryHeld: () => !app });
    await launch();
    await setAccount(account);
    await page.locator('#ob-sidebar-account[data-account-state="connected"]').waitFor();
    const state = await workspace();
    const participant = ref(state.bots.find(bot => bot.botId === bots[0].id));
    const worker = ref(state.bots.find(bot => bot.botId === bots[1].id));
    const project = (await command('createProject', { name: '工程会话验收' })).entity;
    await command('relate', { subjectRef: participant, predicate: 'bot_owns_project', objectRef: ref(project) });
    const task = (await command('createTask', { goal: '核查工程原会话', acceptanceCriteria: '核对作者与目标会话',
      ownerBotRef: participant, primaryProjectId: project.id })).entity;
    const work = dir('project-root');
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, work);
    const workRoot = (await invoke('unifiedWorkspaceBindRoot', { operationId: 'project-session-e2e:root', projectId: project.id })).entity;
    const common = { title: '同名工程会话', primaryProjectId: project.id, participatingBotRef: participant, rootId: workRoot.id };
    const threadA = (await command('createThread', { ...common, taskId: task.id }, threadAOperation)).entity;
    const threadB = (await command('createThread', common)).entity;
    assert.equal(threadA.id, threadAId);
    assert.notEqual(threadA.id, threadB.id);
    await openThread(project, threadA);
    const current = pageFor(threadA);
    const before = await counts(threadA);
    const historical = message(threadA, 'owned-old-input');
    const automated = message(threadA, 'owned-continuation');
    assert.equal(await historical.getAttribute('data-ouw-message-author'), 'unverified');
    assert.match(await historical.innerText(), /历史输入/);
    assert.equal(await historical.locator('img').count(), 0);
    assert.match(await automated.innerText(), /定时续办/);
    assert.equal(await automated.locator('[data-ouw-account-avatar], img').count(), 0);
    assert.notEqual(await automated.getAttribute('data-ouw-message-author'), 'human');
    const focus = current.locator('[data-ouw-project-continue]');
    await focus.press('Enter');
    assert.equal(await composer().evaluate(node => document.activeElement === node), true);
    assert.equal(await page.locator('.ouw-composer-host').getAttribute('data-thread-id'), threadA.id);
    assert.equal(await current.locator('[data-ouw-bot-message-form]').count(), 0);
    assert.equal(await current.getByRole('button', { name: /发消息给参与 BOT/ }).count(), 0);
    assert.deepEqual(await counts(threadA), before);
    assert.equal(report.requests.length, 0);
    pass('Right rail opened exact same-name project session; only explicit send can start work', { projectId: project.id, threadId: threadA.id });

    await composer().fill(humanText);
    await page.locator('.ouw-composer-actions').getByRole('button', { name: '发送', exact: true }).click();
    const settled = await until(async () => {
      const received = await detail(threadA);
      return received.runs.some(run => run.status === 'done') && received.messages.some(entry => entry.text === replyText) ? received : null;
    }, 'same-thread run and persisted reply', 35000);
    const sent = settled.messages.find(entry => entry.text === humanText);
    const response = settled.messages.find(entry => entry.text === replyText);
    assert.equal(settled.messages.filter(entry => entry.text === humanText).length, 1);
    assert.equal(sent.role, 'user');
    assert.equal(sent.author?.kind, 'human');
    assert.equal(sent.author?.accountId, account.id);
    assert.equal(response.role, 'bot');
    assert.equal(report.requests.length, 1);
    assert.equal(report.requests[0].lastUser, humanText);
    assert.equal((await detail(threadB)).messages.length, 0);
    assert.equal(await message(threadA, sent.id).getAttribute('data-ouw-message-author'), 'human');
    assert.equal(await message(threadA, sent.id).locator('.ouw-message-role').innerText(), '你');
    await assertPortrait(portraitIn(threadA, sent.id), portrait);
    assert.equal(await message(threadA, response.id).getAttribute('data-ouw-message-author'), 'bot');
    assert.equal(await message(threadA, response.id).locator('[data-ouw-account-avatar]').count(), 0);
    pass('One real composer send persists the host account author and one distinct Bot result in exact thread', {
      threadId: threadA.id, messageId: sent.id, responseId: response.id, runId: sent.runId, otherThread: threadB.id,
    });
    await capture('project-session-zh-light-1440');

    await composer().fill('保留在原会话的未发送草稿');
    const beforeCollaborating = await counts(threadA);
    const taskAction = current.locator('[data-ouw-project-collaboration-task]');
    await taskAction.click();
    await pageFor(task).waitFor({ state: 'visible' });
    await pageFor(task).getByRole('button', { name: /^委派/ }).click();
    const form = pageFor(task).locator('.ouw-inline-form').filter({ hasText: '委派任务' });
    await form.waitFor();
    const select = form.locator('select');
    assert.equal(await select.locator('option[value="' + worker.id + '"]').count(), 1);
    assert.deepEqual(await counts(threadA), beforeCollaborating);
    assert.equal(report.requests.length, 1, 'looking at delegation must not execute another run');
    await openThread(project, threadB);
    assert.equal(await composer().inputValue(), '');
    await openThread(project, threadA);
    assert.equal(await composer().inputValue(), '保留在原会话的未发送草稿');
    pass('Linked task exposes Bot delegation; opening it and switching A → B → A never sends or moves a draft');

    const beforeSwitch = await counts(threadA);
    await composer().focus();
    await setAccount(other);
    await until(async () => !(await portraitIn(threadA, sent.id).count()), 'photo withheld for different account');
    assert.notEqual(await message(threadA, sent.id).locator('.ouw-message-role').innerText(), '你');
    assert.equal(await composer().evaluate(node => document.activeElement === node), true);
    assert.equal(await composer().inputValue(), '保留在原会话的未发送草稿');
    assert.deepEqual(await counts(threadA), beforeSwitch);
    await setAccount(account);
    await assertPortrait(portraitIn(threadA, sent.id), portrait);
    pass('Switching to another account never relabels the original sender or steals focus');
    await app.evaluate(({ BrowserWindow, nativeTheme }) => {
      const win = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL().endsWith('/renderer/index.html'));
      win.setSize(980, 820);
      nativeTheme.themeSource = 'dark';
    });
    await capture('project-session-zh-dark-980');
    const outputDelegate = message(threadA, response.id).locator('[data-ouw-project-delegate-message]');
    await outputDelegate.evaluate(node => node.scrollIntoView({ block: 'center' }));
    const outputDelegateInViewport = await visibleWithinScrollHost(outputDelegate, 'Bot output delegation is reachable');
    await outputDelegate.click({ trial: true });
    await capture('project-session-bot-output-action');
    const msgAction = message(threadA, sent.id).locator('[data-ouw-project-delegate-message]');
    await msgAction.press('Enter');
    const delegation = current.locator('[data-ouw-delegate-form]');
    await delegation.waitFor();
    assert.equal(await delegation.locator('select').inputValue(), '');
    assert.match(await delegation.innerText(), /只引用这一条消息/);
    await delegation.locator('select').selectOption(worker.id);
    await delegation.locator('textarea').fill(delegateGoal);
    await capture('project-session-delegation');
    assert.equal(report.requests.length, 1, 'preparing delegation must not start a model');
    await delegation.getByRole('button', { name: '确认委派', exact: true }).click();
    const child = await until(async () => (await workspace()).tasks.find(item =>
      item.parentWorkTaskId === task.id && item.goal === delegateGoal), 'delegation creates ready child');
    await pageFor(child).waitFor({ state: 'visible' });
    assert.equal(child.status, 'ready');
    assert.equal(child.ownerBotRef.id, worker.id);
    assert.equal(child.returnThreadId, threadA.id);
    assert.deepEqual(child.delegationContextRefs, [{ type: 'Thread', id: threadA.id, messageIds: [sent.id] }]);
    assert.equal(report.requests.length, 1, 'confirming delegation must not start a model');
    const childBefore = await detail(child);
    assert.equal(childBefore.threads.length, 1);
    assert.equal(childBefore.runs.length, 0);
    await page.locator('.ouw-composer-actions').getByRole('button', { name: '开始任务', exact: true }).click();
    const returned = await until(async () => {
      const checked = await detail(threadA);
      return checked.messages.some(entry => entry.resultAvailable === true && entry.text.includes(delegateReply)) && checked;
    }, 'worker result returns to exact original project session', 35000);
    const returnedMessage = returned.messages.find(entry => entry.resultAvailable === true);
    assert.equal(returned.messages.filter(entry => entry.resultAvailable === true).length, 1);
    assert.equal(returnedMessage.resultRef.taskId, child.id);
    assert.equal(returnedMessage.resultRef.threadId, childBefore.threads[0].id);
    assert.equal(returnedMessage.resultRef.executorBotRef.id, worker.id);
    assert.equal(report.requests.length, 2);
    assert.deepEqual(
      ['sentSelected', 'sentOld', 'sentAutomated', 'sentOriginalReply'].map(key => report.requests[1][key]),
      [true, false, false, false], 'only the selected source message reaches the delegated Bot');
    await openThread(project, threadA);
    const returnedRow = message(threadA, returnedMessage.id);
    const returnedAuthor = returnedRow.locator('.ouw-message-role');
    assert.equal(await returnedRow.getAttribute('data-ouw-message-author'), 'bot');
    assert.equal(await returnedAuthor.innerText(), '验收 Bot');
    await returnedRow.evaluate(node => node.scrollIntoView({ block: 'center' }));
    const resultInViewport = await visibleWithinScrollHost(returnedRow, 'complete worker result fits scroll viewport');
    const authorInViewport = await visibleWithinScrollHost(returnedAuthor, 'exact worker name fits scroll viewport');
    pass('Explicit delegation gives the selected Bot one source message and returns its result to the original thread', {
      delegatedTaskId: child.id, workerThreadId: returnedMessage.resultRef.threadId, originalThreadId: threadA.id,
      selectedMessageId: sent.id, resultMessageId: returnedMessage.id, resultInViewport, authorInViewport, outputDelegateInViewport,
    });
    await capture('project-session-bot-return');
    await close();

    await launch();
    await setAccount(account);
    await openThread(project, threadA);
    const persisted = await detail(threadA);
    assert.deepEqual(persisted.messages, returned.messages);
    assert.deepEqual(persisted.entity.executionBinding, threadA.executionBinding);
    assert.equal(persisted.entity.rootId, workRoot.id);
    assert.equal(await composer().inputValue(), '保留在原会话的未发送草稿');
    await assertPortrait(portraitIn(threadA, sent.id), portrait);
    assert.equal(report.requests.length, 2, 'normal reopen must not replay work');
    pass('Normal restart preserves original session, executor binding, work folder, transcript and draft without replay');

    await openThread(project, threadB);
    await composer().fill(handoffInput);
    await page.locator('.ouw-composer-actions').getByRole('button', { name: '发送', exact: true }).click();
    const handoffSource = await until(async () => {
      const checked = await detail(threadB);
      return checked.runs.some(run => run.status === 'done') && checked.messages.length === 2 && checked;
    }, 'no-task source session has two persisted messages', 35000);
    const handoffSourceMessage = handoffSource.messages.find(entry => entry.text === handoffInput);
    assert.equal(report.requests.length, 3);
    await pageFor(threadB).locator('[data-ouw-project-handoff]').click();
    const handoffForm = pageFor(threadB).locator('.ouw-inline-form').filter({ hasText: '继续会话并传递上下文' });
    await handoffForm.waitFor();
    assert.equal(await handoffForm.locator('select').inputValue(), '');
    assert.equal(await handoffForm.locator('input[type="checkbox"]:checked').count(), 0);
    assert.equal(await handoffForm.locator('[data-ouw-context-kind="message"]').count(), 2);
    await handoffForm.locator('select').selectOption(worker.id);
    await handoffForm.locator('[data-ouw-context-message-id="' + handoffSourceMessage.id + '"]').check();
    assert.equal(await handoffForm.locator('input[type="checkbox"]:checked').count(), 1);
    await handoffForm.getByRole('button', { name: '创建继续会话', exact: true }).click();
    const handoffThread = await until(async () => (await workspace()).threads.find(entry => entry.continuedFromThreadId === threadB.id),
      'one continued thread created from no-task session');
    await pageFor(handoffThread).waitFor({ state: 'visible' });
    const handoffDetail = await detail(handoffThread);
    assert.equal(handoffThread.primaryProjectId, project.id);
    assert.equal(handoffThread.botRef.id, worker.id);
    assert.equal(handoffThread.primaryTaskId, null);
    assert.deepEqual(handoffThread.handoffContextRefs, [{ type: 'Thread', id: threadB.id, messageIds: [handoffSourceMessage.id] }]);
    assert.equal(handoffDetail.runs.length, 0);
    assert.deepEqual((await detail(threadB)).messages, handoffSource.messages);
    assert.equal(report.requests.length, 3, 'creating a handoff must not auto-run the new session');
    pass('Standalone session handoff starts with no recipient or checked refs; it preserves source and only selected message', {
      fromThreadId: threadB.id, toThreadId: handoffThread.id, selectedMessageId: handoffSourceMessage.id,
    });
    await close();
    assert.deepEqual(report.pageErrors, []);
    assert.deepEqual(report.rendererRequests, []);
    assert.equal(report.loopbackError, undefined);
    report.sourceStable = fingerprint(root).sourceSha256 === source;
    assert.equal(report.sourceStable, true, 'source changed during this run; rerun against frozen bytes');
    report.ok = true;
  } catch (error) {
    report.error = error.stack;
    console.error(error.stack);
    if (app && page) {
      try {
        report.failureText = (await page.locator('body').innerText()).slice(-3500);
        await capture('failure');
      } catch (_) {}
    }
    process.exitCode = 1;
  } finally {
    try { await close(); } catch (error) { report.closeError = error.stack; report.ok = false; process.exitCode = 1; }
    server.closeAllConnections();
    server.close();
    save();
  }
})();
