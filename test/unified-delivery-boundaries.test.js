'use strict';

// Narrow delivery coverage using owned SQLite/JSON/service fixtures only.
// No application UI, real Codex history, account, provider, or model is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { CodexHistoryService } = require('../src/codex-history-service');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');

const scope = { spaceId: 'personal', scopeRevision: 1 };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const ref = entity => ({ type: entity.type, id: entity.id });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const stateSchema = `
  CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER);
  INSERT INTO _sqlx_migrations VALUES(61,1);
  CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
  CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
  CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,
    created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER);`;

function ownedDirectory(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-delivery-boundary-')));
  return directory;
}
function database(file, action) {
  const db = new DatabaseSync(file);
  try { return action(db); } finally { db.close(); }
}
function historyHome(directory, name, populated = false) {
  const home = path.join(directory, name); fs.mkdirSync(home);
  database(path.join(home, 'state_5.sqlite'), db => {
    db.exec(stateSchema);
    if (populated) {
      db.exec("INSERT INTO projects VALUES('p1','Same project',0),('p2','Second project',1)");
      db.prepare('INSERT INTO project_roots VALUES(?,?,?)').run('p1', 0, path.join(home, 'display-only-root'));
      db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
        't1', path.join(home, 'sessions', 't1.jsonl'), null, 'Initial title', 'Initial name',
        1, 2, null, null, path.join(home, 'display-only-root'), 'cli', 'legacy', 0);
    }
  });
  if (populated) setMembership(home, 'p1');
  return home;
}
function setMembership(home, projectId) {
  fs.writeFileSync(path.join(home, '.codex-global-state.json'), JSON.stringify({
    'thread-project-assignments': { t1: { projectKind: 'local', projectId } },
    'thread-project-membership-host-ids': { t1: 'local' }
  }));
}
function sourceBytes(home) {
  return Object.fromEntries(fs.readdirSync(home).sort().filter(name => fs.statSync(path.join(home, name)).isFile())
    .map(name => [name, sha(fs.readFileSync(path.join(home, name)))]));
}
function historyService(homes) {
  return new CodexHistoryService({ homes: homes.map(home => ({ path: home, label: 'Owned ' + path.basename(home) })), authorize: () => {} });
}

test('CH03: explicit source rename and project reassignment refresh without changing or duplicating identities after host restart', { timeout: 15000 }, async t => {
  const directory = ownedDirectory(t), homes = [historyHome(directory, 'source-a', true), historyHome(directory, 'source-b', true)];
  let service = historyService(homes);
  t.after(async () => { try { await service.close(); } finally { fs.rmSync(directory, { recursive: true, force: true }); } });
  const read = (action, input = {}) => service.read({ ...scope, action, ...input });
  const initialSources = (await read('sources')).sources;
  assert.equal(initialSources.length, 2);
  assert.notEqual(initialSources[0].id, initialSources[1].id);
  const sourceId = initialSources[0].id;
  const projects = await read('projects', { sourceId });
  const firstProject = projects.projects.find(item => item.nativeId === 'p1');
  const secondProject = projects.projects.find(item => item.nativeId === 'p2');
  const initialThread = (await read('threads', { sourceId, projectId: firstProject.id })).items[0];
  const otherSource = await read('projects', { sourceId: initialSources[1].id });
  assert.equal(otherSource.projects[0].name, firstProject.name);
  assert.notEqual(otherSource.projects[0].id, firstProject.id);

  database(path.join(homes[0], 'state_5.sqlite'), db => {
    db.prepare('UPDATE projects SET name=? WHERE id=?').run('Renamed project', 'p1');
    db.prepare('UPDATE threads SET name=?,title=?,updated_at=? WHERE id=?').run('Renamed conversation', 'New title', 3, 't1');
  });
  setMembership(homes[0], 'p2');
  const expectedBytes = homes.map(sourceBytes);
  async function verifyRefresh() {
    assert.deepEqual((await read('sources')).sources.map(item => item.id), initialSources.map(item => item.id));
    const refreshed = await read('projects', { sourceId });
    assert.equal(refreshed.projects.length, 2);
    assert.equal(new Set(refreshed.projects.map(item => item.id)).size, 2);
    assert.equal(refreshed.projects.find(item => item.id === firstProject.id).name, 'Renamed project');
    assert.equal(refreshed.projects.find(item => item.id === firstProject.id).threadCount, 0);
    assert.equal(refreshed.projects.find(item => item.id === secondProject.id).threadCount, 1);
    assert.deepEqual((await read('threads', { sourceId, projectId: firstProject.id })).items, []);
    const moved = await read('threads', { sourceId, projectId: secondProject.id });
    assert.equal(moved.items.length, 1); assert.equal(moved.total, 1); assert.equal(moved.nextCursor, null);
    assert.equal(moved.items[0].id, initialThread.id);
    assert.equal(moved.items[0].title, 'Renamed conversation');
    assert.equal(moved.items[0].projectId, secondProject.id);
    assert.equal(moved.items[0].membership, 'assigned');
    const untouched = await read('projects', { sourceId: initialSources[1].id });
    assert.equal(untouched.projects[0].name, 'Same project');
    assert.equal(untouched.projects[0].threadCount, 1);
    assert.deepEqual(homes.map(sourceBytes), expectedBytes, 'all reads preserve the owned source bytes');
  }
  await verifyRefresh(); await verifyRefresh();
  await service.close(); service = historyService(homes);
  await verifyRefresh();
});

