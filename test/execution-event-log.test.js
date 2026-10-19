'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ExecutionEventLog } = require('../src/execution-event-log');

function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-event-log-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'events.json');
  return { home, file, log: new ExecutionEventLog({ file, now: () => 1000, ...options }) };
}

test('events survive reload and a clock moving backward without reusing a cursor', t => {
  const { file, log } = fixture(t);
  const first = log.append('task:update', { id: 'task_a', status: 'running' });
  const cursor = log.poll().cursor;
  const second = log.append('task:update', { id: 'task_a', status: 'done' });
  const restored = new ExecutionEventLog({ file, now: () => 1 });
  assert.deepEqual(restored.poll(cursor).events, [second]);
  assert.ok(restored.sequence > second.sequence);
  assert.equal(restored.poll(cursor).reset, true);
  assert.equal(restored.poll(restored.sequence).reset, false);
  assert.ok(restored.append('task:update', { id: 'task_b' }).sequence > second.sequence);
  assert.ok(first.sequence < second.sequence);
});

test('retention and future cursors explicitly require a current snapshot', t => {
  const { log } = fixture(t, { limit: 2 });
  const first = log.append('tool:event', { type: 'started' });
  const second = log.append('tool:event', { type: 'progress' });
  const third = log.append('tool:event', { type: 'completed' });
  assert.equal(log.poll(first.sequence - 1).reset, true);
  assert.equal(log.poll(first.sequence).reset, false);
  assert.deepEqual(log.poll(first.sequence).events, [second, third]);
  assert.equal(log.poll(third.sequence + 1).reset, true);
  assert.equal(log.poll(0).reset, false);
  assert.equal(log.poll(third.sequence).events.length, 0);
});

test('only safe nonnegative decimal cursors are accepted', t => {
  const { log } = fixture(t);
  assert.equal(log.poll('0').cursor, log.sequence);
  for (const cursor of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '', '01', '1e3', ' 1', '1x', null, {}, false]) {
    assert.throws(() => log.poll(cursor), error => error.code === 'BAD_EXECUTION_REQUEST' && error.status === 400);
  }
});

test('the disk projection omits ephemeral authority and preserves high-water', t => {
  const { file, log } = fixture(t, { project: event => event.channel === 'tool:approval' ? null :
    { ...event, payload: { type: event.payload.type }, replayed: true } });
  const old = log.append('tool:event', { type: 'started', text: 'private input' });
  const approval = log.append('tool:approval', { sessionId: 'private session', args: { text: 'private secret' } });
  const final = log.append('tool:event', { type: 'completed', text: 'private input' });
  const saved = fs.readFileSync(file, 'utf8');
  assert.ok(!saved.includes('private'));
  assert.equal(log.events.some(event => event.channel === 'tool:approval'), true);
  assert.equal(log.poll(old.sequence).reset, true);
  const restored = new ExecutionEventLog({ file, now: () => 0 });
  assert.ok(restored.sequence > final.sequence);
  assert.equal(restored.events.some(event => event.channel === 'tool:approval'), false);
  assert.deepEqual(restored.events.map(event => [event.sequence, event.payload.type]),
    [[old.sequence, 'started'], [final.sequence, 'completed']]);
  assert.equal(restored.poll(old.sequence).reset, true);
  assert.equal(restored.poll(approval.sequence).reset, true);
  assert.equal(restored.poll(restored.sequence).reset, false);
  assert.equal(restored.events[0].replayed, true);
});

test('byte bounds count UTF-8 and do not store oversized or partial JSON', t => {
  const { file, log } = fixture(t, { maxBytes: 1000, maxEventBytes: 400 });
  const first = log.append('tool:event', { text: '界'.repeat(55) });
  for (let i = 0; i < 20; i++) log.append('tool:event', { text: '界'.repeat(55), i });
  assert.ok(fs.statSync(file).size <= 1000);
  assert.ok(Buffer.byteLength(JSON.stringify(log.events)) <= 1000);
  assert.equal(log.poll(first.sequence).reset, true);
  const oversized = log.append('tool:event', { text: '界'.repeat(1000) });
  assert.equal(oversized.payload.type, 'event-omitted');
  assert.equal(log.poll(oversized.sequence - 1).reset, true);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('界'.repeat(1000)));
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(file, 'utf8')));
});

