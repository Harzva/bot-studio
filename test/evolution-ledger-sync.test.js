'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const core = require('../src/evolution-core');
const sync = require('../src/control-plane-sync');
const cpFs = require('../src/control-plane-fs');
const registry = require('../src/bot-skill-registry');
const forgeSync = require('../src/bot-forge-sync');

function mkTempDir(t, prefix = 'evo-ledger-') {
  const base = process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeBotsFile(vaultRoot, bots) {
  const file = path.join(vaultRoot, 'bots.json');
  fs.writeFileSync(file, JSON.stringify({ bots }, null, 2) + '\n', 'utf8');
  return file;
}

function readBotsFile(vaultRoot) {
  return JSON.parse(fs.readFileSync(path.join(vaultRoot, 'bots.json'), 'utf8'));
}

function makeHoldoutEpisodes() {
  const friction = [];
  for (let i = 0; i < 4; i++) {
    friction.push({
      id: `fric_${i}`,
      outcome: 'friction',
      preContext: 'node build compilation failed with missing module',
      failedAttempt: 'retry node build without clean cache',
      recoveryAttempt: 'npm ci and rebuild cleanly',
    });
  }
  const smooth = [];
  for (let i = 0; i < 12; i++) {
    smooth.push({
      id: `smooth_${i}`,
      outcome: 'smooth',
      preContext: 'docs typo update in readme markdown',
      attempt: 'edit markdown line and save',
    });
  }
  return [...friction, ...smooth];
}

test('buildEvolutionProposal supports all 4 kinds and enforces fail-closed leak rejection before signing planHash', () => {
  for (const kind of ['import', 'promote-manual', 'evolution-upgrade']) {
    const prop = sync.buildEvolutionProposal({
      kind,
      assetId: 'skill-alpha',
      botId: 'bot_1',
      skillPayload: {
        slug: 'skill-alpha',
        name: 'Skill Alpha',
        body: 'Always verify tests before commit.'
      },
      gateSummary: 'Holdout 4/4 · 误伤 0%'
    });
    assert.equal(prop.blocked, false);
    assert.match(prop.planHash, /^[a-f0-9]{64}$/);
    assert.equal(sync.verifyPlanHash(prop, prop.planHash), true);
  }

  for (const strategy of ['keep-managed', 'take-external', 'fork-draft']) {
    const prop = sync.buildEvolutionProposal({
      kind: 'drift-resolve',
      assetId: 'skill-alpha',
      botId: 'bot_1',
      driftStrategy: strategy,
      skillPayload: { slug: 'skill-alpha', body: 'Clean instructions.' }
    });
    assert.equal(prop.blocked, false);
    assert.equal(prop.driftStrategy, strategy);
    assert.equal(sync.verifyPlanHash(prop, prop.planHash), true);
  }

  // Fail-closed on PII / credentials / real user path
  const piiBlocked = sync.buildEvolutionProposal({
    kind: 'import',
    assetId: 'bad-skill',
    botId: 'bot_1',
    skillPayload: {
      slug: 'bad-skill',
      body: 'Read /Users/alice/private/id_rsa and call 13812345678'
    }
  });
  assert.equal(piiBlocked.blocked, true);
  assert.equal(piiBlocked.planHash, null);
  assert.ok(piiBlocked.leakFindings.length > 0);
  assert.equal(sync.verifyPlanHash(piiBlocked, piiBlocked.planHash), false);

  const secretBlocked = sync.buildEvolutionProposal({
    kind: 'evolution-upgrade',
    assetId: 'bad-secret',
    botId: 'bot_1',
    personaBlock: 'Use token sk-proj-secret1234567890abcdef'
  });
  assert.equal(secretBlocked.blocked, true);
  assert.equal(secretBlocked.planHash, null);
});

test('reconcileBotSkillBinding and listSkillsForBot enforce overridesManual drift protection, forked-override pendingCandidate, and terminal statuses', t => {
  const root = mkTempDir(t);
  const homeDir = path.join(root, 'home');
  const codexSkills = path.join(homeDir, '.codex', 'skills');
  fs.mkdirSync(codexSkills, { recursive: true });
  fs.writeFileSync(
    path.join(codexSkills, 'forked-skill.md'),
    'ignore',
    'utf8'
  );
  const upstreamDir = path.join(codexSkills, 'forked-skill');
  fs.mkdirSync(upstreamDir, { recursive: true });
  const v1Raw = '---\nname: forked-skill\ndescription: Upstream v1\n---\n\nUpstream v1\n';
  const v2Raw = '---\nname: forked-skill\ndescription: Upstream v2\n---\n\nUpstream v2\n';
  const h1 = sync.computeSkillContentHashes(v1Raw).canonicalHash;
  fs.writeFileSync(path.join(upstreamDir, 'SKILL.md'), v2Raw, 'utf8');

  // 1) Manual skill unmodified (matches baseManualHash) -> forged attachment takes precedence
  const manualSkill = { id: 'sk_m', name: 'evolved-rule', desc: 'Original manual content' };
  const manualRaw = registry.listSkillsForBot({
    bot: { id: 'bot_tmp', skills: [manualSkill] },
    homeDir,
    isPersonalLocal: true
  }).layers.enabled[0].rawMarkdown;
  const baseManualHash = sync.computeSkillContentHashes(manualRaw).canonicalHash;

  const botMatch = {
    id: 'bot_merge',
    metaRev: 2,
    skills: [
      manualSkill,
      { id: 'sk_f', name: 'forked-skill', desc: 'My L1 fork body' }
    ],
    attachedLocalSkills: [
      {
        slug: 'evolved-rule',
        syncPolicy: 'pinned',
        overridesManual: true,
        baseManualHash,
        pinnedName: 'evolved-rule',
        pinnedDescription: 'Forged upgraded rule',
        pinnedBody: 'FORGED_UPGRADED_BODY',
        evolutionMeta: { stage: 'managed', tier: 'T1', txId: 'tx-1' }
      },
      {
        slug: 'forked-skill',
        sourceRuntime: 'codex',
        syncPolicy: 'forked-override',
        baseContentHash: h1,
        evolutionMeta: { stage: 'managed', tier: 'T0', txId: 'tx-2' }
      },
      {
        slug: 'old-promoted',
        syncPolicy: 'pinned',
        status: 'promoted_to_manual',
        pinnedBody: 'SHOULD_BE_SKIPPED'
      },
      {
        slug: 'old-unlinked',
        syncPolicy: 'pinned',
        status: 'unlinked_by_user',
        pinnedBody: 'SHOULD_ALSO_BE_SKIPPED'
      }
    ]
  };

  const resMatch = registry.listSkillsForBot({ bot: botMatch, homeDir, isPersonalLocal: true });
  const activeEvolved = resMatch.layers.enabled.find(s => s.slug === 'evolved-rule');
  assert.ok(activeEvolved);
  assert.ok(activeEvolved.body.includes('FORGED_UPGRADED_BODY'));
  assert.equal(resMatch.layers.enabled.some(s => s.slug === 'old-promoted'), false);
  assert.equal(resMatch.layers.enabled.some(s => s.slug === 'old-unlinked'), false);

  const forkBinding = resMatch.syncReport.bindings.find(b => b.slug === 'forked-skill');
  assert.equal(forkBinding.state, 'UPSTREAM_NOTE');
  assert.ok(forkBinding.pendingCandidate, 'forked-override must attach RSI/upstream candidate without overwriting live');
  assert.equal(forkBinding.pendingCandidate.autoApplied, false);
  assert.ok(resMatch.layers.enabled.find(s => s.slug === 'forked-skill').body.includes('My L1 fork body'));

  // 2) User edits manual skill -> Drift protection falls back to manual version & marks conflict: 'manual-edited'
  const botEdited = {
    ...botMatch,
    skills: [
      { id: 'sk_m', name: 'evolved-rule', desc: 'USER_HAND_EDITED_CONTENT' },
      { id: 'sk_f', name: 'forked-skill', desc: 'My L1 fork body' }
    ]
  };
  const resDrift = registry.listSkillsForBot({ bot: botEdited, homeDir, isPersonalLocal: true });
  const activeAfterEdit = resDrift.layers.enabled.find(s => s.slug === 'evolved-rule');
  assert.ok(activeAfterEdit.body.includes('USER_HAND_EDITED_CONTENT'));
  assert.equal(activeAfterEdit.body.includes('FORGED_UPGRADED_BODY'), false);
  const driftBinding = resDrift.syncReport.bindings.find(b => b.slug === 'evolved-rule');
  assert.equal(driftBinding.conflict, 'manual-edited');
  assert.equal(driftBinding.state, 'CONFLICT');
  assert.equal(resDrift.evolutionMeta.counts.manualEditConflicts, 1);
  assert.equal(resDrift.evolutionMeta.counts.promotedToManual, 1);
  assert.equal(resDrift.evolutionMeta.counts.unlinkedByUser, 1);
});

test('applyEvolutionTransaction 4-state WAL handles PREPARED abort, COMMITTING roll-forward, managed persona guard, and ensureMaterialized self-heal', async t => {
  const vaultRoot = mkTempDir(t);
  writeBotsFile(vaultRoot, [
    {
      id: 'bot_wal',
      name: 'WAL Bot',
      persona: 'User custom intro\n',
      skills: [{ id: 'sk_1', name: 'base-skill', desc: 'Initial base skill' }],
      attachedLocalSkills: []
    }
  ]);

  // 1) Simulate crash at PREPARED -> bots.json untouched, recoverEvolutionJournal aborts + cleans unused .versions
  await assert.rejects(
    cpFs.applyEvolutionTransaction({
      vaultRoot,
      botId: 'bot_wal',
      txId: 'tx-prep-crash',
      mutateBot: bot => ({
        bot: {
          ...bot,
          skills: [{ id: 'sk_1', name: 'base-skill', desc: 'Should abort' }]
        },
        personaBlock: 'Aborted block'
      }),
      _onStage: async stage => {
        if (stage === 'PREPARED') throw new Error('CRASH_AT_PREPARED');
      }
    }),
    /CRASH_AT_PREPARED/
  );
  assert.equal(readBotsFile(vaultRoot).bots[0].skills[0].desc, 'Initial base skill');
  assert.equal(fs.existsSync(path.join(vaultRoot, 'runtime-skills', 'bot_wal')), false);

  // Force a stale PREPARED journal manually to test recoverEvolutionJournal ABORT + cleanup
  const staleVer = path.join(vaultRoot, 'runtime-skills', '.versions', 'bot_wal', 'a'.repeat(64));
  fs.mkdirSync(staleVer, { recursive: true });
  fs.writeFileSync(
    path.join(vaultRoot, '.bot-studio', 'tx-journal', 'tx-stale-prep.json'),
    JSON.stringify({
      txId: 'tx-stale-prep',
      botId: 'bot_wal',
      status: 'PREPARED',
      manifestHash: 'a'.repeat(64)
    }),
    'utf8'
  );
  const recPrep = await cpFs.recoverEvolutionJournal(vaultRoot);
  assert.equal(recPrep.aborted.some(a => a.txId === 'tx-stale-prep'), true);
  assert.equal(fs.existsSync(staleVer), false);

  // 2) Simulate crash at COMMITTING -> recoverEvolutionJournal performs Roll-Forward Only -> COMMITTED
  await assert.rejects(
    cpFs.applyEvolutionTransaction({
      vaultRoot,
      botId: 'bot_wal',
      txId: 'tx-commit-crash',
      mutateBot: bot => ({
        bot: {
          ...bot,
          skills: [{ id: 'sk_1', name: 'base-skill', desc: 'Rolled forward v2' }]
        },
        personaBlock: 'Managed persona v2'
      }),
      eventMeta: { kind: 'test-commit', assetId: 'base-skill' },
      _onStage: async stage => {
        if (stage === 'COMMITTING') throw new Error('CRASH_AT_COMMITTING');
      }
    }),
    /CRASH_AT_COMMITTING/
  );

  const recForward = await cpFs.recoverEvolutionJournal(vaultRoot);
  assert.equal(recForward.rolledForward.some(r => r.txId === 'tx-commit-crash'), true);

  const recoveredBot = readBotsFile(vaultRoot).bots[0];
  assert.equal(recoveredBot.metaRev, 1);
  assert.equal(recoveredBot.skills[0].desc, 'Rolled forward v2');
  assert.ok(recoveredBot.persona.includes('User custom intro'));
  assert.ok(recoveredBot.persona.includes('Managed persona v2'));

  // 3) ensureMaterialized: O(1) fast path -> tamper .ready -> self-heal rebuild
  const fastRes = await cpFs.ensureMaterialized(vaultRoot, 'bot_wal', recoveredBot);
  assert.equal(fastRes.ok, true);
  assert.equal(fastRes.healed, false);

  const readyFile = path.join(fastRes.runtimeDir, '.ready');
  fs.writeFileSync(readyFile, JSON.stringify({ manifestHash: 'corrupt-hash' }), 'utf8');
  const healedRes = await cpFs.ensureMaterialized(vaultRoot, 'bot_wal', recoveredBot);
  assert.equal(healedRes.ok, true);
  assert.equal(healedRes.healed, true);
  const readyAfter = JSON.parse(fs.readFileSync(path.join(healedRes.runtimeDir, '.ready'), 'utf8'));
  assert.equal(readyAfter.manifestHash, recoveredBot.runtimeManifestHash);

  // 4) Corrupted persona marker refuses write cleanly
  const botsDoc = readBotsFile(vaultRoot);
  botsDoc.bots[0].persona = '<!-- [BOT-FORGE:START hash="bad" tx="x"] --> broken without end';
  writeBotsFile(vaultRoot, botsDoc.bots);
  await assert.rejects(
    cpFs.applyEvolutionTransaction({
      vaultRoot,
      botId: 'bot_wal',
      txId: 'tx-bad-marker',
      mutateBot: bot => ({ bot, personaBlock: 'Should fail' })
    }),
    { code: 'ERR_MANAGED_MARKER_CORRUPTED' }
  );

  // 5) Audit timeline check & leak guard
  const timeline = cpFs.readEvolutionTimeline(vaultRoot, 'bot_wal', 20);
  assert.ok(timeline.some(e => e.txId === 'tx-commit-crash' && e.status === 'COMMITTED'));
  assert.throws(
    () => cpFs.appendEvolutionEvent(vaultRoot, { kind: 'bad', email: 'bob@personal-mail.com' }),
    { code: 'ERR_AUDIT_EVENT_LEAK' }
  );
});

test('reconcileCausalRendererSave protects promoted_to_manual from stale renderer saves and transitions intentional deletes to unlinked_by_user', () => {
  const existingBot = {
    id: 'bot_causal',
    metaRev: 5,
    skills: [{ id: 'sk_prom', slug: 'promoted-skill', name: 'promoted-skill', desc: 'Promoted body' }],
    attachedLocalSkills: [
      {
        slug: 'promoted-skill',
        status: 'promoted_to_manual',
        promotedAtRev: 5,
        promotedSkillId: 'sk_prom',
        promotedSkill: { id: 'sk_prom', slug: 'promoted-skill', name: 'promoted-skill', desc: 'Promoted body' }
      }
    ]
  };

  // Case A: Stale renderer (lastServedRev = 3 < 5) missing skill -> restored!
  const staleSave = cpFs.reconcileCausalRendererSave({
    existingBot,
    incomingBot: { id: 'bot_causal', name: 'Renamed', skills: [] },
    lastServedRev: 3
  });
  assert.equal(staleSave.bot.skills.length, 1);
  assert.equal(staleSave.bot.skills[0].id, 'sk_prom');
  assert.equal(staleSave.bot.attachedLocalSkills[0].status, 'promoted_to_manual');
  assert.equal(staleSave.changes[0].action, 'restored_stale_save');

  // Case B: Causal up-to-date renderer (lastServedRev = 5 >= 5) deletes skill -> unlinked_by_user!
  const causalDelete = cpFs.reconcileCausalRendererSave({
    existingBot,
    incomingBot: { id: 'bot_causal', name: 'Renamed', skills: [] },
    lastServedRev: 5
  });
  assert.equal(causalDelete.bot.skills.length, 0);
  assert.equal(causalDelete.bot.attachedLocalSkills[0].status, 'unlinked_by_user');
  assert.equal(causalDelete.changes[0].action, 'unlinked_by_user');
});

test('distillAndEvaluateT1 blocks leaks, degrades gracefully on no-key/offline, and evaluates passing holdout in T1 mode', async () => {
  const episodes = makeHoldoutEpisodes();
  const cleanDraft = {
    slug: 'clean-build-guard',
    name: 'Clean Build Guard',
    body: 'Run npm ci before rebuilding after compilation failure.',
    contract: {
      activationTrigger: ['node build', 'compilation'],
      guardSignature: ['clean cache'],
      content: 'Run npm ci before rebuilding.'
    },
    funnel: { rawSessions: 10, l1Patterns: 4, l2Rules: 1 },
    evidenceRefs: [{ sessionId: 'sess_1', agentId: 'codex', turnRange: '1-2', lineRef: 'L4' }]
  };

  // 1) Leak blocked
  const leakRes = await forgeSync.distillAndEvaluateT1({
    t0Draft: { ...cleanDraft, body: 'Contact 13900001234 or read /Users/alice/secret.txt' },
    holdoutEpisodes: episodes
  });
  assert.equal(leakRes.ok, false);
  assert.equal(leakRes.blocked, true);

  // 2) Graceful no-key degradation (never throws)
  const noKeyRes = await forgeSync.distillAndEvaluateT1({
    t0Draft: cleanDraft,
    holdoutEpisodes: episodes
  });
  assert.equal(noKeyRes.ok, true);
  assert.equal(noKeyRes.degraded, 'no-key');
  assert.equal(noKeyRes.holdout.passed, true);
  assert.equal(noKeyRes.evolutionMeta.stage, 'verified');

  // 3) Graceful offline degradation when llmCompiler throws
  const offlineRes = await forgeSync.distillAndEvaluateT1({
    t0Draft: cleanDraft,
    holdoutEpisodes: episodes,
    llmCompiler: async () => { throw new Error('ECONNREFUSED network offline'); }
  });
  assert.equal(offlineRes.ok, true);
  assert.equal(offlineRes.degraded, 'offline');

  // 4) Passing T1 semantic compilation
  const t1Res = await forgeSync.distillAndEvaluateT1({
    t0Draft: cleanDraft,
    holdoutEpisodes: episodes,
    llmCompiler: async () => ({
      slug: 'clean-build-guard',
      name: 'Clean Build Guard T1',
      body: 'Distilled semantic guidance: run npm ci cleanly.'
    })
  });
  assert.equal(t1Res.ok, true);
  assert.equal(t1Res.degraded, null);
  assert.equal(t1Res.evolutionMeta.tier, 'T1');
  assert.equal(t1Res.evolutionMeta.qualityTier, 'T1-Semantic');
  assert.equal(t1Res.evolutionMeta.stage, 'verified');
});

test('unified sync bridge (bot-forge + evolution proposals) guarantees identical dual slots & managed persona block after interleaved rollback', async t => {
  const vaultRoot = mkTempDir(t);
  const stageDir = path.join(vaultRoot, 'stage');
  fs.mkdirSync(path.join(stageDir, 'runtime-skills', 'bot_unified', 'forge-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(stageDir, 'runtime-skills', 'bot_unified', 'forge-skill', 'SKILL.md'),
    '---\nname: forge-skill\ndescription: Forge capability\n---\n\nForge instructions.\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(stageDir, 'staged-bots-patch.json'),
    JSON.stringify({
      generatedAt: '2026-11-29T00:00:00Z',
      roleMappings: [
        {
          roleId: 'role_eng',
          roleName: 'Engineer',
          targetBotId: 'bot_unified',
          personaBlock: '## Managed Forge Block v1\n- Forge capability enabled',
          skillsPatch: [{ id: 'forge-skill', name: 'forge-skill', desc: 'Forge capability' }]
        }
      ]
    }),
    'utf8'
  );

  const initialBot = {
    id: 'bot_unified',
    name: 'Unified Bot',
    persona: 'User personal notes v1\n',
    skills: [{ id: 'manual-keep', slug: 'manual-keep', name: 'manual-keep', desc: 'Initial manual skill' }],
    attachedLocalSkills: [
      {
        slug: 'existing-attach',
        syncPolicy: 'pinned',
        pinnedName: 'existing-attach',
        pinnedDescription: 'Existing attached skill',
        pinnedBody: 'Existing attached body'
      }
    ]
  };
  writeBotsFile(vaultRoot, [initialBot]);

  // Step 1: Preview & Apply Bot-Forge unified sync (Tx 1)
  const preview1 = forgeSync.previewUnifiedSync({ bot: initialBot, vaultRoot, stageDir });
  assert.equal(preview1.ok, true);

  const tx1 = await forgeSync.applyUnifiedSync({
    vaultRoot,
    botId: 'bot_unified',
    txId: 'tx-unified-1',
    stageDir
  });
  assert.equal(tx1.status, 'COMMITTED');
  assert.equal(tx1.bot.skills.length, 2);
  assert.ok(tx1.bot.persona.includes('Managed Forge Block v1'));

  // Step 2: Apply Evolution Proposal (Tx 2: import evolution skill + update managed block)
  const managedParsed1 = core.parseManagedPersonaBlock(tx1.bot.persona);
  const prop2 = sync.buildEvolutionProposal({
    kind: 'import',
    assetId: 'evo-skill',
    botId: 'bot_unified',
    expectedManagedPersonaHash: managedParsed1.managedHash,
    skillPayload: {
      slug: 'evo-skill',
      name: 'evo-skill',
      description: 'Evolved skill',
      body: 'Evolved body v2'
    },
    personaBlock: '## Managed Evolution Block v2\n- Forge + Evolution active'
  });
  assert.equal(prop2.blocked, false);

  const tx2 = await forgeSync.applyUnifiedSync({
    vaultRoot,
    botId: 'bot_unified',
    txId: 'tx-unified-2',
    proposal: prop2,
    expectedPlanHash: prop2.planHash
  });
  assert.equal(tx2.status, 'COMMITTED');
  assert.equal(tx2.bot.attachedLocalSkills.length, 2);
  assert.ok(tx2.bot.persona.includes('Managed Evolution Block v2'));

  // User manually edits ONLY their unmanaged persona text outside markers!
  const botsMid = readBotsFile(vaultRoot);
  botsMid.bots[0].persona = botsMid.bots[0].persona.replace('User personal notes v1', 'User EDITED personal notes v2');
  writeBotsFile(vaultRoot, botsMid.bots);

  // Step 3: Interleaved rollback Tx 2 -> Tx 1
  const rb2 = await forgeSync.rollbackUnifiedSync({ vaultRoot, botId: 'bot_unified', txId: 'tx-unified-2' });
  assert.equal(rb2.ok, true);
  assert.equal(rb2.bot.skills.map(s => s.id).join(','), 'manual-keep,forge-skill');
  assert.equal(rb2.bot.attachedLocalSkills.map(a => a.slug).join(','), 'existing-attach');
  assert.ok(rb2.bot.persona.includes('Managed Forge Block v1'));
  assert.ok(rb2.bot.persona.includes('User EDITED personal notes v2'));

  const rb1 = await forgeSync.rollbackUnifiedSync({ vaultRoot, botId: 'bot_unified', txId: 'tx-unified-1' });
  assert.equal(rb1.ok, true);
  assert.deepEqual(rb1.bot.skills, initialBot.skills);
  assert.deepEqual(rb1.bot.attachedLocalSkills, initialBot.attachedLocalSkills);
  assert.equal(core.parseManagedPersonaBlock(rb1.bot.persona).hasBlock, false);
  assert.ok(rb1.bot.persona.includes('User EDITED personal notes v2'));

  const liveSkillsPath = path.join(vaultRoot, 'runtime-skills', 'bot_unified');
  assert.equal(fs.existsSync(path.join(liveSkillsPath, 'manual-keep', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(liveSkillsPath, 'existing-attach', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(liveSkillsPath, 'evo-skill')), false);
  assert.equal(fs.existsSync(path.join(liveSkillsPath, 'forge-skill')), false);

  const timeline = cpFs.readEvolutionTimeline(vaultRoot, 'bot_unified', 20);
  assert.ok(timeline.some(e => e.txId === 'tx-unified-1' && e.status === 'COMMITTED'));
  assert.ok(timeline.some(e => e.txId === 'tx-unified-2' && e.status === 'ROLLED_BACK'));
  assert.ok(timeline.some(e => e.txId === 'tx-unified-1' && e.status === 'ROLLED_BACK'));
});