test('MODEL02: distinct model observations in one running Run remain historical after another attempt and service restart', { timeout: 15000 }, async t => {
  const directory = ownedDirectory(t), firstObserved = deferred(), continueFirst = deferred();
  let submissions = 0;
  const bot = { id: 'owned-bot', name: 'Owned BOT', skills: [], files: [], memory: { profile: '', journal: [] } };
  const descriptor = { adapterId: 'owned-deterministic-acp', hostId: 'local', transport: 'acp', configIdentity: 'owned-binding',
    requestedModel: 'requested-original', resolvedModel: 'resolved-original', providerId: 'owned-provider',
    spec: { cli: {}, acp: {}, adapter: { capabilities: { sessions: 'acp-load' } } } };
  const evidence = model => ({ transport: 'acp', sessionId: 'owned-native-session', sessionMode: 'created',
    adapterState: { capabilities: { loadSession: true }, session: { models: { currentModelId: model } } } });
  const config = { dir: path.join(directory, 'workspace'), getSnapshot: () => ({ bots: [bot], spaces: [], legacyTasks: [] }),
    getBot: () => structuredClone(bot), getLegacyMessages: () => [], describeExecution: () => structuredClone(descriptor),
    fileOptions: { watch: false, rescanIntervalMs: 60000 }, execute: async input => {
      submissions++; input.beforeExecute(); await input.onSession(evidence('model-at-start')); input.onDispatch();
      if (submissions === 1) {
        input.onProtocolEvidence(evidence('model-first'));
        firstObserved.resolve(); await continueFirst.promise;
        input.onProtocolEvidence(evidence('model-second'));
        return { ...evidence('model-second'), text: 'Owned first result' };
      }
      input.onProtocolEvidence(evidence('model-next-attempt'));
      return { ...evidence('model-next-attempt'), text: 'Owned next result' };
    } };
  let service = new UnifiedWorkspaceService(config); await service.files.ready();
  t.after(async () => { continueFirst.resolve(); try { await service.close(); } finally { fs.rmSync(directory, { recursive: true, force: true }); } });
  const command = (action, operationId, input = {}) => service.command({ ...scope, action, operationId, ...input });
  const detail = entity => service.detail({ ...scope, ref: ref(entity) });
  async function settled(runId) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const result = await detail({ type: 'Run', id: runId });
      if (!['pending', 'queued', 'running'].includes(result.entity.status)) {
        assert.equal(result.entity.status, 'done', JSON.stringify(result.entity.error)); return result;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Owned deterministic Run did not settle');
  }
  const state = service.state(scope);
  const task = command('createTask', 'owned-task', { ownerBotRef: ref(state.bots[0]), goal: 'Observe model identities' }).entity;
  command('createThread', 'owned-thread', { botRef: ref(state.bots[0]), taskId: task.id, title: 'Owned model-observation Thread' });
  const taskDetail = await detail(task), thread = taskDetail.threads[0];
  assert.ok(thread, 'public task detail exposes its task Thread');
  const started = command('sendThread', 'owned-first-send', { threadId: thread.id, text: 'Owned first input' });
  await firstObserved.promise;
  const running = await detail({ type: 'Run', id: started.runId });
  assert.equal(running.entity.status, 'running');
  assert.equal(running.entity.modelEvidence.reported, 'model-first');
  continueFirst.resolve();
  const completed = await settled(started.runId);
  const observations = value => value.activities.filter(item => item.action === 'executor_model_observed');
  const firstEvents = observations(completed);
  assert.deepEqual(firstEvents.map(item => item.evidence.reported).sort(), ['model-first', 'model-second']);
  assert.equal(new Set(firstEvents.map(item => item.id)).size, 2);
  for (const event of firstEvents) {
    assert.equal(event.runRef.id, started.runId);
    assert.equal(event.evidence.requested, 'requested-original');
    assert.equal(event.evidence.resolved, 'resolved-original');
  }
  assert.equal(completed.entity.modelEvidence.reported, 'model-second');
  descriptor.requestedModel = 'requested-next'; descriptor.resolvedModel = 'resolved-next';
  const next = command('sendThread', 'owned-next-send', { threadId: thread.id, text: 'Owned next input' });
  const nextDetail = await settled(next.runId);
  assert.equal(nextDetail.entity.taskRef.id, task.id);
  assert.notEqual(next.runId, started.runId);
  assert.equal(nextDetail.entity.modelEvidence.reported, 'model-next-attempt');
  assert.equal(nextDetail.entity.modelEvidence.requested, 'requested-next');
  assert.deepEqual((await detail({ type: 'Run', id: started.runId })).entity.modelEvidence, completed.entity.modelEvidence);
  await service.close(); service = new UnifiedWorkspaceService(config); await service.files.ready();
  const reopened = await detail({ type: 'Run', id: started.runId });
  assert.deepEqual(observations(reopened), firstEvents);
  assert.deepEqual(reopened.entity.modelEvidence, completed.entity.modelEvidence);
  assert.equal((await detail(task)).runs.length, 2);
  assert.equal(submissions, 2, 'service restart observes persisted attempts without execution');
});

