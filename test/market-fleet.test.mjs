import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { MarketFleetService } = require(process.env.OPENBOT_MARKET_SERVICE_TEST_MODULE || '../src/market-fleet-service');
const { normalizeMarketInstalled, pruneMarketInstalled } = require(process.env.OPENBOT_MARKET_INSTALLED_TEST_MODULE || '../src/market-installed');
const { Store } = require(process.env.OPENBOT_MARKET_STORE_TEST_MODULE || '../src/store');
const { readClassSettings } = require('../src/bot-settings-state');
const { normalizeBotSettings } = require('../src/workspace-bot-instance');
const { validBotId } = require('../src/persistence');
const { normalizePrimary } = require('../src/desktop-tools');
const { effectiveBotPermissions } = require('../src/bot-permissions');
const fleet = require('../src/fleet');
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const marketRoot = process.env.OPENBOT_MARKET_TEST_ROOT || path.join(repo, 'vendor', 'fleet-market');
const copy = value => JSON.parse(JSON.stringify(value));
const item = 'openbot/code-reviewer';
function bot(id = 'brain') {
  return { id, name: id, persona: 'ORIGINAL_PERSONA', toolsEnabled: true, containerEnabled: true,
    messages: [{ id: 'kept-message', role: 'user', text: 'PRIVATE_MESSAGE' }],
    memory: { profile: 'PRIVATE_MEMORY', journal: [] }, files: [{ id: 'file', name: 'kept.txt', content: 'PRIVATE_FILE' }],
    channels: { telegram: { connected: false } }, skills: [], permissionRevision: 9 };
}
function fixture(t, { root = marketRoot, now, appVersion = '0.10.10', bots = [bot()] } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-fleet-market-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new Store(home);
  let state = { bots, activeId: bots[0]?.id || null, primaryBotId: bots[0]?.id || null, ownerSettingsRevision: 0,
    shared: { files: [], skills: [] }, marketInstalled: [] };
  assert.equal(store.save(state).ok, true);
  state = store.load();
  let writable = true, allowed = true, commits = 0;
  const service = () => new MarketFleetService({ root, home, appVersion, ...(now ? { now } : {}),
    getState: () => state,
    assertAllowed: () => allowed ? undefined : { ok: false, code: 'MARKET_BUSY', message: 'Owned running task' },
    commitState(next) {
      if (!writable) return { ok: false, message: 'Owned disk failure' };
      const result = store.save(next);
      if (result.ok) { state = store.load(); commits++; }
      return result;
    } });
  return { home, store, service,
    get state() { return state; }, set state(value) { state = value; },
    get commits() { return commits; },
    set writable(value) { writable = value; }, set allowed(value) { allowed = value; },
    restart() { state = store.load(); return service(); } };
}
function catalogueCopy(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-fleet-catalogue-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  fs.cpSync(marketRoot, temp, { recursive: true });
  return temp;
}
function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n'); }
function fileList(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort();
}

test('list/plan use the signed local catalogue without writing state/cache or making network requests', async t => {
  const f = fixture(t), service = f.service(), before = fs.readFileSync(f.store.file), files = fileList(f.home);
  const previousFetch = globalThis.fetch; let fetches = 0;
  globalThis.fetch = async () => { fetches++; throw Error('network forbidden'); };
  t.after(() => { globalThis.fetch = previousFetch; });
  const list = await service.list();
  assert.equal(list.ok, true); assert.equal(list.entries.length, 28);
  assert.equal(list.entries.reduce((sum, entry) => sum + entry.versions.length, 0), 29);
  const plan = await service.plan({ id: 'openbot/bookkeeper' });
  assert.equal(plan.ok, true); assert.equal(plan.bots.length, 1);
  assert.equal(fetches, 0); assert.equal(f.commits, 0);
  assert.deepEqual(fs.readFileSync(f.store.file), before); assert.deepEqual(fileList(f.home), files);
});