test('caller, returned events and poll results cannot mutate retained payloads', t => {
  const { log } = fixture(t);
  const payload = { nested: { value: 'original' } };
  const event = log.append('tool:event', payload);
  payload.nested.value = 'caller changed'; event.payload.nested.value = 'return changed';
  const poll = log.poll(); poll.events[0].payload.nested.value = 'poll changed';
  const exposed = log.events; exposed[0].payload.nested.value = 'getter changed';
  assert.equal(log.poll().events[0].payload.nested.value, 'original');
});

test('notification write failure does not reject an already-applied action', t => {
  const { file, log } = fixture(t);
  const before = log.append('tool:event', { type: 'started' });
  fs.unlinkSync(file); fs.mkdirSync(file);
  assert.doesNotThrow(() => log.append('tool:event', { type: 'completed' }));
  assert.equal(log.events.at(-1).payload.type, 'completed');
  assert.equal(log.poll(before.sequence).reset, true);
  assert.ok(log.warning); assert.ok(!log.warning.includes(file));
  assert.doesNotThrow(() => log.append('tool:event', { type: 'closed' }));
  assert.equal(log.poll(log.sequence).reset, true);
  fs.rmdirSync(file);
  log.append('tool:event', { type: 'healthy-again' });
  const restored = new ExecutionEventLog({ file, now: () => 0 });
  assert.equal(restored.events.at(-1).payload.type, 'healthy-again');
});

test('corrupt current file recovers beyond a valid backup reservation and requests reset', t => {
  const { file, log } = fixture(t);
  log.append('tool:event', { type: 'started' });
  const last = log.append('tool:event', { type: 'completed' });
  fs.writeFileSync(file, '{broken');
  const restored = new ExecutionEventLog({ file, now: () => 0 });
  assert.ok(restored.sequence > last.sequence);
  assert.equal(restored.poll(last.sequence).reset, true);
  assert.ok(restored.warning);
  assert.ok(restored.append('tool:event', { type: 'new-run' }).sequence > last.sequence);
});

test('missing current file with backup is ambiguous rather than an empty new journal', t => {
  const { file, log } = fixture(t);
  log.append('tool:event', { type: 'started' });
  const last = log.append('tool:event', { type: 'completed' });
  fs.unlinkSync(file);
  const restored = new ExecutionEventLog({ file, now: () => 0 });
  assert.ok(restored.sequence > last.sequence);
  assert.equal(restored.poll(last.sequence).reset, true);
});

test('malformed and oversized documents never pretend to provide complete replay', t => {
  const { file, log } = fixture(t);
  const current = log.append('tool:event', { type: 'started' });
  const malformed = JSON.parse(fs.readFileSync(file, 'utf8'));
  malformed.events.push({ ...malformed.events[0] });
  fs.writeFileSync(file, JSON.stringify(malformed));
  const restored = new ExecutionEventLog({ file });
  assert.equal(restored.poll(current.sequence).reset, true);
  fs.writeFileSync(file, ' '.repeat(3000));
  const bounded = new ExecutionEventLog({ file, maxBytes: 1000 });
  assert.equal(bounded.poll().reset, true);
  assert.ok(fs.statSync(file).size <= 1000);
});

test('projection and JSON serialization errors remain notification gaps, not task failures', t => {
  const { file, log } = fixture(t, { project: event => {
    if (event.payload.type === 'known') return event;
    throw new Error('private detail');
  } });
  const known = log.append('tool:event', { type: 'known' });
  const cursor = known.sequence;
  assert.doesNotThrow(() => log.append('tool:event', { type: 'done' }));
  assert.equal(log.poll(cursor).reset, true);
  const cyclic = {}; cyclic.self = cyclic;
  assert.doesNotThrow(() => log.append('tool:event', cyclic));
  assert.equal(log.poll(cursor).reset, true);
  assert.ok(!log.warning.includes('private detail'));
  const restored = new ExecutionEventLog({ file });
  assert.deepEqual(restored.events, [known]);
  assert.equal(restored.poll(cursor).reset, true);
});

test('journal and backup retain private file permissions', t => {
  const { file, log } = fixture(t);
  log.append('task:update', { status: 'done' });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(file + '.bak').mode & 0o777, 0o600);
  }
});

