'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  createIsolatedRunContext,
  launchIsolatedApp,
  closeIsolatedApp,
  waitForPagePredicate,
  workspaceState,
  workspaceDetail,
  settleFrames,
} = require('./harness');
const { createMockLlmServer } = require('./mock-llm-server');
const {
  SELECTORS,
  readPerspectiveState,
  switchPerspectiveViaUI,
  pressPerspectiveShortcut,
} = require('./selectors');

async function selectBot(page, botId) {
  const row = page.locator(SELECTORS.botRow(botId));
  await row.waitFor({ state: 'visible', timeout: 10000 });
  const btn = page.locator(SELECTORS.botSelectBtn(botId));
  if (await btn.count() > 0) {
    await btn.click({ position: { x: 18, y: 20 } });
  } else {
    await row.click();
  }
  await waitForPagePredicate(
    page,
    id => document.querySelector(`#bot-list [data-id="${id}"]`)?.classList?.contains('active'),
    botId,
    { label: `bot ${botId} active` }
  );
  await settleFrames(page);
}

async function ensureSessionMode(page) {
  const st = await readPerspectiveState(page);
  if (st.ouwView !== 'projects') {
    await switchPerspectiveViaUI(page, 'projects');
    await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'projects', null, {
      label: 'switch to Session mode',
    });
    await settleFrames(page);
  }
}

async function ensureBotMode(page) {
  const st = await readPerspectiveState(page);
  if (st.ouwView !== 'bots') {
    await switchPerspectiveViaUI(page, 'bots');
    await waitForPagePredicate(page, () => document.body.dataset.ouwView === 'bots', null, {
      label: 'switch to Bot mode',
    });
    await settleFrames(page);
  }
}

async function openSessionThread(page, threadId) {
  await ensureSessionMode(page);
  const item = page.locator(SELECTORS.ouwTaskThreadRow(threadId)).first();
  await item.waitFor({ state: 'visible', timeout: 15000 });
  await item.click();
  await waitForPagePredicate(
    page,
    id => Boolean(document.querySelector(`[data-ouw-page-ref="Thread:${id}"]:not([hidden])`)),
    threadId,
    { label: `Thread:${threadId} visible` }
  );
  await settleFrames(page);
}

async function openNativeCodexThread(page, sourceThreadId) {
  await ensureSessionMode(page);
  const item = page.locator(SELECTORS.ouwNativeTaskRow(sourceThreadId)).first();
  await item.waitFor({ state: 'visible', timeout: 15000 });
  await item.click();
  await waitForPagePredicate(
    page,
    () => Boolean(
      document.querySelector('.ouw-page:not([hidden]) .ouw-codex-message-list') ||
      document.querySelector('.ouw-page:not([hidden]) .ouw-codex-continuation') ||
      document.body.dataset.ouwPageKind === 'codex'
    ),
    null,
    { label: `native thread ${sourceThreadId} visible` }
  );
  await settleFrames(page);
}

async function ensureRightPaneOpen(page, tabSelector = null) {
  const pane = page.locator(SELECTORS.botRightPane);
  if (!(await pane.isVisible().catch(() => false))) {
    const openers = [
      SELECTORS.btnWorkspaceAssociations,
      SELECTORS.btnBotSessions,
      SELECTORS.btnBotFiles,
    ];
    let opened = false;
    for (const sel of openers) {
      const btn = page.locator(sel).first();
      if (await btn.count() > 0 && await btn.isVisible().catch(() => false)) {
        await btn.click();
        opened = true;
        break;
      }
    }
    if (!opened) {
      // Fallback: open via keyboard or DOM button if hidden behind responsive toggle
      await page.evaluate(() => {
        const b = document.querySelector('#btn-workspace-associations') || document.querySelector('#btn-bot-files');
        if (b) b.click();
      });
    }
    await pane.waitFor({ state: 'visible', timeout: 10000 });
  }
  if (tabSelector) {
    const tab = page.locator(tabSelector).first();
    await tab.waitFor({ state: 'visible', timeout: 10000 });
    await tab.click();
    await waitForPagePredicate(
      page,
      sel => document.querySelector(sel)?.getAttribute('aria-selected') === 'true',
      tabSelector,
      { label: `tab ${tabSelector} selected` }
    );
  }
  await settleFrames(page);
}

