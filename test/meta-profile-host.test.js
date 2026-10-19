'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { readProfileFile, retainedRecords, reservedBotIds } = require('../src/meta-profile-host');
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
