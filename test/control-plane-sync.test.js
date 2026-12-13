'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sync = require('../src/control-plane-sync');
const cpFs = require('../src/control-plane-fs');

function makeTempDir(t, prefix = 'cp-sync-') {
  const base = process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

test('control-plane-sync.js has strictly zero node:fs dependency and exports canonical constants', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'control-plane-sync.js'), 'utf8');
  assert.doesNotMatch(src, /require\(['"](?:node:)?fs(?:\/promises)?['"]\)/);
  assert.deepEqual(sync.SYNC_POLICIES, ['live-ref', 'pinned', 'forked-override']);
  assert.deepEqual(sync.SYNC_STATES, [
    'IN_SYNC',
    'LIVE_UPDATED',
    'UPSTREAM_AHEAD',
    'LOCAL_AHEAD',
    'CONFLICT',
    'CONVERGED',
    'UPSTREAM_NOTE',
    'BLOCKED_UNSAFE_UPSTREAM',
    'SOURCE_UNAVAILABLE',
    'MISSING_SOURCE',
  ]);
});

test('canonicalizeSkillContent, splitFrontmatterAndBody, and computeSkillContentHashes normalize BOM/CRLF/trailing spaces', () => {
  assert.equal(sync.canonicalizeSkillContent(''), '');
  assert.equal(sync.canonicalizeSkillContent('\uFEFF'), '');

  const rawA = '\uFEFF---\r\nname: demo  \t\r\n---\r\nHello world   \r\n\r\n';
  const rawB = '---\nname: demo\n---\nHello world\n';
  const hA = sync.computeSkillContentHashes(rawA);
  const hB = sync.computeSkillContentHashes(rawB);
  assert.equal(hA.canonicalHash, hB.canonicalHash);
  assert.equal(hA.frontmatterHash, hB.frontmatterHash);
  assert.equal(hA.bodyHash, hB.bodyHash);
  assert.equal(hA.hashAlgorithm, 'sha256');
  assert.equal(hA.normalizedBy, 'crlf-bom-trim-v1');

  const split = sync.splitFrontmatterAndBody(rawA);
  assert.equal(split.frontmatter, 'name: demo');
  assert.equal(split.body, 'Hello world\n');
});

test('detectSecretMaterial flags PEM/tokens/frontmatter secrets while allowing safe placeholders', () => {
  const safeSkill = '---\nname: safe-skill\napi_key: ""\ntoken: null\nsecret: "***"\npassword: <ENTER>\nauth_token: [REDACTED]\nkey: ${ENV_KEY}\nrequires_token: true\n---\nUse `Bearer [redacted]` in docs.\n';
  assert.deepEqual(sync.detectSecretMaterial(safeSkill), { safe: true, reasons: [] });

  assert.equal(sync.detectSecretMaterial('-----BEGIN RSA ' + 'PRIVATE KEY-----\nabc\n').safe, false);
  assert.equal(sync.detectSecretMaterial('Authorization: Bearer secret_token_123').safe, false);
  assert.equal(sync.detectSecretMaterial('key sk-proj-1234567890abcdef').safe, false);
  assert.equal(sync.detectSecretMaterial('ghp_1234567890abcdef1234').safe, false);
  assert.equal(sync.detectSecretMaterial('AIzaSyA1234567890abcdef123').safe, false);
  assert.equal(sync.detectSecretMaterial('AKIA1234567890ABCDEF').safe, false);
  assert.equal(sync.detectSecretMaterial('xoxb-1234567890-abcdef').safe, false);
  assert.equal(sync.detectSecretMaterial('---\napi_key: real_plaintext_secret_99\n---\nhi\n').safe, false);
});

test('classifyAssetTopology distinguishes single-source, shared-live (via physicalIdHash or inodeKey), replicated-synced, and drifted', () => {
  const h1 = 'a'.repeat(64);
  const h2 = 'b'.repeat(64);

  assert.equal(
    sync.classifyAssetTopology([{ runtime: 'codex', physicalIdHash: 'p1', inodeKey: '1:1', canonicalHash: h1 }]).syncTopology,
    'single-source'
  );

  // Shared via symlink (same physicalIdHash and inodeKey)
  assert.equal(
    sync.classifyAssetTopology([
      { runtime: 'codex', physicalIdHash: 'p1', inodeKey: '1:10', canonicalHash: h1 },
      { runtime: 'claude', physicalIdHash: 'p1', inodeKey: '1:10', canonicalHash: h1 },
    ]).syncTopology,
    'shared-live'
  );

  // Shared via hardlink (different physicalIdHash, same inodeKey)
  const hardlinkTopo = sync.classifyAssetTopology([
    { runtime: 'codex', physicalIdHash: 'p1', inodeKey: '1:10', canonicalHash: h1 },
    { runtime: 'claude', physicalIdHash: 'p2', inodeKey: '1:10', canonicalHash: h1 },
  ]);
  assert.equal(hardlinkTopo.syncTopology, 'shared-live');
  assert.equal(hardlinkTopo.uniquePhysicalCount, 1);

  // Replicated synced
  const repTopo = sync.classifyAssetTopology([
    { runtime: 'codex', physicalIdHash: 'p1', inodeKey: '1:10', canonicalHash: h1 },
    { runtime: 'claude', physicalIdHash: 'p2', inodeKey: '1:20', canonicalHash: h1 },
  ]);
  assert.equal(repTopo.syncTopology, 'replicated-synced');
  assert.equal(repTopo.uniquePhysicalCount, 2);

  // Drifted
  const driftTopo = sync.classifyAssetTopology([
    { runtime: 'codex', physicalIdHash: 'p1', inodeKey: '1:10', canonicalHash: h1, mtimeMs: 200 },
    { runtime: 'claude', physicalIdHash: 'p2', inodeKey: '1:20', canonicalHash: h2, mtimeMs: 100 },
  ]);
  assert.equal(driftTopo.syncTopology, 'drifted');
  assert.equal(driftTopo.leadingVariant.runtime, 'codex');
  assert.deepEqual(driftTopo.driftedRuntimes, ['claude']);
});

test('computeControlPlaneMerkle ignores mtimeMs and computeControlPlaneDelta detects added/removed/modified assets', () => {
  const h1 = 'a'.repeat(64);
  const h2 = 'b'.repeat(64);
  const makeSnap = (mtime, hash, includeExtra = false) => ({
    agents: [{
      runtime: 'codex',
      skills: [{
        name: 's1', kind: 'skill', origin: 'user', sharedLink: false,
        identity: { slug: 's1', runtime: 'codex', physicalIdHash: 'p1', inodeKey: '1:1' },
        content: { canonicalHash: hash, frontmatterHash: hash, bodyHash: hash },
        stat: { mtimeMs: mtime, size: 10, dev: 1, ino: 1 },
      }],
    }],
    catalog: [
      {
        name: 's1', kind: 'skill', syncTopology: 'single-source', canonicalHash: hash, latestMtimeMs: mtime,
        variants: [{ runtime: 'codex', name: 's1', physicalIdHash: 'p1', inodeKey: '1:1', canonicalHash: hash, mtimeMs: mtime }],
      },
      ...(includeExtra ? [{
        name: 's2', kind: 'skill', syncTopology: 'single-source', canonicalHash: h1, latestMtimeMs: mtime,
        variants: [{ runtime: 'codex', name: 's2', physicalIdHash: 'p2', inodeKey: '1:2', canonicalHash: h1, mtimeMs: mtime }],
      }] : []),
    ],
  });

  const m1 = sync.computeControlPlaneMerkle(makeSnap(1000, h1));
  const m2 = sync.computeControlPlaneMerkle(makeSnap(99999, h1));
  assert.equal(m1.merkleRoot, m2.merkleRoot);

  const m3 = sync.computeControlPlaneMerkle(makeSnap(99999, h2, true));
  assert.notEqual(m1.merkleRoot, m3.merkleRoot);

  const delta = sync.computeControlPlaneDelta(m1, m3, { epoch: 1, revision: 2 });
  assert.equal(delta.changed, true);
  assert.equal(delta.summary.modified, 1);
  assert.equal(delta.summary.added, 1);
});

test('diffSkillSections caps previewLines at 24 and redacts secrets', () => {
  const base = '---\nname: test\n---\nline1\n';
  const lines = Array.from({ length: 30 }, (_, i) => `added_${i} sk-secret1234567890abcdef`).join('\n');
  const diff = sync.diffSkillSections(base, `---\nname: test2\n---\n${lines}\n`);
  assert.equal(diff.changed, true);
  assert.equal(diff.frontmatterChanged, true);
  assert.equal(diff.bodyChanged, true);
  assert.ok(diff.previewLines.length <= 24);
  assert.equal(diff.previewLines.join('\n').includes('sk-secret1234567890abcdef'), false);
});

test('reconcileBotSkillBinding enforces all 10 states and strict precedence', () => {
  const baseBody = '# Skill v1\n';
  const v2Body = '# Skill v2\n';
  const v3Body = '# Skill v3\n';
  const B = sync.computeSkillContentHashes(baseBody).canonicalHash;
  const H2 = sync.computeSkillContentHashes(v2Body).canonicalHash;
  const H3 = sync.computeSkillContentHashes(v3Body).canonicalHash;

  // 1) SOURCE_UNAVAILABLE
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', sourceRuntime: 'codex', syncPolicy: 'pinned' }, { runtimeInstalled: false, observed: { raw: baseBody } }).state,
    'SOURCE_UNAVAILABLE'
  );
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'live-ref' }, { transientMissing: true, observed: null }).state,
    'SOURCE_UNAVAILABLE'
  );

  // 2) MISSING_SOURCE
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'pinned', baseContentHash: B, pinnedContentHash: B }, { observed: null }).state,
    'MISSING_SOURCE'
  );

  // 3) BLOCKED_UNSAFE_UPSTREAM
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'live-ref' }, { observed: { raw: 'Bearer secret_12345' } }).state,
    'BLOCKED_UNSAFE_UPSTREAM'
  );
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'pinned', baseContentHash: B, pinnedContentHash: B }, { observed: { raw: 'x'.repeat(1024 * 1024 + 5) } }).state,
    'BLOCKED_UNSAFE_UPSTREAM'
  );

  // 4) forked-override
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'forked-override', baseContentHash: B }, { botOverrideHash: H3, observed: { raw: v2Body } }).state,
    'UPSTREAM_NOTE'
  );
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'forked-override', baseContentHash: B }, { botOverrideHash: H3, observed: { raw: baseBody } }).state,
    'IN_SYNC'
  );

  // 5) live-ref (legacy + structured)
  assert.equal(sync.reconcileBotSkillBinding('s', { observed: { raw: baseBody } }).legacy, true);
  assert.equal(sync.reconcileBotSkillBinding('s', { observed: { raw: baseBody } }).state, 'IN_SYNC');
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'live-ref', materializedHash: B }, { observed: { raw: v2Body } }).state,
    'LIVE_UPDATED'
  );

  // 6) pinned 3-way
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'pinned', baseContentHash: B, pinnedContentHash: B }, { observed: { raw: baseBody } }).state,
    'IN_SYNC'
  );
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'pinned', baseContentHash: B, pinnedContentHash: B }, { observed: { raw: v2Body } }).state,
    'UPSTREAM_AHEAD'
  );
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'pinned', baseContentHash: B, pinnedContentHash: H3 }, { observed: { raw: baseBody } }).state,
    'LOCAL_AHEAD'
  );
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'pinned', baseContentHash: B, pinnedContentHash: H3 }, { observed: { raw: v2Body } }).state,
    'CONFLICT'
  );
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'pinned', baseContentHash: B, pinnedContentHash: H2 }, { observed: { raw: v2Body } }).state,
    'CONVERGED'
  );
  assert.equal(
    sync.reconcileBotSkillBinding({ slug: 's', syncPolicy: 'pinned', pinnedContentHash: B }, { observed: { raw: v2Body } }).state,
    'UPSTREAM_AHEAD'
  );
});

