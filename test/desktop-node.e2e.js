#!/usr/bin/env node
'use strict';

// Owned model HTTP -> actual Node task/approval/ledger -> two real Linux
// sidecars. No production home, paid model, real account or prewritten result.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { readDesktopConfig } = require('../node/execution');
const { ACCEPTANCE_VERSION } = require('../src/desktop-screen-driver');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const FIELDS = ['hostId', 'screenDriverId', 'screenId', 'generation', 'inputRevision'];
async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await wait(40); }
  throw Error('Timed out: ' + label);
}
function reply(res, call, text) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text || null,
    ...(call ? { tool_calls: [{ id: 'owned_' + crypto.randomBytes(5).toString('hex'), type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : {}) }, finish_reason: call ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
}
function imageFrom(body) {
  let found;
  for (const message of body.messages || []) for (const part of Array.isArray(message.content) ? message.content : []) {
    const url = part?.image_url?.url;
    if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) found = url;
  }
  return found;
}
function assertToolSuccess(body) {
  const message = [...body.messages].reverse().find(value => value.role === 'tool');
  if (!message) return;
  let value; try { value = JSON.parse(message.content); } catch (_) { return; }
  assert.notEqual(value.ok, false, 'Previous actual tool failed; fixture never retries actions: ' + JSON.stringify(value));
}

