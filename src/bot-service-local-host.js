'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { createCordisBotServiceHost } = require('./cordis-bot-service-host');
const { ROUTER_VERSION } = require('./bot-service-contract');
const fail = code => Object.assign(new Error(code), { code });

// The context carries a host-created capability for one facade invocation.
// It is neither persisted nor accepted from IPC. Durable facts stay in owners.
function createLocalBotServiceHost() {
  const calls = new AsyncLocalStorage();
  const host = createCordisBotServiceHost({
    authority: { check(request) {
      const call = calls.getStore();
      if (!call || request.scopeRef !== call.scopeRef ||
          request.caller.actorRef !== call.caller.actorRef || request.caller.authorityRef !== call.caller.authorityRef)
        throw fail('BOT_SERVICE_CALLER_MISMATCH');
      return call.authorize(request);
    } },
    getOwner(request) {
      const call = calls.getStore();
      if (!call || request.ownerKind !== call.owner.ownerKind || request.scopeRef !== call.scopeRef ||
          request.entrypoint !== call.entrypoint ||
          ![call.logicalTarget, call.owner.ownerRef].includes(request.logicalTarget) ||
          ![call.ownerNamespace, call.owner.ownerRef].includes(request.ownerNamespace))
        throw fail('BOT_SERVICE_OWNER_MISMATCH');
      return call.owner;
    },
  });
  return Object.freeze({
    readiness: host.readiness,
    close: host.close,
    async submit(call) {
      if (!call || typeof call.authorize !== 'function' || !call.owner || !call.caller)
        throw fail('BOT_SERVICE_HOST_REQUIRED');
      const context = Object.freeze({ ...call, caller: Object.freeze({ ...call.caller }) });
      return calls.run(context, async () => {
        const domain = { entrypoint: call.entrypoint, scopeRef: call.scopeRef,
          logicalTarget: call.logicalTarget, ownerNamespace: call.ownerNamespace, caller: context.caller };
        // A duplicate uses the original plan hash obtained from the original
        // owner. The facade still checks the complete request digest.
        const planHash = call.acceptedPlanHash || (await host.facade.resolvePlan({ ...domain, intent: call.intent })).planHash;
        return host.facade.submit({ schemaVersion: 1, routerVersion: ROUTER_VERSION, ...domain,
          requestId: call.requestId, idempotencyKey: call.idempotencyKey,
          command: { kind: 'submit', intent: call.intent, planHash } });
      });
    },
  });
}
module.exports = { createLocalBotServiceHost };
