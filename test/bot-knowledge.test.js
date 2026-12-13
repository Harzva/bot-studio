'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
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

test('Wiki links preserve page IDs, verify exact receipt revisions and enforce the published partitions', t => {
  const otherBot = { ...SPACE_A, botId: 'bot-a2' };
  const records = new Map([
    ['original', { status: 'queued', version: '1' }],
    ['same-title', { status: 'failed', version: '2' }],
    ['uncertain', { status: 'unknown', version: '3' }],
  ]);
  let authorized = true;
  const { service } = fixture(t, {
    listTasks: () => [...records.keys()],
    resolveTask(scope, id, { bind }) {
      const record = records.get(id);
      if (!authorized || !record || scope.spaceId !== SPACE_A.spaceId || (bind && scope.botId !== SPACE_A.botId)) return null;
      return { identity: id, version: record.version, canReview: scope.botId === SPACE_A.botId,
        reference: { type: 'task', id, title: 'Same task title', status: record.status } };
    },
  });
  const link = (type, id, label) => '[' + label + '](botstudio://wiki/' + type + '/' + id + ')';
  const published = (title, body, overrides) => save(service, SPACE_A, { library: 'shared', title, body, ...overrides });
  const decision = published('Decision', 'Original decision');
  const receiptLinks = [
    link('task', 'original', 'Original'),
    link('task', 'same-title', 'Same title'),
    link('task', 'uncertain', 'Unknown status'),
  ];
  const workflowBody = ['Workflow proof', link('page', decision.id, 'Decision'), ...receiptLinks].join('\n');
  const workflow = published('Shared process', workflowBody);
  const draft = published('Draft process', 'Workflow proof draft', { status: 'draft' });
  const privatePage = save(service, SPACE_A, { title: 'Private process', body: 'Workflow proof private' });
  const withdrawn = published('Withdrawn process', 'Workflow proof withdrawn');
  service.command(SPACE_A, { action: 'withdraw', id: withdrawn.id, expectedRevision: 1 });
  const read = (scope, id) => service.wikiRead(scope, { id, sharedOnly: true }).page;
  assert.deepEqual(service.wikiRead(otherBot, { query: 'Workflow proof', sharedOnly: true }).pages,
    [{ id: workflow.id, revision: 1, title: workflow.title }]);
  assert.deepEqual(read(otherBot, workflow.id).wikiReferences.filter(ref => ref.type === 'task').map(ref => [ref.id, ref.status]),
    [['original', 'queued'], ['same-title', 'failed'], ['uncertain', 'unknown']]);
  assert.equal(service.command(SPACE_A, { action: 'wiki-open', id: workflow.id, taskId: 'original' }).task.id, 'original');
  assert.throws(() => service.command(SPACE_A, { action: 'wiki-open', id: workflow.id, taskId: privatePage.id }), codeIs('NOT_FOUND'));
  assert.deepEqual(service.context(otherBot, { query: 'Workflow proof' })[0].wikiReferences, read(otherBot, workflow.id).wikiReferences);
  for (const page of [privatePage, draft, withdrawn]) assert.equal(read(otherBot, page.id), null);
  assert.equal(read(SPACE_B, workflow.id), null);
  assert.throws(() => published('Wrong task', link('task', 'does-not-exist', 'Unknown')), codeIs('WIKI_REFERENCE_INVALID'));
  assert.throws(() => published('Private link', link('page', privatePage.id, 'Private')), codeIs('WIKI_REFERENCE_INVALID'));
  assert.throws(() => published('Invalid link', '[Other](botstudio://wiki/page/../../etc)'), codeIs('WIKI_REFERENCE_INVALID'));
  assert.throws(() => published('External', workflowBody, { external: true }), codeIs('WIKI_REFERENCE_INVALID'));
  published('Renamed decision', decision.body, { id: decision.id, expectedRevision: 1 });
  assert.equal(read(otherBot, workflow.id).wikiReferences.find(ref => ref.type === 'page').title, 'Renamed decision');
  assert.throws(() => published('Lost update', decision.body, { id: decision.id, expectedRevision: 1 }), codeIs('REVISION_CONFLICT'));
  assert.equal(service.command(SPACE_A, { action: 'wiki-open', id: decision.id }).entry.title, 'Renamed decision');

  records.set('original', { status: 'done', version: '4' });
  assert.equal(read(otherBot, workflow.id), null);
  assert.deepEqual(service.context(otherBot, { query: 'Workflow proof' }), []);
  assert.deepEqual(service.wikiRead(otherBot, { query: 'Workflow proof' }).pages, []);
  assert.equal(service.isCurrentContext(otherBot, [workflow]), false);
  assert.equal(service.command(SPACE_A, { action: 'wiki-open', id: workflow.id, taskId: 'original' }).task.needsReview, true);
  assert.deepEqual(service.command(SPACE_A, { action: 'list', query: 'Shared process' }).entries, []);
  assert.throws(() => service.command(otherBot, { action: 'wiki-open', id: workflow.id, taskId: 'original' }), codeIs('NOT_FOUND'));
  published(workflow.title, workflowBody, { id: workflow.id, expectedRevision: 1 });
  assert.equal(read(otherBot, workflow.id).wikiReferences[0].status, 'done');
  authorized = false;
  assert.equal(read(otherBot, workflow.id), null);
  assert.equal(service.command(SPACE_A, { action: 'list' }).entries.find(item => item.id === workflow.id).wikiBlocked, true);
  authorized = true;
  records.delete('original');
  assert.throws(() => service.command(SPACE_A, { action: 'wiki-open', id: workflow.id, taskId: 'original' }), codeIs('NOT_FOUND'));
  assert.deepEqual(service.wikiRead(otherBot, { query: 'Shared process' }).pages, []);
});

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

