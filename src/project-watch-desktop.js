'use strict';
const { ProjectWatchService } = require('./project-watch-service');
const { createProjectSupervisorHost } = require('./project-supervisor-host');
const { createProjectWatchAttention } = require('./project-watch-attention');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const CREATE_FIELDS = new Set([
  'action', 'spaceId', 'scopeRevision', 'projectId', 'supervisorBotId', 'objective', 'criteria', 'mode',
  'taskIds', 'memberBotIds', 'contextRefs', 'expiresAt', 'intervalMs', 'stalledAfterMs', 'restartAllowed',
  'rootBudget', 'quietHours', 'notificationsEnabled', 'attention',
  'executionSlot', 'autonomyLevel', 'workerBotId', 'allowPersonalWatch', 'controlEpoch',
]);

// Desktop lifecycle only. Contracts live in the workspace DB and execution
// stays in the existing project facade / single TeamAsyncService for team spaces,
// or UnifiedWorkspaceService + WorktreeLifecycleService + Codex App Server (L1) for personal space.
function createProjectWatchDesktop({ getWorkspace, getOrg, getProjectCollaboration, getTeamAsync, getState, getApi,
  assertOpen, notify, attentionNotifications, onChanged = () => {}, onError = () => {}, timerMs = 1000, algorithmLab = null,
  allowPersonalWatch = false, worktreeLifecycle = null, getWorktreeLifecycle = null, worktreeRoot = null,
  registeredChecks = [], jarvisReview = null, getJarvisReview = null, runCodexTurn = null, resolveCodexOptions = null, dshRuntimeRoot = null,
  getReviewer = null, invokeReviewer = null, authorizeReviewText = null, runGoalRegression = null }) {
  let readyPromise, workspace, org, host, service, attentionPort, timer, closing = false, pending = null, calls = 0;
  const pendingCommands = new Set();
  function spaces() {
    const list = org ? org.state().spaces.map(s => s.id) : [];
    const seen = new Set(list);
    if (!seen.has('personal') && workspace?.repository) {
      let includePersonal = allowPersonalWatch === true;
      if (!includePersonal) {
        try {
          includePersonal =
            workspace.repository.listEntities({ spaceId: 'personal', type: 'ProjectWatch' }).length > 0 ||
            workspace.repository.listEntities({ spaceId: 'personal', type: 'WorktreeLease' }).length > 0;
        } catch (_) {
          includePersonal = false;
        }
      }
      if (includePersonal) list.push('personal');
    }
    return list;
  }
  function start() {
    if (timer || closing) return;
    timer = setInterval(() => {
      if (closing || pending) return;
      pending = service.tick().then(() => attentionPort?.tick()).catch(onError).finally(() => { pending = null; });
    }, timerMs);
    timer.unref?.();
  }
  function ready() {
    if (closing) return Promise.reject(Object.assign(new Error('WATCH_CLOSED'), { code: 'WATCH_CLOSED' }));
    if (!readyPromise) readyPromise = (async () => {
      assertOpen(); workspace = await getWorkspace(); org = await getOrg(); assertOpen();
      host = createProjectSupervisorHost({ getWorkspace: async () => workspace, getProjectCollaboration, getTeamAsync,
        getState, getApi, assertOpen, notify, ...(attentionNotifications && typeof notify === 'function' ? { recoverNotice: notify } : {}),
        allowPersonalWatch, worktreeLifecycle, getWorktreeLifecycle, worktreeRoot, registeredChecks,
        jarvisReview, getJarvisReview, runCodexTurn, resolveCodexOptions, dshRuntimeRoot, getReviewer, invokeReviewer, authorizeReviewText,
        runGoalRegression,
        getWatch: ({ spaceId, watchId }) => workspace.repository.getEntity({ spaceId, ref: { type: 'ProjectWatch', id: watchId } }) });
      if (attentionNotifications) attentionPort = createProjectWatchAttention({ notifications: attentionNotifications,
        getWatch: input => workspace.repository.getEntity({ spaceId: input.spaceId, ref: { type: 'ProjectWatch', id: input.watchId } }),
        authorizeWatch: host.authorize, assertWatch: input => { if (closing) fail('WATCH_CLOSED'); return host.assertExecution(input); } });
      service = new ProjectWatchService({ repository: workspace.repository, host, spaceIds: spaces, onChanged, algorithmLab });
      if (closing) { service.close(); fail('WATCH_CLOSED'); }
      start(); return service;
    })().catch(error => { readyPromise = null; throw error; });
    return readyPromise;
  }
  function selection(input, projectRequired = true) {
    if (!input || typeof input.spaceId !== 'string' || !Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0 ||
      projectRequired && typeof input.projectId !== 'string') fail('UW_INVALID_SCOPE');
    workspace.selection(input.spaceId);
    if (input.projectId) workspace.read(input.spaceId, 'Project', input.projectId);
  }
  async function state(input) {
    await ready(); selection(input, false);
    if (!input.projectId) {
      const watches = workspace.repository.listEntities({ spaceId: input.spaceId, type: 'ProjectWatch' })
        .filter(w => !input.supervisorBotId || w.supervisorBotId === input.supervisorBotId)
        .map(w => ({ ...w, projectName: workspace.read(input.spaceId, 'Project', w.projectId).name }));
      return { watches, watch: null };
    }
    const current = service.state(input);
    try { return { ...current, ...await host.options(input) }; }
    catch (error) {
      if (error.code === 'TA_SPACE_REQUIRED') {
        return { ...current, bots: [], tasks: [], unavailableReason: '持续关注（Supervisor Watch）仅在团队空间可用。' };
      }
      if (error.code !== 'PC_DISABLED') throw error;
      return { ...current, bots: [], tasks: [], unavailableReason: '请先打开工程协作，再配置关注。' };
    }
  }
  function command(input) {
    calls++;
    const work = (async () => {
      await ready(); selection(input); assertOpen();
      if (input.action === 'create') {
        if (Object.keys(input).some(k => !CREATE_FIELDS.has(k))) fail('WATCH_INVALID_FIELD');
        const collab = getProjectCollaboration ? await getProjectCollaboration() : null;
        if (collab) await collab.enable(true);
        return await service.create(await host.prepareCreate(input));
      }
      if (!['pause', 'stop', 'resume', 'resolve', 'revoke'].includes(input.action)) fail('WATCH_INVALID_ACTION');
      return await service.command(input);
    })();
    pendingCommands.add(work);
    const settled = () => { pendingCommands.delete(work); calls--; };
    work.then(settled, settled);
    return work;
  }
  function bindExecutionPorts(value, team) { if (!host || closing) fail('WATCH_CLOSED'); host.bindExecutionPorts(value, team); }
  function assertExecution(input) {
    if (!service || closing) fail('WATCH_CLOSED');
    host.assertExecution(input); service.assertExecution(input); return true;
  }
  function reserveUsage(input) { assertExecution(input); return service.reserveUsage(input); }
  function invalidate(event = {}) {
    if (!service || closing) return;
    for (const spaceId of event.spaceId ? [event.spaceId] : spaces()) {
      try { service.invalidate({ ...event, spaceId }); } catch (error) { onError(error); }
    }
  }
  function isScopeUnavailable(error) { return ['SCOPE_DENIED', 'UW_SCOPE_REVOKED'].includes(error?.code); }
  function authorityChanged() {
    if (!service || closing) return;
    for (const spaceId of spaces()) {
      let watches;
      try { watches = workspace.repository.listEntities({ spaceId, type: 'ProjectWatch' }); }
      catch (error) { if (isScopeUnavailable(error)) continue; throw error; }
      for (const w of watches) {
        if (['stopped', 'completed'].includes(w.status)) continue;
        try { host.assertExecution({ spaceId, watchId: w.id }); }
        catch (error) {
          // During startup the execution bridge is still being installed. Its
          // absent ports already deny execution; they are not a user revocation.
          service.invalidate({ spaceId, projectId: w.projectId, kind: error.code === 'PW_EXECUTION_UNAVAILABLE' ? 'changed' : 'revoked' });
        }
      }
    }
  }
  function notificationTarget(scopeId) {
    if (!service || !scopeId.startsWith('project-watch:')) return null;
    const id = scopeId.slice('project-watch:'.length);
    for (const spaceId of spaces()) {
      let watch;
      try { watch = workspace.repository.listEntities({ spaceId, type: 'ProjectWatch' }).find(w => w.id === id); }
      catch (error) { if (isScopeUnavailable(error)) continue; throw error; }
      if (!watch) continue;
      try { workspace.selection(spaceId); workspace.read(spaceId, 'Project', watch.projectId); }
      catch (error) { if (isScopeUnavailable(error) || error?.code === 'NOT_FOUND') continue; throw error; }
      return { spaceId, projectId: watch.projectId, watchId: watch.id };
    }
    return null;
  }
  function noticeCurrent(watch) {
    if (!service || closing) return false;
    try {
      const fresh = workspace.repository.getEntity({ spaceId: watch.spaceId, ref: { type: 'ProjectWatch', id: watch.id } });
      return fresh.generation === watch.generation && !['stopped', 'paused'].includes(fresh.status);
    } catch (_) { return false; }
  }
  function notifyAttention(watch, event, options) {
    if (!attentionPort || closing) fail('WATCH_ATTENTION_UNAVAILABLE');
    return attentionPort.notify(watch, event, options);
  }
  function trackCommand(fn) {
    calls++;
    const work = Promise.resolve().then(fn);
    pendingCommands.add(work);
    const settled = () => { pendingCommands.delete(work); calls--; };
    work.then(settled, settled);
    return work;
  }
  function personalScope(input = {}) {
    return {
      spaceId: input.spaceId || 'personal',
      scopeRevision: Number.isSafeInteger(input.scopeRevision) ? input.scopeRevision : 0,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    };
  }
  async function personalL1Status(input = {}) {
    await ready();
    const scope = personalScope(input);
    selection(scope, false);
    return await host.personalL1Status({ ...input, spaceId: scope.spaceId });
  }
  function personalL1Dispatch(input = {}) {
    return trackCommand(async () => {
      await ready();
      const scope = personalScope(input);
      selection(scope, true);
      assertOpen();
      return await host.personalL1Dispatch({ ...input, spaceId: scope.spaceId });
    });
  }
  function personalGoalControl(method, input) {
    return trackCommand(async () => {
      await ready();
      const scope = personalScope(input);
      if (scope.spaceId !== 'personal') fail('PW_PERSONAL_ONLY');
      selection(scope);
      assertOpen();
      return await host[method]({ ...input, spaceId: scope.spaceId });
    });
  }
  function personalL1Accept(input = {}) {
    return trackCommand(async () => {
      await ready();
      const scope = personalScope(input);
      selection(scope, Boolean(scope.projectId));
      assertOpen();
      return await host.personalL1Accept({ ...input, spaceId: scope.spaceId });
    });
  }
  function personalL1Discard(input = {}) {
    return trackCommand(async () => {
      await ready();
      const scope = personalScope(input);
      selection(scope, Boolean(scope.projectId));
      assertOpen();
      return await host.personalL1Discard({ ...input, spaceId: scope.spaceId });
    });
  }
  function recoverWorktrees(input = {}) {
    return trackCommand(async () => {
      await ready();
      assertOpen();
      return await host.recoverWorktrees(input);
    });
  }
  function close() {
    closing = true;
    clearInterval(timer);
    timer = null;
    host?.close?.();
    service?.close();
  }
  async function drain() {
    close();
    await Promise.allSettled([
      ...pendingCommands,
      ...(pending ? [pending] : []),
      ...(host?.waitPersonalL1Idle ? [host.waitPersonalL1Idle({ abortInFlight: true })] : []),
    ]);
  }
  async function restore() {
    await ready();
    const checkSpaces = spaces();
    let recoveredWorktrees = null;
    if (checkSpaces.includes('personal')) {
      try { recoveredWorktrees = await host.recoverWorktrees({ spaceId: 'personal' }); }
      catch (error) { if (!isScopeUnavailable(error) && error?.code !== 'UW_UNKNOWN_TYPE') throw error; }
    }
    const hasRecoverable = checkSpaces.some(spaceId => {
      let watches;
      try { watches = workspace.repository.listEntities({ spaceId, type: 'ProjectWatch' }); }
      catch (error) { if (isScopeUnavailable(error)) return false; throw error; }
      return watches.some(w =>
        !['completed', 'stopped', 'paused'].includes(w.status) || Object.values(w.actions).some(a => ['intent', 'unknown', 'admitted', 'cancel_unknown'].includes(a.status)));
    });
    if (hasRecoverable && typeof getProjectCollaboration === 'function') {
      // The saved watch is the user's durable opt-in. Enable the same guarded
      // facade before observing recovered tasks; it otherwise defaults off.
      await (await getProjectCollaboration()).enable(true);
    }
    return recoveredWorktrees ? { recoveredWorktrees } : undefined;
  }
  return { ready, state, command, bindExecutionPorts, assertExecution, reserveUsage, invalidate, authorityChanged,
    notificationTarget, noticeCurrent, notifyAttention, personalL1Status, personalL1Dispatch, personalL1Accept,
    personalL1Stop: input => personalGoalControl('personalL1Stop', input),
    personalL1Continue: input => personalGoalControl('personalL1Continue', input),
    personalL1Discard, recoverWorktrees, restore, close, drain, isBusy: () => !!pending || calls > 0 };
}
module.exports = { createProjectWatchDesktop };
