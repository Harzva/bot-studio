'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const { createAgentHistoryAdapter } = require('../src/agent-history-adapter');
const { defaultAgentHomes } = require('../src/agent-history-catalog');
const { redactSecrets } = require('../src/agent-memory-migration');

function mkDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Claude queue-operation >64KB header still projects canonical realpathSync cwd and rejects hyphen guessing', t => {
  const root = mkDir(t, 'm2-claude-');
  const realProj = path.join(root, 'repos', 'my-hyphen_proj');
  const aliasProj = path.join(root, 'repos', 'alias-link');
  fs.mkdirSync(realProj, { recursive: true });
  fs.symlinkSync(realProj, aliasProj);

  const claudeHome = path.join(root, '.claude');
  const projDir = path.join(claudeHome, 'projects', '-Users-test-my-hyphen-proj');
  const noCwdDir = path.join(claudeHome, 'projects', '-Users-fake-hyphen-guess');
  fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(noCwdDir, { recursive: true, mode: 0o700 });

  const sid1 = crypto.randomUUID();
  const bigQueue = Array.from({ length: 120 }, (_, i) => JSON.stringify({
    type: 'queue-operation',
    operation: 'enqueue',
    sessionId: sid1,
    timestamp: `2026-11-20T10:00:00.000Z`,
    content: `pad-${i}-` + 'q'.repeat(700)
  }));
  fs.writeFileSync(path.join(projDir, `${sid1}.jsonl`), [
    ...bigQueue,
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      cwd: aliasProj,
      sessionId: sid1,
      timestamp: '2026-11-20T10:05:00.000Z',
      message: { role: 'user', content: 'Inspect token sk-ant-secret1234567890abcdef' }
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      cwd: aliasProj,
      sessionId: sid1,
      timestamp: '2026-11-20T10:05:05.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'INTERNAL_THINKING_DO_NOT_EXPOSE' },
          { type: 'tool_use', id: 'tu-1', name: 'bash', input: { cmd: 'ls' } },
          { type: 'text', text: 'Answer with AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234' }
        ]
      }
    }),
    JSON.stringify({ type: 'custom-title', customTitle: 'Custom Title Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig1234567' })
  ].join('\n') + '\n', { mode: 0o600 });

  const sidNoCwd = crypto.randomUUID();
  fs.writeFileSync(path.join(noCwdDir, `${sidNoCwd}.jsonl`), [
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId: sidNoCwd, timestamp: '2026-11-20T10:00:00.000Z' }),
    JSON.stringify({ type: 'user', uuid: 'u0', sessionId: sidNoCwd, timestamp: '2026-11-20T10:00:01.000Z', message: { role: 'user', content: 'No cwd anywhere' } })
  ].join('\n') + '\n', { mode: 0o600 });

  const adapter = createAgentHistoryAdapter({ homes: [{ runtime: 'claude', path: claudeHome, label: 'Claude Code' }] });
  const projects = adapter.listProjects(adapter.discoverSources()[0].id);
  assert.equal(projects.projects.length, 1);
  assert.equal(projects.projects[0].roots[0], realProj);
  assert.equal(projects.projects[0].membershipSource, 'native-cwd');

  const srcId = projects.source.id;
  const threads = adapter.listThreads(srcId, { allProjects: true }).items;
  const t1 = threads.find(x => x.nativeId === sid1);
  const tNoCwd = threads.find(x => x.nativeId === sidNoCwd);
  assert.equal(t1.cwd, realProj);
  assert.equal(t1.membership, 'native-cwd');
  assert.ok(!t1.title.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.equal(tNoCwd.cwd, null);
  assert.equal(tNoCwd.projectId, null);
  assert.equal(tNoCwd.membership, 'unknown');

  const detail = adapter.readThread(srcId, t1.id);
  const serialized = JSON.stringify(detail);
  assert.equal(serialized.includes('INTERNAL_THINKING_DO_NOT_EXPOSE'), false);
  assert.equal(serialized.includes('sk-ant-secret1234567890abcdef'), false);
  assert.equal(serialized.includes('AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234'), false);
  assert.equal(detail.items.some(i => i.omitted === true), true);
  assert.equal(detail.coverage.status, 'partial');
});

