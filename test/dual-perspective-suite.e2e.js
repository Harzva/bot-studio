#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  runPreflight,
  resolveEvidenceRoot,
  createIsolatedRunContext,
  launchIsolatedApp,
  closeIsolatedApp,
  waitForPagePredicate,
} = require('./dual-perspective/harness');
const { createMockLlmServer } = require('./dual-perspective/mock-llm-server');
const { makeBot, seedStoreAndConfig } = require('./dual-perspective/fixtures');
const { readPerspectiveState, SELECTORS } = require('./dual-perspective/selectors');

const perspectivesSpec = require('./dual-perspective-perspectives.e2e');
const rightPaneSpec = require('./dual-perspective-right-pane.e2e');
const bidirectionalSpec = require('./dual-perspective-bidirectional.e2e');
const matrixScenariosSpec = require('./dual-perspective-matrix-scenarios.e2e');
const tier5Spec = require('./dual-perspective-tier5.e2e');

const ROOT = path.resolve(__dirname, '..');

const ALL_SPECS = [
  perspectivesSpec,
  rightPaneSpec,
  bidirectionalSpec,
  matrixScenariosSpec,
  tier5Spec,
];

function collectAllCases() {
  const all = [];
  const seenIds = new Set();
  for (const spec of ALL_SPECS) {
    for (const tc of spec.cases) {
      if (seenIds.has(tc.id)) {
        throw new Error(`Duplicate case ID detected: ${tc.id}`);
      }
      seenIds.add(tc.id);
      all.push({ specName: spec.specName, ...tc });
    }
  }
  return all;
}

function parseCliArgs(argv) {
  const flags = {
    preflight: argv.includes('--preflight'),
    listCases: argv.includes('--list-cases'),
    smokeHarness: argv.includes('--smoke-harness'),
    appPath: '',
    specFilter: null,
    tierFilter: null,
    caseFilter: null,
  };
  for (const arg of argv) {
    if (arg.startsWith('--app=')) flags.appPath = arg.slice('--app='.length);
    else if (arg.startsWith('--spec=')) flags.specFilter = new Set(arg.slice('--spec='.length).split(',').filter(Boolean));
    else if (arg.startsWith('--tier=')) flags.tierFilter = new Set(arg.slice('--tier='.length).split(',').map(Number).filter(n => !Number.isNaN(n)));
    else if (arg.startsWith('--case=')) flags.caseFilter = new Set(arg.slice('--case='.length).split(',').filter(Boolean));
  }
  return flags;
}

