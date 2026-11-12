#!/usr/bin/env node
'use strict';

// A2 ORGANIZATION journey (owned, fixture-only, not a product acceptance).
// Electron (dev by default, or a managed SanDisk candidate via --app) runs an
// ordinary DSH primary Bot with orgMinimal:true and toolsEnabled:true. Its
// owned loopback model issues two real tasks_dispatch calls to ONE Codex
// AppServer child Bot (one owned home, owned fixture, noauth). Each dispatch
// needs a real renderer approval button; the child's exact file write uses the
// process-local OS dialog double. Children are admitted on the primary's
// original conversation (conversationId = parent.conversationId || chat:<primary>),
// so their results are delivered into that conversation. After the parent and both
// children are terminal, the owned loopback serves exactly one text-mode summary
// request (no tools) through the existing window.grokbot.summarizeTasks IPC.
// Corrections to the earlier premise: evidence/a2-organization-driver-delta.md.
//
// node test/a2-organization-workloop.e2e.cjs --output <fresh absolute RUN> --fixture
// node test/a2-organization-workloop.e2e.cjs --output <fresh RUN> --fixture \
//   --app <managed SanDisk OpenBot.app> --expected-asar <sha256> --expected-source <sha256>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { CodexHomeBridge } = require('../src/codexhome-bridge');
const { fingerprint } = require('../src/build-fingerprint');

const source = fs.realpathSync(path.join(__dirname, '..'));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const VALUE_OPTIONS = ['--output', '--app', '--expected-asar', '--expected-source'];
const opts = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const key = argv[i];
  if (key === '--fixture') { assert(!opts.fixture, 'duplicate --fixture'); opts.fixture = true; continue; }
  assert(VALUE_OPTIONS.includes(key) && !Object.hasOwn(opts, key), 'Unknown or duplicate option: ' + key);
  assert(argv[i + 1] && !argv[i + 1].startsWith('--'), 'Missing value for ' + key);
  opts[key] = argv[++i];
}
assert.equal(opts.fixture, true, '--fixture is required: only the owned AppServer fixture is implemented');
assert(opts['--output'] && path.isAbsolute(opts['--output']), '--output must be an absolute fresh RUN directory');
const RUN = opts['--output'];
assert(!fs.existsSync(RUN), 'RUN must be fresh and not exist: ' + RUN);
assert(RUN !== source && !RUN.startsWith(source + path.sep), 'RUN must be outside the source tree');
const RUN_ROOTS = ['/Volumes/SanDisk/OpenBot/upgrade-execution-20261112-01a1ce33/', '/Volumes/T7/Builds/codex-subscriptions/codexma-20261112T145026Z-8b4783fc/tmp/'];
assert(RUN_ROOTS.some(root => RUN.startsWith(root)) && path.normalize(RUN) === RUN, '--output must be under an owned SanDisk execution run or the wrapper tmp (not /private/tmp)');

