'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config } = require('../src/config');
const { ThreadExecutionProfiles } = require('../src/thread-execution-profiles');
const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'home-profiles-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = new Config(root);
  config.data = { apiKey: 'fixture-default-private', baseUrl: 'http://127.0.0.1:11234/v1', profiles: [
    { id: 'owned-api', name: 'Owned API', model: 'fixture-api-model', baseUrl: 'http://127.0.0.1:11235/v1', apiKey: 'fixture-profile-private' }] };
  const homes = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'].map((id, index) => {
    const home = path.join(root, 'home-' + index); fs.mkdirSync(home); const stat = fs.statSync(home);
    return { id, path: home, identity: `${stat.dev}:${stat.ino}`, label: 'Account ' + index };
  });
  const specs = { codex: { id: 'codex', cli: { bin: 'codex' }, appserver: { args: ['app-server'] } }, kimi: { id: 'kimi', acp: { args: ['acp'] } } };
  let source = async () => homes, appserver = true;
  const executorCatalog = { describe: id => ({ kind: 'native', name: id === 'agent:codex' ? 'Codex' : 'Kimi', transport: id === 'agent:codex' ? 'cli' : 'acp' }),
    list: async () => ({ executors: [{ kind: 'native', id: 'agent:codex', name: 'Codex', available: true }, { kind: 'native', id: 'agent:kimi', name: 'Kimi', available: true }] }),
    appServerAvailable: () => appserver };
  const profiles = new ThreadExecutionProfiles({ config, executorCatalog, agents: { getSpec: id => specs[id] }, getDefaultModel: () => 'fixture-default-model', getCodexHomes: () => source() });
  return { root, profiles, homes, specs, config, source: fn => { source = fn; }, appserver: value => { appserver = value; } };
}

test('catalog Home choices freeze id and directory identity into the thread and synthetic Bot without paths or secrets', async t => {
  const x = fixture(t), catalog = await x.profiles.catalog();
  assert.deepEqual(catalog.choices.filter(c => c.id.startsWith('codex-home:')).map(c => c.id), x.homes.map(h => 'codex-home:' + h.id));
  assert(catalog.choices.filter(c => c.id.startsWith('codex-home:')).every(c => c.available));
  const binding = x.profiles.bind({ executionChoice: 'codex-home:' + x.homes[0].id });
  assert.equal(binding.executorId, 'agent:codex'); assert.equal(binding.transport, 'appserver');
  assert.equal(binding.codexHomeId, x.homes[0].id); assert.equal(binding.codexHomeIdentity, x.homes[0].identity);
  const bot = x.profiles.resolve({ binding, thread: { id: 'thread-home-a' } });
  assert.equal(bot.id, 'thread_exec_thread-home-a'); assert.equal(bot.agent.id, 'codex'); assert.equal(bot.agent.transport, 'appserver');
  assert.equal(bot.agent.codexHomeId, binding.codexHomeId); assert.equal(bot.executorBinding.codexHomeId, binding.codexHomeId);
  assert.equal(bot.executorBinding.codexHomeIdentity, binding.codexHomeIdentity);
  for (const value of [catalog, binding, bot]) {
    assert(!JSON.stringify(value).includes(x.root)); assert(!JSON.stringify(value).includes('fixture-default-private')); assert(!JSON.stringify(value).includes('fixture-profile-private'));
  }
  x.homes[0].identity = '100:200'; x.homes[0].label = 'changed-after-fetch';
  assert.equal(x.profiles.choice(binding.choiceId).codexHomeIdentity, binding.codexHomeIdentity);
  assert.equal(x.profiles.resolve({ binding, thread: { id: 'thread-home-a' } }).executorBinding.codexHomeIdentity, binding.codexHomeIdentity);
});

