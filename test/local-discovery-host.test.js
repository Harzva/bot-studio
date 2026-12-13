'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { LocalDiscoveryHost, mergeRecommendations } = require('../src/local-discovery-host');
const { scanLocalDiscovery, MAX_DISCOVERY_ROOTS } = require('../src/local-discovery');
const { validateRecommendations, SCHEMA_VERSION } = require('../src/discovery-profile');
const scope = Object.freeze({ spaceId: 'personal', scopeRevision: 1 });
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; };
const emptyWorkspace = { selection: () => ({ bots: [] }), repository: { listEntities: () => [], queryRelations: () => [] } };
test('startup and focus leave a blank Vault alone even after restart, without disabling previous discovery', async t => {
  const { EventEmitter } = require('node:events');
  const { Config } = require('../src/config');
  const { createWindowLifecycleDomain } = require('../src/main-domains/window-lifecycle');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'blank-vault-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const disabled = process.env.OPENBOT_DISABLE_BG_DISCOVERY;
  delete process.env.OPENBOT_DISABLE_BG_DISCOVERY;
  t.after(() => {
    if (disabled !== undefined) process.env.OPENBOT_DISABLE_BG_DISCOVERY = disabled;
    else delete process.env.OPENBOT_DISABLE_BG_DISCOVERY;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [];
  class TestWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send() {}, setWindowOpenHandler() {} });
    loadFile() {}
    isDestroyed() { return false; }
    isVisible() { return true; }
    isMinimized() { return false; }
  }
  const start = async (config, managed = false) => {
    const ctx = {
      path, config, store: {}, APP_NAME: 'Bot Studio', BrowserWindow: TestWindow, nativeTheme: {}, appearance: {},
      ensureOnScreen: state => state, loadState: () => ({}), saveState() {}, bindTemporaryBotPageLifecycle() {},
      desktopPluginRendererAssets: { clear() {} },
      isEmptyStudioVault: () => config.data.studioVaultInitialization === 'empty',
      getVaultAgentConnections: () => ({ managed: () => managed }),
      getUnifiedWorkspaceService() { events.push('workspace'); return emptyWorkspace; },
      getLocalDiscoveryHost() {
        events.push('discovery');
        return { backgroundRefresh(scope, { reason }) { events.push(reason); } };
      },
    };
    createWindowLifecycleDomain(ctx).createWindow();
    ctx.win.webContents.emit('did-finish-load');
    ctx.win.emit('focus');
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(5000);
    await new Promise(resolve => setImmediate(resolve));
    ctx.win.emit('closed');
  };
  const config = new Config(root);
  assert.equal(config.initializeEmptyStudioVault(), true);
  await start(config);
  await start(new Config(root));
  await start({ data: {} }, true);
  assert.deepEqual(events, []);
  await start({ data: {} });
  assert.deepEqual(events, ['discovery', 'workspace', 'focus', 'discovery', 'workspace', 'startup']);
});

test('registered discovery IPC rejects invalid request IDs before host access and forwards valid IDs', async () => {
  const { registerWorkspaceIpc } = require('../src/main-domains/ipc-workspace');
  const handlers = new Map(), calls = [];
  const host = { guard() {} };
  for (const method of ['scan', 'discoverHistory', 'cancel']) {
    host[method] = (...args) => { calls.push([method, args.at(-1)]); return { ok: true }; };
  }
  let opened = 0;
  registerWorkspaceIpc({ ctx: {
    assertExecutionOpen() {}, getUnifiedWorkspaceService: () => emptyWorkspace,
    getLocalDiscoveryHost() { opened++; return host; },
  }, handle: (channel, handler) => handlers.set(channel, handler) });
  const action = handlers.get('local-discovery:action');
  for (const value of [false, null, 'stale', [], {}]) {
    const bad = await action({}, 'cancel', { scope, discoveryRequestId: value });
    assert.equal(bad.code, 'DISCOVERY_INVALID_INPUT');
  }
  assert.equal(opened, 0);
  const id = require('node:crypto').randomUUID();
  for (const name of ['scan', 'discoverHistory', 'cancel']) {
    const result = await action({}, name, { scope, selectedAgentIds: [], discoveryRequestId: id });
    assert.equal(result.ok, true);
  }
  assert.deepEqual(calls, [['scan', id], ['discoverHistory', id], ['cancel', id]]);
});

function planFor(request) {
  const input = typeof request === 'string' ? JSON.parse(request) : request;
  const projects = input.metadata.projects, evidenceRefs = [...new Set(projects.flatMap(p => p.evidenceRefs))];
  return { schemaVersion: SCHEMA_VERSION, workspaces: [{ id:'workspace_business',name:'业务',projectIds:projects.map(p=>p.id),botIds:['bot_existing','bot_draft'],evidenceRefs,reason:'真实发现项目' }], bots:[{id:'bot_draft',name:'工程师',role:'工程交付',action:'create',projectIds:projects.map(p=>p.id),skillIds:[],evidenceRefs,reason:'建议职责'}], skills:[], continuity:[] };
}
async function fixture(t, options={}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(),'openbot-discovery-host-'));
  t.after(async()=>{await options.cleanup?.();await fs.rm(base,{recursive:true,force:true});});
  const root=path.join(base,'selected'), dir=path.join(base,'state'); await fs.mkdir(root);
  const write=async(name,body='')=>{ const file=path.join(root,name);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,body); };
  const calls=[];
  const deps={dir,authorize:s=>s.spaceId==='personal'&&s.scopeRevision===1,getBots:()=>[{id:'bot_existing',name:'已有助手',apiKey:'PRIVATE_BOT_KEY',model:'deepseek-flash',harness:'dsh'}],analyze:async request=>{calls.push(request);return JSON.stringify(planFor(request.messages[1].content));},apply:async()=>({status:'complete'}),...options};
  const host=new LocalDiscoveryHost(deps);
  return {base,root,dir,write,calls,deps,host};
}
async function ready(f) { await f.host.chooseRoots(scope,[f.root]); f.host.scan(scope);await f.host.job;assert.equal(f.host.state(scope).status,'scanned');f.host.analyze(scope);await f.host.job;assert.equal(f.host.state(scope).status,'ready');return f.host.state(scope); }

test('manual scan automatically saves a private dated report and restores its availability after restart', async t => {
  const f = await fixture(t, { vaultName: () => '新资料库' });
  await f.write('app/package.json', '{"name":"scanner-report"}');
  await f.write('app/README.md', '# Scan docs\nHIDDEN_README_BODY');
  await f.write('app/AGENTS.md', 'HIDDEN_RULE_BODY');
  await f.host.chooseRoots(scope, [f.root]);
  const running = f.host.scan(scope, [], emptyWorkspace);
  assert.equal(running.status, 'scanning');
  assert.equal(running.overviewReport.available, false);
  await f.host.job;
  const state = f.host.state(scope);
  assert.equal(state.status, 'scanned');
  assert.equal(state.overviewReport.status, 'saved');
  assert.equal(state.overviewReport.generatedAt, state.inventory.generatedAt);
  const file = state.overviewReport.path;
  assert.ok(state.overviewReport.templateReportPath);
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const html = await fs.readFile(file, 'utf8');
  assert.match(html, /scanner-report/);
  assert.match(html, /新资料库/);
  assert.doesNotMatch(html, /HIDDEN_README_BODY|HIDDEN_RULE_BODY/);
  const templateHtml = await fs.readFile(state.overviewReport.templateReportPath, 'utf8');
  assert.match(templateHtml, /template-v1-report-data\/1/);
  assert.match(templateHtml, /scanner-report/);
  assert.doesNotMatch(templateHtml, /HIDDEN_README_BODY|HIDDEN_RULE_BODY|PRIVATE_BOT_KEY/);
  const preview = f.host.previewProjects(scope, emptyWorkspace);
  assert.equal(preview.generatedAt, state.inventory.generatedAt);
  assert.equal(preview.coverage.filesRead, state.inventory.coverage.filesRead);
  assert.equal(preview.projects[0].reportDetails.fileEvidenceCount, 3);
  assert.equal(preview.projects[0].reportDetails.fileCount, null);
  assert.equal(preview.projects[0].reportDetails.quality.score, 60);
  assert.deepEqual(new LocalDiscoveryHost(f.deps).state(scope).overviewReport, state.overviewReport);
});

test('report write failure stays separate from scanned inventory and retries against the same scan', async t => {
  const f = await fixture(t);
  await f.write('package.json', '{"name":"report-retry"}');
  await f.host.chooseRoots(scope, [f.root]);
  const dir = path.join(f.dir, 'reports');
  await fs.writeFile(dir, 'not a directory');
  f.host.scan(scope, [], emptyWorkspace);
  await f.host.job;
  const state = f.host.state(scope);
  assert.equal(state.status, 'scanned');
  assert.equal(state.overviewReport.status, 'failed');
  assert.equal(state.overviewReport.error.code, 'DISCOVERY_REPORT_SAVE_FAILED');
  await fs.unlink(dir);
  const report = f.host.persistOverviewIfReady(scope, emptyWorkspace);
  assert.equal(report.status, 'saved');
  assert.equal(report.scanId, state.inventory.id);
});

test('missing standalone template report does not stay marked as a complete overview', async t => {
  const f = await fixture(t);
  await f.write('package.json', '{"name":"template-state"}');
  await f.host.chooseRoots(scope, [f.root]);
  f.host.scan(scope, [], emptyWorkspace);
  await f.host.job;
  const saved = f.host.state(scope).overviewReport;
  assert.equal(saved.status, 'saved');
  await fs.unlink(saved.templateReportPath);
  const reloaded = new LocalDiscoveryHost(f.deps);
  const state = reloaded.state(scope).overviewReport;
  assert.equal(state.available, false);
  assert.equal(state.status, 'failed');
});

