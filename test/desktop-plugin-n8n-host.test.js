'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createN8nWorkflowsHost } = require('../src/desktop-plugin-generic-host');
const { ChatGPTPlanStore } = require('../src/chatgpt-plan-store');

const gui = { guard() {} };
const key = 'fixture-n8n-api-key';
const safeStorage = {
  isEncryptionAvailable() { return true; },
  encryptString(value) { return Buffer.from(value.split('').reverse().join('')); },
  decryptString(value) { return value.toString().split('').reverse().join(''); },
};

test('the bundled reflection example creates one runnable draft only on a local instance', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'openbot-n8n-starter-'));
  const created = [];
  const requestKeys = [];
  let deleted = false;
  const host = createN8nWorkflowsHost({
    directory, safeStorage,
    fetchImpl: async (url, options) => {
      const address = new URL(url);
      if (options.method === 'POST') {
        assert.equal(address.hostname, '127.0.0.1');
        const body = JSON.parse(options.body);
        requestKeys.push(options.headers['Idempotency-Key']);
        created.push({ id: 'starter-' + (created.length + 1), active: false, ...body });
        return Response.json(created.at(-1));
      }
      if (address.pathname.endsWith('/starter-1')) {
        return deleted ? new Response(null, { status: 404 }) : Response.json(created[0]);
      }
      return Response.json({ data: [] });
    },
  });
  t.after(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  });
  const connect = async (label, url) => (await host.action({
    action: 'connect', input: { label, url, apiKey: key },
  }, gui)).instance;
  const local = await connect('Local', 'http://127.0.0.1:5678');
  const remote = await connect('Cloud', 'https://n8n.example.com');
  const starter = instanceId => ({ action: 'create-draft', input: { kind: 'starter', instanceId } });
  await assert.rejects(host.action(starter(remote.id), gui), /本机 n8n/);
  assert.equal(created.length, 0);
  const { draft } = await host.action(starter(local.id), gui);
  assert.equal(draft.active, false);
  assert.equal(draft.url, 'http://127.0.0.1:5678/workflow/starter-1');
  assert.equal((await host.action(starter(local.id), gui)).draft.id, draft.id);
  assert.equal(created.length, 1);
  assert.ok(created[0].nodes.some(n => n.type === 'n8n-nodes-base.manualTrigger'));
  assert.ok(created[0].nodes.every(n => !n.disabled && !n.credentials));
  created[0].active = true;
  assert.equal((await host.action(starter(local.id), gui)).draft.active, true);
  assert.equal(created.length, 1);
  deleted = true;
  const replacement = (await host.action(starter(local.id), gui)).draft;
  assert.equal(replacement.id, 'starter-2');
  assert.equal(replacement.active, false);
  assert.equal(new Set(requestKeys).size, 2);
});

