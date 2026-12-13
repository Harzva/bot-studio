'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { createKnowledgeContext, knowledgeSessionKey, knowledgeSourceId, parseLocalKnowledgeSource } = require('../src/knowledge-context');
const { assembleManifest } = require('../src/unified-provenance');
const { composePrompt } = require('../src/agents');

const pack = {
  id: 'optics-basics', title: 'Optics Basics', version: '1.2.0', digest: 'a'.repeat(64),
  source: 'https://openknowledgebank.com/bundles/optics-basics', license: 'CC-BY-4.0',
};
const knowledgeBot = {
  id: 'science', knowledgePacksBySpace: { personal: [pack] }, knowledgePackRevisionsBySpace: { personal: 1 },
};
const prompt = [{ role: 'system', content: 'Current host limits' }, { role: 'user', content: 'What is diffraction?' }];

function exampleHit(extra) {
  return { ...pack, title: 'Diffraction', body: 'Diffraction describes the spreading of a wave past an obstacle.', ...extra };
}

test('read-only knowledge is omitted without a match and never opens the market for unrelated scope', () => {
  let accesses = 0;
  const context = createKnowledgeContext({ getMarket() {
    accesses++;
    return { retrieve(refs, query) {
      assert.deepEqual(refs, [pack]);
      assert.equal(query, prompt[1].content);
      return [];
    } };
  } });
  for (const bot of [{ id: 'another' }, { ...knowledgeBot, executionLocation: 'node' },
    { ...knowledgeBot, executorBinding: { executorId: 'agui:external' } }, { ...knowledgeBot, temporary: true },
    { ...knowledgeBot, orgSpaceId: 'business' }]) {
    assert.equal(context.prepend(prompt, { bot, spaceId: 'personal', query: prompt[1].content }), prompt);
  }
  assert.equal(context.prepend(prompt, { bot: knowledgeBot, spaceId: 'business', query: prompt[1].content }), prompt);
  assert.equal(context.prepend(prompt, { bot: knowledgeBot, spaceId: 'personal', query: '   ' }), prompt);
  assert.equal(accesses, 0);
  assert.equal(context.prepend(prompt, { bot: knowledgeBot, spaceId: 'personal', query: prompt[1].content }), prompt);
  assert.equal(accesses, 1);
});

test('API and native prompts carry the same bounded citation only for a pinned hit', () => {
  const context = createKnowledgeContext({ getMarket: () => ({ retrieve: () => [
    exampleHit({ digest: 'b'.repeat(64), body: 'FOREIGN_SENTINEL' }),
    exampleHit({ version: '9.0.0', body: 'STALE_SENTINEL' }),
    exampleHit({ body: 'REFERENCE_SENTINEL ' + '"'.repeat(3000) }), exampleHit({ body: 'REFERENCE_SENTINEL ' + '"'.repeat(3000) }),
    exampleHit({ title: 'Interference', body: 'A second excerpt.' }),
  ] }) });
  const result = context.prepend(prompt, { bot: knowledgeBot, spaceId: 'personal', query: prompt[1].content });
  assert.equal(result[0], prompt[0]);
  assert.equal(result.at(-1), prompt.at(-1));
  const message = result[1];
  assert.equal(message.role, 'user');
  assert.ok(message.content.length <= 5200);
  assert.doesNotMatch(message.content, /FOREIGN_SENTINEL|STALE_SENTINEL/);
  const documents = JSON.parse(message.content.split('\n')[1]).documents;
  assert.equal(documents.length, 2);
  assert.equal(documents[0].source, pack.source);
  assert.equal(documents[0].version, pack.version);
  assert.equal(documents[0].digest, pack.digest);
  assert.equal(documents[0].license, pack.license);
  assert.equal(documents[0].truncated, true);
  const native = composePrompt(result);
  assert.ok(native.includes(message.content));
  assert.ok(native.indexOf(message.content) < native.indexOf(prompt[1].content));
});

test('binding lifecycle rotates native identity even if the identical pack is later rebound', () => {
  assert.equal(knowledgeSessionKey({ id: 'science' }, 'personal'), '');
  const original = knowledgeSessionKey(knowledgeBot, 'personal');
  const removed = knowledgeSessionKey({
    ...knowledgeBot, knowledgePacksBySpace: {}, knowledgePackRevisionsBySpace: { personal: 2 },
  }, 'personal');
  const reinstalled = knowledgeSessionKey({ ...knowledgeBot, knowledgePackRevisionsBySpace: { personal: 3 } }, 'personal');
  assert.equal(new Set([original, removed, reinstalled]).size, 3);
  assert.ok(removed);
});

