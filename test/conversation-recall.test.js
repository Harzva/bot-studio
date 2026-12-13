'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createFixture } = require('./fixtures/conversation-recall.cjs');
const { applyPersonalMemory, readPersonalMemory } = require('../src/personal-memory');

async function fixture(t) {
  const local = await createFixture();
  t.after(() => local.close());
  return local;
}

test('after restart a different conversation finds an old exchange outside the recent window without copying transcript or drafts', async (t) => {
  const f = await fixture(t),
    old = f.addThread('十二月排期'),
    current = f.addThread('跟进');
  f.append(old, '蓝鲸项目的交付日期？', '定在 12 月 18 日。');
  for (let i = 0; i < 12; i++) f.append(old, ...Array.from({ length: 40 }, (_, k) => '其他事项 ' + (i * 40 + k)));
  f.service.transcripts.saveDraft({
    spaceId: 'personal',
    threadId: old.id,
    operationId: 'draft',
    draft: { text: '蓝鲸未发送草稿' },
  });
  f.append(f.addThread('同名', f.other), '蓝鲸其他 Bot 私有记录');
  f.append(current, '今天先聊一下字体');
  const file = path.join(f.dir, 'transcripts', 'transcripts.json');
  await f.restart();
  const original = fs.readFileSync(file);
  const result = await f.query('交付日期', current);
  assert.equal(result.results.length, 1);
  const [hit] = result.results;
  assert.equal(hit.title, old.title);
  assert.equal(hit.reply, '定在 12 月 18 日。');
  assert.equal(hit.original, undefined);
  assert.deepEqual((await f.query('交付日期', current, { selected: [hit.key] })).results[0].original, hit.quote);
  assert.equal((await f.query('蓝鲸')).results.length, 1);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(f.service.transcripts.read({ spaceId: 'personal', threadId: current.id }).messages.length, 1);
});

test('two agents can work for one Bot, but another participant, project or unowned thread cannot join', async (t) => {
  const f = await fixture(t),
    project = f.project('Picture'),
    other = f.project('Other');
  const target = f.addThread('贾维斯·继续', f.jarvis, project, 'agent:gemini');
  const codex = f.addThread('排期', f.jarvis, project);
  const claude = f.addThread('复核', f.jarvis, project, 'agent:claude');
  f.append(codex, '交付日期最初是周二。');
  f.append(claude, '交付日期改为周三。');
  f.append(f.addThread('排期', f.other, project), '交付日期 private participant');
  f.append(f.addThread('排期', f.jarvis, other), '交付日期 private project');
  const floating = f.addThread('未关联', null, project);
  f.append(floating, '交付日期 no owner');
  f.jarvis.messages = [{ id: 'hi', role: 'user', text: '交付日期 private dm' }];
  const data = await f.query('交付日期', target);
  assert.deepEqual(
    data.results.map((m) => m.adapter),
    ['claude', 'codex']
  );
  assert.equal(data.results[0].quote, '交付日期改为周三。');
  assert.equal((await f.query('交付日期')).results.length, 1);
  await assert.rejects(f.query('交付日期', floating), { code: 'UW_RECALL_DENIED' });
  const selected = data.results.map((x) => x.key);
  f.cmd('archive', { ref: {type: 'Thread', id: codex.id} });
  await assert.rejects(f.query('交付日期', target, { selected }), { code: 'UW_RECALL_CHANGED' });
  assert.equal((await f.query('交付日期', target)).results.length, 1);
});