test('real Fleet install atomically persists record and actual collision-renamed Bot with default-off permissions', async t => {
  const prior = bot('code-reviewer'), f = fixture(t, { bots: [bot(), prior] });
  const original = copy(f.state.bots);
  const out = await f.service().install({ id: item, version: '1.0.0' });
  assert.equal(out.ok, true, out.message); assert.equal(out.record.version, '1.0.0');
  assert.equal(out.record.declaredPermissions.tools, true);
  assert.equal(f.state.bots.length, 3);
  const installedId = out.record.bots[0].botId;
  assert.notEqual(installedId, 'code-reviewer');
  const added = f.state.bots.find(bot => bot.id === installedId);
  assert(added); assert.equal(added.toolsEnabled, false); assert.equal(added.containerEnabled, false);
  assert.deepEqual(effectiveBotPermissions(f.state, installedId), { manageBots: false, container: false, screen: false, desktop: false });
  assert(added.skills.length > 0);
  added.skills.forEach(skill => assert(validBotId(skill.id), skill.id));
  assert.deepEqual(normalizeBotSettings({ skills: added.skills }, { partial: true }).skills, added.skills);
  assert.deepEqual(readClassSettings(f.state, installedId).profile.skills, added.skills);
  assert.deepEqual(f.state.bots.slice(0, 2), original); assert.equal(f.state.primaryBotId, 'brain');
  assert.equal(f.state.ownerSettingsRevision, 1);
  assert.equal(added.settingsRevision, 0);
  const restarted = await f.restart().list();
  assert.deepEqual(restarted.installed, [out.record]);
  assert.equal(f.state.bots.find(bot => bot.id === installedId).persona, added.persona);
});

test('market install requires an existing primary before the real host can implicitly grant a new Bot its role', async t => {
  for (const [label, bots, primaryBotId] of [
    ['empty', [], null],
    ['missing', [bot()], 'missing'],
    ['unconfigured', [bot()], null]
  ]) {
    await t.test(label, async t => {
      const f = fixture(t, { bots });
      // Preserve the exact uninitialized/invalid state. Store.save normally
      // falls back to the first Bot, just as the real host's import adapter
      // calls normalizePrimary; neither fallback is authority from a market.
      f.state.primaryBotId = primaryBotId;
      writeJson(f.store.file, f.state);
      const before = copy(f.state), diskBefore = fs.readFileSync(f.store.file);
      let commits = 0;
      const service = new MarketFleetService({ root: marketRoot, home: f.home, appVersion: '0.10.10',
        getState: () => f.state,
        commitState(next) {
          commits++;
          normalizePrimary(next);
          const result = f.store.save(next);
          if (result.ok) f.state = f.store.load();
          return result;
        } });
      const out = await service.install({ id: item, version: '1.0.0' });
      const added = f.state.bots.filter(value => !before.bots.some(previous => previous.id === value.id));
      assert(added.every(value => Object.values(effectiveBotPermissions(f.state, value.id)).every(flag => flag === false)),
        'install must not silently grant the primary role, container or screen');
      assert.equal(out.ok, false);
      assert.equal(out.code, 'MARKET_INITIALIZATION_REQUIRED');
      assert.equal(commits, 0);
      assert.deepEqual(f.state, before);
      assert.deepEqual(fs.readFileSync(f.store.file), diskBefore);
    });
  }
});

test('repeat install and restart keep one record and one instance while times increments', async t => {
  const f = fixture(t), service = f.service();
  const one = await service.install({ id: item, version: '1.0.0' });
  const two = await f.restart().install({ id: item, version: '1.0.0' });
  assert.equal(one.ok, true); assert.equal(two.ok, true, two.message);
  assert.equal(two.alreadyInstalled, true); assert.equal(f.state.bots.length, 2);
  assert.equal(f.state.marketInstalled.length, 1); assert.equal(two.record.times, 2);
  assert.equal(two.record.bots[0].botId, one.record.bots[0].botId);
  assert.equal(f.state.ownerSettingsRevision, 2);
});

