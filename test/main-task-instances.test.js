'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { TaskBoard, newTask } = require('../src/tasks');
const delegation = require('../src/delegation');
const { taskInstanceDirectory } = require('../src/task-instance');
const { describeAgentDriver } = require('../src/agent-driver');
const { ToolHistory } = require('../src/tool-history');

const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
async function until(check) {
  for (let index = 0; index < 500; index++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('owned main task fixture timed out');
}
function mainFunction(name, next, bindings) {
  const start = mainSource.indexOf('function ' + name + '(');
  const end = mainSource.indexOf('\n' + next, start);
  if (start < 0 || end < start) throw new Error('Main task fixture cannot locate ' + name);
  return vm.runInNewContext('(' + mainSource.slice(start, end) + ')', bindings, { filename: 'owned-main-task-fixture.js' });
}
function fixture(t, overrides = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-main-task-instances-')));
  const bot = { id: 'resident_bot', name: 'Resident Bot', providerId: 'owned', model: 'owned-model-a', harness: 'pi' };
  const driver = describeAgentDriver('pi'), toolHistory = new ToolHistory(root), finals = [], hosts = [], requests = [], pending = new Set();
  const provider = { apiKey: 'OWNED_MODEL_KEY_A', baseUrl: 'http://owned.invalid/v1', model: bot.model, providerId: bot.providerId };
  let saved = [], board;
  const bindings = {
    fs, path, marketKnowledgeContext: { lookup: () => null },
    require(id) {
      assert.equal(id, './src/claude-peer');
      return require('../src/claude-peer');
    },
    compactModelMessages: require('../src/context-compact').compactModelMessages,
    supervisor: overrides.supervisor ? { get: () => ({ team: false }), ...overrides.supervisor } : null, delegation, toolLib: require('../src/tools'), currentState: { bots: [bot] },
    assertExecutionOpen() {}, executionTarget: value => ({ hostId: value.hostId }),
    currentApiDispatch: () => ({ api: { ...provider }, driver }),
    desktopContextOptions: () => ({}), taskInstanceDirectory, store: { dir: root }, toolHistory,
    get board() { return board; },
    executionHost: {
      requireCapability() {},
      async runAgentTask(options, engine) {
        hosts.push({ options, engine });
        if (overrides.beforeAdapter) await overrides.beforeAdapter(options);
        const response = await options.callModel({ messages: options.messages, tools: [], signal: options.signal });
        return { stop: 'done', calls: [], text: response.content, usage: response.usage };
      }
    },
    llm: { async chatOnce(request) {
      requests.push(request);
      return overrides.chatOnce ? overrides.chatOnce(request) : { content: 'owned main result' };
    } },
    trackExecution(promise) {
      pending.add(promise);
      promise.finally(() => pending.delete(promise)).catch(() => {});
      return promise;
    }
  };
  bindings.assertTaskBot = mainFunction('assertTaskBot', 'function resetDeletedAgentSessions(', bindings);
  const run = require('../src/main-domains/task-execution').createTaskExecutionDomain(bindings).runApiQueuedTask;
  board = new TaskBoard({ concurrencyKey: delegation.apiTextConcurrencyKey,
    persist: tasks => { saved = structuredClone(tasks); }, runner: run,
    notify(task, extra) { if (extra?.final) finals.push(task); }
  });
  t.after(async () => {
    board.close();
    await Promise.allSettled([...pending]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, bot, provider, board, toolHistory, finals, hosts, requests, saved: () => saved,
    task(id) {
      const task = newTask({ id, botId: bot.id, hostId: 'local_owned', ...delegation.planApiDispatch(bot, provider, driver),
        prompt: 'OWNED_TASK_' + id, instruction: id });
      task.runId = task.id;
      return task;
    } };
}

test('main rejects provider changes during adapter preparation before issuing a model request', async t => {
  const entered = deferred(), release = deferred();
  const f = fixture(t, { beforeAdapter: async options => {
    entered.resolve();
    await Promise.race([release.promise, new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('owned stopped adapter'), { code: 'ABORTED' })), { once: true });
    })]);
  } });
  const task = f.task('settings_during_prepare');
  f.board.enqueue(task);
  await entered.promise;
  f.bot.model = f.provider.model = 'owned-model-b';
  f.provider.apiKey = 'OWNED_MODEL_KEY_B';
  release.resolve();
  await until(() => task.status === 'failed' && !f.board.live.has(task.id));
  assert.equal(task.errorCode, 'API_TASK_CONFIG_CHANGED');
  assert.equal(f.requests.length, 0);
  const [record] = f.toolHistory.list({ botId: f.bot.id }).runs;
  assert.equal(record.status, 'failed'); assert.equal(record.stop, 'API_TASK_CONFIG_CHANGED');
  assert.equal(f.finals.length, 1);
  assert.equal(f.saved()[0].status, 'failed');
});

