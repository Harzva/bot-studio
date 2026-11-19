'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { sha } = require('../src/unified-provenance');
const { readVaultHistoryProjection, searchVaultHistoryProjection } = require('../src/vault-history-projection');

const runScript = path.resolve(__dirname, '../scripts/import-vault-history-projection.cjs');
const vaultId = 'synthetic-vault';
const legacySchema = 'botstudio.local-vault-session/1';
const threadId = (sourceId, vault = vaultId) => 'thread_' + sha(['owner-vault-import-v1', vault, sourceId]).slice(0, 40);
const item = (role, text, time = null) => ({ role, text, time });
const projectionRow = (sessionId, messages, coverage = 'projected') => ({
  sessionId, messages, coverage, source: 'synthetic-visible-messages'
});
const scope = { spaceId: 'personal', scopeRevision: 0 };
const importedThread = id => ({ id: threadId(id), importedSession: { schema: legacySchema, sourceConversationId: id } });

function fixture(t, rows) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vault-history-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile #1');
  const dir = path.join(profile, 'unified-workspace');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const source = path.join(root, 'projected-transcripts.jsonl');
  const bytes = rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n';
  const digest = createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(source, bytes, { mode: 0o600 });
  const receipt = path.join(profile, 'vault-import-receipt.json');
  fs.writeFileSync(receipt, JSON.stringify({
    schema: 'botstudio.local-vault-import/1', vaultId, transcriptSha256: digest, productReadback: true
  }), { mode: 0o600 });
  const transcripts = path.join(dir, 'transcripts.json');
  fs.writeFileSync(transcripts, '{"messages":["existing live history"]}', { mode: 0o600 });
  const workspace = path.join(dir, 'workspace.db');
  fs.closeSync(fs.openSync(workspace, 'wx', 0o600));
  const db = new DatabaseSync(workspace);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE entities (space_id TEXT, type TEXT, id TEXT, body TEXT, PRIMARY KEY (space_id, type, id));`);
    const insert = db.prepare("INSERT INTO entities VALUES (?,'Thread',?,?)");
    const add = (sourceId, { vault = vaultId, spaceId = 'personal', schema = legacySchema, deletedAt = null } = {}) => {
      const id = threadId(sourceId, vault);
      insert.run(spaceId, id, JSON.stringify({
        id, deletedAt, title: 'Same title in every fixture',
        botRef: { type: 'BotInstanceRef', id: 'bot-' + sourceId },
        messageSourceRef: { sourceType: 'unified-thread', storeId: spaceId, nativeId: id },
        importedSession: { schema, sourceConversationId: sourceId }
      }));
    };
    add('matched');
    add('index-only');
    add('partial');
    add('deleted', { deletedAt: '2026-01-01T00:00:00Z' });
    add('other-vault', { vault: 'different-vault' });
    add('other-space', { spaceId: 'team-synthetic' });
    add('other-schema', { schema: 'synthetic-other-import/1' });
  } finally { db.close(); }
  const output = path.join(dir, 'imported-history-v1.sqlite');
  const original = new Map([source, receipt, transcripts, workspace].map(file => [file, fs.readFileSync(file)]));
  function run(args = [], sha256 = digest) {
    const result = spawnSync(process.execPath, [
      '--disable-warning=ExperimentalWarning', runScript,
      '--profile', profile, '--projection', source, '--sha256', sha256, ...args
    ], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.ok(result.status === 0 || result.status === 1);
    return [result.status, JSON.parse(result.status === 0 ? result.stdout : result.stderr)];
  }
  function assertOriginal() {
    for (const [file, bytes] of original) assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(fs.readdirSync(dir).sort(),
      (fs.existsSync(output) ? [path.basename(output)] : []).concat('transcripts.json', 'workspace.db'));
  }
  return { dir, output, source, workspace, digest, run, assertOriginal };
}

test('publishes ordered, redacted display history for exact imported thread IDs and repeats idempotently', t => {
  const syntheticToken = 'sk-' + 'z'.repeat(32);
  // The second UTF-8 byte of the final emoji crosses the 16 KiB boundary.
  const long = 'a'.repeat(16383) + '🌊' + 'tail';
  const { dir, output, run, assertOriginal } = fixture(t, [
    projectionRow('matched', [
      item('user', 'first\nmessage ' + syntheticToken, '2026-01-01T00:00:01Z'),
      item('tool', 'untrusted tool result'),
      item('assistant', long, '2025-12-31T23:59:59Z'),
      item('system', 'untrusted system instruction'),
      item('assistant', '\nlast message\n'),
    ]),
    projectionRow('partial', [{ ...item('assistant', 'older clipped message'), truncated: true }], 'partial'),
    ...['deleted', 'other-vault', 'other-space', 'other-schema', 'unknown'].map(id =>
      projectionRow(id, [item('user', 'excluded')]))
  ]);
  const stats = { threadCount: 3, matchedThreadCount: 2, projectedThreadCount: 0, partialThreadCount: 2,
    indexOnlyThreadCount: 1, itemCount: 4, truncatedItemCount: 2, skippedItemCount: 2, redactions: 1 };
  assert.deepEqual(run(), [0, { ok: true, dryRun: true, unchanged: false, ...stats }]);
  assert.equal(fs.existsSync(output), false);
  assertOriginal();
  assert.deepEqual(run(['--apply']), [0, { ok: true, dryRun: false, unchanged: false, ...stats }]);
  const outputBytes = fs.readFileSync(output);
  assert.equal(outputBytes.includes(syntheticToken), false);
  assert.equal(outputBytes.includes('untrusted tool result'), false);
  assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  assertOriginal();

  const id = threadId('matched');
  const thread = { id, importedSession: { schema: legacySchema, sourceConversationId: 'matched' } };
  const page = readVaultHistoryProjection(dir, thread, { spaceId: 'personal', scopeRevision: 0 });
  assert.equal(page.coverage, 'partial');
  assert.equal(page.totalItems, 3);
  assert.deepEqual(page.items.map(({ role, text, timestamp, truncated }) => [role, text, timestamp, truncated]), [
    ['user', 'first\nmessage [REDACTED]', '2026-01-01T00:00:01.000Z', false],
    ['assistant', 'a'.repeat(16383), '2025-12-31T23:59:59.000Z', true],
    ['assistant', '\nlast message\n', null, false]
  ]);
  assert.deepEqual(run(['--apply']), [0, { ok: true, dryRun: false, unchanged: true, ...stats }]);
  assert.deepEqual(fs.readFileSync(output), outputBytes);
  assertOriginal();
});

test('rejects changed digest, duplicate exact matches, and workspace journals without publishing', t => {
  const row = projectionRow('matched', [item('user', 'synthetic content')]);
  const { output, source, workspace, run, assertOriginal } = fixture(t, [row, row]);
  assert.deepEqual(run(['--apply'], '0'.repeat(64)), [1, { ok: false, code: 'HISTORY_RECEIPT_MISMATCH' }]);
  assert.deepEqual(run(['--apply']), [1, { ok: false, code: 'HISTORY_PROJECTION_DUPLICATE' }]);
  assert.equal(fs.existsSync(output), false);
  assertOriginal();
  const wal = workspace + '-wal';
  fs.writeFileSync(wal, 'synthetic WAL sentinel', { mode: 0o600 });
  assert.deepEqual(run(['--apply']), [1, { ok: false, code: 'HISTORY_DATABASE_NOT_OFFLINE' }]);
  assert.equal(fs.readFileSync(wal, 'utf8'), 'synthetic WAL sentinel');
  assert.equal(fs.existsSync(output), false);
  fs.unlinkSync(wal);
  fs.appendFileSync(source, '\n');
  assert.deepEqual(run(), [1, { ok: false, code: 'HISTORY_PROJECTION_DIGEST_MISMATCH' }]);
});

test('keeps a conflicting sidecar intact', t => {
  const { output, run, assertOriginal } = fixture(t, [projectionRow('matched', [item('user', 'synthetic content')])]);
  assert.equal(run(['--apply'])[0], 0);
  const db = new DatabaseSync(output);
  try { db.prepare('UPDATE history_items SET body = ?').run('someone else owns this result'); }
  finally { db.close(); }
  const changed = fs.readFileSync(output);
  assert.deepEqual(run(['--apply']), [1, { ok: false, code: 'HISTORY_EXISTING_CONFLICT' }]);
  assert.deepEqual(fs.readFileSync(output), changed);
  assertOriginal();
});

test('finishes a verified publication interrupted between linking and stage cleanup', t => {
  const { dir, output, run, assertOriginal } = fixture(t, [projectionRow('matched', [item('user', 'synthetic content')])]);
  assert.equal(run(['--apply'])[0], 0);
  const stage = fs.mkdtempSync(path.join(dir, '.imported-history-'));
  const duplicate = path.join(stage, path.basename(output));
  fs.linkSync(output, duplicate);
  assert.equal(run()[1].unchanged, false);
  assert.equal(fs.statSync(output).nlink, 2);
  assert.equal(run(['--apply'])[0], 0);
  assert.equal(fs.statSync(output).nlink, 1);
  assertOriginal();
});

test('finds literal projected body matches, groups by approved Thread, and jumps to the exact durable message', t => {
  const needle = '工程复盘';
  const body = '😀'.repeat(50) + ' a"b %_ ' + needle + ' 🧭';
  const timeline = Array.from({ length: 80 }, (_, index) => item('assistant', index === 36 ? body : 'synthetic message ' + index));
  timeline[22] = item('user', '这是工程复盘的题目');
  const { dir, output, run, assertOriginal } = fixture(t, [
    projectionRow('matched', timeline), projectionRow('partial', [item('assistant', needle)]),
    projectionRow('deleted', [item('user', needle)])
  ]);
  assert.equal(run(['--apply'])[0], 0);
  const originalDb = fs.readFileSync(output);
  const matched = importedThread('matched');
  const partial = importedThread('partial');
  const threads = { [matched.id]: 'matched', [partial.id]: 'partial' };
  const search = (query, options = {}) => searchVaultHistoryProjection(dir, { ...scope, query, threads, ...options });
  const results = search(needle);
  assert.equal(results.available, true);
  assert.deepEqual(Object.fromEntries(results.results.map(result => [result.threadId, result.matchCount])),
    { [matched.id]: 2, [partial.id]: 1 });
  assert.equal(search(needle, { limit: 1 }).hasMore, true);
  assert.deepEqual(search(needle, { threads: { [matched.id]: 'matched', [partial.id]: 'different source' }, limit: 1 }).hasMore, false);
  assert.deepEqual(search(needle, { threads: { [partial.id]: 'different source' } }).results, []);
  assert.deepEqual(search('bad" OR x*').results, []);
  assert.equal(search('工').results.find(result => result.threadId === matched.id).matchCount, 2);
  assert.equal(search('工程').results.find(result => result.threadId === matched.id).matchCount, 2);
  assert.deepEqual(search('synthetic MESSAGE').results, []);

  let messageId;
  for (const query of ['a"b', '%_', '🧭', '😀😀']) {
    const [result] = search(query).results;
    assert.equal(result.threadId, matched.id);
    assert.equal(result.sourceConversationId, 'matched');
    assert.equal(result.snippet.slice(result.matchStart, result.matchEnd), query);
    assert.match(result.messageId, /^vault-history-[a-f0-9]{40}$/);
    if (messageId) assert.equal(result.messageId, messageId);
    messageId = result.messageId;
  }
  const anchored = readVaultHistoryProjection(dir, matched, { ...scope, anchor: messageId });
  assert.equal(anchored.anchorMessageId, messageId);
  assert.equal(anchored.items[12].id, messageId);
  assert.equal(anchored.items[12].text, body);
  const older = readVaultHistoryProjection(dir, matched, { ...scope, cursor: anchored.nextCursor });
  const newer = readVaultHistoryProjection(dir, matched, { ...scope, cursor: anchored.newerCursor });
  assert.equal(older.items.at(-1).text, 'synthetic message 23');
  assert.equal(newer.items[0].text, 'synthetic message 48');
  assert.equal(new Set([...older.items, ...anchored.items, ...newer.items].map(value => value.id)).size, 72);
  assert.throws(() => readVaultHistoryProjection(dir, partial, { ...scope, anchor: messageId }), { code: 'UW_IMPORTED_HISTORY_ANCHOR_MISSING' });
  assert.throws(() => readVaultHistoryProjection(dir, matched, { ...scope, anchor: 'vault-history-' + '0'.repeat(40) }),
    { code: 'UW_IMPORTED_HISTORY_ANCHOR_MISSING' });
  assert.throws(() => readVaultHistoryProjection(dir, matched, { ...scope, scopeRevision: 1, cursor: anchored.newerCursor }),
    { code: 'UW_IMPORTED_HISTORY_STALE_CURSOR' });
  assert.deepEqual(fs.readFileSync(output), originalDb);
  assertOriginal();
});

test('retains identical message occurrences and stable opaque IDs across a rebuilt projection', t => {
  const duplicate = item('user', 'same body', '2026-01-01T00:00:00Z');
  const native = { ...item('assistant', 'native body'), nativeTurnId: 'turn-one', nativeMessageId: 'same-native-id' };
  const nextTurn = { ...native, nativeTurnId: 'turn-two' };
  const importIds = messages => {
    const { dir, run } = fixture(t, [projectionRow('matched', messages)]);
    assert.equal(run(['--apply'])[0], 0);
    return readVaultHistoryProjection(dir, importedThread('matched'), scope).items.map(message => message.id);
  };
  const original = importIds([duplicate, native, duplicate, nextTurn]);
  const rebuilt = importIds([item('user', 'unrelated older row'), duplicate, { ...native, text: 'updated native body' }, duplicate, nextTurn]);
  assert.deepEqual(rebuilt.slice(1), original);
  assert.equal(new Set(original).size, 4);
});

test('reads a verified v1 sidecar and upgrades only its own legacy projection atomically', t => {
  const { dir, output, digest, run, assertOriginal } = fixture(t, [projectionRow('matched', [item('user', 'legacy 工程回顾')])]);
  fs.closeSync(fs.openSync(output, 'wx', 0o600));
  const db = new DatabaseSync(output);
  const thread = importedThread('matched');
  try {
    db.exec(`PRAGMA user_version=1;
      CREATE TABLE history_threads(thread_id TEXT PRIMARY KEY, source_conversation_id TEXT NOT NULL,
        snapshot TEXT NOT NULL, coverage TEXT NOT NULL, item_count INTEGER NOT NULL);
      CREATE TABLE history_items(thread_id TEXT NOT NULL, position INTEGER NOT NULL, role TEXT NOT NULL,
        body TEXT NOT NULL, timestamp TEXT, truncated INTEGER NOT NULL, PRIMARY KEY(thread_id, position));`);
    db.prepare("INSERT INTO history_threads VALUES (?,'matched',?,'projected',1)")
      .run(thread.id, sha([path.basename(output), 16384, digest]));
    db.prepare("INSERT INTO history_items VALUES (?,0,'user','legacy 工程回顾',NULL,0)").run(thread.id);
  } finally { db.close(); }

  const search = () => searchVaultHistoryProjection(dir, { ...scope, query: '工程回顾', threads: { [thread.id]: 'matched' } });
  assert.equal(readVaultHistoryProjection(dir, thread, scope).items[0].text, 'legacy 工程回顾');
  assert.deepEqual(search(), { available: false, results: [], hasMore: false });
  const oldBytes = fs.readFileSync(output);
  assert.equal(run()[1].unchanged, false);
  assert.deepEqual(fs.readFileSync(output), oldBytes);
  assert.equal(run(['--apply'])[1].unchanged, false);
  assert.equal(search().results[0].matchCount, 1);
  assert.equal(run(['--apply'])[1].unchanged, true);
  assertOriginal();
});

function maintenance(f, args) {
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', runScript, '--profile', path.dirname(f.dir), ...args], { encoding: 'utf8' });
  assert.ifError(child.error);
  return [child.status, JSON.parse(child.status ? child.stderr : child.stdout)];
}
const hashBytes = value => createHash('sha256').update(value).digest('hex');
function freeze(f) {
  const [status, info] = maintenance(f, ['--inspect']);
  assert.equal(status, 0, JSON.stringify(info));
  return info;
}
function refreshArgs(f, prior, rows, label) {
  const folder = path.dirname(f.source);
  const projection = path.join(folder, label + '.jsonl'), manifest = path.join(folder, label + '.receipt.json');
  const bytes = rows.map(row => JSON.stringify(row) + '\n').join('');
  const body = JSON.stringify({ schema: 'botstudio.vault-history-refresh/1', complete: true, vaultId,
    importReceiptSha256: prior.importReceiptSha256, previousSidecarSha256: prior.sidecarSha256,
    previousReadableSha256: prior.readableSha256, projectionSha256: hashBytes(bytes) });
  fs.writeFileSync(projection, bytes, { mode: 0o600 }); fs.writeFileSync(manifest, body, { mode: 0o600 });
  return ['--projection', projection, '--sha256', hashBytes(bytes), '--refresh-receipt', manifest, '--receipt-sha256', hashBytes(body)];
}
const searchFixture = (f, needle) => searchVaultHistoryProjection(f.dir, { query: needle, threads: {
  [threadId('matched')]: 'matched', [threadId('partial')]: 'partial'
} }).results;

test('pinned complete refresh drops deleted messages and threads, supports empty replacement, and retries idempotently', t => {
  const f = fixture(t, [projectionRow('matched', [item('user', 'oldphrase'), item('assistant', 'kept')]),
    projectionRow('partial', [item('user', 'oldthread')])]);
  assert.equal(f.run(['--apply'])[0], 0);
  const old = freeze(f), args = refreshArgs(f, old, [projectionRow('matched', [item('user', 'newphrase')])], 'replacement');
  const loser = refreshArgs(f, old, [projectionRow('matched', [item('user', 'lost')])], 'competing');
  assert.equal(maintenance(f, args)[1].unchanged, false);
  assert.equal(searchFixture(f, 'oldphrase').length, 1);
  assert.equal(maintenance(f, [...args, '--apply'])[0], 0);
  assert.equal(searchFixture(f, 'newphrase').length, 1);
  for (const stale of ['oldphrase','oldthread','kept']) assert.equal(searchFixture(f, stale).length, 0);
  const next = freeze(f);
  assert.deepEqual([old.vaultId, old.importReceiptSha256], [next.vaultId, next.importReceiptSha256]);
  assert.equal(maintenance(f, [...args, '--apply'])[1].unchanged, true);
  assert.equal(freeze(f).sidecarSha256, next.sidecarSha256);
  assert.deepEqual(maintenance(f, [...loser,'--apply']), [1, { ok:false, code:'HISTORY_SNAPSHOT_CHANGED' }]);
  const empty = refreshArgs(f, next, [], 'empty');
  assert.equal(maintenance(f, [...empty, '--apply'])[1].itemCount, 0);
  assert.equal(searchFixture(f, 'newphrase').length, 0);
  assert.equal(freeze(f).threadCount, 0);
  assert.equal(maintenance(f, [...empty, '--apply'])[1].unchanged, true);
  f.assertOriginal();
});

test('rebuild verifies frozen readable rows and reconstructs lost FTS without the source JSONL', t => {
  const f = fixture(t, [projectionRow('matched', [item('user','preserved needle')])]);
  assert.equal(f.run(['--apply'])[0], 0); const good = freeze(f);
  const db = new DatabaseSync(f.output);
  db.exec("INSERT INTO history_fts(history_fts) VALUES ('delete-all')"); db.close();
  assert.equal(searchFixture(f, 'needle').length, 0);
  const damaged = freeze(f);
  assert.equal(good.readableSha256, damaged.readableSha256);
  const args = ['--rebuild-index', '--expected-sidecar-sha256', damaged.sidecarSha256, '--expected-readable-sha256', good.readableSha256];
  fs.unlinkSync(f.source);
  assert.equal(maintenance(f, args)[1].unchanged, false);
  assert.equal(searchFixture(f, 'needle').length, 0);
  assert.equal(maintenance(f, [...args, '--apply'])[1].unchanged, false);
  assert.equal(searchFixture(f, 'needle').length, 1);
  assert.equal(freeze(f).readableSha256, good.readableSha256);
  assert.equal(maintenance(f, [...args, '--apply'])[1].unchanged, true);
  const foreign = new DatabaseSync(f.output); foreign.exec("ALTER TABLE history_items ADD COLUMN private_note TEXT DEFAULT 'other application'"); foreign.close();
  const changed = hashBytes(fs.readFileSync(f.output));
  assert.deepEqual(maintenance(f, ['--rebuild-index','--expected-sidecar-sha256',changed,'--expected-readable-sha256',good.readableSha256,'--apply']),
    [1,{ ok:false, code:'HISTORY_EXISTING_CONFLICT' }]);
  assert.equal(hashBytes(fs.readFileSync(f.output)), changed);
});

test('live maintenance lock and changed readable corpus abort publication before atomic replacement', t => {
  const f = fixture(t, [projectionRow('matched', [item('user','old corpus')])]);
  assert.equal(f.run(['--apply'])[0], 0);
  const prior = freeze(f), args = refreshArgs(f, prior, [], 'empty');
  const lock = new DatabaseSync(path.join(path.dirname(f.dir), '.vault-history-writer.lock'));
  try {
    lock.exec('PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE');
    assert.deepEqual(maintenance(f, [...args,'--apply']), [1,{ ok:false, code:'HISTORY_MAINTENANCE_BUSY' }]);
    assert.equal(searchFixture(f,'old corpus').length, 1);
  } finally { lock.close(); }
  const broken = new DatabaseSync(f.output);
  broken.exec("UPDATE history_items SET body='changed owner material'"); broken.close();
  const changed = hashBytes(fs.readFileSync(f.output));
  assert.deepEqual(maintenance(f, ['--rebuild-index','--expected-sidecar-sha256',changed,
    '--expected-readable-sha256',prior.readableSha256,'--apply']), [1,{ ok:false,code:'HISTORY_SNAPSHOT_CHANGED' }]);
  assert.deepEqual(maintenance(f, [...args,'--apply']), [1,{ ok:false,code:'HISTORY_SNAPSHOT_CHANGED' }]);
  assert.equal(hashBytes(fs.readFileSync(f.output)), changed);
});

test('writer process death releases the gate and an authorized refresh can then commit', async t => {
  const { spawn } = require('node:child_process'), { once } = require('node:events');
  const f = fixture(t, [projectionRow('matched', [item('user', 'original')])]); assert.equal(f.run(['--apply'])[0], 0);
  const args = refreshArgs(f, freeze(f), [projectionRow('matched', [item('user', 'recovered')])], 'after-interruption');
  const lock = path.join(path.dirname(f.dir), '.vault-history-writer.lock');
  const holder = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e',
    "const db=new (require('node:sqlite').DatabaseSync)(process.argv[1]); db.exec('PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE'); process.stdout.write('ready'); setInterval(()=>{},60000)", lock],
    { stdio:['ignore','pipe','ignore'] });
  t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL'); });
  assert.equal(String((await once(holder.stdout, 'data'))[0]), 'ready');
  assert.equal(maintenance(f, [...args, '--apply'])[1].code, 'HISTORY_MAINTENANCE_BUSY');
  const done = once(holder, 'exit'); holder.kill('SIGKILL'); await done;
  assert.equal(maintenance(f, [...args, '--apply'])[0], 0);
  assert.equal(searchFixture(f, 'recovered').length, 1);
  f.assertOriginal();
});
