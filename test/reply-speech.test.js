'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ReplySpeech, MAX_TEXT_LENGTH } = require('../src/reply-speech');

const turn = () => new Promise(resolve => setImmediate(resolve));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function fixture(options = {}) {
  const children = [], calls = [];
  const spawn = (...args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = text => { child.input = text; };
    child.signals = [];
    child.kill = signal => { child.signals.push(signal); return true; };
    children.push(child);
    return child;
  };
  const service = new ReplySpeech({ platform: 'darwin', spawn, stopTimeoutMs: 20, forceExitTimeoutMs: 40, ...options });
  const states = [];
  service.on('change', state => states.push(state));
  return { service, children, calls, states };
}

async function start(f, text = '请朗读这段回复', ownerId = 'bot-a', messageKey = 'bot-a:1') {
  const promise = f.service.speak({ text, ownerId, messageKey });
  await turn();
  f.children.at(-1).emit('spawn');
  await promise;
  return f.children.at(-1);
}

test('fixed native executable and stdin preserve Chinese, multiline and shell-looking plaintext', async () => {
  const f = fixture();
  const text = '你好，世界。\n$(touch /tmp/never) --voice "abc"';
  const child = await start(f, text);
  assert.deepEqual(f.calls[0], ['/usr/bin/say', [], { stdio: ['pipe', 'ignore', 'ignore'], shell: false }]);
  assert.equal(child.input, text);
  assert.equal(f.service.getStatus().state, 'speaking');
  assert.equal(f.service.getStatus().ownerId, 'bot-a');
  assert.equal(f.service.getStatus().messageKey, 'bot-a:1');
  assert.equal(JSON.stringify(f.states).includes(text), false);
  const copy = f.service.getStatus(); copy.state = 'forged';
  assert.equal(f.service.getStatus().state, 'speaking');
  child.emit('close', 0, null);
  assert.equal(f.service.getStatus().state, 'idle');
  assert.equal(f.service.getStatus().ownerId, null);
  assert.deepEqual(f.states.map(s => s.revision), [1, 2, 3]);
  await f.service.dispose();
});

test('rejects invalid, empty and oversized input before process creation; neutralizes say controls', async () => {
  const f = fixture();
  for (const [text, code] of [[null, 'speech-invalid-text'], ['', 'speech-empty-text'], ['\n\0', 'speech-empty-text'],
    ['x'.repeat(MAX_TEXT_LENGTH + 1), 'speech-text-too-long'], ['[[rate 999]]', 'speech-empty-text']]) {
    await assert.rejects(f.service.speak({ text, ownerId: 'bot-a' }), { code });
  }
  await assert.rejects(f.service.speak({ text: 'hello', ownerId: '' }), { code: 'speech-invalid-owner' });
  await assert.rejects(f.service.speak({ text: 'hello', ownerId: 'bot-a', messageKey: {} }), { code: 'speech-invalid-message' });
  assert.equal(f.calls.length, 0);
  const child = await start(f, '前文[[rate 999]]后文\0\u001b[[sync 12]]末尾[[slnc 99999');
  assert.equal(child.input, '前文 后文 末尾');
  assert.equal(child.input.includes('[['), false);
  child.emit('close', 0, null);
  await f.service.dispose();
});

test('unsupported platforms and disposal cleanly deny synthesis without spawning', async () => {
  const f = fixture({ platform: 'linux' });
  assert.equal(f.service.getStatus().available, false);
  await assert.rejects(f.service.speak({ text: 'hello', ownerId: 'a' }), { code: 'speech-unavailable' });
  assert.equal((await f.service.stop()).state, 'idle');
  await f.service.dispose();
  await assert.rejects(f.service.speak({ text: 'hello', ownerId: 'a' }), { code: 'speech-disposed' });
  assert.equal(f.calls.length, 0);
});