test('project Codex new bindings use App Server while persisted CLI bindings remain compatible', async t => {
  const x = fixture(t), catalog = await x.profiles.catalog();
  assert.equal(catalog.choices.some(choice => choice.id === 'agent:codex'), false);
  const appServerChoice = catalog.choices.find(choice => choice.id === 'codex-appserver');
  assert.equal(appServerChoice.available, true);
  assert.equal(appServerChoice.label, 'Codex · App Server');

  for (const executionChoice of ['codex-appserver', 'agent:codex']) {
    const binding = x.profiles.bind({ executionChoice });
    assert.equal(binding.choiceId, 'codex-appserver');
    assert.equal(binding.executorId, 'agent:codex');
    assert.equal(binding.transport, 'appserver');
    assert.equal(x.profiles.resolve({ binding, thread: { id: 'new-' + executionChoice } }).agent.transport, 'appserver');
  }

  const legacy = { schema: 1, kind: 'thread-execution', choiceId: 'agent:codex', executorId: 'agent:codex',
    label: 'Codex CLI', providerSource: null, providerId: '', model: '', transport: 'cli', definitionDigest: sha(x.specs.codex) };
  const resolved = x.profiles.resolve({ binding: legacy, thread: { id: 'legacy-cli' } });
  assert.equal(resolved.agent.transport, 'cli');

  x.appserver(false); await x.profiles.catalog();
  assert.throws(() => x.profiles.bind({ executionChoice: 'agent:codex' }), { code: 'CODEX_APP_SERVER_UNAVAILABLE' });
  assert.throws(() => x.profiles.bind({ executionChoice: 'codex-appserver' }), { code: 'CODEX_APP_SERVER_UNAVAILABLE' });
  assert.equal(x.profiles.resolve({ binding: legacy, thread: { id: 'legacy-cli-after-appserver-loss' } }).agent.transport, 'cli');
});

test('missing Codex App Server adapter never falls back to a new CLI binding', async t => {
  const x = fixture(t);
  delete x.specs.codex.appserver;
  assert.throws(() => x.profiles.bind({ executionChoice: 'agent:codex' }), { code: 'UW_THREAD_EXECUTOR_INVALID' });
  assert.throws(() => x.profiles.bind({ executionChoice: 'codex-appserver' }), { code: 'UW_THREAD_EXECUTOR_INVALID' });
  const catalog = await x.profiles.catalog();
  assert.equal(catalog.choices.some(choice => choice.id === 'codex-appserver'), false);
  assert.equal(catalog.choices.some(choice => choice.id === 'agent:codex'), false);
});

test('catalog refresh keeps prior Home choices until one complete result atomically replaces them', async t => {
  const x = fixture(t); await x.profiles.catalog();
  const old = x.profiles.choice('codex-home:' + x.homes[0].id), pending = deferred();
  x.source(() => pending.promise); const refreshing = x.profiles.catalog();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(x.profiles.choice(old.choiceId), old);
  assert.throws(() => x.profiles.choice('codex-home:cccccccccccc'), { code: 'CODEX_HOME_UNAVAILABLE' });
  pending.resolve([{ ...x.homes[1], label: 'Refreshed B' }, { id: 'cccccccccccc', identity: '123:456', path: path.join(x.root, 'new-home'), label: 'Refreshed C' }]);
  const refreshed = await refreshing;
  assert.deepEqual(refreshed.choices.filter(c => c.id.startsWith('codex-home:')).map(c => c.id), ['codex-home:' + x.homes[1].id, 'codex-home:cccccccccccc']);
  assert.throws(() => x.profiles.choice(old.choiceId), { code: 'CODEX_HOME_UNAVAILABLE' });
  assert.equal(x.profiles.choice('codex-home:cccccccccccc').codexHomeIdentity, '123:456');
  // Existing thread authority remains pinned rather than silently selecting a
  // replacement from the newly refreshed picker.
  assert.equal(x.profiles.resolve({ binding: old, thread: { id: 'existing-thread' } }).executorBinding.codexHomeIdentity, old.codexHomeIdentity);
});

