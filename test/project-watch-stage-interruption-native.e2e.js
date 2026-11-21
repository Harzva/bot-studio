'use strict';
// Freeze the product. Delay only an owned HTTP response at a later batch stage,
// then exercise the real UI stop or identity-checked process crash and restore.
const assert = require('node:assert/strict');
const h = require('./project-watch-native.e2e');
const stage = process.env.OPENBOT_WATCH_FAULT_STAGE || 'member';
const action = process.env.OPENBOT_WATCH_FAULT_ACTION || 'stop';
assert(['member', 'summary'].includes(stage));
assert(['stop', 'crash'].includes(action));
const expectedCalls = stage === 'member' ? 3 : 4;
const expectsBlockedReport = stage === 'member' && action === 'crash';
const focus = key => h.page.locator(`[data-pw-focus="${key}"]`);
const workspace = async () => h.runBridge('unifiedWorkspaceState', await h.currentScope());
const children = (state, rootId) => state.tasks.filter(t => t.asyncParent?.rootId === rootId || t.parentWorkTaskId === rootId);
async function observeUi() {
  // Keep the owned test window out of the user's active desktop. Playwright
  // still drives the packaged renderer; the OS notification test stays visible.
  await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
  h.report.windowMode = 'owned native window hidden; actual packaged renderer and IPC';
  await h.page.evaluate(() => {
    window.__stageUiEvents = [];
    for (const type of ['click', 'change', 'keydown', 'openbot-project-watch-open']) document.addEventListener(type, event => {
      const node = event.target?.closest?.('[data-opc-focus], [data-pw-focus]');
      window.__stageUiEvents.push({ type, at: Date.now(), trusted: event.isTrusted, key: event.key || null,
        focus: node?.dataset.opcFocus || node?.dataset.pwFocus || null,
        value: node?.tagName === 'SELECT' ? node.value : null,
        projectId: document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId || '',
        watchId: document.querySelector('.pw-root')?.dataset.pwWatchId });
    }, true);
  });
}
async function captureUi(label) {
  (h.report.uiNavigation || (h.report.uiNavigation = [])).push({ label,
    events: await h.page.evaluate(() => window.__stageUiEvents || []) });
}
async function sameWatch(watchId, status) {
  await h.ensureEngineering(h.seeded.alpha.id);
  await h.page.waitForFunction(({ projectId, watchId, status }) => {
    const root = document.querySelector('.pw-root');
    return document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId === projectId &&
      root?.dataset.pwProjectId === projectId && root?.dataset.pwWatchId === watchId &&
      (!status || root.innerText.includes(status));
  }, { projectId: h.seeded.alpha.id, watchId, status });
}

