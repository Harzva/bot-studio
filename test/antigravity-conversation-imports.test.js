'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { AntigravityConversationImports } = require('../src/antigravity-conversation-imports');
const { AgentRuntime } = require('../src/agent-runtime');

const id = 'ba991579-fb93-41e6-b7e5-c759bb65ac1f';
const binding = { executorId: 'agent:agy', transport: 'acp', generation: 3 };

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
