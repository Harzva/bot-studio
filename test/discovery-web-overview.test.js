'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');
const {
  DiscoveryOverviewServer,
  reportPreview,
  renderDiscoveryOverviewHtml,
} = require('../src/discovery-web-overview');
const { starterProfiles } = require('../src/discovery-starter-profiles');

const chrome = process.env.DISCOVERY_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function basePayload() {
  return {
    scanId: 'scan_evo_01',
    spaceId: 'personal',
    scopeRevision: 1,
    vaultName: '新资料库',
    deviceName: 'test-mac',
    generatedAt: '2026-11-29T12:00:00Z',
    bots: [],
    starterProfiles,
    projects: [
      {
        id: 'proj-alpha',
        name: 'Alpha Repo',
        type: 'software',
        status: 'new',
        canonicalPath: '/fixture/alpha',
        roots: [{ path: '/fixture/alpha', name: 'Alpha Repo', status: 'ready', existingProjects: [] }],
        recommendedStarterProfileId: 'engineering',
        summary: { canonicalPath: '/fixture/alpha', gitBranch: 'main', manifests: ['package.json'], topEntries: ['src'] },
        priority: { score: 88, tier: 'high', reasons: ['活跃会话'] },
        metrics: {
          sessionCount: 12,
          agentCount: 2,
          activeAgents: [
            { runtime: 'codex', label: 'Codex', sessions: 9, mainSessions: 7 },
            { runtime: 'claude', label: 'Claude Code', sessions: 3, mainSessions: 3 },
          ],
          lastActiveAt: 1_730_000_000_000,
          tokenTotal: 4200,
          tokenStatus: 'measured',
          humanInterventions: 8,
        },
      },
    ],
    agentAnalytics: {
      codex: {
        runtime: 'codex',
        name: 'Codex',
        totalSessions: 12,
        matchedSessions: 9,
        unmatchedSessions: 3,
        unmatchedDirCount: 1,
        unmatchedTopDirs: [{ label: 'work/demo', count: 3, exists: true }],
        composition: { main: 8, confirmedMain: 7, delegated: 2, automated: 2, unknown: 0, importedT3: 0 },
        resumeReady: 7,
        readOnlyCount: 2,
        recent30d: 9,
        latestMs: 1_730_000_000_000,
        tokenTotal: 3200,
        tokenStatus: 'measured',
        userInputs: 16,
        userStatus: 'measured',
      },
    },
    machineSummary: { totalReadableSessions: 12, matchedSessions: 9, unmatchedSessions: 3, unmatchedDirCount: 1, multiAgentProjectCount: 1 },
    agentCapabilities: {
      summary: {
        agentCount: 2, agentsWithSkills: 2, agentsWithWorkflows: 0, uniqueSkillCount: 1, sharedSkillCount: 1,
        workflowCount: 0, ruleAndSubagentCount: 0, mcpAndPluginCount: 0, driftCount: 1, sharedLiveCount: 0, replicatedSyncedCount: 0,
      },
      agents: [
        { runtime: 'codex', name: 'Codex', isSharedPool: false, accounts: [], counts: { skills: 1, workflows: 0, rules: 0, subagents: 0, mcpServers: 0, plugins: 0 }, skills: [{ name: 'drifted-rule', kind: 'skill' }], workflows: [], rules: [], subagents: [], mcpServers: [], plugins: [] },
      ],
      catalog: [
        {
          name: 'drifted-rule',
          kind: 'skill',
          kindLabel: 'Skill',
          description: '跨 Agent 漂移样例',
          agents: [{ runtime: 'codex', name: 'Codex' }, { runtime: 'claude', name: 'Claude Code' }],
          agentNames: ['Codex', 'Claude Code'],
          projects: [],
          shared: true,
          scope: 'shared',
          syncTopology: 'drifted',
          canonicalHash: 'aaaa1111bbbb2222',
          variants: [
            { runtime: 'codex', name: 'drifted-rule', accounts: [], origin: 'user', sharedLink: false, canonicalHash: 'aaaa1111bbbb2222' },
            { runtime: 'claude', name: 'drifted-rule', accounts: [], origin: 'user', sharedLink: false, canonicalHash: 'cccc3333dddd4444' },
          ],
          diffSummary: { changed: true, frontmatterChanged: false, bodyChanged: true, addedLines: 1, removedLines: 1, previewLines: ['- old', '+ new'] },
        },
      ],
      byProject: {},
    },
  };
}

