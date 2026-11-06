'use strict';

// Native desktop acceptance through production renderer, preload, main, and SQLite.
// The only model endpoint is a private loopback fixture; never launch the installed App.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { randomUUID, createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { gracefulClose, until } = require('./org-chart-fixtures');
const { more } = require('./ui-helpers');

const source = path.resolve(__dirname, '..');
const taskRoot = '/Volumes/T7/Builds/openbot-task-command-20261106-74e3';
const candidate = process.env.OPENBOT_TASK_HALL_APP;
const volume = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
  input: execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/T7'])
}));
assert.equal(volume.MountPoint, '/Volumes/T7');
assert.equal(volume.FilesystemType, 'apfs');
assert.equal(volume.VolumeUUID, 'B019D3F1-0252-492E-9BEB-5AB258838080');
const free = fs.statfsSync('/Volumes/T7', { bigint: true });
assert(free.bavail * free.bsize >= 10n * 1024n ** 3n, 'T7 must retain 10 GiB of available space');
assert.equal(fs.realpathSync(source), path.join(taskRoot, 'source'), 'run only from the isolated source');
const evidenceParent = path.join(taskRoot, 'evidence');
assert.equal(fs.realpathSync(evidenceParent), evidenceParent);
assert.equal(fs.lstatSync(evidenceParent).uid, process.getuid());
const evidence = fs.mkdtempSync(path.join(evidenceParent, 'task-hall-native-'));
const profile = path.join(evidence, 'profile');
const home = path.join(evidence, 'home');
const work = path.join(evidence, 'work');
const dir = name => path.join(evidence, name);
const env = {
  HOME: home, TMPDIR: dir('tmp'), OPENBOT_USERDATA: profile,
  XDG_CONFIG_HOME: dir('config'), XDG_DATA_HOME: dir('share'), XDG_CACHE_HOME: dir('cache'),
  XDG_STATE_HOME: dir('state'), CODEX_HOME: dir('codex'), CLAUDE_CONFIG_DIR: dir('claude'), KIMI_HOME: dir('kimi'),
  PATH: '/usr/bin:/bin', LANG: 'zh_CN.UTF-8', TZ: 'Asia/Shanghai', OPENBOT_CODEX_HISTORY_SOURCES: '[]',
  OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]'
};
for (const name of ['HOME', 'TMPDIR', 'OPENBOT_USERDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'XDG_STATE_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME']) fs.mkdirSync(env[name], { mode: 0o700 });
fs.mkdirSync(work, { mode: 0o700 });

const sourceSha = fingerprint(source).sourceSha256;
let packageSha = null;
if (candidate) {
  assert.match(candidate, /^\/Volumes\/T7\/OpenBot\/build-runs\/build\.[^/]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/);
  assert.equal(fs.realpathSync(candidate), candidate, 'candidate cannot be an alias');
  const asar = path.join(candidate, 'Contents/Resources/app.asar');
  const identity = JSON.parse(require('@electron/asar').extractFile(asar, 'build-info.json').toString('utf8'));
  assert.equal(identity.sourceSha256, sourceSha, 'candidate must match the isolated source');
  packageSha = createHash('sha256').update(fs.readFileSync(asar)).digest('hex');
}
const report = { ok: false, evidence, source, sourceSha, candidate: candidate || null, packageSha, profile,
  checks: [], screenshots: [], launches: [], exits: [], archiveReceipts: [], requests: [], fixtureErrors: [],
  rendererErrors: [], rendererExternalRequests: [], startedAt: new Date().toISOString() };
const reportFile = path.join(evidence, 'verification.json');
function write(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); }
function save() { write(reportFile, report); }
function check(name, value) {
  report.checks.push({ name, ...(value === undefined ? {} : { value }) });
  console.log('PASS ' + name); save();
}

const model = 'task-hall-owned-loopback';
const key = 'OWNED_TASK_HALL_LOOPBACK_KEY';
const finishGoal = '任务大厅：准备可核对的迁移清单，逐项记录备份位置、恢复步骤、版本验证和交接要求';
const stopGoal = '任务大厅：停止隔离的长时间检查';
const teamGoal = '任务大厅：汇总授权成员的迁移核对';
const criteria = '核对清单中的备份、恢复与验证三项，记录明确的验收决定。';
const marker = 'TASK_HALL_ISOLATED_ARTIFACT';
const ownerId = 'task-hall-owner';
const memberId = 'task-hall-member';
const outsiderId = 'task-hall-outsider';
const bot = (id, name, avatar, color) => ({ id, name, avatar, color, model, providerId: '',
  harness: 'legacy', toolsEnabled: false, containerEnabled: false, executionLocation: 'local', agent: null,
  persona: 'Isolated test bot. Work only with the synthetic request text.',
  messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }, createdAt: 1 });