const POLICY_SOURCE = 'a'.repeat(64);
const OTHER_POLICY_SOURCE = 'b'.repeat(64);

function policy(body, { source = '政策.md', title = '政策.md' } = {}) {
  return { title, body, source };
}

function importedSource(id, documents, complete = true) {
  return { id, complete, documents };
}

test('reimport replaces only superseded excerpts for the same canonical source and Bot', t => {
  const { service, file } = fixture(t);
  const sibling = { ...SPACE_A, botId: 'other-bot' };
  const original = policy('仅旧版规定年假上限为十五天。');
  const unchanged = policy('特殊请假需要填写审批编号。', { title: '申请备注' });
  const replacement = policy('全新年假上限为二十天。');
  service.importSources(sibling, [importedSource(POLICY_SOURCE, [original])]);
  const independent = policy('同名文件适用另一地区。');
  assert.deepEqual(service.importSources(SPACE_A, [
    importedSource(POLICY_SOURCE, [original, unchanged]),
    importedSource(OTHER_POLICY_SOURCE, [independent]),
  ]), { entries: 3, unchanged: 0, updatedFiles: 0, retired: 0, protectedFiles: [] });
  assert.equal(service.importRevision(SPACE_A), 1);
  const [oldRef] = service.context(SPACE_A, { query: '仅旧版' });
  const [unchangedRef] = service.context(SPACE_A, { query: '审批编号' });

  assert.deepEqual(service.importSources(SPACE_A, [importedSource(POLICY_SOURCE, [
    { ...replacement, source: '资料/政策.md' }, { ...unchanged, source: '资料/政策.md' },
  ])]), { entries: 1, unchanged: 1, updatedFiles: 1, retired: 1, protectedFiles: [] });
  assert.equal(service.importRevision(SPACE_A), 2);
  assert.equal(service.importRevision(sibling), 1);
  assert.deepEqual(service.context(SPACE_A, { query: '仅旧版' }), []);
  assert.equal(service.context(SPACE_A, { query: '全新年假' }).length, 1);
  assert.equal(service.context(SPACE_A, { query: '同名文件' }).length, 1);
  assert.equal(service.context(sibling, { query: '仅旧版' }).length, 1);
  assert.equal(service.isCurrentContext(SPACE_A, [oldRef]), false);
  assert.equal(service.isCurrentContext(SPACE_A, [unchangedRef]), true);

  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  const historical = db.prepare('SELECT rowid, withdrawn, revision, body FROM knowledge_entries WHERE id = ?').get(oldRef.id);
  assert.equal(historical.withdrawn, 1);
  assert.equal(historical.revision, oldRef.revision + 1);
  assert.equal(historical.body, original.body);
  assert.equal(db.prepare('SELECT 1 FROM knowledge_fts WHERE entry_rowid = ?').get(historical.rowid), undefined);
});

