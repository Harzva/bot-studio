'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { isDeepStrictEqual } = require('node:util');
const { LocalDiscoveryHost } = require('../src/local-discovery-host');
const { scanPayloadForLeaks, computeSkillContentHashes } = (() => {
  const core = require('../src/evolution-core');
  const sync = require('../src/control-plane-sync');
  return { scanPayloadForLeaks: core.scanPayloadForLeaks, computeSkillContentHashes: sync.computeSkillContentHashes };
})();
const { withBotLock, reconcileCausalRendererSave } = require('../src/control-plane-fs');

const clone = v => structuredClone(v);

function makeEnv(t, prefix = 'openbot-ev-host-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const userDataDir = path.join(root, 'userData');
  const hostDir = path.join(userDataDir, 'local-discovery');
  const homedir = path.join(root, 'home');
  const sharedPoolDir = path.join(homedir, '.agents', 'skills');
  const codexHome = path.join(homedir, '.codex');
  const projectDir = path.join(root, 'projects', 'app-one');
  const reportsDir = path.join(hostDir, 'reports');
  const handoffDir = path.join(hostDir, 'project-handoffs');

  for (const d of [
    userDataDir,
    hostDir,
    homedir,
    path.join(homedir, '.agents'),
    sharedPoolDir,
    path.join(codexHome, 'skills', 'deploy-check'),
    projectDir,
    reportsDir,
    handoffDir
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'app-one', scripts: { test: 'node --test' } }));
  fs.writeFileSync(
    path.join(codexHome, 'skills', 'deploy-check', 'SKILL.md'),
    '---\nname: deploy-check\ndescription: Pre-release check\n---\n\n# Deploy Check\nVerify tests pass.\n'
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, userDataDir, hostDir, homedir, sharedPoolDir, codexHome, projectDir, reportsDir, handoffDir };
}

function makeWorkspace(projectDir) {
  return {
    selection: () => ({ spaceId: 'personal', scopeRevision: 1, bots: [] }),
    repository: { listEntities: () => [], queryRelations: () => [] },
    list: () => [],
    roots: () => [{ id: 'r1', path: projectDir, canonicalPath: fs.realpathSync(projectDir) }],
    projects: () => []
  };
}

function makeHost(t, env, { bots = [], onEvolutionCommitted = null } = {}) {
  let stateBots = clone(bots);
  if (stateBots.length > 0 || fs.existsSync(path.join(env.userDataDir, 'bots.json'))) {
    fs.writeFileSync(path.join(env.userDataDir, 'bots.json'), JSON.stringify({ bots: stateBots }, null, 2));
  }
  const host = new LocalDiscoveryHost({
    dir: env.hostDir,
    userDataDir: env.userDataDir,
    homedir: env.homedir,
    sharedPoolDir: env.sharedPoolDir,
    reportsDir: env.reportsDir,
    handoffDir: env.handoffDir,
    authorize: scope => {
      if (!scope || scope.spaceId !== 'personal') throw Object.assign(new Error('denied'), { code: 'DISCOVERY_SCOPE' });
      return true;
    },
    getBots: () => stateBots,
    analyze: async () => ({ recommendations: [] }),
    apply: async () => ({ ok: true }),
    agentHomes: [{ id: 'codex-1', runtime: 'codex', path: env.codexHome }],
    onEvolutionCommitted: receipt => {
      if (receipt?.bot && receipt.botId) {
        const idx = stateBots.findIndex(b => b && b.id === receipt.botId);
        if (idx >= 0) stateBots[idx] = clone(receipt.bot);
        else stateBots.push(clone(receipt.bot));
      }
      if (typeof onEvolutionCommitted === 'function') return onEvolutionCommitted(receipt);
    },
    controlPlanePollMs: 60000,
    controlPlaneDebounceMs: 30
  });
  t.after(async () => {
    await host.close();
  });
  return {
    host,
    getBots: () => stateBots,
    setBots: next => {
      stateBots = clone(next);
      fs.writeFileSync(path.join(env.userDataDir, 'bots.json'), JSON.stringify({ bots: stateBots }, null, 2));
    }
  };
}