test('reportPreview sanitizes evolution payload and legacy snapshots without evolution render cleanly', {
  skip: !fs.existsSync(chrome) && 'Set DISCOVERY_TEST_CHROME to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const payload = basePayload();
  payload.evolution = {
    starterScope: { projectIds: ['proj-alpha'], agentIds: ['codex'], sessionIds: [] },
    hasManagedAssets: false,
    keyConfigured: false,
    assets: [
      {
        id: 'asset-safe-1',
        slug: 'safe-rule',
        kind: 'skill',
        title: '安全校验技能',
        description: '来自 /Users/alice/secret sk-ant-secret1234567890 的规则',
        content: '---\nname: safe-rule\n---\n# Body sk-proj-secret1234567890 /Users/alice/repo\n',
        canonicalHash: '0123456789abcdef',
        evolutionMeta: {
          stage: 'draft',
          tier: 'T0',
          version: 0,
          funnel: { rawSessions: 12, l1Patterns: 3, l2Rules: 1 },
          evidenceRefs: [{ sessionId: 'sess-1', agentId: 'codex', turnRange: '2-4', snippetHash: 'abcd1234', lineRef: 'L10' }],
        },
      },
    ],
  };

  const preview = reportPreview(payload, { staticSnapshot: true });
  const evoJson = JSON.stringify(preview.evolution);
  assert.doesNotMatch(evoJson, /\/Users\/alice|sk-ant-secret|sk-proj-secret/);
  assert.equal(preview.evolution.assets[0].evolutionMeta.evidenceRefs[0].sessionId, 'sess-1');

  // Verify agentCapabilities strips raw /Users/<name>/ paths before export (Defect #5)
  const pathPayload = basePayload();
  pathPayload.agentCapabilities.agents[0].workflows = [
    { name: '/Users/mac/private-scripts/daily.sh', kind: 'workflow', description: 'Run /Users/mac/repo/job.js' },
  ];
  pathPayload.agentCapabilities.catalog.push({
    name: '/Users/mac/private-scripts/daily.sh',
    kind: 'workflow',
    kindLabel: 'Workflow',
    description: 'Run /Users/mac/repo/job.js',
    agents: [{ runtime: 'codex', name: 'Codex' }],
    agentNames: ['Codex'],
    projects: [],
    shared: false,
    scope: 'agent-only',
    variants: [{ runtime: 'codex', name: '/Users/mac/private-scripts/daily.sh', accounts: [], origin: 'user', sharedLink: false, canonicalHash: 'abcd1234' }],
  });
  const capPreview = reportPreview(pathPayload, { staticSnapshot: true });
  const { scanPayloadForLeaks } = require('../src/evolution-core');
  assert.doesNotMatch(JSON.stringify(capPreview.agentCapabilities), /\/Users\/mac/);
  assert.equal(scanPayloadForLeaks(capPreview.agentCapabilities).ok, true);

  // Legacy snapshot without evolution field
  const legacyPayload = basePayload();
  delete legacyPayload.evolution;
  const legacyHtml = renderDiscoveryOverviewHtml({ payload: legacyPayload, staticSnapshot: true });
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.setContent(legacyHtml);
  await page.locator('#btn-view-sessions').click();
  assert.equal(await page.locator('#session-evolution-workbench .ev-card').count() >= 1, true);
  assert.deepEqual(errors, []);
});

