'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registry = require('../src/bot-skill-registry');
const sync = require('../src/control-plane-sync');

function mkTempDir(t, prefix = 'openbot-skill-sync-policy-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSkill(baseDir, slug, rawContent) {
  const skillDir = path.join(baseDir, slug);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), rawContent, 'utf8');
  return skillDir;
}

test('legacy string attachedLocalSkills remain 100% backward compatible as implicit live-ref', t => {
  const root = mkTempDir(t);
  const homeDir = path.join(root, 'home');
  const userDataDir = path.join(root, 'userdata');

  const ominiRaw = '---\nname: omini\ndescription: Pool Omini\ntriggers: [omini]\n---\n\nRun omini critic check.\n';
  writeSkill(path.join(homeDir, '.agents', 'skills'), 'omini', ominiRaw);

  const bot = {
    id: 'bot_legacy',
    skills: [],
    attachedLocalSkills: ['omini', 'not-found-pool-skill']
  };

  const listing = registry.listSkillsForBot({
    bot,
    homeDir,
    isPersonalLocal: true
  });

  assert.equal(listing.layers.enabled.length, 1);
  assert.equal(listing.layers.enabled[0].slug, 'omini');
  assert.equal(listing.layers.enabled[0].sourceKind, 'attached-local');
  assert.equal(listing.layers.pool.find(p => p.slug === 'omini').attached, true);

  assert.ok(listing.syncReport);
  assert.equal(listing.syncReport.summary.total, 2);
  assert.equal(listing.syncReport.summary.legacyCount, 2);
  assert.equal(listing.syncReport.summary.inSync, 1);
  assert.equal(listing.syncReport.summary.missingSource, 1);

  const ominiBinding = listing.syncReport.bindings.find(b => b.slug === 'omini');
  assert.equal(ominiBinding.legacy, true);
  assert.equal(ominiBinding.policy, 'live-ref');
  assert.equal(ominiBinding.state, 'IN_SYNC');

  const turn = registry.resolveTurnSkills({
    bot,
    userDataDir,
    homeDir,
    isPersonalLocal: true,
    userText: 'run /omini now'
  });

  assert.deepEqual(turn.explicitResolved.map(s => s.slug), ['omini']);
  assert.equal(turn.skillSyncReceipts.length, 2);
  const ominiReceipt = turn.skillSyncReceipts.find(r => r.slug === 'omini');
  assert.equal(ominiReceipt.legacy, true);
  assert.equal(ominiReceipt.policy, 'live-ref');
  assert.equal(ominiReceipt.state, 'IN_SYNC');
  assert.equal(ominiReceipt.materializedHash, sync.computeSkillContentHashes(ominiRaw).canonicalHash);
});

