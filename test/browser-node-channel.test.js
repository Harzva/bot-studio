'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');

async function boot() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-channel-'));
  const runtime = new NodeRuntime({ home, startChannels: false });
  runtime.replaceState({ primaryBotId: 'alpha', bots: ['alpha', 'beta'].map(id => ({ id, name: id, model: 'owned', toolsEnabled: true,
    messages: [], files: [], skills: [], channels: {}, memory: { journal: [] } })), shared: { files: [], skills: [] } });
  const windows = new Map(), inputs = [], uploads = [], downloads = new Map();
  const manager = new ScreenManager({ dir: home, createWindow(id) {
    let url = '';
    const wc = new EventEmitter(), win = new EventEmitter();
    Object.assign(wc, { getURL: () => url, getTitle: () => 'owned fixture', stop() {}, setWindowOpenHandler() {}, session: new EventEmitter(),
      browserTabs: async () => ({ tabs: [{ pageId: 'page_' + id, url }], activeTabId: 'page_' + id }),
      browserFiles: async () => ({ files: uploads.filter(item => item.botId === id).map(({ botId, source, data, ...value }) => value) }),
      browserAction: async (action, options) => { options.assertActive(); options.beforeDispatch(action); inputs.push({ id, action }); return { ok: true, actionApplied: true }; },
      registerBrowserUpload: async (source, metadata) => {
        const data = fs.readFileSync(source), artifactId = 'artifact_' + id + '_' + uploads.length;
        const value = { botId: id, source, data, artifactId, name: metadata.name, bytes: data.length, status: 'ready', direction: 'upload' };
        uploads.push(value); const { botId, source: unused, data: bytes, ...out } = value; return out;
      }, browserBackend: { readDownload: async fileId => {
        const found = downloads.get(id + ':' + fileId);
        if (!found) throw Object.assign(new Error('not this browser'), { code: 'BROWSER_ARTIFACT_DENIED' });
        return found;
      } } });
    Object.assign(win, { webContents: wc, loadURL: async next => { url = next; },
      isDestroyed: () => !!win.closed, destroy() { win.closed = true; win.emit('closed'); }, hide() {}, show() {} });
    windows.set(id, win); return win;
  } });
  const screens = new BrowserScreenDriver({ manager });
  const server = createNodeServer({ runtime, rateLimit: 0, execution: { screens } });
  const { port } = await server.listen(0, '127.0.0.1');
  const call = async (route, body, token = runtime.token) => {
    const reply = await fetch('http://127.0.0.1:' + port + '/api/v1/execution/' + route, { method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: reply.status, body: await reply.json() };
  };
  const sessionId = (await call('session/open', { clientId: 'owned-browser-client' })).body.sessionId;
  const target = id => ({ sessionId, ...Object.fromEntries(['hostId', 'screenDriverId', 'screenId', 'generation', 'inputRevision'].map(key => [key, screens.status(id)[key]])) });
  for (const id of ['alpha', 'beta']) {
    await screens.navigate(id, 'http://owned.test/' + id);
    screens.control(id, 'takeover');
  }
  return { home, runtime, manager, screens, server, windows, inputs, uploads, downloads, call, sessionId, target,
    close: async () => { await server.close(); fs.rmSync(home, { recursive: true, force: true }); } };
}

test('browser channel requires master auth, live lease, exact target and human ownership', async () => {
  const n = await boot();
  try {
    assert.equal((await n.call('screens/alpha/browser-state', n.target('alpha'), 'wrong')).status, 401);
    assert.equal((await n.call('screens/alpha/browser-state', { ...n.target('alpha'), sessionId: 'old' })).status, 409);
    assert.equal((await n.call('screens/alpha/browser-state', { ...n.target('alpha'), screenId: 'screen_beta' })).status, 409);
    const state = await n.call('screens/alpha/browser-state', n.target('alpha'));
    assert.equal(state.body.tabs[0].pageId, 'page_alpha');
    assert.equal(state.body.owner, 'human');
    n.screens.control('alpha', 'release');
    const denied = await n.call('screens/alpha/browser-command', { ...n.target('alpha'), command: { type: 'reload' } });
    assert.equal(denied.status, 409);
    assert.equal(denied.body.code, 'SCREEN_NOT_TAKEN_OVER');
    assert.equal(n.inputs.length, 0);
  } finally { await n.close(); }
});

