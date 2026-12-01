'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const {
  AntigravityConversationImports,
  recordPromptNotSent,
  antigravityDesktopHome,
  antigravitySourceDescriptors,
  defaultAntigravityConversationsDir,
  assertSnapshotIsolated
} = require('../src/antigravity-conversation-imports');
const { AgentRuntime } = require('../src/agent-runtime');
const { classifyDispatchEvidence } = require('../src/bot-service-contract');

const id = 'ba991579-fb93-41e6-b7e5-c759bb65ac1f';
const binding = { executorId: 'agent:agy', transport: 'acp', generation: 3 };

function snapshotDirState(dir) {
  const result = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    const st = fs.lstatSync(file);
    result[name] = {
      size: st.size,
      mtimeMs: st.mtimeMs,
      ino: st.ino,
      sha256: st.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null
    };
  }
  return result;
}

test('snapshot copies the selected Antigravity database under its original session ID and fences binding changes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-import-test-'));
  const source = path.join(root, id + '.db');
  const db = new DatabaseSync(source);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE trajectory_meta(cascade_id TEXT);');
  db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(id);
  const imports = new AntigravityConversationImports(path.join(root, 'library'));
  const cwd = fs.mkdtempSync(path.join(root, 'project-'));
  const request = { botId: 'bot-a', binding, source, cwd, guard() {} };
  assert.equal(imports.options('bot-a', binding, 'lane'), null);
  assert.equal((await imports.import(request)).sessionId, id);
  const options = imports.options('bot-a', binding, 'lane');
  assert.equal(options.sessionKey, 'lane:agy:' + id);
  assert.equal(options.cwd, fs.realpathSync(cwd));
  assert.equal(options.antigravityResume.sessionId, id);
  const copy = path.join(options.antigravityResume.geminiDir, 'antigravity', 'conversations', id + '.db');
  const snapshot = new DatabaseSync(copy);
  snapshot.exec('DELETE FROM trajectory_meta');
  snapshot.close();
  assert.equal(db.prepare('SELECT cascade_id FROM trajectory_meta').get().cascade_id, id);
  assert.equal(imports.options('bot-b', binding, 'lane'), null);
  assert.equal(imports.options('bot-a', { ...binding, generation: 4 }, 'lane'), null);
  await assert.rejects(imports.import(request), { code: 'AGY_IMPORT_EXISTS' });
  const wrongId = '9a991579-fb93-41e6-b7e5-c759bb65ac1f';
  const wrongPath = path.join(root, wrongId + '.db');
  const wrongDb = new DatabaseSync(wrongPath);
  wrongDb.exec("CREATE TABLE trajectory_meta(cascade_id TEXT); INSERT INTO trajectory_meta VALUES ('" + id + "')");
  wrongDb.close();
  await assert.rejects(imports.import({ ...request, botId: 'bot-b', source: wrongPath }), { code: 'AGY_IMPORT_INVALID' });
  assert.equal(imports.options('bot-b', binding, 'lane'), null);
  fs.renameSync(cwd, cwd + '-old');
  fs.mkdirSync(cwd);
  assert.throws(() => options.assertAntigravityAvailable(), { code: 'AGY_IMPORT_UNAVAILABLE' });
  assert.throws(() => imports.options('bot-a', binding, 'lane'), { code: 'AGY_IMPORT_UNAVAILABLE' });
  imports.detach('bot-a', binding);
  assert.equal(imports.options('bot-a', binding, 'lane'), null);
  assert.equal(db.prepare('SELECT cascade_id FROM trajectory_meta').get().cascade_id, id);
});

