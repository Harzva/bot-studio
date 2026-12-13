'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CATALOG, defaultAgentHomes } = require('../src/agent-history-catalog');
const { createAgentHistoryAdapter } = require('../src/agent-history-adapter');
const { CodexHistoryService } = require('../src/codex-history-service');

function mkDir(t, prefix = 'grok-history-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function snapshot(dir) {
  const out = {};
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        out[path.relative(dir, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  }
  walk(dir);
  return out;
}

function writeGrokSession(home, encodedCwd, sessionId, summary, chatRecords = null) {
  const sessionDir = path.join(home, 'sessions', encodedCwd, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const summaryFile = path.join(sessionDir, 'summary.json');
  fs.writeFileSync(summaryFile, JSON.stringify(summary), { mode: 0o600 });
  let chatFile = null;
  if (chatRecords !== null) {
    chatFile = path.join(sessionDir, 'chat_history.jsonl');
    const body = typeof chatRecords === 'string'
      ? chatRecords
      : chatRecords.map(r => JSON.stringify(r)).join('\n') + (chatRecords.length ? '\n' : '');
    fs.writeFileSync(chatFile, body, { mode: 0o600 });
  }
  return { sessionDir, summaryFile, chatFile };
}

test('catalog registers grok reader and defaultAgentHomes resolves .grok without altering agy', () => {
  const grokEntry = CATALOG.find(entry => entry.runtime === 'grok');
  assert.deepEqual(grokEntry, {
    runtime: 'grok',
    label: 'Grok',
    directory: '.grok',
    reader: 'grok'
  });
  const agyEntries = CATALOG.filter(entry => entry.runtime === 'agy');
  assert.equal(agyEntries.length, 2);
  assert.deepEqual(agyEntries.map(e => e.directory), ['.gemini/antigravity-cli', '.gemini/antigravity']);

  const homes = defaultAgentHomes({}, '/owned-home');
  const grokHome = homes.find(h => h.runtime === 'grok');
  assert.ok(grokHome);
  assert.equal(grokHome.reader, 'grok');
  assert.equal(grokHome.path, path.join('/owned-home', '.grok'));

  const override = defaultAgentHomes({
    OPENBOT_AGENT_HISTORY_SOURCES: JSON.stringify([{ runtime: 'grok', path: '/owned-home/.grok' }])
  });
  assert.equal(override.length, 1);
  assert.equal(override[0].reader, 'grok');

  assert.throws(
    () => defaultAgentHomes({ OPENBOT_AGENT_HISTORY_SOURCES: JSON.stringify([{ runtime: 'grok', path: 'relative/.grok' }]) }),
    { code: 'AGENT_HISTORY_INVALID_SOURCES' }
  );
  assert.throws(
    () => defaultAgentHomes({ OPENBOT_AGENT_HISTORY_SOURCES: JSON.stringify([{ runtime: 'grok', path: '/bad\0path/.grok' }]) }),
    { code: 'AGENT_HISTORY_INVALID_SOURCES' }
  );
});

test('grok adapter reads real-shape summary.json + chat_history.jsonl, canonicalizes cwd, filters system/synthetic/reasoning, and preserves SHA-256', t => {
  const root = mkDir(t);
  const realProj = path.join(root, 'workspace', 'real-proj');
  const aliasProj = path.join(root, 'workspace', 'alias-proj');
  fs.mkdirSync(realProj, { recursive: true });
  fs.symlinkSync(realProj, aliasProj);

  const home = path.join(root, '.grok');
  const sid1 = '01a1ec4b-62f8-7900-a2e9-fd98570045cd';
  const sid2 = '01a1efb9-a88e-7830-bcbe-87e39c5625da';
  const sidNoCwd = '01a1efb9-0000-7000-8000-000000000003';
  const sidMissingCwd = '01a1efb9-0000-7000-8000-000000000004';
  const sidNullByteCwd = '01a1efb9-0000-7000-8000-000000000005';

  writeGrokSession(
    home,
    encodeURIComponent(aliasProj),
    sid1,
    {
      info: { id: sid1, cwd: aliasProj },
      session_summary: '',
      created_at: '2026-11-18T01:35:26.012634Z',
      updated_at: '2026-11-18T01:35:31.665928Z',
      last_active_at: '2026-11-18T01:35:31.665928Z',
      current_model_id: 'opencode-go/grok-4.7'
    },
    [
      { type: 'system', content: 'SYSTEM_PROMPT_DO_NOT_EXPORT' },
      {
        type: 'user',
        content: [{
          type: 'text',
          text: '<user_info>\nOS Version: macos\nWorkspace Path: /private/tmp\n</user_info>\n\n<rules>\nUSER_RULES_DO_NOT_EXPORT\n</rules>'
        }]
      },
      {
        type: 'user',
        content: [{ type: 'text', text: '<system-reminder>\nSYNTHETIC_REMINDER_DO_NOT_EXPORT\n</system-reminder>' }],
        synthetic_reason: 'system_reminder'
      },
      {
        type: 'user',
        content: [{ type: 'text', text: '<user_query>\n只回复五个字：连接成功啦\n</user_query>' }],
        prompt_index: 0
      },
      {
        type: 'reasoning',
        id: 'rs_123',
        summary: [],
        encrypted_content: 'ENCRYPTED_REASONING_SECRET',
        status: 'completed'
      },
      {
        type: 'assistant',
        content: '连接成功啦',
        model_id: 'opencode-go/grok-4.7',
        reasoning_effort: 'low'
      },
      {
        type: 'user',
        content: 'Follow-up plain question',
        prompt_index: 1
      },
      {
        type: 'assistant',
        content: [
          { type: 'thinking', thinking: 'INTERNAL_THINK_SECRET' },
          { type: 'text', text: 'Follow-up array reply' }
        ],
        model_id: 'opencode-go/grok-4.7'
      }
    ]
  );

  // Summary-only session without chat_history.jsonl
  writeGrokSession(
    home,
    encodeURIComponent(realProj),
    sid2,
    {
      info: { id: sid2, cwd: realProj },
      generated_title: 'Summary only session',
      session_summary: 'Summary only session',
      created_at: '2026-11-18T17:34:44.380013Z',
      updated_at: '2026-11-18T17:35:08.903837Z',
      current_model_id: 'grok-4.6'
    },
    null
  );

  // Missing/invalid cwd must NOT decode encoded folder name
  writeGrokSession(
    home,
    '%2FUsers%2Ffake%2Fguessed-project',
    sidNoCwd,
    {
      info: { id: sidNoCwd, cwd: 'relative/invalid/path' },
      session_summary: 'Unassigned invalid cwd',
      created_at: '2026-11-17T10:00:00.000Z',
      updated_at: '2026-11-17T10:00:05.000Z',
      current_model_id: 'grok-4.6'
    },
    [
      { type: 'user', content: [{ type: 'text', text: '<user_query>\nNo valid cwd\n</user_query>' }], prompt_index: 0 }
    ]
  );
  writeGrokSession(
    home,
    '%2FUsers%2Ffake%2Fmissing-cwd',
    sidMissingCwd,
    {
      info: { id: sidMissingCwd },
      session_summary: 'Missing cwd field',
      created_at: '2026-11-17T09:00:00.000Z',
      updated_at: '2026-11-17T09:00:05.000Z'
    },
    null
  );
  writeGrokSession(
    home,
    '%2FUsers%2Ffake%2Fnullbyte-cwd',
    sidNullByteCwd,
    {
      info: { id: sidNullByteCwd, cwd: '/tmp/\0evil' },
      session_summary: 'Nullbyte cwd field',
      created_at: '2026-11-17T08:00:00.000Z',
      updated_at: '2026-11-17T08:00:05.000Z'
    },
    null
  );

  const before = snapshot(home);
  const adapter = createAgentHistoryAdapter({ homes: [{ runtime: 'grok', path: home, label: 'Grok' }] });

  const sources = adapter.discoverSources();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].sourceType, 'grok');
  assert.equal(sources[0].readOnly, true);
  assert.equal(sources[0].status, 'available');
  assert.equal(sources[0].threadCount, 5);
  assert.equal(sources[0].projectCount, 1);
  assert.deepEqual(sources[0].capabilities, {
    discover: true,
    browse: true,
    handoff: true,
    resume: false
  });

  const projects = adapter.listProjects(sources[0].id);
  assert.equal(projects.projects.length, 1);
  assert.equal(projects.projects[0].roots[0], realProj);
  assert.equal(projects.projects[0].threadCount, 2);
  assert.equal(projects.projects[0].membershipSource, 'native-cwd');
  assert.equal(projects.unassigned.threadCount, 3);

  const projThreads = adapter.listThreads(sources[0].id, { projectId: projects.projects[0].id });
  assert.equal(projThreads.total, 2);
  const t1 = projThreads.items.find(x => x.nativeId === sid1);
  const t2 = projThreads.items.find(x => x.nativeId === sid2);
  assert.equal(t1.title, '只回复五个字：连接成功啦');
  assert.equal(t1.cwd, realProj);
  assert.equal(t1.model, 'opencode-go/grok-4.7');
  assert.equal(t1._file, undefined);
  assert.equal(t1._summaryFile, undefined);
  assert.equal(t2.title, 'Summary only session');

  const unassignedThreads = adapter.listThreads(sources[0].id);
  assert.equal(unassignedThreads.total, 3);
  for (const ut of unassignedThreads.items) {
    assert.equal(ut.cwd, null);
    assert.equal(ut.projectId, null);
    assert.equal(ut.membership, 'unknown');
  }

  const read1 = adapter.readThread(sources[0].id, t1.id);
  assert.equal(read1.readOnly, true);
  assert.equal(read1.thread._file, undefined);
  assert.equal(read1.thread._summaryFile, undefined);
  assert.deepEqual(
    read1.items.map(m => [m.kind, m.text]),
    [
      ['user', '只回复五个字：连接成功啦'],
      ['assistant', '连接成功啦'],
      ['user', 'Follow-up plain question'],
      ['assistant', 'Follow-up array reply']
    ]
  );
  assert.equal(read1.items[1].model, 'opencode-go/grok-4.7');
  assert.equal(read1.items[1].modelEvidence, 'message-metadata');
  assert.deepEqual(read1.coverage, {
    status: 'complete',
    reason: null,
    source: 'local-grok',
    visibleTextOnly: true,
    toolsVerified: false,
    nativeResume: false
  });

  const serialized1 = JSON.stringify(read1);
  assert.equal(serialized1.includes('SYSTEM_PROMPT_DO_NOT_EXPORT'), false);
  assert.equal(serialized1.includes('USER_RULES_DO_NOT_EXPORT'), false);
  assert.equal(serialized1.includes('SYNTHETIC_REMINDER_DO_NOT_EXPORT'), false);
  assert.equal(serialized1.includes('ENCRYPTED_REASONING_SECRET'), false);
  assert.equal(serialized1.includes('INTERNAL_THINK_SECRET'), false);

  const read2 = adapter.readThread(sources[0].id, t2.id);
  assert.deepEqual(read2.items, []);
  assert.equal(read2.coverage.status, 'complete');

  assert.deepEqual(snapshot(home), before);
});

