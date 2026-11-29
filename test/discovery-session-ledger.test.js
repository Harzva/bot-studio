'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const { collectFullSessionLedger, _internals } = require('../src/discovery-session-ledger');

function makeTempDir(prefix = 'ledger-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj), 'utf8');
}

function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function createSqlite(filePath, sqlStatements) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  for (const sql of sqlStatements) {
    db.exec(sql);
  }
  db.close();
}

function assertProjectInvariants(row) {
  if (row.sessionTotal === null) {
    assert.equal(row.main, null);
    assert.equal(row.usage, null);
    assert.equal(row.sessionCoverage, 'unavailable');
    return;
  }
  const sumMain = row.sourceCounts.reduce((s, x) => s + x.main, 0);
  const sumTotal = row.sourceCounts.reduce((s, x) => s + x.total, 0);
  assert.equal(sumMain, row.main, 'sum(sourceCounts.main) === main');
  assert.equal(sumTotal, row.sessionTotal, 'sum(sourceCounts.total) === sessionTotal');
  assert.equal(row.main + row.delegated + row.automated + row.unknown, row.sessionTotal);
  assert.ok(row.confirmed <= row.main);
  if (row.archived !== null) assert.ok(row.archived <= row.main);
  if (row.recent !== null) assert.ok(row.recent <= row.main);
  assert.equal(row.usage.count, row.sessionTotal);
  assert.equal(row.usage.mainCount, row.main);
}

test('unavailable / missing sources keep unknown metrics as null (never 0)', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projDir = path.join(root, 'workspace', 'proj-empty');
  fs.mkdirSync(projDir, { recursive: true });

  const ledger = collectFullSessionLedger({
    projects: [{ id: 'proj_1', name: 'proj-empty', canonicalPath: projDir }],
    roots: [path.join(root, 'workspace')],
    agentHomes: [],
    t3Home: null
  });

  assert.equal(ledger.t3Rows, null);
  assert.equal(ledger.t3Status, 'unavailable');
  assert.equal(ledger.t3Stats.t3Count, null);
  assert.equal(ledger.t3Stats.t3Imported, null);
  assert.equal(ledger.auditUsage, null);
  assert.equal(ledger.usageStatus, 'not_available');

  const p = ledger.byProject.get('proj_1');
  assert.ok(p);
  assert.equal(p.main, null);
  assert.equal(p.sessionTotal, null);
  assert.equal(p.t3, null);
  assert.equal(p.sessionCoverage, 'unavailable');
  assertProjectInvariants(p);
});

