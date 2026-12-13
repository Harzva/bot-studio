'use strict';
// Independent adversarial fixtures: no daemon, UI, real home, or provider.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createCuaComputerHost } = require('../src/cua-computer-host');
const { createMacComputerLease } = require('../src/mac-computer-lease');
const { createNativeMacComputerToolPolicy } = require('../src/tools');
const result = d => ({ text: '', isError: false, images: [], structuredJson: JSON.stringify(d) });
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture(t, extra = {}) {
  const lease = createMacComputerLease(), calls = [], closing = deferred(); let closes = 0;
  const host = createCuaComputerHost({ leaseArbiter: lease, resolveBot: async id => ({ id }), createClient: () => ({
    start: async () => ({ generation: 'g1', pid: 42 }),
    callTool: async (name, args, options) => {
      calls.push({ name, args });
      if (name === 'list_windows') return result({ windows: extra.windows ? extra.windows(args) : [1, 2].map(n => ({ pid: n, window_id: n, app_name: 'App' + n, title: 'Window' + n })) });
      if (name === 'get_window_state') return result({ pid: args.pid, window_id: args.window_id, snapshot_id: 's00000001', elements: Array.from({ length: extra.elementCount || 1 }, (_, i) => ({ element_token: 's00000001:' + i })) });
      return extra.action ? extra.action(name, args, options) : result({});
    },
    close: async () => { closes++; if (extra.gateClose) await closing.promise; return { confirmed: true, generation: 'g1', pid: 42, exit: { generation: 'g1', code: 0, success: true } }; }
  }) });
  const context = { botId: 'b', runId: 'r', hostId: 'h', guard: () => true, approve: async () => true, actionState: {} };
  const observe = async targetId => { const o = await host.invoke({ operation: 'observe', targetId }, context); return { targetId, observationId: o.observationId, elementToken: 's00000001:0' }; };
  t.after(async () => { closing.resolve(); await host.close().catch(() => {}); });
  return { host, context, lease, calls, closing, observe, closes: () => closes };
}
test('unknown from window A cannot be reconciled by observing window B', async t => {
  const f = fixture(t);
  const targets = (await f.host.invoke({ operation: 'list' }, f.context)).targets;
  await f.host.invoke({ operation: 'click', ...await f.observe(targets[0].targetId) }, f.context);
  await f.observe(targets[1].targetId);
  assert.equal(f.host.status().uncertain, true, 'different target must not erase prior action uncertainty');
});
test('aborted input cannot finish or release lease before physical close is confirmed', async t => {
  const entered = deferred();
  const f = fixture(t, { gateClose: true, action: async (_n, _a, { signal }) => {
    entered.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(Error('caller left; native still pending'), { code: 'CUA_ABORTED' })), { once: true }));
  } });
  const target = (await f.host.invoke({ operation: 'list' }, f.context)).targets[0];
  const args = await f.observe(target.targetId), abort = new AbortController(); let finished = false;
  const job = f.host.invoke({ operation: 'click', ...args }, { ...f.context, signal: abort.signal }).catch(e => e).finally(() => { finished = true; });
  await entered.promise; abort.abort(); await new Promise(r => setImmediate(r));
  const before = { finished, closes: f.closes(), busy: f.lease.busy };
  f.closing.resolve(); await job;
  assert.deepEqual(before, { finished: false, closes: 1, busy: true });
});
test('official isError input receipt remains a failed tool result through policy', async t => {
  const f = fixture(t, { action: async () => ({ ...result({}), isError: true, errorCode: 'AX_ACTION_FAILED', text: 'Exact target rejected action' }) });
  const target = (await f.host.invoke({ operation: 'list' }, f.context)).targets[0];
  const args = { operation: 'click', ...await f.observe(target.targetId) };
  const policy = createNativeMacComputerToolPolicy({ callModel: () => { throw Error('never call model'); }, context: f.context, deps: { cuaComputerInvoke: (a, c) => f.host.invoke(a, { ...f.context, ...c }) } });
  const [call] = policy.acceptReply({ tool_calls: [{ id: 'bad-action', type: 'function', function: { name: 'cua_computer', arguments: JSON.stringify(args) } }] });
  const answer = await policy.executeCall(call);
  assert.equal(answer.outcome.ok, false);
  assert.equal(answer.outcome.code, 'AX_ACTION_FAILED');
  assert.equal(answer.outcome.data.actionApplied, true);
});
test('actual approval UI carries host application identity, not only opaque IDs', async t => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = main.indexOf('function requestToolPermission('), end = main.indexOf('\nfunction botHealthPlan(', start);
  let payload; const abort = new AbortController();
  const box = { assertExecutionOpen() {}, executionHost: { requireCapability() {} }, executionTarget: () => ({}), toolLib: { redact: x => x }, win: { isDestroyed: () => false }, approvals: new Map(), crypto: require('node:crypto'), toolHistory: { record() {} }, setTimeout, clearTimeout, sendWorkbench: (name, value) => { if (name === 'tool:approval') payload = value; } };
  vm.createContext(box); vm.runInContext(main.slice(start, end), box);
  const f = fixture(t), target = (await f.host.invoke({ operation: 'list' }, f.context)).targets[0];
  const args = { operation: 'click', ...await f.observe(target.targetId) };
  f.context.approve = request => { const pending = box.requestToolPermission(request, { id: 'r', botId: 'b' }, abort.signal); abort.abort(); return pending; };
  await assert.rejects(f.host.invoke(args, f.context), { code: 'DENIED' });
  assert.match(JSON.stringify(payload), /App1/);
});
test('serialized observation explicitly reports element truncation', async t => {
  const f = fixture(t, { elementCount: 80 });
  const target = (await f.host.invoke({ operation: 'list' }, f.context)).targets[0];
  const obs = await f.host.invoke({ operation: 'observe', targetId: target.targetId }, f.context);
  const encoded = JSON.parse(require('../src/tools').encodeResult(true, obs, new Set(), { cuaComputerFeedback: true })).data;
  assert.equal(encoded.observationId, obs.observationId);
  if (encoded.elements.length < obs.elements.length) assert.ok(encoded.truncated || encoded.hostOutputTruncated, 'lost elements must be declared');
});
test('native turn activation reaches selected backend without an invalid ledger action type', async t => {
  const root = process.env.CUA_REVIEW_EVIDENCE;
  assert.ok(root && path.isAbsolute(root), 'owned evidence root required');
  const dir = fs.mkdtempSync(path.join(root, 'ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = new (require('../src/action-ledger').ActionLedger)(dir);
  const task = ledger.open({ botId: 'bot_a', sourceMessageId: 'm1', runId: 'run_a', hostId: 'host_a', screenDriverId: 'official-cua-0.38.0' });
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = main.indexOf('  const computer = { status:', main.indexOf('function runNativeMacComputerChat('));
  const end = main.indexOf('  controller.execution =', start);
  let invoked = false;
  const selected = { status() {}, closeTurn() {}, async invoke() { invoked = true; return { actionApplied: true }; } };
  const make = new Function('guard', 'selectedComputer', 'actionLedger', 'task', 'bot', 'streamId', 'hostId', 'driverId', main.slice(start, end) + '\nreturn computer;');
  const computer = make(() => {}, selected, ledger, task, { id: 'bot_a' }, 'run_a', 'host_a', 'official-cua-0.38.0');
  await computer.invoke({ operation: 'activate' }, { callId: 'call_a' });
  assert.equal(invoked, true);
});

// Reuse the existing private actual-main fixture without registering its tests.
// The prefix only declares helpers and the fixture; no external application runs.
function mainFixture(t, overrides) {
  const code = fs.readFileSync(path.join(__dirname, 'main-mac-computer-wiring.test.js'), 'utf8');
  const end = code.indexOf("test('main IPC mac dispatch"); assert.ok(end > 0);
  const { createRequire } = require('node:module');
  const fixture = new Function('require', '__dirname', code.slice(0, end) + '\nreturn fixture;')(createRequire(path.join(__dirname, 'main-mac-computer-wiring.test.js')), __dirname);
  const f = fixture(t, overrides), effects = [];
  const realLedger = new (require('../src/action-ledger').ActionLedger)(path.join(path.dirname(f.file), 'real-ledger'));
  const native = x => JSON.parse(JSON.stringify(x));
  f.context.actionLedger = Object.fromEntries(['open', 'reserve', 'settle', 'finish', 'inspect'].map(name => [name, (...args) => realLedger[name](...args.map(native))]));
  f.context.getCuaComputerHost = () => ({
    status: () => ({ enabled: true, driverVersion: '0.38.0', binarySha256: 'a'.repeat(64) }),
    closeTurn: async () => {},
    invoke: async (args, context) => { context.guard(); effects.push(args); assert.equal(context.sourceMessageId, 'message1'); assert.equal(context.hostId, 'this-mac'); return { actionApplied: true, resultStatus: 'unknown', requiresObservation: true }; }
  });
  return { ...f, effects, realLedger };
}
async function cuaMcp(config, args) {
  const child = require('node:child_process').spawn(config.command, config.args, { env: { ...process.env, ...Object.fromEntries(config.env.map(e => [e.name, e.value])) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '', next = 0; const waiting = new Map(); child.stderr.resume();
  child.stdout.on('data', c => { buffer += c; let i; while ((i = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line) { const r = JSON.parse(line); waiting.get(r.id)?.(r); waiting.delete(r.id); } } });
  const rpc = (method, params) => new Promise((resolve, reject) => { const id = ++next, timer = setTimeout(() => reject(Error('owned MCP timeout')), 4000); waiting.set(id, r => { clearTimeout(timer); resolve(r); }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  try {
    await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'independent-owned', version: '1' } });
    const listed = await rpc('tools/list', {});
    assert.ok(listed.result, JSON.stringify(listed));
    assert.deepEqual(listed.result.tools.map(x => x.name), ['cua_computer']);
    if (Array.isArray(args)) { const replies = []; for (const item of args) replies.push(await rpc('tools/call', { name: 'cua_computer', arguments: item })); return replies; }
    return await rpc('tools/call', { name: 'cua_computer', arguments: args });
  } finally { child.stdin.end(); const exit = await exited; assert.equal(exit.code, 0); assert.equal(exit.signal, null); }
}
test('actual main CUA mode exposes only CUA over real MCP and durably reserves activate plus unknown input', async t => {
  const f = mainFixture(t, { execute: async options => {
    assert.equal(options.sessionKey, 'cua:owned');
    const replies = await cuaMcp(options.mcpServers[0], [{ operation: 'activate', targetId: 'a'.repeat(32) }, { operation: 'click', targetId: 'a'.repeat(32), observationId: 'b'.repeat(32), elementToken: 's00000001:0' }]);
    for (const reply of replies) {
      assert.equal(reply.result.isError, undefined);
      assert.equal(reply.result.structuredContent.data.actionApplied, true);
    }
  } });
  assert.equal(f.invoke(f.request({ computerUse: 'cua' })).computerUse, 'cua'); await f.settle();
  const tasks = f.realLedger.list({ botId: 'owned' }); assert.equal(tasks.length, 1);
  assert.equal(tasks[0].sourceMessageId, 'message1'); assert.equal(tasks[0].hostId, 'this-mac'); assert.equal(tasks[0].screenDriverId, 'official-cua-0.38.0');
  assert.deepEqual(tasks[0].reservations.map(r => [r.type, r.state]), [['activate', 'unknown'], ['click', 'unknown']]);
  assert.equal(f.effects.length, 2); assert.equal(tasks[0].status, 'needs-review');
});
test('actual main CUA refuses changed persisted source before real MCP dispatch', async t => {
  const f = mainFixture(t, { execute: async options => {
    fs.writeFileSync(f.file, JSON.stringify({ bots: [] }));
    const reply = await cuaMcp(options.mcpServers[0], { operation: 'list' });
    assert.equal(reply.result.isError, true); assert.equal(reply.result.structuredContent.code, 'TASK_SOURCE_REQUIRED');
    throw Object.assign(Error('source revoked'), { code: 'TASK_SOURCE_REQUIRED' });
  } });
  f.invoke(f.request({ computerUse: 'cua' })); await assert.rejects(f.settle(), { code: 'TASK_SOURCE_REQUIRED' });
  assert.equal(f.effects.length, 0); assert.equal(f.realLedger.list({ botId: 'owned' })[0].reservations.length, 0);
});

async function retiredOriginal(t) {
  let replacement = false, oldOffscreen = false;
  const old = { pid: 1, window_id: 1, app_name: 'Original', title: 'Old window' };
  const next = { pid: 2, window_id: 2, app_name: 'Replacement', title: 'New window' };
  const f = fixture(t, { windows: args => replacement ? [next, ...(!args.on_screen_only && oldOffscreen ? [old] : [])] : [old] });
  const initial = (await f.host.invoke({ operation: 'list' }, f.context)).targets[0];
  const oldReceipt = await f.host.invoke({ operation: 'click', ...await f.observe(initial.targetId) }, f.context);
  assert.equal(oldReceipt.resultStatus, 'unknown');
  await f.host.closeTurn(f.context); assert.equal(f.closes(), 1);
  replacement = true; f.context.runId = 'new-run';
  const target = (await f.host.invoke({ operation: 'list' }, f.context)).targets[0];
  const fresh = await f.observe(target.targetId);
  assert.equal(f.host.status().uncertain, true);
  return { ...f, args: { operation: 'click', ...fresh }, reappear: () => { oldOffscreen = true; } };
}
test('independent recovery denial cannot clear retired uncertainty or dispatch new action', async t => {
  const f = await retiredOriginal(t); let approval;
  f.context.approve = async request => { approval = request; return false; };
  await assert.rejects(f.host.invoke(f.args, f.context), { code: 'DENIED' });
  assert.equal(approval.args.hostVerification.previousUnknown.result, 'unknown');
  assert.equal(approval.args.hostVerification.previousUnknown.daemonExited, true);
  assert.match(approval.desc, /仅批准下面新操作，不重发旧操作/);
  assert.equal(f.calls.filter(x => x.name === 'click').length, 1);
  assert.equal(f.host.status().uncertain, true);
  await assert.rejects(f.host.invoke(f.args, f.context), { code: 'CUA_STALE' });
});
test('independent recovery rejects original reappearing only in unfiltered discovery after approval', async t => {
  const f = await retiredOriginal(t); let approvals = 0;
  f.context.approve = async () => { approvals++; f.reappear(); return true; };
  await assert.rejects(f.host.invoke(f.args, f.context), { code: 'CUA_UNKNOWN' });
  assert.equal(approvals, 1);
  assert.equal(f.calls.filter(x => x.name === 'click').length, 1);
  assert.equal(f.host.status().uncertain, true);
  assert.ok(f.calls.filter(x => x.name === 'list_windows' && x.args.on_screen_only === false).length >= 2);
});
