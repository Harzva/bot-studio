#!/usr/bin/env node
'use strict';

// Actual Electron/preload/IPC/TaskBoard and durable organization service.
// Every identity, profile and model endpoint in this test is owned synthetic
// data. The canonical App, installed CLIs and external model accounts are never
// used. Opening the dashboard must remain an observation, not initialization.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const http = require('node:http'), crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { more } = require('./ui-helpers');
const { seed, write, until, sleep, gracefulClose } = require('./org-chart-fixtures');
const { fingerprint } = require('../src/build-fingerprint');
const officePage = require('./office-page-harness');

const root = path.resolve(__dirname, '..');
const sourceStart = fingerprint(root);
const harnessFiles = ['test/bot-dashboard.e2e.js', 'test/org-chart-fixtures.js', 'test/ui-helpers.js', 'test/office-page-harness.js'];
const harnessHashes = () => Object.fromEntries(harnessFiles.map(file => [file,
  crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')]));
const harnessStart = harnessHashes();
const selectedApp = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
if (selectedApp && (!selectedApp.endsWith('.app') || selectedApp === path.join(os.homedir(), 'Applications', 'OpenBot.app'))) {
  throw new Error('Use a distinct owned candidate App, never the canonical App');
}
if (selectedApp && fs.existsSync(path.join(os.homedir(), 'Applications', 'OpenBot.app')) &&
    fs.realpathSync(selectedApp) === fs.realpathSync(path.join(os.homedir(), 'Applications', 'OpenBot.app'))) {
  throw new Error('Candidate path resolves to the canonical App');
}
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dashboard-evidence-')));
const officeIdentity = officePage.admit(selectedApp,output,root,process.env.OPENBOT_E2E_APP);
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dashboard-owned-'));
const home = path.join(owned, 'data'), userHome = path.join(owned, 'user');
const checks = [], screenshots = [], layouts = [], identities = [], teardown = [], errors = [], requests = [], snapshots = [], delayedResponses = [];
let app, page, server, failure, spaces, bots, activeTask;
const UI = {
  dialog: '#org-workspaces-dialog', dashboard: '#org-bot-dashboard', summary: '#org-bot-dashboard-summary',
  profile: '#org-bot-dashboard-profile', refresh: '#org-bot-dashboard-refresh',
  chartMode: '#org-workspaces-view-chart', chatMode: '#org-workspaces-view-chat',
  dashboardMode: '#org-workspaces-view-dashboard', chartData: '#org-chart-view-data',
  row: '[data-dashboard-bot]', node: '.org-chart-node'
};

function record(name) { checks.push({ name, ok: true }); console.log('PASS ' + name); }
function tree(dir) {
  if (!fs.existsSync(dir)) return null;
  const entries = [];
  function visit(base, prefix) {
    for (const name of fs.readdirSync(base).sort()) {
      const file = path.join(base, name), relative = prefix + name, stat = fs.lstatSync(file);
      assert(!stat.isSymbolicLink(), 'Owned fixture tree must not contain symlinks');
      if (stat.isDirectory()) { entries.push([relative + '/', stat.mode & 0o777]); visit(file, relative + '/'); }
      else entries.push([relative, stat.mode & 0o777, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]);
    }
  }
  visit(dir, ''); return entries;
}
function privateTrees() {
  return Object.fromEntries(['org-workspaces', 'dsh', 'agent-workspace'].map(name => [name, tree(path.join(home, name))]));
}
async function invoke(method, value) {
  return page.evaluate(async ({ method, value }) => {
    try { return await window.grokbot[method](value); }
    catch (error) { return { rejected: true, message: error.message }; }
  }, { method, value });
}
async function snapshot(query, label) {
  const result = await invoke('botDashboardSnapshot', { range: '7d', ...query });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert(!/OWNED_PRIVATE_|OWNED_GRAPH_LOOPBACK_KEY|127\.0\.0\.1|requestDigest|conversationId|apiKey/.test(JSON.stringify(result)),
    'Read model must contain public metadata and counts only');
  if (label) snapshots.push({ label, value: result });
  return result;
}
async function capture(name) {
  await sleep(140); await page.screenshot({ path: path.join(output, name + '.png') }); screenshots.push(name + '.png');
  layouts.push(await page.evaluate(name => {
    const modal = document.querySelector('#org-workspaces-dialog .org-workspaces-window')?.getBoundingClientRect();
    return { name, width: innerWidth, height: innerHeight, dark: matchMedia('(prefers-color-scheme: dark)').matches,
      modal: modal ? { x: modal.x, y: modal.y, width: modal.width, height: modal.height } : null };
  }, name + '.png'));
}
async function metric(key) {
  return page.locator(UI.summary + ' [data-metric="' + key + '"] .org-bot-dashboard-metric-value').innerText();
}
async function profile(name) {
  await until(async () => await page.locator(UI.profile + ' .org-bot-dashboard-profile-name').textContent() === name,
    'dashboard profile ' + name);
}
async function dashboard() {
  await more(page, '#btn-bot-dashboard');
  await page.locator(UI.dialog).waitFor({ state: 'visible' });
  await page.locator(UI.refresh).waitFor({ state: 'visible' });
}
async function clickNode(kind, botId, spaceId) {
  const selector = UI.node + '[data-kind="' + kind + '"][data-bot-id="' + botId + '"]' +
    (spaceId ? '[data-space-id="' + spaceId + '"]' : '');
  await page.locator(selector).click();
}
async function settleTask(taskId, expected) {
  return until(async () => {
    const result = await invoke('listTasks');
    const task = result.tasks?.find(task => task.id === taskId);
    if (!task || ['queued', 'running'].includes(task.status)) return false;
    assert.equal(task.status, expected, JSON.stringify(task)); return task;
  }, 'task ' + taskId + ' ' + expected);
}
async function settleSpace(selection, runId) {
  return until(async () => {
    const result = await invoke('orgWorkspaceView', selection);
    const run = result.runs?.find(run => run.id === runId);
    if (!run || run.status === 'running') return false;
    assert.equal(run.status, 'done', JSON.stringify(run)); return result;
  }, 'space run ' + runId);
}
async function launch(label) {
  officePage.admit(selectedApp,output,root,process.env.OPENBOT_E2E_APP);
  let env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) ||
      ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
  Object.assign(env, { HOME: userHome, OPENBOT_USERDATA: home, PATH: '/usr/bin:/bin' });
  if(officePage.isOffice(selectedApp))env=officePage.environment({owned,home,userHome});
  const executable = selectedApp && path.join(selectedApp, 'Contents/MacOS/OpenBot');
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 35000 });
  page = await app.firstWindow(); page.setDefaultTimeout(12000); page.on('pageerror', error => errors.push(error.message));
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1420, 960));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), home: app.getPath('userData'), version: app.getVersion(), packaged: app.isPackaged, pid: process.pid }));
  assert.equal(identity.path, selectedApp ? path.join(selectedApp, 'Contents/Resources/app.asar') : root);
  assert.equal(identity.home, home); assert.equal(identity.packaged, Boolean(selectedApp));
  if (selectedApp) {
    assert.equal(identity.version, require('../package.json').version);
    const info = await invoke('info'); assert.equal(info.runtime.build.sourceSha256, sourceStart.sourceSha256);
    identity.sourceSha256 = info.runtime.build.sourceSha256;
  }
  identities.push({ label, ...identity }); await sleep(350);
}
async function close() {
  if (!app) return;
  const closing = app; app = null; page = null;
  try { teardown.push(officePage.isOffice(selectedApp)?await officePage.close(closing,output,home):await gracefulClose(closing, output)); }
  catch (error) { teardown.push(error.quitProof || { graceful: false, error: error.message }); throw error; }
}

