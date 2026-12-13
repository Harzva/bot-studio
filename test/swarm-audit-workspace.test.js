'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { UnifiedFileService } = require('../src/unified-file-service');
const { UnifiedWorkspaceService, fields } = require('../src/unified-workspace-service');
const { UnifiedProjectNavigation } = require('../src/unified-project-navigation');
const { projectDirectoryFacts } = require('../src/project-directory-facts');
const { snapshotExecution, normalizeExecution } = require('../src/workspace-bot-instance');
const { ProjectWatchService } = require('../src/project-watch-service');
const { createProjectWatchDesktop } = require('../src/project-watch-desktop');
const { openUnifiedWorkspaceStore } = require('../src/unified-workspace-store');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');

const scope = { spaceId: 'personal', scopeRevision: 1 };

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, cleanup: fn => cleanups.push(fn) };
}

function driftIdentityDev(identity, delta = -2) {
  const parts = String(identity).split(':');
  return [String(Number(parts[0]) + delta), ...parts.slice(1)].join(':');
}

// ============================================================================
// W-1: unified-search-worker macOS APFS st.dev drift on persisted `files` rows
// ============================================================================
test('W-1: active root preserves file_id, heals files.identity, keeps indexRevision stable, and passes verifiedFileProof after APFS dev drift', async t => {
  if (process.platform !== 'darwin') return;
  const { dir, cleanup } = makeTempDir(t, 'swarm-w1-active-');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(rootDir);
  fs.writeFileSync(path.join(rootDir, 'alpha.txt'), 'hello alpha marker\nline 2\n');
  fs.writeFileSync(path.join(rootDir, 'rename-me.txt'), 'rename body marker\n');
  const wsDir = path.join(dir, 'ws');
  const bots = [{ id: 'b1', name: 'B1', files: [], skills: [], messages: [] }];
  const wsOpts = {
    dir: wsDir,
    getSnapshot: () => ({ bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: () => bots[0],
    getLegacyMessages: () => [],
    describeExecution: () => ({}),
    execute: async () => ({ text: 'ok' }),
    fileOptions: { watch: false, rescanIntervalMs: 600000 }
  };
  let ws = new UnifiedWorkspaceService(wsOpts);
  await ws.files.ready();
  const root = ws.bindRoot({ ...scope, operationId: 'bind-w1' }, rootDir).entity;
  await ws.files.startIndex({ ...scope, rootId: root.id });
  const beforeSearch = await ws.files.search({ ...scope, rootIds: [root.id], queryId: 'q1', query: 'marker', kind: 'content' });
  const alphaBefore = beforeSearch.items.find(item => item.relativePath === 'alpha.txt');
  const renameBefore = beforeSearch.items.find(item => item.relativePath === 'rename-me.txt');
  const revBefore = beforeSearch.coverage[0].indexRevision;
  assert.ok(alphaBefore?.fileId);
  assert.ok(renameBefore?.fileId);
  await ws.close();

  // Simulate macOS APFS st.dev shift across reboot in persisted file-identities.sqlite
  const dbPath = path.join(wsDir, 'file-index', 'file-identities.sqlite');
  const db = new DatabaseSync(dbPath);
  const rootRow = db.prepare('SELECT identity FROM roots WHERE root_id=?').get(root.id);
  const liveDev = rootRow.identity.split(':')[0];
  db.prepare('UPDATE roots SET identity=? WHERE root_id=?').run(driftIdentityDev(rootRow.identity), root.id);
  for (const row of db.prepare('SELECT file_id, identity FROM files').all()) {
    db.prepare('UPDATE files SET identity=? WHERE file_id=?').run(driftIdentityDev(row.identity), row.file_id);
  }
  db.close();

  // Also rename one file while offline across the simulated reboot
  fs.renameSync(path.join(rootDir, 'rename-me.txt'), path.join(rootDir, 'renamed.txt'));

  ws = new UnifiedWorkspaceService(wsOpts);
  cleanup(() => ws.close());
  await ws.files.ready();

  // Unchanged file keeps exact file_id and passes resolve + preview + strict verifiedFileProof!
  const resolved = await ws.files.resolve({ ...scope, rootId: root.id, fileId: alphaBefore.fileId });
  assert.equal(resolved.fileId, alphaBefore.fileId);
  assert.equal(resolved.filesystemIdentity.split(':')[0], liveDev);
  const preview = await ws.files.preview({ ...scope, rootId: root.id, fileId: alphaBefore.fileId, expectedRevision: alphaBefore.revision, line: 1 });
  assert.equal(preview.filesystemIdentity.split(':')[0], liveDev);
  const liveRoot = ws.root('personal', root.id);
  assert.doesNotThrow(() => ws.verifiedFileProof(liveRoot, preview));
  assert.doesNotThrow(() => ws.verifiedFileProof(liveRoot, resolved));

  // Renamed file across reboot kept its original file_id via darwin rename tracking
  const afterSearch = await ws.files.search({ ...scope, rootIds: [root.id], queryId: 'q2', query: 'rename body marker', kind: 'content' });
  assert.equal(afterSearch.items.length, 1);
  assert.equal(afterSearch.items[0].relativePath, 'renamed.txt');
  assert.equal(afterSearch.items[0].fileId, renameBefore.fileId);

  // Verify SQLite healed files.identity to liveDev
  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  const healedRow = checkDb.prepare('SELECT identity, deleted_at FROM files WHERE file_id=?').get(alphaBefore.fileId);
  checkDb.close();
  assert.equal(healedRow.deleted_at, null);
  assert.equal(healedRow.identity.split(':')[0], liveDev);

  // Security invariant: replacing a file (rename + create new file) MUST still tombstone and mint a new file_id
  fs.renameSync(path.join(rootDir, 'alpha.txt'), path.join(dir, 'old-alpha.txt'));
  fs.writeFileSync(path.join(rootDir, 'alpha.txt'), 'hello alpha marker\nline 2\n');
  await assert.rejects(
    () => ws.files.preview({ ...scope, rootId: root.id, fileId: alphaBefore.fileId, expectedRevision: alphaBefore.revision, line: 1 }),
    { code: 'FILE_REVISION_CHANGED' }
  );
  await ws.files.startIndex({ ...scope, rootId: root.id });
  const replacedSearch = await ws.files.search({ ...scope, rootIds: [root.id], queryId: 'q3', query: 'hello alpha marker', kind: 'content' });
  assert.equal(replacedSearch.items.length, 1);
  assert.notEqual(replacedSearch.items[0].fileId, alphaBefore.fileId);
  assert.ok(replacedSearch.coverage[0].indexRevision > revBefore);
});

test('W-1: paused root serves search/preview/resolve with live filesystemIdentity and unchanged cursor after APFS dev drift', async t => {
  if (process.platform !== 'darwin') return;
  const { dir, cleanup } = makeTempDir(t, 'swarm-w1-paused-');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(rootDir);
  fs.writeFileSync(path.join(rootDir, 'a.txt'), 'paused marker one\n');
  fs.writeFileSync(path.join(rootDir, 'b.txt'), 'paused marker two\n');
  const idxDir = path.join(dir, 'index');
  const binding = { id: 'r1', spaceId: 'personal', hostId: 'local', path: rootDir, status: 'online', revision: 1 };
  let svc = new UnifiedFileService({ dir: idxDir, watch: false, rescanIntervalMs: 600000, authorizeRoot: async () => binding });
  await svc.ready();
  await svc.startIndex({ ...scope, rootId: 'r1' });
  const first = await svc.search({ ...scope, rootIds: ['r1'], queryId: 'q1', query: 'paused marker', kind: 'content', limit: 1 });
  const orig = first.items[0];
  svc.pauseIndex({ spaceId: 'personal', rootId: 'r1' });
  await new Promise(r => setTimeout(r, 80));
  await svc.close();

  const dbPath = path.join(idxDir, 'file-identities.sqlite');
  const db = new DatabaseSync(dbPath);
  const rootRow = db.prepare('SELECT identity FROM roots WHERE root_id=?').get('r1');
  const liveDev = rootRow.identity.split(':')[0];
  db.prepare('UPDATE roots SET identity=? WHERE root_id=?').run(driftIdentityDev(rootRow.identity), 'r1');
  for (const row of db.prepare('SELECT file_id, identity FROM files').all()) {
    db.prepare('UPDATE files SET identity=? WHERE file_id=?').run(driftIdentityDev(row.identity), row.file_id);
  }
  db.close();

  svc = new UnifiedFileService({ dir: idxDir, watch: false, rescanIntervalMs: 600000, authorizeRoot: async () => binding });
  cleanup(() => svc.close());
  await svc.ready();

  // Paused root: search hits work, preview & resolve succeed without INDEX_PAUSED and return live dev!
  const searchRes = await svc.search({ ...scope, rootIds: ['r1'], queryId: 'q2', query: 'paused marker', kind: 'content' });
  assert.equal(searchRes.items.length, 2);
  const preview = await svc.preview({ ...scope, rootId: 'r1', fileId: orig.fileId, expectedRevision: orig.revision, line: 1 });
  assert.equal(preview.filesystemIdentity.split(':')[0], liveDev);
  const resolved = await svc.resolve({ ...scope, rootId: 'r1', fileId: orig.fileId });
  assert.equal(resolved.filesystemIdentity.split(':')[0], liveDev);

  // Resuming index heals files.identity WITHOUT bumping indexRevision (cursor stays valid!)
  const reindexed = await svc.startIndex({ ...scope, rootId: 'r1' });
  assert.equal(reindexed.coverage.indexRevision, first.coverage[0].indexRevision);
  const nextPage = await svc.search({ ...scope, rootIds: ['r1'], queryId: 'q3', query: 'paused marker', kind: 'content', limit: 1, cursor: first.cursor });
  assert.equal(nextPage.items[0].relativePath, 'b.txt');
});

// ============================================================================
// W-2: project-directory-facts APFS st.dev drift stability & locator preservation
// ============================================================================
test('W-2: projectDirectoryFacts merges darwin local roots across APFS dev drift and preserves parent edges while keeping linux/conflicts strict', () => {
  const preReboot = {
    type: 'RootBinding', spaceId: 'personal', id: 'root_old', hostId: 'local', status: 'online',
    canonicalPath: '/Users/mac/repo', filesystemIdentity: '16777230:17305971:1788201556205137925'
  };
  const postReboot = {
    type: 'RootBinding', spaceId: 'personal', id: 'root_new', hostId: 'local', status: 'online',
    canonicalPath: '/Users/mac/repo', filesystemIdentity: '16777232:17305971:1788201556205137925'
  };
  const child = {
    type: 'RootBinding', spaceId: 'personal', id: 'root_sub', hostId: 'local', status: 'online',
    canonicalPath: '/Users/mac/repo/sub', filesystemIdentity: '16777232:17305999:1788201556205137999'
  };
  const aliases = [
    { rootId: 'root_old', sourceId: 'codex', projectId: 'c1', name: 'Repo', runtime: 'codex' },
    { rootId: 'root_new', sourceId: 'claude', projectId: 'cl1', name: 'Repo', runtime: 'claude' }
  ];

  const darwinFacts = projectDirectoryFacts({ spaceId: 'personal', roots: [preReboot, postReboot, child], aliases, platform: 'darwin' });
  assert.equal(darwinFacts.directories.length, 2);
  const parentDir = darwinFacts.directories.find(d => d.rootIds.includes('root_old'));
  const childDir = darwinFacts.directories.find(d => d.rootIds.includes('root_sub'));
  assert.deepEqual(parentDir.rootIds, ['root_new', 'root_old']);
  assert.equal(parentDir.aliases.length, 2);
  assert.deepEqual(darwinFacts.parents, [{ parentDirectoryId: parentDir.id, childDirectoryId: childDir.id }]);
  assert.doesNotMatch(JSON.stringify(darwinFacts), /(?:17305971|\/Users\/mac)/);

  // Single root opaqueId stays identical before vs after dev refresh on darwin
  const singlePre = projectDirectoryFacts({ spaceId: 'personal', roots: [preReboot], platform: 'darwin' });
  const singlePost = projectDirectoryFacts({ spaceId: 'personal', roots: [postReboot], platform: 'darwin' });
  assert.equal(singlePre.directories[0].id, singlePost.directories[0].id);

  // Security invariant: genuinely replaced directory (different ino) at same path still splits & poisons locators
  const replaced = { ...postReboot, id: 'root_replaced', filesystemIdentity: '16777232:99999999:1788201556205137925' };
  const conflictFacts = projectDirectoryFacts({ spaceId: 'personal', roots: [preReboot, replaced, child], platform: 'darwin' });
  assert.equal(conflictFacts.directories.length, 3);
  assert.equal(conflictFacts.parents.length, 0);

  // Non-darwin keeps strict dev separation
  const linuxFacts = projectDirectoryFacts({ spaceId: 'personal', roots: [preReboot, postReboot, child], platform: 'linux' });
  assert.equal(linuxFacts.directories.length, 3);
  assert.equal(linuxFacts.parents.length, 0);
});

// ============================================================================
// W-3: relocateRoot refreshes drifted filesystemIdentity + bindRoot/relocateRoot guard fs errors
// ============================================================================
test('W-3: relocateRoot refreshes drifted macOS filesystemIdentity and guards missing paths in bindRoot/relocateRoot', async t => {
  const { dir, cleanup } = makeTempDir(t, 'swarm-w3-');
  const dir1 = path.join(dir, 'orig');
  const dir2 = path.join(dir, 'moved');
  const unrelated = path.join(dir, 'other');
  fs.mkdirSync(dir1);
  fs.mkdirSync(unrelated);
  const bots = [{ id: 'b1', name: 'B1', files: [], skills: [], messages: [] }];
  const ws = new UnifiedWorkspaceService({
    dir: path.join(dir, 'ws'),
    getSnapshot: () => ({ bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: () => bots[0],
    getLegacyMessages: () => [],
    describeExecution: () => ({}),
    execute: async () => ({ text: 'ok' }),
    fileOptions: { watch: false }
  });
  cleanup(() => ws.close());
  await ws.files.ready();

  // Missing path in bindRoot throws structured ROOT_OFFLINE (not raw ENOENT)
  assert.throws(
    () => ws.bindRoot({ ...scope, operationId: 'bind-missing' }, path.join(dir, 'nonexistent')),
    { code: 'ROOT_OFFLINE' }
  );

  const bound = ws.bindRoot({ ...scope, operationId: 'bind-1' }, dir1).entity;
  const liveId = bound.filesystemIdentity;

  // Missing path in relocateRoot throws structured ROOT_OFFLINE (not raw ENOENT)
  await assert.rejects(
    () => ws.relocateRoot({ ...scope, rootId: bound.id, operationId: 'reloc-missing' }, path.join(dir, 'nonexistent')),
    { code: 'ROOT_OFFLINE' }
  );

  // Unrelated directory still rejected with UW_ROOT_IDENTITY_MISMATCH
  await assert.rejects(
    () => ws.relocateRoot({ ...scope, rootId: bound.id, operationId: 'reloc-wrong' }, unrelated),
    { code: 'UW_ROOT_IDENTITY_MISMATCH' }
  );

  if (process.platform === 'darwin') {
    // Simulate drifted dev on persisted RootBinding
    const driftedId = driftIdentityDev(liveId);
    const raw = ws.read('personal', 'RootBinding', bound.id);
    ws.put('personal', 'simulate-drift', { ...fields(raw), filesystemIdentity: driftedId }, raw);

    fs.renameSync(dir1, dir2);
    const relocated = await ws.relocateRoot({ ...scope, rootId: bound.id, operationId: 'reloc-healed' }, dir2);
    assert.equal(relocated.entity.canonicalPath, dir2);
    assert.equal(relocated.entity.filesystemIdentity, liveId);
    const persisted = ws.read('personal', 'RootBinding', bound.id);
    assert.equal(persisted.filesystemIdentity, liveId);
    const events = ws.repository.listActivities({ spaceId: 'personal', ref: { type: 'RootBinding', id: bound.id } });
    const relocEvent = events.find(e => e.action === 'root_relocated');
    assert.equal(relocEvent.evidence.filesystemIdentity, liveId);
    assert.equal(relocEvent.evidence.previousFilesystemIdentity, driftedId);
  }
});

// ============================================================================
// W-4: workspace-bot-instance accepts appserver/agui transports and org reconcile succeeds
// ============================================================================
test('W-4: workspace-bot-instance accepts appserver and agui transports while rejecting arbitrary transports', async t => {
  const codexBot = {
    id: 'codex_bot', name: 'Codex Bot', model: '', providerId: '',
    agent: { id: 'codex', name: 'Codex', transport: 'appserver', acpSupported: false, codexHomeId: 'home_1' }
  };
  assert.deepEqual(snapshotExecution(codexBot), { kind: 'native', agentId: 'codex', transport: 'appserver', nodeHostId: '' });
  assert.deepEqual(
    normalizeExecution({ kind: 'native', agentId: 'ext', transport: 'agui', nodeHostId: '' }),
    { kind: 'native', agentId: 'ext', transport: 'agui', nodeHostId: '' }
  );
  // Security invariants preserved
  assert.throws(() => normalizeExecution({ kind: 'native', agentId: 'codex', transport: 'shell', nodeHostId: '' }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => normalizeExecution({ kind: 'api', agentId: '', transport: 'appserver', nodeHostId: '' }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => normalizeExecution({ kind: 'node', agentId: '', transport: 'appserver', nodeHostId: 'host-1' }), { code: 'WORKSPACE_INSTANCE_INVALID' });

  // End-to-end with real openOrgWorkspaceService: createSpace + reopen with Codex appserver bot!
  const { dir, cleanup } = makeTempDir(t, 'swarm-w4-org-');
  const bots = [
    { id: 'brain', name: 'Brain', model: 'm', providerId: 'p', messages: [], files: [], skills: [] },
    { ...codexBot, messages: [], files: [], skills: [] }
  ];
  let org = await openOrgWorkspaceService({ home: dir, getBots: () => bots, getPrimaryBotId: () => 'brain', runText: async () => ({ text: 'ok' }) });
  const state = org.createSpace({ name: 'Codex Team', leaderBotId: 'brain', memberBotIds: ['brain', 'codex_bot'] });
  const space = state.spaces.at(-1);
  assert.equal(org.instance({ spaceId: space.id, botId: 'codex_bot' }).execution.transport, 'appserver');
  await org.close();

  // Reopen must succeed without WORKSPACE_INSTANCE_INVALID
  org = await openOrgWorkspaceService({ home: dir, getBots: () => bots, getPrimaryBotId: () => 'brain', runText: async () => ({ text: 'ok' }) });
  cleanup(() => org.close());
  assert.equal(org.instance({ spaceId: space.id, botId: 'codex_bot' }).execution.transport, 'appserver');
});

// ============================================================================
// W-5: temporary guest revisit / promotion & team-task daily thread projection
// ============================================================================
test('W-5: temporary guest revisit, permanent promotion, and team-task projection work without conflict and revoke departed visits', async t => {
  const { dir, cleanup } = makeTempDir(t, 'swarm-w5-');
  const bots = [
    { id: 'brain', name: 'Brain', model: 'm', providerId: 'p', messages: [], files: [], skills: [] },
    { id: 'writer', name: 'Writer', model: 'm', providerId: 'p', messages: [], files: [], skills: [] },
    { id: 'guest', name: 'Guest', model: 'm', providerId: 'p', messages: [], files: [], skills: [] }
  ];
  const org = await openOrgWorkspaceService({ home: path.join(dir, 'org'), getBots: () => bots, getPrimaryBotId: () => 'brain', runText: async () => ({ text: 'ok' }) });
  cleanup(() => org.close());
  const space = org.createSpace({ name: 'Team', leaderBotId: 'writer', memberBotIds: ['writer'] }).spaces.at(-1);
  let legacyTasks = [];
  const ws = new UnifiedWorkspaceService({
    dir: path.join(dir, 'ws'),
    startupSpaceIds: [space.id],
    getSnapshot: () => ({ ...org.state(), bots, legacyTasks }),
    getBot: ({ spaceId, botId }) => org.unifiedContext({ spaceId, botId }),
    getLegacyMessages: () => [],
    describeExecution: () => ({}),
    execute: async () => ({ text: 'ok' }),
    fileOptions: { watch: false }
  });
  cleanup(() => ws.close());
  await ws.files.ready();

  // Visit #1 with a team-task assigned to the temporary guest
  org.joinTemporary({ spaceId: space.id, botId: 'guest', sessionId: 'visit-1' });
  const firstInstanceId = org.state().instances.find(i => i.spaceId === space.id && i.botId === 'guest').instanceId;
  legacyTasks = [{ id: 'tt-1', spaceId: space.id, botId: 'guest', sourceType: 'team-task', storeId: 'team-mode', title: 'Guest Task', status: 'open' }];
  const s1 = ws.state({ spaceId: space.id, scopeRevision: 1 });
  assert.ok(s1.threads.some(th => th.messageSourceRef.nativeId === 'visit:' + firstInstanceId));

  // Leave Visit #1 -> departed visit conversation is immediately unauthorized
  legacyTasks = [];
  org.leaveTemporary('visit-1');
  assert.equal(ws.authorize({ spaceId: space.id, sourceRef: { sourceType: 'org-conversation', storeId: space.id, nativeId: 'visit:' + firstInstanceId } }), false);

  // Visit #2 succeeds without OPERATION_CONFLICT or SOURCE_CONFLICT
  org.joinTemporary({ spaceId: space.id, botId: 'guest', sessionId: 'visit-2' });
  const secondInstanceId = org.state().instances.find(i => i.spaceId === space.id && i.botId === 'guest').instanceId;
  assert.notEqual(secondInstanceId, firstInstanceId);
  const s2 = ws.state({ spaceId: space.id, scopeRevision: 2 });
  assert.ok(s2.threads.some(th => th.messageSourceRef.nativeId === 'visit:' + secondInstanceId));
  assert.equal(s2.threads.some(th => th.messageSourceRef.nativeId === 'visit:' + firstInstanceId), false);

  // Leave Visit #2 and promote guest to permanent member -> succeeds cleanly!
  org.leaveTemporary('visit-2');
  org.addMember({ spaceId: space.id, botId: 'guest', expectedOrganizationRevision: org.state().organizationRevision });
  const s3 = ws.state({ spaceId: space.id, scopeRevision: 3 });
  assert.ok(s3.threads.some(th => th.messageSourceRef.nativeId === 'private:' + space.id + ':guest'));
});

// ============================================================================
// W-6: revoked team space does not freeze ProjectWatchService.tick() or project-watch-desktop loops
// ============================================================================
test('W-6: ProjectWatchService.tick() skips revoked spaces without freezing other spaces while keeping IO errors fail-closed', async t => {
  const { dir, cleanup } = makeTempDir(t, 'swarm-w6-svc-');
  const allowedSpaces = new Set(['space_a', 'space_b']);
  const repo = openUnifiedWorkspaceStore({ file: path.join(dir, 'state.db'), authorize: ({ spaceId }) => allowedSpaces.has(spaceId) });
  cleanup(() => repo.close());
  const put = (spaceId, entity, op) => repo.putEntity({ spaceId, operationId: op, actorRef: { sourceType: 'human', hostId: 'local', nativeId: 'owner' }, entity });
  put('space_a', { type: 'Project', id: 'pa', name: 'PA' }, 'p1');
  put('space_b', { type: 'Project', id: 'pb', name: 'PB' }, 'p2');
  const observed = [];
  const host = {
    authorize: async () => true,
    observe: async w => { observed.push(w.spaceId); return { revisionKey: 'r1', tasks: [], occupancy: 'idle', completed: false }; },
    assess: async () => ({ action: 'wait' }),
    dispatch: async () => ({ status: 'rejected' }),
    cancel: async () => ({ status: 'canceled' }),
    notify: async () => ({ status: 'submitted' })
  };
  let at = Date.UTC(2026, 10, 1, 12);
  const svc = new ProjectWatchService({ repository: repo, host, now: () => at, spaceIds: () => [...allowedSpaces] });
  cleanup(() => svc.close());
  await svc.create({ spaceId: 'space_a', projectId: 'pa', supervisorBotId: 'sup', ownerHostId: 'local', objective: 'A', mode: 'observe', intervalMs: 1000 });
  await svc.create({ spaceId: 'space_b', projectId: 'pb', supervisorBotId: 'sup', ownerHostId: 'local', objective: 'B', mode: 'observe', intervalMs: 1000 });

  // Revoke space_a: tick() must skip space_a, prune it from this.spaces, and STILL observe space_b!
  allowedSpaces.delete('space_a');
  await svc.tick();
  assert.deepEqual(observed, ['space_b']);
  assert.equal(svc.spaces.has('space_a'), false);

  // Security / fail-closed invariant: non-scope storage errors MUST still propagate
  const ioRepo = {
    listEntities: () => { throw Object.assign(new Error('disk I/O failure'), { code: 'EIO' }); },
    getEntity: repo.getEntity,
    apply: repo.apply
  };
  const broken = new ProjectWatchService({ repository: ioRepo, host, now: () => at, spaceIds: () => ['space_b'] });
  cleanup(() => broken.close());
  await assert.rejects(() => broken.tick(), { code: 'EIO' });
});

test('W-6: project-watch-desktop authorityChanged, notificationTarget, and restore skip revoked spaces cleanly', async t => {
  const { dir, cleanup } = makeTempDir(t, 'swarm-w6-desktop-');
  const allowedSpaces = new Set(['space_revoked', 'space_live']);
  const repo = openUnifiedWorkspaceStore({ file: path.join(dir, 'state.db'), authorize: ({ spaceId }) => allowedSpaces.has(spaceId) });
  cleanup(() => repo.close());
  const put = (spaceId, entity, op) => repo.putEntity({ spaceId, operationId: op, actorRef: { sourceType: 'human', hostId: 'local', nativeId: 'owner' }, entity });
  put('space_live', { type: 'Project', id: 'p_live', name: 'Live Project' }, 'p-live');
  put('space_live', {
    type: 'ProjectWatch', id: 'watch_live', projectId: 'p_live', supervisorBotId: 'sup', ownerHostId: 'local',
    objective: 'Watch', criteria: [], mode: 'observe', steps: [], expiresAt: Date.now() + 86400000, intervalMs: 60000,
    stalledAfterMs: 120000, drainGraceMs: 60000, limits: { assessments24h: 8, assessmentsTotal: 32, dispatches24h: 2, dispatchesTotal: 4 },
    status: 'active', phase: 'observing', generation: 1, nextCheckAt: Date.now() + 60000,
    budget: { assessments: [], dispatches: [], modelRequests: 0, toolCalls: 0, rootLimits: { modelRequests: 8, toolCalls: 0 }, reservations: {} },
    actions: {}
  }, 'w-live');

  let collabEnabled = false;
  const fakeWorkspace = {
    repository: repo,
    selection: spaceId => { if (!allowedSpaces.has(spaceId)) throw Object.assign(new Error('revoked'), { code: 'UW_SCOPE_REVOKED' }); },
    read: (spaceId, type, id) => repo.getEntity({ spaceId, ref: { type, id } })
  };
  const desktop = createProjectWatchDesktop({
    getWorkspace: async () => fakeWorkspace,
    getOrg: async () => ({ state: () => ({ spaces: [{ id: 'space_revoked' }, { id: 'space_live' }] }) }),
    getProjectCollaboration: async () => ({ enable: async v => { collabEnabled = v; } }),
    getTeamAsync: async () => ({}),
    getState: () => ({ bots: [] }),
    getApi: () => ({}),
    assertOpen() {},
    timerMs: 600000
  });
  cleanup(() => desktop.drain());

  // Revoke space_revoked while org.state() still lists it
  allowedSpaces.delete('space_revoked');
  await desktop.restore();
  assert.equal(collabEnabled, true);
  assert.deepEqual(desktop.notificationTarget('project-watch:watch_live'), {
    spaceId: 'space_live', projectId: 'p_live', watchId: 'watch_live'
  });
  assert.doesNotThrow(() => desktop.authorityChanged());
});

// ============================================================================
// W-7: revoked project roots no longer poison new Thread/Task/warmThread, and UnifiedProjectNavigation handles offline Bot dirs
// ============================================================================
test('W-7: revoked project root does not block createThread/botStartThread/startTask/warmThread after rebind while preserving explicit revocation checks', async t => {
  const { dir, cleanup } = makeTempDir(t, 'swarm-w7-ws-');
  const r1Dir = path.join(dir, 'r1');
  const r2Dir = path.join(dir, 'r2');
  const otherDir = path.join(dir, 'other');
  fs.mkdirSync(r1Dir);
  fs.mkdirSync(r2Dir);
  fs.mkdirSync(otherDir);
  const bots = [{ id: 'b1', name: 'B1', files: [], skills: [], messages: [] }];
  const warmed = [];
  const ws = new UnifiedWorkspaceService({
    dir: path.join(dir, 'ws'),
    getSnapshot: () => ({ bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: () => bots[0],
    getLegacyMessages: () => [],
    bindThreadExecution: ({ executionChoice }) => ({ choiceId: executionChoice, label: 'Codex', adapterId: 'codex', transport: 'appserver' }),
    resolveThreadExecution: () => ({ id: null, name: 'Codex' }),
    describeExecution: ({ bot }) => bot.id === 'b1'
      ? { adapterId: 'dsh', transport: 'api', hostId: 'local', configIdentity: 'cfg-dsh' }
      : { adapterId: 'codex', transport: 'appserver', hostId: 'local', configIdentity: 'cfg-codex' },
    execute: async ({ onDispatch }) => { onDispatch(); return { text: 'done' }; },
    prewarm: async ({ cwd, rootId }) => { warmed.push({ cwd, rootId }); return { status: 'attached' }; },
    fileOptions: { watch: false }
  });
  cleanup(() => ws.close());
  await ws.files.ready();
  ws.state(scope);

  const proj = ws.command({ ...scope, action: 'createProject', operationId: 'p1', name: 'P1' }).entity;
  const otherProj = ws.command({ ...scope, action: 'createProject', operationId: 'p2', name: 'P2' }).entity;
  const r1 = ws.bindRoot({ ...scope, projectId: proj.id, operationId: 'br1' }, r1Dir).entity;
  const otherRoot = ws.bindRoot({ ...scope, projectId: otherProj.id, operationId: 'br-other' }, otherDir).entity;

  // Bind an existing thread to R1 BEFORE revoking R1
  const boundToR1 = ws.command({ ...scope, action: 'createThread', operationId: 't-r1', primaryProjectId: proj.id, rootId: r1.id, title: 'Bound R1' }).entity;

  // Revoke R1; with 0 active roots, new thread gets rootId: null instead of revoked R1!
  ws.command({ ...scope, action: 'revokeRoot', operationId: 'rev-r1', rootId: r1.id });
  const noRootThread = ws.command({ ...scope, action: 'createThread', operationId: 't-no-root', primaryProjectId: proj.id, title: 'No Root' }).entity;
  assert.equal(noRootThread.rootId, null);

  // Bind replacement root R2
  const r2 = ws.bindRoot({ ...scope, projectId: proj.id, operationId: 'br2' }, r2Dir).entity;

  // createThread and botStartThread cleanly pick R2 (no UW_SELECT_ROOT)
  const botRef = ws.botReference('personal', 'b1');
  const tNew = ws.command({ ...scope, action: 'createThread', operationId: 't-r2', primaryProjectId: proj.id, title: 'New' }).entity;
  assert.equal(tNew.rootId, r2.id);
  const tBot = ws.command({ ...scope, action: 'botStartThread', operationId: 'tb-r2', primaryProjectId: proj.id, botRef, title: 'Bot' }).entity;
  assert.equal(tBot.rootId, r2.id);

  // startTask on a task in proj cleanly uses active R2 (no UW_ROOT_REVOKED!)
  const task = ws.command({ ...scope, action: 'createTask', operationId: 'tk1', primaryProjectId: proj.id, ownerBotRef: botRef, goal: 'Run task' }).entity;
  const taskThread = ws.command({ ...scope, action: 'createThread', operationId: 't-task', botRef, taskId: task.id, title: 'Task' }).entity;
  const started = ws.command({ ...scope, action: 'startTask', operationId: 'start-1', threadId: taskThread.id, taskId: task.id });
  assert.equal(started.ok, true);
  assert.equal(started.entity.rootId, r2.id);

  // warmThread on noRootThread (thread.rootId === null) cleanly picks active R2
  const warmRes = await ws.warmThread({ ...scope, threadId: noRootThread.id, visible: true });
  assert.equal(warmRes.status, 'attached');
  assert.equal(warmed[0].rootId, r2.id);

  // Security invariants: explicit revoked rootId STILL throws UW_ROOT_REVOKED, foreign rootId throws UW_ROOT_PROJECT_MISMATCH, and thread bound to R1 stays blocked
  assert.throws(() => ws.command({ ...scope, action: 'createThread', operationId: 't-explicit-revoked', primaryProjectId: proj.id, rootId: r1.id, title: 'Bad' }), { code: 'UW_ROOT_REVOKED' });
  assert.throws(() => ws.command({ ...scope, action: 'botStartThread', operationId: 'tb-explicit-revoked', primaryProjectId: proj.id, botRef, rootId: r1.id, title: 'Bad' }), { code: 'UW_ROOT_REVOKED' });
  assert.throws(() => ws.command({ ...scope, action: 'createThread', operationId: 't-foreign', primaryProjectId: proj.id, rootId: otherRoot.id, title: 'Foreign' }), { code: 'UW_ROOT_PROJECT_MISMATCH' });
  assert.throws(() => ws.command({ ...scope, action: 'sendThread', operationId: 'send-r1', threadId: boundToR1.id, text: 'blocked' }), { code: 'UW_ROOT_REVOKED' });
});

test('W-7: UnifiedProjectNavigation skips offline Bot directories, guards missing chosenPath, and keeps moved-root relocate protection', async t => {
  const { dir, cleanup } = makeTempDir(t, 'swarm-w7-nav-');
  const validDir = path.join(dir, 'valid');
  const movedFrom = path.join(dir, 'moved-from');
  const movedTo = path.join(dir, 'moved-to');
  const offlineDir = path.join(dir, 'offline-disk');
  fs.mkdirSync(validDir);
  fs.mkdirSync(movedFrom);
  const bots = [{ id: 'b1', name: 'B1', files: [], skills: [], messages: [] }];
  const ws = new UnifiedWorkspaceService({
    dir: path.join(dir, 'ws'),
    getSnapshot: () => ({ bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: () => bots[0],
    getLegacyMessages: () => [],
    describeExecution: () => ({}),
    execute: async () => ({ text: 'ok' }),
    fileOptions: { watch: false }
  });
  cleanup(() => ws.close());
  await ws.files.ready();
  ws.state(scope);
  const botRef = ws.botReference('personal', 'b1');

  // Case 1: [offlineDir, validDir] -> skips offlineDir and binds validDir
  const p1 = ws.command({ ...scope, action: 'createProject', operationId: 'p1', name: 'P1' }).entity;
  ws.relate({ ...scope, operationId: 'own1', subjectRef: botRef, predicate: 'bot_owns_project', objectRef: { type: 'Project', id: p1.id } });
  const navMixed = new UnifiedProjectNavigation({ workspace: ws, getBotDirectory: () => [offlineDir, validDir] });
  const res1 = await navMixed.command({ ...scope, action: 'openProjectFiles', projectId: p1.id, operationId: 'nav-mixed' });
  assert.equal(res1.ok, true);
  assert.equal(res1.rootIds.length, 1);

  // Case 2: only offlineDir -> cleanly returns needsDirectory: true (not ENOENT crash!)
  const p2 = ws.command({ ...scope, action: 'createProject', operationId: 'p2', name: 'P2' }).entity;
  ws.relate({ ...scope, operationId: 'own2', subjectRef: botRef, predicate: 'bot_owns_project', objectRef: { type: 'Project', id: p2.id } });
  const navOffline = new UnifiedProjectNavigation({ workspace: ws, getBotDirectory: () => [offlineDir] });
  const res2 = await navOffline.command({ ...scope, action: 'openProjectFiles', projectId: p2.id, operationId: 'nav-offline' });
  assert.equal(res2.ok, true);
  assert.equal(res2.needsDirectory, true);
  assert.deepEqual(res2.rootIds, []);

  // Case 3: explicit missing chosenPath throws structured ROOT_OFFLINE (not raw ENOENT)
  await assert.rejects(
    () => navOffline.command({ ...scope, action: 'openProjectFiles', projectId: p2.id, operationId: 'nav-chosen-missing' }, offlineDir),
    { code: 'ROOT_OFFLINE' }
  );

  // Case 4 (caveat): moved existing root without active binding at canonicalPath still throws ROOT_OFFLINE (requires relocate, never silently duplicates!)
  ws.bindRoot({ ...scope, operationId: 'bind-moved' }, movedFrom);
  fs.renameSync(movedFrom, movedTo);
  await assert.rejects(
    () => navOffline.command({ ...scope, action: 'openProjectFiles', projectId: p2.id, operationId: 'nav-moved-only' }, movedTo),
    { code: 'ROOT_OFFLINE' }
  );
});
