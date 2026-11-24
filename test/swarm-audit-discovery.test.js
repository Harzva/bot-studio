'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

const {
  filesystemIdentity,
  parseFilesystemIdentity,
  sameFilesystemIdentity,
  sameDirectoryStat,
  sameDevInoIdentity
} = require('../src/fs-identity');
const { scanLocalDiscovery } = require('../src/local-discovery');
const { LocalDiscoveryHost } = require('../src/local-discovery-host');
const {
  collectLocalAgentActivity,
  enrichPreviewProjects,
  isUsefulProjectPath
} = require('../src/discovery-priority');
const { renderDiscoveryOverviewHtml } = require('../src/discovery-web-overview');
const { writeProjectHandoffPack, deliverHandoffToBot } = require('../src/project-handoff-pack');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { ProjectConversationService } = require('../src/project-conversation-service');

function makeTmpDir(t, prefix = 'openbot-swarm-disc-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir, pkgName) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'pipe' });
  execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'init'], { stdio: 'pipe' });
  if (pkgName) {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkgName, description: `Repo ${pkgName}` }));
  }
}

async function createWorkspace(t, wsDir, bots = []) {
  const workspace = new UnifiedWorkspaceService({
    dir: wsDir,
    getSnapshot: () => ({ bots: structuredClone(bots), legacyTasks: [] }),
    getBot: ({ botId }) => bots.find(b => b.id === botId) || null,
    getLegacyMessages: () => [],
    describeExecution: () => ({}),
    execute: () => ({}),
    fileOptions: { watch: false }
  });
  await workspace.files.ready();
  t.after(async () => {
    if (!workspace.closed) await workspace.close();
  });
  return workspace;
}

