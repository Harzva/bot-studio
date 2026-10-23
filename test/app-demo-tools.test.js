'use strict';
// Injected host fixtures exercise the real tool policy; no native/recording services run.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createToolPolicy, getTool, needsApproval, encodeResult, LIMITS, redact, redactDemoApprovalArgs } = require('../src/tools');
const { createHash } = require('node:crypto');
const { freezeDemoContract } = require('../src/app-demo-tools');

const args = { planRef: 'f7ee1b76-ff07-4bf1-9837-27bb96c66b8b', planHash: 'a'.repeat(64) };
const targetId = 'c'.repeat(32);
const contract = () => ({ ...args, source: 'application', target: { targetId, title: 'Owned acceptance window' }, steps: [{ narration: '测试分镜', action: { type: 'press', locatorId: 'actual-owned-locator' }, holdMs: 5000 }], maxRecordingSeconds: 30 });
const draft = () => JSON.stringify({ maxRecordingSeconds: 30, steps: [{ narration: 'host validates detailed step' }], voice: 'Tingting', rate: 180 });
function policy(options = {}) {
  return createToolPolicy({ callModel: async () => assert.fail('No model needed'), allowedTools: ['app_demo_prepare', 'app_demo_run'], ...options });
}
function call(p, name, value, id = 'actual_call_1') {
  const [raw] = p.acceptReply({ tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(value) } }] });
  return p.executeCall(raw);
}
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test('each optional tool appears only with its corresponding host dependency', () => {
  const names = deps => policy({ deps }).schemas.map(t => t.function.name);
  assert.deepEqual(names({}), []);
  assert.deepEqual(names({ appDemoPrepare() {} }), ['app_demo_prepare']);
  assert.deepEqual(names({ appDemoRun() {} }), ['app_demo_run']);
  assert.deepEqual(names({ appDemoPreview() {} }), []);
  assert.equal(needsApproval('app_demo_prepare'), false);
  assert.equal(needsApproval('app_demo_run'), true);
});

test('safe prepare delegates all five actions with policy identity and bounded signal', async () => {
  for (const value of [{ action: 'list-apps' }, { action: 'inspect', source: 'app' }, { action: 'inspect', source: 'application', targetId }, { action: 'plan', draft: draft() }, { action: 'status' }, { action: 'stop' }]) {
    let observed;
    const p = policy({ context: { botId: 'trusted-bot', taskId: 'trusted-task' }, approve: () => assert.fail('safe prepare must not request approval'), deps: { appDemoPrepare: (a, c) => { observed = { a, c }; return { prepared: true }; } } });
    assert.equal((await call(p, 'app_demo_prepare', value)).outcome.ok, true);
    assert.deepEqual(observed.a, value);
    assert.equal(observed.c.callId, 'actual_call_1');
    assert.equal(observed.c.botId, 'trusted-bot');
    assert.equal(observed.c.taskId, 'trusted-task');
    assert(observed.c.signal instanceof AbortSignal);
  }
});

test('prepare rejects identity/path injection, wrong action shape, invalid JSON and UTF8 byte overflow', async () => {
  const values = [
    { action: 'inspect', source: 'app', targetId }, { action: 'inspect', source: 'application' },
    { action: 'inspect', source: 'application', targetId: 'pid:123' }, { action: 'inspect', source: 'room' },
    { action: 'list-apps', botId: 'forged' }, { action: 'stop', pid: 123 },
    { action: 'plan', draft: '{' }, { action: 'plan', draft: JSON.stringify({ maxRecordingSeconds: 181, steps: [{}], voice: 'v', rate: 180 }) },
    { action: 'plan', draft: JSON.stringify({ maxRecordingSeconds: 1.5, steps: [{}], voice: 'v', rate: 180 }) },
    { action: 'plan', draft: JSON.stringify({ maxRecordingSeconds: 30, steps: [{}], voice: 'v', rate: 180, path: '/fake' }) },
    { action: 'plan', draft: JSON.stringify({ maxRecordingSeconds: 30, steps: [{ narration: '中'.repeat(23000) }], voice: 'v', rate: 180 }) }
  ];
  for (const value of values) {
    const p = policy({ deps: { appDemoPrepare: () => assert.fail('invalid prepare reached host') } });
    assert.equal((await call(p, 'app_demo_prepare', value)).outcome.ok, false, JSON.stringify(value).slice(0, 120));
  }
});

test('prepare rejection explains self inspect binding and refuses rather than ignores targetId', async () => {
  let calls = 0;
  const p = policy({ deps: { appDemoPrepare: () => { calls++; assert.fail('Invalid own target selection reached host'); } } });
  const result = await call(p, 'app_demo_prepare', { action: 'inspect', source: 'app', targetId });
  assert.equal(result.outcome.code, 'APP_DEMO_INVALID_PARAMS');
  assert(result.outcome.error.includes('{"action":"inspect","source":"app"}'));
  assert.match(result.outcome.error, /同一窗口/);
  assert.match(result.outcome.error, /不要list-apps或提供targetId/);
  assert.match(result.outcome.error, /未执行观察或动作/);
  assert.equal(calls, 0);
  const feedback = JSON.parse(result.content);
  assert.match(feedback.error, /不要list-apps或提供targetId/);
});

