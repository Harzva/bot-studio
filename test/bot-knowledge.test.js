'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotKnowledge } = require('../src/bot-knowledge');

const SPACE_A = { spaceId: 'space-a', botId: 'bot-a1' };
const SPACE_B = { spaceId: 'space-b', botId: 'bot-b1' };

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-knowledge-'));
  const file = path.join(dir, 'knowledge.sqlite');
  const service = createBotKnowledge({ file, ...options });
  t.after(() => {
    try { service.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { service, file, dir };
}

function save(service, scope, overrides = {}) {
  return service.command(scope, {
    action: 'save',
    library: 'bot',
    kind: 'knowledge',
    title: 'Title',
    body: 'Body',
    source: 'test',
    external: false,
    status: 'published',
    ...overrides,
  }).entry;
}

function codeIs(code) {
  return error => {
    assert.equal(error.code, code);
    return true;
  };
}

function ids(entries) {
  return entries.map(entry => entry.id);
}

function sortedIds(entries) {
  return ids(entries).sort();
}

function throwCode(fn, code) {
  let caught;
  assert.throws(fn, error => {
    caught = error;
    return true;
  });
  assert.equal(caught.code, code);
  return caught;
}

test('save and list round-trip a published entry with default style', t => {
  const { service } = fixture(t);
  const entry = save(service, SPACE_A, {
    library: 'shared',
    kind: 'knowledge',
    title: '发布检查',
    body: '# 发布检查\n\n先确认灰度范围。',
    source: 'runbook.md',
    external: true,
    status: 'published',
  });

  assert.match(entry.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(entry, {
    id: entry.id,
    library: 'shared',
    kind: 'knowledge',
    title: '发布检查',
    body: '# 发布检查\n\n先确认灰度范围。',
    source: 'runbook.md',
    external: true,
    status: 'published',
    revision: 1,
  });

  const listed = service.command(SPACE_A, { action: 'list' });
  assert.deepEqual(listed.entries, [entry]);
  assert.deepEqual(listed.style, { value: '', revision: 0 });
});

test('Chinese short tokens fall back to bounded literal match while longer terms use trigram', t => {
  const { service } = fixture(t);
  const deploy = save(service, SPACE_A, {
    title: '上线检查',
    body: '部署前先确认灰度范围与回滚步骤。',
    source: 'ops',
  });
  const knowledge = save(service, SPACE_A, {
    title: '知识库脚本',
    body: 'npm run build && npm run release',
    kind: 'script',
    source: 'repo',
  });
  const unrelated = save(service, SPACE_A, {
    title: '发票说明',
    body: '报销需要发票原件。',
    source: 'finance',
  });

  assert.deepEqual(ids(service.context(SPACE_A, { query: '部署' })), [deploy.id]);
  assert.deepEqual(ids(service.context(SPACE_A, { query: '灰度' })), [deploy.id]);
  assert.deepEqual(ids(service.context(SPACE_A, { query: '部署 灰度' })), [deploy.id]);
  assert.deepEqual(ids(service.context(SPACE_A, { query: '知识库' })), [knowledge.id]);
  assert.deepEqual(ids(service.context(SPACE_A, { query: '部署 知识库' })), []);
  assert.deepEqual(ids(service.context(SPACE_A, { query: '发票' })), [unrelated.id]);
  assert.deepEqual(ids(service.context(SPACE_A, { query: '不存在的词' })), []);
});

test('import is atomic, deduplicated and stays in the owning Bot scope and off external knowledge', t => {
  const { service, file } = fixture(t);
  const scope = { spaceId: SPACE_A.spaceId, botId: 'unrelated-bot' };
  const docs = [
    { title: '政策 1', body: '长辈服务政策规定特殊退款编号。', source: '资料/政策.md · 1/2' },
    { title: '政策 2', body: '特殊退款编号须由直属负责人核对。', source: '资料/政策.md · 2/2' }
  ];
  assert.throws(() => service.importDocuments(SPACE_A, [...docs, { ...docs[0], title: '' }]), codeIs('INVALID_ARGUMENT'));
  assert.deepEqual(service.context(SPACE_A, { query: '特殊退款' }), []);
  assert.deepEqual(service.importDocuments(SPACE_A, docs), { entries: 2, unchanged: 0 });
  assert.deepEqual(service.importDocuments(SPACE_A, docs), { entries: 0, unchanged: 2 });
  assert.deepEqual(service.context(scope, { query: '特殊退款', importedOnly: true }), []);
  assert.deepEqual(service.context({ ...SPACE_A, spaceId: 'space-b' }, { query: '特殊退款', importedOnly: true }), []);
  assert.deepEqual(service.context(SPACE_A, { query: '特殊退款', external: true }), []);
  assert.deepEqual(service.context(SPACE_A, { query: '特殊退款', excludeImported: true }), []);
  const entry = service.command(SPACE_A, { action: 'list', library: 'bot' }).entries[0];
  assert.equal(entry.imported, true);
  assert.throws(() => save(service, SPACE_A, { ...entry, expectedRevision: entry.revision, external: true }), codeIs('INVALID_ARGUMENT'));
  service.close();
  const reopened = createBotKnowledge({ file });
  t.after(() => reopened.close());
  assert.equal(reopened.context(SPACE_A, { query: '特殊退款', importedOnly: true }).length, 2);
});

test('shared and Bot partitions stay separate within and across spaces', t => {
  const { service } = fixture(t);
  const otherBot = { spaceId: SPACE_A.spaceId, botId: 'bot-a2' };
  const shared = save(service, SPACE_A, { library: 'shared', title: '空间共享', body: '共享内容' });
  const privateBot = save(service, SPACE_A, { library: 'bot', title: '私有脚本', body: '私有内容' });

  assert.deepEqual(sortedIds(service.command(SPACE_A, { action: 'list' }).entries), sortedIds([privateBot, shared]));

  const otherList = service.command(otherBot, { action: 'list' });
  assert.deepEqual(ids(otherList.entries), [shared.id]);
  assert.deepEqual(ids(service.context(otherBot, { query: '私有' })), []);
  assert.deepEqual(ids(service.context(otherBot, { query: '共享' })), [shared.id]);

  assert.throws(
    () => service.command(otherBot, { action: 'withdraw', id: privateBot.id, expectedRevision: 1 }),
    codeIs('NOT_FOUND'),
  );
  assert.throws(
    () => service.command(otherBot, { action: 'save', id: privateBot.id, library: 'bot', kind: 'knowledge', title: 'X', body: 'Y', source: 's', external: false, status: 'published', expectedRevision: 1 }),
    codeIs('NOT_FOUND'),
  );

  const otherSpace = service.command(SPACE_B, { action: 'list' });
  assert.deepEqual(otherSpace.entries, []);
  assert.deepEqual(service.context(SPACE_B, { query: '共享' }), []);
  assert.throws(
    () => service.command(SPACE_B, { action: 'withdraw', id: shared.id, expectedRevision: 1 }),
    codeIs('NOT_FOUND'),
  );
  assert.throws(
    () => service.command(SPACE_B, { action: 'save', id: shared.id, library: 'shared', kind: 'knowledge', title: 'X', body: 'Y', source: 's', external: false, status: 'published', expectedRevision: 1 }),
    codeIs('NOT_FOUND'),
  );

  const edited = service.command(otherBot, {
    action: 'save',
    id: shared.id,
    library: 'shared',
    kind: 'knowledge',
    title: '空间共享',
    body: '共享内容（同空间可维护）',
    source: 'ops',
    external: false,
    status: 'published',
    expectedRevision: 1,
  }).entry;
  assert.equal(edited.revision, 2);
  assert.equal(edited.body, '共享内容（同空间可维护）');
  assert.deepEqual(ids(service.context(SPACE_A, { query: '同空间' })), [shared.id]);
});

test('drafts stay hidden, external requires the explicit flag, withdraw revokes', t => {
  const { service } = fixture(t);
  const draft = save(service, SPACE_A, { title: '草稿条目', body: '草稿正文', status: 'draft' });
  assert.deepEqual(service.context(SPACE_A, { query: '草稿' }), []);
  assert.deepEqual(ids(service.command(SPACE_A, { action: 'list' }).entries), [draft.id]);
  assert.equal(service.command(SPACE_A, { action: 'list' }).entries[0].status, 'draft');

  const published = service.command(SPACE_A, {
    action: 'save',
    id: draft.id,
    library: 'bot',
    kind: 'knowledge',
    title: '草稿条目',
    body: '草稿正文',
    source: 'test',
    external: false,
    status: 'published',
    expectedRevision: 1,
  }).entry;
  assert.equal(published.revision, 2);
  assert.equal(published.status, 'published');
  assert.deepEqual(ids(service.context(SPACE_A, { query: '草稿' })), [draft.id]);

  const sharedInternal = save(service, SPACE_A, { library: 'shared', title: '内部共享', body: '仅内部使用', external: false });
  const botExternal = save(service, SPACE_A, { library: 'bot', title: '外部脚本', body: '可外发脚本', external: true });

  assert.deepEqual(ids(service.context(SPACE_A, { external: true })), [botExternal.id]);
  assert.deepEqual(ids(service.context(SPACE_A, { external: false, query: '内部' })), [sharedInternal.id]);
  assert.deepEqual(ids(service.context(SPACE_A, { external: true, query: '内部' })), []);

  const withdrawn = service.command(SPACE_A, { action: 'withdraw', id: botExternal.id, expectedRevision: 1 }).entry;
  assert.equal(withdrawn.revision, 2);
  assert.equal(withdrawn.status, 'draft');
  assert.deepEqual(service.context(SPACE_A, { external: true }), []);
  assert.deepEqual(service.context(SPACE_A, { query: '可外发' }), []);
  assert.deepEqual(sortedIds(service.command(SPACE_A, { action: 'list' }).entries), sortedIds([draft, sharedInternal]));
  assert.throws(
    () => service.command(SPACE_A, { action: 'withdraw', id: botExternal.id, expectedRevision: 2 }),
    codeIs('NOT_FOUND'),
  );
});

test('every mutation is revision-checked and never updates silently', t => {
  const { service } = fixture(t);
  throwCode(() => save(service, SPACE_A, { expectedRevision: 1 }), 'REVISION_CONFLICT');

  const entry = save(service, SPACE_A, { title: '版本条目', body: '第一版' });
  const conflict = throwCode(
    () => save(service, SPACE_A, { id: entry.id, title: '版本条目', body: '第二版', expectedRevision: 0 }),
    'REVISION_CONFLICT',
  );
  assert.equal(conflict.currentRevision, 1);
  assert.equal(service.command(SPACE_A, { action: 'list' }).entries[0].body, '第一版');

  const updated = save(service, SPACE_A, { id: entry.id, title: '版本条目', body: '第二版', expectedRevision: 1 });
  assert.equal(updated.revision, 2);
  assert.equal(service.command(SPACE_A, { action: 'list' }).entries[0].body, '第二版');

  assert.throws(
    () => service.command(SPACE_A, { action: 'withdraw', id: entry.id, expectedRevision: 1 }),
    codeIs('REVISION_CONFLICT'),
  );
  assert.throws(
    () => service.command(SPACE_A, { action: 'withdraw', id: 'missing-entry', expectedRevision: 0 }),
    codeIs('NOT_FOUND'),
  );

  assert.deepEqual(service.command(SPACE_A, { action: 'style-save', value: '简洁', expectedRevision: 0 }), {
    style: { value: '简洁', revision: 1 },
  });
  const styleConflict = throwCode(
    () => service.command(SPACE_A, { action: 'style-save', value: '华丽', expectedRevision: 0 }),
    'REVISION_CONFLICT',
  );
  assert.equal(styleConflict.currentRevision, 1);
  assert.deepEqual(service.command(SPACE_A, { action: 'style-save', value: '华丽', expectedRevision: 1 }), {
    style: { value: '华丽', revision: 2 },
  });
  assert.deepEqual(service.command(SPACE_A, { action: 'list' }).style, { value: '华丽', revision: 2 });
});

test('entries, style and the search index survive close and reopen', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-knowledge-'));
  const file = path.join(dir, 'knowledge.sqlite');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = createBotKnowledge({ file });
  const entry = save(first, SPACE_A, { title: '持久化条目', body: '部署后复核', source: 'disk' });
  first.command(SPACE_A, { action: 'style-save', value: '直接', expectedRevision: 0 });
  first.close();
  first.close();

  const second = createBotKnowledge({ file });
  t.after(() => second.close());
  const listed = second.command(SPACE_A, { action: 'list' });
  assert.deepEqual(listed.entries, [entry]);
  assert.deepEqual(listed.style, { value: '直接', revision: 1 });
  assert.deepEqual(ids(second.context(SPACE_A, { query: '部署' })), [entry.id]);
  assert.deepEqual(ids(second.context(SPACE_A, { query: '持久化' })), [entry.id]);
  assert.deepEqual(second.command(SPACE_B, { action: 'list' }).entries, []);
});

test('context is bounded and prefers scripts for an empty query', t => {
  const { service } = fixture(t);
  const script = save(service, SPACE_A, { kind: 'script', title: '条目 构建脚本', body: '条目 构建命令', source: 'repo' });
  for (let index = 0; index < 15; index += 1) {
    save(service, SPACE_A, { kind: 'knowledge', title: `条目 ${index}`, body: `条目 正文 ${index}`, source: 'notes' });
  }

  const empty = service.context(SPACE_A, {});
  assert.equal(empty.length, 12);
  assert.equal(empty[0].id, script.id);
  assert.equal(empty[0].kind, 'script');

  const searched = service.context(SPACE_A, { query: '条目' });
  assert.equal(searched.length, 12);
  assert.equal(searched[0].id, script.id);
  for (const item of searched) {
    assert.equal(typeof item.id, 'string');
    assert.equal(typeof item.revision, 'number');
    assert.equal(typeof item.source, 'string');
    assert.equal(item.documentId, item.id);
  }

  const long = save(service, SPACE_A, { title: '长文条目', body: '长'.repeat(9000), source: 'notes' });
  const truncated = service.context(SPACE_A, { query: '长文条目' }).find(item => item.id === long.id);
  assert.equal(truncated.body.length, 8000);
  assert.equal(truncated.truncated, true);
});

test('list filters by library, kind and query across title and body', t => {
  const { service } = fixture(t);
  const sharedKnowledge = save(service, SPACE_A, { library: 'shared', kind: 'knowledge', title: '共享知识', body: '正文甲' });
  const botScript = save(service, SPACE_A, { library: 'bot', kind: 'script', title: '私有脚本', body: '正文乙' });
  const botKnowledge = save(service, SPACE_A, { library: 'bot', kind: 'knowledge', title: '私有知识', body: '正文丙' });

  assert.deepEqual(ids(service.command(SPACE_A, { action: 'list', library: 'shared' }).entries), [sharedKnowledge.id]);
  assert.deepEqual(sortedIds(service.command(SPACE_A, { action: 'list', library: 'bot' }).entries), sortedIds([botScript, botKnowledge]));
  assert.deepEqual(ids(service.command(SPACE_A, { action: 'list', kind: 'script' }).entries), [botScript.id]);
  assert.deepEqual(ids(service.command(SPACE_A, { action: 'list', query: '正文乙' }).entries), [botScript.id]);
  assert.deepEqual(sortedIds(service.command(SPACE_A, { action: 'list', query: '私有' }).entries), sortedIds([botScript, botKnowledge]));
  assert.deepEqual(service.command(SPACE_A, { action: 'list', query: '无此内容' }).entries, []);
});

test('invalid scopes, payloads and secret material are rejected', t => {
  const { service } = fixture(t);
  assert.throws(() => service.command({ spaceId: 'space-a' }, { action: 'list' }), codeIs('INVALID_ARGUMENT'));
  assert.throws(() => service.command({ spaceId: '', botId: 'bot-a1' }, { action: 'list' }), codeIs('INVALID_ARGUMENT'));
  assert.throws(() => service.context(null, {}), codeIs('INVALID_ARGUMENT'));
  assert.throws(() => service.command(SPACE_A, { action: 'unknown' }), codeIs('INVALID_ARGUMENT'));
  assert.throws(() => service.command(SPACE_A, { action: 'list', library: 'public' }), codeIs('INVALID_ARGUMENT'));
  assert.throws(() => service.command(SPACE_A, { action: 'list', kind: 'doc' }), codeIs('INVALID_ARGUMENT'));
  assert.throws(() => save(service, SPACE_A, { title: '   ' }), codeIs('INVALID_ARGUMENT'));
  assert.throws(() => save(service, SPACE_A, { status: 'archived' }), codeIs('INVALID_ARGUMENT'));
  assert.throws(() => save(service, SPACE_A, { external: 'yes' }), codeIs('INVALID_ARGUMENT'));
  assert.throws(() => service.context(SPACE_A, { external: 'yes' }), codeIs('INVALID_ARGUMENT'));
  assert.throws(
    () => save(service, SPACE_A, { body: '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----' }),
    codeIs('INVALID_ARGUMENT'),
  );
  assert.throws(
    () => service.command(SPACE_A, { action: 'style-save', value: '-----BEGIN OPENSSH PRIVATE KEY-----', expectedRevision: 0 }),
    codeIs('INVALID_ARGUMENT'),
  );

  service.close();
  assert.throws(() => service.command(SPACE_A, { action: 'list' }), codeIs('CLOSED'));
  assert.throws(() => service.context(SPACE_A, {}), codeIs('CLOSED'));
});