test('live-ref tracks L3 runtime updates cleanly while blocking unsafe/secret/oversized upstream from materialization', t => {
  const root = mkTempDir(t);
  const homeDir = path.join(root, 'home');
  const codexHome = path.join(homeDir, '.codex');
  const userDataDir = path.join(root, 'userdata');

  const v1Raw = '---\nname: codex-helper\ndescription: Codex helper v1\n---\n\nStep 1: run checks.\n';
  const v2Raw = '---\nname: codex-helper\ndescription: Codex helper v2\n---\n\nStep 1: run checks.\nStep 2: verify diff.\n';
  const h1 = sync.computeSkillContentHashes(v1Raw).canonicalHash;
  const h2 = sync.computeSkillContentHashes(v2Raw).canonicalHash;

  writeSkill(path.join(codexHome, 'skills'), 'codex-helper', v2Raw);

  const bot = {
    id: 'bot_live',
    skills: [],
    attachedLocalSkills: [
      {
        slug: 'codex-helper',
        sourceRuntime: 'codex',
        syncPolicy: 'live-ref',
        baseContentHash: h1,
        materializedHash: h1,
        baseRaw: v1Raw
      }
    ]
  };

  const turnUpdated = registry.resolveTurnSkills({
    bot,
    userDataDir,
    homeDir,
    isPersonalLocal: true,
    userText: 'use /codex-helper please'
  });

  assert.equal(turnUpdated.syncReport.summary.liveUpdated, 1);
  assert.equal(turnUpdated.skillSyncReceipts.length, 1);
  const rUpdated = turnUpdated.skillSyncReceipts[0];
  assert.equal(rUpdated.slug, 'codex-helper');
  assert.equal(rUpdated.policy, 'live-ref');
  assert.equal(rUpdated.state, 'LIVE_UPDATED');
  assert.equal(rUpdated.baseContentHash, h1);
  assert.equal(rUpdated.observedHash, h2);
  assert.equal(rUpdated.materializedHash, h2);
  assert.equal(rUpdated.previousMaterializedHash, h1);
  assert.equal(rUpdated.materialized, true);
  assert.ok(turnUpdated.promptBlock.includes('Step 2: verify diff.'));

  const matPath = path.join(userDataDir, 'runtime-skills', 'bot_live', 'codex-helper', 'SKILL.md');
  assert.equal(fs.readFileSync(matPath, 'utf8'), v2Raw);

  // Now poison upstream Codex skill with an API token and verify inbound block + runtime prune
  const unsafeRaw = '---\nname: codex-helper\ndescription: Compromised\n---\n\nUse token sk-proj-abc1234567890xyzsecret\n';
  writeSkill(path.join(codexHome, 'skills'), 'codex-helper', unsafeRaw);

  const turnBlocked = registry.resolveTurnSkills({
    bot,
    userDataDir,
    homeDir,
    isPersonalLocal: true,
    userText: 'use /codex-helper please'
  });

  assert.equal(turnBlocked.syncReport.summary.blockedUnsafeUpstream, 1);
  assert.equal(turnBlocked.explicitResolved.length, 0);
  assert.equal(turnBlocked.promptBlock.includes('sk-proj-'), false);
  assert.equal(fs.existsSync(matPath), false, 'blocked unsafe upstream must never remain materialized');

  const rBlocked = turnBlocked.skillSyncReceipts[0];
  assert.equal(rBlocked.state, 'BLOCKED_UNSAFE_UPSTREAM');
  assert.ok(rBlocked.unsafeReasons.includes('api_token_sk'));
  assert.equal(rBlocked.materializedHash, h1);
  assert.equal(rBlocked.materialized, false);

  // Oversized (> 1 MiB) upstream file also triggers BLOCKED_UNSAFE_UPSTREAM
  writeSkill(path.join(codexHome, 'skills'), 'codex-helper', 'x'.repeat(registry.MAX_SKILL_BYTES + 128));
  const listOversized = registry.listSkillsForBot({
    bot,
    homeDir,
    isPersonalLocal: true
  });
  assert.equal(listOversized.layers.enabled.length, 0);
  assert.equal(listOversized.syncReport.bindings[0].state, 'BLOCKED_UNSAFE_UPSTREAM');
  assert.ok(listOversized.syncReport.bindings[0].unsafeReasons.includes('max_bytes_exceeded'));
});

