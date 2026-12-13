'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { DatabaseSync } = require('node:sqlite');

const {
  scanLocalAgentHomesFallback,
  readProjectDistillationInputs,
} = require('../src/project-living-brief');
const { createBotKnowledge } = require('../src/bot-knowledge');
const { collectKnowledgeDocuments } = require('../src/bot-knowledge-import');
const { createMigrator, MAX_MESSAGES } = require('../src/agent-memory-migration');
const chatHandoffs = require('../src/chat-handoffs');
const botExchange = require('../src/bot-exchange');
const botDirectoryContext = require('../src/bot-directory-context');
const { buildBotDashboard } = require('../src/bot-dashboard');
const { LocalSessionInsights } = require('../src/local-session-insights');
const { createProjectCollaborationHost } = require('../src/project-collaboration-host');
const { createProjectSupervisorHost } = require('../src/project-supervisor-host');
const { providerViews, agentProjection } = require('../src/bot-health-views');
const { BotHealthCenter, scrub } = require('../src/bot-health-center');
const { BotHealthScheduler, planCycle } = require('../src/bot-health-scheduler');
const {
  createExternalMeetingManager,
  buildMeetingPrimer,
  extractUrls,
  formatMeetingRecap,
} = require('../src/external-meeting-session');
const { AppObservation } = require('../src/app-observation');
const {
  captureTaskWorkspace,
  compareTaskWorkspaces,
} = require('../src/task-workspace-change-evidence');

function makeTmpDir(t, prefix = 'swarm-w2-kc-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// =============================================================================
// KC-1: project-living-brief junk CWD filtering, SQLite/home secret redaction,
// descending rollout ordering, and non-string threadId guard
// =============================================================================
test('KC-1: living brief filters junk CWDs, redacts fallback titles, sorts rollouts newest-first, and guards non-string threadId', async t => {
  const root = makeTmpDir(t, 'kc1-brief-');
  const workspaceDir = path.join(root, 'workspace');
  const fakeHome = path.join(root, 'home');
  const validProject = path.join(root, 'projects', 'my-app');
  const benchProject = path.join(root, 'bot-benchmark-tmp', 'run1');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(validProject, { recursive: true });
  fs.mkdirSync(benchProject, { recursive: true });

  // Build fake <root>/home/.claude/projects with junk + benchmark + valid secret sessions
  const claudeDir = path.join(fakeHome, '.claude', 'projects', 'p1');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'sess-junk.jsonl'), JSON.stringify({
    type: 'user',
    cwd: '/Volumes/SanDisk',
    message: { content: 'Inspect bare volume root' },
  }) + '\n');
  fs.writeFileSync(path.join(claudeDir, 'sess-bench.jsonl'), JSON.stringify({
    type: 'user',
    cwd: benchProject,
    message: { content: 'Benchmark run prompt' },
  }) + '\n');
  fs.writeFileSync(path.join(claudeDir, 'sess-valid.jsonl'), JSON.stringify({
    type: 'user',
    cwd: validProject,
    message: { content: 'Fix auth header sk-proj-abcdefghijklmnopqrstuvwxyz123456 please' },
  }) + '\n');

  // Build fake <root>/home/.codex/state_5.sqlite with junk + valid secret title, plus >200 rollout files
  const codexHome = path.join(fakeHome, '.codex');
  const sessionsDir = path.join(codexHome, 'sessions', '2026', '11', '24');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const sqliteRollout = path.join(codexHome, 'sessions', 'rollout-sqlite-fallback.jsonl');
  fs.writeFileSync(sqliteRollout, JSON.stringify({
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SQLite fallback turn' }] },
  }) + '\n');
  const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  db.exec(`
    CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER);
    INSERT INTO _sqlx_migrations VALUES(61,1);
    CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
    CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER);
  `);
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('thr-junk-home', sqliteRollout, null, 'Home dir thread', 'Home dir thread', 1, 2000, 'gpt-5', 'openai', os.homedir(), 'cli', 'legacy', 0);
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('thr-valid-secret', sqliteRollout, null, 'Deploy with ghp_' + '1234567890abcdef1234567890abcdef1234', 'Deploy', 1, 3000, 'gpt-5', 'openai', validProject, 'cli', 'legacy', 0);
  db.close();

  // Create 205 rollout files: 000..203 are older, 204 is newest and should survive the 200-file cap
  for (let i = 0; i < 205; i++) {
    const num = String(i).padStart(3, '0');
    const isNewest = i === 204;
    const filename = isNewest ? 'rollout-2026-11-24-zzz-newest.jsonl' : `rollout-2026-01-01-${num}.jsonl`;
    const threadId = isNewest ? 'codex-newest-thread' : `codex-old-${num}`;
    fs.writeFileSync(path.join(sessionsDir, filename), [
      JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: validProject } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: isNewest ? 'NEWEST_ROLLOUT_MARKER' : 'old msg' }] } }),
    ].join('\n') + '\n');
  }

  const fakeWorkspace = {
    dir: workspaceDir,
    read: () => ({ id: 'proj-1', name: 'My App' }),
    projectRoots: () => ['root-1'],
    root: () => ({ id: 'root-1', hostId: 'local', canonicalPath: validProject }),
  };

  // Scan with sibling home discovery: junk CWDs must be filtered, titles redacted, newest rollout kept
  const scanned = scanLocalAgentHomesFallback({
    workspace: fakeWorkspace,
    rootPaths: new Set([validProject, '/Volumes/SanDisk', benchProject, os.homedir()]),
    includeAllProjects: true,
  });
  const scannedDump = JSON.stringify(scanned);
  assert.ok(!scanned.some(s => s.cwd === '/Volumes/SanDisk'), 'bare volume must be filtered out');
  assert.ok(!scanned.some(s => s.cwd === benchProject), 'bot-benchmark-tmp must be filtered out');
  assert.ok(!scanned.some(s => s.cwd === os.homedir()), 'exact $HOME must be filtered out');
  assert.ok(!scannedDump.includes('sk-proj-'), 'Claude fallback title must redact secret');
  assert.ok(!scannedDump.includes('ghp_1234567890abcdef'), 'state_5.sqlite fallback title must redact secret');
  assert.ok(scanned.some(s => s.nativeId === 'codex-newest-thread' && s.userSnippet?.includes('NEWEST_ROLLOUT_MARKER')),
    'newest rollout must survive 200-file cap via descending sort');
  assert.ok(scanned.some(s => s.nativeId === 'thr-valid-secret'), 'valid state_5.sqlite thread should be included');

  // Verify readProjectDistillationInputs guards non-string threadId and redacts pre-populated snippets
  const distilled = await readProjectDistillationInputs({
    workspace: fakeWorkspace,
    projectConversationService: {
      listProjectSessions: async () => ({
        sessions: [
          { threadId: 12345, title: 'Numeric ID', userSnippet: 'bad threadId', assistantSnippet: 'ok' },
          { threadId: null, title: 'Null ID', userSnippet: 'null threadId', assistantSnippet: 'ok' },
          {
            threadId: 'agent:codex:thread:codex-newest-thread',
            title: 'Newest',
            userSnippet: 'Check key AIzaSyD1234567890abcdef1234567890abcdef',
            assistantSnippet: 'Done',
          },
        ],
      }),
    },
    spaceId: 'personal',
    scopeRevision: 1,
    projectId: 'proj-1',
  });
  const distilledDump = JSON.stringify(distilled);
  assert.ok(!distilledDump.includes('AIzaSyD1234567890abcdef'), 'pre-populated userSnippet secret must be redacted');
  assert.ok(!distilledDump.includes('ghp_1234567890abcdef'), 'fallback SQLite secret must stay redacted');
});