test('CH07: valid empty, missing, unsupported and corrupt sources are distinguishable and repaired sources retry without mutation', { timeout: 15000 }, async t => {
  const directory = ownedDirectory(t), emptyHome = historyHome(directory, 'empty'), missingHome = path.join(directory, 'missing');
  const unsupportedHome = historyHome(directory, 'unsupported'), corruptHome = path.join(directory, 'corrupt');
  fs.mkdirSync(corruptHome); fs.writeFileSync(path.join(corruptHome, 'state_5.sqlite'), 'Owned fixture: not a SQLite database');
  database(path.join(unsupportedHome, 'state_5.sqlite'), db => db.exec('UPDATE _sqlx_migrations SET version=999'));
  const service = historyService([emptyHome, missingHome, unsupportedHome, corruptHome]);
  t.after(async () => { try { await service.close(); } finally { fs.rmSync(directory, { recursive: true, force: true }); } });
  const read = (action, input = {}) => service.read({ ...scope, action, ...input });
  const before = [emptyHome, unsupportedHome, corruptHome].map(sourceBytes);
  const sources = (await read('sources')).sources;
  const [empty, missing, unsupported, corrupt] = sources;
  assert.equal(empty.status, 'available'); assert.equal(empty.projectCount, 0); assert.equal(empty.threadCount, 0);
  assert.deepEqual((await read('projects', { sourceId: empty.id })).projects, []);
  assert.deepEqual((await read('threads', { sourceId: empty.id })).items, []);
  assert.equal(missing.status, 'unavailable'); assert.equal(missing.errorCode, 'CODEX_HISTORY_SOURCE_MISSING');
  assert.equal(unsupported.status, 'unsupported'); assert.equal(unsupported.errorCode, 'CODEX_HISTORY_UNSUPPORTED_SCHEMA');
  assert.equal(corrupt.status, 'corrupt');
  assert.equal(corrupt.errorCode, 'CODEX_HISTORY_CORRUPT_SOURCE');
  assert.deepEqual([emptyHome, unsupportedHome, corruptHome].map(sourceBytes), before);
  assert.equal(fs.existsSync(missingHome), false, 'missing source is never created by a read');

  // Repair only the test-owned inputs, then retry through the same host/worker.
  historyHome(directory, 'missing');
  database(path.join(unsupportedHome, 'state_5.sqlite'), db => db.exec('UPDATE _sqlx_migrations SET version=61'));
  fs.copyFileSync(path.join(emptyHome, 'state_5.sqlite'), path.join(corruptHome, 'state_5.sqlite'));
  const repairedBytes = [emptyHome, missingHome, unsupportedHome, corruptHome].map(sourceBytes);
  const repaired = (await read('sources')).sources;
  assert.deepEqual(repaired.map(item => item.id), sources.map(item => item.id));
  for (const source of repaired) {
    assert.equal(source.status, 'available'); assert.equal(source.projectCount, 0); assert.equal(source.threadCount, 0);
    assert.deepEqual((await read('projects', { sourceId: source.id })).projects, []);
  }
  assert.deepEqual([emptyHome, missingHome, unsupportedHome, corruptHome].map(sourceBytes), repairedBytes);
  assert.notEqual(corrupt.errorCode, unsupported.errorCode,
    'A corrupt SQLite file must be distinguishable from a valid unsupported schema in the public source status');
});