const bots = [bot(ownerId, '迁移负责人', 'pal-capsule', '#298774'),
  bot(memberId, '核对成员', 'pal-sprout', '#b98230'), bot(outsiderId, '未授权成员', 'pal-peek', '#7e5bc0')];
assert.equal(new Store(profile).save({ bots, activeId: ownerId, primaryBotId: ownerId, configOpen: false,
  botMode: 'all', activeSpaceId: '', view: 'chat', sidebarViews: ['bots', 'projects', 'files'], sidebarSwitchStyle: 'tabs',
  showProgress: true, companionMode: 'quiet', shared: { files: [], skills: [] } }).ok, true);
write(path.join(profile, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });

let server, app, page;
let finishedTask, stoppedTask, teamTask, teamSpace;
let teamMemberRef, releaseMember, releaseFinished;
const sockets = new Set();
const openResponses = new Set();
async function fixture() {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        assert.equal(req.method, 'POST');
        assert.equal(req.url, '/v1/chat/completions');
        assert.equal(req.headers.authorization, 'Bearer ' + key);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        assert.equal(body.model, model);
        const user = String([...body.messages].reverse().find(message => message.role === 'user')?.content || '');
        const system = String(body.messages.find(message => message.role === 'system')?.content || '');
        let kind, result;
        if (user.includes(teamGoal)) {
          const input = JSON.parse(user);
          assert.equal(input.goal, teamGoal);
          if (system.includes('Return only JSON:')) {
            kind = 'team-plan';
            assert.deepEqual(input.allowedMembers.map(member => member.id), [teamMemberRef.id]);
            result = JSON.stringify({ assignments: [{ memberId: teamMemberRef.id, goal: '核对迁移的恢复步骤' }] });
          } else if (system.includes('Summarize this one fixed batch once')) {
            kind = 'team-summary';
            assert.equal(input.results.length, 1);
            assert.equal(input.results[0].memberRef.id, teamMemberRef.id);
            result = '团队核对：授权成员已检查恢复步骤，负责人可按验收标准核对。';
          } else {
            kind = 'team-member';
            assert.equal(input.assignment, '核对迁移的恢复步骤');
            result = '恢复步骤核对：需要先定位备份，再验证恢复入口。';
          }
        } else if (user.includes(stopGoal)) kind = 'hold-for-stop';
        else if (user.includes(finishGoal)) {
          kind = 'complete';
          result = '已核对迁移清单。\n\n1. 备份已登记。\n2. 恢复路径已记录。\n3. 验证结果可复查。';
        }
        assert(kind, 'the endpoint received an unexpected prompt');
        assert(!report.requests.some(item => item.kind === kind), 'no retry or duplicate dispatch');
        const item = { kind, stream: body.stream === true, ended: false, clientClosed: false };
        report.requests.push(item); openResponses.add(res);
        res.once('close', () => { openResponses.delete(res); item.clientClosed = !res.writableEnded; save(); });
        save();
        // Intentionally leave a real in-flight socket for the stop receipt test.
        if (kind === 'hold-for-stop') return;
        function respond() {
          if (body.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
            const data = payload => 'data: ' + JSON.stringify(payload) + '\n\n';
            res.end(data({ choices: [{ index: 0, delta: { content: result }, finish_reason: null }] }) +
              data({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ model, choices: [{ index: 0, message: { role: 'assistant', content: result }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } }));
          }
          item.ended = true; save();
        }
        if (kind === 'team-member') { releaseMember = respond; return; }
        if (kind === 'complete') { releaseFinished = respond; return; }
        respond();
      } catch (error) {
        report.fixtureErrors.push(error.message); save();
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Isolated task fixture rejected an unexpected request' } }));
      }
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  assert.equal(server.address().address, '127.0.0.1');
  write(path.join(profile, 'config.json'), { apiKey: key, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    model, profiles: [], activeProfileId: '' });
  report.loopbackPort = server.address().port; save();
}

