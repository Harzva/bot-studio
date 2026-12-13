'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createDesktopFollowupQueue } = require('../src/desktop-followup-queue');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-followup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'queue.json');
  return { dir, file, queue: createDesktopFollowupQueue(file) };
}
const add = (queue, botId, id, afterStreamId = 'parent', text = id) => queue.enqueue(botId, { id, text, afterStreamId });
const code = expected => error => error.code === expected;

test('enqueue is durable and idempotent; returned rows cannot mutate the journal', t => {
  const { queue, file } = fixture(t);
  const row = add(queue, 'bot-a', 'first');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const bytes = fs.readFileSync(file, 'utf8');
  assert.deepEqual(add(queue, 'bot-a', 'first'), row);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.throws(() => add(queue, 'bot-a', 'first', 'parent', 'different'), code('FOLLOWUP_CONFLICT'));
  row.text = 'external mutation';
  const listed = queue.list('bot-a');
  listed[0].status = 'starting';
  listed.push({ id: 'injected' });
  assert.deepEqual(queue.list('bot-a').map(row => [row.text, row.status]), [['first', 'waiting']]);
  assert.equal(createDesktopFollowupQueue(file).list('bot-a')[0].text, 'first');
});

test('claim is exact-parent FIFO, persisted before return and isolated by bot', t => {
  const { queue, file } = fixture(t);
  add(queue, 'a', 'other-parent', 'other');
  add(queue, 'a', 'one');
  add(queue, 'a', 'two');
  add(queue, 'b', 'one');
  assert.equal(queue.claim('a', 'wrong'), null);
  assert.equal(queue.claim('a', 'parent').id, 'one');
  assert.equal(JSON.parse(fs.readFileSync(file)).rows.find(row => row.botId === 'a' && row.id === 'one').status, 'starting');
  assert.equal(queue.claim('a', 'parent'), null);
  assert.equal(queue.claim('a', 'other'), null);
  assert.equal(queue.claim('b', 'parent').id, 'one');
});

test('finish removes only the starting row and atomically advances its bot tail', t => {
  const { queue, file } = fixture(t);
  add(queue, 'a', 'one'); add(queue, 'a', 'two'); add(queue, 'a', 'three', 'other');
  add(queue, 'b', 'one');
  queue.claim('a', 'parent');
  assert.equal(queue.finish('a', 'one', 'child').id, 'one');
  assert.deepEqual(queue.list('a').map(row => [row.id, row.afterStreamId]), [['two', 'child'], ['three', 'other']]);
  assert.equal(queue.list('b')[0].afterStreamId, 'parent');
  assert.equal(queue.claim('a', 'parent'), null);
  assert.equal(queue.claim('a', 'child').id, 'two');
  assert.equal(JSON.parse(fs.readFileSync(file)).rows.some(row => row.botId === 'a' && row.id === 'one'), false);
});

test('starting rows cannot be edited or removed; review edits never replay them', t => {
  const { queue } = fixture(t);
  add(queue, 'a', 'one');
  assert.equal(queue.edit('a', 'one', 'revised').text, 'revised');
  queue.claim('a', 'parent');
  assert.throws(() => queue.edit('a', 'one', 'bad'), code('FOLLOWUP_STATE'));
  assert.throws(() => queue.remove('a', 'one'), code('FOLLOWUP_STATE'));
  assert.equal(queue.hold('a', 'one').status, 'review');
  assert.equal(queue.edit('a', 'one', 'reviewed text').status, 'review');
  assert.equal(queue.claim('a', 'parent'), null);
  assert.throws(() => queue.finish('a', 'one', 'child'), code('FOLLOWUP_STATE'));
  assert.equal(queue.remove('b', 'one'), null);
  assert.equal(queue.remove('a', 'one').text, 'reviewed text');
  assert.equal(queue.remove('a', 'one'), null);
});

test('explicit correction rebase changes only waiting rows in the matching bot and parent', t => {
  const { queue } = fixture(t);
  add(queue, 'a', 'review'); queue.claim('a', 'parent'); queue.hold('a', 'review');
  add(queue, 'a', 'starting'); queue.claim('a', 'parent');
  add(queue, 'a', 'waiting'); add(queue, 'a', 'different-parent', 'other'); add(queue, 'b', 'waiting');
  assert.equal(queue.rebase('a', 'parent', 'correction'), 1);
  assert.deepEqual(queue.list('a').map(row => [row.id, row.afterStreamId]), [
    ['review', 'parent'], ['starting', 'parent'], ['waiting', 'correction'], ['different-parent', 'other'],
  ]);
  assert.equal(queue.list('b')[0].afterStreamId, 'parent');
});

test('restart durably holds an uncertain claim and never automatically replays it', t => {
  const { queue, file } = fixture(t);
  add(queue, 'a', 'one'); queue.claim('a', 'parent');
  const reopened = createDesktopFollowupQueue(file);
  assert.equal(reopened.list('a')[0].status, 'review');
  assert.equal(JSON.parse(fs.readFileSync(file)).rows[0].status, 'review');
  assert.equal(reopened.claim('a', 'parent'), null);
  assert.equal(createDesktopFollowupQueue(file).list('a')[0].status, 'review');
  assert.throws(() => queue.finish('a', 'one', 'child'), code('FOLLOWUP_RECOVERY_REQUIRED'));
});

