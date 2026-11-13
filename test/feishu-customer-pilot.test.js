'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createFeishuCustomerPilot } = require('../src/feishu-customer-pilot');

const SCOPE = { spaceId: 'space-1', botId: 'bot-1' };
const CONFIG = {
  spaceId: 'space-1',
  botId: 'bot-1',
  connectionId: 'conn-1',
  chatId: 'oc_chat_1',
  mode: 'live',
};

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-feishu-pilot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'pilot.sqlite');
}

function makeTransport(options = {}, file = null) {
  const state = {
    messages: options.messages || [],
    listCalls: [],
    sendCalls: [],
  };
  const transport = {
    async list(request) {
      state.listCalls.push(request);
      return state.messages.map(message => ({ ...message }));
    },
    async send(request) {
      state.sendCalls.push(request);
      if (options.send) return options.send(request, state, file);
      return { id: 'om_sent_' + state.sendCalls.length };
    },
  };
  return { transport, state };
}

function fixture(t, options = {}) {
  const file = tempFile(t);
  const { transport, state } = makeTransport(options, file);
  const service = createFeishuCustomerPilot({
    file,
    transport,
    draftReply: options.draftReply || (async () => 'Draft reply'),
    now: options.now || (() => 1000),
  });
  t.after(() => {
    try { service.close(); } catch { /* already closed */ }
  });
  return { service, file, state, transport };
}

