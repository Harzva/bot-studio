#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { fingerprint, hash } = require('../src/build-fingerprint');
const { gracefulClose, until, write } = require('./org-chart-fixtures');
const { appAction, revealInspector } = require('./ui-helpers');

const source = path.resolve(__dirname, '..');
const runRoot = fs.realpathSync(process.env.OPENBOT_REFLECTION_E2E_ROOT || path.dirname(source));
const tempRoot = path.join(runRoot, 'tmp');
const evidenceRoot = path.join(runRoot, 'evidence');
for (const directory of [tempRoot, evidenceRoot]) {
  assert.equal(fs.realpathSync(directory), directory, 'Use owned test directories beside the source worktree');
}
const scratch = fs.mkdtempSync(path.join(tempRoot, 'task-reflection-e2e-'));
const output = fs.mkdtempSync(path.join(evidenceRoot, 'task-reflection-e2e-'));
const profile = path.join(scratch, 'profile');
const fixtureHome = path.join(scratch, 'home');
const tmp = path.join(scratch, 'tmp');
for (const directory of [profile, fixtureHome, tmp]) fs.mkdirSync(directory, { mode: 0o700 });

const botId = 'fixture-analyst';
const peerId = 'fixture-peer';
const stewardId = 'grok-rsibot';
const model = 'owned-reflection-model';
const token = 'OWNED_REFLECTION_LOOPBACK_KEY';
const plan = ['按统一字段整理输入样本并标明来源。', '使用同一检查清单核对异常并记录差异。'];
const reply = '## 执行计划\n' + plan.map(line => '- ' + line).join('\n');
const skippedTitle = '停用实例执行样本核对';
const taskTitles = ['核对甲批样本的来源与异常', '核对乙批样本的来源与异常'];
const personalPrompt = '用个人任务板核对本机隔离样本';
const workspaceGoal = '核对丙批样本的来源与异常';
const workspacePrompt = '按预先登记的验收标准核对丙批样本';
const acceptanceCriteria = '交付文中明确列出异常核对和差异记录的方法';
const revisedAcceptanceCriteria = '交付文中应清楚记录异常核对与差异登记的步骤';
const reviewPreface = '请评估当前空间的复盘反馈';
const reviewReply = '建议继续观察此方法。两次执行使用了同一检查清单，仍需独立验收。';
const acceptanceReply = JSON.stringify({ decision: 'pass', reason: '原交付列明了核对和差异记录步骤。',
  quotes: [{ criterion: 0, quote: plan[1] }] });
const receipt = { ok: false, profile, output, checks: [], launches: [], teardown: [], screenshots: [], modelRequests: [], pageErrors: [], fixtureErrors: [] };
const requests = new Map();
const sourceAtStart = fingerprint(source).sourceSha256;
const testAtStart = hash(fs.readFileSync(__filename));
let server;
let app;
let page;
let failure;

function pass(name) {
  receipt.checks.push(name);
  console.log('PASS ' + name);
}