test('same-name project pickers survive restart but never merge private messages or retain a revoked choice', async t => {
  const f = await fixture(t);
  const blue=f.project('发布排期'),red=f.project('发布排期'),hidden=f.project('另一位管家的工程');
  f.append(f.addThread('检查日期', f.jarvis, blue, 'agent:codex'), '上线窗口定在周三。');
  f.append(f.addThread('检查日期', f.jarvis, red, 'agent:claude'), '上线窗口定在周四。');
  f.append(f.addThread('检查日期', f.other, hidden), '上线窗口定在周五。');
  f.append(f.addThread('个人对话'), '上线窗口定在周一。');
  const personal=await f.query('上线窗口');
  assert.deepEqual(personal.results.map(hit=>hit.quote),['上线窗口定在周一。']);
  assert.equal(personal.collections.length,2);
  assert.equal(new Set(personal.collections.map(c=>c.label)).size,2);
  for(const choice of personal.collections){
    assert.match(choice.key,/^project_[0-9a-f]{40}$/);
    assert.match(choice.label,/^发布排期/);
    assert.deepEqual(Object.keys(choice).sort(),['key','label']);
  }
  const choices=[];
  for(const item of personal.collections){
    const current=await f.query('上线窗口',null,{collection:item.key});
    assert.equal(current.collection,item.key);
    assert.equal(current.results.length,1);
    choices.push({collection:item.key,hit:current.results[0]});
  }
  const first=choices.find(c=>c.hit.quote==='上线窗口定在周三。');
  const second=choices.find(c=>c.hit.quote==='上线窗口定在周四。');
  assert(first&&second);
  await assert.rejects(f.query('上线窗口',null,{collection:second.collection,selected:[first.hit.key]}),
    {code:'UW_RECALL_CHANGED'});
  await f.restart();
  const approved=await f.query('上线窗口',null,{collection:first.collection,selected:[first.hit.key]});
  assert.equal(approved.results[0].original,first.hit.quote);
  f.cmd('archive',{ref:{type:'Project',id:blue.id}});
  await assert.rejects(f.query('上线窗口',null,{collection:first.collection}),{code:'UW_RECALL_CHANGED'});
  const remaining=await f.query('上线窗口');
  assert.deepEqual(remaining.collections,[{key:second.collection,label:'发布排期'}]);
  assert.equal((await f.query('上线窗口',null,{collection:second.collection})).results[0].quote,second.hit.quote);
});

test('switching projects during an asynchronous selection prevents stale text from returning to the composer', async t => {
  const f=await fixture(t),project=f.project('样品交付');
  const thread=f.addThread('报价单',f.jarvis,project,'agent:claude');
  f.append(thread,'报价单需要两轮确认。');
  const [{key:collection}]=(await f.query('报价单')).collections;
  const [{key}]=(await f.query('报价单',null,{collection})).results;
  const pending=f.query('报价单',null,{collection,selected:[key]});
  f.cmd('archive',{ref:{type:'Thread',id:thread.id}});
  await assert.rejects(pending,{code:'UW_RECALL_CHANGED'});
  assert.deepEqual((await f.query('报价单')).collections,[]);
});

test('old sessions imported by owner are searched through the exact on-disk FTS projection', async (t) => {
  const f = await fixture(t);
  const old = f.vault(f.addThread('复盘'), ['出图方案怎么定？', '用蓝灰色。']);
  f.vault(f.addThread('错误来源'), ['错误出图方案'], true);
  f.vault(f.addThread('他人', f.other), ['出图方案 unauthorized']);
  const res = await f.query('出图方案');
  assert.equal(res.partial, false);
  assert.deepEqual(
    res.results.map((row) => [row.title, row.kind, row.reply]),
    [[old.title, 'vault', '用蓝灰色。']]
  );
  assert.doesNotMatch(JSON.stringify(res), /sourceConversationId|sourceStoreRef|source-thread|unauthorized/);
  assert.equal((await f.query('出图')).results.length, 1);
  const selected = [res.results[0].key];
  fs.renameSync(path.join(f.dir, 'imported-history-v1.sqlite'), path.join(f.dir, 'retired.sqlite'));
  assert.equal((await f.query('出图方案')).partial, true);
  await assert.rejects(f.query('出图方案', null, { selected }), { code: 'UW_RECALL_CHANGED' });
});

