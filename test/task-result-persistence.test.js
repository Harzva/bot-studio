'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { Store, safeName } = require('../src/store');
const { writeJson, readJson } = require('../src/persistence');
const tasksLib = require('../src/tasks');
const { mergeTaskResults } = require('../src/state');
const personalMemory = require('../src/personal-memory');

const copy = value => JSON.parse(JSON.stringify(value));
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const start = source.indexOf('\nfunction taskResultFile(');
const end = source.indexOf('\n/* ---------- 云上节点', start);

function task(extra) {
  return { ...tasksLib.newTask({ id: 'task_result_fixture', botId: 'bot_fixture', agentId: 'codex', agentName: 'Codex', title: '可靠回写',
    createdAt: 1700000000000 }), personalMemoryRevision: 0, status: 'done', endedAt: 1700000001000, ms: 1000, output: '完整产出'.repeat(1750), ...extra };
}
function seed() {
  return { bots: [{ id: 'bot_fixture', name: '测试', supervisionEnabled:false, messages: [], files: [], memory: { profile: '既有画像', journal: [] } }], activeId: 'bot_fixture' };
}
function harness(dir, state, list) {
  assert(start >= 0 && end > start, 'actual main-process delivery helpers must be available');
  const store = new Store(dir);
  const tasksFile = path.join(dir, 'tasks.json');
  let runs = 0;
  const board = new tasksLib.TaskBoard({ persist: tasks => writeJson(tasksFile, { tasks }), runner: () => { runs++; return { text: 'must not replay' }; } });
  board.load(list || readJson(tasksFile, { tasks: [] }).value.tasks);
  const helpers = vm.runInNewContext('function botById(id) { return currentState.bots.find(row => row.id === id); }\n' + source.slice(start, end) + '\n({ingestTaskResult,deliverTaskResult,getState:()=>currentState});', {
    JSON, require(name) { if (['./src/task-conversation-delivery', './src/bot-service-contract'].includes(name)) return require(name.replace('./src/', '../src/')); assert.equal(name, './src/personal-memory'); return personalMemory; },
    supervisor: null, store, board, currentState: state || store.load(), tasksLib, safeName, crypto, console: { warn() {} },
    // No reply speech host is active in the durable result-delivery fixture.
    syncReplySpeechContext() {},
    guardBotGeneratedOutput: (id, text) => new (require('../src/desktop-tools').DesktopTools)({ store }).guardMemoryOutput(id, text)
  });
  return { ...helpers, store, board, task: board.tasks[0], getRuns: () => runs };
}
function artifacts(h, t = h.task) {
  const bot = h.getState().bots.find(bot => bot.id === t.botId);
  return { bot, messages: (bot.messages || []).filter(message => message.taskId === t.id),
    files: (bot.files || []).filter(file => file.id === 'f_' + t.id),
    journal: ((bot.memory || {}).journal || []).filter(entry => entry.taskId === t.id) };
}
function assertComplete(h, t = h.task) {
  const got = artifacts(h, t);
  assert.equal(got.bot.supervisionEnabled,false,'Result delivery must not grant supervision');
  assert.equal(got.messages.length, 1); assert.equal(got.files.length, 1); assert.equal(got.journal.length, 1);
  assert.equal(got.messages[0].taskResultSaved, true);
  assert(got.messages[0].text.includes('完整内容见空间里的产出文件'));
  assert.equal(h.store.readFile(t.botId, got.files[0].name), got.files[0].content);
  assert(got.files[0].content.includes(t.output));
  return got;
}

function withFileFault(kind, filesDir, fn) {
  const method = kind === 'partial' ? 'writeFileSync' : 'renameSync';
  const original = fs[method];
  let injected = false;
  fs[method] = function (...args) {
    const matches = kind === 'partial' ? typeof args[0] === 'number' : path.dirname(args[0]) === filesDir;
    if (!injected && matches) {
      injected = true;
      if (kind === 'partial') fs.writeSync(args[0], Buffer.from(String(args[1])).subarray(0, 7));
      const error = new Error(kind === 'partial' ? 'injected ENOSPC after partial write' : 'injected atomic rename failure');
      error.code = kind === 'partial' ? 'ENOSPC' : 'EIO';
      throw error;
    }
    return original.apply(this, args);
  };
  try { const value = fn(); assert.equal(injected, true, 'must exercise the real fs failure boundary'); return value; }
  finally { fs[method] = original; }
}