test('upgrade and rollback merge real signed templates while preserving local persona, private content and permissions', async t => {
  const f = fixture(t), service = f.service();
  assert.equal((await service.install({ id: item, version: '1.0.0' })).ok, true);
  const own = f.state.bots.at(-1);
  own.persona = 'USER_LOCAL_PERSONA'; own.messages = [{ id: 'local', role: 'user', text: 'MY_CHAT' }];
  own.memory = { profile: 'MY_MEMORY', journal: [{ ts: 1, text: 'MY_JOURNAL' }] };
  own.files = [{ id: 'private', name: 'private.txt', content: 'MY_BYTES' }];
  own.toolsEnabled = true; own.containerEnabled = true; own.permissionRevision = 3;
  own.skills[0].id = 'my_custom_skill_id';
  const preserved = copy(own);
  const up = await service.upgrade({ id: item, version: '1.1.0' });
  assert.equal(up.ok, true, up.message); assert.equal(up.version, '1.1.0');
  assert.equal(up.record.bots[0].botId, own.id);
  assert.equal(up.record.bots[0].templateVersion, '1.1.0');
  assert.equal(f.state.bots.at(-1).settingsRevision, 1);
  assert.notDeepEqual(f.state.bots.at(-1).skills, preserved.skills, 'new template skills actually apply');
  f.state.bots.at(-1).skills.forEach(skill => assert(validBotId(skill.id), skill.id));
  for (const skill of preserved.skills) {
    const updated = f.state.bots.at(-1).skills.find(value => value.name === skill.name);
    if (updated) assert.equal(updated.id, skill.id, 'existing desktop skill identity survives template merge');
  }
  assert.deepEqual(readClassSettings(f.state, own.id).profile.skills, f.state.bots.at(-1).skills);
  const down = await service.rollback({ id: item, version: '1.0.0' });
  assert.equal(down.ok, true, down.message); assert.equal(down.version, '1.0.0');
  assert.equal(f.state.bots.at(-1).settingsRevision, 2);
  const saved = f.restart();
  for (const key of ['id', 'persona', 'messages', 'files', 'toolsEnabled', 'containerEnabled', 'permissionRevision']) {
    assert.deepEqual(f.state.bots.at(-1)[key], preserved[key], key);
  }
  const memory=f.state.bots.at(-1).memory;
  assert.equal(memory.profile,preserved.memory.profile);assert.deepEqual(memory.journal,preserved.memory.journal);
  assert.equal(memory._personal.schema,1);assert(Number.isSafeInteger(memory._personal.revision)&&memory._personal.revision>=1);
  const records=memory._personal.state.records;assert.deepEqual(records.map(r=>r.text).sort(),['MY_JOURNAL','MY_MEMORY']);
  for(const record of records){assert.equal(record.ownerBotId,own.id);assert.equal(record.kind,'bot');assert.equal(record.orgSpaceId,null);assert.equal(record.allowedOrgSpaceIds,null);assert.deepEqual(record.sourceRefs,[]);assert.equal(record.version,1);assert.deepEqual(record.readerBotIds,[own.id]);assert.deepEqual(record.writerBotIds,[own.id]);assert.equal(record.deleted,false);}
  assert.deepEqual(memory._personal.layout.map(row=>row.id).sort(),records.map(row=>row.id).sort());
  assert.deepEqual(memory._personal.layout.map(row=>row.section).sort(),['journal','profile']);
  assert.equal((await saved.list()).installed[0].version, '1.0.0');
  assert.equal(f.state.marketInstalled[0].times, 1);
});

test('installing a different version updates the recorded instance without duplicating it', async t => {
  const f = fixture(t), service = f.service();
  const first = await service.install({ id: item, version: '1.0.0' });
  const second = await service.install({ id: item, version: '1.1.0' });
  assert.equal(second.ok, true, second.message); assert.equal(second.version, '1.1.0');
  assert.equal(second.record.times, 2); assert.equal(f.state.bots.length, 2);
  assert.equal(second.record.bots[0].botId, first.record.bots[0].botId);
});