test('main directory rejection terminates the durable task without starting or stranding a history run', async t => {
  const f = fixture(t), task = f.task('linked_instance');
  fs.mkdirSync(path.join(f.root, 'task-instances'));
  fs.mkdirSync(path.join(f.root, 'other'));
  fs.symlinkSync(path.join(f.root, 'other'), path.join(f.root, 'task-instances', task.id));
  f.board.enqueue(task);
  await until(() => task.status === 'failed');
  assert.equal(task.errorCode, 'INVALID_TASK_INSTANCE');
  assert.equal(f.board.live.size, 0);
  assert.equal(f.hosts.length, 0); assert.equal(f.requests.length, 0);
  assert.deepEqual(f.toolHistory.list({ botId: f.bot.id }).runs, []);
  assert.equal(f.finals.length, 1);
  assert.equal(f.saved()[0].status, 'failed');
});

test('main gives same-Bot text tasks separate directories and history while canceling only the selected instance', async t => {
  const waits = new Map();
  const f = fixture(t, { chatOnce: request => {
    const id = request.messages.find(message => message.role === 'user').content.replace('OWNED_TASK_', '');
    const gate = deferred(); waits.set(id, { ...gate, signal: request.signal });
    const abort = () => gate.reject(Object.assign(new Error('owned canceled gateway'), { code: 'ABORTED' }));
    request.signal.addEventListener('abort', abort, { once: true });
    if (request.signal.aborted) abort();
    return gate.promise;
  } });
  const a = f.task('main_alpha'), b = f.task('main_beta');
  f.board.enqueue(a); f.board.enqueue(b);
  await until(() => waits.size === 2);
  assert.equal(f.board.live.size, 2);
  assert.notEqual(a.cwd, b.cwd);
  for (const task of [a, b]) {
    assert.equal(task.cwd, path.join(f.root, 'task-instances', task.id, 'workspace'));
    assert.equal(fs.lstatSync(task.cwd).isDirectory(), true);
    assert.equal(f.saved().find(item => item.id === task.id).cwd, task.cwd);
    assert.equal(f.hosts.find(item => item.options.context.taskId === task.id).options.instanceId, task.id);
  }
  assert(f.toolHistory.list({ botId: f.bot.id }).runs.every(run => run.status === 'running'));
  f.board.cancel(a.id);
  await until(() => !f.board.live.has(a.id));
  assert.equal(a.status, 'canceled'); assert.equal(a.output, '');
  assert.equal(waits.get(a.id).signal.aborted, true);
  assert.equal(waits.get(b.id).signal.aborted, false); assert.equal(b.status, 'running');
  waits.get(b.id).resolve({ content: 'beta kept its own result' });
  await until(() => b.status === 'done' && !f.board.live.has(b.id));
  await turn();
  assert.equal(b.output, 'beta kept its own result');
  const records = f.toolHistory.list({ botId: f.bot.id }).runs;
  assert.equal(records.find(run => run.id === a.id).status, 'canceled');
  assert.equal(records.find(run => run.id === b.id).status, 'done');
  assert.equal(records.some(run => run.status === 'running'), false);
  assert.equal(f.finals.filter(task => task.id === a.id).length, 1);
  assert.equal(f.finals.filter(task => task.id === b.id).length, 1);
});


test('main supervised API sends only task projection after adapter setup and rejects revoked deferred model call', async t => {
  let authorized=true;
  const entered=deferred(),release=deferred();
  const f=fixture(t,{supervisor:{assertTask(){if(!authorized)throw Object.assign(new Error('grant revoked'),{code:'SUPERVISION_SCOPE_DENIED'});}},beforeAdapter:async()=>{entered.resolve();await release.promise;}});
  Object.assign(f.bot,{persona:'PRIVATE PERSONA',messages:[{role:'user',text:'PRIVATE CHAT'}],memory:{profile:'PRIVATE PROFILE',journal:[{text:'PRIVATE JOURNAL'}]},files:[{content:'PRIVATE FILE'}],summary:{text:'PRIVATE SUMMARY'}});
  const first=f.task('supervised_private');first.supervisionMissionId='mission';f.board.enqueue(first);await entered.promise;release.resolve();
  await until(()=>first.status==='done');assert.equal(f.requests.length,1);assert(!JSON.stringify(f.requests[0].messages).includes('PRIVATE'));
  const entered2=deferred(),release2=deferred();
  const secondFixture=fixture(t,{supervisor:{assertTask(){if(!authorized)throw Object.assign(new Error('grant revoked'),{code:'SUPERVISION_SCOPE_DENIED'});}},beforeAdapter:async()=>{entered2.resolve();await release2.promise;}});
  const second=secondFixture.task('supervised_revoked');second.supervisionMissionId='mission';secondFixture.board.enqueue(second);await entered2.promise;authorized=false;release2.resolve();
  await until(()=>second.status==='failed');assert.equal(second.errorCode,'SUPERVISION_SCOPE_DENIED');assert.equal(secondFixture.requests.length,0);
});
