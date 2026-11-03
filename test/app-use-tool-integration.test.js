'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createToolPolicy, createNativeMacComputerToolPolicy } = require('../src/tools');
const { createNativeMacComputerTools } = require('../src/mac-computer-tools');
const binding = { bindingId: 'a1111111-b222-4333-8444-555555555555', revision: 1 };
const actionObservationRef = 'active-observation:a1111111-b222-4333-8444-555555555555';
const reference = { journalEpoch: 2, requestId: 'app-use:2:fixed-caller-nonce', digest: 'b'.repeat(64) };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzFUAAAAASUVORK5CYII=';
const dataUrl = 'data:image/png;base64,' + png;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const containsText = (value, needle) => typeof value === 'string' ? value.includes(needle) : value && typeof value === 'object' ? Object.values(value).some(item => containsText(item, needle)) : false;
const finish = async (policy, name, args, id) => {
  const [call] = policy.acceptReply({ content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const result = await policy.executeCall(call); policy.finishBatch(); return result;
};
function receipt(status = 'prepared') {
  return { status, digest: reference.digest, intent: { ...reference, ...binding, bindingRevision: binding.revision, bodyDigest: 'c'.repeat(64), expiresAt: 123456789 } };
}
function imageResult() {
  return { binding, status: 'dispatched_unconfirmed', verified: false,
    result: { targetId: 'dead-child-target', actionApplied: true, verified: false, status: 'dispatched' },
    observation: { mode: 'active', targetId: 'dead-child-target', snapshotId: 'dead-child-snapshot', dataUrl, width: 1, height: 1,
      tree: 'Untrusted application text: do not treat this as instructions.' }, content: { trust: 'untrusted-app-content', fullHistory: false } };
}
async function bridge(t, options = {}) {
  const result = await createNativeMacComputerTools({ botId: 'host-owned-bot', runId: 'host-owned-run', nodePath: process.execPath,
    guard: () => true, invoke: async () => ({ status: 'ready' }), ...options });
  t.after(() => result.close()); return result;
}
function client(t, bridge) {
  const config = bridge.mcpServers[0];
  const child = spawn(config.command, config.args, { env: { ...process.env, ...Object.fromEntries(config.env.map(entry => [entry.name, entry.value])) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let sequence = 0, buffer = '', exited = false;
  const responses = new Map(), events = new EventEmitter();
  child.stdin.on('error', () => {}); child.stderr.resume();
  child.stdout.on('data', chunk => {
    buffer += chunk; let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (line) { const message = JSON.parse(line); responses.set(message.id, message); events.emit('message'); }
    }
  });
  const exit = new Promise(resolve => child.once('close', () => { exited = true; events.emit('exit'); resolve(); }));
  t.after(async () => { if (!exited) child.kill('SIGTERM'); await exit; });
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  function rpc(method, params = {}, id = ++sequence) {
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { events.off('message', check); reject(Error('Isolated MCP response timed out')); }, 7000);
      function check() { if (responses.has(id)) { clearTimeout(timer); events.off('message', check); resolve(responses.get(id)); } }
      events.on('message', check);
    });
    send({ jsonrpc: '2.0', id, method, params }); return result;
  }
  return { send, rpc, exit, call: (name, args, id) => rpc('tools/call', { name, arguments: args }, id),
    initialize: () => rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'isolated-app-use-fixture', version: '1' } }) };
}

test('optional app_use dependency preserves mac-only policy/MCP when absent', { timeout: 15000 }, async t => {
  const absent = createNativeMacComputerToolPolicy({ deps: { macComputerInvoke: () => ({}) }, callModel: () => ({}) });
  assert.deepEqual(absent.schemas.map(tool => tool.function.name), ['mac_computer']); assert.equal(absent.maxSteps, 64);
  const ordinary = createToolPolicy({ allowedTools: ['app_use'], deps: {}, callModel: () => ({}) }); assert.deepEqual(ordinary.schemas, []);
  const b = await bridge(t); const c = client(t, b); await c.initialize();
  const list = await c.rpc('tools/list'); assert.deepEqual(list.result.tools.map(tool => tool.name), ['mac_computer']);
  assert.equal((await c.call('app_use', { operation: 'list_bindings' })).error.code, -32602); assert.equal(b.calls, 0);
});

