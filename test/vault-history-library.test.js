'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { sha } = require('../src/unified-provenance');
const { VaultHistoryLibrary } = require('../src/vault-history-library');

const phrase = '搜 API-v2 原句';
function depot(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vault-library-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function writeJson(file, body) { fs.writeFileSync(file, JSON.stringify(body), { mode: 0o600 }); }
function publish(root, id, { version = 2, copies = 1, identical = false } = {}) {
  const vault = path.join(root, id), data = path.join(vault, 'data'), dir = path.join(data, 'unified-workspace');
  for (const file of [vault, data, dir, path.join(vault, 'home')]) fs.mkdirSync(file, { mode: 0o700 });
  const name = '合成库 ' + id, botId = 'shared-bot', botName = '合成 Bot ' + id;
  const marker = path.join(vault, 'vault.json'), metadata = path.join(data, 'bots.json');
  writeJson(marker, { schema: 'botstudio.vault/1', vaultId: id, name, bots: 1, sourceSessions: 1 });
  writeJson(metadata, { bots: [{ id: botId, name: botName, memory: { journal: ['NEVER-EXPOSE-NON-MATCH'] } }] });
  const workspace = path.join(dir, 'workspace.db'), db = new DatabaseSync(workspace);
  fs.chmodSync(workspace, 0o600);
  const botRef = { type: 'BotInstanceRef', id: 'botref_' + sha(['personal', botId]).slice(0, 40) };
  const source = 'same-source', threadId = 'thread_' + sha(['owner-vault-import-v1', id, source]).slice(0, 40);
  const thread = { type: 'Thread', spaceId: 'personal', id: threadId, title: '共同标题', botRef,
    importedSession: { schema: 'botstudio.local-vault-session/1', sourceConversationId: source },
    messageSourceRef: { nativeId: threadId, sourceType: 'unified-thread', storeId: 'personal' } };
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA user_version=2;
    CREATE TABLE entities(space_id TEXT,type TEXT,id TEXT,body TEXT,PRIMARY KEY(space_id,type,id));
    CREATE TABLE sources(space_id TEXT,source_key TEXT,type TEXT,entity_id TEXT,PRIMARY KEY(space_id,source_key));`);
  const put = db.prepare("INSERT INTO entities VALUES ('personal',?,?,?)");
  put.run(botRef.type, botRef.id, JSON.stringify({ ...botRef, spaceId: 'personal', botId }));
  put.run('Thread', threadId, JSON.stringify(thread));
  db.close();
  const projection = path.join(dir, 'imported-history-v1.sqlite'), messageIds = [];
  if (version) {
    const index = new DatabaseSync(projection);
    index.exec(`PRAGMA user_version=${version};
      CREATE TABLE history_threads(thread_id TEXT PRIMARY KEY,source_conversation_id TEXT,snapshot TEXT,coverage TEXT,item_count INTEGER);
      CREATE TABLE history_items(thread_id TEXT,position INTEGER,message_id TEXT UNIQUE,role TEXT,body TEXT,timestamp TEXT,truncated INTEGER,
        PRIMARY KEY(thread_id,position));`);
    index.prepare('INSERT INTO history_threads VALUES (?,?,?,?,?)').run(threadId, source, 'snapshot', 'projected', copies);
    for (let i = 0; i < copies; i++) {
      const messageId = 'vault-history-' + sha([id, i]).slice(0, 40);
      messageIds.push(messageId);
      index.prepare("INSERT INTO history_items VALUES (?,?,?,'user',?,NULL,0)").run(threadId, i, messageId, '😀 ' + phrase + (identical ? '' : ' ' + i));
    }
    if (version >= 2) index.exec(`CREATE VIRTUAL TABLE history_fts USING fts5(body,content='history_items',tokenize='trigram case_sensitive 1');
      INSERT INTO history_fts(history_fts) VALUES('rebuild');`);
    index.close(); fs.chmodSync(projection, 0o600);
  }
  return { vault, data, dir, name, botId, botName, botRef, thread, threadId, messageIds, workspace, projection, marker, metadata };
}

function key(hit) { return { vaultId: hit.vaultId, threadId: hit.threadId, messageId: hit.messageId }; }

test('closed vaults remain untouched and identical phrases open the exact local Bot and message', t => {
  const root = depot(t), a = publish(root, 'alpha', { copies: 2 }), b = publish(root, 'beta');
  const lib = new VaultHistoryLibrary({ root, dataDir: b.data });
  assert.deepEqual(lib.list().map(x => [x.vaultId, x.current]), [['alpha', false], ['beta', true]]);
  const before = [a, b].map(x => fs.readdirSync(x.dir));
  const result = lib.search({ query: phrase });
  assert.deepEqual(result.unavailable, []); assert.equal(result.hasMore, false);
  assert.deepEqual(result.results.map(x => x.messageId).sort(), [...a.messageIds, ...b.messageIds].sort());
  for (const hit of result.results) {
    const v = hit.vaultId === 'alpha' ? a : b;
    assert.equal(hit.snippet.slice(hit.matchStart, hit.matchEnd), phrase);
    assert.equal(hit.title, '共同标题'); assert.equal(hit.botName, v.botName); assert.deepEqual(hit.botRef, v.botRef);
    const opened = lib.resolve(key(hit));
    assert.deepEqual([opened.vaultDir, opened.dataDir, opened.homeDir, opened.botId, opened.threadId, opened.messageId],
      [v.vault, v.data, path.join(v.vault, 'home'), v.botId, v.threadId, hit.messageId]);
    assert.equal(hit.dataDir, undefined);
  }
  assert.equal(lib.search({ query: '搜', limit: 1 }).hasMore, true);
  assert.equal(lib.search({ query: 'API-V2' }).results.length, 0);
  assert(!JSON.stringify(result).includes(root)); assert(!JSON.stringify(result).includes('NEVER-EXPOSE'));
  assert.deepEqual([a, b].map(x => fs.readdirSync(x.dir)), before);
  assert.throws(() => lib.resolve({ vaultId: 'beta', threadId: b.threadId, messageId: a.messageIds[0] }), { code: 'UW_HISTORY_VAULT_UNAVAILABLE' });
});

test('missing or v1 search index and a temporarily inaccessible published vault report distinct reasons', t => {
  const root = depot(t); publish(root, 'ready'); publish(root, 'legacy', { version: 1 }); publish(root, 'missing', { version: 0 });
  const offline = publish(root, 'offline'); fs.renameSync(offline.workspace, offline.workspace + '.held');
  const lib = new VaultHistoryLibrary({ root });
  const result = lib.search({ query: phrase });
  assert.deepEqual(result.results.map(x => x.vaultId), ['ready']);
  assert.deepEqual(result.unavailable.map(x => [x.vaultId, x.reason]),
    [['legacy', 'index-unavailable'], ['missing', 'index-unavailable'], ['offline', 'vault-unavailable']]);
});

test('first search and pagination accept an empty cold WAL until a committed revocation', t => {
  const root = depot(t), a = publish(root, 'alpha', { copies: 2 });
  const wal = a.workspace + '-wal';
  fs.writeFileSync(wal, '', { mode: 0o600 });
  fs.writeFileSync(a.workspace + '-shm', Buffer.alloc(32768), { mode: 0o600 });
  // Some macOS SQLite readers change only the empty WAL's ctime on first
  // access. Reapply its permissions inside the first read on every platform.
  class ColdReader extends VaultHistoryLibrary {
    withVisible(id, thread, action) {
      return super.withVisible(id, thread, (...args) => {
        fs.chmodSync(wal, 0o600);
        return action(...args);
      });
    }
  }
  const lib = new VaultHistoryLibrary({ root });
  const first = new ColdReader({ root }).search({ query: phrase, limit: 1 });
  assert.deepEqual(first.unavailable, []);
  assert.deepEqual(first.results.map(hit => hit.messageId), [a.messageIds[1]]);
  assert.ok(first.nextCursor);
  fs.chmodSync(wal, 0o600);
  const next = lib.search({ query: phrase, limit: 1, cursor: first.nextCursor });
  assert.deepEqual(next.results.map(hit => hit.messageId), [a.messageIds[0]]);
  assert.equal(next.nextCursor, null);
  const writer = new DatabaseSync(a.workspace);
  try {
    writer.exec("UPDATE entities SET body=json_set(body,'$.revokedAt','now') WHERE type='Thread'");
    assert.ok(fs.statSync(wal).size > 0);
    assert.throws(() => lib.search({ query: phrase, cursor: first.nextCursor }), { code: 'UW_HISTORY_SEARCH_STALE_CURSOR' });
    assert.deepEqual(lib.search({ query: phrase }).results, []);
    assert.throws(() => lib.resolve(key(first.results[0])), { code: 'UW_HISTORY_VAULT_UNAVAILABLE' });
  } finally { writer.close(); }
});

test('committed live-WAL deletion and Bot revocation invalidate the original match before opening', t => {
  const root = depot(t), a = publish(root, 'alpha'), b = publish(root, 'beta');
  const lib = new VaultHistoryLibrary({ root });
  const hits = lib.search({ query: phrase }).results;
  assert.equal(hits.length, 2);
  const db = new DatabaseSync(a.workspace);
  try {
    db.exec('PRAGMA wal_autocheckpoint=0');
    db.prepare("UPDATE entities SET body=json_set(body,'$.deletedAt','now') WHERE type='Thread'").run();
    assert(fs.existsSync(a.workspace + '-wal'));
    assert.deepEqual(lib.search({ query: phrase }).results.map(x => x.vaultId), ['beta']);
    assert.throws(() => lib.resolve(key(hits[0])), { code: 'UW_HISTORY_VAULT_UNAVAILABLE' });
    db.prepare("UPDATE entities SET body=json_remove(body,'$.deletedAt') WHERE type='Thread'").run();
    assert.equal(lib.resolve(key(hits[0])).botId, a.botId);
    db.prepare("UPDATE entities SET body=json_set(body,'$.accessSourceRef',json_object('sourceType','restricted')) WHERE type='Thread'").run();
    assert.throws(() => lib.resolve(key(hits[0])), { code: 'UW_HISTORY_VAULT_UNAVAILABLE' });
  } finally { db.close(); }
  writeJson(b.metadata, { bots: [] });
  assert.deepEqual(lib.search({ query: phrase }).results, []);
  assert.throws(() => lib.resolve(key(hits[1])), { code: 'UW_HISTORY_VAULT_UNAVAILABLE' });
});

test('invalid marker, symlinks, scope and forged route keys cannot contribute results or resolve', t => {
  const root = depot(t), a = publish(root, 'alpha'), fake = publish(root, 'fake');
  writeJson(fake.marker, { vaultId: 'alpha', schema: 'botstudio.vault/1', name: '假' });
  fs.symlinkSync(a.vault, path.join(root, 'linked'));
  const shadow = publish(root, 'shadow'); fs.unlinkSync(shadow.marker); fs.symlinkSync(a.marker, shadow.marker);
  const lib = new VaultHistoryLibrary({ root });
  assert.deepEqual(lib.list().map(x => x.vaultId), ['alpha']);
  const hit = lib.search({ query: phrase }).results[0];
  assert.throws(() => lib.resolve({ ...key(hit), vaultId: '../alpha' }), { code: 'UW_INVALID_INPUT' });
  const db = new DatabaseSync(a.workspace);
  try {
    db.prepare("UPDATE entities SET body=json_set(body,'$.messageSourceRef.storeId','team') WHERE type='Thread'").run();
  } finally { db.close(); }
  assert.equal(lib.search({ query: phrase }).results.length, 0);
  assert.throws(() => lib.resolve(key(hit)), { code: 'UW_HISTORY_VAULT_UNAVAILABLE' });
  fs.unlinkSync(a.workspace); fs.symlinkSync(fake.workspace, a.workspace);
  assert.deepEqual(lib.search({ query: phrase }).unavailable.map(x => x.reason), ['vault-unavailable']);
});

test('round-robin keeps a small vault visible and coverage counts only the authorized original threads', t => {
  const root = depot(t), a = publish(root, 'alpha', { copies: 60 }), b = publish(root, 'beta');
  const db = new DatabaseSync(b.projection);
  db.prepare("UPDATE history_threads SET coverage='partial'").run(); db.close();
  const workspace = new DatabaseSync(a.workspace);
  const source = 'source-without-text', id = 'thread_' + sha(['owner-vault-import-v1', 'alpha', source]).slice(0, 40);
  const thread = { ...a.thread, id, importedSession: { ...a.thread.importedSession, sourceConversationId: source },
    messageSourceRef: { ...a.thread.messageSourceRef, nativeId: id } };
  workspace.prepare("INSERT INTO entities VALUES ('personal','Thread',?,?)").run(id, JSON.stringify(thread)); workspace.close();
  const lib = new VaultHistoryLibrary({ dataDir: a.data });
  const found = lib.search({ query: phrase, limit: 20 });
  assert.equal(found.results.length, 20); assert(found.hasMore);
  assert.deepEqual(found.results.slice(0, 2).map(x => x.vaultId), ['alpha', 'beta']);
  assert.deepEqual(found.coverage.map(x => [x.vaultId, x.indexStatus, x.visible, x.projected, x.partial, x.indexOnly]),
    [['alpha', 'ready', 2, 1, 0, 1], ['beta', 'ready', 1, 0, 1, 0]]);
  assert.throws(() => lib.resolve({ ...key(found.results[0]), snapshot: 'replaced' }), { code: 'UW_HISTORY_VAULT_UNAVAILABLE' });
  assert.throws(() => lib.resolve({ ...key(found.results[0]), query: 'absent' }), { code: 'UW_HISTORY_VAULT_UNAVAILABLE' });
  assert.equal(lib.resolve({ ...key(found.results[0]), snapshot: 'snapshot', query: phrase }).snapshot, 'snapshot');
});

test('a custom non-vault profile stays isolated and an invalidated hosting vault cannot route to siblings', t => {
  const root = depot(t), a = publish(root, 'alpha'); publish(root, 'beta');
  for (const name of ['custom-profile', 'openbot', 'data']) {
    const lib = new VaultHistoryLibrary({ dataDir: path.join(root, 'isolated', name) });
    assert.deepEqual(lib.search({ query: phrase }).results, []);
  }
  const lib = new VaultHistoryLibrary({ dataDir: a.data });
  const hit = lib.search({ query: phrase }).results.find(x => x.vaultId === 'beta');
  fs.unlinkSync(a.marker);
  assert.deepEqual(lib.list(), []);
  assert.throws(() => lib.resolve(key(hit)), { code: 'UW_HISTORY_VAULT_UNAVAILABLE' });
});

test('concurrent revocation during another vault read suppresses earlier snippets, and a journaled writer fails closed', t => {
  const root = depot(t), a = publish(root, 'alpha'), b = publish(root, 'beta');
  class InterleavedRead extends VaultHistoryLibrary {
    withVisible(id, ...rest) {
      if (id === 'beta') writeJson(a.metadata, { bots: [] });
      return super.withVisible(id, ...rest);
    }
  }
  const result = new InterleavedRead({ root }).search({ query: phrase });
  assert.deepEqual(result.results.map(x => x.vaultId), ['beta']);
  assert.deepEqual(result.unavailable.map(x => [x.vaultId, x.reason]), [['alpha', 'vault-unavailable']]);
  const db = new DatabaseSync(b.workspace);
  try {
    db.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE; UPDATE entities SET body=json_set(body,'$.revokedAt','now') WHERE type='Thread'");
    const blocked = new VaultHistoryLibrary({ root }).search({ query: phrase });
    assert.deepEqual(blocked.results, []);
    assert.deepEqual(blocked.unavailable.map(x => [x.vaultId, x.reason]), [['beta', 'vault-unavailable']]);
  } finally { db.exec('ROLLBACK'); db.close(); }
});

test('pages every duplicate across closed vaults, including a mid-round boundary and different page sizes', t => {
  const root = depot(t), a = publish(root,'alpha',{copies:41,identical:true}), b = publish(root,'beta',{copies:6,identical:true}), c = publish(root,'gamma',{copies:4,identical:true});
  const expected = [];
  const ordered = [a, b, c].map(v => v.messageIds.slice().reverse());
  for (let rank = 0; rank < 41; rank++) for (const group of ordered) if (group[rank]) expected.push(group[rank]);
  for (const query of [phrase, '搜']) {
    const first = new VaultHistoryLibrary({ dataDir:a.data }).search({ query, limit:5 });
    const seen = first.results.map(x => x.messageId);
    assert.deepEqual(seen, expected.slice(0,5)); assert(first.hasMore && first.nextCursor);
    assert(first.nextCursor.length <= 180); assert(!Buffer.from(first.nextCursor,'base64url').toString().includes(query));
    let cursor = first.nextCursor;
    for (const limit of [40, 1, 8]) {
      const page = new VaultHistoryLibrary({dataDir:a.data}).search({query,limit,cursor});
      seen.push(...page.results.map(hit => hit.messageId)); cursor = page.nextCursor;
      assert.equal(page.hasMore, !!cursor);
    }
    assert.equal(cursor,null);
    assert.deepEqual(seen,expected);
  }
});

test('search cursor rejects changed scope, query, forged position and replaced search index', t => {
  const root = depot(t), a = publish(root, 'alpha', { copies:8 }), b = publish(root,'beta');
  const lib = new VaultHistoryLibrary({dataDir:a.data});
  const cursor = lib.search({query:phrase,limit:1}).nextCursor;
  const stale = {code:'UW_HISTORY_SEARCH_STALE_CURSOR'};
  assert.throws(() => lib.search({query:'原句',cursor}), stale);
  assert.throws(() => new VaultHistoryLibrary({dataDir:b.data}).search({query:phrase,cursor}), stale);
  const token = JSON.parse(Buffer.from(cursor,'base64url').toString('utf8')); token[0]++;
  assert.throws(() => lib.search({query:phrase,cursor:Buffer.from(JSON.stringify(token)).toString('base64url')}), stale);
  const next = a.projection + '.new'; fs.copyFileSync(a.projection,next); fs.renameSync(next,a.projection);
  assert.throws(() => lib.search({query:phrase,cursor}), stale);
  const later = lib.search({query:phrase,limit:1}).nextCursor;
  writeJson(b.metadata,{bots:[]});
  assert.throws(() => lib.search({query:phrase,cursor:later}), stale);
  const last = lib.search({query:phrase,limit:1}).nextCursor;
  fs.unlinkSync(b.marker);
  assert.throws(() => lib.search({query:phrase,cursor:last}),stale);
});