test('prepare rejection gives distinct external/plan/action-only call shapes without host retries', async () => {
  const cases = [
    [{ action: 'inspect', source: 'application' }, /必须先list-apps并明确选择窗口/],
    [{ action: 'inspect', source: 'application', targetId: 'Z'.repeat(32) }, /本轮list-apps返回的32位小写十六进制ID/],
    [{ action: 'plan', draft: draft(), source: 'app' }, /plan只接受.*不要附加source或targetId/],
    [{ action: 'list-apps', source: 'app' }, /list-apps只接受.*不要附加source、targetId或draft/],
    [{ action: 'status', draft: '{}' }, /status只接受.*不要附加source、targetId或draft/],
    [{ action: 'stop', targetId }, /stop只接受.*不要附加source、targetId或draft/]
  ];
  for (const [value, expected] of cases) {
    let calls = 0;
    const p = policy({ deps: { appDemoPrepare: () => { calls++; assert.fail('Invalid action reached host'); } } });
    const result = await call(p, 'app_demo_prepare', value);
    assert.equal(result.outcome.code, 'APP_DEMO_INVALID_PARAMS');
    assert.match(JSON.parse(result.content).error, expected);
    assert.equal(calls, 0);
  }
});

test('denial follows real policy approval after preview and never executes', async () => {
  const order = [];
  const p = policy({ deps: { appDemoPreview: () => { order.push('preview'); return contract(); }, appDemoRun: () => assert.fail('denied execution') }, approve: req => { order.push('approval'); assert.equal(req.id, 'actual_call_1'); return { ok: false, reason: '用户拒绝', approvalId: 'actual_denial' }; } });
  const result = await call(p, 'app_demo_run', args);
  assert.equal(result.outcome.code, 'DENIED');
  assert.deepEqual(order, ['preview', 'approval']);
});

test('missing approval channel cannot reuse inherited contract/approval authority', async () => {
  const p = policy({ context: { demoContract: Object.freeze(contract()), approvalId: 'prior_approval' }, deps: { appDemoPreview: contract, appDemoRun: () => assert.fail('No current approval channel') } });
  assert.equal((await call(p, 'app_demo_run', args)).outcome.code, 'DENIED');
});

test('approval receives entire deeply frozen contract and run receives the identical preview and real IDs', async () => {
  const full = contract();
  full.details = { long: '中文'.repeat(4000), tail: 'FULL_CONTRACT_END' };
  let approved = false, executed = false;
  const p = policy({ context: { botId: 'trusted', callId: 'forged', approvalId: 'forged', demoContract: { forged: true } }, deps: {
    appDemoPreview: (a, c) => { assert(Object.isFrozen(a)); assert.deepEqual(a, args); assert.equal(c.callId, 'actual_call_1'); assert(c.signal instanceof AbortSignal); return full; },
    appDemoRun: (a, c) => { executed = true; assert(approved); assert.deepEqual(a, args); assert.equal(c.demoContract, full); assert.equal(c.callId, 'actual_call_1'); assert.equal(c.approvalId, 'actual_approval_42'); assert.equal(c.botId, 'trusted'); assert(c.signal instanceof AbortSignal); return { status: 'completed' }; }
  }, approve: req => {
    assert.equal(req.args.hostVerification, full);
    assert(Object.isFrozen(full)); assert(Object.isFrozen(full.steps)); assert(Object.isFrozen(full.steps[0].action));
    assert(req.desc.includes(JSON.stringify(full, null, 2)));
    assert(req.desc.includes('FULL_CONTRACT_END'));
    assert.throws(() => { full.steps[0].action.type = 'type'; }, TypeError);
    req.args.planHash = 'b'.repeat(64); // Approval presentation cannot replace execution args.
    approved = true;
    return { ok: true, approvalId: 'actual_approval_42' };
  } });
  assert.equal((await call(p, 'app_demo_run', args)).outcome.ok, true);
  assert(executed);
});