function msg(id, actor, text, at, author) {
  const value = { id, chatId: CONFIG.chatId, actor, text, at };
  if (author !== undefined) value.author = author;
  return value;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function until(fn, timeout = 2000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error('Timed out waiting for condition.');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function codeIs(code) {
  return error => {
    assert.equal(error.code, code);
    return true;
  };
}

async function list(service, configuration = CONFIG) {
  return service.command(SCOPE, { action: 'list' }, configuration);
}

async function detail(service, threadId, configuration = CONFIG) {
  return service.command(SCOPE, { action: 'detail', threadId }, configuration);
}

test('list and detail expose one fixed conversation without raw transport ids', async t => {
  const { service, state } = fixture(t);
  const first = await list(service);
  assert.equal(first.threads.length, 1);
  const thread = first.threads[0];
  assert.deepEqual(Object.keys(thread).sort(), ['id', 'label', 'revision', 'status']);
  assert.equal(thread.status, 'active');
  assert.equal(thread.revision, 0);
  assert.equal(thread.label, '飞书客户会话');
  assert.equal(thread.label.includes(CONFIG.chatId), false);
  assert.equal(thread.label.includes(CONFIG.connectionId), false);

  const second = await list(service);
  assert.equal(second.threads[0].id, thread.id);

  const view = await detail(service, thread.id);
  assert.deepEqual(view.thread, thread);
  assert.deepEqual(view.messages, []);
  assert.equal(view.draft, null);
  assert.equal(state.listCalls.length, 0);
  assert.equal(state.sendCalls.length, 0);
});

test('sync imports normalized messages once and preserves actor attribution', async t => {
  const messages = [
    msg('om_customer_1', 'customer', 'Where is my order?', 100, 'Alice'),
    msg('om_human_1', 'human', 'I am checking.', 200),
    msg('om_bot_1', 'bot', 'Please wait.', 300),
  ];
  const { service, state } = fixture(t, { messages });
  const thread = (await list(service)).threads[0];

  const result = await service.command(SCOPE, { action: 'sync' }, CONFIG);
  assert.equal(result.added, 3);
  assert.equal(result.thread.revision, 1);

  const view = await detail(service, thread.id);
  assert.equal(view.messages.length, 3);
  assert.deepEqual(view.messages.map(message => message.actor), ['customer', 'human', 'bot']);
  assert.deepEqual(view.messages.map(message => message.text), [
    'Where is my order?',
    'I am checking.',
    'Please wait.',
  ]);
  assert.equal(view.messages[0].author, 'Alice');
  assert.equal('author' in view.messages[1], false);
  assert.equal(view.messages.every(message => message.state === 'received'), true);
  assert.equal(view.messages.every(message => message.id !== 'om_customer_1'), true);
  assert.equal(state.listCalls.length, 1);
  assert.deepEqual(state.listCalls[0], { configuration: CONFIG });

  const again = await service.command(SCOPE, { action: 'sync' }, CONFIG);
  assert.equal(again.added, 0);
  assert.equal(again.thread.revision, 1);
  assert.equal((await detail(service, thread.id)).messages.length, 3);
});

test('sync deduplicates repeated provider ids within one batch', async t => {
  const messages = [
    msg('om_1', 'customer', 'Same message', 100),
    msg('om_1', 'customer', 'Same message', 100),
  ];
  const { service } = fixture(t, { messages });
  const thread = (await list(service)).threads[0];
  const result = await service.command(SCOPE, { action: 'sync' }, CONFIG);
  assert.equal(result.added, 1);
  assert.equal((await detail(service, thread.id)).messages.length, 1);
});

test('versioned edits and explicit recalls invalidate drafts without retaining retracted text', async t => {
  const initial = msg('om_c', 'customer', 'Original content', 100);
  const { service, state } = fixture(t, { messages: [initial] });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE,{action:'sync'},CONFIG);
  await service.command(SCOPE,{action:'draft',threadId:thread.id},CONFIG);
  state.messages = [{...initial, text:'Edited content', updatedAt:105}];
  const edit = await service.command(SCOPE,{action:'sync'},CONFIG);
  assert.equal(edit.updated,1);
  assert.equal(edit.draftInvalidated,true);
  state.messages = [initial];
  await service.command(SCOPE,{action:'sync'},CONFIG);
  assert.equal((await detail(service,thread.id)).messages[0].text,'Edited content','stale or unversioned row cannot restore older text');
  state.messages = [];
  await service.command(SCOPE,{action:'sync'},CONFIG);
  assert.equal((await detail(service,thread.id)).messages[0].text,'Edited content','absence is not evidence of recall');
  await service.command(SCOPE,{action:'draft',threadId:thread.id},CONFIG);
  state.messages = [{id:'om_c',chatId:CONFIG.chatId,retracted:true}, {id:'om_never_seen',chatId:CONFIG.chatId,retracted:true}];
  const recall = await service.command(SCOPE,{action:'sync'},CONFIG);
  assert.equal(recall.updated,1);
  assert.equal(recall.draftInvalidated,true);
  state.messages = [{...initial,text:'Old leak',updatedAt:110},msg('om_never_seen','human','Older page body',120)];
  await service.command(SCOPE,{action:'sync'},CONFIG);
  const view = await detail(service,thread.id);
  assert.equal(view.messages.length,1);
  assert.equal(view.messages[0].state,'retracted');
  assert.equal(view.messages[0].text,'');
  assert.equal(view.draft,null);
  await assert.rejects(service.command(SCOPE,{action:'draft',threadId:thread.id},CONFIG),codeIs('FEISHU_PILOT_NO_CUSTOMER'));
});

test('template reply provenance is human and draft metadata omits sources beyond title, kind and version', async t => {
  const { service } = fixture(t, {
    messages:[msg('om_c','customer','Question',100)],
    draftReply:async()=>({text:'Local template',basis:{origin:'template',documents:[
      {title:'Returns SOP',kind:'script',revision:2,id:'private-key',body:'private text'},
      {title:'Unknown kind',kind:'configuration',revision:2}
    ]}})
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE,{action:'sync'},CONFIG);
  const draft = (await service.command(SCOPE,{action:'draft',threadId:thread.id},CONFIG)).draft;
  assert.deepEqual((await detail(service,thread.id)).draft,{...draft,
    origin:'template',sources:[{title:'Returns SOP',kind:'script',revision:2}]});
  const {message} = await service.command(SCOPE,{action:'send',threadId:thread.id,
    draftId:draft.id,expectedRevision:draft.revision,text:draft.text},CONFIG);
  assert.equal(message.actor,'human');
  assert.equal(message.author,'Human (template)');
});

test('draft calls the injected read-only drafter and never sends', async t => {
  const calls = [];
  const { service, state } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'Refund?', 100)],
    draftReply: async request => {
      calls.push(request);
      return 'We can help with that.';
    },
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);

  const result = await service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].scope, SCOPE);
  assert.equal(calls[0].threadId, thread.id);
  assert.deepEqual(calls[0].configuration, CONFIG);
  assert.equal(calls[0].messages.length, 1);
  assert.equal(calls[0].messages[0].actor, 'customer');
  assert.equal(result.draft.text, 'We can help with that.');
  assert.equal(result.draft.revision, 2);
  assert.equal(result.thread.revision, 2);

  const view = await detail(service, thread.id);
  assert.deepEqual(view.draft, { id: result.draft.id, text: 'We can help with that.', revision: 2 });
  assert.equal(state.sendCalls.length, 0);
});

