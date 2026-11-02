'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createNodeServer } = require('../node/server');
const turn = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('shutdown aborts incomplete uploads before any delayed body can mutate state', { timeout: 5000 }, async () => {
  let writes = 0, stops = 0;
  const runtime = { token: 'fixture-token', stop() { stops++; }, vault: { write() { writes++; return { ok: true }; } } };
  const node = createNodeServer({ runtime, rateLimit: 0 });
  const bound = await node.listen(0, '127.0.0.1');
  const received = once(node.server, 'request');
  const req = http.request({ host: '127.0.0.1', port: bound.port, method: 'PUT', path: '/api/v1/vault/late.md',
    headers: { Authorization: 'Bearer fixture-token', 'Content-Length': 1000 } });
  req.on('error', () => {});
  req.write('{"content":"');
  await received;
  const closing = node.close();
  assert.strictEqual(node.close(), closing, 'close is one shared barrier');
  await closing;
  assert.equal(writes, 0);
  assert.equal(stops, 1);
  await assert.rejects(node.listen(0), { code: 'NODE_CLOSING' });
  req.destroy();
});

test('shutdown waits for an already dispatched asynchronous HTTP operation', { timeout: 5000 }, async () => {
  const started = deferred(), release = deferred();
  let stops = 0, closed = false;
  const runtime = { token: 'fixture-token', stop() { stops++; }, execution: {
    async screen() { started.resolve(); await release.promise; return { ok: true }; }
  } };
  const node = createNodeServer({ runtime, rateLimit: 0 });
  const bound = await node.listen(0, '127.0.0.1');
  const request = fetch('http://127.0.0.1:' + bound.port + '/api/v1/execution/screens/worker/capture', {
    method: 'POST', headers: { Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' }, body: '{}'
  });
  await started.promise;
  const closing = node.close().then(() => { closed = true; });
  await turn();
  assert.equal(stops, 1);
  assert.equal(closed, false, 'stopping the runtime alone must not release the writer barrier');
  release.resolve();
  const response = await request;
  assert.equal(response.status, 200);
  await response.json();
  await closing;
  assert.equal(closed, true);
});

test('runtime stop errors fail shutdown instead of reporting a successful writer handoff', { timeout: 5000 }, async () => {
  const failure = new Error('fixture drain failed');
  const node = createNodeServer({ runtime: { token: 'fixture', stop() { throw failure; } } });
  await node.listen(0, '127.0.0.1');
  const closing = node.close();
  assert.strictEqual(node.close(), closing);
  await assert.rejects(closing, error => error === failure);
  assert.equal(node.server.listening, false);
});
