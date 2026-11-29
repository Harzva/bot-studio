'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const core = require('../src/evolution-core');

test('evolution-core.js has zero fs, network, or mutable global state', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'evolution-core.js'), 'utf8');
  assert.doesNotMatch(src, /require\(['"](?:node:)?(?:fs|http|https|net|child_process)/);
  assert.deepEqual(core.EVOLUTION_STAGES, {
    DRAFT: 'draft',
    VERIFIED: 'verified',
    MANAGED: 'managed',
    DRIFTED: 'drifted',
  });
});

test('normalizeEvolutionMeta, deriveStage, and formatThreeSecondMetricBar render 3+1 user-facing states', () => {
  const draft = core.normalizeEvolutionMeta({ funnel: { rawSessions: 12, l1Patterns: 4, l2Rules: 1 } });
  assert.equal(draft.stage, 'draft');
  assert.equal(draft.qualityTier, 'T0-Deterministic');
  assert.equal(core.formatThreeSecondMetricBar(draft).pillLabel, '草案 · 本地');

  const verified = core.normalizeEvolutionMeta({
    tier: 'T1',
    version: 1,
    funnel: { rawSessions: 20, l1Patterns: 6, l2Rules: 2 },
    holdout: { status: 'passed', passed: true, contrastHits: 4, frictionCount: 5, coverageRate: 0.8, lift: 3.2 },
  });
  assert.equal(verified.stage, 'verified');
  assert.equal(verified.qualityTier, 'T1-Semantic');
  const barV = core.formatThreeSecondMetricBar(verified);
  assert.equal(barV.pillLabel, '已验 · 80%');
  assert.equal(barV.primaryCtaLabel, '导入并纳管');
  assert.match(barV.compactSummary, /漏斗 20 会话 → 6 证据/);

  assert.equal(core.deriveStage({ managedMode: 'manual' }, null), 'managed');
  assert.equal(core.formatThreeSecondMetricBar({ stage: 'managed' }).pillLabel, '已纳管');
  assert.equal(core.deriveStage({ stage: 'managed' }, 'drifted'), 'drifted');
  assert.equal(core.formatThreeSecondMetricBar({ stage: 'drifted' }).pillLabel, '待对齐');
});

test('scanPayloadForLeaks enforces 3-layer whitelist, anti-false-positive PII, and credential/entropy blocking', () => {
  const validPayload = {
    snippetHash: 'a'.repeat(64),
    updatedAt: '2026-11-29T12:00:00Z',
    createdTime: 1764400000000,
    sessionId: 'sess-001',
    txId: 'tx_12345',
    turnIndex: 4,
    lineRef: 'L12',
    version: 1,
    slug: 'safe-skill-slug',
    ruleType: 'guard',
    safeNote: 'Contact foo@example.com or ci@users.noreply.github.com in /Users/user/project or /home/runner/work',
    camelCaseVarName: 'myLongCamelCaseIdentifierNameForTesting',
    snakeCaseVarName: 'my_long_snake_case_identifier_name_test',
    chineseProse: '基于真实会话上下文沉淀的实操指南，确认当前工作目录与分支状态后实施最小改动。',
    schedule: 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA;BYHOUR=9;BYMINUTE=0',
  };
  assert.deepEqual(core.scanPayloadForLeaks(validPayload), { ok: true, findings: [] });

  // Layer 2: real PII & real user path
  assert.equal(core.scanPayloadForLeaks({ msg: 'call 13812345678 now' }).ok, false);
  assert.equal(core.scanPayloadForLeaks({ msg: 'phone +1-415-555-0199' }).ok, false);
  assert.equal(core.scanPayloadForLeaks({ msg: 'mail alice@company.io' }).ok, false);
  assert.equal(core.scanPayloadForLeaks({ msg: 'dir /Users/alice/secret/file' }).ok, false);
  assert.equal(core.scanPayloadForLeaks({ msg: 'dir C:\\Users\\bob\\docs' }).ok, false);

  // Layer 3: low-entropy credentials, strong prefixes, high-entropy unknown strings
  assert.equal(core.scanPayloadForLeaks({ msg: 'https://alice:hunter2@git.internal/repo' }).ok, false);
  assert.equal(core.scanPayloadForLeaks({ msg: 'password=my_secret_pw' }).ok, false);
  assert.equal(core.scanPayloadForLeaks({ msg: 'sk-ant-1234567890abcdef' }).ok, false);
  assert.equal(core.scanPayloadForLeaks({ msg: 'ghp_1234567890abcdef1234' }).ok, false);
  assert.equal(core.scanPayloadForLeaks({ msg: 'unknown_blob xK9$mP2qR7vZ4wL8nB3cF6yT1jH5' }).ok, false);
});

test('skeletonizeCommand & extractStructuredFeatures collapse paths/PII and emit Carbon 5-category features', () => {
  const sk = core.skeletonizeCommand('API_KEY=secret /Users/alice/bin/node --test ./test/app.test.js');
  assert.equal(sk, '<ENV>=<VAL> node --test <REL_PATH:js>');
  assert.equal(sk.includes('alice'), false);
  assert.equal(sk.includes('secret'), false);

  const episodes = [
    {
      id: 'ep1',
      steps: [
        { cmd: 'rg "foo" /Users/alice/src', exitCode: 1 },
        { cmd: 'rg "bar" /Users/alice/src', exitCode: 1 },
        { cmd: 'rg "baz" /Users/alice/src', exitCode: 0 },
        { cmd: 'node --test /Users/alice/test/a.test.js', exitCode: 1, errorCode: 'ENOENT' },
        { cmd: 'node --test /Users/alice/test/a.test.js', exitCode: 1, errorCode: 'ENOENT' },
        { cmd: 'mkdir -p /Users/alice/tmp && node --test /Users/alice/test/a.test.js', exitCode: 0 },
      ],
    },
  ];

  const features = core.extractStructuredFeatures(episodes, {
    manifests: ['package.json'],
    languages: ['javascript'],
    packageManager: 'npm',
    testFrameworks: ['node:test'],
    hasGit: true,
    runtime: 'codex',
  });

  assert.ok(features.actionDeltaPairs.length >= 1);
  assert.equal(features.repoEnvProfile.packageManager, 'npm');
  assert.ok(features.compilerThrashSignatures.some(t => t.repeatCount >= 2));
  assert.ok(features.redundantDiscoveryChains.length >= 1);
  assert.ok(features.boundaryTrapSignatures.some(t => t.trapCode === 'ENOENT'));
  assert.equal(core.scanPayloadForLeaks(features).ok, true);
});

test('partitionEpisodes excludes rg/grep/diff exit=1 and normal TDD red-green from friction', () => {
  const result = core.partitionEpisodes([
    { id: 'search-ok', steps: [{ cmd: 'rg "missing" src/', exitCode: 1 }, { cmd: 'diff a.txt b.txt', exitCode: 1 }] },
    { id: 'tdd-ok', steps: [{ cmd: 'npm test', exitCode: 1 }, { cmd: 'npm test', exitCode: 0 }] },
    { id: 'retry-fric', steps: [{ cmd: 'npm run build', exitCode: 1 }, { cmd: 'npm run build', exitCode: 1 }] },
    { id: 'trap-fric', steps: [{ cmd: 'node app.js', exitCode: 1, errorCode: 'EACCES' }] },
    { id: 'rollback-fric', userRollback: true, steps: [{ cmd: 'git reset --hard', exitCode: 0 }] },
    { id: 'ambig', steps: [] },
  ]);

  assert.deepEqual(result.smooth.map(e => e.id), ['search-ok', 'tdd-ok']);
  assert.deepEqual(result.friction.map(e => e.id), ['retry-fric', 'trap-fric', 'rollback-fric']);
  assert.deepEqual(result.ambiguous.map(e => e.id), ['ambig']);
});

test('splitTemporalHoldout enforces N < 5 threshold and chronological ordering', () => {
  const small = core.splitTemporalHoldout([{ id: 1, updatedAtMs: 10 }, { id: 2, updatedAtMs: 20 }]);
  assert.equal(small.sufficient, false);
  assert.equal(small.holdoutSessions.length, 0);

  const sessions = [
    { id: 's5', updatedAtMs: 500 },
    { id: 's1', updatedAtMs: 100 },
    { id: 's3', updatedAtMs: 300 },
    { id: 's2', updatedAtMs: 200 },
    { id: 's4', updatedAtMs: 400 },
  ];
  const split = core.splitTemporalHoldout(sessions, 0.2);
  assert.equal(split.sufficient, true);
  assert.deepEqual(split.trainSessions.map(s => s.id), ['s1', 's2', 's3', 's4']);
  assert.deepEqual(split.holdoutSessions.map(s => s.id), ['s5']);
});

test('evaluateHoldoutContract enforces small-sample guard, counterfactual contrast, zero FPR, specificity, and token budget', () => {
  const makeFric = (id, preTag, failTrap, recCmd) => ({
    id,
    outcome: 'friction',
    preContext: { skeleton: 'npm run build', tag: preTag },
    failedAttempt: { skeleton: 'npm run build', trapCode: failTrap },
    recoveryAttempt: { skeleton: recCmd, trapCode: 'NONE' },
  });
  const makeSmooth = (id, preTag, cmd) => ({
    id,
    outcome: 'smooth',
    preContext: { skeleton: cmd, tag: preTag },
    attempt: { skeleton: cmd, trapCode: 'NONE' },
  });

  // 1) Small sample guard
  const smallRes = core.evaluateHoldoutContract(
    { activationTrigger: 'build', guardSignature: { trapCode: 'ENOENT' }, skillTokens: 200 },
    [makeFric('f1', 'build', 'ENOENT', 'npm ci'), makeSmooth('s1', 'test', 'node --test')]
  );
  assert.equal(smallRes.passed, false);
  assert.equal(smallRes.status, 'insufficient_holdout');

  const holdoutEpisodes = [
    makeFric('f1', 'docker-build', 'ENV_MISSING', 'cp .env.example .env'),
    makeFric('f2', 'docker-build', 'ENV_MISSING', 'cp .env.example .env'),
    makeFric('f3', 'docker-build', 'ENV_MISSING', 'cp .env.example .env'),
    makeFric('f4', 'lint-check', 'LINT_ERR', 'npm run lint --fix'),
    ...Array.from({ length: 12 }, (_, i) => makeSmooth(`s${i}`, i === 0 ? 'docker-build' : 'unit-test', i === 0 ? 'npm run build' : 'node --test')),
  ];

  // 2) Targeted rule passes all 4 inequalities
  const goodContract = {
    activationTrigger: { pattern: 'docker-build' },
    guardSignature: { trapCode: 'ENV_MISSING' },
    skillTokens: 400,
  };
  const goodRes = core.evaluateHoldoutContract(goodContract, holdoutEpisodes);
  assert.equal(goodRes.passed, true);
  assert.equal(goodRes.status, 'passed');
  assert.equal(goodRes.contrastHits, 3);
  assert.equal(goodRes.fpr, 0);
  assert.ok(goodRes.pSmoothAct <= 0.25);
  assert.ok(goodRes.lift >= 1.8);
  assert.ok(goodRes.amortizedTokens <= 250);

  // 3) Broad rule matching recoveryAttempt has coverage zeroed and fails
  const broadRes = core.evaluateHoldoutContract(
    { activationTrigger: '.*', guardSignature: '.*', skillTokens: 400 },
    holdoutEpisodes
  );
  assert.equal(broadRes.passed, false);
  assert.equal(broadRes.contrastHits, 0);
  assert.equal(broadRes.checks.contrastPassed, false);
  assert.equal(broadRes.checks.fprPassed, false);

  // 4) Over-budget token tax fails
  const heavyRes = core.evaluateHoldoutContract(
    { ...goodContract, skillTokens: 1600 },
    holdoutEpisodes
  );
  assert.equal(heavyRes.passed, false);
  assert.equal(heavyRes.checks.tokenPassed, false);
});

test('parseManagedPersonaBlock & replaceManagedPersonaBlock preserve user edits and reject corrupted/stale blocks', () => {
  const initialUserPersona = 'User intro line.\n\nUser footer notes.\n';
  const r1 = core.replaceManagedPersonaBlock(initialUserPersona, {
    newContent: 'Managed skill v1\nLine 2',
    txId: 'tx-001',
  });
  assert.equal(r1.ok, true);
  assert.match(r1.persona, /User intro line\./);
  assert.match(r1.persona, /User footer notes\./);
  assert.match(r1.persona, /\[BOT-FORGE:START hash="[a-f0-9]{64}" tx="tx-001"\]/);

  const parsed = core.parseManagedPersonaBlock(r1.persona);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.hasBlock, true);
  assert.equal(parsed.managedHash, r1.managedHash);
  assert.equal(parsed.txId, 'tx-001');

  // Stale hash rejected
  const stale = core.replaceManagedPersonaBlock(r1.persona, {
    expectedManagedHash: '0'.repeat(64),
    newContent: 'Managed v2',
    txId: 'tx-002',
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'ERR_MANAGED_HASH_MISMATCH');

  // Matching hash succeeds and preserves user sections
  const r2 = core.replaceManagedPersonaBlock(r1.persona, {
    expectedManagedHash: r1.managedHash,
    newContent: 'Managed skill v2',
    txId: 'tx-002',
  });
  assert.equal(r2.ok, true);
  assert.match(r2.persona, /User intro line\./);
  assert.match(r2.persona, /Managed skill v2/);

  // Corrupted duplicate or reversed markers fail closed
  const corrupted = '<!-- [BOT-FORGE:END] -->\n<!-- [BOT-FORGE:START hash="x" tx="1"] -->';
  assert.equal(core.parseManagedPersonaBlock(corrupted).code, 'ERR_MANAGED_MARKER_CORRUPTED');
  assert.equal(
    core.replaceManagedPersonaBlock('<!-- [BOT-FORGE:START hash="a" tx="1"] -->', { newContent: 'x', txId: '2' }).code,
    'ERR_MANAGED_MARKER_CORRUPTED'
  );
});

test('pickStarterScope selects Top 2 active Agents and Top 5 active Projects within 14 days', () => {
  const nowMs = Date.UTC(2026, 10, 29, 12, 0, 0);
  const recentMs = nowMs - 2 * 86400 * 1000;
  const oldMs = nowMs - 30 * 86400 * 1000;

  const picked = core.pickStarterScope({
    agentAnalytics: {
      codex: { runtime: 'codex', recent14d: 30, totalSessions: 50 },
      claude: { runtime: 'claude', recent14d: 18, totalSessions: 20 },
      gemini: { runtime: 'gemini', recent14d: 3, totalSessions: 5 },
    },
    projects: [
      { id: 'p-excluded', tier: '不建议单独导入', main: 100, latestMs: recentMs },
      { id: 'p-1', tier: '优先导入', main: 10, recent: 8, latestMs: recentMs },
      { id: 'p-2', tier: '优先导入', main: 8, recent: 6, latestMs: recentMs },
      { id: 'p-3', tier: '按需导入', main: 5, recent: 4, latestMs: recentMs },
      { id: 'p-4', tier: '按需导入', main: 4, recent: 3, latestMs: recentMs },
      { id: 'p-5', tier: '按需导入', main: 3, recent: 2, latestMs: recentMs },
      { id: 'p-6-old', tier: '优先导入', main: 50, recent: 0, latestMs: oldMs },
    ],
  }, { nowMs });

  assert.deepEqual(picked.agentIds, ['codex', 'claude']);
  assert.deepEqual(picked.projectIds, ['p-1', 'p-2', 'p-3', 'p-4', 'p-5']);
  assert.equal(picked.windowDays, 14);
});
