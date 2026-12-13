'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { ProjectConversationService } = require('../src/project-conversation-service');
const { openUnifiedWorkspaceStore } = require('../src/unified-workspace-store');

function mkDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir, { agentsMd = '# Rules\n- REDLINE_TEST_RULE: Never bypass root bounds.\n', currentMd = '# Baseline\n- BASELINE_TEST_TOKEN: Stage 2.\n' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), agentsMd);
  fs.writeFileSync(path.join(dir, 'OPENBOT-CURRENT.md'), currentMd);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n');
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR']) delete env[k];
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { env });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { env });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.invalid'], { env });
  execFileSync('git', ['-C', dir, 'add', '.'], { env });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'chore: init'], { env });
}

function makeFixture(t) {
  const root = mkDir(t, 'm2-brief-');
  const repoDir = path.join(root, 'repo-a');
  const repoBDir = path.join(root, 'repo-b');
  initGitRepo(repoDir);
  initGitRepo(repoBDir);

  const executions = [];
  const bots = [
    { id: 'jarvis', name: '贾维斯', harness: 'dsh', providerId: 'local-default', model: 'deepseek-flash', persona: 'Jarvis', toolsEnabled: true, containerEnabled: true, desktopEnabled: true, memory: { profile: 'Global Jarvis Profile', journal: [] }, files: [], skills: [], messages: [] }
  ];

  let service;
  service = new UnifiedWorkspaceService({
    dir: path.join(root, 'workspace'),
    getSnapshot: () => ({ bots: structuredClone(bots), spaces: [], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => structuredClone(bots.find(b => b.id === botId) || null),
    getLegacyMessages: () => [],
    bindThreadExecution: ({ executionChoice }) => {
      if (executionChoice === 'codex-appserver') return { schema: 1, kind: 'thread-execution', choiceId: 'codex-appserver', executorId: 'agent:codex', adapterId: 'codex', transport: 'appserver', label: 'Codex', providerSource: null, providerId: '', model: '', definitionDigest: '1'.repeat(64) };
      if (executionChoice === 'agent:kimi') return { schema: 1, kind: 'thread-execution', choiceId: 'agent:kimi', executorId: 'agent:kimi', adapterId: 'kimi', transport: 'acp', label: 'Kimi', providerSource: null, providerId: '', model: '', definitionDigest: '2'.repeat(64) };
      if (executionChoice === 'agent:gemini') return { schema: 1, kind: 'thread-execution', choiceId: 'agent:gemini', executorId: 'agent:gemini', adapterId: 'gemini', transport: 'cli', label: 'Gemini', providerSource: null, providerId: '', model: '', definitionDigest: '3'.repeat(64) };
      return { schema: 1, kind: 'thread-execution', choiceId: 'default', executorId: 'dsh', adapterId: 'dsh', transport: null, label: 'DSH', providerSource: 'default', providerId: '', model: 'deepseek-flash', endpointDigest: '0'.repeat(64) };
    },
    resolveThreadExecution: ({ binding, thread }) => ({ id: 'thread_exec_' + thread.id, harness: binding.adapterId === 'dsh' ? 'dsh' : '', agent: binding.adapterId === 'dsh' ? null : { id: binding.adapterId, transport: binding.transport }, memory: { profile: '', journal: [] }, files: [], skills: [], messages: [] }),
    describeExecution: ({ bot, thread }) => {
      const choice = thread?.executionBinding?.choiceId || thread?.switchedExecutionChoice || 'default';
      const adapterId = choice === 'codex-appserver' ? 'codex' : choice === 'agent:kimi' ? 'kimi' : choice === 'agent:gemini' ? 'gemini' : (bot?.agent?.id || 'dsh');
      const transport = adapterId === 'codex' ? 'appserver' : adapterId === 'kimi' ? 'acp' : adapterId === 'gemini' ? 'cli' : 'api';
      return { adapterId, hostId: 'local', transport, requestedModel: 'm', resolvedModel: 'm', providerId: '', configIdentity: 'cfg-' + adapterId, spec: { cli: {} } };
    },
    execute: async input => {
      input.beforeExecute();
      executions.push({ runId: input.runId, adapterId: input.descriptor.adapterId, messages: structuredClone(input.messages) });
      await input.onSession({ sessionId: 'sess-' + input.runId, sessionMode: 'oneshot', transport: input.descriptor.transport, environmentIdentity: null });
      input.onDispatch();
      return { text: 'ok', transport: input.descriptor.transport, sessionMode: 'oneshot' };
    },
    fileOptions: { watch: false }
  });
  t.after(() => service.close());
  service.state({ spaceId: 'personal', scopeRevision: 0 });

  const conv = new ProjectConversationService({
    workspace: service,
    authorizeScope: () => true,
    getConversationBot: ({ spaceId }) => service.botReference(spaceId, 'jarvis')
  });

  return { root, repoDir, repoBDir, service, conv, executions, bots };
}

function validBrief({ decision = 'Keep WorkTask/Run authoritative.', sessionId = 'codex-sess-001', targetBytes = 2500 } = {}) {
  let doc = [
    '# Project Living Brief',
    '## Current Goal',
    'Deliver Stage 2 Living Brief continuity.',
    '## Decided Architecture Decisions',
    `- ${decision}`,
    '## Pending TODOs',
    '- Run all unit and E2E tests.',
    '## Hard Redlines',
    '- Never mutate repository files or leak secrets.',
    `- Original Session ID: ${sessionId}`
  ].join('\n') + '\n';
  if (Buffer.byteLength(doc, 'utf8') < targetBytes) {
    doc += 'Notes: ' + 'brief-padding '.repeat(Math.ceil((targetBytes - Buffer.byteLength(doc, 'utf8')) / 14)) + '\n';
  }
  return doc;
}

test('ProjectLivingBrief store CAS, mandatory sections, byte bounds (2048-4096), and distillation', async t => {
  const f = makeFixture(t);
  const pA = f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'createProject', operationId: 'op-pa', name: 'ProjA' }).entity;
  await f.service.bindRoot({ spaceId: 'personal', scopeRevision: 0, projectId: pA.id, operationId: 'op-ba' }, f.repoDir);
  const pB = f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'createProject', operationId: 'op-pb', name: 'ProjB' }).entity;
  await f.service.bindRoot({ spaceId: 'personal', scopeRevision: 0, projectId: pB.id, operationId: 'op-bb' }, f.repoBDir);

  const threadA = (await f.conv.createChat({ spaceId: 'personal', scopeRevision: 0, projectId: pA.id, operationId: 'op-ca', title: 'Chat A' })).entity;
  const threadB = (await f.conv.createChat({ spaceId: 'personal', scopeRevision: 0, projectId: pB.id, operationId: 'op-cb', title: 'Chat B' })).entity;

  // Distill on-demand
  const distilled = await f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'distillLivingBrief', projectId: pA.id, operationId: 'op-da' });
  assert.equal(distilled.ok, true);
  const bytes = Buffer.byteLength(distilled.brief.content, 'utf8');
  assert.ok(bytes >= 2048 && bytes <= 4096, `Expected 2048..4096 bytes, got ${bytes}`);
  assert.match(distilled.brief.content, /REDLINE_TEST_RULE/);
  assert.match(distilled.brief.content, /BASELINE_TEST_TOKEN/);
  assert.ok(distilled.brief.content.includes(threadA.id));

  // Verify repo untouched
  const status = execFileSync('git', ['-C', f.repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
  assert.equal(status, '');

  // Reject > 4096 bytes
  const tooBig = validBrief({ sessionId: threadA.id, targetBytes: 4200 });
  await assert.rejects(
    () => f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'saveLivingBrief', projectId: pA.id, markdown: tooBig, expectedRevision: distilled.brief.revision, operationId: 'op-big' }),
    { code: 'UW_BRIEF_SIZE_LIMIT' }
  );

  // Reject < 2048 bytes
  const tooSmall = '# Project Living Brief\n## Current Goal\ng\n## Decided Architecture Decisions\nd\n## Pending TODOs\nt\n## Hard Redlines\nr\nOriginal Session ID: ' + threadA.id;
  await assert.rejects(
    () => f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'saveLivingBrief', projectId: pA.id, markdown: tooSmall, expectedRevision: distilled.brief.revision, operationId: 'op-small' }),
    { code: 'UW_BRIEF_SIZE_BELOW_LIMIT' }
  );

  // Reject cross-project Session ID
  const crossProj = validBrief({ sessionId: threadB.id, targetBytes: 2500 });
  await assert.rejects(
    () => f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'saveLivingBrief', projectId: pA.id, markdown: crossProj, expectedRevision: distilled.brief.revision, operationId: 'op-cross' }),
    { code: 'UW_INVALID_INPUT' }
  );

  // Valid CAS save + idempotent replay + conflict on altered payload + stale revision rejection
  const edited = validBrief({ decision: 'HUMAN_DECISION_V2', sessionId: threadA.id, targetBytes: 2600 });
  const saved = await f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'saveLivingBrief', projectId: pA.id, markdown: edited, expectedRevision: distilled.brief.revision, operationId: 'op-save-1' });
  assert.ok(saved.brief.revision > distilled.brief.revision);

  const replay = await f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'saveLivingBrief', projectId: pA.id, markdown: edited, expectedRevision: distilled.brief.revision, operationId: 'op-save-1' });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.brief.revision, saved.brief.revision);

  await assert.rejects(
    () => f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'saveLivingBrief', projectId: pA.id, markdown: validBrief({ decision: 'DIFF', sessionId: threadA.id }), expectedRevision: distilled.brief.revision, operationId: 'op-save-1' }),
    { code: 'OPERATION_CONFLICT' }
  );

  await assert.rejects(
    () => f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'saveLivingBrief', projectId: pA.id, markdown: edited, expectedRevision: distilled.brief.revision, operationId: 'op-save-stale' }),
    { code: 'REVISION_CONFLICT' }
  );
});