// This test-only wrapper delays the real, permission-checked IPC result. It
// never supplies invented data or bypasses the production handler. Shape-check
// Electron's pinned registry before use and restore the exact original after
// each scenario. The app has an owned home and is never the canonical install.
async function holdNextDashboardResponse() {
  const proof = await app.evaluate(({ ipcMain }) => {
    const channel = 'bot-dashboard:snapshot';
    if (!(ipcMain._invokeHandlers instanceof Map)) throw new Error('Review Electron IPC delay fixture after registry changes');
    const original = ipcMain._invokeHandlers.get(channel);
    if (typeof original !== 'function') throw new Error('Production dashboard handler is missing');
    const fixture = globalThis.__dashboardDelayFixture = { original, pending: false, restored: false, release: null, holdNext: true };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (...args) => {
      const actual = await original(...args);
      if (fixture.holdNext) {
        fixture.holdNext = false; fixture.pending = true;
        await new Promise(resolve => { fixture.release = resolve; });
        fixture.pending = false;
      }
      return actual;
    });
    return { channel, wrapsProductionHandler: true, suppliesSyntheticResponse: false };
  });
  delayedResponses.push(proof);
}
async function releaseDashboardResponse() {
  await app.evaluate(() => {
    const fixture = globalThis.__dashboardDelayFixture;
    if (!fixture || typeof fixture.release !== 'function') throw new Error('Dashboard delay fixture was not reached');
    fixture.release();
  });
  await until(() => app.evaluate(() => !globalThis.__dashboardDelayFixture.pending), 'actual delayed response released');
  await app.evaluate(({ ipcMain }) => {
    const fixture = globalThis.__dashboardDelayFixture;
    ipcMain.removeHandler('bot-dashboard:snapshot');
    ipcMain.handle('bot-dashboard:snapshot', fixture.original);
    fixture.restored = true;
  });
  delayedResponses.at(-1).restoredOriginalHandler = true;
}