async function runSmokeHarness({ appPath }) {
  const preflight = runPreflight({ root: ROOT, appPath });
  const evidenceRoot = resolveEvidenceRoot();
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const suiteDir = path.join(evidenceRoot, `smoke-harness-${stamp}-${process.pid}`);
  fs.mkdirSync(suiteDir, { recursive: true, mode: 0o700 });

  const ctx = createIsolatedRunContext({ root: ROOT, suiteDir, caseId: 'smoke-harness', appPath });
  const server = createMockLlmServer();
  const serverInfo = await server.start();
  let closeReceipt = null;
  try {
    seedStoreAndConfig(ctx.profile, {
      bots: [makeBot('smoke-bot', 'Smoke Bot', { harness: 'dsh', toolsEnabled: false })],
      activeId: 'smoke-bot',
      baseUrl: serverInfo.baseUrl,
    });
    const { page, identity } = await launchIsolatedApp(ctx, {
      allowedLoopbackOrigins: [serverInfo.origin],
      waitForChatInput: true,
      waitForPerspectiveBtn: false,
    });
    await waitForPagePredicate(
      page,
      () => document.querySelector('#bot-list [data-id="smoke-bot"]') && document.querySelector('#chat-input'),
      null,
      { label: 'baseline smoke chat UI ready' }
    );
    const pState = await readPerspectiveState(page);
    // Test loopback mock LLM interaction via Bot chat
    await page.locator(SELECTORS.chatInput).fill('SMOKE_HELLO');
    await page.locator(SELECTORS.btnSend).click();
    await waitForPagePredicate(
      page,
      () => String(document.querySelector('#messages')?.innerText || '').includes('BOT_REPLY:SMOKE_HELLO'),
      null,
      { label: 'smoke loopback LLM reply', timeoutMs: 15000 }
    );

    closeReceipt = await closeIsolatedApp(ctx);
    assert.deepEqual(ctx.pageErrors, [], `Smoke harness pageErrors: ${JSON.stringify(ctx.pageErrors)}`);
    assert.deepEqual(ctx.externalRequests, [], `Smoke harness externalRequests: ${JSON.stringify(ctx.externalRequests)}`);
    assert.equal(closeReceipt.exit.code, 0);
    assert.equal(closeReceipt.exit.signal, null);

    const report = {
      ok: true,
      mode: 'smoke-harness',
      preflight,
      identity,
      baselinePerspective: pState.ouwView || 'bots',
      modelCalls: server.modelCalls.length,
      externalRequests: ctx.externalRequests,
      pageErrors: ctx.pageErrors,
      closeProof: closeReceipt.proof,
      archive: closeReceipt.archive,
      runDir: ctx.runDir,
    };
    const reportPath = path.join(suiteDir, 'smoke-harness-report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify({ ...report, reportPath }, null, 2));
  } finally {
    if (ctx.app) {
      try { await closeIsolatedApp(ctx); } catch (closeErr) { void closeErr; }
    }
    try { await server.close(); } catch (srvErr) { void srvErr; }
  }
}

async function main() {
  const flags = parseCliArgs(process.argv.slice(2));
  const allCases = collectAllCases();

  if (flags.preflight) {
    const info = runPreflight({ root: ROOT, appPath: flags.appPath });
    console.log(JSON.stringify({ ...info, totalCases: allCases.length }, null, 2));
    return;
  }

  if (flags.listCases) {
    const filtered = allCases.filter(c => {
      if (flags.specFilter && !flags.specFilter.has(c.specName)) return false;
      if (flags.tierFilter && !flags.tierFilter.has(c.tier)) return false;
      if (flags.caseFilter && !flags.caseFilter.has(c.id)) return false;
      return true;
    });
    const byTier = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    const bySpec = {};
    for (const c of filtered) {
      byTier[c.tier] = (byTier[c.tier] || 0) + 1;
      bySpec[c.specName] = (bySpec[c.specName] || 0) + 1;
    }
    console.log(JSON.stringify({
      total: filtered.length,
      countsByTier: byTier,
      countsBySpec: bySpec,
      cases: filtered.map(c => ({ id: c.id, tier: c.tier, spec: c.specName, area: c.area, title: c.title })),
    }, null, 2));
    return;
  }

  if (flags.smokeHarness) {
    await runSmokeHarness({ appPath: flags.appPath });
    return;
  }

  const preflight = runPreflight({ root: ROOT, appPath: flags.appPath });
  const selected = allCases.filter(c => {
    if (flags.specFilter && !flags.specFilter.has(c.specName)) return false;
    if (flags.tierFilter && !flags.tierFilter.has(c.tier)) return false;
    if (flags.caseFilter && !flags.caseFilter.has(c.id)) return false;
    return true;
  });

  if (selected.length === 0) {
    throw new Error('No test cases matched the provided filters.');
  }

  const evidenceRoot = resolveEvidenceRoot();
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const suiteDir = path.join(evidenceRoot, `suite-${stamp}-${process.pid}`);
  fs.mkdirSync(suiteDir, { recursive: true, mode: 0o700 });

  const results = [];
  let passed = 0;
  let failed = 0;
  const startedAt = new Date().toISOString();

  for (const tc of selected) {
    const caseStart = Date.now();
    try {
      const outcome = await tc.run({ root: ROOT, suiteDir, appPath: flags.appPath });
      passed += 1;
      results.push({
        id: tc.id,
        tier: tc.tier,
        spec: tc.specName,
        area: tc.area,
        title: tc.title,
        ok: true,
        durationMs: Date.now() - caseStart,
        ...outcome,
      });
      console.log(`PASS ${tc.id} (${tc.specName} T${tc.tier}) — ${tc.title}`);
    } catch (err) {
      failed += 1;
      results.push({
        id: tc.id,
        tier: tc.tier,
        spec: tc.specName,
        area: tc.area,
        title: tc.title,
        ok: false,
        durationMs: Date.now() - caseStart,
        error: err?.stack || err?.message || String(err),
      });
      console.error(`FAIL ${tc.id} (${tc.specName} T${tc.tier}) — ${tc.title}: ${err?.message || err}`);
    }
  }

  const report = {
    schema: 'openbot.dual-perspective-e2e-suite/1',
    ok: failed === 0,
    startedAt,
    finishedAt: new Date().toISOString(),
    preflight,
    total: selected.length,
    passed,
    failed,
    suiteDir,
    results,
  };
  const reportPath = path.join(suiteDir, 'suite-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(`\nSuite summary: ${passed}/${selected.length} passed (${failed} failed). Report: ${reportPath}`);
  await new Promise(resolve => setTimeout(resolve, 50));
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error(err?.stack || err?.message || err);
  process.exit(1);
});