test('missing, mismatched, invalid and oversized previews fail before approval/execution', async () => {
  const bad = [undefined, null, {}, { ...contract(), planHash: 'b'.repeat(64) }, { ...contract(), planRef: '0'.repeat(36) }, { ...contract(), steps: [{ value: Infinity }] }, { ...contract(), payload: 'x'.repeat(262144) }];
  for (const value of bad) {
    const p = policy({ approve: () => assert.fail('bad preview approved'), deps: { appDemoPreview: () => value, appDemoRun: () => assert.fail('bad preview executed') } });
    assert.match((await call(p, 'app_demo_run', args)).outcome.code, /^APP_DEMO_CONTRACT_/);
  }
  const p = policy({ approve: () => assert.fail('missing preview approved'), deps: { appDemoRun: () => assert.fail('missing preview executed') } });
  assert.equal((await call(p, 'app_demo_run', args)).outcome.code, 'APP_DEMO_PREVIEW_REQUIRED');
  let reads = 0;
  const dynamic = { ...contract() };
  Object.defineProperty(dynamic, 'planHash', { enumerable: true, get() { reads++; return args.planHash; } });
  assert.throws(() => freezeDemoContract(dynamic, args), { code: 'APP_DEMO_CONTRACT_INVALID' });
  assert.equal(reads, 0);
});

test('run accepts only UUID/hash and direct invocation cannot bypass preview', async () => {
  for (const value of [{ ...args, pid: 1 }, { ...args, botId: 'fake' }, { ...args, path: '/fake' }, { ...args, hostVerification: contract() }, { ...args, planRef: 'fake' }, { ...args, planHash: 'g'.repeat(64) }]) {
    const p = policy({ deps: { appDemoPreview: () => assert.fail('invalid run previewed'), appDemoRun: () => assert.fail('invalid run executed') }, approve: () => assert.fail('invalid run approved') });
    assert.equal((await call(p, 'app_demo_run', value)).outcome.ok, false);
  }
  assert.throws(() => getTool('app_demo_run').run(args, { appDemoRun: () => assert.fail('direct execution') }, {}), { code: 'APP_DEMO_CONTRACT_REQUIRED' });
  let seen;
  const p = policy({ context: { approvalId: 'inherited_wrong' }, approve: () => true, deps: { appDemoPreview: contract, appDemoRun: (_a, c) => { seen = c.approvalId; return {}; } } });
  assert.equal((await call(p, 'app_demo_run', args)).outcome.ok, true);
  assert.equal(seen, undefined);
});

test('cancel during preview reaches host and never opens approval', async () => {
  const controller = new AbortController(), entered = deferred();
  let signal;
  const p = policy({ signal: controller.signal, approve: () => assert.fail('cancelled preview approved'), deps: { appDemoPreview: (_a, c) => { signal = c.signal; entered.resolve(); return new Promise(() => {}); }, appDemoRun: () => assert.fail('cancelled preview executed') } });
  const pending = call(p, 'app_demo_run', args);
  await entered.promise; controller.abort();
  await assert.rejects(pending, { code: 'ABORTED' });
  assert.equal(signal.aborted, true);
});

test('cancel during execution reaches real policy child signal and does not continue', async () => {
  const controller = new AbortController(), entered = deferred();
  let signal, count = 0;
  const p = policy({ signal: controller.signal, approve: () => ({ ok: true, approvalId: 'approved' }), deps: { appDemoPreview: contract, appDemoRun: (_a, c) => { count++; signal = c.signal; entered.resolve(); return new Promise(() => {}); } } });
  const pending = call(p, 'app_demo_run', args);
  await entered.promise; controller.abort();
  await assert.rejects(pending, { code: 'ABORTED' });
  assert.equal(signal.aborted, true); assert.equal(count, 1);
  assert.throws(() => call(p, 'app_demo_run', args, 'actual_call_2'), { code: 'ABORTED' });
  assert.equal(count, 1);
});

test('dedicated execution timeout cancels host without extending prepare/default tool timeouts', async () => {
  let runSignal;
  const runPolicy = policy({ toolTimeoutMs: 5, appDemoTimeoutMs: 40, approve: () => true, deps: { appDemoPreview: contract, appDemoRun: async (_a, c) => { runSignal = c.signal; await new Promise(resolve => setTimeout(resolve, 15)); return {}; } } });
  assert.equal((await call(runPolicy, 'app_demo_run', args)).outcome.ok, true);
  assert.equal(runSignal.aborted, false);
  const preparePolicy = policy({ toolTimeoutMs: 5, appDemoTimeoutMs: 40, deps: { appDemoPrepare: () => new Promise(() => {}) } });
  assert.equal((await call(preparePolicy, 'app_demo_prepare', { action: 'status' })).outcome.code, 'TIMEOUT');
  const timeoutPolicy = policy({ toolTimeoutMs: 50, appDemoTimeoutMs: 5, approve: () => true, deps: { appDemoPreview: contract, appDemoRun: (_a, c) => { runSignal = c.signal; return new Promise(() => {}); } } });
  assert.equal((await call(timeoutPolicy, 'app_demo_run', args)).outcome.code, 'TIMEOUT');
  assert.equal(runSignal.aborted, true);
});

