'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { openTeamModeService } = require('../src/team-mode-service');
const { TeamAsyncService } = require('../src/team-async-service');
const { createBotRuntimeGate, keyForWorkspaceBot } = require('../src/bot-runtime-gate');
async function fixture(t, { guard = () => true, reserve = () => ({ reserved: true }), respond } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'watch-fence-'))), calls = [], reservations = [];
  const bots = ['lead', 'dev'].map(id => ({ id, name: id, model: 'fixture', providerId: 'fixture', messages: [], files: [], skills: [] }));
  const org = await openOrgWorkspaceService({ home: path.join(home, 'org'), getBots: () => bots, getPrimaryBotId: () => 'lead', runText: async () => { throw Error('UNRESTRICTED'); } });
  const space = org.createSpace({ name: 'fixture', leaderBotId: 'lead', memberBotIds: ['lead', 'dev'] }).spaces.at(-1);
  // Explicitly authorize this space instance, independently of the BOT class.
  const leadInstance = org.instance({ spaceId: space.id, botId: 'lead' });
  org.saveInstance({ spaceId: space.id, botId: 'lead', expectedRevision: leadInstance.revision, patch: { toolsEnabled: true } });
  const team = await openTeamModeService({ home: path.join(home, 'team'), getOrgService: async () => org });
  for (const bot of bots) await team.saveEmployee({ botId: bot.id, mode: 'ai', name: bot.name, expectedRevision: (await team.state()).revision });
  const workspace = new UnifiedWorkspaceService({ dir: path.join(home, 'workspace'), startupSpaceIds: [space.id], getSnapshot: () => ({ bots, ...org.state(), legacyTasks: [] }), getBot: input => org.unifiedContext(input), getLegacyMessages: () => [], describeExecution: () => ({}), execute: async () => { throw Error('UNRESTRICTED'); }, fileOptions: { watch: false } });
  await workspace.files.ready(); workspace.state({ spaceId: space.id, scopeRevision: 0 });
  let n = 0;
  const command = (action, input) => workspace.command({ action, spaceId: space.id, scopeRevision: 0, operationId: 'seed-' + ++n, ...input });
  const project = command('createProject', { name: 'Project' }).entity;
  for (const bot of bots) command('relate', { subjectRef: workspace.botReference(space.id, bot.id), predicate: bot.id === 'lead' ? 'bot_owns_project' : 'bot_participates_project', objectRef: { type: 'Project', id: project.id } });
  const task = command('createTask', { primaryProjectId: project.id, goal: 'Analyze', acceptanceCriteria: 'Human review', ownerBotRef: workspace.botReference(space.id, 'lead') }).entity;
  const gate = createBotRuntimeGate();
  const service = new TeamAsyncService({ workspace, team, artifactRoot: path.join(home, 'artifacts'), runtimeGate: gate,
    getApi: () => ({ apiKey: 'fake-only', model: 'fake-only' }), watchGuard: guard, watchReserve: input => { reservations.push(input); return reserve(input); },
    chatOnce: async input => { calls.push(input); return respond ? respond(input) : { text: input.messages[0].content.includes('Return only JSON') ? JSON.stringify({ assignments: [{ memberId: workspace.botReference(space.id, 'dev').id, goal: 'Analyze' }] }) : 'Draft result' }; } });
  const binding = { watchId: 'watch_fixture', generation: 1, requestId: 'action_fixture', actionKey: 'action_fixture', taskId: task.id };
  const input = { action: 'submitExisting', spaceId: space.id, projectId: project.id, taskId: task.id, expectedRevision: task.revision, requestId: binding.requestId, leaderBotId: 'lead', memberBotIds: ['dev'] };
  binding.submission = { spaceId: input.spaceId, projectId: input.projectId, taskId: input.taskId, expectedRevision: input.expectedRevision, leaderBotId: input.leaderBotId, memberBotIds: input.memberBotIds, contextRefs: [] };
  t.after(async () => { await service.close(); await workspace.close(); await team.close(); await org.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { org, bots, team, workspace, service, gate, space, project, task, binding, input, calls, reservations, submit: () => service.withProjectWatchSubmission(binding, () => service.command(input)) };
}

const { createProjectCollaborationHost } = require('../src/project-collaboration-host');
const { createProjectWatchDesktop } = require('../src/project-watch-desktop');
async function desktopFixture(t, { attentionNotifications } = {}) {
  let desktop, teamLoads = 0;
  const f = await fixture(t, { guard: input => desktop.assertExecution(input), reserve: input => desktop.reserveUsage(input) });
  f.bots[0].supervisionEnabled = true; f.bots[0].toolsEnabled = true;
  const facade = createProjectCollaborationHost({ getWorkspace: async () => f.workspace, getTeamAsync: async () => {
    teamLoads++; await desktop.ready(); desktop.bindExecutionPorts(f.workspace, f.service); f.service.restore(f.org.state().spaces.map(s => s.id)); return f.service;
  }, assertOpen() {} });
  function make() { desktop = createProjectWatchDesktop({ getWorkspace: async () => f.workspace, getOrg: async () => f.org, getProjectCollaboration: () => facade, getTeamAsync: () => f.service, getState: () => ({ bots: f.bots }), getApi: () => ({ apiKey: 'fake', model: 'fake' }), assertOpen() {}, timerMs: 25, ...(attentionNotifications ? { attentionNotifications, notify: (watch, event) => desktop.notifyAttention(watch, event, { foreground: true }) } : {}) }); return desktop; }
  make(); t.after(async () => { await desktop.drain(); await facade.close(); });
  const selection = { spaceId: f.space.id, projectId: f.project.id, scopeRevision: 0 };
  const create = patch => desktop.command({ action: 'create', ...selection, supervisorBotId: 'lead', mode: 'advance', objective: 'Timer analysis', taskIds: [f.task.id], memberBotIds: ['dev'], intervalMs: 30, restartAllowed: true, ...patch });
  return { ...f, facade, selection, create, make, get desktop() { return desktop; }, get teamLoads() { return teamLoads; } };
}
async function until(predicate) { const deadline = Date.now() + 10000; while (!await predicate()) { if (Date.now() > deadline) throw Error('Timed out waiting for production timer'); await new Promise(resolve => setTimeout(resolve, 20)); } }
test('empty ready/restore is lazy, shared and does not initialize facade/team recursively', async t => {
  const f = await desktopFixture(t); const [a, b] = await Promise.all([f.desktop.ready(), f.desktop.ready()]); assert.equal(a, b);
  await f.desktop.restore(); assert.equal(f.teamLoads, 0); assert.equal(f.calls.length, 0);
});
test('desktop create whitelist rejects forged authorization before entering facade', async t => {
  const f = await desktopFixture(t); await assert.rejects(() => f.create({ grantRef: { identityDigest: 'forged' } }), { code: 'WATCH_INVALID_FIELD' });
  await assert.rejects(() => f.create({ watchId: 'forged' }), { code: 'WATCH_INVALID_FIELD' }); assert.equal(f.teamLoads, 0);
});
test('desktop production timer drives real root, restores durable watch, and shutdown fences subsequent execution', async t => {
  const f = await desktopFixture(t);
  const watch = await f.create();
  await until(() => f.workspace.read(f.space.id, 'WorkTask', f.task.id).asyncTeam?.phase === 'awaiting_review');
  assert.equal(f.calls.length, 3); assert.equal(f.teamLoads, 1);
  await f.desktop.drain();
  assert.throws(() => f.desktop.assertExecution({ spaceId: f.space.id, watchId: watch.id }), { code: 'WATCH_CLOSED' });
  await assert.rejects(() => f.desktop.command({ action: 'stop', ...f.selection, watchId: watch.id }), { code: 'WATCH_CLOSED' });
  await f.facade.enable(false); f.make(); await f.desktop.restore();
  assert.equal(f.teamLoads, 2);
  const state = await f.desktop.state(f.selection); assert.equal(state.watch.id, watch.id); assert.equal(f.calls.length, 3);
  assert.deepEqual(state.rootBudget, { modelRequests: 32, toolCalls: 64 });
  assert.equal(state.bots.find(b => b.botId === 'lead').supervisorEligible, true);
  await f.desktop.command({ action: 'stop', ...f.selection, watchId: watch.id });
  await f.desktop.drain(); assert.equal(f.calls.length, 3);
});
test('notification navigation scans authorized spaces safely and preserves exact project scope', async t => {
  const f = await desktopFixture(t);
  const secondSpace = f.org.createSpace({ name: 'Other space', leaderBotId: 'lead', memberBotIds: ['lead', 'dev'] }).spaces.at(-1);
  const secondInstance = f.org.instance({ spaceId: secondSpace.id, botId: 'lead' });
  f.org.saveInstance({ spaceId: secondSpace.id, botId: 'lead', expectedRevision: secondInstance.revision, patch: { toolsEnabled: true } });
  f.workspace.state({ spaceId: secondSpace.id, scopeRevision: 0 });
  const project = f.workspace.command({ action: 'createProject', spaceId: secondSpace.id, scopeRevision: 0, operationId: 'other-project', name: 'Other project' }).entity;
  await f.facade.enable(true);
  const watch = await f.create({ mode: 'observe', spaceId: secondSpace.id, projectId: project.id, taskIds: [], memberBotIds: [] });
  assert.deepEqual(f.desktop.notificationTarget('project-watch:' + watch.id), { spaceId: secondSpace.id, projectId: project.id, watchId: watch.id });
  assert.equal(f.desktop.notificationTarget('project-watch:missing'), null);
  assert.equal(f.desktop.notificationTarget('bot:lead'), null);
  assert.equal(f.calls.length, 0);
});

test('shutdown drain waits an in-flight first create and fences its late continuation', async t => {
  const f = await desktopFixture(t); await f.desktop.ready();
  const original = f.facade.call.bind(f.facade);
  let release, entered;
  const barrier = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.facade.call = async (...args) => { if (args[0] === 'read') { entered(); await barrier; } return original(...args); };
  const creating = f.create(); const rejected = assert.rejects(creating, { code: 'WATCH_CLOSED' });
  await started; let drained = false;
  const draining = f.desktop.drain().then(() => { drained = true; });
  await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(drained, false); assert.equal(f.desktop.isBusy(), true);
  release(); await rejected; await draining;
  assert.equal(f.desktop.isBusy(), false); assert.equal(f.calls.length, 0);
  assert.equal(f.workspace.repository.listEntities({ spaceId: f.space.id, type: 'ProjectWatch' }).length, 0);
});

test('desktop timer routes an actual watch message through one shared notification writer and survives restore without duplicate delivery', async t => {
  const { QuietNotifications, FILE } = require('../src/quiet-notifications');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-shared-inbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const notifications = new QuietNotifications({ dir, send() { throw Error('foreground watch must not issue an OS notification'); } });
  await notifications.notify({ kind: 'completed', scopeId: 'existing-bot', eventId: 'existing-task' }, { foreground: true });
  const f = await desktopFixture(t, { attentionNotifications: notifications });
  const watch = await f.create(); await until(() => notifications.inbox().length === 1);
  const inbox = notifications.inbox(); assert.equal(inbox[0].sourceId, watch.id); assert.equal(inbox[0].state, 'delivered');
  assert.equal(inbox[0].message, '工程任务等待人工验收或处理。');
  const native = (await f.desktop.state(f.selection)).watch;
  assert.equal(native.noticeReceipt.state, 'suppressed'); assert.equal(native.noticeReceipt.attempted, false);
  assert.equal(native.noticeReceipt.localDelivery.messageId, inbox[0].messageId);
  const disk = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));
  assert.equal(Object.keys(disk.receipts).length, 2, 'legacy receipt and watch delivery share the same committed writer');
  assert.equal(Object.values(disk.inbox)[0].messageId, inbox[0].messageId);
  await f.desktop.drain(); assert.throws(() => f.desktop.notifyAttention(watch, {}), { code: 'WATCH_ATTENTION_UNAVAILABLE' });
  f.make(); await f.desktop.restore(); await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(notifications.inbox(), inbox); assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, FILE))).receipts).length, 2);
});

