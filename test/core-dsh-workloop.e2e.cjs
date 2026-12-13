#!/usr/bin/env node
'use strict';

// A packaged, isolated ordinary-composer acceptance. No product monkey-patches,
// executor resolution, real-profile writes, or automatic replay are permitted.
// Screenshots are evidence for a separate visual reviewer, not pixel assertions.
// Usage: TMPDIR=<owned external tmp> node test/core-dsh-workloop.e2e.cjs \
//   <candidate.app> --expected-asar <sha256> [--expected-source <sha256>] [--real-deepseek]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');

const args = process.argv.slice(2), source = path.resolve(__dirname, '..');
const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const real = args.includes('--real-deepseek');
const deadOwnerLock = args.includes('--dead-owner-lock');
assert(!real || !deadOwnerLock, 'Dead-owner recovery is a deterministic owned fixture only');
const candidate = fs.realpathSync(args[0] || process.env.OPENBOT_E2E_APP || 'MISSING_CANDIDATE');
assert.match(candidate, /^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[\w-]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/,
  'Only a managed SanDisk candidate App may be launched');
const expectedAsar = option('--expected-asar') || process.env.OPENBOT_DSH_ASAR_SHA;
const expectedSource = option('--expected-source') || fingerprint().sourceSha256;
assert.match(expectedAsar || '', /^[a-f0-9]{64}$/);
assert.match(expectedSource, /^[a-f0-9]{64}$/);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const asar = path.join(candidate, 'Contents/Resources/app.asar');
assert.equal(hash(fs.readFileSync(asar)), expectedAsar, 'Candidate ASAR must match its managed-build receipt');
const evidenceRoot = '/Volumes/SanDisk/OpenBot/core-dsh-workloop-20261112/evidence/core-e2e';
const diskInfo = execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/SanDisk']);
const diskField = field => execFileSync('/usr/bin/plutil', ['-extract', field, 'raw', '-o', '-', '-'], { input: diskInfo, encoding: 'utf8' }).trim();
assert.equal(diskField('VolumeUUID'), 'D7B5671D-0661-4446-8AEF-08F7345F662B');
assert.equal(diskField('FilesystemType'), 'apfs'); assert.equal(diskField('MountPoint'), '/Volumes/SanDisk');
fs.accessSync('/Volumes/SanDisk', fs.constants.W_OK);
const diskSpace = fs.statfsSync('/Volumes/SanDisk');
assert(diskSpace.bavail * diskSpace.bsize >= 10 * 1024 ** 3, 'At least 10 GiB free is required');
fs.mkdirSync(evidenceRoot, { recursive: true });
const output = fs.mkdtempSync(path.join(evidenceRoot, real ? 'real-' : 'fixture-'));
fs.chmodSync(output, 0o700);
const profile = path.join(output, 'profile'), isolatedHome = path.join(output, 'home');
const scratchRoot = '/Volumes/SanDisk/OpenBot/core-dsh-workloop-20261112/tmp';
assert.equal(fs.realpathSync(scratchRoot), scratchRoot);
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'core-e2e-'));
for (const dir of [profile, isolatedHome]) fs.mkdirSync(dir, { mode: 0o700 });
const nonce = crypto.randomBytes(6).toString('hex');
const botId = 'core_dsh_' + nonce, token = 'OWNED_CORE_GATEWAY_' + nonce;
const marker = kind => 'CORE_DSH_' + nonce + '_' + kind;
const filename = 'core-work-' + nonce + '.md';
const fileContent = '# OpenBot core work loop\n\nnonce=' + nonce + '\n';
const finalText = marker('DONE') + ' ' + filename;
const callId = 'core_write_' + nonce;
const report = { schema: 1, ok: false, mode: real ? 'bounded-real-deepseek' : 'deterministic-loopback',
  candidate, expectedAsar, expectedSource, source, output, profile, scratch, botId,
  checks: [], requests: [], approvals: [], toolEvents: [], terminal: [], launches: [], screenshots: [], mainProcessLogs: [],
  pageErrors: [], fixtureErrors: [], teardown: [], failures: [],
  limitations: 'Composer E4 only, using an owned profile and actual packaged App. Does not validate task:dispatch, stale-lock E4, or the full TaskBoard chain. Separate lock integration fixtures are not real SIGKILL/unknown-task recovery. Screenshots need independent visual review. No formal installation or existing Bot recovery. This driver does not register or unregister Apps in LaunchServices.' };
