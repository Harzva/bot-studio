'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SYNTH_SCHEMA,
  synthesizeFromSessionContext,
  buildSelectiveMetaProfile,
  distillSessionT0,
} = require('../src/session-asset-synthesizer');
const { validateProfile, planImport } = require('../src/meta-profile');
const { detectSecretMaterial } = require('../src/control-plane-sync');
const { scanPayloadForLeaks } = require('../src/evolution-core');

function buildFixturePayload() {
  return {
    deviceName: 'TestHost-Mac /Users/alice/secret',
    projects: [
      {
        id: 'proj-alpha',
        name: 'Alpha Engine',
        workTags: ['工程开发', '测试验收'],
        recommendedStarterProfileId: 'engineering',
        summary: {
          manifests: ['package.json', 'Dockerfile'],
          scripts: ['test:e2e', 'build'],
        },
        metrics: {
          sessionCount: 18,
          mainSessions: 10,
          humanMeasuredSessions: 8,
          delegatedSessions: 5,
          automatedSessions: 3,
          t3Sessions: 2,
          activeAgents: [
            { runtime: 'codex', sessions: 12 },
            { runtime: 'claude', sessions: 6 },
          ],
        },
        sessionImportMode: 'resume',
      },
      {
        id: 'proj-paper',
        name: 'Paper Bench',
        workTags: ['论文科研'],
        recommendedStarterProfileId: 'research',
        summary: { manifests: ['pyproject.toml'] },
        metrics: {
          sessionCount: 6,
          mainSessions: 4,
          humanMeasuredSessions: 4,
          delegatedSessions: 2,
          automatedSessions: 0,
          activeAgents: [{ runtime: 'claude', sessions: 6 }],
        },
      },
    ],
    agentAnalytics: {
      codex: {
        runtime: 'codex',
        totalSessions: 25,
        composition: { main: 12, confirmedMain: 9, delegated: 6, automated: 4, importedT3: 2 },
        resumeReady: 9,
        readOnlyCount: 16,
        unmatchedSessions: 5,
        unmatchedTopDirs: ['/Users/alice/scratch/misc-notes', 'playground'],
      },
    },
    agentCapabilities: {
      agents: [
        {
          runtime: 'codex',
          isSharedPool: false,
          skills: [{ name: 'alpha-engine-规范', identity: { slug: 'codex-会话沉淀技能' } }],
          workflows: [{ name: 'codex-定时巡检流水线', identity: { slug: 'codex-定时巡检流水线' } }],
        },
      ],
      catalog: [
        {
          kind: 'skill',
          name: 'repo-check',
          description: 'Run verification sk-secret1234567890abcdef at /Users/alice/repo',
          shared: true,
          sharedPool: true,
          suggestedRoles: ['engineering', 'quality'],
          agents: [{ runtime: 'codex' }, { runtime: 'claude' }],
        },
      ],
    },
    discoveredBotSources: {
      sources: [
        {
          id: 'openbot',
          name: 'Bot Studio',
          candidates: [
            {
              id: 'ob-1',
              name: '主线工程助手',
              sourceId: 'openbot',
              sourceName: 'Bot Studio',
              vaultName: 'Bot Studio 主资料库',
              avatar: 'pal-watermelon',
              executorId: 'codex',
              skillCount: 4,
              description: 'Manage codebase Bearer secret_token_12345 in /Users/alice/code',
            },
          ],
        },
      ],
    },
  };
}