async function launch(label) {
  app = await _electron.launch({
    executablePath: candidate ? path.join(candidate, 'Contents/MacOS/OpenBot') : require('electron'),
    args: [...(candidate ? [] : [source]), '--disable-background-networking'],
    cwd: source, env, timeout: candidate ? 120000 : 35000
  });
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), profile: app.getPath('userData'),
    home: process.env.HOME, pid: process.pid, packaged: app.isPackaged }));
  report.launches.push({ label, ...identity }); save();
  assert.equal(identity.path, candidate ? path.join(candidate, 'Contents/Resources/app.asar') : source);
  assert.equal(identity.profile, profile); assert.equal(identity.home, home); assert.equal(identity.packaged, !!candidate);
  page = await app.firstWindow();
  page.on('pageerror', error => report.rendererErrors.push(error.message));
  await page.route(/^https?:\/\//, route => {
    const url = route.request().url();
    report.rendererExternalRequests.push(url);
    return route.abort();
  });
  page.setDefaultTimeout(11000);
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await (await app.browserWindow(page)).evaluate(window => { window.setSize(1450, 920); window.hide(); });
  await page.locator('#chat-input').waitFor({ state: 'attached' });
  const runtime = (await invoke('info')).runtime;
  assert.equal(runtime.build.sourceSha256, sourceSha);
}

async function close(label) {
  if (!app) return;
  const closing = app; app = null; page = null;
  try {
    const receipt = await gracefulClose(closing, evidence, { timeoutMs: 30000 });
    report.exits.push({ label, ...receipt });
  } catch (error) {
    report.exits.push({ label, ...(error.quitProof || {}), error: error.message }); save();
    throw error;
  }
  save();
}
async function verifyArchive(label) {
  const result = await require('../src/unified-workspace-profile').waitForProfileArchive({ home: profile, timeoutMs: 25000 });
  const info = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json'), 'utf8'));
  assert(info.lastPostUpgradeArchive.startsWith(evidence + path.sep), 'recovery archive must stay inside the evidence');
  const recovery = require('../src/unified-workspace-recovery');
  const verified = await recovery.verifyArchive({ archiveDirectory: info.lastPostUpgradeArchive });
  assert.equal(verified.valid, true);
  const archived = await recovery.readArchiveMetadata({ archiveDirectory: info.lastPostUpgradeArchive,
    relativePath: 'data/profile/unified-workspace/workspace.db', spaceId: 'personal', type: 'WorkTask', authorize: () => true });
  assert.equal(archived.find(item => item.id === finishedTask.id)?.status, 'completed');
  assert.equal(archived.find(item => item.id === stoppedTask.id)?.status, 'canceled');
  report.archiveReceipts.push({ label, status: result.status, archive: info.lastPostUpgradeArchive,
    manifestSha256: verified.manifestSha256, archivedTasks: [finishedTask.id, stoppedTask.id] });
  save();
}
async function capture(label) {
  const file = path.join(evidence, label + '.png');
  await page.screenshot({ path: file, animations: 'disabled', timeout: 8000 });
  report.screenshots.push(file); save();
}

async function invoke(method, input) {
  const result = await page.evaluate(({ method, input }) => window.grokbot[method](input), { method, input });
  assert(result?.ok !== false, method + ' failed: ' + JSON.stringify(result));
  return result;
}
// The real UI keeps its own stale-response ticket. Direct IPC readbacks
// use the selected native space and an independent valid ticket.
const scope = () => page.evaluate(() => ({
  spaceId: document.body.dataset.botMode === 'space' ? window.OpenBotOrgWorkspaces.getSelection().spaceId : 'personal',
  scopeRevision: 0
}));
const state = async () => invoke('unifiedWorkspaceState', await scope());
const detail = async (type, id) => invoke('unifiedWorkspaceDetail', { ...await scope(), ref: { type, id } });
const command = async (action, payload = {}) => invoke('unifiedWorkspaceCommand', { ...await scope(), action,
  operationId: 'task-hall-native:' + randomUUID(), ...payload });
const action = key => page.locator('[data-tc-action="' + key + '"]:visible');
const hall = () => page.locator('section.ob-task-command:visible');
const taskRow = id => hall().locator('.ob-tc-list [data-tc-task="' + id + '"]:visible');
const pageFor = (type, id) => page.locator('.ouw-page[data-ouw-page="' + type + ':' + id + '"]:visible');