test('browser command advances the same input revision and refuses stale replay', async () => {
  const n = await boot();
  try {
    const frame = n.target('alpha');
    const request = { ...frame, command: { type: 'new-tab', url: 'https://owned.test/new' } };
    const first = await n.call('screens/alpha/browser-command', request);
    assert.equal(first.body.ok, true);
    assert.equal(first.body.actionApplied, true);
    assert.equal(first.body.inputRevision, frame.inputRevision + 1);
    assert.equal((await n.call('screens/alpha/browser-command', request)).status, 409);
    assert.equal(n.inputs.length, 1);
    const denied = await n.call('screens/alpha/browser-command', { ...n.target('alpha'), command: { type: 'new-tab', url: 'https://name:secret@owned.test/' } });
    assert.equal(denied.status, 400);
    assert.equal(n.inputs.length, 1);
    const history = fs.readFileSync(path.join(n.home, 'tool-history.json'), 'utf8');
    assert.ok(!history.includes('https://owned.test/new'));
    assert.ok(!history.includes('secret'));
  } finally { await n.close(); }
});

test('browser upload copies authorised bytes, removes temporary source and rejects paths or oversized content', async () => {
  const n = await boot();
  try {
    const request = { ...n.target('alpha'), name: 'owned-report.txt', data: Buffer.from('owned upload payload').toString('base64') };
    const result = await n.call('screens/alpha/browser-upload', request);
    assert.equal(result.body.ok, true);
    assert.equal(result.body.artifactId, 'artifact_alpha_0');
    assert.equal(n.uploads[0].data.toString(), 'owned upload payload');
    assert.equal(fs.existsSync(n.uploads[0].source), false);
    assert.deepEqual(fs.readdirSync(path.join(n.home, 'browser-transfer')), []);
    assert.ok(!JSON.stringify(result.body).includes(n.home));
    assert.equal((await n.call('screens/alpha/browser-upload', { ...request, name: '../report.txt' })).body.code, 'BAD_BROWSER_FILE');
    assert.equal((await n.call('screens/alpha/browser-upload', { ...request, path: '/private/forbidden' })).status, 400);
    const tooLarge = await n.call('screens/alpha/browser-upload', { ...request, data: Buffer.alloc(1024 * 1024 + 1).toString('base64') });
    assert.equal(tooLarge.status, 413);
    assert.equal(n.uploads.length, 1);
    const max = await n.call('screens/alpha/browser-upload', { ...request, data: Buffer.alloc(1024 * 1024).toString('base64') });
    assert.equal(max.body.ok, true);
    assert.equal(max.body.bytes, 1024 * 1024);
    const history = fs.readFileSync(path.join(n.home, 'tool-history.json'), 'utf8');
    assert.ok(!history.includes('owned upload payload'));
    assert.ok(!history.includes(request.data));
  } finally { await n.close(); }
});

test('picker run binding never grants an upload to a replacement task', async () => {
  const n = await boot();
  try {
    const execution = n.runtime.execution, grants = [];
    execution.claims.set('alpha', 'run_original');
    execution.browserFileRuns.set('run_original', { grant: value => grants.push(['original', value.artifactId]) });
    execution.browserFileRuns.set('run_replacement', { grant: value => grants.push(['replacement', value.artifactId]) });
    const wc = n.windows.get('alpha').webContents, register = wc.registerBrowserUpload;
    wc.registerBrowserUpload = async (...args) => {
      const result = await register(...args);
      execution.claims.set('alpha', 'run_replacement'); return result;
    };
    const result = await n.call('screens/alpha/browser-upload', { ...n.target('alpha'),
      expectedRunId: 'run_original', name: 'owned.txt', data: Buffer.from('owned').toString('base64') });
    assert.equal(result.status, 409); assert.equal(result.body.code, 'BROWSER_ATTACHMENT_RUN_CHANGED');
    assert.equal(grants.length, 0);
    const current = await n.call('screens/alpha/status', { sessionId: n.sessionId });
    assert.equal(current.body.runId, 'run_replacement');
  } finally { await n.close(); }
});