test('live overview capability is rejected after a managed Vault grant is revoked', async t => {
  let revision = 1;
  let project;
  const homePath = '/codex-grant';
  const sourceId = 'codex-source-fixture';
  const f = await fixture(t, {
    agentAccess: () => ({ managed: true, revision,
      homes: revision === 1 ? [{ runtime: 'codex', path: homePath, identity: '1:2' }] : [],
      connections: revision === 1 ? [{ sourceId, path: homePath, available: true }] : [] }),
    agentHistoryReader: async () => [{ canonicalPath: project, sourceId, runtime: 'codex' }],
  });
  t.after(() => f.host.close());
  await f.write('app/package.json', '{"name":"revoked-project"}');
  project = await fs.realpath(path.join(f.root, 'app'));
  const opened = await f.host.openOverviewWeb(scope, emptyWorkspace, { launch: false });
  const preview = new URL(opened.url);
  preview.pathname = '/api/preview';
  assert.equal((await fetch(preview)).status, 200);
  revision++;
  const rejected = await fetch(preview);
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).code, 'DISCOVERY_OVERVIEW_EXPIRED');
  assert.equal(f.host.state(scope).overviewReport.available, false);
});

test('real scanner + DSH callback produces evidence-bound proposal without raw bodies or credentials',async t=>{
  const f=await fixture(t);await f.write('app/package.json',JSON.stringify({name:'Example',description:'PRIVATE_DESCRIPTION',apiKey:'PRIVATE_MANIFEST_KEY',scripts:{start:'PRIVATE_SCRIPT'}}));await f.write('app/README.md','# Application\nPRIVATE_README_BODY');await f.write('app/AGENTS.md','PRIVATE_RULE_BODY');await f.write('app/.env','PRIVATE_ENV');
  const state=await ready(f);assert.equal(state.inventory.projects.length,1);assert.equal(state.generation.model,'deepseek-flash');assert.equal(state.generation.harness,'dsh');assert.equal(f.calls.length,1);
  assert.equal(validateRecommendations(state.proposal,{inventory:state.inventory,existingBots:f.deps.getBots()}).valid,true);
  const request=JSON.stringify(f.calls[0].messages);assert.doesNotMatch(request,/PRIVATE_|\/selected\/app|checkoutIdentities|gitCommonDir|canonicalPath/);assert.match(request,/bot_existing/);
  const exported=f.host.export(scope);assert.equal(JSON.parse(exported.json).inventory.projects.length,1);
});
test('empty scan does not call a model; invalid reference retries are bounded and never ready',async t=>{
  const empty=await fixture(t);await empty.host.chooseRoots(scope,[empty.root]);empty.host.scan(scope);await empty.host.job;assert.throws(()=>empty.host.analyze(scope),e=>e.code==='DISCOVERY_EMPTY');assert.equal(empty.calls.length,0);
  let attempts=0;const invalid=await fixture(t,{analyze:async request=>{attempts++;const plan=planFor(request.messages[1].content);plan.workspaces[0].projectIds=['project_invented'];return JSON.stringify(plan);}});await invalid.write('package.json','{"name":"app"}');await invalid.host.chooseRoots(scope,[invalid.root]);invalid.host.scan(scope);await invalid.host.job;invalid.host.analyze(scope);await invalid.host.job;
  const state=invalid.host.state(scope);assert.equal(attempts,2);assert.equal(state.status,'failed');assert.equal(state.error.code,'DISCOVERY_MODEL_INVALID');assert.equal(state.proposal,null);assert.throws(()=>invalid.host.apply(scope,{}),e=>e.code==='DISCOVERY_NO_PROPOSAL');
});
test('one valid correction after strict schema failure succeeds using same callback',async t=>{
  let attempts=0;const f=await fixture(t,{analyze:async request=>{attempts++;const plan=planFor(request.messages[1].content);if(attempts===1)plan.shell='echo malicious';else {assert.equal(request.messages.length,4);assert.match(request.messages[3].content,/unknown field shell/);}return JSON.stringify(plan);}});await f.write('package.json','{"name":"app"}');await ready(f);assert.equal(attempts,2);
});
test('scan state can be polled, rejects concurrent work, cancels and persists aborted inventory',async t=>{
  const wait=deferred(), started=deferred();const f=await fixture(t,{scanner:async options=>{started.resolve(options);await wait.promise;return {schemaVersion:'openbot.local-discovery/1',id:'scan_cancelled',projects:[],evidence:[],skills:[],memorySources:[],agentSources:[],status:options.signal.aborted?'aborted':'complete',coverage:{complete:false}};}});
  await f.host.chooseRoots(scope,[f.root]);const initial=f.host.scan(scope);assert.equal(initial.status,'scanning');const args=await started.promise;assert.deepEqual(args.roots,[await fs.realpath(f.root)]);assert.equal(f.host.state(scope).status,'scanning');assert.throws(()=>f.host.scan(scope),e=>e.code==='DISCOVERY_BUSY');
  f.host.cancel(scope);assert.equal(args.signal.aborted,true);wait.resolve();await f.host.job;assert.equal(f.host.state(scope).status,'cancelled');const reloaded=new LocalDiscoveryHost(f.deps);assert.equal(reloaded.state(scope).status,'cancelled');assert.equal(reloaded.state(scope).inventory.status,'aborted');
});
test('stopping a combined discovery only cancels the matching project scan', async t => {
  const ready = deferred();
  const release = deferred();
  const f = await fixture(t, { scanner: async options => {
    ready.resolve(options.signal);
    await release.promise;
    return { schemaVersion: 'openbot.local-discovery/1', id: 'scan_cancelled', status: 'aborted',
      projects: [], evidence: [], skills: [], memorySources: [], agentSources: [], coverage: { complete: false } };
  }});
  await f.host.chooseRoots(scope, [f.root]);
  f.host.scan(scope, [], null, 'active-project-scan');
  const signal = await ready.promise;
  f.host.cancel(scope, 'older-project-scan');
  assert.equal(signal.aborted, false);
  f.host.cancel(scope, 'active-project-scan');
  assert.equal(signal.aborted, true);
  release.resolve();
  await f.host.job;
});
test('restart marks interrupted phases failed without pretending apply finished',async t=>{
  for(const phase of ['scanning','analyzing','applying']) {const f=await fixture(t);await f.host.chooseRoots(scope,[f.root]);f.host.data.status=phase;f.host.data.application={status:'partial',receipt:'saved-step'};f.host.save();const reloaded=new LocalDiscoveryHost(f.deps);const state=reloaded.state(scope);assert.equal(state.status,'failed');assert.equal(state.error.code,'DISCOVERY_INTERRUPTED');assert.equal(state.application.receipt,'saved-step');}
});
test('native selected paths are canonicalized, scope checked, and root replacement prevents scanning',async t=>{
  let scans=0;const f=await fixture(t,{scanner:async options=>{scans++;return scanLocalDiscovery(options);}});await f.write('app/package.json','{"name":"app"}');
  assert.throws(()=>f.host.state({...scope,spaceId:'business'}),e=>e.code==='DISCOVERY_SCOPE');await f.host.chooseRoots(scope,[f.root,f.root]);assert.equal(f.host.state(scope).roots.length,1);
  await fs.rename(f.root,path.join(f.base,'old-selected'));await fs.mkdir(f.root);f.host.scan(scope);await f.host.job;assert.equal(scans,0);assert.equal(f.host.state(scope).error.code,'DISCOVERY_ROOT_CHANGED');
});
test('explicit history discovery previews connected roots and drops them if the Vault grant changes', async t => {
  let revision = 1;
  let reads = 0;
  let project;
  const homePath = '/codex-grant';
  const sourceId = 'codex-source-fixture';
  const f = await fixture(t, {
    agentAccess: () => ({ managed: true, revision,
      homes: revision === 1 ? [{ runtime: 'codex', path: homePath, identity: '1:2' }] : [],
      connections: revision === 1 ? [{ sourceId, path: homePath, label: 'Codex · 合作账号', available: true }] : [] }),
    agentHistoryReader: async ({ explicitHistory }) => {
      assert.equal(explicitHistory, true);
      reads++;
      return [{ canonicalPath: project, sourceId, runtime: 'codex', sessionCount: 7 }];
    },
  });
  await f.write('connected/package.json', '{"name":"history-project"}');
  project = await fs.realpath(path.join(f.root, 'connected'));
  const manual = path.join(f.base, 'manual');
  await fs.mkdir(manual);
  await f.host.chooseRoots(scope, [manual]);
  const discovered = await f.host.discoverHistory(scope, emptyWorkspace);
  assert.equal(discovered.status, 'scanned');
  assert.equal(discovered.overviewReport.status, 'saved');
  assert.deepEqual(f.host.previewProjects(scope, emptyWorkspace).projects[0].reportDetails.sourceRecords,
    [{ runtime: 'codex', sessionCount: 7, accountLabel: 'Codex · 合作账号', sourceId }]);
  assert.deepEqual(discovered.inventory.projects.map(row => row.canonicalPath), [project]);
  assert.equal((await f.host.discoverHistory(scope, null)).inventory.id, discovered.inventory.id);
  assert.equal(reads, 2);
  assert.equal(f.calls.length, 0);

  revision++;
  const revoked = f.host.state(scope);
  assert.equal(revoked.inventory, null);
  assert.equal(revoked.overviewReport.available, false);
  await assert.rejects(f.host.discoverHistory(scope, emptyWorkspace), error => error.code === 'DISCOVERY_EMPTY');
  assert.equal(reads, 2);
  assert.deepEqual(revoked.roots.map(row => row.path), [await fs.realpath(manual)]);
});

test('explicit history discovery can add a project after a successful manual scan', async t => {
  let historicalRoot;
  const f = await fixture(t, { agentHistoryReader: async () => [{ canonicalPath: historicalRoot }] });
  await f.write('one/two/three/package.json', '{"name":"manual-project"}');
  const history = path.join(f.base, 'history');
  await fs.mkdir(history);
  await fs.writeFile(path.join(history, 'package.json'), '{"name":"history-project"}');
  historicalRoot = await fs.realpath(history);
  await f.host.chooseRoots(scope, [f.root]);
  f.host.scan(scope);
  await f.host.job;
  assert.deepEqual(f.host.state(scope).inventory.projects.map(row => row.name), ['manual-project']);

  const found = await f.host.discoverHistory(scope, null);
  assert.deepEqual(found.inventory.projects.map(row => row.name).sort(), ['history-project', 'manual-project']);
  assert.ok(found.roots.some(row => row.path === historicalRoot));
  assert.ok(found.roots.some(row => row.path === f.root));
});

