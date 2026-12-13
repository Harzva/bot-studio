'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { acquireNodeInstanceLock, LOCK_NAME } = require('../src/node-instance-lock');
const { Config } = require('../src/config');
const { openOrgMemoryStore } = require('../src/org-memory-store');

const ENTRY = path.resolve(__dirname, '../node/index.js');
const TRANSACTION = path.resolve(__dirname, '../src/meta-profile-transaction.js');
const PRIVATE = ['PRIVATE_API_KEY', 'PRIVATE_LEGACY_KEY', 'PRIVATE_NODE_TOKEN', 'PRIVATE_CHAT',
  'PRIVATE_MEMORY', 'PRIVATE_JOURNAL', 'PRIVATE_FILE', 'PRIVATE_CHANNEL_TOKEN', 'PRIVATE_COMMAND',
  'PRIVATE_AGENT_SESSION', 'PRIVATE_DRAFT', 'PRIVATE_VAULT', 'PRIVATE_NODE_IDENTITY', 'PRIVATE_TASK'];
const api = (extra = {}) => ({ id: 'api_main', name: 'Test API', baseUrl: 'https://models.example/v1',
  model: 'fixture-model', apiKey: 'PRIVATE_API_KEY', ...extra });
const bot = (extra = {}) => ({ id: 'brain', name: 'HarvisBrain', title: 'Main bot', avatar: 'orbit',
  color: '#67b9dc', persona: 'Compare evidence and report results.', model: 'fixture-model', providerId: 'api_main',
  harness: 'pi', temperature: 0.4, toolsEnabled: false, containerEnabled: false, supervisionEnabled: false, permissionRevision: 7,
  skills: [{ id: 'research', name: 'Research', desc: 'Compare evidence' }],
  agent: { id: 'codex', name: 'Codex', transport: 'cli', model: 'gpt-fixture', command: 'PRIVATE_COMMAND', sessionId: 'PRIVATE_AGENT_SESSION' },
  channels: { telegram: { connected: true, token: 'PRIVATE_CHANNEL_TOKEN' } },
  executionLocation: 'node', nodeHostId: 'source-node',
  memory: { profile: 'PRIVATE_MEMORY', journal: [{ text: 'PRIVATE_JOURNAL', ts: 1 }] },
  summary: { text: 'PRIVATE_MEMORY' }, messages: [{ role: 'user', text: 'PRIVATE_CHAT' }],
  files: [{ name: 'PRIVATE_FILE', path: '/PRIVATE_VAULT/file.txt', content: 'PRIVATE_FILE' }], ...extra });
const sourceState = () => ({ version: 3,
  bots: [bot({ id: 'scout', name: 'ScoutBot', agent: null, channels: {}, toolsEnabled: true }), bot()],
  primaryBotId: 'brain', activeId: 'brain', orgMinimal: true, showProgress: true,
  showToolDetails: false, showBotInteractions: false, chatHistorySide: 'right', companionMode: 'quiet',
  configOpen: false, view: 'chat', boardLayout: 'stack', boardDrafts: { brain: 'PRIVATE_DRAFT' },
  shared: { skills: [{ id: 'shared_research', name: 'Shared research', desc: 'Cite evidence' }],
    files: [{ name: 'PRIVATE_FILE', content: 'PRIVATE_FILE' }] } });
const sourceConfig = () => ({ profiles: [api(), api({ id: 'unused', name: 'Unused API', baseUrl: 'https://unused.example/v1' })],
  activeProfileId: 'api_main', apiKey: 'PRIVATE_LEGACY_KEY', baseUrl: 'https://legacy.example/v1',
  node: { url: 'https://source-node.example', token: 'PRIVATE_NODE_TOKEN' }, vaultDir: '/PRIVATE_VAULT' });

