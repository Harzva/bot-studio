'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExternalExecutor } = require('../src/external-executor');
const { Store } = require('../src/store');
const { createHarnessCodingDependency } = require('../src/harness-coding-tools');
const { createOwnerResearchDependency } = require('../src/owner-research-tools');
const { summarizeCall } = require('../src/tools');

const toolCall = (name, args, id = name) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) }
});

const textReply = content => ({
  content,
  usage: { prompt_tokens: 5, completion_tokens: 8, total_tokens: 13 }
});

const lastToolResults = request =>
  request.messages
    .filter(message => message.role === 'tool')
    .map(message => JSON.parse(message.content));

async function withExecutorFixture(t, { harness = 'legacy' } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-ext-owner-tools-')));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-ext-owner-ws-')));
  const bots = [
    { id: 'brain', name: 'brainBot', providerId: 'brain', model: 'brain-model', harness: 'legacy', toolsEnabled: true, persona: 'main', messages: [], summary: { text: '', upTo: 0 }, memory: { profile: '', journal: [] }, files: [], skills: [] },
    { id: 'worker', name: 'workerBot', providerId: 'worker', model: 'worker-model', harness, toolsEnabled: false, persona: 'coder', messages: [], summary: { text: '', upTo: 0 }, memory: { profile: '', journal: [] }, files: [], skills: [] }
  ];
  const state = { bots, primaryBotId: 'brain', shared: { files: [], skills: [] } };
  const api = Object.fromEntries(bots.map(bot => [bot.id, {
    apiKey: 'owned-fake-key-' + bot.id,
    baseUrl: 'http://127.0.0.1:9/v1',
    model: bot.model,
    profileId: bot.id
  }]));
  const runtime = { home, state, store: new Store(home), config: { effective: id => api[id || 'brain'] }, hub: {} };
  let respond = request => textReply('plain:' + request.model);
  const requests = [];
  const executor = new ExternalExecutor({
    runtime,
    llm: {
      chatOnce: async request => {
        requests.push(request);
        return respond(request);
      }
    }
  });
  t.after(async () => {
    executor.close();
    for (let i = 0; i < 100 && executor.board.live.size > 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return {
    home,
    cwd,
    executor,
    requests,
    setRespond: fn => { respond = fn; }
  };
}

test('CLI origin read-only ownerWorkspace runs multi-step discovery/read and populates steps & toolCount', async t => {
  const f = await withExecutorFixture(t, { harness: 'legacy' });
  fs.mkdirSync(path.join(f.cwd, 'src'));
  fs.writeFileSync(path.join(f.cwd, 'src', 'hello.js'), 'const greeting = "hello-owner";\nconsole.log(greeting);\n');

  const harnessInvoke = createHarnessCodingDependency({
    scope: () => ({ botId: 'worker', cwd: f.cwd })
  });
  const phases = [];
  let step = 0;
  f.setRespond(request => {
    const names = request.tools.map(item => item.function.name);
    assert.deepEqual(names.sort(), ['harness_list_dir', 'harness_read', 'harness_search', 'harness_workspace_info']);
    assert.equal(names.includes('harness_write'), false);
    assert.equal(names.includes('harness_bash'), false);
    assert.match(request.messages[0].content, /read-only/);

    if (step === 0) {
      step += 1;
      return { content: '', tool_calls: [toolCall('harness_list_dir', { dir_path: '.' }, 'call-list')] };
    }
    if (step === 1) {
      step += 1;
      const results = lastToolResults(request);
      assert.equal(results.at(-1).ok, true);
      return { content: '', tool_calls: [toolCall('harness_search', { query: 'hello-owner' }, 'call-search')] };
    }
    if (step === 2) {
      step += 1;
      const results = lastToolResults(request);
      assert.equal(results.at(-1).data.value.matches[0].line, 1);
      return { content: '', tool_calls: [toolCall('harness_read', { file_path: path.join('src', 'hello.js') }, 'call-read')] };
    }
    const results = lastToolResults(request);
    assert.match(results.at(-1).data.value.lines[0].text, /hello-owner/);
    return textReply('Checked src/hello.js line 1.');
  });

  const result = await f.executor.execute({
    id: 'ext_owner_ro_1',
    botId: 'worker',
    origin: { channel: 'cli' },
    messages: [{ role: 'user', text: 'Inspect the workspace' }],
    ownerWorkspace: { cwd: f.cwd, accessMode: 'read-only', harnessInvoke },
    onProgress: event => {
      if (event?.phase) phases.push(event.phase);
    }
  });

  assert.equal(result.stop, 'done');
  assert.equal(result.text, 'Checked src/hello.js line 1.');
  assert.equal(result.toolCount, 3);
  assert.equal(result.stepCount, 3);
  assert.deepEqual(result.steps.map(s => [s.name, s.status]), [
    ['harness_list_dir', 'completed'],
    ['harness_search', 'completed'],
    ['harness_read', 'completed']
  ]);
  assert.ok(phases.includes('inspecting'));
});

test('CLI origin workspace-write allows real file write and blocks destructive sudo / rm -rf / commands', async t => {
  const f = await withExecutorFixture(t, { harness: 'legacy' });
  const harnessInvoke = createHarnessCodingDependency({
    scope: () => ({ botId: 'worker', cwd: f.cwd })
  });
  const phases = [];
  let step = 0;
  f.setRespond(request => {
    const names = request.tools.map(item => item.function.name);
    assert.deepEqual(names.sort(), [
      'harness_bash', 'harness_list_dir', 'harness_read', 'harness_search', 'harness_workspace_info', 'harness_write'
    ]);
    if (step === 0) {
      step += 1;
      return { content: '', tool_calls: [toolCall('harness_write', { file_path: 'out.txt', content: 'written-by-bot\n' }, 'w1')] };
    }
    if (step === 1) {
      step += 1;
      return { content: '', tool_calls: [toolCall('harness_bash', { command: 'sudo rm -rf /tmp/x', description: 'dangerous sudo' }, 'b-sudo')] };
    }
    if (step === 2) {
      step += 1;
      const results = lastToolResults(request);
      assert.equal(results.at(-1).ok, false);
      assert.match(results.at(-1).error, /拒绝高危系统级命令/);
      return { content: '', tool_calls: [toolCall('harness_bash', { command: 'rm -rf /', description: 'dangerous root rm' }, 'b-rm')] };
    }
    if (step === 3) {
      step += 1;
      const results = lastToolResults(request);
      assert.equal(results.at(-1).ok, false);
      assert.match(results.at(-1).error, /拒绝高危系统级命令/);
      return { content: '', tool_calls: [toolCall('harness_bash', { command: 'printf verified', description: 'safe check' }, 'b-ok')] };
    }
    const results = lastToolResults(request);
    assert.equal(results.at(-1).ok, true);
    assert.equal(results.at(-1).data.value.stdout.text, 'verified');
    return textReply('Wrote out.txt and blocked dangerous commands.');
  });

  const result = await f.executor.execute({
    id: 'ext_owner_rw_1',
    botId: 'worker',
    origin: { channel: 'cli' },
    messages: [{ role: 'user', text: 'Write out.txt and verify' }],
    ownerWorkspace: { cwd: f.cwd, accessMode: 'workspace-write', harnessInvoke },
    onProgress: event => {
      if (event?.phase) phases.push(event.phase);
    }
  });

  assert.equal(result.stop, 'done');
  assert.equal(fs.readFileSync(path.join(f.cwd, 'out.txt'), 'utf8'), 'written-by-bot\n');
  assert.equal(result.toolCount, 4);
  assert.ok(phases.includes('editing'));
  assert.ok(phases.includes('running_command'));
});

test('automated workspace-write exposes scoped file writes without shell or owner research', async t => {
  const f = await withExecutorFixture(t);
  const invoke = createHarnessCodingDependency({ scope: () => ({ botId: 'brain', cwd: f.cwd }) });
  const called = [];
  const harnessInvoke = (name, ...args) => { called.push(name); return invoke(name, ...args); };
  let step = 0;
  f.setRespond(request => {
    assert.deepEqual(request.tools.map(item => item.function.name).sort(),
      ['harness_list_dir', 'harness_read', 'harness_search', 'harness_workspace_info', 'harness_write']);
    if (step++ === 0) return { content: '', tool_calls: [
      toolCall('harness_write', { file_path: 'out.txt', content: 'approved\n' }),
      toolCall('harness_bash', { command: 'printf should-not-run', description: 'unavailable tool' }),
    ] };
    assert.deepEqual(lastToolResults(request).map(result => result.ok), [true, false]);
    return textReply('Wrote through the scoped file tool.');
  });
  const result = await f.executor.execute({ id: 'ext_automation_rw', botId: 'brain', automation: true,
    origin: { channel: 'cli' }, messages: [{ role: 'user', text: 'Write out.txt' }],
    ownerWorkspace: { cwd: f.cwd, accessMode: 'workspace-write', harnessInvoke },
    ownerResearch: { allowKnowledge: true, invoke: () => assert.fail('implicit owner research') },
  });
  assert.equal(result.stop, 'done');
  assert.equal(fs.readFileSync(path.join(f.cwd, 'out.txt'), 'utf8'), 'approved\n');
  assert.deepEqual(called, ['harness_write']);
});

test('DSH driver executes ownerWorkspace tools natively without extraTools', async t => {
  const f = await withExecutorFixture(t, { harness: 'dsh' });
  fs.writeFileSync(path.join(f.cwd, 'dsh-note.txt'), 'dsh-native-ok\n');
  const harnessInvoke = createHarnessCodingDependency({
    scope: () => ({ botId: 'worker', cwd: f.cwd })
  });
  let step = 0;
  f.setRespond(request => {
    const names = request.tools.map(item => item.function.name);
    assert.ok(names.includes('harness_list_dir'));
    assert.ok(names.includes('harness_read'));
    if (step === 0) {
      step += 1;
      return { content: '', tool_calls: [toolCall('harness_list_dir', {}, 'dsh-list')] };
    }
    if (step === 1) {
      step += 1;
      return { content: '', tool_calls: [toolCall('harness_read', { file_path: 'dsh-note.txt' }, 'dsh-read')] };
    }
    const results = lastToolResults(request);
    assert.match(results.at(-1).data.value.lines[0].text, /dsh-native-ok/);
    return textReply('DSH verified dsh-note.txt');
  });

  const result = await f.executor.execute({
    id: 'ext_owner_dsh_1',
    botId: 'worker',
    origin: { channel: 'cli' },
    messages: [{ role: 'user', text: 'Inspect via DSH' }],
    ownerWorkspace: { cwd: f.cwd, accessMode: 'read-only', harnessInvoke }
  });

  assert.equal(result.stop, 'done');
  assert.equal(result.toolCount, 2);
  assert.equal(result.text, 'DSH verified dsh-note.txt');
});

test('CLI origin ownerResearch executes owner_knowledge_search/read and owner_web_read while blocking loopback URLs', async t => {
  const f = await withExecutorFixture(t, { harness: 'legacy' });
  const pageId = '11111111-2222-4333-8444-555555555555';
  const invoke = createOwnerResearchDependency({
    knowledge: async ({ query, id }) => {
      if (query) return { pages: [{ id: pageId, title: 'Architecture Note', snippet: 'Owner tools spec' }] };
      if (id === pageId) return { page: { id: pageId, title: 'Architecture Note', content: 'Full page content' } };
      return null;
    },
    fetchImpl: async url => {
      if (url === 'https://docs.example.org/redirect') {
        return {
          status: 302,
          headers: new Map([['location', 'https://docs.example.org/final']]),
          body: { cancel: async () => {} }
        };
      }
      if (url === 'https://docs.example.org/final') {
        return {
          status: 200,
          headers: new Map([['content-type', 'text/html; charset=utf-8']]),
          text: async () => '<html><head><title>Public Docs</title><style>body{}</style></head><body><script>evil()</script><h1>Hello</h1><p>World &amp; Docs</p></body></html>'
        };
      }
      throw new Error('Unexpected fetch URL: ' + url);
    }
  });

  const phases = [];
  let step = 0;
  f.setRespond(request => {
    const names = request.tools.map(item => item.function.name);
    assert.deepEqual(names.sort(), ['owner_knowledge_read', 'owner_knowledge_search', 'owner_web_read']);
    if (step === 0) {
      step += 1;
      return { content: '', tool_calls: [toolCall('owner_knowledge_search', { query: 'Architecture' }, 'ks')] };
    }
    if (step === 1) {
      step += 1;
      const results = lastToolResults(request);
      assert.equal(results.at(-1).data.pages[0].id, pageId);
      return { content: '', tool_calls: [toolCall('owner_knowledge_read', { id: pageId }, 'kr')] };
    }
    if (step === 2) {
      step += 1;
      const results = lastToolResults(request);
      assert.equal(results.at(-1).data.page.content, 'Full page content');
      return { content: '', tool_calls: [toolCall('owner_web_read', { url: 'http://127.0.0.1:8080/secret' }, 'wr-bad')] };
    }
    if (step === 3) {
      step += 1;
      const results = lastToolResults(request);
      assert.equal(results.at(-1).ok, false);
      return { content: '', tool_calls: [toolCall('owner_web_read', { url: 'https://docs.example.org/redirect' }, 'wr-ok')] };
    }
    const results = lastToolResults(request);
    assert.equal(results.at(-1).ok, true);
    assert.equal(results.at(-1).data.url, 'https://docs.example.org/final');
    assert.equal(results.at(-1).data.title, 'Public Docs');
    assert.match(results.at(-1).data.content, /Hello\s+World & Docs/);
    assert.equal(results.at(-1).data.content.includes('evil()'), false);
    return textReply('Research completed.');
  });

  const result = await f.executor.execute({
    id: 'ext_owner_research_1',
    botId: 'worker',
    origin: { channel: 'cli' },
    messages: [{ role: 'user', text: 'Look up architecture docs' }],
    ownerResearch: { allowWebRead: true, allowKnowledge: true, invoke },
    onProgress: event => {
      if (event?.phase) phases.push(event.phase);
    }
  });

  assert.equal(result.stop, 'done');
  assert.equal(result.toolCount, 4);
  assert.ok(phases.includes('researching'));
});

test('non-cli origin completely ignores ownerWorkspace and ownerResearch', async t => {
  const f = await withExecutorFixture(t, { harness: 'legacy' });
  let harnessCalled = 0;
  let researchCalled = 0;
  f.setRespond(request => {
    assert.deepEqual(request.tools, []);
    return textReply('Text only response');
  });

  const hubResult = await f.executor.execute({
    id: 'ext_non_cli_hub',
    botId: 'worker',
    origin: { channel: 'hub', userId: 'u1', conversationId: 'c1' },
    messages: [{ role: 'user', text: 'Try tools' }],
    ownerWorkspace: {
      cwd: f.cwd,
      accessMode: 'workspace-write',
      harnessInvoke: () => { harnessCalled += 1; throw new Error('must not run'); }
    },
    ownerResearch: {
      allowWebRead: true,
      allowKnowledge: true,
      invoke: () => { researchCalled += 1; throw new Error('must not run'); }
    }
  });

  const noOriginResult = await f.executor.execute({
    id: 'ext_non_cli_none',
    botId: 'worker',
    messages: [{ role: 'user', text: 'Try tools without origin' }],
    ownerWorkspace: {
      cwd: f.cwd,
      accessMode: 'read-only',
      harnessInvoke: () => { harnessCalled += 1; throw new Error('must not run'); }
    }
  });

  assert.equal(hubResult.toolCount, 0);
  assert.equal(noOriginResult.toolCount, 0);
  assert.equal(harnessCalled, 0);
  assert.equal(researchCalled, 0);
});

test('owner_web_read validates redirects, 24000-char cap, and summarizeCall Chinese labels', async () => {
  const invoke = createOwnerResearchDependency({
    fetchImpl: async url => {
      if (url === 'https://docs.example.org/to-local') {
        return {
          status: 302,
          headers: new Map([['location', 'http://127.0.0.1/admin']]),
          body: { cancel: async () => {} }
        };
      }
      if (url === 'https://docs.example.org/long') {
        return {
          status: 200,
          headers: new Map([['content-type', 'text/plain']]),
          text: async () => 'a'.repeat(30000)
        };
      }
      throw new Error('Unexpected fetch');
    }
  });

  await assert.rejects(invoke('owner_web_read', { url: 'https://docs.example.org/to-local' }), { code: 'OWNER_RESEARCH_INVALID_ARGS' });
  const longRes = await invoke('owner_web_read', { url: 'https://docs.example.org/long' });
  assert.equal(longRes.content.length, 24000);
  assert.equal(longRes.truncated, true);

  assert.match(summarizeCall('harness_list_dir', { dir_path: 'src' }), /列出工作目录/);
  assert.match(summarizeCall('harness_search', { query: 'foo' }), /搜索工作区代码/);
  assert.match(summarizeCall('owner_web_read', { url: 'https://docs.example.org' }), /读取公开网页/);
  assert.match(summarizeCall('owner_knowledge_search', { query: 'bar' }), /检索共享知识库/);
  assert.match(summarizeCall('owner_knowledge_read', { id: '11111111-2222-4333-8444-555555555555' }), /读取共享知识库页面/);
});
