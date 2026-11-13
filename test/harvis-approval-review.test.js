'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { observationReviewScope, reviewPrompt, reviewVerdict } = require('../src/harvis-approval-review');

const worker = { id: 'worker', executionLocation: 'node', nodeHostId: 'mac-1', permissionRevision: 1 };
const host = { connected: true, hostId: 'mac-1', epoch: 2, bots: [{id:'worker',cuaPolicyDigest:'d'.repeat(64)}] };
const approval = {
  id: 'request', runId: 'run', remoteTaskId: 'task', sessionId: 'session', botId: 'worker', hostId: 'mac-1',
  screenDriverId: 'official-cua', kind: 'cua', name: 'cua_computer', screenshot: 'secret-value',
  args: { targetId: 'window-1', operation: 'observe', hostVerification: {
    application: 'Fixture', window: 'Test', operation: { operation: 'observe', targetId: 'window-1' },
  } },
};

test('only a verified workstation observation is eligible; unsafe, wrong or changed scope stays separate', () => {
  const project = (a = approval, w = worker, h = host) => observationReviewScope(a, w, h);
  const base = project();
  assert.equal(base.scope.authorityRevision, 1);
  assert.equal(base.scope.targetRevision, 2);
  assert.equal(project({ ...approval, args: { ...approval.args, operation: 'click' } }), null);
  assert.equal(project({ ...approval, args: { ...approval.args, targetId: 'different' } }), null);
  assert.equal(project(approval, { ...worker, nodeHostId: 'other' }), null);
  assert.equal(project(approval, worker, { ...host, connected: false }), null);
  assert.notEqual(project({ ...approval, sessionId: 'other-session' }).scope.operationDigest, base.scope.operationDigest);
  assert.notEqual(project({ ...approval, remoteTaskId: 'other-task' }).scope.operationDigest, base.scope.operationDigest);
  const messages = reviewPrompt(base.description);
  assert.doesNotMatch(JSON.stringify(messages), /secret-value|remoteTaskId|targetId|operationDigest/);
});

test('only exact no-tools decisions can advance; malformed answers escalate', () => {
  const r = (text, tool_calls = [], finishReason = 'stop') => reviewVerdict({ text, tool_calls, finishReason });
  assert.equal(r('{"decision":"allow"}'), 'allow');
  assert.equal(r('{"decision":"deny"}'), 'deny');
  assert.equal(r('{"decision":"escalate"}'), 'escalate');
  for (const text of ['allow', '{"decision":"allow","anything":true}', 'JSON: {"decision":"allow"}', '{}']) {
    assert.equal(r(text), 'escalate');
  }
  assert.equal(r('{"decision":"allow"}', [{ function: 'call' }]), 'escalate');
  assert.equal(r('{"decision":"allow"}', [], 'content_filter'), 'escalate');
  assert.equal(r('{"decision":"allow"}', [], null), 'escalate');
  assert.equal(r('{"decision":"deny","decision":"allow"}'), 'escalate');
});

test('saved modes apply only to the exact approved target, expire, and are revocable', t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { modes } = require('../src/bot-approval-policy');
  const { createObservationSettings, matchesTarget, matchesReviewer, MAX_AGE } = require('../src/harvis-observation-settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-observation-modes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let at = 10;
  const settings = () => createObservationSettings(dir, () => at);
  const desc = observationReviewScope(approval, worker, host).description;
  const reviewer = { id: 'harvis', identity: 'a'.repeat(64) };
  assert.equal(settings().current(worker.id), null);
  const grant = settings().set(modes.AUTONOMOUS, desc, reviewer, null);
  assert.equal(settings().current(worker.id).id, grant.id);
  assert.equal(matchesTarget(grant, desc), true);
  assert.equal(matchesTarget(grant, { ...desc, window: 'Another window' }), false);
  assert.equal(matchesTarget(grant, { ...desc, cuaPolicyDigest: 'e'.repeat(64) }), false);
  assert.equal(matchesTarget(grant, { ...desc, authorityRevision: desc.authorityRevision + 1 }), false);
  assert.equal(settings().current('other'), null);
  assert.throws(() => settings().set(modes.HARVIS, desc, reviewer, null), /changed/);
  assert.equal(settings().set(modes.ASK, desc, null, grant.id), null);
  const auto = settings().set(modes.HARVIS, desc, reviewer, null);
  assert.equal(auto.mode, modes.HARVIS);
  assert.equal(matchesReviewer(auto, reviewer), true);
  assert.equal(matchesReviewer(auto, { ...reviewer, identity: 'b'.repeat(64) }), false);
  assert.equal(matchesReviewer(auto, { ...reviewer, id: 'other' }), false);
  assert.equal(matchesReviewer({ ...auto, reviewerIdentity: undefined }, reviewer), false);
  at += MAX_AGE;
  assert.equal(settings().current(worker.id), null);
});

