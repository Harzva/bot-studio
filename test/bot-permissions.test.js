'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { effectiveBotPermissions, revisionOf, nextPermissionRevision } = require('../src/bot-permissions');
const { DesktopTools } = require('../src/desktop-tools');
const { Store } = require('../src/store');
const { ToolHistory } = require('../src/tool-history');
const { getTool, invalidArgs, runToolLoop, summarizeCall } = require('../src/tools');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bot-permissions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { primaryBotId: 'brain', bots: [
    { id: 'brain', name: '主 Bot', model: 'main-model', toolsEnabled: false, containerEnabled: false, permissionRevision: 0 },
    { id: 'worker', name: '普通 Bot', model: 'worker-model', harness: 'legacy', toolsEnabled: false, containerEnabled: false, permissionRevision: 0 }
  ] };
  const store = new Store(dir);
  assert.equal(store.save(state).ok, true);
  let writes = 0, changed = 0;
  const save = store.save.bind(store);
  store.save = value => { writes++; return save(value); };
  const resourceCalls = [];
  const screens = Object.fromEntries(['navigate', 'capture', 'act'].map(name => [name, async (...args) => {
    resourceCalls.push({ name, args }); return { ok: true, botId: args[0], generation: 1, inputRevision: 0 };
  }]));
  const runtime = new DesktopTools({ getState: () => state, store, screens,
    board: { list: () => [], enqueue() { resourceCalls.push({ name: 'enqueue' }); } },
    createContainer() { resourceCalls.push({ name: 'createContainer' }); },
    changed() { changed++; } });
  const admin = runtime.depsFor('brain', new Map(), new Set());
  return { dir, state, store, runtime, admin, resourceCalls, writes: () => writes, changes: () => changed };
}

