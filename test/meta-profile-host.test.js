'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { readProfileFile, retainedRecords, reservedBotIds, assertDshProfilesExportable } = require('../src/meta-profile-host');
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-profile-host-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
test('profile file reader bounds data and rejects special files without waiting for a writer', t => {
  const home = fixture(t), file = path.join(home, 'profile.json');
  fs.writeFileSync(file, '{"ok":true}');
  assert.deepEqual(readProfileFile(file), { ok: true });
  const link = path.join(home, 'link.json'); fs.symlinkSync(file, link);
  assert.throws(() => readProfileFile(link), /有效 JSON/);
  const fifo = path.join(home, 'fifo'); execFileSync('mkfifo', [fifo]);
  const result = spawnSync(process.execPath, ['-e', 'try {require(process.argv[1]).readProfileFile(process.argv[2]);process.exit(1)}catch{process.exit(0)}',
    require.resolve('../src/meta-profile-host'), fifo], { timeout: 1500 });
  assert.equal(result.status, 0); assert.equal(result.error, undefined);
  fs.truncateSync(file, 16 * 1024 * 1024 + 1);
  assert.throws(() => readProfileFile(file), /16 MB/);
});
test('retained execution, channels and external targets reserve Bot identities', t => {
  const home = fixture(t); fs.mkdirSync(path.join(home, 'external'));
  fs.writeFileSync(path.join(home, 'tasks.json'), JSON.stringify([{ botId: 'desktop_old', status: 'done' }]));
  fs.writeFileSync(path.join(home, 'node-execution.json'), JSON.stringify({ tasks: [{ botId: 'node_old', status: 'queued' }] }));
  fs.writeFileSync(path.join(home, 'external/gateway.json'), JSON.stringify({ jobs: [], bindings: [{ target: { botId: 'external_old' } }] }));
  fs.writeFileSync(path.join(home, 'channels.json'), JSON.stringify({ bots: { channel_old: {} } }));
  fs.writeFileSync(path.join(home, 'tool-history.json'), JSON.stringify({ runs: [{ botId: 'audit_old', delegatorBotId: 'brain_old' }] }));
  fs.writeFileSync(path.join(home, 'agent-sessions.json'), JSON.stringify({ sessions: { 'desktop:acp_old': {}, 'telegram:acp_channel:42': {}, 'desktop:../bad': {} } }));
  const record = retainedRecords(home);
  assert.deepEqual(record.botIds.sort(), ['acp_old','acp_channel','audit_old','brain_old','channel_old','desktop_old','external_old','node_old'].sort());
  assert.equal(record.tasks.length, 2);
  assert.equal(record.tasks.find(task => task.botId === 'node_old').status, 'queued');
  fs.mkdirSync(path.join(home, 'spaces')); fs.mkdirSync(path.join(home, 'spaces/orphan'));
  assert.deepEqual(reservedBotIds(home, { secret_old: {} }, record.tasks).sort(), ['desktop_old','node_old','orphan','secret_old'].sort());
});
test('unreadable or symlinked retained records fail closed without disclosing content', t => {
  const home = fixture(t), file = path.join(home, 'node-execution.json');
  fs.writeFileSync(file, '{"PRIVATE_SENTINEL":');
  assert.throws(() => retainedRecords(home), error => /执行记录/.test(error.message) && !error.message.includes('PRIVATE_SENTINEL'));
  fs.unlinkSync(file); fs.symlinkSync(path.join(home, 'missing'), file);
  assert.throws(() => retainedRecords(home), /执行记录/);
});
test('retained records read sealed task ownership and reject a damaged envelope', async t => {
  const { prepareUnifiedProfile } = require('../src/unified-workspace-profile');
  const home = path.join(fs.realpathSync(fixture(t)), 'profile');
  fs.mkdirSync(home, { mode: 0o700 });
  const file = path.join(home, 'tasks.json');
  const task = { id: 'previous-task', botId: 'previous_bot', status: 'done' };
  fs.writeFileSync(file, JSON.stringify({ version: 1, tasks: [task] }), { mode: 0o600 });
  await prepareUnifiedProfile({ home, isBoundaryHeld: () => true, upgradeOwnerStores: true });
  assert.deepEqual(retainedRecords(home), { botIds: ['previous_bot'], tasks: [task] });
  const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
  envelope.payload.tasks[0].botId = 'changed_bot';
  fs.writeFileSync(file, JSON.stringify(envelope));
  assert.throws(() => retainedRecords(home), /无法安全检查现有执行记录/);
});