// =============================================================================
// KC-2 & KC-3: bot-knowledge secret rejection, FTS purge on withdraw,
// importRevision preservation, CAS inside transaction, and bot-knowledge-import
// blocked roots & SKIP_DIR_NAMES
// =============================================================================
test('KC-2 & KC-3: bot-knowledge rejects expanded secrets, purges FTS on withdraw without bumping importRevision, and enforces CAS', t => {
  const dir = makeTmpDir(t, 'kc23-bk-');
  const dbPath = path.join(dir, 'knowledge.db');
  const kb = createBotKnowledge({ file: dbPath });
  t.after(() => kb.close());

  const scope = { spaceId: 'space-kc23', botId: 'bot-kc23' };
  const secretPayloads = [
    'token sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    'google key AIzaSyD1234567890abcdef1234567890abcdef',
    'github token ghp_' + '1234567890abcdef1234567890abcdef1234',
    'slack token xoxb-1234567890-1234567890-abcdef123456',
    'aws key AKIAIOSFODNN7EXAMPLE',
    'auth Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'header x-api-key: supersecretvalue1234',
    'config password=mySecretPassword123',
    '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----',
  ];
  for (const body of secretPayloads) {
    assert.throws(
      () => kb.command(scope, {
        action: 'save',
        library: 'bot',
        kind: 'knowledge',
        title: 'Note',
        body,
        source: 'user',
        status: 'published',
      }),
      err => err.code === 'INVALID_ARGUMENT' && /Secret/i.test(err.message),
      `Expected secret rejection for: ${body.slice(0, 30)}`
    );
  }

  // Redacted placeholder is still accepted
  const savedRes = kb.command(scope, {
    action: 'save',
    library: 'bot',
    kind: 'knowledge',
    title: 'Architecture Doc',
    body: 'Token was replaced with [REDACTED] and unique keyword ZEPHYR_UNIQUE_TOKEN_99.',
    source: 'user',
    status: 'published',
  });
  const saved = savedRes.entry;
  assert.ok(saved.id);
  const revBefore = kb.importRevision(scope);

  // Confirm entry is indexed in FTS
  const foundBefore = kb.context(scope, { query: 'ZEPHYR_UNIQUE_TOKEN_99' });
  assert.equal(foundBefore.length, 1);

  // Stale expectedRevision fails CAS inside transaction
  assert.throws(
    () => kb.command(scope, { action: 'withdraw', id: saved.id, expectedRevision: saved.revision + 99 }),
    err => err.code === 'REVISION_CONFLICT'
  );

  // Valid withdraw removes FTS index rows and does NOT bump importRevision
  const withdrawnRes = kb.command(scope, { action: 'withdraw', id: saved.id, expectedRevision: saved.revision });
  assert.equal(withdrawnRes.entry.status, 'draft');
  assert.equal(kb.importRevision(scope), revBefore, 'withdraw must not bump knowledge_import_revisions');
  const foundAfter = kb.context(scope, { query: 'ZEPHYR_UNIQUE_TOKEN_99' });
  assert.equal(foundAfter.length, 0, 'withdrawn entry must not match context()');

  const rawDb = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => rawDb.close());
  const ftsHits = rawDb.prepare(`SELECT count(*) AS c FROM knowledge_fts WHERE knowledge_fts MATCH 'ZEPHYR_UNIQUE_TOKEN_99'`).get();
  assert.equal(ftsHits.c, 0, 'knowledge_fts must have zero orphaned rows after withdraw');

  // styleSave CAS conflict check
  const style1 = kb.command(scope, { action: 'style-save', value: 'Concise technical style.', expectedRevision: 0 }).style;
  assert.throws(
    () => kb.command(scope, { action: 'style-save', value: 'Updated.', expectedRevision: style1.revision + 5 }),
    err => err.code === 'REVISION_CONFLICT'
  );
});

test('KC-2: bot-knowledge-import skips secret files, junk subdirs (node_modules/dist/benchmark), and blocked roots', async t => {
  const dir = makeTmpDir(t, 'kc2-import-');
  fs.writeFileSync(path.join(dir, 'safe.md'), '# Safe Overview\nThis is safe documentation content for import.\n');
  fs.writeFileSync(path.join(dir, 'secret-ghp.md'), '# Secret Section\nUse ghp_' + '1234567890abcdef1234567890abcdef1234 to push.\n');
  fs.writeFileSync(path.join(dir, 'secret-pem.md'), '# Header Only PEM\n-----BEGIN OPENSSH ' + 'PRIVATE KEY-----\n');
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'readme.md'), '# Dep\nIgnore me');
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist', 'out.md'), '# Dist\nIgnore me');
  fs.mkdirSync(path.join(dir, 'bot-benchmark-tmp'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bot-benchmark-tmp', 'bench.md'), '# Bench\nIgnore me');

  const res = await collectKnowledgeDocuments({ selectedPaths: [dir], directory: true });
  assert.equal(res.documents.length, 1);
  assert.equal(res.documents[0].title, 'safe.md');
  assert.ok(!JSON.stringify(res.documents).includes('ghp_1234567890'));
  assert.ok(!JSON.stringify(res.documents).includes('BEGIN OPENSSH PRIVATE KEY'));
  assert.ok(res.skipped.some(s => s.reason === 'secret' && s.file.includes('secret-ghp.md')));
  assert.ok(res.skipped.some(s => s.reason === 'secret' && s.file.includes('secret-pem.md')));
  assert.ok(res.skipped.some(s => s.reason === 'unsupported' && s.file.includes('node_modules')));
  assert.ok(res.skipped.some(s => s.reason === 'unsupported' && s.file.includes('dist')));
  assert.ok(res.skipped.some(s => s.reason === 'unsupported' && s.file.includes('bot-benchmark-tmp')));

  // Blocked roots must be skipped as unsupported without traversing
  const blockedRes = await collectKnowledgeDocuments({
    selectedPaths: ['/', '/Volumes', '/Volumes/SanDisk', os.homedir(), os.tmpdir(), '/System'],
    directory: true,
  });
  assert.equal(blockedRes.documents.length, 0);
  assert.equal(blockedRes.skipped.length, 6);
  assert.ok(blockedRes.skipped.every(s => s.reason === 'unsupported'));
});

