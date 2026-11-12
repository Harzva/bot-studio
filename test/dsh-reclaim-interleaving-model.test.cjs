'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const unlink = fs.unlink.bind(fs);
let target, parked, releaseUnlink, intercepted = false;
fs.unlink = async (file, ...args) => {
  if (file === target && !intercepted) {
    intercepted = true; parked.resolve(); await releaseUnlink.promise;
  }
  return unlink(file, ...args);
};
const waitUntil = async fn => {
  const end = Date.now() + 12000;
  while (!fn()) { assert(Date.now() < end, 'owned runtime did not reach expected boundary'); await sleep(10); }
};

test('last-lstat interleaving cannot admit two real DSH model callbacks', { timeout: 30000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'r39-model-interleave-')));
  const runtimePath = process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE || require.resolve('@openbot/bot-agent-runtime');
  const runtime = await import(pathToFileURL(runtimePath).href);
  const store = new runtime.BotProfileStore({ rootDir: path.join(root, 'profiles') });
  await store.configure({ botId: 'racebot', plugins: [] });
  const profile = await store.get('racebot');
  target = path.join(profile.envDir, 'run.lock');
  const pid = await new Promise(resolve => { const child = spawn(process.execPath, ['-e', '']); child.once('exit', () => resolve(child.pid)); });
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  await fs.writeFile(target, JSON.stringify({ schema: 1, pid, instance_id: 'owned-dead-fixture', acquired_at: new Date().toISOString() }), { mode: 0o600 });
  const oldInode = (await fs.lstat(target)).ino;
  parked = deferred(); releaseUnlink = deferred(); const modelRelease = deferred();
  const calls = [], events = [], outcomes = {}, controllers = [new AbortController(), new AbortController()];
  const launch = (name, index) => runtime.runDshProfile({ profile, prompt: 'Return one short completion.', timeoutMs: 20000,
    signal: controllers[index].signal, onEvent: event => events.push({ name, type: event.type }),
    callModel: async () => { calls.push(name); await modelRelease.promise; return { content: 'Owned fixture complete.' }; }
  }).then(value => { outcomes[name] = 'resolved'; return value; }, error => { outcomes[name] = error.code || error.message; throw error; });
  const runs = [];
  t.after(async () => {
    releaseUnlink.resolve(); modelRelease.resolve(); controllers.forEach(controller => controller.abort());
    await Promise.allSettled(runs); fs.unlink = unlink; await fs.rm(root, { recursive: true, force: true });
  });
  const a = launch('A', 0); a.catch(() => {}); runs.push(a);
  await parked.promise;
  assert.equal((await fs.lstat(target)).ino, oldInode);
  const b = launch('B', 1); b.catch(() => {}); runs.push(b);
  await waitUntil(() => calls.includes('B') || outcomes.B);
  const bInode = (await fs.lstat(target)).ino;
  releaseUnlink.resolve();
  await waitUntil(() => calls.includes('A') || outcomes.A);
  const aInode = (await fs.lstat(target)).ino;
  const observation = { runtimePath, oldInode, bInode, aInode, calls: [...calls], outcomes: { ...outcomes },
    reclaims: events.filter(event => event.type === 'stale_run_lock_reclaimed') };
  console.log('MODEL_INTERLEAVING ' + JSON.stringify(observation));
  modelRelease.resolve(); await Promise.allSettled(runs);
  console.log('MODEL_OUTCOMES ' + JSON.stringify(outcomes));
  assert.equal(calls.length, 1, 'exactly one actual runtime may reach its model callback');
  assert.equal(observation.reclaims.length, 1);
  assert.equal(outcomes.B, 'BOT_BUSY');
  assert.equal(outcomes.A, 'resolved');
});