test('explicit history discovery lists direct working folders, deduplicates Git worktrees and reports the root limit', async t => {
  const candidates = [];
  const f = await fixture(t, { agentHistoryReader: async () => candidates });
  await f.write('main/.git/HEAD', 'ref: refs/heads/main');
  await f.write('worktree/.git', `gitdir: ${f.root}/main/.git/worktrees/sibling\n`);
  await f.write('plain-0/hidden/package.json', '{"name":"unrelated-nested"}');
  await f.write('plain-0/session.jsonl', 'PRIVATE_HISTORY_BODY');
  await f.write('.cache/internal/package.json', '{"name":"excluded"}');
  await fs.mkdir(f.dir);
  await fs.symlink(path.join(f.root, 'plain-0'), path.join(f.root, 'alias'));
  for (const name of ['main', 'worktree', ...Array.from({ length: MAX_DISCOVERY_ROOTS + 2 }, (_, index) => 'plain-' + index)]) {
    const folder = path.join(f.root, name);
    await fs.mkdir(folder, { recursive: true });
    candidates.push({ canonicalPath: folder, runtime: 'codex', sessionCount: 3 });
  }
  candidates.unshift({ canonicalPath: path.join(f.root, 'missing') }, { canonicalPath: path.join(f.root, 'alias') },
    { canonicalPath: path.join(f.root, '.cache/internal') }, { canonicalPath: f.dir });
  const result = await f.host.discoverHistory(scope, null);
  assert.equal(result.roots.length, MAX_DISCOVERY_ROOTS);
  assert.equal(result.inventory.projects.length, MAX_DISCOVERY_ROOTS - 1);
  assert.ok(result.inventory.projects.some(project => project.checkoutPaths.length === 2));
  assert.equal(result.inventory.projects.filter(project => project.type === 'history-candidate').length, MAX_DISCOVERY_ROOTS - 2);
  assert.ok(result.inventory.coverage.limitsReached.includes('maxHistoryRoots'));
  assert.equal(result.inventory.status, 'partial');
  assert.ok(result.inventory.evidence.some(evidence => evidence.kind === 'agent-history-workdir' && evidence.marker === 'codex' && evidence.sessionCount === 3));
  assert.doesNotMatch(JSON.stringify(result.inventory), /PRIVATE_HISTORY_BODY|unrelated-nested|excluded/);
  assert.equal((await f.host.discoverHistory(scope, null)).inventory.id, result.inventory.id);
});

test('an explicit refresh lets newly active folders enter a full cached result and keeps manually approved folders', async t => {
  let candidates = [];
  let unavailable = false;
  const f = await fixture(t, { agentHistoryReader: async () => {
    if (unavailable) throw Object.assign(new Error('Source timed out'), { name: 'TimeoutError' });
    return candidates;
  } });
  await f.write('package.json', '{"name":"manual"}');
  await f.host.chooseRoots(scope, [f.root]);
  const historyRoot = async name => {
    const canonicalPath = path.join(f.base, name);
    await fs.mkdir(canonicalPath);
    return { canonicalPath, runtime: 'codex' };
  };
  candidates = await Promise.all(Array.from({ length: MAX_DISCOVERY_ROOTS - 1 }, (_, index) => historyRoot('prior-' + index)));
  const first = await f.host.discoverHistory(scope, null);
  assert.equal(first.roots.length, MAX_DISCOVERY_ROOTS);
  assert.equal(first.inventory.projects.length, MAX_DISCOVERY_ROOTS);
  const newlyActive = await historyRoot('newly-active');
  candidates = [newlyActive, ...candidates];

  const refreshed = await f.host.discoverHistory(scope, null);
  assert.equal(refreshed.roots.length, MAX_DISCOVERY_ROOTS);
  assert.notEqual(refreshed.inventory.id, first.inventory.id);
  assert.ok(refreshed.inventory.projects.some(project => project.canonicalPath === newlyActive.canonicalPath));
  assert.ok(refreshed.inventory.projects.some(project => project.canonicalPath === f.root));
  assert.ok(refreshed.inventory.coverage.limitsReached.includes('maxHistoryRoots'));

  candidates = [];
  assert.equal((await f.host.discoverHistory(scope, null)).inventory.id, refreshed.inventory.id);
  unavailable = true;
  assert.equal((await f.host.discoverHistory(scope, null)).inventory.id, refreshed.inventory.id);
});

test('stored history roots stay shallow across manual and overview rescans and passive refresh', async t => {
  let folder;
  const f = await fixture(t, { agentHistoryReader: async ({ explicitHistory }) =>
    explicitHistory ? [{ canonicalPath: folder, runtime: 'codex' }] : [] });
  await f.write('unapproved-child/package.json', '{"name":"unapproved-child"}');
  folder = await fs.realpath(f.root);
  const result = await f.host.discoverHistory(scope, null);
  assert.deepEqual(result.inventory.projects.map(project => project.canonicalPath), [folder]);
  assert.equal(result.roots[0].fromAgentHistory, true);

  await f.host.backgroundRefresh(scope, { force: true });
  assert.doesNotMatch(JSON.stringify(f.host.data.backgroundDiscovery), /unapproved-child/);
  f.host.data.inventory = null;
  const overview = await f.host.ensureInventoryForOverview(scope, null);
  assert.deepEqual(overview.projects.map(project => project.canonicalPath), [folder]);
  f.host.scan(scope);
  await f.host.job;
  assert.deepEqual(f.host.state(scope).inventory.projects.map(project => project.canonicalPath), [folder]);

  await f.host.chooseRoots(scope, [folder]);
  f.host.scan(scope);
  await f.host.job;
  assert.deepEqual(f.host.state(scope).inventory.projects.map(project => project.name), ['unapproved-child']);
});

test('a new history subfolder refresh adds provenance to its existing checkout without adding a bindable root', async t => {
  let directories = [];
  const f = await fixture(t, { agentHistoryReader: async () => directories });
  await f.write('repo/.git/HEAD', 'ref: refs/heads/main');
  await f.write('repo/plain/subfolder/scratch.txt');
  const repository = await fs.realpath(path.join(f.root, 'repo'));
  const subfolder = await fs.realpath(path.join(repository, 'plain/subfolder'));
  directories = [{ canonicalPath: repository }];
  const before = await f.host.discoverHistory(scope, null);
  directories.push({ canonicalPath: subfolder, runtime: 'codex' });
  const after = await f.host.discoverHistory(scope, null);
  assert.notEqual(after.inventory.id, before.inventory.id);
  assert.deepEqual(after.inventory.projects.map(project => project.checkoutPaths), [[repository]]);
  assert.ok(after.inventory.evidence.some(row => row.kind === 'agent-history-workdir' && row.path === subfolder &&
    after.inventory.projects[0].evidenceRefs.includes(row.id)));
  assert.equal((await f.host.discoverHistory(scope, null)).inventory.id, after.inventory.id);
});

test('recent-project open checks the exact live historical directory and honours native folder descendants', async t => {
  let folder;
  const f = await fixture(t, { agentHistoryReader: async () => [{ canonicalPath: folder }] });
  await f.write('child/scratch.txt');
  folder = await fs.realpath(f.root);
  const child = path.join(folder, 'child');
  await f.host.discoverHistory(scope, null);
  const allowed = new Error('admitted by host guard');
  const options = { workspace: { command: () => { throw allowed; } }, conversationService: {} };
  await assert.rejects(f.host.openRecentProject(scope, { ...options, canonicalPath: child }),
    error => error.code === 'DISCOVERY_ROOT_SCOPE');
  await assert.rejects(f.host.openRecentProject(scope, { ...options, canonicalPath: folder }), allowed);
  await fs.rename(folder, path.join(f.base, 'previous'));
  await fs.mkdir(child, { recursive: true });
  await assert.rejects(f.host.openRecentProject(scope, { ...options, canonicalPath: folder }),
    error => error.code === 'DISCOVERY_PROJECT_OFFLINE');
  await f.host.chooseRoots(scope, [folder]);
  await assert.rejects(f.host.openRecentProject(scope, { ...options, canonicalPath: child }), allowed);
});

test('history discovery cancellation and empty results preserve the prior scan state', async t => {
  const entered = deferred();
  const release = deferred();
  let project;
  const f = await fixture(t, {
    agentHistoryReader: async ({ signal }) => {
      entered.resolve(signal);
      await release.promise;
      return [{ canonicalPath: project }];
    },
  });
  await f.write('plain.txt', 'No project metadata');
  project = await fs.realpath(f.root);
  const before = f.host.state(scope);
  const discovery = f.host.discoverHistory(scope, null, undefined, 'discovery-current');
  const signal = await entered.promise;
  await assert.rejects(f.host.discoverHistory(scope, null), error => error.code === 'DISCOVERY_BUSY');
  await assert.rejects(f.host.chooseRoots(scope, [f.root]), error => error.code === 'DISCOVERY_BUSY');
  f.host.cancel(scope, 'discovery-previous');
  assert.equal(signal.aborted, false);
  f.host.cancel(scope, 'discovery-current');
  assert.equal(signal.aborted, true);
  release.resolve();
  await assert.rejects(discovery, error => error.code === 'DISCOVERY_ABORTED');
  assert.deepEqual(f.host.state(scope), before);

  project = path.join(f.root, 'missing');
  await assert.rejects(f.host.discoverHistory(scope, null), error => error.code === 'DISCOVERY_EMPTY');
  assert.deepEqual(f.host.state(scope), before);
});

