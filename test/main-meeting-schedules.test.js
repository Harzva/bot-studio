'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const start = source.indexOf('function getMeetingScheduleService(');
const end = source.indexOf('\nfunction syncChannels(', start);
assert(start >= 0 && end > start);
function host({ plans = [], exists = false, open, tick } = {}) {
  const calls = { opens: 0, executed: 0, changes: [], warnings: [], checks: [], timers: [], cleared: [], unrefs: 0 };
  const service = { state: () => ({ schedules: plans }), tick: tick || (async () => { calls.executed++; }) };
  const sandbox = {
    path, fs: { existsSync(file) { calls.checks.push(file); return exists; } },
    MEETING_SCHEDULE_FILE: 'schedules.json', app: { getPath: () => '/owned-home' },
    meetingScheduleServicePromise: null, meetingScheduleTimer: null, meetingScheduleTickPending: false,
    executionClosing: false, currentState: { bots: [{ id: 'owned' }] },
    botById() {}, config: { effective() {} }, botApiSettings() {},
    assertExecutionOpen() { if (sandbox.executionClosing) throw Error('closed'); },
    createOrgWorkspaceExecutor: () => ({ unsupportedReason: () => '' }),
    getMeetingService() { throw Error('reading schedules must not initialize meetings'); },
    createMeetingScheduleExecutor(options) { assert.equal(options.getMeetingService, sandbox.getMeetingService); return async () => { throw Error('unexpected execution'); }; },
    openMeetingScheduleService(options) { calls.opens++; calls.options = options; return open ? open(options, service) : Promise.resolve(service); },
    sendWorkbench(name) { calls.changes.push(name); },
    console: { warn(value) { calls.warnings.push(value); } },
    setInterval(fn, ms) { const timer = { fn, ms, unref() { calls.unrefs++; } }; calls.timers.push(timer); return timer; },
    clearInterval(timer) { calls.cleared.push(timer); }
  };
  vm.runInNewContext(source.slice(start, end) + '\nthis.get = getMeetingScheduleService; this.restore = restoreMeetingSchedules;', sandbox);
  return { sandbox, calls, service };
}
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

test('unused startup and read-only schedule state never initialize meeting or organization storage or model work', async () => {
  const { sandbox, calls, service } = host();
  sandbox.restore(); assert.equal(calls.opens, 0);
  assert.deepEqual(calls.checks, ['/owned-home/meeting-schedules/schedules.json']);
  assert.equal(await sandbox.get(), service); assert.equal(await sandbox.get(), service);
  assert.equal(calls.opens, 1); assert.equal(calls.options.home, '/owned-home/meeting-schedules');
  assert.equal(calls.timers.length, 0); assert.equal(calls.executed, 0);
  assert.equal(calls.options.getBots()[0].id, 'owned');
});

test('existing active appointments restore exactly one timer without dispatching from state reads', async () => {
  const { sandbox, calls } = host({ plans: [{ status: 'active' }], exists: true });
  sandbox.restore(); sandbox.restore(); await sandbox.get();
  assert.equal(calls.opens, 1); assert.equal(calls.timers.length, 1);
  assert.equal(calls.timers[0].ms, 1000); assert.equal(calls.unrefs, 1); assert.equal(calls.executed, 0);
  calls.timers[0].fn(); calls.timers[0].fn(); await flush();
  assert.equal(calls.executed, 1, 'overlapping timer callbacks cannot dispatch twice');
});

test('a failed timer stops polling and reports only the bounded error code', async () => {
  const { sandbox, calls } = host({ plans: [{ status: 'active' }], tick: async () => { throw Object.assign(Error('PRIVATE_ERROR_TEXT'), { code: 'SCHEDULE_STORAGE_CHANGED' }); } });
  await sandbox.get(); calls.timers[0].fn(); await flush();
  assert.equal(calls.cleared.length, 1); assert.equal(sandbox.meetingScheduleTimer, null);
  assert.equal(calls.warnings.length, 1); assert(calls.warnings[0].includes('SCHEDULE_STORAGE_CHANGED'));
  assert(!calls.warnings[0].includes('PRIVATE_ERROR_TEXT'));
});

test('shutdown during lazy initialization never arms a late scheduler timer', async () => {
  let resolve;
  const { sandbox, calls, service } = host({ plans: [{ status: 'active' }], open: () => new Promise(done => { resolve = done; }) });
  const pending = sandbox.get(); sandbox.executionClosing = true; resolve(service); await pending;
  assert.equal(calls.timers.length, 0);
  assert.throws(() => sandbox.get(), /closed/);
});

test('a sealed initial state read retains the initialized service for normal Quit cleanup', async () => {
  const { sandbox, calls, service } = host();
  service.state = () => { throw Object.assign(Error('owned storage changed'), { code: 'SCHEDULE_STORAGE_CHANGED' }); };
  assert.equal(await sandbox.get(), service);
  assert.equal(await sandbox.meetingScheduleServicePromise, service);
  assert.equal(calls.warnings.length, 1);
  assert.equal(calls.timers.length, 0);
});

test('a synchronous profile-recovery guard during appointment restoration does not prevent the window startup path', async () => {
  const { sandbox, calls } = host({ exists: true });
  sandbox.assertExecutionOpen = () => { throw Object.assign(Error('owned recovery blocked'), { code: 'PROFILE_RECOVERY_REQUIRED' }); };
  assert.doesNotThrow(() => sandbox.restore());
  await flush();
  assert.equal(calls.opens, 0); assert.equal(calls.timers.length, 0);
  assert.equal(calls.warnings.length, 1); assert(calls.warnings[0].includes('PROFILE_RECOVERY_REQUIRED'));
});

test('future-appointment cancel remains a no-op for an unopened store, including during shutdown', async () => {
  const a = source.indexOf("  handle('meeting-schedules:cancel',");
  const b = source.indexOf("\n  handle('meetings:stop',", a);
  assert(a >= 0 && b > a);
  let handler, observed;
  const scope = { meetingScheduleServicePromise: null, handle: (_channel, fn) => { handler = fn; } };
  vm.runInNewContext(source.slice(a, b), scope);
  assert.equal((await handler(null, { scheduleId: 'owned' })).ok, true);
  scope.meetingScheduleServicePromise = Promise.resolve({ cancel(input) { observed = input; return { ok: true }; } });
  const input = { scheduleId: 'owned' }; assert.equal((await handler(null, input)).ok, true); assert.equal(observed, input);
});