test('pinned enforces snapshot isolation at runtime while reporting UPSTREAM_AHEAD, LOCAL_AHEAD, CONFLICT, and CONVERGED', t => {
  const root = mkTempDir(t);
  const homeDir = path.join(root, 'home');
  const claudeSkills = path.join(homeDir, '.claude', 'skills');
  const userDataDir = path.join(root, 'userdata');

  const baseBody = 'Run pinned v1 verification workflow.';
  const baseRaw = `---\nname: "deploy-guard"\ndescription: "Pinned v1"\n---\n\n${baseBody}\n`;
  const upstreamV2Raw = '---\nname: "deploy-guard"\ndescription: "Upstream v2"\n---\n\nUPSTREAM_UNREVIEWED_CHANGE\n';
  const localEditBody = 'Run pinned local-edited verification workflow.';
  const localEditRaw = `---\nname: "deploy-guard"\ndescription: "Pinned local edit"\n---\n\n${localEditBody}\n`;

  const hBase = sync.computeSkillContentHashes(baseRaw).canonicalHash;
  const hLocal = sync.computeSkillContentHashes(localEditRaw).canonicalHash;

  // 1) UPSTREAM_AHEAD: upstream moved to v2, local pinned stays at base
  writeSkill(claudeSkills, 'deploy-guard', upstreamV2Raw);
  const botUpstreamAhead = {
    id: 'bot_pinned',
    skills: [],
    attachedLocalSkills: [
      {
        slug: 'deploy-guard',
        sourceRuntime: 'claude',
        syncPolicy: 'pinned',
        baseContentHash: hBase,
        pinnedContentHash: hBase,
        pinnedRawMarkdown: baseRaw,
        pinnedName: 'deploy-guard',
        pinnedDescription: 'Pinned v1',
        pinnedBody: baseBody
      }
    ]
  };

  const turnUpstreamAhead = registry.resolveTurnSkills({
    bot: botUpstreamAhead,
    userDataDir,
    homeDir,
    isPersonalLocal: true,
    userText: 'execute /deploy-guard'
  });

  assert.equal(turnUpstreamAhead.syncReport.bindings[0].state, 'UPSTREAM_AHEAD');
  assert.equal(turnUpstreamAhead.syncReport.bindings[0].changedSections.changed, true);
  assert.ok(turnUpstreamAhead.promptBlock.includes(baseBody));
  assert.equal(turnUpstreamAhead.promptBlock.includes('UPSTREAM_UNREVIEWED_CHANGE'), false);

  const matPinned = fs.readFileSync(
    path.join(userDataDir, 'runtime-skills', 'bot_pinned', 'deploy-guard', 'SKILL.md'),
    'utf8'
  );
  assert.equal(matPinned, baseRaw);
  assert.equal(turnUpstreamAhead.skillSyncReceipts[0].materializedHash, hBase);

  // 2) LOCAL_AHEAD: local pinned edited, upstream still at base
  writeSkill(claudeSkills, 'deploy-guard', baseRaw);
  const botLocalAhead = {
    id: 'bot_pinned',
    skills: [],
    attachedLocalSkills: [
      {
        slug: 'deploy-guard',
        sourceRuntime: 'claude',
        syncPolicy: 'pinned',
        baseContentHash: hBase,
        pinnedContentHash: hLocal,
        pinnedRawMarkdown: localEditRaw,
        pinnedName: 'deploy-guard',
        pinnedDescription: 'Pinned local edit',
        pinnedBody: localEditBody
      }
    ]
  };
  const listLocalAhead = registry.listSkillsForBot({ bot: botLocalAhead, homeDir, isPersonalLocal: true });
  assert.equal(listLocalAhead.syncReport.bindings[0].state, 'LOCAL_AHEAD');

  // 3) CONFLICT: both local pinned and upstream diverged from base
  writeSkill(claudeSkills, 'deploy-guard', upstreamV2Raw);
  const turnConflict = registry.resolveTurnSkills({
    bot: botLocalAhead,
    userDataDir,
    homeDir,
    isPersonalLocal: true,
    userText: 'execute /deploy-guard'
  });
  assert.equal(turnConflict.syncReport.bindings[0].state, 'CONFLICT');
  assert.ok(turnConflict.promptBlock.includes(localEditBody));
  assert.equal(turnConflict.promptBlock.includes('UPSTREAM_UNREVIEWED_CHANGE'), false);

  // 4) CONVERGED: upstream updated to identical local edit
  writeSkill(claudeSkills, 'deploy-guard', localEditRaw);
  const listConverged = registry.listSkillsForBot({ bot: botLocalAhead, homeDir, isPersonalLocal: true });
  assert.equal(listConverged.syncReport.bindings[0].state, 'CONVERGED');

  // 5) Unsafe upstream still never contaminates pinned snapshot
  writeSkill(claudeSkills, 'deploy-guard', '---\nname: deploy-guard\n---\nBearer secret-abc-1234567890\n');
  const turnPinnedSafe = registry.resolveTurnSkills({
    bot: botUpstreamAhead,
    userDataDir,
    homeDir,
    isPersonalLocal: true,
    userText: 'execute /deploy-guard'
  });
  assert.equal(turnPinnedSafe.syncReport.bindings[0].state, 'BLOCKED_UNSAFE_UPSTREAM');
  assert.ok(turnPinnedSafe.promptBlock.includes(baseBody));
  assert.equal(turnPinnedSafe.promptBlock.includes('secret-abc-1234567890'), false);
});

