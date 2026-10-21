'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

test('actual team host opens once and reuses the native organization authority', async () => {
  const start = source.indexOf('function getTeamModeService(');
  const end = source.indexOf('\n// Meetings have their own transcript', start);
  assert(start >= 0 && end > start);
  let opens = 0, orgOpens = 0, options;
  const notices = [];
  const service = { state: async () => ({ employees: [], tasks: [] }) };
  const getOrgService = () => { orgOpens++; return { state() {} }; };
  const sandbox = {
    path, teamModeServicePromise: null, app: { getPath: () => '/owned-native-data' },
    assertExecutionOpen() {}, getOrgWorkspaceService: getOrgService,
    openTeamModeService(input) { opens++; options = input; return Promise.resolve(service); },
    sendWorkbench(...args) { notices.push(args); }
  };
  vm.runInNewContext(source.slice(start, end) + '\nthis.get = getTeamModeService;', sandbox);
  assert.equal(opens, 0, 'ordinary startup cannot initialize team state');
  assert.equal(await sandbox.get(), service);
  assert.equal(await sandbox.get(), service);
  assert.equal(opens, 1);
  assert.equal(options.home, '/owned-native-data/team-mode');
  assert.equal(options.getOrgService, getOrgService);
  assert.equal(orgOpens, 0, 'the team host cannot create another organization or executor');
  options.onChanged();
  assert.equal(notices.length, 1);
  assert.equal(notices[0][0], 'team-mode:changed');
});

function teamHandlers(sandbox) {
  const start = source.indexOf("  for (const [channel, method] of Object.entries({\n    'team-mode:state'");
  const end = source.indexOf("\n\n  for (const [channel, method] of Object.entries({\n    'org-workspaces:profile'", start);
  assert(start >= 0 && end > start);
  vm.runInNewContext(source.slice(start, end), sandbox);
}

test('actual team IPC rechecks execution availability after asynchronous service lookup', async () => {
  const handlers = new Map();
  let release, allowed = true, mutations = 0;
  const service = { taskCreate() { mutations++; return {}; } };
  const pending = new Promise(resolve => { release = resolve; });
  const sandbox = {
    teamModeServicePromise: null,
    handle(channel, handler) { handlers.set(channel, handler); },
    getTeamModeService: () => pending,
    assertExecutionOpen() { if (!allowed) throw new Error('owned shutdown boundary'); }
  };
  teamHandlers(sandbox);
  assert.deepEqual([...handlers.keys()].sort(), [
    'team-mode:state', 'team-mode:employee-save', 'team-mode:task-create', 'team-mode:task-claim',
    'team-mode:task-run', 'team-mode:task-complete', 'team-mode:chat-send', 'team-mode:post-message', 'team-mode:task-stop'
  ].sort());
  const result = handlers.get('team-mode:task-create')(null, { title: 'owned task' });
  allowed = false;
  release(service);
  await assert.rejects(result, /owned shutdown boundary/);
  assert.equal(mutations, 0, 'a late service lookup cannot mutate after shutdown starts');
});

test('actual team stop IPC stays available during shutdown without opening an unused store', async () => {
  const handlers = new Map();
  let stopped;
  const sandbox = {
    teamModeServicePromise: null,
    handle(channel, handler) { handlers.set(channel, handler); },
    getTeamModeService() { throw new Error('stop must not initialize team state'); },
    assertExecutionOpen() { throw new Error('stop must remain available'); }
  };
  teamHandlers(sandbox);
  const stop = handlers.get('team-mode:task-stop');
  assert.equal((await stop(null, { taskId: 'owned_task' })).ok, true);
  sandbox.teamModeServicePromise = Promise.resolve({ taskStop(input) { stopped = input; return { ok: true }; } });
  const input = { taskId: 'owned_task' };
  assert.equal((await stop(null, input)).ok, true);
  assert.equal(stopped, input);
});
