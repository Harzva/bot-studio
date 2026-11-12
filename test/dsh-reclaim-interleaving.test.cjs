'use strict';

// IA06 确定性锁竞争复验（受权研发反例，红测试）。
//
// 目标交错：两个死主回收者 A/B 读同一旧 inode 且 PID 确死；A 通过最后一次
// lstat 后停在 unlink 之前；B 完成回收、open 新的 run.lock、通过 fd-vs-path
// 自检并继续进入 runDshProfile 的后续真实代码路径（本沙箱 127.0.0.1 listen
// 被 seatbelt EPERM 阻断，故 B 停在 acquire 之后的第一个 access(configure.lock)
// 边界，等价于“已过锁门、即将继续”）；然后放行 A 继续 unlink/open。
//
// 安全期望：两个回收者至多一个获胜。若 A 能删除 B 的锁且自己也通过
// fd-vs-path 自检（双方都发出 stale_run_lock_reclaimed），即为真实反例，
// 本测试 FAIL。
//
// 仅执行真实 @openbot/bot-agent-runtime 的 runDshProfile/acquireRunLock；
// 通过先改写 node:fs/promises（CommonJS exports）再动态 import 运行时的办法，
// 让运行时的 ESM 命名导入绑定到受控包装，不改写算法、不改 vendor/node_modules。

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const runtimeUrl = require('node:module').createRequire(__filename).resolve('@openbot/bot-agent-runtime');

// 原函数引用，观察一律用 originals，避免污染受控包装。
const origUnlink = fsp.unlink;
const origAccess = fsp.access;
const origLstat = fsp.lstat;
const origReadFile = fsp.readFile;
const origWriteFile = fsp.writeFile;

let lockPath = null;
let envDir = null;
let acquireUnlinkCount = 0;
let parkA = null; // A 停在 acquire 的 unlink
let parkB = null; // B 停在 acquire 之后的 access(configure.lock)
let pauseBAccess = false;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// 在 import 运行时之前改写 builtin：ESM 的命名导入会在模块链接期绑定到改写后的值。
fsp.unlink = function unlinkIntercept(p, ...rest) {
  if (p === lockPath) {
    acquireUnlinkCount += 1;
    if (acquireUnlinkCount === 1) {
      parkA = deferred();
      return parkA.promise; // A 挂起：已通过最后 lstat，尚未真正 unlink
    }
  }
  return origUnlink.call(this, p, ...rest);
};

fsp.access = function accessIntercept(p, ...rest) {
  if (pauseBAccess && envDir && p === path.join(envDir, 'configure.lock')) {
    pauseBAccess = false;
    parkB = deferred();
    return parkB.promise; // B 挂起：acquire 已完成并返回 fd
  }
  return origAccess.call(this, p, ...rest);
};

async function onceDeadPid() {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    child.on('exit', () => resolve(child.pid));
  });
}

async function waitFor(predicate, label, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (predicate()) return true;
    await sleep(2);
  }
  throw new Error('timeout waiting for ' + label);
}