test('DiscoveryOverviewServer protects and handles /api/evolution/distill, /api/evolution/propose, /api/evolution/timeline, /api/control-plane/apply, and /api/control-plane/rollback', async t => {
  const payload = basePayload();
  let applyCalls = [];
  let rollbackCalls = [];
  const server = new DiscoveryOverviewServer({
    getPreview: () => payload,
    onImport: () => ({ projects: [] }),
    onControlPlaneApply: body => {
      applyCalls.push(body);
      return { ok: true, txId: 'tx-100', committed: true };
    },
    onControlPlaneRollback: body => {
      rollbackCalls.push(body);
      return { ok: true, receipt: { txId: body.txId || 'tx-100', status: 'rolled_back' } };
    },
    onEvolutionTimeline: ({ assetId }) => ({
      ok: true,
      events: [{ txId: 'tx-100', assetId: assetId || 'drifted-rule', botId: 'studio-default-bot', action: 'apply', timestamp: '2026-11-29T12:00:00Z' }],
    }),
  });
  t.after(() => server.close());

  const url = new URL(await server.overviewUrl());
  const token = url.searchParams.get('token');
  const base = url.origin;

  for (const ep of ['/api/evolution/distill', '/api/evolution/propose', '/api/control-plane/apply', '/api/control-plane/rollback']) {
    const bad = await fetch(`${base}${ep}?token=wrong`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: '{}',
    });
    assert.equal(bad.status, 403, `expected 403 for ${ep}`);
  }
  assert.equal((await fetch(`${base}/api/evolution/timeline?token=wrong`)).status, 403);

  const tlRes = await fetch(`${base}/api/evolution/timeline?assetId=drifted-rule&limit=5&token=${encodeURIComponent(token)}`);
  assert.equal(tlRes.status, 200);
  assert.equal((await tlRes.json()).events[0].txId, 'tx-100');

  const badRb = await fetch(`${base}/api/control-plane/rollback?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: '{}',
  });
  assert.equal(badRb.status, 400);
  assert.equal((await badRb.json()).code, 'INVALID_ROLLBACK_INPUT');

  const okRb = await fetch(`${base}/api/control-plane/rollback?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ txId: 'tx-100', botId: 'studio-default-bot', evolution: true }),
  });
  assert.equal(okRb.status, 200);
  assert.equal(rollbackCalls.length, 1);

  const distillRes = await fetch(`${base}/api/evolution/distill?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ scope: { projectIds: ['proj-alpha'], agentIds: ['codex'], sessionIds: [] }, mode: 't0' }),
  });
  assert.equal(distillRes.status, 200);
  const distillJson = await distillRes.json();
  assert.equal(distillJson.ok, true);
  assert.equal(distillJson.assets.length >= 1, true);

  for (const kind of ['import', 'promote-manual', 'evolution-upgrade', 'drift-resolve']) {
    const propRes = await fetch(`${base}/api/evolution/propose?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ kind, assetId: 'drifted-rule', driftStrategy: 'keep-managed' }),
    });
    assert.equal(propRes.status, 200);
    const propJson = await propRes.json();
    assert.equal(propJson.ok, true);
    assert.match(propJson.proposal.planHash, /^[0-9a-f]{64}$/);

    if (kind === 'import') {
      const tampered = await fetch(`${base}/api/control-plane/apply?token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ proposal: propJson.proposal, planHash: '0'.repeat(64) }),
      });
      assert.equal(tampered.status, 400);
      assert.equal((await tampered.json()).code, 'PLAN_HASH_MISMATCH');

      const okApply = await fetch(`${base}/api/control-plane/apply?token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ proposal: propJson.proposal, planHash: propJson.proposal.planHash }),
      });
      assert.equal(okApply.status, 200);
      assert.equal((await okApply.json()).txId, 'tx-100');
    }
  }
  assert.equal(applyCalls.length, 1);
});