test('demo timeout defaults to 300000 and clamps at 600000; observation remains separately bounded', async () => {
  const original = global.setTimeout;
  const scheduled = [];
  global.setTimeout = (fn, ms, ...rest) => { scheduled.push(ms); return original(fn, ms, ...rest); };
  try {
    for (const options of [{}, { appDemoTimeoutMs: 999999 }]) {
      scheduled.length = 0;
      const p = policy({ ...options, toolTimeoutMs: 17, approve: () => true, deps: { appDemoPreview: contract, appDemoRun: () => ({}) } });
      assert.equal((await call(p, 'app_demo_run', args)).outcome.ok, true);
      assert.equal(scheduled.at(-1), options.appDemoTimeoutMs ? 600000 : 300000);
      assert.equal(scheduled[0], 17); // Preview uses the ordinary tool budget.
    }
    scheduled.length = 0;
    const p = policy({ toolTimeoutMs: 17, appDemoTimeoutMs: 600000, appRecordingTimeoutMs: 23, allowedTools: ['app_observe'], deps: { appObserve: () => ({ status: 'fixture-only' }) } });
    await call(p, 'app_observe', { action: 'record', source: 'app', durationSeconds: 1 });
    assert.equal(scheduled.at(-1), 23);
  } finally { global.setTimeout = original; }
});

test('existing supervision preview/approval context remains unchanged', async () => {
  const full = { checks: [{ file: 'result.txt', contains: 'OK' }] };
  let received;
  const p = policy({ allowedTools: ['supervision_start'], approve: req => { assert.equal(req.args.hostVerification, full); assert(req.desc.includes(JSON.stringify(full, null, 2))); return { ok: true, approvalId: 'supervision_approval' }; }, deps: { supervisionPreview: () => full, supervisionStart: (_a, c) => { received = c; return {}; } } });
  const value = { workerBotId: 'worker', objective: 'objective', criteria: ['done'], instruction: 'bounded task', checks: [{ file: 'result.txt', contains: 'OK' }] };
  assert.equal((await call(p, 'supervision_start', value)).outcome.ok, true);
  assert.equal(received.supervisionContract, full); assert.equal(received.demoContract, undefined);
  assert.equal(received.callId, 'actual_call_1'); assert.equal(received.approvalId, 'supervision_approval');
});

// Match native demo-ax.swift's fixed fields and nested semanticField() envelope.
const observedString = value => ({ read: true, axError: 0, status: 'available', type: 'string', value, truncated: false });
function nativeInspection(count = 86) {
  const target = { bundleId: 'test.openbot.acceptance', pid: 12345, processBirth: '1792694903.517618', windowId: 122037 };
  const candidates = Array.from({ length: count }, (_, n) => ({ id: 'native-session:' + n, parentId: 'native-session:0', depth: 3,
    role: n === count - 1 ? 'AXTextArea' : 'AXGroup', secure: false, securityKnown: true, title: n === count - 1 ? '草稿' : '观察节点' + n,
    semantics: { AXDescription: observedString(n === count - 1 ? '在此输入消息' : '普通窗口区域'), AXValue: observedString('') } }));
  return { ok: true, source: 'app', target, inspection: { status: 'inspected', identity: { ...target }, candidates, truncated: false,
    evidence: { native: true, nodes: count, candidateBytes: 20000, maxNodes: 300, maxDepth: 20, maxBytes: 131072, menusIncluded: false } },
    voices: Array.from({ length: 60 }, (_, n) => n === 59 ? 'Tingting' : 'Voice' + n) };
}

test('actual policy model feedback preserves all 86 native candidates and deeply nested empty AXValue', async () => {
  const fixture = nativeInspection();
  const p = policy({ deps: { appDemoPrepare: () => fixture } });
  const result = await call(p, 'app_demo_prepare', { action: 'inspect', source: 'app' });
  assert(result.content.length > LIMITS.maxResultChars);
  assert(Buffer.byteLength(result.content, 'utf8') <= 131072);
  const response = JSON.parse(result.content);
  assert.equal(response.ok, true);
  assert.equal(response.data.schema, 'openbot.app-demo-feedback/1');
  assert.deepEqual(response.data.inspection.identity, fixture.target);
  assert.deepEqual(response.data.target, fixture.target);
  assert.equal(response.data.inspection.candidates.length, 86);
  const candidate = response.data.inspection.candidates.find(c => c.role === 'AXTextArea');
  assert.equal(candidate.id, 'native-session:85');
  assert.equal(candidate.value, ''); assert.equal(candidate.valueKnown, true);
  assert.equal(candidate.valueRead, true); assert.equal(candidate.valueAXError, 0);
  assert.equal(candidate.description, '在此输入消息'); assert.equal(candidate.descriptionKnown, true);
  assert.equal(candidate.secure, false); assert.equal(candidate.securityKnown, true);
  assert.equal(response.data.feedback.resultTruncated, false);
  assert.equal(response.data.feedback.identityKnown, true);
  assert.equal(response.data.inspection.truncated, false);
  assert.equal(response.data.voices.length, 60); assert(response.data.voices.includes('Tingting'));
  assert(!result.content.includes('[过深]'));
});

