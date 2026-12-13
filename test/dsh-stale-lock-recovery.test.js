'use strict';

// RSI cand_951eddcd5d0a 回归：DSH run.lock 陈旧锁安全恢复。
// 覆盖：owner 写入 / 死锁恰一次回收(结构化事件+stderr 日志) / 活锁拒绝 /
// legacy 空锁维持 fail-closed / 软链锁拒绝 / 并发单胜者 / SIGKILL 子进程冷启动 <30s。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fss = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const siblingRuntime = path.resolve(__dirname, '../../openbot-dsh/src/index.js');
const runtimeModule = process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE
  || (fss.existsSync(siblingRuntime) ? pathToFileURL(siblingRuntime).href
      : require('node:module').createRequire(__filename).resolve('@openbot/bot-agent-runtime'));

function resolveRuntimePath() {
  if (process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE) return process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE;
  if (fss.existsSync(siblingRuntime)) return siblingRuntime;
  return require('node:module').createRequire(__filename).resolve('@openbot/bot-agent-runtime');
}

async function loadRuntime() {
  const target = resolveRuntimePath();
  return import(fss.existsSync(target) && !target.endsWith('.js') ? target : pathToFileURL(target).href);
}

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-dsh-stale-lock-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const rt = await loadRuntime();
  const store = new rt.BotProfileStore({ rootDir: path.join(root, 'profiles') });
  await store.configure({ botId: 'bot_a', plugins: [] });
  const profile = await store.get('bot_a');
  return { root, rt, profile, envDir: profile.envDir, lockPath: path.join(profile.envDir, 'run.lock') };
}

function onceDeadPid() {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    child.on('exit', () => resolve(child.pid));
  });
}

async function writeLock(lockPath, owner) {
  await fs.writeFile(lockPath, owner ? JSON.stringify(owner) : '', { mode: 0o600 });
}