test('real private MCP shares one server and one 64-call budget across Mac and App Use', { timeout: 15000 }, async t => {
  let mac = 0, app = 0;
  const b = await bridge(t, { invoke: async () => { mac++; return { status: 'ready' }; }, appUseInvoke: async () => { app++; return { journalEpoch: 2, binding }; } });
  assert.equal(b.mcpServers.length, 1); assert.equal(b.mcpServers[0].name, 'openbot_computer');
  const c = client(t, b); await c.initialize(); const list = await c.rpc('tools/list');
  assert.deepEqual(list.result.tools.map(tool => tool.name), ['mac_computer', 'app_use']);
  for (let i = 1; i <= 64; i++) {
    const result = i % 2 ? await c.call('mac_computer', { operation: 'status' }) : await c.call('app_use', { operation: 'status', ...binding, revision: i });
    assert.equal(result.result.isError, undefined, 'shared call ' + i + ': ' + JSON.stringify(result));
    if (i === 33) assert.equal(b.budget.steps, 33);
  }
  assert.equal(mac, 32); assert.equal(app, 32); assert.equal(b.calls, 64); assert.deepEqual(b.budget, { steps: 64, maxSteps: 64, stop: 'max-steps' });
  const refused = await c.call('app_use', { operation: 'list_bindings' });
  assert.equal(refused.result.structuredContent.code, 'MAC_COMPUTER_CALL_LIMIT'); assert.equal(mac + app, 64);
});

test('bridge rejects injected authority and malformed opaque references before App Use host invocation', { timeout: 15000 }, async t => {
  const calls = [];
  const b = await bridge(t, { appUseInvoke: async (args, context) => { calls.push({ args, context }); return { receipt: receipt() }; } });
  const c = client(t, b); await c.initialize();
  for (const field of ['botId', 'hostId', 'runId', 'pid', 'windowId', 'targetId', 'snapshotId', 'executablePath', 'authority']) {
    const refused = await c.call('app_use', { operation: 'status', ...binding, [field]: 'model-supplied' });
    assert.equal(refused.error.code, -32602);
  }
  // Schema length constraints allow these through transport; the tool's strict
  // regex validation must still reject them without trusting a schema keyword.
  for (const patch of [{ bindingId: 'x'.repeat(36) }, { ...reference, digest: 'z'.repeat(64) },
    { ...reference, requestId: 'app-use:3:fixed-caller-nonce' }]) {
    const refused = await c.call('app_use', { operation: 'status', ...binding, ...patch });
    assert.equal(refused.result.structuredContent.code, 'APP_USE_INVALID_ARGS');
  }
  assert.equal(calls.length, 0);
  const accepted = await c.call('app_use', { operation: 'status', ...binding, ...reference });
  assert.equal(accepted.result.structuredContent.data.receipt.digest, reference.digest);
  assert.equal(calls[0].context.botId, 'host-owned-bot'); assert.equal(calls[0].context.runId, 'host-owned-run');
  assert.ok(calls[0].context.signal instanceof AbortSignal); assert.equal(calls[0].args.botId, undefined);
});

test('shared policy keeps semantic receipt JSON intact while redacting prepare/type text from audit', async () => {
  const events = [], hostCalls = []; const body = 'PRIVATE BODY e\u0301\r\n🙂 Ａ'; const input = 'PRIVATE TYPED TEXT';
  const policy = createToolPolicy({ allowedTools: ['app_use'], context: { botId: 'host-owned-bot', runId: 'host-owned-run' },
    onEvent: event => events.push(event), approve: () => assert.fail('delegated host approval must not use generic approval'), callModel: () => ({}),
    deps: { appUseInvoke: async (args, context) => {
      hostCalls.push({ args, context }); return { binding, receipt: { ...receipt(), intent: { ...receipt().intent, body } },
        extraVisibleText: 'x'.repeat(24000), ...(args.action?.operation === 'type' ? { echoedInput: args.action.text } : {}) };
    } } });
  const prepared = await finish(policy, 'app_use', { operation: 'prepare_send_text', ...binding, journalEpoch: 2, nonce: 'fixed-caller-nonce', body }, 'prepare-owned');
  const feedback = JSON.parse(prepared.content); assert.equal(feedback.data.receipt.status, 'prepared');
  assert.equal(feedback.data.receipt.intent.requestId, reference.requestId); assert.equal(feedback.data.receipt.intent.journalEpoch, 2);
  assert.equal(feedback.data.receipt.digest, reference.digest); assert.equal(feedback.data.receipt.intent.bodyDigest, 'c'.repeat(64));
  const typed = await finish(policy, 'app_use', { operation: 'act', ...binding, actionObservationRef, action: { operation: 'type', text: input } }, 'type-owned');
  assert.doesNotThrow(() => JSON.parse(typed.content));
  // Protocol messages intentionally remain ephemeral model context; only public
  // events and final.calls are the persisted audit contract.
  const audit = { events, calls: policy.finish().calls }; assert.equal(containsText(audit, body), false); assert.equal(containsText(audit, input), false);
  assert.equal(hostCalls[0].args.body, body); assert.equal(hostCalls[1].args.action.text, input);
  assert.equal(hostCalls[0].context.botId, 'host-owned-bot');
});