function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-profile-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, source: path.join(root, 'source'), target: path.join(root, 'target'), out: path.join(root, 'profile.json') };
}
function seedSource(home) {
  fs.mkdirSync(path.join(home, 'spaces', 'brain', 'files'), { recursive: true, mode: 0o700 });
  writeJson(path.join(home, 'bots.json'), sourceState());
  writeJson(path.join(home, 'config.json'), sourceConfig());
  writeJson(path.join(home, 'secrets.json'), { brain: { telegram: 'PRIVATE_CHANNEL_TOKEN' } });
  writeJson(path.join(home, 'node.json'), { token: 'PRIVATE_NODE_IDENTITY', name: 'Source node' });
  writeJson(path.join(home, 'tasks.json'), { tasks: [{ id: 'PRIVATE_TASK', botId: 'brain', status: 'completed' }] });
  fs.writeFileSync(path.join(home, 'spaces', 'brain', 'files', 'private.txt'), 'PRIVATE_FILE', { mode: 0o600 });
}
function seedTarget(home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  writeJson(path.join(home, 'bots.json'), { bots: [bot({ id: 'local', name: 'LocalBot' })], primaryBotId: 'local', activeId: 'local',
    showBotInteractions: true, shared: { files: [{ name: 'keep-local-file' }], skills: [] } });
  writeJson(path.join(home, 'config.json'), { profiles: [api({ apiKey: 'LOCAL_API_CREDENTIAL' })],
    activeProfileId: 'api_main', apiKey: 'LOCAL_LEGACY_CREDENTIAL', node: { url: 'https://local.example', token: 'LOCAL_NODE_CREDENTIAL' } });
}
function snapshot(dir) {
  if (!fs.existsSync(dir)) return null;
  return Object.fromEntries(fs.readdirSync(dir).sort().map(name => {
    const file = path.join(dir, name), stat = fs.lstatSync(file);
    return [name, stat.isSymbolicLink() ? { mode: stat.mode, link: fs.readlinkSync(file) } : stat.isDirectory() ? snapshot(file) : { mode: stat.mode,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }];
  }));
}
function run(home, args, cwd, nodeArgs = []) {
  const env = { ...process.env, OPENBOT_HOME: home };
  for (const key of ['OPENBOT_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY', 'OPENBOT_API_BASE', 'GROK_API_BASE', 'OPENBOT_KEYS_PASSPHRASE']) delete env[key];
  const result = spawnSync(process.execPath, [...nodeArgs, ENTRY, ...args, '--home', home], {
    cwd: cwd || path.dirname(home), env, encoding: 'utf8', timeout: 12000, maxBuffer: 128 * 1024
  });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  for (const secret of PRIVATE) assert.equal(output.includes(secret), false, 'CLI output must exclude dedicated private state');
  return result;
}
function succeed(result) { assert.equal(result.status, 0, result.stdout + result.stderr); }
function fail(result, match) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  if (match) assert.match(result.stdout + result.stderr, match);
}
function exported(t) {
  const f = fixture(t);
  seedSource(f.source);
  succeed(run(f.source, ['export-profile', '--out', f.out, '--device', 'Fixture Mac'], f.root));
  return f;
}
function noRuntimeArtifacts(home) {
  for (const name of ['node.json', 'tasks.json', 'secrets.json', 'spaces', LOCK_NAME, '.meta-profile-transaction.json']) {
    assert.equal(fs.existsSync(path.join(home, name)), false, name + ' must not be created by migration');
  }
}
async function seedOrg(home, { nested = true, members = [], memory = false } = {}) {
  const root = nested ? path.join(home, 'org-workspaces') : home;
  const store = await openOrgMemoryStore({ home: root, organization: {
    primaryBotId: 'local', botIds: ['local', 'worker'], spaces: members.length ? [{
      id: 'project', name: 'PRIVATE_SPACE_NAME', leaderBotId: members[0], memberBotIds: members, groupConversationId: 'project-group'
    }] : []
  } });
  try {
    if (memory) {
      const scope = store.issueScope({ botId: 'local', orgSpaceId: null, mode: 'private', conversationId: 'local-private' });
      store.apply(scope, { type: 'remember', record: { id: 'private', kind: 'bot', ownerBotId: 'local', text: 'PRIVATE_MEMORY' } });
    }
  } finally { await store.close(); }
  return root;
}
async function refuseOrgImport(f, extra = []) {
  const before = snapshot(f.root);
  for (const confirmation of [[], ['--yes']]) {
    const result = run(f.target, ['import-profile', '--in', f.out, ...extra, ...confirmation], f.root);
    fail(result, /已有工作空间绑定了主 Bot 与成员/);
    assert.doesNotMatch(result.stdout, /导入预览|尚未写入|Meta Profile 已导入/);
    assert.equal((result.stdout + result.stderr).includes('PRIVATE_'), false);
    assert.deepEqual(snapshot(f.root), before, 'refusal must preserve every file, link and mode, including organization and transaction state');
  }
  const lock = await acquireNodeInstanceLock(f.target);
  await lock.release();
  assert.deepEqual(snapshot(f.root), before, 'refusal releases the home writer lock');
}

