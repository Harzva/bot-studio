'use strict';

const { randomUUID } = require('node:crypto');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const stale = () => fail('TEMP_PAGE_STALE', '页面已切换，请在当前页面重新邀请。');
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);

// Host-only leases. No token or membership is written to disk or exposed to agents.
function createTemporaryBotPages({ getOrganization, getMeetings, getWorkspace, onRevoked = () => {}, newToken = randomUUID }) {
  const owners = new WeakMap();
  function owner(sender) {
    if (!owners.has(sender)) owners.set(sender, { active: null, barrier: Promise.resolve() });
    return owners.get(sender);
  }
  function current(state, lease) { if (state.active !== lease) stale(); }
  function context(input) {
    if (!input || !['space', 'group', 'project', 'meeting'].includes(input.kind) || !identifier(input.id)) {
      fail('TEMP_PAGE_INVALID', '请选择有效的空间、项目或会议。');
    }
    const value = { kind: input.kind, id: input.id };
    if (input.kind !== 'meeting') {
      value.spaceId = input.kind === 'project' ? input.spaceId : input.id;
      if (!identifier(value.spaceId)) fail('TEMP_PAGE_INVALID', '项目必须属于有效的工作空间。');
    }
    return value;
  }
  async function cleanup(lease) {
    if (!lease.service) return;
    // Calling leave synchronously revokes authority before the first await.
    const result = await lease.service.leaveTemporary(lease.token);
    if (result?.ok === false) fail(result.code || 'TEMP_PAGE_CLEANUP_FAILED', result.message || '临时参与尚未退出。');
    if (lease.context.kind !== 'meeting' && result?.removed?.length) {
      await onRevoked(result.removed);
    }
  }
  function revoke(state) {
    const lease = state.active;
    state.active = null;
    if (!lease) return state.barrier;
    const pending = cleanup(lease);
    // Keep a failed cleanup as a closed gate, rather than silently granting a new lease.
    state.barrier = Promise.all([state.barrier, pending]).then(() => undefined);
    return state.barrier;
  }
  async function validate(state, lease) {
    const target = lease.context;
    const service = await (target.kind === 'meeting' ? getMeetings() : getOrganization());
    current(state, lease);
    lease.service = service;
    if (target.kind === 'meeting') {
      const result = await service.view({ meetingId: target.id });
      current(state, lease);
      if (!result?.meeting || result.meeting.status !== 'open') fail('TEMP_PAGE_UNAVAILABLE', '会议已结束或不存在。');
    } else {
      const snapshot = await service.state();
      current(state, lease);
      if (!snapshot.spaces?.some(space => space.id === target.spaceId)) fail('TEMP_PAGE_UNAVAILABLE', '工作空间已不存在。');
      if (target.kind === 'project') {
        const workspace = await getWorkspace();
        current(state, lease);
        await workspace.selection(target.spaceId);
        current(state, lease);
        const project = await workspace.read(target.spaceId, 'Project', target.id);
        current(state, lease);
        if (!project || project.archivedAt || project.status === 'archived') fail('TEMP_PAGE_UNAVAILABLE', '项目已归档或不存在。');
      }
    }
  }
  function enter(sender, input) {
    const state = owner(sender), target = context(input);
    if (state.active && JSON.stringify(state.active.context) === JSON.stringify(target)) return state.active.ready;
    const barrier = revoke(state);
    const lease = { token: 'page_' + newToken(), context: target, service: null, joins: new Map(), joined: new Set() };
    state.active = lease;
    lease.ready = (async () => {
      await barrier; current(state, lease);
      await validate(state, lease); current(state, lease);
      return { ok: true, token: lease.token, ...target };
    })().catch(async error => {
      if (state.active === lease) await revoke(state);
      throw error;
    });
    return lease.ready;
  }
  async function join(sender, input) {
    const state = owner(sender), lease = state.active;
    if (!lease || input?.token !== lease.token) stale();
    if (!identifier(input.botId)) fail('TEMP_PAGE_INVALID', '请选择有效的 Bot。');
    await lease.ready; current(state, lease);
    if (lease.joins.has(input.botId)) return lease.joins.get(input.botId);
    const pending = (async () => {
      // Revalidate targets after every async boundary, including deleted projects.
      await validate(state, lease); current(state, lease);
      const target = lease.context;
      let result;
      try {
        result = await lease.service.joinTemporary({
          ...(target.kind === 'meeting' ? { meetingId: target.id } : { spaceId: target.spaceId }),
          botId: input.botId, sessionId: lease.token
        });
      } catch (error) {
        if (state.active !== lease) await cleanup(lease);
        throw error;
      }
      if (state.active !== lease) { await cleanup(lease); stale(); }
      if (result?.ok === false) return result;
      if (target.kind === 'meeting') return result;
      const space = result.spaces?.find(row => row.id === target.spaceId);
      const duplicate = lease.joined.has(input.botId) || !space?.temporaryBotIds?.includes(input.botId);
      lease.joined.add(input.botId);
      return { ok: true, botId: input.botId, spaceId: target.spaceId, temporary: !!space?.temporaryBotIds?.includes(input.botId), duplicate, state: result };
    })().finally(() => lease.joins.delete(input.botId));
    lease.joins.set(input.botId, pending);
    return pending;
  }
  function leave(sender, input) {
    const state = owners.get(sender);
    if (!state?.active || state.active.token !== input?.token) return Promise.resolve({ ok: true, stale: true });
    return revoke(state).then(() => ({ ok: true }));
  }
  function release(sender) {
    const state = owners.get(sender);
    return state ? revoke(state).then(() => ({ ok: true })) : Promise.resolve({ ok: true });
  }
  return { enter, join, leave, release };
}

function bindTemporaryBotPageLifecycle(window, getCoordinator, onError = () => {}) {
  const contents = window.webContents;
  const release = () => { getCoordinator()?.release(contents).catch(onError); };
  contents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame) release(); });
  contents.on('render-process-gone', release);
  contents.on('destroyed', release);
  window.on('close', release);
}

module.exports = { createTemporaryBotPages, bindTemporaryBotPageLifecycle };