let app, page, origin, model = 'owned-core-dsh', api, credentialFile, credentialSha, phase = 'seed';
let held, activeRequests = 0, realWriteCalls = 0, terminalFloor = 0;
const redact = value => api?.apiKey ? String(value).replaceAll(api.apiKey, '[redacted]') : String(value);
const save = () => fs.writeFileSync(path.join(output, 'report.json'), redact(JSON.stringify(report, null, 2)) + '\n', { mode: 0o600 });
const check = name => { report.checks.push(name); save(); console.log('PASS ' + name); };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await delay(80); }
  throw new Error('Timed out: ' + label);
}
function loadRealProvider() {
  // This is the sole real credential read. Only the proxy process holds the key;
  // the candidate gets a fake token, isolated HOME, and an owned loopback URL.
  credentialFile = '/Users/mac/Library/Application Support/openbot/config.json';
  credentialSha = hash(fs.readFileSync(credentialFile));
  api = new Config(path.dirname(credentialFile)).effective('deepseek');
  const url = new URL(api.baseUrl);
  assert.equal(url.protocol, 'https:'); assert.equal(url.hostname, 'api.deepseek.com');
  assert(!url.username && !url.password && !url.port && !url.search && !url.hash);
  assert(['', '/', '/v1', '/v1/'].includes(url.pathname));
  assert(api.apiKey && /^deepseek-(chat|reasoner|flash)$/.test(api.model), 'Explicit DeepSeek profile required');
  model = api.model;
}
function jsonReply(res, message, tools = false) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ model, choices: [{ message, finish_reason: tools ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } }));
}
const server = http.createServer(async (req, res) => {
  activeRequests++;
  const abort = new AbortController();
  res.once('close', () => { if (!res.writableEnded) abort.abort(); });
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    assert(!['seed', 'reopen', 'closed'].includes(phase), 'No unsolicited model requests or replay');
    let raw = ''; for await (const chunk of req) { raw += chunk; assert(raw.length < 2 * 1024 * 1024); }
    const body = JSON.parse(raw);
    assert.equal(body.model, model); assert.notEqual(body.stream, true, 'Ordinary tool chat is a JSON model call');
    const latest = body.messages.filter(m => m.role === 'user').at(-1)?.content;
    assert.equal(typeof latest, 'string');
    const kind = ['WRITE', 'FOLLOW', 'HOLD', 'NEXT'].find(value => latest.includes(marker(value)));
    assert(kind, 'Only this run\'s synthetic task may reach the gateway');
    assert.equal(kind, phase);
    const entry = { index: report.requests.length + 1, kind, startedAt: Date.now(),
      toolNames: (body.tools || []).map(t => t.function.name),
      priorToolIds: body.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id) };
    report.requests.push(entry); save();
    assert(report.requests.length <= (real ? 4 : 5), 'Bounded model request count; no retry/replay');
    if (real) {
      assert.equal(kind, 'WRITE');
      const upstream = await fetch(api.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(60000)]),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + api.apiKey }, body: JSON.stringify(body)
      });
      entry.status = upstream.status; assert(upstream.ok, 'Authorized DeepSeek request failed: HTTP ' + upstream.status);
      const response = await upstream.json(), message = response.choices?.[0]?.message;
      assert(message && typeof message === 'object');
      const calls = message.tool_calls || [];
      assert(calls.length <= 1, 'At most one bounded tool operation per real response');
      for (const call of calls) {
        assert.equal(call.function?.name, 'files_write');
        assert.deepEqual(JSON.parse(call.function.arguments), { botId, name: filename, content: fileContent });
        assert.equal(++realWriteCalls, 1, 'Real model may write the fixture artifact only once');
      }
      if (!calls.length) {
        assert.equal(realWriteCalls, 1, 'Real model must actually request the tool before answering');
        assert(entry.priorToolIds.length > 0, 'Real model receives the actual tool result');
        assert.equal(message.content?.trim(), finalText);
      }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(response));
    } else if (kind === 'WRITE') {
      assert(entry.toolNames.includes('files_write'), 'DSH receives the real desktop file tool schema');
      const returned = body.messages.find(m => m.role === 'tool' && m.tool_call_id === callId);
      if (returned) {
        assert.equal(report.requests.filter(r => r.kind === 'WRITE').length, 2);
        entry.receivedToolResult = true;
        entry.toolResultSha256 = hash(typeof returned.content === 'string' ? returned.content : JSON.stringify(returned.content));
        jsonReply(res, { role: 'assistant', content: finalText });
      } else {
        assert.equal(report.requests.filter(r => r.kind === 'WRITE').length, 1);
        jsonReply(res, { role: 'assistant', content: '', tool_calls: [{ id: callId, type: 'function',
          function: { name: 'files_write', arguments: JSON.stringify({ botId, name: filename, content: fileContent }) } }] }, true);
      }
    } else if (kind === 'HOLD') {
      assert(!held, 'Held operation starts only once');
      held = { entry, res, closed: false };
      res.once('close', () => { held.closed = true; entry.closedAt = Date.now(); save(); });
      // Deliberately no model response and therefore no tool operation.
      return;
    } else {
      assert(body.messages.some(m => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes(finalText)),
        'Follow-up retains the previous delivered result');
      jsonReply(res, { role: 'assistant', content: marker(kind + '_DONE') });
    }
    entry.finishedAt = Date.now(); save();
  } catch (error) {
    report.fixtureErrors.push(redact(error.message)); save();
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    if (!res.destroyed) res.end(JSON.stringify({ error: { message: 'Owned core acceptance gateway rejected request' } }));
  } finally { activeRequests--; }
});