test('missing recorded Bot rejects duplicate install, upgrade and rollback without guessing identities', async t => {
  const f = fixture(t), service = f.service();
  await service.install({ id: item, version: '1.0.0' });
  f.state.bots.pop(); const original = copy(f.state), writes = f.commits;
  for (const method of ['install', 'upgrade', 'rollback']) {
    const out = await service[method]({ id: item, version: '1.0.0' });
    assert.equal(out.ok, false); assert.equal(out.code, 'MARKET_BOT_MISSING');
    assert.deepEqual(f.state, original); assert.equal(f.commits, writes);
  }
});

test('write failure commits neither installed record nor Bot and retry does not duplicate', async t => {
  const f = fixture(t), service = f.service(), original = fs.readFileSync(f.store.file);
  f.writable = false;
  const failed = await service.install({ id: item, version: '1.0.0' });
  assert.equal(failed.ok, false); assert.equal(failed.code, 'MARKET_COMMIT_FAILED');
  assert.equal(f.state.bots.length, 1); assert.deepEqual(f.state.marketInstalled, []);
  assert.deepEqual(fs.readFileSync(f.store.file), original);
  f.writable = true;
  assert.equal((await service.install({ id: item, version: '1.0.0' })).ok, true);
  assert.equal(f.state.bots.length, 2); assert.equal(f.commits, 1);
});

test('async planning cannot overwrite a concurrent owner state change', async t => {
  const f = fixture(t), service = f.service();
  const originalBuild = service.build.bind(service);
  service.build = async (...args) => {
    const plan = await originalBuild(...args);
    f.state.bots[0].persona = 'CONCURRENT_OWNER_EDIT';
    return plan;
  };
  const out = await service.install({ id: item, version: '1.0.0' });
  assert.equal(out.ok, false); assert.equal(out.code, 'MARKET_STATE_CHANGED');
  assert.equal(f.state.bots[0].persona, 'CONCURRENT_OWNER_EDIT');
  assert.equal(f.state.bots.length, 1); assert.deepEqual(f.state.marketInstalled, []); assert.equal(f.commits, 0);
});

test('queued duplicate writes serialize and late busy host check prevents a commit', async t => {
  const f = fixture(t), service = f.service();
  const results = await Promise.all([service.install({ id: item, version: '1.0.0' }), service.install({ id: item, version: '1.0.0' })]);
  assert(results.every(out => out.ok)); assert.equal(f.state.bots.length, 2); assert.equal(f.state.marketInstalled[0].times, 2);
  const second = fixture(t), blocked = second.service(), build = blocked.build.bind(blocked);
  blocked.build = async (...args) => { const result = await build(...args); second.allowed = false; return result; };
  const rejected = await blocked.install({ id: item, version: '1.0.0' });
  assert.equal(rejected.code, 'MARKET_BUSY'); assert.equal(second.commits, 0);
  blocked.assertAllowed = () => { throw Object.assign(new Error('Trusted host busy reason'), { code: 'MARKET_BUSY' }); };
  assert.deepEqual(await blocked.install({ id: item }), { ok: false, code: 'MARKET_BUSY', message: 'Trusted host busy reason' });
});

test('manifest tampering is rejected on a warm service without trusting a prior successful load', async t => {
  const root = catalogueCopy(t), f = fixture(t, { root }), service = f.service();
  assert.equal((await service.install({ id: item, version: '1.0.0' })).ok, true);
  const file = path.join(root, 'templates', 'code-reviewer', '1.0.0.json');
  const doc = JSON.parse(fs.readFileSync(file)); doc.bot.persona = 'TAMPERED';
  writeJson(file, doc);
  const original = copy(f.state), out = await service.install({ id: item, version: '1.0.0' });
  assert.equal(out.ok, false); assert.match(out.message, /摘要|内容/);
  assert.deepEqual(f.state, original); assert.equal(f.commits, 1);
});