test('replacement waits for physical close, with stale events unable to overwrite new speech', async () => {
  const f = fixture();
  const first = await start(f);
  const next = f.service.speak({ text: '第二段', ownerId: 'bot-b', messageKey: 'b:2' });
  await turn();
  assert.equal(f.calls.length, 1);
  assert.equal(f.service.getStatus().state, 'stopping');
  assert.deepEqual(first.signals, ['SIGTERM']);
  first.emit('exit', 0, null);
  await turn();
  assert.equal(f.calls.length, 1, 'exit alone does not release owned child');
  first.emit('close', 0, null);
  await turn();
  assert.equal(f.calls.length, 2);
  const second = f.children[1]; second.emit('spawn');
  await next;
  first.emit('error', new Error('private OS details'));
  first.stdin.emit('error', Object.assign(new Error('private text'), { code: 'EPIPE' }));
  first.emit('close', 7, null);
  assert.equal(f.service.getStatus().ownerId, 'bot-b');
  assert.equal(f.service.getStatus().state, 'speaking');
  second.emit('close', 0, null);
  await f.service.dispose();
});

test('global stop cancels all replacement intents and remains stopping until close', async () => {
  const f = fixture();
  const child = await start(f);
  const b = f.service.speak({ text: 'b', ownerId: 'b' });
  const bCheck = assert.rejects(b, { code: 'speech-cancelled' });
  const c = f.service.speak({ text: 'c', ownerId: 'c' });
  const cCheck = assert.rejects(c, { code: 'speech-cancelled' });
  let finished = false;
  const stopping = f.service.stop().then(status => { finished = true; return status; });
  await turn();
  assert.equal(f.service.getStatus().state, 'stopping');
  assert.equal(finished, false);
  child.stdin.emit('error', Object.assign(new Error('EPIPE after deliberate cancellation'), { code: 'EPIPE' }));
  child.emit('close', null, 'SIGTERM');
  assert.equal((await stopping).state, 'idle');
  await Promise.all([bCheck, cCheck]);
  assert.equal(f.calls.length, 1);
  await f.service.dispose();
});

test('stop before queue runs prevents spawn, and stop during startup cancels a late spawn', async () => {
  const f = fixture();
  const pending = f.service.speak({ text: 'never', ownerId: 'a' });
  const rejected = assert.rejects(pending, { code: 'speech-cancelled' });
  await f.service.stop(); await rejected;
  assert.equal(f.calls.length, 0);
  const starting = f.service.speak({ text: 'late', ownerId: 'a' });
  const startRejected = assert.rejects(starting, { code: 'speech-cancelled' });
  await turn();
  const child = f.children[0];
  const stopped = f.service.stop();
  child.emit('spawn');
  assert.equal(child.input, undefined);
  assert.equal(f.service.getStatus().state, 'stopping');
  child.emit('close', null, 'SIGTERM');
  await stopped; await startRejected;
  await f.service.dispose();
});

test('latest pending speak wins and superseded starts cannot begin after close', async () => {
  const f = fixture();
  const child = await start(f);
  const b = f.service.speak({ text: 'b', ownerId: 'b' });
  const bRejected = assert.rejects(b, { code: 'speech-cancelled' });
  await turn();
  const c = f.service.speak({ text: 'c', ownerId: 'c' });
  child.emit('close', null, 'SIGTERM');
  await turn();
  assert.equal(f.calls.length, 2);
  assert.equal(f.service.getStatus().ownerId, 'c');
  f.children[1].emit('spawn'); await c; await bRejected;
  f.children[1].emit('close', 0, null);
  await f.service.dispose();
});

test('SIGKILL escalates only owned child, and missing close blocks replacement', async () => {
  const f = fixture({ stopTimeoutMs: 5, forceExitTimeoutMs: 15 });
  const child = await start(f);
  await assert.rejects(f.service.speak({ text: 'b', ownerId: 'b' }), { code: 'speech-stop-timeout' });
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(f.calls.length, 1);
  assert.equal(f.service.getStatus().state, 'stopping');
  assert.equal(f.service.getStatus().errorCode, 'speech-stop-timeout');
  const retry = f.service.stop();
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL', 'SIGKILL']);
  assert.equal(f.service.getStatus().state, 'stopping');
  child.emit('close', null, 'SIGKILL');
  await retry;
  assert.equal(f.service.getStatus().state, 'idle');
  await f.service.dispose();
});

