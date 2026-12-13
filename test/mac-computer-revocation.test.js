'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const segment = (from, to) => { const start = source.indexOf(from); const end = source.indexOf(to, start); assert(start >= 0 && end > start); return source.slice(start, end); };
test('actual main-process revocation immediately aborts an in-flight Mac request and retains authority until physical cleanup', async () => {
  const bot = { id: 'owned', settingsRevision: 1, permissionRevision: 1, executionLocation: 'local' };
  const controller = new AbortController(); controller.botId = bot.id;
  let requestSignal, cleanup, closing = false;
  const cleaned = new Promise(resolve => { cleanup = resolve; });
  const sandbox = { Map, AbortController, AbortSignal, currentState: { bots: [bot] }, streams: new Map([['run', controller]]), healthChecks: new Map(), toolRuns: new Map(),
    botById: id => id === bot.id ? bot : null, isNodeBot: () => false, assertExecutionOpen() {},
    executionHost: { describe: () => ({ id: 'local-host' }) },
    toolLib: { checkAbort(signal) { if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'ABORTED' }); } },
    desktopPluginHost: { computer: {
      async invoke(_args, context) { requestSignal = context.signal; await cleaned; context.guard(); },
      async closeTurn() { closing = true; await cleaned; }
    } }
  };
  vm.createContext(sandbox);
  vm.runInContext(segment('const macComputerTurnAuthorities =', '\nfunction settingsDependencies(') + '\n' + segment('function cancelInvalidToolRuns(', '\nfunction cancelDeletedBotTasks('), sandbox);
  const deps = sandbox.macComputerDependencies(bot.id, { runId: 'run', signal: controller.signal, guard() {}, approve: async () => true });
  const pending = deps.macComputerInvoke({ operation: 'type' }); pending.catch(() => {});
  assert.equal(requestSignal.aborted, false);
  bot.permissionRevision++;
  sandbox.cancelInvalidToolRuns();
  assert.equal(requestSignal.aborted, true); assert.equal(controller.signal.aborted, true);
  let done = false;
  const close = sandbox.closeMacComputerTurn(bot.id, 'run', controller).then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closing, true); assert.equal(done, false);
  assert.equal(vm.runInContext('macComputerTurnAuthorities.size', sandbox), 1);
  cleanup(); await close; await assert.rejects(pending, { code: 'ABORTED' });
  assert.equal(vm.runInContext('macComputerTurnAuthorities.size', sandbox), 0);
});