test('projection preserves semantic primitive types, raw AXErrors and withheld/partial knownness', () => {
  const fixture = nativeInspection(6), rows = fixture.inspection.candidates;
  rows[0].semantics.AXValue = { read: true, axError: 0, status: 'available', type: 'number', numberEncoding: 'd', value: 42.5 };
  rows[1].semantics.AXValue = { read: true, axError: 0, status: 'available', type: 'boolean', value: true };
  rows[2].semantics.AXValue = { read: true, axError: -25204, status: 'unavailable' };
  rows[3].semantics.AXValue = { ...observedString('only a prefix'), truncated: true };
  rows[4].secure = true; rows[4].semantics.AXValue = observedString('MUST_WITHHOLD'); rows[4].title = 'MUST_WITHHOLD';
  rows[5].securityKnown = false; rows[5].semantics.AXDescription = observedString('MUST_WITHHOLD');
  const out = JSON.parse(encodeResult(true, fixture, new Set(), { appDemoFeedback: 'inspect' })).data.inspection.candidates;
  assert.equal(out[0].value, 42.5); assert.equal(out[0].valueType, 'number'); assert.equal(out[0].valueKnown, true);
  assert.equal(out[1].value, true); assert.equal(out[1].valueType, 'boolean');
  assert.equal(out[2].valueAXError, -25204); assert.equal(out[2].valueStatus, 'unavailable'); assert.equal(out[2].valueKnown, false); assert(!Object.hasOwn(out[2], 'value'));
  assert.equal(out[3].valueKnown, false); assert.equal(out[3].valueTruncated, true);
  assert.equal(out[4].valueRead, false); assert.equal(out[4].valueStatus, 'withheld'); assert(!Object.hasOwn(out[4], 'title'));
  assert.equal(out[5].descriptionKnown, false); assert(!JSON.stringify(out).includes('MUST_WITHHOLD'));
});

test('fixed projection keeps existing secret scrubbing before shortening and drops unreviewed fields', async () => {
  const secret = 'fixture-secret-948125';
  const fixture = nativeInspection(1), row = fixture.inspection.candidates[0];
  row.title = secret;
  row.semantics.AXDescription = observedString('Bearer abc-super-private');
  row.semantics.AXValue = observedString('x'.repeat(4090) + secret + 'y'.repeat(40));
  row.token = 'UNKNOWN_FIELD_SECRET'; row.semantics.AXPassword = { value: 'UNKNOWN_FIELD_SECRET' };
  fixture.userDataPath = '/PRIVATE_NOT_A_MODEL_FIELD'; fixture.contract = { private: 'UNKNOWN_FIELD_SECRET' };
  fixture.voices[0] = secret;
  const p = policy({ deps: { appDemoPrepare: () => fixture } });
  // Real policy remembers secret-bearing call args even when its strict schema rejects them.
  await call(p, 'app_demo_prepare', { action: 'status', token: secret }, 'remember_secret');
  const result = await call(p, 'app_demo_prepare', { action: 'inspect', source: 'app' }, 'inspect_after_secret');
  const body = JSON.parse(result.content), output = body.data.inspection.candidates[0];
  assert(!result.content.includes(secret)); assert(!result.content.includes('fixture-secret-'));
  assert(!result.content.includes('abc-super-private')); assert(!result.content.includes('UNKNOWN_FIELD_SECRET')); assert(!result.content.includes('/PRIVATE_NOT_A_MODEL_FIELD'));
  assert.equal(output.title, '[已隐藏]'); assert.equal(output.valueKnown, false); assert.equal(output.valueRedacted, true);
  assert.equal(output.valueTruncated, true); assert.equal(body.data.feedback.textTruncated, true);
  assert.equal(body.data.inspection.truncated, true);
  assert.equal(body.data.voices[0], '[已隐藏]');
});

test('oversized native-shaped rows produce bounded valid JSON and explicit whole-row omission', () => {
  const fixture = nativeInspection(300);
  for (const [n, row] of fixture.inspection.candidates.entries()) {
    row.id = 'n' + n; delete row.parentId; row.title = 'a'.repeat(64);
    row.semantics.AXDescription = observedString('d'.repeat(64)); row.semantics.AXValue = observedString('v'.repeat(64));
  }
  const result = encodeResult(true, fixture, new Set(), { appDemoFeedback: 'inspect' });
  assert(Buffer.byteLength(result, 'utf8') <= 131072);
  const body = JSON.parse(result), feedback = body.data.feedback;
  assert.equal(feedback.budgetTruncated, true); assert.equal(feedback.resultTruncated, true);
  assert.equal(body.data.inspection.nativeTruncated, false); assert.equal(body.data.inspection.truncated, true);
  assert.equal(feedback.receivedCandidates, 300); assert(feedback.returnedCandidates > 0 && feedback.returnedCandidates < 300);
  assert.equal(feedback.returnedCandidates + feedback.omittedCandidates, 300);
  assert.equal(body.data.inspection.candidates.length, feedback.returnedCandidates);
  assert(feedback.note.includes('不要猜遗漏ID'));
  fixture.inspection.truncated = true;
  const nativeTruncated = JSON.parse(encodeResult(true, fixture, new Set(), { appDemoFeedback: 'inspect' })).data;
  assert.equal(nativeTruncated.inspection.nativeTruncated, true);
  assert.equal(nativeTruncated.feedback.resultTruncated, true);
});