test('six-per-bot and hundred-total bounds include review/starting rows; retries consume no slot', t => {
  const { queue } = fixture(t);
  for (let i = 0; i < 6; i += 1) add(queue, 'a', `q${i}`);
  queue.claim('a', 'parent'); queue.hold('a', 'q0');
  assert.throws(() => add(queue, 'a', 'seventh'), code('FOLLOWUP_LIMIT'));
  assert.equal(add(queue, 'a', 'q0').status, 'review');
  for (let i = 6; i < 100; i += 1) add(queue, `b${Math.floor(i / 6)}`, `q${i}`);
  assert.throws(() => add(queue, 'fresh-bot', 'overflow'), code('FOLLOWUP_LIMIT'));
  assert.equal(add(queue, 'a', 'q1').id, 'q1');
  queue.remove('a', 'q1');
  assert.equal(add(queue, 'fresh-bot', 'replacement').status, 'waiting');
});

test('validates exact IDs and UTF-8 byte bounds without trimming text', t => {
  const { queue } = fixture(t);
  for (const id of ['', ' x', 'x ', '../x', 'x/y', 'x\n', 5, 'a'.repeat(201)]) {
    assert.throws(() => queue.list(id), code('FOLLOWUP_INVALID'));
    assert.throws(() => add(queue, 'a', id), code('FOLLOWUP_INVALID'));
    assert.throws(() => queue.claim('a', id), code('FOLLOWUP_INVALID'));
  }
  assert.throws(() => queue.remove('a', undefined), code('FOLLOWUP_INVALID'));
  assert.throws(() => queue.edit('a', undefined, 'text'), code('FOLLOWUP_INVALID'));
  for (const text of ['', ' \n ', null, 'x'.repeat(16385), '界'.repeat(5462)]) {
    assert.throws(() => add(queue, 'a', 'bad', 'parent', text), code('FOLLOWUP_INVALID'));
  }
  assert.equal(add(queue, 'a', 'ascii', 'parent', 'x'.repeat(16384)).text.length, 16384);
  assert.equal(Buffer.byteLength(add(queue, 'a', 'unicode', 'parent', '界'.repeat(5461) + 'x').text), 16384);
  assert.equal(add(queue, 'a', 'spaces', 'parent', '  keep spaces  ').text, '  keep spaces  ');
});

test('malformed/invalid journals fail closed without consulting a valid backup', t => {
  const { queue, file } = fixture(t);
  add(queue, 'a', 'one');
  const valid = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file + '.bak', valid, { mode: 0o600 });
  const invalid = [
    '{broken', JSON.stringify({ schema: 'future', rows: [] }),
    JSON.stringify({ ...JSON.parse(valid), rows: [{ ...JSON.parse(valid).rows[0], status: 'sent' }] }),
    JSON.stringify({ ...JSON.parse(valid), rows: [...JSON.parse(valid).rows, ...JSON.parse(valid).rows] }),
  ];
  for (const raw of invalid) {
    fs.writeFileSync(file, raw);
    assert.throws(() => createDesktopFollowupQueue(file), code('FOLLOWUP_RECOVERY_REQUIRED'));
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), valid);
});

test('rejects symlink, hardlink and nonprivate journals without touching their target', t => {
  const { queue, file, dir } = fixture(t);
  add(queue, 'a', 'one');
  const saved = path.join(dir, 'saved.json'); fs.renameSync(file, saved);
  fs.symlinkSync(saved, file);
  assert.throws(() => createDesktopFollowupQueue(file), code('FOLLOWUP_RECOVERY_REQUIRED'));
  fs.unlinkSync(file); fs.linkSync(saved, file);
  assert.throws(() => createDesktopFollowupQueue(file), code('FOLLOWUP_RECOVERY_REQUIRED'));
  fs.unlinkSync(file); fs.renameSync(saved, file); fs.chmodSync(file, 0o644);
  assert.throws(() => createDesktopFollowupQueue(file), code('FOLLOWUP_RECOVERY_REQUIRED'));
});

test('an unconfirmed post-rename claim seals the owner and reopens as review', t => {
  const { queue, file } = fixture(t);
  add(queue, 'a', 'one');
  const rename = fs.renameSync;
  fs.renameSync = (...args) => { rename(...args); throw Object.assign(new Error('injected post-rename interruption'), { code: 'EIO' }); };
  try { assert.throws(() => queue.claim('a', 'parent'), code('FOLLOWUP_RECOVERY_REQUIRED')); }
  finally { fs.renameSync = rename; }
  assert.throws(() => queue.list('a'), code('FOLLOWUP_RECOVERY_REQUIRED'));
  assert.equal(createDesktopFollowupQueue(file).list('a')[0].status, 'review');
});

test('a pre-rename failure returns no claim and does not overwrite the last durable state', t => {
  const { queue, file } = fixture(t);
  add(queue, 'a', 'one');
  const before = fs.readFileSync(file), rename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('injected write failure'), { code: 'EIO' }); };
  try { assert.throws(() => queue.claim('a', 'parent'), code('FOLLOWUP_RECOVERY_REQUIRED')); }
  finally { fs.renameSync = rename; }
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(createDesktopFollowupQueue(file).list('a')[0].status, 'waiting');
});

test('another owner or external corruption cannot be silently overwritten', t => {
  const { queue, file } = fixture(t);
  const stale = createDesktopFollowupQueue(file);
  add(queue, 'a', 'one');
  assert.throws(() => add(stale, 'b', 'lost-update'), code('FOLLOWUP_RECOVERY_REQUIRED'));
  fs.writeFileSync(file, '{corrupted');
  assert.throws(() => queue.claim('a', 'parent'), code('FOLLOWUP_RECOVERY_REQUIRED'));
  assert.equal(fs.readFileSync(file, 'utf8'), '{corrupted');
});