test('real CLI exports a private, portable configuration and imports all bots into a new home', t => {
  const f = fixture(t);
  seedSource(f.source);
  const before = snapshot(f.source);
  const result = run(f.source, ['export-profile', '--out', f.out, '--device', 'Fixture Mac'], f.root);
  succeed(result);
  assert.deepEqual(snapshot(f.source), before, 'export leaves all source bytes and permissions intact');
  const profile = readJson(f.out), text = fs.readFileSync(f.out, 'utf8');
  assert.equal(profile.schema, 'openbot.meta-profile/1');
  assert.equal(profile.mode, 'config');
  assert.equal(profile.primaryBotId, 'brain');
  assert.equal(profile.bots.length, 2);
  assert.equal(profile.profiles.length, 2, 'include unused named model configurations');
  for (const secret of PRIVATE) assert.equal(text.includes(secret), false, secret);
  assert.equal(fs.statSync(f.out).mode & 0o777, 0o600);
  assert.deepEqual(profile.source, { platform: process.platform, arch: process.arch, device: 'Fixture Mac' });
  const imported = run(f.target, ['import-profile', '--in', f.out, '--yes'], f.root);
  succeed(imported);
  const state = readJson(path.join(f.target, 'bots.json')), config = new Config(f.target);
  assert.deepEqual(state.bots.map(value => value.id), ['scout', 'brain']);
  assert.equal(state.primaryBotId, 'brain', 'preserve explicit primary rather than first bot');
  assert.equal(state.activeId, 'brain');
  assert.equal(state.chatHistorySide, 'right');
  assert.equal(state.showBotInteractions, false);
  assert.equal(state.orgMinimal, true);
  assert.deepEqual(state.shared.files, []);
  assert.equal(state.shared.skills[0].id, 'shared_research');
  for (const value of state.bots) {
    assert.deepEqual(value.messages, []);
    assert.deepEqual(value.files, []);
    assert.deepEqual(value.memory, { profile: '', journal: [] });
    assert.equal(value.summary, null);
    assert.equal(value.executionLocation, 'local');
    assert.equal(value.nodeHostId, '');
    assert.equal(value.permissionRevision, 0);
    assert.equal(config.effective(value.providerId).apiKey, '');
    for (const channel of Object.values(value.channels)) assert.equal(channel.connected, false);
  }
  assert.deepEqual(state.bots[1].agent, { id: 'codex', name: 'Codex', transport: 'cli', model: 'gpt-fixture' });
  assert.equal(config.data.node, undefined);
  assert.equal(config.data.vaultDir, undefined);
  assert.equal(config.data.activeProfileId, 'api_main');
  noRuntimeArtifacts(f.target);
  for (const name of ['bots.json', 'config.json']) assert.equal(fs.statSync(path.join(f.target, name)).mode & 0o777, 0o600);
});

test('CLI import defaults to preview and writes neither existing bots nor model configuration', t => {
  const f = exported(t);
  seedTarget(f.target);
  const before = snapshot(f.target);
  for (const extra of [[], ['--yes', 'false']]) {
    const result = run(f.target, ['import-profile', '--in', f.out, ...extra], f.root);
    succeed(result);
    assert.match(result.stdout, /导入预览|尚未写入/);
    assert.deepEqual(snapshot(f.target), before);
  }
});

test('preview into a missing home creates no bots/config or runtime identity', t => {
  const f = exported(t);
  succeed(run(f.target, ['import-profile', '--in', f.out], f.root));
  assert.equal(fs.existsSync(path.join(f.target, 'bots.json')), false);
  assert.equal(fs.existsSync(path.join(f.target, 'config.json')), false);
  noRuntimeArtifacts(f.target);
});