test('history source limits retain ready directories and mark coverage partial', async t => {
  let project;
  const f = await fixture(t, { agentHistoryReader: async () => ({ directories: [{ canonicalPath: project }], truncated: true }) });
  await f.write('package.json', '{"name":"ready-project"}');
  project = await fs.realpath(f.root);
  const state = await f.host.discoverHistory(scope, null);
  assert.equal(state.inventory.projects[0].canonicalPath, project);
  assert.equal(state.inventory.coverage.complete, false);
  assert.ok(state.inventory.coverage.limitsReached.includes('historySourceLimit'));
});
test('apply freezes caller proposal and retries keep profile id and proposal stable',async t=>{
  const applied=[];const wait=deferred();let attempts=0;const f=await fixture(t,{apply:async args=>{applied.push(args);attempts++;if(attempts===1){await wait.promise;throw Object.assign(new Error('interrupted'),{code:'TEST_INTERRUPTED'});}return {status:'complete',idempotencyKey:args.profileId};}});await f.write('app/package.json','{"name":"app"}');const generated=await ready(f);const edited=structuredClone(generated.proposal);const expected=structuredClone(edited);
  f.host.apply(scope,edited);edited.workspaces[0].name='caller mutation';wait.resolve();await f.host.job;assert.equal(f.host.state(scope).status,'failed');assert.deepEqual(applied[0].proposal,expected);
  f.host.apply(scope,f.host.state(scope).proposal);await f.host.job;assert.equal(f.host.state(scope).status,'applied');assert.equal(applied[0].profileId,applied[1].profileId);assert.deepEqual(applied[0].proposal,applied[1].proposal);
});
test('binding verifies scanned checkout identity and cannot bind replacement or outside roots',async t=>{
  const f=await fixture(t);await f.write('app/package.json','{"name":"app"}');const state=await ready(f);const project=state.inventory.projects[0];const bound=[];const workspace={bindRoot:async(args,selected)=>{bound.push({args,selected});return {ok:true};}};
  await f.host.bindDiscoveredRoot({workspace,spaceId:'business',scopeRevision:1,projectId:'created_project',scanProject:project,operationId:'bind_1'});assert.equal(bound[0].selected,project.canonicalPath);
  await fs.rename(project.canonicalPath,path.join(f.root,'saved'));await fs.mkdir(project.canonicalPath);await assert.rejects(f.host.bindDiscoveredRoot({workspace,scanProject:project}),e=>e.code==='DISCOVERY_PROJECT_CHANGED');assert.equal(bound.length,1);
  await assert.rejects(f.host.bindDiscoveredRoot({workspace,scanProject:{...project,canonicalPath:f.base}}),e=>e.code==='DISCOVERY_ROOT_SCOPE');
});
test('multi-batch merge maps new bot, existing bot, skill and continuity references consistently',()=>{
  const plan=(n)=>({schemaVersion:SCHEMA_VERSION,workspaces:[{id:'w'+n,name:'共同空间',projectIds:['p'+n],botIds:['draft'+n,'existing'],evidenceRefs:['e'+n],reason:'group'}],bots:[{id:'draft'+n,name:'工程师',role:'engineer',action:'create',projectIds:['p'+n],skillIds:['skill'],evidenceRefs:['e'+n],reason:'engineer'},{id:'existing',name:'existing',role:'review',action:'reuse',existingBotId:'existing',projectIds:['p'+n],skillIds:[],evidenceRefs:['e'+n],reason:'reuse'}],skills:[{id:'skill',projectIds:['p'+n],botIds:['draft'+n,'existing'],evidenceRefs:['e'+n],reason:'skill'}],continuity:[{id:'c'+n,projectId:'p'+n,sourceId:'source'+n,mode:'reference',botId:'draft'+n,evidenceRefs:['e'+n],reason:'source'}]});
  const merged=mergeRecommendations([plan(1),plan(2)]);assert.equal(merged.workspaces.length,1);assert.equal(merged.bots.length,2);const draft=merged.bots.find(b=>b.action==='create');assert.deepEqual(merged.workspaces[0].botIds,[draft.id,'existing']);assert.deepEqual(draft.projectIds,['p1','p2']);assert.deepEqual(merged.skills[0].botIds,[draft.id,'existing']);assert.ok(merged.continuity.every(c=>c.botId===draft.id));
  assert.equal(validateRecommendations(merged,{inventory:{projects:[{id:'p1'},{id:'p2'}],skills:[{id:'skill'}],memorySources:[{id:'source1'},{id:'source2'}],evidence:[{id:'e1'},{id:'e2'}]},existingBots:[{id:'existing'}]}).valid,true);
});
test('failed rescan invalidates previous inventory and proposal so it cannot initialize stale projects',async t=>{
  const f=await fixture(t);await f.write('package.json','{"name":"app"}');await ready(f);f.host.scanner=async()=>{throw new Error('disk unavailable');};f.host.scan(scope);await f.host.job;
  const state=f.host.state(scope);assert.equal(state.status,'failed');assert.equal(state.inventory,null);assert.equal(state.proposal,null);assert.throws(()=>f.host.apply(scope,{}),e=>e.code==='DISCOVERY_NO_PROPOSAL');
});
test('cancelled model response cannot publish a usable proposal or trigger correction retries',async t=>{
  const arrived=deferred(),response=deferred();let calls=0;const f=await fixture(t,{analyze:async request=>{calls++;arrived.resolve(request);return response.promise;}});await f.write('package.json','{"name":"app"}');await f.host.chooseRoots(scope,[f.root]);f.host.scan(scope);await f.host.job;f.host.analyze(scope);const request=await arrived.promise;f.host.cancel(scope);response.resolve(JSON.stringify(planFor(request.messages[1].content)));await f.host.job;
  const state=f.host.state(scope);assert.equal(state.status,'cancelled');assert.equal(state.proposal,null);assert.equal(state.profileId,null);assert.equal(calls,1);assert.throws(()=>f.host.apply(scope,{}),e=>e.code==='DISCOVERY_NO_PROPOSAL');
});
test('selected apply proposal is persisted before any external apply step begins',async t=>{
  let f;f=await fixture(t,{apply:async args=>{const saved=JSON.parse(await fs.readFile(path.join(f.dir,'discovery.json'),'utf8'));assert.equal(saved.status,'applying');assert.deepEqual(saved.proposal,args.proposal);return {status:'complete'};}});await f.write('package.json','{"name":"app"}');const state=await ready(f);const revised=structuredClone(state.proposal);revised.workspaces[0].name='用户修订名称';f.host.apply(scope,revised);await f.host.job;assert.equal(f.host.state(scope).status,'applied');
});
test('an incomplete organization application never receives the applied status', async t => {
  const f = await fixture(t, { apply: async () => ({ ok: false, status: 'partial' }) });
  await f.write('package.json', '{"name":"app"}');
  const state = await ready(f);
  f.host.apply(scope, state.proposal);
  await f.host.job;
  const result = f.host.state(scope);
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'DISCOVERY_APPLY_INCOMPLETE');
  assert.equal(result.applyStarted, true);
  assert.equal(result.application, null);
});
test('cancelled apply retains completed receipts and stable retry identity',async t=>{
  const arrived=deferred(),release=deferred(),receipts=new Map();let attempts=0;const f=await fixture(t,{apply:async args=>{attempts++;if(attempts===1){receipts.set(args.profileId,{status:'complete',receipt:'created-once'});arrived.resolve(args);await release.promise;}return receipts.get(args.profileId);}});await f.write('package.json','{"name":"app"}');const state=await ready(f);f.host.apply(scope,state.proposal);const first=await arrived.promise;f.host.cancel(scope);release.resolve();await f.host.job;
  assert.equal(f.host.state(scope).status,'cancelled');assert.equal(f.host.state(scope).application.receipt,'created-once');const restarted=new LocalDiscoveryHost(f.deps);restarted.apply(scope,restarted.state(scope).proposal);await restarted.job;assert.equal(restarted.state(scope).status,'applied');assert.equal(restarted.state(scope).profileId,first.profileId);assert.equal(receipts.size,1);
});
test('partial scan retains explicit incomplete coverage when generation succeeds',async t=>{
  const f=await fixture(t,{scanner:args=>scanLocalDiscovery({...args,limits:{maxDepth:0}})});await f.write('package.json','{"name":"visible"}');await f.write('deeper/hidden/package.json','{"name":"unvisited"}');const state=await ready(f);assert.equal(state.inventory.status,'partial');assert.equal(state.inventory.coverage.complete,false);assert.ok(state.inventory.coverage.limitsReached.includes('maxDepth'));assert.equal(state.inventory.projects.length,1);assert.equal(state.proposal.workspaces[0].projectIds.length,1);
});
test('real scanner and model batches preserve all projects across a batch boundary',async t=>{
  const f=await fixture(t);for(let i=0;i<31;i++)await f.write(`project-${String(i).padStart(2,'0')}/package.json`,JSON.stringify({name:`project-${i}`}));const state=await ready(f);assert.equal(f.calls.length,2);assert.equal(state.generation.batches,2);assert.equal(state.inventory.projects.length,31);assert.equal(state.proposal.workspaces.length,1);assert.equal(state.proposal.workspaces[0].projectIds.length,31);assert.equal(state.proposal.bots.length,1);assert.equal(state.proposal.bots[0].projectIds.length,31);
});
test('explicit home indexes reach the model without home paths, private memory or configuration bodies',async t=>{
  const f=await fixture(t);await f.write('package.json','{"name":"app"}');const home=path.join(f.base,'agent-home');await fs.mkdir(path.join(home,'skills','tool'),{recursive:true});await fs.writeFile(path.join(home,'MEMORY.md'),'PRIVATE_MEMORY_BODY');await fs.writeFile(path.join(home,'config.toml'),'token="PRIVATE_HOME_KEY"');await fs.writeFile(path.join(home,'skills/tool/SKILL.md'),'PRIVATE_SKILL_BODY');f.host.agentHomes=[{path:home,runtime:'codex'}];const state=await ready(f);assert.equal(state.inventory.agentSources.length,1);
  const input=JSON.parse(f.calls[0].messages[1].content);assert.equal(input.globalMetadata.memorySources.length,1);assert.equal(input.globalMetadata.skills.length,1);assert.equal(input.globalMetadata.agentSources.length,1);assert.doesNotMatch(JSON.stringify(input),/PRIVATE_|agent-home|checkoutIdentities|canonicalPath/);
});
for (const interruption of ['failure','cancel']) test(`unfinished application ${interruption} freezes proposal across restart and blocks replacement discovery`,async t=>{
  const {DiscoveryApplication}=require('../src/discovery-application');const {UnifiedWorkspaceService}=require('../src/unified-workspace-service');const {openOrgWorkspaceService}=require('../src/org-workspace-service');const {BotCreationService}=require('../src/bot-creation-service');
  let state={bots:[{id:'bot_existing',name:'Existing',model:'deepseek-flash',harness:'dsh',agent:null,executionLocation:'local'}]},application,workspace,organization,first=true,host;let createdCalls=0;
  const f=await fixture(t,{getBots:()=>state.bots,apply:input=>application.apply(input),cleanup:async()=>{await workspace?.close();await organization?.close();}});host=f.host;await f.write('app/package.json','{"name":"Actual application project"}');
  const creation=new BotCreationService({getState:()=>state,commitState:next=>{state=next;return {ok:true};},executorCatalog:{preflight:async({executorId,model})=>({id:executorId,model,agent:null,harness:'dsh',transport:'api'})}});
  const openServices=async()=>{
    organization=await openOrgWorkspaceService({home:path.join(f.base,'org'),getBots:()=>state.bots,getPrimaryBotId:()=> 'bot_existing',runText:async()=>{throw new Error('No model allowed');}});
    workspace=new UnifiedWorkspaceService({dir:path.join(f.base,'workspace'),getSnapshot:()=>({...organization.state(),bots:state.bots,legacyTasks:[]}),getBot:({botId})=>state.bots.find(bot=>bot.id===botId),getLegacyMessages:()=>[],describeExecution:()=>{throw new Error('No execution allowed');},execute:()=>{throw new Error('No execution allowed');},fileOptions:{watch:false}});await workspace.files.ready();
    application=new DiscoveryApplication({workspace,organization,dir:path.join(f.base,'application-journals'),authorize:()=>true,getBots:()=>state.bots,createBot:input=>{createdCalls++;return creation.create(input);},bindRoot:async input=>{
      if(first){first=false;if(interruption==='cancel'){host.cancel(scope);throw Object.assign(new Error('Cancelled after durable project steps'),{code:'DA_ABORTED'});}throw Object.assign(new Error('Unavailable after durable project steps'),{code:'OWNED_BIND_FAILURE'});}
      return host.bindDiscoveredRoot({...input,workspace});
    }});
  };
  await openServices();const initial=await ready(f);host.apply(scope,initial.proposal);await host.job;
  assert.equal(host.state(scope).error.code,interruption==='cancel'?'DA_ABORTED':'OWNED_BIND_FAILURE',JSON.stringify(host.state(scope).error));assert.equal(host.state(scope).status,interruption==='cancel'?'cancelled':'failed');assert.equal(host.state(scope).applyStarted,true);assert.notEqual(host.state(scope).application?.status,'complete');assert.equal(state.bots.length,2);assert.equal(organization.state().spaces.length,1);
  const frozen=host.state(scope);const files=await fs.readdir(path.join(f.base,'application-journals'));const journal=JSON.parse(await fs.readFile(path.join(f.base,'application-journals',files.find(name=>name.endsWith('.json'))),'utf8'));assert.ok(Object.values(journal.steps).filter(step=>step.status==='done').length>=4);
  await workspace.close();await organization.close();await openServices();host=new LocalDiscoveryHost(f.deps);assert.equal(host.state(scope).applyStarted,true);assert.equal(host.state(scope).profileId,frozen.profileId);assert.deepEqual(host.state(scope).proposal,frozen.proposal);
  await assert.rejects(host.chooseRoots(scope,[f.root]),error=>error.code==='DISCOVERY_APPLY_PENDING');assert.throws(()=>host.scan(scope),error=>error.code==='DISCOVERY_APPLY_PENDING');assert.throws(()=>host.analyze(scope),error=>error.code==='DISCOVERY_APPLY_PENDING');const changed=structuredClone(frozen.proposal);changed.workspaces[0].name='Different plan';assert.throws(()=>host.apply(scope,changed),error=>error.code==='DA_PLAN_CONFLICT');assert.deepEqual(host.state(scope).proposal,frozen.proposal);
  host.apply(scope,host.state(scope).proposal);await host.job;assert.equal(host.state(scope).status,'applied');assert.equal(host.state(scope).application.status,'complete');assert.equal(state.bots.length,2);assert.equal(organization.state().spaces.length,1);assert.equal(createdCalls,1);
  host.scan(scope);await host.job;assert.equal(host.state(scope).status,'scanned');assert.equal(host.state(scope).applyStarted,false);assert.equal(host.state(scope).application,null);
});

