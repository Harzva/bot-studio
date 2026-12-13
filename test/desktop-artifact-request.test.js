'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');
const { desktopArtifactRequest, MAX_BYTES } = require('../src/desktop-artifact-request');
const { RemoteExecution } = require('../src/remote-execution');
const tasks = require('../src/tasks');
const delegation = require('../src/delegation');
const { describeAgentDriver } = require('../src/agent-driver');
const capabilities = ['capture', 'input', 'workspace-file-verification'];
const content = 'OpenBot 保存验证\n';
const input = { name: 'result.txt', content };
const digest = crypto.createHash('sha256').update(content).digest('hex');
const canonical = { name: input.name, sha256: digest };
const options = { mode: 'desktop', capabilities };

test('user content becomes an exact UTF-8 hash; absent, empty and bounded content are distinct', () => {
  assert.equal(desktopArtifactRequest(undefined, {}), undefined);
  assert.deepEqual(desktopArtifactRequest(input, options), canonical);
  assert.notEqual(desktopArtifactRequest({ ...input, content: content.trim() }, options).sha256, digest);
  assert.equal(desktopArtifactRequest({ ...input, content: '' }, options).sha256, crypto.createHash('sha256').update('').digest('hex'));
  assert.doesNotThrow(() => desktopArtifactRequest({ ...input, content: 'x'.repeat(MAX_BYTES) }, options));
  assert.throws(() => desktopArtifactRequest({ ...input, content: '中'.repeat(MAX_BYTES / 3 + 1) }, options), { code: 'BAD_DESKTOP_ARTIFACT' });
});

test('untrusted declaration cannot choose a root, path, Bot or hash; old nodes and delegation fail before dispatch', () => {
  for (const value of [null, canonical, { ...input, root: '/tmp' }, { ...input, botId: 'other' },
    ...['', '..', '.secret', '/tmp/result', 'a/b', 'a\\b', 'a\0b', 'x'.repeat(161)].map(name => ({ ...input, name }))]) {
    assert.throws(() => desktopArtifactRequest(value, options));
  }
  for (const mode of ['browser', 'text', undefined]) assert.throws(() => desktopArtifactRequest(input, { ...options, mode }));
  assert.throws(() => desktopArtifactRequest(input, { ...options, delegated: true }));
  assert.throws(() => desktopArtifactRequest(input, { mode: 'desktop', capabilities: [] }), { code: 'NODE_DESKTOP_UPGRADE_REQUIRED' });
});