test('all valid direct DSH entries reserve identities without reading private data or following links', t => {
  const home = fixture(t), root = path.join(home, 'dsh'), outside = path.join(home, 'outside');
  fs.mkdirSync(path.join(root, 'orphan'), { recursive: true });
  fs.mkdirSync(path.join(root, 'orphan', 'nested_not_a_bot'));
  fs.mkdirSync(path.join(root, '.invalid-name'));
  fs.writeFileSync(path.join(root, 'orphan', 'profile.json'), 'PRIVATE_MALFORMED_PROFILE');
  fs.writeFileSync(path.join(root, 'file_only'), 'PRIVATE_FILE');
  fs.mkdirSync(path.join(outside, 'target_child_must_not_be_reserved'), { recursive: true });
  fs.symlinkSync(outside, path.join(root, 'linked'));
  fs.symlinkSync(path.join(home, 'missing'), path.join(root, 'dangling'));
  const read = t.mock.method(fs, 'readFileSync', () => { throw new Error('Private DSH contents must not be read'); });
  assert.deepEqual(reservedBotIds(home, {}, []).sort(), ['dangling', 'file_only', 'linked', 'orphan']);
  assert.equal(read.mock.callCount(), 0);
});

test('DSH roots that are files or symlinks fail closed, including dangling links', t => {
  const home = fixture(t), root = path.join(home, 'dsh'), outside = path.join(home, 'outside');
  const rejected = () => assert.throws(() => reservedBotIds(home, {}, []), error => /DSH/.test(error.message) && !error.message.includes(home));
  fs.writeFileSync(root, 'PRIVATE_FILE'); rejected(); fs.unlinkSync(root);
  fs.mkdirSync(outside); fs.symlinkSync(outside, root); rejected(); fs.unlinkSync(root);
  fs.symlinkSync(path.join(home, 'missing'), root); rejected();
});

test('unreadable or disappearing DSH roots fail closed after their existence is confirmed', t => {
  const home = fixture(t), root = path.join(home, 'dsh'); fs.mkdirSync(root);
  const readdir = fs.readdirSync;
  for (const code of ['EACCES', 'ENOENT']) {
    const mock = t.mock.method(fs, 'readdirSync', function (file, ...args) {
      if (file === root) throw Object.assign(new Error('PRIVATE_ROOT_DETAILS'), { code });
      return readdir.call(this, file, ...args);
    });
    assert.throws(() => reservedBotIds(home, {}, []), error => /DSH/.test(error.message) && !error.message.includes('PRIVATE_ROOT_DETAILS'));
    mock.mock.restore();
  }
});

function unsupported(action, home) {
  assert.throws(action, error => error.code === 'DSH_META_PROFILE_UNSUPPORTED'
    && error.message === 'Meta Profile v1 仅支持默认 DSH 配置，无法迁移现有的自定义或无效 DSH 环境。'
    && !error.message.includes(home) && !error.message.includes('PRIVATE'));
}

test('DSH export guard permits missing environments and real default profiles without writes', async t => {
  const home = fs.realpathSync(fixture(t));
  assert.doesNotThrow(() => assertDshProfilesExportable(home, ['bot']));
  assert.equal(fs.existsSync(path.join(home, 'dsh')), false);
  const { BotProfileStore } = await import('@openbot/bot-agent-runtime');
  const store = new BotProfileStore({ rootDir: path.join(home, 'dsh') });
  const profile = await store.configure({ botId: 'bot', plugins: [] });
  const file = path.join(profile.envDir, 'profile.json'), bytes = fs.readFileSync(file);
  const entries = fs.readdirSync(profile.envDir);
  assert.doesNotThrow(() => assertDshProfilesExportable(home, ['bot', 'absent']));
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(profile.envDir), entries);
  assert.equal(fs.existsSync(path.join(home, 'dsh', 'absent')), false);
});