test('backgroundRefresh runs non-blockingly in personal scope and openRecentProject creates isolated Thread without creating BOTs or Vaults', async t => {
  const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
  const { ProjectConversationService } = require('../src/project-conversation-service');
  let state = {
    bots: [{ id: 'bot_flash', name: 'Flash Bot', model: 'deepseek-flash', harness: 'dsh', agent: null, executionLocation: 'local' }],
    primaryBotId: 'bot_flash'
  };
  let workspace;
  const updatedEvents = [];
  const f = await fixture(t, {
    getBots: () => state.bots,
    onBackgroundUpdated: ev => updatedEvents.push(ev),
    agentHistoryReader: async () => [{
      canonicalPath: await fs.realpath(path.join(f.root, 'agent-proj')),
      name: 'Agent Discovered Repo',
      lastActiveAt: 1795200000000,
      runtime: 'codex',
      sourceId: 'codex-source-1',
      sourceProjectId: 'p1',
      threadCount: 2
    }],
    cleanup: async () => { await workspace?.close(); }
  });
  await f.write('root-proj/package.json', '{"name":"Root Discovered App"}');
  await f.write('agent-proj/package.json', '{"name":"Agent Discovered Repo"}');
  await f.host.chooseRoots(scope, [f.root]);
  workspace = new UnifiedWorkspaceService({
    dir: path.join(f.base, 'workspace'),
    getSnapshot: () => ({ spaces: [], bots: state.bots, legacyTasks: [] }),
    getBot: ({ botId }) => state.bots.find(b => b.id === botId),
    getLegacyMessages: () => [],
    describeExecution: () => { throw new Error('No execution'); },
    execute: () => { throw new Error('No execution'); },
    fileOptions: { watch: false }
  });
  await workspace.files.ready();
  const conv = new ProjectConversationService({
    workspace,
    authorizeScope: s => s.spaceId === 'personal',
    getConversationBot: ({ spaceId }) => workspace.botReference(spaceId, 'bot_flash')
  });

  const nonPersonal = await f.host.backgroundRefresh({ spaceId: 'team', scopeRevision: 1 }, { workspace, force: true });
  assert.equal(nonPersonal.skipped, 'not-personal');

  const bgPromise = f.host.backgroundRefresh(scope, { workspace, force: true, reason: 'startup' });
  assert.equal(f.host.job, null, 'backgroundRefresh must not claim foreground this.job');
  const bg = await bgPromise;
  assert.equal(bg.ok, true);
  assert.equal(updatedEvents.length, 1);
  assert.ok(bg.projects.some(p => p.name === 'Agent Discovered Repo'));
  assert.ok(bg.projects.some(p => p.name === 'Root Discovered App'));

  const recent = f.host.recentProjects(scope, { workspace, limit: 8 });
  assert.equal(recent.ok, true);
  assert.equal(recent.projects[0].name, 'Agent Discovered Repo');

  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-undiscovered-'));
  t.after(() => fs.rm(outsideDir, { recursive: true, force: true }));
  await assert.rejects(
    f.host.openRecentProject(scope, { workspace, conversationService: conv, canonicalPath: outsideDir }),
    err => err.code === 'DISCOVERY_ROOT_SCOPE'
  );

  const opened = await f.host.openRecentProject(scope, {
    workspace,
    conversationService: conv,
    canonicalPath: recent.projects[0].canonicalPath,
    name: recent.projects[0].name
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.threadRef.type, 'Thread');
  assert.equal(opened.entity.primaryProjectId, opened.projectId);
  assert.equal(state.bots.length, 1, 'opening recent project must not create any resident BOT');

  const reopened = await f.host.openRecentProject(scope, {
    workspace,
    conversationService: conv,
    canonicalPath: recent.projects[0].canonicalPath
  });
  assert.equal(reopened.projectId, opened.projectId);
  assert.equal(reopened.threadId, opened.threadId);
});

test('chooseRoots and selectAgents during active backgroundRefresh abort stale scan and prevent stale root leakage', async t => {
  const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
  const { ProjectConversationService } = require('../src/project-conversation-service');
  const state = {
    bots: [{ id: 'bot_flash', name: 'Flash Bot', model: 'deepseek-flash', harness: 'dsh', agent: null, executionLocation: 'local' }],
    primaryBotId: 'bot_flash'
  };
  let workspace;
  const scanStarted = deferred();
  const scanRelease = deferred();
  let capturedSignal = null;
  let root1;
  let root2;
  let codexHome;
  let claudeHome;
  const updatedEvents = [];
  const f = await fixture(t, {
    getBots: () => state.bots,
    onBackgroundUpdated: ev => updatedEvents.push(ev),
    scanner: async options => {
      capturedSignal = options.signal;
      scanStarted.resolve(options);
      await scanRelease.promise;
      return scanLocalDiscovery(options);
    },
    cleanup: async () => { await workspace?.close(); }
  });
  root1 = path.join(f.base, 'root1');
  root2 = path.join(f.base, 'root2');
  codexHome = path.join(f.base, 'codex-home');
  claudeHome = path.join(f.base, 'claude-home');
  await fs.mkdir(path.join(root1, 'stale-proj'), { recursive: true });
  await fs.mkdir(path.join(root2, 'fresh-proj'), { recursive: true });
  await fs.mkdir(codexHome, { recursive: true });
  await fs.mkdir(claudeHome, { recursive: true });
  await fs.writeFile(path.join(root1, 'stale-proj', 'package.json'), '{"name":"Stale Root1 Project"}');
  await fs.writeFile(path.join(root2, 'fresh-proj', 'package.json'), '{"name":"Fresh Root2 Project"}');
  f.host.agentHomes = [{ id: 'codex', runtime: 'codex', path: codexHome }, { id: 'claude', runtime: 'claude', path: claudeHome }];

  workspace = new UnifiedWorkspaceService({
    dir: path.join(f.base, 'workspace'),
    getSnapshot: () => ({ spaces: [], bots: state.bots, legacyTasks: [] }),
    getBot: ({ botId }) => state.bots.find(b => b.id === botId),
    getLegacyMessages: () => [],
    describeExecution: () => { throw new Error('No execution'); },
    execute: () => { throw new Error('No execution'); },
    fileOptions: { watch: false }
  });
  await workspace.files.ready();
  const conv = new ProjectConversationService({
    workspace,
    authorizeScope: s => s.spaceId === 'personal',
    getConversationBot: ({ spaceId }) => workspace.botReference(spaceId, 'bot_flash')
  });

  await f.host.chooseRoots(scope, [root1]);
  const bgPromise = f.host.backgroundRefresh(scope, { workspace, force: true });
  await scanStarted.promise;

  // Switch roots while backgroundRefresh is mid-scan
  await f.host.chooseRoots(scope, [root2]);
  assert.equal(capturedSignal.aborted, true, 'chooseRoots must abort in-flight backgroundRefresh');

  scanRelease.resolve();
  const bgRes = await bgPromise;
  assert.equal(bgRes.ok, false);
  assert.equal(bgRes.skipped, 'stale');
  assert.equal(updatedEvents.length, 0);
  assert.equal(f.host.data.backgroundDiscovery, undefined);

  const staleCanonical = await fs.realpath(path.join(root1, 'stale-proj'));
  const recentAfter = f.host.recentProjects(scope, { workspace, limit: 8 });
  assert.equal(recentAfter.projects.some(p => p.canonicalPath === staleCanonical), false, 'stale root1 project must not appear in recentProjects');
  await assert.rejects(
    f.host.openRecentProject(scope, { workspace, conversationService: conv, canonicalPath: staleCanonical }),
    err => err.code === 'DISCOVERY_ROOT_SCOPE'
  );

  // Now test selectAgents aborting an in-flight backgroundRefresh
  const scanStarted2 = deferred();
  const scanRelease2 = deferred();
  let capturedSignal2 = null;
  f.host.scanner = async options => {
    capturedSignal2 = options.signal;
    scanStarted2.resolve(options);
    await scanRelease2.promise;
    return scanLocalDiscovery(options);
  };
  const bgPromise2 = f.host.backgroundRefresh(scope, { workspace, force: true });
  await scanStarted2.promise;
  f.host.selectAgents(scope, ['codex', 'claude']);
  assert.equal(capturedSignal2.aborted, true, 'selectAgents must abort in-flight backgroundRefresh');
  scanRelease2.resolve();
  const bgRes2 = await bgPromise2;
  assert.equal(bgRes2.ok, false);
  assert.equal(bgRes2.skipped, 'stale');
});

test('5 concurrent Promise.all openRecentProject calls on a fresh canonicalPath create only 1 Project, RootBinding, and Thread', async t => {
  const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
  const { ProjectConversationService } = require('../src/project-conversation-service');
  const state = {
    bots: [{ id: 'bot_flash', name: 'Flash Bot', model: 'deepseek-flash', harness: 'dsh', agent: null, executionLocation: 'local' }],
    primaryBotId: 'bot_flash'
  };
  let workspace;
  const f = await fixture(t, {
    getBots: () => state.bots,
    cleanup: async () => { await workspace?.close(); }
  });
  await f.write('concurrent-proj/package.json', '{"name":"Concurrent App"}');
  await f.host.chooseRoots(scope, [f.root]);
  const projCanonical = await fs.realpath(path.join(f.root, 'concurrent-proj'));

  workspace = new UnifiedWorkspaceService({
    dir: path.join(f.base, 'workspace'),
    getSnapshot: () => ({ spaces: [], bots: state.bots, legacyTasks: [] }),
    getBot: ({ botId }) => state.bots.find(b => b.id === botId),
    getLegacyMessages: () => [],
    describeExecution: () => { throw new Error('No execution'); },
    execute: () => { throw new Error('No execution'); },
    fileOptions: { watch: false }
  });
  await workspace.files.ready();
  const conv = new ProjectConversationService({
    workspace,
    authorizeScope: s => s.spaceId === 'personal',
    getConversationBot: ({ spaceId }) => workspace.botReference(spaceId, 'bot_flash')
  });

  const results = await Promise.all(Array.from({ length: 5 }, () =>
    f.host.openRecentProject(scope, {
      workspace,
      conversationService: conv,
      canonicalPath: projCanonical,
      name: 'Concurrent App'
    })
  ));

  const uniqueReturnedThreads = new Set(results.map(r => r.threadId)).size;
  const uniqueReturnedProjects = new Set(results.map(r => r.projectId)).size;
  assert.equal(uniqueReturnedThreads, 1);
  assert.equal(uniqueReturnedProjects, 1);

  const repoProjects = workspace.repository.listEntities({ spaceId: 'personal', type: 'Project' }).filter(p => p && !p.deletedAt && !p.archivedAt);
  const repoRoots = workspace.repository.listEntities({ spaceId: 'personal', type: 'RootBinding' }).filter(r => r && !r.revokedAt && !r.deletedAt);
  const repoThreads = workspace.repository.listEntities({ spaceId: 'personal', type: 'Thread' }).filter(th => th && !th.deletedAt && !th.archivedAt && th.primaryProjectId === results[0].projectId);
  assert.equal(repoProjects.length, 1);
  assert.equal(repoRoots.length, 1);
  assert.equal(repoThreads.length, 1);
});

test('BUG-HOST-1: foreground scan and importProjects abort in-flight backgroundRefresh and prevent concurrent backgroundDiscovery commit', async t => {
  const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
  const state = {
    bots: [{ id: 'bot_flash', name: 'Flash Bot', model: 'deepseek-flash', harness: 'dsh', agent: null, executionLocation: 'local' }],
    primaryBotId: 'bot_flash'
  };
  let workspace;
  const bgStarted = deferred();
  const bgRelease = deferred();
  const fgStarted = deferred();
  const fgRelease = deferred();
  let bgSignal = null;
  let mode = 'bg';
  const updatedEvents = [];
  const f = await fixture(t, {
    getBots: () => state.bots,
    onBackgroundUpdated: ev => updatedEvents.push(ev),
    scanner: async options => {
      if (mode === 'bg') {
        bgSignal = options.signal;
        bgStarted.resolve(options);
        await bgRelease.promise;
        return scanLocalDiscovery(options);
      }
      fgStarted.resolve(options);
      await fgRelease.promise;
      return scanLocalDiscovery(options);
    },
    cleanup: async () => { await workspace?.close(); }
  });
  await f.write('app/package.json', '{"name":"Host Race App"}');
  await f.host.chooseRoots(scope, [f.root]);
  workspace = new UnifiedWorkspaceService({
    dir: path.join(f.base, 'workspace'),
    getSnapshot: () => ({ spaces: [], bots: state.bots, legacyTasks: [] }),
    getBot: ({ botId }) => state.bots.find(b => b.id === botId),
    getLegacyMessages: () => [],
    describeExecution: () => { throw new Error('No execution'); },
    execute: () => { throw new Error('No execution'); },
    fileOptions: { watch: false }
  });
  await workspace.files.ready();

  // Case 1: scan() starts while backgroundRefresh is mid-scan
  const bgPromise = f.host.backgroundRefresh(scope, { workspace, force: true });
  await bgStarted.promise;
  mode = 'fg';
  const scanState = f.host.scan(scope);
  assert.equal(scanState.status, 'scanning');
  assert.equal(bgSignal.aborted, true, 'begin()/scan() must abort active backgroundRefresh');
  await fgStarted.promise;

  bgRelease.resolve();
  const bgRes = await bgPromise;
  assert.equal(bgRes.ok, false);
  assert.equal(bgRes.skipped, 'busy');
  assert.equal(f.host.data.backgroundDiscovery, undefined, 'aborted backgroundRefresh must not commit while scan is active');
  assert.equal(updatedEvents.length, 0);

  fgRelease.resolve();
  await f.host.job;
  assert.equal(f.host.state(scope).status, 'scanned');

  // Case 2: importProjects() aborts in-flight backgroundRefresh paused in agentHistoryReader
  const histStarted = deferred();
  const histRelease = deferred();
  let histSignal = null;
  f.host.scanner = options => scanLocalDiscovery(options);
  f.host.agentHistoryReader = async options => {
    histSignal = options.signal;
    histStarted.resolve(options);
    await histRelease.promise;
    return [];
  };
  const bgPromise2 = f.host.backgroundRefresh(scope, { workspace, force: true });
  await histStarted.promise;

  const inventory = f.host.data.inventory;
  const imported = await f.host.importProjects(scope, workspace, {
    scanId: inventory.id,
    operationId: 'op_bug_host_1',
    projects: inventory.projects.map(p => ({ projectId: p.id, rootPaths: [p.canonicalPath] }))
  });
  assert.equal(imported.ok, true);
  assert.equal(histSignal.aborted, true, 'importProjects() must abort active backgroundRefresh');

  histRelease.resolve();
  const bgRes2 = await bgPromise2;
  assert.equal(bgRes2.ok, false);
  assert.ok(['stale', 'aborted', 'busy'].includes(bgRes2.skipped));
  assert.equal(f.host.data.backgroundDiscovery, undefined);
});

test('BUG-HOST-2: chooseRoots and selectAgents reset lastBackgroundAt so subsequent non-forced focus refresh is not throttled', async t => {
  const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
  const state = {
    bots: [{ id: 'bot_flash', name: 'Flash Bot', model: 'deepseek-flash', harness: 'dsh', agent: null, executionLocation: 'local' }],
    primaryBotId: 'bot_flash'
  };
  let workspace;
  const f = await fixture(t, {
    getBots: () => state.bots,
    cleanup: async () => { await workspace?.close(); }
  });
  const rootA = path.join(f.base, 'rootA');
  const rootB = path.join(f.base, 'rootB');
  const codexHome = path.join(f.base, 'codex-home');
  const claudeHome = path.join(f.base, 'claude-home');
  await fs.mkdir(path.join(rootA, 'proj-a'), { recursive: true });
  await fs.mkdir(path.join(rootB, 'proj-b'), { recursive: true });
  await fs.mkdir(codexHome, { recursive: true });
  await fs.mkdir(claudeHome, { recursive: true });
  await fs.writeFile(path.join(rootA, 'proj-a', 'package.json'), '{"name":"Proj A"}');
  await fs.writeFile(path.join(rootB, 'proj-b', 'package.json'), '{"name":"Proj B"}');
  f.host.agentHomes = [{ id: 'codex', runtime: 'codex', path: codexHome }, { id: 'claude', runtime: 'claude', path: claudeHome }];

  workspace = new UnifiedWorkspaceService({
    dir: path.join(f.base, 'workspace'),
    getSnapshot: () => ({ spaces: [], bots: state.bots, legacyTasks: [] }),
    getBot: ({ botId }) => state.bots.find(b => b.id === botId),
    getLegacyMessages: () => [],
    describeExecution: () => { throw new Error('No execution'); },
    execute: () => { throw new Error('No execution'); },
    fileOptions: { watch: false }
  });
  await workspace.files.ready();

  await f.host.chooseRoots(scope, [rootA]);
  const firstBg = await f.host.backgroundRefresh(scope, { workspace, force: false, reason: 'startup' });
  assert.equal(firstBg.ok, true);
  assert.ok(f.host.lastBackgroundAt > 0);

  await f.host.chooseRoots(scope, [rootB]);
  assert.equal(f.host.lastBackgroundAt, 0);
  const afterRootSwitch = await f.host.backgroundRefresh(scope, { workspace, force: false, reason: 'focus' });
  assert.equal(afterRootSwitch.ok, true);
  assert.notEqual(afterRootSwitch.skipped, 'throttled');
  assert.ok(afterRootSwitch.projects.some(p => p.name === 'Proj B'));

  f.host.selectAgents(scope, ['codex', 'claude']);
  assert.equal(f.host.lastBackgroundAt, 0);
  const afterAgentSwitch = await f.host.backgroundRefresh(scope, { workspace, force: false, reason: 'focus' });
  assert.equal(afterAgentSwitch.ok, true);
  assert.notEqual(afterAgentSwitch.skipped, 'throttled');
  assert.ok(afterAgentSwitch.projects.some(p => p.name === 'Proj B'));
});

function extractReportJson(html) {
  const marker = '<script type="application/json" id="report-data">';
  const start = html.indexOf(marker);
  assert.ok(start >= 0, 'expected embedded #report-data script');
  const end = html.indexOf('</script>', start + marker.length);
  assert.ok(end > start);
  return JSON.parse(html.slice(start + marker.length, end));
}

test('persistOverviewIfReady writes reports/工程发现-<scanId>.html with full ledger, conventions, git status, and safe bot roster', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-host-codex-'));
  const t3Home = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-host-t3-'));
  t.after(async () => {
    await fs.rm(codexHome, { recursive: true, force: true });
    await fs.rm(t3Home, { recursive: true, force: true });
  });

  const bots = [{
    id: 'bot_safe_1',
    name: '前端工程师',
    avatar: 'studio-t1',
    workspace: '/tmp/ws-front',
    apiKey: 'SECRET_API_KEY_LEAK',
    token: 'SECRET_TOKEN_LEAK',
    persona: 'PRIVATE_PERSONA_BODY',
    files: [{ name: 'secret.txt' }]
  }];

  const f = await fixture(t, {
    getBots: () => bots,
    agentHomes: [{ runtime: 'codex', path: codexHome }],
    t3Home: null
  });

  await f.write('alpha/.git/HEAD', 'ref: refs/heads/main\n');
  await f.write('alpha/.git/config', '[remote "origin"]\n\turl = https://user:TOKEN_SECRET@github.com/org/alpha.git\n');
  await f.write('alpha/package.json', '{"name":"alpha-app","scripts":{"test":"node --test"}}');
  await f.write('alpha/README.md', '# Alpha App\n');
  await f.write('alpha/AGENTS.md', '# Rules\n');
  await f.write('alpha/src/index.js', 'export const ok = true;\n');
  await f.write('alpha/.agents/skills/alpha-skill/SKILL.md', '---\nname: alpha-skill\ndescription: Alpha repo skill\n---\n');
  await f.write('alpha/.github/workflows/ci.yml', 'name: Alpha CI\non: push\n');
  await fs.mkdir(path.join(codexHome, 'skills', 'host-codex-skill'), { recursive: true });
  await fs.writeFile(path.join(codexHome, 'skills', 'host-codex-skill', 'SKILL.md'), '---\nname: host-codex-skill\ndescription: Codex host skill sk-secret1234567890abcdef\n---\n');

  const alphaReal = await fs.realpath(path.join(f.root, 'alpha'));
  const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, tokens_used INTEGER, has_user_event INTEGER, source TEXT, updated_at_ms INTEGER, archived INTEGER)');
  db.prepare('INSERT INTO threads (id, cwd, title, tokens_used, has_user_event, source, updated_at_ms, archived) VALUES (?, ?, ?, ?, ?, ?, ?, 0)')
    .run('thr_alpha_1', alphaReal, 'Alpha main session', 1500, 1, 'cli', 1764000000000);
  db.close();

  await f.host.chooseRoots(scope, [f.root]);
  f.host.scan(scope, ['codex'], emptyWorkspace);
  await f.host.job;
  const state = f.host.state(scope);
  assert.equal(state.overviewReport.status, 'saved');
  const expectedFilename = `工程发现-${state.inventory.id}.html`;
  assert.equal(path.basename(state.overviewReport.templateReportPath), expectedFilename);

  const html = await fs.readFile(state.overviewReport.templateReportPath, 'utf8');
  assert.doesNotMatch(html, /SECRET_API_KEY_LEAK|SECRET_TOKEN_LEAK|PRIVATE_PERSONA_BODY|TOKEN_SECRET|sk-secret1234567890abcdef/);
  const overviewHtml = await fs.readFile(state.overviewReport.path, 'utf8');
  assert.doesNotMatch(overviewHtml, /SECRET_API_KEY_LEAK|SECRET_TOKEN_LEAK|PRIVATE_PERSONA_BODY|TOKEN_SECRET|sk-secret1234567890abcdef/);
  assert.match(overviewHtml, /id="btn-view-agents"/);
  assert.match(overviewHtml, /id="btn-view-skills"/);
  assert.match(overviewHtml, new RegExp(expectedFilename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(overviewHtml, /"agentCoverage":\[/);
  assert.match(overviewHtml, /"agentCapabilities":\{/);
  assert.match(overviewHtml, /host-codex-skill/);
  assert.match(overviewHtml, /alpha-skill/);
  const report = extractReportJson(html);
  assert.ok(report.agentCapabilities);
  assert.ok(report.agentCapabilities.agents.some(a => a.runtime === 'codex' && a.skills.some(s => s.name === 'host-codex-skill')));
  assert.equal(report.scanId, state.inventory.id);
  assert.equal(report.reportKind, 'device-scan');
  assert.equal(report.device.scanId, state.inventory.id);
  assert.ok(report.audit.discoveredRows >= 2);
  assert.equal(report.audit.t3Count, null, 'missing t3Home must keep t3Count null (never 0)');
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].git, true);
  assert.equal(report.rows[0].gitStatus, '有 Git 仓库');
  assert.ok(report.rows[0].conventions.fileCount >= 3);
  assert.ok(report.rows[0].conventions.score > 0);
  assert.equal(report.rows[0].main, 1);
  assert.equal(report.rows[0].sessionTotal, 1);
  assert.equal(report.rows[0].t3, null);
  assert.ok(report.botLogos['studio-t1'], 'safe bot avatar must populate botLogos');
  assert.deepEqual(f.host._safeReportBots(), [{
    id: 'bot_safe_1',
    name: '前端工程师',
    avatar: 'studio-t1',
    workspace: '/tmp/ws-front'
  }]);

  // Verify authorized t3Home is gated under managed Vault grant
  const managedHost = new LocalDiscoveryHost({
    ...f.deps,
    dir: path.join(f.base, 'managed-state'),
    t3Home,
    agentAccess: () => ({ managed: true, revision: 1, homes: [], connections: [] })
  });
  managedHost.guard(scope);
  assert.equal(managedHost._authorizedT3Home(), null, 'managed Vault grant without t3 connection must not expose t3Home');

  const unmanagedHost = new LocalDiscoveryHost({
    ...f.deps,
    dir: path.join(f.base, 'unmanaged-state'),
    t3Home
  });
  assert.equal(unmanagedHost._authorizedT3Home(), t3Home);
});

test('persistOverviewIfReady preserves explicit same-device reference receipt and rejects cross-device leakage', async t => {
  const f = await fixture(t);
  await f.write('proj/package.json', '{"name":"proj"}');
  await f.host.chooseRoots(scope, [f.root]);
  f.host.scan(scope, [], emptyWorkspace);
  await f.host.job;
  const state = f.host.state(scope);

  const matchingDeviceId = 'device-local-match';
  const refPayload = {
    audit: {
      count: 1,
      projectSessionTotal: 42,
      projectMain: 12,
      projectConfirmed: 10,
      t3Count: 3,
      t3Imported: 2,
      t3Native: 1,
      usage: { tokens: 12345, userInputs: 67, agentCount: 1, count: 42, bySource: [] }
    },
    rows: [{
      rank: 1,
      name: 'Reference Project',
      folder: '/ref/proj',
      tier: '优先导入',
      main: 12,
      confirmed: 10,
      sessionTotal: 42,
      sourceCounts: [{ name: 'Codex', main: 12, total: 42 }],
      t3: 3,
      workTags: ['工程开发']
    }],
    t3: [{ name: 'Reference T3', folder: '/ref/proj', stage: '精确命中候选目录', imported: 2, native: 1 }]
  };

  // Same-device reference receipt is preserved
  const savedRef = f.host.persistOverviewIfReady(scope, emptyWorkspace, {
    deviceId: matchingDeviceId,
    templateData: refPayload,
    referenceBinding: { deviceId: matchingDeviceId }
  });
  assert.equal(savedRef.status, 'saved');
  const refReport = extractReportJson(await fs.readFile(savedRef.templateReportPath, 'utf8'));
  assert.equal(refReport.rows[0].name, 'Reference Project');
  assert.equal(refReport.audit.projectSessionTotal, 42);
  assert.equal(refReport.audit.t3Count, 3);

  // Cross-device reference receipt is rejected and falls back cleanly to local generic scan
  const crossDeviceReport = f.host.persistOverviewIfReady(scope, emptyWorkspace, {
    deviceId: matchingDeviceId,
    templateData: { ...refPayload, device: { id: 'macstudio-other-device' } },
    referenceBinding: { deviceId: 'macstudio-other-device' }
  });
  assert.equal(crossDeviceReport.status, 'saved');
  const fallbackReport = extractReportJson(await fs.readFile(crossDeviceReport.templateReportPath, 'utf8'));
  assert.equal(fallbackReport.rows[0].name, 'proj');
  assert.notEqual(fallbackReport.audit.projectSessionTotal, 42);
  assert.equal(fallbackReport.audit.t3Count, null);
});

test('Phase 1: _fullAnalysisCache reuses ledger across persistOverviewIfReady & previewProjects and clears on invalidation', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-phase1-codex-'));
  t.after(() => fs.rm(codexHome, { recursive: true, force: true }));

  const f = await fixture(t, { agentHomes: [{ runtime: 'codex', path: codexHome }] });
  t.after(() => f.host.close());
  await f.write('app/package.json', '{"name":"phase1-app"}');
  const appReal = await fs.realpath(path.join(f.root, 'app'));
  const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, tokens_used INTEGER, has_user_event INTEGER, source TEXT, updated_at_ms INTEGER, archived INTEGER)');
  db.prepare('INSERT INTO threads (id, cwd, title, tokens_used, has_user_event, source, updated_at_ms, archived) VALUES (?, ?, ?, ?, ?, ?, ?, 0)')
    .run('thr_p1_1', appReal, 'Phase 1 session', 900, 1, 'cli', 1764000000000);
  db.close();

  await f.host.chooseRoots(scope, [f.root]);
  f.host.scan(scope, ['codex'], emptyWorkspace);
  await f.host.job;

  // _fullAnalysisCache populated on scan completion
  const firstCache = f.host._fullAnalysisCache;
  assert.ok(firstCache, 'scan completion must populate _fullAnalysisCache');
  assert.equal(firstCache.key, f.host._fullAnalysisCacheKey(f.host.data.inventory));
  assert.equal(firstCache.templateReportFile, `工程发现-${f.host.data.inventory.id}.html`);

  // Calling persistOverviewIfReady again reuses the cached ledger object
  f.host.persistOverviewIfReady(scope, emptyWorkspace);
  assert.equal(f.host._fullAnalysisCache.ledger, firstCache.ledger);

  // Clearing cache + calling previewProjects({ fullAnalysis: true }) recomputes & repopulates cache
  f.host._fullAnalysisCache = null;
  const fullPreview = f.host.previewProjects(scope, emptyWorkspace, { fullAnalysis: true });
  assert.ok(f.host._fullAnalysisCache, 'fullAnalysis: true must populate _fullAnalysisCache');
  assert.ok(Array.isArray(fullPreview.agentCoverage) && fullPreview.agentCoverage.length > 0);
  assert.ok(fullPreview.agentCapabilities && Array.isArray(fullPreview.agentCapabilities.agents));
  assert.equal(fullPreview.templateReportFile, `工程发现-${f.host.data.inventory.id}.html`);
  assert.ok(fullPreview.deviceName);
  assert.equal(fullPreview.dataSourceLabel, '本机实扫算法（无参考覆盖）');
  assert.equal('agentAnalytics' in fullPreview, true);
  assert.equal('machineSummary' in fullPreview, true);

  // openOverviewWeb GET /api/preview returns full same-source data and wires resolveReport
  const opened = await f.host.openOverviewWeb(scope, emptyWorkspace, { launch: false });
  const previewUrl = new URL(opened.url);
  previewUrl.pathname = '/api/preview';
  const res = await fetch(previewUrl);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.templateReportFile, `工程发现-${opened.scanId}.html`);
  assert.ok(Array.isArray(body.agentCoverage) && body.agentCoverage.length > 0);
  assert.ok(body.agentCapabilities && Array.isArray(body.agentCapabilities.agents));
  assert.equal(f.host._overviewServer.resolveReport('template'), opened.templateReportPath);
  assert.equal(f.host._overviewServer.resolveReport('overview'), opened.reportPath);

  // selectAgents and chooseRoots clear _fullAnalysisCache
  f.host.selectAgents(scope, []);
  assert.equal(f.host._fullAnalysisCache, null);
  f.host._fullAnalysisCache = firstCache;
  await f.host.chooseRoots(scope, [f.root]);
  assert.equal(f.host._fullAnalysisCache, null);
});

