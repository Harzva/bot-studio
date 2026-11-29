'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

const {
  collectLocalAgentActivity,
  computeProjectPriority,
  sortDiscoveryProjects,
  enrichPreviewProjects,
  isUsefulProjectPath
} = require('../src/discovery-priority');
const {
  filesystemIdentity,
  parseFilesystemIdentity,
  sameFilesystemIdentity,
  sameDirectoryStat
} = require('../src/fs-identity');
const {
  writeProjectHandoffPack,
  resolveSafeHandoffFile,
  deliverHandoffToBot
} = require('../src/project-handoff-pack');
const { DiscoveryOverviewServer, renderDiscoveryOverviewHtml } = require('../src/discovery-web-overview');
const { LocalDiscoveryHost } = require('../src/local-discovery-host');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const Context = require('../src/context');

function makeRealTmpDir(t, prefix = 'openbot-disc-prio-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const real = fs.realpathSync(raw);
  t.after(() => fs.rmSync(real, { recursive: true, force: true }));
  return real;
}

function listAllFilesRecursive(dir) {
  const out = [];
  const walk = cur => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function requestHttp(urlStr, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(urlStr, {
      method,
      headers: body !== null ? { 'Content-Type': 'application/json' } : {}
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

test('computeProjectPriority & sortDiscoveryProjects rank multi-signal projects and never invent missing metrics', () => {
  const now = Date.UTC(2026, 10, 24, 8, 0, 0);
  const flagMetrics = {
    lastActiveAt: now - 3600 * 1000,
    sessionCount: 45,
    tokenTotal: 250000000,
    humanInterventions: 90,
    agentCount: 3
  };
  const quietMetrics = {
    lastActiveAt: now - 40 * 86400 * 1000,
    sessionCount: 2,
    tokenTotal: 50000,
    humanInterventions: 2,
    agentCount: 1
  };
  const flagPrio = computeProjectPriority(flagMetrics, now);
  const quietPrio = computeProjectPriority(quietMetrics, now);

  assert(flagPrio.score > quietPrio.score, `expected ${flagPrio.score} > ${quietPrio.score}`);
  assert.equal(flagPrio.tier, 'high');
  assert.equal(quietPrio.tier, 'normal');
  assert(flagPrio.breakdown.recency >= 30);
  assert(flagPrio.breakdown.agents >= 9);
  assert(flagPrio.breakdown.tokens > quietPrio.breakdown.tokens);

  const items = [
    {
      id: 'alpha',
      name: 'Alpha (most tokens)',
      metrics: { lastActiveAt: now - 5 * 86400000, sessionCount: 12, tokenTotal: 900000000, humanInterventions: 8, agentCount: 1 },
      priority: computeProjectPriority({ lastActiveAt: now - 5 * 86400000, sessionCount: 12, tokenTotal: 900000000, humanInterventions: 8, agentCount: 1 }, now)
    },
    {
      id: 'beta',
      name: 'Beta (most recent + agents)',
      metrics: { lastActiveAt: now - 1000, sessionCount: 25, tokenTotal: 120000000, humanInterventions: 40, agentCount: 4 },
      priority: computeProjectPriority({ lastActiveAt: now - 1000, sessionCount: 25, tokenTotal: 120000000, humanInterventions: 40, agentCount: 4 }, now)
    },
    {
      id: 'gamma',
      name: 'Gamma (most sessions + interventions)',
      metrics: { lastActiveAt: now - 12 * 86400000, sessionCount: 180, tokenTotal: 4000000, humanInterventions: 240, agentCount: 2 },
      priority: computeProjectPriority({ lastActiveAt: now - 12 * 86400000, sessionCount: 180, tokenTotal: 4000000, humanInterventions: 240, agentCount: 2 }, now)
    }
  ];

  assert.equal(sortDiscoveryProjects(items, 'priority')[0].id, 'beta');
  assert.equal(sortDiscoveryProjects(items, 'recent')[0].id, 'beta');
  assert.equal(sortDiscoveryProjects(items, 'sessions')[0].id, 'gamma');
  assert.equal(sortDiscoveryProjects(items, 'tokens')[0].id, 'alpha');
  assert.equal(sortDiscoveryProjects(items, 'interventions')[0].id, 'gamma');
  assert.equal(sortDiscoveryProjects(items, 'agents')[0].id, 'beta');

  // Zero-fabrication guarantee in enrichPreviewProjects when no telemetry exists
  const enrichedEmpty = enrichPreviewProjects({
    projects: [{ id: 'p-empty', name: 'Empty', roots: [], agentMarkers: [] }],
    bots: [],
    agentHomes: [],
    activityBuckets: new Map(),
    nowMs: now
  });
  assert.equal(enrichedEmpty[0].metrics.tokenStatus, 'unavailable');
  assert.equal(enrichedEmpty[0].metrics.tokenTotal, 0);
  assert.equal(enrichedEmpty[0].metrics.humanInterventions, 0);
  assert.equal(enrichedEmpty[0].metrics.humanInterventionsSource, 'unavailable');
  assert.equal(enrichedEmpty[0].metrics.sessionCount, 0);
  assert.equal(enrichedEmpty[0].metrics.agentCount, 0);
});

test('collectLocalAgentActivity reads Codex, OpenCode and Claude telemetry and enriches deepest matching roots', t => {
  const root = makeRealTmpDir(t, 'openbot-telemetry-');
  const codexHome = path.join(root, 'codex-home');
  const opencodeHome = path.join(root, 'opencode-home');
  const claudeHome = path.join(root, 'claude-home');
  const parentRepo = path.join(root, 'repos', 'parent');
  const nestedRepo = path.join(parentRepo, 'packages', 'child');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(opencodeHome, { recursive: true });
  fs.mkdirSync(path.join(claudeHome, 'projects', 'encoded-proj'), { recursive: true });
  fs.mkdirSync(nestedRepo, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000) - 120;
  const nowMs = Date.now() - 60000;

  // 1. Codex state_5.sqlite (threads table, has_user_event = 0)
  const codexDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  codexDb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      cwd TEXT,
      tokens_used INTEGER,
      updated_at INTEGER,
      has_user_event INTEGER,
      git_branch TEXT,
      model TEXT,
      first_user_message TEXT,
      title TEXT,
      name TEXT,
      rollout_path TEXT,
      archived INTEGER
    );
  `);
  const insCodex = codexDb.prepare('INSERT INTO threads (id, cwd, tokens_used, updated_at, has_user_event, git_branch, model, first_user_message, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)');
  insCodex.run('c-1', parentRepo, 120000, nowSec, 0, 'feat/core', 'gpt-5', 'Implement priority scoring');
  insCodex.run('c-2', nestedRepo, 45000, nowSec - 10, 0, 'feat/child', 'gpt-5', 'Child package work');
  codexDb.close();

  // 2. OpenCode opencode.db (session + message tables)
  const ocDb = new DatabaseSync(path.join(opencodeHome, 'opencode.db'));
  ocDb.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      directory TEXT,
      title TEXT,
      time_updated INTEGER,
      time_archived INTEGER,
      tokens_input INTEGER,
      tokens_output INTEGER
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      data TEXT
    );
  `);
  ocDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, 0, ?, ?)').run('oc-1', parentRepo, 'OpenCode refactor', nowMs, 30000, 10000);
  ocDb.prepare('INSERT INTO message VALUES (?, ?, ?)').run('m-1', 'oc-1', JSON.stringify({ role: 'user', text: 'turn 1' }));
  ocDb.prepare('INSERT INTO message VALUES (?, ?, ?)').run('m-2', 'oc-1', JSON.stringify({ role: 'user', text: 'turn 2' }));
  ocDb.prepare('INSERT INTO message VALUES (?, ?, ?)').run('m-3', 'oc-1', JSON.stringify({ role: 'assistant', text: 'ok' }));
  ocDb.close();

  // 3. Claude JSONL session
  const claudeLines = [
    JSON.stringify({
      type: 'user',
      cwd: parentRepo,
      gitBranch: 'feat/core',
      timestamp: new Date(nowMs - 5000).toISOString(),
      message: { id: 'cu-1', role: 'user', content: 'Review the Claude trace' }
    }),
    JSON.stringify({
      type: 'assistant',
      cwd: parentRepo,
      timestamp: new Date(nowMs - 2000).toISOString(),
      message: {
        id: 'ca-1',
        role: 'assistant',
        model: 'claude-sonnet',
        usage: { input_tokens: 1500, output_tokens: 500 }
      }
    }),
    JSON.stringify({
      type: 'user',
      cwd: parentRepo,
      timestamp: new Date(nowMs).toISOString(),
      message: { id: 'cu-2', role: 'user', content: 'Apply fix' }
    })
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(claudeHome, 'projects', 'encoded-proj', 'claude-sess-1.jsonl'), claudeLines);

  const buckets = collectLocalAgentActivity({
    agentHomes: [
      { path: codexHome, runtime: 'codex' },
      { path: opencodeHome, runtime: 'opencode' },
      { path: claudeHome, runtime: 'claude' }
    ]
  });

  const parentBucket = buckets.get(parentRepo);
  assert(parentBucket, 'expected bucket for parentRepo');
  assert.equal(parentBucket.agents.size, 3);
  assert.equal(parentBucket.sessionCount, 3);
  // Codex 120000 + OpenCode (30000 + 10000) + Claude (1500 + 500) = 162000
  assert.equal(parentBucket.tokenTotal, 162000);
  assert.equal(parentBucket.humanInterventions, 4);
  assert.deepEqual(parentBucket.recentSessions.map(({ id, tokens, userTurns }) => [id, tokens, userTurns]), [
    ['c-1', 120000, null], ['oc-1', 40000, 2], ['claude-sess-1', 2000, 2],
  ]);

  // Verify deepest-root matching does not double-count nestedRepo into parentRepo
  const enriched = enrichPreviewProjects({
    projects: [
      { id: 'proj-parent', name: 'Parent', roots: [{ path: parentRepo, status: 'ready' }] },
      { id: 'proj-child', name: 'Child-Assistant', roots: [{ path: nestedRepo, status: 'ready' }] }
    ],
    bots: [
      { ref: { type: 'BotInstanceRef', id: 'inst-child' }, botId: 'bot-child', name: 'Child Assistant' },
      { ref: { type: 'BotInstanceRef', id: 'inst-default' }, botId: 'bot-def', name: 'Fallback Bot' }
    ],
    activityBuckets: buckets,
    defaultBotId: 'bot-def'
  });

  assert.equal(enriched[0].id, 'proj-parent');
  assert.equal(enriched[0].metrics.agentCount, 3);
  assert.equal(enriched[0].metrics.sessionCount, 3);
  assert.equal(enriched[0].metrics.tokenTotal, 162000);
  assert.equal(enriched[0].recommendedBot.botId, 'bot-def');

  const childItem = enriched.find(p => p.id === 'proj-child');
  assert.equal(childItem.metrics.agentCount, 1);
  assert.equal(childItem.metrics.tokenTotal, 45000);
  assert.equal(childItem.recommendedBot.botId, 'bot-child');
  assert.equal(childItem.recommendedBot.reason, 'Bot 名称匹配');
});

test('Codex samples count observed user events once and label boolean-only and missing telemetry independently', t => {
  const root = makeRealTmpDir(t, 'openbot-codex-telemetry-');
  const home = path.join(root, 'work-profile');
  const project = path.join(root, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'visible.txt'), 'file');
  fs.writeFileSync(path.join(project, '.env'), 'excluded');
  const rollout = path.join(home, 'rollout.jsonl');
  const event = type => JSON.stringify({ type: 'event_msg', payload: { type, message: 'LOCAL_PRIVATE_PROMPT' } });
  const duplicate = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user' } });
  fs.writeFileSync(rollout, [event('user_message'), duplicate, event('user_message'), duplicate, event('user_message')].join('\n') + '\n');
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, tokens_used INTEGER, updated_at INTEGER, has_user_event INTEGER, rollout_path TEXT)');
  const put = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)');
  const now = Math.floor(Date.now() / 1000);
  put.run('full', project, 120, now, 1, rollout);
  put.run('flag', project, null, now - 1, 1, null);
  put.run('unknown', project, 0, now - 2, 0, null);
  db.close();

  const workspace = { repository: {
    listEntities: ({ type }) => ({ Project: [{ id: 'studio-project' }], RootBinding: [{ id: 'studio-root', canonicalPath: project }] }[type] || []),
    queryRelations: () => [{ subjectRef: { type: 'Project', id: 'studio-project' }, objectRef: { type: 'RootBinding', id: 'studio-root' } }],
  } };

  const [reported] = enrichPreviewProjects({
    projects: [{ id: 'project', name: 'Project', roots: [{ path: project, status: 'ready' }] }],
    agentHomes: [{ runtime: 'codex', path: home, label: 'Codex · 工作账号' }],
    workspace,
  });
  assert.equal(reported.summary.rootVisibleFileCount, 1);
  const metrics = reported.metrics;
  assert.equal(metrics.sessionCount, 3);
  assert.equal(metrics.agentCount, 1);
  assert.deepEqual(metrics.activeAgents.map(agent => agent.runtime), ['codex']);
  assert.equal(metrics.tokenTotal, 120);
  assert.equal(metrics.tokenStatus, 'partial');
  assert.equal(metrics.humanInterventions, 4);
  assert.equal(metrics.humanInterventionsSource, 'mixed');
  assert.deepEqual(metrics.recentSessions.map(({ id, tokens, tokenStatus, userTurns, userTurnsStatus }) =>
    [id, tokens, tokenStatus, userTurns, userTurnsStatus]), [
    ['full', 120, 'measured', 3, 'measured'],
    ['flag', null, 'unavailable', 1, 'partial'],
    ['unknown', 0, 'measured', null, 'unavailable'],
  ]);
  assert.ok(metrics.recentSessions.every(session => session.accountLabel === 'Codex · 工作账号' && /^codex-source-[a-f0-9]{32}$/.test(session.sourceId)));
  assert.doesNotMatch(JSON.stringify(metrics), /LOCAL_PRIVATE_PROMPT/);
});