test('buildSyncPlan and verifyPlanHash compute deterministic hash and block unsafe actions', () => {
  const actions = [{ type: 'upgrade-bot-pin', botId: 'bot-1', slug: 's1', pinnedContentHash: 'a'.repeat(64) }];
  const plan1 = sync.buildSyncPlan(actions, { createdAt: '2026-01-01T00:00:00Z' });
  const plan2 = sync.buildSyncPlan(actions, { createdAt: '2026-11-29T00:00:00Z' });
  assert.equal(plan1.planHash, plan2.planHash);
  assert.equal(plan1.blocked, false);
  assert.equal(sync.verifyPlanHash(plan1, plan1.planHash), true);
  assert.equal(sync.verifyPlanHash({ ...plan1, actions: [] }, plan1.planHash), false);

  const unsafePlan = sync.buildSyncPlan([{ type: 'promote-to-shared-pool', slug: 'bad', raw: 'sk-secret1234567890abcdef' }]);
  assert.equal(unsafePlan.blocked, true);
  assert.equal(unsafePlan.riskLevel, 'high');
});

test('isExternalVolumePath and ControlPlaneWatcher handle degraded-polling and Merkle-only revisions', async t => {
  assert.equal(cpFs.isExternalVolumePath('/Volumes/SanDisk/OpenBot/foo', { platform: 'darwin', homedir: '/Users/mac' }), true);
  assert.equal(cpFs.isExternalVolumePath('/Users/mac/project', { platform: 'darwin', homedir: '/Users/mac' }), false);
  assert.equal(cpFs.isExternalVolumePath('/mnt/usb/data', { platform: 'linux', homedir: '/home/u' }), true);

  let currentMtime = 1000;
  let currentHash = 'a'.repeat(64);
  const dir = makeTempDir(t, 'cp-watch-');
  const watcher = new cpFs.ControlPlaneWatcher({
    watchDirs: [dir],
    scanFn: async () => ({
      summary: { driftCount: 0, sharedLiveCount: 1 },
      agents: [{ runtime: 'codex', skills: [{ name: 's1', kind: 'skill', identity: { slug: 's1', physicalIdHash: 'p1', inodeKey: '1:1' }, content: { canonicalHash: currentHash }, stat: { mtimeMs: currentMtime } }] }],
      catalog: [{ name: 's1', kind: 'skill', syncTopology: 'single-source', canonicalHash: currentHash, variants: [{ runtime: 'codex', name: 's1', physicalIdHash: 'p1', inodeKey: '1:1', canonicalHash: currentHash, mtimeMs: currentMtime }] }],
    }),
  });

  const events = [];
  const unsub = watcher.subscribe(ev => events.push(ev));

  const s1 = await watcher.refreshNow();
  assert.equal(s1.revision, 1);
  assert.equal(s1.watcherMode, cpFs.isExternalVolumePath(dir) ? 'degraded-polling' : 'native-watch');

  // Volatile mtimeMs change alone MUST NOT increment revision
  currentMtime = 9999;
  const s2 = await watcher.refreshNow();
  assert.equal(s2.revision, 1);
  assert.equal(events.length, 1);

  // Content change increments revision
  currentHash = 'b'.repeat(64);
  const s3 = await watcher.refreshNow();
  assert.equal(s3.revision, 2);
  assert.equal(events.length, 2);
  const diff = watcher.getDiff(1);
  assert.equal(diff.deltas.length, 1);
  assert.equal(diff.deltas[0].revision, 2);

  unsub();
  watcher.stop();
});