test('Codex adapter: classification, WAL snapshot, remote exclusion, rollout fallback, and account attribution', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const wsRoot = path.join(root, 'workspace');
  const projA = path.join(wsRoot, 'alpha');
  const projB = path.join(wsRoot, 'beta');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  const codexDefault = path.join(root, 'homes', 'default-codex');
  const codexManaged = path.join(root, 'homes', 'managed-poom');
  const codexConflict = path.join(root, 'homes', 'managed-harzva');
  fs.mkdirSync(path.join(codexDefault, 'sessions', '2026', '11', '28'), { recursive: true });
  fs.mkdirSync(codexManaged, { recursive: true });
  fs.mkdirSync(codexConflict, { recursive: true });

  writeJson(path.join(codexManaged, '.harvis-account.json'), { label: 'poom' });
  writeJson(path.join(codexConflict, '.harvis-account.json'), { label: 'harzva' });

  const nowSec = Math.floor(Date.now() / 1000) - 60;
  const oldSec = nowSec - 45 * 86400;
  const idUser = '11111111-1111-4111-8111-111111111111';
  const idLegacy = '22222222-2222-4222-8222-222222222222';
  const idDelegated = '33333333-3333-4333-8333-333333333333';
  const idExec = '44444444-4444-4444-8444-444444444444';
  const idRemote1 = '55555555-5555-4555-8555-555555555555';
  const idRemote2 = '66666666-6666-4666-8666-666666666666';
  const idManaged = '77777777-7777-4777-8777-777777777777';
  const idManagedNoIdent = '88888888-8888-4888-8888-888888888888';

  const rolloutUser = path.join(codexDefault, 'sessions', '2026', '11', '28', `rollout-2026-11-28-${idUser}.jsonl`);
  writeJsonl(rolloutUser, [
    { type: 'session_meta', payload: { id: idUser } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'hi' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'next' } },
    {
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { total_tokens: 1500, input_tokens: 1200, output_tokens: 300, cached_input_tokens: 800 }
        }
      }
    }
  ]);

  writeJson(path.join(codexDefault, '.codex-global-state.json'), {
    'thread-project-membership-host-ids': {
      [idRemote1]: 'remote-host-1',
      [idUser]: 'local'
    },
    'thread-project-assignments': {
      [idRemote2]: { projectKind: 'remote' }
    }
  });

  // Create default Codex DB in WAL mode to prove WAL snapshot reads uncommitted frames
  const defaultDbPath = path.join(codexDefault, 'state_5.sqlite');
  const db1 = new DatabaseSync(defaultDbPath);
  db1.exec('PRAGMA journal_mode=WAL;');
  db1.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      cwd TEXT,
      source TEXT,
      thread_source TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      archived INTEGER,
      attached_thread_parent_id TEXT,
      tokens_used INTEGER,
      rollout_path TEXT,
      creator_account_id TEXT,
      creator_user_id TEXT,
      model_provider TEXT
    );
  `);
  const ins1 = db1.prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  ins1.run(idUser, projA, 'vscode', 'user', nowSec, nowSec, 0, null, 0, rolloutUser, 'acc_default', 'usr_default', 'openai');
  ins1.run(idLegacy, projA, 'cli', null, oldSec, oldSec, 1, null, 0, null, null, null, 'openai');
  ins1.run(idDelegated, projA, '{"subagent":"review"}', null, nowSec, nowSec, 0, null, 200, null, 'acc_default', 'usr_default', 'openai');
  ins1.run(idExec, projA, 'exec', null, nowSec, nowSec, 0, null, 400, null, 'acc_default', 'usr_default', 'openai');
  ins1.run(idRemote1, projA, 'vscode', 'user', nowSec, nowSec, 0, null, 9999, null, 'acc_default', 'usr_default', 'openai');
  ins1.run(idRemote2, projA, 'vscode', 'user', nowSec, nowSec, 0, null, 9999, null, 'acc_default', 'usr_default', 'openai');
  // Do NOT checkpoint WAL before closing or keep WAL open briefly
  db1.close();

  createSqlite(path.join(codexDefault, 'thread_history_1.sqlite'), [
    'CREATE TABLE thread_items (thread_id TEXT, item_id TEXT, item_type TEXT);',
    'CREATE TABLE thread_history_projection_state (thread_id TEXT, next_rollout_byte_offset INTEGER);',
    `INSERT INTO thread_items VALUES ('${idLegacy}', 'item-1', 'userMessage'), ('${idLegacy}', 'item-1', 'userMessage'), ('${idLegacy}', 'item-2', 'userMessage');`
  ]);

  createSqlite(path.join(codexManaged, 'state_5.sqlite'), [
    'CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, source TEXT, thread_source TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER, tokens_used INTEGER, creator_account_id TEXT, creator_user_id TEXT, model_provider TEXT);',
    `INSERT INTO threads VALUES ('${idManaged}', '${projB}', 'appServer', 'user', ${nowSec}, ${nowSec}, 0, 5000, 'acc_poom', 'usr_poom', 'openai');`,
    `INSERT INTO threads VALUES ('${idManagedNoIdent}', '${projB}', 'cli', 'automation', ${nowSec}, ${nowSec}, 0, 100, NULL, NULL, 'magpie');`
  ]);

  // Empty harzva home DB
  createSqlite(path.join(codexConflict, 'state_5.sqlite'), [
    'CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, source TEXT);'
  ]);

  const ledger = collectFullSessionLedger({
    projects: [
      { id: 'pA', name: 'alpha', canonicalPath: projA },
      { id: 'pB', name: 'beta', canonicalPath: projB }
    ],
    roots: [wsRoot],
    agentHomes: [
      { runtime: 'codex', path: codexDefault },
      { runtime: 'codex', path: codexManaged },
      { runtime: 'codex', path: codexConflict }
    ],
    snapshotRoot: root
  });

  assert.equal(ledger.codexStats.codexDiscoveryCount, 3);
  assert.equal(ledger.codexStats.codexIndexCount, 3);
  assert.equal(ledger.codexStats.indexedNonempty, 2);
  assert.equal(ledger.codexStats.remoteExcluded, 2);
  assert.equal(ledger.codexStats.codexDistinct, 6);

  const rowA = ledger.byProject.get('pA');
  assertProjectInvariants(rowA);
  assert.equal(rowA.main, 2);
  assert.equal(rowA.user, 1);
  assert.equal(rowA.legacy, 1);
  assert.equal(rowA.confirmed, 1);
  assert.equal(rowA.recent, 1);
  assert.equal(rowA.archived, 1);
  assert.equal(rowA.delegated, 1);
  assert.equal(rowA.automated, 1);
  assert.equal(rowA.sessionTotal, 4);
  assert.equal(rowA.t3, null);

  // Verify rollout telemetry recovered idUser (1500 tokens, 2 inputs), while idLegacy (tokens_used=0, no rollout) stayed null!
  const sUser = rowA.usage.sessions.find(s => s.id === idUser);
  const sLegacy = rowA.usage.sessions.find(s => s.id === idLegacy);
  assert.equal(sUser.totalTokens, 1500);
  assert.equal(sUser.cachedInputTokens, 800);
  assert.equal(sUser.userInputs, 2);
  assert.equal(sUser.codexAccount, '默认 Codex 账号（名称未核实）');
  assert.equal(sLegacy.totalTokens, null);
  assert.equal(sLegacy.userInputs, 2); // distinct item_id in thread_history_1.sqlite
  assert.equal(sLegacy.userPartial, true);
  assert.equal(sLegacy.codexAccount, '默认 Codex Home（历史账号未记录）');

  const rowB = ledger.byProject.get('pB');
  assertProjectInvariants(rowB);
  assert.equal(rowB.main, 1);
  assert.equal(rowB.automated, 1);
  assert.equal(rowB.sessionTotal, 2);
  const sPoom = rowB.usage.sessions.find(s => s.id === idManaged);
  const sNoId = rowB.usage.sessions.find(s => s.id === idManagedNoIdent);
  assert.equal(sPoom.codexAccount, 'poom');
  assert.equal(sNoId.codexAccount, 'poom Home（历史账号未记录）');
});

test('WorkBuddy, CodeBuddy, Kimi, Antigravity, Claude, Gemini, ZCode, OpenCode, Grok, Pi, Hermes adapters', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const wsRoot = path.join(root, 'workspace');
  const proj = path.join(wsRoot, 'omni-app');
  const subPkg = path.join(proj, 'packages', 'sub');
  fs.mkdirSync(subPkg, { recursive: true });

  const nowMs = Date.now() - 5000;

  // 1. WorkBuddy (DB + JSONL: main, playground, automated, deleted)
  const wbHome = path.join(root, 'homes', 'workbuddy');
  createSqlite(path.join(wbHome, 'workbuddy.db'), [
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER, is_playground INTEGER, is_background_automation INTEGER);',
    `INSERT INTO sessions VALUES ('wb-main', '${proj}', 'main', ${nowMs}, ${nowMs}, NULL, 0, 0);`,
    `INSERT INTO sessions VALUES ('wb-play', '${proj}', 'play', ${nowMs}, ${nowMs}, NULL, 1, 0);`,
    `INSERT INTO sessions VALUES ('wb-auto', '${proj}', 'auto', ${nowMs}, ${nowMs}, NULL, 0, 1);`,
    `INSERT INTO sessions VALUES ('wb-del', '${proj}', 'del', ${nowMs}, ${nowMs}, ${nowMs}, 0, 0);`
  ]);
  writeJsonl(path.join(wbHome, 'projects', 'p1', 'wb-main.jsonl'), [
    { type: 'message', sessionId: 'wb-main', role: 'user', id: 'u1', content: 'hello', providerData: { conversationRequestId: 'req-1' } },
    { type: 'message', sessionId: 'wb-main', role: 'user', id: 'u2', content: [{ type: 'tool_result', content: 'ok' }], providerData: { isMeta: true, conversationRequestId: 'req-1' } },
    { type: 'message', sessionId: 'wb-main', role: 'assistant', providerData: { conversationRequestId: 'req-1', stepSeq: 1 }, message: { usage: { total_tokens: 300, input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 50 } } },
    { type: 'message', sessionId: 'wb-main', role: 'assistant', providerData: { conversationRequestId: 'req-1', stepSeq: 1 }, message: { usage: { total_tokens: 300, input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 50 } } }
  ]);
  writeJsonl(path.join(wbHome, 'projects', 'p1', 'wb-del.jsonl'), [
    { type: 'message', sessionId: 'wb-del', role: 'user', id: 'u1', content: 'deleted' }
  ]);

  // 2. CodeBuddy
  const cbHome = path.join(root, 'homes', 'codebuddy');
  writeJsonl(path.join(cbHome, 'projects', 'p1', 'cb-1.jsonl'), [
    { type: 'message', sessionId: 'cb-1', cwd: proj, role: 'user', id: 'u1', content: 'codebuddy hi', providerData: { conversationRequestId: 'cbreq-1' } }
  ]);

  // 3. Kimi
  const kimiHome = path.join(root, 'homes', 'kimi');
  writeJson(path.join(kimiHome, 'sessions', 'ws1', 'kimi-1', 'state.json'), {
    id: 'kimi-1', cwd: subPkg, createdAt: nowMs, updatedAt: nowMs, archived: false
  });
  writeJsonl(path.join(kimiHome, 'sessions', 'ws1', 'kimi-1', 'agents', 'main', 'wire.jsonl'), [
    { type: 'turn.prompt', origin: { kind: 'user' }, promptId: 'kp1' },
    { type: 'turn.steer', origin: { kind: 'user' }, promptIds: ['kp1', 'kp2'] },
    { type: 'llm.request' },
    { type: 'usage.record', usageScope: 'turn', usage: { inputOther: 100, inputCacheCreation: 20, inputCacheRead: 30, output: 50 } }
  ]);

  // 4. Antigravity
  const agyHome = path.join(root, 'homes', 'agy');
  createSqlite(path.join(agyHome, 'conversation_summaries.db'), [
    'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, last_modified_time INTEGER, workspace_uris TEXT, last_user_input_time INTEGER);',
    'CREATE TABLE conversations_fts (conversation_id TEXT, chunk_index INTEGER, user_step_byte_offsets TEXT);',
    `INSERT INTO conversation_summaries VALUES ('agy-1', 'Agy chat', ${nowMs}, '${JSON.stringify([pathToFileURL(proj).href])}', ${nowMs});`,
    `INSERT INTO conversations_fts VALUES ('agy-1', 0, '[[0,10],[20,30]]');`
  ]);

  // 5. Claude
  const claudeHome = path.join(root, 'homes', 'claude');
  writeJsonl(path.join(claudeHome, 'projects', 'omni', 'cl-1.jsonl'), [
    { type: 'user', uuid: 'cu1', cwd: proj, timestamp: new Date(nowMs).toISOString(), message: { role: 'user', content: 'prompt 1' } },
    { type: 'user', uuid: 'cu1', cwd: proj, timestamp: new Date(nowMs).toISOString(), message: { role: 'user', content: 'prompt 1 dup' } },
    { type: 'user', uuid: 'cu-tool', cwd: proj, message: { role: 'user', content: [{ type: 'tool_result', content: 'tool out' }] } },
    { type: 'user', uuid: 'cu-meta', isMeta: true, cwd: proj, message: { role: 'user', content: 'meta' } },
    { type: 'user', uuid: 'cu-side', isSidechain: true, cwd: proj, message: { role: 'user', content: 'side' } },
    { type: 'assistant', uuid: 'ca-syn', isSynthetic: true, message: { id: 'm-syn', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } } },
    { type: 'assistant', uuid: 'ca-1', message: { id: 'm1', model: 'claude-sonnet', usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 60, cache_creation_input_tokens: 20 } } },
    { type: 'assistant', uuid: 'ca-1b', message: { id: 'm1', model: 'claude-sonnet', usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 60, cache_creation_input_tokens: 20 } } }
  ]);

  // 6. Gemini
  const gemHome = path.join(root, 'homes', 'gemini');
  writeJson(path.join(gemHome, 'projects.json'), { projects: { [proj]: 'omni-slug' } });
  fs.mkdirSync(path.join(gemHome, 'tmp', 'omni-slug', 'chats'), { recursive: true });
  fs.writeFileSync(path.join(gemHome, 'tmp', 'omni-slug', '.project_root'), proj, 'utf8');
  writeJson(path.join(gemHome, 'tmp', 'omni-slug', 'chats', 'session-1.json'), {
    sessionId: 'gem-1',
    lastUpdated: new Date(nowMs).toISOString(),
    messages: [
      { type: 'user', content: 'hi gemini' },
      { type: 'gemini', tokens: { input: 80, output: 20, cached: 10, total: 110 } }
    ]
  });

  // 7a. ZCode
  const zcHome = path.join(root, 'homes', 'zcode');
  createSqlite(path.join(zcHome, 'cli', 'db', 'db.sqlite'), [
    'CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);',
    'CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);',
    'CREATE TABLE session_input (session_id TEXT, promoted_message_id TEXT, kind TEXT);',
    'CREATE TABLE model_usage (session_id TEXT, provider_total_tokens INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER);',
    `INSERT INTO session VALUES ('zc-main', '${proj}', NULL, ${nowMs}, ${nowMs}, NULL);`,
    `INSERT INTO session VALUES ('zc-sub', '${proj}', 'zc-main', ${nowMs}, ${nowMs}, NULL);`,
    `INSERT INTO message VALUES ('zm1', 'zc-main', '{"role":"user"}'), ('zm2', 'zc-main', '{"role":"user"}');`,
    `INSERT INTO session_input VALUES ('zc-main', 'zm2', 'backgroundNotification');`,
    `INSERT INTO model_usage VALUES ('zc-main', 450, 350, 100, 50);`
  ]);

  // 7b. OpenCode
  const ocHome = path.join(root, 'homes', 'opencode');
  createSqlite(path.join(ocHome, 'opencode.db'), [
    'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER);',
    'CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT);',
    `INSERT INTO session_v2 VALUES ('oc-1', '${proj}', NULL, ${nowMs}, ${nowMs}, NULL, 120, 30, 0, 10, 0);`,
    `INSERT INTO session_message VALUES ('om1', 'oc-1', 'user');`
  ]);

  // 8. Grok (one with summary only, one with chat_history.jsonl)
  const grokHome = path.join(root, 'homes', 'grok');
  writeJson(path.join(grokHome, 'sessions', 'h1', 'gr-sum-only', 'summary.json'), {
    info: { id: 'gr-sum-only', cwd: proj },
    updated_at: nowMs,
    archived: false,
    generated_title: 'Summary only'
  });
  writeJson(path.join(grokHome, 'sessions', 'h1', 'gr-chat', 'summary.json'), {
    info: { id: 'gr-chat', cwd: proj },
    updated_at: nowMs,
    archived: false
  });
  writeJsonl(path.join(grokHome, 'sessions', 'h1', 'gr-chat', 'chat_history.jsonl'), [
    { type: 'user', content: '<user_info>context</user_info>' },
    { type: 'user', uuid: 'gu1', prompt_index: 0, content: '<user_query>real prompt</user_query>' }
  ]);

  // 9a. Pi (tree with abandoned branch)
  const piHome = path.join(root, 'homes', 'pi');
  writeJsonl(path.join(piHome, 'sessions', 's1', 'pi-1.jsonl'), [
    { type: 'session', id: 'pi-1', cwd: proj, timestamp: new Date(nowMs).toISOString() },
    { type: 'message', id: 'n1', parentId: null, message: { role: 'user', content: 'start' } },
    { type: 'message', id: 'n-abandoned', parentId: 'n1', message: { role: 'user', content: 'abandoned', usage: { totalTokens: 999 } } },
    { type: 'message', id: 'n2', parentId: 'n1', message: { role: 'assistant', usage: { totalTokens: 210, input: 150, output: 60, cacheRead: 40 } } }
  ]);

  // 9b. Hermes
  const hermesHome = path.join(root, 'homes', 'hermes');
  createSqlite(path.join(hermesHome, 'state.db'), [
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, started_at REAL, ended_at REAL, archived INTEGER, parent_session_id TEXT, api_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER);',
    'CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, active INTEGER);',
    `INSERT INTO sessions VALUES ('hm-1', '${proj}', ${nowMs / 1000}, ${nowMs / 1000}, 0, NULL, 1, 70, 30, 10);`,
    `INSERT INTO messages VALUES (1, 'hm-1', 'user', 1), (2, 'hm-1', 'user', 0);`
  ]);

  const ledger = collectFullSessionLedger({
    projects: [{ id: 'pOmni', name: 'omni-app', canonicalPath: proj }],
    roots: [wsRoot],
    agentHomes: [
      { runtime: 'workbuddy', path: wbHome },
      { runtime: 'codebuddy', path: cbHome },
      { runtime: 'kimi', path: kimiHome },
      { runtime: 'agy', path: agyHome },
      { runtime: 'claude', path: claudeHome },
      { runtime: 'gemini', path: gemHome },
      { runtime: 'zcode', path: zcHome },
      { runtime: 'opencode', path: ocHome },
      { runtime: 'grok', path: grokHome },
      { runtime: 'pi', path: piHome },
      { runtime: 'hermes', path: hermesHome }
    ],
    snapshotRoot: root
  });

  const row = ledger.byProject.get('pOmni');
  assertProjectInvariants(row);

  // Breakdown:
  // main: wb-main(1) + cb-1(1) + kimi-1(1) + agy-1(1) + cl-1(1) + gem-1(1) + zc-main(1) + oc-1(1) + gr-chat(1) + pi-1(1) + hm-1(1) = 11
  assert.equal(row.main, 11);
  assert.equal(row.claude, 1);
  assert.equal(row.pi, 1);
  assert.equal(row.delegated, 1); // zc-sub
  assert.equal(row.automated, 1); // wb-auto
  assert.equal(row.unknown, 2); // wb-play + gr-sum-only
  assert.equal(row.workBuddyPlayground, 1);
  assert.equal(row.sessionTotal, 15);
  assert.equal(row.t3, null);

  // Verify specific token/user extractions
  const sessions = new Map(row.usage.sessions.map(s => [`${s.runtime}:${s.id}`, s]));
  assert.equal(sessions.get('workbuddy:wb-main').userInputs, 1);
  assert.equal(sessions.get('workbuddy:wb-main').totalTokens, 300);
  assert.equal(sessions.get('kimi:kimi-1').userInputs, 2); // kp1 + kp2
  assert.equal(sessions.get('kimi:kimi-1').totalTokens, 200); // 100 + 20 + 30 + 50
  assert.equal(sessions.get('agy:agy-1').userInputs, 2);
  assert.equal(sessions.get('agy:agy-1').totalTokens, null);
  assert.equal(sessions.get('claude:cl-1').userInputs, 1); // cu1 deduped, excluded tool_result/meta/sidechain
  assert.equal(sessions.get('claude:cl-1').totalTokens, 230); // m1 latest: 100+50+60+20, synthetic skipped
  assert.equal(sessions.get('gemini:gem-1').userInputs, 1);
  assert.equal(sessions.get('gemini:gem-1').totalTokens, 110);
  assert.equal(sessions.get('zcode:zc-main').userInputs, 1); // excluded backgroundNotification
  assert.equal(sessions.get('zcode:zc-main').totalTokens, 450);
  assert.equal(sessions.get('opencode:oc-1').userInputs, 1);
  assert.equal(sessions.get('opencode:oc-1').totalTokens, 160);
  assert.equal(sessions.get('grok:gr-sum-only').userInputs, null);
  assert.equal(sessions.get('grok:gr-chat').userInputs, 1);
  assert.equal(sessions.get('pi:pi-1').userInputs, 1); // abandoned branch ignored
  assert.equal(sessions.get('pi:pi-1').totalTokens, 210);
  assert.equal(sessions.get('hermes:hm-1').userInputs, 1); // inactive row excluded
  assert.equal(sessions.get('hermes:hm-1').totalTokens, 100);

  // Verify Agent Health
  assert.equal(ledger.agentHealthByName.get('Codex'), undefined);
  const wbHealth = ledger.agentHealthByName.get('WorkBuddy');
  assert.ok(wbHealth);
  assert.equal(wbHealth.sessionCount, 3);
  assert.ok(wbHealth.health.homeBytes > 0);
  assert.ok(wbHealth.health.sessionStoreBytes > 0);
  assert.equal(wbHealth.health.homeStatus, 'measured');
});

test('Claude truncation sets tokenPartial: true and T3 reconciliation matches Codex imports without inflating main', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const wsRoot = path.join(root, 'workspace');
  const projA = path.join(wsRoot, 'proj-a');
  const projASub = path.join(projA, 'packages', 'worker');
  const outsideProj = path.join(root, 'outside-scope', 'secret-proj');
  fs.mkdirSync(projASub, { recursive: true });
  fs.mkdirSync(outsideProj, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000);
  const idMain = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const idExec = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  const codexHome = path.join(root, 'homes', 'codex');
  createSqlite(path.join(codexHome, 'state_5.sqlite'), [
    'CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, source TEXT, thread_source TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER, tokens_used INTEGER);',
    `INSERT INTO threads VALUES ('${idMain}', '${projA}', 'vscode', 'user', ${nowSec}, ${nowSec}, 0, 1000);`,
    `INSERT INTO threads VALUES ('${idExec}', '${projA}', 'exec', NULL, ${nowSec}, ${nowSec}, 0, 500);`
  ]);

  // Large Claude JSONL file forced to truncate via maxBytes = 1024 * 1024?
  // Wait: collectFullSessionLedger clamps min maxBytes to 1 MiB, so write > 1.1 MiB JSONL!
  const claudeHome = path.join(root, 'homes', 'claude');
  const clLines = [
    JSON.stringify({ type: 'user', uuid: 'u1', cwd: projA, message: { role: 'user', content: 'hello' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', message: { id: 'm1', model: 'claude', usage: { input_tokens: 50, output_tokens: 50 } } })
  ];
  const filler = JSON.stringify({ type: 'progress', data: 'x'.repeat(2048) });
  for (let i = 0; i < 600; i++) clLines.push(filler);
  fs.mkdirSync(path.join(claudeHome, 'projects', 'pa'), { recursive: true });
  fs.writeFileSync(path.join(claudeHome, 'projects', 'pa', 'cl-big.jsonl'), clLines.join('\n') + '\n', 'utf8');

  const t3Home = path.join(root, 'homes', 't3');
  createSqlite(path.join(t3Home, 'statev2.sqlite'), [
    'CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT);',
    'CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, default_provider TEXT);',
    'CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT);',
    `INSERT INTO projection_projects VALUES ('t3p1', 'proj-a', '${projA}', NULL, NULL);`,
    `INSERT INTO projection_projects VALUES ('t3p2', 'worker', '${projASub}', NULL, NULL);`,
    `INSERT INTO projection_projects VALUES ('t3p3', 'outside', '${outsideProj}', NULL, NULL);`,
    `INSERT INTO orchestration_v2_projection_threads VALUES ('import:${idMain}', 't3p1', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z', NULL, NULL, 'codex');`,
    `INSERT INTO orchestration_v2_projection_threads VALUES ('import:${idExec}', 't3p1', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z', NULL, NULL, 'codex');`,
    `INSERT INTO orchestration_v2_projection_threads VALUES ('t3-native-1', 't3p2', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z', NULL, NULL, 'codex');`,
    `INSERT INTO orchestration_v2_projection_messages VALUES ('tm1', 't3-native-1', 'user');`
  ]);

  const ledger = collectFullSessionLedger({
    projects: [{ id: 'pA', name: 'proj-a', canonicalPath: projA }],
    roots: [wsRoot],
    agentHomes: [
      { runtime: 'codex', path: codexHome },
      { runtime: 'claude', path: claudeHome }
    ],
    t3Home,
    maxBytes: 1024 * 1024, // 1 MiB ceiling triggers truncation on ~1.2 MiB Claude JSONL
    snapshotRoot: root
  });

  assert.equal(ledger.t3Status, 'verified');
  assert.equal(ledger.t3Stats.t3Count, 2);
  assert.equal(ledger.t3Stats.t3Imported, 2);
  assert.equal(ledger.t3Stats.t3Native, 1);
  assert.equal(ledger.t3Stats.t3MatchedId, 2);
  assert.equal(ledger.t3Stats.t3Main, 1);
  assert.equal(ledger.t3Stats.t3Exec, 1);
  assert.equal(ledger.t3Stats.t3ScopeExcluded, 1);
  assert.equal(ledger.t3Stats.t3InCandidates, 2);

  const rowA = ledger.byProject.get('pA');
  assertProjectInvariants(rowA);
  // Codex: 1 main + 1 exec; Claude: 1 main (truncated -> tokenPartial); T3 native: 1 main (t3-native-1); T3 imported NOT added to main/sessionTotal!
  assert.equal(rowA.main, 3);
  assert.equal(rowA.automated, 1);
  assert.equal(rowA.sessionTotal, 4);
  assert.equal(rowA.t3, 2);
  const t3Sc = rowA.sourceCounts.find(s => s.name === 'T3 Code');
  assert.deepEqual(t3Sc, { name: 'T3 Code', main: 1, total: 1, exact: 0, imported: 2 });

  const claudeSession = rowA.usage.sessions.find(s => s.runtime === 'claude');
  assert.equal(claudeSession.tokenPartial, true);
  const t3NativeSession = rowA.usage.sessions.find(s => s.runtime === 't3');
  assert.equal(t3NativeSession.agent, 'Codex');
  assert.equal(t3NativeSession.source, 'T3 Code');
  assert.equal(t3NativeSession.userInputs, 1);
});