function seed() {
  const config = new Config(profile);
  assert(config.upsertProfile({ id: 'core_owned', name: 'Core acceptance gateway', apiKey: token, baseUrl: origin + '/v1', model }).ok);
  assert(config.selectProfile('core_owned').ok);
  const bot = { id: botId, name: '核心闭环验收 Bot', providerId: 'core_owned', model, harness: 'dsh', agent: null,
    executorBinding: { schema: 1, executorId: 'dsh', transport: null, model, revision: 0, generation: 0 },
    executionLocation: 'local', toolsEnabled: true, containerEnabled: false, temperature: 0,
    avatar: 'fox', color: '#5b8cff', persona: 'Complete only the current user task using your actual tools.',
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } };
  assert(new Store(profile).save({ bots: [bot], activeId: botId, primaryBotId: botId, view: 'chat', botMode: 'all',
    configOpen: false, orgMinimal: false, showProgress: true, shared: { files: [], skills: [] } }).ok);
  fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }), { mode: 0o600 });
}
async function inspect() {
  const result = await page.evaluate(id => window.grokbot.inspectExecutor(id), botId);
  assert.equal(result.ok, true); assert.equal(result.binding.executorId, 'dsh'); assert.equal(result.binding.transport, null);
  return result;
}
async function events() {
  const result = await page.evaluate(() => window.__coreWorkloop);
  assert(result && report.launches.length, 'Only initialized owned App events may be observed');
  report.launches.at(-1).events = result;
  report.toolEvents = report.launches.flatMap(launch => launch.events?.tools || []);
  report.terminal = report.launches.flatMap(launch => launch.events?.terminal || []);
  save(); return result;
}
function captureMainLogs(child) {
  const entry = { pid: child.pid, limitBytesPerStream: 65536 };
  report.mainProcessLogs.push(entry);
  for (const name of ['stdout', 'stderr']) {
    const stream = child[name], chunks = [];
    const detail = entry[name] = { file: path.join(output, 'main-' + child.pid + '-' + name + '.log'),
      bytesSeen: 0, bytesRetained: 0, truncated: false };
    const flush = () => {
      // The actual provider key is never sent to this child. Redact it anyway,
      // plus the owned gateway token and common credential-shaped log values.
      const text = redact(Buffer.concat(chunks).toString('utf8')).replaceAll(token, '[owned-gateway-token]')
        .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [redacted]')
        .replace(/((?:api[_-]?key|access[_-]?token|authorization|password|secret)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[redacted]');
      fs.writeFileSync(detail.file, text, { mode: 0o600 }); save();
    };
    stream?.on('data', chunk => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      detail.bytesSeen += bytes.length;
      const remaining = entry.limitBytesPerStream - detail.bytesRetained;
      if (remaining > 0) { const retained = bytes.subarray(0, remaining); chunks.push(retained); detail.bytesRetained += retained.length; }
      detail.truncated = detail.bytesSeen > detail.bytesRetained;
      if (child.exitCode !== null || child.signalCode !== null) flush();
    });
    // Save after the owned process settles, avoiding partially redacted secrets
    // split between live chunks. End/close also capture any tail after exit.
    child.once('exit', flush); stream?.once('end', flush); stream?.once('close', flush);
  }
  save();
}
async function launch() {
  assert.equal(hash(fs.readFileSync(asar)), expectedAsar);
  app = await _electron.launch({ executablePath: path.join(candidate, 'Contents/MacOS/OpenBot'),
    args: ['--use-mock-keychain'], cwd: source, timeout: 60000,
    env: { PATH: process.env.PATH, HOME: isolatedHome, OPENBOT_USERDATA: profile, TMPDIR: scratch,
      LANG: 'en_US.UTF-8', USER: process.env.USER, LOGNAME: process.env.LOGNAME } });
  captureMainLogs(app.process());
  const workbenchPath = path.join(asar, 'renderer/index.html');
  page = await until(async () => {
    for (const candidatePage of app.windows()) {
      if (candidatePage.isClosed()) continue;
      let url;
      try { url = new URL(candidatePage.url()); } catch (_) { continue; }
      if (url.protocol !== 'file:' || decodeURIComponent(url.pathname) !== workbenchPath) continue;
      try {
        if (await candidatePage.locator('#chat-input').isVisible()) return candidatePage;
      } catch (error) { if (!candidatePage.isClosed()) throw error; }
    }
    return false;
  }, 'actual renderer/index.html workbench with visible composer', 45000);
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => { report.pageErrors.push(redact(error.message)); save(); });
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => { win.setSize(1440, 940); win.setFocusable(false); win.showInactive(); });
  const identity = await app.evaluate(({ app }) => {
    return { pid: process.pid, packaged: app.isPackaged, executable: process.execPath,
      appPath: app.getAppPath(), userData: app.getPath('userData'), version: app.getVersion() };
  });
  identity.workbenchUrl = page.url();
  assert.equal(identity.pid, app.process().pid); assert.equal(identity.packaged, true);
  assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(path.join(candidate, 'Contents/MacOS/OpenBot')));
  assert.equal(identity.appPath, asar); assert.equal(identity.userData, profile);
  const info = await page.evaluate(() => window.grokbot.info());
  identity.asarSha256 = hash(fs.readFileSync(identity.appPath));
  identity.sourceSha256 = info.runtime.build.sourceSha256;
  assert.equal(identity.asarSha256, expectedAsar); assert.equal(identity.sourceSha256, expectedSource);
  report.launches.push(identity);
  await page.evaluate(() => {
    window.__coreWorkloop = { tools: [], approvals: [], terminal: [] };
    window.grokbot.onToolEvent(row => window.__coreWorkloop.tools.push(row));
    window.grokbot.onToolApproval(row => window.__coreWorkloop.approvals.push(row));
    window.grokbot.onDone(row => window.__coreWorkloop.terminal.push({ type: 'done', ...row }));
    window.grokbot.onError(row => window.__coreWorkloop.terminal.push({ type: 'error', ...row }));
  });
  const state = await inspect(); assert.equal(state.state.status, 'idle'); assert.equal(state.busy, false);
  save();
}
async function capture(name) {
  const file = path.join(output, name + '.png'); await page.screenshot({ path: file });
  report.screenshots.push({ file, sha256: hash(fs.readFileSync(file)) }); save();
}
async function send(kind, text) {
  phase = kind;
  terminalFloor = (await events()).terminal.length;
  await page.locator('#btn-send.stop').waitFor({ state: 'hidden' });
  await page.locator('#chat-input').fill(marker(kind) + ' ' + text);
  await page.locator('#btn-send').click();
}
async function visibleAndSaved(text) {
  await page.waitForFunction(({ botId, text }) => [...document.querySelectorAll('#messages .msg.bot')].some(node =>
    node.dataset.chatBotId === botId && node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden'
    && node.textContent.includes(text)), { botId, text });
  const message = await until(() => {
    const state = JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8'));
    return state.bots.find(b => b.id === botId)?.messages.find(m => m.role === 'bot' && m.text.trim() === text);
  }, 'durable exact final reply');
  return message;
}
async function completion(text, timeout = 45000) {
  const result = await until(async () => {
    const observed = await events();
    const failed = observed.terminal.slice(terminalFloor).find(e => e.type === 'error');
    if (failed) throw new Error('Ordinary composer failed: ' + failed.code + ': ' + failed.message);
    return observed.terminal.slice(terminalFloor).find(e => e.type === 'done' && e.text?.trim() === text);
  }, text, timeout);
  await visibleAndSaved(text);
  await until(async () => { const state = await inspect(); return !state.busy && state.state.status === 'idle'; }, 'delivered executor lease drains');
  return result;
}
async function writeTask() {
  await send('WRITE', '只执行以下这一个文件任务：调用 files_write 一次，将精确字符串 ' + JSON.stringify(fileContent)
    + ' 写入当前 Bot（botId=' + botId + '）的 ' + filename
    + '。不要调用其他工具，不要操作其他 Bot。实际工具成功后，最后仅回复这行：' + finalText);
  const approved = new Set();
  await until(async () => {
    const observed = await events();
    const failed = observed.terminal.slice(terminalFloor).find(e => e.type === 'error');
    if (failed) throw new Error('File task failed: ' + failed.code + ': ' + failed.message);
    for (const approval of observed.approvals) {
      if (approved.has(approval.id)) continue;
      assert.equal(approval.botId, botId); assert.equal(approval.name, 'files_write');
      assert.deepEqual(approval.args, { botId, name: filename, content: fileContent });
      const current = await inspect(); assert.equal(current.state.runId, approval.runId);
      assert.equal(current.state.status, 'running');
      const button = page.locator('[data-approval-allow="' + approval.id + '"]');
      await button.waitFor(); assert.equal(await button.getAttribute('data-approval-bot'), botId);
      await capture('01-exact-file-approval');
      report.approvals.push({ id: approval.id, runId: approval.runId, name: approval.name, botId,
        nameArg: filename, contentSha256: hash(fileContent) }); save();
      await button.click(); approved.add(approval.id);
    }
    return observed.terminal.slice(terminalFloor).some(e => e.type === 'done');
  }, 'real file approval and delivered response', real ? 150000 : 45000);
  const terminal = await completion(finalText);
  assert.equal(approved.size, 1);
  const observed = await events();
  const writes = observed.tools.filter(e => e.type === 'result' && e.name === 'files_write' && !e.error);
  assert.equal(writes.length, 1); assert.equal(writes[0].runId, terminal.streamId);
  const store = new Store(profile), content = store.readFile(botId, filename, { strict: true });
  assert.equal(content, fileContent);
  report.artifact = { path: path.join(store.spaceDir(botId), filename), sha256: hash(content), bytes: Buffer.byteLength(content), runId: terminal.streamId };
  assert(report.requests.some(r => r.priorToolIds.length > 0));
  await capture('02-file-delivered');
  check('普通聊天 → 固定 DSH → 精确工具批准 → 实际文件及工具回执 → 可见且持久的最终答复');
  check('没有健康正例也能经普通owner准入并完成工具交付，不强制预检测');
}
async function followStopNext() {
  if (deadOwnerLock) {
    const child = require('node:child_process').spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    assert.equal(child.status, 0); assert(Number.isSafeInteger(child.pid));
    assert.throws(() => process.kill(child.pid, 0), error => error.code === 'ESRCH');
    const lockPath = path.join(profile, 'dsh', botId, 'run.lock');
    assert(!fs.existsSync(lockPath));
    const owner = { schema: 1, pid: child.pid, instance_id: 'owned-dead-' + nonce, acquired_at: new Date().toISOString() };
    fs.writeFileSync(lockPath, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    const before = fs.lstatSync(lockPath), bytes = fs.readFileSync(lockPath);
    const prior = await inspect(), requestsBefore = report.requests.length;
    await page.evaluate(() => window.grokbot.botHealthSnapshot());
    const after = fs.lstatSync(lockPath);
    assert.equal(after.ino, before.ino); assert.equal(after.dev, before.dev);
    assert.deepEqual(fs.readFileSync(lockPath), bytes);
    assert.deepEqual(await inspect(), prior, 'Readiness does not change the previous run');
    assert.equal(report.requests.length, requestsBefore);
    report.deadOwnerRecovery = { lockPath, owner, lockSha256: hash(bytes), priorRun: prior.state,
      passiveReadPreservedLock: true, requestsBefore, fixture: 'Synthetic owner record for an actually exited owned child; not a real App crash' };
    check('只读健康检查保留可证死主锁inode/字节和原Run，零模型请求');
  }
  await send('FOLLOW', '承接上一轮结果，不再操作工具，只回复：' + marker('FOLLOW_DONE'));
  await completion(marker('FOLLOW_DONE'));
  if (deadOwnerLock) {
    assert(!fs.existsSync(report.deadOwnerRecovery.lockPath), 'Pinned runtime reclaimed and released the dead-owner lock');
    assert.equal(report.requests.length, report.deadOwnerRecovery.requestsBefore + 1);
    const recovered = await inspect();
    assert.notEqual(recovered.state.runId, report.deadOwnerRecovery.priorRun.runId);
    report.deadOwnerRecovery.recoveredRun = recovered.state;
    report.deadOwnerRecovery.recoveredExactlyOneRequest = true;
    check('显式下一请求经原owner准入，实际包runtime回收死主锁并恰一次执行后释放');
  }
  check('同一固定 Bot 保留上一轮上下文并完成追问');
  const beforeToolEvents = (await events()).tools.filter(e => e.type === 'call').length;
  await send('HOLD', '等待模型响应的可停止验收，不要执行工具。');
  await until(() => held, 'held model request');
  const running = await inspect(); assert.equal(running.state.status, 'running');
  const runId = running.state.runId;
  assert.equal(await page.locator('#chat-input').inputValue(), '');
  await page.locator('#btn-send.stop').waitFor(); await capture('03-stoppable-model-wait');
  await page.locator('#btn-send.stop').click();
  await until(() => held.closed, 'held HTTP request actually closes after stop');
  const stopped = await until(async () => {
    const status = await inspect();
    const history = JSON.parse(fs.readFileSync(path.join(profile, 'tool-history.json'), 'utf8'));
    const terminal = history.runs.find(r => r.id === runId && ['canceled', 'stopped'].includes(r.status));
    if (status.state.status === 'unknown' && !status.busy) {
      report.stop = { runId, executor: status, history: terminal || null, heldRequestClosed: held.closed }; save();
      throw new Error('Clean no-tool stop left executor unknown; no resolveUnknown or replay is allowed in this acceptance');
    }
    return !status.busy && status.state.status === 'idle' && terminal ? { status, terminal } : false;
  }, 'durable clean-stop terminal and released executor', 45000);
  const diskBot = JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8')).bots.find(b => b.id === botId);
  assert.equal(diskBot.executorState.status, 'idle'); assert.equal(diskBot.executorState.runId, runId);
  assert.equal((await events()).tools.filter(e => e.type === 'call').length, beforeToolEvents);
  report.stop = { runId, executor: stopped.status, history: stopped.terminal, heldRequestClosed: held.closed, sideEffectToolCalls: 0 };
  check('无副作用的等待轮停止后连接关闭、持久终态明确、固定执行器释放');
  // Prior canceled errors remain in evidence; completion filters by the next turn.
  await send('NEXT', '停止后的新任务，不调用工具，只回复：' + marker('NEXT_DONE'));
  await completion(marker('NEXT_DONE')); await capture('04-next-task-delivered');
  assert.equal(report.requests.length, 5);
  check('停止后同一 Bot 可执行下一轮，模型请求无重复');
}
async function trafficSnapshot() {
  const beforeRequests = report.requests.length;
  const history = await page.evaluate(botId => window.grokbot.botHealthHistory({ botId, source: 'traffic' }), botId);
  assert.equal(history.ok, true);
  const disk = JSON.parse(fs.readFileSync(path.join(profile, 'bot-health-history.json'), 'utf8'));
  assert.equal(disk.owner, 'health-history');
  const events = disk.payload.events.filter(event => event.botId === botId && event.source === 'traffic');
  const expectedCount = real ? 1 : 4;
  assert.equal(events.length, expectedCount, 'One passive harness event per actual ordinary turn');
  assert.equal(new Set(events.map(event => event.observationId)).size, expectedCount);
  for (const event of events) {
    assert.equal(event.layer, 'harness');
    assert.equal(event.phase, 'execution');
    assert.match(event.observationId, /^activity_[a-f0-9]{64}:harness$/);
    assert.equal(event.latencyMs, null, 'Whole invocation is not model latency');
    assert.match(event.modelIdentityKey, /^[a-f0-9]{64}$/);
  }
  const writeEvent = events.find(event => event.runId === report.artifact.runId);
  assert.equal(writeEvent?.status, 'ok', 'Tool delivery has its actual run identity');
  if (!real) assert.equal(events.find(event => event.runId === report.stop.runId)?.status, 'unknown', 'Canceled request is not a model failure');
  assert.equal(history.layers.harness.summary.eventCount24h, expectedCount);
  assert.equal(history.layers.model.summary.eventCount24h, 0, 'No model sample inferred from a tool-loop terminal');
  assert.equal(history.layers.harness.summary.sampleBasis, 'retained_events');
  assert.equal(report.requests.length, beforeRequests, 'Reading business history sends zero HTTP');
  const serialized = JSON.stringify(disk);
  assert(!serialized.includes(fileContent) && !serialized.includes(token), 'No conversation or credential copied to health history');
  return { events, history };
}
async function close() {
  if (!app) return;
  const closing = app, child = closing.process(), entry = { pid: child.pid, graceful: false, processSignalSent: false };
  report.teardown.push(entry);
  const exited = new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
    else child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const file = path.join(output, 'quit-' + child.pid + '.jsonl');
  try {
    // Existing pinned Electron 44 / Playwright debugger-detach adapter. Normal
    // quit is proved by the actual App event and child exit, never app.close().
    assert.equal(require('playwright-core/package.json').version, '1.62.1');
    const impl = closing._connection?.toImpl?.(closing);
    const nodeSocket = impl?._nodeConnection?._transport?._ws;
    const browserSocket = impl?._browserContext?._browser?._connection?._transport?._ws;
    assert.equal(typeof nodeSocket?.terminate, 'function'); assert.equal(typeof browserSocket?.terminate, 'function');
    await closing.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) =>
        fs.appendFileSync(file, JSON.stringify({ event, code: code ?? null, at: Date.now() }) + '\n'));
      setTimeout(() => { inspector.close(); app.quit(); }, 500);
    }, file);
    nodeSocket.terminate();
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(e => e.event === 'quit'), 'actual normal quit event');
    browserSocket.terminate();
    let timer;
    entry.exit = await Promise.race([exited, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned process did not exit after normal quit')), 45000); timer.unref();
    })]).finally(() => clearTimeout(timer));
    assert.deepEqual(entry.exit, { code: 0, signal: null });
    entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const event of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(e => e.event === event));
    entry.graceful = true; await closing.close();
  } catch (error) {
    entry.failure = redact(error.message);
    // Only this driver's exact spawned child can be signaled on failure. Such
    // cleanup is never recorded as passing graceful lifecycle acceptance.
    if (child.exitCode === null && child.signalCode === null) {
      entry.processSignalSent = true; child.kill('SIGKILL'); entry.failureCleanup = await exited;
    }
    throw error;
  } finally { app = null; page = null; save(); }
}