test('local imports retrieve without a marketplace pack and produce a revocable reference without public fallback text', () => {
  const local = { id: 'local-entry', revision: 1, title: 'Notes', source: 'folder/notes.md', body: 'PRIVATE_LOCAL_NOTE' };
  const context = createKnowledgeContext({
    getMarket: () => assert.fail('No marketplace calls for local documents'),
    getLocalDocuments: (scope, query) => {
      assert.equal(query, 'local note');
      return scope.botId === 'science' && scope.spaceId === 'personal'
        ? [{ ...local, id: 'wrong', source: '/Users/example/sensitive.md' }, local] : [];
    },
  });
  const bot = { id: 'science' };
  const options = { bot, spaceId: 'personal', query: 'local note' };
  const reference = context.lookup(options);
  assert.equal(reference.documents.length, 1);
  assert.equal(reference.documents[0].source, 'folder/notes.md');
  assert.equal(reference.publicMessage, null);
  assert.deepEqual(parseLocalKnowledgeSource(knowledgeSourceId(reference)), { binding: '', refs: [{ id: 'local-entry', revision: 1 }] });
  assert.equal(context.lookup({ ...options, bot: { id: 'other' } }), null);
  assert.equal(context.lookup({ ...options, spaceId: 'space-a' }), null);
  assert.equal(context.lookup({ ...options, includeLocal: false }), null);
});

test('unified workspace records the actual submitted reference and its binding scope', () => {
  const context = createKnowledgeContext({ getMarket: () => ({ retrieve: () => [exampleHit()] }) });
  const marketKnowledge = context.lookup({ bot: knowledgeBot, spaceId: 'personal', query: prompt[1].content });
  const manifest = assembleManifest({ spaceId: 'personal', bot: knowledgeBot, thread: { id: 'thread-one' },
    botRef: { id: 'botref-one' }, messages: [{ role: 'user', id: 'question', text: prompt[1].content }], marketKnowledge });
  const reference = manifest.items.find(item => item.kind === 'market-knowledge-reference');
  assert.equal(reference.text, marketKnowledge.message.content);
  assert.equal(reference.sourceRef.storeId, 'personal:botref-one');
  assert.equal(reference.sourceRef.nativeId, knowledgeSessionKey(knowledgeBot, 'personal'));
  assert.equal(manifest.messages.find(message => message.content === reference.text).role, 'user');
});

test('the actual queued native and API entry points use imported documents only for the owner task', async () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const doc = { id: 'note', title: 'Scope note', revision: 1, source: 'notes.md', body: 'PRIVATE_OWNER_TASK_CONTEXT' };
  const bot = { id: 'science' };
  const tasks = [], modelRequests = [];
  const globals = {
    currentState: { bots: [bot] },
    marketKnowledgeContext: createKnowledgeContext({ getMarket: () => assert.fail('Unexpected market access'),
      getLocalDocuments: () => [doc] }),
    insertKnowledgeMessage: require('../src/knowledge-context').insertKnowledgeMessage,
    compactModelMessages: require('../src/context-compact').compactModelMessages,
    assertLocalKnowledgeCurrent() {},
    agents: { getSpec: () => ({}), composePrompt },
    assertTaskBot() {}, assertExecutionOpen() {}, toolLib: { checkAbort() {} },
    executionTarget: () => ({}), trackExecution: promise => promise, desktopContextOptions: () => ({}),
    botDirectoryContext: { prepend: messages => messages }, toolHistory: { begin() {}, finish() {} },
    executionHost: { requireCapability() {}, runNativeTask: options => {
      options.beforeExecute();
      tasks.push(options.prompt);
      return { text: 'Native result' };
    } },
    delegation: { apiExecutionMode: () => 'text', resolveApiDispatch: () => ({ model: 'fixture' }),
      async runApiDispatch(task, _, { llm, beforeModel }) {
        beforeModel();
        await llm.chatOnce({ messages: [{ role: 'user', content: task.prompt }] });
        return { text: 'API result' };
      } },
    llm: { chatOnce: async request => { modelRequests.push(request.messages); return {}; } },
    currentApiDispatch: () => ({ api: {}, driver: { id: 'fixture' } }),
    taskInstanceDirectory: () => '', store: { dir: '' }, board: { save() {} }, captureTaskChanges: () => () => {},
  };
  const compile = (name, next) => {
    const start = main.indexOf('function ' + name + '(');
    return vm.runInNewContext('(' + main.slice(start, main.indexOf('\n' + next, start)).trim() + ')', globals);
  };
  const runNative = compile('runLocalQueuedTask', 'function taskChangeIdentity(');
  const runApi = compile('runApiQueuedTask', 'async function runBrowserQueuedTask(');
  const signal = new AbortController().signal;
  const task = { id: 'task-optics', botId: bot.id, agentId: 'codex', transport: 'appserver',
    instruction: 'Explain diffraction', prompt: 'Explain diffraction' };
  await runNative({ ...task, dispatchSource: 'user' }, { signal });
  await runNative({ ...task, dispatchSource: 'bot' }, { signal });
  await runApi({ ...task, dispatchSource: 'user' }, { signal });
  await runApi({ ...task, dispatchSource: 'bot' }, { signal });
  assert.match(tasks[0], /PRIVATE_OWNER_TASK_CONTEXT/);
  assert.doesNotMatch(tasks[1], /PRIVATE_OWNER_TASK_CONTEXT/);
  assert.match(JSON.stringify(modelRequests[0]), /PRIVATE_OWNER_TASK_CONTEXT/);
  assert.doesNotMatch(JSON.stringify(modelRequests[1]), /PRIVATE_OWNER_TASK_CONTEXT/);
});