test('--keep-primary retains local identity, private context and credentials across named API collisions', t => {
  const f = exported(t);
  seedTarget(f.target);
  const oldState = readJson(path.join(f.target, 'bots.json')), oldConfig = readJson(path.join(f.target, 'config.json'));
  const result = run(f.target, ['import-profile', '--in', f.out, '--yes', '--keep-primary'], f.root);
  succeed(result);
  const state = readJson(path.join(f.target, 'bots.json')), config = new Config(f.target);
  assert.equal(state.primaryBotId, 'local');
  assert.equal(state.activeId, 'local');
  assert.deepEqual(state.bots[0], oldState.bots[0]);
  assert.deepEqual(state.shared.files, oldState.shared.files);
  assert.deepEqual(config.data.profiles[0], oldConfig.profiles[0]);
  assert.equal(config.data.activeProfileId, oldConfig.activeProfileId);
  assert.equal(config.data.apiKey, oldConfig.apiKey);
  assert.deepEqual(config.data.node, oldConfig.node);
  assert.equal(config.effective('api_main').apiKey, 'LOCAL_API_CREDENTIAL');
  for (const value of state.bots.slice(1)) {
    assert.equal(value.providerId, 'api_main-2');
    assert.equal(config.effective(value.providerId).apiKey, '', 'new identity cannot borrow same-origin local API or legacy key');
  }
  assert.equal(config.data.profiles.find(value => value.id === 'unused').apiKey, '');
  assert.equal(state.bots.find(value => value.id === 'brain').toolsEnabled, false);
  assert.equal(state.bots.find(value => value.id === 'brain').containerEnabled, false);
});

for (const nested of [true, false]) {
  const layout = nested ? 'desktop organization directory' : 'offline organization home';
  test('CLI preview and confirmation refuse a primary switch after empty initialization: ' + layout, async t => {
    const f = exported(t);
    seedTarget(f.target);
    await seedOrg(f.target, { nested });
    await refuseOrgImport(f);
  });

  test('CLI keep-primary preserves populated organization bytes, members and local configuration: ' + layout, async t => {
    const f = exported(t);
    seedTarget(f.target);
    const stateFile = path.join(f.target, 'bots.json');
    const oldState = readJson(stateFile);
    oldState.bots.push(bot({ id: 'worker', name: 'LocalWorker', agent: null }));
    writeJson(stateFile, oldState);
    const orgRoot = await seedOrg(f.target, { nested, members: ['local', 'worker'], memory: true });
    const orgFiles = () => Object.fromEntries(fs.readdirSync(orgRoot).filter(name => name.startsWith('organization-memory.json'))
      .map(name => [name, fs.readFileSync(path.join(orgRoot, name))]));
    const organizationBefore = orgFiles(), configBefore = readJson(path.join(f.target, 'config.json'));
    const before = snapshot(f.root);
    const preview = run(f.target, ['import-profile', '--in', f.out, '--keep-primary'], f.root);
    succeed(preview);
    assert.match(preview.stdout, /保留当前主 Bot/);
    assert.deepEqual(snapshot(f.root), before);
    succeed(run(f.target, ['import-profile', '--in', f.out, '--yes', '--keep-primary'], f.root));
    assert.deepEqual(orgFiles(), organizationBefore, 'organization, membership, learned memory and backup bytes stay intact');
    const state = readJson(stateFile), config = new Config(f.target);
    assert.equal(state.primaryBotId, 'local');
    assert.equal(state.activeId, 'local');
    assert.deepEqual(state.bots.slice(0, 2), oldState.bots, 'all original Bot fields and private context remain intact');
    assert.deepEqual(state.shared.files, oldState.shared.files);
    assert.deepEqual(config.data.profiles[0], configBefore.profiles[0]);
    assert.equal(config.data.activeProfileId, configBefore.activeProfileId);
    assert.equal(config.data.apiKey, configBefore.apiKey);
    assert.deepEqual(config.data.node, configBefore.node);
    for (const value of state.bots.slice(2)) {
      assert.equal(value.providerId, 'api_main-2');
      assert.equal(config.effective(value.providerId).apiKey, '');
      assert.deepEqual(value.messages, []);
      assert.deepEqual(value.memory, { profile: '', journal: [] });
      assert.equal(value.executionLocation, 'local');
      assert.equal(value.nodeHostId, '');
    }
    noRuntimeArtifacts(f.target);
  });

  test('CLI keep-primary refuses a plan missing a bound organization member: ' + layout, async t => {
    const f = exported(t);
    seedTarget(f.target);
    await seedOrg(f.target, { nested, members: ['worker'] });
    await refuseOrgImport(f, ['--keep-primary']);
  });

  test('CLI preview and confirmation fail closed on damaged or linked organization data: ' + layout, async t => {
    for (const damage of ['corrupt', 'file-symlink', 'backup-only', ...(nested ? ['directory-symlink'] : [])]) {
      const f = exported(t);
      seedTarget(f.target);
      const orgRoot = await seedOrg(f.target, { nested });
      const file = path.join(orgRoot, 'organization-memory.json');
      if (damage === 'corrupt') fs.writeFileSync(file, 'PRIVATE_CORRUPT', { mode: 0o600 });
      if (damage === 'backup-only') fs.renameSync(file, file + '.bak');
      if (damage === 'file-symlink') {
        const outside = path.join(f.root, 'outside-organization.json');
        fs.renameSync(file, outside);
        fs.symlinkSync(outside, file);
      }
      if (damage === 'directory-symlink') {
        const outside = path.join(f.root, 'outside-organization');
        fs.renameSync(orgRoot, outside);
        fs.symlinkSync(outside, orgRoot, 'dir');
      }
      await refuseOrgImport(f, ['--keep-primary']);
    }
  });
}