async function sendBotMessageAndWaitIdle(page, text, { expectedReply = null, timeoutMs = 20000 } = {}) {
  await waitForPagePredicate(
    page,
    () => /^(发送|Send)$/.test(document.querySelector('#btn-send')?.getAttribute('aria-label') || '') &&
          !document.querySelector('#btn-send')?.classList?.contains('stop'),
    null,
    { label: 'composer ready to send', timeoutMs }
  );
  await page.locator(SELECTORS.chatInput).fill(text);
  await page.locator(SELECTORS.btnSend).click();
  if (expectedReply !== null) {
    await waitForPagePredicate(
      page,
      needle => String(document.querySelector('#messages')?.innerText || '').includes(needle),
      expectedReply,
      { label: `reply containing "${expectedReply}"`, timeoutMs }
    );
  }
  await waitForPagePredicate(
    page,
    () => !document.querySelector('#btn-send')?.classList?.contains('stop'),
    null,
    { label: 'composer back to idle', timeoutMs }
  );
}

async function sendSessionMessage(page, text) {
  const input = page.locator('section.ouw-content .ouw-composer-host:not([hidden]) .ouw-composer-input').first();
  await input.waitFor({ state: 'visible', timeout: 10000 });
  await input.fill(text);
  const sendBtn = page.locator('section.ouw-content .ouw-composer-host:not([hidden]) [data-ouw-thread-send], section.ouw-content .ouw-composer-host:not([hidden]) button[type="submit"]').first();
  if (await sendBtn.count() > 0 && await sendBtn.isVisible().catch(() => false)) {
    await sendBtn.click();
  } else {
    await input.press('Enter');
  }
}

async function withCaseEnvironment({ root, suiteDir, caseId, appPath = '', withServer = true }, fn) {
  const ctx = createIsolatedRunContext({ root, suiteDir, caseId, appPath });
  const server = withServer ? createMockLlmServer() : null;
  const serverInfo = server ? await server.start() : null;
  const allowedOrigins = serverInfo ? [serverInfo.origin] : [];
  try {
    const result = await fn({
      ctx,
      server,
      serverInfo,
      launch: opts => launchIsolatedApp(ctx, { allowedLoopbackOrigins: allowedOrigins, ...opts }),
      close: opts => closeIsolatedApp(ctx, opts),
    });
    await closeIsolatedApp(ctx);
    assert.deepEqual(ctx.pageErrors, [], `Unexpected pageErrors in ${caseId}: ${JSON.stringify(ctx.pageErrors)}`);
    assert.deepEqual(ctx.externalRequests, [], `Unexpected externalRequests in ${caseId}: ${JSON.stringify(ctx.externalRequests)}`);
    return {
      id: caseId,
      ok: true,
      detail: result || {},
      launches: ctx.launches.length,
      screenshots: ctx.screenshots,
      runDir: ctx.runDir,
    };
  } finally {
    if (ctx.app) {
      try { await closeIsolatedApp(ctx); } catch (closeErr) { void closeErr; }
    }
    if (server) {
      try { await server.close(); } catch (srvErr) { void srvErr; }
    }
  }
}

const TERMINAL_RUN_STATUSES = new Set(['done', 'failed', 'canceled', 'needs_review']);