test('chatOnce preserves the actual provider terminal state for review', async t => {
  const server = require('node:http').createServer((req, res) => {
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({ choices:[{ finish_reason:'content_filter', message:{ content:'{"decision":"allow"}' } }] }));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const result = await require('../src/llm').chatOnce({ apiKey:'fixture', model:'fixture',
    baseUrl:'http://127.0.0.1:'+server.address().port+'/v1', messages:[{role:'user',content:'fixture'}] });
  assert.equal(result.finishReason,'content_filter');
  assert.equal(reviewVerdict(result),'escalate');
});

test('review transport sends no review body to a different endpoint via HTTP redirect', async t => {
  const http = require('node:http');
  let redirected = 0;
  async function listen(fn) {
    const server = http.createServer(fn);
    t.after(() => { server.closeAllConnections(); server.close(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  }
  const other = await listen((_req, res) => { redirected++; res.end('{}'); });
  const origin = await listen((req, res) => {
    req.resume();
    res.writeHead(307, { Location: other + '/relay' }).end();
  });
  await assert.rejects(require('../src/llm').chatOnce({ apiKey: 'fixture', model: 'fixture', baseUrl: origin,
    messages: [{ role: 'user', content: 'scoped fixture' }], rejectRedirect: true }));
  assert.equal(redirected, 0);
});

test('host never sends a node approval after a standing grant changes or is revoked during review', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-observation-host-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = 'node_approval_' + 'c'.repeat(64);
  const approvals = new Map([[id, { ...approval, id }]]);
  const reviewer = { id: 'harvis', name: 'HarvisBrain', createdAt: 1 };
  const bindings = { executorId: 'legacy', transport: null, model: 'configured-a', revision: 1, generation: 1 };
  const api = { model: bindings.model, apiKey: 'synthetic', providerId: 'one', baseUrl: 'http://localhost:1111' };
  const bots = new Map([[worker.id, worker], [reviewer.id, reviewer]]);
  const requests = [], receipts = [], sent = [], changes = [], handlers = new Map();
  let release;
  const req = require('node:module').createRequire(path.join(__dirname, '../main.js'));
  const context = vm.createContext({
    require: req, crypto: require('node:crypto'), AbortController, ownsInstanceLock: true, harvisApprovalPolicy: null,
    toolHistory: { recordApprovalDecision: row => (receipts.push(row), true) },
    currentState: { bots: [...bots.values()], primaryBotId: reviewer.id },
    primaryIdentity: require('../src/primary-identity').primaryIdentity,
    remoteExecution: { approvals, statusForHost: () => host,
      approve: async (key, allow) => (sent.push([key, allow]), approvals.delete(key), { ok: true, decision: { ok: allow } }) },
    botById: id => bots.get(id), isNodeBot: id => id === worker.id, hasWorkspaceBinding: () => false,
    executorService: { binding: () => bindings }, currentApiDispatch: () => ({ api: { ...api } }),
    app: { getPath: () => dir }, assertExecutionOpen() {}, settingsCommitContext: { assertCurrent() {} },
    validBotId: require('../src/persistence').validBotId,
    win: { isDestroyed: () => false }, dialog: { showMessageBox: async () => ({ response: 1 }) },
    handle: (name, fn) => handlers.set(name, fn), uiText: text => text,
    sendWorkbench: (name, value) => changes.push([name, value.botId]),
    // Keep the provider result pending even when aborted so the host's fence
    // must reject a late allow independently of transport cancellation.
    llm: { chatOnce: options => (requests.push(options), new Promise(resolve => { release = resolve; })) },
  });
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  function segment(start, end) {
    const offset = source.indexOf(start);
    const limit = source.indexOf(end, offset);
    assert(offset >= 0 && limit > offset);
    return source.slice(offset, limit);
  }
  vm.runInContext(segment('const pendingHarvisReviews', 'function finishCompanionRun') +
    segment("handle('tool:review-with-harvis'", "handle('tool:approve'") +
    '\nthis.reviewStanding = id => requestHarvisObservationReview(id, observationStore().current("worker"));', context);
  const setMode = (mode, expectedGrantId) => handlers.get('tool:observation-mode')(null, {
    botId: worker.id, approvalId: id, mode, expectedGrantId,
  });
  let grant = (await setMode('harvis', null)).grant;
  assert(grant?.id);
  assert.equal(grant.reviewerIdentity, undefined);
  assert.equal(grant.needsReauthorization, false);
  bindings.revision++; // Completing ordinary chat advances receipt, not identity.
  assert.equal((await handlers.get('tool:observation-mode')(null, { botId: worker.id })).grant.needsReauthorization, false);

  api.providerId = 'two'; api.model = bindings.model = 'configured-b'; bindings.revision++; reviewer.settingsRevision = 1;
  assert.equal((await handlers.get('tool:observation-mode')(null, { botId: worker.id })).grant.needsReauthorization, true);
  assert.equal((await context.reviewStanding(id)).code, 'HARVIS_REVIEW_NOT_AVAILABLE');
  assert.equal(requests.length, 0);
  grant = (await setMode('harvis', grant.id)).grant;

  const late = context.reviewStanding(id);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'configured-b');
  assert.equal((await setMode('ask', grant.id)).ok, true);
  assert.equal(requests[0].signal.aborted, true);
  release({ text: '{"decision":"allow"}', finishReason: 'stop', tool_calls: [] });
  assert.equal((await late).code, 'HARVIS_REVIEW_REVOKED');
  assert.equal(receipts.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(approvals.has(id), true);
  assert.deepEqual(changes.map(x => x.join(':')), Array(3).fill('tool:observation-mode-changed:worker'));

  const allowed = handlers.get('tool:review-with-harvis')(null, { id });
  release({ text: '{"decision":"allow"}', finishReason: 'stop', tool_calls: [] });
  assert.equal((await allowed).decision, 'approved');
  assert.equal(receipts[0].actor.id, reviewer.id);
  assert.equal(receipts[0].scope.callId, id);
  assert.deepEqual(sent, [[id, true]]);
});