test('3 micro-components (ColdStartStrip, EvolutionAssetCard, UnifiedProposalDrawer) and 5-view restraint pass desktop & 398x850 E2E', {
  skip: !fs.existsSync(chrome) && 'Set DISCOVERY_TEST_CHROME to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const payload = basePayload();
  const appliedOps = [];
  const rolledBackOps = [];
  let blockNextProposal = false;
  const server = new DiscoveryOverviewServer({
    getPreview: () => payload,
    onImport: () => ({ projects: [] }),
    onEvolutionDistill: ({ mode }) => ({
      ok: true,
      mode,
      degraded: mode === 't0' ? 'no-key' : null,
      assets: [
        {
          id: 'codex-alpha-skill',
          slug: 'codex-alpha-skill',
          kind: 'skill',
          title: 'Alpha 会话规范',
          description: '从 Codex 会话中提炼的工程检查规则',
          content: '---\nname: codex-alpha-skill\n---\n# Alpha Rule\n',
          canonicalHash: '1122334455667788',
          botId: 'bot-alpha',
          evolutionMeta: {
            stage: mode === 't1' ? 'verified' : 'draft',
            tier: mode === 't1' ? 'T1' : 'T0',
            version: mode === 't1' ? 1 : 0,
            funnel: { rawSessions: 12, l1Patterns: 4, l2Rules: 1 },
            evidenceRefs: [{ sessionId: 's-101', agentId: 'codex', turnRange: '3-7', snippetHash: 'abcdef12', lineRef: 'L12' }],
            holdout: mode === 't1' ? { status: 'passed', coverageRate: 0.88, fpr: 0, lift: 2.4, tokenTax: 95 } : null,
          },
        },
        {
          id: 'codex-alpha-bot',
          slug: 'codex-alpha-bot',
          kind: 'bot',
          title: 'Alpha 协作 BOT',
          description: '从高频会话提炼的专属协作助手',
          content: '{"schema":"openbot.meta-profile/1"}',
          canonicalHash: '8877665544332211',
          evolutionMeta: {
            stage: mode === 't1' ? 'verified' : 'draft',
            tier: mode === 't1' ? 'T1' : 'T0',
            version: mode === 't1' ? 1 : 0,
            funnel: { rawSessions: 12, l1Patterns: 2, l2Rules: 1 },
            evidenceRefs: [{ sessionId: 's-102', agentId: 'codex', turnRange: '1-4', snippetHash: 'fedcba98', lineRef: 'L5' }],
            holdout: mode === 't1' ? { status: 'passed', coverageRate: 0.9, fpr: 0, lift: 2.1, tokenTax: 80 } : null,
          },
        },
      ],
    }),
    onEvolutionPropose: body => {
      if (blockNextProposal) {
        return {
          ok: false,
          code: 'EVOLUTION_PROPOSAL_BLOCKED',
          message: '提案检测到 PII 泄漏，已拒绝签名',
          proposal: { blocked: true, blockReasons: ['pii_phone_detected'], planHash: null, actions: [] },
        };
      }
      return {
        ok: true,
        proposal: {
          schemaVersion: 'openbot.evolution-proposal/1',
          kind: body.kind,
          assetId: body.assetId,
          botId: body.botId || 'bot-alpha',
          planHash: 'a'.repeat(64),
          gateSummary: '密钥扫描已通过 · 仅写入 Bot Studio 资料库',
          safetyPromise: '仅写入 Bot Studio 资料库，不改动原工程与外部 BOT',
          actions: [{ type: 'upgrade-bot-pin', slug: body.assetId }],
        },
      };
    },
    onControlPlaneApply: body => {
      appliedOps.push(body);
      return { ok: true, receipt: { txId: 'tx-apply-1' }, timelineEvent: { txId: 'tx-apply-1', assetId: body.proposal.assetId, botId: 'bot-alpha', action: 'apply', timestamp: '2026-11-29T12:00:00Z' } };
    },
    onEvolutionTimeline: ({ assetId }) => ({
      ok: true,
      events: appliedOps.length ? [{ txId: 'tx-apply-1', assetId: assetId || 'codex-alpha-skill', botId: 'bot-alpha', action: 'apply', timestamp: '2026-11-29T12:00:00Z' }] : [],
    }),
    onControlPlaneRollback: body => {
      rolledBackOps.push(body);
      return { ok: true, receipt: { txId: body.txId || 'tx-apply-1', status: 'rolled_back' } };
    },
  });
  t.after(() => server.close());

  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(await server.overviewUrl());

  // 1. ColdStartStrip auto-expands on blank vault with reassuring copy + 1-click generate
  assert.equal(await page.locator('#cold-start-strip').isVisible(), true);
  assert.match(await page.locator('#cold-start-strip').innerText(), /已扫描本机资产（只读扫描，未修改任何原文件）/);
  await page.locator('#btn-cold-start-generate').click();

  // Warm amber degradation banner (no red error toast!) & switches to Session view workbench
  await page.locator('#cold-start-strip .ev-degraded-banner').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#cold-start-strip .ev-degraded-banner').isVisible(), true);
  await page.locator('#view-sessions').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#view-sessions').isVisible(), true);

  // 2. EvolutionAssetCard: single status pill (no stacked T0/T1/L1/L2 badges), 32px collapsible bar, 1fr auto action row
  const skillCard = page.locator('#session-evolution-workbench .ev-card[data-ev-asset-id="codex-alpha-skill"]');
  assert.match(await skillCard.locator('.ev-pill').innerText(), /草案 · 本地/);
  assert.equal(await skillCard.locator('.ev-pill').count(), 1);

  // Expand 3-second metric bar -> shows raw->L1->L2 funnel & pure-pointer evidenceRefs
  await skillCard.locator('.ev-metric-bar').click();
  const metricText = await skillCard.locator('.ev-metric-detail').innerText();
  assert.match(metricText, /12 原始会话 → 4 L1 模式 → 1 L2 规则/);
  assert.match(metricText, /codex:s-101@3-7#abcdef/);

  // Upgrade draft -> verified -> UnifiedProposalDrawer -> managed (auto-collapses ColdStartStrip)
  await skillCard.locator('.ev-card-actions .btn.primary').click();
  await page.waitForFunction(() => {
    const el = document.querySelector('.ev-card[data-ev-asset-id="codex-alpha-skill"] .ev-pill');
    return el && /已验 · 88%/.test(el.textContent || '');
  });
  assert.match(await skillCard.locator('.ev-card-actions .btn.primary').innerText(), /导入并纳管/);
  await skillCard.locator('.ev-card-actions .btn.primary').click();

  await page.locator('#unified-proposal-drawer #btn-confirm-proposal-apply').waitFor({ state: 'visible' });
  assert.match(await page.locator('#unified-proposal-drawer').innerText(), /仅写入 Bot Studio 资料库，不改动原工程与外部 BOT/);
  await page.locator('#btn-confirm-proposal-apply').click();
  await page.waitForFunction(() => {
    const el = document.querySelector('.ev-card[data-ev-asset-id="codex-alpha-skill"] .ev-pill');
    return el && /已纳管/.test(el.textContent || '');
  });
  assert.equal(appliedOps.length, 1);
  assert.equal(await page.locator('#cold-start-strip').isVisible(), false);

  // Overflow menu "•••" contains Promote to Manual & live Rollback via timeline -> /api/control-plane/rollback
  await skillCard.locator('.ev-overflow-wrap > button').click();
  assert.equal(await skillCard.locator('.ev-menu-popover').isVisible(), true);
  assert.match(await skillCard.locator('.ev-menu-popover').innerText(), /转为手工技能 \(Promote to Manual\)/);
  await skillCard.locator('.ev-menu-popover').getByRole('button', { name: '回滚' }).click();
  await page.locator('#unified-proposal-drawer #btn-confirm-proposal-apply').waitFor({ state: 'visible' });
  assert.match(await page.locator('#unified-proposal-drawer').innerText(), /tx-apply-1/);
  await page.locator('#btn-confirm-proposal-apply').click();
  await page.waitForFunction(() => {
    const el = document.querySelector('.ev-card[data-ev-asset-id="codex-alpha-skill"] .ev-pill');
    return el && /草案 · 本地/.test(el.textContent || '');
  });
  assert.equal(rolledBackOps.length, 1);
  assert.equal(rolledBackOps[0].txId, 'tx-apply-1');

  // Re-verify blocked live proposal renders server blockReasons instead of fabricating client planHash
  blockNextProposal = true;
  await page.locator('#btn-view-skills').click();
  await page.locator('#skill-catalog button[data-resolve-drift-for="drifted-rule"]').click();
  await page.locator('#unified-proposal-drawer #btn-confirm-proposal-apply').waitFor({ state: 'visible' });
  assert.match(await page.locator('#unified-proposal-drawer').innerText(), /pii_phone_detected|已拒绝签名/);
  assert.equal(await page.locator('#btn-confirm-proposal-apply').isDisabled(), true);
  await page.locator('#btn-close-proposal-drawer').click();
  blockNextProposal = false;

  // 3. Skill view: 待纳管草案 capsule + drifted 解决漂移 opens 3-way conflict drawer
  await page.locator('#btn-view-skills').click();
  await page.locator('#btn-skill-draft-pill').click();
  assert.equal(await page.locator('#skill-catalog .ev-card').count() >= 1, true);
  await page.locator('#btn-skill-draft-pill').click();
  await page.locator('#skill-catalog button[data-resolve-drift-for="drifted-rule"]').click();
  await page.locator('#unified-proposal-drawer #btn-confirm-proposal-apply').waitFor({ state: 'visible' });
  const driftText = await page.locator('#unified-proposal-drawer').innerText();
  assert.match(driftText, /保留纳管版/);
  assert.match(driftText, /采纳外部改动/);
  assert.match(driftText, /另存为新草案/);

  // 4. Mobile 398x850: Bottom Sheet max-height <= 82dvh & zero overflow across all 5 views + sticky bar
  await page.setViewportSize({ width: 398, height: 850 });
  const drawerMaxHeight = await page.locator('#unified-proposal-drawer .ev-drawer-panel').evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.height <= window.innerHeight * 0.83 && rect.width <= window.innerWidth;
  });
  assert.equal(drawerMaxHeight, true);
  await page.locator('#btn-close-proposal-drawer').click();

  for (const btn of ['#btn-view-projects', '#btn-view-agents', '#btn-view-skills', '#btn-view-sessions', '#btn-view-bots']) {
    await page.locator(btn).click();
    if (btn === '#btn-view-projects' || btn === '#btn-view-agents') {
      assert.equal(await page.locator('#scope-sticky-bar').isVisible(), true, `sticky bar visible on ${btn}`);
    }
    if (btn === '#btn-view-bots') {
      assert.equal(await page.locator('#bot-evolution-cards .ev-card').count() >= 1, true);
    }
    const ov = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(ov, true, `398x850 mobile overflow on ${btn}`);
  }
  assert.deepEqual(errors, []);
});
