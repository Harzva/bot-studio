'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { UnifiedWorkspaceService, fields } = require('../src/unified-workspace-service');

test('Vault search authorizes the original Thread and current Bot before grouping, then opens the exact anchor', async t => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'openbot-vault-search-'));
  const dir = path.join(home, 'unified-workspace');
  const bots = [{ id: 'a', name: 'Fixture Bot A' }, { id: 'b', name: 'Fixture Bot B' }];
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const owner = new UnifiedWorkspaceService({ dir,
    getSnapshot: () => ({ bots, spaces: [{ id: 'fixture-team', name: 'Test', memberBotIds: ['a', 'b'] }] }),
    getBot: ({ botId }) => bots.find(item => item.id === botId),
    getLegacyMessages: () => assert.fail('Search only includes owned conversations'),
    describeExecution: () => assert.fail('Search only reads the workspace'),
    execute: () => assert.fail('Search and history are local reads') });
  t.after(async () => { await owner.close(); fs.rmSync(home, { recursive: true, force: true }); });
  await owner.files.ready();
  owner.state(scope);

  function add(title, bot, imported) {
    const thread = owner.command({ ...scope, action: 'createThread', operationId: title, title,
      botRef: owner.botReference(scope.spaceId, bot) }).entity;
    return imported ? owner.put(scope.spaceId, 'import-' + title, { ...fields(thread), importedSession: {
      schema: 'botstudio.local-vault-session/1', sourceConversationId: 'source-' + title
    } }, thread) : thread;
  }
  const eligible = add('eligible', 'a', true);
  const revoked = add('revoked', 'b', true);
  const mismatched = add('mismatched', 'a', true);
  const ordinary = add('ordinary', 'a', false);
  const file = path.join(dir, 'imported-history-v1.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA user_version = 2;
    CREATE TABLE history_threads(thread_id TEXT PRIMARY KEY, source_conversation_id TEXT NOT NULL, snapshot TEXT NOT NULL,
      coverage TEXT NOT NULL, item_count INTEGER NOT NULL);
    CREATE TABLE history_items(thread_id TEXT NOT NULL, position INTEGER NOT NULL, role TEXT NOT NULL,
      body TEXT NOT NULL, timestamp TEXT, truncated INTEGER NOT NULL, message_id TEXT NOT NULL UNIQUE,
      PRIMARY KEY (thread_id, position));
    CREATE VIRTUAL TABLE history_fts USING fts5(body, content='history_items', tokenize='trigram case_sensitive 1');`);
  const messageId = (thread, pos) => 'vault-history-' + createHash('sha256').update(thread.id + ':' + pos).digest('hex').slice(0, 40);
  for (const thread of [eligible, revoked, mismatched, ordinary]) {
    const source = thread === mismatched ? 'different-source' : thread.importedSession?.sourceConversationId || 'arbitrary';
    db.prepare('INSERT INTO history_threads VALUES (?, ?, ?, ?, ?)').run(thread.id, source, 'snapshot-v2', 'projected', 3);
    for (const [pos, body] of ['🍉 搜索会话记录', '苹果和梨', '可继续搜索会话记录'].entries()) {
      db.prepare('INSERT INTO history_items VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(thread.id, pos, 'user', body, null, 0, messageId(thread, pos));
    }
  }
  db.exec("INSERT INTO history_fts(history_fts) VALUES ('rebuild')");
  db.close();
  fs.chmodSync(file, 0o600);

  bots.pop();
  assert.throws(() => owner.searchImportedHistory({ ...scope, query: '搜索', spaceId: 'fixture-team' }),
    { code: 'UW_IMPORTED_HISTORY_SCOPE_DENIED' });
  assert.throws(() => owner.searchImportedHistory({ ...scope, query: '搜索', threads: { [revoked.id]: 'source-revoked' } }),
    { code: 'UW_INVALID_INPUT' });
  const { results, hasMore } = owner.searchImportedHistory({ ...scope, query: '搜索', limit: 1 });
  assert.equal(hasMore, false);
  assert.equal(results.length, 1);
  const [match] = results;
  assert.equal(match.threadId, eligible.id);
  assert.equal(match.botName, 'Fixture Bot A');
  assert.deepEqual(match.botRef, eligible.botRef);
  assert.equal(match.matchCount, 2);
  assert.equal(match.snippet.slice(match.matchStart, match.matchEnd), '搜索');
  assert.equal('sourceConversationId' in match, false);
  assert.equal('sourceStoreRef' in match, false);

  owner.put(scope.spaceId, 'rename-search-thread', { ...fields(eligible), title: 'renamed' }, eligible);
  const [{ title, messageId: resolved }] = owner.searchImportedHistory({ ...scope, query: '会话记录' }).results;
  assert.equal(title, 'renamed');
  const page = owner.readImportedHistory({ ...scope, threadId: eligible.id, anchor: resolved });
  assert.equal(page.anchorMessageId, resolved);
  assert(page.items.some(item => item.id === resolved && item.text.includes('会话记录')));
  assert.throws(() => owner.readImportedHistory({ ...scope, threadId: eligible.id, anchor: messageId(revoked, 0) }),
    { code: 'UW_IMPORTED_HISTORY_ANCHOR_MISSING' });
  assert.deepEqual(owner.messages(scope.spaceId, eligible), []);
});
