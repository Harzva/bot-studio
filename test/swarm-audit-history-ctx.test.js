'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAgentHistoryAdapter } = require('../src/agent-history-adapter');
const { createAgentSettingsService } = require('../src/agent-settings-service');
const { snapshotBotSettings } = require('../src/workspace-bot-instance');
const { defaultProfile } = require('../src/workspace-meta-profile');
const Context = require('../src/context');
const { assembleManifest } = require('../src/unified-provenance');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { ProjectConversationService, buildHistoryDigest } = require('../src/project-conversation-service');
const agents = require('../src/agents');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { openTeamModeService } = require('../src/team-mode-service');
const { CodexHistoryService } = require('../src/codex-history-service');

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// H-2: src/agent-history-adapter.js — junk/temp/system/benchmark cwd filtering
// ---------------------------------------------------------------------------
test('H-2: agent-history-adapter excludes junk/temp/system/benchmark/bare-volume cwds from projects while preserving unassigned threads and real temp test fixtures', t => {
  const root = makeTempDir(t, 'swarm-audit-h2-');
  const kimiHome = path.join(root, 'kimi');
  const realTmpProject = path.join(root, 'my-fixture-repo');
  fs.mkdirSync(realTmpProject, { recursive: true });

  const writeKimiSession = (id, cwd, title) => {
    const sdir = path.join(kimiHome, 'sessions', 'ws_' + id, id);
    fs.mkdirSync(path.join(sdir, 'agents', 'main'), { recursive: true });
    fs.writeFileSync(path.join(sdir, 'state.json'), JSON.stringify({
      id, cwd, createdAt: 1700000000000, updatedAt: 1700000001000,
      archived: false, agents: { main: {} }, custom: { title }
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(sdir, 'agents', 'main', 'wire.jsonl'), JSON.stringify({
      type: 'agent.message.appended', time: 1700000001000,
      message: { message: { role: 'user', content: [{ type: 'text', text: 'Hello ' + id }] }, meta: { createdAt: 1700000001000 } }
    }) + '\n', { mode: 0o600 });
  };

  const homeDir = os.homedir();
  const junkCwds = [
    ['j_root', '/'],
    ['j_home', homeDir],
    ['j_tmp', '/tmp'],
    ['j_privtmp', '/private/tmp'],
    ['j_privtmp_sub', '/private/tmp/kimi-native-verify-123'],
    ['j_ostmp', os.tmpdir()],
    ['j_vol_bare', '/Volumes'],
    ['j_vol_single', '/Volumes/SanDisk'],
    ['j_lib', path.join(homeDir, 'Library', 'Application Support', 'HyperFrames', 'Working folder')],
    ['j_sys', '/System/Library/CoreServices'],
    ['j_bench', '/Volumes/SanDisk/Builds/bot-benchmark-tmp/diag-codex']
  ];
  for (const [id, cwd] of junkCwds) writeKimiSession(id, cwd, 'Junk ' + id);

  // Real projects MUST stay visible as projects (including os.tmpdir()/<test-dir> fixtures & nested volume paths).
  writeKimiSession('r_fixture', realTmpProject, 'Fixture repo');
  writeKimiSession('r_volume', '/Volumes/SanDisk/OpenBot/real-repo', 'Nested volume repo');

  const adapter = createAgentHistoryAdapter({ homes: [{ runtime: 'kimi', path: kimiHome }] });
  const source = adapter.discoverSources()[0];
  assert.equal(source.status, 'available');
  assert.equal(source.projectCount, 2);
  assert.equal(source.threadCount, junkCwds.length + 2);

  const listed = adapter.listProjects(source.id);
  const projectRoots = listed.projects.map(p => p.roots[0]).sort();
  assert.deepEqual(projectRoots, [realTmpProject, '/Volumes/SanDisk/OpenBot/real-repo'].sort());
  assert.equal(listed.unassigned.threadCount, junkCwds.length);

  // Unassigned junk-cwd threads remain readable and retain their original cwd for explicit inspection.
  const unassigned = adapter.listThreads(source.id, { projectId: null, limit: 50 });
  assert.equal(unassigned.total, junkCwds.length);
  const benchThread = unassigned.items.find(item => item.nativeId === 'j_bench');
  assert.ok(benchThread);
  assert.equal(benchThread.projectId, null);
  assert.equal(benchThread.membership, 'unknown');
  assert.equal(benchThread.cwd, '/Volumes/SanDisk/Builds/bot-benchmark-tmp/diag-codex');
  const page = adapter.readThread(source.id, benchThread.id);
  assert.equal(page.items[0].text, 'Hello j_bench');
});

// ---------------------------------------------------------------------------
// H-3: src/agent-settings-service.js — personal 1v1 shared.bind, scope ordering, plugins:[null]
// ---------------------------------------------------------------------------
test('H-3: agent-settings-service denies shared.bind in personal 1v1, eliminates cross-space/bot existence oracle, and rejects malformed plugins entries', async () => {
  const state = {
    primaryBotId: 'owner',
    bots: [
      { id: 'owner', name: 'Owner' },
      { id: 'lead', name: 'Lead' },
      { id: 'secretbot', name: 'SecretBot' }
    ]
  };
  const organization = {
    primaryBotId: 'owner',
    spaces: [
      { id: 'space-a', name: 'Alpha', leaderBotId: 'lead', memberBotIds: ['lead'] },
      { id: 'space-secret', name: 'Secret', leaderBotId: 'owner', memberBotIds: ['owner'] }
    ]
  };
  const service = createAgentSettingsService({
    getState: () => state,
    getOrganization: () => organization,
    readClass: botId => ({ revision: 0, profile: snapshotBotSettings({ name: botId }) }),
    readInstance: ({ botId, spaceId }) => ({ spaceId, botId, instanceId: 'inst_1', revision: 1, profile: snapshotBotSettings({ name: botId }) }),
    readWorkspace: ({ spaceId }) => ({ revision: 0, profile: defaultProfile(spaceId), bindings: {} }),
    getClassAssets: () => ({ revision: 0, latestVersion: 0, releases: [] }),
    readClassAssets: () => null,
    bindClassAssets: () => ({ ok: true }),
    instanceFiles: () => ({ revision: 0, files: [] }),
    readMemory: () => [],
    approve: async () => true,
    plugins: {
      getCatalog: () => [],
      list: () => ({ packages: [] }),
      inspect: () => ({ revision: 0, plugins: [] }),
      configure: () => ({ ok: true }),
      install: () => ({ ok: true })
    }
  });

  // 1. Personal 1v1 non-primary Bot: shared.bind must be denied in settingsDescribe and reject with SETTINGS_SCOPE_DENIED.
  const personalLead = service.depsFor({ botId: 'lead', spaceId: null, mode: 'private' });
  const sharedBindDesc = await personalLead.settingsDescribe({ actionId: 'shared.bind' });
  assert.equal(sharedBindDesc.items[0].status, 'denied');
  await assert.rejects(
    personalLead.settingsShared({ action: 'bind', version: 1, expectedRevision: 0 }),
    err => err.code === 'SETTINGS_SCOPE_DENIED' && /个人 1 对 1 私聊/.test(err.message) && /并非群聊/.test(err.message)
  );
  await assert.rejects(
    personalLead.settingsRead({ target: 'instance' }),
    err => err.code === 'SETTINGS_SCOPE_DENIED' && /个人 1 对 1 私聊/.test(err.message)
  );
  await assert.rejects(
    personalLead.settingsRead({ target: 'workspace' }),
    err => err.code === 'SETTINGS_SCOPE_DENIED' && /个人 1 对 1 私聊/.test(err.message)
  );

  // 2. Group chat wording distinguishes instance-files from memory.
  const groupLead = service.depsFor({ botId: 'lead', spaceId: 'space-a', mode: 'group' });
  const filesDesc = await groupLead.settingsDescribe({ actionId: 'instance-files.list' });
  assert.equal(filesDesc.items[0].status, 'denied');
  assert.match(filesDesc.items[0].reason, /实例私有文件/);

  // 3. Cross-space and cross-bot existence oracle eliminated for non-primary Bots, while primary preserves SETTINGS_NOT_FOUND.
  await assert.rejects(personalLead.settingsRead({ target: 'workspace', spaceId: 'space-secret' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(personalLead.settingsRead({ target: 'workspace', spaceId: 'space-nonexistent' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(personalLead.settingsRead({ target: 'class', botId: 'secretbot' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(personalLead.settingsRead({ target: 'class', botId: 'no-such-bot' }), { code: 'SETTINGS_SCOPE_DENIED' });

  const spaceLead = service.depsFor({ botId: 'lead', spaceId: 'space-a', mode: 'private' });
  await assert.rejects(spaceLead.settingsRead({ target: 'workspace', spaceId: 'space-secret' }), { code: 'SETTINGS_SCOPE_DENIED' });
  await assert.rejects(spaceLead.settingsRead({ target: 'workspace', spaceId: 'space-nonexistent' }), { code: 'SETTINGS_SCOPE_DENIED' });

  const primary = service.depsFor({ botId: 'owner', spaceId: null, mode: 'private' });
  await assert.rejects(primary.settingsRead({ target: 'workspace', spaceId: 'space-nonexistent' }), { code: 'SETTINGS_NOT_FOUND' });
  await assert.rejects(primary.settingsRead({ target: 'class', botId: 'no-such-bot' }), { code: 'SETTINGS_NOT_FOUND' });

  // 4. Malformed plugins entries reject cleanly with SETTINGS_INVALID instead of uncaught TypeError.
  await assert.rejects(
    primary.settingsPlugins({ action: 'configure', target: 'class', expectedRevision: null, plugins: [null] }),
    { code: 'SETTINGS_INVALID' }
  );
  await assert.rejects(
    primary.settingsPlugins({ action: 'configure', target: 'class', expectedRevision: null, plugins: ['raw-string'] }),
    { code: 'SETTINGS_INVALID' }
  );
});

// ---------------------------------------------------------------------------
// H-4: src/context.js — returnEvidence provenance, dedup, caps, workspace fallback
// ---------------------------------------------------------------------------
test('H-4: context.assemble records projectHandoffs & importedContexts in evidence, deduplicates handoffs, caps importedContexts, and does not auto-inject workspaceBinding', () => {
  // 1. Plain bot or bot with workspaceBinding only must NOT emit projectHandoffs.
  const emptyCtx = Context.assemble({
    id: 'b-empty',
    persona: 'p',
    workspaceBinding: { workspaceId: 'ws-1', canonicalPath: '/should-not-auto-inject' },
    messages: [{ role: 'user', text: 'hello' }]
  }, { returnEvidence: true });
  assert.equal(emptyCtx.layers.some(l => l.key === 'projectHandoffs'), false);
  assert.equal(emptyCtx.messages.some(m => m.content.includes('/should-not-auto-inject')), false);

  // 2. Duplicate projectHandoffs + >6 items + >12 huge importedContexts + returnEvidence provenance.
  const hugeImports = Array.from({ length: 14 }, (_, i) => ({
    title: 'Import #' + (i + 1),
    text: ('A'.repeat(3500) + '😀').repeat(1)
  }));
  const duplicateHandoffs = [
    null,
    { projectId: 'p1', name: '  ', briefText: '  ' },
    { projectId: 'p1', name: 'Alpha', canonicalPath: '/repos/alpha/', briefText: 'Alpha brief' },
    { projectId: 'p1', name: 'Alpha Dup ID', canonicalPath: '/repos/alpha-other', briefText: 'Dup by ID' },
    { projectId: 'p1-dup-path', name: 'Alpha Dup Path', canonicalPath: '/repos/alpha', briefText: 'Dup by path' },
    ...Array.from({ length: 7 }, (_, i) => ({
      projectId: 'p' + (i + 2),
      name: 'Repo ' + (i + 2),
      canonicalPath: '/repos/r' + (i + 2),
      briefText: 'Brief ' + (i + 2)
    }))
  ];
  const bot = {
    id: 'b-full',
    persona: 'p',
    messages: [{ role: 'user', text: 'hi' }],
    importedContexts: hugeImports,
    projectHandoffs: duplicateHandoffs
  };
  const assembled = Context.assemble(bot, { returnEvidence: true });

  const hoMsg = assembled.messages.find(m => m.content.includes('已交接给当前 Bot 的绑定工程基本信息'));
  assert.ok(hoMsg);
  assert.equal((hoMsg.content.match(/### Alpha/g) || []).length, 1, 'duplicate projectHandoffs must be deduplicated');
  assert.equal((hoMsg.content.match(/### /g) || []).length, 6, 'at most 6 unique handoffs injected');
  const hoLayer = assembled.layers.find(l => l.key === 'projectHandoffs');
  assert.match(hoLayer.desc, /6 个工程/);

  const impMsg = assembled.messages.find(m => m.content.includes('用户显式导入到本次对话的参考上下文'));
  assert.ok(impMsg);
  assert.ok(impMsg.content.length <= 12200, 'importedContexts total length must be bounded');
  const impLayer = assembled.layers.find(l => l.key === 'importedContext');
  assert.match(impLayer.desc, /12 条/);

  // Both layers appear in evidence AND survive assembleManifest provenance mapping.
  const hoEv = assembled.evidence.find(e => e.key === 'projectHandoffs');
  const impEv = assembled.evidence.find(e => e.key === 'importedContext');
  assert.ok(hoEv && hoEv.text === hoMsg.content && hoEv.truncated === true);
  assert.ok(impEv && impEv.text === impMsg.content && impEv.truncated === true);

  const manifest = assembleManifest({
    spaceId: 'personal',
    thread: { id: 'thr_1' },
    botRef: { type: 'BotInstanceRef', id: 'botref_1' },
    bot,
    messages: [{ id: 'm1', role: 'user', text: 'hi' }]
  });
  assert.ok(manifest.items.some(item => item.kind === 'projectHandoffs'));
  assert.ok(manifest.items.some(item => item.kind === 'importedContext'));

  // 3. Explicit bot.workspace fallback when projectHandoffs is empty.
  const wsFallback = Context.assemble({
    id: 'b-ws',
    persona: 'p',
    workspace: { projectId: 'proj-ws', name: 'Legacy Repo', canonicalPath: '/repos/legacy' },
    messages: [{ role: 'user', text: 'hi' }]
  }, { returnEvidence: true });
  assert.ok(wsFallback.messages.some(m => m.content.includes('/repos/legacy')));
  assert.ok(wsFallback.evidence.some(e => e.key === 'projectHandoffs' && e.text.includes('/repos/legacy')));
});

// ---------------------------------------------------------------------------
// H-5: src/project-conversation-service.js — digest redaction & BotInstanceRef resolution
// ---------------------------------------------------------------------------
test('H-5: buildHistoryDigest redacts secrets and resolveParticipatingBotRef supports BotInstanceRef while enforcing space membership and rejecting threadexec_*', async t => {
  const secretSk = 'sk-proj-abc1234567890SECRETTOKEN987654';
  const secretGhp = 'ghp_' + '1234567890abcdefghijklmnopqrstuvwxyz12';
  const secretBearer = 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig';

  const digest = buildHistoryDigest({
    runtime: 'codex',
    cwd: '/repos/app',
    title: 'Debug ' + secretSk,
    messages: [
      { role: 'user', text: 'Fix auth with ' + secretSk + ' in src/auth.js' },
      { role: 'assistant', text: 'Replaced token ' + secretGhp + ' and ' + secretBearer + ' in src/client.js' }
    ]
  });
  for (const secret of [secretSk, secretGhp, secretBearer]) {
    assert.ok(!digest.title.includes(secret), 'title must redact secret');
    assert.ok(!digest.firstUserGoal.includes(secret), 'firstUserGoal must redact secret');
    assert.ok(!digest.summaryMarkdown.includes(secret), 'summaryMarkdown must redact secret');
    assert.ok(!JSON.stringify(digest).includes(secret), 'full digest JSON must redact secret');
  }
  assert.ok(digest.touchedPaths.includes('src/auth.js'));
  assert.ok(digest.touchedPaths.includes('src/client.js'));

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-audit-h5-')));
  const ws = new UnifiedWorkspaceService({
    dir,
    getSnapshot: () => ({
      bots: [{ id: 'bot-alpha', name: 'Alpha' }, { id: 'bot-beta', name: 'Beta' }],
      spaces: [{ id: 'team-x', name: 'Team X', memberBotIds: ['bot-alpha'] }],
      legacyTasks: []
    }),
    getBot: ({ botId }) => ({ id: botId, name: botId }),
    getLegacyMessages: () => [],
    describeExecution: () => ({}),
    execute: () => ({}),
    fileOptions: { watch: false }
  });
  await ws.files.ready();
  t.after(async () => { await ws.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  ws.state(scope);
  ws.state({ spaceId: 'team-x', scopeRevision: 1 });
  const betaRef = ws.botReference('personal', 'bot-beta');
  const teamAlphaRef = ws.botReference('team-x', 'bot-alpha');

  const pcs = new ProjectConversationService({
    workspace: ws,
    authorizeScope: () => true,
    getConversationBot: () => ws.botReference('personal', 'bot-alpha')
  });

  // Accepts both raw botId and valid BotInstanceRef.id in the same space.
  assert.deepEqual(pcs.resolveParticipatingBotRef({ spaceId: 'personal', participatingBotId: 'bot-beta' }), betaRef);
  assert.deepEqual(pcs.resolveParticipatingBotRef({ spaceId: 'personal', participatingBotId: betaRef.id }), betaRef);

  // Rejects foreign-space BotInstanceRef.id, nonexistent botref_*, and threadexec_*.
  assert.throws(
    () => pcs.resolveParticipatingBotRef({ spaceId: 'personal', participatingBotId: teamAlphaRef.id }),
    { code: 'UW_BOT_REVOKED' }
  );
  assert.throws(
    () => pcs.resolveParticipatingBotRef({ spaceId: 'personal', participatingBotId: 'botref_' + 'a'.repeat(40) }),
    { code: 'UW_BOT_REVOKED' }
  );
  assert.throws(
    () => pcs.resolveParticipatingBotRef({ spaceId: 'personal', participatingBotId: 'threadexec_' + 'b'.repeat(40) }),
    { code: 'UW_BOT_REVOKED' }
  );
});

// ---------------------------------------------------------------------------
// H-6: src/agents.js — macOS /etc/paths Finder enrichment & findBin directory rejection
// ---------------------------------------------------------------------------
test('H-6: agents.js enriches macOS /etc/paths Finder PATH and opts.env without PATH while preserving strict isolation and rejecting directory collisions in findBin', async t => {
  const root = makeTempDir(t, 'swarm-audit-h6-');
  const fakeHome = path.join(root, 'home');
  const localBin = path.join(fakeHome, '.local', 'bin');
  fs.mkdirSync(localBin, { recursive: true });
  const claudeBin = path.join(localBin, 'claude');
  fs.writeFileSync(claudeBin, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o755 });

  // 1. macOS /etc/paths PATH triggers Finder enrichment.
  const macEtcPath = '/usr/local/bin:/System/Cryptexes/App/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  const detEtc = await agents.detectAgents({
    catalog: [agents.getSpec('claude')],
    pathEnv: macEtcPath,
    env: { HOME: fakeHome, PATH: macEtcPath },
    probeVersion: false
  });
  assert.equal(detEtc[0].installed, true);
  assert.equal(detEtc[0].path, claudeBin);

  // 2. Finder pathEnv with opts.env omitting PATH also triggers enrichment.
  const detNoEnvPath = await agents.detectAgents({
    catalog: [agents.getSpec('claude')],
    pathEnv: '/usr/bin:/bin:/usr/sbin:/sbin',
    env: { HOME: fakeHome },
    probeVersion: false
  });
  assert.equal(detNoEnvPath[0].installed, true);
  assert.equal(detNoEnvPath[0].path, claudeBin);

  // 3. OPENBOT_STRICT_PATH=1 and explicit empty/custom PATH stay strictly isolated.
  const detStrict = await agents.detectAgents({
    catalog: [agents.getSpec('claude')],
    pathEnv: macEtcPath,
    env: { HOME: fakeHome, PATH: macEtcPath, OPENBOT_STRICT_PATH: '1' },
    probeVersion: false
  });
  assert.equal(detStrict[0].installed, false);
  const detEmpty = await agents.detectAgents({
    catalog: [agents.getSpec('claude')],
    pathEnv: '',
    env: { HOME: fakeHome, PATH: '' },
    probeVersion: false
  });
  assert.equal(detEmpty[0].installed, false);
  const detCustom = await agents.detectAgents({
    catalog: [agents.getSpec('claude')],
    pathEnv: '/nonexistent-custom-path',
    env: { HOME: fakeHome, PATH: '/nonexistent-custom-path' },
    probeVersion: false
  });
  assert.equal(detCustom[0].installed, false);

  // 4. findBin skips directories matching binary name and finds real executable later in PATH (including symlinks).
  const dirFirst = path.join(root, 'first');
  const dirSecond = path.join(root, 'second');
  const realTarget = path.join(root, 'real-gemini');
  fs.mkdirSync(path.join(dirFirst, 'gemini'), { recursive: true });
  fs.mkdirSync(dirSecond, { recursive: true });
  fs.writeFileSync(realTarget, '#!/bin/sh\necho "2.0.0"\n', { mode: 0o755 });
  const symlinkBin = path.join(dirSecond, 'gemini');
  fs.symlinkSync(realTarget, symlinkBin);

  assert.equal(agents.findBin('gemini', dirFirst), '');
  assert.equal(agents.findBin(path.join(dirFirst, 'gemini'), dirFirst), '');
  assert.equal(agents.findBin('gemini', [dirFirst, dirSecond].join(path.delimiter)), symlinkBin);
});

// ---------------------------------------------------------------------------
// H-7: src/team-mode-service.js — explicit taskRun pre-flight preserves claimed status
// ---------------------------------------------------------------------------
test('H-7: team-mode-service taskRun pre-flight rejection preserves claimed task on disk so switching to AI picks it up cleanly', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-audit-h7-')));
  const bots = [
    { id: 'brain', name: 'Brain' },
    { id: 'worker', name: 'Worker', model: 'fixture-model', providerId: 'fixture' }
  ];
  const org = await openOrgWorkspaceService({
    home: path.join(root, 'org'),
    getBots: () => bots,
    getPrimaryBotId: () => 'brain',
    runText: async () => ({ text: 'AI_COMPLETED_OUTPUT' })
  });
  const space = org.createSpace({ name: 'Team', leaderBotId: 'worker', memberBotIds: ['worker'] }).spaces.at(-1);
  const team = await openTeamModeService({ home: path.join(root, 'team'), getOrgService: async () => org });
  t.after(async () => { await team.close(); await org.close(); fs.rmSync(root, { recursive: true, force: true }); });

  await team.saveEmployee({ botId: 'worker', name: 'Worker', mode: 'human', expectedRevision: 0 });
  const task = await team.taskCreate({ spaceId: space.id, title: 'Review PR', description: 'Check diff', assigneeBotId: 'worker' });
  assert.equal(task.status, 'claimed');

  // Pre-flight rejection in human mode must NOT mutate claimed -> failed.
  await assert.rejects(team.taskRun({ taskId: task.id }), { code: 'TEAM_HUMAN_MODE' });
  const afterReject = (await team.state()).tasks.find(item => item.id === task.id);
  assert.equal(afterReject.status, 'claimed');
  assert.equal(afterReject.errorCode, '');

  // Switching employee to AI must automatically pick up and finish the still-claimed task.
  const rev = (await team.state()).revision;
  await team.saveEmployee({ botId: 'worker', name: 'Worker', mode: 'ai', expectedRevision: rev });
  let finalTask = null;
  for (let i = 0; i < 40; i++) {
    finalTask = (await team.state()).tasks.find(item => item.id === task.id);
    if (finalTask.status === 'review') break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(finalTask.status, 'review');
  assert.equal(finalTask.result, 'AI_COMPLETED_OUTPUT');
});

// ---------------------------------------------------------------------------
// H-8: src/codex-history-service.js — executionSource guards realpath/stat & isDirectory
// ---------------------------------------------------------------------------
test('H-8: CodexHistoryService.executionSource rejects missing/non-directory cwd or missing home with structured CODEX_HISTORY_UNSAFE_SOURCE and no host path leak', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-audit-h8-')));
  const codexHome = path.join(root, '.codex');
  fs.mkdirSync(codexHome, { mode: 0o700 });
  const sourceId = 'codex-source-' + crypto.createHash('sha256').update(codexHome).digest('hex').slice(0, 32);
  const threadId = sourceId + ':thread:native-1';

  const service = new CodexHistoryService({
    homes: [{ path: codexHome, label: 'Test Codex' }],
    authorize: () => {}
  });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });

  // 1. Deleted / missing cwd directory.
  const missingCwd = path.join(root, 'secret-deleted-worktree');
  service.read = async () => ({
    readOnly: true,
    thread: { id: threadId, nativeId: 'native-1', sourceId, cwd: missingCwd }
  });
  await assert.rejects(
    service.executionSource({ spaceId: 'personal', scopeRevision: 1, sourceId, threadId }),
    err => err.code === 'CODEX_HISTORY_UNSAFE_SOURCE' && !err.message.includes(missingCwd) && !err.message.includes('ENOENT')
  );

  // 2. Non-directory (regular file) at cwd path.
  const fileAtCwd = path.join(root, 'not-a-directory.txt');
  fs.writeFileSync(fileAtCwd, 'hello');
  service.read = async () => ({
    readOnly: true,
    thread: { id: threadId, nativeId: 'native-1', sourceId, cwd: fileAtCwd }
  });
  await assert.rejects(
    service.executionSource({ spaceId: 'personal', scopeRevision: 1, sourceId, threadId }),
    err => err.code === 'CODEX_HISTORY_UNSAFE_SOURCE' && !err.message.includes(fileAtCwd)
  );

  // 3. Valid directory still succeeds and preserves homeIdentity.
  const validCwd = path.join(root, 'valid-worktree');
  fs.mkdirSync(validCwd);
  service.read = async () => ({
    readOnly: true,
    thread: { id: threadId, nativeId: 'native-1', sourceId, cwd: validCwd, model: 'gpt-5' }
  });
  const ok = await service.executionSource({ spaceId: 'personal', scopeRevision: 1, sourceId, threadId });
  assert.equal(ok.cwd, validCwd);
  assert.equal(ok.home, codexHome);
  assert.match(ok.homeIdentity, /^\d+:\d+$/);
  assert.equal(ok.model, 'gpt-5');
});
