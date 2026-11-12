'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
const contract = require('../src/bot-service-contract');
function call(scopeRef, hooks = {}) {
  const ownerKind = contract.resolveOwnerKind({ schemaVersion: 1, routerVersion: contract.ROUTER_VERSION,
    entrypoint: 'chat', scopeRef, kind: 'submit' });
  const intent = { botId: scopeRef, sourceMessageId: 'saved-user-message' };
  const plan = { schemaVersion: 1, entrypoint: 'chat', adapterId: 'dsh', runtimeKind: 'dsh', cwdIdentity: scopeRef,
    bindingSource: 'bot', resumePolicy: 'explicit-new', contextPolicyRevision: '1', authorityRevision: 0,
    budgetPolicy: contract.createBudgetPolicy({ startedAtWallMs: 1000, deadlineAtWallMs: 2000,
      monotonicStartMs: 0, clockKind: 'monotonic', epoch: 'fixture' }), intent };
  const owner = { ownerKind, ownerRef: 'desktop-chat:owner',
    async resolvePlan() { await hooks.plan?.(); return plan; },
    async findAccepted() { return null; },
    async submit(payload) {
      assert.equal(payload.envelope.scopeRef, scopeRef);
      assert.equal(payload.caller.actorRef, 'host:' + scopeRef);
      hooks.accept?.();
      return { status: 'accepted', acceptedRunRef: { ownerKind, ownerRef: this.ownerRef, runId: scopeRef, generation: 0 } };
    } };
  return { owner, scopeRef, logicalTarget: 'bot:' + scopeRef, ownerNamespace: 'desktop', entrypoint: 'chat',
    caller: { actorRef: 'host:' + scopeRef, authorityRef: 'window:' + scopeRef, scopeRef },
    requestId: 'request', idempotencyKey: 'saved-user-message', intent,
    authorize(request) { assert.equal(request.caller.actorRef, 'host:' + scopeRef); return { allowed: true, revision: 0 }; } };
}
test('interleaved Cordis admissions retain each host capability and original owner', async () => {
  const host = createLocalBotServiceHost(); let release;
  const wait = new Promise(resolve => { release = resolve; });
  const a = host.submit(call('a', { plan: () => wait }));
  const b = await host.submit(call('b'));
  assert.equal(b.acceptedRunRef.runId, 'b'); release();
  assert.equal((await a).acceptedRunRef.runId, 'a');
  assert.equal((await host.close()).nativeRunsSettled, false);
});
test('revoked host authority cannot dispatch and a closed host admits no call', async () => {
  const host = createLocalBotServiceHost(); let accepts = 0;
  const input = call('a', { accept: () => accepts++ });
  input.authorize = () => false;
  await assert.rejects(host.submit(input), { code: 'BOT_SERVICE_DENIED' });
  await host.close();
  await assert.rejects(host.submit(call('a')), { code: 'HOST_ADMISSION_CLOSED' });
  assert.equal(accepts, 0);
});