test('prepare plan feedback retains exact references and only a bounded summary, never approval contract', async () => {
  const full = { ...contract(), voice: 'Tingting', rate: 180, targetName: 'OpenBot', plan: { maxRecordingSeconds: 35, steps: Array.from({ length: 5 }, () => ({ narration: 'NOT_FOR_FEEDBACK'.repeat(400) })) } };
  const p = policy({ deps: { appDemoPrepare: () => ({ ok: true, ...args, contract: full }) } });
  const result = await call(p, 'app_demo_prepare', { action: 'plan', draft: draft() });
  const body = JSON.parse(result.content);
  assert.equal(body.data.planRef, args.planRef); assert.equal(body.data.planHash, args.planHash);
  assert.equal(body.data.summary.stepCount, 5); assert.equal(body.data.summary.voice, 'Tingting');
  assert.equal(body.data.summary.maxRecordingSeconds, 35);
  assert(!Object.hasOwn(body.data, 'contract')); assert(!result.content.includes('NOT_FOR_FEEDBACK'));
});

test('list-apps feedback keeps all host-issued target IDs beyond generic 50-row limit', async () => {
  const applications = Array.from({ length: 70 }, (_, n) => ({ targetId: n.toString(16).padStart(32, '0'), name: 'Owned' + n, windowTitle: 'Public' + n, token: 'DROP_UNKNOWN_FIELD' }));
  const p = policy({ deps: { appDemoPrepare: () => ({ ok: true, applications }) } });
  const result = await call(p, 'app_demo_prepare', { action: 'list-apps' });
  const body = JSON.parse(result.content);
  assert.equal(body.data.applications.length, 70);
  assert.equal(body.data.applications[69].targetId, applications[69].targetId);
  assert.equal(body.data.feedback.resultTruncated, false);
  assert(!result.content.includes('DROP_UNKNOWN_FIELD'));
});

test('voice feedback preserves 175 offered voices including Tingting beyond index100', async () => {
  const fixture = nativeInspection();
  fixture.voices = Array.from({ length: 175 }, (_, n) => n === 174 ? 'Tingting' : 'Voice' + n);
  const p = policy({ deps: { appDemoPrepare: () => fixture } });
  const result = await call(p, 'app_demo_prepare', { action: 'inspect', source: 'app' });
  const body = JSON.parse(result.content);
  assert.equal(body.data.voices.length, 175);
  assert.equal(body.data.voices[174], 'Tingting');
  assert.equal(body.data.feedback.receivedVoices, 175);
  assert.equal(body.data.feedback.returnedVoices, 175);
  assert.equal(body.data.feedback.omittedVoices, 0);
  assert.equal(body.data.feedback.resultTruncated, false);
  assert.equal(body.data.inspection.candidates.length, 86);
  assert(Buffer.byteLength(result.content, 'utf8') <= 131072);
});

test('voice feedback caps 301 offered voices at300 and explicitly counts omitted voice', async () => {
  const fixture = nativeInspection();
  fixture.voices = Array.from({ length: 301 }, (_, n) => 'Voice' + n);
  const p = policy({ deps: { appDemoPrepare: () => fixture } });
  const result = await call(p, 'app_demo_prepare', { action: 'inspect', source: 'app' });
  const body = JSON.parse(result.content);
  assert.equal(body.data.voices.length, 300);
  assert.equal(body.data.voices[299], 'Voice299');
  assert(!body.data.voices.includes('Voice300'));
  assert.equal(body.data.feedback.receivedVoices, 301);
  assert.equal(body.data.feedback.returnedVoices, 300);
  assert.equal(body.data.feedback.omittedVoices, 1);
  assert.equal(body.data.feedback.resultTruncated, true);
  assert.equal(body.data.inspection.candidates.length, 86);
  assert(Buffer.byteLength(result.content, 'utf8') <= 131072);
});