test('Home lookup rejection preserves API/native choices and disables selecting previously cached Homes', async t => {
  const x = fixture(t); await x.profiles.catalog();
  const old = x.profiles.bind({ executionChoice: 'codex-home:' + x.homes[0].id });
  x.source(async () => { throw Object.assign(new Error('fixture registry unavailable'), { code: 'CODEXHOME_UNAVAILABLE' }); });
  const result = await x.profiles.catalog();
  for (const id of ['default', 'api:owned-api', 'agent:kimi']) assert.equal(result.choices.find(c => c.id === id).available, true);
  assert.equal(result.choices.find(c => c.id === 'codex-homes-unavailable').available, false);
  assert.equal(result.choices.some(c => c.id.startsWith('codex-home:')), false);
  assert.throws(() => x.profiles.bind({ executionChoice: old.choiceId }), { code: 'CODEX_HOME_UNAVAILABLE' });
  assert.equal(x.profiles.bind({ executionChoice: 'api:owned-api' }).model, 'fixture-api-model');
  assert.equal(x.profiles.resolve({ binding: old, thread: { id: 'retained' } }).executorBinding.codexHomeId, old.codexHomeId);
});

test('changed Home identity affects new selections while retained threads keep their original identity', async t => {
  const x = fixture(t); await x.profiles.catalog();
  const old = x.profiles.bind({ executionChoice: 'codex-home:' + x.homes[0].id });
  fs.renameSync(x.homes[0].path, x.homes[0].path + '-old'); fs.mkdirSync(x.homes[0].path);
  const stat = fs.statSync(x.homes[0].path); const replacement = { ...x.homes[0], identity: `${stat.dev}:${stat.ino}` };
  x.source(async () => [replacement]); await x.profiles.catalog();
  const next = x.profiles.bind({ executionChoice: old.choiceId }); assert.notEqual(next.codexHomeIdentity, old.codexHomeIdentity);
  const previousBot = x.profiles.resolve({ binding: old, thread: { id: 'old-thread' } });
  assert.equal(previousBot.executorBinding.codexHomeIdentity, old.codexHomeIdentity);
  assert.equal(x.profiles.resolve({ binding: next, thread: { id: 'new-thread' } }).executorBinding.codexHomeIdentity, next.codexHomeIdentity);
});

test('Home rows reflect AppServer availability and malformed identities do not join picker', async t => {
  const x = fixture(t); x.appserver(false);
  x.source(async () => [x.homes[0], { ...x.homes[1], identity: 'invalid' }, { ...x.homes[1], id: 'not-an-id' }]);
  const result = await x.profiles.catalog(), homeRows = result.choices.filter(c => c.id.startsWith('codex-home:'));
  assert.equal(homeRows.length, 1); assert.equal(homeRows[0].available, false); assert.equal(typeof homeRows[0].reason, 'string');
  const good = x.profiles.choice(homeRows[0].id);
  assert.throws(() => x.profiles.resolve({ binding: { ...good, codexHomeIdentity: 'invalid' }, thread: { id: 'invalid' } }), { code: 'CODEX_HOME_INVALID' });
});

test('a late catalog result or failure cannot replace a more recent Home selection', async t => {
  const x = fixture(t);
  for (const failure of [false, true]) {
    const old = deferred();
    x.source(() => old.promise); const first = x.profiles.catalog();
    await new Promise(resolve => setImmediate(resolve));
    x.source(async () => [x.homes[1]]); await x.profiles.catalog();
    if (failure) old.reject(new Error('old request failed'));
    else old.resolve([x.homes[0]]);
    await first;
    assert.equal(x.profiles.choice('codex-home:' + x.homes[1].id).codexHomeIdentity, x.homes[1].identity);
    assert.throws(() => x.profiles.choice('codex-home:' + x.homes[0].id), { code: 'CODEX_HOME_UNAVAILABLE' });
  }
});