test('grok adapter redacts secrets and marks nontext tool payloads as partial', t => {
  const root = mkDir(t);
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const home = path.join(root, '.grok');
  const sid = '01a1-redact-test-0001';

  writeGrokSession(
    home,
    encodeURIComponent(proj),
    sid,
    {
      info: { id: sid, cwd: proj },
      generated_title: 'Auth debug sk-ant-secret1234567890abcdef',
      created_at: '2026-11-20T10:00:00.000Z',
      updated_at: '2026-11-20T10:00:05.000Z',
      current_model_id: 'grok-4.6'
    },
    [
      {
        type: 'user',
        content: [{ type: 'text', text: '<user_query>\nCheck Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig1234567\n</user_query>' }],
        prompt_index: 0
      },
      {
        type: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu-1', name: 'bash', input: { cmd: 'env' } },
          { type: 'text', text: 'Use https://alice:supersecretpass@example.com/repo and ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz1234' }
        ],
        model_id: 'grok-4.6'
      }
    ]
  );

  const adapter = createAgentHistoryAdapter({ homes: [{ runtime: 'grok', path: home }] });
  const src = adapter.discoverSources()[0];
  const thread = adapter.listThreads(src.id, { allProjects: true }).items[0];
  assert.equal(thread.title.includes('sk-ant-secret1234567890abcdef'), false);
  assert.match(thread.title, /\[REDACTED\]/);

  const detail = adapter.readThread(src.id, thread.id);
  const serialized = JSON.stringify(detail);
  assert.equal(serialized.includes('eyJhbGciOiJIUzI1NiJ9'), false);
  assert.equal(serialized.includes('supersecretpass'), false);
  assert.equal(serialized.includes('ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz1234'), false);
  assert.equal(detail.items[0].redactions >= 1, true);
  assert.equal(detail.items[1].redactions >= 2, true);
  assert.equal(detail.items[1].omitted, true);
  assert.equal(detail.coverage.status, 'partial');
  assert.equal(detail.coverage.reason, 'AGENT_HISTORY_OMITTED_CONTENT');
});