test('catalogue and pinned-key tampering and expiry fail closed', async t => {
  const root = catalogueCopy(t), f = fixture(t, { root }), service = f.service();
  const index = path.join(root, 'registry', 'index.json'), bytes = fs.readFileSync(index);
  const doc = JSON.parse(bytes); doc.name = 'forged'; writeJson(index, doc);
  assert.equal((await service.install({ id: item })).code, 'MARKET_TRUST_INVALID'); assert.equal(f.commits, 0);
  fs.writeFileSync(index, bytes);
  const key = path.join(root, 'keys', 'official.public.json'), keyBytes = fs.readFileSync(key);
  writeJson(key, { alg: 'ed25519', keyId: 'attacker', publicKey: 'attacker' });
  assert.equal((await service.plan({ id: item })).code, 'MARKET_TRUST_INVALID');
  fs.writeFileSync(key, keyBytes);
  const expired = fixture(t, { root, now: () => Date.parse(JSON.parse(bytes).issued.expires) + 1 });
  assert.equal((await expired.service().install({ id: item })).code, 'MARKET_CATALOGUE_EXPIRED');
  assert.equal(expired.commits, 0);
});

test('exact unavailable versions, incompatible app, connectors and request-injected roots never install', async t => {
  const f = fixture(t), service = f.service();
  for (const input of [{ id: item, version: '9.9.9' }, { id: item, version: '^1.0.0' }, { id: item, root: '/tmp' },
    { id: item, url: 'https://example.invalid' }, { id: 'openbot/notion' }]) {
    const out = await service.install(input);
    assert.equal(out.ok, false, JSON.stringify(input));
  }
  const older = fixture(t, { appVersion: '0.0.1' });
  assert.equal((await older.service().install({ id: item, version: '1.0.0' })).ok, false);
  assert.equal(f.commits, 0); assert.equal(older.commits, 0);
});

test('ledger normalizer rejects arbitrary data, duplicate identities and malformed records', async t => {
  const f = fixture(t); const out = await f.service().install({ id: item });
  assert.equal(out.ok, true);
  const record = out.record;
  for (const records of [[{ ...record, token: 'DO_NOT_PERSIST' }], [{ ...record, credentialRef: 'arbitrary' }],
    [record, record], [{ ...record, bots: [...record.bots, record.bots[0]] }],
    [{ ...record, declaredPermissions: { tools: true, token: 'DO_NOT_PERSIST' } }],
    [{ ...record, times: 0 }], [{ ...record, version: 'invalid' }]]) {
    assert.throws(() => normalizeMarketInstalled(records), { code: 'MARKET_RECORD_INVALID' });
    assert.equal(f.store.save({ ...f.state, marketInstalled: records }).ok, false);
    assert.equal(fs.readFileSync(f.store.file, 'utf8').includes('DO_NOT_PERSIST'), false);
  }
  assert.deepEqual(normalizeMarketInstalled(undefined), []);
});

test('bundle install binds every actual member and cache GC retains installed root/member versions', async t => {
  const f = fixture(t), service = f.service();
  const list = await service.list({ kind: 'bundle' });
  const out = await service.install({ id: list.entries[0].id });
  assert.equal(out.ok, true, out.message); assert(out.record.bots.length > 1);
  out.record.bots.forEach(member => assert(f.state.bots.some(bot => bot.id === member.botId)));
  const dir = path.join(f.home, 'market-cache', 'content'); fs.mkdirSync(dir, { recursive: true });
  const kept = [out.record, ...out.record.bots.map(member => ({ id: member.templateId, version: member.templateVersion }))];
  kept.forEach((entry, i) => writeJson(path.join(dir, 'keep-' + i + '.json'), { meta: { id: entry.id, version: entry.version, fetchedAt: 1 }, document: {} }));
  const evicted = path.join(dir, 'unused.json');
  writeJson(evicted, { meta: { id: 'openbot/unused', version: '1.0.0', fetchedAt: 0 }, document: {} });
  const preview = await service.cacheGc({ limitBytes: 0 });
  assert.equal(preview.ok, true, preview.message); assert.equal(preview.dryRun, true);
  assert.equal(preview.evicted.length, 1); assert(fs.existsSync(evicted));
  const applied = await service.cacheGc({ limitBytes: 0, dryRun: false });
  assert.equal(applied.ok, true); assert.equal(applied.evicted.length, 1); assert.equal(fs.existsSync(evicted), false);
  kept.forEach((_, i) => assert(fs.existsSync(path.join(dir, 'keep-' + i + '.json'))));
  assert.equal((await service.cacheGc({ dir: '/tmp', dryRun: false })).code, 'MARKET_REQUEST_INVALID');
});