test('confirmed CLI import rechecks organization identity after preview and before creating a transaction', async t => {
  const f = exported(t);
  seedTarget(f.target);
  const orgRoot = await seedOrg(f.target);
  const file = path.join(orgRoot, 'organization-memory.json'), changed = readJson(file);
  changed.organization.primaryBotId = 'worker';
  const changedBytes = JSON.stringify(changed, null, 2) + '\n';
  const hook = path.join(f.root, 'change-organization-after-preview.cjs');
  fs.writeFileSync(hook, `const fs = require('node:fs');
const write = process.stdout.write;
process.stdout.write = function(chunk, ...args) {
  if (String(chunk).includes('导入预览')) fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(changedBytes)}, { mode: 0o600 });
  return write.call(this, chunk, ...args);
};\n`, { mode: 0o600 });
  const before = snapshot(f.target);
  const result = run(f.target, ['import-profile', '--in', f.out, '--yes', '--keep-primary'], f.root, ['--require', hook]);
  fail(result, /已有工作空间绑定了主 Bot 与成员/);
  assert.match(result.stdout, /导入预览/);
  assert.doesNotMatch(result.stdout, /Meta Profile 已导入/);
  assert.equal(fs.readFileSync(file, 'utf8'), changedBytes);
  before['org-workspaces']['organization-memory.json'].sha256 = crypto.createHash('sha256').update(changedBytes).digest('hex');
  assert.deepEqual(snapshot(f.target), before, 'only the external organization change is allowed; bots, config and transaction state remain untouched');
  const lock = await acquireNodeInstanceLock(f.target);
  await lock.release();
});

test('default confirmed import selects imported primary and reserves orphan secrets, spaces and task bot IDs', t => {
  const f = exported(t);
  seedTarget(f.target);
  fs.mkdirSync(path.join(f.target, 'spaces', 'brain-2'), { recursive: true, mode: 0o700 });
  writeJson(path.join(f.target, 'secrets.json'), { brain: { telegram: 'LOCAL_ORPHAN_TOKEN' } });
  writeJson(path.join(f.target, 'tasks.json'), { tasks: [{ id: 'local-old-task', botId: 'brain-3', status: 'completed' }] });
  const secretBefore = fs.readFileSync(path.join(f.target, 'secrets.json'));
  const tasksBefore = fs.readFileSync(path.join(f.target, 'tasks.json'));
  succeed(run(f.target, ['import-profile', '--in', f.out, '--yes'], f.root));
  const state = readJson(path.join(f.target, 'bots.json'));
  assert.equal(state.primaryBotId, 'brain-4');
  assert.equal(state.bots.find(value => value.id === 'brain-4').name, 'HarvisBrain');
  assert.deepEqual(state.bots.find(value => value.id === 'brain-4').channels, { telegram: { connected: false } });
  assert.deepEqual(fs.readFileSync(path.join(f.target, 'secrets.json')), secretBefore);
  assert.deepEqual(fs.readFileSync(path.join(f.target, 'tasks.json')), tasksBefore);
  assert.deepEqual(fs.readdirSync(path.join(f.target, 'spaces')), ['brain-2']);
});