function seed(endpoint) {
  const bots = [
    [botId, '样本核对伙伴', 'fox', '#5b8cff'],
    [peerId, '独立研究伙伴', 'orbit', '#a38af7'],
    [stewardId, 'RsiBot', 'peek', '#f58c50'],
  ].map(([id, name, avatar, color]) => ({
    id, name, avatar, color, harness: 'pi', model, providerId: '', temperature: 0,
    executionLocation: 'local', agent: null, toolsEnabled: false, containerEnabled: false,
    persona: '核对用户交给你的样本，按任务要求提供结果。',
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }, createdAt: 1,
  }));
  write(path.join(profile, 'bots.json'), {
    version: 7, bots, primaryBotId: botId, activeId: botId, view: 'chat', botMode: 'all',
    boardLayout: 'grid', sidebarNavigationMode: 'views', sidebarSwitchStyle: 'tabs',
    sidebarViews: ['bots'], workspacePerspectiveExperiment: true,
    configOpen: false, orgMinimal: false, shared: { files: [], skills: [] },
  });
  write(path.join(profile, 'config.json'), { apiKey: token, baseUrl: endpoint, model, profiles: [], activeProfileId: '' });
  write(path.join(profile, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
}

async function startServer() {
  server = http.createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer ' + token);
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        assert(raw.length < 1024 * 1024);
      }
      const body = JSON.parse(raw);
      assert.equal(body.model, model);
      assert.equal(typeof body.stream, 'boolean');
      const prompt = body.messages.filter(message => message.role === 'user').at(-1)?.content;
      assert.equal(typeof prompt, 'string');
      const isReview = prompt.startsWith(reviewPreface);
      const isAcceptance = body.messages[0]?.content?.startsWith('你是当前空间的独立验收 Bot。');
      const evidence = isAcceptance ? JSON.parse(prompt) : undefined;
      const marker = isReview ? 'review' : isAcceptance ? (evidence.criteria[0] === revisedAcceptanceCriteria ? 'acceptance-revised' : 'acceptance')
        : prompt.includes(personalPrompt) ? personalPrompt : prompt;
      assert([skippedTitle, ...taskTitles, personalPrompt, workspacePrompt, 'review', 'acceptance', 'acceptance-revised'].includes(marker), 'Unexpected task sent to the owned endpoint');
      assert(!requests.has(marker), 'Duplicate model request for ' + marker);
      const summary = isReview ? JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) : evidence;
      const content = isReview ? reviewReply : isAcceptance ? acceptanceReply : reply;
      const entry = { marker, model, stream: body.stream, path: req.url, summary, response: content };
      requests.set(marker, entry);
      receipt.modelRequests.push(entry);
      const usage = { prompt_tokens: 8, completion_tokens: 7, total_tokens: 15 };
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = data => res.write('data: ' + JSON.stringify(data) + '\n\n');
        chunk({ choices: [{ delta: { content }, finish_reason: null }] });
        chunk({ choices: [{ delta: {}, finish_reason: 'stop' }], usage });
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }));
      }
    } catch (error) {
      receipt.fixtureErrors.push(error.message);
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Owned reflection fixture rejected request' } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return 'http://127.0.0.1:' + server.address().port + '/v1';
}

async function invoke(method, input) {
  return page.evaluate(({ method, input }) => window.grokbot[method](input), { method, input });
}

async function launch(label) {
  const env = {
    HOME: fixtureHome, CFFIXED_USER_HOME: fixtureHome, USERPROFILE: fixtureHome, TMPDIR: tmp, PATH: '/usr/bin:/bin',
    USER: process.env.USER, LOGNAME: process.env.LOGNAME, LANG: 'en_US.UTF-8',
    OPENBOT_USERDATA: profile, OPENBOT_NO_FOREGROUND: '1', OPENBOT_DISABLE_BG_DISCOVERY: '1',
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]',
  };
  app = await _electron.launch({
    executablePath: require('electron'), args: [source, '--use-mock-keychain', '--disable-background-networking'],
    cwd: source, env, timeout: 35000,
  });
  app.process().stderr?.on('data', data => fs.appendFileSync(path.join(output, label + '-electron.stderr.log'), data));
  page = await until(() => app.windows().find(window => window.url() === 'file://' + source + '/renderer/index.html'), 'source workbench');
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => receipt.pageErrors.push(error.message));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('#chat-input').waitFor({ state: 'attached' });
  const identity = await app.evaluate(({ app }) => ({
    source: app.getAppPath(), profile: app.getPath('userData'), home: process.getBuiltinModule('node:os').homedir(),
    packaged: app.isPackaged, pid: process.pid,
  }));
  assert.equal(identity.source, source);
  assert.equal(identity.profile, profile);
  assert.equal(identity.home, fixtureHome);
  assert.equal(identity.packaged, false);
  const window = await app.browserWindow(page);
  await window.evaluate(win => { win.setFocusable(false); win.setSize(1440, 940); });
  assert.equal(await window.evaluate(win => win.isFocused()), false);
  await page.waitForFunction(() => document.body.dataset.sidebarNavigationMode === 'views' &&
    document.body.dataset.workspacePerspectiveExperiment === 'true');
  receipt.launches.push({ label, ...identity });
}

async function close() {
  if (!app) return;
  const instance = app;
  app = null;
  try { receipt.teardown.push(await gracefulClose(instance, output, { timeoutMs: 30000 })); }
  catch (error) { receipt.teardown.push(error.quitProof); throw error; }
  finally { page = null; }
}