async function postJson(urlStr, body) {
  const res = await fetch(urlStr, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('Day-1 blank vault offline/no-key end-to-end: distill (t0 -> t1 degraded) -> propose -> apply -> timeline', async t => {
  const env = makeEnv(t);
  const { host, getBots } = makeHost(t, env, { bots: [] });
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const workspace = makeWorkspace(env.projectDir);

  await host.chooseRoots(scope, [path.dirname(env.projectDir)]);
  await host.ensureInventoryForOverview(scope, workspace);
  host.persistOverviewIfReady(scope, workspace);

  const preview = host.previewProjects(scope, workspace);
  assert.ok(preview.evolution);
  assert.equal(preview.evolution.hasManagedAssets, false);
  assert.equal(preview.evolution.degradedReason, 'no-key');
  assert.ok(preview.evolution.starterScope);
  assert.equal(scanPayloadForLeaks(preview.evolution).ok, true);

  const opened = await host.openOverviewWeb(scope, workspace, { launch: false });
  const u = new URL(opened.url);
  const base = u.origin;
  const tok = u.searchParams.get('token');

  // 1. T0 distill
  const t0 = await postJson(`${base}/api/evolution/distill?token=${encodeURIComponent(tok)}`, {
    mode: 't0',
    scope: preview.evolution.starterScope,
    assetKind: 'skill',
    episodes: [
      {
        id: 'ep-1',
        sessionId: 'sess-1',
        agentId: 'codex',
        outcome: 'friction',
        steps: [{ cmd: 'npm test', exitCode: 1 }, { cmd: 'npm run build && npm test', exitCode: 0 }]
      }
    ]
  });
  assert.equal(t0.status, 200);
  assert.equal(t0.data.ok, true);
  assert.equal(t0.data.mode, 't0');
  assert.equal(t0.data.degraded, null);
  assert.ok(Array.isArray(t0.data.assets) && t0.data.assets.length === 1);

  // 2. T1 distill without key/offline degrades cleanly without throwing
  const t1 = await postJson(`${base}/api/evolution/distill?token=${encodeURIComponent(tok)}`, {
    mode: 't1',
    offline: true,
    scope: preview.evolution.starterScope,
    assetKind: 'skill',
    episodes: [
      {
        id: 'ep-1',
        sessionId: 'sess-1',
        agentId: 'codex',
        outcome: 'friction',
        steps: [{ cmd: 'npm test', exitCode: 1 }, { cmd: 'npm run build && npm test', exitCode: 0 }]
      }
    ]
  });
  assert.equal(t1.status, 200);
  assert.equal(t1.data.ok, true);
  assert.equal(t1.data.degraded, 'offline');
  assert.ok(t1.data.assets.length === 1);

  const draft = t1.data.assets[0];

  // 3. Propose import onto blank vault
  const prop = await postJson(`${base}/api/evolution/propose?token=${encodeURIComponent(tok)}`, {
    kind: 'import',
    assetId: draft.slug,
    botId: 'studio-default-bot',
    assetPayload: {
      slug: draft.slug,
      name: draft.name,
      content: draft.content,
      sourceRuntime: 'codex',
      evolutionMeta: draft.evolutionMeta
    }
  });
  assert.equal(prop.status, 200);
  assert.equal(prop.data.ok, true);
  assert.ok(/^[a-f0-9]{64}$/.test(prop.data.proposal.planHash));

  // 4. Apply via /api/control-plane/apply -> WAL + bots.json + timeline
  const applied = await postJson(`${base}/api/control-plane/apply?token=${encodeURIComponent(tok)}`, {
    proposal: prop.data.proposal,
    planHash: prop.data.proposal.planHash
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.data.ok, true);
  assert.equal(applied.data.receipt.status, 'COMMITTED');
  assert.ok(applied.data.timelineEvent);
  assert.equal(getBots().length, 1);
  assert.equal(getBots()[0].id, 'studio-default-bot');
  assert.equal(getBots()[0].attachedLocalSkills[0].slug, draft.slug);

  // 5. Read timeline via host
  const tl = host.getEvolutionTimeline(scope, { assetId: draft.slug });
  assert.equal(tl.ok, true);
  assert.ok(tl.events.some(ev => ev.txId === applied.data.receipt.txId));
});

test('promote-manual + main.js causal saveRendererState restores stale deletion and marks causal deletion unlinked_by_user', async t => {
  const env = makeEnv(t);
  const initialBody = '---\nname: deploy-check\n---\n\n# Deploy\nCheck tests.\n';
  const initialHash = computeSkillContentHashes(initialBody).canonicalHash;
  const { host, getBots } = makeHost(t, env, {
    bots: [
      {
        id: 'bot_main',
        name: 'MainBot',
        executorId: 'codex',
        skills: [],
        attachedLocalSkills: [
          {
            slug: 'deploy-check',
            syncPolicy: 'pinned',
            sourceRuntime: 'codex',
            baseContentHash: initialHash,
            pinnedContentHash: initialHash,
            pinnedName: 'Deploy Check',
            pinnedBody: initialBody
          }
        ],
        metaRev: 1,
        settingsRevision: 1
      }
    ]
  });

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const workspace = makeWorkspace(env.projectDir);

  // Promote skill to manual via evolution WAL
  const prop = await host.proposeEvolution(scope, workspace, {
    kind: 'promote-manual',
    assetId: 'deploy-check',
    botId: 'bot_main',
    skillPayload: { slug: 'deploy-check', name: 'Deploy Check', rawMarkdown: initialBody }
  });
  assert.equal(prop.ok, true);

  const applyRes = await host.applyEvolutionOrControlPlane(scope, workspace, {
    proposal: prop.proposal,
    planHash: prop.proposal.planHash
  });
  assert.equal(applyRes.ok, true);
  const promotedBot = getBots()[0];
  assert.equal(promotedBot.metaRev, 2);
  assert.equal(promotedBot.skills.length, 1);
  assert.equal(promotedBot.attachedLocalSkills[0].status, 'promoted_to_manual');
  assert.equal(promotedBot.attachedLocalSkills[0].promotedAtRev, 2);

  // Load main.js causal saveRendererState + lastServedRev slice
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const extract = (startMarker, endMarker) => {
    const start = mainSrc.indexOf(startMarker);
    const end = mainSrc.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start, `Missing segment ${startMarker}`);
    return mainSrc.slice(start, end);
  };

  let currentState = { ownerSettingsRevision: 1, settingsPreferencesRevision: 1, primaryBotId: 'bot_main', bots: clone(getBots()), hiddenBotIds: [] };
  const context = vm.createContext({
    require: id => {
      if (id === './src/bot-shortcuts') return { protectPinnedShortcuts: s => clone(s) };
      if (id === './src/bot-workbench-local-tool') return { protectWorkbenchLocalTool: s => clone(s) };
      return require(id);
    },
    isDeepStrictEqual,
    validBotId: id => typeof id === 'string' && id.length > 0,
    protectExecutorState: s => s,
    mergeTaskResults: s => s,
    protectWorkspaceBindings: s => s,
    protectRendererBotSettings: s => ({ state: s }),
    protectRendererPreferences: s => ({ state: s }),
    memorySummaryReceipts: { reconcile: s => ({ state: s, receiptIds: [] }), committed: () => {} },
    normalizePrimary: () => {},
    normalizeHiddenBotIds: s => s.hiddenBotIds || [],
    sendWorkbench: () => {},
    replaceCurrentState: s => { currentState = clone(s); },
    store: {
      save: s => ({ ok: true, state: s }),
      ensureSpace: () => {}
    },
    syncChannels: () => {},
    screenManager: { sessions: new Map() },
    remoteTaskProjection: { clear: () => {} },
    remoteExecution: null,
    reconcileCausalRendererSave,
    withBotLock,
    get currentState() { return currentState; },
    set currentState(v) { currentState = v; }
  });

  vm.runInContext(extract('const lastServedRev = new Map();', 'function syncBotFromUnifiedReceipt('), context);
  vm.runInContext(extract('function saveRendererState(incoming, options = {})', '\nfunction changeScreenControl('), context);

  // A: Stale renderer snapshot (window webContentsId=10 never served rev 2; lastServedRev defaults to 0 < 2)
  const staleIncoming = clone(currentState);
  staleIncoming.bots[0].skills = [];
  const resStale = await context.withOrderedBotLocks(['bot_main'], () => context.saveRendererState(staleIncoming, { webContentsId: 10 }));
  assert.equal(resStale.ok, true);
  assert.equal(currentState.bots[0].skills.length, 1, 'Stale renderer snapshot must not erase promoted_to_manual skill');
  assert.equal(currentState.bots[0].skills[0].name, 'Deploy Check');
  assert.equal(currentState.bots[0].attachedLocalSkills[0].status, 'promoted_to_manual');

  // B: Window now observes current rev (markServedBotRevs records rev >= 2), then user explicitly deletes the skill
  context.markServedBotRevs(10, currentState.bots);
  const causalIncoming = clone(currentState);
  causalIncoming.bots[0].skills = [];
  const resCausal = await context.withOrderedBotLocks(['bot_main'], () => context.saveRendererState(causalIncoming, { webContentsId: 10 }));
  assert.equal(resCausal.ok, true);
  assert.equal(currentState.bots[0].skills.length, 0);
  assert.equal(currentState.bots[0].attachedLocalSkills[0].status, 'unlinked_by_user');
});

test('/api/evolution/propose fails closed on PII phone numbers and low-entropy DB credentials without signing planHash', async t => {
  const env = makeEnv(t);
  const { host } = makeHost(t, env, { bots: [{ id: 'bot-sec', name: 'SecBot', skills: [], attachedLocalSkills: [] }] });
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const workspace = makeWorkspace(env.projectDir);

  await host.chooseRoots(scope, [path.dirname(env.projectDir)]);
  await host.ensureInventoryForOverview(scope, workspace);
  const opened = await host.openOverviewWeb(scope, workspace, { launch: false });
  const u = new URL(opened.url);
  const base = u.origin;
  const tok = u.searchParams.get('token');

  // 1. Phone PII leak
  const piiRes = await postJson(`${base}/api/evolution/propose?token=${encodeURIComponent(tok)}`, {
    kind: 'import',
    assetId: 'leaky-phone-skill',
    botId: 'bot-sec',
    assetPayload: {
      slug: 'leaky-phone-skill',
      content: 'Contact owner at 13812345678 for deployment token'
    }
  });
  assert.equal(piiRes.status, 400);
  assert.equal(piiRes.data.ok, false);
  assert.equal(piiRes.data.blocked, true);
  assert.equal(piiRes.data.proposal.planHash, null);

  // 2. Low-entropy DB URI credential leak
  const uriRes = await postJson(`${base}/api/evolution/propose?token=${encodeURIComponent(tok)}`, {
    kind: 'import',
    assetId: 'leaky-uri-skill',
    botId: 'bot-sec',
    assetPayload: {
      slug: 'leaky-uri-skill',
      content: 'DATABASE_URL=postgres://admin:Admin123!@10.0.0.1/db'
    }
  });
  assert.equal(uriRes.status, 400);
  assert.equal(uriRes.data.ok, false);
  assert.equal(uriRes.data.blocked, true);
  assert.equal(uriRes.data.proposal.planHash, null);
});

test('drift-resolve 3-way proposal and unified WAL rollback restore original state atomically', async t => {
  const env = makeEnv(t);
  const oldBody = '---\nname: deploy-check\n---\n\n# Deploy v1\nOld pin.\n';
  const newBody = '---\nname: deploy-check\n---\n\n# Deploy v2\nUpdated upstream.\n';
  const oldHash = computeSkillContentHashes(oldBody).canonicalHash;
  const newHash = computeSkillContentHashes(newBody).canonicalHash;

  const { host, getBots } = makeHost(t, env, {
    bots: [
      {
        id: 'bot-drift',
        name: 'DriftBot',
        executorId: 'codex',
        skills: [{ id: 'sk_deploy', slug: 'deploy-check', name: 'deploy-check', desc: oldBody }],
        attachedLocalSkills: [
          {
            slug: 'deploy-check',
            syncPolicy: 'pinned',
            sourceRuntime: 'codex',
            baseContentHash: oldHash,
            pinnedContentHash: oldHash,
            pinnedBody: oldBody,
            pinnedRawMarkdown: oldBody
          }
        ],
        metaRev: 1
      }
    ]
  });

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const workspace = makeWorkspace(env.projectDir);

  // Verify keep-managed and fork-draft proposals both validate cleanly
  const keepProp = await host.proposeEvolution(scope, workspace, {
    kind: 'drift-resolve',
    assetId: 'deploy-check',
    botId: 'bot-drift',
    driftStrategy: 'keep-managed'
  });
  assert.equal(keepProp.ok, true);
  assert.equal(keepProp.proposal.driftStrategy, 'keep-managed');

  const forkProp = await host.proposeEvolution(scope, workspace, {
    kind: 'drift-resolve',
    assetId: 'deploy-check',
    botId: 'bot-drift',
    driftStrategy: 'fork-draft'
  });
  assert.equal(forkProp.ok, true);
  assert.equal(forkProp.proposal.driftStrategy, 'fork-draft');

  // Apply take-external then rollback via unified WAL
  const takeProp = await host.proposeEvolution(scope, workspace, {
    kind: 'drift-resolve',
    assetId: 'deploy-check',
    botId: 'bot-drift',
    driftStrategy: 'take-external',
    assetPayload: { slug: 'deploy-check', name: 'deploy-check', content: newBody }
  });
  assert.equal(takeProp.ok, true);
  assert.equal(takeProp.proposal.riskLevel, 'high');

  const applied = await host.applyEvolutionOrControlPlane(scope, workspace, {
    proposal: takeProp.proposal,
    planHash: takeProp.proposal.planHash
  });
  assert.equal(applied.ok, true);
  assert.equal(getBots()[0].attachedLocalSkills[0].pinnedContentHash, newHash);
  assert.equal(getBots()[0].metaRev, 2);

  const rolled = await host.rollbackEvolutionOrControlPlane(scope, workspace, {
    botId: 'bot-drift',
    txId: applied.receipt.txId
  });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.receipt.ok, true);
  assert.equal(rolled.receipt.alreadyRolledBack, false);
  assert.equal(rolled.receipt.metaRev, 3);
  assert.equal(getBots()[0].attachedLocalSkills[0].pinnedContentHash, oldHash);
  assert.equal(getBots()[0].attachedLocalSkills[0].pinnedBody, oldBody);
  const tl = host.getEvolutionTimeline(scope, { assetId: 'deploy-check' });
  assert.ok(tl.events.some(ev => ev.txId === applied.receipt.txId && ev.status === 'ROLLED_BACK'));
});

test('distillEvolution returns skill+bot pair, preserves readable title on hash targetAssetId, rolls back by assetId, and scrubs agentCapabilities home paths', async t => {
  const env = makeEnv(t);
  const { host, getBots } = makeHost(t, env, { bots: [] });
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const workspace = makeWorkspace(env.projectDir);

  await host.chooseRoots(scope, [path.dirname(env.projectDir)]);
  await host.ensureInventoryForOverview(scope, workspace);
  host.persistOverviewIfReady(scope, workspace);

  // 1. Dual distill (skill + bot) when assetKind is omitted, using real scanned project context
  const dual = await host.distillEvolution(scope, workspace, { mode: 't0' });
  assert.equal(dual.ok, true);
  assert.equal(dual.assets.length, 2);
  assert.deepEqual(dual.assets.map(a => a.kind).sort(), ['bot', 'skill']);
  assert.ok(dual.assets[0].evolutionMeta.funnel.rawSessions >= 1);

  // 2. T1 upgrade targeting opaque project_<hash> preserves id without polluting title with raw hash
  const upgraded = await host.distillEvolution(scope, workspace, {
    mode: 't1',
    offline: true,
    assetKind: 'skill',
    targetAssetId: 'project_deadbeef1234-skill'
  });
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.asset.id, 'project_deadbeef1234-skill');
  assert.equal(String(upgraded.asset.name || '').includes('deadbeef1234'), false);

  // 3. Apply + rollback by assetId/botId without explicit txId (matching UI card rollback)
  const prop = await host.proposeEvolution(scope, workspace, {
    kind: 'import',
    assetId: 'auto-deploy-sop',
    botId: 'bot-ui-rb',
    assetPayload: { slug: 'auto-deploy-sop', name: 'Auto Deploy SOP', content: '---\nname: auto-deploy-sop\n---\n\nRun checks.' }
  });
  const applied = await host.applyEvolutionOrControlPlane(scope, workspace, {
    proposal: prop.proposal,
    planHash: prop.proposal.planHash
  });
  assert.equal(applied.ok, true);
  assert.equal(getBots()[0].attachedLocalSkills.length, 1);

  const rolledByAsset = await host.rollbackEvolutionOrControlPlane(scope, workspace, {
    assetId: 'auto-deploy-sop',
    botId: 'bot-ui-rb',
    evolution: true
  });
  assert.equal(rolledByAsset.ok, true);
  assert.equal(rolledByAsset.receipt.txId, applied.receipt.txId);
  assert.equal(getBots()[0].attachedLocalSkills.length, 0);

  // 4. Scrub raw /Users/<name>/ paths in agentCapabilities projection
  const { enrichStaticOverviewWithLedger } = (() => {
    const rawHost = fs.readFileSync(path.join(__dirname, '..', 'src', 'local-discovery-host.js'), 'utf8');
    const mod = { exports: {} };
    vm.runInNewContext(rawHost + '\nmodule.exports = { enrichStaticOverviewWithLedger };', {
      module: mod, exports: mod.exports, require: id => id.startsWith('.') ? require(path.join(__dirname, '..', 'src', id)) : require(id),
      __dirname: path.join(__dirname, '..', 'src'), __filename: path.join(__dirname, '..', 'src', 'local-discovery-host.js'),
      process, Buffer, URL, setTimeout, clearTimeout, setInterval, clearInterval, console
    });
    return mod.exports;
  })();
  const sanitized = enrichStaticOverviewWithLedger({ projects: [] }, {
    agentCapabilities: {
      summary: { agentCount: 1 },
      agents: [{ runtime: 'codex', workflows: [{ name: '/Users/alice/workspace/flow.md', kind: 'workflow' }] }],
      catalog: [{ name: '/Users/alice/workspace/flow.md', kind: 'workflow', variants: [{ name: '/Users/alice/workspace/flow.md' }] }]
    }
  });
  const serializedCaps = JSON.stringify(sanitized.agentCapabilities);
  assert.equal(serializedCaps.includes('/Users/alice/'), false);
  assert.equal(scanPayloadForLeaks(sanitized.agentCapabilities).ok, true);
});
