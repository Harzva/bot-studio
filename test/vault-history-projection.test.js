'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { UnifiedWorkspaceService, fields } = require('../src/unified-workspace-service');

const scope = { spaceId: 'personal', scopeRevision: 1 };
const sourceConversationId = 'fixture-conversation';

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'openbot-vault-history-'));
  const dir = path.join(home, 'fixture #1?', 'unified-workspace');
  const bots = [{ id: 'fixture-bot', name: 'Fixture BOT' }];
  const service = new UnifiedWorkspaceService({ dir,
    getSnapshot: () => ({ bots, spaces: [{ id: 'fixture-team', name: 'Fixture Team', memberBotIds: ['fixture-bot'] }] }),
    getBot: () => bots[0], getLegacyMessages: () => assert.fail('Expected an owned Thread'),
    describeExecution: () => assert.fail('Expected a read-only request'), execute: () => assert.fail('Expected a read-only request') });
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  await service.files.ready();
  service.state(scope);
  const create = (operationId, imported = true) => {
    const thread = service.command({ ...scope, action: 'createThread', operationId, title: operationId,
      botRef: service.botReference(scope.spaceId, 'fixture-bot') }).entity;
    return imported ? service.put(scope.spaceId, operationId + ':import', { ...fields(thread),
      importedSession: { schema: 'botstudio.local-vault-session/1', sourceConversationId } }, thread) : thread;
  };
  const file = path.join(dir, 'imported-history-v1.sqlite');
  const publish = (threads, { snapshot = 'fixture-v1', sourceId = sourceConversationId, missingItem = false } = {}) => {
    const staging = file + '.staging';
    const db = new DatabaseSync(staging);
    try {
      db.exec(`CREATE TABLE history_threads(thread_id TEXT PRIMARY KEY, source_conversation_id TEXT NOT NULL,
        snapshot TEXT NOT NULL, coverage TEXT NOT NULL, item_count INTEGER NOT NULL);
        CREATE TABLE history_items(thread_id TEXT NOT NULL, position INTEGER NOT NULL, role TEXT NOT NULL,
          body TEXT NOT NULL, timestamp TEXT, truncated INTEGER NOT NULL, PRIMARY KEY(thread_id, position));
        BEGIN`);
      const metadata = db.prepare('INSERT INTO history_threads VALUES (?, ?, ?, ?, ?)');
      const item = db.prepare('INSERT INTO history_items VALUES (?, ?, ?, ?, ?, ?)');
      for (const thread of threads) {
        metadata.run(thread.id, sourceId, snapshot, 'partial', 52);
        for (let position = missingItem ? 1 : 0; position < 52; position++) {
          item.run(thread.id, position, position % 2 === 0 ? 'user' : 'assistant',
            position === 51 ? '甲'.repeat(5461) + '😀' + ' unread tail' : `${thread.title} ${position}`,
            position === 51 ? '2026-01-01T00:00:00.000Z' : null, position === 50 ? 1 : 0);
        }
      }
      db.exec('COMMIT');
    } finally { db.close(); }
    fs.chmodSync(staging, 0o600);
    fs.renameSync(staging, file);
  };
  return { home, dir, bots, service, create, file, publish };
}

test('returns bounded, chronological pages of projected history and keeps the live transcript empty', async t => {
  const { service, create, file, publish } = await fixture(t);
  const thread = create('fixture-thread');
  const input = { ...scope, threadId: thread.id };
  const unavailable = { ok: true, ...input, available: false, items: [], totalItems: 0, coverage: null, nextCursor: null };
  assert.deepEqual(service.readImportedHistory(input), unavailable);
  publish([]);
  assert.deepEqual(service.readImportedHistory(input), unavailable);
  publish([thread]);
  const dbBefore = fs.readFileSync(file);

  const latest = service.readImportedHistory(input);
  assert.deepEqual(Object.keys(latest).sort(), Object.keys(unavailable).sort());
  assert.equal(latest.available, true);
  assert.equal(latest.totalItems, 52);
  assert.equal(latest.coverage, 'partial');
  assert.equal(latest.items.length, 24);
  assert.deepEqual(latest.items[0], { id: latest.items[0].id, role: 'user', text: 'fixture-thread 28', timestamp: null, truncated: false });
  assert.equal(latest.items.at(-2).truncated, true);
  assert.deepEqual(latest.items.at(-1), { id: latest.items.at(-1).id, role: 'assistant', text: '甲'.repeat(5461),
    timestamp: '2026-01-01T00:00:00.000Z', truncated: true });

  const older = service.readImportedHistory({ ...input, cursor: latest.nextCursor });
  assert.deepEqual(older.items.map(item => item.text), Array.from({ length: 24 }, (_, index) => 'fixture-thread ' + (index + 4)));
  const oldest = service.readImportedHistory({ ...input, cursor: older.nextCursor });
  assert.deepEqual(oldest.items.map(item => item.text), [0, 1, 2, 3].map(index => 'fixture-thread ' + index));
  assert.equal(oldest.nextCursor, null);
  assert.equal(new Set([...oldest.items, ...older.items, ...latest.items].map(item => item.id)).size, 52);
  assert.deepEqual(fs.readFileSync(file), dbBefore);
  assert.deepEqual(service.messages('personal', thread), []);
  const detail = await service.detail({ ...scope, ref: { type: 'Thread', id: thread.id } });
  assert.deepEqual(detail.messages, []);
});

