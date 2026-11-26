'use strict';

const { randomUUID } = require('node:crypto');
const { createHash } = require('node:crypto');

const CHECK_ID = 'goal-status-retry';

// Runs inside an ephemeral sandboxed renderer. The candidate has no preload,
// Node access, navigation, network or connection to the desktop's worktrees.
async function verifyGoalStatusRetry() {
  document.body.innerHTML = '<main id="goal"></main><span role="status" id="announcement"></span>';
  const root = document.querySelector('#goal');
  const scope = { spaceId: 'personal', scopeRevision: 4, projectId: 'regression_project' };
  const context = { ...scope, threadId: 'regression_thread', botId: 'worker', bots: [] };
  const calls = [];
  const mutations = [];
  const title = '正在监督的原任务';
  let offline = false;
  const bridge = {
    sessionHealthGet: async () => ({ ok: true, hasThread: false }),
    worktreeL1Status: async input => {
      calls.push(input);
      if (offline) return { ok: false, code: 'WORKTREE_L1_STATUS_FAILED', message: '读取个人 L1 隔离工作树状态失败，请刷新核查。' };
      return { ok: true, goalWorkers: [], goalSupervisors: [], deliveries: [{
        lease: { id: 'regression_lease', projectId: scope.projectId, status: 'active',
          branch: 'openbot/regression', runId: 'regression_run', revision: 19, controlEpoch: 3 },
        run: { id: 'regression_run' },
        goalSupervision: { status: 'running', round: 1, maxRounds: 2, canStop: true },
        task: { goal: title },
      }] };
    },
  };
  for (const name of ['Stop', 'Dispatch', 'Continue', 'Accept', 'Discard']) {
    bridge['worktreeL1' + name] = async () => {
      mutations.push(name);
      return { ok: false };
    };
  }
  const controller = window.OpenBotSessionHealth.init({
    bridge, getContext: () => context, mount: root, goalStatusRegion: document.querySelector('#announcement'),
  });
  const button = text => Array.from(root.querySelectorAll('button'))
    .find(element => (element.getAttribute('aria-label') || element.textContent).trim() === text && element.getClientRects().length);
  const active = () => root.querySelector('[data-lease-id="regression_lease"]')?.textContent.includes(title) === true;
  const enabled = element => Boolean(element && !element.disabled && element.getAttribute('aria-disabled') !== 'true');
  const error = () => Array.from(root.querySelectorAll('[role="alert"]'))
    .some(element => element.getClientRects().length && /读取.*状态失败/u.test(element.textContent));
  const report = (assertionId, status) => ({ status, report: { assertionId, statusReads: calls.length, mutationCalls: mutations.length } });
  await controller.refresh();
  if (!active() || !enabled(button('停止监督')) || calls.length !== 1) return report('setup-failed', 'unknown');

  offline = true;
  await controller.refresh();
  const retry = button('刷新工作树状态');
  if (!error() || !enabled(retry) || enabled(button('停止监督'))) return report('missing-safe-retry', 'failed');

  offline = false;
  retry.click();
  for (let attempt = 0; attempt < 30 && (!active() || error()); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const sameScope = calls.every(input => Object.keys(input).length === 3 &&
    input.spaceId === scope.spaceId && input.scopeRevision === scope.scopeRevision && input.projectId === scope.projectId);
  return active() && enabled(button('停止监督')) && !error() && calls.length === 3 && sameScope && mutations.length === 0
    ? report('original-goal-restored', 'passed')
    : report('incorrect-retry', 'failed');
}

const driverSha256 = createHash('sha256').update(verifyGoalStatusRetry.toString()).digest('hex');

function createProjectGoalRegressionRunner({ BrowserWindow, session }) {
  return async ({ checkId, source, signal }) => {
    const unavailable = assertionId => ({ status: 'unknown', report: { assertionId, driverSha256 } });
    if (checkId !== CHECK_ID || typeof source !== 'string' || signal?.aborted) return unavailable('setup-failed');
    const isolatedSession = session.fromPartition('goal-regression-' + randomUUID());
    isolatedSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (_details, done) => done({ cancel: true }));
    isolatedSession.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    isolatedSession.setPermissionCheckHandler(() => false);
    const win = new BrowserWindow({ show: false, webPreferences: {
      session: isolatedSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
      spellcheck: false, backgroundThrottling: false, devTools: false,
    } });
    const contents = win.webContents;
    const blockNavigation = event => event.preventDefault();
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', blockNavigation);
    contents.on('will-frame-navigate', blockNavigation);
    contents.on('will-attach-webview', blockNavigation);
    let timer;
    let onAbort;
    try {
      const stopped = new Promise(resolve => {
        onAbort = () => resolve(unavailable('test-interrupted'));
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
        timer = setTimeout(() => resolve(unavailable('test-timeout')), 6500);
      });
      const check = (async () => {
        await win.loadURL('about:blank');
        // Separate scripts prevent an unterminated candidate comment or string
        // from changing the structure of the trusted fixture.
        await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: source }]);
        const result = await contents.executeJavaScriptInIsolatedWorld(1001, [
          { code: '(' + verifyGoalStatusRetry.toString() + ')()' },
        ]);
        return { status: result.status, report: { ...result.report, driverSha256 } };
      })();
      return await Promise.race([check, stopped]);
    } catch {
      return unavailable('test-unavailable');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!win.isDestroyed()) win.destroy();
    }
  };
}

module.exports = { createProjectGoalRegressionRunner };