test('starter receipts reject mismatched IDs and preserve attempt identity across rejected and interrupted replacements', async t => {
  // Observe the receipt protocol independently of file locking and keychain I/O.
  let state;
  t.mock.method(ChatGPTPlanStore.prototype, 'open', async () => {});
  t.mock.method(ChatGPTPlanStore.prototype, 'read', () => structuredClone(state));
  t.mock.method(ChatGPTPlanStore.prototype, 'write', value => { state = structuredClone(value); });
  let lookup = 200;
  let workflow;
  const keys = [];
  const lookups = [];
  const options = {
    directory: path.resolve('in-memory-n8n'), safeStorage,
    async fetchImpl(url, request) {
      const { pathname } = new URL(url);
      if (request.method === 'POST') {
        keys.push(request.headers['Idempotency-Key']);
        if (keys.length === 2) return new Response(null, { status: 403 });
        workflow = { ...JSON.parse(request.body), id: 'draft-' + keys.length, active: false };
        if (keys.length === 3) throw new Error('Lost acknowledgement');
        return Response.json(workflow);
      }
      if (pathname.endsWith('/workflows')) return Response.json({ data: workflow ? [workflow] : [] });
      lookups.push(pathname);
      if (lookup === 'wrong') return Response.json({ ...workflow, id: 'other' });
      return lookup === 200 ? Response.json(workflow) : new Response(null, { status: lookup });
    },
  };
  let host = createN8nWorkflowsHost(options);
  t.after(() => host.close());
  const { instance } = await host.action({
    action: 'connect', input: { label: 'Local', url: 'http://[::1]:5678', apiKey: key },
  }, gui);
  const save = () => host.action({ action: 'create-draft', input: { kind: 'starter', instanceId: instance.id } }, gui);
  assert.equal((await save()).draft.id, 'draft-1');
  lookup = 'wrong';
  await assert.rejects(save(), { code: 'N8N_RESPONSE' });
  lookup = 503;
  await assert.rejects(save(), { code: 'N8N_HTTP', status: 503 });
  assert.equal(keys.length, 1);
  lookup = 404;
  await assert.rejects(save(), { code: 'N8N_AUTH' });
  await assert.rejects(save(), { code: 'N8N_NETWORK' });
  assert.deepEqual(lookups, Array(4).fill('/api/v1/workflows/draft-1'));
  assert.equal(new Set(keys).size, 3);
  assert.ok(keys.every(Boolean));
  await host.close();
  host = createN8nWorkflowsHost(options);
  lookup = 'wrong';
  await assert.rejects(save(), { code: 'N8N_RESPONSE' });
  lookup = 200;
  workflow.active = true;
  const { draft } = await save();
  assert.equal(draft.id, 'draft-3');
  assert.equal(draft.active, true);
  assert.equal((await save()).draft.id, draft.id);
  assert.equal(keys.length, 3);
});

test('n8n workbench reads workflows and reconciles a draft after an interrupted response', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'openbot-n8n-host-'));
  const source = {
    id: 'original-one', name: 'Current workflow', active: false,
    nodes: [{ id: 'trigger', name: 'Manual Trigger', type: 'n8n-nodes-base.manualTrigger',
      typeVersion: 1, position: [0, 0], parameters: {} }],
    connections: {}, settings: {},
  };
  const workflows = [source];
  let posts = 0;
  const opened = [];
  async function fetchImpl(url, options) {
    const address = new URL(url);
    assert.equal(address.origin, 'http://localhost:5678');
    assert.equal(options.headers['X-N8N-API-KEY'], key);
    assert.equal(options.redirect, 'error');
    if (address.pathname.endsWith('/executions')) {
      return Response.json({ data: [{ id: '4', workflowId: source.id, status: 'success' }] });
    }
    if (options.method === 'POST') {
      posts++;
      const body = JSON.parse(options.body);
      assert.ok(options.headers['Idempotency-Key']);
      assert.equal(Object.hasOwn(body, 'active'), false);
      assert.equal(body.nodes[0].disabled, true);
      workflows.push({ id: 'preserved-draft', active: false, ...body });
      throw new Error('Response interrupted after commit');
    }
    if (address.pathname.endsWith('/workflows')) return Response.json({ data: workflows });
    const hit = workflows.find(row => address.pathname.endsWith('/' + row.id));
    return hit ? Response.json(hit) : new Response(null, { status: 404 });
  }

  const options = {
    directory, safeStorage, pickReport: async () => null, openExternal: async url => { opened.push(url); },
    fetchImpl,
  };
  let host = createN8nWorkflowsHost(options);
  try {
    assert.deepEqual(await host.action({ action: 'status' }, gui), { instances: [] });
    await assert.rejects(host.action({ action: 'connect', input: { label: 'Bad', url: 'http://example.com', apiKey: key } }, gui), /HTTPS/);
    const { instance } = await host.action({ action: 'connect', input: { label: 'Local', url: 'http://localhost:5678', apiKey: key } }, gui);
    assert.deepEqual(Object.keys(instance), ['id', 'label', 'url']);
    const saved = await readFile(path.join(directory, 'n8n-workflows', 'accounts.enc'), 'utf8');
    assert.ok(!saved.includes(key));
    const listed = await host.action({ action: 'list', input: { instanceId: instance.id } }, gui);
    assert.equal(listed.workflows[0].lastExecution.status, 'success');
    await host.action({ action: 'open-workflow', input: { instanceId: instance.id, workflowId: source.id } }, gui);
    assert.deepEqual(opened, ['http://localhost:5678/workflow/original-one']);
    const create = { action: 'create-draft', input: {
      instanceId: instance.id, name: 'Draft', kind: 'workflow', workflowId: source.id,
    } };
    await assert.rejects(host.action(create, gui), /草案请求中断/);
    await host.close();
    host = createN8nWorkflowsHost(options);
    const { draft } = await host.action(create, gui);
    assert.equal(draft.id, 'preserved-draft');
    assert.equal(draft.active, false);
    assert.equal(posts, 1);
    assert.equal((await host.action(create, gui)).draft.id, draft.id);
    assert.equal(posts, 1);
  } finally {
    await host.close();
  }
});