test('synthesizeFromSessionContext supports skill, workflow, and bot across agent, project, and session-bucket scopes', () => {
  const payload = buildFixturePayload();

  // 1) agent + skill (with slug collision avoidance against codex-会话沉淀技能)
  const agentSkill = synthesizeFromSessionContext({
    targetType: 'skill',
    scopeKind: 'agent',
    runtime: 'codex',
    payload,
  });
  assert.equal(agentSkill.schemaVersion, SYNTH_SCHEMA);
  assert.equal(agentSkill.kind, 'skill');
  assert.equal(agentSkill.scopeKind, 'agent');
  assert.equal(agentSkill.targetRuntime, 'codex');
  assert.equal(agentSkill.slug, 'codex-会话沉淀技能-sop');
  assert.equal(agentSkill.filename, 'codex-会话沉淀技能-sop/SKILL.md');
  assert.match(agentSkill.canonicalHash, /^[0-9a-f]{64}$/);
  assert.equal(agentSkill.safety.safe, true);
  assert.equal(agentSkill.syncProposalAction.type, 'promote-to-shared-pool');
  assert.ok(agentSkill.evidence.some(e => e.includes('Alpha Engine')));
  assert.ok(agentSkill.evidence.some(e => e.includes('package.json')));
  assert.ok(agentSkill.reusableSkills.some(r => r.slug === 'repo-check'));
  assert.doesNotMatch(JSON.stringify(agentSkill), /sk-secret1234567890abcdef|\/Users\/alice/);

  // 2) session-bucket (:automated) + workflow -> produces non-empty schedule & avoids existing workflow slug
  const autoWf = synthesizeFromSessionContext({
    targetType: 'workflow',
    scopeKind: 'session-bucket',
    bucketKey: 'codex:automated',
    payload,
  });
  assert.equal(autoWf.kind, 'workflow');
  assert.equal(autoWf.slug, 'codex-定时巡检流水线-sop');
  assert.match(autoWf.schedule, /^RRULE:/);
  assert.match(autoWf.content, /阶段 1/);
  assert.equal(autoWf.safety.safe, true);

  // 3) project + bot -> produces valid openbot.meta-profile/1 passing validateProfile & planImport
  const projBot = synthesizeFromSessionContext({
    targetType: 'bot',
    scopeKind: 'project',
    projectId: 'proj-alpha',
    payload,
  });
  assert.equal(projBot.kind, 'bot');
  assert.equal(projBot.filename, `${projBot.slug}-meta-profile.json`);
  assert.ok(projBot.botDraft.name.length <= 40);
  assert.ok(projBot.botDraft.persona.length <= 1000);
  assert.deepEqual(projBot.botDraft.boundProjectIds, ['proj-alpha']);
  assert.equal(projBot.botDraft.attachedLocalSkills[0].syncPolicy, 'pinned');
  assert.equal(validateProfile(projBot.metaProfile).ok, true);
  assert.equal(planImport(projBot.metaProfile, { bots: [], primaryBotId: null }, { profiles: [] }).ok, true);
  assert.equal(detectSecretMaterial(projBot.content).safe, true);

  // 4) session-bucket (:unmatched, :resume, :t3) + project + workflow/skill without schedule
  const unmatchedSkill = synthesizeFromSessionContext({
    targetType: 'skill',
    scopeKind: 'session-bucket',
    bucketKey: ':unmatched',
    runtime: 'codex',
    payload,
  });
  assert.equal(unmatchedSkill.safety.safe, true);
  assert.doesNotMatch(unmatchedSkill.content, /\/Users\/alice/);

  const paperWf = synthesizeFromSessionContext({
    targetType: 'workflow',
    scopeKind: 'project',
    projectId: 'proj-paper',
    payload,
  });
  assert.equal(paperWf.schedule, '');
  assert.ok(paperWf.suggestedRoles.includes('research'));
});