test('cache GC refuses symlink traversal without removing the referenced file', async t => {
  const f = fixture(t), dir = path.join(f.home, 'market-cache', 'content');
  fs.mkdirSync(dir, { recursive: true });
  const outside = path.join(f.home, 'outside.json'); writeJson(outside, { meta: { id: 'test/x', version: '1.0.0' }, document: {} });
  fs.symlinkSync(outside, path.join(dir, 'linked.json'));
  const out = await f.service().cacheGc({ dryRun: false, limitBytes: 0 });
  assert.equal(out.code, 'MARKET_CACHE_INVALID'); assert(fs.existsSync(outside));
});

test('deleting an installed Bot revokes its ledger identity before ordinary Fleet reuses that ID', async t => {
  const f = fixture(t), service = f.service();
  const installed = await service.install({ id: item, version: '1.0.0' });
  assert.equal(installed.ok, true);
  const previousId = installed.record.bots[0].botId;
  assert.equal(f.store.save({ ...f.state, bots: f.state.bots.filter(value => value.id !== previousId) }).ok, true);
  f.state = f.store.load();
  const unrelated = { ...bot(previousId), name: 'Unrelated Fleet Bot', persona: 'UNRELATED_PERSONA', skills: [] };
  const imported = fleet.importBundle({ schema: 'openbot.fleet/1', app: 'OpenBot', mode: 'config',
    bots: [unrelated], shared: { files: [], skills: [] } }, f.state, { strategy: 'merge' });
  assert.equal(imported.ok, true); assert.equal(f.store.save(imported.state).ok, true);
  f.state = f.store.load();
  const before = copy(f.state);
  const updated = await service.upgrade({ id: item, version: '1.1.0' });
  assert.equal(updated.ok, false, 'an ordinary Fleet import cannot inherit a deleted market installation');
  assert.equal(updated.code, 'MARKET_NOT_INSTALLED');
  assert.deepEqual(f.state, before); assert.deepEqual(f.state.marketInstalled, []);
  assert.equal(f.state.bots.find(value => value.id === previousId).persona, 'UNRELATED_PERSONA');
  assert.deepEqual(f.state.bots.find(value => value.id === previousId).skills, []);
});

test('deleting one bundle member revokes the whole installation without deleting surviving members', async t => {
  const f = fixture(t), service = f.service();
  const installed = await service.install({ id: 'openbot/indie-launch', version: '1.0.0' });
  assert.equal(installed.ok, true); assert(installed.record.bots.length > 1);
  const removedId = installed.record.bots[0].botId;
  const next = { ...f.state, bots: f.state.bots.filter(value => value.id !== removedId) };
  const survivors = copy(next.bots);
  assert.equal(f.store.save(next).ok, true);
  f.state = f.store.load();
  assert.deepEqual(f.state.marketInstalled, []);
  assert.deepEqual(f.state.bots, survivors);
  assert.equal((await f.restart().upgrade({ id: installed.record.id })).code, 'MARKET_NOT_INSTALLED');
});