test('DSH export guard rejects actual custom plugins, capabilities and retained Pi workbenches without loading modules or writes', async t => {
  const home = fs.realpathSync(fixture(t));
  const { BotProfileStore } = await import('@openbot/bot-agent-runtime');
  const modulePath = path.join(home, 'PRIVATE_PLUGIN.mjs'), marker = path.join(home, 'must-not-load');
  fs.writeFileSync(modulePath, `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)}, 'loaded');throw new Error('Must not load');`);
  const store = new BotProfileStore({ rootDir: path.join(home, 'dsh'), pluginCatalog: [{ id: 'fixture', version: '1.0.0', modulePath, capabilities: [] }] });
  for (const configuration of [{ botId: 'plugin', plugins: [{ id: 'fixture', config: { token: 'PRIVATE_PLUGIN_TOKEN' } }] },
    { botId: 'capabilities', capabilityIds: [] }, { botId: 'pi_retained', workbench: { title: 'PRIVATE_WORKBENCH' } }]) {
    const profile = await store.configure(configuration), file = path.join(profile.envDir, 'profile.json'), before = fs.readFileSync(file);
    unsupported(() => assertDshProfilesExportable(home, [configuration.botId]), home);
    assert.deepEqual(fs.readFileSync(file), before);
  }
  assert.equal(fs.existsSync(marker), false);
});

test('DSH export guard rejects malformed, unknown, specialized and tampered descriptors with fixed private-safe errors', async t => {
  const home = fs.realpathSync(fixture(t)), { BotProfileStore } = await import('@openbot/bot-agent-runtime');
  const store = new BotProfileStore({ rootDir: path.join(home, 'dsh') });
  const profile = await store.configure({ botId: 'bot' }), file = path.join(profile.envDir, 'profile.json');
  const mutations = [value => { value.schema = 2; }, value => { value.botId = 'other'; },
    value => { value.configuration.unknown = 'PRIVATE_CONFIG'; }, value => { delete value.configuration.capabilityIds; },
    value => { value.configuration.specialization = { purpose: 'PRIVATE_SPECIALIZATION' }; },
    value => { value.workbench = { title: 'PRIVATE_WORKBENCH' }; }, value => { value.specialization = {}; },
    value => { value.unknown = 'PRIVATE_FUTURE'; }, value => { value.plugins = [{}]; },
    value => { value.revision = '0'.repeat(64); }, value => { value.workDir = '/PRIVATE_WRONG_PATH'; }];
  for (const mutate of mutations) {
    const value = structuredClone(profile); mutate(value);
    fs.writeFileSync(file, JSON.stringify(value));
    const before = fs.readFileSync(file);
    unsupported(() => assertDshProfilesExportable(home, ['bot']), home);
    assert.deepEqual(fs.readFileSync(file), before);
  }
  fs.writeFileSync(file, '{"PRIVATE_CORRUPT":');
  unsupported(() => assertDshProfilesExportable(home, ['bot']), home);
  fs.writeFileSync(file, JSON.stringify(profile)); fs.truncateSync(file, 1024 * 1024 + 1);
  unsupported(() => assertDshProfilesExportable(home, ['bot']), home);
  fs.unlinkSync(file);
  unsupported(() => assertDshProfilesExportable(home, ['bot']), home);
});

test('DSH export guard rejects unsafe roots, environment links and profile links', async t => {
  const home = fs.realpathSync(fixture(t)), root = path.join(home, 'dsh');
  fs.writeFileSync(root, 'PRIVATE_FILE'); unsupported(() => assertDshProfilesExportable(home, ['bot']), home); fs.unlinkSync(root);
  const target = path.join(home, 'outside'); fs.mkdirSync(target); fs.symlinkSync(target, root);
  unsupported(() => assertDshProfilesExportable(home, ['bot']), home); fs.unlinkSync(root); fs.mkdirSync(root);
  fs.symlinkSync(target, path.join(root, 'bot'));
  unsupported(() => assertDshProfilesExportable(home, ['bot']), home); fs.unlinkSync(path.join(root, 'bot'));
  const { BotProfileStore } = await import('@openbot/bot-agent-runtime');
  const profile = await new BotProfileStore({ rootDir: root }).configure({ botId: 'bot' });
  const file = path.join(profile.envDir, 'profile.json'), linked = path.join(target, 'profile.json');
  fs.renameSync(file, linked); fs.symlinkSync(linked, file);
  unsupported(() => assertDshProfilesExportable(home, ['bot']), home);
});
