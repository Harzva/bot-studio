'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, getEventListeners } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { inspectCodex } = require('../src/agent-workspace/codex-inspector.cjs');

const model = id => ({ id, model: id, displayName: `Model ${id}`, supportedReasoningEfforts: [
  { reasoningEffort: 'low' }, { reasoningEffort: 'high' }
], defaultReasoningEffort: 'high' });
const quota = { rateLimits: { limitId: 'codex', primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: Date.now() / 1000 + 300 } } };

function fakeServer(handler) {
  const messages = []; let killed = false; let captured;
  const spawn = (bin, args, options) => {
    captured = { bin, args, options };
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { killed = true; queueMicrotask(() => child.emit('close', 0)); return true; };
    child.stdin = new Writable({ write(chunk, encoding, callback) {
      const request = JSON.parse(chunk.toString()); messages.push(request);
      queueMicrotask(() => {
        const reply = payload => child.stdout.write(JSON.stringify({ id: request.id, ...payload }) + '\n');
        if (request.method === 'initialize') reply({ result: { userAgent: 'private-account-data' } });
        else handler(request, reply, child);
      });
      callback();
    } });
    return child;
  };
  return { spawn, messages, get killed() { return killed; }, get captured() { return captured; } };
}

test('inspection handshakes, reads paginated models/quota, and only uses readonly methods', async () => {
  const server = fakeServer((request, reply) => {
    if (request.method === 'model/list') reply({ result: request.params.cursor ? { data: [model('b')], nextCursor: null } : { data: [model('a')], nextCursor: 'page2' } });
    if (request.method === 'account/rateLimits/read') reply({ result: quota });
  });
  const result = await inspectCodex({ bin: '/test/codex', cwd: '/tmp', spawn: server.spawn, scopeKey: 'account' });
  assert.equal(result.modelStatus, 'live'); assert.equal(result.quotaStatus, 'live');
  assert.deepEqual(result.models.map(m => m.id), ['a', 'b']);
  assert.deepEqual(result.models[0].reasoningEfforts, ['low', 'high']);
  assert.equal(result.models[0].defaultReasoningEffort, 'high');
  assert.equal(result.quota.scopeKey, 'account');
  assert.equal(server.messages[0].method, 'initialize');
  assert.equal(server.messages[1].method, 'initialized');
  assert.equal(server.messages.some(m => /turn|thread|login|logout/.test(m.method)), false);
  assert.deepEqual(server.captured.args, ['app-server']);
  assert.equal(server.captured.options.stdio.join(','), 'pipe,pipe,pipe');
  assert.equal(server.killed, true);
  assert.equal(JSON.stringify(result).includes('private-account-data'), false);
});

test('one failing surface does not discard the other and raw account errors never escape', async () => {
  const server = fakeServer((request, reply, child) => {
    if (request.method === 'model/list') reply({ result: { data: [model('a')], nextCursor: null } });
    if (request.method === 'account/rateLimits/read') {
      child.stderr.write('secret-token account@example.com');
      reply({ error: { message: 'secret-token account@example.com' } });
    }
  });
  const result = await inspectCodex({ spawn: server.spawn });
  assert.equal(result.modelStatus, 'live'); assert.equal(result.quotaStatus, 'unavailable');
  assert.equal(result.quota.status, 'unknown');
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.equal(JSON.stringify(result).includes('@'), false);
});

test('model failure preserves independently successful quota', async () => {
  const server = fakeServer((request, reply) => {
    if (request.method === 'model/list') reply({ error: { message: 'unavailable' } });
    if (request.method === 'account/rateLimits/read') reply({ result: quota });
  });
  const result = await inspectCodex({ spawn: server.spawn });
  assert.equal(result.modelStatus, 'unavailable'); assert.equal(result.quotaStatus, 'live');
});

test('timeout cleans up a stuck server and keeps statuses explicit', async () => {
  const server = fakeServer(() => {});
  const result = await inspectCodex({ spawn: server.spawn, timeoutMs: 10 });
  assert.equal(result.modelStatus, 'unavailable'); assert.equal(result.quotaStatus, 'unavailable');
  assert.equal(server.killed, true);
});

test('a pre-aborted inspection never spawns and exposes only the fixed cancellation result', async () => {
  let spawned = false;
  const signal = AbortSignal.abort(new Error('private abort reason'));
  await assert.rejects(inspectCodex({ signal, spawn: () => { spawned = true; throw new Error('unexpected spawn'); } }),
    error => error.name === 'AbortError' && error.code === 'ABORT_ERR' && error.message === '已停止');
  assert.equal(spawned, false); assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('abort interrupts pending readonly requests, cleans its child and removes its listener', async () => {
  const controller = new AbortController(); let ready;
  const started = new Promise(resolve => ready = resolve);
  const server = fakeServer(request => { if (request.method === 'model/list') ready(); });
  const inspection = inspectCodex({ spawn: server.spawn, signal: controller.signal });
  const rejected = assert.rejects(inspection, { name: 'AbortError', code: 'ABORT_ERR' });
  await started; const before = Date.now(); controller.abort(); await rejected;
  assert.ok(Date.now() - before < 1000); assert.equal(server.killed, true);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('successful inspection removes its abort listener before later cancellation', async () => {
  const controller = new AbortController();
  const server = fakeServer((request, reply) => {
    if (request.method === 'model/list') reply({ result: { data: [model('a')], nextCursor: null } });
    if (request.method === 'account/rateLimits/read') reply({ result: quota });
  });
  assert.equal((await inspectCodex({ spawn: server.spawn, signal: controller.signal })).quotaStatus, 'live');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  controller.abort();
});

test('bad protocol and malformed catalog safely degrade without unhandled failures', async () => {
  const malformed = fakeServer((request, reply, child) => {
    if (request.method === 'model/list') child.stdout.write('not-json\n');
  });
  assert.equal((await inspectCodex({ spawn: malformed.spawn })).modelStatus, 'unavailable');
  const badCatalog = fakeServer((request, reply) => {
    if (request.method === 'model/list') reply({ result: { data: [{ id: 'a', supportedReasoningEfforts: ['high'] }] } });
    if (request.method === 'account/rateLimits/read') reply({ result: quota });
  });
  const result = await inspectCodex({ spawn: badCatalog.spawn });
  assert.equal(result.modelStatus, 'unavailable'); assert.equal(result.quotaStatus, 'live');
});

test('spawn failure is private and server execution requests receive no authority', async () => {
  const unavailable = await inspectCodex({ spawn: () => { throw new Error('private path'); } });
  assert.equal(unavailable.modelStatus, 'unavailable');
  assert.equal(JSON.stringify(unavailable).includes('private path'), false);
  const server = fakeServer((request, reply, child) => {
    if (request.method === 'model/list') {
      child.stdout.write(JSON.stringify({ id: 999, method: 'item/commandExecution/requestApproval', params: { command: 'danger' } }) + '\n');
      reply({ result: { data: [model('a')], nextCursor: null } });
    }
    if (request.method === 'account/rateLimits/read') reply({ result: quota });
  });
  const result = await inspectCodex({ spawn: server.spawn });
  assert.equal(result.modelStatus, 'live');
  assert.deepEqual(server.messages.find(m => m.id === 999).error, { code: -32601, message: 'Read-only inspector' });
});