test('send uses the reviewed draft once and suppresses its synced echo', async t => {
  const { service, state } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'Refund?', 100)],
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);
  const drafted = await service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);

  const sent = await service.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  }, CONFIG);

  assert.equal(state.sendCalls.length, 1);
  assert.deepEqual(state.sendCalls[0], {
    configuration: CONFIG,
    anchorId: 'om_customer_1',
    anchorText: 'Refund?',
    text: drafted.draft.text,
    operationId: drafted.draft.id,
    beforeSend: state.sendCalls[0].beforeSend,
  });
  assert.equal(sent.message.state, 'sent');
  assert.equal(sent.message.actor, 'bot');
  assert.equal(sent.message.author, 'Bot (approved by human)');

  const view = await detail(service, thread.id);
  assert.equal(view.draft, null);
  assert.equal(view.messages.length, 2);
  assert.equal(view.messages[1].actor, 'bot');
  assert.equal(view.messages[1].state, 'sent');

  state.messages.push({
    id: 'om_sent_1',
    chatId: CONFIG.chatId,
    actor: 'bot',
    text: drafted.draft.text,
    at: 200,
  });
  const sync = await service.command(SCOPE, { action: 'sync' }, CONFIG);
  assert.equal(sync.added, 0);
  assert.equal((await detail(service, thread.id)).messages.length, 2);
});

test('edited send is human while unchanged send is bot approved by human', async t => {
  let clock = 1000;
  const { service, state } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'Question one', 100)],
    now: () => clock++,
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);

  const first = await service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);
  const edited = await service.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: first.draft.id,
    expectedRevision: first.draft.revision,
    text: 'Human edited answer',
  }, CONFIG);
  assert.equal(edited.message.actor, 'human');
  assert.equal(edited.message.author, 'Human (edited)');

  state.messages.push(msg('om_customer_2', 'customer', 'Question two', 200));
  await service.command(SCOPE, { action: 'sync' }, CONFIG);
  const second = await service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);
  const unchanged = await service.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: second.draft.id,
    expectedRevision: second.draft.revision,
    text: second.draft.text,
  }, CONFIG);
  assert.equal(unchanged.message.actor, 'bot');
  assert.equal(unchanged.message.author, 'Bot (approved by human)');

  const view = await detail(service, thread.id);
  assert.deepEqual(view.messages.map(message => [message.actor, message.text]), [
    ['customer', 'Question one'],
    ['customer', 'Question two'],
    ['human', 'Human edited answer'],
    ['bot', 'Draft reply'],
  ]);
});

test('sync invalidates an in-flight draft only for new meaningful messages', async t => {
  const gate = deferred();
  const started = deferred();
  const { service, state } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'First', 100)],
    draftReply: async () => {
      started.resolve();
      return gate.promise;
    },
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);

  const drafting = service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);
  await started.promise;
  state.messages.push(msg('om_customer_2', 'customer', 'Second', 200));
  const sync = await service.command(SCOPE, { action: 'sync' }, CONFIG);
  assert.equal(sync.added, 1);
  assert.equal(sync.thread.revision, 2);

  gate.resolve('Late draft');
  await assert.rejects(drafting, codeIs('REVISION_CONFLICT'));
  const view = await detail(service, thread.id);
  assert.equal(view.draft, null);
  assert.equal(view.messages.length, 2);
});

test('sync with only bot or system noise keeps the current draft reviewable', async t => {
  const { service, state } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'First', 100)],
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);
  const drafted = await service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);

  state.messages.push(msg('om_bot_1', 'bot', 'Automated note', 200));
  state.messages.push(msg('om_system_1', 'system', 'Conversation tagged', 300));
  const sync = await service.command(SCOPE, { action: 'sync' }, CONFIG);
  assert.equal(sync.added, 2);
  assert.equal(sync.draftInvalidated, false);
  assert.equal(sync.thread.revision, drafted.thread.revision);

  const view = await detail(service, thread.id);
  assert.deepEqual(view.draft, drafted.draft);
  assert.equal(view.messages.length, 3);

  const again = await service.command(SCOPE, { action: 'sync' }, CONFIG);
  assert.equal(again.added, 0);
  assert.equal(again.thread.revision, drafted.thread.revision);
});

