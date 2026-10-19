'use strict';
const assert = require('assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs'), os = require('os'), path = require('path');
const { BrowserResources, nextBrowserEpoch } = require('../src/browser-resources');
const { TaskBoard, newTask } = require('../src/tasks');
const { ScreenManager } = require('../src/screen');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(options = {}) {
  const windows = { windows: new Map(), closing: new Map() }, states = new Map(), busy = new Set();
  const closed = [], lost = []; let changed = 0;
  const screens = { list: () => [...states.values()], status: id => states.get(id) || { running: false, owner: 'agent' },
    close(id) {
      closed.push(id); const w = windows.windows.get(id); w.closed = true; states.delete(id);
      let finish; const done = new Promise(resolve => { finish = resolve; });
      windows.closing.set(id, done); w.emit('closed');
      w.finishClose = () => { windows.windows.delete(id); windows.closing.delete(id); finish(); };
      return { ok: true };
    } };
  const pool = new BrowserResources({ windows, screens, busyBots: () => busy, idleMs: 60000,
    onChange: () => { changed++; }, onLost: id => lost.push(id), ...options });
  const add = (id, owner = 'agent') => {
    const w = new EventEmitter(); Object.assign(w, { botId: id, closed: false }); pool.track(w);
    windows.windows.set(id, w); states.set(id, { botId: id, running: true, owner, pending: 0 }); return w;
  };
  return { pool, windows, states, busy, closed, lost, add, changed: () => changed };
}
async function run() {
  const results = [];
  async function check(name, fn) { try { await fn(); results.push('PASS | '+name); } catch (e) { results.push('FAIL | '+name+' :: '+e.stack); } }
  await check('资源上限不接受无效配置', () => {
    for (const maxActive of [0, -1, 1.5, 33, NaN]) assert.throws(() => fixture({ maxActive }));
  });
  await check('重启控制版本持久递增，损坏时保留原文件并拒绝自动执行', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-epoch-'));
    try {
      const first = nextBrowserEpoch(dir), next = nextBrowserEpoch(dir); assert(next > first + 1000);
      assert.equal(fs.statSync(path.join(dir, 'browser-epoch.json')).mode & 0o777, 0o600);
      fs.writeFileSync(path.join(dir, 'browser-epoch.json'), '{broken');
      assert.throws(() => nextBrowserEpoch(dir), /人工恢复/);
      assert.equal(fs.readFileSync(path.join(dir, 'browser-epoch.json'), 'utf8'), '{broken');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  await check('闲置窗口按最近使用顺序回收，关闭未完成时不超额启动', async () => {
    const f = fixture();
    try {
      const a = f.add('alpha'); a.lastActivity -= 1000; f.add('beta');
      assert.equal(f.pool.canStart('gamma'), false); assert.deepEqual(f.closed, ['alpha']);
      assert.equal(f.pool.canStart('delta'), false); assert.deepEqual(f.closed, ['alpha']);
      await tick(); assert.equal(f.changed(), 0);
      a.finishClose(); await tick(); assert.equal(f.changed(), 1); assert.equal(f.pool.canStart('gamma'), true);
    } finally { f.pool.close(); }
  });
  await check('任务预留与人工接管都占名额，排队任务不能回收它们', () => {
    const f = fixture();
    try {
      f.add('alpha', 'human'); f.busy.add('beta');
      assert.equal(f.pool.canStart('gamma'), false); assert.equal(f.pool.canStart('alpha'), false);
      assert.equal(f.pool.slot('beta'), true); assert.throws(() => f.pool.requireSlot('gamma'), { code: 'BROWSER_CAPACITY' });
      assert.deepEqual(f.closed, []); assert.equal(f.pool.describe().reserved, 2);
    } finally { f.pool.close(); }
  });
  await check('闲置回收保留人工屏幕、在途动作和执行中的任务', () => {
    const f = fixture({ maxActive: 5 });
    try {
      for (const id of ['idle', 'human', 'busy', 'input']) f.add(id).lastActivity -= 100000;
      f.states.get('human').owner = 'human'; f.states.get('input').pending = 1; f.busy.add('busy');
      f.pool.sweep(); assert.deepEqual(f.closed, ['idle']); assert.deepEqual(f.lost, []);
      f.windows.windows.get('idle').finishClose();
    } finally { f.pool.close(); }
  });
  await check('工作窗口异常关闭通知任务中断；停止后的回调不启动任务', async () => {
    const f = fixture();
    try {
      const a = f.add('alpha'); f.busy.add('alpha');
      a.emit('closed'); assert.deepEqual(f.lost, ['alpha']);
      f.pool.close(); await tick(); assert.equal(f.changed(), 0);
    } finally { f.pool.close(); }
  });
  await check('资源不足保持 queued；可执行 Bot 不被阻塞；取消排队不调用执行器', async () => {
    const started = []; let allow = false;
    const board = new TaskBoard({ canRun: task => task.botId !== 'blocked' || allow,
      runner: async task => { started.push(task.id); return { text: 'owned result' }; } });
    const task = (id, botId) => newTask({ id, botId, instruction: 'owned', createdAt: started.length + 1 });
    board.enqueue(task('wait', 'blocked')); board.enqueue(task('go', 'ready'));
    await tick(); assert.equal(board.get('wait').status, 'queued'); assert.equal(board.get('go').status, 'done');
    board.enqueue(task('cancel', 'blocked')); board.cancel('cancel'); allow = true; board.pump(); await tick();
    assert.deepEqual(started, ['go', 'wait']); assert.equal(board.get('cancel').status, 'canceled'); board.close();
  });
  await check('最后一个在途屏幕操作结束时唤醒排队任务，不依赖新命令或闲置超时', async () => {
    let board, finish;
    const win = new EventEmitter(); win.webContents = new EventEmitter(); win.destroy = () => win.emit('closed'); win.isDestroyed = () => false;
    const manager = new ScreenManager({ createWindow: () => win, onIdle: () => board.pump() });
    const screen = manager._ensure('alpha');
    const pending = manager._enqueue(screen, { actor: 'agent' }, () => new Promise(resolve => { finish = resolve; }));
    await tick();
    board = new TaskBoard({ canRun: () => manager.status('alpha').pending === 0, runner: async () => ({ text: 'ready' }) });
    board.enqueue(newTask({ id: 'late_idle', botId: 'beta', instruction: 'owned' }));
    assert.equal(board.get('late_idle').status, 'queued');
    finish({ ok: true }); await pending; await tick();
    assert.equal(board.get('late_idle').status, 'done'); board.close(); manager.closeAll();
  });
  await check('浏览器丢失以 interrupted 落盘，恢复不自动重跑', async () => {
    let saved, calls = 0;
    const board = new TaskBoard({ persist: tasks => { saved = JSON.parse(JSON.stringify(tasks)); },
      runner: async () => { calls++; throw Object.assign(new Error('context lost'), { code: 'BROWSER_CONTEXT_LOST' }); } });
    board.enqueue(newTask({ id: 'lost', botId: 'alpha', instruction: 'owned' })); await tick();
    assert.equal(board.get('lost').status, 'interrupted'); board.close();
    const next = new TaskBoard({ runner: async () => { calls++; } }); next.load(saved); next.pump(); await tick();
    assert.equal(calls, 1); assert.equal(next.get('lost').errorCode, 'BROWSER_CONTEXT_LOST'); next.close();
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); if (results.some(s => s.startsWith('FAIL'))) process.exitCode = 1; }).catch(e => { console.error(e); process.exitCode = 1; });
