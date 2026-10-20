'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

test('actual meeting host uses isolated text execution and counts a participant once without opening organization state', async () => {
  const start = source.indexOf('function getMeetingService(');
  const end = source.indexOf('\nfunction syncChannels(', start);
  assert(start >= 0 && end > start);
  const bot = { id: 'writer', model: 'owned-model' };
  let opens = 0, executorOptions, serviceOptions, tracked = 0;
  const calls = [], executed = [];
  const service = { state: () => ({ meetings: [] }) };
  const sandbox = {
    path, meetingServicePromise: null, currentState: { bots: [bot] },
    app: { getPath: () => '/owned-home' }, assertExecutionOpen() {},
    botById: id => id === bot.id ? bot : null,
    config: { effective: () => ({}) }, botApiSettings() {},
    getOrgWorkspaceService() { throw new Error('must not initialize organization'); },
    createOrgWorkspaceExecutor(options) {
      executorOptions = options;
      return { unsupportedReason: () => '', runText: async options => { executed.push(options); return { text: 'owned answer' }; } };
    },
    openMeetingService(options) { opens++; serviceOptions = options; return Promise.resolve(service); },
    recordBotCall(...args) { calls.push(args); },
    trackExecution(promise) { tracked++; return promise; }, sendWorkbench() {}
  };
  vm.runInNewContext(source.slice(start, end) + '\nthis.get = getMeetingService;', sandbox);
  assert.equal(await sandbox.get(), service);
  assert.equal(await sandbox.get(), service);
  assert.equal(opens, 1);
  assert.equal(serviceOptions.home, '/owned-home/meetings');
  assert.equal(executorOptions.rootDir, '/owned-home/meetings/executors');
  assert.equal(calls.length, 0, 'opening a meeting view cannot count or start work');
  const request = { bot, scope: { botId: 'writer', orgSpaceId: null, mode: 'private', conversationId: 'meeting:owned' }, messages: [] };
  assert.equal((await serviceOptions.runText(request)).text, 'owned answer');
  assert.equal(executed[0], request);
  assert.deepEqual(calls.map(args => [...args]), [['writer', 'chat']]);
  assert.equal(tracked, 1);
});

test('actual stop IPC remains available during shutdown and does not initialize an unused meeting store', async () => {
  const start = source.indexOf("  handle('meetings:stop',");
  const end = source.indexOf("\n\n  handle('companion:status'", start);
  assert(start >= 0 && end > start);
  let handler, stopped;
  const sandbox = { meetingServicePromise: null,
    handle(name, fn) { assert.equal(name, 'meetings:stop'); handler = fn; },
    getMeetingService() { throw new Error('stop must not open the store'); },
    assertExecutionOpen() { throw new Error('stopping must remain available'); }
  };
  vm.runInNewContext(source.slice(start, end), sandbox);
  assert.equal((await handler(null, { meetingId: 'owned', runId: 'run' })).ok, true);
  sandbox.meetingServicePromise = Promise.resolve({ stop: input => { stopped = input; return { ok: true }; } });
  const input = { meetingId: 'owned', runId: 'run' };
  assert.equal((await handler(null, input)).ok, true);
  assert.equal(stopped, input);
});
