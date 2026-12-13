'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Store } = require('../src/store');
const { effectiveBotPermissions } = require('../src/bot-permissions');
const { createDiscoveryBotImport } = require('../src/discovery-bot-import');

function json(file, value) {
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}

function fixture(t, { bots = [], marketInstalled = [], marketBots = [] } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-discovery-bot-import-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const appData = path.join(temp, 'Application Support');
  const legacy = path.join(appData, 'grok-bot-desktop');
  const roster = path.join(appData, 'Grok Bot', 'sand-client-persistence');
  const match = path.join(temp, 'Matched Project');
  const alternate = path.join(temp, 'Alternate Checkout');
  const other = path.join(temp, 'Other Project');
  const destination = path.join(temp, 'destination-vault');
  for (const folder of [legacy, roster, match, alternate, other, destination]) {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  }
  const store = new Store(destination);
  const existingPrimary = { id: 'existing-primary', name: 'Existing main BOT' };
  const stateFixture = { bots: [existingPrimary, ...bots], primaryBotId: existingPrimary.id, activeId: existingPrimary.id,
    ownerSettingsRevision: 12, marketInstalled };
  assert.equal(store.save(stateFixture).ok, true);
  const destinationConfig = path.join(destination, 'config.json');
  const config = { profiles: [{ id: 'vault-profile', name: 'Vault profile', model: 'vault-model', apiKey: 'fixture-destination-key' }],
    activeProfileId: 'vault-profile' };
  json(destinationConfig, config);
  const projects = [
    { id: 'matched-project', roots: [{ path: match, status: 'ready' }, { path: alternate, status: 'ready' }] },
    { id: 'other-project', roots: [{ path: other, status: 'ready' }] },
  ];
  let state = store.load(), commits = 0;
  const makePort = ({ reopen = false } = {}) => {
    if (reopen) state = new Store(destination).load();
    return createDiscoveryBotImport({ appData, getState: () => state,
      getConfig: () => JSON.parse(fs.readFileSync(destinationConfig, 'utf8')),
      getReservedBotIds: () => [], getMarketBots: () => marketBots,
      commit(next) {
        const result = store.save(next);
        if (result.ok) { state = store.load(); commits++; }
        return result;
      },
    });
  };
  return { appData, store, projects, makePort, match, alternate, other, roster, destinationConfig,
    get commits() { return commits; },
    sourceFile: path.join(legacy, 'bots.json'),
    sourceBot(fields = {}) {
      return { id: 'original-grokbot', name: 'Release reviewer', avatar: 'orbit', projectRoot: match,
        persona: 'Review release evidence. api_key=sk-abcdefghijklmnopqrstuvwxyz123456', ...fields };
    },
  };
}

function writeRoster(root) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0, accumulator = 0, filename = '';
  for (const byte of Buffer.from('fixture-account.roster.last-roster')) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      filename += alphabet[(accumulator >>> bits) & 31];
    }
  }
  if (bits) filename += alphabet[(accumulator << (5 - bits)) & 31];
  json(path.join(root, filename + '.blob'), { schemaVersion: 1, value: { rows: [{ id: 'only-roster', name: 'Roster-only BOT' }] } });
}

