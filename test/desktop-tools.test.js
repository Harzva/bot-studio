'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { DesktopTools, normalizePrimary } = require('../src/desktop-tools');
const { Store } = require('../src/store');
const { LocalExecutionHost } = require('../src/execution-hosts');
const { planApiDispatch } = require('../src/delegation');
const { describeAgentDriver } = require('../src/agent-driver');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');

function navigationFixture(dir) {
  const state = { primaryBotId: 'brain', bots: [{ id: 'brain' }, { id: 'worker', model: 'owned-model', toolsEnabled: true }] };
  const navigations = [], order = [];
  const manager = new ScreenManager({ dir, createWindow(botId) {
    let url = '';
    const webContents = Object.assign(new EventEmitter(), { getURL: () => url, getTitle: () => 'owned page', stop() {}, setWindowOpenHandler() {} });
    const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => !!win.closed,
      destroy() { win.closed = true; win.emit('closed'); },
      async loadURL(next) { url = next; navigations.push({ botId, url }); order.push({ kind: 'navigate', botId }); }
    });
    return win;
  } });
  const screens = new BrowserScreenDriver({ manager });
  const host = new LocalExecutionHost({ dir, screenDriver: screens });
  const requireCapability = host.requireCapability.bind(host);
  host.requireCapability = (capability, target) => { order.push({ kind: 'capability', capability, target }); return requireCapability(capability, target); };
  const tools = new DesktopTools({ getState: () => state, screens, executionHost: host, nodeLocalExecution: true });
  return { state, navigations, order, manager, screens, host, tools };
}