async function run() {
  const results = [], dirs = [];
  async function check(name, fn) {
    try { await fn(); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
  }
  function fresh(extra) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-result-persistence-')); dirs.push(dir);
    const store = new Store(dir), state = seed(), t = task(extra);
    assert.equal(store.save(state).ok, true);
    const h = harness(dir, state, [t]); h.board.save(); return { dir, ...h };
  }
  try {
    await check('writeFile 一次失败不发布成功、不污染状态，后续重试只补齐一次', () => {
      const h = fresh(), before = copy(h.getState()), originalState = h.getState(), write = h.store.writeFile.bind(h.store);
      let fail = true;
      h.store.writeFile = (...args) => { if (fail) { fail = false; return { ok: false, message: 'injected file failure' }; } return write(...args); };
      const failed = h.deliverTaskResult(h.task);
      assert.equal(failed.message, null); assert.equal(failed.file, null); assert.equal(failed.memory, null);
      assert.equal(failed.task.status, 'done'); assert.equal(failed.task.resultPending, true);
      assert.match(failed.task.resultError, /injected file failure/);
      assert.strictEqual(h.getState(), originalState); assert.deepEqual(h.getState(), before);
      assert.deepEqual(h.store.load().bots, before.bots);
      const persisted = readJson(path.join(h.dir, 'tasks.json'), {}).value.tasks[0];
      assert.equal(persisted.resultPending, true); assert.match(persisted.resultError, /injected file failure/);
      const success = h.deliverTaskResult(h.task);
      assert.equal(success.task.status, 'done'); assert.equal(success.task.resultPending, false); assert.equal(success.task.resultError, '');
      assertComplete(h); assert.equal(h.ingestTaskResult(h.task), null); assertComplete(h);
    });
    await check('Store.save 一次失败抛错且 copy-on-write；冷启动复用遗留文件且执行器不重放', async () => {
      const h = fresh(), before = copy(h.getState()), originalState = h.getState(), save = h.store.save.bind(h.store);
      let fail = true;
      h.store.save = state => { if (fail) { fail = false; return { ok: false, message: 'injected state failure' }; } return save(state); };
      assert.throws(() => h.ingestTaskResult(h.task), /injected state failure/);
      assert.strictEqual(h.getState(), originalState); assert.deepEqual(h.getState(), before); assert.deepEqual(h.store.load().bots, before.bots);
      const firstFiles = fs.readdirSync(h.store.spaceDir(h.task.botId)); assert.equal(firstFiles.length, 1);
      const cold = harness(h.dir); cold.board.pump(); await new Promise(resolve => setImmediate(resolve));
      assert.equal(cold.getRuns(), 0); assert.equal(cold.task.status, 'done');
      assert(cold.deliverTaskResult(cold.task).message); assertComplete(cold);
      assert.deepEqual(fs.readdirSync(cold.store.spaceDir(cold.task.botId)), firstFiles);
      const again = harness(h.dir); assert.equal(again.ingestTaskResult(again.task), null); assertComplete(again);
    });
    await check('结果保存失败经过 notify 持久化 pending/error，重启成功后清除且不重放', () => {
      const h = fresh(), save = h.store.save.bind(h.store);
      h.store.save = () => ({ ok: false, message: 'state unavailable' });
      const result = h.deliverTaskResult(h.task); assert.equal(result.message, null); assert.equal(result.task.resultPending, true);
      assert.equal(h.task.status, 'done'); h.store.save = save;
      const cold = harness(h.dir); assert.equal(cold.task.resultPending, true); assert.match(cold.task.resultError, /state unavailable/);
      const completed = cold.deliverTaskResult(cold.task); assert.equal(completed.task.resultPending, false); assert.equal(completed.task.resultError, '');
      assertComplete(cold); assert.equal(cold.getRuns(), 0);
    });
    await check('旧消息缺 file/journal 可补齐，已有 journal 不重复，缺失的旧文件可修复', () => {
      const h = fresh();
      h.getState().bots[0].messages.push({ id: 'msg_' + h.task.id, kind: 'task', taskId: h.task.id, text: 'legacy partial', ts: 7 });
      h.getState().bots[0].memory.journal.push({ ts: 8, taskId: h.task.id, text: '已有结论' });
      assert.equal(h.store.save(h.getState()).ok, true);
      assert(h.ingestTaskResult(h.task)); const got = assertComplete(h); assert.equal(got.messages[0].ts, 7); assert.equal(got.journal[0].text, '已有结论');
      // A legacy partial snapshot never had a native journal revision. Clearing
      // a newly committed canonical journal instead represents a real user
      // deletion and must not be treated as a missing legacy artifact.
      const repair = fresh(), repairBot = repair.getState().bots[0];
      repairBot.messages = [copy(got.messages[0])]; delete repairBot.messages[0].taskResultSaved;
      repairBot.files = [copy(got.files[0])];
      assert.equal(repair.store.writeFile(repair.task.botId, got.files[0].name, got.files[0].content).ok, true);
      fs.unlinkSync(path.join(repair.store.spaceDir(repair.task.botId), got.files[0].name));
      assert.equal(repair.store.save(repair.getState()).ok, true);
      const cold = harness(repair.dir); assert(cold.ingestTaskResult(cold.task));
      const repaired = assertComplete(cold); assert.equal(repaired.files[0].name, got.files[0].name);
    });
    await check('正常裁剪的 journal 重启不重灌，旧 renderer 快照回存保留投递标记', () => {
      const h = fresh(); h.deliverTaskResult(h.task); const got = assertComplete(h);
      got.bot.memory.journal = Array.from({ length: 30 }, (_, i) => ({ ts: 1800000000000 + i, text: '后续记忆 ' + i }));
      const stale = copy(h.getState()); delete stale.bots[0].messages[0].taskResultSaved;
      const merged = mergeTaskResults(stale, h.getState()); assert.equal(merged.bots[0].messages[0].taskResultSaved, true);
      assert.equal(h.store.save(merged).ok, true);
      const cold = harness(h.dir), before = copy(cold.getState());
      assert.equal(cold.ingestTaskResult(cold.task), null); assert.deepEqual(cold.getState(), before);
      assert.equal(artifacts(cold).journal.length, 0); assert.equal(artifacts(cold).bot.memory.journal.length, 30);
    });
    await check('稳定产出名避开用户同名文件；state-save 重试复用同一路径', () => {
      const h = fresh(), hash = crypto.createHash('sha256').update(h.task.id).digest('hex').slice(0, 12);
      const userName = safeName('派单-' + h.task.title + '-' + hash) + '.md';
      h.getState().bots[0].files.push({ id: 'f_user', name: userName, content: '用户原文' });
      assert.equal(h.store.writeFile(h.task.botId, userName, '用户原文').ok, true); assert.equal(h.store.save(h.getState()).ok, true);
      const save = h.store.save.bind(h.store); let fail = true;
      h.store.save = state => { if (fail) { fail = false; return { ok: false, message: 'once' }; } return save(state); };
      assert.throws(() => h.ingestTaskResult(h.task), /once/);
      const onDisk = fs.readdirSync(h.store.spaceDir(h.task.botId)); assert.equal(onDisk.length, 2);
      h.ingestTaskResult(h.task); const got = assertComplete(h); assert.notEqual(got.files[0].name, userName);
      assert.equal(h.store.readFile(h.task.botId, userName), '用户原文'); assert.deepEqual(fs.readdirSync(h.store.spaceDir(h.task.botId)), onDisk);
    });
    await check('删除 Bot 后迟到结果与冷启动均不复活；interrupted 明确回写为已中断', () => {
      const h = fresh(); assert.equal(h.store.save({ bots: [] }).ok, true);
      const cold = harness(h.dir); assert.throws(() => cold.ingestTaskResult(cold.task), e => e.code === 'TASK_ORIGINAL_BOT_REMOVED'); assert.deepEqual(cold.store.load().bots, []);
      assert.equal(fs.existsSync(cold.store.spacesDir), false);
      const stopped = fresh({ status: 'interrupted', output: '', error: '应用退出，任务没跑完' });
      const result = stopped.ingestTaskResult(stopped.task); assert.match(result.message.text, /^派单已中断/); assert.doesNotMatch(result.message.text, /^派单失败/);
      assert.equal(result.file, null); assert.equal(artifacts(stopped).journal.length, 0);
    });
    await check('历史任务缺 memory revision 仍交付文件消息，但不自动追加长期记忆', () => {
      const h = fresh(); delete h.task.personalMemoryRevision; h.board.save();
      const before = copy(h.getState().bots[0].memory), result = h.deliverTaskResult(h.task), got = artifacts(h);
      assert(result.message); assert(result.file); assert.equal(result.task.resultPending, false);
      assert.equal(got.messages.length, 1); assert.equal(got.messages[0].taskResultSaved, true);
      assert.equal(got.files.length, 1); assert.equal(got.journal.length, 0);
      assert.equal(h.store.readFile(h.task.botId, got.files[0].name), got.files[0].content);
      assert.deepEqual(copy(got.bot.memory), before);
      const cold = harness(h.dir); assert.equal(cold.ingestTaskResult(cold.task), null);
      assert.equal(artifacts(cold).journal.length, 0); assert.equal(artifacts(cold).messages.length, 1);
    });
    await check('派单后记忆 revision 已变化，迟到结果仍交付但不能自动污染 journal', () => {
      const h = fresh(), bot = h.getState().bots[0];
      bot.memory = personalMemory.applyPersonalMemory(bot.memory, bot.id, { operation: 'remember', expectedRevision: 0, text: '用户已更正的当前记忆', section: 'profile' });
      assert.equal(h.store.save(h.getState()).ok, true);
      assert.equal(personalMemory.personalMemoryRevision(bot.memory, bot.id), 1);
      const before = copy(bot.memory), result = h.deliverTaskResult(h.task), got = artifacts(h);
      assert(result.message); assert(result.file); assert.equal(result.task.resultPending, false);
      assert.equal(got.messages.length, 1); assert.equal(got.messages[0].taskResultSaved, true);
      assert.equal(got.files.length, 1); assert.equal(got.journal.length, 0);
      assert.equal(h.store.readFile(h.task.botId, got.files[0].name), got.files[0].content);
      assert.deepEqual(copy(got.bot.memory), before);
      assert.deepEqual(h.store.load().bots[0].memory, before);
      const cold = harness(h.dir); assert.equal(cold.ingestTaskResult(cold.task), null);
      assert.equal(artifacts(cold).journal.length, 0); assert.equal(artifacts(cold).messages.length, 1);
    });
    await check('组织受理任务交付消息和文件，跳过可选journal以保留后续授权上下文', () => {
      const h = fresh({ organizationAdmission: { schema: 2 } });
      const before = copy(h.getState().bots[0].memory);
      const result = h.deliverTaskResult(h.task), got = artifacts(h);
      assert(result.message); assert(result.file); assert.equal(result.task.resultPending, false);
      assert.equal(got.messages.length, 1); assert.equal(got.files.length, 1); assert.equal(got.journal.length, 0);
      assert.deepEqual(got.bot.memory, before); assert.equal(h.task.memoryNoteSkipped, 'QUEUED_CONTEXT_PINNED');
      assert.equal(h.ingestTaskResult(h.task), null); assert.equal(artifacts(h).messages.length, 1);
    });
    await check('publicTask 只公开有限 pending/error 字段', () => {
      const t = task({ resultPending: true, resultError: 'x'.repeat(3000), prompt: 'PRIVATE_PROMPT', resultPrivate: { secret: true } });
      const publicValue = tasksLib.publicTask(t);
      assert.equal(publicValue.resultPending, true); assert.equal(publicValue.resultError.length, 800);
      assert.equal(Object.hasOwn(publicValue, 'prompt'), false); assert.equal(Object.hasOwn(publicValue, 'resultPrivate'), false);
      assert.equal(tasksLib.publicTask(task({ resultPending: 'yes', resultError: {} })).resultPending, false);
      assert.equal(tasksLib.publicTask(task({ resultError: {} })).resultError, '');
    });
    await check('真实半写 ENOSPC / rename 故障保留旧文件，首次写入失败不留下目标或临时文件', () => {
      for (const kind of ['partial', 'rename']) for (const existing of [false, true]) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-atomic-store-')); dirs.push(dir);
        const store = new Store(dir), filesDir = store.ensureSpace('bot_fixture'), name = 'atomic.md';
        if (existing) assert.equal(store.writeFile('bot_fixture', name, '已有用户内容').ok, true);
        const failed = withFileFault(kind, filesDir, () => store.writeFile('bot_fixture', name, '需要完整保存的新内容'.repeat(100)));
        assert.equal(failed.ok, false); assert.match(failed.message, /injected/);
        assert.deepEqual(fs.readdirSync(filesDir), existing ? [name] : []);
        if (existing) assert.equal(store.readFile('bot_fixture', name), '已有用户内容');
        else assert.equal(fs.existsSync(path.join(filesDir, name)), false);
        const written = store.writeFile('bot_fixture', name, '恢复后的完整内容');
        assert.equal(written.ok, true); assert.equal(written.bytes, Buffer.byteLength('恢复后的完整内容'));
        assert.equal(store.readFile('bot_fixture', name), '恢复后的完整内容'); assert.deepEqual(fs.readdirSync(filesDir), [name]);
      }
    });
    await check('真实 Store 半写 / rename 失败后任务冷启动补齐，无半文件或额外产出', () => {
      for (const kind of ['partial', 'rename']) {
        const h = fresh(), before = copy(h.getState()), filesDir = h.store.ensureSpace(h.task.botId);
        const failed = withFileFault(kind, filesDir, () => h.deliverTaskResult(h.task));
        assert.equal(failed.message, null); assert.equal(failed.file, null); assert.equal(failed.task.resultPending, true);
        assert.equal(failed.task.status, 'done'); assert.deepEqual(h.getState(), before); assert.deepEqual(h.store.load().bots, before.bots);
        assert.deepEqual(fs.readdirSync(filesDir), []);
        const cold = harness(h.dir); assert.equal(cold.task.resultPending, true); assert(cold.deliverTaskResult(cold.task).message);
        const got = assertComplete(cold); assert.deepEqual(fs.readdirSync(filesDir), [got.files[0].name]); assert.equal(cold.getRuns(), 0);
      }
    });
  } finally { dirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })); }
  return results;
}

module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1; });