test('partial refresh protects the tracked file and invalid batches do not commit any file', t => {
  const { service } = fixture(t);
  const original = policy('现行政策仍然有效。');
  const proposed = policy('新规正在核对。');
  const freshPartial = policy('首次导入的有效部分。');
  service.importSources(SPACE_A, [importedSource(POLICY_SOURCE, [original])]);
  assert.deepEqual(service.importSources(SPACE_A, [
    importedSource(POLICY_SOURCE, [proposed], false),
    importedSource(OTHER_POLICY_SOURCE, [freshPartial], false),
  ]), { entries: 1, unchanged: 0, updatedFiles: 0, retired: 0, protectedFiles: [POLICY_SOURCE] });
  assert.equal(service.importRevision(SPACE_A), 2);
  assert.throws(() => service.importSources(SPACE_A, [
    importedSource(POLICY_SOURCE, [proposed]),
    importedSource(OTHER_POLICY_SOURCE, [{ ...freshPartial, body: '' }]),
  ]), codeIs('INVALID_ARGUMENT'));
  assert.throws(() => service.importSources(SPACE_A, [importedSource(POLICY_SOURCE, [])]), codeIs('INVALID_ARGUMENT'));
  assert.equal(service.importRevision(SPACE_A), 2);
  assert.deepEqual(service.context(SPACE_A, {}).map(doc => doc.body).sort(), [original.body, freshPartial.body].sort());
});

test('same source content keeps local edits and withdrawals and survives a reopen', t => {
  const { service, file } = fixture(t);
  const edited = policy('原始政策由直属经理审核。');
  const removed = policy('作废内容不应重新发布。', { title: '作废' });
  service.importSources(SPACE_A, [importedSource(POLICY_SOURCE, [edited, removed])]);
  const [editedRef] = service.context(SPACE_A, { query: '直属经理' });
  const [removedRef] = service.context(SPACE_A, { query: '作废内容' });
  const localEdit = save(service, SPACE_A, { ...editedRef, body: '本地批注：交给财务审核。', expectedRevision: editedRef.revision });
  service.command(SPACE_A, { action: 'withdraw', id: removedRef.id, expectedRevision: removedRef.revision });
  service.close();
  const reopened = createBotKnowledge({ file });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.importSources(SPACE_A, [importedSource(POLICY_SOURCE, [
    { ...edited, source: '文件夹/政策.md' }, removed,
  ])]), { entries: 0, unchanged: 2, updatedFiles: 0, retired: 0, protectedFiles: [] });
  assert.equal(reopened.importRevision(SPACE_A), 1);
  assert.deepEqual(ids(reopened.context(SPACE_A, { query: '本地批注' })), [localEdit.id]);
  assert.deepEqual(reopened.context(SPACE_A, { query: '作废内容' }), []);
});

test('in-place migration adopts exact legacy rows and leaves unidentified legacy rows alone', t => {
  const { service, file } = fixture(t);
  const exact = policy('此前原文完整保留。');
  const unknownOwner = policy('较早的陌生版本没有文件身份。');
  service.importDocuments(SPACE_A, [exact, unknownOwner]);
  const [legacyRef] = service.context(SPACE_A, { query: '此前原文' });
  service.close();

  const legacyDb = new DatabaseSync(file);
  legacyDb.exec(`DROP INDEX knowledge_import_source;
    ALTER TABLE knowledge_entries DROP COLUMN import_source_id;
    ALTER TABLE knowledge_entries DROP COLUMN import_replaced;
    DROP TABLE knowledge_import_revisions;`);
  legacyDb.close();

  const reopened = createBotKnowledge({ file });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.importSources(SPACE_A, [importedSource(POLICY_SOURCE, [exact])]),
    { entries: 0, unchanged: 1, updatedFiles: 0, retired: 0, protectedFiles: [] });
  assert.equal(reopened.importRevision(SPACE_A), 0);
  assert.equal(reopened.isCurrentContext(SPACE_A, [legacyRef]), true);
  assert.equal(reopened.importSources(SPACE_A, [importedSource(POLICY_SOURCE, [policy('全新文件正文。')])]).retired, 1);
  assert.equal(reopened.context(SPACE_A, { query: '陌生版本' }).length, 1);
  assert.equal(reopened.isCurrentContext(SPACE_A, [legacyRef]), false);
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
    () => save(service, SPACE_A, { body: '-----BEGIN RSA ' + 'PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----' }),
    codeIs('INVALID_ARGUMENT'),
  );
  assert.throws(
    () => service.command(SPACE_A, { action: 'style-save', value: '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----', expectedRevision: 0 }),
    codeIs('INVALID_ARGUMENT'),
  );

  service.close();
  assert.throws(() => service.command(SPACE_A, { action: 'list' }), codeIs('CLOSED'));
  assert.throws(() => service.context(SPACE_A, {}), codeIs('CLOSED'));
});