// ============================================================================
// D-1: Stale disappeared agent in persisted selectedAgentIds
// ============================================================================
test('D-1: disappeared persisted agent does not crash ensureInventoryForOverview or chooseRoots, while explicit selectAgents/scan stay strict', async t => {
  const base = makeTmpDir(t, 'openbot-d1-');
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const repoA = path.join(base, 'repo-a');
  initGitRepo(repoA, 'repo-a');

  const codexHome = path.join(base, 'codex-home');
  const kimiHome = path.join(base, 'kimi-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(kimiHome, { recursive: true });

  const agentHomes = [
    { runtime: 'codex', path: codexHome },
    { runtime: 'kimi', path: kimiHome }
  ];
  const discDir = path.join(base, 'discovery');
  const host = new LocalDiscoveryHost({
    dir: discDir,
    authorize: s => s.spaceId === 'personal' && s.scopeRevision === 1,
    getBots: () => [],
    analyze: async () => '{}',
    agentHomes
  });
  t.after(() => host.close());

  host.selectAgents(scope, ['codex', 'kimi']);
  await host.chooseRoots(scope, [repoA]);

  // Simulate ~/.kimi disappearing later (uninstalled/moved)
  fs.rmSync(kimiHome, { recursive: true, force: true });

  // state() already hides unavailable kimi
  assert.deepEqual(host.state(scope).selectedAgentIds, ['codex']);

  // ensureInventoryForOverview must succeed using surviving available agents and prune persisted stale ID
  const inv = await host.ensureInventoryForOverview(scope, null);
  assert.equal(inv.projects.length, 1);
  assert.deepEqual(host.data.selectedAgentIds, ['codex']);

  // Replace codexHome with symlink -> ensureInventoryForOverview must NOT scan symlinked home
  const movedCodex = path.join(base, 'codex-moved');
  fs.renameSync(codexHome, movedCodex);
  fs.symlinkSync(movedCodex, codexHome);
  host.data.inventory = null;
  const invNoAgent = await host.ensureInventoryForOverview(scope, null);
  assert.equal(invNoAgent.agentSources.length, 0);
  assert.deepEqual(host.data.selectedAgentIds, []);

  // Explicit selectAgents and scan MUST remain strict
  assert.throws(() => host.selectAgents(scope, ['kimi']), err => err.code === 'DISCOVERY_AGENT_UNAVAILABLE');
  assert.throws(() => host.selectAgents(scope, ['codex']), err => err.code === 'DISCOVERY_AGENT_UNAVAILABLE');
  assert.throws(() => host.scan(scope, ['kimi']), err => err.code === 'DISCOVERY_AGENT_UNAVAILABLE');

  // chooseRoots prunes already-unavailable persisted IDs without throwing
  host.data.selectedAgentIds = ['kimi'];
  const afterChoose = await host.chooseRoots(scope, [repoA]);
  assert.deepEqual(afterChoose.selectedAgentIds, []);
  assert.deepEqual(host.data.selectedAgentIds, []);
});

// ============================================================================
// D-2: Single missing/unmounted root & replaced root handling
// ============================================================================
test('D-2: single missing root does not block ensureInventoryForOverview or importProjects for valid roots; replaced roots are never auto-adopted', async t => {
  const base = makeTmpDir(t, 'openbot-d2-');
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const repoA = path.join(base, 'repo-a');
  const repoB = path.join(base, 'repo-b');
  const repoReplaced = path.join(base, 'repo-replaced');
  initGitRepo(repoA, 'repo-a');
  initGitRepo(repoB, 'repo-b');
  initGitRepo(repoReplaced, 'repo-replaced');

  const bots = [{ id: 'bot-1', name: 'Bot One', files: [], skills: [], messages: [] }];
  const workspace = await createWorkspace(t, path.join(base, 'ws'), bots);
  workspace.state(scope);

  const host = new LocalDiscoveryHost({
    dir: path.join(base, 'disc'),
    authorize: s => s.spaceId === 'personal' && s.scopeRevision === 1,
    getBots: () => bots,
    analyze: async () => '{}',
    agentHomes: []
  });
  t.after(() => host.close());

  // 1. Scan [repoA, repoB], then delete repoB -> importProjects on repoA MUST succeed!
  await host.chooseRoots(scope, [repoA, repoB]);
  host.scan(scope, []);
  await host.job;
  const projA = host.data.inventory.projects.find(p => p.canonicalPath === repoA);
  assert.ok(projA);

  fs.rmSync(repoB, { recursive: true, force: true });

  const receipt = await host.importProjects(scope, workspace, {
    scanId: host.data.inventory.id,
    operationId: 'op-d2-import-a',
    projects: [{ projectId: projA.id, rootPaths: [repoA] }]
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.projects.length, 1);
  assert.equal(receipt.projects[0].roots[0].path, repoA);

  // 2. bindDiscoveredRoot on deleted path throws structured DISCOVERY_PROJECT_CHANGED (not raw ENOENT)
  const projB = host.data.inventory.projects.find(p => p.canonicalPath === repoB);
  assert.ok(projB);
  await assert.rejects(
    host.bindDiscoveredRoot({ workspace, spaceId: 'personal', scopeRevision: 1, projectId: 'p-x', scanProject: projB, operationId: 'bind-b' }),
    err => err.code === 'DISCOVERY_ROOT_CHANGED' || err.code === 'DISCOVERY_PROJECT_CHANGED'
  );

  // 3. ensureInventoryForOverview prunes missing repoB and NEVER auto-adopts replaced repoReplaced
  await host.chooseRoots(scope, [repoA, repoReplaced]);
  // Re-add missing repoB directly into persisted roots to simulate unmounted drive
  host.data.roots.push({ id: 'root_missing', path: repoB, name: 'repo-b', selected: true, dev: '1', ino: '999999999', birthtime: '1700000000000000000' });
  // Replace repoReplaced on disk (rename + mkdir -> new inode/birthtime)
  fs.renameSync(repoReplaced, repoReplaced + '-orig');
  initGitRepo(repoReplaced, 'repo-replaced-impostor');
  host.data.inventory = null;

  const inv = await host.ensureInventoryForOverview(scope, workspace);
  assert.equal(inv.projects.length, 1);
  assert.equal(inv.projects[0].canonicalPath, repoA);
  assert.deepEqual(host.data.roots.map(r => r.path), [repoA]);

  // 4. Replacing enclosing root of a selected project STILL rejects importProjects with DISCOVERY_ROOT_CHANGED
  fs.renameSync(repoA, repoA + '-orig');
  initGitRepo(repoA, 'repo-a-impostor');
  await assert.rejects(
    host.importProjects(scope, workspace, {
      scanId: inv.id,
      operationId: 'op-d2-replaced-a',
      projects: [{ projectId: inv.projects[0].id, rootPaths: [repoA] }]
    }),
    err => err.code === 'DISCOVERY_ROOT_CHANGED'
  );
});

// ============================================================================
// D-3: generateHandoffs & openHandoff on Bot-unattached project, missing batch pid, and botref_ ID
// ============================================================================
test('D-3: generateHandoffs & openHandoff work for Bot-unattached projects, skip NOT_FOUND in batches, and resolve botref_ IDs', async t => {
  const base = makeTmpDir(t, 'openbot-d3-');
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const repoUnattached = path.join(base, 'repo-unattached');
  initGitRepo(repoUnattached, 'repo-unattached');

  const bots = [{ id: 'bot-legacy-1', name: 'Legacy Bot', files: [], skills: [], messages: [] }];
  const workspace = await createWorkspace(t, path.join(base, 'ws'), bots);
  workspace.state(scope);

  const proj = workspace.command({ ...scope, action: 'createProject', operationId: 'p-unattached', name: 'Unattached Project' }).entity;
  workspace.bindRoot({ ...scope, projectId: proj.id, operationId: 'r-unattached' }, repoUnattached);

  const handoffDir = path.join(base, 'handoffs');
  const openedUrls = [];
  const deliveredCalls = [];

  const host = new LocalDiscoveryHost({
    dir: path.join(base, 'disc'),
    handoffDir,
    authorize: s => s.spaceId === 'personal' && s.scopeRevision === 1,
    getBots: () => bots,
    analyze: async () => '{}',
    openExternal: async url => { openedUrls.push(url); },
    deliverHandoff: async ({ project, forceBotId }) => {
      deliveredCalls.push({ projectId: project.id, forceBotId });
      const targetBot = bots.find(b => b.id === forceBotId) || null;
      const rec = writeProjectHandoffPack({
        baseDir: handoffDir,
        project,
        summary: { canonicalPath: project.canonicalPath, manifests: ['package.json'], gitBranch: 'main', ruleFiles: [], topEntries: [] },
        metrics: { lastActiveAt: Date.now(), sessionCount: 0, agentCount: 0, activeAgents: [], tokenTotal: 0, tokenStatus: 'unavailable', humanInterventions: 0, humanInterventionsSource: 'unavailable' },
        priority: { score: 20, tier: 'normal', reasons: [] },
        bot: targetBot ? { botId: targetBot.id, botName: targetBot.name } : null
      });
      if (targetBot) deliverHandoffToBot({ bot: targetBot, handoff: rec });
      return rec;
    }
  });
  t.after(() => host.close());

  // 1. Bot-unattached project with omitted botId must NOT throw INVALID_ARGUMENT on nonexistent bot_attached_project
  const openRes = await host.openHandoff(scope, workspace, { projectId: proj.id, format: 'html' });
  assert.equal(openRes.ok, true);
  assert.ok(fs.existsSync(openRes.path));
  assert.equal(openedUrls.length, 1);

  // 2. Batch with a missing projectId skips NOT_FOUND cleanly and generates for valid project
  const batchRes = await host.generateHandoffs(scope, workspace, { projectIds: ['proj_nonexistent_123', proj.id] });
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.handoffs.length, 1);
  assert.equal(batchRes.handoffs[0].projectId, proj.id);

  // 3. Passing BotInstanceRef.id (botref_...) resolves to legacy botId and delivers to bot
  const botRef = workspace.botReference('personal', 'bot-legacy-1');
  assert.ok(botRef.id.startsWith('botref_'));
  const refRes = await host.generateHandoffs(scope, workspace, { projectId: proj.id, botId: botRef.id });
  assert.equal(refRes.ok, true);
  assert.equal(deliveredCalls.at(-1).forceBotId, 'bot-legacy-1');
  assert.equal(bots[0].projectHandoffs[0].projectId, proj.id);
});

// ============================================================================
// D-4: Exact Codex/OpenCode session counts (>5 / >3) + Bot Studio workspace threads in previewProjects
// ============================================================================
test('D-4: aggregate Codex (>5) & OpenCode (>3) session counts are never truncated and previewProjects includes live Bot Studio threads', async t => {
  const base = makeTmpDir(t, 'openbot-d4-');
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const repo = path.join(base, 'flagship-repo');
  initGitRepo(repo, 'flagship-repo');

  const codexHome = path.join(base, 'codex-home');
  const opencodeHome = path.join(base, 'opencode-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(opencodeHome, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000) - 60;
  const nowMs = Date.now() - 30000;

  // Insert 25 Codex sessions (> LIMIT 5)
  const codexDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  codexDb.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, tokens_used INTEGER, updated_at INTEGER, has_user_event INTEGER, git_branch TEXT, model TEXT, first_user_message TEXT, title TEXT, name TEXT, rollout_path TEXT, archived INTEGER);`);
  const insCodex = codexDb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)');
  for (let i = 1; i <= 25; i++) {
    insCodex.run(`codex-${i}`, repo, 10000, nowSec - i, 2, 'main', 'gpt-5', `Codex task ${i}`, `Codex ${i}`, '', '');
  }
  codexDb.close();

  // Insert 12 OpenCode sessions (> LIMIT 3)
  const ocDb = new DatabaseSync(path.join(opencodeHome, 'opencode.db'));
  ocDb.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER, tokens_input INTEGER, tokens_output INTEGER);`);
  const insOc = ocDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, 0, 500, 500)');
  for (let i = 1; i <= 12; i++) {
    insOc.run(`oc-${i}`, repo, `OpenCode ${i}`, nowMs - i * 1000);
  }
  ocDb.close();

  const buckets = collectLocalAgentActivity({
    agentHomes: [
      { runtime: 'codex', path: codexHome },
      { runtime: 'opencode', path: opencodeHome }
    ]
  });
  const bucket = buckets.get(repo);
  assert.ok(bucket);
  assert.equal(bucket.sessionCount, 37, 'must report full 25 + 12 = 37 sessions, not 5 + 3 = 8');
  assert.equal(bucket.agents.get('codex').sessions, 25);
  assert.equal(bucket.agents.get('opencode').sessions, 12);

  // Verify LocalDiscoveryHost.previewProjects includes Bot Studio unified threads even with cached agent buckets
  const bots = [{ id: 'bot-s', name: 'Studio Bot', model: 'deepseek-flash', harness: 'dsh', agent: null, executionLocation: 'local', files: [], skills: [], messages: [] }];
  const workspace = await createWorkspace(t, path.join(base, 'ws'), bots);
  workspace.state(scope);
  const wsProj = workspace.command({ ...scope, action: 'createProject', operationId: 'p-studio', name: 'Flagship' }).entity;
  workspace.bindRoot({ ...scope, projectId: wsProj.id, operationId: 'r-studio' }, repo);
  const conv = new ProjectConversationService({
    workspace,
    authorizeScope: s => s.spaceId === 'personal',
    getConversationBot: ({ spaceId }) => workspace.botReference(spaceId, 'bot-s')
  });
  await conv.createChat({ ...scope, projectId: wsProj.id, operationId: 'th-1', title: 'Studio Thread 1' });
  await conv.createChat({ ...scope, projectId: wsProj.id, operationId: 'th-2', title: 'Studio Thread 2' });

  const host = new LocalDiscoveryHost({
    dir: path.join(base, 'disc'),
    authorize: s => s.spaceId === 'personal' && s.scopeRevision === 1,
    getBots: () => bots,
    analyze: async () => '{}',
    agentHomes: [
      { runtime: 'codex', path: codexHome },
      { runtime: 'opencode', path: opencodeHome }
    ]
  });
  t.after(() => host.close());

  await host.chooseRoots(scope, [repo]);
  host.scan(scope, ['codex', 'opencode']);
  await host.job;

  const preview = host.previewProjects(scope, workspace);
  const item = preview.projects.find(p => p.canonicalPath === repo);
  assert.ok(item);
  assert.equal(item.metrics.sessionCount, 39, '25 codex + 12 opencode + 2 studio threads = 39');
  assert.equal(item.metrics.agentCount, 3);
  assert.equal(item.metrics.activeAgents.find(a => a.runtime === 'codex').sessions, 25);
  assert.equal(item.metrics.activeAgents.find(a => a.runtime === 'opencode').sessions, 12);
  assert.equal(item.metrics.activeAgents.find(a => a.runtime === 'studio').sessions, 2);
  assert.ok(item.priority.reasons.includes('高频会话'));

  // Calling previewProjects a second time (hitting _activityCache) must NOT double-count Studio threads
  const preview2 = host.previewProjects(scope, workspace);
  const item2 = preview2.projects.find(p => p.canonicalPath === repo);
  assert.equal(item2.metrics.sessionCount, 39);
});

