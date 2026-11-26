'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { normalizeGoalSupervision, readProjectGoalDirectoryIdentity,
  readProjectGoalEvidence, sameProjectGoalEvidence, readProjectGoalRegressionInput } = require('../src/project-goal-evidence');

const supportsAnchoredIO = ['darwin', 'linux'].includes(process.platform);
const check = { file: 'docs/delivery.txt', contains: '完成 [A].' };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pg-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'lease');
  const docs = path.join(root, 'docs');
  fs.mkdirSync(docs, { recursive: true });
  return { temp, root, docs, lease: { worktreePath: root }, target: path.join(root, check.file) };
}

test('normalizes only the specified Bot ID and literal check', () => {
  assert.equal(normalizeGoalSupervision(), null);
  assert.equal(normalizeGoalSupervision(null), null);
  const input = { supervisorBotId: 'bot_09-abc', check: { ...check, contains: ' 完成 [A].\n' } };
  assert.deepEqual(normalizeGoalSupervision(input), input);
  assert.notEqual(normalizeGoalSupervision(input).check, input.check);
  for (const value of [false, [], {}, { ...input, rounds: 2 }, { ...input, supervisorBotId: 'a/b' },
    { ...input, check: { ...check, command: 'node' } }, { ...input, check: { ...check, contains: '  ' } },
    { ...input, check: { ...check, contains: 'a\0b' } }, { ...input, check: { ...check, contains: '验'.repeat(334) } }]) {
    assert.throws(() => normalizeGoalSupervision(value), { code: 'GOAL_SUPERVISION_INVALID' });
  }
  for (const file of ['../private', 'a/../b', 'a//b', 'a/./b', 'a/', '/absolute', 'C:x', 'a\\b',
    'a/\0x', '.git', 'a/.Git/config', 'a/.env.local', '\ud800']) {
    assert.throws(() => normalizeGoalSupervision({ ...input, check: { ...check, file } }), { code: 'GOAL_SUPERVISION_INVALID' });
  }
});

test('the regression check accepts only a registered ID in a single round', () => {
  const input = { supervisorBotId: 'bot_09-abc', check: { kind: 'regression', checkId: 'goal-status-retry' } };
  assert.deepEqual(normalizeGoalSupervision(input), input);
  for (const value of [{ ...input, autoRepair: true }, { ...input, check: { ...input.check, checkId: 'unknown' } },
    { ...input, check: { ...input.check, file: 'a.js' } }, { ...input, check: { ...input.check, command: 'node' } }]) {
    assert.throws(() => normalizeGoalSupervision(value), { code: 'GOAL_SUPERVISION_INVALID' });
  }
});

test('regression captures only the supported source, and later reads never rerun the test', { skip: !supportsAnchoredIO }, t => {
  const { lease, root } = fixture(t);
  const regression = { kind: 'regression', checkId: 'goal-status-retry' };
  const file = path.join(root, 'renderer/openbot-session-health.js');
  const body = 'candidate text only for the test runner\n';
  assert.equal(readProjectGoalEvidence(lease, regression).status, 'unknown');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, body);
  const captured = readProjectGoalRegressionInput(lease, regression);
  assert.equal(captured.source, body);
  assert.equal(captured.evidence.status, 'captured');
  assert.equal(captured.evidence.sha256, sha256(body));
  assert.doesNotMatch(JSON.stringify(captured.evidence), /candidate text only/);
  const passed = { ...captured.evidence, status: 'passed', report: { assertionPassed: true } };
  assert.equal(sameProjectGoalEvidence(passed, readProjectGoalEvidence(lease, regression)), true);
  fs.writeFileSync(file, 'changed');
  assert.equal(sameProjectGoalEvidence(passed, readProjectGoalEvidence(lease, regression)), false);
});

test('records a durable digest of a literal match and distinguishes missing file and missing text', { skip: !supportsAnchoredIO }, t => {
  const { lease, target } = fixture(t);
  const missing = readProjectGoalEvidence(lease, check);
  assert.equal(missing.status, 'failed');
  assert.equal(missing.code, 'GOAL_EVIDENCE_FILE_MISSING');
  assert.equal(missing.sha256, null);
  assert.equal(readProjectGoalEvidence(lease, { ...check, file: 'new-directory/delivery.txt' }).code, 'GOAL_EVIDENCE_FILE_MISSING');

  fs.writeFileSync(target, '完成 A.\n');
  const failed = readProjectGoalEvidence(lease, check);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'GOAL_EVIDENCE_LITERAL_MISSING');
  assert.equal(failed.sha256, sha256('完成 A.\n'));

  const body = Buffer.from(`private fixture\n${check.contains}\n`);
  fs.writeFileSync(target, body);
  const passed = readProjectGoalEvidence(lease, check);
  assert.equal(passed.status, 'passed');
  assert.equal(passed.path, check.file);
  assert.equal(passed.checkSha256, sha256(check.contains));
  assert.equal(passed.sha256, sha256(body));
  assert.equal(passed.bytes, body.length);
  assert.deepEqual(passed.directoryIdentity, readProjectGoalDirectoryIdentity(lease));
  assert.doesNotMatch(JSON.stringify(passed), /private fixture|完成 \[A\]/u);
  assert.equal(sameProjectGoalEvidence(passed, readProjectGoalEvidence(lease, check)), true);
  assert.equal(sameProjectGoalEvidence(passed, readProjectGoalEvidence(lease, { ...check, contains: 'private' })), false);
  assert.equal(sameProjectGoalEvidence({ ...passed, directoryIdentity: {} }, passed), false);
  assert.equal(sameProjectGoalEvidence(missing, missing), false);
});