// =============================================================================
// KC-4: agent-memory-migration error isolation, symlink rejection, resetCache,
// partial MESSAGE_LIMIT coverage, and additive redaction count
// =============================================================================
test('KC-4: agent-memory-migration isolates unreadable Grok dir, corrupt roster blobs, symlink blobs, partial coverage & redaction sums', t => {
  const dir = makeTmpDir(t, 'kc4-mig-');

  // 1) Unreadable Grok store directory must NOT throw in sources()
  const lockedDir = path.join(dir, 'locked-grok');
  fs.mkdirSync(lockedDir, { recursive: true });
  fs.chmodSync(lockedDir, 0o000);
  try {
    const migLocked = createMigrator({ grokStore: lockedDir, homes: [], magpieIndexPath: false });
    const srcLocked = migLocked.sources();
    const grokInfo = srcLocked.sources.find(s => s.id === 'grok-bot');
    assert.ok(grokInfo);
    assert.equal(grokInfo.status, 'unavailable');
    assert.ok(srcLocked.warnings.length > 0, 'unreadable Grok store must emit a warning');
  } finally {
    fs.chmodSync(lockedDir, 0o700);
  }

  // 2) Corrupt sibling roster blob & symlinked blob must not break valid Grok discovery, and resetCache clears roster
  const grokDir = path.join(dir, 'grok-store');
  fs.mkdirSync(grokDir, { recursive: true });
  const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const makeKey = key => {
    const bytes = Buffer.from(key, 'utf8');
    let bits = 0, buffer = 0, out = '';
    for (const byte of bytes) {
      buffer = (buffer << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        bits -= 5;
        out += BASE32[(buffer >>> bits) & 31];
      }
    }
    if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
    return out;
  };
  // Corrupt roster blob (alphabetically first)
  fs.writeFileSync(path.join(grokDir, makeKey('a.roster.last-roster') + '.blob'), '{NOT_JSON');
  // Valid roster blob
  fs.writeFileSync(path.join(grokDir, makeKey('z.roster.last-roster') + '.blob'), JSON.stringify({
    value: { rows: [{ id: 'bot-a', name: 'Alpha' }] },
  }));
  // Valid transcript blob
  fs.writeFileSync(path.join(grokDir, makeKey('u.transcript.replicas.bot-a') + '.blob'), JSON.stringify({
    value: { entries: [{ kind: 'message', role: 'user', content: 'hello alpha', timestampMs: 1000, seq: 1 }] },
  }));
  // Symlinked transcript blob (must be ignored)
  const outsideFile = path.join(dir, 'outside.json');
  fs.writeFileSync(outsideFile, JSON.stringify({
    value: { entries: [{ kind: 'message', role: 'user', content: 'SECRET_OUTSIDE', timestampMs: 2000, seq: 1 }] },
  }));
  fs.symlinkSync(outsideFile, path.join(grokDir, makeKey('u.transcript.replicas.symlink-bot') + '.blob'));

  const mig = createMigrator({ grokStore: grokDir, homes: [], magpieIndexPath: false });
  const listed1 = mig.sessions('grok-bot');
  assert.equal(listed1.sessions.length, 1);
  assert.equal(listed1.sessions[0].title, 'Alpha');

  // Update roster on disk and verify resetCache() refreshes cached roster
  fs.writeFileSync(path.join(grokDir, makeKey('z.roster.last-roster') + '.blob'), JSON.stringify({
    value: { rows: [{ id: 'bot-a', name: 'AlphaRenamed' }] },
  }));
  mig.resetCache();
  const listed2 = mig.sessions('grok-bot');
  assert.equal(listed2.sessions[0].title, 'AlphaRenamed');

  // 3) Paginated Claude JSONL (> MAX_MESSAGES) reports coverage.status === 'partial', reason === 'MESSAGE_LIMIT'
  // and convert() sums upstream message.redactions + local redactions
  const claudeHome = path.join(dir, 'claude-home');
  const sessDir = path.join(claudeHome, 'projects', 'owned');
  const projDir = path.join(dir, 'real-proj');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  const lines = [];
  for (let i = 0; i < MAX_MESSAGES + 10; i++) {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    lines.push(JSON.stringify({
      type: role,
      uuid: `msg-${i}`,
      sessionId: 'big-claude-1',
      cwd: projDir,
      timestamp: Date.UTC(2026, 10, 24, 1, 0, 0) + i * 1000,
      message: {
        role,
        content: [{ type: 'text', text: i === 0 ? 'Debug token sk-proj-abcdefghijklmnopqrstuvwxyz123456' : `turn-${i}` }],
      },
    }));
  }
  fs.writeFileSync(path.join(sessDir, 'big-claude-1.jsonl'), lines.join('\n') + '\n');

  const migClaude = createMigrator({
    grokStore: path.join(dir, 'no-grok'),
    homes: [{ runtime: 'claude', path: claudeHome }],
    magpieIndexPath: false,
  });
  const claudeSources = migClaude.sources().sources.filter(s => s.id !== 'grok-bot');
  assert.ok(claudeSources.length >= 1, 'claude source should be discovered');
  const claudeId = claudeSources[0].id;
  const claudeSessions = migClaude.sessions(claudeId).sessions;
  assert.equal(claudeSessions.length, 1);
  const readRes = migClaude.read(claudeId, claudeSessions[0].id);
  assert.equal(readRes.messages.length, MAX_MESSAGES);
  assert.equal(readRes.coverage.status, 'partial');
  assert.equal(readRes.coverage.reason, 'MESSAGE_LIMIT');

  // Verify additive redactions in convert() (upstream + local)
  const converted = migClaude.convert({
    sourceId: claudeId,
    sessionId: 'sess-x',
    messages: [
      { role: 'user', text: 'Has sk-proj-abcdefghijklmnopqrstuvwxyz123456', redactions: 2, ts: 1000 },
      { role: 'assistant', text: 'Clean text', redactions: 3, ts: 2000 },
    ],
  });
  assert.equal(converted.redactions, 6, 'convert() must sum upstream redactions (2+3) and local hits (1)');
});