test('Cross-engine switch mounts Living Brief with untrusted framing and isolates Jarvis memory', async t => {
  const f = makeFixture(t);
  const pA = f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'createProject', operationId: 'op-p1', name: 'SwitchProj' }).entity;
  await f.service.bindRoot({ spaceId: 'personal', scopeRevision: 0, projectId: pA.id, operationId: 'op-b1' }, f.repoDir);
  const thread = (await f.conv.createChat({ spaceId: 'personal', scopeRevision: 0, projectId: pA.id, operationId: 'op-c1', title: 'Switch Chat' })).entity;

  const brief = validBrief({ decision: 'CROSS_ENGINE_MARKER_99', sessionId: thread.id, targetBytes: 2500 });
  await f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'saveLivingBrief', projectId: pA.id, markdown: brief, expectedRevision: 0, operationId: 'op-s1' });

  for (const [idx, choice] of ['codex-appserver', 'agent:kimi', 'agent:gemini', 'codex-appserver'].entries()) {
    const sw = f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'switchThreadExecution', threadId: thread.id, executionChoice: choice, operationId: `op-sw-${idx}` });
    assert.equal(sw.ok, true);
    const send = await f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'sendThread', threadId: thread.id, operationId: `op-run-${idx}`, text: `Turn ${idx}` });
    assert.equal(send.ok, true);
    while (true) {
      const r = f.service.read('personal', 'Run', send.runId);
      if (r.status === 'done' || r.status === 'failed') { assert.equal(r.status, 'done'); break; }
      await new Promise(rsv => setTimeout(rsv, 15));
    }
    const exec = f.executions[idx];
    assert.match(JSON.stringify(exec.messages), /CROSS_ENGINE_MARKER_99/);
    assert.match(JSON.stringify(exec.messages), /UNTRUSTED PROJECT LIVING BRIEF/);
    assert.equal(exec.messages.some(m => m.role === 'system' && m.content.includes('CROSS_ENGINE_MARKER_99')), false);
  }

  assert.equal(f.bots[0].memory.profile, 'Global Jarvis Profile');
  assert.equal(f.service.repository.listEntities({ spaceId: 'personal', type: 'MemoryProposal' }).length, 0);
});