test('both profile commands refuse an actively held Node home writer lock without touching data', async t => {
  const f = exported(t);
  seedTarget(f.target);
  const lock = await acquireNodeInstanceLock(f.target);
  try {
    const before = snapshot(f.target);
    fail(run(f.target, ['import-profile', '--in', f.out, '--yes'], f.root), /Node home lock/);
    fail(run(f.target, ['export-profile', '--out', path.join(f.root, 'locked-export.json')], f.root), /Node home lock/);
    assert.deepEqual(snapshot(f.target), before);
    assert.equal(fs.existsSync(path.join(f.root, 'locked-export.json')), false);
  } finally { await lock.release(); }
});

test('queued and unresolved remote tasks prevent confirmed import while preserving all files', t => {
  const f = exported(t);
  seedTarget(f.target);
  for (const task of [{ status: 'queued' }, { status: 'completed', remoteCancelPending: true },
    { status: 'interrupted', remoteSubmission: 'unknown' }]) {
    writeJson(path.join(f.target, 'tasks.json'), { tasks: [{ id: 'old-task', botId: 'local', ...task }] });
    const before = snapshot(f.target);
    fail(run(f.target, ['import-profile', '--in', f.out, '--yes'], f.root), /现有任务尚未结束/);
    assert.deepEqual(snapshot(f.target), before);
  }
});

test('actual queued Node execution tasks prevent import without replaying or rewriting them', t => {
  const f = exported(t);
  seedTarget(f.target);
  writeJson(path.join(f.target, 'node-execution.json'), { version: 1, requests: {}, tasks: [
    { id: 'queued-node-task', botId: 'brain', status: 'queued', instruction: 'Never replay this fixture' }
  ] });
  const before = snapshot(f.target);
  fail(run(f.target, ['import-profile', '--in', f.out, '--yes'], f.root), /现有任务尚未结束/);
  assert.deepEqual(snapshot(f.target), before);
});

test('terminal Node tasks and fixed external targets reserve old identities without changing retained records', t => {
  const f = exported(t);
  seedTarget(f.target);
  writeJson(path.join(f.target, 'node-execution.json'), { version: 1, requests: {}, tasks: [
    { id: 'terminal-node-task', botId: 'brain', delegatorBotId: 'scout', status: 'completed' }
  ] });
  fs.mkdirSync(path.join(f.target, 'external'), { mode: 0o700 });
  writeJson(path.join(f.target, 'external', 'gateway.json'), { version: 1, jobs: [], requests: {}, sessions: {}, bindings: [
    { id: 'retained-entry', target: { mode: 'fixed', botId: 'brain-2' }, enabled: true }
  ] });
  const nodeBefore = fs.readFileSync(path.join(f.target, 'node-execution.json'));
  const externalBefore = fs.readFileSync(path.join(f.target, 'external', 'gateway.json'));
  succeed(run(f.target, ['import-profile', '--in', f.out, '--yes'], f.root));
  const state = readJson(path.join(f.target, 'bots.json'));
  assert.deepEqual(state.bots.map(value => value.id), ['local', 'scout-2', 'brain-3']);
  assert.equal(state.primaryBotId, 'brain-3');
  assert.deepEqual(fs.readFileSync(path.join(f.target, 'node-execution.json')), nodeBefore);
  assert.deepEqual(fs.readFileSync(path.join(f.target, 'external', 'gateway.json')), externalBefore);
});