// =============================================================================
// KC-5: chat-handoffs completionStatus classification & bot-exchange redaction
// =============================================================================
test('KC-5: chat-handoffs routes done+unknown/unmet to feedback; bot-exchange redacts task payloads', () => {
  const bots = [{ id: 'lead', name: 'Lead' }, { id: 'worker', name: 'Worker' }];
  const tasks = [
    { id: 't1', dispatchSource: 'bot', delegatorBotId: 'lead', botId: 'worker', status: 'done', completionStatus: 'unknown', instruction: 'Run check', createdAt: 100, endedAt: 150 },
    { id: 't2', dispatchSource: 'bot', delegatorBotId: 'lead', botId: 'worker', status: 'done', completionStatus: 'unmet', instruction: 'Run check 2', createdAt: 200, endedAt: 250 },
    { id: 't3', dispatchSource: 'bot', delegatorBotId: 'lead', botId: 'worker', status: 'done', completionStatus: 'confirmed', instruction: 'Run check 3', createdAt: 300, endedAt: 350 },
  ];
  const groups = chatHandoffs.project({ context: 'personal', botId: 'lead', bots, tasks });
  const outcomeDir = taskId => groups.find(g => g.direction !== 'sent' && g.taskIds.includes(taskId))?.direction;
  assert.equal(outcomeDir('t1'), 'feedback', 'done + completionStatus=unknown must route to feedback');
  assert.equal(outcomeDir('t2'), 'feedback', 'done + completionStatus=unmet must route to feedback');
  assert.equal(outcomeDir('t3'), 'returned', 'done + completionStatus=confirmed must route to returned');

  const ex = botExchange.read({
    context: 'personal',
    botId: 'lead',
    peerId: 'worker',
    bots,
    tasks: [{
      id: 'tx-1',
      dispatchSource: 'bot',
      delegatorBotId: 'lead',
      botId: 'worker',
      status: 'failed',
      instruction: 'Call API with sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      output: 'Response contained ghp_' + '1234567890abcdef1234567890abcdef1234',
      error: 'Failed with AIzaSyD1234567890abcdef1234567890abcdef',
      resultError: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      createdAt: 500,
      endedAt: 550,
    }],
  });
  assert.equal(ex.ok, true);
  const dump = JSON.stringify(ex);
  assert.ok(!dump.includes('sk-proj-'), 'instruction secret must be redacted');
  assert.ok(!dump.includes('ghp_1234567890'), 'output secret must be redacted');
  assert.ok(!dump.includes('AIzaSyD1234567890'), 'error secret must be redacted');
  assert.ok(!dump.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), 'resultError JWT must be redacted');
});

// =============================================================================
// KC-6: bot-directory-context & bot-dashboard expanded secret patterns
// =============================================================================
test('KC-6: bot-directory-context and bot-dashboard drop modern secret tokens while keeping normal labels', () => {
  const secrets = [
    'ghp_' + '1234567890abcdef1234567890abcdef1234',
    'github_pat_1234567890abcdef1234567890',
    'AIzaSyD1234567890abcdef1234567890abcdef',
    'AKIAIOSFODNN7EXAMPLE',
    'xoxb-1234567890-1234567890-abcdef123456',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'Basic dXNlcjpwYXNzMTIzNDU2',
    '-----BEGIN RSA ' + 'PRIVATE KEY-----',
    'api_key=supersecretvalue999',
  ];
  const bots = secrets.map((secret, i) => ({
    id: `bot-${i}`,
    name: `Bot ${secret}`,
    role: `Role ${secret}`,
    persona: `Persona ${secret}`,
  }));
  const cleanBot = { id: 'bot-clean', name: '前端架构师', role: '代码审查', persona: '负责界面性能优化' };
  bots.push(cleanBot);

  const dirCtx = botDirectoryContext.build(cleanBot, { directory: { bots, primaryBotId: 'bot-clean' } });
  const dirDump = JSON.stringify(dirCtx);
  for (const s of secrets) {
    assert.ok(!dirDump.includes(s), `bot-directory-context leaked: ${s.slice(0, 20)}`);
  }
  const dirCtxOther = botDirectoryContext.build(bots[0], { directory: { bots, primaryBotId: 'bot-clean' } });
  assert.ok(JSON.stringify(dirCtxOther).includes('前端架构师'));

  const dash = buildBotDashboard({
    state: { primaryBotId: 'bot-clean', bots },
    activity: { status: 'ready', records: [] },
    now: Date.now(),
  });
  assert.equal(dash.ok, true);
  const dashDump = JSON.stringify(dash);
  for (const s of secrets) {
    assert.ok(!dashDump.includes(s), `bot-dashboard leaked: ${s.slice(0, 20)}`);
  }
  assert.ok(dashDump.includes('前端架构师'));
});

// =============================================================================
// KC-7: local-session-insights title redaction & surrogate-safe slicing
// =============================================================================
test('KC-7: LocalSessionInsights redacts secrets in titles and slices without splitting surrogate pairs', t => {
  const dir = makeTmpDir(t, 'kc7-lsi-');
  const sourceId = 'codex-source-' + 'a'.repeat(32);
  const conn = { id: 'grant-1', sourceId, available: true };
  const agentConnections = {
    dataDir: dir,
    snapshot: () => ({ managed: true, connections: [conn] }),
    scope: () => ({ ok: true }),
    verifyScope: () => {},
  };
  const lsi = new LocalSessionInsights({ userData: dir, agentConnections });

  const emojiPad = '😀'.repeat(75);
  const bundle = {
    schema: 'botstudio.local-session-insights/1',
    sourceId,
    analyzedAt: '2026-11-24T06:00:00.000Z',
    sessions: [
      { nativeId: 's-clean', title: 'Normal refactoring session', clusterId: 'c1', userTurns: 2, assistantTurns: 2, informativeTurns: 2 },
      { nativeId: 's-secret', title: 'Debug sk-proj-abcdefghijklmnopqrstuvwxyz123456 and xai-1234567890abcdef', clusterId: 'c1', userTurns: 1, assistantTurns: 1, informativeTurns: 1 },
      { nativeId: 's-emoji', title: `sk-1234567890 ${emojiPad}`.slice(0, 160), clusterId: 'c1', userTurns: 1, assistantTurns: 1, informativeTurns: 1 },
    ],
    edges: [],
  };

  const bundlePath = path.join(dir, 'in.json');
  fs.writeFileSync(bundlePath, JSON.stringify(bundle));
  const inspected = lsi.inspect(bundlePath);
  assert.equal(inspected.sessions[0].title, 'Normal refactoring session');
  assert.ok(!inspected.sessions[1].title.includes('sk-proj-'));
  assert.ok(!inspected.sessions[1].title.includes('xai-1234567890'));
  assert.ok(inspected.sessions[2].title.isWellFormed(), 'redacted+sliced emoji title must remain well-formed');
  assert.ok(inspected.sessions[2].title.length <= 160);

  const installed = lsi.install(bundle, 'grant-1');
  assert.ok(!JSON.stringify(installed).includes('sk-proj-'));
  const readBack = lsi.read();
  assert.equal(readBack.sessions[0].title, 'Normal refactoring session');
  assert.ok(!JSON.stringify(readBack).includes('sk-proj-'));
});

