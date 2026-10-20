'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { buildBotDashboard } = require('../src/bot-dashboard');
const { BotCallStats } = require('../src/bot-call-stats');
const { readExistingDashboardOrganization } = require('../src/bot-dashboard-host');
const { validBotId } = require('../src/persistence');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

test('actual dashboard IPC reads existing metadata without opening any organization or agent runtime', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dashboard-ipc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { primaryBotId: 'brain', bots: [{ id: 'brain', name: 'CEO', messages: [{ text: 'PRIVATE_CHAT' }], persona: 'PRIVATE_PERSONA' }] };
  const before = JSON.stringify(state), initial = fs.readdirSync(dir);
  let handler, reads = 0;
  const start = source.indexOf("  handle('bot-dashboard:snapshot',");
  const end = source.indexOf('\n  for (const [channel, method]', start);
  assert(start >= 0 && end > start);
  vm.runInNewContext(source.slice(start, end), {
    handle(name, fn) { assert.equal(name, 'bot-dashboard:snapshot'); handler = fn; },
    buildBotDashboard, readExistingDashboardOrganization, currentState: state,
    botCallStats: new BotCallStats({ dir }),
    app: { getPath(name) { assert.equal(name, 'userData'); return dir; } },
    workbenchTasks() { reads++; return []; },
    getOrgWorkspaceService() { throw new Error('Dashboard must not initialize the organization'); },
    agentWorkspace: { snapshot() { throw new Error('Dashboard must not scan or initialize Agent workspace'); } }
  });
  for (let i = 0; i < 3; i++) {
    const result = handler(null, { botId: 'brain' });
    assert.equal(result.ok, true); assert.equal(result.view, 'ceo');
    assert.equal(result.summary.invocations, null);
    assert.equal(result.organization.status, 'uninitialized');
    assert(!JSON.stringify(result).includes('PRIVATE_'));
  }
  assert.equal(reads, 3);
  assert.equal(JSON.stringify(state), before);
  assert.deepEqual(fs.readdirSync(dir), initial);
});

test('actual optional counter helper cannot prevent user work or count invalid and removed Bots', () => {
  const start = source.indexOf('function recordBotCall('), end = source.indexOf('\nfunction getOrgWorkspaceService(', start);
  assert(start >= 0 && end > start);
  const calls = [];
  const context = { validBotId, botById: id => id === 'brain' ? { id } : null,
    botCallStats: { record(...args) { calls.push(args); throw new Error('Owned disk failure'); } } };
  vm.runInNewContext(source.slice(start, end) + '\nthis.record = recordBotCall;', context);
  assert.doesNotThrow(() => context.record('brain', 'chat'));
  assert.equal(calls.length, 1); assert.equal(calls[0][0], 'brain');
  context.record('../outside', 'chat'); context.record('removed', 'task');
  assert.equal(calls.length, 1);
  context.botCallStats = null;
  assert.doesNotThrow(() => context.record('brain', 'chat'));
});
