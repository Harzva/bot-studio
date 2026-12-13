'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { createToolPolicy, runToolLoop } = require('../src/tools');
const { runAgentTools } = require('../src/agent-driver');
const { normalizeMcpServers } = require('../src/agents');
const { AgentWorkspaceService } = require('../src/agent-workspace-service');
const { validatePhoneArgs, createNativeAndroidPhoneTools, createAndroidPhoneAuthority,
  assertAndroidPhoneAuthority, claimAndroidPhoneAuthority, androidPhoneSessionIdentity } = require('../src/android-device-tools');
const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jM1sAAAAASUVORK5CYII=';
const shot = () => ({ dataUrl: image, captureId: 'capture_fixture', observationId: 'observation_fixture', dimensions: { width: 1, height: 1 }, foregroundPackage: 'com.sankuai.meituan', elements: [{ id: 'element_fixture', text: 'Browse' }] });
const call = (name, args, id = 'call_fixture') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const observe = { action: 'observe', deviceId: 'device_fixture' };
const tap = { action: 'tap', deviceId: 'device_fixture', observationId: 'observation_fixture', elementId: 'element_fixture' };

test('phone schemas fail closed without host; actions validate narrow arguments', () => {
  const policy = createToolPolicy({ callModel: async () => ({}), allowedTools: ['phone_observe','phone_act'] });
  assert.deepEqual(policy.schemas, []);
  for (const args of [{ ...tap, botId: 'other' }, { ...tap, shell: 'input tap 0 0' }, { ...tap, x: 3, y: 3 },
    { ...tap, observationId: '' }, { action: 'type', deviceId: 'd', observationId: 'o', text: 'hello' }]) assert.throws(() => validatePhoneArgs('phone_act', args), { code: 'PHONE_INVALID_ARGS' });
  validatePhoneArgs('phone_act', { action: 'type', deviceId: 'd', observationId: 'o', elementId: 'e', text: 'hello' });
  validatePhoneArgs('phone_act', { action: 'swipe', deviceId: 'd', observationId: 'o', x: 1, y: 2, toX: 3, toY: 4 });
});
for (const driver of ['api','dsh']) test(`${driver} model receives actual image content and approved actions through shared policy`, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'phone-policy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let models = 0, approvals = 0, invokes = 0;
  const options = { botId: 'bot_fixture', context: { botId: 'bot_fixture', runId: 'run_fixture' },
    allowedTools: ['phone_observe','phone_act'], messages: [{ role: 'user', content: 'Browse the granted phone.' }],
    dshRuntimeRoot: path.join(root, 'dsh'), dshRuntimeModule: pathToFileURL(require.resolve('@openbot/bot-agent-runtime')).href,
    deps: { phoneInvoke: async () => { invokes++; return shot(); } },
    approve: async req => { assert.equal(req.name, 'phone_act'); approvals++; return true; },
    callModel: async ({ messages, tools }) => {
      assert.deepEqual(tools.map(t => t.function.name), ['phone_observe','phone_act']);
      models++;
      if (models === 1) return { tool_calls: [call('phone_observe', observe)] };
      const observations = messages.filter(m => m.role === 'user' && Array.isArray(m.content)).flatMap(m => m.content).filter(x => x.type === 'image_url');
      assert.equal(observations.at(-1).image_url.url, image);
      if (models === 2) return { tool_calls: [call('phone_act', tap, 'act_fixture')] };
      return { content: 'Observed the result.' };
    } };
  const result = driver === 'api' ? await runToolLoop(options) : await runAgentTools(options, 'dsh');
  assert.equal(result.stop, 'done'); assert.equal(models, 3); assert.equal(approvals, 1); assert.equal(invokes, 2);
});
test('mutations require explicit approval and one mutation per device per batch', async () => {
  let effects = 0;
  const options = { allowedTools: ['phone_act'], deps: { phoneInvoke: async () => { effects++; return shot(); } }, callModel: async () => ({}) };
  const denied = createToolPolicy(options);
  const [attempt] = denied.acceptReply({ tool_calls: [call('phone_act', tap)] });
  assert.equal((await denied.executeCall(attempt)).outcome.ok, false); assert.equal(effects, 0);
  const allowed = createToolPolicy({ ...options, approve: async () => true });
  const batch = allowed.acceptReply({ tool_calls: [call('phone_act', tap), call('phone_act', { ...tap, elementId: 'second' }, 'second')] });
  assert.equal((await allowed.executeCall(batch[0])).outcome.ok, true);
  assert.equal((await allowed.executeCall(batch[1])).outcome.code, 'PHONE_OBSERVATION_REQUIRED'); assert.equal(effects, 1);
});
function rpcClient(t, bridge) {
  const config = bridge.mcpServers[0], child = spawn(config.command, config.args, { env: { ...process.env, ...Object.fromEntries(config.env.map(x => [x.name, x.value])) }, stdio: ['pipe','pipe','pipe'] });
  let buffer = '', id = 0; const pending = new Map();
  child.stdout.on('data', chunk => { buffer += chunk; let split; while ((split = buffer.indexOf('\n')) !== -1) { const message = JSON.parse(buffer.slice(0, split)); buffer = buffer.slice(split + 1); const waiter = pending.get(message.id); if (waiter) { pending.delete(message.id); clearTimeout(waiter.timer); waiter.resolve(message); } } });
  child.stdin.on('error', () => {});
  const exited = new Promise(resolve => child.once('close', () => { for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.resolve({ error: 'closed' }); } pending.clear(); resolve(); }));
  t.after(async () => { child.kill(); await exited; for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.resolve({ error: 'closed' }); } });
  const rpc = (method, params) => new Promise((resolve, reject) => { const seq = ++id; const timer = setTimeout(() => { pending.delete(seq); reject(new Error('MCP timeout')); }, 5000); pending.set(seq, { resolve, timer }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: seq, method, params }) + '\n'); });
  rpc.close = () => child.kill(); return rpc;
}
test('native stdio MCP emits image blocks, retains host approval, rejects revoked authority and closes turn', async t => {
  let approved = false, effects = 0, closed = 0, live = true;
  const guard = () => { if (!live) throw Object.assign(new Error('revoked'), { code: 'PHONE_AUTHORITY_REVOKED' }); };
  const controller = new AbortController();
  const bridge = await createNativeAndroidPhoneTools({ botId: 'bot_fixture', runId: 'run_fixture', signal: controller.signal,
    nodePath: process.execPath, guard, approve: async () => approved,
    turn: { invoke: async () => { effects++; return shot(); }, close: async () => { closed++; } } });
  t.after(() => bridge.close());
  const rpc = rpcClient(t, bridge);
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'phone-test', version: '1' } });
  const tools = await rpc('tools/list', {}); assert.deepEqual(tools.result.tools.map(x => x.name), ['phone_observe','phone_act']);
  const frame = await rpc('tools/call', { name: 'phone_observe', arguments: observe });
  assert.equal(frame.result.content.find(x => x.type === 'image').mimeType, 'image/png');
  const denied = await rpc('tools/call', { name: 'phone_act', arguments: tap }); assert.equal(denied.result.isError, true); assert.equal(effects, 1);
  approved = true;
  const acted = await rpc('tools/call', { name: 'phone_act', arguments: { ...tap, elementId: 'another' } }); assert.equal(acted.result.isError, undefined); assert.equal(effects, 2);
  assert.equal(androidPhoneSessionIdentity(bridge.sessionIdentity, bridge.mcpServers).botId, 'bot_fixture');
  live = false;
  assert.throws(() => androidPhoneSessionIdentity(bridge.sessionIdentity, bridge.mcpServers), { code: 'PHONE_AUTHORITY_REVOKED' });
  const revoked = await rpc('tools/call', { name: 'phone_observe', arguments: observe }); assert.ok(revoked.error || revoked.result.isError); assert.equal(effects, 2);
  await bridge.close(); assert.equal(closed, 1);
});
test('workspace phone lease is exact, single claim, revision-bound and abortable', () => {
  const bot = { id: 'bot_fixture', permissionRevision: 2, agent: { id: 'codex' } };
  const servers = normalizeMcpServers([{ name: 'android_phone', command: process.execPath, args: [] }]);
  const controller = new AbortController(), guard = () => {};
  const lease = createAndroidPhoneAuthority({ bot, mcpServers: servers, signal: controller.signal, guard });
  const host = { _bound: () => ({ host: bot, bot: { binding: { agentId: 'codex' }, model: null } }) };
  const validate = request => AgentWorkspaceService.prototype.validateNative.call(host, bot.id, request);
  assert.throws(() => validate({ mcpServers: servers }), { code: 'PHONE_AUTHORITY_REQUIRED' });
  assert.equal(validate({ mcpServers: servers, workspaceAndroidPhoneAuthority: lease }), true);
  claimAndroidPhoneAuthority(bot, lease, { mcpServers: servers });
  assert.throws(() => claimAndroidPhoneAuthority(bot, lease, { mcpServers: servers }), { code: 'PHONE_AUTHORITY_USED' });
  assert.throws(() => assertAndroidPhoneAuthority({ ...bot, permissionRevision: 3 }, lease, { mcpServers: servers }), { code: 'PHONE_AUTHORITY_REQUIRED' });
  controller.abort(); assert.throws(() => validate({ mcpServers: servers, workspaceAndroidPhoneAuthority: lease }), { code: 'PHONE_AUTHORITY_REQUIRED' });
  assert.throws(() => normalizeMcpServers([...servers, { name: 'openbot_browser', command: process.execPath, args: [] }]), { code: 'BAD_AGENT_MCP_CONFIG' });
});
test('native Stop aborts pending operation and close waits for actual completion before releasing turn', async t => {
  let enteredResolve, releaseResolve, closed = false, operationSignal;
  const entered = new Promise(resolve => { enteredResolve = resolve; });
  const release = new Promise(resolve => { releaseResolve = resolve; });
  const bridge = await createNativeAndroidPhoneTools({ botId: 'bot_fixture', runId: 'run_stop', nodePath: process.execPath,
    guard: () => {}, turn: {
      invoke: async (_args, context) => { operationSignal = context.signal; enteredResolve(); await release; return shot(); },
      close: async () => { await release; closed = true; }
    } });
  t.after(async () => { releaseResolve(); await bridge.close(); });
  const rpc = rpcClient(t, bridge);
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'phone-stop-test', version: '1' } });
  const pending = rpc('tools/call', { name: 'phone_observe', arguments: observe });
  await entered;
  let settled = false; const close = bridge.close().then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(operationSignal.aborted, true); assert.equal(settled, false); assert.equal(closed, false);
  releaseResolve(); await close; rpc.close(); await pending;
  assert.equal(closed, true); assert.equal(settled, true);
});
test('large phone trees retain valid bounded JSON and current observation identity alongside the image', async () => {
  const data = { ...shot(), elements: Array.from({ length: 250 }, (_, i) => ({ id: 'e' + i, text: 'x'.repeat(300), resourceId: 'r'.repeat(300), bounds: [0,0,1,1] })) };
  const policy = createToolPolicy({ allowedTools: ['phone_observe'], callModel: async () => ({}), deps: { phoneInvoke: async () => data } });
  const [request] = policy.acceptReply({ tool_calls: [call('phone_observe', observe)] });
  const result = await policy.executeCall(request); policy.finishBatch();
  const feedback = JSON.parse(result.content);
  assert.equal(feedback.data.observationId, data.observationId); assert.equal(feedback.data.elementsTruncated, true);
  assert.ok(result.content.length <= 4000);
  const message = policy.messages.at(-1); assert.equal(message.content[1].image_url.url, image);
  assert.ok(message.content[0].text.length < 4500);
});
test('desktop phone cleanup keeps a failed owner tracked and waits before releasing successful ownership', async () => {
  const source = await fs.readFile(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf('async function closeAndroidPhoneTurn('), end = source.indexOf('\nfunction appObservationService(', start);
  const turns = new Map(), controller = {};
  const close = require('node:vm').runInNewContext('(' + source.slice(start, end).trim() + ')', { androidPhoneTurns: turns });
  turns.set('failed', { close: async () => { throw new Error('owned cleanup failure'); } });
  await assert.rejects(close('failed', controller), { code: 'AGENT_CLEANUP_FAILED' });
  assert.equal(turns.has('failed'), true); assert.equal(controller.cleanupError.code, 'AGENT_CLEANUP_FAILED');
  let release; const gate = new Promise(resolve => { release = resolve; });
  turns.set('draining', { close: async () => gate });
  const pending = close('draining', {}); await new Promise(resolve => setImmediate(resolve));
  assert.equal(turns.has('draining'), true); release(); await pending; assert.equal(turns.has('draining'), false);
});