async function screenshot(name, theme, selector) {
  const appearance = await invoke('getAppearance');
  if (appearance.theme !== theme) assert.equal((await invoke('setAppearance', theme)).ok, true);
  await page.waitForFunction(theme => document.documentElement.dataset.theme === theme &&
    !document.documentElement.classList.contains('ob-theme-switching'), theme);
  const target = page.locator(selector);
  await target.scrollIntoViewIfNeeded();
  assert.equal(await (await app.browserWindow(page)).evaluate(win => win.isFocused()), false);
  const file = name + '-' + theme + '.png';
  await page.screenshot({ path: path.join(output, file), animations: 'disabled' });
  receipt.screenshots.push(file);
}

async function chooseBot(id) {
  await page.locator('#bot-list .bot-item[data-id="' + id + '"] .bot-select').click();
  return revealInspector(page, '#cfg-task-reflection-enabled');
}

async function waitSwitch(selector, checked) {
  await page.waitForFunction(({ selector, checked }) => {
    const control = document.querySelector(selector);
    return control && !control.disabled && control.getAttribute('aria-disabled') !== 'true' && control.checked === checked;
  }, { selector, checked });
}

async function createSpace(name, memberBotIds = [botId, stewardId]) {
  const state = await invoke('orgWorkspaceCreate', { name, leaderBotId: botId, memberBotIds });
  const space = state.spaces.find(candidate => candidate.name === name);
  assert.ok(space, 'Created space returned by the host');
  return space.id;
}

async function sendWorkspaceTask(scope) {
  const target = { spaceId: scope.spaceId, scopeRevision: 0 };
  const read = () => invoke('unifiedWorkspaceState', target);
  async function command(action, details) {
    const result = await invoke('unifiedWorkspaceCommand', { ...target, action,
      operationId: 'reflection-e2e:' + action, ...details });
    assert.notEqual(result.ok, false, JSON.stringify(result));
    return result;
  }
  const initial = await read();
  const bot = initial.bots.find(value => value.botId === scope.botId);
  assert.ok(bot);
  const botRef = { type: 'BotInstanceRef', id: bot.id };
  const task = (await command('createTask', { goal: workspaceGoal, acceptanceCriteria, ownerBotRef: botRef })).entity;
  const thread = (await command('createThread', { title: task.goal, taskId: task.id, botRef })).entity;
  const { runId } = await command('sendThread', { threadId: thread.id, text: workspacePrompt });
  const outcome = await until(async () => {
    const state = await read();
    const current = state.tasks.find(value => value.id === task.id);
    if (['failed', 'waiting_input', 'canceled'].includes(current?.status)) assert.fail(JSON.stringify(current));
    return current?.status === 'awaiting_review' ? current : null;
  }, 'registered task committed result');
  return { ...outcome, runId };
}

async function instanceScope(spaceId, botId) {
  const result = await invoke('orgWorkspaceInstanceRead', { spaceId, botId });
  assert.notEqual(result.ok, false, JSON.stringify(result));
  assert.equal(result.instance?.spaceId, spaceId);
  assert.equal(result.instance.botId, botId);
  assert.ok(result.instance.instanceId);
  return { spaceId, botId, instanceId: result.instance.instanceId };
}

async function openInstanceEditor(scope) {
  if (!await page.locator('#org-workspaces-assets-open').isVisible() &&
      !await page.locator('#org-workspaces-assets-back').isVisible()) {
    await appAction(page, '#btn-settings');
    await page.locator('#set-tab-data').click();
    await page.locator('#org-workspaces-open').click();
  }
  if (await page.locator('#org-workspaces-assets-back').isVisible()) await page.locator('#org-workspaces-assets-back').click();
  await page.locator('.org-workspaces-space-item[data-space-id="' + scope.spaceId + '"]').click();
  await page.locator('#org-workspaces-bot').selectOption(scope.botId);
  await page.locator('#org-workspaces-mode-private').click();
  await page.locator('#org-workspaces-assets-open').click();
  const advanced = page.locator('#org-workspaces-instance-advanced');
  await advanced.waitFor({ state: 'visible' });
  if (!await advanced.evaluate(node => node.open)) await advanced.locator(':scope > summary').click();
  await page.locator('#org-task-reflection-enabled').waitFor({ state: 'visible' });
}