test('Symlinked agent home and symlinked files are safely skipped', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const wsRoot = path.join(root, 'workspace');
  const proj = path.join(wsRoot, 'proj');
  fs.mkdirSync(proj, { recursive: true });

  const realSecret = path.join(root, 'outside-secret.jsonl');
  writeJsonl(realSecret, [{ type: 'user', uuid: 'u1', cwd: proj, message: { role: 'user', content: 'secret' } }]);

  const claudeReal = path.join(root, 'homes', 'claude-real');
  fs.mkdirSync(path.join(claudeReal, 'projects', 'p'), { recursive: true });
  fs.symlinkSync(realSecret, path.join(claudeReal, 'projects', 'p', 'symlinked.jsonl'));

  const symHome = path.join(root, 'homes', 'claude-symlink');
  fs.symlinkSync(claudeReal, symHome);

  const ledger = collectFullSessionLedger({
    projects: [{ id: 'p1', name: 'proj', canonicalPath: proj }],
    roots: [wsRoot],
    agentHomes: [
      { runtime: 'claude', path: symHome },
      { runtime: 'claude', path: claudeReal }
    ],
    snapshotRoot: root
  });

  const row = ledger.byProject.get('p1');
  assertProjectInvariants(row);
  assert.equal(row.sessionTotal, 0);
  assert.equal(ledger.agentHealthByName.get('Claude Code').sessionCount, 0);
});