test('official templates fork offline from n8n and committed Git versions become distinct inactive drafts', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'openbot-n8n-fork-'));
  const source = {
    name: 'Sample workflow', nodes: [{ id: 'manual', name: 'Manual Trigger',
      type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0],
      parameters: {}, credentials: { sample: { id: 'remote-id' } } }], connections: {}, settings: {},
  };
  const created = [];
  const revealed = [];
  async function fetchImpl(url, options) {
    if (url === 'https://api.n8n.io/api/templates/workflows/5032') {
      assert.equal(options.headers['X-N8N-API-KEY'], undefined);
      return Response.json({ workflow: { workflow: source } });
    }
    if (options.method !== 'POST') return Response.json({ data: [] });
    const body = JSON.parse(options.body);
    assert.equal(body.nodes[0].disabled, true);
    assert.equal(Object.hasOwn(body.nodes[0], 'credentials'), false);
    const draft = { ...body, id: 'draft-' + created.length, active: false };
    created.push(draft);
    return Response.json(draft);
  }
  const host = createN8nWorkflowsHost({ directory, safeStorage, fetchImpl,
    openFolder: async folder => { revealed.push(folder); return ''; } });
  t.after(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  });
  const call = (action, input) => host.action({ action, input }, gui);
  const fork = { kind: 'template', template: '5032', name: 'My Sample' };
  const { repository } = await call('fork-repository', fork);
  const repositoryId = repository.id;
  assert.deepEqual((await call('list-repositories', {})).repositories, [repository]);
  const initial = await call('repository-details', { repositoryId });
  assert.equal(initial.dirty, false);
  assert.equal(initial.versions.length, 1);
  await call('open-repository', { repositoryId });
  const folder = path.join(directory, 'n8n-workflows', 'repositories', repositoryId);
  assert.deepEqual(revealed, [folder]);
  const file = path.join(folder, 'workflow.json');
  const working = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(Object.hasOwn(working.nodes[0], 'credentials'), false);
  working.nodes[0].notes = 'Tune this workflow';
  await writeFile(file, JSON.stringify(working, null, 2) + '\n');
  assert.equal((await call('fork-repository', fork)).repository.id, repositoryId);
  const before = await call('repository-details', { repositoryId });
  assert.equal(before.dirty, true);
  assert.match(before.diff, /Tune this workflow/);
  const after = await call('commit-repository', { repositoryId, message: 'Tune this workflow' });
  assert.equal(after.dirty, false);
  assert.equal(after.versions.length, 2);
  assert.equal(after.versions[0].subject, 'Tune this workflow');

  const { instance } = await call('connect', { label: 'Local', url: 'http://localhost:5678', apiKey: key });
  const upload = { kind: 'repository', instanceId: instance.id, name: 'My Sample Draft', repositoryId };
  for (const revision of after.versions) await call('create-draft', { ...upload, versionId: revision.id });
  assert.equal(created.length, 2);
  assert.equal(created[0].nodes[0].notes, 'Tune this workflow');
  assert.equal(created[1].nodes[0].notes, undefined);
  assert.equal(source.nodes[0].notes, undefined);
});

