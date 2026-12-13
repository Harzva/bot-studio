'use strict';
// A bounded, host-only readiness check. Never reuse a business Bot, session,
// plugin, credential or provider. This is not an execution admission fence.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { performance } = require('node:perf_hooks');
const { resolveDshRuntimeModule, resolveDshNodeExecutable } = require('./dsh-module');
const load = () => ({ values: os.loadavg(), cpus: Math.min(os.cpus().length, os.availableParallelism()) });
const safeCode = value => typeof value === 'string' && /^[A-Z0-9_]{1,80}$/.test(value) ? value : 'DSH_WARMUP_FAILED';
const fail = code => Object.assign(new Error(code), { code });
function admitted(sample) {
  return Number.isSafeInteger(sample?.cpus) && sample.cpus > 0 && Array.isArray(sample.values) &&
    sample.values.length === 3 && sample.values.every(x => Number.isFinite(x) && x >= 0) &&
    sample.values[0] <= sample.cpus && sample.values[1] <= sample.cpus;
}
async function ownedDirectory(dir) {
  const info = await fs.lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(dir) !== dir ||
      info.uid !== process.getuid()) throw fail('DSH_WARMUP_PATH_UNSAFE');
  return info;
}
function createDshStartupReadiness({ scratchRoot, runtimeModule = '@openbot/bot-agent-runtime',
  loadRuntime = () => import(resolveDshRuntimeModule(runtimeModule)),
  resolveNode = resolveDshNodeExecutable, sampleLoad = load } = {}) {
  if (typeof scratchRoot !== 'string' || !path.isAbsolute(scratchRoot) ||
      path.resolve(scratchRoot) !== scratchRoot || [os.homedir(), path.parse(scratchRoot).root].includes(scratchRoot))
    throw fail('DSH_WARMUP_PATH_UNSAFE');
  let state = Object.freeze({ status: 'idle', externalModelCalls: 0 });
  let pending, controller, closed = false;
  const settle = value => state = Object.freeze({ ...value, externalModelCalls: 0 });
  async function execute(signal) {
    const start = performance.now();
    let runRoot, profile, modelCalls = 0, firstModelMs = null;
    const receipt = extra => ({ elapsedMs: performance.now() - start, firstModelMs, modelCalls, ...extra });
    try {
      if (!admitted(sampleLoad())) return settle(receipt({ status: 'skipped', reason: 'host-load' }));
      signal.throwIfAborted();
      await ownedDirectory(path.dirname(scratchRoot));
      try { await fs.mkdir(scratchRoot, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      if ((await ownedDirectory(scratchRoot)).mode & 0o077) throw fail('DSH_WARMUP_PATH_UNSAFE');
      runRoot = await fs.mkdtemp(path.join(scratchRoot, 'startup-'));
      if ((await ownedDirectory(runRoot)).mode & 0o077) throw fail('DSH_WARMUP_PATH_UNSAFE');
      const runtime = await loadRuntime();
      signal.throwIfAborted();
      const nodeExecutable = resolveNode();
      const store = new runtime.BotProfileStore({ rootDir: path.join(runRoot, 'profiles') });
      await store.configure({ botId: 'readiness', plugins: [] });
      profile = await store.get('readiness');
      signal.throwIfAborted();
      if (!path.isAbsolute(profile.envDir) || !profile.envDir.startsWith(runRoot + path.sep) ||
          profile.plugins.length !== 0) throw fail('DSH_WARMUP_PROFILE_UNSAFE');
      await ownedDirectory(profile.envDir);
      const answer = await runtime.runDshProfile({ profile, prompt: 'Local runtime readiness check.',
        timeoutMs: 15000, nodeExecutable, signal,
        callModel: async () => {
          signal.throwIfAborted(); modelCalls++;
          if (modelCalls !== 1) throw fail('DSH_WARMUP_UNEXPECTED_MODEL_CALL');
          firstModelMs = performance.now() - start;
          return { content: 'DSH_READY' };
        } });
      signal.throwIfAborted();
      if (answer.text !== 'DSH_READY' || modelCalls !== 1) throw fail('DSH_WARMUP_RESULT_INVALID');
      for (const name of ['run.lock', 'configure.lock']) {
        try { await fs.lstat(path.join(profile.envDir, name)); throw fail('DSH_WARMUP_LOCK_RETAINED'); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      // Only the fresh successful isolated fixture can be deleted. Failed,
      // canceled or uncertain runs remain available for inspection.
      await ownedDirectory(runRoot);
      await fs.rm(runRoot, { recursive: true, force: false });
      return settle(receipt({ status: 'ready', cleanup: 'removed-owned-fixture' }));
    } catch (e) {
      return settle(receipt({ status: signal.aborted ? 'canceled' : 'failed',
        reason: signal.aborted ? safeCode(signal.reason?.code) : safeCode(e?.code),
        cleanup: runRoot ? 'retained-for-review' : 'not-created' }));
    }
  }
  function start() {
    if (pending) return pending;
    if (closed || state.status !== 'idle') return Promise.resolve(state);
    controller = new AbortController();
    settle({ status: 'warming' });
    pending = execute(controller.signal).finally(() => { controller = undefined; });
    return pending;
  }
  function cancel(code = 'DSH_WARMUP_CANCELED') {
    if (state.status === 'idle') settle({ status: 'canceled', reason: safeCode(code), cleanup: 'not-created' });
    else if (state.status === 'warming') controller?.abort(fail(safeCode(code)));
  }
  async function close() { closed = true; cancel('DSH_WARMUP_CLOSED'); if (pending) await pending; return state; }
  return Object.freeze({ start, cancel, close, status: () => state });
}
module.exports = { createDshStartupReadiness, admitted };