function approvalTransportFixture(change = () => {}) {
  const runId = '59152f34-3b0b-42f3-9d88-168cad8ccace';
  const target = { bundleId: 'test.openbot.acceptance', pid: 12345, processBirth: '1792694903.517618', windowId: 122037 };
  const controls = Array.from({ length: 90 }, (_, n) => ({ id: 'observed:' + n, role: 'AXButton', title: '真实标题' + n, description: '实际描述' + n }));
  const condition = n => ({ kind: 'ax', locator: { id: controls[n].id }, property: 'exists', equals: true });
  const steps = Array.from({ length: 30 }, (_, n) => ({ id: 'step' + n, narration: '实际分镜' + n, action: { type: 'press', locator: { id: controls[n * 3].id } }, precondition: condition(n * 3 + 1), expected: condition(n * 3 + 2), holdMs: 0 }));
  const body = { schema: 1, botId: 'trusted-bot', turnId: 'trusted-turn', runId, planRef: args.planRef, source: 'app', targetName: 'OpenBot', controls,
    plan: { schemaVersion: 1, id: runId, target, maxRecordingSeconds: 180, steps }, directorPlanHash: 'b'.repeat(64), voice: 'Tingting', rate: 180,
    audio: { system: true, microphone: true }, sameHost: true, hostPID: 12345 };
  change(body);
  const planHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const c = { ...body, planHash };
  const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
  freeze(c);
  return { planRef: c.planRef, planHash, hostVerification: c };
}

test('approval transport preserves all90 controls and30 steps without generic redaction truncation', () => {
  const req = approvalTransportFixture(), original = JSON.stringify(req);
  assert.equal(redact(req).hostVerification.controls.length, 50); // Existing generic limit stays intact.
  const visual = redactDemoApprovalArgs(req, redact);
  assert.notEqual(visual, req); assert.notEqual(visual.hostVerification, req.hostVerification);
  assert.equal(visual.hostVerification.controls.length, 90);
  assert.equal(visual.hostVerification.controls[89].description, '实际描述89');
  assert.equal(visual.hostVerification.plan.steps.length, 30);
  assert.equal(visual.hostVerification.plan.steps[29].expected.locator.id, 'observed:89');
  assert.deepEqual(visual.hostVerification.plan.target, req.hostVerification.plan.target);
  assert.deepEqual(visual, JSON.parse(original));
  assert.equal(JSON.stringify(req), original);
  assert(Buffer.byteLength(JSON.stringify(visual), 'utf8') <= 262144);
});

test('approval transport redacts Bearer and callback-known secrets even in tail labels and deep conditions', () => {
  const secret = 'known-private-acceptance-secret';
  const req = approvalTransportFixture(body => {
    body.controls[89].title = 'Bearer actual-private-token';
    body.controls[89].description = secret;
    body.plan.steps[29].action = { type: 'type', locator: { id: 'observed:87' }, text: 'Bearer typed-private-token' };
    body.plan.steps[29].expected = { kind: 'ax', locator: { id: 'observed:89' }, property: 'value', equals: secret };
  });
  const currentRedactor = record => Object.fromEntries(Object.entries(redact(record)).map(([key, value]) => [key, typeof value === 'string' ? value.split(secret).join('[已隐藏]') : value]));
  const visual = redactDemoApprovalArgs(req, currentRedactor), encoded = JSON.stringify(visual);
  assert(!encoded.includes('actual-private-token')); assert(!encoded.includes('typed-private-token')); assert(!encoded.includes(secret));
  assert.equal(visual.hostVerification.controls[89].description, '[已隐藏]');
  assert.equal(visual.hostVerification.plan.steps[29].expected.equals, '[已隐藏]');
  assert.equal(visual.hostVerification.controls.length, 90);
  assert.equal(req.hostVerification.controls[89].title, 'Bearer actual-private-token');
  assert.equal(req.hostVerification.plan.steps[29].expected.equals, secret);
});

test('approval transport rejects invalid shape, unsafe JSON, missing referenced controls and count overflow', () => {
  const invalid = [
    null, {}, { ...approvalTransportFixture(), extra: true }, { ...approvalTransportFixture(), planRef: 'not-a-uuid' },
    approvalTransportFixture(body => { body.controls[89].password = 'SECRET_UNKNOWN_FIELD'; }),
    approvalTransportFixture(body => { body.controls.pop(); }),
    approvalTransportFixture(body => { body.controls.push({ id: 'extra', role: 'AXButton', title: '', description: '' }); }),
    approvalTransportFixture(body => { body.plan.steps.push({ ...body.plan.steps[0], id: 'step30' }); }),
    approvalTransportFixture(body => { body.plan.steps[29].expected.equals = { password: 'SECRET_NOT_JSON_CONDITION' }; }),
    approvalTransportFixture(body => { body.plan.steps[29].action = { type: 'shell', locator: { id: 'observed:87' } }; })
  ];
  for (const value of invalid) assert.throws(() => redactDemoApprovalArgs(value, redact), { code: 'APP_DEMO_APPROVAL_INVALID' });
  const req = approvalTransportFixture();
  assert.throws(() => redactDemoApprovalArgs({ ...req, hostVerification: { ...req.hostVerification } }, redact), { code: 'APP_DEMO_APPROVAL_INVALID' });
  let reads = 0;
  const dynamic = { ...req };
  Object.defineProperty(dynamic, 'planRef', { enumerable: true, get() { reads++; return req.planRef; } });
  assert.throws(() => redactDemoApprovalArgs(dynamic, redact), { code: 'APP_DEMO_APPROVAL_INVALID' });
  assert.equal(reads, 0);
  const poisoned = { ...req, hostVerification: Object.freeze(JSON.parse('{"__proto__":{"polluted":true}}')) };
  assert.throws(() => redactDemoApprovalArgs(poisoned, redact), { code: 'APP_DEMO_APPROVAL_INVALID' });
  assert.equal({}.polluted, undefined);
});