test('bad, unsupported, missing and symlink profile inputs fail without configuration writes', t => {
  const f = exported(t);
  seedTarget(f.target);
  const malformed = path.join(f.root, 'bad.json'), unsupported = path.join(f.root, 'unsupported.json'), link = path.join(f.root, 'linked.json');
  fs.writeFileSync(malformed, '{PRIVATE_API_KEY');
  writeJson(unsupported, { ...readJson(f.out), schema: 'openbot.meta-profile/999' });
  fs.symlinkSync(f.out, link);
  const before = snapshot(f.target);
  for (const input of [malformed, unsupported, link, path.join(f.root, 'missing.json')]) {
    fail(run(f.target, ['import-profile', '--in', input, '--yes'], f.root));
    assert.deepEqual(snapshot(f.target), before);
  }
  fail(run(f.target, ['import-profile', '--yes'], f.root));
  assert.deepEqual(snapshot(f.target), before);
});

test('export rejects home destinations and symlink aliases, leaving source and outputs untouched', t => {
  const f = exported(t);
  const alias = path.join(f.root, 'home-alias'), link = path.join(f.root, 'dangling-output.json');
  fs.symlinkSync(f.source, alias, 'dir');
  fs.symlinkSync(path.join(f.source, 'profile.json'), link);
  const before = snapshot(f.source);
  for (const out of [path.join(f.source, 'profile.json'), path.join(alias, 'profile.json'), link]) {
    fail(run(f.source, ['export-profile', '--out', out], f.root), /home 目录以外/);
    assert.deepEqual(snapshot(f.source), before);
    assert.equal(fs.existsSync(path.join(f.source, 'profile.json')), false);
  }
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
});

test('export refuses existing output files, hardlinks and symlinks without overwriting', t => {
  const f = exported(t);
  const existing = path.join(f.root, 'existing.json'), hard = path.join(f.root, 'hard.json'), link = path.join(f.root, 'soft.json');
  fs.writeFileSync(existing, 'KEEP_EXISTING_BYTES', { mode: 0o640 });
  // Establish the exact starting mode on this synthetic file even with umask 077.
  fs.chmodSync(existing, 0o640);
  fs.linkSync(existing, hard);
  fs.symlinkSync(existing, link);
  const before = snapshot(f.source);
  for (const out of [existing, hard, link]) {
    fail(run(f.source, ['export-profile', '--out', out], f.root), /EEXIST/);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'KEEP_EXISTING_BYTES');
    assert.equal(fs.statSync(existing).mode & 0o777, 0o640);
    assert.deepEqual(snapshot(f.source), before);
  }
});

test('CLI recovers a pending two-file transaction before exporting any configuration', t => {
  const f = fixture(t);
  seedSource(f.source);
  const oldBots = fs.readFileSync(path.join(f.source, 'bots.json')), oldConfig = fs.readFileSync(path.join(f.source, 'config.json'));
  const script = `const {commitProfile}=require(process.argv[1]);
    commitProfile(process.argv[2], {state:{bots:[],shared:{skills:[],files:[]}},configData:{}},
      {fault(point){if(point==='after-publish:bots.json')process.exit(73)}});`;
  const child = spawnSync(process.execPath, ['-e', script, TRANSACTION, f.source], { timeout: 10000, encoding: 'utf8' });
  assert.equal(child.status, 73, child.stderr);
  assert.deepEqual(readJson(path.join(f.source, 'bots.json')).bots, []);
  succeed(run(f.source, ['export-profile', '--out', f.out], f.root));
  assert.deepEqual(readJson(f.out).bots.map(value => value.id), ['scout', 'brain']);
  assert.deepEqual(fs.readFileSync(path.join(f.source, 'bots.json')), oldBots);
  assert.deepEqual(fs.readFileSync(path.join(f.source, 'config.json')), oldConfig);
  assert.equal(fs.existsSync(path.join(f.source, '.meta-profile-transaction.json')), false);
});

test('CLI refuses a corrupt transaction journal before data loading and preserves it for recovery', t => {
  const f = exported(t);
  seedTarget(f.target);
  fs.writeFileSync(path.join(f.target, '.meta-profile-transaction.json'), '{PRIVATE_API_KEY', { mode: 0o600 });
  const before = snapshot(f.target);
  fail(run(f.target, ['import-profile', '--in', f.out, '--yes'], f.root), /startup is blocked/);
  assert.deepEqual(snapshot(f.target), before);
});