test('Claude readThread throws AGENT_HISTORY_IDENTITY_MISMATCH on mid-file sessionId change', t => {
  const root = mkDir(t, 'm2-claude-id-');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const claudeHome = path.join(root, '.claude');
  const projDir = path.join(claudeHome, 'projects', 'p1');
  fs.mkdirSync(projDir, { recursive: true, mode: 0o700 });
  const sid = crypto.randomUUID();
  const file = path.join(projDir, `${sid}.jsonl`);
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'user', uuid: 'u1', cwd: proj, sessionId: sid, message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', cwd: proj, sessionId: sid, message: { role: 'assistant', content: 'p'.repeat(70 * 1024) } }),
    JSON.stringify({ type: 'user', uuid: 'u2', cwd: proj, sessionId: crypto.randomUUID(), message: { role: 'user', content: 'hijack' } })
  ].join('\n') + '\n', { mode: 0o600 });

  const adapter = createAgentHistoryAdapter({ homes: [{ runtime: 'claude', path: claudeHome }] });
  const srcId = adapter.discoverSources()[0].id;
  const tid = adapter.listThreads(srcId, { allProjects: true }).items[0].id;
  assert.throws(() => adapter.readThread(srcId, tid), { code: 'AGENT_HISTORY_IDENTITY_MISMATCH' });
});

test('Gemini CLI adapter reads .project_root, projects.json, $set deltas, parts arrays, skips oauth_creds.json, and redacts JSON-escaped secrets', t => {
  const root = mkDir(t, 'm2-gemini-');
  const proj = path.join(root, 'repo-g');
  fs.mkdirSync(proj, { recursive: true });
  const geminiHome = path.join(root, '.gemini');
  const slugDir = path.join(geminiHome, 'tmp', 'my-slug');
  fs.mkdirSync(path.join(slugDir, 'chats'), { recursive: true, mode: 0o700 });

  fs.writeFileSync(path.join(geminiHome, 'oauth_creds.json'), JSON.stringify({ access_token: 'CANARY_DO_NOT_READ' }), { mode: 0o600 });
  fs.writeFileSync(path.join(geminiHome, 'projects.json'), JSON.stringify({ projects: { [proj]: 'my-slug' } }), { mode: 0o600 });
  fs.writeFileSync(path.join(slugDir, '.project_root'), proj, { mode: 0o600 });

  const sid = 'gemini-sess-101';
  const escapedSecret = 'sk\\u002djsonEscapeBypassTest0123456789abcd';
  fs.writeFileSync(path.join(slugDir, 'chats', 'session-2026-11-20T10-00-00-101.jsonl'), [
    JSON.stringify({ kind: 'main', sessionId: sid, startTime: '2026-11-20T10:00:00.000Z' }),
    JSON.stringify({ id: 'u1', type: 'user', timestamp: '2026-11-20T10:00:01.000Z', content: [{ text: 'Check ya29.a0AfH6SMBxTestToken1234567890' }] }),
    JSON.stringify({ $set: { lastUpdated: '2026-11-20T10:00:02.000Z' } }),
    `{"id":"a1","type":"gemini","timestamp":"2026-11-20T10:00:03.000Z","content":"${escapedSecret}"}`,
    JSON.stringify({ id: 'i1', type: 'info', content: 'checkpoint' })
  ].join('\n') + '\n', { mode: 0o600 });

  const adapter = createAgentHistoryAdapter({ homes: [{ runtime: 'gemini', path: geminiHome }] });
  const src = adapter.discoverSources()[0];
  assert.equal(src.readOnly, true);
  assert.deepEqual(src.capabilities, { discover: true, browse: true, handoff: true, resume: false });

  const plist = adapter.listProjects(src.id);
  assert.equal(plist.projects.length, 1);
  assert.equal(plist.projects[0].roots[0], proj);

  const threads = adapter.listThreads(src.id, { projectId: plist.projects[0].id });
  assert.equal(threads.items.length, 1);
  const read = adapter.readThread(src.id, threads.items[0].id);
  assert.deepEqual(read.items.map(i => i.kind), ['user', 'assistant']);
  const ser = JSON.stringify(read);
  assert.equal(ser.includes('CANARY_DO_NOT_READ'), false);
  assert.equal(ser.includes('ya29.a0AfH6SMBxTestToken1234567890'), false);
  assert.equal(ser.includes('jsonEscapeBypassTest0123456789abcd'), false);
  assert.match(ser, /\[REDACTED\]/);
});