test('workflow health reads saved executions and reports connection, permission and coverage separately', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'openbot-n8n-health-'));
  const requests = [];
  const workflows = [
    { id: 'watch', name: 'WatchPaw check', activeVersionId: 'published' },
    { id: 'monitor', name: 'Monitor mail', active: true },
    { id: 'draft', name: 'New draft', active: false },
    { id: 'worker', name: 'Current job', active: true },
  ];
  async function fetchImpl(url, options) {
    const address = new URL(url);
    assert.equal(options.method, 'GET');
    assert.equal(options.headers['X-N8N-API-KEY'], key);
    const { port, pathname, searchParams } = address;
    if (pathname.endsWith('/workflows')) {
      if (searchParams.get('limit') === '1') return Response.json({ data: [] });
      if (port === '5681') return new Response('private upstream error', { status: 401 });
      if (port === '5682') throw new Error('private upstream error');
      return Response.json({ data: workflows });
    }
    assert.equal(pathname, '/api/v1/executions');
    assert.equal(searchParams.get('includeData'), 'false');
    const cursor = searchParams.get('cursor');
    const status = searchParams.get('status');
    requests.push({ port, cursor, status });
    if (port === '5679') return new Response('private execution data', { status: 403 });
    if (status === 'running') return Response.json({ data: port === '5678' ? [
      { id:'10', workflowId:'worker', status:'running', startedAt:'2026-12-06T01:00:06Z' },
      { id:'6', workflowId:'watch', status:'running', startedAt:'2026-12-06T00:58:06Z' },
    ] : [], nextCursor:null });
    if (port === '5680') {
      const page = Number(cursor || 0);
      return Response.json({ data: [{ id: 11 - page, workflowId: 'watch', status: 'success' }], nextCursor: String(page + 1) });
    }
    if (!cursor) return Response.json({ data: [{ id: '9', workflowId: 'watch', status: 'error', mode: 'manual',
      startedAt: '2026-12-06T01:00:00Z', stoppedAt: '2026-12-06T01:00:05Z', data: { raw: 'private execution data' } }], nextCursor: 'second' });
    assert.equal(cursor, 'second');
    return Response.json({ data: [{ id: '8', workflowId: 'watch', status: 'success' },
      { id: '7', workflowId: 'monitor', status: 'waiting', startedAt: '2026-12-06T01:00:00Z' }], nextCursor: null });
  }
  const host = createN8nWorkflowsHost({ directory, safeStorage, fetchImpl });
  t.after(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  });
  const call = (action, input) => host.action({ action, input }, gui);
  for (const [index, label] of ['Local', 'No execution scope', 'Long history', 'Bad key', 'Offline'].entries()) {
    await call('connect', { label, url: 'http://localhost:' + (5678 + index), apiKey: key });
  }

  const health = await call('health', {});
  assert.equal(health.availability, 'ready');
  assert.ok(Number.isFinite(health.checkedAt));
  const [local, denied, partial, unauthorized, unreachable] = health.instances;
  assert.equal(local.connection, 'online');
  assert.equal(local.historyState, 'complete');
  assert.equal(local.workflows[0].active, true);
  assert.deepEqual(local.workflows[0].lastExecution, { id: '9', status: 'error', mode: 'manual',
    startedAt: '2026-12-06T01:00:00Z', stoppedAt: '2026-12-06T01:00:05Z' });
  assert.equal(local.workflows[1].lastExecution.status, 'waiting');
  assert.equal(local.workflows[2].lastExecution, null);
  assert.equal(local.workflows[0].running, true);
  assert.equal(local.workflows[3].lastExecution.status, 'running');
  assert.equal(local.workflows[3].running, true);
  assert.deepEqual([denied.connection, denied.historyState], ['online', 'denied']);
  assert.deepEqual([partial.connection, partial.historyState], ['online', 'partial']);
  assert.equal(partial.workflows[1].lastExecution, null);
  assert.equal(requests.filter(request => request.port === '5680' && !request.status).length, 4);
  assert.deepEqual([unauthorized.connection, unreachable.connection], ['auth', 'unreachable']);
  assert.ok(!JSON.stringify(health).includes('private'));
  assert.ok(!JSON.stringify(health).includes(key));
});

