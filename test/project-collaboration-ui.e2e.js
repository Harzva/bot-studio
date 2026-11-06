'use strict';

// Isolated native-window browser check for the collaboration mount contract.
// The component receives an in-memory host bridge here; no user profile,
// execution service, transcript store, or model provider is touched.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron, chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const jsPath = path.join(root, 'renderer/openbot-project-collaboration.js');
const cssPath = path.join(root, 'renderer/openbot-project-collaboration.css');
const selectedApp = process.env.OPENBOT_PROJECT_UI_APP ? path.resolve(process.env.OPENBOT_PROJECT_UI_APP) : '';
const executable = selectedApp && (selectedApp.endsWith('.app') ? path.join(selectedApp, 'Contents/MacOS/OpenBot') : selectedApp);
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const evidence = path.resolve(process.env.OPENBOT_PROJECT_UI_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-project-collaboration-ui-')));
fs.mkdirSync(evidence, { recursive: true });
const profile = fs.mkdtempSync(path.join(evidence, 'owned-profile-'));
const reportPath = path.join(evidence, 'project-collaboration-ui.json');
const hashFile = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sourceHashes = { js: hashFile(jsPath), css: hashFile(cssPath), test: hashFile(__filename) };
const report = {
  ok: false,
  evidenceType: selectedApp ? 'candidate-electron-with-isolated-mount' : 'isolated-chromium-mount',
  targetApp: selectedApp || null,
  sourceHashes,
  checks: [],
  screenshots: [],
  errors: [],
  profile: { path: profile, isolated: true, archivePath: null, normallyClosed: false },
  startedAt: new Date().toISOString()
};
const writeReport = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
const check = (name, evidenceValue) => report.checks.push({ name, evidence: evidenceValue });

let app = null;
let browser = null;
let page = null;
let childExit = null;

function testBot(id, nativeBotId, name) {
  return { id, nativeBotId, name, runtime: { code: 'idle', label: '待命' }, runtimeScope: 'unified-workspace' };
}
function testTask(id, projectId, goal, owner, business, options = {}) {
  return {
    id, projectId, goal, ownerBotRef: { type: 'BotInstanceRef', id: owner }, revision: 11,
    parentTaskId: null,
    business: { code: business, label: ({ notStarted: '未开始', needsReview: '待验收', accepted: '已验收' })[business] || '推进中' },
    runtime: { code: 'idle', label: '待命' }, handoff: { code: 'undispatched', label: '未派发' },
    resultRefs: [], runIds: options.runIds || [], threadIds: options.threadIds || [], ...(options.asyncTeam ? { asyncTeam: options.asyncTeam } : {})
  };
}
function countFor(tasks) {
  const counts = { total: 0, notStarted: 0, inProgress: 0, waitingInput: 0, needsReview: 0, accepted: 0, failed: 0, stopped: 0, unknown: 0 };
  for (const task of tasks) { if (task.parentTaskId) continue; counts.total++; counts[task.business.code]++; }
  return counts;
}

async function prepareProfile() {
  const { Store } = require(path.join(root, 'src/store'));
  const makeBot = (id, name) => ({ id, name, avatar: 'orbit', color: '#0866d5', model: 'isolated-ui-test', harness: 'legacy', toolsEnabled: false, containerEnabled: false, persona: 'Isolated project UI test Bot.', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } });
  const bots = [makeBot('opc-ui-lead', '负责人 Bot'), makeBot('opc-ui-dev', '开发 Bot'), makeBot('opc-ui-qa', '测试 Bot')];
  assert.equal(new Store(profile).save({ bots, activeId: bots[0].id, primaryBotId: bots[0].id, configOpen: false, botMode: 'all', view: 'chat' }).ok, true);
  fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }));
}

function sanitizedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
  }
  env.HOME = profile;
  env.OPENBOT_USERDATA = profile;
  env.OPENBOT_CODEX_HISTORY_SOURCES = '[]';
  return env;
}

async function launchSurface() {
  if (selectedApp || process.env.OPENBOT_PROJECT_UI_USE_ELECTRON === '1') {
    const options = { args: executable ? [] : [root], cwd: root, env: sanitizedEnv(), timeout: 45000 };
    if (executable) options.executablePath = executable;
    else options.executablePath = require('electron');
    app = await _electron.launch(options);
    childExit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
    page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => report.errors.push({ type: 'pageerror', message: error.message }));
    await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1440, 940); window.show(); });
    await page.locator('body').waitFor();
    report.runtime = await app.evaluate(({ app, BrowserWindow }) => ({ appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged, pid: process.pid, executable: process.execPath, windows: BrowserWindow.getAllWindows().length }));
    assert.equal(report.runtime.userData, profile, 'candidate must use the isolated temporary userData path');
    return;
  }
  assert(fs.existsSync(chromePath), 'isolated Chromium mode requires the configured Google Chrome executable');
  browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 940 }, colorScheme: 'light', locale: 'zh-CN' });
  page = await context.newPage();
  page.on('pageerror', error => report.errors.push({ type: 'pageerror', message: error.message }));
  await page.setContent('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>OpenBot Project Collaboration</title></head><body><main id="opc-test-root"></main></body></html>');
}