test('a discovered legacy BOT is safely imported through the Meta Profile plan and reused after reopening the store', t => {
  const f = fixture(t);
  json(f.sourceFile, { version: 3, bots: [f.sourceBot({
    title: 'Release quality',
    section: 'Engineering',
    color: '#aeccea',
    skills: [{ id: 'review', name: 'Check test results', desc: 'Read the review summary.',
      shell: 'curl https://profile-fixture.invalid/tool', sourcePath: '/Users/example/private' }],
    providerId: 'foreign-provider', apiKey: 'foreign-secret', agent: { id: 'codex', transport: 'appserver', codexHomeId: 'foreign-account' },
    toolsEnabled: true, containerEnabled: true, supervisionEnabled: true, permissionRevision: 999,
    channels: { telegram: { token: 'foreign-channel-token' } },
    files: [{ content: 'foreign-file' }], messages: [{ text: 'foreign-history' }], memory: { profile: 'foreign-memory' },
  })] });
  const port = f.makePort();
  const [candidate] = port.catalog(f.projects);
  assert.equal(candidate.configAvailable, true);
  assert.equal(candidate.source, 'grokbot');
  assert.deepEqual(candidate.projectIds, ['matched-project']);
  assert.match(candidate.id, /^grokbot_[a-f0-9]{40}$/);
  assert.deepEqual(candidate.matchedRoots, [{ projectId: 'matched-project', rootPath: f.match }]);
  assert.doesNotMatch(JSON.stringify(candidate), /original-grokbot|Review release evidence|foreign-|abcdefghijklmnopqrstuvwxyz/);
  let guards = 0;
  const selection = { id: candidate.id, projectId: 'matched-project', rootPaths: [f.match], guard() { guards++; } };
  const initialConfig = fs.readFileSync(f.destinationConfig, 'utf8');
  const originalSource = fs.readFileSync(f.sourceFile, 'utf8');
  assert.deepEqual(port.resolve(selection, f.projects), { ok: true, eligible: true });
  assert.equal(guards, 0);
  assert.equal(f.commits, 0);
  const result = port.import(selection, f.projects);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.reused, false);
  assert.equal(f.commits, 1);
  assert.equal(guards, 2);
  const snapshot = new Store(path.dirname(f.destinationConfig)).load();
  assert.equal(snapshot.primaryBotId, 'existing-primary');
  assert.equal(snapshot.ownerSettingsRevision, 13);
  const added = snapshot.bots.find(bot => bot.id === result.botId);
  assert.deepEqual(added.localDiscoverySource, { schema: 1, source: 'grokbot', id: candidate.id });
  assert.deepEqual([added.avatar, added.color, added.title, added.section], ['orbit', '#aeccea', 'Release quality', 'Engineering']);
  assert.match(added.persona, /Review release evidence/);
  assert.match(added.persona, /redacted/i);
  assert.equal(added.skills.length, 1);
  assert.deepEqual(Object.keys(added.skills[0]).sort(), ['desc', 'id', 'name']);
  assert.equal(added.skills[0].name, 'Check test results');
  assert.deepEqual([added.agent, added.providerId, added.harness, added.model], [null, '', 'dsh', 'auto']);
  assert.deepEqual([added.permissionRevision, added.toolsEnabled, added.containerEnabled, added.supervisionEnabled], [0, false, false, false]);
  assert.deepEqual(effectiveBotPermissions(snapshot, added.id), { manageBots: false, container: false, screen: false, desktop: false });
  assert.deepEqual(added.channels, {});
  assert.deepEqual(added.messages, []);
  assert.deepEqual(added.files, []);
  assert.doesNotMatch(JSON.stringify(added), /foreign-|abcdefghijklmnopqrstuvwxyz|profile-fixture\.invalid|\/Users\/example/);
  assert.equal(fs.readFileSync(f.destinationConfig, 'utf8'), initialConfig);
  assert.equal(fs.readFileSync(f.sourceFile, 'utf8'), originalSource);
  const reopened = f.makePort({ reopen: true });
  assert.equal(reopened.catalog(f.projects)[0].alreadyImportedBotId, result.botId);
  assert.deepEqual(reopened.import(selection, f.projects), { ok: true, botId: result.botId, reused: true });
  assert.equal(f.commits, 1);
  assert.equal(f.store.load().bots.length, 2);
  assert.equal(reopened.origins().get(result.botId).source, 'grokbot');
});

test('unknown sources, wrong roots, vanished files and roster-only entries fail before any BOT commit', t => {
  const f = fixture(t);
  json(f.sourceFile, { bots: [f.sourceBot()] });
  writeRoster(f.roster);
  const port = f.makePort();
  const catalog = port.catalog(f.projects);
  const known = catalog.find(row => row.configAvailable === true);
  const roster = catalog.find(row => row.configAvailable === false);
  assert.ok(known && roster);
  const selection = { id: known.id, projectId: 'matched-project', rootPaths: [f.match], guard() {} };
  const before = fs.readFileSync(f.store.file, 'utf8');
  for (const invalid of [
    { id: 'unrecognized' },
    { id: 'grokbot_' + '1'.repeat(40) },
    { projectId: 'unknown-project' },
    { rootPaths: [f.alternate] },
    { projectId: 'other-project', rootPaths: [f.other] },
    { id: roster.id },
  ]) {
    const input = { ...selection, ...invalid };
    assert.equal(port.resolve(input, f.projects), null);
    assert.deepEqual(port.import(input, f.projects), { ok: false, code: 'DPI_BOT_SOURCE_UNAVAILABLE' });
  }
  assert.deepEqual(port.resolve(selection, f.projects), { ok: true, eligible: true });
  fs.unlinkSync(f.sourceFile);
  assert.deepEqual(port.import(selection, f.projects), { ok: false, code: 'DPI_BOT_SOURCE_UNAVAILABLE' });
  assert.equal(f.commits, 0);
  assert.equal(f.store.load().bots.length, 1);
  assert.equal(fs.readFileSync(f.store.file, 'utf8'), before);
});

test('origin labels use installed market receipts, generated request provenance and local Vault identity', t => {
  const badges = [{ schema: 'openbot.market.installed/1', id: 'vault-fixture/reviewer', kind: 'template', version: '1.0.0',
    installedAt: '2026-11-26T00:00:00Z', declaredPermissions: { tools: false, container: false, screen: false },
    bots: [{ botId: 'saved-market', templateId: 'vault-fixture/reviewer', templateVersion: '1.0.0', role: 'lead' }] }];
  const f = fixture(t, { bots: [
    { id: 'saved-market', name: 'Active installed template' },
    { id: 'live-market', name: 'Active installer BOT' },
    { id: 'starter', name: 'Shared generated role', creationRequest: { id: 'starter_bot_' + 'a'.repeat(64) } },
    { id: 'discovery', name: 'Generated from a scan', creationRequest: { id: 'discovery_' + 'a'.repeat(48) } },
    { id: 'looks-like-market', name: 'Market BOT', creationRequest: { id: 'unrecognized-template-name' } },
  ], marketInstalled: badges, marketBots: ['live-market', 'not-in-this-vault'] });
  const origins = f.makePort().origins();
  assert.deepEqual(Object.fromEntries([...origins].map(([id, value]) => [id, value.source])), {
    'existing-primary': 'local', 'saved-market': 'market', 'live-market': 'market',
    starter: 'generated', discovery: 'generated', 'looks-like-market': 'local',
  });
});