test('requires the actual personal Thread and rejects mismatched, replayed and stale cursors', async t => {
  const { service, create, bots, publish } = await fixture(t);
  const thread = create('fixture-thread');
  const other = create('fixture-other');
  const ordinary = create('fixture-ordinary', false);
  const input = { ...scope, threadId: thread.id };
  publish([thread, other, ordinary]);
  const latest = service.readImportedHistory(input);
  const cursor = latest.nextCursor;
  assert.throws(() => service.readImportedHistory({ ...input, spaceId: 'fixture-team' }), { code: 'UW_IMPORTED_HISTORY_SCOPE_DENIED' });
  assert.throws(() => service.readImportedHistory({ ...input, threadId: ordinary.id }), { code: 'UW_IMPORTED_HISTORY_THREAD_REQUIRED' });
  assert.throws(() => service.readImportedHistory({ ...input, threadId: 'fixture-unknown' }), { code: 'NOT_FOUND' });
  assert.throws(() => service.readImportedHistory({ ...input, sourceConversationId }), { code: 'UW_INVALID_INPUT' });
  for (const args of [{ cursor, threadId: other.id }, { cursor, scopeRevision: 2 }, { cursor: 'invalid' }, { cursor: cursor + '\n' }]) {
    assert.throws(() => service.readImportedHistory({ ...input, ...args }), { code: 'UW_IMPORTED_HISTORY_STALE_CURSOR' });
  }
  publish([thread, other], { snapshot: 'fixture-v2' });
  assert.throws(() => service.readImportedHistory({ ...input, cursor }), { code: 'UW_IMPORTED_HISTORY_STALE_CURSOR' });
  publish([thread], { sourceId: 'fixture-mismatch' });
  assert.throws(() => service.readImportedHistory(input), { code: 'UW_IMPORTED_HISTORY_SOURCE_MISMATCH' });
  bots.length = 0;
  assert.throws(() => service.readImportedHistory(input), { code: 'SCOPE_DENIED' });
});

test('rejects unsafe or corrupt projections and reports gaps rather than silently losing rows', async t => {
  const { service, create, home, dir, file, publish } = await fixture(t);
  const thread = create('fixture-thread');
  const input = { ...scope, threadId: thread.id };
  publish([thread], { missingItem: true });
  const latest = service.readImportedHistory(input);
  const older = service.readImportedHistory({ ...input, cursor: latest.nextCursor });
  assert.throws(() => service.readImportedHistory({ ...input, cursor: older.nextCursor }), { code: 'UW_IMPORTED_HISTORY_INVALID_PROJECTION' });

  const held = file + '.held';
  fs.renameSync(file, held);
  for (const alias of [fs.symlinkSync, fs.linkSync]) {
    alias(held, file);
    assert.throws(() => service.readImportedHistory(input), { code: 'UW_IMPORTED_HISTORY_UNSAFE_FILE' });
    fs.unlinkSync(file);
  }
  fs.renameSync(held, file);
  fs.chmodSync(file, 0o644);
  assert.throws(() => service.readImportedHistory(input), { code: 'UW_IMPORTED_HISTORY_UNSAFE_FILE' });
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file + '-wal', 'unexpected sidecar', { mode: 0o600 });
  assert.throws(() => service.readImportedHistory(input), { code: 'UW_IMPORTED_HISTORY_UNSAFE_FILE' });
  fs.unlinkSync(file + '-wal');

  const alias = path.join(home, 'linked-profile');
  fs.symlinkSync(path.dirname(dir), alias);
  service.dir = path.join(alias, 'unified-workspace');
  assert.throws(() => service.readImportedHistory(input), { code: 'UW_IMPORTED_HISTORY_UNSAFE_FILE' });
  service.dir = dir;
  fs.writeFileSync(file, 'corrupt sqlite');
  assert.throws(() => service.readImportedHistory(input), { code: 'UW_IMPORTED_HISTORY_INVALID_PROJECTION' });
});
