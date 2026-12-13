'use strict';

const { Context } = require('@deepseek-ai/cordis');
const { BotServiceFacade } = require('./bot-service-facade');
const { BOT_SERVICE_METHODS } = require('./bot-service-contract');
const HOST_VERSION = 'openbot.cordis-host.v1';
const fail = (code, message) => Object.assign(new Error(message || code), { code });

// An app-private Cordis context exposes one stateless facade. It owns neither
// task runners nor native sessions, and therefore does not claim to drain them.
function createCordisBotServiceHost({ facade: supplied, authority, getOwner, board } = {}) {
  const raw = supplied || new BotServiceFacade({ authority, getOwner });
  if (!raw || BOT_SERVICE_METHODS.some(method => typeof raw[method] !== 'function')) throw fail('BOT_SERVICE_HOST_REQUIRED');
  const context = new Context();
  const inFlight = new Set();
  let state = 'ready';
  let closePromise = null;
  const guarded = {};
  for (const method of BOT_SERVICE_METHODS) guarded[method] = (...args) => {
    if (state !== 'ready') return Promise.reject(fail('HOST_ADMISSION_CLOSED'));
    const operation = Promise.resolve().then(() => raw[method](...args));
    inFlight.add(operation);
    operation.then(() => inFlight.delete(operation), () => inFlight.delete(operation));
    return operation;
  };
  Object.freeze(guarded);
  context.provide('botService');
  context.botService = guarded;
  function readiness() {
    const durable = !board || ['accept', 'findAccepted', 'get', 'cancel'].every(k => typeof board[k] === 'function');
    return Object.freeze({ ready: state === 'ready' && durable && !board?.acceptanceUncertain,
      code: state !== 'ready' ? 'HOST_ADMISSION_CLOSED' : !durable ? 'TASKBOARD_OWNER_MISSING' : board?.acceptanceUncertain ? 'TASK_ACCEPTANCE_UNCERTAIN' : 'READY' });
  }
  async function close(options = {}) {
    if (state === 'stopped') return Object.freeze({ ok: true, status: state, remainingInFlight: 0, nativeRunsSettled: false });
    if (closePromise) return closePromise;
    state = 'draining';
    const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(0, Math.min(options.timeoutMs, 30000)) : 5000;
    closePromise = (async () => {
      let timer;
      const drained = await Promise.race([
        Promise.allSettled([...inFlight]).then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
      clearTimeout(timer);
      if (!drained || inFlight.size) {
        state = 'quarantined';
        return Object.freeze({ ok: false, status: state, remainingInFlight: inFlight.size, nativeRunsSettled: false });
      }
      try {
        if (typeof raw.close === 'function') await raw.close();
        if (context.fiber && typeof context.fiber.dispose === 'function') await context.fiber.dispose();
        state = 'stopped';
        return Object.freeze({ ok: true, status: state, remainingInFlight: 0, nativeRunsSettled: false });
      } catch (_) {
        state = 'quarantined';
        return Object.freeze({ ok: false, status: state, remainingInFlight: 0, nativeRunsSettled: false });
      }
    })();
    try { return await closePromise; } finally { closePromise = null; }
  }
  return Object.freeze({ hostVersion: HOST_VERSION, context, facade: guarded, readiness, close });
}
module.exports = { HOST_VERSION, createCordisBotServiceHost };
