'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { writeJson } = require('../src/persistence');
const { BotCallStats, FILE_NAME, LIMITS } = require('../src/bot-call-stats');

function temporary(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-call-stats-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root;
}
const counters = (chat = 0, task = 0, space = 0) => ({ total: chat + task + space, chat, task, space });
const document = () => ({ schema: 1, since: 10, bots: { bot: counters(1) }, spaces: {}, incomplete: false });
function save(dir, doc = document()) { fs.writeFileSync(path.join(dir, FILE_NAME), JSON.stringify(doc), { mode: 0o600 }); }

test('constructing and reading absent statistics never initializes or writes', t => {
  const root = temporary(t), dir = path.join(root, 'absent'), calls = new BotCallStats({ dir });
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(calls.snapshot(), { status: 'not-started', since: null, bots: {}, spaces: {}, warning: '' });
  assert.equal(fs.existsSync(dir), false);
});

test('first real entry lazily writes atomic private counters and preserves since across restarts', t => {
  const root = temporary(t), dir = path.join(root, 'new'), calls = new BotCallStats({ dir, now: () => 10 });
  assert.equal(calls.record('bot', 'chat'), true);
  assert.equal(calls.record('bot', 'task'), true);
  assert.equal(calls.record('bot', 'space', { spaceId: 'dev' }), true);
  assert.equal(calls.record('bot', 'space', { spaceId: 'other' }), true);
  assert.equal(calls.record('other-bot', 'chat'), true);
  const restored = new BotCallStats({ dir, now: () => 999 });
  assert.equal(restored.record('bot', 'chat'), true);
  const result = restored.snapshot();
  assert.equal(result.status, 'recorded'); assert.equal(result.since, 10);
  assert.deepEqual(result.bots.bot, counters(2, 1, 2)); assert.deepEqual(result.bots['other-bot'], counters(1));
  assert.deepEqual(result.spaces.dev.bot, counters(0, 0, 1));
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, FILE_NAME)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, FILE_NAME + '.bak')).mode & 0o777, 0o600);
  result.bots.bot.total = 999;
  assert.equal(restored.snapshot().bots.bot.total, 5, 'snapshot is detached');
  assert.ok(!JSON.stringify(restored.snapshot()).includes(root), 'no paths or request contents are stored');
});

test('backup-only, corrupt or unsafe files do not restore old statistics or permit writing', async t => {
  for (const kind of ['backup-only', 'corrupt', 'symlink-file', 'symlink-dir', 'hardlink', 'public-file', 'public-backup', 'writable-home', 'oversize']) await t.test(kind, t => {
    let dir = temporary(t), file = path.join(dir, FILE_NAME); save(dir);
    if (kind === 'backup-only') fs.renameSync(file, file + '.bak');
    if (kind === 'corrupt') fs.writeFileSync(file, '{');
    if (kind === 'symlink-file') { fs.renameSync(file, file + '.real'); fs.symlinkSync(file + '.real', file); }
    if (kind === 'symlink-dir') { const alias = path.join(dir, 'alias'); fs.symlinkSync(dir, alias); dir = alias; }
    if (kind === 'hardlink') fs.linkSync(file, path.join(dir, 'hardlink'));
    if (kind === 'public-file') fs.chmodSync(file, 0o644);
    if (kind === 'public-backup') { fs.writeFileSync(file + '.bak', '{}'); fs.chmodSync(file + '.bak', 0o644); }
    if (kind === 'writable-home') fs.chmodSync(dir, 0o777);
    if (kind === 'oversize') fs.truncateSync(file, LIMITS.bytes + 1);
    const calls = new BotCallStats({ dir });
    assert.equal(calls.snapshot().status, 'unavailable'); assert.equal(calls.record('bot', 'chat'), false);
    assert.equal(calls.snapshot().status, 'unavailable');
    if (kind === 'backup-only') assert.equal(fs.existsSync(file), false);
    assert.ok(!fs.readdirSync(kind === 'symlink-dir' ? path.dirname(dir) : dir).some(name => name.endsWith('.tmp')));
  });
});

test('invalid source, identity, scope or timestamp never interrupts the real caller or writes', async t => {
  const cases = [ ['../bot', 'chat'], ['bot', 'health'], ['bot', 'space'], ['bot', 'space', { spaceId: '../x' }],
    ['bot', 'chat', { spaceId: 'x' }], ['bot', 'task', { id: 'secret' }], ['constructor', 'chat'] ];
  for (const args of cases) await t.test(JSON.stringify(args), t => {
    const dir = temporary(t), calls = new BotCallStats({ dir });
    assert.equal(calls.record(...args), false); assert.equal(calls.snapshot().status, 'unavailable'); assert.deepEqual(fs.readdirSync(dir), []);
  });
  const dir = temporary(t), calls = new BotCallStats({ dir, now: () => Infinity });
  assert.equal(calls.record('bot', 'chat'), false); assert.deepEqual(fs.readdirSync(dir), []);
});