test('spawn throw, spawn error, nonzero exit and EPIPE report bounded non-text errors', async () => {
  const thrown = fixture({ spawn: () => { throw new Error('do not expose OS private text'); } });
  await assert.rejects(thrown.service.speak({ text: 'hello', ownerId: 'a' }), { code: 'speech-spawn-failed' });
  assert.equal(thrown.service.getStatus().errorCode, 'speech-spawn-failed');
  await thrown.service.dispose();
  const f = fixture();
  const failed = f.service.speak({ text: 'private reply', ownerId: 'a' });
  const rejected = assert.rejects(failed, { code: 'speech-spawn-failed' });
  await turn();
  f.children[0].emit('error', new Error('spawn ENOENT private'));
  assert.equal(f.service.getStatus().state, 'stopping');
  f.children[0].emit('close', -2, null);
  await rejected;
  assert.equal(f.service.getStatus().state, 'error');
  const second = await start(f);
  second.emit('close', 1, null);
  assert.equal(f.service.getStatus().errorCode, 'speech-playback-failed');
  const third = await start(f);
  third.stdin.emit('error', Object.assign(new Error('private reply'), { code: 'EPIPE' }));
  assert.equal(f.service.getStatus().state, 'stopping');
  third.emit('close', 1, null);
  assert.equal(f.service.getStatus().errorCode, 'speech-input-failed');
  assert.equal(JSON.stringify(f.states).includes('private'), false);
  await f.service.dispose();
});

test('synchronous stdin failure and close before spawn reject without unhandled stream errors', async () => {
  const f = fixture();
  const pending = f.service.speak({ text: 'hello', ownerId: 'a' });
  const rejected = assert.rejects(pending, { code: 'speech-input-failed' });
  await turn();
  f.children[0].stdin.end = () => { throw new Error('EPIPE'); };
  f.children[0].emit('spawn'); f.children[0].emit('close', 1, null);
  await rejected;
  const next = f.service.speak({ text: 'hello', ownerId: 'a' });
  const nextRejected = assert.rejects(next, { code: 'speech-playback-failed' });
  await turn(); f.children[1].emit('close', 2, null); await nextRejected;
  await f.service.dispose();
});

test('startup and total-duration deadlines stop children and preserve truthful state', async () => {
  const f = fixture({ startTimeoutMs: 5 });
  const pending = f.service.speak({ text: 'hello', ownerId: 'a' });
  const rejected = assert.rejects(pending, { code: 'speech-start-timeout' });
  await delay(12); await rejected;
  assert.equal(f.service.getStatus().state, 'stopping');
  f.children[0].emit('close', null, 'SIGTERM');
  assert.equal(f.service.getStatus().errorCode, 'speech-start-timeout');
  await f.service.dispose();
  const duration = fixture({ maxDurationMs: 5 });
  const child = await start(duration);
  await delay(12);
  assert.equal(duration.service.getStatus().state, 'stopping');
  child.emit('close', null, 'SIGTERM');
  assert.equal(duration.service.getStatus().errorCode, 'speech-duration-limit');
  await duration.service.dispose();
});

test('dispose awaits physical exit and rejects future requests', async () => {
  const f = fixture(); const child = await start(f);
  let disposed = false;
  const disposal = f.service.dispose().then(() => { disposed = true; });
  await turn(); assert.equal(disposed, false);
  await assert.rejects(f.service.speak({ text: 'hello', ownerId: 'a' }), { code: 'speech-disposed' });
  child.emit('close', null, 'SIGTERM'); await disposal;
  assert.equal(disposed, true);
  assert.equal(f.service.getStatus().state, 'idle');
});

test('a synchronous stop observer of starting prevents child creation and returns idle', async () => {
  const f = fixture();
  let stopping;
  f.service.on('change', status => { if (status.state === 'starting') stopping = f.service.stop(); });
  await assert.rejects(f.service.speak({ text: 'hello', ownerId: 'a' }), { code: 'speech-cancelled' });
  assert.equal((await stopping).state, 'idle');
  assert.equal(f.calls.length, 0);
  await f.service.dispose();
});

test('automatic duration cancellation publishes retryable unconfirmed stop even without a stop waiter', async () => {
  const f = fixture({ maxDurationMs: 5, stopTimeoutMs: 5, forceExitTimeoutMs: 5 });
  const child = await start(f);
  await delay(25);
  assert.equal(f.service.getStatus().state, 'stopping');
  assert.equal(f.service.getStatus().errorCode, 'speech-stop-timeout');
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  const retry = f.service.stop(); child.emit('close', null, 'SIGKILL'); await retry;
  // Preserve the original duration failure once physical shutdown is confirmed.
  assert.equal(f.service.getStatus().state, 'error');
  assert.equal(f.service.getStatus().errorCode, 'speech-duration-limit');
  await f.service.dispose();
});