async function list(scope) {
  const result = await invoke('botTaskReflection', { action: 'list', ...scope });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

async function verifyRun(scope, runId, expectedReply) {
  const { spaceId, botId } = scope;
  const captured = await until(async () => {
    const view = await invoke('orgWorkspaceView', { spaceId, botId, mode: 'private' });
    const run = view.runs.find(candidate => candidate.id === runId);
    if (!run || run.status === 'running') return null;
    return { run, messages: view.messages.filter(candidate => candidate.runId === runId) };
  }, 'organization run ' + runId);
  assert.equal(captured.run.status, 'done', JSON.stringify(captured.run));
  assert.equal(captured.run.spaceId, spaceId);
  assert.equal(captured.run.botId, botId);
  assert.equal(captured.run.instanceId, scope.instanceId);
  assert.equal(captured.messages.find(message => message.role === 'assistant')?.text, expectedReply);
  return captured;
}

async function send(scope, title, requestId) {
  const { spaceId, botId } = scope;
  const response = await invoke('orgWorkspaceSend', { spaceId, botId, mode: 'private', text: title, requestId });
  assert.equal(response.duplicate, false);
  assert.ok(response.runId);
  return (await verifyRun(scope, response.runId, reply)).run;
}

(async () => {
  try {
    seed(await startServer());
    await launch('first');
    const personalSwitch = page.locator('#cfg-task-reflection-enabled');
    await revealInspector(page, '#cfg-task-reflection-enabled');
    await waitSwitch('#cfg-task-reflection-enabled', true);
    assert.equal(await personalSwitch.getAttribute('role'), 'switch');
    assert.match(await personalSwitch.ariaSnapshot(), /任务复盘/);
    await screenshot('personal', 'light', '#inspector-task-reflection');
    await personalSwitch.focus();
    await page.keyboard.press('Space');
    await waitSwitch('#cfg-task-reflection-enabled', false);
    assert.equal(await personalSwitch.evaluate(node => document.activeElement === node), true, 'Keyboard focus remains on the saved switch');
    await screenshot('personal', 'dark', '#inspector-task-reflection');
    pass('Personal legacy Bot defaults on and can disable reflection with Space');
    await chooseBot(peerId);
    await waitSwitch('#cfg-task-reflection-enabled', true);
    await chooseBot(botId);
    await waitSwitch('#cfg-task-reflection-enabled', false);
    assert.equal(requests.size, 0);
    pass('Changing one personal Bot leaves the other enabled without calling a model');
    await close();
    await launch('settings-restart');
    await revealInspector(page, '#cfg-task-reflection-enabled');
    await waitSwitch('#cfg-task-reflection-enabled', false);
    await chooseBot(peerId);
    await waitSwitch('#cfg-task-reflection-enabled', true);
    pass('Personal policy survives restart with the other Bot still on');

    const personalTask = await invoke('dispatchTask', { botId: peerId, mode: 'text', title: personalPrompt,
      instruction: personalPrompt, requestId: 'reflection-e2e-personal-task' });
    assert.equal(personalTask.ok, true, JSON.stringify(personalTask));
    const personalReflections = async () => (await list({ spaceId: 'personal', botId: peerId })).candidates;
    const personalObservation = await until(async () => (await personalReflections()).find(item => item.runId === personalTask.task.id), 'TaskBoard reflection');
    assert.equal(personalObservation.source, 'taskboard');
    assert.equal(personalObservation.occurrences, 1);
    assert.equal(personalObservation.draft, false);
    receipt.personalObservation = personalObservation;
    pass('Actual local TaskBoard result records one observation without a specialist Bot');

    const disabledSpace = await createSpace('样本工作区甲');
    const enabledSpace = await createSpace('样本工作区乙');
    const disabled = await instanceScope(disabledSpace, botId);
    const enabled = await instanceScope(enabledSpace, botId);
    const steward = await instanceScope(enabledSpace, stewardId);
    assert.notEqual(disabled.instanceId, enabled.instanceId);
    receipt.scopes = { disabled, enabled, steward };
    assert.deepEqual((await list(disabled)).policy, { enabled: true, revision: 0 });
    assert.deepEqual((await list(enabled)).policy, { enabled: true, revision: 0 });
    await openInstanceEditor(disabled);
    const orgSwitch = page.locator('#org-task-reflection-enabled');
    await waitSwitch('#org-task-reflection-enabled', true);
    await orgSwitch.focus();
    await page.keyboard.press('Space');
    await waitSwitch('#org-task-reflection-enabled', false);
    assert.deepEqual((await list(disabled)).policy, { enabled: false, revision: 1 });
    assert.deepEqual((await list(enabled)).policy, { enabled: true, revision: 0 });
    await openInstanceEditor(enabled);
    await waitSwitch('#org-task-reflection-enabled', true);
    pass('Same-class organization instances default on and persist distinct policies via real IPC');

    const skippedRun = await send(disabled, skippedTitle, 'reflection-qa-disabled');
    const runA = await send(enabled, taskTitles[0], 'reflection-qa-a');
    const runB = await send(enabled, taskTitles[1], 'reflection-qa-b');
    assert.equal(new Set([skippedRun.id, runA.id, runB.id]).size, 3);
    assert.deepEqual((await list(disabled)).candidates, []);
    const reflection = await list(enabled);
    assert.equal(reflection.candidates.length, 1);
    const [draft] = reflection.candidates;
    assert.equal(draft.runId, runB.id);
    assert.equal(draft.source, 'organization');
    assert.deepEqual(draft.plan, plan);
    assert.equal(draft.occurrences, 2);
    assert.equal(draft.recentOccurrences, 2);
    receipt.observed = { skippedRun, runA, runB, draft };
    await page.locator('#org-task-reflection-draft-list').getByText(/累计出现 2 次，近 30 天 2 次/).waitFor();
    await screenshot('organization', 'light', '#org-task-reflection');
    await screenshot('organization', 'dark', '#org-task-reflection');
    pass('Real organization runs produce one scoped draft at 2 total and 2 recent occurrences');

    const denied = await invoke('botTaskReflection', { action: 'review', ...enabled });
    assert.equal(denied.ok, false);
    assert.equal(requests.size, 4);
    const stewardList = await list(steward);
    assert.equal(stewardList.stewardAvailable, true);
    assert.deepEqual(stewardList.steward, { candidateCount: 1, repeatCount: 1, observedCount: 1 });
    await openInstanceEditor(steward);
    await page.locator('#org-task-reflection-review').waitFor({ state: 'visible' });
    const assessment = await invoke('botTaskReflection', { action: 'review', ...steward });
    assert.equal(assessment.ok, true, JSON.stringify(assessment));
    const completed = await verifyRun(steward, assessment.taskId, reviewReply);
    const userMessage = completed.messages.find(message => message.role === 'user')?.text;
    assert.ok(userMessage.startsWith(reviewPreface));
    const captured = requests.get('review').summary;
    assert.deepEqual(JSON.parse(userMessage.slice(userMessage.indexOf('\n') + 1)), captured);
    assert.equal(captured.candidateCount, 1);
    assert.equal(captured.repeatCount, 1);
    assert.equal(captured.methods.length, 1);
    const [method] = captured.methods;
    assert.match(method.methodKey, /^[a-f0-9]{64}$/);
    assert.equal(method.occurrences, 2);
    assert.equal(method.recentOccurrences, 2);
    assert.equal(method.entries[0].botId, botId);
    assert.equal(method.entries[0].source, 'organization');
    assert.equal(method.entries[0].runId, runB.id);
    assert.equal(method.entries[0].occurrences, 2);
    assert.equal(method.entries[0].recentOccurrences, 2);
    for (const privateText of [...plan, skippedTitle, ...taskTitles]) assert(!userMessage.includes(privateText));
    assert.deepEqual((await list(steward)).candidates, []);
    receipt.assessment = { ...completed, ...assessment };
    pass('Authorized RsiBot receives only scoped aggregate evidence and returns a real organization run');

    const noSteward = await instanceScope(await createSpace('未登记 RsiBot 的工作区', [botId]), botId);
    assert.equal((await list(noSteward)).stewardAvailable, false);
    assert.equal((await invoke('botTaskReflection', { action: 'review', ...noSteward })).code, 'TASK_REFLECTION_STEWARD_UNAVAILABLE');
    pass('RsiBot absence leaves other spaces and ordinary reflection available');

    const linkedTask = await sendWorkspaceTask(enabled);
    const pending = await until(async () => (await list(enabled)).candidates.find(item => item.runId === linkedTask.runId), 'workspace reflection');
    assert.equal(pending.source, 'workspace');
    assert.equal(pending.occurrences, 3);
    assert.equal(pending.canVerifySource, true);
    assert.equal(pending.canReviewClass, false);
    const attempt = { ...enabled, reflectionId: pending.id };
    const classDraft = () => invoke('botTaskReflection', { action: 'classDraft', ...attempt });
    const verifySource = () => invoke('botTaskReflection', { action: 'verifySource', ...attempt });
    assert.equal((await classDraft()).code, 'REFLECTION_REVIEW_REQUIRED');
    await openInstanceEditor(enabled);
    const verifyButton = page.locator('#org-task-reflection-draft-list').getByRole('button', { name: '请 RsiBot 验收原交付' });
    await verifyButton.waitFor({ state: 'visible' });
    await verifyButton.scrollIntoViewIfNeeded();
    await screenshot('organization-before-acceptance', 'light', '#org-task-reflection');
    await verifyButton.click();
    const verified = await until(async () => (await list(enabled)).candidates.find(item => item.canReviewClass), 'independent source proof');
    assert.equal(verified.occurrences, pending.occurrences);
    assert.equal(verified.verification.kind, 'independent');
    assert.equal(verified.verification.reviewerId, stewardId);
    assert.equal(verified.verification.taskId, linkedTask.id);
    assert.equal(verified.verification.sourceRunId, linkedTask.runId);
    assert.deepEqual(requests.get('acceptance').summary, { title: workspaceGoal, criteria: [acceptanceCriteria], output: reply });
    assert.equal((await verifySource()).receiptId, verified.verification.receiptId);
    const submitted = await classDraft();
    assert.equal(submitted.ok, true, JSON.stringify(submitted));
    const experience = async () => (await invoke('orgWorkspaceExperience', { action: 'list',
      spaceId: enabled.spaceId, botId: enabled.botId })).candidates.find(item => item.id === submitted.candidateId);
    const classCandidate = await experience();
    assert.equal(classCandidate.status, 'draft');
    assert.equal(classCandidate.source.runId, linkedTask.runId);
    assert.equal(classCandidate.reflection.verification.receiptId, verified.verification.receiptId);
    assert.equal(classCandidate.reflection.plan.baseVersion, 0);
    const prepareDraftButton = page.locator('#org-task-reflection-draft-list').getByRole('button', { name: '送审类技能草案' });
    await prepareDraftButton.scrollIntoViewIfNeeded();
    await screenshot('organization-class-draft', 'dark', '#org-task-reflection');

    // Both the source viewer and the editable human decision use the normal
    // experience screen. The frozen skill snapshot remains selectable.
    await page.locator('#org-workspaces-assets-tab-experience').click();
    await page.locator('#org-workspaces-experience-candidate').selectOption(classCandidate.id);
    const title = page.locator('#org-workspaces-experience-title');
    await title.waitFor({ state: 'visible' });
    assert.equal(await title.evaluate(node => node.readOnly), true);
    assert.equal(await page.locator('#org-workspaces-experience-update').count(), 0);
    const accept = page.locator('#org-workspaces-experience-review-ack');
    await until(async () => await accept.isEnabled(), 'owner can read exact source and review');
    await title.scrollIntoViewIfNeeded();
    await screenshot('organization-experience', 'light', '#org-workspaces-assets-content');
    await page.locator('#org-workspaces-experience-review-note').fill('已核对当前验收回执、原始输出和完整类技能草案。');
    await accept.check();
    await page.locator('#org-workspaces-experience-review').click();
    const acceptedCandidate = await until(async () => {
      const current = await experience();
      return current?.status === 'accepted' ? current : null;
    }, 'owner approval remains separate');

    const target = { spaceId: enabled.spaceId, scopeRevision: 0 };
    const changeCriteria = async (operationId, criteria) => {
      const state = await invoke('unifiedWorkspaceState', target);
      const current = state.tasks.find(value => value.id === linkedTask.id);
      const result = await invoke('unifiedWorkspaceCommand', { ...target, action: 'updateTask', operationId,
        id: current.id, expectedRevision: current.revision, patch: { acceptanceCriteria: criteria } });
      assert.notEqual(result.ok, false, JSON.stringify(result));
    };
    await changeCriteria('reflect-e2e-criteria-change', revisedAcceptanceCriteria);
    const [stale] = (await list(enabled)).candidates;
    assert.equal(stale.canReviewClass, false);
    assert.equal(stale.canVerifySource, true);
    assert.equal((await classDraft()).code, 'EXPERIENCE_INDEPENDENT_REVIEW_REQUIRED');
    const renewed = await verifySource();
    assert.equal(renewed.status, 'pass', JSON.stringify(renewed));
    assert.notEqual(renewed.receiptId, verified.verification.receiptId);
    assert.deepEqual(requests.get('acceptance-revised').summary, { title: workspaceGoal, criteria: [revisedAcceptanceCriteria], output: reply });
    const [refreshed] = (await list(enabled)).candidates;
    assert.equal(refreshed.canReviewClass, true);
    assert.equal(refreshed.occurrences, verified.occurrences);
    const renewedDraft = await classDraft();
    assert.equal(renewedDraft.ok, true, JSON.stringify(renewedDraft));
    assert.notEqual(renewedDraft.candidateId, acceptedCandidate.id);
    receipt.independent = { linkedTask, verified, classCandidate, acceptedCandidate, refreshed, renewedDraft };
    pass('Registered delivery binds exact evidence, rejects stale criteria and accepts a fresh independent receipt');

    await close();
    await launch('evidence-restart');
    assert.deepEqual((await list(disabled)).policy, { enabled: false, revision: 1 });
    assert.deepEqual((await list(disabled)).candidates, []);
    const reopened = await list(enabled);
    assert.deepEqual(reopened.policy, { enabled: true, revision: 0 });
    assert.deepEqual(reopened.candidates, [refreshed]);
    await verifyRun(steward, assessment.taskId, reviewReply);
    assert.deepEqual(await experience(), acceptedCandidate);
    assert.equal(requests.size, 8);
    assert.deepEqual(receipt.fixtureErrors, []);
    assert.deepEqual(receipt.pageErrors, []);
    pass('Organization policies, draft and assessment survive restart without replay');
  } catch (error) {
    failure = error;
    console.error(error.stack);
    if (page && !page.isClosed()) {
      await page.screenshot({ path: path.join(output, 'failure.png'), timeout: 3000 }).catch(() => {});
      const diagnostics = await page.evaluate(() => ({
        mode: document.body.dataset.botMode,
        space: window.OpenBotOrgWorkspaces?.getSelection?.(),
        visibleButtons: [...document.querySelectorAll('button[id], select[id]')]
          .filter(element => element.getClientRects().length).map(element => element.id),
      })).catch(() => null);
      write(path.join(output, 'failure-dom.json'), diagnostics);
    }
  } finally {
    try { await close(); } catch (error) { failure ||= error; console.error(error.stack); }
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    receipt.sourceSha256 = { start: sourceAtStart, end: fingerprint(source).sourceSha256 };
    receipt.testSha256 = { start: testAtStart, end: hash(fs.readFileSync(__filename)) };
    if (receipt.sourceSha256.start !== receipt.sourceSha256.end || receipt.testSha256.start !== receipt.testSha256.end) {
      failure ||= new Error('Source or test changed during the run. Rerun against the final input.');
    }
    receipt.ok = !failure;
    receipt.failure = failure && { message: failure.message, stack: failure.stack };
    write(path.join(output, 'verification.json'), receipt);
    console.log(JSON.stringify({ ok: receipt.ok, output, checks: receipt.checks.length, requests: requests.size }));
    if (failure) process.exitCode = 1;
  }
})();