async function installHarness() {
  await page.addStyleTag({ content: fs.readFileSync(cssPath, 'utf8') });
  if (!selectedApp && !app) {
    await page.addStyleTag({ content: `
      html,body,#opc-test-root{height:100%;margin:0}
      body{color:#222226;background:#fff;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif}
      #opc-test-root{--bg:#fff;--bg-side:#f1f1f3;--bg-panel:#fafafa;--bg-hover:#e9e9ed;--bg-active:#e0e6ee;--border:#d3d3d9;--border-soft:#e0e0e5;--text:#222226;--text-2:#51515a;--text-3:#686871;--accent:#0866d5;--accent-soft:#e7effb;--accent-ink:#fff;--danger:#bd332c;--ok:#237344;--mac-control:#fff;--mac-inset:#f0f0f3;--mac-action:#0866d5;--radius-ctl:7px}
      @media(prefers-color-scheme:dark){#opc-test-root{--bg:#1e1e20;--bg-side:#28282b;--bg-panel:#252527;--bg-hover:#353538;--bg-active:#3b414c;--border:#4b4b50;--border-soft:#3b3b40;--text:#f1f1f3;--text-2:#c4c4cc;--text-3:#aaaab4;--accent:#8dbaff;--accent-soft:#303e54;--danger:#ff9d94;--ok:#87d6aa;--mac-control:#353538;--mac-inset:#2c2c30;--mac-action:#2464c5}}
      #opc-test-root{height:100%;overflow:auto}
    ` });
  }
  await page.addScriptTag({ path: jsPath });
  await page.evaluate(() => {
    const harness = document.getElementById('opc-test-root') || document.body;
    const wrapper = document.createElement('div');
    wrapper.id = 'opc-harness';
    wrapper.style.cssText = 'position:fixed;inset:0;z-index:2147483000;overflow:auto;background:var(--bg,#fff);';
    const engineering = document.createElement('div'); engineering.id = 'opc-engineering-mount';
    const card = document.createElement('div'); card.id = 'opc-card-mount';
    wrapper.append(engineering, card); harness.append(wrapper);
    const bots = [
      { id: 'botref_lead', nativeBotId: 'native-lead', name: '负责人 Bot', runtime: { code: 'idle', label: '待命' }, runtimeScope: 'unified-workspace' },
      { id: 'botref_dev', nativeBotId: 'native-dev', name: '开发 Bot', runtime: { code: 'idle', label: '待命' }, runtimeScope: 'unified-workspace' },
      { id: 'botref_qa', nativeBotId: 'native-qa', name: '测试 Bot', runtime: { code: 'idle', label: '待命' }, runtimeScope: 'unified-workspace' }
    ];
    const task = (id, projectId, goal, owner, code, extras = {}) => ({ id, projectId, goal, ownerBotRef: { type: 'BotInstanceRef', id: owner }, revision: 11, parentTaskId: null, business: { code, label: ({ notStarted: '未开始', needsReview: '待验收', accepted: '已验收' })[code] || '推进中' }, runtime: { code: 'idle', label: '待命' }, handoff: { code: 'undispatched', label: '未派发' }, resultRefs: [], runIds: [], threadIds: [], ...extras });
    const alpha = [task('a-1', 'alpha', '交付验收', 'botref_lead', 'notStarted', { runIds: ['run-a-1'], asyncTeam: { schema: 1, phase: 'pending', taskRevision: 11, generation: 1, hasUnknown: false, resultCoverage: 'complete' } }), task('a-2', 'alpha', '页面开发', 'botref_dev', 'notStarted'), task('a-3', 'alpha', '功能检查', 'botref_qa', 'notStarted')];
    const beta = [task('b-1', 'beta', '问题分析', 'botref_lead', 'notStarted'), task('b-2', 'beta', '优化草稿', 'botref_dev', 'notStarted', { threadIds: ['thread-dev'] }), task('b-3', 'beta', '结果复核', 'botref_qa', 'needsReview', { runIds: ['run-review'], resultRefs: [{ type: 'Message', id: 'message-review', runId: 'run-review' }], threadIds: ['thread-qa'] })];
    const all = [...alpha, ...beta];
    const counters = list => { const out = { total: 0, notStarted: 0, inProgress: 0, waitingInput: 0, needsReview: 0, accepted: 0, failed: 0, stopped: 0, unknown: 0 }; list.forEach(t => { if (t.parentTaskId) return; out.total++; out[t.business.code]++; }); return out; };
    const projects = [
      { id: 'alpha', name: '官网改版', ownerBotRef: { type: 'BotInstanceRef', id: 'botref_lead' }, botIds: bots.map(b => b.id), counts: counters(alpha) },
      { id: 'beta', name: '小程序优化', ownerBotRef: { type: 'BotInstanceRef', id: 'botref_lead' }, botIds: bots.map(b => b.id), counts: counters(beta) }
    ];
    const conversations = new Map([
      ['b-2', { spaceId: 'rd', projectId: 'beta', taskId: 'b-2', threadId: 'thread-dev', revision: 11, messages: [{ id: 'msg-dev-1', role: 'user', text: '请检查首屏加载路径。', createdAt: '2026-10-22T10:00:00Z', runId: 'run-dev-1' }, { id: 'msg-dev-2', role: 'assistant', text: '我会先核对现有加载链路。', createdAt: '2026-10-22T10:01:00Z', runId: 'run-dev-1' }] }],
      ['b-3', { spaceId: 'rd', projectId: 'beta', taskId: 'b-3', threadId: 'thread-qa', revision: 11, messages: [{ id: 'msg-qa-1', role: 'assistant', text: '验收前请先读取原始运行成果。', createdAt: '2026-10-22T10:03:00Z', runId: 'run-review' }] }],
      ['a-1', { spaceId: 'rd', projectId: 'alpha', taskId: 'a-1', threadId: 'thread-team', revision: 11, messages: [] }]
    ]);
    const state = { projects, all, alpha, beta, bots, conversations, revoked: false, enabled: false, calls: [], listeners: new Set(), modelCalls: 0, navigations: [], openedBots: [], delayResult: false, pendingResultResolve: null, delayProjectRead: false, pendingProjectReads: [], denyProjectRead: false };
    const view = (projectId, botId) => {
      const tasks = projectId ? state.all.filter(t => t.projectId === projectId) : state.all;
      const selectedProjects = projectId ? state.projects.filter(p => p.id === projectId) : state.projects;
      const scopedBots = projectId ? state.bots.filter(b => selectedProjects[0].botIds.includes(b.id)) : state.bots;
      return { spaceId: 'rd', revision: 21, observedAt: '2026-10-22T12:00:00.000Z', projectId: projectId || null, botId: botId || null, projects: selectedProjects.map(p => ({ ...p, counts: counters(tasks.filter(t => t.projectId === p.id)) })), tasks: tasks.map(t => structuredClone(t)), bots: scopedBots.map(b => ({ ...b })), chatCard: projectId ? { projectId, title: selectedProjects[0].name, revision: 21, observedAt: '2026-10-22T12:00:00.000Z', counts: counters(tasks), taskIds: tasks.map(t => t.id) } : null };
    };
    const bridge = {
      async projectCollaborationEnable({ enabled }) { state.enabled = enabled; state.calls.push({ kind: 'enable', enabled }); return { ok: true, enabled }; },
      async projectCollaboration(payload) {
        state.calls.push({ kind: 'api', method: payload.method, projectId: payload.projectId || null, botId: payload.botId || null, input: structuredClone(payload.input) });
        if (!state.enabled) return { ok: false, spaceId: 'rd', scopeRevision: 21, code: 'DISABLED', message: 'Disabled' };
        if (payload.method === 'read') {
          if (state.denyProjectRead && payload.projectId) return { ok: false, spaceId: 'rd', scopeRevision: 21, code: 'FORBIDDEN', message: 'Project read denied' };
          const authorizedProjects = state.revoked ? state.projects.filter(p => p.id === 'alpha') : state.projects;
          const result = payload.projectId && !authorizedProjects.some(p => p.id === payload.projectId) ? null : view(payload.projectId, payload.botId);
          if (!result) return { ok: false, spaceId: 'rd', scopeRevision: 21, code: 'PROJECT_NOT_FOUND', message: 'Project no longer authorized' };
          if (state.revoked && !payload.projectId) result.projects = authorizedProjects.map(p => ({ ...p, counts: counters(state.all.filter(t => t.projectId === p.id)) }));
          const reply = { ok: true, spaceId: 'rd', scopeRevision: 21, value: result };
          if (state.delayProjectRead && payload.projectId) return new Promise(resolve => { state.pendingProjectReads.push(() => resolve(reply)); });
          return reply;
        }
        if (payload.method === 'conversation') {
          const conversation = state.conversations.get(payload.input.taskId);
          return { ok: true, spaceId: 'rd', scopeRevision: 21, value: conversation ? structuredClone(conversation) : { spaceId: 'rd', projectId: payload.projectId, taskId: payload.input.taskId, threadId: null, revision: 21, messages: [] } };
        }
        if (payload.method === 'context') {
          return { ok: true, spaceId: 'rd', scopeRevision: 21, value: { spaceId: 'rd', projectId: payload.projectId, revision: 21, project: { id: payload.projectId, name: state.projects.find(p => p.id === payload.projectId).name }, tasks: state.all.filter(t => t.projectId === payload.projectId).map(t => ({ id: t.id, goal: t.goal, business: t.business.code })) } };
        }
        if (payload.method === 'result') {
          const reply = { ok: true, spaceId: 'rd', scopeRevision: 21, value: { spaceId: 'rd', projectId: payload.projectId, taskId: payload.input.taskId, text: '已确认的宿主成果：验收用例通过，首屏无布局溢出。', digest: 'a'.repeat(64), ref: { taskId: payload.input.taskId, runId: 'f'.repeat(64), threadId: 'thread-qa', messageId: 'message-review' }, revision: 8, evidence: 'committed-output-receipt' } };
          if (state.delayResult) return new Promise(resolve => { state.pendingResultResolve = () => resolve(reply); });
          return reply;
        }
        if (payload.method === 'command') {
          const input = payload.input;
          if (input.action === 'acceptTask') {
            const target = state.all.find(t => t.id === input.taskId); target.business = { code: 'accepted', label: '已验收' }; target.revision++;
          }
          if (input.action === 'startTeamTask') {
            const target = state.all.find(t => t.id === input.taskId); target.asyncTeam.phase = 'running';
          }
          if (input.action === 'stopTeamTask') {
            const target = state.all.find(t => t.id === input.taskId); if (target.asyncTeam) target.asyncTeam.phase = 'stopped';
          }
          if (input.action === 'createTask') {
            const id = 'created-task'; const target = task(id, payload.projectId, input.goal, input.ownerBotRef, 'notStarted'); target.revision = 1; state.all.push(target); state.projects.find(p => p.id === payload.projectId).counts = counters(state.all.filter(t => t.projectId === payload.projectId));
          }
          if (input.action === 'delegateTask') {
            const target = state.all.find(t => t.id === input.taskId); target.lastDelegation = input.assigneeBotRef;
          }
          if (input.action === 'sendThread' || input.action === 'startTask') {
            const conversation = state.conversations.get(input.taskId) || { spaceId: 'rd', projectId: payload.projectId, taskId: input.taskId, threadId: 'thread-' + input.taskId, revision: 12, messages: [] };
            const runId = 'e'.repeat(64);
            conversation.messages.push({ id: 'persisted-user-' + conversation.messages.length, role: 'user', text: input.text, createdAt: '2026-10-22T12:01:00Z', runId });
            conversation.messages.push({ id: 'persisted-assistant-' + conversation.messages.length, role: 'assistant', text: 'HOST CONFIRMED RESPONSE', createdAt: '2026-10-22T12:02:00Z', runId });
            state.conversations.set(input.taskId, conversation);
          }
          return { ok: true, spaceId: 'rd', scopeRevision: 21, value: { result: { action: input.action, entity: input.action === 'createTask' ? { id: 'created-task' } : undefined, runId: input.action === 'startTeamTask' ? 'd'.repeat(64) : undefined }, view: null, refreshRequired: true } };
        }
        return { ok: false, spaceId: 'rd', scopeRevision: 21, code: 'UNSUPPORTED', message: 'Unsupported' };
      },
      onProjectCollaborationChanged(listener) { state.listeners.add(listener); return () => state.listeners.delete(listener); }
    };
    window.__opcFixture = state;
    window.__opcBridge = bridge;
    window.__opcEmit = event => { for (const listener of [...state.listeners]) listener(event); };
    window.__opc = window.OpenBotProjectCollaboration.create({ bridge, getScope: () => ({ spaceId: 'rd', scopeRevision: 21 }), onNavigate: detail => state.navigations.push(detail), onOpenBot: id => state.openedBots.push(id) });
    window.__opc.mountEngineering(document.getElementById('opc-engineering-mount'));
    window.__opc.mountChatCard(document.getElementById('opc-card-mount'), { botId: 'native-lead' });
  });
}

