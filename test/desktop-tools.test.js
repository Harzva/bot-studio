'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DesktopTools, normalizePrimary } = require('../src/desktop-tools');
const { Store } = require('../src/store');

async function run() {
  const results = [];
  async function test(name, fn) { try { await fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); } }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-tools-'));
  try {
    const store = new Store(dir);
    const state = normalizePrimary({ bots: [{ id: 'primary', name: '主 Bot', messages: [] }, { id: 'worker', name: '执行 Bot', messages: [] }] });
    let action;
    const screens = { capture: async id => ({ ok: true, botId: id, generation: 7, inputRevision: 3, dataUrl: 'data:image/png;base64,AA==' }),
      act: async (id, act, options) => { action = { id, act, options }; return { ok: true }; }, close() {} };
    const runtime = new DesktopTools({ getState: () => state, store, screens, board: { get: () => ({ id: 'pending', status: 'running' }), list: () => [] },
      hub: { unbind: async () => ({ ok: true }) }, changed() {} });
    const deps = runtime.depsFor('worker', new Map(), new Set());
    await test('普通Bot不能读取其他Bot屏幕或管理组织', async () => {
      await assert.rejects(deps.screenCapture('primary', {}), e => e.code === 'SCOPE_DENIED');
      assert.throws(() => deps.listBots(), e => e.code === 'SCOPE_DENIED');
    });
    await test('本Bot操作沿用实际观察代次，并传递取消信号', async () => {
      const obs = new Map(); const own = runtime.depsFor('worker', obs, new Set());
      const ctrl = new AbortController(), actionState = { actionApplied: false }; await own.screenCapture('worker', { signal: ctrl.signal });
      await own.screenAct('worker', { type: 'click', x: 1, y: 2 }, { signal: ctrl.signal, actionState });
      assert.equal(action.id, 'worker'); assert.equal(action.options.generation, 7); assert.strictEqual(action.options.signal, ctrl.signal);
      assert.equal(action.options.inputRevision, 3);
      assert.strictEqual(action.options.actionState, actionState);
      assert.deepStrictEqual(obs.get('worker'), { generation: 7, inputRevision: 3 });
    });
    await test('屏幕部分输入失败穿过主进程适配后仍保留actionApplied', async () => {
      const original = screens.act;
      screens.act = async () => ({ ok: false, code: 'SCREEN_ERROR', message: '输入已部分发出', actionApplied: true });
      try { await assert.rejects(deps.screenAct('worker', { type: 'key', key: 'Tab' }, {}), e => e.actionApplied && e.code === 'SCREEN_ERROR'); }
      finally { screens.act = original; }
    });
    await test('更换主Bot后旧轮次立即失去管理权，角色跨重启保留', async () => {
      const old = runtime.depsFor('primary', new Map(), new Set()); state.orgMinimal = true;
      state.showProgress = false; state.showToolDetails = true; runtime.setPrimary('worker');
      assert.throws(() => old.listBots(), e => e.code === 'SCOPE_DENIED');
      assert.equal(new Store(dir).load().primaryBotId, 'worker');
      assert.equal(new Store(dir).load().orgMinimal, true);
      assert.equal(new Store(dir).load().showProgress, false);
      assert.equal(new Store(dir).load().showToolDetails, true);
    });
    await test('管理工具创建的Bot及文件真实落盘', async () => {
      const admin = runtime.depsFor('worker', new Map(), new Set());
      const bot = await admin.createBot({ name: '资料员', persona: '整理资料' });
      const file = admin.writeFile({ botId: bot.id, name: '笔记.txt', content: '已验证的记录' });
      assert(file.ok); assert.equal(store.readFile(bot.id, '笔记.txt'), '已验证的记录');
      assert(new Store(dir).load().bots.some(b => b.id === bot.id));
      assert.equal(bot.toolsEnabled, false);
    });
    await test('等待派单结果可以及时取消', async () => {
      const ctrl = new AbortController(); const p = runtime.waitTask('pending', 30000, ctrl.signal);
      ctrl.abort(); await assert.rejects(p, e => e.code === 'ABORTED');
    });
    await test('工具读取丢失文件时如实报错，不伪装成空文件', async () => {
      const own = runtime.depsFor('worker', new Map(), new Set());
      assert.throws(() => own.readFile('worker', '不存在.txt'), e => e.code === 'ENOENT');
    });
    await test('取消执行器探测后，迟到结果不会新建Bot', async () => {
      const agents = require('../src/agents'); const original = agents.detectAgents;
      let finish; agents.detectAgents = () => new Promise(resolve => { finish = resolve; });
      const ctrl = new AbortController(); const before = state.bots.length;
      try {
        const p = runtime.depsFor('worker', new Map(), new Set()).createBot({ name: '不应创建', agentId: 'codex' }, { signal: ctrl.signal });
        ctrl.abort(); finish([{ id: 'codex', installed: true }]);
        await assert.rejects(p, e => e.code === 'ABORTED'); assert.equal(state.bots.length, before);
      } finally { agents.detectAgents = original; }
    });
    await test('截图在途更换主角色，旧主Bot不能收到其他Bot画面', async () => {
      runtime.setPrimary('primary');
      const original = screens.capture; let finish;
      screens.capture = () => new Promise(resolve => { finish = resolve; });
      try {
        const p = runtime.depsFor('primary', new Map(), new Set()).screenCapture('worker', {});
        runtime.setPrimary('worker'); finish({ ok:true, generation:8, dataUrl:'private-frame' });
        await assert.rejects(p, e => e.code === 'SCOPE_DENIED');
      } finally { screens.capture = original; }
    });
    await test('主角色更新通知旧轮次撤销，保存失败不切换角色', async () => {
      let revoked; runtime.primaryChanged = (old, next) => { revoked = { old, next }; };
      runtime.setPrimary('primary'); assert.deepEqual(revoked, { old:'worker', next:'primary' });
      const original = store.save; store.save = () => ({ ok:false, message:'disk unavailable' });
      try {
        assert.throws(() => runtime.setPrimary('worker'), /disk unavailable/);
        assert.equal(state.primaryBotId, 'primary');
      } finally { store.save = original; }
    });
    await test('审批后身份失效拒绝文件和记忆写入，异步探测也不能迟到创建Bot', async () => {
      const agents = require('../src/agents'), original = agents.detectAgents;
      let available = true, finish;
      runtime.executionHost = { requireCapability() { if (!available) throw Object.assign(new Error('host unavailable'), { code: 'HOST_IDENTITY_UNAVAILABLE' }); } };
      agents.detectAgents = () => new Promise(resolve => { finish = resolve; });
      try {
        const own = runtime.depsFor('primary', new Map(), new Set()), before = state.bots.length;
        const pending = own.createBot({ name: '不应迟到创建', agentId: 'codex' }, {});
        available = false; finish([{ id: 'codex', installed: true }]);
        await assert.rejects(pending, e => e.code === 'HOST_IDENTITY_UNAVAILABLE'); assert.equal(state.bots.length, before);
        assert.throws(() => own.writeFile({ botId: 'primary', name: 'blocked.txt', content: 'no' }), e => e.code === 'HOST_IDENTITY_UNAVAILABLE');
        assert.throws(() => own.writeMemory('primary', { profile: 'no' }), e => e.code === 'HOST_IDENTITY_UNAVAILABLE');
        assert(!fs.existsSync(path.join(dir, 'spaces/primary/files/blocked.txt')));
      } finally { agents.detectAgents = original; delete runtime.executionHost; }
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return results;
}
module.exports = { run };
