'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const llm = require('../src/llm');
const { BotHealthScheduler } = require('../src/bot-health-scheduler');
const { BotHealthCenter } = require('../src/bot-health-center');

const jsonReply = (res, tools = false) => {
  res.end(JSON.stringify({ choices: [{ message: tools ? {
    role: 'assistant', content: '', tool_calls: [{ id: 'owned_ping', type: 'function',
      function: { name: 'health_ping', arguments: '{"ok":true}' } }],
  } : { role: 'assistant', content: 'owned health response' }, finish_reason: tools ? 'tool_calls' : 'stop' }] }));
};

async function fixture(t, { budget = 8, respond, persist } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-llm-health-boundary-'));
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const payload = JSON.parse(body);
      requests.push(payload);
      if (respond) return respond(req, res, payload);
      res.writeHead(200, { 'content-type': 'application/json' });
      jsonReply(res, Boolean(payload.tools));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const scheduler = new BotHealthScheduler({ dir, listBots: async () => [], checkBot: async () => {}, ...(persist ? { persist } : {}) });
  assert.equal(await scheduler.ready, true);
  assert.equal(scheduler.configure({ dailyBudget: budget }).ok, true);
  const boundary = scheduler.manualAdmission({ batchId: 'owned-real-http' }).requestBoundary;
  const opts = { apiKey: 'owned-loopback-only', model: 'owned-health-model',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    messages: [{ role: 'user', content: 'owned ping' }], timeoutMs: 3000 };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await scheduler.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const call = (kind, extra = {}) => llm.chatOnce({ ...opts, healthProbe: { requestBoundary: boundary, batchId: 'owned-real-http', kind }, ...extra });
  return { dir, requests, scheduler, boundary, opts, call };
}

test('actual llm transport charges each hello and tools HTTP once and leaves ordinary chat unchanged', async t => {
  const f = await fixture(t);
  await f.call('hello');
  await f.call('tools', { tools: [{ type: 'function', function: { name: 'health_ping', parameters: { type: 'object' } } }] });
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.boundary.summary(), { httpRequests: 2, reservedRequests: 0, unknownRequests: 0 });
  await llm.chatOnce(f.opts);
  assert.equal(f.requests.length, 3);
  assert.equal(f.boundary.summary().httpRequests, 2, 'ordinary business has no health metering callback');
});

test('HTTP 429 is sent, charged and retains actual Retry-After for the health owner', async t => {
  const f = await fixture(t, { respond(_req, res) {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' });
    res.end('{"error":{"message":"owned rate limit"}}');
  } });
  await assert.rejects(f.call('hello'), error => error.status === 429 && error.retryAfter === '120');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.boundary.summary(), { httpRequests: 1, reservedRequests: 0, unknownRequests: 0 });
});

test('a close fence between durable reserve and transport blocks HTTP and releases only proven unsent', async t => {
  const f = await fixture(t);
  const boundary = { ...f.boundary, reserve(meta) {
    const id = f.boundary.reserve(meta);
    f.scheduler.stopManual();
    return id;
  } };
  await assert.rejects(f.call('hello', { healthProbe: { requestBoundary: boundary, kind: 'hello' } }), { code: 'HEALTH_PROBE_FENCED' });
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.boundary.summary(), { httpRequests: 0, reservedRequests: 0, unknownRequests: 0 });
});

test('pre-abort and invalid URL never reserve or touch actual HTTP', async t => {
  const f = await fixture(t), controller = new AbortController();
  controller.abort();
  await assert.rejects(f.call('hello', { signal: controller.signal }), { code: 'ABORTED' });
  await assert.rejects(f.call('hello', { baseUrl: 'file:///owned' }), { code: 'INVALID_URL' });
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.boundary.summary(), { httpRequests: 0, reservedRequests: 0, unknownRequests: 0 });
});

test('lost transport response stays unknown and occupies budget without automatic retry', async t => {
  const f = await fixture(t, { respond(req) { req.socket.destroy(); } });
  await assert.rejects(f.call('hello'), { code: 'NETWORK' });
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.boundary.summary(), { httpRequests: 0, reservedRequests: 0, unknownRequests: 1 });
  assert.equal(f.scheduler.publicState().unknownRequests, 1);
});

test('request drain covers response body consumption, not only received headers', async t => {
  let response, received;
  const gate = new Promise(resolve => { received = resolve; });
  const f = await fixture(t, { respond(_req, res) {
    response = res;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.flushHeaders(); received();
  } });
  const request = f.call('hello');
  await gate;
  let drained = false;
  const drain = f.scheduler.whenDrained().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  jsonReply(response);
  await request; await drain;
  assert.equal(drained, true);
  assert.equal(f.boundary.summary().httpRequests, 1);
});

test('confirmSent persistence failure cancels the actual body before releasing request tracking', async t => {
  const { writeJson } = require('../src/persistence');
  let failSent = false, bodyClosed = false;
  const f = await fixture(t, {
    budget: 1,
    persist(file, data) {
      if (failSent && Object.values(data.state.requests || {}).some(row => row.status === 'sent')) {
        throw Error('owned sent persistence failure');
      }
      writeJson(file, data);
    },
    respond(_req, res) {
      res.on('close', () => { bodyClosed = true; });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.flushHeaders();
    },
  });
  failSent = true;
  await assert.rejects(f.call('hello', { timeoutMs: 100 }), { code: 'HEALTH_PERSIST_FAILED' });
  await f.scheduler.whenDrained();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(bodyClosed, true, 'the live response cannot survive its failed confirmation and cleared deadline');
  assert.equal(f.requests.length, 1, 'failure never replays the request');
  assert.equal(f.scheduler.publicState().spentToday, 1, 'sent request remains charged');
  assert.equal(f.scheduler.publicState().persistFailed, true, 'persistence failure remains fenced');
  assert.equal(f.scheduler.stop().ok, false, 'a drained transport is not a clean persisted shutdown');
});

test('actual health center and llm adapter spend a budget of one on hello only', async t => {
  const f = await fixture(t, { budget: 1 });
  const center = new BotHealthCenter(f.dir);
  const result = await center.check({ id: 'owned_bot', toolsEnabled: true }, {
    identity: { apiKey: f.opts.apiKey, baseUrl: f.opts.baseUrl, model: f.opts.model, providerId: 'owned' },
    requestBoundary: f.boundary, batchId: 'owned-product-adapter',
    chat: request => llm.chatOnce({ ...f.opts, ...request }),
  });
  assert.equal(f.requests.length, 1);
  assert.equal(f.boundary.summary().httpRequests, 1);
  assert.equal(result.checks.find(row => row.id === 'hello').status, 'pass');
  assert.notEqual(result.checks.find(row => row.id === 'tools').status, 'pass');
});