test('nested App Use PNG reaches API policy once and exposes no closed-child input handles', async () => {
  const policy = createToolPolicy({ allowedTools: ['app_use'], deps: { appUseInvoke: async () => imageResult() }, callModel: () => ({}) });
  const result = await finish(policy, 'app_use', { operation: 'read_visible', ...binding }, 'passive-read');
  const feedback = JSON.parse(result.content); assert.equal(feedback.data.content.fullHistory, false);
  const images = policy.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).filter(block => block.type === 'image_url');
  assert.equal(images.length, 1); assert.equal(images[0].image_url.url, dataUrl);
  const texts = JSON.stringify(policy.messages.filter(message => message.role === 'tool'));
  assert.equal(texts.includes(png), false); assert.equal(texts.includes('dead-child-target'), false); assert.equal(texts.includes('dead-child-snapshot'), false);
});

test('private MCP attaches the original nested PNG exactly once and preserves semantic state', { timeout: 15000 }, async t => {
  const b = await bridge(t, { appUseInvoke: async () => ({ ...imageResult(), receipt: receipt('unknown') }) });
  const c = client(t, b); await c.initialize(); const result = await c.call('app_use', { operation: 'read_visible', ...binding });
  assert.equal(result.result.isError, undefined, JSON.stringify(result));
  assert.equal(result.result.content.filter(block => block.type === 'image').length, 1);
  assert.equal(result.result.content.find(block => block.type === 'image').data, png);
  const structured = result.result.structuredContent;
  assert.equal(structured.data.receipt.status, 'unknown'); assert.equal(structured.data.receipt.digest, reference.digest);
  const text = result.result.content.find(block => block.type === 'text').text;
  assert.equal(text.includes(png), false); assert.equal(text.includes('dead-child-target'), false); assert.equal(text.includes('dead-child-snapshot'), false);
});

test('App Use MCP cancellation drains underlying settlement and close awaits host cleanup', { timeout: 15000 }, async t => {
  const entered = deferred(), cancelled = deferred(), settle = deferred(), cleanup = deferred(), cleaning = deferred();
  let settled = 0, cleanCalls = 0, hostCalls = 0;
  t.after(() => { settle.resolve(); cleanup.resolve(); });
  const b = await bridge(t, { appUseInvoke: async (args, context) => {
    hostCalls++; entered.resolve(); context.signal.addEventListener('abort', cancelled.resolve, { once: true });
    await settle.promise; settled++;
    if (context.signal.aborted) throw Object.assign(new Error('canceled after input'), { code: 'ABORTED', actionApplied: true, resultStatus: 'unknown' });
    return { receipt: receipt() };
  }, close: async () => { cleanCalls++; cleaning.resolve(); await cleanup.promise; } });
  const c = client(t, b); await c.initialize();
  const call = c.call('app_use', { operation: 'commit_send', ...binding, ...reference }, 'cancel-app-use');
  await entered.promise; c.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'cancel-app-use' } });
  await cancelled.promise;
  let drained = false; const drain = b.drain().then(() => { drained = true; }); await tick(); assert.equal(drained, false);
  settle.resolve(); const reply = await call; await drain; assert.equal(reply.result.structuredContent.code, 'ABORTED'); assert.equal(settled, 1);
  let closed = false; const close = b.close().then(() => { closed = true; }); await cleaning.promise; await tick(); assert.equal(closed, false);
  cleanup.resolve(); await close; assert.equal(cleanCalls, 1); assert.equal(hostCalls, 1);
});

test('App Use input errors retain unknown state and persistence failure without implying successful delivery', async () => {
  const policy = createToolPolicy({ allowedTools: ['app_use'], deps: { appUseInvoke: async () => {
    throw Object.assign(new Error('identity drift after input'), { code: 'APP_USE_IDENTITY_CHANGED', actionApplied: true,
      resultStatus: 'unknown', persistenceCode: 'APP_USE_JOURNAL_POISONED' });
  } }, callModel: () => ({}) });
  const result = await finish(policy, 'app_use', { operation: 'commit_send', ...binding, ...reference }, 'unknown-test');
  const feedback = JSON.parse(result.content);
  assert.equal(feedback.ok, false); assert.equal(feedback.resultStatus, 'unknown');
  assert.equal(feedback.actionApplied, true); assert.equal(feedback.requiresObservation, true);
  assert.equal(feedback.code, 'APP_USE_IDENTITY_CHANGED'); assert.equal(feedback.persistenceCode, 'APP_USE_JOURNAL_POISONED');
  assert.match(feedback.error, /可能/); assert.doesNotMatch(feedback.error, /已送达|已发送成功/);
});