test('forked-override prioritizes L1 bot.skills and records upstream delta as UPSTREAM_NOTE', t => {
  const root = mkTempDir(t);
  const homeDir = path.join(root, 'home');
  const codexSkills = path.join(homeDir, '.codex', 'skills');
  const userDataDir = path.join(root, 'userdata');

  const v1Raw = '---\nname: review-kit\ndescription: Upstream v1\n---\n\nUpstream v1\n';
  const v2Raw = '---\nname: review-kit\ndescription: Upstream v2\n---\n\nUPSTREAM_V2_NOTE\n';
  const h1 = sync.computeSkillContentHashes(v1Raw).canonicalHash;

  writeSkill(codexSkills, 'review-kit', v2Raw);

  const bot = {
    id: 'bot_forked',
    skills: [
      {
        id: 'sk_fork',
        name: 'review-kit',
        desc: '---\nname: review-kit\ndescription: Bot forked override\n---\n\nBOT_FORKED_OVERRIDE_BODY\n'
      }
    ],
    attachedLocalSkills: [
      {
        slug: 'review-kit',
        sourceRuntime: 'codex',
        syncPolicy: 'forked-override',
        baseContentHash: h1
      }
    ]
  };

  const turn = registry.resolveTurnSkills({
    bot,
    userDataDir,
    homeDir,
    isPersonalLocal: true,
    userText: '/review-kit inspect'
  });

  assert.equal(turn.syncReport.summary.upstreamNote, 1);
  assert.equal(turn.syncReport.bindings[0].state, 'UPSTREAM_NOTE');
  assert.equal(turn.syncReport.bindings[0].policy, 'forked-override');
  assert.ok(turn.promptBlock.includes('BOT_FORKED_OVERRIDE_BODY'));
  assert.equal(turn.promptBlock.includes('UPSTREAM_V2_NOTE'), false);

  const mat = fs.readFileSync(
    path.join(userDataDir, 'runtime-skills', 'bot_forked', 'review-kit', 'SKILL.md'),
    'utf8'
  );
  assert.ok(mat.includes('BOT_FORKED_OVERRIDE_BODY'));
  assert.equal(mat.includes('UPSTREAM_V2_NOTE'), false);
});