const appMode = opts['--app'] !== undefined;
let candidate = null, asar = null, executable, expectedAsar = null;
if (appMode) {
  assert(opts['--expected-asar'] && opts['--expected-source'], '--app requires --expected-asar and --expected-source');
  candidate = fs.realpathSync(opts['--app']);
  assert.match(candidate, /^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[\w-]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/,
    'Only a managed SanDisk candidate is accepted; /Users/mac/Applications (formal) is rejected');
  expectedAsar = opts['--expected-asar'];
  assert.match(expectedAsar, /^[a-f0-9]{64}$/); assert.match(opts['--expected-source'], /^[a-f0-9]{64}$/);
  asar = path.join(candidate, 'Contents/Resources/app.asar');
  executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  assert.equal(sha(fs.readFileSync(asar)), expectedAsar, 'ASAR digest mismatch');
} else {
  // Default dev mode: the packaged-free Electron from node_modules runs this source tree.
  executable = path.join(source, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  fs.accessSync(executable, fs.constants.X_OK);
}
const sourceSha256 = fingerprint().sourceSha256;
if (opts['--expected-source']) assert.equal(sourceSha256, opts['--expected-source'], 'Source tree digest mismatch');

// Fresh owned wrapper: every writable location is below RUN.
const profile = path.join(RUN, 'profile'), home = path.join(RUN, 'home'), tmp = path.join(RUN, 'tmp'), bin = path.join(RUN, 'bin');
fs.mkdirSync(RUN, { mode: 0o700 });
for (const dir of [profile, home, tmp, bin]) fs.mkdirSync(dir, { mode: 0o700 });
const homeRoot = profile + '.codex-homes', registry = path.join(home, '.codexhome', 'registry.json');
const fixture = fs.realpathSync(path.join(__dirname, 'fixtures/core-codex-app-server.cjs'));
const homeManager = fs.realpathSync(path.join(source, 'vendor/codexhome-manager/bin/darwin-arm64/codexhome'));
fs.accessSync(fixture, fs.constants.X_OK); fs.accessSync(homeManager, fs.constants.X_OK);
fs.symlinkSync(fixture, path.join(bin, 'codex'));
const controlledPath = [bin, path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');

const nonce = crypto.randomBytes(6).toString('hex');
const parentId = 'a2_parent_' + nonce, codexId = 'a2_codex_' + nonce;
const parentName = 'A2 organization primary ' + nonce, codexName = 'A2 Codex worker ' + nonce;
const token = 'OWNED_A2_GATEWAY_' + nonce, model = 'owned-a2-dsh';
const parentMarker = 'A2ORG:' + nonce + ':PARENT', finalParent = 'A2ORG_PARENT_DONE:' + nonce;
const answer = kind => 'C1RES:' + nonce + ':' + kind;
const hasResultBody = (text, expected) => typeof text === 'string' && text.split('\n\n')[1] === expected;
const filename = 'a2-org-' + nonce + '.md';
const content = '# A2 organization artifact\n\nnonce=' + nonce + '\n';
const titleWrite = 'A2 WRITE child ' + nonce, titleFollow = 'A2 FOLLOW child ' + nonce;
// Fixture markers are the exact C1:<nonce>:KIND strings. WRITE is turn 1 and
// FOLLOW turn 2; the FOLLOW prompt carries the delivered WRITE answer, which the
// fixture requires.
const instrWrite = 'C1:' + nonce + ':WRITE 只执行一次固定 fixture 文件写入；完成后仅回复 ' + answer('WRITE');
const instrFollow = 'C1:' + nonce + ':FOLLOW 独立子任务，参考明确给出的结果 ' + answer('WRITE') + '；不操作文件，仅回复 ' + answer('FOLLOW');
const callA = 'a2_dispatch_write_' + nonce, callB = 'a2_dispatch_follow_' + nonce;

const report = { schema: 'openbot.a2-organization/1', ok: false, mode: appMode ? 'managed-app-fixture' : 'dev-electron-fixture',
  sourceSha256, candidate, expectedAsar, fixture: { executable: fixture, sha256: sha(fs.readFileSync(fixture)) }, RUN, profile, home, tmp,
  parentId, codexId, checks: [], launches: [], requests: [], summaryRequests: [], uiTaskTargets: {}, summary: null, dialogsSnapshot: null,
  approvals: [], dialogs: [], screenshots: [], teardowns: [], pageErrors: [],
  fixtureErrors: [], failures: [], children: [],
  limitations: ['Codex side is the owned AppServer protocol fixture (not real Codex, no provider, no login/auth, noauth home).',
    'Summary runs as a text-mode DSH task on the primary bot (chat:<primary>) through the same owned loopback; the one summary request is held to capture pending UI and carries no tools.',
    'Summary frozen facts carry child titles, botId, runRef, state and delivered text; the parent marker is intentionally absent from the frozen facts.',
    'Unknown-state negative (adapter failure path) is not exercised in this run: explicitly unresolved.',
    'The Codex file-write approval is the process-local OS dialog double (exact validation, simulated response), not an OS click.',
    'One Codex home and one Codex worker bot are used for both children (serial TaskBoard, concurrencyKey bot:<id>).',
    'No real provider, no formal installation, no LaunchServices registration, no organization/meeting/cloud acceptance.'] };
let app, page, origin, phase = 'seed', terminalFloor = 0, activeRequests = 0, codexConfig, homeDescriptor, configFile;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const save = () => fs.writeFileSync(path.join(RUN, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
const check = text => { report.checks.push(text); save(); console.log('PASS ' + text); };
async function until(fn, label, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await delay(80); }
  throw new Error('Timed out: ' + label);
}
const protocol = () => fs.existsSync(path.join(RUN, 'protocol.jsonl')) ? fs.readFileSync(path.join(RUN, 'protocol.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const events = async () => page.evaluate(() => window.__a2Events);
const botsDisk = () => JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8')).bots;

// Loopback model in the core-dsh-workloop format: exact auth, model, JSON-only,
// and a bounded request budget. Only the parent's marked request may reach it.
function jsonReply(res, message, tools = false) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ model, choices: [{ message, finish_reason: tools ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } }));
}
const dispatchCall = (id, args) => ({ role: 'assistant', content: '', tool_calls: [{ id, type: 'function',
  function: { name: 'tasks_dispatch', arguments: JSON.stringify(args) } }] });
const summaryHead = '请仅依据以下冻结的工作结果作总结。', summaryDone = 'A2_SUMMARY_DONE:' + nonce;
const summaryState = { hold: false, arrived: false, release: null };
// The single summary request: frozen facts must carry both settled child outputs and the
// request must carry no tools. When held, the pending phase stays open until UI capture.
async function summaryRequest(body, latest, res) {
  assert.equal(phase, 'summary', 'Summary model request outside the summary phase (phase ' + phase + ')');
  assert.equal(report.summaryRequests.length, 0, 'Exactly one summary model request');
  assert(!body.tools || body.tools.length === 0, 'Summary request carries no tools');
  const snapshot = JSON.parse(latest.slice(latest.indexOf('\n') + 1));
  assert(Array.isArray(snapshot) && snapshot.length === 2, 'Frozen facts carry exactly both child members');
  const byTitle = Object.fromEntries(snapshot.map(row => [row.title, row]));
  assert(hasResultBody(byTitle[titleWrite]?.delivery?.text, answer('WRITE')), 'Frozen WRITE result body');
  assert(hasResultBody(byTitle[titleFollow]?.delivery?.text, answer('FOLLOW')), 'Frozen FOLLOW result body');
  assert(snapshot.every(row => row.botId === codexId && row.state !== 'unknown' && typeof row.runRef?.runId === 'string'), 'Frozen facts are settled member rows');
  report.summaryRequests.push({ index: 1, toolsCount: (body.tools || []).length, messageCount: body.messages.length, promptChars: latest.length,
    parentMarkerInPrompt: latest.includes(parentMarker),
    members: snapshot.map(row => ({ title: row.title, botId: row.botId, state: row.state, runId: row.runRef.runId, delivered: row.delivery?.text })) });
  save();
  if (summaryState.hold) {
    summaryState.arrived = true;
    await new Promise(resolve => { summaryState.release = resolve; });
  }
  return jsonReply(res, { role: 'assistant', content: summaryDone });
}
const server = http.createServer(async (req, res) => {
  activeRequests++;
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    let raw = ''; for await (const chunk of req) { raw += chunk; assert(raw.length < 2 * 1024 * 1024); }
    const body = JSON.parse(raw);
    assert.equal(body.model, model); assert.notEqual(body.stream, true, 'Ordinary tool chat is a JSON model call');
    const latest = body.messages.filter(m => m.role === 'user').at(-1)?.content;
    assert(typeof latest === 'string', 'Model request carries a string user prompt');
    if (latest.includes(summaryHead)) return await summaryRequest(body, latest, res);
    assert(phase === 'parent', 'No model requests outside the parent journey (phase ' + phase + ')');
    assert(latest.includes(parentMarker), 'Only the parent marked run may reach the loopback');
    const names = (body.tools || []).map(t => t.function.name);
    assert(names.includes('tasks_dispatch'), 'Primary DSH receives tasks_dispatch');
    const toolMessages = body.messages.filter(m => m.role === 'tool');
    const entry = { index: report.requests.length + 1, step: toolMessages.length, toolNamesCount: names.length,
      hasTasksDispatch: true, priorToolIds: toolMessages.map(m => m.tool_call_id), startedAt: Date.now() };
    report.requests.push(entry); save();
    assert(report.requests.length <= 3, 'Bounded parent model requests (dispatch, dispatch, finish)');
    if (entry.step === 0) return jsonReply(res, dispatchCall(callA, { botId: codexId, title: titleWrite, instruction: instrWrite }), true);
    if (entry.step === 1) {
      assert.deepEqual(entry.priorToolIds, [callA], 'Second request follows the first dispatch result');
      return jsonReply(res, dispatchCall(callB, { botId: codexId, title: titleFollow, instruction: instrFollow }), true);
    }
    assert.deepEqual(entry.priorToolIds, [callA, callB], 'Final request follows both dispatch results');
    entry.finishedAt = Date.now(); save();
    return jsonReply(res, { role: 'assistant', content: finalParent });
  } catch (error) {
    report.fixtureErrors.push(error.message); save();
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    if (!res.destroyed) res.end(JSON.stringify({ error: { message: 'Owned A2 gateway rejected request' } }));
  } finally { activeRequests--; }
});

async function seed() {
  const env = { HOME: home, USERPROFILE: home, PATH: controlledPath, TMPDIR: tmp, LANG: 'en_US.UTF-8', CODEXHOME_REGISTRY: registry, CODEXHOME_PATHS: homeRoot };
  const bridge = new CodexHomeBridge({ home: profile, userHome: home, registryPath: registry, managedRoot: homeRoot, bin: homeManager, env });
  try {
    const plan = await bridge.plan({ kind: 'create', alias: 'a2fixture', label: 'A2 fixture Home' });
    assert.equal(plan.path, path.join(homeRoot, 'a2fixture')); assert(!fs.existsSync(plan.path));
    const result = await bridge.apply(plan.id);
    homeDescriptor = await bridge.resolveHome(result.homeId);
    assert.equal(homeDescriptor.path, plan.path); assert.equal(homeDescriptor.credentialStore, 'file');
    assert(!fs.existsSync(path.join(homeDescriptor.path, 'auth.json')), 'noauth home');
    configFile = path.join(homeDescriptor.path, '.core-a2-fixture.json');
    const cwd = fs.realpathSync(new Store(profile).ensureWork(codexId));
    const command = 'fixture-write ' + JSON.stringify(path.join(cwd, filename)) + ' sha256=' + sha(content);
    codexConfig = { nonce, independentTaskThreads: true, log: path.join(RUN, 'protocol.jsonl'), cwd, filename, content, contentSha256: sha(content), command,
      answers: { WRITE: answer('WRITE'), FOLLOW: answer('FOLLOW'), NEXT: answer('NEXT') }, staleText: answer('STALE_MUST_NOT_APPEAR') };
    fs.writeFileSync(configFile, JSON.stringify(codexConfig), { mode: 0o600, flag: 'wx' });
    report.codexHome = homeDescriptor; report.homeRegistryRevision = result.revision;
  } finally { await bridge.close(); }
  assert(new Config(profile).upsertProfile({ id: 'a2_owned', name: 'A2 gateway', apiKey: token, baseUrl: origin + '/v1', model }).ok);
  assert(new Config(profile).selectProfile('a2_owned').ok);
  const binding = { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: '',
    codexHomeId: homeDescriptor.id, codexHomeIdentity: homeDescriptor.identity, revision: 0, generation: 0 };
  const parent = { id: parentId, name: parentName, avatar: 'fox', color: '#5b8cff', providerId: 'a2_owned', model, harness: 'dsh',
    temperature: 0, toolsEnabled: true, containerEnabled: false, executionLocation: 'local', agent: null,
    executorBinding: { schema: 1, executorId: 'dsh', transport: null, model, revision: 0, generation: 0 }, executorState: { status: 'idle' },
    persona: 'Coordinate only with the explicit tasks in the current user request.', messages: [], files: [], skills: [], channels: {},
    memory: { profile: '', journal: [] }, createdAt: Date.now() };
  const codex = { id: codexId, name: codexName, avatar: 'orbit', color: '#4b89dc', harness: '', providerId: '', model: '', temperature: 0,
    toolsEnabled: false, containerEnabled: false, executionLocation: 'local', persona: '', messages: [], files: [], skills: [], channels: {},
    agent: { id: 'codex', name: 'Codex', transport: 'appserver', acpSupported: true, model: '', codexHomeId: homeDescriptor.id },
    executorBinding: binding, executorState: { status: 'idle' }, memory: { profile: '', journal: [] }, createdAt: Date.now() };
  assert(new Store(profile).save({ bots: [parent, codex], activeId: parentId, primaryBotId: parentId, view: 'chat', botMode: 'jarvis',
    configOpen: false, orgMinimal: true, showProgress: true, shared: { files: [], skills: [] } }).ok);
  fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }), { mode: 0o600 });
}
async function launch() {
  if (appMode) assert.equal(sha(fs.readFileSync(asar)), expectedAsar);
  const env = { HOME: home, USERPROFILE: home, PATH: controlledPath, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
    TMPDIR: tmp, LANG: 'en_US.UTF-8', OPENBOT_USERDATA: profile, CODEXHOME_REGISTRY: registry, CODEXHOME_PATHS: homeRoot,
    OPENBOT_CODEX_APP_SERVER_BIN: fixture, OPENBOT_CODEX_BIN: fixture, CODEX_C1_CONFIG: configFile,
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' };
  app = await _electron.launch({ executablePath: executable, args: appMode ? ['--use-mock-keychain'] : [source, '--use-mock-keychain'],
    cwd: source, env, timeout: 60000 });
  app.process().stdout?.on('data', () => {}); app.process().stderr?.on('data', () => {});
  const workbench = path.join(appMode ? asar : source, 'renderer/index.html');
  page = await until(async () => {
    for (const candidatePage of app.windows()) {
      if (candidatePage.isClosed()) continue;
      let url; try { url = new URL(candidatePage.url()); } catch (_) { continue; }
      if (url.protocol === 'file:' && decodeURIComponent(url.pathname) === workbench && await candidatePage.locator('#chat-input').isVisible()) return candidatePage;
    }
    return false;
  }, 'workbench with visible composer');
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => { report.pageErrors.push(error.message); save(); });
  await (await app.browserWindow(page)).evaluate(win => { win.setSize(1440, 940); win.setFocusable(false); win.showInactive(); });
  const identity = await app.evaluate(({ app }) => ({ pid: process.pid, packaged: app.isPackaged, executable: process.execPath,
    appPath: app.getAppPath(), userData: app.getPath('userData'), home: process.env.HOME, version: app.getVersion() }));
  assert.equal(identity.pid, app.process().pid); assert.equal(identity.userData, profile); assert.equal(identity.home, home);
  if (appMode) {
    assert.equal(identity.packaged, true); assert.equal(identity.appPath, asar);
    assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(executable));
    const openFiles = execFileSync('/usr/sbin/lsof', ['-p', String(identity.pid), '-Fn'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\n');
    assert(openFiles.includes('n' + asar), 'Owned main process must hold the expected ASAR open');
  } else {
    assert.equal(identity.packaged, false); assert.equal(identity.appPath, source);
  }
  const info = await page.evaluate(() => window.grokbot.info());
  identity.sourceSha256 = info.runtime?.build?.sourceSha256 ?? null;
  if (appMode) assert.equal(identity.sourceSha256, opts['--expected-source']);
  report.launches.push(identity);
  await page.evaluate(() => {
    window.__a2Events = { approvals: [], tools: [], terminal: [] };
    window.grokbot.onToolApproval(row => window.__a2Events.approvals.push(row));
    window.grokbot.onToolEvent(row => window.__a2Events.tools.push(row));
    window.grokbot.onDone(row => window.__a2Events.terminal.push({ type: 'done', ...row }));
    window.grokbot.onError(row => window.__a2Events.terminal.push({ type: 'error', ...row }));
  });
  // Exact OS dialog double for the Codex child's single approved write. A second
  // or non-matching dialog is recorded and rejected.
  await app.evaluate(({ dialog }, expected) => {
    globalThis.__a2Dialogs = [];
    dialog.showMessageBox = async (...args) => {
      const o = args.at(-1), location = [{ command: expected.command, cwd: expected.cwd,
        reason: 'Owned fixture writes one exact artifact after a single approval', grantRoot: null }];
      const detail = '执行 Bot：' + expected.botName + '\n仅允许这一次操作。拒绝后智能体会收到取消结果。\n' +
        'item/commandExecution/requestApproval\n' + JSON.stringify(location);
      const expectedRow = { title: 'OpenBot 执行权限', message: 'Codex 请求运行命令', detail, buttons: ['拒绝', '仅允许一次'], defaultId: 0, cancelId: 0 };
      const received = { title: o.title, message: o.message, detail: o.detail, buttons: o.buttons, defaultId: o.defaultId, cancelId: o.cancelId };
      const valid = JSON.stringify(received) === JSON.stringify(expectedRow) && globalThis.__a2Dialogs.length === 0;
      globalThis.__a2Dialogs.push({ ordinal: globalThis.__a2Dialogs.length + 1, valid, received, expected: expectedRow });
      return { response: valid ? 1 : 0, checkboxChecked: false };
    };
  }, { command: codexConfig.command, cwd: codexConfig.cwd, botName: codexName });
  const state = await inspect(parentId); assert.equal(state.state.status, 'idle'); assert.equal(state.busy, false);
}
async function inspect(botId) {
  const result = await page.evaluate(id => window.grokbot.inspectExecutor(id), botId);
  assert.equal(result.ok, true); return result;
}
async function capture(name) {
  const file = path.join(RUN, name + '.png'); await page.screenshot({ path: file });
  report.screenshots.push({ file, sha256: sha(fs.readFileSync(file)) }); save();
}
async function visibleAndSaved(botId, text) {
  await page.waitForFunction(({ botId, text }) => [...document.querySelectorAll('#messages .msg.bot')].some(node =>
    node.dataset.chatBotId === botId && node.getClientRects().length && node.textContent.includes(text)), { botId, text });
  return until(() => botsDisk().find(b => b.id === botId)?.messages.find(m => m.role === 'bot' && m.text.trim() === text), 'durable reply ' + text);
}
async function journey() {
  phase = 'parent'; terminalFloor = (await events()).terminal.length;
  await page.locator('#chat-input').fill(parentMarker + ' 请用 tasks_dispatch 派出两个独立子任务，派出后直接结束。');
  await page.locator('#btn-send').click();
  // Two real renderer approvals, one per dispatch, validated against the exact
  // requested Codex child and instruction.
  const expected = [{ marker: 'C1:' + nonce + ':WRITE', title: titleWrite }, { marker: 'C1:' + nonce + ':FOLLOW', title: titleFollow }];
  const approved = new Set();
  await until(async () => {
    const observed = await events();
    const failed = observed.terminal.slice(terminalFloor).find(e => e.type === 'error');
    if (failed) throw new Error('Parent composer failed: ' + failed.code + ': ' + failed.message);
    for (const approval of observed.approvals) {
      if (approved.has(approval.id)) continue;
      assert.equal(approval.name, 'tasks_dispatch'); assert.equal(approval.botId, parentId);
      const index = approved.size; assert(index < expected.length, 'No extra dispatch approval');
      assert.equal(approval.args.botId, codexId); assert.equal(approval.args.title, expected[index].title);
      assert(approval.args.instruction.includes(expected[index].marker), 'Dispatch instruction matches its fixture marker');
      const button = page.locator('[data-approval-allow="' + approval.id + '"]');
      await button.waitFor(); assert.equal(await button.getAttribute('data-approval-bot'), parentId);
      report.approvals.push({ id: approval.id, runId: approval.runId, name: approval.name, title: approval.args.title, index });
      save();
      if (index === 0) await capture('01-dispatch-approval-1');
      await button.click(); approved.add(approval.id);
    }
    return approved.size === expected.length;
  }, 'two dispatch approvals', 45000);
  const parentDone = await until(async () => {
    const observed = await events();
    return observed.terminal.slice(terminalFloor).find(e => e.type === 'done' && e.text?.trim() === finalParent);
  }, 'parent native terminal', 45000);
  await visibleAndSaved(parentId, finalParent);
  report.parent = { streamId: parentDone.streamId };
  check('DSH 主 Bot 经两次真实渲染器批准派出两个 Codex 子任务，原父运行原生完成');
  // Children: distinct tasks from the same original parent run; done with fixture output.
  const children = await until(async () => {
    const rows = (await page.evaluate(id => window.grokbot.listTasks(id), codexId)).tasks || [];
    const pick = t => rows.filter(row => row.title === t);
    const w = pick(titleWrite), f = pick(titleFollow);
    if (w.some(row => ['failed', 'canceled', 'interrupted'].includes(row.status)) || f.some(row => ['failed', 'canceled', 'interrupted'].includes(row.status))) throw new Error('Child failed');
    return w.length === 1 && f.length === 1 && w[0].status === 'done' && f[0].status === 'done' ? { write: w[0], follow: f[0] } : false;
  }, 'both child tasks done', 60000);
  assert.notEqual(children.write.id, children.follow.id);
  assert.equal(children.write.parentRunId, parentDone.streamId, 'WRITE child is scoped to the original parent run');
  assert.equal(children.follow.parentRunId, parentDone.streamId, 'FOLLOW child is scoped to the original parent run');
  report.children = [children.write, children.follow].map(task => ({ id: task.id, title: task.title, status: task.status,
    parentRunId: task.parentRunId, conversationId: task.conversationId, acceptedRunRef: task.acceptedCommand?.acceptedRunRef || null }));
  for (const task of [children.write, children.follow]) assert.equal(task.conversationId, 'chat:' + parentId, 'Child must be admitted on the primary original conversation');
  const deliveredTo = task => botsDisk().find(b => b.id === parentId).messages.filter(m => m.role === 'bot' && m.taskId === task.id);
  await until(() => deliveredTo(children.write).length > 0 && deliveredTo(children.follow).length > 0, 'child results delivered to the primary conversation', 30000);
  for (const [task, text] of [[children.write, answer('WRITE')], [children.follow, answer('FOLLOW')]]) {
    const rows = deliveredTo(task);
    assert.equal(rows.length, 1, 'Child result delivered exactly once in the original conversation: ' + JSON.stringify(rows));
    assert(hasResultBody(rows[0].text, text)); assert.equal(rows[0].id, 'msg_' + task.id); assert.equal(rows[0].taskResultSaved, true);
  }
  check('子任务结果以原始主会话唯一一条 taskResultSaved 消息交付 (chat:<primary>)');
  // Child-bot chats are not open in this view; durable disk state is the check.
  await until(() => botsDisk().find(b => b.id === codexId)?.messages.some(m => m.taskId === children.write.id && hasResultBody(m.text, answer('WRITE'))), 'WRITE child reply saved');
  await until(() => botsDisk().find(b => b.id === codexId)?.messages.some(m => m.taskId === children.follow.id && hasResultBody(m.text, answer('FOLLOW'))), 'FOLLOW child reply saved');
  const saved = botsDisk().find(b => b.id === codexId).messages.filter(m => m.role === 'bot' && m.taskId);
  assert.equal(saved.filter(m => hasResultBody(m.text, answer('WRITE')) && m.taskId === children.write.id).length, 1);
  assert.equal(saved.filter(m => hasResultBody(m.text, answer('FOLLOW')) && m.taskId === children.follow.id).length, 1);
  check('两个子任务均在同一原父运行下独立受理、完成并各自持久回复');
  // Independent TaskBoard jobs have distinct native threads; one artifact write, WRITE then FOLLOW.
  const rows = protocol(), accepted = rows.filter(r => r.event === 'turn-accepted');
  assert.deepEqual(accepted.map(r => r.kind), ['WRITE', 'FOLLOW']);
  assert.notEqual(accepted[0].threadId, accepted[1].threadId); assert.notEqual(accepted[0].turnId, accepted[1].turnId);
  assert.equal(rows.filter(r => r.event === 'file-written').length, 1);
  assert.equal(rows.filter(r => r.event === 'fixture-error' || r.event === 'forbidden-cli').length, 0);
  const onDisk = fs.readFileSync(path.join(codexConfig.cwd, filename), 'utf8');
  assert.equal(onDisk, content); assert.equal(sha(onDisk), codexConfig.contentSha256);
  const dialogs = await app.evaluate(() => globalThis.__a2Dialogs);
  report.dialogs.push(...dialogs);
  assert.equal(dialogs.length, 1, 'One native dialog expected: ' + JSON.stringify(dialogs));
  assert.equal(dialogs[0].valid, true, 'Native dialog mismatch: ' + JSON.stringify(dialogs[0]));
  report.artifact = { path: path.join(codexConfig.cwd, filename), sha256: sha(onDisk), bytes: Buffer.byteLength(onDisk),
    writerTaskId: children.write.id, threadId: accepted[0].threadId, turnIds: accepted.map(r => r.turnId) };
  report.children[1].artifact = 'read-only follow-up: no file operation (fixture has no read tool)';
  check('子任务文件 SHA 与唯一原生写入一致；两个独立任务各有原生 thread，无 CLI 降级');
  // Parent conversation delivered exactly once; no extra model requests.
  const parentRows = botsDisk().find(b => b.id === parentId).messages.filter(m => m.role === 'bot' && m.text.trim() === finalParent);
  assert.equal(parentRows.length, 1); assert.equal(report.requests.length, 3);
  assert.equal(report.fixtureErrors.length, 0);
  await capture('02-children-delivered'); check('父对话仅一次交付最终答复；父模型请求为派单、派单、结束三次，无额外请求');
  return children;
}
async function taskTargetsScreenshot(name) {
  const ui = await page.evaluate(() => { const el = document.querySelector('#composer-task-targets');
    return { present: Boolean(el), hidden: el ? el.hidden : null, text: el ? el.innerText.slice(0, 300) : null }; });
  await capture(name); report.uiTaskTargets[name] = ui; save();
  return ui;
}
async function summarizeWhenConfirmed(request) {
  const end = Date.now() + 45000;
  for (;;) {
    const result = await page.evaluate(req => window.grokbot.summarizeTasks(req), request);
    if (result.ok || result.code !== 'SUMMARY_PARENT_UNCONFIRMED' || Date.now() > end) return result;
    await delay(200);
  }
}
async function summaryJourney(children) {
  phase = 'summary';
  const request = { taskId: children.write.id, requestId: 'a2_summary_' + nonce, partial: false };
  summaryState.hold = true;
  let early = null;
  const pending = summarizeWhenConfirmed(request).then(result => (early = result), error => (early = { thrown: error.message }));
  await until(async () => {
    if (summaryState.arrived || early && early.ok !== true) return true;
    if (early?.ok) {
      const rows = (await page.evaluate(id => window.grokbot.listTasks(id), parentId)).tasks || [];
      const task = rows.find(row => row.id === early.task.id);
      if (task && ['failed', 'canceled', 'interrupted'].includes(task.status)) throw new Error('Summary failed: ' + JSON.stringify({ status: task.status, error: task.error }));
    }
    return false;
  }, 'summary model phase after admission or immediate rejection', 45000);
  assert(summaryState.arrived, 'Summary did not reach a held model phase: ' + JSON.stringify(early));
  await taskTargetsScreenshot('03-task-targets-summary-pending');
  const release = summaryState.release; summaryState.release = null; release();
  await Promise.race([pending, new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('Summary IPC did not settle')), 90000); t.unref(); })]);
  assert.equal(early?.ok, true, 'Summary request admitted: ' + JSON.stringify(early));
  assert.equal(early.duplicate, false, 'First summary admission is not a duplicate');
  assert.equal(report.summaryRequests.length, 1, 'Exactly one summary model request');
  const summaryTaskId = early.task.id, summaryRows = () => botsDisk().find(b => b.id === parentId).messages.filter(m => m.role === 'bot' && m.taskId === summaryTaskId);
  await until(() => summaryRows().some(m => hasResultBody(m.text, summaryDone)), 'summary original conversation durable result');
  await until(() => page.locator('#messages .msg.bot').filter({ hasText: summaryDone }).count(), 'summary visible result');
  assert.equal(summaryRows().filter(m => hasResultBody(m.text, summaryDone)).length, 1, 'Summary delivered exactly once in the original conversation');
  assert.equal(botsDisk().find(b => b.id === codexId).messages.some(m => hasResultBody(m.text, summaryDone)), false, 'Summary is not delivered to the child only');
  await until(async () => ((await page.evaluate(id => window.grokbot.listTasks(id), parentId)).tasks || []).find(r => r.id === summaryTaskId)?.status === 'done', 'summary task done', 30000);
  const duplicate = await page.evaluate(req => window.grokbot.summarizeTasks(req), request);
  assert.equal(duplicate.ok, true, 'Identical summarize request: ' + JSON.stringify(duplicate));
  assert.equal(duplicate.duplicate, true, 'Identical summarize request is a duplicate');
  assert.equal(duplicate.task.id, summaryTaskId); assert.deepEqual(duplicate.acceptedRunRef, early.acceptedRunRef);
  const altered = await page.evaluate(req => window.grokbot.summarizeTasks(req), { ...request, requestId: 'a2_summary_alt_' + nonce });
  assert.equal(altered.ok, false, 'Altered requestId must not admit a second summary: ' + JSON.stringify(altered));
  assert.equal(altered.code, 'SUMMARY_ALREADY_ADMITTED', 'Altered requestId rejected by the frozen cohort: ' + JSON.stringify(altered));
  assert.equal(report.summaryRequests.length, 1, 'Duplicate and altered summary requests spend no model request');
  report.summary = { status: 'executed', requestId: request.requestId, taskId: summaryTaskId, acceptedRunRef: early.acceptedRunRef,
    modelRequests: report.summaryRequests.length, duplicate: { duplicate: duplicate.duplicate, sameTaskId: duplicate.task.id === summaryTaskId },
    alteredCode: altered.code, deliveredOnce: true, reply: summaryDone };
  check('总结经原生 IPC 仅一次受理：冻结事实含两子结果、无工具、重复请求同 id 复用、换 id 被冻结 cohort 拒绝、回复唯一交付原会话');
  await taskTargetsScreenshot('04-task-targets-summary-done');
}
async function close() {
  if (!app) return;
  const closing = app, child = closing.process(), entry = { pid: child.pid, graceful: false, processSignalSent: false };
  report.teardowns.push(entry);
  const exited = new Promise(resolve => child.exitCode !== null || child.signalCode !== null
    ? resolve({ code: child.exitCode, signal: child.signalCode }) : child.once('exit', (code, signal) => resolve({ code, signal })));
  const file = path.join(RUN, 'quit-' + child.pid + '.jsonl');
  try {
    assert.equal(require('playwright-core/package.json').version, '1.62.1');
    const impl = closing._connection?.toImpl?.(closing), nodeSocket = impl?._nodeConnection?._transport?._ws;
    const browserSocket = impl?._browserContext?._browser?._connection?._transport?._ws;
    assert.equal(typeof nodeSocket?.terminate, 'function'); assert.equal(typeof browserSocket?.terminate, 'function');
    await closing.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) =>
        fs.appendFileSync(file, JSON.stringify({ event, code: code ?? null, at: Date.now() }) + '\n'));
      setTimeout(() => { inspector.close(); app.quit(); }, 500);
    }, file);
    nodeSocket.terminate();
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row => row.event === 'quit'), 'actual quit event');
    browserSocket.terminate();
    let timer; entry.exit = await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Owned app did not quit')), 45000); timer.unref(); })]).finally(() => clearTimeout(timer));
    assert.deepEqual(entry.exit, { code: 0, signal: null });
    entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const name of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === name));
    entry.graceful = true; await closing.close();
  } catch (error) {
    entry.failure = error.message;
    if (child.exitCode === null && child.signalCode === null) { entry.processSignalSent = true; child.kill('SIGKILL'); entry.failureCleanup = await exited; }
    throw error;
  } finally { app = null; page = null; save(); }
}

