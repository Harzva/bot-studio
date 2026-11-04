'use strict';
const { createNativeMacComputerTools, createMacComputerAuthority } = require('./mac-computer-tools');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const fields = ['botId', 'runId', 'sourceMessageId', 'hostId'];
// Host-only adapter. The caller supplies a persisted-source guard and explicit
// opt-in; model arguments cannot select authority or install/enable a plugin.
async function createNativeMacComputerTurn({ enabled, bot, scope, assertOwner, computer,
  nodePath, signal, approve, onEvent, trackDependency, abortRun, backend = 'mac' } = {}) {
  if (!['mac', 'cua'].includes(backend)) fail('MAC_COMPUTER_BACKEND_INVALID');
  if (enabled !== true) fail('MAC_COMPUTER_OPT_IN_REQUIRED');
  if (!scope || fields.some(k => typeof scope[k] !== 'string' || !scope[k]) ||
      scope.botId !== bot?.id || typeof assertOwner !== 'function' ||
      typeof computer?.status !== 'function' || typeof computer?.invoke !== 'function' || typeof computer?.closeTurn !== 'function') fail('MAC_COMPUTER_OWNER_REQUIRED');
  const owner = Object.freeze(Object.fromEntries(fields.map(k => [k, scope[k]])));
  const local = new AbortController();
  const bound = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
  function guard() {
    if (bound.aborted) fail('ABORTED');
    const current = assertOwner(owner);
    if (current?.then) { Promise.resolve(current).catch(() => {}); fail('ASYNC_EXECUTION_GUARD'); }
    if (!current || fields.some(k => current[k] !== owner[k])) fail('MAC_COMPUTER_OWNER_CHANGED');
  }
  guard();
  const status = computer.status();
  const identity = value => backend === 'cua' ? [value.driverVersion, value.binarySha256] : [value.epoch, value.releaseDigest];
  if (status.enabled !== true || (backend === 'cua'
    ? status.driverVersion !== '0.38.0' || !/^[a-f0-9]{64}$/.test(status.binarySha256 || '')
    : !status.releaseDigest || !Number.isSafeInteger(status.epoch))) fail('MAC_COMPUTER_PLUGIN_DISABLED');
  const generation = identity(status);
  const live = () => {
    guard();
    const value = computer.status();
    if (!value.enabled || JSON.stringify(identity(value)) !== JSON.stringify(generation)) fail('MAC_COMPUTER_GENERATION_CHANGED');
  };
  let abortRequested = false;
  const requestAbortOnce = () => {
    const requestOwnerAbort = !abortRequested;
    abortRequested = true; // Set before synchronous abort listeners can re-enter.
    local.abort();
    if (requestOwnerAbort) {
      // Cancellation must drain even if the owner's abort callback fails.
      try { const result = abortRun?.(); if (result?.then) Promise.resolve(result).catch(() => {}); } catch (_) {}
    }
  };
  const sessionBinding = bot.executorBinding && Object.fromEntries(Object.entries(bot.executorBinding).filter(([key]) => !['revision', 'generation'].includes(key)));
  const bridge = await createNativeMacComputerTools({ ...owner, nodePath, signal: bound,
    guard: live, sessionScope: { backend, botId: owner.botId, hostId: owner.hostId, generation, agent: bot.agent, workspaceBinding: bot.workspaceBinding, executorBinding: sessionBinding, permissionRevision: bot.permissionRevision, settingsRevision: bot.settingsRevision }, onEvent, trackDependency,
    abortRun: requestAbortOnce,
    [backend === 'cua' ? 'cuaInvoke' : 'invoke']: (args, context) => {
      live();
      if (context.botId !== owner.botId || context.runId !== owner.runId) fail('MAC_COMPUTER_OWNER_CHANGED');
      return computer.invoke(args, { ...context, ...owner, turnSignal: bound, guard: live, approve });
    }, close: () => computer.closeTurn(owner) });
  try {
    live();
    const authority = createMacComputerAuthority({ bot, mcpServers: bridge.mcpServers, signal: bridge.authoritySignal, guard: live });
    const close = () => { local.abort(); return bridge.close(); };
    return { ...bridge, owner, guard: live, close,
      // Only pass this into the same host run. No durable task/config write.
      executionOptions: Object.freeze({ mcpServers: bridge.mcpServers,
        workspaceMacComputerAuthority: authority, macComputerSessionIdentity: bridge.sessionIdentity,
        beforeExecute: live, signal: bound }),
      // Takeover/stop permanently revokes this turn. Resuming requires a fresh
      // source-bound turn and fresh observations; no input queue is restored.
      revoke: () => { requestAbortOnce(); return bridge.close(); } };
  } catch (error) { await bridge.close(); throw error; }
}
module.exports = { createNativeMacComputerTurn };