test('applySyncPlan and rollbackSyncOperation enforce external-volume guard, idempotency, compensation, and rollback', async t => {
  const root = makeTempDir(t, 'cp-apply-');
  const userDataDir = path.join(root, 'userData');
  const poolDir = path.join(root, 'pool');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(poolDir, { recursive: true });

  const targetFile = path.join(poolDir, 'demo-skill', 'SKILL.md');
  writeFile(targetFile, '# Old Version\n');

  const botState = { 'bot-1': { pinnedContentHash: 'old_hash' } };
  const commitBotUpdate = async ({ type, action, botId, snapshot }) => {
    if (type === 'upgrade-bot-pin') {
      const prev = { ...botState[action.botId] };
      botState[action.botId] = { pinnedContentHash: action.pinnedContentHash };
      return { previousState: prev };
    }
    if (type === 'rollback-bot') {
      botState[botId] = snapshot.previousState;
      return { restored: true };
    }
    return null;
  };

  const actions = [
    { type: 'promote-to-shared-pool', slug: 'demo-skill', targetPath: targetFile, raw: '# New Version\n' },
    { type: 'upgrade-bot-pin', botId: 'bot-1', slug: 'demo-skill', pinnedContentHash: 'new_hash' },
  ];
  const plan = sync.buildSyncPlan(actions);

  // 1) Mismatched hash throws PLAN_HASH_MISMATCH
  await assert.rejects(
    () => cpFs.applySyncPlan(plan, { expectedPlanHash: '0'.repeat(64), operationId: 'op-bad-hash', userDataDir, allowedRoots: [poolDir], commitBotUpdate }),
    err => err.code === 'PLAN_HASH_MISMATCH'
  );

  // 2) On SanDisk (external volume), default allowExternalVolumeWrite=false blocks external write
  if (cpFs.isExternalVolumePath(targetFile)) {
    await assert.rejects(
      () => cpFs.applySyncPlan(plan, { expectedPlanHash: plan.planHash, operationId: 'op-ext-denied', userDataDir, allowedRoots: [poolDir], commitBotUpdate }),
      err => err.code === 'EXTERNAL_VOLUME_WRITE_DENIED'
    );
  }

  // 3) Succeeds with allowExternalVolumeWrite: true and is idempotent on retry
  const receipt1 = await cpFs.applySyncPlan(plan, {
    expectedPlanHash: plan.planHash,
    operationId: 'op-apply-1',
    userDataDir,
    allowedRoots: [poolDir],
    commitBotUpdate,
    allowExternalVolumeWrite: true,
  });
  assert.equal(receipt1.ok, true);
  assert.equal(fs.readFileSync(targetFile, 'utf8'), '# New Version\n');
  assert.equal(botState['bot-1'].pinnedContentHash, 'new_hash');

  const receipt2 = await cpFs.applySyncPlan(plan, {
    expectedPlanHash: plan.planHash,
    operationId: 'op-apply-1',
    userDataDir,
    allowedRoots: [poolDir],
    commitBotUpdate,
    allowExternalVolumeWrite: true,
  });
  assert.deepEqual(receipt2, receipt1);

  // 4) Rollback restores file & bot state idempotently
  const rb1 = await cpFs.rollbackSyncOperation('op-apply-1', { userDataDir, allowedRoots: [poolDir], commitBotUpdate });
  assert.equal(rb1.ok, true);
  assert.equal(rb1.status, 'rolled_back');
  assert.equal(fs.readFileSync(targetFile, 'utf8'), '# Old Version\n');
  assert.equal(botState['bot-1'].pinnedContentHash, 'old_hash');

  const rb2 = await cpFs.rollbackSyncOperation('op-apply-1', { userDataDir, allowedRoots: [poolDir], commitBotUpdate });
  assert.equal(rb2.alreadyRolledBack, true);

  // 5) Failure in step 2 compensates step 1 automatically
  const newTarget = path.join(poolDir, 'new-skill', 'SKILL.md');
  const failPlan = sync.buildSyncPlan([
    { type: 'align-agent-copy', slug: 'new-skill', targetPath: newTarget, raw: '# Created\n' },
    { type: 'upgrade-bot-pin', botId: 'bot-1', slug: 'new-skill', pinnedContentHash: 'fail' },
  ]);
  await assert.rejects(
    () => cpFs.applySyncPlan(failPlan, {
      expectedPlanHash: failPlan.planHash,
      operationId: 'op-fail-compensate',
      userDataDir,
      allowedRoots: [poolDir],
      commitBotUpdate: async () => { throw new Error('boom'); },
      allowExternalVolumeWrite: true,
    }),
    /boom/
  );
  assert.equal(fs.existsSync(newTarget), false);
});