test('writeProjectHandoffPack, deliverHandoffToBot and Context.assemble never write to user repo, redact secrets, escape HTML, and inject system context', t => {
  const root = makeRealTmpDir(t, 'openbot-handoff-');
  const userRepo = path.join(root, 'user-git-repo');
  const handoffDir = path.join(root, 'managed-handoffs');
  const botSpaceDir = path.join(root, 'bot-space');
  fs.mkdirSync(userRepo, { recursive: true });
  execFileSync('git', ['-C', userRepo, 'init', '-q'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(userRepo, 'package.json'), JSON.stringify({
    name: 'secret-xss-demo',
    description: 'Token leak sk-testsecret1234567890abcdef and <script>alert(1)</script>',
    scripts: { test: 'node --test', build: 'npm run bundle' }
  }));
  fs.writeFileSync(path.join(userRepo, 'README.md'), '# Demo Project\nUses key sk-testsecret1234567890abcdef and <script>alert(1)</script> inside docs.');
  fs.writeFileSync(path.join(userRepo, 'AGENTS.md'), '# Rules\nAlways verify before build.');
  const repoFilesBefore = listAllFilesRecursive(userRepo);

  const bot = {
    id: 'bot-engineering',
    name: '工程交付 BOT',
    persona: '负责工程交接',
    files: [],
    skills: [],
    messages: [{ id: 'm1', role: 'user', text: '介绍一下这个项目', ts: Date.now() }],
    memory: { profile: '', journal: [] }
  };

  // Context without projectHandoffs must omit projectHandoffs layer
  const ctxBefore = Context.assemble(bot);
  assert.equal(ctxBefore.layers.some(l => l.key === 'projectHandoffs'), false);

  const packRecord = writeProjectHandoffPack({
    baseDir: handoffDir,
    project: { id: 'proj_demo_1', name: 'Demo <script>alert(1)</script>', canonicalPath: userRepo },
    metrics: {
      lastActiveAt: Date.now(),
      sessionCount: 12,
      agentCount: 2,
      activeAgents: [{ runtime: 'codex', label: 'Codex', sessions: 10 }, { runtime: 'claude', label: 'Claude Code', sessions: 2 }],
      tokenTotal: 2400000,
      tokenStatus: 'measured',
      humanInterventions: 18,
      humanInterventionsSource: 'measured',
      recentSessions: [{ id: 'sess-1', runtime: 'codex', runtimeLabel: 'Codex', title: 'Setup <script>alert(1)</script>', updatedAt: Date.now() }]
    },
    summary: {
      canonicalPath: userRepo,
      gitBranch: 'main',
      manifests: ['package.json'],
      ruleFiles: ['AGENTS.md'],
      scripts: ['test', 'build'],
      topEntries: ['AGENTS.md', 'package.json', 'README.md'],
      readmeExcerpt: 'Uses key sk-testsecret1234567890abcdef and <script>alert(1)</script> inside docs.'
    },
    priority: { score: 88, tier: 'high', reasons: ['最近活跃', '2 个 Agent'] },
    bot: { botId: bot.id, botName: bot.name }
  });

  // Zero files touched inside user git repo
  assert.deepEqual(listAllFilesRecursive(userRepo), repoFilesBefore);

  assert(fs.existsSync(packRecord.mdPath));
  assert(fs.existsSync(packRecord.htmlPath));
  assert(fs.existsSync(packRecord.jsonPath));
  assert(packRecord.mdPath.startsWith(handoffDir + path.sep));

  const mdBody = fs.readFileSync(packRecord.mdPath, 'utf8');
  const htmlBody = fs.readFileSync(packRecord.htmlPath, 'utf8');
  assert.doesNotMatch(mdBody, /sk-testsecret1234567890abcdef/);
  assert.doesNotMatch(htmlBody, /sk-testsecret1234567890abcdef/);
  assert.doesNotMatch(htmlBody, /<script>alert\(1\)<\/script>/i);
  assert.match(htmlBody, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  // resolveSafeHandoffFile rejects traversal and symlink escapes
  assert.equal(resolveSafeHandoffFile({ baseDir: handoffDir, projectId: 'proj_demo_1', format: 'html' }), packRecord.htmlPath);
  assert.equal(resolveSafeHandoffFile({ baseDir: handoffDir, projectId: '../../etc/passwd', format: 'html' }), null);
  const escapeDir = path.join(handoffDir, 'proj_symlink_escape');
  const outsideFile = path.join(root, 'outside.html');
  fs.mkdirSync(escapeDir, { recursive: true });
  fs.writeFileSync(outsideFile, 'secret');
  fs.symlinkSync(outsideFile, path.join(escapeDir, 'handoff.html'));
  assert.equal(resolveSafeHandoffFile({ baseDir: handoffDir, projectId: 'proj_symlink_escape', format: 'html' }), null);

  deliverHandoffToBot({ bot, handoff: packRecord, botSpaceDir });
  assert.deepEqual(listAllFilesRecursive(userRepo), repoFilesBefore);
  assert.equal(bot.projectHandoffs.length, 1);
  assert.equal(bot.projectHandoffs[0].projectId, 'proj_demo_1');
  assert.equal(bot.workspace.canonicalPath, userRepo);
  assert.equal(bot.files.length, 1);
  assert.equal(bot.files[0].kind, 'project-handoff');
  assert.equal(bot.pinnedShortcuts.length, 1);
  assert.equal(bot.pinnedShortcuts[0].target, packRecord.htmlPath);
  assert(fs.readdirSync(botSpaceDir).some(f => f.endsWith('-handoff.md')));

  const ctxAfter = Context.assemble(bot);
  const hoLayer = ctxAfter.layers.find(l => l.key === 'projectHandoffs');
  assert(hoLayer, 'expected projectHandoffs layer in assembled context');
  const systemTexts = ctxAfter.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  assert.match(systemTexts, /已交接给当前 Bot 的绑定工程基本信息/);
  assert.match(systemTexts, new RegExp(userRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('DiscoveryOverviewServer enforces token auth, serves HTML/JSON/handoff, and handles batch POST /api/import', async t => {
  const root = makeRealTmpDir(t, 'openbot-overview-srv-');
  const handoffDir = path.join(root, 'handoffs');
  fs.mkdirSync(path.join(handoffDir, 'proj-1'), { recursive: true });
  fs.writeFileSync(path.join(handoffDir, 'proj-1', 'handoff.html'), '<!doctype html><html><body>OK HTML</body></html>');
  fs.writeFileSync(path.join(handoffDir, 'proj-1', 'handoff.md'), '# OK MD\n');

  const importedPayloads = [];
  const srv = new DiscoveryOverviewServer({
    getPreview: () => ({
      scanId: 'scan-web-1',
      spaceId: 'personal',
      scopeRevision: 2,
      defaultBotId: 'bot-alpha',
      projects: [{
        id: 'proj-1',
        name: 'Web Demo Project',
        status: 'new',
        roots: [{ path: '/tmp/web-demo', name: 'web-demo', status: 'ready', existingProjects: [] }],
        metrics: { lastActiveAt: Date.now(), sessionCount: 9, agentCount: 2, activeAgents: [{ runtime: 'codex', label: 'Codex', sessions: 9 }], tokenTotal: 500000, tokenStatus: 'measured', humanInterventions: 4, humanInterventionsSource: 'measured' },
        priority: { score: 82, tier: 'high', reasons: ['最近活跃'] },
        summary: { canonicalPath: '/tmp/web-demo', gitBranch: 'main', manifests: ['package.json'], ruleFiles: [], topEntries: [] }
      }],
      bots: [{ ref: { type: 'BotInstanceRef', id: 'inst-alpha' }, botId: 'bot-alpha', name: 'Alpha BOT' }]
    }),
    onImport: async body => {
      importedPayloads.push(body);
      return {
        scanId: body.scanId,
        operationId: body.operationId,
        projects: [{
          id: 'ws-proj-1',
          scanProjectId: 'proj-1',
          name: 'Web Demo Project',
          botRef: { type: 'BotInstanceRef', id: 'inst-alpha' },
          botId: 'bot-alpha',
          botName: 'Alpha BOT',
          botCreated: false,
          handoff: { projectId: 'ws-proj-1', mdPath: path.join(handoffDir, 'proj-1', 'handoff.md'), htmlPath: path.join(handoffDir, 'proj-1', 'handoff.html') }
        }]
      };
    },
    resolveHandoff: (projectId, format) => resolveSafeHandoffFile({ baseDir: handoffDir, projectId, format })
  });
  t.after(() => srv.close());

  const urlStr = await srv.overviewUrl();
  const parsed = new URL(urlStr);
  assert.equal(parsed.hostname, '127.0.0.1');
  const origin = parsed.origin;
  const token = parsed.searchParams.get('token');
  assert(token && token.length >= 32);

  // Unauthenticated / wrong token -> 403
  assert.equal((await requestHttp(`${origin}/overview`)).status, 403);
  assert.equal((await requestHttp(`${origin}/overview?token=wrong`)).status, 403);

  // Valid token routes
  const htmlRes = await requestHttp(urlStr);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers['content-type'], /text\/html/);
  assert.match(htmlRes.body, /Web Demo Project/);

  const prevRes = await requestHttp(`${origin}/api/preview?token=${encodeURIComponent(token)}`);
  assert.equal(prevRes.status, 200);
  const prevJson = JSON.parse(prevRes.body);
  assert.equal(prevJson.defaultBotId, 'bot-alpha');
  assert.equal(prevJson.projects[0].id, 'proj-1');

  const importRes = await requestHttp(`${origin}/api/import?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    body: { scanId: 'scan-web-1', operationId: 'op-web-1', projects: [{ projectId: 'proj-1', rootPaths: ['/tmp/web-demo'], botRef: { type: 'BotInstanceRef', id: 'inst-alpha' } }] }
  });
  assert.equal(importRes.status, 200);
  const importJson = JSON.parse(importRes.body);
  assert.equal(importJson.ok, true);
  assert.equal(importedPayloads.length, 1);
  assert.equal(importJson.receipt.projects[0].id, 'ws-proj-1');

  const hoHtml = await requestHttp(`${origin}/handoff/proj-1?format=html&token=${encodeURIComponent(token)}`);
  assert.equal(hoHtml.status, 200);
  assert.match(hoHtml.body, /OK HTML/);

  const hoMd = await requestHttp(`${origin}/handoff/proj-1?format=md&token=${encodeURIComponent(token)}`);
  assert.equal(hoMd.status, 200);
  assert.match(hoMd.body, /OK MD/);

  const hoTrav = await requestHttp(`${origin}/handoff/..%2F..%2Fetc%2Fpasswd?format=html&token=${encodeURIComponent(token)}`);
  assert.equal(hoTrav.status, 404);
});

test('LocalDiscoveryHost.openOverviewWeb updates dynamic _overviewContext, auto-discovers folders, and openHandoff generates on demand', async t => {
  const root = makeRealTmpDir(t, 'openbot-host-overview-');
  const wsDir = path.join(root, 'workspace');
  const discDir = path.join(root, 'discovery');
  const handoffDir = path.join(root, 'handoffs');
  const reportsDir = path.join(root, 'reports');
  const repoA = path.join(root, 'auto-discovered-repo');
  fs.mkdirSync(repoA, { recursive: true });
  execFileSync('git', ['-C', repoA, 'init', '-q'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(repoA, 'package.json'), JSON.stringify({ name: 'auto-repo', description: 'Auto discovered' }));

  const bots = [
    { id: 'bot-a', name: 'Bot Alpha', files: [], skills: [], messages: [] },
    { id: 'bot-b', name: 'Bot Beta', files: [], skills: [], messages: [] }
  ];
  const workspace = new UnifiedWorkspaceService({
    dir: wsDir,
    getSnapshot: () => ({ bots: structuredClone(bots), legacyTasks: [] }),
    getBot: ({ botId }) => bots.find(b => b.id === botId),
    getLegacyMessages: () => [],
    describeExecution: () => ({}),
    execute: () => ({}),
    fileOptions: { watch: false }
  });
  await workspace.files.ready();
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  workspace.state(scope);

  // Create a workspace project + root to test generateHandoffs / openHandoff on demand too
  const existingProj = workspace.command({ ...scope, action: 'createProject', operationId: 'create-on-demand', name: 'OnDemand Repo' }).entity;
  workspace.bindRoot({ ...scope, projectId: existingProj.id, operationId: 'bind-on-demand' }, repoA);
  workspace.command({ ...scope, action: 'relate', operationId: 'rel-on-demand', predicate: 'bot_owns_project', subjectRef: workspace.botReference('personal', 'bot-a'), objectRef: { type: 'Project', id: existingProj.id } });

  const openedUrls = [];
  const openedPaths = [];
  const host = new LocalDiscoveryHost({
    dir: discDir,
    handoffDir,
    reportsDir,
    authorize: s => s.spaceId === 'personal' && s.scopeRevision === 1,
    getBots: () => bots,
    analyze: async () => '{}',
    apply: async () => ({ status: 'complete' }),
    openExternal: async url => { openedUrls.push(url); },
    openPath: async p => { openedPaths.push(p); return ''; },
    deliverHandoff: async ({ project, forceBotId }) => {
      const targetBot = bots.find(b => b.id === (forceBotId || project.botId)) || bots[0];
      const rec = writeProjectHandoffPack({
        baseDir: handoffDir,
        project,
        summary: { canonicalPath: project.canonicalPath, manifests: ['package.json'], gitBranch: 'main', ruleFiles: [], topEntries: [] },
        metrics: { lastActiveAt: Date.now(), sessionCount: 1, agentCount: 1, activeAgents: [{ runtime: 'codex', label: 'Codex', sessions: 1 }], tokenTotal: 0, tokenStatus: 'unavailable', humanInterventions: 0, humanInterventionsSource: 'unavailable' },
        priority: { score: 45, tier: 'medium', reasons: ['近期有活动'] },
        bot: { botId: targetBot.id, botName: targetBot.name }
      });
      deliverHandoffToBot({ bot: targetBot, handoff: rec });
      return rec;
    }
  });
  t.after(async () => {
    await host.close();
    if (!workspace.closed) await workspace.close();
  });

  // Before any chooseRoots(), ensureInventoryForOverview discovers repoA from RootBinding
  const res1 = await host.openOverviewWeb(scope, workspace, { defaultBotId: 'bot-a' });
  assert.equal(res1.ok, true);
  assert.equal(res1.projectCount, 1);
  assert(fs.existsSync(res1.reportPath));
  assert.equal(openedUrls.length, 1);

  const urlObj = new URL(res1.url);
  const preview1 = JSON.parse((await requestHttp(`${urlObj.origin}/api/preview?token=${encodeURIComponent(urlObj.searchParams.get('token'))}`)).body);
  assert.equal(preview1.defaultBotId, 'bot-a');
  assert.equal(preview1.bots.find(b => b.botId === 'bot-a').name, 'Bot Alpha');

  // Calling openOverviewWeb with a different defaultBotId MUST update dynamic _overviewContext
  const res2 = await host.openOverviewWeb(scope, workspace, { defaultBotId: 'bot-b', launch: false });
  assert.equal(res2.url, res1.url);
  assert.equal(openedUrls.length, 1);
  const preview2 = JSON.parse((await requestHttp(`${urlObj.origin}/api/preview?token=${encodeURIComponent(urlObj.searchParams.get('token'))}`)).body);
  assert.equal(preview2.defaultBotId, 'bot-b');

  // openHandoff generates pack on demand when missing and invokes openExternal (html) and openPath (md)
  const hoHtmlRes = await host.openHandoff(scope, workspace, { projectId: existingProj.id, format: 'html', botId: 'bot-a' });
  assert.equal(hoHtmlRes.ok, true);
  assert(fs.existsSync(hoHtmlRes.path));
  assert.equal(openedUrls.length, 2);
  assert.match(openedUrls[1], /^file:\/\//);

  const hoMdRes = await host.openHandoff(scope, workspace, { projectId: existingProj.id, format: 'md', botId: 'bot-a' });
  assert.equal(hoMdRes.ok, true);
  assert(fs.existsSync(hoMdRes.path));
  assert.equal(openedPaths.length, 1);
  assert.equal(openedPaths[0], hoMdRes.path);
  assert.equal(bots[0].projectHandoffs[0].projectId, existingProj.id);
});

test('openbot-local-discovery.js matches defaultBotId across ref.id, botId and id on autoPreselectDiscoveredProjects', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-local-discovery.js'), 'utf8');
  const makeNode = tag => {
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      style: {},
      dataset: {},
      children: [],
      className: '',
      hidden: false,
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        toggle(c, f) { if (f === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); }
      },
      append(...items) { items.forEach(i => { if (i && typeof i === 'object') node.children.push(i); }); },
      appendChild(i) { if (i && typeof i === 'object') node.children.push(i); return i; },
      replaceChildren(...items) { node.children = []; node.append(...items); },
      addEventListener() {},
      removeEventListener() {},
      setAttribute() {},
      getAttribute() { return null; },
      focus() {},
      contains() { return false; },
      querySelector() { return null; },
      querySelectorAll() { return []; }
    };
    Object.defineProperty(node, 'childNodes', { get() { return node.children; } });
    return node;
  };
  const win = {
    document: {
      activeElement: null,
      body: makeNode('body'),
      createElement: tag => makeNode(tag),
      addEventListener() {},
      removeEventListener() {}
    },
    api: { localDiscovery: () => Promise.resolve({ ok: true, status: 'idle', roots: [], spaceId: 'personal', scopeRevision: 1 }) },
    crypto: { randomUUID: () => 'uuid-test-1' },
    CustomEvent: function (n, o) { this.type = n; this.detail = o?.detail; },
    dispatchEvent: () => {}
  };
  const context = vm.createContext({ window: win, Node: { DOCUMENT_POSITION_FOLLOWING: 4 } });
  vm.runInContext(src, context);

  assert.equal(typeof win.OpenBotLocalDiscovery.openOverviewWeb, 'function');
  assert.equal(typeof win.OpenBotLocalDiscovery.openHandoff, 'function');
  assert.equal(typeof win.OpenBotLocalDiscovery.generateHandoff, 'function');
  assert.equal(typeof win.OpenBotLocalDiscovery.listHandoffs, 'function');

  for (const [label, defId, botEntry, expectedRefId] of [
    ['by ref.id', 'ref-1', { ref: { type: 'BotInstanceRef', id: 'ref-1' }, botId: 'legacy-1', id: 'legacy-1', name: 'One' }, 'ref-1'],
    ['by botId', 'legacy-2', { ref: { type: 'BotInstanceRef', id: 'ref-2' }, botId: 'legacy-2', name: 'Two' }, 'ref-2'],
    ['by id', 'legacy-3', { ref: { type: 'BotInstanceRef', id: 'ref-3' }, id: 'legacy-3', name: 'Three' }, 'ref-3']
  ]) {
    const dlg = win.OpenBotLocalDiscovery.open({
      scope: { spaceId: 'personal', scopeRevision: 1 },
      defaultBotId: defId
    });
    assert(dlg, label);
    assert.equal(dlg.defaultBotId(), defId);
    dlg.autoPreselectDiscoveredProjects({
      scanId: 'scan-1',
      bots: [botEntry],
      projects: [
        {
          id: 'proj-new',
          name: 'NewRepo',
          status: 'new',
          roots: [{ path: '/tmp/new-repo', name: 'new-repo', status: 'ready', existingProjects: [] }]
        },
        {
          id: 'proj-existing',
          name: 'ExistingRepo',
          status: 'existing',
          existingProjects: [{ id: 'ep-1', name: 'ExistingRepo' }],
          roots: [{ path: '/tmp/existing-repo', name: 'existing-repo', status: 'ready', existingProjects: [{ id: 'ep-1', name: 'ExistingRepo' }] }]
        }
      ]
    });
    const newDraft = dlg.projectImportDraft.get('proj-new');
    assert(newDraft, label + ': new project preselected');
    assert.equal(newDraft.botChoice, expectedRefId, label + ': matched default Bot ref');
    assert.equal(dlg.projectImportDraft.has('proj-existing'), false, label + ': existing project skipped');
    dlg.close();
  }
});

test('fs-identity tolerates macOS APFS st.dev drift while rejecting ino/birthtime/symlink tampering and non-darwin drift', () => {
  const savedId = '16777230:123456:1700000000000000000';
  const driftedDevId = '16777232:123456:1700000000000000000';
  const alteredInoId = '16777232:999999:1700000000000000000';
  const alteredBirthId = '16777232:123456:1800000000000000000';

  assert.deepEqual(parseFilesystemIdentity(savedId), {
    dev: '16777230',
    ino: '123456',
    birthtime: '1700000000000000000'
  });
  assert.equal(parseFilesystemIdentity('invalid'), null);
  assert.equal(parseFilesystemIdentity('1:0:1700000000000000000'), null);

  assert.equal(sameFilesystemIdentity(savedId, driftedDevId, 'darwin'), true);
  assert.equal(sameFilesystemIdentity(savedId, driftedDevId, 'linux'), false);
  assert.equal(sameFilesystemIdentity(savedId, alteredInoId, 'darwin'), false);
  assert.equal(sameFilesystemIdentity(savedId, alteredBirthId, 'darwin'), false);

  const savedRoot = { dev: '16777230', ino: '123456', birthtime: '1700000000000000000' };
  const liveDriftedStat = {
    isSymbolicLink: () => false,
    isDirectory: () => true,
    dev: 16777232n,
    ino: 123456n,
    birthtimeNs: 1700000000000000000n
  };
  assert.equal(sameDirectoryStat(savedRoot, liveDriftedStat, 'darwin'), true);
  assert.equal(sameDirectoryStat(savedRoot, liveDriftedStat, 'linux'), false);
  assert.equal(sameDirectoryStat(savedRoot, { ...liveDriftedStat, isSymbolicLink: () => true }, 'darwin'), false);
  assert.equal(sameDirectoryStat(savedRoot, { ...liveDriftedStat, isDirectory: () => false }, 'darwin'), false);
  assert.equal(sameDirectoryStat(savedRoot, { ...liveDriftedStat, ino: 999999n }, 'darwin'), false);
  assert.equal(sameDirectoryStat(savedRoot, { ...liveDriftedStat, birthtimeNs: 1800000000000000000n }, 'darwin'), false);
});

test('LocalDiscoveryHost.verifyRoots and UnifiedWorkspaceService tolerate macOS st.dev drift and reject replaced directories', async t => {
  const root = makeRealTmpDir(t, 'openbot-devdrift-');
  const wsDir = path.join(root, 'workspace');
  const discDir = path.join(root, 'discovery');
  const repoA = path.join(root, 'repo-drift-a');
  fs.mkdirSync(repoA, { recursive: true });
  execFileSync('git', ['-C', repoA, 'init', '-q'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(repoA, 'package.json'), JSON.stringify({ name: 'repo-drift-a' }));

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const workspace = new UnifiedWorkspaceService({
    dir: wsDir,
    getSnapshot: () => ({ bots: [], legacyTasks: [] }),
    getBot: () => null,
    getLegacyMessages: () => [],
    describeExecution: () => ({}),
    execute: () => ({}),
    fileOptions: { watch: false }
  });
  await workspace.files.ready();
  t.after(async () => {
    if (!workspace.closed) await workspace.close();
  });
  workspace.state(scope);
  const project = workspace.command({ ...scope, action: 'createProject', operationId: 'p-drift', name: 'Repo Drift A' }).entity;
  const binding = workspace.bindRoot({ ...scope, projectId: project.id, operationId: 'b-drift' }, repoA).entity;

  const host = new LocalDiscoveryHost({
    dir: discDir,
    authorize: s => s.spaceId === 'personal' && s.scopeRevision === 1,
    getBots: () => [],
    analyze: async () => '{}'
  });
  t.after(async () => {
    await host.close();
  });
  await host.chooseRoots(scope, [repoA]);
  await host.close();
  await workspace.close();

  const liveStat = fs.lstatSync(repoA, { bigint: true });
  const driftedDev = String(BigInt(liveStat.dev) + 2n);

  // Mutate persisted dev in discovery.json to simulate APFS st.dev reboot shift
  const discFile = path.join(discDir, 'discovery.json');
  const discJson = JSON.parse(fs.readFileSync(discFile, 'utf8'));
  discJson.roots[0].dev = driftedDev;
  fs.writeFileSync(discFile, JSON.stringify(discJson, null, 2));

  // Mutate persisted RootBinding.filesystemIdentity dev in workspace.db
  const wsDb = new DatabaseSync(path.join(wsDir, 'workspace.db'));
  const row = wsDb.prepare('SELECT id, body FROM entities WHERE id = ?').get(binding.id);
  const parsed = JSON.parse(row.body);
  const [, inoPart, birthPart] = String(parsed.filesystemIdentity).split(':');
  parsed.filesystemIdentity = `${driftedDev}:${inoPart}:${birthPart}`;
  wsDb.prepare('UPDATE entities SET body = ? WHERE id = ?').run(JSON.stringify(parsed), binding.id);
  wsDb.close();

  const workspace2 = new UnifiedWorkspaceService({
    dir: wsDir,
    getSnapshot: () => ({ bots: [], legacyTasks: [] }),
    getBot: () => null,
    getLegacyMessages: () => [],
    describeExecution: () => ({}),
    execute: () => ({}),
    fileOptions: { watch: false }
  });
  t.after(async () => {
    if (!workspace2.closed) await workspace2.close();
  });
  await workspace2.files.ready();
  const host2 = new LocalDiscoveryHost({
    dir: discDir,
    authorize: s => s.spaceId === 'personal' && s.scopeRevision === 1,
    getBots: () => [],
    analyze: async () => '{}'
  });
  t.after(async () => {
    await host2.close();
  });

  if (process.platform === 'darwin') {
    const publicRec = workspace2.publicRoot(workspace2.read(scope.spaceId, 'RootBinding', binding.id));
    assert.equal(publicRec.status, 'online');
    const resolvedRoot = workspace2.root(scope.spaceId, binding.id);
    assert.equal(resolvedRoot.canonicalPath, repoA);

    await host2.scan(scope);
    await host2.job;
    const scanState = host2.state(scope);
    assert.equal(scanState.status, 'scanned');
    assert.ok(scanState.inventory && scanState.inventory.projects.length >= 1);
    const healedJson = JSON.parse(fs.readFileSync(discFile, 'utf8'));
    assert.equal(healedJson.roots[0].dev, String(liveStat.dev));
  }

  // Genuine replacement of directory (new inode/birthtime at same path) must fail cleanly
  const movedAside = repoA + '-replaced-old';
  fs.renameSync(repoA, movedAside);
  fs.mkdirSync(repoA, { recursive: true });

  await assert.rejects(() => host2.verifyRoots(), err => err && err.code === 'DISCOVERY_ROOT_CHANGED');
  assert.throws(() => workspace2.root(scope.spaceId, binding.id), err => err && err.code === 'UW_ROOT_REPLACED');
});

test('isUsefulProjectPath rejects temp/system/benchmark paths and preserves real project directories', () => {
  const home = os.homedir();
  assert.equal(isUsefulProjectPath('/'), false);
  assert.equal(isUsefulProjectPath(home), false);
  assert.equal(isUsefulProjectPath('/tmp'), false);
  assert.equal(isUsefulProjectPath('/private/tmp'), false);
  assert.equal(isUsefulProjectPath(os.tmpdir()), false);
  assert.equal(isUsefulProjectPath('/System/Volumes/Data'), false);
  assert.equal(isUsefulProjectPath('/Library/Application Support'), false);
  assert.equal(isUsefulProjectPath(path.join(home, 'Library', 'Application Support', 'openbot')), false);
  assert.equal(isUsefulProjectPath('/Volumes/SanDisk/Builds/bot-benchmark-tmp/demo'), false);
  assert.equal(isUsefulProjectPath('/Volumes/SanDisk/OpenBot/unified-final-release-20261123/source'), true);
});

test('DiscoveryDialog expands settings + exposes recovery actions on failed state, and preselects unbound existing projects when defaultBotId is set', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-local-discovery.js'), 'utf8');
  const dataKey = name => String(name).replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const makeDomNode = (tag, doc) => {
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      style: { setProperty() {}, removeProperty() {} },
      dataset: {},
      attrs: {},
      events: {},
      children: [],
      className: '',
      hidden: false,
      disabled: false,
      open: false,
      value: '',
      checked: false,
      _text: '',
      classes: new Set(),
      classList: {
        add(...names) { names.forEach(n => node.classes.add(n)); },
        remove(...names) { names.forEach(n => node.classes.delete(n)); },
        toggle(n, f) { if (f === undefined) f = !node.classes.has(n); if (f) node.classes.add(n); else node.classes.delete(n); },
        contains(n) { return node.classes.has(n); }
      },
      append(...items) {
        items.forEach(i => {
          if (i && typeof i === 'object') { i.parentNode = node; node.children.push(i); }
        });
      },
      appendChild(i) { if (i && typeof i === 'object') { i.parentNode = node; node.children.push(i); } return i; },
      removeChild(i) { const idx = node.children.indexOf(i); if (idx >= 0) node.children.splice(idx, 1); if (i) i.parentNode = null; return i; },
      replaceChildren(...items) { node.children = []; node._text = ''; node.append(...items); },
      addEventListener(n, fn) { (node.events[n] ||= []).push(fn); },
      removeEventListener() {},
      setAttribute(n, v) { node.attrs[n] = String(v); if (n.startsWith('data-')) node.dataset[dataKey(n)] = String(v); },
      getAttribute(n) { return n.startsWith('data-') ? (node.dataset[dataKey(n)] ?? null) : (node.attrs[n] ?? null); },
      remove() {
        if (!node.parentNode) return;
        const idx = node.parentNode.children.indexOf(node);
        if (idx >= 0) node.parentNode.children.splice(idx, 1);
        node.parentNode = null;
      },
      focus() { if (doc) doc.activeElement = node; },
      contains(target) { return target === node || node.children.some(c => c.contains(target)); },
      querySelectorAll(sel) {
        const attrMatch = String(sel).match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
        const out = [];
        const walk = cur => cur.children.forEach(ch => {
          if (attrMatch) {
            const val = ch.getAttribute(attrMatch[1]);
            if (val !== null && (attrMatch[2] === undefined || val === attrMatch[2])) out.push(ch);
          }
          walk(ch);
        });
        walk(node);
        return out;
      },
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; }
    };
    Object.defineProperty(node, 'childNodes', { get() { return node.children; } });
    Object.defineProperty(node, 'textContent', {
      get() { return node._text + node.children.map(c => c.textContent).join(''); },
      set(v) { node._text = String(v ?? ''); node.children = []; }
    });
    return node;
  };
  const doc = { activeElement: null, addEventListener() {}, removeEventListener() {} };
  doc.createElement = tag => makeDomNode(tag, doc);
  doc.body = makeDomNode('body', doc);
  doc.activeElement = doc.body;
  const win = {
    document: doc,
    api: { localDiscovery: () => Promise.resolve({ ok: true, status: 'idle', roots: [], spaceId: 'personal', scopeRevision: 1 }) },
    crypto: { randomUUID: () => 'uuid-test-2' },
    CustomEvent: function (n, o) { this.type = n; this.detail = o?.detail; },
    dispatchEvent: () => {}
  };
  vm.runInContext(src, vm.createContext({ window: win, Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, setTimeout, clearTimeout }));

  // 1. Failed state recovery UX
  const dlg = win.OpenBotLocalDiscovery.open({
    scope: { spaceId: 'personal', scopeRevision: 1 },
    defaultBotId: 'botstudio'
  });
  dlg.stateLoaded = true;
  dlg.stateLoading = false;
  dlg.scanSettingsOpen = false;
  dlg.state = {
    ok: true,
    spaceId: 'personal',
    scopeRevision: 1,
    status: 'failed',
    error: { code: 'DISCOVERY_ROOT_CHANGED', message: '扫描目录已移动或替换，请重新选择' },
    roots: [{ path: '/tmp/repo-1', name: 'repo-1', selected: true }],
    agentOptions: [],
    selectedAgentIds: [],
    inventory: null
  };
  dlg.render();
  assert.equal(dlg.scanSettingsOpen, true);
  assert.ok(dlg.content.querySelector('[data-owld-scan-settings="true"]').open, 'scan settings must auto-open on failure');
  assert.ok(dlg.footerLeft.querySelector('[data-owld-action="choose-roots"]'), 'choose-roots button must be exposed on failure');
  assert.ok(dlg.footerLeft.querySelector('[data-owld-action="web-overview"]'), 'web-overview button must be exposed on failure');

  // 2. Existing-project preselection & unbound quick button when defaultBotId matches
  const bots = [
    { ref: { type: 'BotInstanceRef', id: 'botref_harvis' }, botId: 'wave_brain', name: 'HarvisBrain' },
    { ref: { type: 'BotInstanceRef', id: 'botref_studio' }, botId: 'botstudio', name: 'botstudio' }
  ];
  const existingOnlyProjects = [
    {
      id: 'p-bound-studio',
      name: 'Already Studio',
      status: 'existing',
      existingProjects: [{ id: 'ep-bound', name: 'Already Studio', bots: [{ ref: { type: 'BotInstanceRef', id: 'botref_studio' } }] }],
      roots: [{ path: '/tmp/already-studio', name: 'already-studio', status: 'ready', existingProjects: [{ id: 'ep-bound' }] }]
    }
  ];
  for (let i = 1; i <= 7; i++) {
    existingOnlyProjects.push({
      id: `p-unbound-${i}`,
      name: `Repo Unbound ${i}`,
      status: 'existing',
      existingProjects: [{ id: `ep-${i}`, name: `Repo Unbound ${i}`, bots: [{ ref: { type: 'BotInstanceRef', id: 'botref_harvis' } }] }],
      roots: [{ path: `/tmp/unbound-${i}`, name: `unbound-${i}`, status: 'ready', existingProjects: [{ id: `ep-${i}` }] }]
    });
  }
  const preview = { scanId: 'scan-existing-only', bots, projects: existingOnlyProjects };
  dlg.autoPreselectDiscoveredProjects(preview);

  assert.equal(dlg.projectImportDraft.has('p-bound-studio'), false, 'already-bound project stays unchecked');
  for (let i = 1; i <= 5; i++) {
    const draft = dlg.projectImportDraft.get(`p-unbound-${i}`);
    assert.ok(draft && draft.paths.size === 1, `top unbound project ${i} should be preselected`);
    assert.equal(draft.botChoice, 'botref_studio');
  }
  assert.equal(dlg.projectImportDraft.has('p-unbound-6'), false, 'auto-preselection caps at top 5 unbound existing projects');

  dlg.state.status = 'scanned';
  dlg.state.inventory = { id: 'scan-existing-only', status: 'complete', projects: [{ id: 'x', name: 'x' }] };
  dlg.projectPreview = preview;
  dlg.render();
  assert.ok(dlg.content.querySelector('[data-owld-import-select-unbound="true"]'), 'renderProjectImport must render select-unbound quick link');
  dlg.close();
});

test('renderDiscoveryOverviewHtml includes unbound filter tab, button, and defaultBot helpers', () => {
  const html = renderDiscoveryOverviewHtml({
    token: 'tok-test-123456',
    apiBaseUrl: 'http://127.0.0.1:12345',
    initialPayload: {
      scanId: 'scan-html-1',
      defaultBotId: 'botstudio',
      projects: [],
      bots: [{ ref: { type: 'BotInstanceRef', id: 'botref_studio' }, botId: 'botstudio', name: 'botstudio' }]
    }
  });
  assert.match(html, /data-filter="unbound"/);
  assert.match(html, /id="btn-select-unbound"/);
  assert.match(html, /function resolveDefaultBotRefId\(\)/);
  assert.match(html, /function isBoundToDefaultBot\(/);
});

test('openbot-unified-workspace empty bound projects card exposes Bind existing project button calling openProfileAssociations', () => {
  const unifiedSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-unified-workspace.js'), 'utf8');
  const extractFn = name => {
    const start = unifiedSrc.indexOf('function ' + name + '(');
    assert(start >= 0, 'missing function ' + name);
    for (let end = unifiedSrc.indexOf('}', start); end >= 0; end = unifiedSrc.indexOf('}', end + 1)) {
      const candidate = unifiedSrc.slice(start, end + 1);
      try { new vm.Script('(' + candidate + ')'); return candidate; } catch (_) {}
    }
    assert.fail('incomplete function ' + name);
  };
  const dataKey = name => String(name).replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const makeNode = tag => {
    const n = {
      tagName: String(tag).toUpperCase(),
      children: [],
      dataset: {},
      attrs: {},
      events: {},
      style: { setProperty() {}, removeProperty() {} },
      _text: '',
      className: '',
      hidden: false,
      disabled: false,
      classList: {
        add() {}, remove() {}, toggle() {}, contains() { return false; }
      },
      append(...items) { items.forEach(i => { if (i && typeof i === 'object') { i.parentNode = n; n.children.push(i); } }); },
      appendChild(i) { if (i && typeof i === 'object') { i.parentNode = n; n.children.push(i); } return i; },
      replaceChildren(...items) { n.children = []; n._text = ''; n.append(...items); },
      addEventListener(name, fn) { (n.events[name] ||= []).push(fn); },
      setAttribute(k, v) { n.attrs[k] = String(v); if (k.startsWith('data-')) n.dataset[dataKey(k)] = String(v); },
      getAttribute(k) { return k.startsWith('data-') ? (n.dataset[dataKey(k)] ?? null) : (n.attrs[k] ?? null); },
      focus() {},
      closest() { return null; },
      contains(target) { return target === n || n.children.some(c => c.contains(target)); },
      querySelector(sel) { return n.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const m = String(sel).match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
        const out = [];
        const walk = cur => cur.children.forEach(ch => {
          if (m && ch.getAttribute(m[1]) !== null && (m[2] === undefined || ch.getAttribute(m[1]) === m[2])) out.push(ch);
          walk(ch);
        });
        walk(n);
        return out;
      }
    };
    Object.defineProperty(n, 'textContent', {
      get() { return n._text + n.children.map(c => c.textContent).join(''); },
      set(v) { n._text = String(v ?? ''); n.children = []; }
    });
    return n;
  };
  const doc = { activeElement: null, createElement: tag => makeNode(tag) };
  doc.body = doc.createElement('body');
  doc.activeElement = doc.body;
  const mount = doc.createElement('section');
  doc.body.appendChild(mount);
  const assocCalls = [];
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const ctx = vm.createContext({
    document: doc,
    root: {},
    Set,
    Array,
    Map,
    Promise,
    associationsMount: mount,
    stopped: false,
    associationEpoch: 0,
    associationKey: '',
    associationStatus: 'idle',
    associationDetail: null,
    associationExpanded: {},
    revokedIndexRoots: new Set(),
    scope,
    currentPageKey: '',
    snapshot: {
      ok: true,
      spaceId: 'personal',
      scopeRevision: 1,
      revision: 1,
      projects: [
        { id: 'proj-1', name: 'Active 1' },
        { id: 'proj-2', name: 'Active 2', archivedAt: 123 }
      ],
      bots: [{ id: 'botref_studio', botId: 'bot_studio', name: 'botstudio' }],
      preferences: { navigationView: 'files' }
    },
    getScope: () => scope,
    getCurrentScope: () => scope,
    getLegacyState: () => ({ activeBotId: 'bot_studio', bots: [{ id: 'bot_studio', name: 'botstudio' }] }),
    getSidebarPreferences: () => ({ sidebarNavigationMode: 'focused' }),
    tr: (zh, en) => en,
    safeName: v => String(v || ''),
    openProfileAssociations: botIds => assocCalls.push(botIds),
    openLocalDiscovery: () => {},
    openProjectRelationships: () => {},
    openEntity: () => {},
    botProjectWork: () => new Map(),
    projectProgressText: () => '暂无运行',
    projectFolderGroups: () => [],
    appendProjectFolderGroups() {},
    bridge: { unifiedWorkspaceDevelopmentPanorama() {} }
  });
  vm.runInContext([
    'el', 'button', 'normalizeRef', 'refKey', 'safeName', 'getCurrentScope', 'sameScope',
    'validResponse', 'legacyContextBot', 'currentAssociationKey', 'associationMessage',
    'botAssociationMode', 'profileSessionMode', 'profileLinkedThreadIds', 'runtimeIdentity',
    'historySourceIcon', 'installLogoFallback', 'creatorAvatar', 'creatorInitials',
    'associationSessionEntry', 'associationRootIds', 'associationFileEntries',
    'renderNeutralIdentity', 'renderAssociationRow', 'captureAssociationFocus',
    'restoreAssociationFocus', 'experimentEnabled', 'focusedNavigation',
    'appendFocusedProjectActions', 'appendProjectDiscoveryAction',
    'appendProjectRelationshipsAction', 'appendBotProjectRuns', 'threadWorkbenchActive',
    'renderBotAssociations'
  ].map(extractFn).join('\n'), ctx);
  const detail = {
    ok: true,
    spaceId: 'personal',
    scopeRevision: 1,
    entity: { type: 'BotInstanceRef', id: 'botref_studio', name: 'botstudio' },
    threads: [],
    files: [],
    roots: [],
    relations: []
  };
  ctx.renderBotAssociations(detail, ctx.currentAssociationKey());

  const bindBtns = mount.querySelectorAll('[data-bot-project-action="empty-bind-existing"]');
  assert.equal(bindBtns.length, 1);
  assert.equal(bindBtns[0].dataset.ouwAction, undefined);
  assert.match(String(bindBtns[0].textContent || ''), /Bind existing project \(1\)/);
  (bindBtns[0].events.click || []).forEach(fn => fn());
  assert.deepEqual(JSON.parse(JSON.stringify(assocCalls)), [['bot_studio']]);
});