test('grok adapter enforces summary.info.id === folder name and throws AGENT_HISTORY_IDENTITY_MISMATCH on tampering', t => {
  const root = mkDir(t);
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const home = path.join(root, '.grok');
  const folderId = '01a1-folder-id';

  const { summaryFile } = writeGrokSession(
    home,
    encodeURIComponent(proj),
    folderId,
    {
      info: { id: '01a1-tampered-id', cwd: proj },
      session_summary: 'Tampered session',
      created_at: '2026-11-20T10:00:00.000Z',
      updated_at: '2026-11-20T10:00:05.000Z'
    },
    [{ type: 'user', content: 'hi', prompt_index: 0 }]
  );

  const adapter = createAgentHistoryAdapter({ homes: [{ runtime: 'grok', path: home }] });
  const discovered = adapter.discoverSources();
  assert.equal(discovered[0].status, 'unavailable');
  assert.equal(discovered[0].errorCode, 'AGENT_HISTORY_IDENTITY_MISMATCH');
  assert.throws(() => adapter.listProjects(discovered[0].id), { code: 'AGENT_HISTORY_IDENTITY_MISMATCH' });
  assert.throws(() => adapter.listThreads(discovered[0].id, { allProjects: true }), { code: 'AGENT_HISTORY_IDENTITY_MISMATCH' });

  // Fix initial identity, list thread, then tamper post-discovery before readThread
  fs.writeFileSync(summaryFile, JSON.stringify({
    info: { id: folderId, cwd: proj },
    session_summary: 'Valid first',
    created_at: '2026-11-20T10:00:00.000Z',
    updated_at: '2026-11-20T10:00:05.000Z'
  }), { mode: 0o600 });

  const validSource = adapter.discoverSources()[0];
  assert.equal(validSource.status, 'available');
  const tid = adapter.listThreads(validSource.id, { allProjects: true }).items[0].id;

  fs.writeFileSync(summaryFile, JSON.stringify({
    info: { id: '../escape-attempt', cwd: proj },
    session_summary: 'Tampered later',
    created_at: '2026-11-20T10:00:00.000Z',
    updated_at: '2026-11-20T10:00:05.000Z'
  }), { mode: 0o600 });

  assert.throws(() => adapter.readThread(validSource.id, tid), { code: 'AGENT_HISTORY_IDENTITY_MISMATCH' });
});

