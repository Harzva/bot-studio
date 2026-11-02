'use strict';
// Reused under repository MIT license from native-team-async-module
// 6ed60cc280045bab4180bc84dab622a54a037523; project contract changes documented
// in docs/project-async-contract.md.
// Process-wide admission for a real Bot across conversations and spaces.
// This owns no task state, credentials, model budget or durable queue.
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const fail = code => Object.assign(new Error(code), { code });
const keyForBot = botId => {
  if (typeof botId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(botId)) throw fail('BOT_RUNTIME_INVALID_ID');
  return 'bot:' + botId;
};
// Matches UnifiedWorkspaceService.botReference; callers pass trusted resolved
// space/BOT identity, never projectId/taskId, so projects share one admission.
function workspaceBotIdentity({ spaceId, botId, botRef } = {}) {
  if (typeof spaceId !== 'string' || !spaceId || spaceId.length > 200) throw fail('BOT_RUNTIME_INVALID_ID');
  const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const generated = botId ? 'botref_' + hash([spaceId, botId]).slice(0, 40) : null;
  if (botRef && (botRef.type !== 'BotInstanceRef' || typeof botRef.id !== 'string' || generated && generated !== botRef.id)) throw fail('BOT_RUNTIME_INVALID_ID');
  const id = botRef?.id || generated;
  if (!id) throw fail('BOT_RUNTIME_INVALID_ID');
  return 'workspace_' + hash([spaceId, id]);
}
const keyForWorkspaceBot = input => keyForBot(workspaceBotIdentity(input));
function createBotRuntimeGate({ clock = Date.now } = {}) {
  const context = new AsyncLocalStorage(), held = new Map(), queues = new Map();
  function pump(key) {
    if (held.has(key)) return;
    const queue = queues.get(key);
    while (queue?.length) {
      const waiter = queue.shift();
      waiter.cleanup();
      if (waiter.signal?.aborted || clock() >= waiter.deadlineAt) {
        waiter.reject(fail(waiter.signal?.aborted ? 'ABORTED' : 'BOT_RUNTIME_DEADLINE')); continue;
      }
      const lease = { key, ownerId: waiter.ownerId, active: true };
      held.set(key, lease);
      const ticket = Object.freeze({
        run(fn) {
          if (!lease.active || held.get(key) !== lease) throw fail('BOT_RUNTIME_STALE_CONTEXT');
          const parent = context.getStore() || new Map(), next = new Map(parent); next.set(key, lease);
          return context.run(next, fn);
        },
        release() {
          if (!lease.active) return;
          lease.active = false; if (held.get(key) === lease) held.delete(key); pump(key);
        }
      });
      waiter.resolve(ticket); break;
    }
    if (!queue?.length) queues.delete(key);
  }
  function acquire({ resourceKey, signal, deadlineAt = clock() + 900000, runId = null, ownerId = runId } = {}) {
    if (typeof resourceKey !== 'string' || !resourceKey.startsWith('bot:') || !Number.isSafeInteger(deadlineAt)) return Promise.reject(fail('BOT_RUNTIME_INVALID_ADMISSION'));
    const inherited = context.getStore()?.get(resourceKey);
    if (inherited) return Promise.reject(fail(inherited.active ? 'BOT_RUNTIME_NESTED_ADMISSION' : 'BOT_RUNTIME_STALE_CONTEXT'));
    if (signal?.aborted || clock() >= deadlineAt) return Promise.reject(fail(signal?.aborted ? 'ABORTED' : 'BOT_RUNTIME_DEADLINE'));
    return new Promise((resolve, reject) => {
      const queue = queues.get(resourceKey) || [];
      let timer;
      const item = { resourceKey, ownerId, signal, deadlineAt, resolve, reject, cleanup: () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); } };
      function abort() {
        const index = queue.indexOf(item);
        if (index < 0) return;
        queue.splice(index, 1); item.cleanup(); reject(fail(signal?.aborted ? 'ABORTED' : 'BOT_RUNTIME_DEADLINE'));
        if (!queue.length) queues.delete(resourceKey);
      }
      timer = setTimeout(abort, Math.max(1, deadlineAt - clock())); timer.unref?.();
      signal?.addEventListener('abort', abort, { once: true }); queue.push(item); queues.set(resourceKey, queue); pump(resourceKey);
    });
  }
  function runForBot(botId, fn, options = {}) {
    const key = keyForBot(botId), inherited = context.getStore()?.get(key);
    if (inherited) {
      if (!inherited.active || held.get(key) !== inherited) {
        if (!options.ownerId) return Promise.reject(fail('BOT_RUNTIME_STALE_CONTEXT'));
        // A separately authorized new task may outlive its parent's async
        // context; it acquires afresh, never inherits the expired lease.
        const next = new Map(context.getStore()); next.delete(key);
        return context.run(next, () => runForBot(botId, fn, options));
      }
      if (options.ownerId && inherited.ownerId && options.ownerId !== inherited.ownerId) return Promise.reject(fail('BOT_RUNTIME_BUSY'));
      if (options.signal?.aborted) return Promise.reject(fail('ABORTED'));
      return Promise.resolve().then(fn);
    }
    return acquire({ resourceKey: key, ...options }).then(async ticket => {
      try { return await ticket.run(fn); } finally { ticket.release(); }
    });
  }
  return Object.freeze({ acquire, runForBot, keyForBot, keyForWorkspaceBot,
    runForWorkspaceBot: (input, fn, options) => runForBot(workspaceBotIdentity(input), fn, options),
    snapshot: () => ({ held: [...held.keys()], queued: [...queues.entries()].map(([key, entries]) => ({ key, count: entries.length })) }) });
}
const sharedBotRuntimeGate = createBotRuntimeGate();
module.exports = { createBotRuntimeGate, sharedBotRuntimeGate, keyForBot, keyForWorkspaceBot, workspaceBotIdentity };