test('Phase 1: openOverviewWeb /report/template & /report/overview serve standalone HTML with token check and download disposition', async t => {
  const f = await fixture(t);
  t.after(() => f.host.close());
  await f.write('proj/package.json', '{"name":"report-route-proj"}');
  await f.host.chooseRoots(scope, [f.root]);
  const opened = await f.host.openOverviewWeb(scope, emptyWorkspace, { launch: false });

  const tplUrl = new URL(opened.url);
  tplUrl.pathname = '/report/template';
  const tplRes = await fetch(tplUrl);
  assert.equal(tplRes.status, 200);
  const tplHtml = await tplRes.text();
  assert.match(tplHtml, /template-v1-report-data\/1/);
  assert.match(tplHtml, /report-route-proj/);

  const ovUrl = new URL(opened.url);
  ovUrl.pathname = '/report/overview';
  const ovRes = await fetch(ovUrl);
  assert.equal(ovRes.status, 200);
  const ovHtml = await ovRes.text();
  assert.match(ovHtml, /report-route-proj/);

  const dlUrl = new URL(tplUrl);
  dlUrl.searchParams.set('download', '1');
  const dlRes = await fetch(dlUrl);
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-disposition') || '', /attachment;\s*filename="discovery-report\.html"/);

  const badUrl = new URL(tplUrl);
  badUrl.searchParams.set('token', 'wrong-token');
  const badRes = await fetch(badUrl);
  assert.equal(badRes.status, 403);
});