test('grok adapter rejects symlink, dangling symlink, hardlink, non-regular file, wrong depth, and foreign UID traps', t => {
  const root = mkDir(t);
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const home = path.join(root, '.grok');
  const sid = '01a1-trap-session';

  const { sessionDir, summaryFile, chatFile } = writeGrokSession(
    home,
    encodeURIComponent(proj),
    sid,
    {
      info: { id: sid, cwd: proj },
      session_summary: 'Trap test',
      created_at: '2026-11-20T10:00:00.000Z',
      updated_at: '2026-11-20T10:00:05.000Z'
    },
    [{ type: 'user', content: 'hello', prompt_index: 0 }]
  );

  // Wrong-depth summary.json must be ignored
  fs.writeFileSync(path.join(home, 'sessions', 'summary.json'), JSON.stringify({ info: { id: 'sessions', cwd: proj } }));
  fs.writeFileSync(path.join(home, 'sessions', encodeURIComponent(proj), 'summary.json'), JSON.stringify({ info: { id: encodeURIComponent(proj), cwd: proj } }));

  const adapter = createAgentHistoryAdapter({ homes: [{ runtime: 'grok', path: home }] });
  assert.equal(adapter.listThreads(adapter.discoverSources()[0].id, { allProjects: true }).total, 1);

  // 1. Symlinked home
  const homeAlias = path.join(root, '.grok-alias');
  fs.symlinkSync(home, homeAlias);
  assert.equal(createAgentHistoryAdapter({ homes: [{ runtime: 'grok', path: homeAlias }] }).discoverSources()[0].status, 'unavailable');

  // 2. Symlinked session directory
  const movedSess = path.join(root, 'moved-session-dir');
  fs.renameSync(sessionDir, movedSess);
  fs.symlinkSync(movedSess, sessionDir);
  assert.equal(adapter.discoverSources()[0].status, 'partial');
  assert.equal(adapter.listProjects(adapter.discoverSources()[0].id).projects.length, 0);
  fs.unlinkSync(sessionDir);
  fs.renameSync(movedSess, sessionDir);

  // 3. Symlinked summary.json
  const summaryBackup = summaryFile + '.actual';
  fs.renameSync(summaryFile, summaryBackup);
  fs.symlinkSync(summaryBackup, summaryFile);
  let res = adapter.listProjects(adapter.discoverSources()[0].id);
  assert.equal(res.projects.length, 0);
  assert.equal(res.source.status, 'partial');

  // 4. Hardlinked summary.json
  fs.unlinkSync(summaryFile);
  fs.linkSync(summaryBackup, summaryFile);
  res = adapter.listProjects(adapter.discoverSources()[0].id);
  assert.equal(res.projects.length, 0);
  assert.equal(res.source.status, 'partial');
  assert.ok(res.warnings.some(w => /UNSAFE_SOURCE$/.test(w)));
  fs.unlinkSync(summaryFile);
  fs.renameSync(summaryBackup, summaryFile);

  // 5. Symlinked & dangling symlink & hardlinked chat_history.jsonl
  const chatBackup = chatFile + '.actual';
  fs.renameSync(chatFile, chatBackup);
  fs.symlinkSync(chatBackup, chatFile);
  res = adapter.listProjects(adapter.discoverSources()[0].id);
  assert.equal(res.projects.length, 0);
  assert.equal(res.source.status, 'partial');
  assert.ok(res.warnings.some(w => /UNSAFE_SOURCE$/.test(w)));

  fs.unlinkSync(chatFile);
  fs.symlinkSync(path.join(root, 'nonexistent-target.jsonl'), chatFile);
  res = adapter.listProjects(adapter.discoverSources()[0].id);
  assert.equal(res.projects.length, 0);
  assert.equal(res.source.status, 'partial');
  assert.ok(res.warnings.some(w => /UNSAFE_SOURCE$/.test(w)));

  fs.unlinkSync(chatFile);
  fs.linkSync(chatBackup, chatFile);
  res = adapter.listProjects(adapter.discoverSources()[0].id);
  assert.equal(res.projects.length, 0);
  assert.equal(res.source.status, 'partial');
  assert.ok(res.warnings.some(w => /UNSAFE_SOURCE$/.test(w)));

  // 6. Non-regular file (directory replacing chat_history.jsonl)
  fs.unlinkSync(chatFile);
  fs.mkdirSync(chatFile);
  res = adapter.listProjects(adapter.discoverSources()[0].id);
  assert.equal(res.projects.length, 0);
  assert.equal(res.source.status, 'partial');
  assert.ok(res.warnings.some(w => /UNSAFE_SOURCE$/.test(w)));
  fs.rmdirSync(chatFile);
  fs.renameSync(chatBackup, chatFile);

  // 7. Foreign UID on home and on session file
  if (typeof process.getuid === 'function') {
    const actualUid = process.getuid();
    const uidMock = t.mock.method(process, 'getuid', () => actualUid + 1);
    try {
      assert.equal(adapter.discoverSources()[0].status, 'unavailable');
      assert.equal(adapter.discoverSources()[0].errorCode, 'AGENT_HISTORY_UNSAFE_SOURCE');
    } finally {
      uidMock.mock.restore();
    }

    const origLstat = fs.lstatSync;
    const lstatMock = t.mock.method(fs, 'lstatSync', (target, options) => {
      const st = origLstat.call(fs, target, options);
      if (path.resolve(String(target)) === chatFile) {
        return new Proxy(st, {
          get(obj, prop) {
            if (prop === 'uid') return actualUid + 1;
            const val = Reflect.get(obj, prop, obj);
            return typeof val === 'function' ? val.bind(obj) : val;
          }
        });
      }
      return st;
    });
    try {
      const foreignRes = adapter.listProjects(adapter.discoverSources()[0].id);
      assert.equal(foreignRes.projects.length, 0);
      assert.equal(foreignRes.source.status, 'partial');
      assert.ok(foreignRes.warnings.some(w => /UNSAFE_SOURCE$/.test(w)));
    } finally {
      lstatMock.mock.restore();
    }
  }
});