// =============================================================================
// KC-8: project-collaboration-host clears teamPending on rejection & awaits close
// =============================================================================
test('KC-8: project-collaboration-host clears isBusy after getTeamAsync failure and drains in-flight init on close()', async () => {
  let attempt = 0;
  let capturedPorts = null;
  let resolveSecond;
  let closedTeam = false;
  const host = createProjectCollaborationHost({
    getWorkspace: async () => ({ selection: () => ({ bots: [] }), read: () => ({}) }),
    getTeamAsync: async () => {
      attempt++;
      if (attempt === 1) throw new Error('team init transient failure');
      return new Promise(resolve => {
        resolveSecond = () => resolve({
          isBusy: () => false,
          policyChanged() {},
          async close() { closedTeam = true; return { ok: true }; },
        });
      });
    },
    assertOpen: () => {},
    createBridge: ports => {
      capturedPorts = ports;
      return {
        enabled: true,
        setEnabled: async () => ({ ok: true }),
        call: async () => ({ ok: true }),
        dispose() {},
      };
    },
  });

  await host.enable(true);
  await assert.rejects(() => capturedPorts.getTeamAsync({}), /transient failure/);
  assert.equal(host.isBusy(), false, 'isBusy() must reset to false when getTeamAsync rejects');

  const pendingInit = capturedPorts.getTeamAsync({});
  assert.equal(host.isBusy(), true);
  const closing = host.close();
  resolveSecond();
  await pendingInit;
  await closing;
  assert.equal(closedTeam, true, 'close() must await in-flight getTeamAsync and close the team');
  assert.equal(host.isBusy(), false);
});

// =============================================================================
// KC-9: project-supervisor-host guards null/array/non-string taskId in assess()
// and undefined getState() in supervisor()
// =============================================================================
test('KC-9: project-supervisor-host rejects JSON null/array/non-string taskId with PW_INVALID_ASSESSMENT and handles undefined getState', async () => {
  const bot = {
    id: 'sup-1',
    supervisionEnabled: true,
    toolsEnabled: true,
    providerId: 'p1',
    model: 'm1',
    executionLocation: 'local',
    permissionRevision: 1,
  };
  const project = { id: 'proj-1', sourceRef: null };
  const workspace = {
    selection: () => ({ bots: [bot] }),
    read: (_spaceId, type) => (type === 'Project' ? project : { id: 'task-1', primaryProjectId: 'proj-1', goal: 'g', acceptanceCriteria: 'a', ownerBotRef: { id: 'ref-sup-1' }, revision: 1 }),
    botReference: (_spaceId, id) => ({ id: 'ref-' + id }),
    getBot: () => bot,
    repository: {
      queryRelations: () => [],
      listEntities: () => [],
    },
  };
  const team = {
    workspace,
    team: { executionPolicy: () => ({ allow: true }) },
    state: () => ({ bots: [{ botId: 'sup-1' }], allowedScope: {} }),
    ctx: () => ({}),
    grant: async () => ({ ok: true }),
  };

  let llmText = 'null';
  const host = createProjectSupervisorHost({
    getWorkspace: async () => workspace,
    getProjectCollaboration: async () => ({ call: async () => ({ ok: true }) }),
    getTeamAsync: async () => team,
    getState: () => undefined,
    getApi: () => ({ apiKey: 'k-test', model: 'm1' }),
    chatOnce: async () => ({ text: llmText }),
  });

  // In non-personal space with getState() === undefined, authorityBot is null -> supervisorEligible is false (no TypeError)
  const wsOpts = await host.options({ spaceId: 'org-1', projectId: 'proj-1' });
  assert.equal(wsOpts.bots[0].supervisorEligible, false);

  // In personal space with getState() === undefined, falls back to bot and succeeds
  const personalOpts = await host.options({ spaceId: 'personal', projectId: 'proj-1' });
  assert.equal(personalOpts.bots[0].supervisorEligible, true);

  const watch = await host.prepareCreate({ spaceId: 'personal', projectId: 'proj-1', supervisorBotId: 'sup-1', mode: 'observe' });

  for (const badResponse of [
    'null',
    '[]',
    JSON.stringify({ action: 'advance_approved_step', taskId: 12345 }),
    JSON.stringify({ action: 'advance_approved_step', taskId: '   ' }),
    JSON.stringify({ action: 'advance_approved_step', taskId: { id: 'x' } }),
  ]) {
    llmText = badResponse;
    await assert.rejects(
      () => host.assess(watch, { tasks: [] }),
      err => err.code === 'PW_INVALID_ASSESSMENT',
      `Expected PW_INVALID_ASSESSMENT for ${badResponse}`
    );
  }

  llmText = JSON.stringify({ action: 'wait', taskId: null, message: 'Still running' });
  const okRes = await host.assess(watch, { tasks: [] });
  assert.equal(okRes.action, 'wait');
  assert.equal(okRes.taskId, undefined);
});