test('buildSelectiveMetaProfile handles empty selection and builds validated least-privilege metaProfile', () => {
  const payload = buildFixturePayload();

  // Empty selection returns structured EMPTY_SELECTION error
  const empty = buildSelectiveMetaProfile({ payload });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'EMPTY_SELECTION');

  // Combined selective export: external BOT + project + starter role + generated BOT
  const synthBot = synthesizeFromSessionContext({
    targetType: 'bot',
    scopeKind: 'agent',
    runtime: 'codex',
    customName: 'Custom Distilled Helper',
    payload,
  });

  const built = buildSelectiveMetaProfile({
    vaultName: '新设备精选资料库',
    selectedProjectIds: ['proj-alpha', 'proj-paper'],
    selectedAgentRuntimes: ['codex', 'claude'],
    selectedExternalBots: ['openbot:ob-1'],
    selectedStarterProfileIds: ['quality'],
    generatedBots: [synthBot],
    payload,
  });

  assert.equal(built.ok, true);
  assert.match(built.filename, /-meta-profile\.json$/);
  assert.equal(built.selectionSummary.botCount, 5);
  assert.equal(built.selectionSummary.projectCount, 2);
  assert.equal(built.selectionSummary.externalBotCount, 1);
  assert.equal(built.selectionSummary.generatedBotCount, 1);

  const mp = built.metaProfile;
  assert.equal(validateProfile(mp).ok, true);
  const importPlan = planImport(mp, { bots: [], primaryBotId: null }, { profiles: [] });
  assert.equal(importPlan.ok, true);
  assert.equal(importPlan.report.counts.bots, 5);

  // Security & least-privilege checks
  const serialized = JSON.stringify(mp);
  assert.doesNotMatch(serialized, /sk-secret1234567890abcdef|secret_token_12345|\/Users\/alice/);
  for (const b of mp.bots) {
    assert.equal(b.toolsEnabled, false);
    assert.equal(b.containerEnabled, false);
    assert.match(b.id, /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/);
  }
  assert.equal(mp.profiles[0].baseUrl, '');

  // Agent-only fallback selection synthesizes BOTs cleanly
  const agentOnly = buildSelectiveMetaProfile({
    selectedAgentRuntimes: ['codex'],
    payload,
  });
  assert.equal(agentOnly.ok, true);
  assert.equal(validateProfile(agentOnly.metaProfile).ok, true);
});

test('distillSessionT0 produces pointer-only evidenceRefs, Carbon 5 features, zero PII, and supports bounded budget', () => {
  const res = distillSessionT0({
    scope: { projectIds: ['proj-alpha'], agentIds: ['codex'] },
    sessions: [
      { id: 'sess-1', agentId: 'codex', turns: 6, updatedAtMs: 1764400000000 },
      { id: 'sess-2', agentId: 'codex', turns: 4, updatedAtMs: 1764400100000 },
    ],
    episodes: [
      {
        id: 'ep-1',
        sessionId: 'sess-1',
        agentId: 'codex',
        steps: [
          { cmd: 'API_KEY=sk-secret1234567890abcdef /Users/alice/bin/node --test /Users/alice/test/a.test.js', exitCode: 1, errorCode: 'ENOENT' },
          { cmd: 'node --test /Users/alice/test/a.test.js', exitCode: 1, errorCode: 'ENOENT' },
          { cmd: 'node --test /Users/alice/test/a.test.js', exitCode: 0 },
        ],
      },
      {
        id: 'ep-2',
        sessionId: 'sess-2',
        agentId: 'codex',
        steps: [{ cmd: 'rg "x" /Users/alice/src', exitCode: 1 }, { cmd: 'npm test', exitCode: 0 }],
      },
    ],
    repoContext: {
      manifests: ['package.json'],
      languages: ['javascript'],
      packageManager: 'npm',
      testFrameworks: ['node:test'],
      hasGit: true,
      runtime: 'codex',
    },
    assetKind: 'skill',
    targetAssetId: 'alpha-t0-guard',
  });

  assert.equal(res.ok, true);
  assert.equal(res.budgetTruncated, false);
  assert.equal(res.evolutionMeta.tier, 'T0');
  assert.equal(res.evolutionMeta.stage, 'draft');
  assert.equal(res.evolutionMeta.qualityTier, 'T0-Deterministic');
  assert.equal(res.funnel.rawSessions, 2);
  assert.ok(res.funnel.l1Patterns >= 2);
  assert.ok(res.evidenceRefs.length >= 2);
  for (const ref of res.evidenceRefs) {
    assert.match(ref.snippetHash, /^[a-f0-9]{64}$/);
    assert.equal(Object.hasOwn(ref, 'raw'), false);
    assert.equal(Object.hasOwn(ref, 'body'), false);
  }
  assert.ok(res.features.boundaryTrapSignatures.some(t => t.trapCode === 'ENOENT'));
  assert.ok(res.candidateContract.activationTrigger);
  assert.ok(res.candidateContract.guardSignature);
  assert.equal(scanPayloadForLeaks(res).ok, true);
  assert.doesNotMatch(JSON.stringify(res), /alice|sk-secret1234567890abcdef/);
});