test('grok adapter handles pagination, cursor tampering, truncated JSONL, empty file, and byte cap', t => {
  const root = mkDir(t);
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const home = path.join(root, '.grok');
  const sid1 = '01a1-paginate-0001';
  const sid2 = '01a1-empty-0002';

  const { chatFile } = writeGrokSession(
    home,
    encodeURIComponent(proj),
    sid1,
    {
      info: { id: sid1, cwd: proj },
      session_summary: 'Paginated grok session',
      created_at: '2026-11-20T10:00:00.000Z',
      updated_at: '2026-11-20T10:00:05.000Z'
    },
    [
      { type: 'user', content: [{ type: 'text', text: '<user_query>\nTurn 1\n</user_query>' }], prompt_index: 0 },
      { type: 'assistant', content: 'Reply 1', model_id: 'grok-4.7' },
      { type: 'user', content: [{ type: 'text', text: '<user_query>\nTurn 2\n</user_query>' }], prompt_index: 1 },
      { type: 'assistant', content: 'Reply 2', model_id: 'grok-4.7' },
      { type: 'user', content: [{ type: 'text', text: '<user_query>\nTurn 3\n</user_query>' }], prompt_index: 2 }
    ]
  );

  writeGrokSession(
    home,
    encodeURIComponent(proj),
    sid2,
    {
      info: { id: sid2, cwd: proj },
      session_summary: 'Empty chat file',
      created_at: '2026-11-20T09:00:00.000Z',
      updated_at: '2026-11-20T09:00:05.000Z'
    },
    ''
  );

  const adapter = createAgentHistoryAdapter({ homes: [{ runtime: 'grok', path: home }] });
  const src = adapter.discoverSources()[0];
  const threads = adapter.listThreads(src.id, { allProjects: true }).items;
  const t1 = threads.find(x => x.nativeId === sid1);
  const t2 = threads.find(x => x.nativeId === sid2);

  // Empty 0-byte chat_history.jsonl is complete with []
  const emptyRead = adapter.readThread(src.id, t2.id);
  assert.deepEqual(emptyRead.items, []);
  assert.equal(emptyRead.coverage.status, 'complete');

  // Pagination across 3 pages
  const p1 = adapter.readThread(src.id, t1.id, { limit: 2 });
  assert.equal(p1.items.length, 2);
  assert.ok(p1.nextCursor);
  assert.equal(p1.coverage.status, 'partial');
  assert.equal(p1.coverage.reason, 'AGENT_HISTORY_MORE_PAGES');

  const p2 = adapter.readThread(src.id, t1.id, { limit: 2, cursor: p1.nextCursor });
  assert.equal(p2.items.length, 2);
  assert.ok(p2.nextCursor);

  const p3 = adapter.readThread(src.id, t1.id, { limit: 2, cursor: p2.nextCursor });
  assert.deepEqual(p3.items.map(x => x.text), ['Turn 3']);
  assert.equal(p3.nextCursor, null);
  assert.equal(p3.coverage.status, 'complete');

  // Cursor tampering checks
  assert.throws(() => adapter.readThread(src.id, t1.id, { cursor: 'not-valid-base64-json' }), { code: 'AGENT_HISTORY_INVALID_CURSOR' });
  const decoded = JSON.parse(Buffer.from(p1.nextCursor, 'base64url').toString());
  const badScopeCursor = Buffer.from(JSON.stringify({ ...decoded, scope: 'tampered' })).toString('base64url');
  const badOffsetCursor = Buffer.from(JSON.stringify({ ...decoded, offset: -1 })).toString('base64url');
  assert.throws(() => adapter.readThread(src.id, t1.id, { cursor: badScopeCursor }), { code: 'AGENT_HISTORY_INVALID_CURSOR' });
  assert.throws(() => adapter.readThread(src.id, t1.id, { cursor: badOffsetCursor }), { code: 'AGENT_HISTORY_INVALID_CURSOR' });
  assert.throws(() => adapter.readThread(src.id, t2.id, { cursor: p1.nextCursor }), { code: 'AGENT_HISTORY_INVALID_CURSOR' });

  // Truncated JSONL tail invalidates old cursor and yields partial coverage
  fs.appendFileSync(chatFile, '{"type":"assistant","content":"cut-off');
  assert.throws(() => adapter.readThread(src.id, t1.id, { cursor: p1.nextCursor }), { code: 'AGENT_HISTORY_INVALID_CURSOR' });
  const truncatedRead = adapter.readThread(src.id, t1.id);
  assert.equal(truncatedRead.items.length, 5);
  assert.equal(truncatedRead.coverage.status, 'partial');

  // Oversized chat_history.jsonl (> 16 MiB) is rejected
  fs.truncateSync(chatFile, 16 * 1024 * 1024 + 1);
  assert.throws(() => adapter.readThread(src.id, t1.id), { code: 'AGENT_HISTORY_SOURCE_TOO_LARGE' });
});