test('send requires the exact current draft identity and review revision', async t => {
  const { service, state } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'First', 100)],
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);
  const drafted = await service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);

  await assert.rejects(service.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: 'wrong-draft',
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  }, CONFIG), codeIs('DRAFT_STALE'));
  await assert.rejects(service.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision + 1,
    text: drafted.draft.text,
  }, CONFIG), codeIs('REVISION_CONFLICT'));
  await assert.rejects(service.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: '   ',
  }, CONFIG), codeIs('INVALID_ARGUMENT'));
  assert.equal(state.sendCalls.length, 0);
  assert.deepEqual((await detail(service, thread.id)).draft, drafted.draft);

  const sent = await service.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  }, CONFIG);
  assert.equal(sent.message.state, 'sent');
  assert.equal(state.sendCalls.length, 1);

  await assert.rejects(service.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  }, CONFIG), codeIs('DRAFT_STALE'));
  assert.equal(state.sendCalls.length, 1);
});

test('send persists sending before the single external call and records unknown on failure', async t => {
  let observed = null;
  const { service, state } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'First', 100)],
    send: async (_request, _state, file) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        observed = db.prepare("SELECT state FROM messages WHERE direction='out'").get().state;
      } finally {
        db.close();
      }
      throw new Error('network down');
    },
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);
  const drafted = await service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);

  const sent = await service.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  }, CONFIG);

  assert.equal(observed, 'sending');
  assert.equal(sent.message.state, 'unknown');
  assert.equal(state.sendCalls.length, 1);
  const view = await detail(service, thread.id);
  assert.equal(view.draft, null);
  assert.equal(view.messages.find(message => message.actor === 'bot').state, 'unknown');
  assert.equal(view.thread.sendBlocked, 'unknown');
  const newBinding = { ...CONFIG, connectionId:'conn-1-revision-2' };
  const newThread = (await list(service,newBinding)).threads[0];
  assert.equal(newThread.sendBlockNeedsOriginalBinding,true);
  await assert.rejects(service.command(SCOPE,{action:'draft',threadId:newThread.id},newBinding),codeIs('FEISHU_PILOT_SEND_UNCERTAIN'));
  await assert.rejects(service.command(SCOPE, {action:'draft',threadId:thread.id}, CONFIG), codeIs('FEISHU_PILOT_SEND_UNCERTAIN'));

  await assert.rejects(service.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  }, CONFIG), codeIs('FEISHU_PILOT_SEND_UNCERTAIN'));
  assert.equal(state.sendCalls.length, 1);
  const unknown = view.messages.find(row => row.state === 'unknown');
  await assert.rejects(service.command(SCOPE,{action:'resolve-send',threadId:thread.id,messageId:unknown.id,
    expectedRevision:view.thread.revision - 1,outcome:'sent'},CONFIG),codeIs('REVISION_CONFLICT'));
  const resolved = await service.command(SCOPE,{action:'resolve-send',threadId:thread.id,messageId:unknown.id,
    expectedRevision:view.thread.revision,outcome:'sent'},CONFIG);
  assert.equal(resolved.message.state,'confirmed-sent');
  assert.equal(resolved.thread.sendBlocked,undefined);
  await service.command(SCOPE,{action:'draft',threadId:thread.id},CONFIG);
  assert.equal(state.sendCalls.length,1,'manual confirmation and a fresh draft never send');
});

test('a malformed send result is persisted as unknown without retry', async t => {
  const { service, state } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'First', 100)],
    send: async () => ({ nope: true }),
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);
  const drafted = await service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);
  const sent = await service.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  }, CONFIG);
  assert.equal(sent.message.state, 'unknown');
  assert.equal(state.sendCalls.length, 1);
});

test('reopening marks a pending send unknown and never dispatches it', async t => {
  const file = tempFile(t);
  const messages = [msg('om_customer_1', 'customer', 'First', 100)];
  const gate = deferred();
  const firstTransport = makeTransport({ messages, send: async () => gate.promise }, file);
  const first = createFeishuCustomerPilot({
    file,
    transport: firstTransport.transport,
    draftReply: async () => 'Draft reply',
    now: () => 1000,
  });
  t.after(() => {
    try { first.close(); } catch { /* already closed */ }
  });

  const thread = (await first.command(SCOPE, { action: 'list' }, CONFIG)).threads[0];
  await first.command(SCOPE, { action: 'sync' }, CONFIG);
  const drafted = await first.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);
  const sending = first.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  }, CONFIG);
  await until(() => firstTransport.state.sendCalls.length === 1);
  first.close();

  const secondTransport = makeTransport({ messages });
  const second = createFeishuCustomerPilot({
    file,
    transport: secondTransport.transport,
    draftReply: async () => 'Draft reply',
    now: () => 2000,
  });
  t.after(() => second.close());

  assert.equal(secondTransport.state.sendCalls.length, 0);
  const view = await second.command(SCOPE, { action: 'detail', threadId: thread.id }, CONFIG);
  assert.equal(view.draft, null);
  assert.equal(view.messages.find(message => message.actor === 'bot').state, 'unknown');
  assert.equal(view.thread.sendBlocked, 'unknown');

  gate.resolve({ id: 'om_late' });
  const late = await sending;
  assert.equal(late.message.state, 'sending');
  assert.equal(secondTransport.state.sendCalls.length, 0);
  await assert.rejects(second.command(SCOPE, {
    action: 'send',
    threadId: thread.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  }, CONFIG), codeIs('FEISHU_PILOT_SEND_UNCERTAIN'));
  assert.equal(secondTransport.state.sendCalls.length, 0);
});