async function readLock(lockPath) {
  try { return await fs.readFile(lockPath, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function startRun(rt, profile, { timeoutMs = 1500, onEvent } = {}) {
  return rt.runDshProfile({ profile, prompt: '隔离夹具任务。', callModel: async () => ({ content: '夹具完成。' }), timeoutMs, onEvent });
}

// runDshProfile 的超时 timer 是 unref 的；真实运行靠本地桥接 server 句柄维持事件
// 循环，而测试进程里被悬置的会话会让循环排空。keepAlive 保证 await 期间循环存活。
function keepAlive(promise) {
  const keep = setInterval(() => {}, 1000);
  return Promise.resolve(promise).finally(() => clearInterval(keep));
}

const codeOf = promise => promise.then(() => null, error => error.code || error.message);

test('fresh acquire writes owner record and normal exit removes the lock', async t => {
  const fx = await fixture(t);
  const run = keepAlive(startRun(fx.rt, fx.profile));
  let owner = null;
  for (let i = 0; i < 100 && !owner; i += 1) {
    const text = await readLock(fx.lockPath);
    if (text) { try { owner = JSON.parse(text); } catch { owner = undefined; } }
    if (!owner) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(owner && owner.schema === 1, `owner record missing: ${owner}`);
  assert.equal(owner.pid, process.pid);
  assert.equal(typeof owner.instance_id, 'string');
  const result = await codeOf(run);
  assert.equal(result, null, `run must complete cleanly, got ${result}`);
  assert.equal(await readLock(fx.lockPath), null, 'lock must be removed on normal exit');
});

test('dead-owner lock is reclaimed exactly once with structured event', async t => {
  const fx = await fixture(t);
  const dead = await onceDeadPid();
  await writeLock(fx.lockPath, { schema: 1, pid: dead, instance_id: 'dead-instance', acquired_at: '2026-01-01T00:00:00.000Z' });
  const events = [];
  const result = await codeOf(keepAlive(startRun(fx.rt, fx.profile, { onEvent: e => events.push(e) })));
  assert.equal(result, null, 'run must proceed past acquisition and complete');
  const reclaims = events.filter(e => e.type === 'stale_run_lock_reclaimed');
  assert.equal(reclaims.length, 1, 'exactly one reclaim event');
  assert.equal(reclaims[0].previousOwner.instanceId, 'dead-instance');
  assert.equal(reclaims[0].newOwner.pid, process.pid);
  assert.equal(await readLock(fx.lockPath), null, 'lock removed after run');
});

test('alive-owner lock keeps BOT_BUSY and never reclaims', async t => {
  const fx = await fixture(t);
  await writeLock(fx.lockPath, { schema: 1, pid: process.pid, instance_id: 'alive-instance', acquired_at: '2026-01-01T00:00:00.000Z' });
  const events = [];
  const result = await codeOf(keepAlive(startRun(fx.rt, fx.profile, { onEvent: e => events.push(e) })));
  assert.equal(result, 'BOT_BUSY');
  assert.equal(events.filter(e => e.type === 'stale_run_lock_reclaimed').length, 0);
  const text = await readLock(fx.lockPath);
  assert.equal(JSON.parse(text).instance_id, 'alive-instance', 'lock must stay untouched');
});

test('legacy empty lock stays fail-closed', async t => {
  const fx = await fixture(t);
  await writeLock(fx.lockPath, null);
  const events = [];
  const result = await codeOf(keepAlive(startRun(fx.rt, fx.profile, { onEvent: e => events.push(e) })));
  assert.equal(result, 'BOT_BUSY');
  assert.equal(events.filter(e => e.type === 'stale_run_lock_reclaimed').length, 0);
  assert.equal(await readLock(fx.lockPath), '', 'empty lock preserved byte-for-byte');
});

test('symlinked lock is never followed or reclaimed', async t => {
  const fx = await fixture(t);
  const dead = await onceDeadPid();
  const target = path.join(fx.root, 'outside-target');
  await fs.writeFile(target, JSON.stringify({ schema: 1, pid: dead, instance_id: 'link-instance' }));
  await writeLock(fx.lockPath, { schema: 1, pid: dead, instance_id: 'real-instance' });
  await fs.unlink(fx.lockPath);
  await fs.symlink(target, fx.lockPath);
  const result = await codeOf(keepAlive(startRun(fx.rt, fx.profile)));
  assert.equal(result, 'BOT_BUSY', 'symlink lock must refuse');
  assert.ok(fss.existsSync(target), 'symlink target must survive');
  const stat = await fs.lstat(fx.lockPath);
  assert.ok(stat.isSymbolicLink(), 'symlink itself must survive');
});

test('two concurrent starters leave exactly one lock winner', async t => {
  const fx = await fixture(t);
  const [a, b] = await Promise.all([
    codeOf(keepAlive(startRun(fx.rt, fx.profile, { timeoutMs: 1200 }))),
    codeOf(keepAlive(startRun(fx.rt, fx.profile, { timeoutMs: 1200 }))),
  ]);
  const codes = [a, b].sort();
  assert.deepEqual(codes, ['BOT_BUSY', null], `exactly one winner: ${codes}`);
  assert.equal(await readLock(fx.lockPath), null, 'winner cleanup removes lock');
});

const CHILD_SCRIPT = `
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const fs = require('node:fs');
(async () => {
  const rt = await import(pathToFileURL(process.env.RUNTIME_MODULE).href);
  const store = new rt.BotProfileStore({ rootDir: process.env.ROOT });
  try { await store.configure({ botId: 'bot_a', plugins: [] }); } catch { /* parent already configured */ }
  const profile = await store.get('bot_a');
  const lockPath = path.join(profile.envDir, 'run.lock');
  const callModel = process.env.CHILD_COMPLETING ? async () => ({ content: '子进程完成。' }) : () => new Promise(() => {});
  rt.runDshProfile({ profile, prompt: '子进程夹具。', callModel, timeoutMs: 60000 })
    .then(() => console.log('CHILD_DONE'), err => { console.log('CHILD_EXIT ' + (err.code || err.message)); process.exit(0); });
  if (process.env.CHILD_COMPLETING) return;
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    try {
      const text = fs.readFileSync(lockPath, 'utf8');
      if (text) {
        let rec = null; try { rec = JSON.parse(text); } catch { rec = null; }
        if (process.env.EXPECT_DEAD_PID && rec && Number(rec.pid) === Number(process.env.EXPECT_DEAD_PID)) {
          await new Promise(r => setTimeout(r, 10)); continue; // 旧死主仍在锁内，等待回收完成
        }
        console.log('READY ' + text); return;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 10));
  }
  console.log('CHILD_NOLOCK');
  process.exit(1);
})().catch(e => { console.error('CHILD_ERR ' + e.message); process.exit(1); });
`;

function runChild(root, extraEnv = {}) {
  return spawn(process.execPath, ['-e', CHILD_SCRIPT], {
    env: { ...process.env, ...extraEnv, RUNTIME_MODULE: resolveRuntimePath(), ROOT: path.join(root, 'profiles') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function childLine(child, prefix) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child line timeout: ' + prefix)), 20000);
    const onData = chunk => {
      for (const line of String(chunk).split('\n')) {
        if (line.startsWith(prefix)) { clearTimeout(timer); resolve(line.slice(prefix.length).trim()); }
      }
    };
    child.stdout.on('data', onData);
    child.on('exit', code => { clearTimeout(timer); reject(new Error('child exited ' + code + ' before ' + prefix)); });
  });
}

test('SIGKILLed child run leaves lock; cold start recovers within 30s exactly once', async t => {
  const fx = await fixture(t);

  const child = runChild(fx.root);
  const ownerText = await childLine(child, 'READY ');
  const owner = JSON.parse(ownerText);
  assert.equal(owner.schema, 1, 'child wrote owner record');
  child.kill('SIGKILL');
  await new Promise(resolve => child.on('exit', resolve));
  const surviving = await readLock(fx.lockPath);
  assert.ok(surviving && JSON.parse(surviving).pid === owner.pid, 'lock survives SIGKILL');

  // 跨进程冷启动：回收 + 结构化 stderr 日志
  const recoverChild = runChild(fx.root, { EXPECT_DEAD_PID: String(owner.pid) });
  let stderr = '';
  recoverChild.stderr.on('data', chunk => { stderr += String(chunk); });
  const t0 = Date.now();
  await childLine(recoverChild, 'READY ');
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 30000, `cold start took ${elapsed}ms`);
  recoverChild.kill('SIGKILL');
  await new Promise(resolve => recoverChild.on('exit', resolve));
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.ok(stderr.includes('"event":"stale_run_lock_reclaimed"'), 'structured stderr log on reclaim');
  assert.ok(stderr.includes(String(owner.pid)), 'log names the dead previous owner');
  assert.ok(await readLock(fx.lockPath), 'second SIGKILL leaves its stale lock again');

  // 同 runtimeRoot 再一次进程内冷启动：仍恰一次回收
  const events = [];
  const result = await codeOf(keepAlive(startRun(fx.rt, fx.profile, { onEvent: e => events.push(e) })));
  assert.equal(result, null);
  assert.equal(events.filter(e => e.type === 'stale_run_lock_reclaimed').length, 1);
});

test('concurrent reclaim storm: no crash, single winner across rounds', async t => {
  const fx = await fixture(t);
  for (let round = 0; round < 3; round += 1) {
    const dead = await onceDeadPid();
    await writeLock(fx.lockPath, { schema: 1, pid: dead, instance_id: 'storm-' + round, acquired_at: '2026-01-01T00:00:00.000Z' });
    const children = [0, 1].map(() => spawn(process.execPath, ['-e', CHILD_SCRIPT], {
      env: { ...process.env, RUNTIME_MODULE: resolveRuntimePath(), ROOT: path.join(fx.root, 'profiles'), CHILD_COMPLETING: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }));
    const terminals = await Promise.all(children.map(child => new Promise(resolve => {
      let out = '', err = '', settled = false;
      const finish = line => { if (!settled) { settled = true; resolve(line + (err && line.startsWith('CHILD_TIMEOUT') ? ' stderr=' + err.slice(0, 200) : '')); } };
      const scan = () => {
        for (const line of (out + '\n' + err).split('\n')) {
          if (line.startsWith('CHILD_DONE') || line.startsWith('CHILD_EXIT') || line.startsWith('CHILD_ERR')) { finish(line.trim()); return; }
        }
      };
      child.stdout.on('data', chunk => { out += String(chunk); scan(); });
      child.stderr.on('data', chunk => { err += String(chunk); scan(); });
      child.on('exit', code => finish('CHILD_GONE ' + code + (err ? ' stderr=' + err.slice(0, 200) : '')));
      setTimeout(() => { child.kill('SIGKILL'); finish('CHILD_TIMEOUT' + (err ? ' stderr=' + err.slice(0, 200) : '')); }, 10000);
    })));
    await Promise.all(children.map(child => new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode) return resolve();
      child.on('exit', resolve);
      setTimeout(resolve, 500).unref?.();
    })));
    assert.ok(terminals.every(line => !line.startsWith('CHILD_ERR') && !line.startsWith('CHILD_GONE') && line !== 'CHILD_TIMEOUT'),
      'no crash, no raw ENOENT: ' + JSON.stringify(terminals));
    assert.equal(terminals.filter(line => line === 'CHILD_DONE').length, 1, 'single winner: ' + JSON.stringify(terminals));
    assert.ok(terminals.some(line => line.startsWith('CHILD_EXIT BOT_BUSY')), 'loser refused as BOT_BUSY: ' + JSON.stringify(terminals));
    await fs.rm(fx.lockPath, { force: true });
  }
});

test('dead-owner lock without instance_id still reclaims (dead proof is the gate)', async t => {
  const fx = await fixture(t);
  const dead = await onceDeadPid();
  await writeLock(fx.lockPath, { schema: 1, pid: dead });
  const events = [];
  const result = await codeOf(keepAlive(startRun(fx.rt, fx.profile, { onEvent: e => events.push(e) })));
  assert.equal(result, null, 'dead-owner proof reclaims regardless of instance_id');
  assert.equal(events.filter(e => e.type === 'stale_run_lock_reclaimed').length, 1);
});
