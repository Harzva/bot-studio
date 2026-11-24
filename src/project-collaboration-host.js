'use strict';
// Optional presentation/command bridge over the existing workspace and coordinator.
// Feature disable tears down module subscriptions; it does not delete host facts.
function createProjectCollaborationHost({ getWorkspace, getTeamAsync, assertOpen, onChanged = () => {}, createBridge } = {}) {
  let workspace, team, teamPending, bridge, personalBridge, closePromise, closed = false, closing = false, authorityVersion = 0, activeCalls = 0;
  const listeners = new Set();
  function authorize(selection) {
    if (closed || closing || !workspace) return false;
    try {
      assertOpen(); workspace.selection(selection.spaceId);
      if (selection.projectId) workspace.read(selection.spaceId, 'Project', selection.projectId);
      if (selection.botId) {
        const scope = workspace.selection(selection.spaceId);
        if (!scope.bots.some(bot => bot.id === selection.botId || workspace.botReference(selection.spaceId, bot.id).id === selection.botId)) return false;
      }
      return true;
    } catch (_) { return false; }
  }
  function createBridgePorts(withTeam) {
    return {
      getWorkspace: async () => { assertOpen(); workspace = await getWorkspace(); return workspace; },
      ...(withTeam ? {
        getTeamAsync: async current => {
          const init = (async () => {
            try {
              team = await getTeamAsync(current, authorize);
              return team;
            } finally {
              if (teamPending === init) teamPending = null;
            }
          })();
          teamPending = init;
          return init;
        }
      } : {}),
      authorize, getAuthorityVersion: () => authorityVersion,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }
    };
  }
  function instance() {
    if (closed || closing) throw Object.assign(new Error('工程协作已关闭'), { code: 'PC_CLOSED' });
    if (!bridge) bridge = (createBridge || require('@openbot/project-collaboration/adapters/desktop.cjs').createDesktopBridge)(createBridgePorts(true));
    return bridge;
  }
  function personalInstance() {
    if (closed || closing) throw Object.assign(new Error('工程协作已关闭'), { code: 'PC_CLOSED' });
    if (!personalBridge) {
      personalBridge = require('@openbot/project-collaboration/adapters/desktop.cjs').createDesktopBridge(createBridgePorts(false));
    }
    return personalBridge;
  }
  return {
    async enable(value) {
      assertOpen();
      if (!value && personalBridge) await personalBridge.setEnabled(false);
      return instance().setEnabled(value);
    },
    isBusy() { return activeCalls > 0 || !!(teamPending && !team) || !!team?.isBusy(); },
    async call(method, selection, input) {
      assertOpen(); activeCalls++;
      try {
        const mainBridge = instance();
        if (!createBridge && selection?.spaceId === 'personal' && mainBridge.enabled) {
          const personal = personalInstance();
          if (!personal.enabled) await personal.setEnabled(true);
          return await personal.call(method, selection, input);
        }
        return await mainBridge.call(method, selection, input);
      } finally { activeCalls--; }
    },
    invalidate(type = 'changed', payload = {}) {
      if (closed || closing) return;
      if (type !== 'changed') { authorityVersion++; team?.policyChanged(); }
      const event = { type, ...(payload.spaceId ? { spaceId: payload.spaceId } : {}) };
      for (const listener of [...listeners]) { try { listener(event); } catch (_) {} }
      if (bridge?.enabled) onChanged(event);
    },
    async close() {
      if (closed) return;
      if (closePromise) return closePromise;
      closing = true; authorityVersion++;
      bridge?.dispose(); personalBridge?.dispose(); listeners.clear();
      closePromise = (async () => {
        if (teamPending) { try { await teamPending; } catch (_) {} }
        const receipt = await team?.close();
        if (receipt?.requiresReview || receipt?.activeRunIds?.length) throw Object.assign(new Error('工程协作执行尚未确认停止，请稍后重试退出。'), { code: 'PC_CLOSE_PENDING' });
        closed = true;
      })().catch(error => { closePromise = null; throw error; });
      return closePromise;
    }
  };
}
module.exports = { createProjectCollaborationHost };