test('rejects links and never returns raw private paths', { skip: !supportsAnchoredIO }, t => {
  const { temp, root, lease, docs, target } = fixture(t);
  const outside = path.join(temp, 'outside');
  fs.mkdirSync(outside);
  const outsideFile = path.join(outside, 'delivery.txt');
  fs.writeFileSync(outsideFile, check.contains);
  fs.symlinkSync(outsideFile, target);
  const leafLink = readProjectGoalEvidence(lease, check);
  assert.equal(leafLink.status, 'unknown');
  assert.equal(leafLink.code, 'GOAL_EVIDENCE_UNSAFE');
  assert.equal(leafLink.sha256, null);
  assert.equal(JSON.stringify(leafLink).includes(temp), false);

  fs.unlinkSync(target);
  fs.linkSync(outsideFile, target);
  assert.equal(readProjectGoalEvidence(lease, check).code, 'GOAL_EVIDENCE_UNSAFE');

  fs.renameSync(docs, path.join(root, 'old-docs'));
  fs.symlinkSync(outside, docs);
  assert.equal(readProjectGoalEvidence(lease, check).code, 'GOAL_EVIDENCE_UNSAFE');

  fs.symlinkSync(root, path.join(temp, 'linked-lease'));
  assert.throws(() => readProjectGoalDirectoryIdentity({ worktreePath: path.join(temp, 'linked-lease') }), { code: 'GOAL_EVIDENCE_UNSAFE' });
  assert.equal(readProjectGoalEvidence(lease, { ...check, file: '../outside/delivery.txt' }).code, 'GOAL_SUPERVISION_INVALID');
});

test('rejects a Unix socket and a directory leaf', { skip: !supportsAnchoredIO }, async t => {
  const { lease, target, root } = fixture(t);
  fs.mkdirSync(target);
  assert.equal(readProjectGoalEvidence(lease, check).code, 'GOAL_EVIDENCE_UNSAFE');

  const server = net.createServer();
  const socket = path.join(root, 's');
  await new Promise((resolve, reject) => server.on('error', reject).listen(socket, resolve));
  try {
    const receipt = readProjectGoalEvidence(lease, { ...check, file: 's' });
    assert.equal(receipt.status, 'unknown');
    assert.equal(receipt.code, 'GOAL_EVIDENCE_UNSAFE');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('enforces the 256 KiB bound and denies binary data', { skip: !supportsAnchoredIO }, t => {
  const { lease, target } = fixture(t);
  const cap = 256 * 1024;
  const body = Buffer.alloc(cap, 97);
  body.write(check.contains);
  fs.writeFileSync(target, body);
  assert.equal(readProjectGoalEvidence(lease, check).bytes, cap);
  fs.appendFileSync(target, 'x');
  assert.equal(readProjectGoalEvidence(lease, check).code, 'GOAL_EVIDENCE_TOO_LARGE');
  fs.writeFileSync(target, Buffer.concat([Buffer.from(check.contains), Buffer.from([255])]));
  assert.equal(readProjectGoalEvidence(lease, check).code, 'GOAL_EVIDENCE_NOT_UTF8');
});

test('rejects replacing a target with identical bytes before acceptance', { skip: !supportsAnchoredIO }, t => {
  const { lease, target } = fixture(t);
  fs.writeFileSync(target, check.contains);
  const original = readProjectGoalEvidence(lease, check);
  fs.renameSync(target, target + '.first');
  fs.writeFileSync(target, check.contains);
  const fresh = readProjectGoalEvidence(lease, check);
  assert.equal(original.status, 'passed');
  assert.equal(fresh.status, 'passed');
  assert.equal(original.sha256, fresh.sha256);
  assert.equal(sameProjectGoalEvidence(original, fresh), false);
});

test('rejects a directory replacement even when the anchored descriptor can still read', { skip: !supportsAnchoredIO }, t => {
  const { lease, docs, target } = fixture(t);
  fs.writeFileSync(target, check.contains);
  const originalRead = fs.readSync;
  let replaced = false;
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    if (!replaced) {
      replaced = true;
      fs.renameSync(docs, docs + '.first');
      fs.mkdirSync(docs);
      fs.writeFileSync(target, check.contains);
    }
    return originalRead(fd, ...args);
  });
  const receipt = readProjectGoalEvidence(lease, check);
  assert.equal(replaced, true);
  assert.equal(receipt.status, 'unknown');
  assert.equal(receipt.code, 'GOAL_EVIDENCE_CHANGED');
  assert.equal(receipt.sha256, null);
});