test('skill references expose only explicit declarations and static IDs from the saved workflow graph', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'openbot-n8n-skills-'));
  const requests = [];
  const longestSlug = 'x'.repeat(96);
  const workflow = {
    id: 'parent', name: 'Parent\u202e', activeVersionId: 'published',
    nodes: [
      { name: 'Manual\u0000 Trigger', type: 'n8n-nodes-base.manualTrigger', notes: [
        'A private note paragraph',
        '  openbot-skill: watch-paw\t',
        'openbot-skill: watch-paw',
        'openbot-skill: ' + longestSlug,
        'OpenBot-skill: wrong-case',
        'openbot-skill: BAD',
        'openbot-skill: ' + longestSlug + 'x',
        'openbot-skill: 宠物监控..v2',
        'openbot-skill: pet－watch',
        'openbot-skill: https://example.invalid/skill',
        'openbot-skill: ../skill',
        'openbot-skill: ={{$json.skill}}',
        'Use openbot-skill: inline',
        'openbot-skill: suffix and more',
        '`openbot-skill: code-sample`',
      ].join('\r\n') },
      { name: 'Note', type: 'n8n-nodes-base.stickyNote', notes: 'openbot-skill: notify_v2',
        parameters: { content: 'openbot-skill: notify_v2\nopenbot-skill: watch-paw\nopenbot-skill: 宠物监控.v2' } },
      { name: 'openbot-skill: from-name', type: 'n8n-nodes-base.code',
        parameters: { content: 'openbot-skill: from-content', jsCode: 'openbot-skill: from-code',
          prompt: 'openbot-skill: from-prompt', workflowId: 'fake-target' },
        credentials: { notes: 'openbot-skill: from-credentials', key: 'private credential' } },
      { name: 'Call subworkflow', type: 'n8n-nodes-base.executeWorkflow',
        parameters: { workflowId: { __rl: true, mode: 'list', value: 'child-A_1', cachedResultName: 'private cached name' } } },
      { name: 'Workflow tool', type: '@n8n/n8n-nodes-langchain.toolWorkflow',
        parameters: { source: 'database', workflowId: 'child-B' } },
      { name: 'Disabled', disabled: true, type: 'n8n-nodes-base.executeWorkflow', notes: 'openbot-skill: disabled',
        parameters: { workflowId: 'disabled-target' } },
      { name: 'Dynamic', type: 'n8n-nodes-base.executeWorkflow',
        parameters: { workflowId: { __rl: true, mode: 'id', value: '={{ $json.workflowId }}' } } },
      { name: 'URL', type: 'n8n-nodes-base.executeWorkflow',
        parameters: { workflowId: { __rl: true, mode: 'url', value: 'url-mode-target' } } },
      { name: 'JSON', type: '@n8n/n8n-nodes-langchain.toolWorkflow',
        parameters: { source: 'parameter', workflowId: 'stale-id', workflowJson: 'openbot-skill: from-json' } },
    ],
    activeVersion: { nodes: [{ name: 'Published', notes: 'openbot-skill: published-only' }] },
    pinData: { private: 'openbot-skill: from-pin' },
    staticData: { private: 'openbot-skill: from-static' },
  };
  const fetchImpl = async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(pathname, '/api/v1/workflows');
    assert.equal(options.method, 'GET');
    assert.equal(options.body, undefined);
    assert.equal(options.headers['X-N8N-API-KEY'], key);
    if (searchParams.get('limit') === '1') return Response.json({ data: [] });
    assert.equal(searchParams.get('excludePinnedData'), 'true');
    const cursor = searchParams.get('cursor');
    requests.push(cursor);
    if (!cursor) return Response.json({ data: [workflow], nextCursor: 'second' });
    assert.equal(cursor, 'second');
    return Response.json({ data: [
      { id: 'empty', name: 'Empty graph', active: false, nodes: [] },
      { id: 'missing', name: 'Missing graph', active: true },
    ] });
  };
  const host = createN8nWorkflowsHost({ directory, safeStorage, fetchImpl });
  t.after(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { instance } = await host.action({ action: 'connect',
    input: { label: 'Local', url: 'http://localhost:5678', apiKey: key } }, gui);
  const result = await host.action({ action: 'skill-references' }, gui);
  assert.equal(result.availability, 'ready');
  assert.ok(Number.isFinite(result.checkedAt));
  assert.deepEqual(result.instances, [{ id: instance.id, label: 'Local', connection: 'online', truncated: false, workflows: [
    { id: 'parent', name: 'Parent', active: true, scan: 'complete', references: [
      { slug: 'watch-paw', nodeName: 'Manual  Trigger', kind: 'declared' },
      { slug: longestSlug, nodeName: 'Manual  Trigger', kind: 'declared' },
      { slug: 'notify_v2', nodeName: 'Note', kind: 'declared' },
      { slug: 'watch-paw', nodeName: 'Note', kind: 'declared' },
      { slug: '宠物监控.v2', nodeName: 'Note', kind: 'declared' },
    ], subworkflows: [
      { id: 'child-A_1', nodeName: 'Call subworkflow' },
      { id: 'child-B', nodeName: 'Workflow tool' },
    ] },
    { id: 'empty', name: 'Empty graph', active: false, scan: 'complete', references: [], subworkflows: [] },
    { id: 'missing', name: 'Missing graph', active: true, scan: 'unavailable', references: [], subworkflows: [] },
  ] }]);
  assert.deepEqual(requests, [null, 'second']);
  await assert.rejects(host.action({ action: 'skill-references', input: { instanceId: instance.id } }, gui), /Unexpected/);
});