// ============================================================================
// D-5: Web Overview HTML client JS state (existingProjectId, initDrafts, refreshPreview)
// ============================================================================
test('D-5: Web Overview HTML fixes existingProjectId multi-project/sibling selection, initDrafts reset/post-import cleanup, unbound sync & error banner', async () => {
  const initialPayload = {
    scanId: 'scan-web-d5',
    spaceId: 'personal',
    scopeRevision: 1,
    defaultBotId: '',
    bots: [
      { ref: { type: 'BotInstanceRef', id: 'botref_a' }, botId: 'bot-a', name: 'Bot Alpha' },
      { ref: { type: 'BotInstanceRef', id: 'botref_b' }, botId: 'bot-b', name: 'Bot Beta' }
    ],
    projects: [
      {
        id: 'p-multi-ep',
        name: 'MultiEP',
        status: 'existing',
        existingProjects: [
          { id: 'ep-1', name: 'Existing One', bots: [] },
          { id: 'ep-2', name: 'Existing Two', bots: [] }
        ],
        roots: [{
          path: '/Users/demo/multi',
          name: 'multi',
          status: 'ready',
          existingProjects: [{ id: 'ep-1', name: 'Existing One' }, { id: 'ep-2', name: 'Existing Two' }]
        }],
        metrics: { lastActiveAt: Date.now(), sessionCount: 5, agentCount: 1, activeAgents: [] },
        priority: { score: 50, tier: 'medium', reasons: [] },
        summary: { canonicalPath: '/Users/demo/multi', manifests: [], ruleFiles: [], topEntries: [] }
      },
      {
        id: 'p-sibling',
        name: 'SiblingWT',
        status: 'existing',
        existingProjects: [{ id: 'ep-main', name: 'Main Proj', bots: [] }],
        roots: [
          { path: '/Users/demo/main', name: 'main', status: 'ready', existingProjects: [{ id: 'ep-main', name: 'Main Proj' }] },
          { path: '/Users/demo/sibling', name: 'sibling', status: 'ready', existingProjects: [] }
        ],
        metrics: { lastActiveAt: Date.now(), sessionCount: 3, agentCount: 1, activeAgents: [] },
        priority: { score: 40, tier: 'medium', reasons: [] },
        summary: { canonicalPath: '/Users/demo/main', manifests: [], ruleFiles: [], topEntries: [] }
      },
      {
        id: 'p-new',
        name: 'BrandNew',
        status: 'new',
        existingProjects: [],
        roots: [{ path: '/Users/demo/brand-new', name: 'brand-new', status: 'ready', existingProjects: [] }],
        metrics: { lastActiveAt: Date.now(), sessionCount: 1, agentCount: 1, activeAgents: [] },
        priority: { score: 30, tier: 'normal', reasons: [] },
        summary: { canonicalPath: '/Users/demo/brand-new', manifests: [], ruleFiles: [], topEntries: [] }
      }
    ]
  };

  const html = renderDiscoveryOverviewHtml({
    payload: initialPayload,
    apiBaseUrl: 'http://127.0.0.1:49999',
    token: 'tok-d5-1234567890',
    staticSnapshot: false
  });
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'inline script must exist');
  const scriptSrc = scriptMatch[1];
  // Syntax check via vm.Script
  new vm.Script(scriptSrc);

  // Lightweight DOM harness to execute the real client script
  const byId = new Map();
  const makeNode = (tag, id = '') => {
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id,
      type: '',
      value: '',
      checked: false,
      disabled: false,
      className: '',
      style: {},
      dataset: {},
      attrs: {},
      events: {},
      children: [],
      _text: '',
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach(c => this._set.add(c)); },
        remove(...cs) { cs.forEach(c => this._set.delete(c)); },
        toggle(c, f) { if (f === undefined) f = !this._set.has(c); if (f) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); }
      },
      appendChild(ch) { ch.parentNode = node; node.children.push(ch); return ch; },
      replaceChildren(...items) { node.children = []; node._text = ''; items.forEach(i => node.appendChild(i)); },
      addEventListener(ev, fn) { (node.events[ev] ||= []).push(fn); },
      setAttribute(k, v) { node.attrs[k] = String(v); if (k.startsWith('data-')) node.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v); },
      getAttribute(k) { return node.attrs[k] ?? null; },
      querySelectorAll(sel) {
        const out = [];
        const walk = cur => cur.children.forEach(ch => {
          if (sel === '[data-filter]' && ch.dataset.filter !== undefined) out.push(ch);
          else if (sel === '[data-filter="unbound"]' && ch.dataset.filter === 'unbound') out.push(ch);
          else if (sel === 'select[data-existing-target-for]' && ch.tagName === 'SELECT' && ch.dataset.existingTargetFor) out.push(ch);
          walk(ch);
        });
        walk(node);
        return out;
      },
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; }
    };
    Object.defineProperty(node, 'childNodes', { get() { return node.children; } });
    Object.defineProperty(node, 'options', { get() { return node.children.filter(c => c.tagName === 'OPTION'); } });
    Object.defineProperty(node, 'textContent', {
      get() { return node._text + node.children.map(c => c.textContent).join(''); },
      set(v) { node._text = String(v ?? ''); node.children = []; }
    });
    if (id) byId.set(id, node);
    return node;
  };

  const docRoot = makeNode('html');
  const body = makeNode('body');
  docRoot.appendChild(body);
  for (const id of ['kpi-row', 'search-input', 'sort-select', 'btn-select-new', 'btn-select-unbound', 'btn-select-top5', 'btn-clear', 'batch-bot-select', 'btn-apply-batch-bot', 'btn-confirm-import', 'btn-refresh', 'btn-theme', 'status-banner', 'projects-list']) {
    body.appendChild(makeNode(id.includes('select') ? 'select' : id.includes('input') ? 'input' : 'div', id));
  }
  for (const filterVal of ['all', 'new', 'unbound', 'high', 'existing']) {
    const tab = makeNode('button');
    tab.dataset.filter = filterVal;
    body.appendChild(tab);
  }

  let fetchCalls = [];
  let nextPreviewResp = null;
  let nextImportResp = null;

  const doc = {
    documentElement: docRoot,
    body,
    createElement: tag => makeNode(tag),
    getElementById: id => byId.get(id) || null,
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel)
  };

  const ctx = vm.createContext({
    document: doc,
    window: { matchMedia: () => ({ matches: false }) },
    crypto: { randomUUID: () => 'uuid-d5-1' },
    Set, Map, Array, Object, String, Number, Boolean, Date, JSON, Math, Promise, encodeURIComponent, isFinite,
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      if (url.includes('/api/import')) return nextImportResp;
      if (url.includes('/api/preview')) return nextPreviewResp;
      throw new Error('unexpected url: ' + url);
    }
  });
  vm.runInContext(scriptSrc, ctx);

  // 1. Initially defaultBotId='' -> unbound controls hidden
  assert.equal(body.querySelector('[data-filter="unbound"]').style.display, 'none');
  assert.equal(byId.get('btn-select-unbound').style.display, 'none');

  // 2. Check all 3 cards (multi-EP + sibling + new) and run import -> inspect POST payload
  const cards = byId.get('projects-list').children;
  assert.equal(cards.length, 3);
  for (const card of cards) {
    const cb = card.children[0].children[0].children[0];
    if (!cb.checked) {
      cb.checked = true;
      (cb.events.change || []).forEach(fn => fn());
    }
  }
  // Verify target selectors exist for multi-EP and sibling
  const targetSelects = byId.get('projects-list').querySelectorAll('select[data-existing-target-for]');
  assert.equal(targetSelects.length, 2);

  // Switch sibling project to ':new-project' to verify explicit null opt-in, while multi-EP stays on 'ep-1'
  const siblingSel = targetSelects.find(s => s.dataset.existingTargetFor === 'p-sibling');
  assert.ok(siblingSel.options.some(o => o.value === ':new-project'));
  const multiSel = targetSelects.find(s => s.dataset.existingTargetFor === 'p-multi-ep');
  assert.equal(multiSel.value, 'ep-1');
  assert.equal(multiSel.options.some(o => o.value === ':new-project'), false, 'already-bound root must not offer :new-project');

  // Verify explicit ':new-project' selection on sibling worktree emits existingProjectId: null
  siblingSel.value = ':new-project';
  (siblingSel.events.change || []).forEach(fn => fn());
  // And switch back to 'ep-main' to verify default join path too
  siblingSel.value = 'ep-main';
  (siblingSel.events.change || []).forEach(fn => fn());

  nextImportResp = {
    ok: true,
    json: async () => ({
      ok: true,
      receipt: {
        projects: [
          { id: 'ep-1', scanProjectId: 'p-multi-ep', name: 'MultiEP', botRef: { type: 'BotInstanceRef', id: 'botref_a' }, botName: 'Bot Alpha' },
          { id: 'ep-main', scanProjectId: 'p-sibling', name: 'SiblingWT', botRef: { type: 'BotInstanceRef', id: 'botref_a' }, botName: 'Bot Alpha' },
          { id: 'proj-created', scanProjectId: 'p-new', name: 'BrandNew', botRef: { type: 'BotInstanceRef', id: 'botref_new' }, botName: 'BrandNew BOT', botCreated: true }
        ]
      }
    })
  };

  // Post-import preview now sets defaultBotId='bot-b', adds botref_new, marks p-new as existing, marks multi root as changed
  nextPreviewResp = {
    ok: true,
    json: async () => ({
      ok: true,
      scanId: 'scan-web-d5',
      defaultBotId: 'bot-b',
      bots: [
        ...initialPayload.bots,
        { ref: { type: 'BotInstanceRef', id: 'botref_new' }, botId: 'bot-new', name: 'BrandNew BOT' }
      ],
      projects: [
        {
          ...initialPayload.projects[0],
          roots: [{ ...initialPayload.projects[0].roots[0], status: 'changed' }]
        },
        initialPayload.projects[1],
        {
          ...initialPayload.projects[2],
          status: 'existing',
          existingProjects: [{ id: 'proj-created', name: 'BrandNew', bots: [{ ref: { type: 'BotInstanceRef', id: 'botref_new' } }] }],
          roots: [{ path: '/Users/demo/brand-new', name: 'brand-new', status: 'ready', existingProjects: [{ id: 'proj-created', name: 'BrandNew' }] }]
        }
      ]
    })
  };

  const confirmBtn = byId.get('btn-confirm-import');
  await confirmBtn.events.click[0]();

  const importCall = fetchCalls.find(c => c.url.includes('/api/import'));
  assert.ok(importCall);
  const posted = JSON.parse(importCall.init.body);
  const multiEntry = posted.projects.find(p => p.projectId === 'p-multi-ep');
  const siblingEntry = posted.projects.find(p => p.projectId === 'p-sibling');
  assert.equal(multiEntry.existingProjectId, 'ep-1', 'multi-EP root must send valid existingProjectId, never null');
  assert.equal(siblingEntry.existingProjectId, 'ep-main', 'sibling worktree defaults to joining existing project');

  // After refreshPreview:
  // (a) unbound controls become visible when defaultBotId updates dynamically
  assert.equal(body.querySelector('[data-filter="unbound"]').style.display, '');
  assert.equal(byId.get('btn-select-unbound').style.display, '');
  // (b) just-imported items are unchecked (CTA count = 0)
  assert.match(confirmBtn.textContent, /\(0\)$/);

  // 3. Explicit refresh error surfaces in #status-banner.is-error instead of silent catch
  nextPreviewResp = {
    ok: false,
    json: async () => ({ ok: false, code: 'DISCOVERY_BUSY', message: '请等待本机扫描完成' })
  };
  await byId.get('btn-refresh').events.click[0]();
  const banner = byId.get('status-banner');
  assert.match(banner.className, /is-error/);
  assert.match(banner.textContent, /请等待本机扫描完成/);
});