test('Large Codex rollout queue does not starve WorkBuddy, Claude, ZCode, or Kimi and timeout marks partial', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const wsRoot = path.join(root, 'workspace');
  const proj = path.join(wsRoot, 'fair-budget-proj');
  fs.mkdirSync(proj, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;

  // Codex home with 80 large rollout JSONL files that would starve other agents if run before Phase B
  const codexHome = path.join(root, 'homes', 'codex');
  const rolloutDir = path.join(codexHome, 'sessions', '2026', '11', '28');
  fs.mkdirSync(rolloutDir, { recursive: true });
  const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, source TEXT, thread_source TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER, tokens_used INTEGER, rollout_path TEXT);');
  const ins = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'progress', data: 'y'.repeat(1024) } });
  const fillerChunk = new Array(200).fill(filler).join('\n') + '\n';
  for (let i = 0; i < 80; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const rp = path.join(rolloutDir, `rollout-2026-11-28-${id}.jsonl`);
    fs.writeFileSync(
      rp,
      JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n' +
      fillerChunk +
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'go' } }) + '\n',
      'utf8'
    );
    ins.run(id, proj, 'vscode', 'user', nowSec - i, nowSec - i, 0, 0, rp);
  }
  db.close();

  const wbHome = path.join(root, 'homes', 'workbuddy');
  createSqlite(path.join(wbHome, 'workbuddy.db'), [
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER, is_playground INTEGER, is_background_automation INTEGER);',
    `INSERT INTO sessions VALUES ('wb-fair', '${proj}', 'wb', ${nowMs}, ${nowMs}, NULL, 0, 0);`
  ]);
  writeJsonl(path.join(wbHome, 'projects', 'p', 'wb-fair.jsonl'), [
    { type: 'message', sessionId: 'wb-fair', role: 'user', id: 'u1', content: 'wb prompt', providerData: { conversationRequestId: 'r1' } }
  ]);

  const claudeHome = path.join(root, 'homes', 'claude');
  writeJsonl(path.join(claudeHome, 'projects', 'p', 'cl-fair.jsonl'), [
    { type: 'user', uuid: 'cu1', cwd: proj, message: { role: 'user', content: 'cl prompt' } }
  ]);

  const zcHome = path.join(root, 'homes', 'zcode');
  createSqlite(path.join(zcHome, 'cli', 'db', 'db.sqlite'), [
    'CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);',
    'CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);',
    `INSERT INTO session VALUES ('zc-fair', '${proj}', NULL, ${nowMs}, ${nowMs}, NULL);`,
    `INSERT INTO message VALUES ('zm1', 'zc-fair', '{"role":"user"}');`
  ]);

  const kimiHome = path.join(root, 'homes', 'kimi');
  writeJson(path.join(kimiHome, 'sessions', 'ws', 'km-fair', 'state.json'), {
    id: 'km-fair', cwd: proj, createdAt: nowMs, updatedAt: nowMs, archived: false
  });
  writeJsonl(path.join(kimiHome, 'sessions', 'ws', 'km-fair', 'agents', 'main', 'wire.jsonl'), [
    { type: 'turn.prompt', origin: { kind: 'user' }, promptId: 'kp1' }
  ]);

  const ledger = collectFullSessionLedger({
    projects: [{ id: 'pFair', name: 'fair-budget-proj', canonicalPath: proj }],
    roots: [wsRoot],
    agentHomes: [
      { runtime: 'codex', path: codexHome },
      { runtime: 'workbuddy', path: wbHome },
      { runtime: 'claude', path: claudeHome },
      { runtime: 'zcode', path: zcHome },
      { runtime: 'kimi', path: kimiHome }
    ],
    timeBudgetMs: 400,
    snapshotRoot: root
  });

  const covByRt = new Map(ledger.sourceCoverage.map(c => [c.runtime, c]));
  for (const rt of ['workbuddy', 'claude', 'zcode', 'kimi']) {
    assert.equal(covByRt.get(rt)?.status, 'verified', `${rt} must not be starved by Codex rollouts`);
    assert.equal(covByRt.get(rt)?.total, 1);
  }
  const row = ledger.byProject.get('pFair');
  assertProjectInvariants(row);
  assert.equal(row.main, 84); // 80 codex + wb + claude + zcode + kimi

  // Force budget timeout before Phase B runs and verify skipped runtime reports 'partial' (not 'error')
  const tightLedger = collectFullSessionLedger({
    projects: [{ id: 'pFair', name: 'fair-budget-proj', canonicalPath: proj }],
    roots: [wsRoot],
    agentHomes: [
      { runtime: 'codex', path: codexHome },
      { runtime: 'workbuddy', path: wbHome },
      { runtime: 'claude', path: claudeHome }
    ],
    timeBudgetMs: 1,
    snapshotRoot: root
  });
  for (const c of tightLedger.sourceCoverage) {
    assert.notEqual(c.status, 'error', `${c.runtime} timeout must not report status 'error'`);
    if (c.status === 'partial' && c.total === null) {
      assert.equal(c.reason, '会话采集达到时间预算，未完成该来源全部记录读取。');
    }
  }
});

