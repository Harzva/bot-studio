'use strict';
// Opt-in real system UI test. Never synthesize Notification click events.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
assert.equal(process.env.OPENBOT_WATCH_NATIVE_NOTIFICATION_UI, '1', 'a coordinated system UI operator is required');
const h = require('./project-watch-native.e2e');
const focus = key => h.page.locator(`[data-pw-focus="${key}"]`);
async function run() {
  h.report.boundaryScenario = 'C05-real-system-notification-click-only';
  h.report.notificationSystemUi = { status: 'pending', syntheticClick: false, permissionsChanged: false };
  await h.startModelFixture(); await h.launchApp('system-notice-initial'); await h.seedHostFacts();
  await h.chooseOwnedSpace(h.seeded.space.id); await h.enableFromEngineering();
  await h.ensureEngineering(h.seeded.beta.id); await focus('open-watch-form').click();
  await focus('supervisorBotId').selectOption(h.leadId);
  await focus('objective').fill('系统通知专项：只观察；需要决策时从真实系统通知回到同一工程。');
  await focus('start-project-watch').click();
  const observed = await h.waitForPage(async () => (await h.watchState(h.seeded.beta.id)).watch, 'observe contract', 20000);
  await h.ensureEngineering(h.seeded.alpha.id);
  if (process.env.OPENBOT_WATCH_NOTIFICATION_ARM === '1') {
    const awaiting = { at: new Date().toISOString(), pid: h.report.lastLaunch.pid,
      app: h.report.targetApp, watchId: observed.id, projectId: h.seeded.beta.id };
    fs.writeFileSync(path.join(h.report.evidenceDirectory, 'ui-notice-awaiting-operator.json'), JSON.stringify(awaiting, null, 2), { mode: 0o600 });
    await h.waitForPage(() => {
      const file = path.join(h.report.evidenceDirectory, 'ui-notice-operator-ready.json');
      return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).watchId === observed.id;
    }, 'native UI operator ready before notification submission', 120000, 500);
  }
  const scope = await h.currentScope(), state = await h.runBridge('unifiedWorkspaceState', scope);
  const task = state.tasks.find(t => t.id === h.seeded.betaTasks[0].id);
  await h.workspaceCommand(scope, 'updateTask', { id: task.id, expectedRevision: task.revision, patch: { status: 'waiting_input' } });
  const receipt = await h.waitForPage(async () => (await h.watchState(h.seeded.beta.id)).watch.noticeReceipt, 'system notification submitted', 25000);
  assert.equal(receipt.state, 'submitted'); assert.equal(h.modelEntries.length, 0);
  const notices = await h.app.evaluate(() => globalThis.__watchNativeNotices.map((n, i) => ({ index: i, title: n.title, body: n.body })));
  assert(notices.length > 0);
  const ready = { at: new Date().toISOString(), pid: h.report.lastLaunch.pid, projectId: h.seeded.beta.id,
    watchId: observed.id, receipt, notices, syntheticClick: false, waitMs: 120000 };
  fs.writeFileSync(path.join(h.report.evidenceDirectory, 'ui-notice-ready.json'), JSON.stringify(ready, null, 2) + '\n', { mode: 0o600 });
  try {
    await h.waitForPage(async () => (await h.app.evaluate(() => globalThis.__watchNativeNoticeEvents)).some(e => e.event === 'click'), 'real system click event', 120000, 500);
    await h.page.waitForFunction(({ projectId, watchId }) => document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId === projectId && document.querySelector('.pw-root')?.dataset.pwWatchId === watchId,
      { projectId: h.seeded.beta.id, watchId: observed.id });
    h.report.notificationSystemUi.status = 'passed';
    await h.screenshot('real-system-click-exact-project-watch');
  } catch (error) {
    h.report.notificationSystemUi.status = 'not_verified';
    h.report.notificationSystemUi.reason = error.message;
  }
  h.report.notificationSystemUi.events = await h.app.evaluate(() => globalThis.__watchNativeNoticeEvents);
  h.report.notificationSystemUi.ready = ready;
  // Always leave the owned watch stopped, even when the OS click is unavailable.
  await h.ensureEngineering(h.seeded.beta.id); await focus('stop-watch').click();
  await h.waitForPage(async () => (await h.watchState(h.seeded.beta.id)).watch.status === 'stopped', 'stop notification test watch', 20000);
  await h.closeAndArchive('system-notice-normal-close'); await h.launchApp('system-notice-normal-restart');
  await h.chooseOwnedSpace(h.seeded.space.id); await h.ensureEngineering(h.seeded.beta.id);
  const restored = (await h.watchState(h.seeded.beta.id)).watch;
  assert.equal(restored.id, observed.id); assert.equal(restored.status, 'stopped');
  assert.equal(h.modelEntries.length, 0);
  h.check('C05-owned-lifecycle-cleanup-stop-persists-with-zero-model', { watchId: restored.id, status: restored.status, modelRequests: 0 });
  assert.equal(h.report.notificationSystemUi.status, 'passed', 'C05 requires an actual system click; submission alone must not pass');
  h.check('C05-actual-system-click-opens-exact-project-and-watch', h.report.notificationSystemUi);
}
void h.runHarness(run, { expectedRequests: 0 });