async function waitForThreadRunSettled(page, {
  threadId,
  runId,
  spaceId = 'personal',
  timeoutMs = 30000,
  intervalMs = 80,
  allowRunFailure = false,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastRun = null;
  while (Date.now() < deadline) {
    const st = await workspaceState(page, spaceId);
    const detail = await page.evaluate(
      input => window.grokbot.unifiedWorkspaceDetail(input),
      { spaceId, scopeRevision: st.scopeRevision, ref: { type: 'Thread', id: threadId } }
    );
    if (detail?.ok) {
      const run = (detail.runs || []).find(r => r.id === runId);
      if (run) {
        lastRun = run;
        if (TERMINAL_RUN_STATUSES.has(run.status) && run.activeHere !== true) {
          if (!allowRunFailure && run.status !== 'done') {
            throw new Error(
              `Thread ${threadId} run ${runId} settled with status=${run.status}: ${JSON.stringify(run.error || run)}`
            );
          }
          return { run, detail, state: st };
        }
      }
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timeout (${timeoutMs}ms) waiting for Thread ${threadId} run ${runId} to settle. Last run: ${JSON.stringify(lastRun)}`
  );
}

async function sendSessionThreadAndWait(page, {
  threadId,
  text,
  spaceId = 'personal',
  operationId = `op-${threadId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  timeoutMs = 30000,
  allowCommandFailure = false,
  allowRunFailure = false,
  extraInput = {},
} = {}) {
  const st = await workspaceState(page, spaceId);
  const cmd = await page.evaluate(
    input => window.grokbot.unifiedWorkspaceCommand(input),
    {
      spaceId,
      scopeRevision: st.scopeRevision,
      operationId,
      action: 'sendThread',
      threadId,
      text,
      ...extraInput,
    }
  );
  if (!cmd?.ok) {
    if (allowCommandFailure) return { cmd, run: null, detail: null, state: st };
    throw new Error(`sendThread failed for ${threadId}: ${JSON.stringify(cmd)}`);
  }
  assert.ok(cmd.runId, `sendThread missing runId: ${JSON.stringify(cmd)}`);
  const settled = await waitForThreadRunSettled(page, {
    threadId,
    runId: cmd.runId,
    spaceId,
    timeoutMs,
    allowRunFailure,
  });
  return { cmd, ...settled };
}

async function runSpecCli({ specName, cases, root }) {
  const argv = process.argv.slice(2);
  const listOnly = argv.includes('--list-cases');
  const appArg = (argv.find(a => a.startsWith('--app=')) || '').slice('--app='.length);
  const caseFilter = (argv.find(a => a.startsWith('--case=')) || '').slice('--case='.length);
  const tierArg = (argv.find(a => a.startsWith('--tier=')) || '').slice('--tier='.length);
  const tierSet = tierArg ? new Set(tierArg.split(',').map(Number)) : null;

  const selected = cases.filter(c => {
    if (caseFilter && c.id !== caseFilter) return false;
    if (tierSet && !tierSet.has(c.tier)) return false;
    return true;
  });

  if (listOnly) {
    console.log(JSON.stringify({ specName, count: selected.length, cases: selected.map(c => ({ id: c.id, tier: c.tier, area: c.area, title: c.title })) }, null, 2));
    return;
  }

  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const { resolveEvidenceRoot } = require('./harness');
  const suiteDir = path.join(resolveEvidenceRoot(), `${specName}-${stamp}-${process.pid}`);
  fs.mkdirSync(suiteDir, { recursive: true, mode: 0o700 });

  const results = [];
  let failed = 0;
  for (const tc of selected) {
    try {
      const res = await tc.run({ root, suiteDir, appPath: appArg });
      results.push(res);
      console.log(`PASS ${tc.id} — ${tc.title}`);
    } catch (err) {
      failed += 1;
      results.push({ id: tc.id, ok: false, tier: tc.tier, area: tc.area, error: err?.stack || err?.message || String(err) });
      console.error(`FAIL ${tc.id} — ${tc.title}: ${err?.message || err}`);
    }
  }
  const reportFile = path.join(suiteDir, `${specName}-report.json`);
  fs.writeFileSync(reportFile, JSON.stringify({ specName, total: selected.length, failed, results }, null, 2) + '\n', { mode: 0o600 });
  if (failed > 0) process.exitCode = 1;
}

module.exports = {
  selectBot,
  ensureSessionMode,
  ensureBotMode,
  openSessionThread,
  openNativeCodexThread,
  ensureRightPaneOpen,
  sendBotMessageAndWaitIdle,
  sendSessionMessage,
  waitForThreadRunSettled,
  sendSessionThreadAndWait,
  withCaseEnvironment,
  runSpecCli,
  pressPerspectiveShortcut,
  workspaceState,
  workspaceDetail,
  settleFrames,
};