test('Same-uid symlinked Agent Home root resolves inside homedir while internal symlinks remain rejected', t => {
  const root = makeTempDir();
  const prevHome = process.env.HOME;
  t.after(() => {
    process.env.HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const fakeUserHome = path.join(root, 'user-home');
  const realCodexTarget = path.join(fakeUserHome, 'AgentHomes', 'codex');
  const symlinkedCodexHome = path.join(fakeUserHome, '.codex');
  const wsRoot = path.join(root, 'workspace');
  const proj = path.join(wsRoot, 'sym-proj');
  fs.mkdirSync(path.join(realCodexTarget, 'sessions', '2026', '11', '28'), { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  fs.symlinkSync(realCodexTarget, symlinkedCodexHome);

  process.env.HOME = fakeUserHome;

  const outsideRollout = path.join(root, 'outside-rollout.jsonl');
  const idSym = '99999999-9999-4999-8999-999999999999';
  writeJsonl(outsideRollout, [
    { type: 'session_meta', payload: { id: idSym } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'should not read' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 777 } } } }
  ]);
  const internalSymRollout = path.join(realCodexTarget, 'sessions', '2026', '11', '28', `rollout-${idSym}.jsonl`);
  fs.symlinkSync(outsideRollout, internalSymRollout);

  const nowSec = Math.floor(Date.now() / 1000);
  createSqlite(path.join(realCodexTarget, 'state_5.sqlite'), [
    'CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, source TEXT, thread_source TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER, tokens_used INTEGER, rollout_path TEXT);',
    `INSERT INTO threads VALUES ('${idSym}', '${proj}', 'vscode', 'user', ${nowSec}, ${nowSec}, 0, 0, '${internalSymRollout}');`
  ]);

  assert.equal(_internals.safeAuthorizedAgentHomeDir(symlinkedCodexHome), realCodexTarget);

  const ledger = collectFullSessionLedger({
    projects: [{ id: 'pSym', name: 'sym-proj', canonicalPath: proj }],
    roots: [wsRoot],
    agentHomes: [{ runtime: 'codex', path: symlinkedCodexHome }],
    snapshotRoot: root
  });

  const row = ledger.byProject.get('pSym');
  assertProjectInvariants(row);
  assert.equal(row.main, 1);
  assert.equal(row.sessionTotal, 1);
  // Internal symlinked rollout file MUST still be rejected (so totalTokens stays null, not 777)
  assert.equal(row.usage.sessions[0].totalTokens, null);
  assert.ok(ledger.agentHealthByName.get('Codex'));
  assert.equal(ledger.agentHealthByName.get('Codex').health.homeStatus, 'measured');
});

test('Dynamic .harvis-account.json labels and path.basename fallback without hardcoded personal aliases', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const wsRoot = path.join(root, 'workspace');
  const proj = path.join(wsRoot, 'acct-proj');
  fs.mkdirSync(proj, { recursive: true });

  const hLabel = path.join(root, 'accounts', 'slot-1');
  const hDisplay = path.join(root, 'accounts', 'slot-2');
  const hAlias = path.join(root, 'accounts', 'slot-3');
  const hFallback = path.join(root, 'accounts', 'slot-fallback');
  const hDefault = path.join(root, '.codex');
  for (const d of [hLabel, hDisplay, hAlias, hFallback, hDefault]) fs.mkdirSync(d, { recursive: true });

  // Values that used to be hardcoded in MANAGED_ACCOUNT_LABELS must now pass through verbatim
  writeJson(path.join(hLabel, '.harvis-account.json'), { label: 'harzva' });
  writeJson(path.join(hDisplay, '.harvis-account.json'), { displayName: 'Team Alpha' });
  writeJson(path.join(hAlias, '.harvis-account.json'), { alias: 'Alias Beta' });
  // hFallback intentionally has no .harvis-account.json under accounts/ -> falls back to 'slot-fallback'
  // hDefault is unmanaged (.codex without .harvis-account.json) -> null homeLabel -> standard default labels

  const nowSec = Math.floor(Date.now() / 1000);
  const setupDb = (homeDir, id, accId, usrId) => {
    createSqlite(path.join(homeDir, 'state_5.sqlite'), [
      'CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, source TEXT, thread_source TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER, creator_account_id TEXT, creator_user_id TEXT, model_provider TEXT);',
      `INSERT INTO threads VALUES ('${id}', '${proj}', 'vscode', 'user', ${nowSec}, ${nowSec}, 0, ${accId ? `'${accId}'` : 'NULL'}, ${usrId ? `'${usrId}'` : 'NULL'}, 'openai');`
    ]);
  };
  setupDb(hLabel, 't-label', 'acc1', 'usr1');
  setupDb(hDisplay, 't-disp', 'acc2', 'usr2');
  setupDb(hAlias, 't-alias', 'acc3', 'usr3');
  setupDb(hFallback, 't-fb', null, null);
  setupDb(hDefault, 't-def', 'acc_def', 'usr_def');

  const ledger = collectFullSessionLedger({
    projects: [{ id: 'pAcct', name: 'acct-proj', canonicalPath: proj }],
    roots: [wsRoot],
    agentHomes: [
      { runtime: 'codex', path: hLabel },
      { runtime: 'codex', path: hDisplay },
      { runtime: 'codex', path: hAlias },
      { runtime: 'codex', path: hFallback },
      { runtime: 'codex', path: hDefault }
    ],
    snapshotRoot: root
  });

  const byId = new Map(ledger.byProject.get('pAcct').usage.sessions.map(s => [s.id, s]));
  assert.equal(byId.get('t-label').codexAccount, 'harzva');
  assert.equal(byId.get('t-disp').codexAccount, 'Team Alpha');
  assert.equal(byId.get('t-alias').codexAccount, 'Alias Beta');
  assert.equal(byId.get('t-fb').codexAccount, 'slot-fallback Home（历史账号未记录）');
  assert.equal(byId.get('t-def').codexAccount, '默认 Codex 账号（名称未核实）');
});