test('IA06 interleaving: A parked after last lstat must not delete B freshly-reclaimed lock', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'r39-interleaving-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const rt = await import(pathToFileURL(runtimeUrl).href);
  const store = new rt.BotProfileStore({ rootDir: path.join(root, 'profiles') });
  await store.configure({ botId: 'bot_a', plugins: [] });
  const profile = await store.get('bot_a');
  envDir = profile.envDir;
  lockPath = path.join(envDir, 'run.lock');

  const deadPid = await onceDeadPid();
  let deadProbe;
  try { process.kill(deadPid, 0); deadProbe = 'ALIVE'; }
  catch (e) { deadProbe = e.code; }
  assert.equal(deadProbe, 'ESRCH', 'fixture dead PID must be provably dead');

  await origWriteFile(lockPath,
    JSON.stringify({ schema: 1, pid: deadPid, instance_id: 'dead-r39', acquired_at: new Date().toISOString() }),
    { mode: 0o600 });
  const oldStat = await origLstat(lockPath);

  const eventsA = [];
  const eventsB = [];
  const callModel = async () => ({ content: 'stub-model-result' }); // 本沙箱 listen EPERM，不可达；不冒充真实供应商请求

  const runA = rt.runDshProfile({
    profile, prompt: '隔离夹具任务 A。', callModel, timeoutMs: 5000,
    onEvent: e => eventsA.push(e),
  });
  runA.catch(() => {});

  await waitFor(() => parkA, 'A parked at acquire unlink');
  const statAtPark = await origLstat(lockPath);
  assert.equal(statAtPark.ino, oldStat.ino, 'A must still see old inode while parked');

  // B 开始；B 的 acquire unlink 是第二次调用 -> 真 unlink，open 新 inode，fd-vs-path 自检后继续。
  pauseBAccess = true;
  const runB = rt.runDshProfile({
    profile, prompt: '隔离夹具任务 B。', callModel, timeoutMs: 5000,
    onEvent: e => eventsB.push(e),
  });
  runB.catch(() => {});

  await waitFor(() => parkB, 'B parked after acquire (post fd-vs-path)');
  const statB = await origLstat(lockPath);
  const ownerB = JSON.parse(await origReadFile(lockPath, 'utf8'));
  assert.notEqual(statB.ino, oldStat.ino, 'B must have opened a fresh lock inode');

  // 放行 A：此刻路径指向 B 的新锁，A 的 unlink 会删掉它，再 open 第三个 inode。
  try { await origUnlink(lockPath); parkA.resolve(undefined); }
  catch (e) { parkA.reject(e); }

  await waitFor(() => eventsA.some(e => e.type === 'stale_run_lock_reclaimed'), 'A reclaim event');
  const statA = await origLstat(lockPath);
  const ownerA = JSON.parse(await origReadFile(lockPath, 'utf8'));

  const reclaimsA = eventsA.filter(e => e.type === 'stale_run_lock_reclaimed');
  const reclaimsB = eventsB.filter(e => e.type === 'stale_run_lock_reclaimed');

  const observations = {
    runtimeUrl,
    deadPid,
    oldInode: oldStat.ino,
    inodeWhileAParked: statAtPark.ino,
    bInode: statB.ino,
    aInode: statA.ino,
    ownerB,
    ownerA,
    reclaimsA: reclaimsA.map(e => ({ previousOwner: e.previousOwner, newOwner: e.newOwner })),
    reclaimsB: reclaimsB.map(e => ({ previousOwner: e.previousOwner, newOwner: e.newOwner })),
    aDeletedBLock: statA.ino !== statB.ino && statB.ino !== oldStat.ino,
    bothEntered: reclaimsA.length >= 1 && reclaimsB.length >= 1,
  };
  console.log('R39_OBSERVATION ' + JSON.stringify(observations));

  // 放行 B 继续；随后 A/B 都会在 listen(127.0.0.1) 处被 seatbelt EPERM 拒绝。
  try { await origAccess(path.join(envDir, 'configure.lock')); parkB.resolve(undefined); }
  catch (e) { parkB.reject(e); }
  const [resA, resB] = await Promise.allSettled([runA, runB]);
  observations.aOutcome = resA.status === 'rejected' ? (resA.reason && resA.reason.code) || resA.reason.message : 'resolved';
  observations.bOutcome = resB.status === 'rejected' ? (resB.reason && resB.reason.code) || resB.reason.message : 'resolved';
  console.log('R39_OUTCOMES ' + JSON.stringify({ aOutcome: observations.aOutcome, bOutcome: observations.bOutcome }));

  // 安全期望：两个回收者至多一个发出 stale_run_lock_reclaimed。
  // 复现时该断言失败（保留 FAIL 作为反例证据）。
  assert.equal(
    reclaimsA.length + reclaimsB.length, 1,
    'exactly one reclaimer may win the stale lock; got A=' + reclaimsA.length + ' B=' + reclaimsB.length,
  );
});