function request(name, args, id = 'permission_call') {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

async function runAudited(f, decision, args, runId) {
  const history = new ToolHistory(f.dir);
  history.begin({ id: runId, botId: 'brain', model: 'local-fixture' });
  const replies = [{ message: { role: 'assistant', content: '', tool_calls: [request('bots_update', args)] } },
    { message: { role: 'assistant', content: '已核查本次权限操作。' } }];
  const approvals = [];
  const result = await runToolLoop({ messages: [{ role: 'user', content: '更新子 Bot 权限。' }],
    callModel: async () => { assert(replies.length); return replies.shift(); }, deps: f.admin,
    approve: async item => { approvals.push(item); return { ok: decision, approvalId: runId + '_approval' }; },
    onEvent: event => history.record({ ...event, botId: 'brain', runId }) });
  history.finish(runId, { status: 'done', stop: result.stop });
  return { result, approvals, history: new ToolHistory(f.dir) };
}

test('primary role grants supported permissions, follows the actual identity and never writes permanent grants', () => {
  const state = { primaryBotId: 'first', bots: [{ id: 'first', containerEnabled: false, toolsEnabled: false },
    { id: 'second', name: 'HarvisBrain', primary: true, toolsEnabled: false }] };
  const original = JSON.stringify(state.bots);
  assert.deepEqual(effectiveBotPermissions(state, 'first'), { manageBots: true, container: true, screen: true, desktop: false });
  assert.deepEqual(effectiveBotPermissions(state, state.bots[1]), { manageBots: false, container: false, screen: false, desktop: false });
  state.primaryBotId = 'second';
  assert.deepEqual(effectiveBotPermissions(state, 'first'), { manageBots: false, container: false, screen: false, desktop: false });
  assert.deepEqual(effectiveBotPermissions(state, 'second'), { manageBots: true, container: true, screen: true, desktop: false });
  assert.equal(JSON.stringify(state.bots), original);
});

test('missing, ambiguous and spoofed primary identity cannot grant administration or container access', () => {
  const state = { bots: [{ id: 'worker', primary: true, containerEnabled: 'true', toolsEnabled: 1 }] };
  const denied = { manageBots: false, container: false, screen: false, desktop: false };
  assert.deepEqual(effectiveBotPermissions(state, 'worker'), denied);
  assert.deepEqual(effectiveBotPermissions(state, { id: 'worker', containerEnabled: true, toolsEnabled: true }), denied);
  assert.deepEqual(effectiveBotPermissions(state, 'missing'), denied);
  assert.deepEqual(effectiveBotPermissions(state, '__proto__'), denied);
  state.primaryBotId = 'worker'; state.bots.push({ id: 'worker' });
  assert.deepEqual(effectiveBotPermissions(state, 'worker'), denied);
});

test('ordinary screen and container permissions remain separate, strictly boolean grants', () => {
  const state = { primaryBotId: 'brain', bots: [{ id: 'brain' }, { id: 'worker', toolsEnabled: true }] };
  assert.deepEqual(effectiveBotPermissions(state, 'worker'), { manageBots: false, container: false, screen: true, desktop: false });
  state.bots[1].toolsEnabled = false; state.bots[1].containerEnabled = true;
  assert.deepEqual(effectiveBotPermissions(state, 'worker'), { manageBots: false, container: true, screen: false, desktop: false });
});

test('permission revisions are bounded safe integers and exhausted counters reject further edits', () => {
  for (const value of [undefined, -1, 1.2, '4', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(revisionOf({ permissionRevision: value }), 0);
  }
  assert.equal(nextPermissionRevision({ permissionRevision: 4 }), 5);
  assert.throws(() => nextPermissionRevision({ permissionRevision: Number.MAX_SAFE_INTEGER }), { code: 'PERMISSION_REVISION_EXHAUSTED' });
});

test('creating a Bot defaults grants off and persists identity without allocating execution resources', async t => {
  const f = fixture(t);
  const created = await f.admin.createBot({ name: '资料 Bot' });
  assert.equal(created.toolsEnabled, false); assert.equal(created.containerEnabled, false); assert.equal(created.permissionRevision, 0);
  assert.deepEqual(created.permissions, { manageBots: false, container: false, screen: false, desktop: false });
  const persisted = new Store(f.dir).load().bots.find(bot => bot.id === created.id);
  assert.equal(persisted.containerEnabled, false); assert.equal(persisted.permissionRevision, 0);
  assert.equal(persisted.permissions, undefined, 'effective role metadata must not become a persisted grant');
  assert.equal(f.writes(), 1); assert.deepEqual(f.resourceCalls, []);
});

test('explicit creation grants are saved without inheriting parent privileges or starting environments', async t => {
  const f = fixture(t);
  const created = await f.admin.createBot({ name: '有授权 Bot', containerEnabled: true, toolsEnabled: true });
  assert.deepEqual(created.permissions, { manageBots: false, container: true, screen: true, desktop: false });
  assert.equal(created.model, 'main-model'); assert.equal(created.permissionRevision, 0);
  assert.equal(new Store(f.dir).load().bots.find(bot => bot.id === created.id).containerEnabled, true);
  assert.deepEqual(f.resourceCalls, []);
});

test('create and update reject strings, numbers, null and objects as permission flags before changing owned state', async t => {
  const f = fixture(t), original = JSON.stringify(f.state);
  for (const value of ['false', 0, 1, null, {}]) {
    for (const key of ['containerEnabled', 'toolsEnabled']) {
      await assert.rejects(f.admin.createBot({ name: 'invalid', [key]: value }), { code: 'BAD_ARGS' });
      assert.throws(() => f.admin.updateBot('worker', { name: 'must not mutate', [key]: value }), { code: 'BAD_ARGS' });
    }
  }
  assert.equal(JSON.stringify(f.state), original); assert.equal(f.writes(), 0); assert.deepEqual(f.resourceCalls, []);
});

test('primary can grant and revoke supported permissions, changing one revision per committed update', t => {
  const f = fixture(t), worker = f.state.bots[1];
  const enabled = f.admin.updateBot('worker', { containerEnabled: true, toolsEnabled: true });
  assert.equal(enabled.permissionRevision, 1); assert.deepEqual(enabled.permissions, { manageBots: false, container: true, screen: true, desktop: false });
  assert.equal(f.admin.updateBot('worker', { containerEnabled: true, toolsEnabled: true }).permissionRevision, 1);
  const disabled = f.admin.updateBot('worker', { containerEnabled: false, toolsEnabled: false });
  assert.equal(disabled.permissionRevision, 2); assert.deepEqual(disabled.permissions, { manageBots: false, container: false, screen: false, desktop: false });
  assert.equal(worker.model, 'worker-model'); assert.equal(worker.harness, 'legacy');
  assert.equal(new Store(f.dir).load().bots[1].permissionRevision, 2); assert.deepEqual(f.resourceCalls, []);
});

test('failed permission writes roll back all flags, text and revision; failed creation leaves no runtime Bot', async t => {
  const f = fixture(t), original = JSON.stringify(f.state), persisted = fs.readFileSync(f.store.file, 'utf8');
  f.store.save = () => ({ ok: false, message: 'owned persistence failure' });
  assert.throws(() => f.admin.updateBot('worker', { name: 'changed', containerEnabled: true, toolsEnabled: true }), /owned persistence failure/);
  assert.equal(JSON.stringify(f.state), original);
  await assert.rejects(f.admin.createBot({ name: 'must not remain', containerEnabled: true }), /owned persistence failure/);
  assert.equal(JSON.stringify(f.state), original); assert.equal(fs.readFileSync(f.store.file, 'utf8'), persisted);
  assert.deepEqual(f.resourceCalls, []);
});

test('ordinary Bots and a former primary cannot edit permissions, even their own', async t => {
  const f = fixture(t), worker = f.runtime.depsFor('worker', new Map(), new Set());
  assert.throws(() => worker.updateBot('worker', { containerEnabled: true }), { code: 'SCOPE_DENIED' });
  await assert.rejects(worker.createBot({ name: 'unauthorized', containerEnabled: true }), { code: 'SCOPE_DENIED' });
  f.runtime.setPrimary('worker');
  assert.throws(() => f.admin.updateBot('brain', { containerEnabled: true }), { code: 'SCOPE_DENIED' });
  assert.deepEqual(f.runtime.depsFor('worker', new Map(), new Set()).getBot('brain').permissions,
    { manageBots: false, container: false, screen: false, desktop: false });
  assert.equal(f.state.bots[0].containerEnabled, false);
});

test('screen acquisition checks the target grant before resource calls and after later revocation', async t => {
  const f = fixture(t), worker = f.runtime.depsFor('worker', new Map(), new Set());
  await assert.rejects(worker.screenOpen('worker', 'https://owned.test', {}), { code: 'SCREEN_PERMISSION_DENIED' });
  await assert.rejects(f.admin.screenOpen('worker', 'https://owned.test', {}), { code: 'SCREEN_PERMISSION_DENIED' });
  assert.deepEqual(f.resourceCalls, []);
  f.admin.updateBot('worker', { toolsEnabled: true });
  await worker.screenOpen('worker', 'https://owned.test', {});
  assert.equal(f.resourceCalls.length, 1);
  f.admin.updateBot('worker', { toolsEnabled: false });
  await assert.rejects(worker.screenCapture('worker', {}), { code: 'SCREEN_PERMISSION_DENIED' });
  assert.equal(f.resourceCalls.length, 1);
});

test('list/get distinguish effective role permissions, stored switches and unavailable container backend', async t => {
  const f = fixture(t), bots = await getTool('bots_list').run({}, f.admin);
  assert.equal(bots[0].permissions.container, true); assert.equal(bots[0].containerEnabled, false);
  assert.equal(bots[0].toolsEnabled, false); assert.deepEqual(bots[0].capabilities, ['text']);
  assert.equal(bots[0].containerBackend, 'unavailable');
  assert.equal(bots[1].permissions.container, false);
  assert.equal(f.admin.getBot('brain').permissions.manageBots, true);
  assert.equal(f.state.bots[0].permissions, undefined);
});

test('permission tool schemas and summaries expose grants and reject non-boolean values before approval', async t => {
  const f = fixture(t);
  for (const name of ['bots_create', 'bots_update']) {
    const args = name === 'bots_create' ? { name: 'invalid', containerEnabled: 'true' } : { botId: 'worker', toolsEnabled: 1 };
    assert.match(invalidArgs(getTool(name), args), /布尔/);
    let approved = 0;
    const replies = [{ message: { role: 'assistant', content: '', tool_calls: [request(name, args)] } },
      { message: { role: 'assistant', content: '参数有误。' } }];
    const result = await runToolLoop({ messages: [{ role: 'user', content: 'test' }], deps: f.admin,
      callModel: async () => replies.shift(), approve: async () => { approved++; return true; } });
    assert.equal(approved, 0); assert.equal(result.calls[0].code, 'BAD_ARGS');
  }
  assert.match(summarizeCall('bots_create', { name: 'worker', containerEnabled: true }), /开启容器权限/);
  assert.match(summarizeCall('bots_update', { botId: 'worker', toolsEnabled: false }), /关闭工具与屏幕权限/);
  assert.equal(f.writes(), 0);
});

test('denied and allowed permission edits use the real tool loop and persist auditable decisions', async t => {
  const f = fixture(t), original = JSON.stringify(f.state);
  const denied = await runAudited(f, false, { botId: 'worker', containerEnabled: true }, 'denied_permission');
  assert.equal(denied.result.calls[0].code, 'DENIED'); assert.equal(f.writes(), 0); assert.equal(JSON.stringify(f.state), original);
  assert.equal(denied.approvals.length, 1); assert.equal(denied.approvals[0].args.containerEnabled, true);
  const deniedEvents = denied.history.data.events.filter(event => event.runId === 'denied_permission');
  assert(deniedEvents.some(event => event.type === 'approval' && event.ok === false));
  assert(deniedEvents.some(event => event.type === 'denied' && event.name === 'bots_update'));
  assert(deniedEvents.some(event => event.type === 'call' && event.args.containerEnabled === true));
  const allowed = await runAudited(f, true, { botId: 'worker', containerEnabled: true }, 'allowed_permission');
  assert.equal(allowed.result.calls[0].ok, true); assert.equal(f.writes(), 1); assert.equal(f.state.bots[1].permissionRevision, 1);
  assert(allowed.history.data.events.some(event => event.runId === 'allowed_permission' && event.type === 'approval' && event.ok === true));
  assert(allowed.history.data.events.some(event => event.runId === 'allowed_permission' && event.type === 'result' && event.ok === true));
  assert.deepEqual(f.resourceCalls, []);
});

test('notification failure after a committed grant returns success and keeps disk, memory and revision consistent', async t => {
  const f = fixture(t);
  f.runtime.changed = () => { throw new Error('private notification payload must not leak'); };
  const audited = await runAudited(f, true, { botId: 'worker', containerEnabled: true }, 'committed_permission');
  assert.equal(audited.result.calls[0].ok, true); assert.equal(f.writes(), 1);
  const bot = f.admin.getBot('worker'), persisted = new Store(f.dir).load().bots[1];
  assert.equal(bot.containerEnabled, true); assert.equal(bot.permissionRevision, 1);
  assert.equal(persisted.containerEnabled, true); assert.equal(persisted.permissionRevision, 1);
  const receipt = f.admin.updateBot('worker', { containerEnabled: true });
  assert.equal(receipt.ok, true); assert.match(receipt.warning, /已保存/); assert(!receipt.warning.includes('private'));
  assert.equal(receipt.permissionRevision, 1, 'reading committed state must not issue another grant');
  f.runtime.changed = () => {};
  assert.equal(f.admin.updateBot('worker', { name: 'unchanged grant' }).warning, undefined);
  const created = await f.admin.createBot({ name: 'notification-independent', containerEnabled: false });
  assert.equal(created.warning, undefined);
});

test('notification failure after creating a Bot keeps the committed identity and a safe success warning', async t => {
  const f = fixture(t);
  f.runtime.changed = () => { throw new Error('private notification details'); };
  const created = await f.admin.createBot({ name: 'saved identity', containerEnabled: true });
  assert.match(created.warning, /已保存/); assert(!created.warning.includes('private'));
  assert(f.state.bots.some(bot => bot.id === created.id));
  assert(new Store(f.dir).load().bots.some(bot => bot.id === created.id));
  assert.equal(f.writes(), 1); assert.deepEqual(f.resourceCalls, []);
});
