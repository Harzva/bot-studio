'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const ROOT = process.env.CUA_TEST_TMPDIR || process.env.TMPDIR;
if (!ROOT) throw new Error('CUA_TEST_TMPDIR or TMPDIR must identify managed scratch');
const { createCuaComputerHost } = require('../src/cua-computer-host');
const { nativeComputerTimeoutMs } = require('../src/native-computer-timeout');
const { ToolHistory } = require('../src/tool-history');
const { createMacComputerLease } = require('../src/mac-computer-lease');
function fixture({ record = () => {}, closeError, closeReceipt, startError, startInfo } = {}) {
  const lease = createMacComputerLease(), events = [];
  const physical = { confirmed: true, generation: '1234-g1', pid: 42, exit: { generation: '1234-g1', code: 0, success: true }, socketPath: '/private/SHOULD_NOT_LOG', secret: 'SHOULD_NOT_LOG' };
  const host = createCuaComputerHost({ leaseArbiter: lease, resolveBot: async id => ({ id }),
    onLifecycle: event => { events.push(event); return record(event); },
    createClient: () => ({ start: async () => { if (startError) throw startError; return startInfo || { generation: '1234-g1', pid: 42 }; },
      callTool: async () => ({ structuredJson: '{"windows":[]}' }),
      close: async () => { if (closeError) throw closeError; return closeReceipt || physical; } }) });
  const context = { botId: 'b', runId: 'r', hostId: 'h', guard: () => true };
  return { host, lease, events, physical, context };
}
test('CUA CLI turn gets bounded ten minutes; legacy Mac values and independent observation TTL stay unchanged', () => {
  assert.equal(nativeComputerTimeoutMs('cua'), 600000);
  for (const bad of [NaN, Infinity, -1, 0, 'bad']) assert.equal(nativeComputerTimeoutMs('cua', bad), 600000);
  assert.equal(nativeComputerTimeoutMs('cua', 900000), 600000);
  assert.equal(nativeComputerTimeoutMs('cua', 180000), 180000);
  assert.equal(nativeComputerTimeoutMs('cua', 0.5), 1000);
  assert.equal(nativeComputerTimeoutMs('mac'), 180000);
  assert.equal(nativeComputerTimeoutMs('mac', 250000), 250000);
  const text = fs.readFileSync(path.join(__dirname, '../src/cua-computer-host.js'), 'utf8');
  assert(text.includes('observationTtlMs = 60000'));
  assert(text.includes("now() - obs.at > observationTtlMs) throw failure('Observation expired during approval', 'CUA_STALE')"));
});
test('confirmed physical exit recorded once with Bot/run/host binding and no raw payload', async () => {
  const f = fixture(); await f.host.invoke({ operation: 'list' }, f.context);
  const receipt = await f.host.closeTurn(f.context);
  assert.deepEqual(receipt, { confirmed: true, generation: '1234-g1', pid: 42, exit: { generation: '1234-g1', code: 0, success: true } });
  assert.equal(f.events.length, 1); const event = f.events[0];
  assert.deepEqual([event.botId, event.runId, event.hostId], ['b', 'r', 'h']);
  assert.equal(event.code, 'CUA_DAEMON_EXIT_CONFIRMED');
  assert(!JSON.stringify(event).includes('SHOULD_NOT_LOG'));
  assert.equal(f.lease.busy, false); await f.host.closeTurn(f.context); assert.equal(f.events.length, 1);
});
test('history persistence failure preserves physical receipt and reports a distinct recording failure', async () => {
  const f = fixture({ record: () => { throw new Error('disk unavailable'); } });
  await f.host.invoke({ operation: 'list' }, f.context);
  await assert.rejects(f.host.closeTurn(f.context), error => {
    assert.equal(error.code, 'CUA_LIFECYCLE_RECORD_FAILED');
    assert.equal(error.physicalExitReceipt.confirmed, true);
    assert.equal(error.physicalExitReceipt.exit.code, 0);
    assert.equal(error.physicalExitReceipt.socketPath, undefined);
    return true;
  });
  assert.equal(f.events.length, 1); // No false physical-exit-unknown event.
  assert.equal(f.lease.fused, true); assert.equal(f.lease.busy, true);
});
test('unconfirmed actual daemon cleanup retains fuse and records only unknown cleanup', async () => {
  const f = fixture({ closeError: Object.assign(new Error('private detail'), { code: 'CUA_CLEANUP_UNKNOWN' }) });
  await f.host.invoke({ operation: 'list' }, f.context);
  await assert.rejects(f.host.closeTurn(f.context), { code: 'CUA_CLEANUP_UNKNOWN' });
  assert.equal(f.lease.fused, true); assert.deepEqual(f.events[0].lifecycle, { confirmed: false });
  assert.equal(f.events[0].code, 'CUA_CLEANUP_UNKNOWN'); assert(!JSON.stringify(f.events).includes('private detail'));
});
test('ToolHistory persists whitelist lifecycle fields and rejects extra credential/pixel payload', t => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'receipt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const history = new ToolHistory(dir);
  const event = { type: 'computer-lifecycle', name: 'cua_computer', botId: 'b', runId: 'r', hostId: 'h', code: 'CUA_DAEMON_EXIT_CONFIRMED',
    lifecycle: { confirmed: true, generation: 'g1', pid: 42, socketPath: 'SECRET', token: 'SECRET', screenshot: 'SECRET', exit: { generation: 'g1', code: 0, success: true, rawJson: 'SECRET' } } };
  history.record(event);
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'tool-history.json'), 'utf8'));
  assert(!JSON.stringify(data).includes('SECRET'));
  assert.deepEqual(data.events[0].lifecycle, { confirmed: true, generation: 'g1', pid: 42, exit: { generation: 'g1', code: 0, success: true } });
  const foreign = history.record({ ...event, type: 'other' }); assert.equal(foreign.lifecycle, undefined);
});