test('skill references report denied, unavailable and truncated instances separately', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'openbot-n8n-skills-status-'));
  const pages = [];
  const fetchImpl = async (url, options) => {
    const { pathname, port, searchParams } = new URL(url);
    assert.equal(pathname, '/api/v1/workflows');
    assert.equal(options.method, 'GET');
    if (searchParams.get('limit') === '1') return Response.json({ data: [] });
    if (port === '5678') return new Response('private authorization error', { status: 403 });
    if (port === '5679') throw new Error('private network error');
    if (port === '5680') return Response.json({ data: 'private malformed response' });
    const page = Number(searchParams.get('cursor') || 0);
    pages.push(page);
    return Response.json({ data: [{ id: 'workflow-' + page, name: 'Same label', active: true, nodes: [] }],
      nextCursor: String(page + 1) });
  };
  const host = createN8nWorkflowsHost({ directory, safeStorage, fetchImpl });
  t.after(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  });
  assert.deepEqual((await host.action({ action: 'skill-references' }, gui)).instances, []);
  for (const [index, label] of ['Denied', 'Offline', 'Malformed', 'Paged'].entries()) {
    await host.action({ action: 'connect',
      input: { label, url: 'http://localhost:' + (5678 + index), apiKey: key } }, gui);
  }
  const { instances } = await host.action({ action: 'skill-references' }, gui);
  assert.deepEqual(instances.map(({ connection, truncated, workflows }) => [connection, truncated, workflows.length]), [
    ['auth', false, 0], ['unreachable', false, 0], ['error', false, 0], ['online', true, 10],
  ]);
  assert.deepEqual(pages, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(instances[3].workflows.map(row => row.id), pages.map(page => 'workflow-' + page));
  assert.ok(!JSON.stringify(instances).includes('private'));
});