test('deleted memory fences apply to transcript matches, including a later click on stale results', async (t) => {
  const f = await fixture(t);
  f.jarvis.memory = { profile: '备用色使用墨青', journal: [] };
  const thread = f.addThread('品牌');
  f.append(thread, '请记住备用色使用墨青。', '好的');
  const before = await f.query('备用色');
  assert.deepEqual(before.results.map((h) => h.kind).sort(), ['memory', 'thread']);
  const memory = readPersonalMemory(f.jarvis.memory, f.jarvis.id),
    record = memory.records[0];
  f.jarvis.memory = applyPersonalMemory(f.jarvis.memory, f.jarvis.id, {
    operation: 'remove',
    recordId: record.id,
    expectedVersion: record.version,
    expectedRevision: memory.revision,
  });
  assert.equal((await f.query('备用色')).results.length, 0);
  await assert.rejects(f.query('备用色', null, { selected: [before.results[0].key] }), { code: 'UW_RECALL_CHANGED' });
});

test('do not surface resets, unrelated adjacent imports, internal/system messages or credentials', async (t) => {
  const f = await fixture(t);
  f.jarvis.agentSessionResetIndex = 1;
  const migrated = (sessionId) => ({ schema: 1, sourceId: 'agent:codex', sessionId });
  f.jarvis.messages = [
    { role: 'user', text: '麦穗 reset' },
    { id: 'm', role: 'user', text: '麦穗主色', importedFrom: migrated('a') },
    { role: 'bot', text: 'other session', importedFrom: migrated('b') },
  ];
  const thread = f.addThread('私有');
  f.append(
    thread,
    { role: 'system', text: '麦穗系统' },
    { kind: 'compaction', text: '麦穗摘要' },
    { text: '麦穗转发', botMessageSource: {} },
    { text: '麦穗任务', resultRef: {} },
    { text: '麦穗', hidden: true },
    { role: 'user', text: '麦穗授权 sk-test123456789example' },
    { text: '麦穗错误', error: true }
  );
  const data = await f.query('麦穗');
  assert.deepEqual(
    data.results.map((h) => [h.quote, h.reply, h.kind]),
    [['麦穗主色', '', 'migration']]
  );
  assert.doesNotMatch(JSON.stringify(data), /sessionId|sourceId|reset|转发|任务|test123|系统|错误|摘要/);
});

test('strict identity, selected key and personal scope checks survive revocation', async (t) => {
  const f = await fixture(t);
  const thread = f.addThread('跟进');
  f.append(thread, '周五验收');
  const hit = (await f.query('验收')).results[0];
  for (const payload of [
    { botRef: f.ref(f.other) },
    { threadId: thread.id },
    { scopeRevision: -1 },
    { query: 'x'.repeat(161) },
    { selected: [] },
    { selected: [hit.key, hit.key] },
    { selected: ['not-a-key'] },
    { projectId: 'arbitrary' },
  ]) {
    await assert.rejects(f.query('', null, payload), { code: 'UW_INVALID_INPUT' });
  }
  await assert.rejects(f.query('', null, { spaceId: 'team-a' }), { code: 'UW_RECALL_DENIED' });
  await assert.rejects(f.query('验收', null, { selected: ['0'.repeat(64)] }), { code: 'UW_RECALL_CHANGED' });
  const pending = f.query('验收', null, { selected: [hit.key] });
  f.snapshot.hiddenBotIds = [f.jarvis.id];
  await assert.rejects(pending, { code: 'UW_RECALL_DENIED' });
  f.snapshot.hiddenBotIds = [];
  f.snapshot.bots.shift();
  await assert.rejects(f.query('验收'), { code: 'UW_RECALL_DENIED' });
});

test('small result budget across many conversations, Unicode-safe match at the end and no leaking private identifiers', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 12; i++)
    f.append(f.addThread('采购 ' + i), '🍉'.repeat(4000) + '供货商确认单 ' + i, '🍍'.repeat(1000));
  const { results } = await f.query('供货商确认单');
  assert.equal(results.length, 8);
  for (const hit of results) {
    assert(hit.quote.length <= 322 && hit.reply.length <= 182);
    assert(hit.quote.includes('供货商确认单'));
    assert(hit.quote.isWellFormed() && hit.reply.isWellFormed());
    assert.equal(hit.truncated, true);
  }
  await assert.rejects(f.query('供货商确认单', null, { selected: results.slice(0, 4).map((h) => h.key) }), {
    code: 'UW_INVALID_INPUT',
  });
  assert.equal((await f.query('不存在的外部资料')).results.length, 0);
});