// =============================================================================
// KC-10: bot-health-views skips external bots with stale providerId, trims
// profile.model, and isolates throwing historyFor in agentProjection
// =============================================================================
test('KC-10: bot-health-views excludes external bots from providerViews, trims profile.model, and catches throwing historyFor', () => {
  const views = providerViews({
    profiles: [{ id: 'prof-1', name: 'DeepSeek', model: '  deepseek-chat  ', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-test' }],
    bots: [
      { id: 'bot-api', name: 'API Bot', providerId: 'prof-1', model: 'deepseek-chat' },
      { id: 'bot-codex', name: 'Codex Bot', providerId: 'prof-1', model: 'deepseek-chat', agent: { id: 'codex' } },
    ],
    describe: bot => (bot.id === 'bot-codex'
      ? { external: true, harness: 'agent:codex', identity: null }
      : { external: false, identity: { providerId: 'prof-1', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', apiKey: 'sk-test' } }),
    inspect: () => ({ status: 'healthy', overall: 'healthy', score: 100, identityKey: 'id-1' }),
  });
  assert.equal(views.length, 1);
  assert.deepEqual(views[0].usedBy.map(u => u.botId), ['bot-api'], 'external bot with stale providerId must not appear in usedBy');
  assert.equal(views[0].models.length, 1, 'whitespace-padded profile.model must not duplicate trimmed model');
  assert.equal(views[0].models[0].model, 'deepseek-chat');

  const projected = agentProjection({
    rows: [{
      id: 'bot-api',
      name: 'API Bot',
      harness: 'llm-api',
      overall: 'healthy',
      score: 100,
      layers: { model: { status: 'healthy' }, binding: { status: 'healthy' }, harness: { status: 'healthy' } },
      layerIdentityKeys: { model: 'm1', binding: 'b1', harness: 'h1' },
    }],
    history: () => { throw new Error('corrupt history reader'); },
  });
  assert.equal(projected.length, 1);
  assert.equal(projected[0].botId, 'bot-api');
  assert.ok(projected[0].layers && projected[0].layers.model, 'throwing historyFor must not crash agentProjection');
});

// =============================================================================
// KC-11: bot-health-center expanded scrub, rows() describe isolation & detailCode
// =============================================================================
test('KC-11: bot-health-center scrubs expanded secret formats, isolates throwing describe(bot), and populates detailCode', t => {
  const dir = makeTmpDir(t, 'kc11-hc-');
  const scrubbed = scrub(
    'err AIzaSyD1234567890abcdef1234567890abcdef ghp_' + '1234567890abcdef1234567890abcdef1234 ' +
    'AKIAIOSFODNN7EXAMPLE Basic dXNlcjpwYXNzMTIzNDU2 -----BEGIN ' + 'PRIVATE KEY-----'
  );
  assert.ok(!scrubbed.includes('AIzaSyD'));
  assert.ok(!scrubbed.includes('ghp_1234567890'));
  assert.ok(!scrubbed.includes('AKIAIOSFODNN7EXAMPLE'));
  assert.ok(!scrubbed.includes('dXNlcjpwYXNzMTIzNDU2'));
  assert.ok(!scrubbed.includes('BEGIN PRIVATE KEY'));

  const center = new BotHealthCenter(dir);
  const rows = center.rows(
    [
      { id: 'bot-bad', name: 'Bad' },
      { id: 'bot-null', name: 'Null' },
      { id: 'bot-ok', name: 'Good' },
    ],
    bot => {
      if (bot.id === 'bot-bad') throw new Error('corrupt bot record');
      if (bot.id === 'bot-null') return null;
      return {
        external: false,
        harness: 'llm-api',
        configured: true,
        identity: { providerId: 'p1', baseUrl: 'https://api.example.test/v1', model: 'm1', apiKey: 'sk-1234567890abcdef123456' },
      };
    }
  );
  assert.equal(rows.length, 3);
  const byId = Object.fromEntries(rows.map(r => [r.id, r]));
  assert.equal(byId['bot-bad'].layers.model.detailCode, 'describe_failed');
  assert.equal(byId['bot-null'].layers.model.detailCode, 'describe_failed');
  assert.equal(byId['bot-ok'].id, 'bot-ok');
  assert.equal(typeof byId['bot-ok'].detailCode, 'string');
});

// =============================================================================
// KC-12: bot-health-scheduler future checkedAt re-probe, backoff preservation,
// stale request ledger pruning, and error scrubbing
// =============================================================================
test('KC-12: bot-health-scheduler re-probes clock-skewed checkedAt, preserves future backoff, prunes old settled requests, and scrubs errors', async t => {
  const dir = makeTmpDir(t, 'kc12-sched-');
  const now = Date.UTC(2026, 10, 24, 12, 0, 0);

  // 1) planCycle: clock-skewed checkedAt > now must still be planned; future attempts[botId] backoff must still be respected
  const plan = planCycle({
    now,
    config: { enabled: true, intervalMinutes: 60, minGapMinutes: 60, maxPerCycle: 5, dailyBudget: 10, concurrency: 1, backoffBaseMinutes: 15, backoffMaxMinutes: 240 },
    spentToday: 0,
    attempts: {
      'bot-backoff': now + 30 * 60 * 1000,
    },
    rows: [
      { id: 'bot-skew', external: false, identityKey: 'a'.repeat(64), status: 'healthy', checkedAt: now + 365 * 24 * 60 * 60 * 1000 },
      { id: 'bot-backoff', external: false, identityKey: 'b'.repeat(64), status: 'unhealthy', checkedAt: now - 120 * 60 * 1000 },
    ],
  });
  assert.deepEqual(plan.picked.map(p => p.botId), ['bot-skew'], 'future checkedAt must be re-probed while future attempts backoff stays skipped');

  // 2) Pre-seed scheduler state with prior-day sent/released/unknown requests and verify pruning on rollDay/tick
  const crypto = require('node:crypto');
  const file = path.join(dir, 'bot-health-scheduler.json');
  const prevDay = '2026-11-21';
  const curDay = '2026-11-24';
  const reqOldSent = '1'.repeat(32);
  const reqOldReleased = '2'.repeat(32);
  const reqOldUnknown = '3'.repeat(32);
  const reqTodaySent = '4'.repeat(32);
  const profileKey = crypto.createHash('sha256').update(dir).digest('hex');
  const seed = {
    version: 3,
    config: { enabled: true, intervalMinutes: 60, minGapMinutes: 60, maxPerCycle: 2, dailyBudget: 6, concurrency: 1, backoffBaseMinutes: 15, backoffMaxMinutes: 240 },
    state: {
      dayKey: prevDay,
      spentToday: 2,
      requests: {
        [reqOldSent]: { status: 'sent', dayKey: prevDay, botId: 'b1', at: now - 86400000 * 3 },
        [reqOldReleased]: { status: 'released', dayKey: prevDay, botId: 'b1', at: now - 86400000 * 3 },
        [reqOldUnknown]: { status: 'unknown', dayKey: prevDay, botId: 'b1', at: now - 86400000 * 3 },
        [reqTodaySent]: { status: 'sent', dayKey: curDay, botId: 'b1', at: now - 1000 },
      },
      attempts: {},
      failures: {},
      nextRunAt: now - 1000,
      lastRunAt: now - 86400000 * 3,
      lastSummary: null,
    },
    session: { status: 'clean', profileKey, grantRevision: 1 },
  };
  fs.writeFileSync(file, JSON.stringify(seed));

  const sched = new BotHealthScheduler({
    dir,
    now: () => now,
    listBots: async () => [{ id: 'b1', external: false, identityKey: 'c'.repeat(64), status: 'unchecked', checkedAt: 0 }],
    checkBot: async () => {
      throw new Error('Upstream rejected sk-proj-abcdefghijklmnopqrstuvwxyz123456 with 500');
    },
  });

  try {
    await sched.ready;
    // Also insert an in-memory reserved prior-day request to verify reserved is NEVER pruned
    const reqOldReserved = '5'.repeat(32);
    sched.state.requests[reqOldReserved] = { status: 'reserved', dayKey: prevDay, botId: 'b1', at: now - 86400000 * 3 };
    await sched.start();
    await sched.tick();
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    const reqs = persisted.state.requests || {};
    assert.equal(reqs[reqOldSent], undefined, 'prior-day sent request must be pruned');
    assert.equal(reqs[reqOldReleased], undefined, 'prior-day released request must be pruned');
    assert.ok(reqs[reqOldReserved], 'prior-day reserved request MUST be preserved');
    assert.ok(reqs[reqOldUnknown], 'prior-day unknown request MUST be preserved');
    assert.ok(reqs[reqTodaySent], 'current-day sent request must be preserved');
    const summaryDump = JSON.stringify(persisted.state.lastSummary || {});
    assert.ok(!summaryDump.includes('sk-proj-'), 'thrown error secret must be scrubbed before persisting lastSummary');
  } finally {
    await sched.dispose();
  }
});

// =============================================================================
// KC-13: external-meeting-session redaction, start/stop races, fresh getState
// after async Ark summary, and safe playbook loading
// =============================================================================
test('KC-13: external-meeting-session redacts secrets/URLs, serializes start/stop, preserves concurrent state on stop, and validates playbooks', async t => {
  const dir = makeTmpDir(t, 'kc13-mtg-');

  const { primer } = buildMeetingPrimer({
    name: '小助',
    persona: 'Key is sk-proj-abcdefghijklmnopqrstuvwxyz123456 and -----BEGIN OPENSSH ' + 'PRIVATE KEY-----',
    importedContexts: [{ title: 'Ref', text: 'Use ghp_' + '1234567890abcdef1234567890abcdef1234' }],
  }, 'Agenda AIzaSyD1234567890abcdef1234567890abcdef');
  assert.ok(!primer.includes('sk-proj-'));
  assert.ok(!primer.includes('BEGIN OPENSSH PRIVATE KEY'));
  assert.ok(!primer.includes('ghp_1234567890'));
  assert.ok(!primer.includes('AIzaSyD1234567890'));

  const urls = extractUrls('See https://alice:topsecret@docs.example.com/p?token=secretval&page=2#access_token=hashsecret');
  assert.equal(urls.length, 1);
  assert.ok(!urls[0].includes('alice:topsecret'));
  assert.ok(!urls[0].includes('secretval'));
  assert.ok(!urls[0].includes('hashsecret'));
  assert.ok(urls[0].includes('page=2'));

  const recap = formatMeetingRecap({
    target: { name: 'Demo' },
    agenda: 'Check sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    historyLog: [{ text: 'Token ghp_' + '1234567890abcdef1234567890abcdef1234', addressed: false }],
    cuesHistory: [],
    sharedLinks: [{ title: 'Doc', url: 'https://u:p@example.com/a?api_key=k999' }],
  });
  assert.ok(!recap.includes('sk-proj-'));
  assert.ok(!recap.includes('ghp_1234567890'));
  assert.ok(!recap.includes('u:p@'));
  assert.ok(!recap.includes('k999'));

  let state = {
    bots: [{ id: 'bot_1', name: '小助', executionLocation: 'local', messages: [], importedContexts: [] }],
  };
  let spawnCount = 0;
  const spawnBridge = () => {
    spawnCount++;
    const child = new EventEmitter();
    child.exitCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on('data', chunk => {
      if (chunk.toString('utf8').includes('stop') && child.exitCode === null) {
        child.exitCode = 0;
        setImmediate(() => child.emit('close', 0, null));
      }
    });
    child.kill = () => {
      if (child.exitCode === null) {
        child.exitCode = 0;
        setImmediate(() => child.emit('close', 0, null));
      }
    };
    return child;
  };

  let releaseAudioStart;
  let audioCloseResolve;
  const fakeAudio = () => Object.assign(new EventEmitter(), {
    setSession() {},
    start() { return new Promise(r => { releaseAudioStart = r; }); },
    streamPcmFrame() {},
    close() { return new Promise(r => { audioCloseResolve = r; }); },
  });

  const arkKeyPath = path.join(dir, 'ark.key');
  fs.writeFileSync(arkKeyPath, 'fake-ark-key-for-test');
  const origEnvKeyFile = process.env.BOT_STUDIO_ARK_API_KEY_FILE;
  const origFetch = global.fetch;
  process.env.BOT_STUDIO_ARK_API_KEY_FILE = arkKeyPath;
  t.after(() => {
    global.fetch = origFetch;
    if (origEnvKeyFile === undefined) delete process.env.BOT_STUDIO_ARK_API_KEY_FILE;
    else process.env.BOT_STUDIO_ARK_API_KEY_FILE = origEnvKeyFile;
  });
  let resolveArkFetch;
  global.fetch = async () => new Promise(resolve => {
    resolveArkFetch = () => resolve({
      ok: true,
      async json() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                summary: 'Ark summary with sk-proj-abcdefghijklmnopqrstuvwxyz123456',
                verbatimQuotes: ['Quote with ghp_' + '1234567890abcdef1234567890abcdef1234'],
                openQuestions: ['Check AIzaSyD1234567890abcdef1234567890abcdef'],
              }),
            },
          }],
        };
      },
    });
  });

  let saveCalls = 0;
  const mgr = createExternalMeetingManager({
    getState: () => state,
    saveState: next => { saveCalls++; state = next; return { ok: true }; },
    userDataDir: dir,
    audioFactory: fakeAudio,
    spawnBridge,
  });
  t.after(() => mgr.close());

  const target = { pid: 1001, bundleId: 'com.example.meeting', name: 'Meeting' };
  const p1 = mgr.start({ botId: 'bot_1', target });
  await assert.rejects(() => mgr.start({ botId: 'bot_1', target }), err => err.code === 'MEETING_SESSION_BUSY');
  releaseAudioStart();
  await p1;
  assert.equal(spawnCount, 1, 'concurrent start() must not spawn a second bridge');

  const shared = await mgr.shareLink({ url: 'https://u:pw@example.com/doc?token=tok123', title: 'Key sk-proj-abcdefghijklmnopqrstuvwxyz123456' });
  assert.ok(!shared.text.includes('u:pw'));
  assert.ok(!shared.text.includes('tok123'));
  assert.ok(!shared.text.includes('sk-proj-'));

  const missingPath = path.join(dir, 'secret-folder-name-xyz', 'missing.json');
  await assert.rejects(
    () => mgr.startPlaybookDemo({ playbookPath: missingPath }),
    err => err.code === 'MEETING_PLAYBOOK_NOT_FOUND' && !err.message.includes('secret-folder-name-xyz')
  );
  const badJsonPath = path.join(dir, 'bad.json');
  fs.writeFileSync(badJsonPath, '{broken');
  await assert.rejects(
    () => mgr.startPlaybookDemo({ playbookPath: badJsonPath }),
    err => err.code === 'MEETING_PLAYBOOK_INVALID'
  );
  const realPb = path.join(dir, 'real-pb.json');
  fs.writeFileSync(realPb, JSON.stringify({ beats: [null, { id: '' }, { id: 'b1' }] }));
  const linkPb = path.join(dir, 'link-pb.json');
  fs.symlinkSync(realPb, linkPb);
  await assert.rejects(
    () => mgr.startPlaybookDemo({ playbookPath: linkPb }),
    err => err.code === 'MEETING_PLAYBOOK_INVALID'
  );
  const demoRes = await mgr.startPlaybookDemo({ playbookPath: realPb });
  assert.deepEqual(demoRes.completedBeats, ['b1'], 'malformed beats must be skipped without crashing');

  mgr.handleUtterance({ text: '大家今天主要核对一下发布计划' });

  const stop1 = mgr.stop({ writeRecap: true });
  const stop2 = mgr.stop({ writeRecap: true });
  await new Promise(r => setImmediate(r));
  audioCloseResolve();
  for (let i = 0; i < 40 && !resolveArkFetch; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(resolveArkFetch, 'Ark summary fetch should be in flight');

  state = {
    ...state,
    bots: state.bots.map(b => ({
      ...b,
      messages: [...b.messages, { id: 'concurrent-msg', role: 'user', text: 'KEEP_ME_CONCURRENT' }],
    })),
  };
  resolveArkFetch();
  const [res1, res2] = await Promise.all([stop1, stop2]);
  assert.equal(res1.recapSaved, true);
  assert.equal(res2.recapSaved, true);
  assert.equal(saveCalls, 1, 'concurrent stop() calls must deduplicate and save only once');
  const msgs = state.bots[0].messages;
  assert.ok(msgs.some(m => m.id === 'concurrent-msg'), 'concurrent state update during Ark summary must NOT be lost');
  const recapMsg = msgs.find(m => m.kind === 'meeting-recap');
  assert.ok(recapMsg);
  const recapDump = JSON.stringify(recapMsg);
  assert.ok(!recapDump.includes('sk-proj-'), 'Ark summary secret must be redacted');
  assert.ok(!recapDump.includes('ghp_1234567890'), 'Ark verbatimQuotes secret must be redacted');
  assert.ok(!recapDump.includes('AIzaSyD1234567890'), 'Ark openQuestions secret must be redacted');
});