test('CodexHistoryService worker reads grok history safely within personal scope', async t => {
  const root = mkDir(t);
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const home = path.join(root, '.grok');
  const sid = '01a1-worker-0001';

  writeGrokSession(
    home,
    encodeURIComponent(proj),
    sid,
    {
      info: { id: sid, cwd: proj },
      session_summary: 'Worker check',
      created_at: '2026-11-20T10:00:00.000Z',
      updated_at: '2026-11-20T10:00:05.000Z',
      current_model_id: 'grok-4.7'
    },
    [
      { type: 'user', content: [{ type: 'text', text: '<user_query>\nWorker prompt\n</user_query>' }], prompt_index: 0 },
      { type: 'assistant', content: 'Worker reply', model_id: 'grok-4.7' }
    ]
  );

  let authChecks = 0;
  const service = new CodexHistoryService({
    homes: [{ runtime: 'grok', path: home, label: 'Grok' }],
    authorize: () => { authChecks += 1; }
  });
  t.after(() => service.close());

  const sources = await service.read({ spaceId: 'personal', scopeRevision: 1, action: 'sources' });
  assert.equal(sources.sources.length, 1);
  assert.equal(sources.sources[0].sourceType, 'grok');
  assert.equal(authChecks, 2);

  const threads = await service.read({ spaceId: 'personal', scopeRevision: 1, action: 'threads', sourceId: sources.sources[0].id });
  assert.equal(threads.total, 0);

  const projects = await service.read({ spaceId: 'personal', scopeRevision: 1, action: 'projects', sourceId: sources.sources[0].id });
  assert.equal(projects.projects.length, 1);

  const projThreads = await service.read({
    spaceId: 'personal',
    scopeRevision: 1,
    action: 'threads',
    sourceId: sources.sources[0].id,
    projectId: projects.projects[0].id
  });
  assert.equal(projThreads.items.length, 1);

  const detail = await service.read({
    spaceId: 'personal',
    scopeRevision: 1,
    action: 'thread',
    sourceId: sources.sources[0].id,
    threadId: projThreads.items[0].id
  });
  assert.deepEqual(detail.items.map(m => [m.kind, m.text]), [['user', 'Worker prompt'], ['assistant', 'Worker reply']]);
  assert.equal(detail.coverage.source, 'local-grok');
});