function fixture(t, caps = capabilities) {
  const bot = { id: 'owned_bot', name: 'NAS Bot', model: 'remote-model', toolsEnabled: true, desktopEnabled: true, executionLocation: 'node' };
  const host = { id: 'local_11111111-1111-4111-8111-111111111111' };
  const plan = delegation.planApiDispatch(bot, { apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/v1', model: bot.model },
    describeAgentDriver('legacy'), { mode: 'desktop', screenDriverId: 'linux-desktop' });
  let submitted = [], record = { id: 'remote_owned', hostId: host.id, botId: bot.id, screenDriverId: 'linux-desktop',
    status: 'done', output: 'saved', completionStatus: 'confirmed', desktopArtifactResult: { ...canonical, bytes: Buffer.byteLength(content) } };
  const client = { url: 'http://127.0.0.1:4718', token: 'fixture',
    executionDescribe: async () => ({ ok: true, available: true, host, bots: [{ id: bot.id, plans: [plan], available: true }],
      screenDrivers: [{ id: 'linux-desktop', kind: 'desktop', capabilities: caps }] }),
    executionOpen: async () => ({ ok: true, sessionId: 'session_owned', leaseMs: 30000 }),
    executionClose: async () => ({ ok: true }), executionHeartbeat: async () => ({ ok: true }),
    executionEvents: async () => ({ ok: true, events: [], cursor: 0 }),
    executionSubmit: async value => { submitted.push(value); return { ok: true, task: { ...record } }; },
    executionTask: async () => ({ ok: true, task: record }) };
  const bridge = new RemoteExecution({ getClient: () => client, pollMs: 10000 });
  t.after(() => bridge.disconnect());
  return { bot, host, bridge, submitted, record };
}

test('main dispatch forwards a user hash without content and rejects invalid or delegated input before enqueue', async t => {
  const f = fixture(t); await f.bridge.connect();
  f.bridge.statusForBot = () => f.bridge.status();
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const start = source.indexOf('function dispatchRemote('), end = source.indexOf('\nfunction workbenchBrowserScreens', start);
  const queued = [];
  const dispatch = vm.runInNewContext(source.slice(start, end) + '\ndispatchRemote', {
    assertExecutionOpen() {}, remoteExecution: f.bridge, desktopArtifactRequest, tasksLib: tasks,
    contractForDispatch: require('../src/action-contract').contractForDispatch, board: { enqueue: task => queued.push(task) }
  });
  const request = { instruction: 'Save the requested text', mode: 'desktop', desktopArtifact: input };
  const result = dispatch(f.bot, request);
  assert.deepEqual(result.desktopArtifact, canonical);
  assert.deepEqual(queued[0].desktopArtifact, canonical);
  assert(!JSON.stringify(queued[0].desktopArtifact).includes(content));
  assert.throws(() => dispatch(f.bot, request, {}, { id: 'brain' }), { code: 'BAD_DESKTOP_ARTIFACT' });
  assert.throws(() => dispatch(f.bot, { ...request, desktopArtifact: { ...input, name: '/tmp/escape' } }));
  assert.equal(queued.length, 1);
});

for (const variant of ['match', 'missing', 'wrong-hash', 'wrong-name', 'unconfirmed', 'oversized', 'fractional']) {
  test('remote completion only accepts matching verified metadata: ' + variant, async t => {
    const f = fixture(t); await f.bridge.connect();
    const descriptor = f.bridge.plan(f.bot.id, { mode: 'desktop' });
    const task = tasks.newTask({ botId: f.bot.id, executorKind: 'remote', transport: 'node', model: f.bot.model, instruction: 'save',
      remoteExecution: descriptor, hostId: descriptor.hostId, screenDriverId: descriptor.screenDriverId,
      dispatchSource: 'user', desktopArtifact: canonical });
    if (variant === 'missing') delete f.record.desktopArtifactResult;
    if (variant === 'wrong-hash') f.record.desktopArtifactResult.sha256 = '0'.repeat(64);
    if (variant === 'wrong-name') f.record.desktopArtifactResult.name = 'other.txt';
    if (variant === 'unconfirmed') f.record.completionStatus = 'unknown';
    if (variant === 'oversized') f.record.desktopArtifactResult.bytes = MAX_BYTES + 1;
    if (variant === 'fractional') f.record.desktopArtifactResult.bytes = 0.5;
    if (variant === 'match') {
      assert.equal((await f.bridge.run(task, { save() {} })).completion.status, 'confirmed');
      assert.deepEqual(task.desktopArtifactResult, f.record.desktopArtifactResult);
    } else {
      await assert.rejects(f.bridge.run(task, { save() {} }), { code: 'DESKTOP_TASK_INCOMPLETE' });
      assert.equal(task.desktopArtifactResult, undefined);
    }
    assert.equal(f.submitted.length, 1);
    assert.deepEqual(f.submitted[0].desktopArtifact, canonical);
    assert(!Object.hasOwn(f.submitted[0].desktopArtifact, 'content'));
    await assert.rejects(f.bridge.run(task, { save() {} }), { code: 'REMOTE_ALREADY_SUBMITTED' });
    assert.equal(f.submitted.length, 1);
  });
}

for (const variant of ['old-node', 'bot-origin']) test('unsupported artifact request does not submit: ' + variant, async t => {
  const f = fixture(t, variant === 'old-node' ? ['capture', 'input'] : capabilities); await f.bridge.connect();
  const descriptor = f.bridge.plan(f.bot.id, { mode: 'desktop' });
  const task = { id: 'owned', botId: f.bot.id, remoteExecution: descriptor, desktopArtifact: canonical,
    dispatchSource: variant === 'bot-origin' ? 'bot' : 'user' };
  await assert.rejects(f.bridge.run(task, { save() { assert.fail('no persistence before rejection'); } }), { code: 'NODE_DESKTOP_UPGRADE_REQUIRED' });
  assert.equal(f.submitted.length, 0);
});

test('account connection errors explain recovery without exposing arbitrary remote error text', () => {
  const source = fs.readFileSync(require.resolve('../renderer/openbot-human-team.js'), 'utf8');
  const start = source.indexOf('  function safeError('), end = source.indexOf('  function call(', start);
  const safe = vm.runInNewContext(source.slice(start, end) + '\nsafeError', { personalMode: true, tr: zh => zh });
  assert.match(safe({ code: 'CLOUD_SCREEN_OPEN' }), /关闭桌面/);
  assert.match(safe({ code: 'CLOUD_BOT_BUSY' }), /核查/);
  assert.match(safe({ code: 'REMOTE_DISCONNECTED' }), /重新连接/);
  assert(!safe({ code: 'UNKNOWN', message: 'secret-token-123' }).includes('secret-token'));
});