async function openHall() {
  if (await hall().isVisible()) return;
  if (!(await page.locator('#org-drawer').isVisible())) await page.locator('#btn-organize').click();
  if (!(await hall().isVisible())) await page.locator('#org-drawer [data-org-tab="office"]').click();
  if (!(await hall().isVisible())) await page.locator('#org-drawer [data-office-task-command]').click();
  await hall().waitFor();
}
async function createTask(goal, ownerBotId = ownerId) {
  await action('create').click();
  const form = hall().locator('form.ob-tc-create');
  await form.waitFor();
  await form.getByLabel('任务目标', { exact: true }).fill(goal);
  await form.getByLabel('验收要求', { exact: true }).fill(criteria);
  const owner = (await state()).bots.find(item => item.botId === ownerBotId);
  assert(owner);
  await form.locator('select').selectOption(owner.id);
  await action('submit-create').click();
  const task = await until(async () => (await state()).tasks.find(item => item.goal === goal), 'real WorkTask created by UI');
  assert.equal(task.ownerBotRef.id, owner.id);
  assert.equal(task.acceptanceCriteria, criteria);
  assert.equal(task.status, 'ready');
  return task;
}
async function showAllTasks() {
  await openHall();
  await hall().locator('[data-tc-focus=filter]').selectOption('all');
  const list = hall().locator('.ob-tc-list');
  if (!(await list.isVisible())) await action('list').click();
}
async function overview() {
  await showAllTasks();
  await action('overview').click();
  await hall().locator('.ob-tc-pane').waitFor({ state: 'hidden' });
}
const sceneTask = (task, phase) => hall().locator('.ob-tc-markers .ob-tc-desk[data-tc-task="' + task.id + '"]' +
  (phase ? '[data-phase="' + phase + '"]' : ''));
async function overviewMarkers(entries) {
  for (const [task, phase] of entries) await sceneTask(task, phase).waitFor();
  const markers = await hall().locator('.ob-tc-markers').evaluate(node => {
    const hit = item => ({ x: parseFloat(item.style.left), y: parseFloat(item.style.top) });
    const desks = Array.from(node.querySelectorAll('.ob-tc-desk[data-tc-task]')).map(item =>
      ({ id: item.dataset.tcTask, phase: item.dataset.phase, ...hit(item) }));
    const bots = Array.from(node.querySelectorAll('[data-tc-bot-id]')).map(item =>
      ({ id: item.dataset.tcBotId, taskId: item.dataset.tcTaskId, ...hit(item) }));
    return { desks, bots, width: node.clientWidth, height: node.clientHeight };
  });
  const taskIds = entries.map(([task]) => task.id).sort();
  assert.deepEqual(markers.desks.map(desk => desk.id).sort(), taskIds);
  assert.equal(new Set(markers.desks.map(desk => desk.x + ',' + desk.y)).size, taskIds.length,
    'each task has its own physical workstation');
  assert.deepEqual(markers.bots.map(bot => bot.id).sort(), [ownerId, memberId].sort(), 'each exact native Bot has one marker');
  assert.equal(new Set(markers.bots.map(bot => bot.taskId)).size, taskIds.length);
  for (const hit of [...markers.desks, ...markers.bots]) {
    assert(hit.x > 0 && hit.x < markers.width && hit.y > 0 && hit.y < markers.height, 'scene marker is inside the visible room');
  }
  return markers;
}
async function setTheme(theme) {
  await invoke('setAppearance', theme);
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await page.waitForFunction(async theme => (await window.grokbot.getAppearance()).effective === theme &&
    matchMedia('(prefers-color-scheme: dark)').matches === (theme === 'dark'), theme);
}
async function selectTask(task) {
  await showAllTasks();
  await taskRow(task.id).click();
  await hall().locator('.ob-tc-detail').getByRole('heading', { name: task.goal, exact: true }).waitFor();
}
async function openTask(task, destination = { type: 'WorkTask', id: task.id }) {
  await selectTask(task);
  await action('open-task').click();
  await pageFor(destination.type, destination.id).waitFor();
}
async function startTask(task) {
  await openTask(task);
  await page.locator('[data-ouw-thread-start]:visible').click();
  return until(async () => (await detail('WorkTask', task.id)).runs.at(-1), 'authoritative run for exact task');
}
async function stopTask(task, run) {
  await selectTask(task);
  await action('stop').click();
  const settled = await until(async () => {
    const runDetail = await detail('Run', run.id);
    return runDetail.entity.status === 'canceled' && runDetail.entity.endedAt ? runDetail.entity : null;
  }, 'terminal persisted Run cancellation');
  assert.equal((await detail('WorkTask', task.id)).entity.status, 'canceled');
  await until(() => report.requests.find(request => request.kind === 'hold-for-stop')?.clientClosed && !openResponses.size,
    'the actual blocked loopback response was aborted');
  return settled;
}