test('Antigravity dual sources read WAL-only rows and preview fallback with zero leftover snapshots', t => {
  const root = mkDir(t, 'm2-agy-');
  const proj = path.join(root, 'repo-agy');
  fs.mkdirSync(proj, { recursive: true });
  const snapRoot = path.join(root, 'snaps');
  fs.mkdirSync(snapRoot, { recursive: true, mode: 0o700 });

  const homeCli = path.join(root, '.gemini', 'antigravity-cli');
  const homeIde = path.join(root, '.gemini', 'antigravity');
  fs.mkdirSync(homeCli, { recursive: true, mode: 0o700 });
  fs.mkdirSync(homeIde, { recursive: true, mode: 0o700 });

  const dbCli = new DatabaseSync(path.join(homeCli, 'conversation_summaries.db'));
  dbCli.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT, agent_name TEXT, last_user_input_time TEXT);
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED, chunk_last_step UNINDEXED, last_modified_time UNINDEXED, step_count UNINDEXED, last_step_created_at UNINDEXED, archived UNINDEXED, title, workspace, project, user_body, agent_body);
  `);
  dbCli.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run('agy-1', 'AGY Title', 'Preview fallback', 2, '2026-11-20T10:00:00.000Z', JSON.stringify([pathToFileURL(proj).href]), 'COMPLETED', 'CLI', 'p', 'antigravity', '2026-11-20T10:00:00.000Z');
  dbCli.prepare('INSERT INTO conversations_fts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('agy-1', 0, 0, 1, '2026-11-20T10:00:00.000Z', 2, '2026-11-20T10:00:00.000Z', 0, 'AGY Title', proj, 'p', 'AGY user prompt', 'AGY agent reply');
  // Second conversation with preview only (no FTS chunk)
  dbCli.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run('agy-2', 'Preview Only', 'PREVIEW_ONLY_BODY https://user:supersecretpass@example.com/repo', 1, '2026-11-20T09:00:00.000Z', JSON.stringify([pathToFileURL(proj).href]), 'COMPLETED', 'CLI', 'p', 'antigravity', '2026-11-20T09:00:00.000Z');
  dbCli.close();

  const dbIde = new DatabaseSync(path.join(homeIde, 'conversation_summaries.db'));
  dbIde.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT, agent_name TEXT, last_user_input_time TEXT);
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED, chunk_last_step UNINDEXED, last_modified_time UNINDEXED, step_count UNINDEXED, last_step_created_at UNINDEXED, archived UNINDEXED, title, workspace, project, user_body, agent_body);
  `);
  dbIde.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run('agy-ide-1', 'IDE Conv', 'IDE Preview', 2, '2026-11-20T11:00:00.000Z', JSON.stringify([pathToFileURL(proj).href]), 'COMPLETED', 'IDE', 'p', 'antigravity', '2026-11-20T11:00:00.000Z');
  dbIde.prepare('INSERT INTO conversations_fts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('agy-ide-1', 0, 0, 1, '2026-11-20T11:00:00.000Z', 2, '2026-11-20T11:00:00.000Z', 0, 'IDE Conv', proj, 'p', 'IDE user', 'IDE agent');
  dbIde.close();

  const homes = defaultAgentHomes({}, root).filter(h => h.runtime === 'agy');
  assert.equal(homes.length, 2);
  const adapter = createAgentHistoryAdapter({ homes, snapshotRoot: snapRoot });
  const sources = adapter.discoverSources();
  assert.equal(sources.length, 2);
  assert.notEqual(sources[0].label, sources[1].label);

  const cliSrc = sources.find(s => s.label === 'Antigravity');
  const tList = adapter.listThreads(cliSrc.id, { allProjects: true }).items;
  assert.equal(tList.length, 2);

  const r1 = adapter.readThread(cliSrc.id, tList.find(x => x.nativeId === 'agy-1').id);
  assert.deepEqual(r1.items.map(i => i.text), ['AGY user prompt', 'AGY agent reply']);

  const r2 = adapter.readThread(cliSrc.id, tList.find(x => x.nativeId === 'agy-2').id);
  assert.equal(r2.coverage.status, 'partial');
  assert.ok(!r2.items[0].text.includes('supersecretpass'));
  assert.match(r2.items[0].text, /\[REDACTED\]/);
  assert.equal(fs.readdirSync(snapRoot).length, 0);
});

test('redactSecrets is idempotent across repeated invocations', () => {
  const sample = 'Bearer eyJhbGciOiJIUzI1NiJ9.payload_value_123456.sig_123456 api_key=my_secret_api_key_12345 password=mysecretpw hf_abcdefghijklmnopqrstuv';
  const once = redactSecrets(sample);
  const twice = redactSecrets(once.text);
  assert.ok(once.hits >= 4);
  assert.equal(twice.hits, 0);
  assert.equal(twice.text, once.text);
});