test('Oversized JSONL logs in an earlier runtime do not starve subsequent runtimes byte/SQLite collection', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const wsRoot = path.join(root, 'workspace');
  const proj = path.join(wsRoot, 'byte-slice-proj');
  fs.mkdirSync(proj, { recursive: true });
  const nowMs = Date.now();

  // First runtime: WorkBuddy with an oversized ~2.5 MiB JSONL trace (> maxBytes = 2 MiB total budget)
  const wbHome = path.join(root, 'homes', 'workbuddy');
  fs.mkdirSync(path.join(wbHome, 'sessions'), { recursive: true });
  const bigLine = JSON.stringify({ type: 'progress', data: 'z'.repeat(2048) });
  const wbLines = [
    JSON.stringify({ type: 'message', role: 'user', cwd: proj, timestamp: nowMs, content: 'wb prompt' })
  ];
  for (let i = 0; i < 1250; i++) wbLines.push(bigLine);
  fs.writeFileSync(path.join(wbHome, 'sessions', 'wb-huge.jsonl'), wbLines.join('\n') + '\n', 'utf8');

  // Second runtime: Claude JSONL (placed after WorkBuddy)
  const claudeHome = path.join(root, 'homes', 'claude');
  fs.mkdirSync(path.join(claudeHome, 'projects', 'p1'), { recursive: true });
  writeJsonl(path.join(claudeHome, 'projects', 'p1', 'cl-after.jsonl'), [
    { type: 'user', uuid: 'u1', cwd: proj, timestamp: new Date(nowMs).toISOString(), message: { role: 'user', content: 'hi' } }
  ]);

  // Third runtime: OpenCode SQLite (placed after oversized JSONL)
  const ocHome = path.join(root, 'homes', 'opencode');
  createSqlite(path.join(ocHome, 'opencode.db'), [
    'CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);',
    'CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);',
    `INSERT INTO session VALUES ('oc-after', '${proj}', ${nowMs}, ${nowMs}, NULL);`,
    `INSERT INTO message VALUES ('om-1', 'oc-after', '${JSON.stringify({ role: 'user', content: 'run' })}');`
  ]);

  const ledger = collectFullSessionLedger({
    projects: [{ id: 'pByte', name: 'byte-slice-proj', canonicalPath: proj }],
    roots: [wsRoot],
    agentHomes: [
      { runtime: 'workbuddy', path: wbHome },
      { runtime: 'claude', path: claudeHome },
      { runtime: 'opencode', path: ocHome }
    ],
    maxBytes: 2 * 1024 * 1024,
    snapshotRoot: root
  });

  const row = ledger.byProject.get('pByte');
  assertProjectInvariants(row);
  assert.ok(row.sources.includes('Claude Code'), 'Claude Code must not be starved by earlier runtime byte budget');
  assert.ok(row.sources.includes('OpenCode'), 'OpenCode SQLite must not be starved by earlier runtime byte budget');
  const covByRt = new Map(ledger.sourceCoverage.map(c => [c.runtime, c]));
  assert.equal(covByRt.get('claude').status, 'verified');
  assert.equal(covByRt.get('opencode').status, 'verified');
});