test('personal space watch state returns unavailableReason without throwing TA_SPACE_REQUIRED while create stays rejected', async t => {
  const f = await desktopFixture(t);
  f.workspace.state({ spaceId: 'personal', scopeRevision: 0 });
  const personalProject = f.workspace.command({
    action: 'createProject', spaceId: 'personal', scopeRevision: 0, operationId: 'personal-watch-proj', name: 'Personal Repo'
  }).entity;
  await f.facade.enable(true);
  const selection = { spaceId: 'personal', projectId: personalProject.id, scopeRevision: 0 };
  const watchState = await f.desktop.state(selection);
  assert.equal(watchState.watch, null);
  assert.deepEqual(watchState.bots, []);
  assert.deepEqual(watchState.tasks, []);
  assert.equal(watchState.unavailableReason, '持续关注（Supervisor Watch）仅在团队空间可用。');
  const origGetBot = f.workspace.getBot;
  f.workspace.getBot = input => input.spaceId === 'personal'
    ? { ...f.bots[0], workspaceInstanceId: 'personal:' + input.botId, workspaceInstanceRevision: 0 }
    : origGetBot(input);
  await assert.rejects(() => f.desktop.command({
    action: 'create', ...selection, supervisorBotId: 'lead', mode: 'observe', objective: 'Personal watch disallowed',
    taskIds: [], memberBotIds: [], intervalMs: 30, restartAllowed: false
  }), { code: 'TA_SPACE_REQUIRED' });
  assert.equal(f.workspace.repository.listEntities({ spaceId: 'personal', type: 'ProjectWatch' }).length, 0);
});
