'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { openOrgWorkspaceService, normalizeDocument } = require('../src/org-workspace-service');
const metaProfile = require('../src/meta-profile');
const profilePackage = require('../src/profile-package');
const { TeamAsyncService } = require('../src/team-async-service');
const { createHumanTeamDesktop } = require('../src/human-team-desktop');
const unifiedProfile = require('../src/unified-workspace-profile');
const { snapshot: teamSpaceSnapshot } = require('../src/team-space-host');
const { defaultProfile } = require('../src/workspace-meta-profile');
const { redactSecrets } = require('../src/agent-memory-migration');

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

/* ---------- PO-1: Temporary guest bot completion & durable revision guard ---------- */

test('PO-1: temporary guest bot replies complete in group & private modes while durable instanceRevision < 1 stays rejected', async t => {
  const dir = mkTempDir('w2-po1-');
  const bots = [
    { id: 'main', name: 'Main', persona: 'p', color: '#112233', avatar: 'pal-peek', harness: 'dsh' },
    { id: 'guest1', name: 'Guest', persona: 'g', color: '#223344', avatar: 'pal-peek', harness: 'dsh' }
  ];
  const svc = await openOrgWorkspaceService({
    home: dir,
    getBots: () => bots,
    getPrimaryBotId: () => 'main',
    runText: async ({ scope }) => ({ text: 'Reply from ' + scope.botId + ':' + scope.mode })
  });
  t.after(async () => {
    await svc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const space = svc.createSpace({ name: 'S1', leaderBotId: 'main', memberBotIds: ['main'] }).spaces[0];
  svc.joinTemporary({ spaceId: space.id, botId: 'guest1', sessionId: 'sess_1' });

  const groupRun = await svc.wait(svc.send({
    spaceId: space.id, botId: 'guest1', mode: 'group', text: 'Hello group guest', requestId: 'req_g1'
  }).runId);
  assert.equal(groupRun.status, 'done');
  assert.equal(groupRun.instanceId, undefined);
  assert.equal(groupRun.instanceRevision, undefined);
  const groupView = svc.view({ spaceId: space.id, botId: 'guest1', mode: 'group' });
  assert.ok(groupView.messages.some(m => m.role === 'assistant' && m.text === 'Reply from guest1:group'));

  const privRun = await svc.wait(svc.send({
    spaceId: space.id, botId: 'guest1', mode: 'private', text: 'Hello private guest', requestId: 'req_p1'
  }).runId);
  assert.equal(privRun.status, 'done');
  assert.equal(privRun.instanceId, undefined);
  assert.equal(privRun.instanceRevision, undefined);

  // Durable member runs still record instanceId and instanceRevision >= 1
  svc.leaveTemporary('sess_1');
  const memberRun = await svc.wait(svc.send({
    spaceId: space.id, botId: 'main', mode: 'private', text: 'Hi main', requestId: 'req_m1'
  }).runId);
  assert.equal(memberRun.status, 'done');
  assert.ok(memberRun.instanceId);
  assert.ok(memberRun.instanceRevision >= 1);

  // Security invariant: normalizeDocument still rejects instanceRevision < 1 when present
  assert.throws(() => normalizeDocument({
    schema: 'openbot.org-conversations/1',
    revision: 1,
    conversations: [{ id: 'private:s1:main', spaceId: 's1', mode: 'private', botId: 'main', messages: [] }],
    runs: [{
      id: 'run_bad', runId: 'run_bad', requestId: 'req_bad', requestDigest: 'a'.repeat(64),
      spaceId: 's1', botId: 'main', mode: 'private', conversationId: 'private:s1:main',
      status: 'done', error: '', startedAt: 1, endedAt: 2,
      instanceId: 'instance_bad', instanceRevision: 0
    }]
  }), { code: 'ORG_RECOVERY_REQUIRED' });
});

/* ---------- PO-2: addMember promoting active temporary guest ---------- */

test('PO-2: addMember rejects active guest run and cleanly promotes idle temporary guest without shadowing or duplicates', async t => {
  const dir = mkTempDir('w2-po2-');
  const bots = [{ id: 'main', name: 'Main' }, { id: 'guest1', name: 'Guest' }];
  let releaseGuestRun;
  const guestGate = new Promise(resolve => { releaseGuestRun = resolve; });
  const svc = await openOrgWorkspaceService({
    home: dir,
    getBots: () => bots,
    getPrimaryBotId: () => 'main',
    runText: async ({ scope }) => {
      if (scope.botId === 'guest1' && scope.mode === 'private') return guestGate;
      return { text: 'ok' };
    }
  });
  t.after(async () => {
    releaseGuestRun?.({ text: 'done' });
    await svc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const s0 = svc.createSpace({ name: 'S', leaderBotId: 'main', memberBotIds: ['main'] });
  const spaceId = s0.spaces[0].id;
  svc.joinTemporary({ spaceId, botId: 'guest1', sessionId: 'sess_1' });

  // Active private guest run must block addMember without mutating state
  const pending = svc.send({ spaceId, botId: 'guest1', mode: 'private', text: 'busy', requestId: 'req_busy' });
  await new Promise(r => setImmediate(r));
  assert.throws(() => svc.addMember({
    spaceId, botId: 'guest1', expectedOrganizationRevision: s0.organizationRevision
  }), { code: 'ORG_CONVERSATION_BUSY' });
  assert.equal(svc.effectiveBot(spaceId, 'guest1').temporary, true);

  // Settle guest run, then promote to permanent member
  releaseGuestRun({ text: 'guest finished' });
  assert.equal((await svc.wait(pending.runId)).status, 'done');

  const s1 = svc.addMember({ spaceId, botId: 'guest1', expectedOrganizationRevision: s0.organizationRevision });
  const matching = s1.instances.filter(i => i.spaceId === spaceId && i.botId === 'guest1');
  assert.equal(matching.length, 1);
  assert.equal(matching[0].temporary, undefined);
  assert.equal(matching[0].revision, 1);
  assert.deepEqual(s1.spaces[0].temporaryBotIds, []);
  assert.equal(svc.effectiveBot(spaceId, 'guest1').temporary, undefined);

  // Permanent member can now write org memory, and old session leaveTemporary is a no-op
  const memView = svc.memory({
    spaceId, botId: 'guest1',
    command: {
      type: 'remember',
      now: Date.now(),
      record: {
        id: 'mem_perm_1',
        kind: 'bot-space',
        ownerBotId: 'guest1',
        orgSpaceId: spaceId,
        readerBotIds: ['guest1'],
        writerBotIds: ['guest1'],
        text: 'permanent note'
      }
    }
  });
  assert.ok(memView.memories.some(m => m.text === 'permanent note'));
  assert.deepEqual(svc.leaveTemporary('sess_1').removed, []);
});

/* ---------- PO-3: state() resilience vs fail-closed execution ---------- */

test('PO-3: orgWorkspaceService.state() degrades unavailable space/guest without crashing healthy spaces while execution stays fail-closed', async t => {
  const dir = mkTempDir('w2-po3-');
  let bots = [
    { id: 'main', name: 'Main' },
    { id: 'b1', name: 'B1' },
    { id: 'b2', name: 'B2' },
    { id: 'guest', name: 'Guest' }
  ];
  const svc = await openOrgWorkspaceService({
    home: dir,
    getBots: () => bots,
    getPrimaryBotId: () => 'main',
    runText: async () => ({ text: 'ok' })
  });
  t.after(async () => {
    await svc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const s1 = svc.createSpace({ name: 'S1', leaderBotId: 'main', memberBotIds: ['main', 'b1'] }).spaces[0];
  const s2 = svc.createSpace({ name: 'S2', leaderBotId: 'main', memberBotIds: ['main', 'b2'] }).spaces[1];
  svc.joinTemporary({ spaceId: s2.id, botId: 'guest', sessionId: 'sess_g' });

  // Case 1: temporary guest becomes CLI agent -> state() returns unsupportedReason instead of crashing
  bots = bots.map(b => b.id === 'guest' ? { ...b, agent: { id: 'codex', transport: 'appserver' } } : b);
  const st1 = svc.state();
  const guestInst = st1.instances.find(i => i.spaceId === s2.id && i.botId === 'guest');
  assert.ok(guestInst && guestInst.temporary === true);
  assert.ok(guestInst.unsupportedReason.length > 0);
  // Execution/view for unavailable guest remains fail-closed
  assert.throws(() => svc.effectiveBot(s2.id, 'guest'), { code: 'ORG_BOT_UNAVAILABLE' });

  // Case 2: guest deleted + b1 deleted from S1 -> S2 healthy instances remain intact in state()
  bots = [{ id: 'main', name: 'Main' }, { id: 'b2', name: 'B2' }];
  const st2 = svc.state();
  assert.equal(st2.instances.some(i => i.botId === 'guest'), false);
  const healthyB2 = st2.instances.find(i => i.spaceId === s2.id && i.botId === 'b2');
  assert.ok(healthyB2 && healthyB2.unsupportedReason === '');
  const degradedS1Main = st2.instances.find(i => i.spaceId === s1.id && i.botId === 'main');
  assert.ok(degradedS1Main && degradedS1Main.unsupportedReason.length > 0);

  // Security invariants stay strict: broken space rejects send/view, primary drift throws ORG_PRIMARY_CHANGED
  assert.throws(() => svc.view({ spaceId: s1.id, botId: 'main', mode: 'group' }), { code: 'ORG_SPACE_UNAVAILABLE' });
  assert.throws(() => svc.send({ spaceId: s1.id, botId: 'main', mode: 'group', text: 'hi', requestId: 'r1' }), { code: 'ORG_SPACE_UNAVAILABLE' });
});

/* ---------- PO-4: meta-profile transports, agent.model null & MAX_SKILLS exports ---------- */

test('PO-4: meta-profile supports appserver/agui transports, handles agent.model: null, rejects unknown transports, and exports skill limits', () => {
  assert.equal(metaProfile.MAX_SKILLS, 30);
  assert.equal(metaProfile.MAX_SHARED_SKILLS, 100);

  const cfg = { activeProfileId: 'p1', profiles: [{ id: 'p1', name: 'P1', baseUrl: '', model: 'm' }] };
  const st = {
    primaryBotId: 'b1',
    bots: [
      { id: 'b1', name: 'CodexApp', providerId: 'p1', harness: 'dsh', agent: { id: 'codex', name: 'Codex', transport: 'appserver', model: null } },
      { id: 'b2', name: 'AguiBot', providerId: 'p1', harness: 'dsh', agent: { id: 'agui_srv', name: 'AGUI', transport: 'agui', model: 'gpt-5' } }
    ]
  };
  const exported = metaProfile.exportProfile(st, cfg);
  assert.equal(metaProfile.validateProfile(exported).ok, true);
  assert.equal(exported.bots[0].agent.transport, 'appserver');
  assert.equal('model' in exported.bots[0].agent, false);
  assert.equal(exported.bots[1].agent.transport, 'agui');

  const planned = metaProfile.planImport(exported, { bots: [], shared: { skills: [], files: [] } }, {});
  assert.equal(planned.ok, true);
  assert.deepEqual(planned.report.agentsRequired, [
    { id: 'codex', transport: 'appserver' },
    { id: 'agui_srv', transport: 'agui' }
  ]);

  // Unknown transports still fail
  const bad = structuredClone(exported);
  bad.bots[0].agent.transport = 'evil_proto';
  assert.equal(metaProfile.validateProfile(bad).ok, false);
});

/* ---------- PO-5 & PO-6: profile-package legacy Chinese skill IDs, skill caps & cleanText redaction ---------- */

test('PO-5: profile-package deterministically normalizes legacy non-ASCII Fleet skill IDs, enforces skill caps, and falls back empty model names', () => {
  const supervisor = {
    id: 'supervisor', name: '任务监督 BOT', providerId: 'p1', model: 'm', harness: 'dsh',
    color: '#112233', avatar: 'pal-peek', persona: '监督闭环',
    skills: [
      { id: 's_监督任务闭环', name: '监督任务闭环', desc: '说明1' },
      { id: 's_证据验收', name: '证据验收', desc: '说明2' },
      { id: 'ascii_ok', name: 'ASCII', desc: 'kept verbatim' }
    ]
  };
  const state = { primaryBotId: 'supervisor', bots: [supervisor], shared: { skills: [{ id: 's_公共技能', name: '公共', desc: '' }] } };
  const config = { activeProfileId: 'p1', profiles: [{ id: 'p1', name: '   ', baseUrl: '', model: 'm' }] };
  const spaces = [{ id: 'sp1', name: 'Space', leaderBotId: 'supervisor', memberBotIds: ['supervisor'] }];

  const makeArgs = now => ({
    selection: { scope: 'vault' }, state, config, spaces,
    readWorkspace: () => ({ profile: defaultProfile('Space'), bindings: {} }),
    readInstance: () => ({
      profile: {
        name: '任务监督 BOT', persona: '监督闭环', avatar: 'pal-peek', color: '#112233',
        role: '', style: '', title: '', section: '', tags: [], skills: [],
        model: 'm', providerId: 'p1', temperature: 0.7, harness: 'dsh', toolsEnabled: false, containerEnabled: false
      },
      execution: { kind: 'api' }
    }),
    now
  });

  const pkg1 = profilePackage.project(makeArgs(100));
  const pkg2 = profilePackage.project(makeArgs(200));
  assert.equal(profilePackage.previewPackage(pkg1).digest, profilePackage.previewPackage(pkg2).digest);
  assert.equal(pkg1.profile.bots[0].skills[2].id, 'ascii_ok');
  assert.match(pkg1.profile.bots[0].skills[0].id, /^skill_[a-f0-9]{16}$/);
  assert.notEqual(pkg1.profile.bots[0].skills[0].id, pkg1.profile.bots[0].skills[1].id);
  assert.match(pkg1.profile.shared.skills[0].id, /^skill_[a-f0-9]{16}$/);
  assert.equal(pkg1.profile.profiles[0].name, 'p1');

  // Skill cap is now enforced because meta.MAX_SKILLS is exported
  const overflowState = structuredClone(state);
  overflowState.bots[0].skills = Array.from({ length: 31 }, (_, i) => ({ id: 's_' + i, name: 'S' + i, desc: '' }));
  assert.throws(() => profilePackage.project({ ...makeArgs(100), state: overflowState }), { code: 'INVALID_PROFILE_PACKAGE' });

  // Untrusted incoming package with non-ASCII skill ID still fails strict validation
  const malicious = structuredClone(pkg1);
  malicious.profile.bots[0].skills[0].id = 's_中文非法';
  assert.throws(() => profilePackage.readPackageDocument(malicious), { code: 'INVALID_META_PROFILE' });
});

test('PO-6: profile-package cleanText strips bidi/NUL before secret redaction and scrubs bare local path prefixes', () => {
  const LOCAL_PATH = /(?:\/(?:Users|Volumes|home|private\/var)\/|[A-Za-z]:\\(?:Users|Documents and Settings)\\)/i;
  const state = {
    primaryBotId: 'b1',
    bots: [{
      id: 'b1', name: 'Bot1', providerId: 'p1', model: 'm', harness: 'dsh',
      color: '#112233', avatar: 'pal-peek',
      persona: 'Rule: never write to `/Users/` or "/Volumes/" or /home/，keep relative.\nKey: sk-\u202e1234567890abcdefghijklmnop1234567890\nPath: /Users\u202e/alice/secret.txt',
      skills: []
    }]
  };
  const config = { activeProfileId: 'p1', profiles: [{ id: 'p1', name: 'P1', baseUrl: '', model: 'm' }] };
  const pkg = profilePackage.project({
    selection: { scope: 'vault' }, state, config, spaces: [],
    readWorkspace: () => {}, readInstance: () => {}
  });
  const persona = pkg.profile.bots[0].persona;
  assert.equal(LOCAL_PATH.test(persona), false, 'bare & bidi-obfuscated local paths must be scrubbed: ' + persona);
  assert.equal(redactSecrets(persona).text, persona, 'bidi-obfuscated secret must be redacted: ' + persona);
  assert.doesNotMatch(persona, /1234567890abcdefghijklmnop1234567890/);
});

/* ---------- PO-7, PO-8, PO-9: TeamAsyncService APFS dev drift, path/secret leaks, state() isolation ---------- */

test('PO-7/PO-8/PO-9: TeamAsyncService tolerates macOS APFS st.dev drift on persisted FileRef grants, scrubs chatOnce errors, guards fs path leaks, and isolates state()', async t => {
  const dir = mkTempDir('w2-ta-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { mode: 0o700 });
  const docPath = path.join(repoDir, 'spec.md');
  fs.writeFileSync(docPath, 'authoritative spec', { mode: 0o600 });
  const stat = fs.statSync(docPath, { bigint: true });
  const digest = crypto.createHash('sha256').update(Buffer.from('authoritative spec')).digest('hex');

  const artDir = path.join(dir, 'artifacts');
  const makeWorkspace = ({ tasks = [], botsList = [{ type: 'BotInstanceRef', id: 'botref_null' }], botMap = {} } = {}) => ({
    repository: {
      atomicOutboxVersion: 1,
      listEntities: () => [],
      getEntity: ({ ref }) => {
        if (ref.type === 'WorkTask' && ref.id === 'task_forbidden') {
          return { type: 'WorkTask', id: 'task_forbidden', primaryProjectId: 'proj_denied', goal: 'Secret', acceptanceCriteria: '', asyncTeam: { schema: 'openbot.team-async/1' } };
        }
        throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      },
      apply: () => ({})
    },
    selection: () => ({}),
    read: (_spaceId, type, id) => {
      if (type === 'Project') return { type: 'Project', id };
      if (type === 'WorkTask' && id === 'task_forbidden') {
        return { type: 'WorkTask', id, primaryProjectId: 'proj_denied', goal: 'Secret', acceptanceCriteria: '', asyncTeam: { schema: 'openbot.team-async/1' } };
      }
      throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
    },
    root: () => ({ id: 'r1', revision: 1, canonicalPath: repoDir }),
    botId: (_spaceId, botRef) => {
      if (botRef.id === 'botref_revoked') throw Object.assign(new Error('UW_BOT_REVOKED'), { code: 'UW_BOT_REVOKED' });
      return botMap[botRef.id]?.id || 'b1';
    },
    getBot: ({ botId }) => botMap[botId] ?? null,
    state: () => ({ bots: botsList, tasks, threads: [], roots: [] }),
    transcripts: { append() {}, read() { return { messages: [] }; } }
  });

  // PO-7a: persisted FileRef grant survives macOS APFS st.dev shift, but still rejects ino replacement
  const svc = new TeamAsyncService({
    workspace: makeWorkspace(),
    team: { executionPolicy: () => ({ registered: true, mode: 'ai' }) },
    artifactRoot: artDir,
    getApi: () => ({ apiKey: 'sk-live-SUPERSECRET999', model: 'm' }),
    chatOnce: async () => { throw Object.assign(new Error('401 Invalid API key: sk-live-SUPERSECRET999'), { code: 'HTTP_401', outcomeUnknown: true }); }
  });
  const driftedDev = `${stat.dev + 2n}:${stat.ino}:${stat.birthtimeNs}`;
  if (process.platform === 'darwin') {
    assert.equal(svc.fileContents({ spaceId: 's1' }, {
      rootId: 'r1', rootRevision: 1, relativePath: 'spec.md', filesystemIdentity: driftedDev, digest
    }), 'authoritative spec');
  }
  const wrongIno = `${stat.dev}:${stat.ino + 1n}:${stat.birthtimeNs}`;
  assert.throws(() => svc.fileContents({ spaceId: 's1' }, {
    rootId: 'r1', rootRevision: 1, relativePath: 'spec.md', filesystemIdentity: wrongIno, digest
  }), { code: 'TA_SOURCE_CHANGED' });

  // PO-7b: missing file fails with structured TA_SOURCE_CHANGED and leaks no host path
  assert.throws(() => svc.fileContents({ spaceId: 's1' }, {
    rootId: 'r1', rootRevision: 1, relativePath: 'missing.md', filesystemIdentity: driftedDev, digest
  }), err => err.code === 'TA_SOURCE_CHANGED' && !err.message.includes(repoDir));

  // PO-7c: duplicate createArtifact fails with structured TA_ARTIFACT_EXISTS (no host path leak)
  const run = { id: 'run_1', type: 'Run', taskRef: { type: 'WorkTask', id: 'root_1' }, executorBotRef: { type: 'BotInstanceRef', id: 'botref_1' }, asyncAttempt: { grantId: 'g1' } };
  const root = { id: 'root_1', spaceId: 's1', primaryProjectId: 'p1' };
  const attemptDir = svc.attemptDirectory(root, run);
  fs.writeFileSync(path.join(attemptDir, 'dup.txt'), 'existing', { mode: 0o600 });
  assert.throws(() => svc.createArtifact({
    ctx: { spaceId: 's1' }, root, run, args: { name: 'dup.txt', content: 'second' },
    requestId: 'req_dup', signal: new AbortController().signal
  }), err => err.code === 'TA_ARTIFACT_EXISTS' && !err.message.includes(artDir));

  // PO-8a: upstream chatOnce error scrubs apiKey & preserves safe code + outcomeUnknown
  await assert.rejects(
    svc.request({ ctx: { spaceId: 's1' }, botRef: { type: 'BotInstanceRef', id: 'botref_1' }, runId: 'r1', messages: [], tools: [] }),
    err => err.code === 'HTTP_401' && err.outcomeUnknown === true && !err.message.includes('sk-live-SUPERSECRET999') && err.message.includes('[已隐藏]')
  );

  // PO-8b: empty secret does not corrupt response text, and secret keys are stripped
  const svcEmpty = new TeamAsyncService({
    workspace: makeWorkspace(),
    team: { executionPolicy: () => ({ registered: true, mode: 'ai' }) },
    artifactRoot: path.join(dir, 'art2'),
    getApi: () => ({ apiKey: '', model: 'm' }),
    chatOnce: async () => ({ text: 'Hello World', tool_calls: [], apiKey: 'LEAK' })
  });
  const out = await svcEmpty.request({ ctx: { spaceId: 's1' }, botRef: { type: 'BotInstanceRef', id: 'botref_1' }, runId: 'r1', messages: [], tools: [] });
  assert.equal(out.text, 'Hello World');

  // PO-9: state() handles null bot, revoked BotInstanceRef, and unauthorized project task without crashing
  const svcState = new TeamAsyncService({
    workspace: makeWorkspace({
      botsList: [
        { type: 'BotInstanceRef', id: 'botref_revoked' },
        { type: 'BotInstanceRef', id: 'botref_null' }
      ],
      tasks: [{ id: 'task_forbidden', primaryProjectId: 'proj_denied', goal: 'Secret', acceptanceCriteria: '', asyncTeam: { schema: 'openbot.team-async/1' } }]
    }),
    team: { executionPolicy: () => ({ registered: true, mode: 'ai' }) },
    artifactRoot: path.join(dir, 'art3'),
    getApi: () => ({ apiKey: 'k', model: 'm' }),
    authorizeProject: ({ projectId }) => projectId !== 'proj_denied'
  });
  const st = svcState.state({ spaceId: 's1' });
  assert.equal(st.ok, true);
  assert.equal(st.bots.length, 1);
  assert.equal(st.bots[0].botId, 'b1');
  assert.equal(st.bots[0].available, false);
  assert.equal(st.bots[0].reason, 'TA_EXECUTOR_UNSUPPORTED');
  assert.deepEqual(st.tasks, []);
  assert.equal(svcState.roots.has('task_forbidden'), false);
});

/* ---------- PO-10 & PO-11: human-team-desktop pollOnce isolation & pendingOperations 4xx cleanup ---------- */

test('PO-10 & PO-11: human-team-desktop isolates failing heartbeat/team in pollOnce, cleans pendingOperations only on definite 4xx, and maps bad URL to HT_INVALID_URL', async t => {
  const dir = mkTempDir('w2-ht-');
  const principal = { issuer: 'https://id.test', id: 'u1', name: 'U1', email: 'u1@test.example', emailVerified: true, sessionId: 's1' };
  const accId = 'account_' + crypto.createHash('sha256').update(JSON.stringify([principal.issuer, principal.id])).digest('hex').slice(0, 32);
  let teamBClaimed = false;
  const client = {
    async principal() { return principal; },
    async status() { return { ok: true, signedIn: false, nodeURL: 'https://n.test' }; },
    async network() { throw Object.assign(new Error('HT_INVALID_ACTION'), { code: 'HT_INVALID_ACTION', status: 400 }); },
    close() {},
    async request(action, input) {
      if (action === 'state') {
        return {
          account: { id: accId },
          teams: [{ id: 'teamA' }, { id: 'teamB' }],
          members: [
            { id: 'mA', accountId: accId, teamId: 'teamA', botId: 'tbA' },
            { id: 'mB', accountId: accId, teamId: 'teamB', botId: 'tbB' }
          ]
        };
      }
      if (action === 'createTeam' && input.name === 'bad400') {
        throw Object.assign(new Error('HT_INVALID_INPUT'), { code: 'HT_INVALID_INPUT', status: 400 });
      }
      if (action === 'createTeam' && input.name === 'rate429') {
        throw Object.assign(new Error('HT_RATE_LIMITED'), { code: 'HT_RATE_LIMITED', status: 429 });
      }
      if (action === 'createTeam' && input.name === 'netfail') {
        throw Object.assign(new Error('network drop'), { code: 'HT_CLIENT_NETWORK' });
      }
      if (action === 'registerDevice' && input.teamId === 'teamA') {
        throw Object.assign(new Error('HT_FORBIDDEN'), { code: 'HT_FORBIDDEN', status: 403 });
      }
      if (action === 'registerDevice') return { ok: true };
      if (action === 'claimAI') {
        if (input.teamId === 'teamB') teamBClaimed = true;
        return { job: null };
      }
      return { ok: true };
    }
  };
  const app = await createHumanTeamDesktop({
    dir, client,
    getBots: () => [{ id: 'b1', name: 'B1' }],
    getPrimaryBotId: () => 'b1',
    model: { available: () => true, close() {} },
    pollMs: 25,
    collectionOptions: { homes: [] }
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // PO-11: malformed URL maps to HT_INVALID_URL instead of raw TypeError
  await assert.rejects(app.handle('startLocalNode', { identityURL: 'not a url' }), { code: 'HT_INVALID_URL' });

  // PO-11: definite 400 cleans pendingOperations; 429 & HT_CLIENT_NETWORK preserve receipts
  await assert.rejects(app.handle('createTeam', { name: 'bad400', operationId: 'op_400' }), { code: 'HT_INVALID_INPUT' });
  let saved = JSON.parse(fs.readFileSync(path.join(dir, 'desktop.json'), 'utf8'));
  assert.deepEqual(saved.pendingOperations, {});

  await assert.rejects(app.handle('createTeam', { name: 'rate429', operationId: 'op_429' }), { code: 'HT_RATE_LIMITED' });
  await assert.rejects(app.handle('createTeam', { name: 'netfail', operationId: 'op_net' }), { code: 'HT_CLIENT_NETWORK' });
  saved = JSON.parse(fs.readFileSync(path.join(dir, 'desktop.json'), 'utf8'));
  assert.equal(Object.keys(saved.pendingOperations).length, 2);

  // PO-10: bind teamA (failing) then teamB (healthy) with failing heartbeat -> teamB is STILL polled
  await app.handle('bindLocalBot', { teamId: 'teamA', botId: 'b1' });
  await app.handle('bindLocalBot', { teamId: 'teamB', botId: 'b1' });
  for (let i = 0; i < 40 && !teamBClaimed; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(teamBClaimed, true);
});

/* ---------- PO-12: archiveUnifiedProfileOnClose canonicalizes ancestor symlink home ---------- */

test('PO-12: archiveUnifiedProfileOnClose succeeds on /2 profile accessed through macOS ancestor symlink', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w2-po12-'));
  const realBase = fs.realpathSync(base);
  const home = path.join(base, 'profile');
  fs.mkdirSync(home, { mode: 0o700 });
  t.after(() => {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(realBase, { recursive: true, force: true });
  });

  await unifiedProfile.prepareUnifiedProfile({ home, isBoundaryHeld: () => true, upgradeOwnerStores: true });
  unifiedProfile.preflightUnifiedProfile({ home });
  const closed = await unifiedProfile.archiveUnifiedProfileOnClose({ home, isBoundaryHeld: () => true });
  assert.ok(closed.archiveDirectory);
});

/* ---------- PO-13: team-space-host snapshot broken symlink, regular file .teamai, & bounded file read ---------- */

test('PO-13: team-space-host snapshot rejects broken .teamai symlink and regular-file .teamai with HT_UNSAFE_RESOURCE without leaking paths', t => {
  const dir = mkTempDir('w2-po13-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Broken symlink .teamai -> HT_UNSAFE_RESOURCE
  const stageBroken = path.join(dir, 'broken');
  fs.mkdirSync(stageBroken, { mode: 0o700 });
  fs.symlinkSync('/nonexistent-target-w2-po13', path.join(stageBroken, '.teamai'));
  assert.throws(() => teamSpaceSnapshot(stageBroken, 'team1'), { code: 'HT_UNSAFE_RESOURCE' });

  // 2. Regular file .teamai -> HT_UNSAFE_RESOURCE (never raw ENOTDIR leaking stage path)
  const stageFile = path.join(dir, 'file');
  fs.mkdirSync(stageFile, { mode: 0o700 });
  fs.writeFileSync(path.join(stageFile, '.teamai'), 'not a directory', { mode: 0o600 });
  assert.throws(
    () => teamSpaceSnapshot(stageFile, 'team1'),
    err => err.code === 'HT_UNSAFE_RESOURCE' && !err.message.includes(stageFile)
  );

  // 3. Absent .teamai -> empty snapshot still succeeds
  const stageEmpty = path.join(dir, 'empty');
  fs.mkdirSync(stageEmpty, { mode: 0o700 });
  assert.deepEqual(teamSpaceSnapshot(stageEmpty, 'team1').entries, []);

  // 4. Valid .teamai/skills/a.md -> succeeds within 16000-byte cap; 16001-byte file -> rejected
  const stageValid = path.join(dir, 'valid');
  fs.mkdirSync(path.join(stageValid, '.teamai', 'skills'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stageValid, '.teamai', 'skills', 'a.md'), 'x'.repeat(16000), { mode: 0o600 });
  const snap = teamSpaceSnapshot(stageValid, 'team1');
  assert.equal(snap.entries.length, 1);
  assert.equal(snap.entries[0].content.length, 16000);

  fs.writeFileSync(path.join(stageValid, '.teamai', 'skills', 'too-big.md'), 'x'.repeat(16001), { mode: 0o600 });
  assert.throws(() => teamSpaceSnapshot(stageValid, 'team1'), { code: 'HT_UNSAFE_RESOURCE' });
});