test('approval transport rejects stale outer references and modified complete-contract hash', () => {
  const req = approvalTransportFixture();
  assert.throws(() => redactDemoApprovalArgs({ ...req, planHash: 'f'.repeat(64) }, redact), { code: 'APP_DEMO_CONTRACT_STALE' });
  assert.throws(() => redactDemoApprovalArgs({ ...req, planRef: '8ce071cb-0158-4dfb-96c6-a218c373e570' }, redact), { code: 'APP_DEMO_CONTRACT_STALE' });
  const modified = { ...req, hostVerification: Object.freeze({ ...req.hostVerification, targetName: 'Changed after hashing' }) };
  assert.throws(() => redactDemoApprovalArgs(modified, redact), { code: 'APP_DEMO_CONTRACT_STALE' });
});

test('approval transport refuses source/output byte overflow instead of partial approval display', () => {
  const large = approvalTransportFixture(body => {
    for (const step of body.plan.steps) {
      step.narration = 'n'.repeat(4000);
      step.precondition.property = 'value'; step.precondition.equals = 'p'.repeat(4000);
      step.expected.property = 'value'; step.expected.equals = 'e'.repeat(4000);
    }
  });
  assert.throws(() => redactDemoApprovalArgs(large, redact), { code: 'APP_DEMO_APPROVAL_LIMIT' });
  const under = approvalTransportFixture(body => { for (const step of body.plan.steps) step.narration = 'n'.repeat(4000); });
  assert(Buffer.byteLength(JSON.stringify(under)) < 262144);
  const expandingRedactor = record => Object.hasOwn(record, 'narration') ? { narration: record.narration.repeat(3) } : redact(record);
  assert.throws(() => redactDemoApprovalArgs(under, expandingRedactor), { code: 'APP_DEMO_APPROVAL_LIMIT' });
  assert.throws(() => redactDemoApprovalArgs(under), { code: 'APP_DEMO_APPROVAL_INVALID' });
});

test('approval transport remains display-only while actual policy executes the exact original preview', async () => {
  const req = approvalTransportFixture(), original = req.hostVerification;
  let visual, execution;
  const p = policy({ approve: approval => { visual = redactDemoApprovalArgs(approval.args, redact); return { ok: true, approvalId: 'actual_visual_approval' }; }, deps: {
    appDemoPreview: () => original,
    appDemoRun: (_args, context) => { execution = context.demoContract; assert.equal(context.approvalId, 'actual_visual_approval'); return {}; }
  } });
  assert.equal((await call(p, 'app_demo_run', { planRef: req.planRef, planHash: req.planHash })).outcome.ok, true);
  assert.equal(execution, original);
  assert.notEqual(execution, visual.hostVerification);
  assert.equal(visual.hostVerification.controls.length, 90);
  assert.equal(original.controls.length, 90);
});

test('approval transport preserves optional fixed foreground contract and rejects source mismatches', () => {
  for (const source of ['app', 'application']) {
    const req = approvalTransportFixture(body => {
      body.source = source; body.sameHost = source === 'app';
      body.foreground = { required: source === 'application', timing: 'before-recording', maxAttempts: source === 'application' ? 1 : 0 };
    });
    assert.deepEqual(redactDemoApprovalArgs(req, redact).hostVerification.foreground, req.hostVerification.foreground);
  }
  for (const foreground of [
    { required: true, timing: 'before-recording', maxAttempts: 1 },
    { required: false, timing: 'before-recording', maxAttempts: 1 },
    { required: false, timing: 'after-recording', maxAttempts: 0 },
    { required: false, timing: 'before-recording', maxAttempts: 0, pid: 42 },
    { required: false, timing: 'before-recording' }
  ]) {
    const req = approvalTransportFixture(body => { body.foreground = foreground; });
    assert.throws(() => redactDemoApprovalArgs(req, redact), { code: 'APP_DEMO_APPROVAL_INVALID' });
  }
});