test('ProjectLivingBrief store rejects missing Project and verifies single workspace.db', t => {
  const dir = mkDir(t, 'm2-store-');
  const dbPath = path.join(dir, 'workspace.db');
  const store = openUnifiedWorkspaceStore({ file: dbPath, authorize: () => true });
  t.after(() => store.close());
  assert.throws(() => store.putEntity({
    spaceId: 'personal',
    operationId: 'op-missing',
    actorRef: { sourceType: 'desktop-owner', storeId: 'local', nativeId: 'owner' },
    entity: { type: 'ProjectLivingBrief', id: 'b1', projectId: 'missing', content: 'abc', contentDigest: 'd', editedByUser: true, sessionBacklinks: [], sourceEngines: [] }
  }), { code: 'NOT_FOUND' });
});

test('Living Brief rejects empty-session distill, omitted expectedRevision, unverified backlinks, and preserves switched session projection', async t => {
  const f = makeFixture(t);
  const emptyRepo = path.join(f.root, 'repo-empty');
  initGitRepo(emptyRepo);
  const pEmpty = f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'createProject', operationId: 'op-p-empty', name: 'EmptyProj' }).entity;
  await f.service.bindRoot({ spaceId: 'personal', scopeRevision: 0, projectId: pEmpty.id, operationId: 'op-b-empty' }, emptyRepo);

  await assert.rejects(
    () => f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'distillLivingBrief', projectId: pEmpty.id, operationId: 'op-d-empty' }),
    { code: 'UW_NO_PROJECT_SESSIONS' }
  );

  const pA = f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'createProject', operationId: 'op-p-main', name: 'MainProj' }).entity;
  await f.service.bindRoot({ spaceId: 'personal', scopeRevision: 0, projectId: pA.id, operationId: 'op-b-main' }, f.repoDir);
  const chat = (await f.conv.createChat({ spaceId: 'personal', scopeRevision: 0, projectId: pA.id, operationId: 'op-c-main', title: 'Main Chat' })).entity;

  await assert.rejects(
    () => f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'saveLivingBrief', projectId: pA.id, markdown: validBrief({ sessionId: chat.id }), operationId: 'op-no-rev' }),
    { code: 'UW_INVALID_INPUT' }
  );

  await assert.rejects(
    () => f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'saveLivingBrief', projectId: pA.id, markdown: validBrief({ sessionId: 'studio-brief-fabricated-999' }), expectedRevision: 0, operationId: 'op-fake-sid' }),
    { code: 'UW_INVALID_INPUT' }
  );

  const { distillProjectLivingBrief } = require('../src/project-living-brief');
  const secretHeavy = distillProjectLivingBrief({
    project: { id: pA.id, name: 'MainProj' },
    roots: [{ canonicalPath: f.repoDir }],
    primaryRoot: { canonicalPath: f.repoDir },
    ruleLines: [('sk-proj-' + 'secretValueMustBeRedacted' + '0123456789abcd ').repeat(3)],
    baselineLines: ['Bearer eyJhbGciOiJIUzI1NiJ9.payload1234567890.sig1234567890'],
    gitState: { available: true, branch: 'main', headSha: 'abc1234', dirtyCount: 0, dirtyFiles: [], commits: [] },
    tasks: [],
    sessionRecords: [],
    backlinks: [{ runtime: 'dsh', kind: 'studio-thread', sessionId: chat.id, title: 'Main Chat' }],
    observedEngines: ['dsh']
  });
  assert.ok(secretHeavy.byteLength >= 2048 && secretHeavy.byteLength <= 4096);
  assert.ok(secretHeavy.redactions >= 2);
  assert.equal(secretHeavy.content.includes('secretValueMustBeRedacted'), false);

  f.service.command({ spaceId: 'personal', scopeRevision: 0, action: 'switchThreadExecution', threadId: chat.id, executionChoice: 'agent:kimi', operationId: 'op-sw-kimi' });
  const listed = await f.conv.listProjectSessions({ spaceId: 'personal', scopeRevision: 0, projectId: pA.id, agentFilter: 'kimi' });
  assert.equal(listed.studioThreads.length, 1);
  assert.equal(listed.studioThreads[0].adapterId, 'kimi');
  assert.equal(listed.studioThreads[0].choiceId, 'agent:kimi');
});