async function run({ configPath, evidenceDir, executablePath, homeDir, holdMs = 0, port = 0 } = {}) {
  assert(configPath, 'OPENBOT_TEST_DESKTOP_CONFIG must identify an explicit, operator-owned runtime map');
  const config = readDesktopConfig(path.resolve(configPath));
  assert.equal(config.acceptanceVersion, ACCEPTANCE_VERSION, 'test runtime map must explicitly select the candidate acceptance version');
  const ids = ['desktop_a', 'desktop_b'];
  assert(ids.every(id => config.runtimes[id]), 'the fixture requires separate desktop_a and desktop_b sockets');
  const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-node-owned-'));
  const evidence = path.resolve(evidenceDir || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-node-evidence-')));
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
  const runId = Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  const fileName = 'owned-report-' + runId + '.txt', guiFile = '/home/desktop/Workspace/' + fileName;
  const texts = { desktop_a: 'OpenBot desktop A\n中文编辑与跨应用验证：甲\n' + runId + '\n', desktop_b: 'OpenBot desktop B\n中文编辑与跨应用验证：乙\n' + runId + '\n' };
  const stages = Object.fromEntries(ids.map(id => [id, 0]));
  const results = [], requests = [], approvals = [], failures = [], frames = [], tasks = [];
  const settleMs = Math.max(500, Math.min(3000, Number(process.env.OPENBOT_DESKTOP_GUI_SETTLE_MS) || 1200));
  const startedAt = new Date().toISOString();
  let runtime, server, api, sessionId, pumping = false, pumpPromise, modelOrigin;
  const record = (name, details = {}) => { results.push({ name, ok: true, ...details }); console.log('PASS | ' + name); };
  const saveFrame = (name, dataUrl) => {
    assert(dataUrl?.startsWith('data:image/png;base64,'));
    const bytes = Buffer.from(dataUrl.slice(22), 'base64');
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(16), 1280); assert.equal(bytes.readUInt32BE(20), 820);
    const file = path.join(evidence, name + '.png'); fs.writeFileSync(file, bytes, { mode: 0o600 });
    frames.push({ file: path.basename(file), bytes: bytes.length, sha256: sha(bytes) }); return file;
  };
  const sequence = id => [
    ['desktop_open', {}], ['desktop_launch', { app: 'editor' }], ['screen_type', { text: texts[id] }],
    ['screen_key', { key: 'Ctrl+S' }], ['screen_key', { key: 'Ctrl+A' }], ['screen_type', { text: guiFile }], ['screen_key', { key: 'Enter' }],
    ['desktop_launch', { app: 'files' }], ['screen_key', { key: 'Ctrl+L' }], ['screen_type', { text: guiFile }], ['screen_key', { key: 'Enter' }]
  ].map(([name, args]) => ({ name, args: { botId: id, ...args } }));
  const fixture = http.createServer(async (req, res) => {
    try {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
      assert.equal(req.headers.authorization, 'Bearer owned-desktop-model-key');
      let raw = ''; for await (const chunk of req) { raw += chunk; assert(raw.length <= 12 * 1024 * 1024); }
      const body = JSON.parse(raw);
      const text = body.messages.filter(value => typeof value.content === 'string').map(value => value.content).join('\n');
      const id = text.includes('DESKTOP_E2E_BETA') ? 'desktop_b' : text.includes('DESKTOP_E2E_ALPHA') ? 'desktop_a' : null;
      assert(id, 'owned task marker required');
      const step = stages[id]++;
      const tools = body.tools.map(tool => tool.function.name);
      assert(tools.includes('desktop_open') && tools.includes('desktop_launch'));
      assert(!tools.some(name => name.startsWith('browser_') || name === 'screen_open'));
      assertToolSuccess(body);
      const frame = imageFrom(body);
      if (step > 0) { assert(frame, 'actual desktop observation required between actions'); saveFrame(id + '-model-' + String(step).padStart(2, '0'), frame); }
      const calls = sequence(id); assert(step <= calls.length, 'owned model must not loop/retry');
      requests.push({ botId: id, step, tools, hasFrame: !!frame, model: body.model });
      // Bounded GUI settling is fixture scheduling, not a repeated input. The
      // next host action still receives/revalidates the prior observed frame.
      await wait(settleMs);
      reply(res, calls[step], calls[step] ? null : '已通过桌面编辑器保存文件，并由文件管理器重新打开；请核对截图与文件内容。');
    } catch (error) {
      failures.push(error.stack); if (!res.headersSent) res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Owned desktop fixture assertion failed: ' + error.message } }));
    }
  });
  const call = async (method, route, body, token) => {
    const response = await fetch(api + route, { method, headers: { Authorization: 'Bearer ' + (token === undefined ? runtime.token : token), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const target = async id => {
    const response = await call('POST', 'screens/' + id + '/status', { sessionId, screenDriverId: 'linux-desktop' });
    assert.equal(response.body.ok, true, JSON.stringify(response));
    return { sessionId, ...Object.fromEntries(FIELDS.map(key => [key, response.body[key]])) };
  };
  const screen = async (id, command, extra = {}) => call('POST', 'screens/' + id + '/' + command, { ...await target(id), ...extra });
  const expectScreen = async (id, command, extra = {}) => { const result = await screen(id, command, extra); assert.equal(result.body.ok, true, JSON.stringify(result)); return result.body; };
  const capture = async (id, label) => { const shot = await expectScreen(id, 'capture'); saveFrame(id + '-' + label, shot.dataUrl); return shot; };
  const input = async (id, action) => { await capture(id, 'before-human-' + frames.length); const result = await expectScreen(id, 'input', { action }); await wait(settleMs); return result; };
  const permission = async (id, enabled) => {
    const status = (await call('POST', 'screens/' + id + '/status', { sessionId, screenDriverId: 'linux-desktop' })).body;
    return call('POST', 'screens/' + id + '/permission', { sessionId, hostId: status.hostId, screenDriverId: 'linux-desktop', enabled, permissionRevision: status.permissionRevision });
  };
  const report = () => ({ startedAt, finishedAt: new Date().toISOString(), scriptSha256: sha(fs.readFileSync(__filename)), runId,
    runtime: runtime?.runtimeDescriptor(), driver: runtime?.execution?.desktopScreens?.describe(), results, requests, approvals, failures, frames,
    tasks: tasks.map(id => runtime.execution.task(id).task), ledger: runtime?.execution?.ledger.list(), expectedFiles: { fileName, sha256: Object.fromEntries(ids.map(id => [id, sha(texts[id])])) } });
  try {
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve)); modelOrigin = 'http://127.0.0.1:' + fixture.address().port;
    runtime = new NodeRuntime({ home: homeDir ? path.resolve(homeDir) : path.join(owned, 'node'), startChannels: false });
    const bot = id => ({ id, name: id === 'desktop_a' ? 'Desktop A' : 'Desktop B', providerId: 'owned', model: 'owned-desktop-model', harness: 'legacy',
      toolsEnabled: true, desktopEnabled: false, executionLocation: 'node', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } });
    assert.equal(runtime.replaceState({ version: 6, primaryBotId: ids[0], bots: ids.map(bot), shared: { files: [], skills: [] } }).ok, true);
    assert.equal(runtime.config.upsertProfile({ id: 'owned', name: 'Owned loopback fixture', apiKey: 'owned-desktop-model-key', baseUrl: modelOrigin + '/v1', model: 'owned-desktop-model' }).ok, true);
    server = createNodeServer({ runtime, rateLimit: 0, execution: { desktopConfigPath: path.resolve(configPath), executablePath, leaseMs: 30000 } });
    const bound = await server.listen(port, '0.0.0.0'); api = 'http://127.0.0.1:' + bound.port + '/api/v1/execution/';
    await runtime.execution.desktopProbe;
    assert.equal((await call('GET', 'describe', undefined, 'wrong-owned-token')).status, 401);
    const description = (await call('GET', 'describe')).body;
    assert.equal(description.screenDrivers.find(driver => driver.id === 'linux-desktop')?.available, true, JSON.stringify(description));
    sessionId = (await call('POST', 'session/open', { clientId: 'owned-desktop-node-fixture' })).body.sessionId; assert(sessionId);
    assert.equal((await screen(ids[0], 'open')).body.code, 'DESKTOP_DISABLED');
    for (const id of ids) assert.equal((await permission(id, true)).body.ok, true);
    assert.equal((await screen(ids[0], 'browser-state')).body.code, 'UNKNOWN_SCREEN_DRIVER');
    record('owner-authenticated Node discovers two accepted desktop runtimes; primary still needs explicit desktop permission');

    pumping = true;
    pumpPromise = (async () => {
      const decided = new Set(); let heartbeatAt = 0;
      while (pumping) {
        if (Date.now() - heartbeatAt > 2000) { assert.equal((await call('POST', 'session/heartbeat', { sessionId })).body.ok, true); heartbeatAt = Date.now(); }
        const pending = (await call('GET', 'events?after=0')).body.approvals || [];
        for (const approval of pending) {
          if (decided.has(approval.id)) continue; decided.add(approval.id);
          assert(ids.includes(approval.botId)); assert.equal(approval.screenDriverId, 'linux-desktop');
          assert(['desktop_open', 'desktop_launch', 'screen_type', 'screen_key'].includes(approval.name), 'fixture only approves its own finite tool sequence');
          const decision = await call('POST', 'approvals', { sessionId, id: approval.id, decision: 'approve' });
          assert.equal(decision.body.decision.ok, true, JSON.stringify(decision));
          approvals.push({ botId: approval.botId, name: approval.name, hostId: approval.hostId, screenDriverId: approval.screenDriverId });
        }
        await wait(50);
      }
    })(); pumpPromise.catch(error => { failures.push(error.stack); });
    for (const id of ids) {
      const request = { sessionId, requestId: 'owned-desktop-' + id + '-' + runId, botId: id, mode: 'desktop', screenDriverId: 'linux-desktop',
        instruction: (id === 'desktop_a' ? 'DESKTOP_E2E_ALPHA' : 'DESKTOP_E2E_BETA') + '：在自己的 Linux 桌面打开编辑器，输入测试内容并保存，再从文件管理器打开同一文件，等待人工核对。' };
      const submitted = await call('POST', 'tasks', request); assert.equal(submitted.body.ok, true, JSON.stringify(submitted));
      tasks.push(submitted.body.task.id);
      const duplicate = await call('POST', 'tasks', request); assert.equal(duplicate.body.deduplicated, true); assert.equal(duplicate.body.task.id, submitted.body.task.id);
    }
    await until(async () => {
      assert.equal(failures.length, 0, JSON.stringify(failures));
      return tasks.every(id => ['done', 'failed', 'canceled'].includes(runtime.execution.board.get(id).status));
    }, 'both actual GUI tasks finish', 120000);
    pumping = false; await pumpPromise;
    for (const [index, taskId] of tasks.entries()) {
      const id = ids[index], task = runtime.execution.board.get(taskId);
      assert.equal(task.errorCode, 'DESKTOP_TASK_INCOMPLETE', JSON.stringify({ task: runtime.execution.publicTask(task), failures, stages }));
      const ledger = runtime.execution.ledger.inspect(task.actionTaskId);
      assert.equal(ledger.status, 'needs-review'); assert.equal(ledger.reservations.length, sequence(id).length - 1);
      assert(ledger.reservations.every(value => value.state === 'applied'));
      assert.equal(stages[id], sequence(id).length + 1);
      const file = await expectScreen(id, 'file-read', { name: fileName });
      assert.deepEqual(Buffer.from(file.dataBase64, 'base64'), Buffer.from(texts[id]), 'GUI-authored exact UTF-8 bytes must match');
      assert.equal(file.sha256, sha(texts[id]));
      await capture(id, 'model-cross-application-final');
    }
    assert.notEqual((await target(ids[0])).screenId, (await target(ids[1])).screenId);
    assert.equal(new Set(ids.map(id => runtime.execution.desktopScreens.status(id).runtimeId)).size, 2);
    record('owned model HTTP executes desktop-only tools through approvals, writes exact Chinese/English bytes in editor, and opens them through file manager in two isolated desktops', { modelRequests: requests.length, approvals: approvals.length });
    record('side effects are recorded applied once; task stays needs-review until independently checked, and duplicate task submissions never replay');

    const alpha = ids[0], beta = ids[1], driver = runtime.execution.desktopScreens;
    const oldAgent = await driver.capture(alpha, { actor: 'agent', persist: false }); assert.equal(oldAgent.ok, true);
    await expectScreen(alpha, 'control', { command: 'takeover' });
    const stale = await driver.act(alpha, { type: 'key', key: 'Escape' }, { actor: 'agent', generation: oldAgent.generation, inputRevision: oldAgent.inputRevision });
    assert.equal(stale.ok, false); assert(['STALE_SCREEN', 'SCREEN_TAKEN_OVER'].includes(stale.code));
    const oldHuman = await capture(alpha, 'human-takeover');
    await expectScreen(alpha, 'control', { command: 'release' });
    const staleHuman = await call('POST', 'screens/' + alpha + '/input', { sessionId, ...Object.fromEntries(FIELDS.map(key => [key, oldHuman[key]])), action: { type: 'key', key: 'Escape' } });
    assert.equal(staleHuman.body.code, 'STALE_SCREEN');
    const now = driver.status(alpha);
    const unobserved = await driver.act(alpha, { type: 'key', key: 'Escape' }, { actor: 'agent', generation: now.generation, inputRevision: now.inputRevision });
    assert.equal(unobserved.code, 'SCREEN_NEEDS_OBSERVATION');
    const fresh = await driver.capture(alpha, { actor: 'agent', persist: false });
    assert.equal((await driver.act(alpha, { type: 'key', key: 'Escape' }, { actor: 'agent', generation: fresh.generation, inputRevision: fresh.inputRevision })).ok, true);
    record('actual desktop takeover and handback fence old Agent/human frames and require a fresh Agent observation');

    await expectScreen(alpha, 'control', { command: 'takeover' });
    await capture(alpha, 'before-native-browser');
    await expectScreen(alpha, 'launch', { app: 'browser' }); await wait(Math.max(2000, settleMs));
    await capture(alpha, 'native-browser-open');
    await input(alpha, { type: 'key', key: 'Ctrl+O' });
    await capture(alpha, 'native-file-picker');
    await input(alpha, { type: 'key', key: 'Ctrl+L' });
    await input(alpha, { type: 'type', text: guiFile });
    await input(alpha, { type: 'key', key: 'Enter' });
    await capture(alpha, 'native-file-picker-path-filled');
    // The fixed Xfce/GTK image initially sizes this native chooser taller than
    // the viewport. These coordinates were independently inspected in actual
    // 1280x820 frames: maximize its title bar, then confirm the visible Open
    // button. Filling the location field alone is not proof of opening a file.
    await input(alpha, { type: 'click', x: 640, y: 47, clickCount: 2 });
    await capture(alpha, 'native-file-picker-maximized');
    await input(alpha, { type: 'click', x: 1231, y: 797 });
    await capture(alpha, 'native-browser-file-opened');
    record('human input fills and maximizes the actual Chromium native chooser, clicks Open, and retains the resulting browser frame for independent visual acceptance');

    const firstSession = driver.status(alpha).sessionId;
    await expectScreen(alpha, 'close'); await driver.whenClosed(alpha);
    assert.equal(driver.status(alpha).running, false);
    const betaStill = await capture(beta, 'other-desktop-after-alpha-close'); assert.equal(betaStill.running, true);
    await expectScreen(alpha, 'open');
    assert.notEqual(driver.status(alpha).sessionId, firstSession);
    const retained = await expectScreen(alpha, 'file-read', { name: fileName }); assert.equal(retained.sha256, sha(texts[alpha]));
    record('closing one full desktop leaves the other live; reopening creates a fresh session and retains only its own Workspace file');

    const staleLease = await target(beta);
    await call('POST', 'session/close', { sessionId });
    assert.equal((await call('POST', 'screens/' + beta + '/input', { ...staleLease, action: { type: 'key', key: 'Escape' } })).body.code, 'EXECUTION_SESSION_REQUIRED');
    sessionId = (await call('POST', 'session/open', { clientId: 'owned-desktop-node-fixture' })).body.sessionId;
    assert.equal((await call('POST', 'screens/' + beta + '/input', { ...staleLease, sessionId, action: { type: 'key', key: 'Escape' } })).body.code, 'STALE_SCREEN');
    record('closing the authenticated control lease invalidates both desktops and rejects delayed input after reconnect');
    assert.equal(failures.length, 0, JSON.stringify(failures));
    fs.writeFileSync(path.join(evidence, 'desktop-node-e2e.json'), JSON.stringify(report(), null, 2) + '\n', { mode: 0o600 });
    if (holdMs > 0) {
      assert(holdMs <= 600000, 'UI evidence hold must be bounded at 10 minutes');
      await call('POST', 'session/close', { sessionId }); sessionId = null;
      fs.writeFileSync(path.join(evidence, 'owned-ui-connection.json'), JSON.stringify({ host: '127.0.0.1', port: bound.port, token: runtime.token,
        home: runtime.home, botIds: ids, expiresAt: Date.now() + holdMs }), { mode: 0o600 });
      console.log('INFO | owned desktop fixture is available for the bounded UI acceptance window');
      await wait(holdMs);
    }
    return report();
  } catch (error) {
    failures.push(error.stack);
    try { fs.writeFileSync(path.join(evidence, 'desktop-node-e2e.failed.json'), JSON.stringify(report(), null, 2) + '\n', { mode: 0o600 }); } catch (_) {}
    throw error;
  } finally {
    pumping = false; await pumpPromise?.catch(() => {});
    const stopped = server ? server.close() : runtime?.stop();
    await stopped;
    await new Promise(resolve => fixture.close(resolve));
    fs.rmSync(owned, { recursive: true, force: true });
  }
}
module.exports = { run };
if (require.main === module) run({ configPath: process.env.OPENBOT_TEST_DESKTOP_CONFIG,
  evidenceDir: process.env.OPENBOT_DESKTOP_EVIDENCE_DIR,
  executablePath: process.env.OPENBOT_BROWSER_EXECUTABLE,
  homeDir: process.env.OPENBOT_DESKTOP_E2E_HOME,
  holdMs: Number(process.env.OPENBOT_DESKTOP_UI_HOLD_MS) || 0,
  port: Number(process.env.OPENBOT_DESKTOP_E2E_PORT) || 0 }).then(value => {
    console.log('PASS | ' + value.results.length + ' desktop Node acceptance checks');
  }).catch(error => { console.error(error.stack); process.exitCode = 1; });