// =============================================================================
// KC-14: app-observation remote/nodeHostId rejection, pre-pending busy reset,
// timeout unhandledRejection elimination, and attach() bounds/at guards
// =============================================================================
test('KC-14: AppObservation rejects remote/nodeHostId bots, resets busy on pre-pending throw, avoids unhandledRejection on timeout, and guards attach()', async t => {
  const dir = makeTmpDir(t, 'kc14-obs-');
  const bots = {
    local: { id: 'local', executionLocation: 'local' },
    remote: { id: 'remote', executionLocation: 'remote' },
    hosted: { id: 'hosted', executionLocation: 'local', nodeHostId: 'node-host-1' },
  };
  const win = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false },
    isVisible: () => true,
    isMinimized: () => false,
  };
  const fakeImage = {
    isEmpty: () => false,
    getSize: () => ({ width: 100, height: 100 }),
    toPNG: () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]),
  };

  let throwGetState = true;
  const obs = new AppObservation({
    root: dir,
    getWindow: () => win,
    getBot: id => bots[id],
    getState: () => {
      if (throwGetState) throw new Error('state store unavailable');
      return { view: 'chat', activeId: 'local' };
    },
    captureSelf: async () => ({ image: fakeImage, metadata: { sourceLabel: 'App' } }),
  });

  assert.throws(() => obs.assertBot('remote'), err => err.code === 'APP_OBSERVATION_LOCAL_ONLY');
  assert.throws(() => obs.assertBot('hosted'), err => err.code === 'APP_OBSERVATION_LOCAL_ONLY');

  await assert.rejects(() => obs.capture('local'), /state store unavailable/);
  assert.equal(obs.busy, false, 'busy must reset when getState() throws before pending starts');

  throwGetState = false;
  const shot = await obs.capture('local', { persist: true });
  assert.equal(shot.ok, true);
  assert.equal(obs.busy, false);

  let rejectPending;
  const rejections = [];
  const onUnhandled = err => rejections.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slowObs = new AppObservation({
    root: dir,
    getWindow: () => win,
    getBot: id => bots[id],
    getState: () => ({ view: 'chat', activeId: 'local' }),
    captureSelf: () => new Promise((_, reject) => { rejectPending = reject; }),
  });
  const capPromise = slowObs.capture('local');
  await Promise.resolve();
  t.mock.timers.tick(10000);
  await assert.rejects(capPromise, err => err.code === 'APP_OBSERVATION_TIMEOUT');
  assert.equal(slowObs.busy, true, 'busy must stay true while underlying capture is still in flight');
  rejectPending(new Error('late capture failure after timeout'));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  t.mock.timers.reset();
  assert.equal(slowObs.busy, false, 'busy must clear once underlying capture settles');
  assert.equal(rejections.length, 0, 'late rejection after timeout must NOT trigger unhandledRejection');

  const shotPath = path.join(dir, shot.captureId + '.json');
  const stored = JSON.parse(fs.readFileSync(shotPath, 'utf8'));
  stored.at = 'not-a-timestamp';
  fs.writeFileSync(shotPath, JSON.stringify(stored));
  const attached = obs.attach('local', shot.captureId, [
    { role: 'user', content: 'Look at this' },
    { role: 'assistant', content: 'Sure' },
  ], 999);
  assert.ok(Array.isArray(attached[0].content));
  assert.ok(attached[0].content.some(part => part.type === 'text' && part.text.includes('拍摄时间 unknown')));
});