test('post-rename error after mode is sealed is recognized as committed and memory/ledger match durable state', async t => {
  const f = fixture(t), service = f.service(), originalRename = fs.renameSync;
  let failures = 0;
  // Permissions now precede the rename. Inject the ambiguous outcome at the
  // commit boundary and still require an exact read-back of the new ledger.
  fs.renameSync = (from, to, ...args) => {
    const result = originalRename(from, to, ...args);
    if (to === f.store.file) {
      failures++;
      throw Object.assign(new Error('Owned failure after successful rename'), { code: 'EIO' });
    }
    return result;
  };
  let installed;
  try { installed = await service.install({ id: item, version: '1.0.0' }); }
  finally { fs.renameSync = originalRename; }
  assert.equal(fs.statSync(f.store.file).mode & 0o777, 0o600);
  assert.equal(failures, 1);
  assert.equal(installed.ok, true, installed.message);
  const disk = f.store.load();
  assert.equal(disk.bots.length, 2); assert.equal(disk.marketInstalled.length, 1);
  assert.deepEqual(f.state, disk);
  assert.deepEqual(disk.marketInstalled[0], installed.record);
  assert.equal(f.state.ownerSettingsRevision, 1);
  const retry = await f.restart().install({ id: item, version: '1.0.0' });
  assert.equal(retry.ok, true); assert.equal(retry.alreadyInstalled, true);
  assert.equal(f.state.bots.length, 2); assert.equal(f.state.marketInstalled[0].times, 2);
});

test('pre-rename failure cannot turn an older on-disk state into successful installation', async t => {
  const f = fixture(t), service = f.service(), originalRename = fs.renameSync;
  const before = copy(f.state), diskBefore = fs.readFileSync(f.store.file);
  let failures = 0;
  fs.renameSync = (from, to, ...args) => {
    if (to === f.store.file) {
      failures++;
      throw Object.assign(new Error('Owned failure before rename'), { code: 'EIO' });
    }
    return originalRename(from, to, ...args);
  };
  let installed;
  try { installed = await service.install({ id: item, version: '1.0.0' }); }
  finally { fs.renameSync = originalRename; }
  assert.equal(failures, 1); assert.equal(installed.ok, false);
  assert.equal(installed.code, 'MARKET_COMMIT_FAILED'); assert.equal(f.commits, 0);
  assert.deepEqual(f.state, before); assert.deepEqual(fs.readFileSync(f.store.file), diskBefore);
});

test('actual main Store wrapper prunes retained host ledger in memory before a reused ID can be imported', async t => {
  const f = fixture(t);
  const installed = await f.service().install({ id: item, version: '1.0.0' });
  assert.equal(installed.ok, true); const previousId = installed.record.bots[0].botId;
  const source = fs.readFileSync(process.env.OPENBOT_MARKET_MAIN_TEST_SOURCE || path.join(repo, 'src/main-domains/window-lifecycle.js'), 'utf8');
  const start = source.indexOf('  const saveBotState = mainCtx.store.save.bind(mainCtx.store);');
  const end = source.indexOf('  mainCtx.agentPluginManager = await', start);
  assert(start >= 0 && end > start, 'production Store wrapper source boundaries exist');
  const context = vm.createContext({ profileWriteBlocked: false, currentState: copy(f.state),
    store: { save: f.store.save.bind(f.store) }, pruneMarketInstalled,
    settingsCommitContext: { assertCurrent() {}, current: () => null },
    assertOrgWorkspaceCompatibility() {}, app: { getPath: () => f.home } });
  context.mainCtx = context;
  vm.runInContext(source.slice(start, end), context);
  const next = { ...copy(context.currentState), bots: context.currentState.bots.filter(value => value.id !== previousId) };
  delete next.marketInstalled; // Older renderer/Fleet callers do not carry this host-owned field.
  assert.equal(context.store.save(next).ok, true);
  context.currentState = next;
  assert.deepEqual(context.currentState.marketInstalled, []);
  assert.deepEqual(f.store.load().marketInstalled, []);
  const imported = fleet.importBundle({ schema: 'openbot.fleet/1', app: 'OpenBot', mode: 'config',
    bots: [{ ...bot(previousId), name: 'Ordinary Fleet replacement', skills: [] }], shared: { files: [], skills: [] } },
  context.currentState, { strategy: 'merge' });
  assert.equal(imported.ok, true); assert.equal(context.store.save(imported.state).ok, true);
  context.currentState = imported.state; f.state = context.currentState;
  const before = copy(f.state);
  const response = await f.service().upgrade({ id: item, version: '1.1.0' });
  assert.equal(response.code, 'MARKET_NOT_INSTALLED'); assert.deepEqual(f.state, before);
});