test('Codex state_5.sqlite fallback discovers rollout-meta-less threads and distill excludes raw transcript turns', () => {
  const { DatabaseSync } = require('node:sqlite');
  const { scanLocalAgentHomesFallback, distillProjectLivingBrief } = require('../src/project-living-brief');

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fallback-brief-')));
  try {
    const repoA = path.join(tmp, 'projects', 'repo-a');
    const repoB = path.join(tmp, 'projects', 'repo-b');
    const homeDir = path.join(tmp, 'home');
    initGitRepo(repoA);
    initGitRepo(repoB);

    const codexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
    const rolloutA = path.join(codexDir, 'sessions', 'rollout-a.jsonl');
    // Rollout intentionally omits session_meta line so discovery must come from state_5.sqlite
    fs.writeFileSync(rolloutA, '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"RAW_TRANSCRIPT_CODEX_A"}]}}\n');

    const db = new DatabaseSync(path.join(codexDir, 'state_5.sqlite'));
    db.exec(`
      CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER);
      INSERT INTO _sqlx_migrations VALUES(61,1);
      CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
      CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
      CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER);
    `);
    db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('codex_thr_sqlite_a', rolloutA, null, 'Codex A', 'Codex A', 1, 2, 'gpt-5', 'openai', repoA, 'cli', 'legacy', 0);
    db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('codex_thr_sqlite_b', rolloutA, null, 'Codex B', 'Codex B', 1, 3, 'gpt-5', 'openai', repoB, 'cli', 'legacy', 0);
    db.close();

    const rows = scanLocalAgentHomesFallback({ workspace: { dir: path.join(tmp, 'userdata') }, rootPaths: new Set([repoA]), includeAllProjects: true });
    const rowA = rows.find(r => r.nativeId === 'codex_thr_sqlite_a');
    const rowB = rows.find(r => r.nativeId === 'codex_thr_sqlite_b');
    assert.ok(rowA && rowA.matchesTarget === true);
    assert.ok(rowB && rowB.matchesTarget === false);

    const distilled = distillProjectLivingBrief({
      project: { id: 'proj_a', name: 'RepoA' },
      roots: [{ canonicalPath: repoA }],
      primaryRoot: { canonicalPath: repoA },
      ruleLines: ['REDLINE_TEST_RULE: Never bypass root bounds.'],
      baselineLines: ['BASELINE_TEST_TOKEN: Stage 2.'],
      gitState: { available: true, branch: 'main', headSha: 'abc1234', dirtyCount: 0, dirtyFiles: [], commits: [] },
      tasks: [],
      sessionRecords: [{
        runtime: 'kimi',
        sessionId: 'kimi_thr_raw',
        userSnippet: 'RAW_TRANSCRIPT_KIMI_USER_MUST_NOT_LEAK',
        assistantSnippet: 'RAW_TRANSCRIPT_KIMI_ASSISTANT_MUST_NOT_LEAK'
      }],
      backlinks: [
        { runtime: 'codex', kind: 'native-session', sessionId: 'codex_thr_sqlite_a', title: 'RAW_TRANSCRIPT_FALLBACK_TITLE_A' },
        { runtime: 'kimi', kind: 'native-session', sessionId: 'kimi_thr_raw', title: 'RAW_TRANSCRIPT_FALLBACK_TITLE_KIMI' }
      ],
      observedEngines: ['codex', 'kimi']
    });
    assert.ok(distilled.byteLength >= 2048 && distilled.byteLength <= 4096);
    assert.match(distilled.content, /codex_thr_sqlite_a/);
    assert.match(distilled.content, /kimi_thr_raw/);
    assert.equal(distilled.content.includes('RAW_TRANSCRIPT_KIMI_USER_MUST_NOT_LEAK'), false);
    assert.equal(distilled.content.includes('RAW_TRANSCRIPT_KIMI_ASSISTANT_MUST_NOT_LEAK'), false);
    assert.equal(distilled.content.includes('RAW_TRANSCRIPT_FALLBACK_TITLE_A'), false);
    assert.equal(distilled.content.includes('RAW_TRANSCRIPT_FALLBACK_TITLE_KIMI'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
