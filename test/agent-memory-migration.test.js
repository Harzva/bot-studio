'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMigrator, redactSecrets, mergeMessages, historyItemRole } = require('../src/agent-memory-migration');
const { createAgentHistoryAdapter } = require('../src/agent-history-adapter');
const { readMagpieIndex } = require('../src/magpie-session-index');
const { makeAgentFixture } = require('./agent-history-fixtures');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function encodeKey(key) {
  const bytes = Buffer.from(key, 'utf8');
  let bits = 0;
  let buffer = 0;
  let out = '';
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out.toLowerCase();
}

function writeBlob(dir, key, value) {
  fs.writeFileSync(path.join(dir, encodeKey(key) + '.blob'), JSON.stringify({ schemaVersion: 1, value }));
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-memory-migration-'));
  const account = 'sand.client.slice.account.grok%7Cuser_test';
  writeBlob(dir, account + '.roster.last-roster', {
    rows: [{ id: 'agent-1', name: 'Haruka', description: 'test agent' }]
  });
  writeBlob(dir, account + '.transcript.replicas.agent-1', {
    entries: [
      { kind: 'event', timestampMs: 1 },
      { kind: 'send-message', timestampMs: 1000, message: { content: '你好' } },
      { kind: 'message', role: 'assistant', timestampMs: 2000, content: '收到 Bearer abcdefghijklmnopqrstuvwxyz123456' },
      { kind: 'user-attachment', timestampMs: 3000, file_name: 'report.pdf' }
    ]
  });
  return dir;
}

test('redacts common credentials without changing plain text', () => {
  const clean = redactSecrets('key sk-abcdefghijklmnopqrstuvwxyz123456 and password=hunter2');
  assert.equal(clean.hits, 2);
  assert.match(clean.text, /\[REDACTED\]/);
  assert.ok(!clean.text.includes('hunter2'));
  assert.equal(redactSecrets('task-abcdefghijklmnopqrstuvwxyz123456').text, 'task-abcdefghijklmnopqrstuvwxyz123456');
  assert.equal(redactSecrets('普通文本').text, '普通文本');
});

