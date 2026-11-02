'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { assertDshProfilesExportable } = require('../src/meta-profile-host');
const { openOrgMemoryStore } = require('../src/org-memory-store');
const org = { primaryBotId: 'brain', botIds: ['brain', 'worker'], spaces: [] };
const denied = home => assert.throws(() => assertDshProfilesExportable(home, org.botIds), e =>
  e.code === 'ORG_META_PROFILE_UNSUPPORTED' && /尚不能迁移工作空间/.test(e.message) && !e.message.includes('PRIVATE'));
function home(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-export-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
test('empty workspace initialization permits existing v1 migration without writing or exporting learned memory', async t => {
  const dir = home(t), root = path.join(dir, 'org-workspaces');
  const store = await openOrgMemoryStore({ home: root, organization: org });
  const scope = store.issueScope({ botId: 'brain', orgSpaceId: null, mode: 'private', conversationId: 'private' });
  store.apply(scope, { type: 'remember', record: { id: 'private', kind: 'bot', ownerBotId: 'brain', text: 'PRIVATE_MEMORY' } });
  await store.close();
  const file = path.join(root, 'organization-memory.json'), before = fs.readFileSync(file);
  assert.doesNotThrow(() => assertDshProfilesExportable(dir, org.botIds));
  assert.deepEqual(fs.readFileSync(file), before);
});
for (const nested of [true, false]) test('space definitions refuse incomplete v1 export: ' + (nested ? 'desktop' : 'offline'), async t => {
  const dir = home(t), root = nested ? path.join(dir, 'org-workspaces') : dir;
  const store = await openOrgMemoryStore({ home: root, organization: { ...org, spaces: [{ id: 'space', name: 'PRIVATE_NAME', leaderBotId: 'brain', memberBotIds: org.botIds, groupConversationId: 'group' }] } });
  await store.close(); const file = path.join(root, 'organization-memory.json'), before = fs.readFileSync(file);
  denied(dir); assert.deepEqual(fs.readFileSync(file), before);
});
test('symlinks, corrupt documents and missing-main recovery cannot silently bypass workspace migration guard', t => {
  const dir = home(t), root = path.join(dir, 'org-workspaces'), outside = path.join(dir, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, root); denied(dir); fs.unlinkSync(root); fs.mkdirSync(root);
  const file = path.join(root, 'organization-memory.json');
  fs.writeFileSync(file, 'PRIVATE_CORRUPT'); denied(dir); fs.unlinkSync(file);
  fs.symlinkSync(path.join(outside, 'missing'), file); denied(dir); fs.unlinkSync(file);
  fs.writeFileSync(file + '.bak', '{}'); denied(dir);
});

test('state writers cannot strand spaces by replacing the global primary or deleting a bound member', async t => {
  const { assertOrgWorkspaceCompatibility } = require('../src/meta-profile-host');
  const dir=home(t), store=await openOrgMemoryStore({home:path.join(dir,'org-workspaces'),organization:{...org,spaces:[{id:'space',name:'工程',leaderBotId:'worker',memberBotIds:['worker'],groupConversationId:'group'}]}});
  await store.close();const file=path.join(dir,'org-workspaces/organization-memory.json'),before=fs.readFileSync(file);
  const state={primaryBotId:'brain',bots:[{id:'brain'},{id:'worker'}]};
  assert.doesNotThrow(()=>assertOrgWorkspaceCompatibility(dir,state));
  for(const next of [{...state,primaryBotId:'worker'},{...state,bots:[{id:'brain'}]}])assert.throws(()=>assertOrgWorkspaceCompatibility(dir,next),{code:'ORG_CONFIGURATION_IN_USE'});
  assert.deepEqual(fs.readFileSync(file),before);
  assert.doesNotThrow(()=>assertOrgWorkspaceCompatibility(dir,{...state,bots:[...state.bots,{id:'imported'}]}));
});