(async () => {
  console.log('EVIDENCE ' + RUN); save();
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    origin = 'http://127.0.0.1:' + server.address().port;
    await seed(); await launch(); check('隔离 profile、noauth 固定 Codex Home、DSH 主 Bot 与运行身份一致');
    const children = await journey(); await summaryJourney(children);
    // Reopen: zero native prompts, no replay, delivery and both tasks remain.
    const before = { requests: report.requests.length, summaries: report.summaryRequests.length, accepted: protocol().filter(r => r.event === 'turn-accepted').length };
    phase = 'reopen'; await close(); await launch();
    await visibleAndSaved(parentId, finalParent);
    await until(() => botsDisk().find(b => b.id === codexId)?.messages.some(m => hasResultBody(m.text, answer('FOLLOW'))), 'FOLLOW reply persisted after reopen');
    await delay(1500);
    assert.equal(report.requests.length, before.requests); assert.equal(protocol().filter(r => r.event === 'turn-accepted').length, before.accepted);
    assert.equal(report.summaryRequests.length, before.summaries);
    assert.equal(botsDisk().find(b => b.id === parentId).messages.filter(m => m.role === 'bot' && hasResultBody(m.text, summaryDone)).length, 1, 'Summary still delivered once after reopen');
    const reopened = await app.evaluate(() => globalThis.__a2Dialogs?.length ?? 0);
    assert.equal(reopened, 0); await capture('04-reopened'); check('正常 quit/reopen：交付去重、无原生提示、无重放');
    await close(); phase = 'closed';
    await until(() => activeRequests === 0, 'all owned model requests settled', 15000);
    server.closeIdleConnections(); await new Promise(resolve => server.close(resolve));
    report.protocol = protocol();
    report.fixtureProcesses = [...new Set(report.protocol.filter(r => ['version', 'spawn'].includes(r.event)).map(r => r.pid))]
      .map(pid => { try { process.kill(pid, 0); return { pid, alive: true }; } catch (error) { if (error.code !== 'ESRCH') throw error; return { pid, alive: false }; } });
    assert(report.fixtureProcesses.every(row => !row.alive), 'Owned fixture processes retired');
    assert.equal(report.pageErrors.length, 0); assert.equal(report.fixtureErrors.length, 0);
    if (appMode) assert.equal(sha(fs.readFileSync(asar)), expectedAsar);
    report.ok = true;
  } catch (error) {
    report.failures.push({ message: error.message, stack: error.stack });
    if (app) report.dialogsSnapshot = await app.evaluate(() => globalThis.__a2Dialogs ?? []).catch(error => ['evaluate failed: ' + error.message]);
    if (page) await capture('failure').catch(() => {});
  } finally {
    summaryState.release?.();
    if (app) try { await close(); } catch (error) { report.failures.push({ phase: 'cleanup', message: error.message }); report.ok = false; }
    if (server.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    report.protocol = protocol(); save();
    console.log(JSON.stringify({ ok: report.ok, report: path.join(RUN, 'report.json'), checks: report.checks.length, failures: report.failures.map(f => f.message) }));
    process.exitCode = report.ok ? 0 : 1;
  }
})();