test('non-integer, overflow, schema and bucket inconsistencies fail closed', async t => {
  const cases = [ doc => { doc.bots.bot.chat = -1; }, doc => { doc.bots.bot.chat = 0.5; },
    doc => { doc.bots.bot = counters(Number.MAX_SAFE_INTEGER); }, doc => { doc.since = NaN; },
    doc => { doc.secret = 'do not store'; }, doc => { doc.spaces.dev = { bot: counters(1) }; },
    doc => { doc.spaces.dev = { bot: counters(0, 0, 1) }; } ];
  for (let index = 0; index < cases.length; index++) await t.test(String(index), t => {
    const dir = temporary(t), doc = document(); cases[index](doc); save(dir, doc);
    const calls = new BotCallStats({ dir });
    if (index === 2) assert.equal(calls.snapshot().status, 'recorded');
    else assert.equal(calls.snapshot().status, 'unavailable');
    assert.equal(calls.record('bot', 'chat'), false); assert.equal(calls.snapshot().status, 'unavailable');
  });
});

test('bounded identities and space buckets cannot grow past configured limits', t => {
  const dir = temporary(t), doc = document();
  doc.bots = Object.fromEntries(Array.from({ length: LIMITS.bots }, (_, i) => ['bot' + i, counters()]));
  save(dir, doc);
  const calls = new BotCallStats({ dir });
  assert.equal(calls.snapshot().status, 'recorded'); assert.equal(calls.record('extra', 'chat'), false);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, FILE_NAME))).bots).length, LIMITS.bots);
  const spaces = document(); spaces.bots.bot = counters(0, 0, LIMITS.spaces);
  spaces.spaces = Object.fromEntries(Array.from({ length: LIMITS.spaces }, (_, i) => ['space' + i, { bot: counters(0, 0, 1) }]));
  save(dir, spaces);
  assert.equal(new BotCallStats({ dir }).record('bot', 'space', { spaceId: 'extra' }), false);
});

test('atomic write failure is unknown, does not replay an operation, and retains prior saved counts', t => {
  const dir = temporary(t); save(dir);
  let writes = 0;
  const calls = new BotCallStats({ dir, persist: () => { writes++; throw new Error('disk full'); } });
  assert.equal(calls.record('bot', 'chat'), false); assert.equal(writes, 1);
  assert.equal(calls.snapshot().status, 'unavailable'); assert.equal(calls.snapshot().bots.bot.total, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, FILE_NAME))).bots.bot.total, 1);
  calls.persist = writeJson;
  assert.equal(calls.record('bot', 'task'), true, 'a later distinct attempt may be recorded');
  assert.equal(calls.snapshot().bots.bot.total, 2); assert.equal(calls.snapshot().status, 'unavailable');
  assert.equal(new BotCallStats({ dir }).snapshot().status, 'unavailable', 'incomplete coverage survives a subsequent confirmed write');
});

test('throw after rename and no-op writers are not retried or reported as confirmed', t => {
  const dir = temporary(t); save(dir); let writes = 0;
  const calls = new BotCallStats({ dir, persist: (file, doc) => { writes++; writeJson(file, doc); throw new Error('after rename'); } });
  assert.equal(calls.record('bot', 'chat'), false); assert.equal(writes, 1);
  assert.equal(calls.snapshot().status, 'unavailable'); assert.equal(calls.snapshot().bots.bot.total, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, FILE_NAME))).bots.bot.total, 2);
  const empty = temporary(t), noOp = new BotCallStats({ dir: empty, persist: () => {} });
  assert.equal(noOp.record('bot', 'chat'), false); assert.equal(noOp.snapshot().status, 'unavailable');
});

test('read races fail closed and never rewrite the document', t => {
  const dir = temporary(t), file = path.join(dir, FILE_NAME); save(dir);
  const original = fs.readSync; let changed = false;
  fs.readSync = function (...args) { const value = original.apply(this, args); if (!changed) { changed = true; fs.appendFileSync(file, ' '); } return value; };
  try { assert.equal(new BotCallStats({ dir }).snapshot().status, 'unavailable'); }
  finally { fs.readSync = original; }
  assert.equal(fs.existsSync(file + '.bak'), false);
});