(async () => {
  if (fs.existsSync(path.join(output, 'verification.json'))) throw new Error('Use fresh evidence output; previous results must remain intact');
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  try {
    server = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), input = JSON.stringify(body.messages || []);
      const marker = ['DASH_CHAT', 'DASH_TASK_DONE', 'DASH_TASK_HOLD', 'DASH_SPACE_ENG', 'DASH_SPACE_QA', 'DASH_SPACE_DESIGN']
        .find(value => input.includes(value)) || 'UNEXPECTED';
      const entry = { method: req.method, path: req.url, marker, stream: Boolean(body.stream), closed: false };
      requests.push(entry); res.on('close', () => { entry.closed = true; });
      if (marker === 'DASH_TASK_HOLD') return; // Cancel through the real TaskBoard below.
      const answer = '受控测试结果 ' + marker;
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: answer }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }) + '\n\ndata: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    fs.mkdirSync(userHome, { recursive: true, mode: 0o700 });
    bots = seed(home, 'http://127.0.0.1:' + server.address().port + '/v1');
    const data = JSON.parse(fs.readFileSync(path.join(home, 'bots.json'), 'utf8'));
    const worker = data.bots.find(bot => bot.id === 'verify');
    Object.assign(worker, { title: '质量验证', section: '工程', description: '核对交付并报告证据',
      tags: [{ type: 'skill', label: '验证' }], agentWorkspaceProfile: { specialties: ['严谨复核'] } });
    write(path.join(home, 'bots.json'), data);
    await launch('initial');
    const startupOrganization = await invoke('orgWorkspaceState');
    assert.equal(startupOrganization.primaryBotId, 'brain');
    assert.deepEqual(startupOrganization.bots.map(bot => bot.id).sort(), bots.map(bot => bot.id).sort());
    assert.equal(startupOrganization.spaces.length, 0);
    assert.equal(requests.length, 0);
    assert.equal(fs.existsSync(path.join(home, 'bot-call-stats.json')), false);
    const before = privateTrees();
    let result = await snapshot({ botId: 'brain' }, 'uninitialized-ceo');
    assert.equal(result.view, 'ceo'); assert.equal(result.summary.botCount, bots.length);
    assert.equal(result.organization.status, 'ready'); assert.equal(result.summary.spaceCount, 0);
    assert.equal(result.summary.invocations, null); assert.equal(result.coverage.callsStatus, 'not-started');
    await page.locator('#chat-input').fill('尚未发送的普通对话草稿');
    await dashboard(); await profile('HarvisBrain');
    assert.equal(await metric('invocations'), '未知');
    await page.locator(UI.refresh).click(); await profile('HarvisBrain');
    await capture('01-uninitialized-light');
    assert.deepEqual(privateTrees(), before);
    assert.deepEqual(await invoke('orgWorkspaceState'), startupOrganization);
    assert.equal(fs.existsSync(path.join(home, 'bot-call-stats.json')), false);
    assert.equal(requests.length, 0);
    record('dashboard entry and refresh preserve the initialized seed organization without invented spaces, private leaks or model calls');
    await page.keyboard.press('Escape'); await page.locator(UI.dialog).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#chat-input').inputValue(), '尚未发送的普通对话草稿');
    assert.equal(await page.locator('#btn-more').evaluate(node => document.activeElement === node), true);
    record('Escape returns focus to the actual More opener and preserves the ordinary chat draft');
    await page.locator('#chat-input').fill('');

    await page.evaluate(() => {
      window.__dashboardChatEvents = [];
      window.grokbot.onDone(value => window.__dashboardChatEvents.push({ channel: 'done', value }));
      window.grokbot.onError(value => window.__dashboardChatEvents.push({ channel: 'error', value }));
    });
    const chatBot = page.locator('#bot-list .bot-item[data-id="verify"] .bot-select');
    await chatBot.focus(); await chatBot.press('Enter');
    await page.locator('#chat-input').fill('DASH_CHAT'); await page.locator('#btn-send').click();
    await until(async () => await page.evaluate(() => window.__dashboardChatEvents.length > 0), 'plain chat finished');
    const chatEvents = await page.evaluate(() => window.__dashboardChatEvents);
    assert.equal(chatEvents.length, 1); assert.equal(chatEvents[0].channel, 'done');
    assert.equal(typeof chatEvents[0].value.streamId, 'string'); assert(chatEvents[0].value.streamId);

    result = await snapshot({ botId: 'verify' }, 'after-plain-chat');
    assert.equal(result.view, 'bot'); assert.equal(result.summary.invocations, 1);
    assert.equal(result.coverage.callsStatus, 'recorded'); assert(result.coverage.callsSince > 0);
    assert.equal(requests.filter(item => item.marker === 'DASH_CHAT').length, 1);
    assert.equal(fs.statSync(path.join(home, 'bot-activity.json')).mode & 0o777, 0o600);
    record('ordinary no-tool API chat persists one top-level invocation with a real start date');

    for (const spec of [
      { name: '研发空间', leaderBotId: 'devlead', memberBotIds: ['devlead', 'verify', 'build'] },
      { name: '验证空间', leaderBotId: 'devlead', memberBotIds: ['devlead', 'verify'] },
      { name: '设计空间', leaderBotId: 'designlead', memberBotIds: ['designlead', 'verify', 'visual'] }
    ]) { const created = await invoke('orgWorkspaceCreate', spec); assert(!created.rejected, JSON.stringify(created)); }
    const organization = await invoke('orgWorkspaceState');
    spaces = Object.fromEntries(organization.spaces.map(space => [space.name, space.id])); assert.equal(organization.spaces.length, 3);
    const done = await invoke('dispatchTask', { botId: 'verify', title: '受控文字交付', instruction: 'DASH_TASK_DONE', mode: 'text' });
    assert.equal(done.ok, true, JSON.stringify(done)); await settleTask(done.task.id, 'done');
    const held = await invoke('dispatchTask', { botId: 'build', title: '受控可取消任务', instruction: 'DASH_TASK_HOLD', mode: 'text' });
    assert.equal(held.ok, true, JSON.stringify(held)); activeTask = held.task.id;
    await until(() => requests.some(item => item.marker === 'DASH_TASK_HOLD'), 'actual held task reached loopback model');
    result = await snapshot({ botId: 'brain' }, 'active-task-ceo');
    assert.equal(result.summary.activeTasks, 1); assert.equal(result.summary.taskCount, 2); assert.equal(result.summary.startedTasks, 2);
    const cancelled = await invoke('cancelTask', held.task.id); assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    await settleTask(held.task.id, 'canceled'); activeTask = null;
    await until(() => requests.find(item => item.marker === 'DASH_TASK_HOLD').closed, 'cancelled model HTTP connection closed');
    record('real TaskBoard execution and cancellation record one attempt per task and preserve terminal outcome');

    for (const [name, botId, marker] of [
      ['研发空间', 'verify', 'DASH_SPACE_ENG'], ['验证空间', 'verify', 'DASH_SPACE_QA'], ['设计空间', 'visual', 'DASH_SPACE_DESIGN']
    ]) {
      const selection = { spaceId: spaces[name], botId, mode: 'private' };
      const request = { ...selection, text: marker, requestId: 'owned_dashboard_' + marker.toLowerCase() };
      const sent = await invoke('orgWorkspaceSend', request); assert(!sent.rejected, JSON.stringify(sent)); assert(sent.runId);
      await settleSpace(selection, sent.runId);
      const duplicate = await invoke('orgWorkspaceSend', request); assert(!duplicate.rejected, JSON.stringify(duplicate));
      assert.equal(duplicate.runId, sent.runId);
      assert.equal(requests.filter(item => item.marker === marker).length, 1);
    }
    result = await snapshot({ botId: 'brain' }, 'ceo');
    assert.equal(result.summary.botCount, bots.length); assert.equal(result.summary.spaceCount, 3);
    assert.equal(result.summary.managedSpaceCount, 0); assert.equal(result.summary.invocations, 6);
    assert.equal(result.summary.taskCount, 2); assert.equal(result.summary.doneTasks, 1); assert.equal(result.summary.canceledTasks, 1);
    assert.equal(result.summary.activeTasks, 0); assert.equal(result.bots.filter(bot => bot.id === 'verify').length, 1);
    const leader = await snapshot({ botId: 'devlead' }, 'leader');
    assert.equal(leader.view, 'leader'); assert.equal(leader.summary.spaceCount, 2); assert.equal(leader.summary.managedSpaceCount, 2);
    assert.equal(leader.summary.botCount, 3); assert.equal(leader.summary.invocations, 2);
    assert.equal(leader.summary.taskCount, null); assert.equal(leader.summary.activeTasks, null);
    assert.deepEqual(leader.bots.map(bot => bot.id).sort(), ['build', 'devlead', 'verify']);
    const bot = await snapshot({ botId: 'verify' }, 'bot');
    assert.equal(bot.view, 'bot'); assert.equal(bot.summary.invocations, 4); assert.equal(bot.summary.taskCount, 1);
    assert.equal(bot.summary.doneTasks, 1); assert.equal(bot.summary.memberSpaceCount, 3); assert.equal(bot.summary.managedSpaceCount, 0);
    assert.equal(bot.profile.title, '质量验证'); assert.equal(bot.profile.description, '核对交付并报告证据');
    record('CEO leader and Bot scopes use actual roles, de-duplicate shared members, and never attribute global tasks to a space');
    record('repeated durable space request IDs do not start or count another invocation');

    const primaryChat = page.locator('#bot-list .bot-item[data-id="brain"] .bot-select');
    await primaryChat.focus(); await primaryChat.press('Enter');
    await dashboard(); await profile('HarvisBrain');
    assert.equal(await metric('invocations'), '6'); assert.equal(await metric('spaceCount'), '3');
    await capture('02-ceo-light');
    await page.emulateMedia({ colorScheme: 'dark' }); await capture('03-ceo-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.locator('#org-bot-dashboard-scroll').hover(); await page.mouse.wheel(0, 280);
    await until(async () => await page.locator('#org-bot-dashboard-scroll').evaluate(node => node.scrollTop) > 0, 'dashboard user scroll');
    await sleep(160);
    const scrollBeforeRefresh = await page.locator('#org-bot-dashboard-scroll').evaluate(node => node.scrollTop);
    await holdNextDashboardResponse(); await page.locator(UI.refresh).click();
    await until(() => app.evaluate(() => globalThis.__dashboardDelayFixture.pending), 'refresh interaction response held');
    assert.equal(await page.locator(UI.refresh).count(), 0, 'Actual pending state replaces ready dashboard');
    await releaseDashboardResponse(); await page.locator(UI.refresh).waitFor({ state: 'visible' });
    assert.equal(await page.locator(UI.refresh).evaluate(node => document.activeElement === node), true);
    assert(Math.abs(await page.locator('#org-bot-dashboard-scroll').evaluate(node => node.scrollTop) - scrollBeforeRefresh) <= 1);
    record('refresh restores the actual initiating button focus and dashboard scroll position after an asynchronous response');
    await page.locator('[data-fleet-bot="devlead"]').click();
    await page.locator('.org-bot-dashboard-fleet-open-profile').click(); await profile('研发组长');
    assert.equal(await metric('invocations'), '2'); assert.equal(await metric('taskCount'), '未知');
    assert.equal(await page.locator('[data-fleet-bot]').count(), 3);
    await capture('04-leader-light');
    await page.locator('[data-fleet-bot="verify"]').click();
    await page.locator('.org-bot-dashboard-fleet-open-profile').click(); await profile('VerifyBot');
    assert.equal(await metric('invocations'), '4'); assert.equal(await metric('doneTasks'), '1');
    assert((await page.locator(UI.profile).innerText()).includes('质量验证'));
    assert(!(await page.locator(UI.profile).innerText()).includes('[object Object]'));
    await capture('05-bot-light');
    record('visible dashboard rows navigate between role-specific ranges and show unknown counts explicitly');

    await page.locator(UI.chartMode).click(); await page.locator('#org-chart-view').waitFor({ state: 'visible' });
    await clickNode('leader', 'designlead', spaces['设计空间']); await page.locator(UI.chartData).click();
    await profile('设计组长'); assert.equal(await metric('invocations'), '1');
    await page.locator(UI.chartMode).click(); await page.locator('#org-chart-view').waitFor({ state: 'visible' });
    await clickNode('ceo', 'brain'); await page.locator(UI.chartData).click(); await profile('HarvisBrain');
    assert.equal(await metric('spaceCount'), '3');
    record('organization chart CEO and leader details open the correct data view through an explicit action');

    await (await app.browserWindow(page)).evaluate(win => win.setSize(900, 740));
    await capture('06-ceo-compact');
    const bounds = await page.locator(UI.dialog + ' .org-workspaces-window').boundingBox();
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    assert(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width + 1 && bounds.y + bounds.height <= viewport.height + 1);
    const overflow = await page.locator(UI.dashboard).evaluate(node => ({ client: node.clientWidth, scroll: node.scrollWidth }));
    assert(overflow.scroll <= overflow.client + 1, JSON.stringify(overflow));
    await page.emulateMedia({ colorScheme: 'dark' }); await capture('07-ceo-compact-dark');
    await (await app.browserWindow(page)).evaluate(win => win.setSize(700, 760));
    await capture('08-ceo-narrow-dark');
    await page.emulateMedia({ colorScheme: 'light' }); await (await app.browserWindow(page)).evaluate(win => win.setSize(1420, 960));
    record('light dark compact and narrow windows retain the native modal viewport without horizontal dashboard overflow');

    // Returning to a conversation is an explicit action. Drafts must survive a
    // round trip through the read-only dashboard without being sent or copied.
    await page.locator(UI.chatMode).click();
    await page.locator('.org-workspaces-space-item[data-space-id="' + spaces['研发空间'] + '"]').click();
    await page.locator('#org-workspaces-bot').selectOption('verify'); await page.locator('#org-workspaces-mode-private').click();
    await until(async () => !await page.locator('#org-workspaces-composer-input').isDisabled() &&
      await page.locator('#org-workspaces-bot').inputValue() === 'verify' &&
      await page.locator('#org-workspaces-mode-private').getAttribute('aria-pressed') === 'true' &&
      await page.locator('.org-workspaces-space-item[aria-current="true"]').getAttribute('data-space-id') === spaces['研发空间'],
    'verified private space composer ready');
    await page.locator('#org-workspaces-composer-input').fill('空间内保留的未发送草稿');
    await page.locator(UI.dashboardMode).click(); await page.locator(UI.refresh).waitFor({ state: 'visible' });
    await holdNextDashboardResponse();
    await page.locator(UI.refresh).click();
    await until(() => app.evaluate(() => globalThis.__dashboardDelayFixture.pending), 'real dashboard refresh held');
    await page.locator(UI.chatMode).click();
    await until(async () => await page.locator('#org-workspaces-composer-input').inputValue() === '空间内保留的未发送草稿', 'draft restored after dashboard refresh');
    await releaseDashboardResponse();
    await sleep(250); assert.equal(await page.locator('#org-workspaces-composer-input').inputValue(), '空间内保留的未发送草稿');
    assert.equal(await page.locator(UI.chatMode).getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator(UI.dashboard).count(), 0);
    record('late real dashboard refresh cannot overwrite the selected private conversation or its unsent draft');

    const countBeforeRead = requests.length, statsBeforeRead = fs.readFileSync(path.join(home, 'bot-activity.json'));
    const readonlyBefore = privateTrees();
    await page.locator(UI.dashboardMode).click(); await page.locator(UI.refresh).waitFor({ state: 'visible' });
    await page.locator(UI.refresh).click(); await sleep(200);
    assert.equal(requests.length, countBeforeRead); assert.deepEqual(fs.readFileSync(path.join(home, 'bot-activity.json')), statsBeforeRead);
    assert.deepEqual(privateTrees(), readonlyBefore);
    record('dashboard navigation and refresh leave existing organization, execution stores and call ledger byte-identical');
    await page.keyboard.press('Escape'); await page.locator(UI.dialog).waitFor({ state: 'hidden' });
    const countBeforeRestart = requests.length;
    await close(); await launch('reopened');
    result = await snapshot({ botId: 'brain' }, 'reopened');
    assert.equal(result.summary.invocations, 6); assert.equal(result.summary.doneTasks, 1); assert.equal(result.summary.canceledTasks, 1);
    assert.equal(result.summary.activeTasks, 0); assert.equal(requests.length, countBeforeRestart);
    await dashboard(); await profile('HarvisBrain'); assert.equal(await metric('invocations'), '6');
    await capture('09-reopened-ceo');
    record('restart restores durable counts and terminal tasks without replaying completed or canceled work');
    assert.equal(requests.length, 6); assert(!requests.some(item => item.marker === 'UNEXPECTED'));
    assert.equal(errors.length, 0, JSON.stringify(errors));
    record('only six owned loopback model requests occur and no renderer error is emitted');
    await close();
    assert.equal(fingerprint(root).sourceSha256, sourceStart.sourceSha256, 'Runtime source must remain frozen during acceptance');
    assert.deepEqual(harnessHashes(), harnessStart, 'Harness must remain frozen during acceptance');
    record('source and harness stay frozen and both isolated Apps exit normally with code zero and no process signal');
  } catch (error) { failure = error; console.error(error.stack); }
  finally {
    if (app) {
      try {
        await app.evaluate(({ ipcMain }) => {
          const fixture = globalThis.__dashboardDelayFixture;
          if (fixture && !fixture.restored) {
            if (typeof fixture.release === 'function') fixture.release();
            ipcMain.removeHandler('bot-dashboard:snapshot');
            ipcMain.handle('bot-dashboard:snapshot', fixture.original);
            fixture.restored = true;
          }
        });
      } catch (error) { failure ||= error; }
    }
    if (activeTask && page) { try { await invoke('cancelTask', activeTask); } catch (_) {} }
    try { await close(); } catch (error) { failure ||= error; }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    let ownedProfileRemoved = false;
    if (!failure && teardown.length && teardown.every(item => item.graceful && item.exitCode === 0 && item.signalCode === null)) {
      try {
        if(officePage.isOffice(selectedApp))officePage.assertArchives(teardown,home);
        assert(owned.startsWith(path.join(os.tmpdir(), 'openbot-dashboard-owned-')));
        assert(fs.lstatSync(owned).isDirectory() && !fs.lstatSync(owned).isSymbolicLink());
        for (const ended of teardown) { assert(Number.isInteger(ended.pid) && ended.pid > 0); let gone = false; try { process.kill(ended.pid, 0); } catch (error) { if (error.code === 'ESRCH') gone = true; else throw error; } assert(gone, 'owned App must exit before cleanup'); }
        fs.rmSync(owned, { recursive: true, force: false, maxRetries: 5, retryDelay: 200 }); ownedProfileRemoved = true;
      } catch (error) { failure ||= error; }
    }
    write(path.join(output, 'verification.json'), { ok: !failure, sourceRoot: root, sourceSha256: sourceStart.sourceSha256,
      sourceFrozen: fingerprint(root).sourceSha256 === sourceStart.sourceSha256, harnessFilesSha256: harnessStart,
      harnessFrozen: JSON.stringify(harnessHashes()) === JSON.stringify(harnessStart), syntheticFixture: true, home,
      checks, screenshots, layouts, identities, teardown, rendererErrors: errors, modelRequestCount: requests.length, requests,
      snapshots, delayedResponses, ownedProfileRemoved, error: failure?.stack || null, installed: false, packaged: Boolean(selectedApp), candidateApp: selectedApp || null, candidateIdentity: officeIdentity || null });
    console.log('Evidence: ' + output); if (failure) process.exitCode = 1;
  }
})();