test('task artifact endpoint is authenticated, task-scoped and independent of the live browser', async () => {
  const n = await boot();
  try {
    const execution = n.runtime.execution, hostId = execution.host.describe().id;
    const bytes = Buffer.from([0, 255, 128, 1]);
    const task = { id: 'owned_task_file', botId: 'alpha', hostId, runId: 'owned_task_file', status: 'done' };
    const artifact = execution.taskFiles.importArtifact({ botId: 'alpha', artifactId: 'artifact_http_saved', hostId,
      taskId: task.id, runId: task.runId, name: 'binary.bin', bytes });
    task.browserArtifacts = [artifact]; execution.board.tasks.push(task); execution.board.save();
    await n.screens.closeAndWait('alpha');
    const route = 'tasks/' + task.id + '/artifacts/' + artifact.artifactId;
    assert.equal((await n.call(route, { sessionId: n.sessionId }, 'wrong')).status, 401);
    assert.equal((await n.call(route, { sessionId: 'expired' })).status, 409);
    const result = await n.call(route, { sessionId: n.sessionId });
    assert.equal(result.body.ok, true); assert.deepEqual(Buffer.from(result.body.data, 'base64'), bytes);
    assert.equal(result.body.originalName, 'binary.bin');
    assert(!JSON.stringify(result.body).includes(n.home));
    assert.equal((await n.call('tasks/' + task.id + '/artifacts/other', { sessionId: n.sessionId })).body.code, 'BROWSER_ARTIFACT_DENIED');
    execution.board.tasks.push({ ...task, id: 'other_task', browserArtifacts: [] });
    assert.equal((await n.call('tasks/other_task/artifacts/' + artifact.artifactId, { sessionId: n.sessionId })).body.code, 'BROWSER_ARTIFACT_DENIED');
    fs.unlinkSync(path.join(n.runtime.store.spaceDir('alpha'), artifact.name));
    const missing = await n.call(route, { sessionId: n.sessionId });
    assert.equal(missing.status, 409); assert.equal(missing.body.code, 'BROWSER_FILE_UNAVAILABLE');
    assert(!JSON.stringify(missing.body).includes(n.home));
  } finally { await n.close(); }
});

test('task attachment validation rejects altered bytes and aggregate overflow before any write', async () => {
  const n = await boot();
  try {
    const bytes = Buffer.from('owned'), base = { sessionId: n.sessionId, requestId: 'owned-attachments', botId: 'alpha',
      instruction: '输入最多1次；上传附件。', mode: 'browser' };
    const item = { name: 'owned.txt', data: bytes.toString('base64'), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    const invalid = await n.call('tasks', { ...base, attachments: [{ ...item, sha256: '0'.repeat(64) }] });
    assert.equal(invalid.body.code, 'BROWSER_FILE_CHANGED');
    assert.equal((await n.call('tasks', { ...base, attachments: [{ ...item, name: '../owned.txt' }] })).body.code, 'BAD_BROWSER_FILE');
    assert.equal((await n.call('tasks', { ...base, attachments: [item, item] })).body.code, 'BAD_BROWSER_FILE');
    const big = Buffer.alloc(700000), large = { data: big.toString('base64'), sha256: crypto.createHash('sha256').update(big).digest('hex') };
    assert.equal((await n.call('tasks', { ...base, attachments: [{ name: 'one.bin', ...large }, { name: 'two.bin', ...large }] })).status, 413);
    assert.equal(n.runtime.execution.board.tasks.length, 0);
    assert.equal(n.runtime.state.bots[0].files.length, 0);
  } finally { await n.close(); }
});

test('post-commit enqueue notification failure retains task request and immutable inputs', async () => {
  const n = await boot();
  const board = n.runtime.execution.board, notify = board.notify;
  try {
    const bot = n.runtime.state.bots[0]; bot.providerId = 'owned'; bot.harness = 'legacy';
    n.runtime.config.upsertProfile({ id: 'owned', name: 'Owned fixture', apiKey: 'owned-test-key', baseUrl: 'http://127.0.0.1:1/v1', model: 'owned' });
    board.notify = () => { throw Error('owned notification failure'); };
    const bytes = Buffer.from('durable task input'), request = { sessionId: n.sessionId, requestId: 'owned-commit-notify', botId: 'alpha',
      mode: 'browser', instruction: '输入最多1次；上传任务附件。',
      attachments: [{ name: 'input.txt', data: bytes.toString('base64'), sha256: crypto.createHash('sha256').update(bytes).digest('hex') }] };
    const first = await n.call('tasks', request);
    assert.equal(first.status, 503); assert.equal(first.body.code, 'TASK_SUBMISSION_UNKNOWN');
    assert.equal(board.tasks.length, 1); assert.equal(bot.files.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(n.runtime.store.spaceDir('alpha'), bot.files[0].name)), bytes);
    assert.equal(JSON.parse(fs.readFileSync(n.runtime.execution.file)).tasks[0].id, board.tasks[0].id);
    const retried = await n.call('tasks', request);
    assert.equal(retried.body.deduplicated, true); assert.equal(retried.body.task.id, board.tasks[0].id);
    assert.equal(board.live.size, 0); assert.equal(bot.files.length, 1);
  } finally { board.notify = notify; await n.close(); }
});