test('agent-history-catalog supports T3, cross-platform paths, and prioritizes existing homes under 32-source cap', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { CATALOG, defaultAgentHomes } = require('../src/agent-history-catalog');

  const t3Entry = CATALOG.find(c => c.runtime === 't3');
  assert.deepEqual(t3Entry, { runtime: 't3', label: 'T3 Code', directory: '.t3/userdata', reader: null });

  const home = path.join(root, 'home');
  const t3Custom = path.join(root, 'custom-t3');
  fs.mkdirSync(home, { recursive: true });

  // Without managed codex accounts, full CATALOG is returned including T3 and win32 paths
  const winHomes = defaultAgentHomes(
    { T3_USERDATA_DIR: t3Custom, LOCALAPPDATA: path.join(root, 'LocalAppData'), APPDATA: path.join(root, 'RoamingAppData') },
    home,
    'win32'
  );
  assert.equal(winHomes.find(h => h.runtime === 't3')?.path, t3Custom);
  assert.equal(winHomes.find(h => h.runtime === 'opencode')?.path, path.join(root, 'LocalAppData', 'opencode'));
  assert.equal(winHomes.find(h => h.runtime === 'goose')?.path, path.join(root, 'RoamingAppData', 'Block', 'goose'));

  // With 10 managed Codex accounts (10 + 27 > 32), existing on-disk homes (e.g. t3 & workbuddy) MUST NOT be crowded out
  const accountsDir = path.join(home, '.codex-managed-agent', 'accounts');
  for (let i = 0; i < 10; i++) {
    const accDir = path.join(accountsDir, `acc-${String(i).padStart(2, '0')}`);
    createSqlite(path.join(accDir, 'state_5.sqlite'), ['CREATE TABLE threads (id TEXT PRIMARY KEY);']);
  }
  fs.mkdirSync(path.join(home, '.t3', 'userdata'), { recursive: true });
  fs.mkdirSync(path.join(home, '.workbuddy'), { recursive: true });

  const capped = defaultAgentHomes({}, home, 'darwin');
  assert.equal(capped.length, 32);
  assert.ok(capped.some(h => h.runtime === 't3' && h.path === path.join(home, '.t3', 'userdata')));
  assert.ok(capped.some(h => h.runtime === 'workbuddy' && h.path === path.join(home, '.workbuddy')));
});