test('imported ACP sessions load the exact history, ignore replay, and never create a fresh session on failure', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-import-runtime-'));
  const events = [];
  let loadSupported = true;
  let actualId = id;
  class Client {
    constructor(options) { this.options = options; this.onUpdate = options.onUpdate; }
    async start() { this.started = true; }
    async initialize() { return { agentCapabilities: { loadSession: loadSupported } }; }
    async loadSession(sessionId) { events.push(['load', sessionId]); this.onUpdate({ text: 'old message' }); return actualId; }
    async newSession() { events.push(['new']); return 'fresh'; }
    async prompt(sessionId) { events.push(['prompt', sessionId]); this.onUpdate({ text: 'new message' }); return { stopReason: 'end_turn' }; }
    async close() { this.closed = true; }
    cancel() {}
  }
  const runtime = new AgentRuntime({ dir: root, AcpClient: Client });
  t.after(async () => { await runtime.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const opts = { sessionKey: 'exact', spec: { id: 'agy', name: 'Antigravity', bin: process.execPath, acp: { args: ['acp'] } },
    transport: 'acp', cwd: root, prompt: 'continue', antigravityResume: { sessionId: id, geminiDir: root, appData: 'antigravity' } };
  const first = await runtime.run(opts);
  assert.equal(first.text, 'new message');
  assert.equal(first.sessionId, id);
  assert.equal(first.sessionMode, 'loaded');
  assert.deepEqual(events, [['load', id], ['prompt', id]]);
  loadSupported = false;
  await assert.rejects(runtime.run({ ...opts, sessionKey: 'unsupported' }), { code: 'AGY_RESUME_UNAVAILABLE' });
  loadSupported = true;
  actualId = 'wrong';
  await assert.rejects(runtime.run({ ...opts, sessionKey: 'wrong-id' }), { code: 'AGY_RESUME_UNAVAILABLE' });
  assert.deepEqual(events, [['load', id], ['prompt', id], ['load', id]]);
});

test('SSOT descriptors resolve darwin/win32/linux paths, deduplicate aliases, and pick desktop conversations first', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ssot-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const darwinSources = antigravitySourceDescriptors({}, root, 'darwin');
  assert.deepEqual(darwinSources.map(s => s.id), ['agy-desktop', 'agy-gemini', 'agy-cli']);
  assert.equal(darwinSources[0].path, path.join(root, 'Library', 'Application Support', 'Antigravity Google', 'home', '.gemini', 'antigravity'));
  assert.equal(darwinSources[0].appDataLeaf, 'antigravity');
  assert.equal(darwinSources[1].path, path.join(root, '.gemini', 'antigravity'));
  assert.equal(darwinSources[1].appDataLeaf, 'antigravity');
  assert.equal(darwinSources[2].path, path.join(root, '.gemini', 'antigravity-cli'));
  assert.equal(darwinSources[2].appDataLeaf, 'antigravity-cli');

  assert.equal(
    antigravityDesktopHome({ APPDATA: path.join(root, 'Roaming') }, root, 'win32'),
    path.join(root, 'Roaming', 'Antigravity Google', 'home', '.gemini', 'antigravity')
  );
  assert.equal(
    antigravityDesktopHome({ XDG_CONFIG_HOME: path.join(root, 'xdg') }, root, 'linux'),
    path.join(root, 'xdg', 'Antigravity Google', 'home', '.gemini', 'antigravity')
  );

  // Deduplicate when agy-gemini symlinks to agy-desktop (real desktop dir must win).
  const desktopDir = darwinSources[0].path;
  const geminiParent = path.join(root, '.gemini');
  fs.mkdirSync(path.join(desktopDir, 'conversations'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(geminiParent, { recursive: true, mode: 0o700 });
  fs.symlinkSync(desktopDir, path.join(geminiParent, 'antigravity'), 'dir');
  fs.mkdirSync(path.join(geminiParent, 'antigravity-cli', 'conversations'), { recursive: true, mode: 0o700 });

  const deduped = antigravitySourceDescriptors({}, root, 'darwin');
  assert.deepEqual(deduped.map(s => s.id), ['agy-desktop', 'agy-cli']);
  assert.equal(
    defaultAntigravityConversationsDir({}, root, 'darwin'),
    path.join(desktopDir, 'conversations')
  );
});

test('WAL-safe fixture 1: chmod 0555 source dir + 0444 checkpointed WAL DB succeeds with zero writes or -shm creation', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ro-wal-')));
  const srcHome = path.join(root, 'source-agy');
  const convDir = path.join(srcHome, 'conversations');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(convDir, { recursive: true, mode: 0o755 });
  fs.mkdirSync(cwd, { mode: 0o755 });
  const sourceDb = path.join(convDir, id + '.db');
  t.after(() => {
    try { fs.chmodSync(convDir, 0o755); } catch (_) {}
    try { fs.chmodSync(sourceDb, 0o644); } catch (_) {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  const db = new DatabaseSync(sourceDb);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps(body TEXT);');
  db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(id);
  db.prepare('INSERT INTO steps VALUES (?)').run('checkpointed-step');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();

  fs.chmodSync(sourceDb, 0o444);
  fs.chmodSync(convDir, 0o555);
  const before = snapshotDirState(convDir);
  assert.deepEqual(Object.keys(before), [id + '.db']);

  const imports = new AntigravityConversationImports(path.join(root, 'library'));
  const result = await imports.continuationOptions({ source: sourceDb, cwd, sessionId: id, originalKey: 'lane' });
  const after = snapshotDirState(convDir);
  assert.deepEqual(after, before);
  assert.equal(fs.existsSync(sourceDb + '-shm'), false);
  assert.equal(fs.existsSync(sourceDb + '-wal'), false);

  const snapDb = path.join(result.antigravityResume.geminiDir, 'antigravity', 'conversations', id + '.db');
  const verify = new DatabaseSync(snapDb, { readOnly: true });
  try {
    assert.equal(verify.prepare('SELECT cascade_id FROM trajectory_meta').get().cascade_id, id);
    assert.equal(verify.prepare('SELECT body FROM steps').get().body, 'checkpointed-step');
    assert.equal(verify.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  } finally {
    verify.close();
  }
});

test('WAL-safe fixture 2: active uncheckpointed .db + -wal + -shm preserves latest WAL rows with zero source mutation', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-active-wal-')));
  const convDir = path.join(root, 'source-agy', 'conversations');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(convDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cwd, { mode: 0o700 });
  const sourceDb = path.join(convDir, id + '.db');
  const writer = new DatabaseSync(sourceDb);
  t.after(() => {
    try { writer.close(); } catch (_) {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps(body TEXT);');
  writer.prepare('INSERT INTO trajectory_meta VALUES (?)').run(id);
  writer.prepare('INSERT INTO steps VALUES (?)').run('base-step');
  writer.exec('PRAGMA wal_checkpoint(PASSIVE);');
  writer.prepare('INSERT INTO steps VALUES (?)').run('uncheckpointed-wal-row');
  assert.equal(fs.existsSync(sourceDb + '-wal'), true);
  assert.equal(fs.existsSync(sourceDb + '-shm'), true);

  const before = snapshotDirState(convDir);
  const imports = new AntigravityConversationImports(path.join(root, 'library'));
  const result = await imports.continuationOptions({ source: sourceDb, cwd, sessionId: id, originalKey: 'lane' });
  const after = snapshotDirState(convDir);
  assert.deepEqual(after, before);

  const snapDb = path.join(result.antigravityResume.geminiDir, 'antigravity', 'conversations', id + '.db');
  const verify = new DatabaseSync(snapDb, { readOnly: true });
  try {
    assert.deepEqual(verify.prepare('SELECT body FROM steps ORDER BY rowid').all().map(r => r.body), ['base-step', 'uncheckpointed-wal-row']);
    assert.equal(verify.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  } finally {
    verify.close();
  }
});

test('inFlightContinuation lock deduplicates concurrent clicks and shares snapshots across Session and top-bar menu', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-concurrent-')));
  const convDir = path.join(root, 'source-agy', 'conversations');
  const cwd = path.join(root, 'project');
  const otherCwd = path.join(root, 'other-project');
  fs.mkdirSync(convDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cwd, { mode: 0o700 });
  fs.mkdirSync(otherCwd, { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sourceDb = path.join(convDir, id + '.db');
  const db = new DatabaseSync(sourceDb);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE trajectory_meta(cascade_id TEXT);');
  db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(id);
  db.close();

  const libDir = path.join(root, 'library');
  const imports = new AntigravityConversationImports(libDir);
  const parallel = await Promise.all([
    imports.continuationOptions({ source: sourceDb, cwd, sessionId: id, originalKey: 'lane-1' }),
    imports.continuationOptions({ source: sourceDb, cwd, sessionId: id, originalKey: 'lane-2' }),
    imports.continuationOptions({ source: sourceDb, cwd, sessionId: id, originalKey: 'lane-3' })
  ]);
  const dirs = new Set(parallel.map(item => item.antigravityResume.geminiDir));
  assert.equal(dirs.size, 1);
  assert.equal(fs.readdirSync(path.join(libDir, 'snapshots')).length, 1);

  // Top-bar menu import reuses the exact same snapshot directory without creating a second snapshot.
  const adopted = await imports.import({ botId: 'bot-a', binding, source: sourceDb, cwd, guard() {}, reuseSameSource: true });
  assert.equal(adopted.geminiDir, parallel[0].antigravityResume.geminiDir);
  assert.equal(adopted.reused, true);
  assert.equal(fs.readdirSync(path.join(libDir, 'snapshots')).length, 1);

  // Repeat top-bar import for the same bot + source reuses cleanly.
  const adoptedAgain = await imports.import({ botId: 'bot-a', binding, source: sourceDb, cwd, guard() {}, reuseSameSource: true });
  assert.equal(adoptedAgain.reused, true);
  assert.equal(fs.readdirSync(path.join(libDir, 'snapshots')).length, 1);

  // Conflicting cwd for same physical snapshot is rejected.
  await assert.rejects(
    imports.continuationOptions({ source: sourceDb, cwd: otherCwd, sessionId: id, originalKey: 'lane-4' }),
    { code: 'AGY_IMPORT_CONFLICT' }
  );
});

test('physical isolation check blocks pointing geminiDir or snapshot DB at real source dir/DB, and recordPromptNotSent emits trusted not-sent', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-isolation-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeSourceHome = path.join(root, '.gemini', 'antigravity');
  const fakeConv = path.join(fakeSourceHome, 'conversations');
  fs.mkdirSync(fakeConv, { recursive: true, mode: 0o700 });
  const srcDb = path.join(fakeConv, id + '.db');
  fs.writeFileSync(srcDb, 'source-bytes', { mode: 0o600 });

  // Pointing geminiDir to real source root parent (~/.gemini) is blocked.
  assert.throws(
    () => assertSnapshotIsolated({
      geminiDir: path.join(root, '.gemini'),
      storePath: srcDb,
      sourcePath: srcDb,
      sessionId: id,
      env: { HOME: root },
      home: root,
      platform: 'darwin'
    }),
    { code: 'AGY_IMPORT_UNAVAILABLE' }
  );

  // Hardlinking snapshot DB to real source DB is blocked (same dev/ino).
  const isoRoot = path.join(root, 'isolated');
  const isoConv = path.join(isoRoot, 'antigravity', 'conversations');
  fs.mkdirSync(isoConv, { recursive: true, mode: 0o700 });
  const hardlinked = path.join(isoConv, id + '.db');
  fs.linkSync(srcDb, hardlinked);
  assert.throws(
    () => assertSnapshotIsolated({
      geminiDir: isoRoot,
      storePath: hardlinked,
      sourcePath: srcDb,
      sessionId: id,
      env: { HOME: root },
      home: root,
      platform: 'darwin'
    }),
    { code: 'AGY_IMPORT_UNAVAILABLE' }
  );

  // recordPromptNotSent emits valid not-sent evidence for Unified Workspace onDispatch.
  let captured = null;
  const recorded = recordPromptNotSent(
    {
      runId: 'run-123',
      adapterId: 'agy',
      onDispatch: ev => { captured = ev; throw Object.assign(new Error('not sent'), { code: 'UW_TRUSTED_NOT_SENT' }); }
    },
    Object.assign(new Error('bad session'), { code: 'AGY_RESUME_UNAVAILABLE' })
  );
  assert.equal(recorded, true);
  assert.equal(classifyDispatchEvidence(captured).state, 'not-sent');
});