test('download returns bounded bytes with integrity and rejects a different browser artifact', async () => {
  const n = await boot();
  try {
    const bytes = Buffer.from('owned download');
    n.downloads.set('alpha:artifact_download', { bytes, name: 'report.txt', mime: 'text/plain', path: '/private/never-leaves' });
    const request = { ...n.target('alpha'), artifactId: 'artifact_download' };
    const result = await n.call('screens/alpha/browser-download', request);
    assert.equal(result.body.ok, true);
    assert.equal(Buffer.from(result.body.data, 'base64').toString(), bytes.toString());
    assert.equal(result.body.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.ok(!JSON.stringify(result.body).includes('/private'));
    const denied = await n.call('screens/beta/browser-download', { ...n.target('beta'), artifactId: 'artifact_download' });
    assert.equal(denied.body.ok, false);
    assert.equal(denied.body.code, 'BROWSER_ARTIFACT_DENIED');
    assert.equal((await n.call('screens/alpha/browser-download', { ...request, artifactId: '../report' })).status, 400);
    n.downloads.set('alpha:artifact_large', { bytes: Buffer.alloc(1024 * 1024 + 1), name: 'large.bin' });
    assert.equal((await n.call('screens/alpha/browser-download', { ...request, artifactId: 'artifact_large' })).status, 413);
  } finally { await n.close(); }
});

test('queued browser upload loses authority on handback before filesystem registration', async () => {
  const n = await boot();
  let release;
  try {
    let enter;
    const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
    const wc = n.windows.get('alpha').webContents;
    const original = wc.browserTabs;
    wc.browserTabs = async options => { enter(); await gate; options.assertActive(); return original(); };
    const hold = n.screens.browserTabs('alpha', { actor: 'human' });
    await entered;
    const pending = n.call('screens/alpha/browser-upload', { ...n.target('alpha'), name: 'late.txt', data: Buffer.from('late').toString('base64') });
    await new Promise(resolve => setTimeout(resolve, 20));
    n.screens.control('alpha', 'release'); release();
    await hold;
    const result = await pending;
    assert.equal(result.body.ok, false);
    assert.ok(['STALE_SCREEN', 'SCREEN_NOT_TAKEN_OVER'].includes(result.body.code));
    assert.equal(n.uploads.length, 0);
  } finally { release?.(); await n.close(); }
});

test('lease loss after dispatched browser command preserves uncertainty and never retries', async () => {
  const n = await boot();
  try {
    const request = { ...n.target('alpha'), command: { type: 'reload' } };
    n.windows.get('alpha').webContents.browserAction = async (action, options) => {
      options.beforeDispatch(action);
      n.inputs.push(action);
      n.runtime.execution.expire('owned lease lost after dispatch');
      return { ok: true, actionApplied: true };
    };
    const result = await n.call('screens/alpha/browser-command', request);
    assert.equal(result.status, 409);
    assert.equal(result.body.actionApplied, true);
    assert.equal(result.body.requiresObservation, true);
    assert.equal(n.inputs.length, 1);
    assert.equal((await n.call('screens/alpha/browser-command', request)).status, 409);
    assert.equal(n.inputs.length, 1);
  } finally { await n.close(); }
});