// ============================================================================
// D-6: fs-identity float birthtimeMs <-> BigInt birthtimeNs & local-discovery agent home APFS st.dev drift
// ============================================================================
test('D-6: fs-identity handles legacy float birthtimeMs vs BigInt birthtimeNs & local-discovery tolerates macOS APFS st.dev drift on agent homes', async t => {
  const base = makeTmpDir(t, 'openbot-d6-');
  const dir = path.join(base, 'target-dir');
  fs.mkdirSync(dir);

  const stFloat = fs.lstatSync(dir);
  const stBig = fs.lstatSync(dir, { bigint: true });
  const idFloat = filesystemIdentity(stFloat);
  const idBig = filesystemIdentity(stBig);

  // parseFilesystemIdentity accepts both and keeps exact { dev, ino, birthtime } shape
  const parsedFloat = parseFilesystemIdentity(idFloat);
  const parsedBig = parseFilesystemIdentity(idBig);
  assert.deepEqual(Object.keys(parsedFloat).sort(), ['birthtime', 'dev', 'ino']);
  assert.deepEqual(Object.keys(parsedBig).sort(), ['birthtime', 'dev', 'ino']);
  assert.equal(parseFilesystemIdentity('1:0:1792258725539.4739'), null);

  // Cross-precision match (float birthtimeMs vs BigInt birthtimeNs) works on darwin & same-dev linux
  assert.equal(sameFilesystemIdentity(idFloat, idBig, 'darwin'), true);
  assert.equal(sameFilesystemIdentity(idFloat, idBig, 'linux'), true);

  // Cross-precision + APFS st.dev drift succeeds on darwin, fails on linux
  const driftedDev = String(BigInt(stBig.dev) + 2n);
  const driftedBig = `${driftedDev}:${stBig.ino}:${stBig.birthtimeNs}`;
  assert.equal(sameFilesystemIdentity(idFloat, driftedBig, 'darwin'), true);
  assert.equal(sameFilesystemIdentity(idFloat, driftedBig, 'linux'), false);

  // IEEE-754 .999999ms rounding boundary: ns 1792258725539999990n -> Number(ns)/1e6 === 1792258725540
  assert.equal(
    sameFilesystemIdentity('16777230:42:1792258725540', '16777232:42:1792258725539999990', 'darwin'),
    true
  );

  // Security invariants: +1n tampering on ns integers MUST fail; 1ms+ float shift MUST fail
  assert.equal(
    sameFilesystemIdentity(`16777230:${stBig.ino}:${stBig.birthtimeNs}`, `16777232:${stBig.ino}:${stBig.birthtimeNs + 1n}`, 'darwin'),
    false
  );
  assert.equal(
    sameFilesystemIdentity(`16777230:${stBig.ino}:${stFloat.birthtimeMs + 2}`, idBig, 'darwin'),
    false
  );

  // sameDirectoryStat: float savedRoot.birthtime matches BigInt liveStat, rejects ino === '0'
  assert.equal(sameDirectoryStat({ dev: driftedDev, ino: String(stBig.ino), birthtime: String(stFloat.birthtimeMs) }, stBig, 'darwin'), true);
  assert.equal(sameDirectoryStat({ dev: driftedDev, ino: '0', birthtime: String(stBig.birthtimeNs) }, { isSymbolicLink: () => false, isDirectory: () => true, dev: stBig.dev, ino: 0n, birthtimeNs: stBig.birthtimeNs }, 'darwin'), false);

  // sameDevInoIdentity: 2-part dev:ino tolerates darwin dev drift, rejects linux dev drift, rejects ino change & symlinks
  assert.equal(sameDevInoIdentity(`${driftedDev}:${stBig.ino}`, stBig, 'darwin'), true);
  assert.equal(sameDevInoIdentity(`${driftedDev}:${stBig.ino}`, stBig, 'linux'), false);
  assert.equal(sameDevInoIdentity(`${driftedDev}:${stBig.ino + 1n}`, stBig, 'darwin'), false);
  assert.equal(sameDevInoIdentity(`${driftedDev}:${stBig.ino}`, { isSymbolicLink: () => true, isDirectory: () => true, dev: stBig.dev, ino: stBig.ino }, 'darwin'), false);

  // Real scanLocalDiscovery with drifted macOS home.identity
  const root = path.join(base, 'proj');
  initGitRepo(root, 'proj-d6');
  const home = path.join(base, 'codex-home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'MEMORY.md'), 'private');
  const homeStat = fs.lstatSync(home, { bigint: true });
  const driftedHomeId = `${homeStat.dev + 2n}:${homeStat.ino}`;

  const inv = await scanLocalDiscovery({
    roots: [root],
    agentHomes: [{ runtime: 'codex', path: home, identity: driftedHomeId }]
  });
  if (process.platform === 'darwin') {
    assert.equal(inv.agentSources.length, 1, 'drifted APFS st.dev must not skip valid macOS agent home');
  }

  // Genuine inode mismatch must still skip with agentHomeChanged
  const invWrongIno = await scanLocalDiscovery({
    roots: [root],
    agentHomes: [{ runtime: 'codex', path: home, identity: `${homeStat.dev}:${homeStat.ino + 99n}` }]
  });
  assert.equal(invWrongIno.agentSources.length, 0);
  assert.equal(invWrongIno.coverage.skipped.agentHomeChanged, 1);
});

// ============================================================================
// D-7: isUsefulProjectPath & recentProjects junk filtering
// ============================================================================
test('D-7: isUsefulProjectPath and recentProjects filter bare volume mounts, agent scratch, and harness evidence while preserving real repos', async t => {
  const home = os.homedir();
  // Blocked junk paths
  assert.equal(isUsefulProjectPath('/Volumes'), false);
  assert.equal(isUsefulProjectPath('/Volumes/T7'), false);
  assert.equal(isUsefulProjectPath('/Volumes/SanDisk'), false);
  assert.equal(isUsefulProjectPath('/Users'), false);
  assert.equal(isUsefulProjectPath(path.join(home, '.zcode', 'workspace', 'draft-4700547e-5507-4058-a9d0-cd57873f769b')), false);
  assert.equal(isUsefulProjectPath(path.join(home, '.codex', 'sessions')), false);
  assert.equal(isUsefulProjectPath('/Volumes/SanDisk/OpenBot/build-runs/build.abc123/source'), false);
  assert.equal(isUsefulProjectPath('/Volumes/SanDisk/OpenBot/agent-os-project-sessions-20261120/evidence/scope-kimi-review/worktree'), false);
  assert.equal(isUsefulProjectPath('/Volumes/T7/Builds/openbot-sidebar-remote-r153/evidence/kimi31-health'), false);
  assert.equal(isUsefulProjectPath('/Volumes/SanDisk/Builds/WeChatBot/draft-status-finish.3dgYYJHl/kimi/empty'), false);
  assert.equal(isUsefulProjectPath('/Volumes/SanDisk/Builds/WeChatBot/draft-status.cUlVkiJS/kimi/empty'), false);
  assert.equal(isUsefulProjectPath('/private/var/folders/t5/abc/T/openbot-live-loop-xyz/data/spaces/bot_1/work'), false);
  if (process.platform === 'darwin') {
    assert.equal(isUsefulProjectPath('/private/tmp/kimi-review-8SOhkf'), false);
    assert.equal(isUsefulProjectPath('/tmp/executor-profile-review'), false);
  }

  // Preserved real user repos (including an unrelated repo named "evidence", normal "draft-*" repos, and os.tmpdir() test fixture dirs)
  assert.equal(isUsefulProjectPath('/Volumes/SanDisk/OpenBot/unified-final-release-20261123/source'), true);
  assert.equal(isUsefulProjectPath(path.join(home, 'projects', 'evidence')), true);
  assert.equal(isUsefulProjectPath(path.join(home, 'projects', 'draft-editor')), true);
  assert.equal(isUsefulProjectPath(path.join(home, 'projects', 'draft-app.dev')), true);
  assert.equal(isUsefulProjectPath(path.join(home, 'WorkBuddy', '2026-10-18-01-38-45', 'openbot-consolidated')), true);
  const tmpFixture = makeTmpDir(t, 'openbot-d7-');
  const realRepo = path.join(tmpFixture, 'legit-repo');
  initGitRepo(realRepo, 'legit-repo');
  assert.equal(isUsefulProjectPath(realRepo), true);

  // LocalDiscoveryHost.recentProjects filters stale cached junk from discovery.json immediately
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const host = new LocalDiscoveryHost({
    dir: path.join(tmpFixture, 'disc'),
    authorize: s => s.spaceId === 'personal' && s.scopeRevision === 1,
    getBots: () => [],
    analyze: async () => '{}'
  });
  t.after(() => host.close());

  host.data.backgroundDiscovery = {
    updatedAt: new Date().toISOString(),
    status: 'ready',
    recentProjects: [
      { kind: 'agent-history', name: 'T7', canonicalPath: '/Volumes/T7', lastActiveAt: Date.now() },
      { kind: 'agent-history', name: 'draft', canonicalPath: path.join(home, '.zcode', 'workspace', 'draft-4700547e-5507-4058-a9d0-cd57873f769b'), lastActiveAt: Date.now() },
      { kind: 'agent-history', name: 'empty', canonicalPath: '/Volumes/SanDisk/Builds/WeChatBot/draft-status-finish.3dgYYJHl/kimi/empty', lastActiveAt: Date.now() },
      { kind: 'agent-history', name: 'empty', canonicalPath: '/Volumes/SanDisk/Builds/WeChatBot/draft-status.cUlVkiJS/kimi/empty', lastActiveAt: Date.now() },
      { kind: 'agent-history', name: 'worktree', canonicalPath: '/Volumes/SanDisk/OpenBot/agent-os-project-sessions-20261120/evidence/foo/worktree', lastActiveAt: Date.now() },
      { kind: 'agent-history', name: 'legit-repo', canonicalPath: realRepo, lastActiveAt: Date.now() - 1000 }
    ]
  };
  const recent = host.recentProjects(scope, { limit: 10 });
  assert.deepEqual(recent.projects.map(p => p.canonicalPath), [realRepo]);
});
