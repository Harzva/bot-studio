'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exportProfile, planImport } = require('../src/meta-profile');
const { reservedBotIds, assertDshProfilesExportable } = require('../src/meta-profile-host');
const { commitProfile } = require('../src/meta-profile-transaction');
const { createDshHost } = require('../src/dsh-host');
const { Store } = require('../src/store');

function files(root) {
  return Object.fromEntries(fs.readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(root, entry.name);
    return entry.isDirectory() ? Object.entries(files(file)).map(([relative, bytes]) => [entry.name + '/' + relative, bytes])
      : [[entry.name, fs.readFileSync(file)]];
  }));
}

test('imported DSH Bot gets a fresh runtime after orphan IDs are reserved, without reusing private history or configuration', { timeout: 90000 }, async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dsh-meta-profile-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const rootDir = path.join(home, 'dsh'), { BotProfileStore } = await import('@openbot/bot-agent-runtime');
  const profiles = new BotProfileStore({ rootDir });
  const orphan = await profiles.configure({ botId: 'brain', workbench: { title: 'PRIVATE_ORPHAN_WORKBENCH' } });
  fs.mkdirSync(path.join(orphan.dshHome, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(orphan.dshHome, 'sessions', 'private.jsonl'), JSON.stringify({ content: 'PRIVATE_ORPHAN_HISTORY' }) + '\n');
  fs.writeFileSync(path.join(orphan.workDir, 'private-work.txt'), 'PRIVATE_ORPHAN_WORK');
  const before = files(orphan.envDir);
  const source = { bots: [{ id: 'brain', name: 'Imported Bot', harness: '', providerId: 'owned_api' }], primaryBotId: 'brain', shared: { skills: [] } };
  const config = { activeProfileId: 'owned_api', profiles: [{ id: 'owned_api', name: 'Owned fixture', baseUrl: 'https://models.example/v1', model: 'owned-model' }] };
  const portable = exportProfile(source, config, { appVersion: '0.10.0' });
  assert.equal(portable.bots[0].harness, 'dsh');
  const plan = planImport(portable, { bots: [], primaryBotId: null, shared: { skills: [], files: [] } }, {},
    { reservedBotIds: reservedBotIds(home, {}, []) });
  assert.equal(plan.ok, true);
  assert.equal(plan.report.botIdMap.brain, 'brain-2');
  assert.equal(commitProfile(home, plan).ok, true);
  const imported = new Store(home).load().bots[0];
  assert.equal(imported.id, 'brain-2');
  assert.equal(imported.harness, 'dsh');
  assert.doesNotThrow(() => assertDshProfilesExportable(home, [imported.id]));
  assert.equal(fs.existsSync(path.join(rootDir, imported.id)), false, 'Configuration import alone must not create a DSH runtime');
  let modelCalls = 0;
  const result = await createDshHost({ rootDir }).runAgentTools({ botId: imported.id, context: { botId: imported.id },
    allowedTools: [], maxSteps: 1, messages: [{ role: 'user', content: 'Controlled imported Bot task.' }],
    callModel: async request => {
      modelCalls++;
      assert.equal(JSON.stringify(request).includes('PRIVATE_ORPHAN'), false);
      assert.deepEqual(request.tools, []);
      return { content: 'Fresh imported environment completed' };
    },
  }, imported.harness);
  assert.equal(modelCalls, 1);
  assert.equal(result.engine, 'dsh');
  assert.equal(result.text, 'Fresh imported environment completed');
  const fresh = await profiles.get(imported.id);
  assert.deepEqual(fresh.configuration, { plugins: [], capabilityIds: null });
  for (const key of ['envDir', 'homeDir', 'dshHome', 'workDir', 'profileDir']) {
    assert.notEqual(fresh[key], orphan[key]);
    assert.ok(fresh[key] === path.join(rootDir, imported.id) || fresh[key].startsWith(path.join(rootDir, imported.id) + path.sep));
  }
  assert.equal(fresh.workbench, undefined);
  assert.equal(fs.existsSync(path.join(fresh.workDir, 'private-work.txt')), false);
  const sessions = files(path.join(fresh.dshHome, 'sessions'));
  assert.ok(Object.keys(sessions).some(name => name.endsWith('.jsonl')));
  assert.equal(Object.values(sessions).some(bytes => bytes.includes('PRIVATE_ORPHAN')), false);
  assert.deepEqual(files(orphan.envDir), before, 'Orphan profiles, workspaces and private history must remain byte-for-byte unchanged');
  assert.doesNotThrow(() => assertDshProfilesExportable(home, [imported.id]));
});
