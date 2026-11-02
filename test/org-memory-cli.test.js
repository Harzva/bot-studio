'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.resolve(__dirname, '../scripts/org-memory.js');
function run(...args) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.error, undefined);
  return { ...result, value: JSON.parse(result.status === 0 ? result.stdout : result.stderr) };
}

test('real CLI processes preserve context and revocation between invocations', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'private-home');
  const json = (name, value) => { const file = path.join(root, name + '.json'); fs.writeFileSync(file, JSON.stringify(value)); return file; };
  const organization = json('organization', { primaryBotId: 'brain', botIds: ['brain', 'worker', 'reviewer'], spaces: [
    { id: 'engineering', name: '工程', leaderBotId: 'worker', memberBotIds: ['worker', 'reviewer'], groupConversationId: 'engineering-chat' },
    { id: 'dining', name: '餐厅', leaderBotId: 'worker', memberBotIds: ['worker'], groupConversationId: 'dining-chat' }
  ] });
  const engineering = json('engineering-scope', { botId: 'worker', orgSpaceId: 'engineering', conversationId: 'worker-eng-private', mode: 'private' });
  const dining = json('dining-scope', { botId: 'worker', orgSpaceId: 'dining', conversationId: 'worker-dining-private', mode: 'private' });
  const reviewer = json('reviewer-scope', { botId: 'reviewer', orgSpaceId: 'engineering', conversationId: 'reviewer-private', mode: 'private' });
  assert.equal(run('init', '--home', home, '--organization', organization).status, 0);
  const local = json('local-memory', { type: 'remember', record: { id: 'code', kind: 'bot-space', ownerBotId: 'worker', orgSpaceId: 'engineering', text: 'ENGINEERING_ONLY_101' } });
  assert.equal(run('write', '--home', home, '--scope', engineering, '--input', local).status, 0);
  assert.deepEqual(run('query', '--home', home, '--scope', engineering).value.records.map(r => r.id), ['code']);
  assert.deepEqual(run('query', '--home', home, '--scope', dining).value.records, []);
  assert.deepEqual(run('query', '--home', home, '--scope', reviewer).value.records, []);
  const shared = json('shared-memory', { type: 'remember', record: { id: 'testing', kind: 'shared', ownerBotId: 'worker', text: 'SHARED_TEST_RULE_202', readerBotIds: ['worker', 'reviewer'], writerBotIds: ['worker'], allowedOrgSpaceIds: ['engineering'] } });
  assert.equal(run('write', '--home', home, '--scope', engineering, '--input', shared).status, 0);
  assert.deepEqual(run('query', '--home', home, '--scope', reviewer, '--query', 'SHARED_TEST_RULE_202').value.records.map(r => r.id), ['testing']);
  const revoke = json('revoke', { type: 'set-access', id: 'testing', expectedVersion: 1, readerBotIds: ['worker'], writerBotIds: ['worker'], allowedOrgSpaceIds: ['engineering'] });
  assert.equal(run('write', '--home', home, '--scope', engineering, '--input', revoke).status, 0);
  assert.deepEqual(run('query', '--home', home, '--scope', reviewer).value.records, []);
  assert.equal(run('init', '--home', home, '--organization', organization).value.error.code, 'ALREADY_INITIALIZED');
});

test('invalid CLI input refuses before creating a data home', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-cli-invalid-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'never-created');
  assert.equal(run('query', '--home', home, '--unknown', 'x').status, 1);
  assert.equal(run('query', '--home', home, '--scope', path.join(root, 'absent.json')).status, 1);
  assert.equal(fs.existsSync(home), false);
  assert.equal(run('query', '--home', 'relative', '--scope', 'scope.json').value.error.code, 'INVALID_ARGS');
});

test('CLI returns a bounded failure when owned-lock release fails, without printing success', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-cli-close-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), organization = path.join(root, 'organization.json');
  fs.writeFileSync(organization, JSON.stringify({ primaryBotId: 'brain', botIds: ['brain'], spaces: [] }));
  const injector = path.join(root, 'inject-close.cjs');
  fs.writeFileSync(injector, `const fs=require('node:fs'); const old=fs.unlinkSync; fs.unlinkSync=function(file){ if(String(file).endsWith('/.openbot-node.lock')) throw new Error('injected'); return old.apply(this,arguments); };`);
  // Read the canonical lock name, rather than assuming its implementation name.
  const lockName = require('../src/node-instance-lock').LOCK_NAME;
  fs.writeFileSync(injector, fs.readFileSync(injector, 'utf8').replace('/.openbot-node.lock', '/' + lockName));
  const result = spawnSync(process.execPath, ['--require', injector, script, 'init', '--home', home, '--organization', organization], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(JSON.parse(result.stderr).error.code, 'LOCK_RELEASE_FAILED');
  const scope = path.join(root, 'scope.json');
  fs.writeFileSync(scope, JSON.stringify({ botId: 'brain', orgSpaceId: null, conversationId: 'owner-private', mode: 'private' }));
  assert.equal(run('query', '--home', home, '--scope', scope).status, 0);
});
