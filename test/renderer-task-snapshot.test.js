'use strict';
const { tr } = require('./helpers/ui-copy');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const turn = () => new Promise(resolve => setImmediate(resolve));
const nodeTask = (status = 'running') => ({ id: 'node_view', botId: 'worker', hostId: 'owned_host', readOnly: true, status });

// Execute the source renderer's real cache/loader functions. This is a bounded
// VM race fixture, separate from real Electron/IPC/DOM acceptance.
function fixture() {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const start = source.indexOf('var taskCache ='), end = source.indexOf('\nfunction refreshTaskStrip(', start);
  assert(start > 0 && end > start);
  const extract = name => {
    const a = source.indexOf('\nfunction ' + name + '('), b = source.indexOf('\n}', a);
    assert(a > 0 && b > a); return source.slice(a, b + 2);
  };
  const requests = [], state = { bots: [{ id: 'worker', executionLocation: 'node', nodeHostId: 'owned_host' }] };
  const api = vm.runInNewContext(source.slice(start, end) + extract('onTaskSnapshot') + extract('loadOrgTasks') +
    '\n({loadTasks, loadOrgTasks, onTaskSnapshot, recordTask, cache:()=>taskCache, orgTaskStatus:()=>orgTaskLoadState});', {
    tr, bridge: { listTasks(botId) { return new Promise(resolve => requests.push({ botId, resolve })); } },
    orgTaskLoadState: 'idle',
    botById: id => state.bots.find(bot => bot.id === id),
    refreshTaskStrip() {}, renderOrgDrawer() {}, refreshPresence() {}, console
  });
  const respond = (index, tasks) => requests[index].resolve({ ok: true, tasks });
  return { api, state, requests, respond };
}

test('actual per-Bot loader cannot overwrite the current connection snapshot with a late old response', async () => {
  const f = fixture(), old = f.api.loadTasks('worker');
  f.api.onTaskSnapshot();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].botId, undefined, 'reset always reloads the organization list');
  f.respond(1, [nodeTask('done')]); await turn();
  f.respond(0, [nodeTask('running')]); await old;
  assert.equal(f.api.cache()[0].status, 'done');
});

test('actual organization loader rejects pre-reset responses and removes omitted readonly tasks', async () => {
  const f = fixture(); f.api.recordTask(nodeTask()); f.api.recordTask({ id: 'local', botId: 'local', status: 'done' });
  f.api.loadOrgTasks(); f.api.onTaskSnapshot();
  assert.deepEqual(Array.from(f.api.cache(), task => task.id), ['local'], 'old remote cards clear before any read resolves');
  f.respond(1, [{ id: 'local', botId: 'local', status: 'done' }]); await turn();
  f.respond(0, [nodeTask()]); await turn();
  assert.deepEqual(Array.from(f.api.cache(), task => task.id), ['local']);
});

test('organization loading, verified empty and unavailable states stay distinct across replies', async () => {
  const f = fixture();
  f.api.loadOrgTasks();
  assert.equal(f.api.orgTaskStatus(), 'loading');
  f.api.loadOrgTasks();
  f.requests[1].resolve({ ok: true });
  await turn();
  assert.equal(f.api.orgTaskStatus(), 'unavailable');
  f.respond(0, []);
  await turn();
  assert.equal(f.api.orgTaskStatus(), 'unavailable', 'a superseded read does not replace the current state');
  f.api.loadOrgTasks();
  f.respond(2, []);
  await turn();
  assert.equal(f.api.orgTaskStatus(), 'ready');
});

test('actual snapshot loader preserves a local real-time terminal update received after its read began', async () => {
  const f = fixture(); f.api.onTaskSnapshot();
  f.api.recordTask({ id: 'local', botId: 'local', status: 'done', preview: 'actual delivery' }, true);
  f.respond(0, [{ id: 'local', botId: 'local', status: 'running' }, nodeTask()]); await turn();
  const local = f.api.cache().find(task => task.id === 'local');
  assert.equal(local.status, 'done'); assert.equal(local.preview, 'actual delivery');
});

test('actual recordTask rejects a readonly card after the Bot is rebound during a pending read', async () => {
  const f = fixture(), pending = f.api.loadTasks('worker');
  f.state.bots[0].nodeHostId = 'other_host';
  f.respond(0, [nodeTask()]); await pending;
  assert.equal(f.api.cache().length, 0);
  f.api.recordTask(nodeTask()); assert.equal(f.api.cache().length, 0);
});