async function shot(name) {
  const target = path.join(evidence, name + '.png');
  await page.screenshot({ path: target, animations: 'disabled' });
  report.screenshots.push(target);
  return target;
}
async function waitForText(selector, text, timeout = 10000) {
  await page.locator(selector).filter({ hasText: text }).first().waitFor({ timeout });
}
async function testUI() {
  await launchSurface();
  await installHarness();
  const countBeforeEnable = await page.evaluate(() => window.__opcFixture.calls.filter(call => call.kind === 'api').length);
  assert.equal(countBeforeEnable, 0, 'mounting must not read host data before explicit enable');
  assert.equal(await page.locator('#opc-card-mount .opc-chat-card').count(), 0, 'disabled project summary must not appear in chat');
  assert.equal(await page.locator('#opc-engineering-mount [data-opc-focus="enable-collaboration"]').count(), 1, 'the dedicated Engineering view retains the enable action');
  check('disabled-chat-summary-hidden-engineering-enable-remains', { chatCardCount: 0, engineeringEnableCount: 1 });
  await shot('project-collaboration-disabled-chat-no-summary');
  await page.locator('#opc-engineering-mount [data-opc-focus="enable-collaboration"]').click();
  await waitForText('.opc-overview-table', '官网改版');
  await waitForText('.opc-overview-table', '小程序优化');
  check('explicit-enable-before-read', await page.evaluate(() => ({ first: window.__opcFixture.calls[0], apiReads: window.__opcFixture.calls.filter(call => call.kind === 'api').length })));

  const chatProjectOptions = await page.locator('[data-opc-focus="chat-card-project-picker"] option').evaluateAll(options => options.map(option => ({ value: option.value, label: option.textContent })));
  assert.deepEqual(chatProjectOptions.map(option => option.value), ['', 'alpha', 'beta'], 'chat card must provide an authorized current-project selector');
  assert.equal(await page.locator('#opc-card-mount [data-opc-focus="card-open-bot"]').count(), 0, 'the summary card should not duplicate current-BOT navigation');
  check('chat-card-has-no-duplicate-current-bot-action', true);
  await page.locator('[data-opc-focus="chat-card-project-picker"]').selectOption('beta');
  await waitForText('.opc-task-table', '问题分析');
  check('chat-card-project-selector', chatProjectOptions);

  await page.getByRole('button', { name: '小程序优化' }).first().click();
  assert.equal(await page.locator('[data-opc-focus="chat-bot-picker"]').inputValue(), 'native-lead', 'the chat BOT supplied at mount must survive project selection');
  await page.locator('[data-opc-focus="chat-bot-picker"]').selectOption('native-dev');
  await waitForText('.opc-task-table', '问题分析');
  await waitForText('.opc-task-table', '优化草稿');
  await waitForText('.opc-task-table', '结果复核');
  const botScope = await page.evaluate(() => ({
    projectTaskCount: document.querySelectorAll('.opc-task-table tbody tr').length,
    summaryTotal: Number(document.querySelector('.opc-project-summary .opc-counts .opc-count:first-child dd')?.textContent || 0),
    rows: Array.from(document.querySelectorAll('.opc-task-table tbody tr')).map(row => row.innerText.trim())
  }));
  assert.equal(botScope.projectTaskCount, 3, 'selecting the chat BOT must not filter the project task list');
  assert.equal(botScope.summaryTotal, 3, 'project summary count must match the unfiltered project task table');
  check('chat-bot-is-not-owner-filter', botScope);

  await page.locator('[data-opc-focus="task-row-b-3"]').click();
  await waitForText('.opc-message-list', '验收前请先读取原始运行成果');
  const ownerIdentity = await page.locator('.opc-chat-heading').innerText();
  assert.match(ownerIdentity, /负责人 BOT：测试 Bot/);
  assert.match(ownerIdentity, /当前聊天 BOT：开发 Bot/);
  check('task-owner-differs-from-chat-bot', ownerIdentity);
  await page.getByRole('button', { name: '读取工程摘要' }).click();
  await waitForText('.opc-context', '问题分析');
  const modelCalls = await page.evaluate(() => window.__opcFixture.modelCalls);
  assert.equal(modelCalls, 0, 'reading context must not make a model call');
  check('context-is-host-projection-no-model', { modelCalls });

  await page.getByRole('button', { name: '查看成果' }).click();
  await waitForText('.opc-result', '已确认的宿主成果');
  const resultBeforeAccept = await page.locator('.opc-result').innerText();
  await page.locator('[data-opc-focus="acceptance-check-b-3"]').check();
  await page.getByRole('button', { name: '确认验收' }).click();
  await page.waitForFunction(() => window.__opcFixture.calls.some(call => call.kind === 'api' && call.method === 'command' && call.input.action === 'acceptTask'));
  const acceptance = await page.evaluate(() => window.__opcFixture.calls.find(call => call.kind === 'api' && call.method === 'command' && call.input.action === 'acceptTask').input);
  assert.equal(acceptance.expectedRunId, 'f'.repeat(64));
  assert.equal(acceptance.summaryDigest, 'a'.repeat(64));
  assert.equal(acceptance.expectedRevision, 11);
  assert.equal(acceptance.criteriaSatisfied, true);
  check('acceptance-bound-to-displayed-result', { resultBeforeAccept, acceptance });

  await page.locator('[data-opc-focus="nav-project-alpha"]').click();
  await waitForText('.opc-task-table', '交付验收');
  await page.locator('[data-opc-focus="task-row-a-1"]').click();
  await waitForText('.opc-team-section', '启动团队协作');
  await page.getByRole('button', { name: '启动团队协作' }).click();
  await page.waitForFunction(() => window.__opcFixture.calls.some(call => call.kind === 'api' && call.method === 'command' && call.input.action === 'startTeamTask'));
  const teamDispatch = await page.evaluate(() => window.__opcFixture.calls.find(call => call.kind === 'api' && call.method === 'command' && call.input.action === 'startTeamTask').input);
  assert.deepEqual(teamDispatch.memberBotIds, ['native-dev', 'native-qa']);
  assert.equal(teamDispatch.expectedRevision, 11);
  check('team-dispatch-uses-native-member-ids', teamDispatch);

  await page.getByRole('button', { name: '新建任务' }).click();
  await page.locator('[data-opc-focus="create-task-goal"]').fill('补充首页回归覆盖');
  await page.locator('[data-opc-focus="create-task-criteria"]').fill('首页路径通过桌面与窄窗回归。');
  await page.getByRole('button', { name: '创建任务' }).click();
  await waitForText('.opc-task-table', '补充首页回归覆盖');
  const createInput = await page.evaluate(() => window.__opcFixture.calls.find(call => call.kind === 'api' && call.method === 'command' && call.input.action === 'createTask').input);
  assert.equal(createInput.acceptanceCriteria, '首页路径通过桌面与窄窗回归。');
  check('create-task-is-a-separate-host-command', createInput);
  await page.getByRole('button', { name: '委派给成员' }).click();
  await page.locator('[data-opc-focus="delegate-bot-created-task"]').selectOption('botref_dev');
  await page.locator('[data-opc-focus="delegate-goal"]').fill('检查窄窗下的首屏加载。');
  await page.getByRole('button', { name: '提交委派' }).click();
  await page.waitForFunction(() => window.__opcFixture.calls.some(call => call.kind === 'api' && call.method === 'command' && call.input.action === 'delegateTask'));
  const delegateInput = await page.evaluate(() => window.__opcFixture.calls.find(call => call.kind === 'api' && call.method === 'command' && call.input.action === 'delegateTask').input);
  assert.equal(delegateInput.taskId, 'created-task');
  assert.equal(delegateInput.assigneeBotRef, 'botref_dev');
  check('delegate-existing-task-is-explicit', delegateInput);

  await page.locator('[data-opc-focus="nav-project-beta"]').click();
  await waitForText('.opc-task-table', '优化草稿');
  await page.locator('[data-opc-focus="task-row-b-2"]').click();
  await waitForText('.opc-message-list', '请检查首屏加载路径。');
  const composer = page.locator('[data-opc-focus="task-message"]');
  await composer.fill('补充查看首屏缓存策略。');
  await page.evaluate(() => window.__opcEmit({ type: 'changed', spaceId: 'rd' }));
  await page.waitForFunction(() => document.querySelector('.opc-task-chat .opc-chat-input')?.value === '补充查看首屏缓存策略。');
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.dataset.opcFocus), 'task-message', 'changed refresh must preserve composer focus');
  await page.getByRole('button', { name: '补充现任务' }).click();
  await waitForText('.opc-message-list', 'HOST CONFIRMED RESPONSE');
  const messages = await page.locator('.opc-message-list').innerText();
  assert.match(messages, /补充查看首屏缓存策略。/);
  assert.match(messages, /HOST CONFIRMED RESPONSE/);
  assert.doesNotMatch(messages, /消息已提交，等待宿主会话确认/);
  check('follow-up-restores-host-conversation-only', { messages });

  await page.evaluate(() => window.__opc.handleScopeChange());
  await page.waitForFunction(() => document.querySelector('.opc-overview-table') !== null);
  await page.locator('[data-opc-focus="nav-project-beta"]').click();
  await waitForText('.opc-task-table', '结果复核');
  await page.locator('[data-opc-focus="task-row-b-3"]').click();
  await page.evaluate(() => { window.__opcFixture.delayResult = true; });
  await page.getByRole('button', { name: '查看成果' }).click();
  await page.waitForFunction(() => typeof window.__opcFixture.pendingResultResolve === 'function');
  await page.evaluate(() => window.__opc.mountChatCard(document.getElementById('opc-card-mount'), { projectId: 'beta', botId: 'native-qa' }));
  await page.waitForFunction(() => document.querySelector('[data-opc-focus="project-picker"]')?.value === 'beta' && document.querySelector('[data-opc-focus="chat-bot-picker"]')?.value === 'native-qa');
  await page.waitForFunction(() => document.querySelectorAll('.opc-task-table tbody tr').length === 3);
  assert.equal(await page.locator('.opc-result-text').count(), 0, 'switching the chat BOT must clear the selected task result while preserving the project');
  await page.evaluate(() => { window.__opcFixture.pendingResultResolve(); window.__opcFixture.pendingResultResolve = null; window.__opcFixture.delayResult = false; });
  await page.waitForTimeout(80);
  assert.equal(await page.locator('.opc-result-text').count(), 0, 'a late result from the previous chat BOT must not repopulate the new BOT context');
  check('same-project-bot-switch-preserves-project-and-drops-late-result', await page.evaluate(() => ({
    projectId: document.querySelector('[data-opc-focus="project-picker"]')?.value,
    botId: document.querySelector('[data-opc-focus="chat-bot-picker"]')?.value,
    taskRows: document.querySelectorAll('.opc-task-table tbody tr').length,
    resultVisible: !!document.querySelector('.opc-result-text')
  })));
  await page.locator('[data-opc-focus="task-row-b-3"]').click();
  await waitForText('.opc-message-list', '验收前请先读取原始运行成果');
  const resultReads = () => window.__opcFixture.calls.filter(call => call.method === 'result').length;
  const initialReads = await page.evaluate(resultReads);
  await page.evaluate(() => { window.__opcFixture.delayResult = true; });
  await page.getByRole('button', { name: '查看成果' }).click();
  await page.waitForFunction(() => typeof window.__opcFixture.pendingResultResolve === 'function');
  await page.evaluate(() => {
    window.__opcFixture.delayProjectRead = true;
    window.__opcEmit({ type: 'changed', spaceId: 'rd' });
  });
  await page.waitForFunction(() => window.__opcFixture.pendingProjectReads.length === 1);
  await page.evaluate(() => window.__opcEmit({ type: 'changed', spaceId: 'rd' }));
  await page.waitForFunction(() => window.__opcFixture.pendingProjectReads.length === 2);
  const beforeLatest = await page.evaluate(async () => {
    const fixture = window.__opcFixture;
    fixture.pendingProjectReads.shift()();
    fixture.pendingResultResolve();
    fixture.pendingResultResolve = null;
    await new Promise(resolve => requestAnimationFrame(resolve));
    return { reads: fixture.calls.filter(call => call.method === 'result').length, visible: !!document.querySelector('.opc-result-text') };
  });
  assert.deepEqual(beforeLatest, { reads: initialReads + 1, visible: false });
  await page.evaluate(() => {
    const fixture = window.__opcFixture;
    fixture.delayProjectRead = fixture.delayResult = false;
    fixture.pendingProjectReads.shift()();
  });
  await waitForText('.opc-result-text', '已确认的宿主成果');
  assert.equal(await page.evaluate(resultReads), initialReads + 2);
  const latestRead = await page.evaluate(() => window.__opcFixture.calls.filter(call => call.method === 'result').at(-1));
  assert.equal(latestRead.input.taskId, 'b-3');
  assert.equal(latestRead.projectId, 'beta');
  check('ordinary-facts-refresh-rereads-exact-result-only-after-latest-authorized-project', latestRead);

  await page.evaluate(() => {
    window.__opcFixture.denyProjectRead = true;
    window.__opcEmit({ type: 'changed', spaceId: 'rd' });
  });
  await waitForText('.opc-notice.is-error', 'Project read denied');
  assert.equal(await page.locator('.opc-result-text').count(), 0);
  await page.evaluate(() => {
    window.__opcFixture.denyProjectRead = false;
    window.__opcEmit({ type: 'changed', spaceId: 'rd' });
  });
  await page.locator('[data-opc-focus="load-result-b-3"]').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(resultReads), initialReads + 2, 'permission recovery requires a fresh explicit result click');
  assert.equal(await page.locator('.opc-result-text').count(), 0);
  check('denied-project-refresh-clears-result-intent', { reads: initialReads + 2 });

  await page.getByRole('button', { name: '查看成果' }).click();
  await waitForText('.opc-result-text', '已确认的宿主成果');
  // Generic host state notifications also fence authorization. Retain only
  // the selected task ID while discarding private data and reauthorizing it.
  for (let repeat = 0; repeat < 3; repeat++) {
    await page.evaluate(() => window.__opcEmit({ type: 'revoked', spaceId: 'rd' }));
    assert.equal(await page.locator('.opc-result-text').count(), 0);
    await page.locator('[data-opc-focus="load-result-b-3"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-opc-focus="task-row-b-3"]').getAttribute('aria-pressed'), 'true');
  }
  check('repeated-authorization-refresh-clears-private-results-and-reauthorizes-the-same-selected-task', { repeats: 3 });
  await page.evaluate(() => { window.__opcFixture.revoked = true; window.__opcEmit({ type: 'revoked', spaceId: 'rd' }); });
  const immediatelyCleared = await page.evaluate(() => ({ result: !!document.querySelector('.opc-result-text'), messages: !!document.querySelector('.opc-message-text'), pending: !!document.querySelector('.opc-pending-message') }));
  assert.deepEqual(immediatelyCleared, { result: false, messages: false, pending: false }, 'revocation must clear private UI synchronously');
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('.opc-project-nav .opc-nav-item')).some(item => item.textContent.includes('小程序优化')));
  check('revoke-clears-private-content-before-reread', immediatelyCleared);

  await page.getByRole('button', { name: '关闭工程协作' }).click();
  await page.waitForFunction(() => document.querySelector('.opc-disabled-state') !== null);
  const disabledCalls = await page.evaluate(() => window.__opcFixture.calls.filter(call => call.kind === 'enable').map(call => call.enabled));
  assert.deepEqual(disabledCalls, [true, false]);
  check('disable-clears-mount-and-calls-host', disabledCalls);

  await page.evaluate(() => window.__opc.mountEngineering(document.getElementById('opc-engineering-mount')));
  await page.getByRole('button', { name: '开启工程协作' }).first().click();
  await waitForText('.opc-overview-table', '官网改版');
  await page.locator('[data-opc-focus="nav-project-alpha"]').click();
  await waitForText('.opc-task-table', '交付验收');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.waitForTimeout(80);
  const lightLayout = await page.evaluate(() => ({ viewport: { width: innerWidth, height: innerHeight }, scroll: document.querySelector('.opc-engineering').scrollWidth, client: document.querySelector('.opc-engineering').clientWidth, columns: getComputedStyle(document.querySelector('.opc-engineering-layout')).gridTemplateColumns }));
  assert(lightLayout.scroll <= lightLayout.client + 1, 'light 1440 layout must not overflow horizontally');
  report.visual = report.visual || [];
  report.visual.push({ theme: 'light', ...lightLayout });
  await shot('project-collaboration-native-light-1440');
  await page.setViewportSize({ width: 980, height: 720 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.waitForTimeout(80);
  const darkLayout = await page.evaluate(() => ({ viewport: { width: innerWidth, height: innerHeight }, scroll: document.querySelector('.opc-engineering').scrollWidth, client: document.querySelector('.opc-engineering').clientWidth, columns: getComputedStyle(document.querySelector('.opc-engineering-layout')).gridTemplateColumns, background: getComputedStyle(document.querySelector('.opc-engineering')).backgroundColor }));
  assert(darkLayout.scroll <= darkLayout.client + 1, 'dark 980 layout must not overflow horizontally');
  report.visual.push({ theme: 'dark', ...darkLayout });
  await shot('project-collaboration-native-dark-980');
  const callKinds = await page.evaluate(() => Array.from(new Set(window.__opcFixture.calls.filter(call => call.kind === 'api').map(call => call.method + (call.method === 'command' ? ':' + call.input.action : '')))));
  check('host-call-surface', callKinds);
  await page.evaluate(() => window.__opc.mountChatCard(document.getElementById('opc-card-mount'), { botId: 'native-qa' }));
  await page.waitForFunction(() => document.querySelector('[data-opc-focus="chat-bot-picker"]')?.value === 'native-qa');
  check('host-remount-syncs-current-chat-bot', await page.locator('[data-opc-focus="chat-bot-picker"]').inputValue());
  const hostMount = await page.evaluate(() => {
    const panel = document.createElement('section'); panel.id = 'chat-panel';
    const entry = document.createElement('button'); entry.id = 'project-collaboration-entry';
    const legacy = document.createElement('div'); legacy.setAttribute('data-openbot-unified-workspace-content', '');
    const chat = document.createElement('main'); chat.id = 'chat-view';
    const engineering = document.createElement('main'); engineering.id = 'project-collaboration-engineering';
    engineering.hidden = true;
    panel.append(entry, engineering, legacy, chat); document.body.append(panel);
    const hiddenDisplay = getComputedStyle(engineering).display;
    engineering.hidden = false; document.body.classList.add('opc-native-engineering-open');
    const result = {
      hiddenDisplay,
      engineeringDisplay: getComputedStyle(engineering).display,
      legacyDisplay: getComputedStyle(legacy).display,
      chatDisplay: getComputedStyle(chat).display,
      engineeringFlex: getComputedStyle(engineering).flexGrow
    };
    panel.remove(); document.body.classList.remove('opc-native-engineering-open');
    return result;
  });
  assert.equal(hostMount.hiddenDisplay, 'none');
  assert.equal(hostMount.engineeringDisplay, 'flex');
  assert.equal(hostMount.legacyDisplay, 'none');
  assert.equal(hostMount.chatDisplay, 'none');
  assert.equal(hostMount.engineeringFlex, '1');
  check('native-host-mount-layout-contract', hostMount);
  await page.setViewportSize({ width: 420, height: 740 });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.evaluate(() => {
    const wrapper = document.getElementById('opc-harness');
    const engineering = document.getElementById('opc-engineering-mount');
    const card = document.getElementById('opc-card-mount');
    engineering.style.setProperty('display', 'none', 'important');
    wrapper.style.cssText = 'position:fixed;inset:0;z-index:2147483000;overflow:auto;background:var(--bg,#fff);';
    card.style.cssText = 'width:360px;max-width:100%;margin:12px;border:1px solid var(--border);border-radius:8px;background:var(--bg);';
    window.__opc.mountChatCard(card, { projectId: 'alpha', botId: 'native-qa' });
  });
  await page.waitForFunction(() => document.querySelector('.opc-chat-card h3')?.textContent === '官网改版');
  const cardLayout = await page.evaluate(() => ({ viewport: { width: innerWidth, height: innerHeight }, scroll: document.querySelector('.opc-chat-card').scrollWidth, client: document.querySelector('.opc-chat-card').clientWidth }));
  assert(cardLayout.scroll <= cardLayout.client + 1, 'chat summary card must fit its narrow host column');
  report.visual.push({ theme: 'light', surface: 'chat-card', ...cardLayout });
  await shot('project-collaboration-native-chat-card-light-420');
  const actualModelCalls = await page.evaluate(() => window.__opcFixture.modelCalls);
  assert.equal(actualModelCalls, 0, 'UI reads and writes must not trigger an implicit model call');
  report.ok = true;
}

async function closeSurface() {
  if (app) {
    const closing = app;
    await closing.close();
    const exit = await Promise.race([childExit || Promise.resolve(null), new Promise(resolve => setTimeout(() => resolve(null), 5000))]);
    report.profile.exit = exit;
    if (!exit || exit.code !== 0 || exit.signal !== null) throw new Error('Candidate Electron did not exit normally: ' + JSON.stringify(exit));
    app = null;
    report.profile.normallyClosed = true;
    try {
      const { waitForProfileArchive } = require(path.join(root, 'src/unified-workspace-profile'));
      report.profile.archiveWait = await waitForProfileArchive({ home: profile, timeoutMs: 60000 });
      const marker = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json'), 'utf8'));
      report.profile.archivePath = marker.lastPostUpgradeArchive || null;
    } catch (error) { report.profile.archiveError = error.message; }
  }
  if (browser) { await browser.close(); browser = null; }
  if (!report.profile.normallyClosed && fs.existsSync(profile)) {
    fs.rmSync(profile, { recursive: true, force: true });
    report.profile.normallyClosed = true;
    report.profile.removedAfterBrowserTest = true;
  }
}

(async () => {
  let failure = null;
  try {
    if (selectedApp || process.env.OPENBOT_PROJECT_UI_USE_ELECTRON === '1') await prepareProfile();
    await testUI();
  } catch (error) {
    failure = error;
    report.ok = false;
    report.errors.push({ type: 'assertion', message: error.message, stack: error.stack });
  } finally {
    try { await closeSurface(); } catch (error) { report.ok = false; report.errors.push({ type: 'cleanup', message: error.message, stack: error.stack }); if (!failure) failure = error; }
    report.finishedAt = new Date().toISOString();
    report.reportPath = reportPath;
    writeReport();
  }
  if (failure) {
    process.stderr.write(failure.stack + '\n');
    process.stderr.write('Project collaboration UI report: ' + reportPath + '\n');
    process.exitCode = 1;
  } else {
    process.stdout.write(JSON.stringify({ ok: report.ok, report: reportPath, screenshots: report.screenshots, checks: report.checks.length }) + '\n');
  }
})();