test('takeover invalidates the draft, stops drafting, and makes no external call', async t => {
  let draftCalls = 0;
  const { service, state } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'First', 100)],
    draftReply: async () => {
      draftCalls += 1;
      return 'Draft reply';
    },
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);
  const drafted = await service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);

  const taken = await service.command(SCOPE, {
    action: 'takeover',
    threadId: thread.id,
    expectedRevision: drafted.draft.revision,
  }, CONFIG);
  assert.equal(taken.thread.status, 'taken_over');
  assert.equal(taken.thread.revision, drafted.draft.revision + 1);
  assert.equal(state.sendCalls.length, 0);
  assert.equal((await detail(service, thread.id)).draft, null);

  await assert.rejects(service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG), codeIs('TAKEN_OVER'));
  assert.equal(draftCalls, 1);

  const idempotent = await service.command(SCOPE, {
    action: 'takeover',
    threadId: thread.id,
    expectedRevision: taken.thread.revision,
  }, CONFIG);
  assert.equal(idempotent.thread.revision, taken.thread.revision);
  await assert.rejects(service.command(SCOPE, {
    action: 'takeover',
    threadId: thread.id,
    expectedRevision: drafted.draft.revision,
  }, CONFIG), codeIs('REVISION_CONFLICT'));
  assert.equal(state.sendCalls.length, 0);
});

test('parallel drafts cannot overwrite each other', async t => {
  const gates = [deferred(), deferred()];
  const started = [deferred(), deferred()];
  let index = 0;
  const { service } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'First', 100)],
    draftReply: async () => {
      const current = index++;
      started[current].resolve();
      return gates[current].promise;
    },
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);

  const first = service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);
  const second = service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);
  await Promise.all(started.map(item => item.promise));

  gates[0].resolve('First draft');
  const saved = await first;
  assert.equal(saved.draft.text, 'First draft');
  gates[1].resolve('Second draft');
  await assert.rejects(second, codeIs('REVISION_CONFLICT'));
  assert.equal((await detail(service, thread.id)).draft.text, 'First draft');
});

test('parallel sends make at most one external call', async t => {
  const gate = deferred();
  const { service, state } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'First', 100)],
    send: async () => gate.promise,
  });
  const thread = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);
  const drafted = await service.command(SCOPE, { action: 'draft', threadId: thread.id }, CONFIG);
  const input = {
    action: 'send',
    threadId: thread.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  };

  const first = service.command(SCOPE, input, CONFIG);
  await until(() => state.sendCalls.length === 1);
  await assert.rejects(service.command(SCOPE, input, CONFIG), codeIs('FEISHU_PILOT_SEND_BUSY'));
  gate.resolve({ id: 'om_sent_1' });
  const sent = await first;
  assert.equal(sent.message.state, 'sent');
  assert.equal(state.sendCalls.length, 1);
});

test('connection replacement isolates threads and invalidates old drafts and pending sends', async t => {
  const configB = { ...CONFIG, connectionId: 'conn-2', chatId: 'oc_chat_2' };
  const gate = deferred();
  const { service, state, file } = fixture(t, {
    messages: [msg('om_customer_1', 'customer', 'First', 100)],
    send: async () => gate.promise,
  });
  const threadA = (await list(service)).threads[0];
  await service.command(SCOPE, { action: 'sync' }, CONFIG);
  const drafted = await service.command(SCOPE, { action: 'draft', threadId: threadA.id }, CONFIG);
  const sending = service.command(SCOPE, {
    action: 'send',
    threadId: threadA.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  }, CONFIG);
  await until(() => state.sendCalls.length === 1);

  const listB = await list(service, configB);
  assert.equal(listB.threads.length, 1);
  assert.notEqual(listB.threads[0].id, threadA.id);

  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM drafts WHERE thread_id=?').get(threadA.id).count, 0);
    assert.equal(
      db.prepare("SELECT state FROM messages WHERE thread_id=? AND direction='out'").get(threadA.id).state,
      'unknown',
    );
  } finally {
    db.close();
  }

  await assert.rejects(detail(service, threadA.id, configB), codeIs('UNKNOWN_THREAD'));
  gate.resolve({ id: 'om_late' });
  await sending;
  await assert.rejects(service.command(SCOPE, {
    action: 'send',
    threadId: threadA.id,
    draftId: drafted.draft.id,
    expectedRevision: drafted.draft.revision,
    text: drafted.draft.text,
  }, configB), codeIs('UNKNOWN_THREAD'));
  assert.equal(state.sendCalls.length, 1);
});

