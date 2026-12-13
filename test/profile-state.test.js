'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { exportBundle, importBundle } = require('../src/fleet');
const { mergeTaskResults } = require('../src/state');

const copy = value => JSON.parse(JSON.stringify(value));
function profile() {
  return { bots: [{ id: 'identity_bot', name: '研究员', title: '首席研究员', section: '品牌部',
    persona: '负责品牌研究。', messages: [{ id: 'chat_1', role: 'user', text: '本机对话', ts: 1 }],
    files: [{ id: 'local_1', name: '方案.txt', content: '本机文件', size: 12, ts: 1 }],
    memory: { profile: '本机画像', journal: [{ ts: 1, text: '本机记忆' }] },
    channels: { telegram: { connected: true, token: 'LOCAL-TELEGRAM-SECRET', allowedChatIds: ['private-chat'] } },
    apiKey: 'LOCAL-API-SECRET', createdAt: 1 }], primaryBotId: 'identity_bot', shared: { files: [], skills: [] } };
}

async function run() {
  const results = [];
  async function check(name, fn) {
    try { await fn(); results.push('ok ' + name); }
    catch (error) { results.push('FAIL ' + name + ' :: ' + error.message); }
  }

  await check('身份metadata真实Store保存、重启和config/full迁移往返，无凭据扩散', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-profile-'));
    try {
      const original = profile();
      const store = new Store(path.join(dir, 'source'));
      assert.equal(store.save(original).ok, true);
      const restarted = new Store(store.dir).load();
      assert.deepEqual(restarted.bots, original.bots.map(bot=>({...bot,supervisionEnabled:false})));
      assert.equal(restarted.bots[0].supervisionEnabled,false);
      for (const mode of ['config', 'full']) {
        const bundle = exportBundle(restarted, { mode });
        const bytes = JSON.stringify(bundle);
        assert.equal(Object.hasOwn(bundle.bots[0],'supervisionEnabled'),false);
        assert(!bytes.includes('LOCAL-TELEGRAM-SECRET'));
        assert(!bytes.includes('LOCAL-API-SECRET'));
        assert(!bytes.includes('private-chat'));
        const restored = importBundle(bundle, { bots: [] }, { strategy: 'merge' });
        assert.equal(restored.ok, true);
        const receiver = new Store(path.join(dir, mode));
        assert.equal(receiver.save(restored.state).ok, true);
        const loaded = new Store(receiver.dir).load();
        assert.deepEqual([loaded.bots[0].id, loaded.bots[0].name, loaded.bots[0].title, loaded.bots[0].section, loaded.bots[0].persona],
          ['identity_bot', '研究员', '首席研究员', '品牌部', '负责品牌研究。']);
        assert.equal(loaded.bots[0].supervisionEnabled,false);
        assert.equal(loaded.bots[0].apiKey, undefined);
        assert.equal(loaded.bots[0].channels.telegram.token, undefined);
        assert.equal(loaded.bots[0].channels.telegram.allowedChatIds, undefined);
        assert.equal(loaded.bots[0].messages.length, mode === 'full' ? 1 : 0);
        assert.equal(loaded.bots[0].files[0].content, mode === 'full' ? '本机文件' : undefined);
        assert.deepEqual(exportBundle(loaded, { mode }).bots, bundle.bots);
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await check('迟到快照保留主进程职衔部门并接受用户名字职责编辑，任务数据继续合并', async () => {
    const current = profile();
    const incoming = copy(current);
    incoming.bots[0].name = '用户新名字';
    incoming.bots[0].persona = '用户编辑后的职责。';
    incoming.bots[0].title = '过时职衔';
    delete incoming.bots[0].section;
    current.bots[0].title = '新任职衔';
    current.bots[0].section = '新部门';
    current.bots[0].messages.push({ id: 'task_1', kind: 'task', text: '任务已完成' });
    current.bots[0].files.push({ id: 'f_task_1', name: '任务.md', content: '完成产物' });
    current.bots[0].memory.journal.push({ ts: 2, text: '完成研究', taskId: 'task_1' });
    const snapshot = copy(incoming), latest = copy(current);
    const merged = mergeTaskResults(incoming, current);
    const bot = merged.bots[0];
    assert.deepEqual([bot.name, bot.persona, bot.title, bot.section], ['用户新名字', '用户编辑后的职责。', '新任职衔', '新部门']);
    assert.deepEqual(bot.messages.map(m => m.id), ['chat_1', 'task_1']);
    assert.deepEqual(bot.files.map(f => f.id), ['local_1', 'f_task_1']);
    assert.deepEqual(bot.memory.journal.map(j => j.text), ['本机记忆', '完成研究']);
    assert.deepEqual(incoming, snapshot);
    assert.deepEqual(current, latest);
    assert.deepEqual(mergeTaskResults(merged, current), merged);
  });

  await check('主进程明确清空metadata不被旧值覆盖，缺失当前字段保留传入值', async () => {
    const incoming = profile(), current = profile();
    current.bots[0].title = '';
    current.bots[0].section = '';
    const cleared = mergeTaskResults(incoming, current).bots[0];
    assert.equal(cleared.title, '');
    assert.equal(cleared.section, '');
    delete current.bots[0].title;
    delete current.bots[0].section;
    const compatible = mergeTaskResults(incoming, current).bots[0];
    assert.equal(compatible.title, '首席研究员');
    assert.equal(compatible.section, '品牌部');
  });

  await check('a host output-limit notice survives a stale snapshot only while its source remains unresolved', async () => {
    const source = { id: 'source', role: 'user', text: 'owned input' };
    const failure = { id: 'msg_executor_failure_run', role: 'error', kind: 'executor-failure',
      errorCode: 'MODEL_OUTPUT_LIMIT', errorSourceMessageId: source.id, runId: 'run' };
    const later = { id: 'later', role: 'user', text: 'edited request' };
    const current = { bots: [{ id: 'owned', messages: [source, failure] }] };
    const merge = (...messages) => mergeTaskResults({ bots: [{ id: 'owned', messages }] }, current).bots[0].messages;
    assert.deepEqual(merge(source, later), [source, failure, later]);
    assert.deepEqual(merge(source, { ...failure, text: 'renderer overwrite' }), [source, failure]);
    assert.deepEqual(merge(later, failure), [later]);
    const reply = { id: 'reply', kind: 'executor-result', role: 'bot', text: 'done' };
    assert.deepEqual(merge(source, later, reply, failure), [source, later, reply]);
    const newBot = mergeTaskResults({ bots: [{ id: 'new', messages: [source, failure] }] }, current).bots[0];
    assert.deepEqual(newBot.messages, [source]);
  });

  await check('metadata合并不复活已从传入列表删除的Bot，也不拦截UI新建Bot', async () => {
    const current = profile();
    current.bots.push({ id: 'deleted_bot', title: '旧职衔', section: '旧部门', messages: [{ id: 'deleted_task', kind: 'task' }] });
    const incoming = { bots: [{ id: 'identity_bot', name: '幸存Bot', persona: '编辑职责' },
      { id: 'new_bot', name: 'UI新同事', persona: '新增职责' }] };
    const merged = mergeTaskResults(incoming, current);
    assert.deepEqual(merged.bots.map(b => b.id), ['identity_bot', 'new_bot']);
    assert.equal(merged.bots[0].title, '首席研究员');
    assert.equal(merged.bots[1].name, 'UI新同事');
  });

  await check('旧renderer快照不能抹掉同一任务的结果保存回执', async () => {
    const current = profile();
    const message = { id: 'msg_task_saved', kind: 'task', text: '完成', taskResultSaved: true };
    current.bots[0].messages.push(message);
    const incoming = copy(current);
    delete incoming.bots[0].messages[1].taskResultSaved;
    incoming.bots[0].messages[1].text = '保留传入显示文本';
    const before = copy(incoming);
    const merged = mergeTaskResults(incoming, current);
    assert.equal(merged.bots[0].messages[1].taskResultSaved, true);
    assert.equal(merged.bots[0].messages[1].text, '保留传入显示文本');
    assert.deepEqual(incoming, before);
    assert.deepEqual(current.bots[0].messages[1], message);
  });

  return results;
}

module.exports = { run };
if (require.main === module) run().then(results => {
  console.log(results.join('\n'));
  if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1;
});