test('startup without an established daemon generation records only closed-no-generation', async () => {
  const f = fixture({ startError: new Error('binary precheck refused'), closeReceipt: { confirmed: true } });
  await assert.rejects(f.host.invoke({ operation: 'list' }, f.context), /precheck/);
  await f.host.closeTurn(f.context);
  assert.equal(f.events.length, 1); assert.equal(f.events[0].code, 'CUA_RUNTIME_CLOSED_NO_GENERATION');
  assert.deepEqual(f.events[0].lifecycle, { confirmed: false }); assert.equal(f.lease.fused, false);
});
test('partial, missing-known-generation or mismatched exit metadata cannot be claimed as confirmed daemon exit', async () => {
  for (const closeReceipt of [ { confirmed: true }, { confirmed: true, pid: 42 },
    { confirmed: true, generation: '1234-g1', pid: 42, exit: { generation: 'other', success: true } } ]) {
    const f = fixture({ closeReceipt }); await f.host.invoke({ operation: 'list' }, f.context);
    await assert.rejects(f.host.closeTurn(f.context), { code: 'CUA_CLEANUP' });
    assert.equal(f.lease.fused, true); assert.equal(f.events[0].code, 'CUA_CLEANUP_UNKNOWN');
    assert.equal(f.events.some(event => event.code === 'CUA_DAEMON_EXIT_CONFIRMED'), false);
  }
});

// Exercise the real synchronous persistence failure, not only a thrown callback.
test('actual ToolHistory EISDIR leaves disk unconfirmed while physical exit remains proven', async t => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'receipt-disk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const history = new ToolHistory(dir);
  fs.mkdirSync(history.file);
  const f = fixture({ record: event => history.record(event) });
  await f.host.invoke({ operation: 'list' }, f.context);
  await assert.rejects(f.host.closeTurn(f.context), error => {
    assert.equal(error.code, 'CUA_LIFECYCLE_RECORD_FAILED');
    assert.equal(error.physicalExitReceipt.confirmed, true);
    assert.equal(error.physicalExitReceipt.generation, '1234-g1');
    assert.equal(error.cause.code, 'EISDIR');
    return true;
  });
  assert(fs.statSync(history.file).isDirectory());
  assert.equal(history.data.events.length, 1, 'An in-memory event does not prove a durable file');
  assert.equal(f.lease.fused, true);
});
test('known pid without generation cannot be downgraded to closed-no-generation', async () => {
  const f = fixture({ startInfo: { pid: 42 }, closeReceipt: { confirmed: true } });
  await assert.rejects(f.host.invoke({ operation: 'list' }, f.context), { code: 'CUA_RESULT' });
  await assert.rejects(f.host.closeTurn(f.context), { code: 'CUA_CLEANUP' });
  assert.equal(f.events[0].code, 'CUA_CLEANUP_UNKNOWN');
  assert.equal(f.lease.fused, true);
});
test('no-generation persistence failure preserves runtime-close receipt without claiming physical exit', async () => {
  const f = fixture({ startError: new Error('precheck'), closeReceipt: { confirmed: true }, record: () => { throw new Error('disk'); } });
  await assert.rejects(f.host.invoke({ operation: 'list' }, f.context), /precheck/);
  await assert.rejects(f.host.closeTurn(f.context), error => {
    assert.equal(error.code, 'CUA_LIFECYCLE_RECORD_FAILED');
    assert.deepEqual(error.runtimeCloseReceipt, { confirmed: true });
    assert.equal(error.physicalExitReceipt, undefined); return true;
  });
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].code, 'CUA_RUNTIME_CLOSED_NO_GENERATION');
});