test('host-trusted scope and configuration are validated exactly', async t => {
  const { service } = fixture(t);
  await assert.rejects(
    service.command({ ...SCOPE, extra: 'x' }, { action: 'list' }, CONFIG),
    codeIs('INVALID_ARGUMENT'),
  );
  await assert.rejects(
    service.command(SCOPE, { action: 'list' }, { ...CONFIG, extra: 'x' }),
    codeIs('INVALID_CONFIGURATION'),
  );
  await assert.rejects(
    service.command(SCOPE, { action: 'list' }, { ...CONFIG, mode: 'test' }),
    codeIs('INVALID_CONFIGURATION'),
  );
  await assert.rejects(
    service.command(SCOPE, { action: 'list' }, { ...CONFIG, spaceId: 'other' }),
    codeIs('INVALID_CONFIGURATION'),
  );
  await assert.rejects(
    service.command(SCOPE, { action: 'list', chatId: CONFIG.chatId }, CONFIG),
    codeIs('INVALID_ARGUMENT'),
  );
  await assert.rejects(
    service.command(SCOPE, {
      action: 'send',
      threadId: 'x',
      draftId: 'y',
      expectedRevision: 0,
      text: 'hi',
      connectionId: CONFIG.connectionId,
    }, CONFIG),
    codeIs('INVALID_ARGUMENT'),
  );
  await assert.rejects(
    service.command(SCOPE, { action: 'unknown' }, CONFIG),
    codeIs('INVALID_INPUT'),
  );
  await assert.rejects(
    service.command(SCOPE, { action: 'detail', threadId: 'missing' }, CONFIG),
    codeIs('UNKNOWN_THREAD'),
  );
});

test('transport results are validated and cannot cross the fixed conversation', async t => {
  const wrongChat = fixture(t, {
    messages: [{ id: 'om_1', chatId: 'oc_other', actor: 'customer', text: 'x', at: 1 }],
  });
  await assert.rejects(
    wrongChat.service.command(SCOPE, { action: 'sync' }, CONFIG),
    codeIs('INVALID_TRANSPORT'),
  );

  const wrongActor = fixture(t, {
    messages: [{ id: 'om_1', chatId: CONFIG.chatId, actor: 'admin', text: 'x', at: 1 }],
  });
  await assert.rejects(
    wrongActor.service.command(SCOPE, { action: 'sync' }, CONFIG),
    codeIs('INVALID_TRANSPORT'),
  );

  const extraField = fixture(t, {
    messages: [{ id: 'om_1', chatId: CONFIG.chatId, actor: 'customer', text: 'x', at: 1, extra: 'secret' }],
  });
  await assert.rejects(
    extraField.service.command(SCOPE, { action: 'sync' }, CONFIG),
    codeIs('INVALID_TRANSPORT'),
  );
});

test('thread labels and errors do not expose transport identifiers', async t => {
  const { service } = fixture(t);
  const thread = (await list(service)).threads[0];
  assert.equal(thread.label.includes(CONFIG.chatId), false);
  assert.equal(thread.label.includes(CONFIG.connectionId), false);

  let error;
  try {
    await service.command(SCOPE, { action: 'detail', threadId: 'missing' }, CONFIG);
  } catch (caught) {
    error = caught;
  }
  assert.equal(error.code, 'UNKNOWN_THREAD');
  assert.equal(error.message.includes(CONFIG.chatId), false);
  assert.equal(error.message.includes(CONFIG.connectionId), false);
});

test('close is idempotent and rejects later commands', async t => {
  const { service } = fixture(t);
  service.close();
  service.close();
  await assert.rejects(service.command(SCOPE, { action: 'list' }, CONFIG), codeIs('CLOSED'));
});