test('blank vault with isolated botSourceHome discovers OpenBot, Bot Studio Vaults, and GrokBot safely without leaking secrets or paths', async t => {
  const botSourceHome = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-bot-source-home-'));
  t.after(() => fs.rm(botSourceHome, { recursive: true, force: true }));

  const openbotDir = path.join(botSourceHome, 'Library', 'Application Support', 'OpenBot');
  const opsVaultDir = path.join(botSourceHome, 'Library', 'Application Support', 'Bot Studio Vaults', 'ops');
  const opsDataDir = path.join(opsVaultDir, 'data');
  const grokDir = path.join(botSourceHome, 'Library', 'Application Support', 'Grok Bot');
  await fs.mkdir(openbotDir, { recursive: true });
  await fs.mkdir(opsDataDir, { recursive: true });
  await fs.mkdir(grokDir, { recursive: true });

  await fs.writeFile(
    path.join(openbotDir, 'bots.json'),
    JSON.stringify({
      bots: [
        {
          id: 'main-bot-1',
          name: 'BotStudioMain',
          avatar: 'pal-watermelon',
          executorId: 'codex',
          model: 'gpt-5',
          apiKey: 'BOT_SECRET_KEY_123',
          skills: [{ id: 's1', name: 'git-sync' }],
          persona: 'Coordinator sk-proj-SHOULD_NEVER_APPEAR_IN_REPORT'
        }
      ]
    })
  );
  await fs.writeFile(path.join(opsVaultDir, 'vault.json'), JSON.stringify({ id: 'ops', name: '资料库 · 工程运维' }));
  await fs.writeFile(
    path.join(opsDataDir, 'bots.json'),
    JSON.stringify({
      bots: [
        {
          id: 'ops-bot-1',
          name: 'OpsBot',
          executorId: 'claude',
          token: 'PRIVATE_TOKEN_XYZ',
          description: 'Release & deploy specialist'
        }
      ]
    })
  );
  await fs.writeFile(path.join(grokDir, 'desktop-status.json'), JSON.stringify({ appVersion: '1.3.0', signedIn: true }));
  await fs.writeFile(path.join(grokDir, 'sand-secrets.json'), JSON.stringify({ credential: 'GROK_SECRET_NEVER_READ' }));

  const f = await fixture(t, { getBots: () => [], botSourceHome });
  t.after(() => f.host.close());
  await f.write('demo/package.json', '{"name":"blank-vault-demo"}');
  await f.host.chooseRoots(scope, [f.root]);
  f.host.scan(scope, [], emptyWorkspace);
  await f.host.job;

  const preview = f.host.previewProjects(scope, emptyWorkspace, { fullAnalysis: true });
  assert.ok(preview.discoveredBotSources);
  const openbot = preview.discoveredBotSources.sources.find(s => s.id === 'openbot');
  const grokbot = preview.discoveredBotSources.sources.find(s => s.id === 'grokbot');
  assert.ok(openbot);
  assert.equal(openbot.status, 'available');
  assert.ok(openbot.candidateCount >= 2);
  assert.ok(Array.isArray(openbot.vaults) && openbot.vaults.some(v => v.name === '资料库 · 工程运维'));
  assert.ok(openbot.candidates.some(c => c.name === 'BotStudioMain'));
  assert.ok(openbot.candidates.some(c => c.name === 'OpsBot' && c.vaultName === '资料库 · 工程运维'));
  assert.ok(grokbot);
  assert.equal(grokbot.status, 'unsupported');
  assert.equal(grokbot.appVersion, '1.3.0');
  assert.equal(grokbot.signedIn, true);

  const previewJson = JSON.stringify(preview.discoveredBotSources);
  assert.equal(previewJson.includes('BOT_SECRET_KEY_123'), false);
  assert.equal(previewJson.includes('PRIVATE_TOKEN_XYZ'), false);
  assert.equal(previewJson.includes('GROK_SECRET_NEVER_READ'), false);
  assert.equal(previewJson.includes('sk-proj-SHOULD_NEVER_APPEAR_IN_REPORT'), false);
  assert.equal(previewJson.includes(botSourceHome), false);

  const state = f.host.state(scope);
  assert.equal(state.overviewReport.status, 'saved');
  const html = await fs.readFile(state.overviewReport.path, 'utf8');
  assert.match(html, /discoveredBotSources/);
  assert.equal(html.includes('BOT_SECRET_KEY_123'), false);
  assert.equal(html.includes('GROK_SECRET_NEVER_READ'), false);
  assert.equal(html.includes(botSourceHome), false);
});
