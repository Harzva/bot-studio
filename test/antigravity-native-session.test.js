'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createAgentHistoryAdapter } = require('../src/agent-history-adapter');
const { defaultAgentHomes } = require('../src/agent-history-catalog');
const { CodexHistoryService } = require('../src/codex-history-service');
const {
  sourceIdentity,
  isAllowedAntigravityHome,
  locateAntigravityNativeSource,
  assertAntigravityNativeSource,
  resolveAntigravitySourceDb
} = require('../src/antigravity-native-session');

const desktopThreadId = '4a3b2c1d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const cliThreadId = '7f8e9d0c-1b2a-4c3d-9e8f-7a6b5c4d3e2f';
const scope = { spaceId: 'personal', scopeRevision: 4 };

function snapshotTree(dir) {
  const out = {};
  function walk(cur) {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const st = fs.lstatSync(full);
        out[path.relative(dir, full)] = {
          size: st.size,
          mtimeMs: st.mtimeMs,
          ino: st.ino,
          sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
        };
      }
    }
  }
  walk(dir);
  return out;
}

function populateAntigravityHome(home, sessionId, cwd, { cascadeId = sessionId, createConvDb = true, keepWalOpen = false } = {}) {
  const convDir = path.join(home, 'conversations');
  fs.mkdirSync(convDir, { recursive: true, mode: 0o700 });
  // Place canary credentials that must NEVER be read or leaked.
  fs.writeFileSync(path.join(home, 'oauth_creds.json'), JSON.stringify({ access_token: 'AGY_SECRET_CANARY_TOKEN' }), { mode: 0o600 });

  const summaryPath = path.join(home, 'conversation_summaries.db');
  const sumDb = new DatabaseSync(summaryPath);
  sumDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries(
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      source TEXT,
      project_id TEXT,
      agent_name TEXT,
      last_user_input_time TEXT
    );
    CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED,
      chunk_last_step UNINDEXED, last_modified_time UNINDEXED, step_count UNINDEXED,
      last_step_created_at UNINDEXED, archived UNINDEXED, title, workspace, project, user_body, agent_body
    );
  `);
  const uris = cwd ? JSON.stringify([pathToFileURL(cwd).href]) : '[]';
  sumDb.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(sessionId, 'AGY Real Session', 'Preview text', 2, '2026-12-01T06:00:00.000Z', uris, 'COMPLETED', 'IDE', 'proj', 'antigravity', '2026-12-01T05:59:00.000Z');
  sumDb.prepare('INSERT INTO conversations_fts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(sessionId, 0, 0, 1, '2026-12-01T06:00:00.000Z', 2, '2026-12-01T06:00:00.000Z', 0, 'AGY Real Session', cwd || '', 'proj', 'User ask', 'Agent reply');
  if (!keepWalOpen) sumDb.close();

  const dbPath = path.join(convDir, sessionId + '.db');
  let convDb = null;
  if (createConvDb) {
    convDb = new DatabaseSync(dbPath);
    convDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE trajectory_meta(trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);');
    convDb.prepare('INSERT INTO trajectory_meta VALUES(?,?,?,?)').run('traj-1', cascadeId, 4, 1);
    if (!keepWalOpen) {
      convDb.close();
      convDb = null;
    }
  }
  return {
    home,
    convDir,
    summaryPath,
    dbPath,
    sourceId: sourceIdentity(home),
    threadId: sourceIdentity(home) + ':thread:' + sessionId,
    closeOpen() {
      try { if (keepWalOpen) sumDb.close(); } catch (_) {}
      try { if (convDb) convDb.close(); } catch (_) {}
    }
  };
}

function setupFakeUserHome(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-session-')));
  const prevHome = process.env.HOME;
  const cwd = path.join(root, 'worktree');
  fs.mkdirSync(cwd, { mode: 0o700 });
  process.env.HOME = root;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const desktopHome = path.join(root, 'Library', 'Application Support', 'Antigravity Google', 'home', '.gemini', 'antigravity');
  const cliHome = path.join(root, '.gemini', 'antigravity-cli');
  const desktop = populateAntigravityHome(desktopHome, desktopThreadId, cwd, { keepWalOpen: true });
  const cli = populateAntigravityHome(cliHome, cliThreadId, cwd);
  t.after(() => { desktop.closeOpen(); cli.closeOpen(); });
  return { root, cwd, desktop, cli };
}

test('isAllowedAntigravityHome allows all three SSOT homes and rejects arbitrary or symlinked paths', t => {
  const { root, desktop, cli } = setupFakeUserHome(t);
  const geminiHome = path.join(root, '.gemini', 'antigravity');
  fs.mkdirSync(geminiHome, { recursive: true, mode: 0o700 });

  assert.equal(isAllowedAntigravityHome(desktop.home, { HOME: root }, root, 'darwin'), true);
  assert.equal(isAllowedAntigravityHome(geminiHome, { HOME: root }, root, 'darwin'), true);
  assert.equal(isAllowedAntigravityHome(cli.home, { HOME: root }, root, 'darwin'), true);

  const untrusted = path.join(root, 'copied-snapshot');
  fs.mkdirSync(untrusted, { recursive: true, mode: 0o700 });
  assert.equal(isAllowedAntigravityHome(untrusted, { HOME: root }, root, 'darwin'), false);

  const alias = path.join(root, 'symlink-to-desktop');
  fs.symlinkSync(desktop.home, alias, 'dir');
  assert.equal(isAllowedAntigravityHome(alias, { HOME: root }, root, 'darwin'), false);
});

test('host-only agyExecutionSource resolves Desktop and CLI metadata read-only with active WAL and zero source writes', async t => {
  const { cwd, desktop, cli } = setupFakeUserHome(t);
  const history = new CodexHistoryService({
    homes: [
      { runtime: 'agy', path: desktop.home, label: 'Antigravity Desktop' },
      { runtime: 'agy', path: cli.home, label: 'Antigravity' }
    ],
    authorize: query => {
      if (query.scopeRevision !== scope.scopeRevision) throw Object.assign(new Error('scope revoked'), { code: 'REVOKED' });
    }
  });
  t.after(() => history.close());

  const deskReq = { ...scope, sourceId: desktop.sourceId, threadId: desktop.threadId };
  await assert.rejects(history.read({ ...deskReq, action: 'inspectThread' }), { code: 'CODEX_HISTORY_INVALID_REQUEST' });
  await assert.rejects(history.agyExecutionSource({ ...deskReq, scopeRevision: 1 }), { code: 'REVOKED' });

  const deskBefore = snapshotTree(desktop.home);
  const deskSource = await history.agyExecutionSource(deskReq);
  assert.deepEqual(Object.keys(deskSource).sort(), [
    'adapterId', 'appDataLeaf', 'conversationsDirIdentity', 'cwd',
    'dbIdentity', 'homeIdentity', 'nativeThreadId', 'sourceId', 'sourceThreadId'
  ]);
  assert.equal(deskSource.adapterId, 'agy');
  assert.equal(deskSource.appDataLeaf, 'antigravity');
  assert.equal(deskSource.nativeThreadId, desktopThreadId);
  assert.equal(deskSource.cwd, cwd);
  assert.equal(JSON.stringify(deskSource).includes('AGY_SECRET_CANARY_TOKEN'), false);
  assert.equal(assertAntigravityNativeSource(deskSource, { cwd }), deskSource);
  assert.deepEqual(snapshotTree(desktop.home), deskBefore);

  const resolvedDesk = resolveAntigravitySourceDb(deskSource, { cwd });
  assert.equal(resolvedDesk.dbPath, desktop.dbPath);

  const cliBefore = snapshotTree(cli.home);
  const cliSource = await history.agyExecutionSource({ ...scope, sourceId: cli.sourceId, threadId: cli.threadId });
  assert.equal(cliSource.appDataLeaf, 'antigravity-cli');
  assert.equal(cliSource.nativeThreadId, cliThreadId);
  assert.equal(cliSource.cwd, cwd);
  assert.equal(resolveAntigravitySourceDb(cliSource, { cwd }).dbPath, cli.dbPath);
  assert.deepEqual(snapshotTree(cli.home), cliBefore);
});

test('adapter advertises resume only for allowed Antigravity homes while snapshots remain browse-only', t => {
  const { root, desktop, cli } = setupFakeUserHome(t);
  const snapshot = path.join(root, 'read-only-agy-snapshot');
  fs.cpSync(cli.home, snapshot, { recursive: true });
  const adapter = createAgentHistoryAdapter({
    homes: [
      { runtime: 'agy', path: desktop.home, label: 'Antigravity Desktop' },
      { runtime: 'agy', path: cli.home, label: 'Antigravity' },
      { runtime: 'agy', path: snapshot, label: 'Snapshot' }
    ]
  });
  const sources = adapter.discoverSources();
  const deskSrc = sources.find(s => s.id === desktop.sourceId);
  const cliSrc = sources.find(s => s.id === cli.sourceId);
  const snapSrc = sources.find(s => s.id !== desktop.sourceId && s.id !== cli.sourceId);
  assert.equal(deskSrc.capabilities.resume, true);
  assert.equal(cliSrc.capabilities.resume, true);
  assert.equal(snapSrc.capabilities.browse, true);
  assert.equal(snapSrc.capabilities.resume, false);
  assert.throws(
    () => adapter.inspectThread(snapSrc.id, snapSrc.id + ':thread:' + cliThreadId),
    { code: 'AGY_NATIVE_SOURCE_UNAVAILABLE' }
  );
  const defaults = defaultAgentHomes({}, root, 'darwin').filter(h => h.runtime === 'agy');
  assert.ok(defaults.some(h => h.path === desktop.home));
  assert.ok(defaults.some(h => h.path === cli.home));
});

test('rejects missing DB, mismatched cascade_id, symlinks, unsafe permissions, and replaced DB/cwd', t => {
  const { root, cwd, cli } = setupFakeUserHome(t);
  const input = { home: cli.home, sourceId: cli.sourceId, threadId: cli.threadId };

  // Valid first
  const valid = locateAntigravityNativeSource(input);
  assert.equal(valid.nativeThreadId, cliThreadId);

  // Wrong cwd on assert
  assert.throws(() => assertAntigravityNativeSource(valid, { cwd: root }), { code: 'AGY_NATIVE_SOURCE_MISMATCH' });

  // Non-UUID threadId
  assert.throws(
    () => locateAntigravityNativeSource({ ...input, threadId: cli.sourceId + ':thread:not-a-uuid' }),
    { code: 'AGY_NATIVE_SOURCE_MISMATCH' }
  );

  // Unsafe permissions (world/group writable)
  fs.chmodSync(cli.dbPath, 0o662);
  assert.throws(() => locateAntigravityNativeSource(input), { code: 'AGY_NATIVE_SOURCE_UNSAFE' });
  fs.chmodSync(cli.dbPath, 0o600);

  // Symlinked conversation DB
  const outside = path.join(root, 'outside.db');
  fs.copyFileSync(cli.dbPath, outside);
  fs.unlinkSync(cli.dbPath);
  fs.symlinkSync(outside, cli.dbPath);
  assert.throws(() => locateAntigravityNativeSource(input), { code: 'AGY_NATIVE_SOURCE_UNSAFE' });
  fs.unlinkSync(cli.dbPath);

  // Missing conversation DB
  assert.throws(() => locateAntigravityNativeSource(input), { code: 'AGY_NATIVE_SOURCE_UNAVAILABLE' });

  // Replaced DB file (new inode) fails assertAntigravityNativeSource even if contents match!
  fs.copyFileSync(outside, cli.dbPath);
  fs.chmodSync(cli.dbPath, 0o600);
  assert.throws(() => assertAntigravityNativeSource(valid, { cwd }), { code: 'AGY_NATIVE_SOURCE_MISMATCH' });

  // Tampered cascade_id fails locate
  const tamperedDb = new DatabaseSync(cli.dbPath);
  tamperedDb.exec("UPDATE trajectory_meta SET cascade_id = '00000000-0000-0000-0000-000000000000'");
  tamperedDb.close();
  assert.throws(() => locateAntigravityNativeSource(input), { code: 'AGY_NATIVE_SOURCE_MISMATCH' });
});