async function run() {
  const results = [];
  async function test(name, fn) { try { await fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); } }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-tools-'));
  try {
    const store = new Store(dir);
    const state = normalizePrimary({ bots: [{ id: 'primary', name: '主 Bot', messages: [] }, { id: 'worker', name: '执行 Bot', toolsEnabled: true, messages: [] }] });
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
    await test('导航在真实屏幕队列等待时撤销配置，派发前再次拒绝且不增加页面访问', async () => {
      const f = navigationFixture(fs.mkdtempSync(path.join(dir, 'navigation-revoked-')));
      let release;
      try {
        await f.screens.navigate('worker', 'https://owned.test/seed', { actor: 'agent' });
        const session = f.manager.sessions.get('worker');
        session.queue = new Promise(resolve => { release = resolve; });
        const deps = f.tools.depsFor('worker', new Map(), new Set(), { selfOnly: true, beforeScreen() {
          if (f.state.bots[1].model !== 'owned-model') throw Object.assign(new Error('配置已变化'), { code: 'API_TASK_CONFIG_CHANGED' });
        } });
        const pending = deps.screenOpen('worker', 'https://owned.test/must-not-open', {
          hostId: f.host.describe().id, screenDriverId: f.screens.describe().id
        });
        // Resource acquisition now crosses an async boundary even when this
        // Bot already owns a screen. Wait for the real native queue entry.
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(session.pending, 1);
        f.state.bots[1].model = 'revoked-model'; release();
        await assert.rejects(pending, error => error.code === 'API_TASK_CONFIG_CHANGED');
        assert.deepStrictEqual(f.navigations, [{ botId: 'worker', url: 'https://owned.test/seed' }]);
      } finally { release?.(); await f.screens.closeAll(); }
    });
    await test('正常导航沿现有Driver执行，原生导航前复核相同host与浏览器能力，异地目标拒绝', async () => {
      const f = navigationFixture(fs.mkdtempSync(path.join(dir, 'navigation-owned-')));
      try {
        const deps = f.tools.depsFor('worker', new Map(), new Set(), { selfOnly: true });
        const target = { hostId: f.host.describe().id, screenDriverId: f.screens.describe().id };
        const result = await deps.screenOpen('worker', 'https://owned.test/allowed', target);
        assert.equal(result.ok, true); assert.equal(result.hostId, target.hostId); assert.equal(result.screenDriverId, target.screenDriverId);
        assert.deepStrictEqual(f.navigations, [{ botId: 'worker', url: 'https://owned.test/allowed' }]);
        const dispatchIndex = f.order.findIndex(event => event.kind === 'navigate');
        assert.deepStrictEqual(f.order[dispatchIndex - 1], { kind: 'capability', capability: 'browser-screen', target });
        await assert.rejects(deps.screenOpen('worker', 'https://owned.test/foreign', { ...target, hostId: 'local_00000000-0000-4000-8000-000000000099' }), error => error.code === 'UNKNOWN_EXECUTION_HOST');
        await assert.rejects(deps.screenOpen('worker', 'https://owned.test/wrong-driver', { ...target, screenDriverId: 'other-driver' }), error => error.code === 'UNKNOWN_SCREEN_DRIVER');
        assert.equal(f.navigations.length, 1);
      } finally { await f.screens.closeAll(); }
    });
    const routingFixture = nodeLocalExecution => {
      const ownedDir = fs.mkdtempSync(path.join(dir, 'routing-'));
      const routeState = { primaryBotId: 'brain', bots: [
        { id: 'brain', name: '主 Bot', messages: [] },
        { id: 'node_worker', name: '节点执行 Bot', executionLocation: 'node', model: 'owned-model',
          providerId: 'owned', harness: 'legacy', toolsEnabled: true, messages: [], files: [], skills: [] }
      ] };
      const queued = [], proxied = [], prepared = [];
      const host = new LocalExecutionHost({ dir: ownedDir, runAgentTask: async () => { throw new Error('dispatch must only enqueue'); } });
      const api = { apiKey: 'owned-routing-fixture-key', baseUrl: 'https://owned.invalid/v1', model: 'owned-model', providerId: 'owned' };
      const tools = new DesktopTools({ nodeLocalExecution, getState: () => routeState, store: new Store(ownedDir), executionHost: host,
        board: { enqueue: task => queued.push(task) },
        prepareApiDispatch: (bot, req) => {
          prepared.push(req);
          return planApiDispatch(bot, api, describeAgentDriver('legacy'), { mode: req.mode, screenDriverId: 'owned_browser' });
        },
        remoteDispatch: (...args) => { proxied.push(args); return { ok: true, id: 'remote_fixture' }; }
      });
      return { tools, host, state: routeState, queued, proxied, prepared };
    };
    await test('Node本机派单保留节点标记，按自己的API配置入队且不再递归走远程代理', async () => {
      const f = routingFixture(true);
      const req = { botId: 'node_worker', title: '节点文字任务', instruction: '给出一份可核查的文字结论' };
      const task = await f.tools.dispatch(req, { runId: 'external_parent', approvalId: 'approved_text' }, 'brain');
      assert.equal(f.proxied.length, 0); assert.equal(f.prepared.length, 1); assert.equal(f.queued.length, 1);
      assert.equal(f.state.bots[1].executionLocation, 'node', 'routing must not mutate the persisted Bot marker');
      assert.equal(task.botId, 'node_worker'); assert.equal(task.transport, 'api'); assert.equal(task.mode, 'text');
      assert.equal(task.hostId, f.host.describe().id); assert.equal(task.parentRunId, 'external_parent');
      assert.equal(task.delegatorBotId, 'brain'); assert.equal(task.dispatchApprovalId, 'approved_text');
      assert.equal(f.queued[0].apiExecution.harness, 'legacy'); assert.equal(f.queued[0].apiExecution.version, 1);
      assert(!JSON.stringify(f.queued[0]).includes('owned-routing-fixture-key'));
    });
    await test('桌面仍将节点Bot交给远程代理，并保留请求、审批与主Bot身份', async () => {
      const f = routingFixture(false), ctrl = new AbortController();
      const req = { botId: 'node_worker', instruction: '请节点执行这份文字任务' };
      const ctx = { signal: ctrl.signal, runId: 'desktop_parent', approvalId: 'desktop_approval' };
      const out = await f.tools.dispatch(req, ctx, 'brain');
      assert.equal(out.id, 'remote_fixture'); assert.equal(f.proxied.length, 1);
      assert.strictEqual(f.proxied[0][0], f.state.bots[1]); assert.deepStrictEqual(f.proxied[0][1], req);
      assert.notStrictEqual(f.proxied[0][1], req);
      req.instruction = 'changed after dispatch';
      assert.equal(f.proxied[0][1].instruction, '请节点执行这份文字任务');
      assert.deepStrictEqual(f.proxied[0][2], ctx);
      assert(Object.isFrozen(f.proxied[0][2]));
      assert.strictEqual(f.proxied[0][2].signal, ctrl.signal); assert.strictEqual(f.proxied[0][3], f.state.bots[0]);
      assert.equal(f.prepared.length, 0); assert.equal(f.queued.length, 0);
    });
    await test('桌面未连接节点时继续拒绝，不借用本机API或执行宿主回退', async () => {
      const f = routingFixture(false); delete f.tools.remoteDispatch;
      await assert.rejects(f.tools.dispatch({ botId: 'node_worker', instruction: '此任务不能回退到本机' }, {}, 'brain'), e => e.code === 'REMOTE_DISCONNECTED');
      assert.equal(f.prepared.length, 0); assert.equal(f.queued.length, 0);
    });
    await test('Node本机派单仍检查主机身份与浏览器、CLI能力，未因路由修复扩权', async () => {
      const f = routingFixture(true), req = { botId: 'node_worker', instruction: '在限定能力内完成任务' };
      await assert.rejects(f.tools.dispatch({ ...req, hostId: 'local_00000000-0000-4000-8000-000000000099' }, {}, 'brain'), e => e.code === 'UNKNOWN_EXECUTION_HOST');
      f.state.bots[1].toolsEnabled = false;
      await assert.rejects(f.tools.dispatch({ ...req, mode: 'browser' }, {}, 'brain'), e => e.code === 'BROWSER_TOOLS_DISABLED');
      f.state.bots[1].toolsEnabled = true;
      await assert.rejects(f.tools.dispatch({ ...req, mode: 'browser' }, {}, 'brain'), e => e.code === 'UNKNOWN_SCREEN_DRIVER');
      f.state.bots[1].agent = { id: 'codex', transport: 'cli' };
      await assert.rejects(f.tools.dispatch(req, {}, 'brain'), {code:'EXECUTOR_BINDING_INVALID'});
      f.state.bots[1].agent = { id: 'claude', transport: 'cli' };
      await assert.rejects(f.tools.dispatch({ ...req, mode: 'browser' }, {}, 'brain'), e => e.code === 'BROWSER_TASK_NOT_SUPPORTED');
      await assert.rejects(f.tools.dispatch(req, {}, 'brain'), e => e.code === 'HOST_CAPABILITY_UNAVAILABLE');
      assert.equal(f.proxied.length, 0); assert.equal(f.queued.length, 0);
      f.state.primaryBotId = 'node_worker';
      await assert.rejects(f.tools.dispatch(req, {}, 'brain'), e => e.code === 'SCOPE_DENIED');
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return results;
}
module.exports = { run };
