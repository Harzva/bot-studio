'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { DesktopTools } = require('../src/desktop-tools');
const { runToolLoop } = require('../src/tools');
const { runPiAgent } = require('../src/pi-agent');

const toolReply = (name, args) => ({ message: { role: 'assistant', content: '', tool_calls: [
  { id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }
] } });
const final = { message: { role: 'assistant', content: '已检查；修改结果以工具回执为准。' } };

async function run() {
  const results = [];
  async function test(name, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hygiene-workflow-'));
    try {
      const store = new Store(dir);
      const state = { primaryBotId: 'primary', bots: [
        { id: 'primary', name: 'BotHub', title: 'Naming', section: 'engineer（工程）', persona: '负责命名；不负责机器安装。', messages: [], files: [] },
        { id: 'planner', name: 'HarvisBot', title: '超级大脑', section: 'Unassigned', persona: '协调任务，配合 AgentHub，不负责安装。', messages: [], files: [], memory: { profile: 'private-profile-fixture' } }
      ] };
      assert(store.save(state).ok);
      const runtime = new DesktopTools({ store, getState: () => state, changed() {}, screens: {}, board: {}, hub: {} });
      await fn({ store, state, runtime }); results.push('PASS | ' + name);
    } catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  for (const [driver, runner] of [['原有循环', runToolLoop], ['Pi SDK', runPiAgent]]) {
    await test(driver + '：参照文件只读检查，再单次授权更新现有Bot，身份与会话保持', async ({ store, state, runtime }) => {
      const manifest = { version: '1.1.0', naming_standard: 'v4', bots: [
        { name: 'BotHub', title: 'Naming', description: '负责命名；不负责安装。', section: 'engineer（工程）', skills_refs: [] },
        { name: 'HarvisBrain', title: 'Planning', description: '协调任务；不负责安装。', section: 'Unassigned', skills_refs: [] }
      ], bot_count: 2, groups: [], group_count: 0, skills: [], skill_count: 0, sections: [], routines: ['bot-fleet-hygiene'] };
      store.ensureSpace('primary'); store.writeFile('primary', 'fleet.manifest.json', JSON.stringify(manifest));
      const seen = [], approvals = [], events = [];
      const replies = [toolReply('fleet_hygiene', { referenceFile: 'fleet.manifest.json' }),
        toolReply('bots_update', { botId: 'planner', name: 'HarvisBrain', title: 'Planning', section: 'engineer（工程）' }), final];
      const res = await runner({ messages: [{ role: 'user', content: '检查舰队；我同意把现有规划Bot改为HarvisBrain，标题Planning，移到工程分区。' }],
        context: { botId: 'primary' }, deps: runtime.depsFor('primary', new Map(), new Set()),
        callModel: async req => { seen.push(req); assert(replies.length); return replies.shift(); },
        approve: async req => { approvals.push(req); return true; }, onEvent: ev => events.push(ev) });
      assert(res.calls.every(call => call.ok)); assert.equal(approvals.length, 1); assert.equal(approvals[0].name, 'bots_update');
      assert(approvals[0].summary.includes('HarvisBrain') && approvals[0].summary.includes('Planning'));
      const toolMessage = seen[1].messages.find(message => message.role === 'tool');
      const report = JSON.parse(toolMessage.content).data;
      assert.equal(report.readOnly, true); assert.equal(report.routine.enabled, false); assert.equal(report.routine.declaredOnly, true);
      assert(!toolMessage.content.includes('private-profile-fixture'));
      const saved = new Store(store.dir).load(), planner = saved.bots.find(bot => bot.id === 'planner');
      assert.equal(planner.name, 'HarvisBrain'); assert.equal(planner.title, 'Planning'); assert.equal(planner.section, 'engineer（工程）');
      assert.equal(saved.bots.length, 2); assert.equal(planner.memory.profile, 'private-profile-fixture');
      assert(events.some(event => event.name === 'bots_update' && event.type === 'result'));
    });
    await test(driver + '：拒绝修改或没有授权通道时，hygiene不创建、不改名、不改身份', async ({ store, state, runtime }) => {
      const before = JSON.stringify(state);
      for (const approve of [undefined, async () => false]) {
        const replies = [toolReply('fleet_hygiene', {}), toolReply('bots_update', { botId: 'planner', name: 'HarvisBrain', title: 'Planning' }), final];
        const res = await runner({ messages: [{ role: 'user', content: '检查命名，修改需单独同意。' }], context: { botId: 'primary' },
          deps: runtime.depsFor('primary', new Map(), new Set()), approve,
          callModel: async () => { assert(replies.length); return replies.shift(); } });
        assert(res.calls[0].ok); assert.equal(res.calls[1].ok, false); assert.equal(JSON.stringify(state), before);
        assert.equal(new Store(store.dir).load().bots.find(bot => bot.id === 'planner').name, 'HarvisBot');
      }
    });
  }
  await test('普通Bot即使直接请求hygiene依赖仍被主进程作用域拒绝', async ({ runtime }) => {
    const replies = [toolReply('fleet_hygiene', {}), final];
    const result = await runToolLoop({ messages: [{ role: 'user', content: '检查全部Bot' }], context: { botId: 'planner' },
      deps: runtime.depsFor('planner', new Map(), new Set()), callModel: async () => replies.shift() });
    assert.equal(result.calls[0].ok, false); assert.equal(result.calls[0].code, 'SCOPE_DENIED');
  });
  await test('身份修改写盘失败回滚；内部依赖不允许改id、模型凭据或权限版本', async ({ store, state, runtime }) => {
    const deps = runtime.depsFor('primary', new Map(), new Set());
    const target = state.bots[1], before = JSON.stringify(target), original = store.save;
    store.save = () => ({ ok: false, message: 'owned disk failure' });
    try { assert.throws(() => deps.updateBot('planner', { name: 'HarvisBrain', title: 'Planning', section: '' }), /owned disk failure/); }
    finally { store.save = original; }
    assert.equal(JSON.stringify(target), before);
    assert.throws(() => deps.updateBot('planner', { id: 'other', apiKey: 'never-save-fixture', permissionRevision: 99 }), error => error.code === 'BAD_ARGS');
    assert.equal(JSON.stringify(target), before);
    deps.updateBot('planner', { title: 'Planning', id: 'other', permissionRevision: 99 });
    assert.equal(target.id, 'planner'); assert.equal(target.title, 'Planning'); assert.equal(target.permissionRevision, undefined);
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); if (results.some(result => result.startsWith('FAIL'))) process.exitCode = 1; });