async function seedArtifact(task) {
  const artifact = 'migration-checklist.md';
  fs.writeFileSync(path.join(work, artifact), '# 迁移验证清单\n\n' + marker + '\n', { mode: 0o600 });
  const project = (await command('createProject', { name: '隔离的交付文件目录', description: 'Only the test-owned file.' })).entity;
  // Control only the platform picker. Root identity, index, relation, preview and IPC stay real.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, work);
  const binding = (await invoke('unifiedWorkspaceBindRoot', { ...await scope(),
    operationId: 'task-hall-root:' + randomUUID(), projectId: project.id })).entity;
  await invoke('unifiedWorkspaceReindex', { ...await scope(), rootId: binding.id });
  const hit = await until(async () => (await invoke('unifiedWorkspaceSearch', { ...await scope(),
    rootIds: [binding.id], query: marker, queryId: randomUUID(), kind: 'content' })).items.find(item => item.relativePath === artifact),
  'real file indexing of the explicitly bound directory');
  const result = await command('attachArtifact', { taskId: task.id, rootId: binding.id, fileId: hit.fileId, revision: hit.revision });
  assert.equal(result.relation.evidence.attribution, 'owner-confirmed-deliverable; actual-file-writer-not-inferred');
  return result.entity;
}

async function changeWorkspace(spaceId) {
  await openHall();
  const range = hall().getByRole('combobox', { name: '任务范围' });
  await range.selectOption(spaceId);
  assert.equal(await hall().getByRole('combobox', { name: '任务范围' }).inputValue(), spaceId);
  await page.waitForFunction(id => id === 'personal' ? document.body.dataset.botMode === 'all'
    : document.body.dataset.botMode === 'space' && window.OpenBotOrgWorkspaces?.getSelection?.()?.spaceId === id, spaceId);
}
async function checkScope() {
  const created = await invoke('orgWorkspaceCreate', { name: '隔离核对组', leaderBotId: ownerId, memberBotIds: [ownerId, memberId] });
  const space = created.spaces.at(-1);
  teamSpace = space;
  assert(space?.id);
  await changeWorkspace(space.id);
  await openHall();
  const form = hall().locator('form.ob-tc-create');
  await action('create').click();
  await form.waitFor();
  const options = await form.locator('select').locator('option:not([disabled])').allTextContents();
  assert.deepEqual(options.sort(), ['核对成员', '迁移负责人']);
  assert.equal(await hall().locator('[data-tc-task]').count(), 0, 'personal tasks cannot bleed into an empty organization');
  assert.equal((await state()).tasks.length, 0);
  await action('cancel-create').click();
  await capture('07-empty-organization-scope');
  check('native scope switch clears personal tasks and limits owners to the selected organization', space.id);
}
async function verifyTeam() {
  assert.equal((await scope()).spaceId, teamSpace.id);
  if (await page.locator('#org-drawer').isVisible()) await page.locator('#org-close').click();
  for (const id of [ownerId, memberId]) {
    const status = await invoke('teamModeState');
    await invoke('teamEmployeeSave', { botId: id, name: bots.find(bot => bot.id === id).name, mode: 'ai', expectedRevision: status.revision });
  }
  const scopedBots = (await state()).bots;
  const botRef = id => ({ type: 'BotInstanceRef', id: scopedBots.find(item => item.botId === id).id });
  const lead = botRef(ownerId);
  teamMemberRef = botRef(memberId);
  const project = (await command('createProject', { name: '真实团队验收工程' })).entity;
  const projectRef = { type: 'Project', id: project.id };
  await command('relate', { subjectRef: lead, predicate: 'bot_owns_project', objectRef: projectRef });
  await command('relate', { subjectRef: teamMemberRef, predicate: 'bot_participates_project', objectRef: projectRef });
  teamTask = (await command('createTask', { goal: teamGoal, ownerBotRef: lead, primaryProjectId: project.id,
    acceptanceCriteria: '核对成员的恢复步骤，并记录负责人明确验收。' })).entity;

  await selectTask(teamTask);
  await action('choose-team').click();
  const engine = page.locator('#project-collaboration-engineering:visible');
  const opc = key => engine.locator('[data-opc-focus="' + key + '"]');
  await engine.waitFor();
  await opc('enable-collaboration').click();
  await opc('start-team-' + teamTask.id).waitFor();
  assert.equal(await opc('project-picker').inputValue(), project.id);
  assert.equal(await opc('task-row-' + teamTask.id).getAttribute('aria-pressed'), 'true');
  const members = engine.locator('[data-opc-focus^="team-member-' + teamTask.id + '-"]');
  assert.equal(await members.count(), 1);
  assert.equal(await members.first().isChecked(), true);
  await capture('08-authorized-team-picker');
  await opc('start-team-' + teamTask.id).click();
  await until(() => releaseMember, 'real TeamAsync planner and one authorized member request');
  const executing = (await detail('WorkTask', teamTask.id)).entity;
  assert.equal(executing.asyncTeam.phase, 'waiting');
  assert.deepEqual(executing.asyncTeam.memberRefs.map(item => item.id), [teamMemberRef.id]);
  await selectTask(teamTask);
  await hall().locator('.ob-tc-team').getByRole('button', { name: /核对成员/ }).waitFor();
  assert.equal(await hall().getByText('未授权成员', { exact: true }).count(), 0);
  await capture('09-active-team-in-hall');
  const sceneMember = hall().locator('[data-tc-bot-id="' + memberId + '"]');
  await sceneMember.focus();
  await sceneMember.press('Enter');
  await hall().locator('.ob-tc-detail').getByRole('heading', { name: '核对成员', exact: true }).waitFor();
  await capture('10-focused-bot-current-avatar');
  releaseMember(); releaseMember = null;
  const reviewed = await until(async () => {
    const value = (await detail('WorkTask', teamTask.id)).entity;
    return value.asyncTeam?.phase === 'awaiting_review' && value.asyncTeam.summaryRef ? value : null;
  }, 'real TeamAsync summary receipt');
  const projectTasks = await invoke('projectCollaboration', { method: 'read', ...await scope(), projectId: project.id });
  const child = projectTasks.value.tasks.find(task => task.parentTaskId === teamTask.id);
  assert(child, 'native project contains the actual derived team member task');
  await selectTask(child);
  await action('open-task').click();
  await engine.locator('.opc-message-text').filter({ hasText: '恢复步骤核对：' }).waitFor();
  const childRead = await invoke('projectCollaboration', { method: 'result', ...await scope(), projectId: project.id,
    input: { taskId: child.id } });
  assert.equal(childRead.value.ref.taskId, child.id);
  assert.match(childRead.value.text, /恢复步骤核对：/);
  await opc('load-result-' + child.id).click();
  await engine.locator('.opc-result-text').filter({ hasText: '恢复步骤核对：' }).waitFor();
  assert.equal(await opc('accept-task-' + child.id).count(), 0, 'member output has no individual team acceptance action');
  await capture('10b-exact-team-member-result');
  await selectTask(teamTask);
  await action('open-task').click();
  await engine.waitFor();
  await engine.locator('.opc-message-text').filter({ hasText: '团队核对：' }).waitFor();
  const projectRead = await invoke('projectCollaboration', { method: 'result', ...await scope(), projectId: project.id,
    input: { taskId: teamTask.id } });
  assert.equal(projectRead.value.ref.runId, reviewed.asyncTeam.summaryRef.runId);
  assert.equal(projectRead.value.digest, reviewed.asyncTeam.summaryRef.digest);
  const load = opc('load-result-' + teamTask.id);
  const result = engine.locator('.opc-result-text').filter({ hasText: '团队核对：' });
  if (!(await result.isVisible())) await load.click();
  await result.waitFor();
  await capture('11-original-team-result');
  const acceptance = opc('accept-task-' + teamTask.id);
  assert.equal(await acceptance.isDisabled(), true);
  await opc('acceptance-check-' + teamTask.id).check();
  await acceptance.click();
  await until(async () => (await detail('WorkTask', teamTask.id)).entity.asyncTeam?.phase === 'completed',
    'team acceptance persisted with the original summary identity');
  assert.deepEqual(report.requests.map(item => item.kind), ['complete', 'hold-for-stop', 'team-plan', 'team-member', 'team-summary']);
  check('the hall shows authorized team members, reads the exact child result, and accepts only the root summary', {
    taskId: teamTask.id, memberRef: teamMemberRef.id, runId: reviewed.asyncTeam.summaryRef.runId, digest: reviewed.asyncTeam.summaryRef.digest
  });
  await changeWorkspace('personal');
  await showAllTasks();
  await taskRow(finishedTask.id).waitFor();
  await taskRow(stoppedTask.id).waitFor();
}