test('discovers Grok Bot transcripts and labels them from the roster', () => {
  const dir = fixture();
  try {
    const migrator = createMigrator({ grokStore: dir, homes: [], magpieIndexPath: false });
    const { sources } = migrator.sources();
    const grok = sources.find(source => source.id === 'grok-bot');
    assert.equal(grok.status, 'available');
    assert.equal(grok.sessionCount, 1);
    const list = migrator.sessions('grok-bot');
    assert.equal(list.sessions.length, 1);
    assert.equal(list.sessions[0].title, 'Haruka');
    assert.equal(list.sessions[0].messageCount, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('converts a transcript into stable redacted Bot messages', () => {
  const dir = fixture();
  try {
    const migrator = createMigrator({ grokStore: dir, homes: [], magpieIndexPath: false });
    const session = migrator.sessions('grok-bot').sessions[0];
    const read = migrator.read('grok-bot', session.id);
    assert.equal(read.messages.length, 3);
    const first = migrator.convert({ sourceId: 'grok-bot', sessionId: session.id, messages: read.messages });
    const second = migrator.convert({ sourceId: 'grok-bot', sessionId: session.id, messages: read.messages });
    assert.equal(first.redactions, 1);
    assert.deepEqual(first.messages.map(message => message.role), ['bot', 'bot', 'user']);
    assert.deepEqual(first.messages.map(message => message.id), second.messages.map(message => message.id));
    assert.ok(first.messages[1].text.includes('[REDACTED]'));
    assert.ok(!first.messages[1].text.includes('abcdefghijklmnopqrstuvwxyz'));
    assert.equal(first.messages[0].importedFrom.sourceId, 'grok-bot');
    assert.equal(new Set(first.messages.map(message => message.importedFrom.key)).size, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('maps Grok Bot replies and agent handoffs to Bot messages', () => {
  const { grokEntry } = require('../src/agent-memory-migration');
  assert.equal(grokEntry({ kind: 'send-message', message: { content: '助手回复' } }).role, 'bot');
  assert.equal(grokEntry({ kind: 'message', role: 'assistant', content: '助手回复' }).role, 'bot');
  assert.equal(grokEntry({ kind: 'message', role: 'user', content: '其他智能体', fromAgent: { id: 'a' } }).role, 'bot');
  assert.equal(grokEntry({ kind: 'message', role: 'user', content: '真人提问' }).role, 'user');
});

test('redacts transcript titles and ignores non-message history items', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-memory-title-'));
  const account = 'sand.client.slice.account.grok%7Cuser_test';
  writeBlob(dir, account + '.roster.last-roster', {
    rows: [{ id: 'agent-1', name: 'sk-abcdefghijklmnopqrstuvwxyz123456' }]
  });
  writeBlob(dir, account + '.transcript.replicas.agent-1', {
    entries: [{ kind: 'send-message', timestampMs: 1000, message: { content: '回复' } }]
  });
  try {
    const migrator = createMigrator({ grokStore: dir, homes: [], magpieIndexPath: false });
    const session = migrator.sessions('grok-bot').sessions[0];
    assert.ok(!session.title.includes('abcdefghijklmnopqrstuvwxyz'));
    assert.equal(migrator.preview('grok-bot', session.id).session.title, session.title);
    assert.equal(historyItemRole('event'), null);
    assert.equal(historyItemRole('unsupported'), null);
    assert.equal(historyItemRole('user'), 'user');
    assert.equal(historyItemRole('assistant'), 'bot');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repeated imports skip duplicates and append only new messages', () => {
  const dir = fixture();
  try {
    const migrator = createMigrator({ grokStore: dir, homes: [], magpieIndexPath: false });
    const session = migrator.sessions('grok-bot').sessions[0];
    const converted = migrator.convert({
      sourceId: 'grok-bot', sessionId: session.id, messages: migrator.read('grok-bot', session.id).messages
    });
    const first = mergeMessages([], converted.messages);
    assert.equal(first.added, 3);
    const again = mergeMessages(first.messages, converted.messages);
    assert.equal(again.added, 0);
    assert.equal(again.skipped, 3);
    const extra = Object.assign({}, converted.messages[0], {
      id: 'msg_mig_extra', importedFrom: Object.assign({}, converted.messages[0].importedFrom, { key: 'extra' })
    });
    const grown = mergeMessages(first.messages, [extra]);
    assert.equal(grown.added, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lists project-scoped agent conversations when importing', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-memory-project-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = makeAgentFixture(root, 'workbuddy');
  const adapter = createAgentHistoryAdapter({ homes: [fixture.source] });
  const source = adapter.discoverSources()[0];
  assert.equal(adapter.listThreads(source.id, { limit: 50 }).total, 0);
  const all = adapter.listThreads(source.id, { allProjects: true, limit: 50 });
  assert.ok(all.total >= 1);
  assert.ok(all.items.some(thread => thread.projectId));
});

test('reads Magpie index as source discovery and title fallback', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-magpie-index-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, '.kimi-code');
  fs.mkdirSync(path.join(home, 'sessions', 'abc'), { recursive: true });
  const transcript = path.join(home, 'sessions', 'abc', 'wire.jsonl');
  fs.writeFileSync(transcript, '');
  const indexFile = path.join(root, 'sessions.json');
  fs.writeFileSync(indexFile, JSON.stringify({
    version: 29,
    files: {
      [transcript]: { agent: 'kimi', id: 'abc', first: 'Magpie 里记录的会话标题' },
      '/nonexistent/dsh/session.jsonl': { agent: 'dsh', id: 'dsh-1', first: '不支持' }
    }
  }));
  const index = readMagpieIndex({ file: indexFile, homes: [] });
  assert.equal(index.available, true);
  assert.equal(index.sessionCount, 1);
  assert.deepEqual(index.homes, [{ runtime: 'kimi', path: home }]);
  assert.equal(index.titles.get('kimi|abc'), 'Magpie 里记录的会话标题');
});
