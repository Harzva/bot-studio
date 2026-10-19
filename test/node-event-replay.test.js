'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { NodeExecution } = require('../node/execution');
const { createRuntimeInfo } = require('../src/runtime-info');

function fixture(home) {
  let hostId;
  const screens = { bindHost(id) { hostId = id; }, describe: () => ({ id: 'fixture-screen', available: true }),
    list: () => [], closeAll() {}, status: botId => ({ botId, hostId, screenDriverId: 'fixture-screen',
      screenId: 'fixture_alpha', generation: 1, inputRevision: 0, owner: 'agent', running: false }) };
  const descriptor = createRuntimeInfo({ kind: 'node' });
  const runtime = { home, state: { bots: [{ id: 'alpha', name: 'Alpha' }], primaryBotId: 'alpha' }, store: {}, log() {},
    runtimeDescriptor: () => structuredClone(descriptor) };
  return new NodeExecution({ runtime, screens, runAgentTask: async () => {
    fs.writeFileSync(path.join(home, 'unexpected-model-call'), 'called');
    throw new Error('The fixture must never execute a model');
  } });
}

const processFixture = `
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('./test/node-event-replay.test.js');
const { newTask } = require('./src/tasks');
(async () => {
  const home = process.env.OPENBOT_TEST_EVENT_HOME;
  const node = fixture(home);
  if (process.env.OPENBOT_TEST_EVENT_PHASE === 'write') {
    const cursor = node.sequence;
    const task = newTask({ id: 'task_owned', botId: 'alpha', instruction: 'PRIVATE_PROMPT', hostId: node.host.describe().id });
    task.status = 'running'; node.board.tasks.push(task); node.board.save();
    node.emit('tool:event', { type: 'finished', botId: 'alpha', taskId: task.id, status: 'done',
      apiKey: 'PRIVATE_API_KEY', token: 'PRIVATE_TOKEN', text: 'PRIVATE_TEXT', path: '/PRIVATE_PATH',
      args: { text: 'PRIVATE_INPUT' }, dataUrl: 'data:image/png;base64,PRIVATE_IMAGE' });
    node.emit('task:update', { task: { ...task, output: 'PRIVATE_OUTPUT' } });
    node.openSession({ clientId: 'fixture_before_restart' });
    void node.approve({ id: 'call_owned', name: 'screen_click', args: { botId: 'alpha', text: 'PRIVATE_APPROVAL' } },
      { id: 'run_owned', taskId: task.id, botId: 'alpha', hostId: node.host.describe().id, screenDriverId: 'fixture-screen' },
      new AbortController().signal, () => {});
    await new Promise(resolve => setImmediate(resolve));
    process.stdout.write(JSON.stringify({ cursor, high: node.sequence, approvalId: node.pendingApprovals()[0].id }));
    process.exit(0); // Deliberately leave the task and control session unclosed.
  } else {
    const page = node.poll(process.env.OPENBOT_TEST_EVENT_CURSOR);
    const session = node.openSession({ clientId: 'fixture_after_restart' });
    let approvalError;
    try { node.decide({ sessionId: session.sessionId, id: process.env.OPENBOT_TEST_EVENT_APPROVAL, decision: 'approve' }); }
    catch (error) { approvalError = error.code; }
    await node.close();
    process.stdout.write(JSON.stringify({ page, approvalError }));
  }
})().catch(error => { console.error(error.stack); process.exit(1); });
`;

function child(home, phase, extra = {}) {
  const result = spawnSync(process.execPath, ['-e', processFixture], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8',
    timeout: 15000, env: { ...process.env, OPENBOT_EVENT_PROCESS_FIXTURE: '1', OPENBOT_TEST_EVENT_HOME: home,
      OPENBOT_TEST_EVENT_PHASE: phase, ...extra } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// Exporting the fixture lets the two real subprocesses use identical production
// construction without registering the parent test suite in those subprocesses.
module.exports = { fixture };
if (!process.env.OPENBOT_EVENT_PROCESS_FIXTURE) {
  test('two Node processes recover event metadata and reconcile interrupted work without restoring approvals', t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-event-process-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const written = child(home, 'write');
    const recovered = child(home, 'read', { OPENBOT_TEST_EVENT_CURSOR: String(written.cursor),
      OPENBOT_TEST_EVENT_APPROVAL: written.approvalId });
    assert.ok(recovered.page.cursor > written.high);
    assert.equal(recovered.page.reset, true);
    assert.equal(recovered.page.snapshot.cursor, recovered.page.cursor);
    assert.equal(recovered.page.snapshot.tasks.find(task => task.id === 'task_owned').status, 'interrupted');
    assert.deepEqual(recovered.page.approvals, []);
    assert.equal(recovered.approvalError, 'APPROVAL_NOT_FOUND');
    assert.ok(recovered.page.events.some(event => event.channel === 'tool:event' && event.payload.type === 'finished'));
    assert.ok(recovered.page.events.every(event => event.channel !== 'tool:approval'));
    assert.equal(fs.existsSync(path.join(home, 'unexpected-model-call')), false);
    for (const name of ['execution-events.json', 'execution-events.json.bak']) {
      const contents = fs.readFileSync(path.join(home, name), 'utf8');
      assert.ok(!contents.includes('PRIVATE_'), name + ' contains private content');
      assert.ok(!contents.includes('sessionId'), name + ' contains a control session');
    }
  });

  test('failed notification storage still returns a current snapshot and permits session closure', async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-event-write-failure-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const node = fixture(home);
    node.openSession({ clientId: 'fixture_controller' });
    const file = path.join(home, 'execution-events.json');
    fs.renameSync(file, file + '.held'); fs.mkdirSync(file);
    assert.doesNotThrow(() => node.emit('tool:event', { type: 'finished', botId: 'alpha', status: 'done' }));
    const page = node.poll(node.sequence);
    assert.equal(page.reset, true);
    assert.ok(page.warning);
    assert.equal(page.snapshot.cursor, page.cursor);
    await node.close();
    assert.equal(node.pendingApprovals().length, 0);
    assert.equal(fs.existsSync(path.join(home, 'unexpected-model-call')), false);
  });
}