async function run() {
  h.report.boundaryScenario = `actual-${stage}-in-flight-${action}-and-same-profile-recovery`;
  h.report.faultInjection = { boundary: 'owned loopback HTTP response only', stage, action, productionOverrides: false };
  await h.startModelFixture(); h.setModelKindDelay(stage, 30000);
  await h.launchApp(`${stage}-${action}-before-fault`); await observeUi(); await h.seedHostFacts();
  await h.chooseOwnedSpace(h.seeded.space.id); await h.enableFromEngineering();
  await h.ensureEngineering(h.seeded.alpha.id); await focus('open-watch-form').click();
  await focus('mode-advance').check(); await focus('supervisorBotId').selectOption(h.leadId);
  await focus('objective').fill('成员或汇总中断后保留原记录，不重派、不自动验收，不开始下一任务。');
  for (const task of h.seeded.alphaTasks) await focus('task-' + task.id).check();
  for (const id of [h.devId, h.qaId]) await focus('member-' + id).check();
  await h.page.locator('.pw-advanced > summary').click(); await focus('restartAllowed').check();
  await focus('start-project-watch').click();
  await h.waitForPage(() => h.modelEntries.length === expectedCalls &&
    h.modelEntries.filter(e => e.kind === stage).every(e => !e.completed), `${stage} HTTP requests in flight`, 45000);
  const before = (await h.watchState(h.seeded.alpha.id)).watch, beforeState = await workspace();
  const original = beforeState.tasks.find(t => t.id === h.seeded.leadTask.id);
  const originalRuns = original.asyncTeam.runIds.slice(), originalChildren = children(beforeState, original.id).map(t => t.id).sort();
  const interruptedRuns = stage === 'member' ? original.asyncTeam.waitSet.slice() : [originalRuns.at(-1)];
  assert.equal(originalRuns.length, expectedCalls); assert.equal(originalChildren.length, 2);
  assert.equal(interruptedRuns.length, stage === 'member' ? 2 : 1);
  assert.equal(before.budget.modelRequests, expectedCalls); assert.equal(before.budget.toolCalls, 0);
  assert.equal(Object.keys(before.actions).length, 1);
  assert.equal(original.asyncTeam.summaryRef == null, true);
  assert(beforeState.tasks.find(t => t.id === h.seeded.devTask.id).asyncTeam == null);
  if (action === 'crash') {
    await captureUi('before-crash');
    await h.crashOwnedApp(`${stage}-requests-dispatched-before-response`);
  } else {
    await sameWatch(before.id);
    await focus('stop-watch').click();
    await h.waitForPage(async () => (await h.watchState(h.seeded.alpha.id)).watch.status === 'stopped', 'UI stop persists', 15000);
  }
  await h.waitForPage(() => h.modelEntries.every(e => e.completed), 'all original delayed responses finish', 45000, 250);
  h.setModelKindDelay(stage, 0);
  if (action === 'crash') {
    await h.launchApp(`${stage}-same-profile-after-crash`); await observeUi(); await h.chooseOwnedSpace(h.seeded.space.id);
    await h.ensureEngineering(h.seeded.alpha.id);
    await h.waitForPage(async () => (await h.watchState(h.seeded.alpha.id)).watch.status === 'needs_user', 'unknown batch requires human decision', 30000);
  }
  const after = (await h.watchState(h.seeded.alpha.id)).watch, state = await workspace();
  const root = state.tasks.find(t => t.id === original.id);
  assert.equal(after.id, before.id); assert.deepEqual(Object.keys(after.actions), Object.keys(before.actions));
  assert.equal(after.budget.modelRequests, expectedCalls); assert.equal(after.budget.toolCalls, 0);
  assert.equal(h.modelEntries.length, expectedCalls);
  const expectedRuns = originalRuns.slice();
  let blockedReport = null;
  if (expectsBlockedReport) {
    assert(root.asyncTeam.summaryRef?.runId);
    const summary = (await h.runBridge('unifiedWorkspaceDetail', { ...(await h.currentScope()),
      ref: { type: 'Run', id: root.asyncTeam.summaryRef.runId } })).entity;
    assert(summary, 'recovered empty member batch produces one local blocked report');
    expectedRuns.push(summary.id);
    assert.equal(summary.asyncAttempt.kind, 'summary'); assert.equal(summary.asyncAttempt.origin, 'host-status');
    assert.equal(summary.status, 'done'); assert.deepEqual(summary.asyncAttempt.usage, { model: 0, tools: 0 });
    assert.equal(summary.asyncAttempt.modelEvidence == null, true);
    assert.equal(root.asyncTeam.hasUnknown, true); assert.equal(root.asyncTeam.resultCoverage, 'unknown');
    const scope = { ...(await h.currentScope()), projectId: h.seeded.alpha.id, botId: h.leadId };
    const result = (await h.runBridge('projectCollaboration', { ...scope, method: 'result', input: { taskId: root.id } })).value;
    const body = JSON.parse(result.text);
    assert.equal(body.status, 'blocked'); assert.equal(body.reason, 'No confirmed member results');
    assert.deepEqual(body.members.map(m => m.runId).sort(), interruptedRuns.slice().sort());
    for (const member of body.members) {
      assert.equal(member.status, 'needs_review'); assert.equal(member.resultRef == null, true);
      assert.equal(member.error.code, 'TA_RECOVERY_UNKNOWN'); assert.equal(member.error.outcomeUnknown, true);
    }
    const denied = await h.invoke('projectCollaboration', { ...scope, method: 'command', input: {
      action: 'acceptTask', taskId: root.id, expectedRevision: root.revision, operationId: 'native-reject-unknown-batch',
      expectedRunId: summary.id, summaryDigest: result.digest, criteriaSatisfied: true
    } });
    assert.equal(denied.ok, false); assert.equal(denied.code, 'TA_NOT_ACCEPTABLE');
    blockedReport = { runId: summary.id, origin: summary.asyncAttempt.origin, usage: summary.asyncAttempt.usage,
      digest: result.digest, body, acceptanceDenied: denied.code };
  } else assert(root.asyncTeam.summaryRef == null);
  assert.deepEqual(root.asyncTeam.runIds, expectedRuns);
  assert.equal(root.asyncTeam.requestId, original.asyncTeam.requestId);
  assert.deepEqual(children(state, original.id).map(t => t.id).sort(), originalChildren);
  assert(root.asyncTeam.acceptance == null);
  assert(state.tasks.find(t => t.id === h.seeded.devTask.id).asyncTeam == null);
  if (action === 'crash') {
    for (const id of interruptedRuns) assert.equal(root.asyncTeam.executionOutcomes[id], 'unknown');
    const projected = (await h.runBridge('projectCollaboration', { method: 'read', ...(await h.currentScope()), projectId: h.seeded.alpha.id, botId: h.leadId })).value;
    const item = projected.tasks.find(t => t.id === root.id);
    for (const key of ['business', 'handoff']) assert.equal(item[key].code, 'unknown');
    // The local report is already terminal; the original members remain unknown.
    assert.equal(item.runtime.code, expectsBlockedReport ? 'idle' : 'unknown');
    if (expectsBlockedReport) for (const id of originalChildren) {
      const child = projected.tasks.find(t => t.id === id);
      for (const key of ['business', 'runtime', 'handoff']) assert.equal(child[key].code, 'unknown');
    }
  } else {
    assert.equal(after.status, 'stopped'); assert(after.generation > before.generation);
    assert.equal(root.asyncTeam.phase, 'canceled'); assert.equal(root.asyncTeam.sealed, true);
  }
  await sameWatch(before.id, action === 'crash' ? '需要你决定' : '已停止');
  await h.screenshot(`${stage}-${action}-same-original-batch-no-next-task`);
  h.check(`${stage}-${action}-late-response-keeps-original-runs-budget-and-no-next-root`, {
    watchId: before.id, originalRequestId: original.asyncTeam.requestId, originalRuns, originalChildren, interruptedRuns,
    executionOutcomes: root.asyncTeam.executionOutcomes, status: after.status, budget: after.budget, calls: expectedCalls, blockedReport
  });
  if (action === 'crash') {
    await focus('stop-watch').click();
    await h.waitForPage(async () => (await h.watchState(h.seeded.alpha.id)).watch.status === 'stopped', 'human stops unknown batch', 15000);
  }
  await captureUi('before-normal-close');
  await h.closeAndArchive(`${stage}-${action}-normal-close`);
  await h.launchApp(`${stage}-${action}-normal-restart`); await observeUi(); await h.chooseOwnedSpace(h.seeded.space.id);
  await h.ensureEngineering(h.seeded.alpha.id); await h.page.waitForTimeout(2500);
  const terminal = (await h.watchState(h.seeded.alpha.id)).watch, finalState = await workspace();
  const finalRoot = finalState.tasks.find(t => t.id === original.id);
  assert.equal(terminal.id, before.id); assert.equal(terminal.status, 'stopped');
  assert.equal(terminal.budget.modelRequests, expectedCalls); assert.equal(h.modelEntries.length, expectedCalls);
  assert.deepEqual(Object.keys(terminal.actions), Object.keys(before.actions));
  assert.deepEqual(finalRoot.asyncTeam.runIds, expectedRuns);
  assert.deepEqual(children(finalState, original.id).map(t => t.id).sort(), originalChildren);
  assert.deepEqual(finalRoot.asyncTeam.summaryRef, root.asyncTeam.summaryRef); assert(finalRoot.asyncTeam.acceptance == null);
  assert(finalState.tasks.find(t => t.id === h.seeded.devTask.id).asyncTeam == null);
  await sameWatch(before.id, '已停止');
  await h.screenshot(`${stage}-${action}-stopped-after-normal-restart`);
  await captureUi('normal-restart-same-watch-visible');
  h.check(`${stage}-${action}-normal-restart-preserves-stop-and-no-replay`, { watchId: terminal.id, calls: expectedCalls, runIds: finalRoot.asyncTeam.runIds, budget: terminal.budget });
}
void h.runHarness(run, { expectedRequests: expectedCalls });