test('safeAuthorizedAgentHomeDir supports OPENBOT_AGENT_HOME_ANCHORS and darwin /Volumes/<vol> without hardcoded volume names', t => {
  const root = makeTempDir();
  const prevHome = process.env.HOME;
  const prevAnchors = process.env.OPENBOT_AGENT_HOME_ANCHORS;
  t.after(() => {
    process.env.HOME = prevHome;
    if (prevAnchors === undefined) delete process.env.OPENBOT_AGENT_HOME_ANCHORS;
    else process.env.OPENBOT_AGENT_HOME_ANCHORS = prevAnchors;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const fakeUserHome = path.join(root, 'user-home');
  const anchorRoot = path.join(root, 'custom-anchor');
  const targetInAnchor = path.join(anchorRoot, 'codex-target');
  const outsideTarget = path.join(root, 'outside-target');
  const linkInHome = path.join(fakeUserHome, '.codex-anchor');
  const linkOutside = path.join(fakeUserHome, '.codex-outside');
  fs.mkdirSync(fakeUserHome, { recursive: true });
  fs.mkdirSync(targetInAnchor, { recursive: true });
  fs.mkdirSync(outsideTarget, { recursive: true });
  fs.symlinkSync(targetInAnchor, linkInHome);
  fs.symlinkSync(outsideTarget, linkOutside);

  process.env.HOME = fakeUserHome;
  delete process.env.OPENBOT_AGENT_HOME_ANCHORS;

  // On darwin, link inside os.homedir() pointing to /Volumes/<vol>/... (when root is under /Volumes/...) is allowed only if mode & 0o022 === 0
  if (process.platform === 'darwin' && /^\/Volumes\/[^/]+\/.+/.test(targetInAnchor)) {
    fs.chmodSync(targetInAnchor, 0o775);
    assert.equal(_internals.safeAuthorizedAgentHomeDir(linkInHome), null, 'group-writable /Volumes target must be rejected');
    fs.chmodSync(targetInAnchor, 0o755);
    assert.equal(_internals.safeAuthorizedAgentHomeDir(linkInHome), targetInAnchor);
  }

  // Outside anchor without OPENBOT_AGENT_HOME_ANCHORS (if not /Volumes or when tested with custom anchor)
  process.env.OPENBOT_AGENT_HOME_ANCHORS = anchorRoot;
  assert.equal(_internals.safeAuthorizedAgentHomeDir(linkInHome), targetInAnchor);
});

test('collectFullSessionLedger computes agentAnalytics and machineSummary with sanitized unmatchedTopDirs', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const wsRoot = path.join(root, 'workspace');
  const projA = path.join(wsRoot, 'app-alpha');
  const projB = path.join(wsRoot, 'app-beta');
  const unmatchedDir1 = path.join(root, 'other-repos', 'secret-client-proj');
  const unmatchedDir2 = path.join(root, 'other-repos', 'side-tool');
  const missingUnmatched = path.join(root, 'deleted-repos', 'gone-app');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(unmatchedDir1, { recursive: true });
  fs.mkdirSync(unmatchedDir2, { recursive: true });

  const nowMs = Date.now() - 10000;
  const nowSec = Math.floor(nowMs / 1000);
  const oldSec = nowSec - 45 * 86400;
  const idCodex1 = '11111111-1111-4111-8111-111111111111';
  const idCodexLegacy = '22222222-2222-4222-8222-222222222222';
  const idCodexExec = '33333333-3333-4333-8333-333333333333';
  const idCodexUnmatched = '44444444-4444-4444-8444-444444444444';

  const codexHome = path.join(root, 'homes', 'codex');
  createSqlite(path.join(codexHome, 'state_5.sqlite'), [
    'CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, source TEXT, thread_source TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER, tokens_used INTEGER);',
    `INSERT INTO threads VALUES ('${idCodex1}', '${projA}', 'vscode', 'user', ${nowSec}, ${nowSec}, 0, 1000);`,
    `INSERT INTO threads VALUES ('${idCodexLegacy}', '${projA}', 'cli', NULL, ${oldSec}, ${oldSec}, 0, 500);`,
    `INSERT INTO threads VALUES ('${idCodexExec}', '${projB}', 'exec', NULL, ${nowSec}, ${nowSec}, 0, 0);`,
    `INSERT INTO threads VALUES ('${idCodexUnmatched}', '${unmatchedDir1}', 'vscode', 'user', ${nowSec}, ${nowSec}, 0, 250);`,
    `INSERT INTO threads VALUES ('codex-gone', '${missingUnmatched}', 'vscode', 'user', ${nowSec}, ${nowSec}, 0, 0);`
  ]);

  const claudeHome = path.join(root, 'homes', 'claude');
  writeJsonl(path.join(claudeHome, 'projects', 'a', 'cl-1.jsonl'), [
    { type: 'user', uuid: 'u1', cwd: projA, timestamp: new Date(nowMs).toISOString(), message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'a1', message: { id: 'm1', model: 'claude', usage: { input_tokens: 40, output_tokens: 10 } } }
  ]);
  writeJsonl(path.join(claudeHome, 'projects', 'u', 'cl-unmatched.jsonl'), [
    { type: 'user', uuid: 'u2', cwd: unmatchedDir2, timestamp: new Date(nowMs).toISOString(), message: { role: 'user', content: 'other' } }
  ]);

  const t3Home = path.join(root, 'homes', 't3');
  createSqlite(path.join(t3Home, 'statev2.sqlite'), [
    'CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT);',
    'CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, default_provider TEXT);',
    'CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT);',
    `INSERT INTO projection_projects VALUES ('t3p1', 'alpha', '${projA}', NULL, NULL);`,
    `INSERT INTO projection_projects VALUES ('t3p2', 'unmatched-t3', '${unmatchedDir2}', NULL, NULL);`,
    `INSERT INTO orchestration_v2_projection_threads VALUES ('import:${idCodex1}', 't3p1', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z', NULL, NULL, 'codex');`,
    `INSERT INTO orchestration_v2_projection_threads VALUES ('t3-nat-matched', 't3p1', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z', NULL, NULL, 'codex');`,
    `INSERT INTO orchestration_v2_projection_threads VALUES ('t3-nat-unmatched', 't3p2', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z', NULL, NULL, 't3');`,
    `INSERT INTO orchestration_v2_projection_messages VALUES ('tm1', 't3-nat-matched', 'user'), ('tm2', 't3-nat-unmatched', 'user');`
  ]);

  const ledger = collectFullSessionLedger({
    projects: [
      { id: 'pA', name: 'app-alpha', canonicalPath: projA },
      { id: 'pB', name: 'app-beta', canonicalPath: projB }
    ],
    roots: [wsRoot, path.join(root, 'other-repos'), path.join(root, 'deleted-repos')],
    agentHomes: [
      { runtime: 'codex', path: codexHome },
      { runtime: 'claude', path: claudeHome }
    ],
    t3Home,
    snapshotRoot: root
  });

  assert.ok(ledger.agentAnalytics);
  const cx = ledger.agentAnalytics.codex;
  assert.equal(cx.runtime, 'codex');
  assert.equal(cx.name, 'Codex');
  assert.equal(cx.totalSessions, 5);
  assert.equal(cx.matchedSessions, 3);
  assert.equal(cx.unmatchedSessions, 2);
  assert.equal(cx.unmatchedDirCount, 2);
  assert.equal(cx.composition.main, 4);
  assert.equal(cx.composition.confirmedMain, 3);
  assert.equal(cx.composition.automated, 1);
  assert.equal(cx.composition.importedT3, 0);
  assert.equal(cx.resumeReady, 1); // only idCodex1 is matched confirmedMain (excludes legacy, exec, unmatched)
  assert.equal(cx.readOnlyCount, 2);
  assert.equal(cx.recent30d, 4);
  assert.equal(cx.tokenTotal, 1750);
  assert.equal(cx.tokenStatus, 'partial');
  assert.equal(cx.userInputs, null);
  assert.equal(cx.userStatus, 'unavailable');
  assert.ok(cx.unmatchedTopDirs.every(d => !d.label.includes(root) && d.label.split('/').length <= 2));
  assert.equal(cx.unmatchedTopDirs.find(d => d.label.endsWith('gone-app'))?.exists, false);
  assert.equal(cx.unmatchedTopDirs.find(d => d.label === 'other-repos/[已隐藏]')?.exists, true);

  const cl = ledger.agentAnalytics.claude;
  assert.equal(cl.totalSessions, 2);
  assert.equal(cl.matchedSessions, 1);
  assert.equal(cl.unmatchedSessions, 1);
  assert.equal(cl.resumeReady, 1);
  assert.equal(cl.readOnlyCount, 0);
  assert.equal(cl.tokenTotal, 50);
  assert.equal(cl.userInputs, 2);
  assert.equal(cl.userStatus, 'measured');

  const t3 = ledger.agentAnalytics.t3;
  assert.equal(t3.totalSessions, 2);
  assert.equal(t3.matchedSessions, 1);
  assert.equal(t3.unmatchedSessions, 1);
  assert.equal(t3.composition.main, 2);
  assert.equal(t3.composition.importedT3, 1);
  assert.equal(t3.resumeReady, 0); // T3 excluded from resumeReady
  assert.equal(t3.readOnlyCount, 1);
  assert.equal(t3.tokenTotal, null);
  assert.equal(t3.tokenStatus, 'unavailable');

  assert.deepEqual(ledger.machineSummary, {
    totalReadableSessions: 9,
    matchedSessions: 5,
    unmatchedSessions: 4,
    unmatchedDirCount: 3, // unmatchedDir1, missingUnmatched, unmatchedDir2
    multiAgentProjectCount: 1 // projA has Codex, Claude Code, T3 Code; projB has only Codex
  });
});