(async () => {
  console.log('EVIDENCE ' + output); save();
  try {
    if (real) loadRealProvider();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = 'http://127.0.0.1:' + server.address().port;
    seed(); await launch(); check('实际候选 executable/ASAR/源码摘要/主进程与独立 profile 一致；Bot 固定绑定 DSH');
    const initialHealth = await page.evaluate(() => window.grokbot.botHealthSnapshot());
    const initialBotHealth = initialHealth.rows.find(row => row.id === botId);
    assert(initialBotHealth && initialBotHealth.checkedAt === null, 'New ordinary Bot has no health positive prerequisite');
    assert.equal(report.requests.length, 0, 'Passive health read sends zero HTTP');
    report.initialHealth = { botId, checkedAt: initialBotHealth.checkedAt, modelStatus: initialBotHealth.layers.model.status, providerRequests: 0 };
    await writeTask();
    if (!real) await followStopNext();
    report.businessTraffic = await trafficSnapshot();
    check('普通业务真实终态按原run写入健康事件，取消保持unknown，读取零请求且不伪造模型成功率');
    const beforeCount = report.requests.length;
    phase = 'reopen'; await close(); check('候选正常 quit 且实际子进程 exit 0/null');
    await launch();
    await visibleAndSaved(finalText);
    if (!real) await visibleAndSaved(marker('NEXT_DONE'));
    assert.equal(new Store(profile).readFile(botId, filename, { strict: true }), fileContent);
    await delay(1500); assert.equal(report.requests.length, beforeCount);
    const reopenedTraffic = await trafficSnapshot();
    assert.deepEqual(reopenedTraffic.events, report.businessTraffic.events, 'Reopen retains original events without replay');
    report.reopenedBusinessTraffic = reopenedTraffic;
    assert.equal(report.fixtureErrors.length, 0); await capture('05-reopened-delivery');
    check('正常重开保留固定绑定、交付文件及聊天记录，无新模型请求或任务重放');
    await close(); phase = 'closed';
    await until(() => activeRequests === 0, 'all owned model requests settle after second normal quit', 15000);
    server.closeIdleConnections();
    await new Promise(resolve => server.close(resolve));
    assert.equal(report.pageErrors.length, 0); assert.equal(activeRequests, 0);
    assert.equal(report.fixtureErrors.length, 0, 'No late rejected request during second quit');
    assert.equal(report.requests.length, beforeCount, 'No model replay through second quit and gateway shutdown');
    if (deadOwnerLock) {
      const reclaims = report.mainProcessLogs.flatMap(entry => fs.readFileSync(entry.stderr.file, 'utf8').split('\n'))
        .filter(line => line.includes('"event":"stale_run_lock_reclaimed"')).map(line => JSON.parse(line.slice(line.indexOf('{'))));
      assert.equal(reclaims.length, 1, 'Exactly one packaged-runtime reclaim event');
      assert.equal(reclaims[0].lockPath, report.deadOwnerRecovery.lockPath);
      assert.equal(reclaims[0].previousOwnerPid, report.deadOwnerRecovery.owner.pid);
      assert.equal(reclaims[0].newOwnerPid, report.launches[0].pid);
      report.deadOwnerRecovery.reclaimEvents = reclaims;
    }
    assert.equal(report.requests.length, real ? 2 : 5, 'Exact total model request count after all requests settle');
    report.finalModelCounts = { beforeReopen: beforeCount, total: report.requests.length, expected: real ? 2 : 5,
      allRequestsSettled: true, checkedAfterSecondQuitAndGatewayShutdown: true };
    if (real) assert.equal(hash(fs.readFileSync(credentialFile)), credentialSha, 'Real provider config is unchanged');
    assert.equal(hash(fs.readFileSync(asar)), expectedAsar);
    report.ok = true;
  } catch (error) {
    report.failures.push({ phase, message: redact(error.message), stack: redact(error.stack) });
    if (page) { await events().catch(() => {}); await capture('failure').catch(() => {}); }
  } finally {
    if (app) {
      // Release only owned gateway sockets so failed runs cannot hang teardown.
      server.closeAllConnections();
      try { await close(); } catch (error) { report.failures.push({ phase: 'cleanup', message: redact(error.message) }); report.ok = false; }
    }
    if (server.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    save(); console.log(JSON.stringify({ ok: report.ok, evidence: path.join(output, 'report.json'), passed: report.checks.length, failures: report.failures.map(f => f.message) }));
    process.exitCode = report.ok ? 0 : 1;
  }
})();