test('failed atomic replacement leaves a valid older journal without reusing issued cursors on reload', t => {
  const { file, log } = fixture(t);
  const known = log.append('tool:event', { type: 'known' });
  const oldDocument = fs.readFileSync(file, 'utf8');
  const rename = fs.renameSync;
  let issued;
  try {
    fs.renameSync = (source, destination) => {
      if (destination === file) throw Object.assign(new Error('fixture replacement failure'), { code: 'EIO' });
      return rename(source, destination);
    };
    issued = log.append('tool:event', { type: 'applied-but-unsaved' });
    assert.ok(issued.sequence > known.sequence);
    assert.equal(fs.readFileSync(file, 'utf8'), oldDocument);
  } finally { fs.renameSync = rename; }
  const restored = new ExecutionEventLog({ file, now: () => 0 });
  assert.ok(restored.sequence > issued.sequence);
  assert.equal(restored.poll(issued.sequence).reset, true);
  assert.deepEqual(restored.events, [known]);
  assert.ok(restored.append('tool:event', { type: 'next' }).sequence > issued.sequence);
});

test('continued write failures cannot issue IDs beyond the last durable reservation', t => {
  const { file, log } = fixture(t, { limit: 2 });
  const reserved = JSON.parse(fs.readFileSync(file, 'utf8')).reservedThrough;
  const rename = fs.renameSync;
  let emitted = 0;
  try {
    fs.renameSync = (source, destination) => {
      if (destination === file) throw Object.assign(new Error('fixture replacement failure'), { code: 'EIO' });
      return rename(source, destination);
    };
    while (log.sequence < reserved) {
      const event = log.append('tool:event', { type: 'applied', i: emitted++ });
      assert.ok(event && event.sequence <= reserved);
    }
    const events = log.events;
    for (let i = 0; i < 3; i++) assert.equal(log.append('tool:event', { type: 'must-be-omitted' }), null);
    assert.equal(log.sequence, reserved);
    assert.deepEqual(log.events, events);
    assert.equal(log.poll(reserved).reset, true);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).reservedThrough, reserved);
  } finally { fs.renameSync = rename; }
  let replacements = 0, resumed;
  try {
    fs.renameSync = (source, destination) => {
      // Reserve successfully, then lose the first event save in that new range.
      if (destination === file && ++replacements === 3) throw Object.assign(new Error('fixture replacement failure'), { code: 'EIO' });
      return rename(source, destination);
    };
    resumed = log.append('tool:event', { type: 'storage-restored' });
  } finally { fs.renameSync = rename; }
  assert.ok(resumed.sequence > reserved);
  fs.writeFileSync(file, '{broken-current-after-reservation');
  const restored = new ExecutionEventLog({ file, now: () => 0 });
  assert.ok(restored.sequence > resumed.sequence);
  assert.equal(restored.poll(resumed.sequence).reset, true);
});

test('a journal that cannot save its initial reservation publishes no events', t => {
  const { home } = fixture(t);
  const file = path.join(home, 'blocked'); fs.mkdirSync(file);
  const log = new ExecutionEventLog({ file, now: () => 1 });
  const cursor = log.sequence;
  assert.equal(log.append('tool:event', { type: 'already-applied' }), null);
  assert.equal(log.sequence, cursor);
  assert.deepEqual(log.events, []);
  assert.equal(log.poll(cursor).reset, true);
});

test('reload cannot publish from the old range when the new reservation cannot be saved', t => {
  const { file, log } = fixture(t);
  const known = log.append('tool:event', { type: 'known' });
  const rename = fs.renameSync;
  let restored;
  try {
    fs.renameSync = (source, destination) => {
      if (destination === file) throw Object.assign(new Error('fixture replacement failure'), { code: 'EIO' });
      return rename(source, destination);
    };
    restored = new ExecutionEventLog({ file, now: () => 0 });
    const cursor = restored.sequence;
    assert.equal(restored.append('tool:event', { type: 'already-applied' }), null);
    assert.equal(restored.sequence, cursor);
    assert.deepEqual(restored.events, [known]);
    assert.equal(restored.poll(known.sequence).reset, true);
  } finally { fs.renameSync = rename; }
  assert.ok(restored.append('tool:event', { type: 'storage-restored' }).sequence > known.sequence);
});