async function narrowKeyboard(task) {
  await openHall();
  await (await app.browserWindow(page)).evaluate(window => window.setSize(980, 730));
  await page.waitForFunction(() => innerWidth <= 980 && matchMedia('(prefers-reduced-motion: reduce)').matches);
  await selectTask(task);
  const marker = hall().locator('.ob-tc-desk[data-tc-task="' + task.id + '"]');
  await marker.waitFor();
  const headings = hall().locator('.ob-tc-detail h3');
  assert.equal(await headings.innerText(), task.goal);
  assert.equal(await hall().evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
  await action('close-detail').focus();
  await action('close-detail').press('Escape');
  await headings.waitFor({ state: 'hidden' });
  assert.equal(await marker.evaluate(node => node === document.activeElement), true, 'Escape restores focus to the task marker');
  await marker.press('Enter');
  await headings.waitFor();
  assert.equal(await headings.innerText(), task.goal);
  await capture('12-narrow-long-title-keyboard');
  await (await app.browserWindow(page)).evaluate(window => window.setSize(1450, 920));
  check('980 px reduced-motion Hall keeps a long title reachable by keyboard and returns focus on Escape');
}

async function run() {
  await fixture();
  await launch('first');
  await openHall();
  await capture('01-office-task-hall');
  finishedTask = await createTask(finishGoal);
  assert.equal(report.requests.length, 0, 'saving a task does not dispatch');
  await selectTask(finishedTask);
  await capture('02-created-task');
  await openTask(finishedTask);
  assert.equal((await detail('WorkTask', finishedTask.id)).entity.goal, finishGoal);
  check('create by UI persists the goal, exact owner, and acceptance criteria without a dispatch', finishedTask.id);
  await openHall();
  stoppedTask = await createTask(stopGoal, memberId);
  assert.equal(report.requests.length, 0, 'creating a second task also does not dispatch');

  const run = await startTask(finishedTask);
  await until(() => releaseFinished, 'first real execution is in flight');
  await overview();
  const beforeOverview = await overviewMarkers([[finishedTask, 'running'], [stoppedTask, 'draft']]);
  await capture('02b-overview-two-tasks-running');
  releaseFinished(); releaseFinished = null;
  const result = await until(async () => {
    const result = await detail('Run', run.id);
    return result.entity.status === 'done' && result.entity.outputMessageId ? result.entity : null;
  }, 'exact stored result');
  assert.equal(result.taskRef.id, finishedTask.id);
  assert.equal((await detail('WorkTask', finishedTask.id)).entity.status, 'awaiting_review');
  const thread = await detail('Thread', result.threadId);
  assert(thread.messages.some(message => message.id === result.outputMessageId && message.text.includes('已核对迁移清单')));
  assert.equal(report.requests.length, 1);
  check('start dispatches the exact task and Thread once; reply remains awaiting review', { runId: result.id, threadId: result.threadId });
  const afterOverview = await overviewMarkers([[finishedTask, 'review'], [stoppedTask, 'draft']]);
  const positions = value => value.desks.map(({ id, x, y }) => ({ id, x, y })).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(positions(afterOverview), positions(beforeOverview), 'a real status refresh does not move either desk');
  assert.deepEqual(afterOverview.bots.map(({ id, taskId }) => ({ id, taskId })).sort((a, b) => a.id.localeCompare(b.id)),
    beforeOverview.bots.map(({ id, taskId }) => ({ id, taskId })).sort((a, b) => a.id.localeCompare(b.id)),
    'a real status refresh keeps the same two Bot identities and task assignments');
  await capture('03b-overview-two-tasks-awaiting-review');
  check('the live overview shows two distinct workstations and retains their positions through a real run status refresh', {
    before: beforeOverview, after: afterOverview
  });

  const file = await seedArtifact(finishedTask);
  const taskDetail = await detail('WorkTask', finishedTask.id);
  assert(taskDetail.relations.some(item => !item.endedAt && item.predicate === 'file_produced_by_task' &&
    item.subjectRef.id === file.id && item.objectRef.id === finishedTask.id));
  await selectTask(finishedTask);
  await capture('03-awaiting-review-hall');
  const resultDestination = { type: 'Thread', id: result.threadId };
  await openTask(finishedTask, resultDestination);
  const link = page.locator('[data-uw-thread-file="' + file.id + '"]:visible');
  await link.click();
  await pageFor('FileRef', file.id).getByText(marker, { exact: false }).first().waitFor();
  check('an explicitly registered file opens its exact authorized preview', file.id);
  await openTask(finishedTask, resultDestination);
  await page.locator('[data-uw-thread-complete="' + result.id + '"]:visible').click();
  const confirmation = page.locator('[data-uw-thread-complete-confirm="' + result.id + '"]:visible');
  await confirmation.waitFor();
  assert.equal((await detail('WorkTask', finishedTask.id)).entity.status, 'awaiting_review');
  await capture('04-exact-review-confirmation');
  await confirmation.click();
  await until(async () => (await detail('WorkTask', finishedTask.id)).entity.status === 'completed', 'explicit human acceptance');
  check('explicit confirmation records completion against the exact stored run and output', result.outputMessageId);

  await overview();
  const approved = await overviewMarkers([[finishedTask, 'accepted'], [stoppedTask, 'draft']]);
  await capture('04b-overview-two-tasks-after-acceptance');
  assert.deepEqual(approved.desks.map(item => item.id).sort(), beforeOverview.desks.map(item => item.id).sort());
  assert.equal(report.requests.length, 1);
  const held = await startTask(stoppedTask);
  await until(() => report.requests.find(request => request.kind === 'hold-for-stop'), 'second run reached loopback');
  assert.equal((await detail('Run', held.id)).entity.status, 'running');
  await selectTask(stoppedTask);
  await capture('05-running-task');
  const settled = await stopTask(stoppedTask, held);
  await selectTask(stoppedTask);
  await hall().locator('.ob-tc-current-state').filter({ hasText: '已停止' }).waitFor();
  await hall().getByText(/已收到停止确认。|已停止本次运行；执行器的最终结果未确认。/).waitFor();
  await capture('06-stop-receipt');
  check('stop aborts the real in-flight request and confirms terminal state by fresh host read', {
    runId: settled.id, status: settled.status, endedAt: settled.endedAt, outcomeUnknown: settled.outcomeUnknown
  });
  assert.equal(report.requests.length, 2);
  await overview();
  await overviewMarkers([[finishedTask, 'accepted'], [stoppedTask, 'canceled']]);
  await setTheme('dark');
  await overviewMarkers([[finishedTask, 'accepted'], [stoppedTask, 'canceled']]);
  await capture('06b-overview-dark');
  await setTheme('light');
  check('native dark appearance preserves both scene workstations and exact statuses');
  await checkScope();
  await verifyTeam();
  await narrowKeyboard(finishedTask);
  assert.deepEqual(report.fixtureErrors, []);
  assert.deepEqual(report.rendererErrors, []);
  await close('first');
  await verifyArchive('first');

  await launch('reopen');
  await showAllTasks();
  await taskRow(finishedTask.id).waitFor();
  await taskRow(stoppedTask.id).waitFor();
  assert.equal((await detail('WorkTask', finishedTask.id)).entity.status, 'completed');
  assert.equal((await detail('WorkTask', stoppedTask.id)).entity.status, 'canceled');
  assert.equal((await detail('Run', held.id)).entity.status, 'canceled');
  const preservedTeam = await invoke('unifiedWorkspaceDetail', { spaceId: teamSpace.id, scopeRevision: 1, ref: { type: 'WorkTask', id: teamTask.id } });
  assert.equal(preservedTeam.entity.asyncTeam.phase, 'completed');
  assert.equal(report.requests.length, 5, 'normal reopen must not redispatch');
  await capture('13-reopened-hall');
  check('normal quit and same profile reopen preserve task IDs, results, and cancellation');
  assert.deepEqual(report.rendererErrors, []);
  assert.deepEqual(report.rendererExternalRequests, []);
  assert.deepEqual(report.fixtureErrors, []);
  await close('reopen');
  await verifyArchive('reopen');
  report.ok = true;
}

console.log('Evidence: ' + evidence);
run().catch(async error => {
  report.failure = error.stack;
  console.error(error);
  if (page) {
    await capture('failure').catch(() => {});
    const html = await page.content().catch(() => '');
    if (html) fs.writeFileSync(path.join(evidence, 'failure.html'), html, { mode: 0o600 });
  }
}).finally(async () => {
  try { await close('failure'); } catch (error) { report.closeFailure = error.message; }
  if (server) {
    const closed = new Promise(resolve => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
  }
  report.finishedAt = new Date().toISOString();
  report.profileRetainedForEvidence = fs.existsSync(profile);
  save();
  console.log(JSON.stringify({ ok: report.ok, report: reportFile }));
  if (!report.ok) process.exitCode = 1;
});