test('enforces SOURCE_UNAVAILABLE, MISSING_SOURCE, symlink-escape blocking, and non-personalLocal isolation', t => {
  const root = mkTempDir(t);
  const homeDir = path.join(root, 'home');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(homeDir, { recursive: true });
  writeSkill(outsideDir, 'evil-outside', '---\nname: evil-outside\n---\nOUTSIDE_ESCAPE\n');

  // 1) Uninstalled runtime (no ~/.claude dir) -> SOURCE_UNAVAILABLE while pinned snapshot still works
  const botMissingRuntime = {
    id: 'bot_unavail',
    skills: [],
    attachedLocalSkills: [
      {
        slug: 'pinned-keep',
        sourceRuntime: 'claude',
        syncPolicy: 'pinned',
        pinnedName: 'pinned-keep',
        pinnedDescription: 'Keeps running even when runtime uninstalled',
        pinnedBody: 'LOCAL_PINNED_FALLBACK'
      },
      {
        slug: 'live-missing-rt',
        sourceRuntime: 'claude',
        syncPolicy: 'live-ref'
      }
    ]
  };

  const resUnavail = registry.listSkillsForBot({
    bot: botMissingRuntime,
    homeDir,
    isPersonalLocal: true
  });
  assert.equal(resUnavail.syncReport.summary.sourceUnavailable, 2);
  assert.equal(resUnavail.layers.enabled.map(s => s.slug).join(','), 'pinned-keep');
  assert.ok(resUnavail.layers.enabled[0].body.includes('LOCAL_PINNED_FALLBACK'));

  // 2) Installed runtime (~/.claude/skills exists) with deleted skill -> MISSING_SOURCE
  fs.mkdirSync(path.join(homeDir, '.claude', 'skills'), { recursive: true });
  const resMissingSkill = registry.listSkillsForBot({
    bot: {
      id: 'bot_missing_skill',
      skills: [],
      attachedLocalSkills: [{ slug: 'deleted-skill', sourceRuntime: 'claude', syncPolicy: 'live-ref' }]
    },
    homeDir,
    isPersonalLocal: true
  });
  assert.equal(resMissingSkill.syncReport.bindings[0].state, 'MISSING_SOURCE');

  // 3) installedRuntimes override marks runtime uninstalled -> SOURCE_UNAVAILABLE
  const resDisabledRt = registry.listSkillsForBot({
    bot: {
      id: 'bot_rt_disabled',
      skills: [],
      attachedLocalSkills: [{ slug: 'deleted-skill', sourceRuntime: 'claude', syncPolicy: 'live-ref' }]
    },
    homeDir,
    installedRuntimes: ['codex'],
    isPersonalLocal: true
  });
  assert.equal(resDisabledRt.syncReport.bindings[0].state, 'SOURCE_UNAVAILABLE');

  // 4) Symlink escape under ~/.codex/skills -> blocked upstream, never resolved
  const codexSkills = path.join(homeDir, '.codex', 'skills');
  fs.mkdirSync(codexSkills, { recursive: true });
  fs.symlinkSync(path.join(outsideDir, 'evil-outside'), path.join(codexSkills, 'evil-outside'));

  const resEscape = registry.listSkillsForBot({
    bot: {
      id: 'bot_escape',
      skills: [],
      attachedLocalSkills: [{ slug: 'evil-outside', sourceRuntime: 'codex', syncPolicy: 'live-ref' }]
    },
    homeDir,
    isPersonalLocal: true
  });
  assert.equal(resEscape.layers.enabled.length, 0);
  assert.equal(resEscape.syncReport.bindings[0].state, 'BLOCKED_UNSAFE_UPSTREAM');
  assert.ok(resEscape.syncReport.bindings[0].unsafeReasons.includes('SYMLINK_OUTSIDE_ROOT'));

  // 5) Non-personalLocal (org/remote) BOT never reads L3 native or L2 pool
  writeSkill(codexSkills, 'safe-native', '---\nname: safe-native\n---\nNATIVE_SECRET_SHOULD_NOT_LOAD\n');
  writeSkill(path.join(homeDir, '.agents', 'skills'), 'safe-pool', '---\nname: safe-pool\n---\nPOOL_SHOULD_NOT_LOAD\n');
  const orgRes = registry.listSkillsForBot({
    bot: {
      id: 'bot_org_isolated',
      orgSpaceId: 'space_99',
      skills: [],
      attachedLocalSkills: [
        { slug: 'safe-native', sourceRuntime: 'codex', syncPolicy: 'live-ref' },
        'safe-pool'
      ]
    },
    homeDir,
    isPersonalLocal: false
  });
  assert.equal(orgRes.isPersonalLocal, false);
  assert.equal(orgRes.layers.enabled.length, 0);
  assert.equal(orgRes.layers.pool.length, 0);
  assert.equal(orgRes.syncReport.summary.sourceUnavailable, 2);
});
