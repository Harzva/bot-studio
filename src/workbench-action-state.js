'use strict';

function workbenchNonceKey(botId, { workbenchRevision, panelId, actionId, actionNonce }) {
  return typeof actionNonce === 'string' && actionNonce.trim()
    ? `${botId}:${workbenchRevision}:${panelId}:${actionId}:${actionNonce.trim()}`
    : null;
}

function createWorkbenchActionState(defaultKey) {
  const botLocks = new Map();
  const nonceCache = new Map();

  function withBotLock(botId, task) {
    const key = String(botId || defaultKey);
    const prev = botLocks.get(key) || Promise.resolve();
    const next = prev.then(task, task);
    const cleanup = () => {
      if (botLocks.get(key) === tail) botLocks.delete(key);
    };
    const tail = next.then(cleanup, cleanup);
    botLocks.set(key, tail);
    return next;
  }

  function rememberNonce(nonceKey, result) {
    if (nonceCache.size >= 256) nonceCache.delete(nonceCache.keys().next().value);
    nonceCache.set(nonceKey, result);
  }

  return { withBotLock, nonceCache, rememberNonce };
}

module.exports = { createWorkbenchActionState, workbenchNonceKey };
