'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { BotActivityHost } = require('../src/bot-activity-host');
const { BotActivityLedger } = require('../src/bot-activity-ledger');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

test('actual meeting host uses isolated text execution and counts a participant once without opening organization state', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'main-meeting-activity-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ledger = new BotActivityLedger({ dir: home });
  const botActivityHost = new BotActivityHost({ ledger, hostId: 'local' });
  const start = source.indexOf('function getMeetingService(');
  const end = source.indexOf('\nfunction syncChannels(', start);
  assert(start >= 0 && end > start);
  const bot = { id: 'writer', model: 'owned-model' };
  let opens = 0, executorOptions, serviceOptions, tracked = 0;
  const calls = [], executed = [];
  const service = { state: () => ({ meetings: [] }) };
  const sandbox = {
    path, botActivityHost, meetingServicePromise: null, currentState: { bots: [bot] },
    normalizeHiddenBotIds: require('../src/bot-scope').normalizeHiddenBotIds,
    app: { getPath: () => home }, assertExecutionOpen() {},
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
  const observerStart = source.indexOf('function withBotActivity(');
  const observerEnd = source.indexOf('\nfunction settleTaskActivity(', observerStart);
  vm.runInNewContext(source.slice(observerStart, observerEnd) + '\n' + source.slice(start, end) + '\nthis.get = getMeetingService;', sandbox);
  assert.equal(await sandbox.get(), service);
  assert.equal(await sandbox.get(), service);
  assert.equal(opens, 1);
  assert.equal(serviceOptions.home, path.join(home, 'meetings'));
  assert.equal(executorOptions.rootDir, path.join(home, 'meetings/executors'));
  sandbox.currentState.bots.push({ id: 'hidden' });
  sandbox.currentState.hiddenBotIds = ['hidden'];
  assert.deepEqual(Array.from(serviceOptions.getSidebarDropBotIds()), ['writer']);
  sandbox.currentState.botMode = 'space';
  assert.deepEqual(Array.from(serviceOptions.getSidebarDropBotIds()), []);
  sandbox.currentState.botMode = 'all';
  sandbox.currentState.orgMinimal = true;
  assert.deepEqual(Array.from(serviceOptions.getSidebarDropBotIds()), []);
  sandbox.currentState.orgMinimal = false;
  assert.equal(calls.length, 0, 'opening a meeting view cannot count or start work');
  assert.equal(ledger.snapshot().status, 'not-started');
  assert.equal(fs.existsSync(ledger.file), false);
  const request = { bot, runId: 'meeting_owned_writer', scope: { botId: 'writer', orgSpaceId: null, mode: 'private', conversationId: 'meeting:owned' }, messages: [{ role: 'user', content: 'PRIVATE_MEETING_FIXTURE' }] };
  assert.equal((await serviceOptions.runText(request)).text, 'owned answer');
  assert.equal(executed[0], request);
  assert.equal(calls.length, 0, 'legacy call counters stay frozen');
  const recorded = new BotActivityLedger({ dir: home }).snapshot();
  assert.equal(recorded.records.length, 1);
  assert.equal(recorded.records[0].botId, 'writer');
  assert.equal(recorded.records[0].source, 'meeting');
  assert.equal(recorded.records[0].status, 'done');
  assert.equal(recorded.records[0].completionStatus, 'unknown');
  assert(!fs.readFileSync(ledger.file, 'utf8').includes('PRIVATE_MEETING_FIXTURE'));
  assert.equal(fs.existsSync(path.join(home, 'bot-call-stats.json')), false);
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
