'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const originalOpen = fs.open.bind(fs), originalUnlink = fs.unlink.bind(fs);
let failGateUnlink, observedRunLock, acquiredHandle;
fs.open = async (file, ...args) => {
  const handle = await originalOpen(file, ...args);
  if (file === observedRunLock) acquiredHandle = handle;
  return handle;
};
fs.unlink = async (file, ...args) => {
  if (file === failGateUnlink) throw Object.assign(new Error('owned gate-release fault'), { code: 'EACCES' });
  return originalUnlink(file, ...args);
};
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-mutation-gate-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = await import(pathToFileURL(process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE || require.resolve('@openbot/bot-agent-runtime')).href);
  const store = new runtime.BotProfileStore({ rootDir: path.join(root, 'profiles') });
  await store.configure({ botId: 'owned', plugins: [] });
  const profile = await store.get('owned');
  return { root, runtime, store, profile, gate: path.join(profile.envDir, 'configure.lock'), lock: path.join(profile.envDir, 'run.lock') };
}
async function active(t, fx) {
  const started = deferred(), release = deferred(); let calls = 0;
  const run = fx.runtime.runDshProfile({ profile: fx.profile, prompt: 'Owned fixture.', timeoutMs: 15000,
    callModel: async () => { calls++; started.resolve(); await release.promise; return { content: 'done' }; } });
  run.catch(() => {});
  t.after(async () => { release.resolve(); await run.catch(() => {}); });
  await started.promise;
  return { run, release, calls: () => calls };
}

test('unknown or symlinked configuration gate refuses before any model and preserves bytes', async t => {
  const fx = await fixture(t); let calls = 0;
  const invoke = () => fx.runtime.runDshProfile({ profile: fx.profile, prompt: 'Owned fixture.',
    callModel: async () => { calls++; return { content: 'done' }; } });
  await fs.writeFile(fx.gate, 'unknown owner');
  await assert.rejects(invoke(), { code: 'BOT_BUSY' });
  assert.equal(await fs.readFile(fx.gate, 'utf8'), 'unknown owner');
  await assert.rejects(fs.stat(fx.lock), { code: 'ENOENT' });
  await fs.unlink(fx.gate);
  const target = path.join(fx.root, 'sentinel'); await fs.writeFile(target, 'sentinel'); await fs.symlink(target, fx.gate);
  await assert.rejects(invoke(), { code: 'BOT_BUSY' });
  assert((await fs.lstat(fx.gate)).isSymbolicLink()); assert.equal(await fs.readFile(target, 'utf8'), 'sentinel');
  assert.equal(calls, 0);
});

test('normal completion waits for a short configuration gate and releases only its run lock', async t => {
  const fx = await fixture(t), current = await active(t, fx);
  await fs.writeFile(fx.gate, 'owned transient gate');
  current.release.resolve();
  const timer = setTimeout(() => fs.unlink(fx.gate).catch(() => {}), 150); t.after(() => clearTimeout(timer));
  await current.run;
  assert.equal(current.calls(), 1);
  await assert.rejects(fs.stat(fx.lock), { code: 'ENOENT' }); await assert.rejects(fs.stat(fx.gate), { code: 'ENOENT' });
});

test('unavailable release gate returns cleanup unknown and retains both owner records', async t => {
  const fx = await fixture(t), current = await active(t, fx), original = await fs.readFile(fx.lock, 'utf8');
  await fs.writeFile(fx.gate, 'unknown gate during cleanup'); current.release.resolve();
  await assert.rejects(current.run, { code: 'RUNTIME_CLEANUP_FAILED' });
  assert.equal(current.calls(), 1); assert.equal(await fs.readFile(fx.lock, 'utf8'), original);
  assert.equal(await fs.readFile(fx.gate, 'utf8'), 'unknown gate during cleanup');
});

test('replacement lock survives cleanup and produces no confirmed completion', async t => {
  const fx = await fixture(t), current = await active(t, fx);
  const replacement = path.join(fx.profile.envDir, 'replacement'); await fs.writeFile(replacement, 'another owner');
  await fs.rename(replacement, fx.lock); current.release.resolve();
  await assert.rejects(current.run, { code: 'RUNTIME_CLEANUP_FAILED' });
  assert.equal(await fs.readFile(fx.lock, 'utf8'), 'another owner'); assert.equal(current.calls(), 1);
  await assert.rejects(fs.stat(fx.gate), { code: 'ENOENT' });
});

test('acquisition gate release failure closes its unreturned fd and refuses before model entry', async t => {
  const fx = await fixture(t); let calls = 0;
  observedRunLock = fx.lock; failGateUnlink = fx.gate; acquiredHandle = null;
  t.after(() => { observedRunLock = failGateUnlink = undefined; });
  await assert.rejects(fx.runtime.runDshProfile({ profile: fx.profile, prompt: 'Owned fixture.',
    callModel: async () => { calls++; return { content: 'not reached' }; } }), { code: 'RUNTIME_CLEANUP_FAILED' });
  assert.equal(calls, 0); assert(acquiredHandle, 'actual newly opened run lock was observed');
  await assert.rejects(acquiredHandle.stat(), { code: 'EBADF' });
  assert.equal(JSON.parse(await fs.readFile(fx.lock, 'utf8')).pid, process.pid);
  assert((await fs.lstat(fx.gate)).isFile(), 'uncertain gate retained');
  failGateUnlink = undefined;
  await assert.rejects(fx.runtime.runDshProfile({ profile: fx.profile, prompt: 'Owned fixture.',
    callModel: async () => { calls++; return { content: 'not reached' }; } }), { code: 'BOT_BUSY' });
  assert.equal(calls, 0);
});