// =============================================================================
// KC-15: task-workspace-change-evidence APFS st.dev reboot tolerance +
// blocked system/volume/home/temp root rejection
// =============================================================================
test('KC-15: task-workspace-change-evidence tolerates darwin APFS st.dev drift, rejects rename+mkdir, and blocks unsafe roots', t => {
  const root = makeTmpDir(t, 'kc15-ws-');
  const identity = { taskId: 'task-1', runId: 'run-1', botId: 'bot-1', conversationId: 'conv-1' };
  fs.writeFileSync(path.join(root, 'hello.txt'), 'world');

  const blockedCandidates = [
    '/',
    '/Volumes',
    '/Volumes/SanDisk',
    os.homedir(),
    os.tmpdir(),
    '/System',
    path.join(root, 'bot-benchmark-tmp'),
  ];
  fs.mkdirSync(path.join(root, 'bot-benchmark-tmp'), { recursive: true });
  for (const badCwd of blockedCandidates) {
    assert.throws(
      () => captureTaskWorkspace({ cwd: badCwd, identity }),
      err => err.code === 'TASK_WORKSPACE_INPUT' && !err.message.includes(badCwd),
      `Expected TASK_WORKSPACE_INPUT (no path leak) for ${badCwd}`
    );
  }

  if (process.platform === 'darwin') {
    const before = captureTaskWorkspace({ cwd: root, identity });
    const origLstat = fs.lstatSync;
    const origFstat = fs.fstatSync;
    const shiftDev = st => {
      if (!st || typeof st !== 'object') return st;
      return new Proxy(st, {
        get(target, prop) {
          if (prop === 'dev') return typeof target.dev === 'bigint' ? target.dev + 1n : target.dev + 1;
          const val = Reflect.get(target, prop, target);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    };
    fs.lstatSync = (...args) => shiftDev(origLstat.apply(fs, args));
    fs.fstatSync = (...args) => shiftDev(origFstat.apply(fs, args));
    let after;
    try {
      after = captureTaskWorkspace({ cwd: root, identity });
    } finally {
      fs.lstatSync = origLstat;
      fs.fstatSync = origFstat;
    }
    assert.equal(before.workspace.digest, after.workspace.digest, 'darwin workspaceDigest must remain stable across APFS st.dev drift');
    const diff = compareTaskWorkspaces(before, after);
    assert.equal(diff.status, 'unchanged');

    const moved = root + '-moved';
    fs.renameSync(root, moved);
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'hello.txt'), 'world');
    t.after(() => fs.rmSync(moved, { recursive: true, force: true }));
    const replaced = captureTaskWorkspace({ cwd: root, identity });
    assert.throws(() => compareTaskWorkspaces(before, replaced), err => err.code === 'TASK_WORKSPACE_MISMATCH');
  }
});
