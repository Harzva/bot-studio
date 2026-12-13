#!/usr/bin/env node
'use strict';

// A2 engineering-journey driver on the owned Codex App Server FIXTURE.
// Default: dev Electron from this source tree. With --app: only a managed
// build-only candidate under /Volumes/SanDisk/OpenBot/build-runs (never the
// formal /Users/mac/Applications install). Never runs a real model.
// node test/a2-workspace-workloop.e2e.cjs [--app <candidate.app> --expected-asar <sha256>]
//   --expected-source <sha256> --fixture --output <absolute fresh dir>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { CodexHomeBridge } = require('../src/codexhome-bridge');

const sourceRoot = fs.realpathSync(path.join(__dirname, '..'));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const args = process.argv.slice(2), options = {};
for (let i = 0; i < args.length; i++) {
  const key = args[i];
  assert(['--app', '--expected-asar', '--expected-source', '--fixture', '--output'].includes(key) && !Object.hasOwn(options, key), 'Unknown or duplicate option: ' + key);
  if (key === '--fixture') options[key] = true;
  else { assert(args[i + 1] && !args[i + 1].startsWith('--'), 'Missing value for ' + key); options[key] = args[++i]; }
}
assert.equal(options['--fixture'], true, 'Only the owned --fixture mode is implemented; real model runs are not authorized here');
assert.match(options['--expected-source'] || '', /^[a-f0-9]{64}$/, 'Explicit --expected-source (64 hex) is required');
const packaged = options['--app'] !== undefined;
let candidate = null, asar = null, executable = null;
if (packaged) {
  assert.match(options['--expected-asar'] || '', /^[a-f0-9]{64}$/, 'Explicit --expected-asar is required with --app');
  candidate = fs.realpathSync(options['--app']);
  assert.match(candidate, /^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[\w-]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/, 'Only managed build-only candidates are accepted');
  assert.notEqual(candidate, path.join(os.homedir(), 'Applications', 'OpenBot.app'));
  asar = path.join(candidate, 'Contents/Resources/app.asar');
  executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  assert.equal(sha(fs.readFileSync(asar)), options['--expected-asar'], 'ASAR digest mismatch');
}
const expectedSource = options['--expected-source'];
// Output: absolute, fresh, under the owned execution root or the wrapper tmp root.
const outputArg = options['--output'];
assert(outputArg && path.isAbsolute(outputArg), 'Explicit absolute --output is required');
const allowedRoots = ['/Volumes/SanDisk/OpenBot/upgrade-execution-20261112-01a1ce33',
  '/Volumes/T7/Builds/codex-subscriptions/codexma-20261112T144154Z-fb4799c1/tmp'];
const output = path.resolve(outputArg);
assert(allowedRoots.some(root => output.startsWith(root + path.sep)), 'Output must be under an owned execution root');
assert(!fs.existsSync(output), 'Output must be a fresh directory');

// Source digest: refuse to fingerprint while stray legacy scratch remains in src/.
// Root is relocating these into the run directory; do not call fingerprint() on them.
for (const stray of ['src/.runtime-lock-repair', 'src/evidence']) {
  assert(!fs.existsSync(path.join(sourceRoot, stray)), 'Stray legacy scratch present (' + stray + '); wait for root relocation before source fingerprint');
}
const { fingerprint } = require('../src/build-fingerprint');
assert.equal(fingerprint().sourceSha256, expectedSource, 'Source tree digest mismatch');

fs.mkdirSync(output, { mode: 0o700 });
const evidence = output, profile = path.join(output, 'profile'), home = path.join(output, 'home');
const scratch = path.join(output, 'tmp'), workDir = path.join(output, 'workspace-root');
for (const dir of [profile, home, scratch, workDir]) fs.mkdirSync(dir, { mode: 0o700 });
const registry = path.join(home, '.codexhome', 'registry.json'), homeRoot = profile + '.codex-homes';
const fixture = fs.realpathSync(path.join(__dirname, 'fixtures/core-codex-app-server.cjs'));
const homeManager = fs.realpathSync(path.join(sourceRoot, 'vendor/codexhome-manager/bin/darwin-arm64/codexhome'));
fs.accessSync(fixture, fs.constants.X_OK); fs.accessSync(homeManager, fs.constants.X_OK);
const fixtureSha = sha(fs.readFileSync(fixture)), homeManagerSha = sha(fs.readFileSync(homeManager));
const ownedBin = path.join(output, 'bin'); fs.mkdirSync(ownedBin, { mode: 0o700 });
fs.symlinkSync(fixture, path.join(ownedBin, 'codex'));
const controlledPath = [ownedBin, path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
const nonce = crypto.randomBytes(6).toString('hex'), botId = 'a2_codex_' + nonce, botName = 'A2 Codex fixture ' + nonce;
const filename = 'a2-artifact-' + nonce + '.md';
const content = '# A2 fixture artifact\n\nnonce=' + nonce + '\n';
const store = new Store(profile);
const cwd = fs.realpathSync(workDir);
const command = 'fixture-write ' + JSON.stringify(path.join(cwd, filename)) + ' sha256=' + sha(content);
const fixtureConfig = { nonce, log: path.join(output, 'protocol.jsonl'), cwd, filename, content, contentSha256: sha(content), command,
  answers: { WRITE: 'A2RES:' + nonce + ':WRITE', FOLLOW: 'A2RES:' + nonce + ':FOLLOW', NEXT: 'A2RES:' + nonce + ':NEXT' },
  staleText: 'A2RES:' + nonce + ':STALE_MUST_NOT_APPEAR' };
const marker = kind => 'C1:' + nonce + ':' + kind; // fixture routing markers (exact contract)
const report = { schema: 'openbot.a2-workspace-workloop/1', ok: false, mode: packaged ? 'packaged-candidate-fixture' : 'dev-electron-fixture',
  expectedSource, candidate, expectedAsar: packaged ? options['--expected-asar'] : null, fixture: { executable: fixture, sha256: fixtureSha },
  homeManager: { executable: homeManager, sha256: homeManagerSha }, output, profile, home, scratch, workDir, botId,
  checks: [], launches: [], screenshots: [], teardowns: [], pageErrors: [], failures: [], protocol: [], steps: [],
  limitations: ['Owned Codex App Server protocol fixture, not real Codex and not a provider inference.',
    'Native approval dialog and folder picker answers are process-local doubles that verify exact command/cwd; the OS dialog click is not exercised.',
    'Engineering actions (project/root/task/delegate/send/cancel) use the public unifiedWorkspace bridge; ordinary chat composer is a separate C1 journey.',
    'No real login, real model, organization/multi-task scenario, formal installation or LaunchServices registration.'] };
let app, page, phase = 'seed', terminalFloor = 0, homeDescriptor, configFile, ids = {};
const save = () => fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
const check = text => { report.checks.push(text); save(); console.log('PASS ' + text); };
const step = (name, data = {}) => { report.steps.push({ name, at: Date.now(), ...data }); save(); };
const protocol = () => fs.existsSync(fixtureConfig.log) ? fs.readFileSync(fixtureConfig.log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const countEvents = (rows, event) => rows.filter(row => row.event === event).length;
async function until(fn, label, timeout = 45000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await fn(); if (value) return value; await delay(100); }
  throw new Error('Timed out after ' + timeout + 'ms: ' + label);
}
async function seed() {
  const env = { HOME: home, USERPROFILE: home, PATH: controlledPath, TMPDIR: scratch, LANG: 'en_US.UTF-8', CODEXHOME_REGISTRY: registry, CODEXHOME_PATHS: homeRoot };
  const bridge = new CodexHomeBridge({ home: profile, userHome: home, registryPath: registry, managedRoot: homeRoot, bin: homeManager, env });
  try {
    const plan = await bridge.plan({ kind: 'create', alias: 'a2fixture', label: 'A2 fixture Home' });
    assert.equal(plan.path, path.join(homeRoot, 'a2fixture')); assert(!fs.existsSync(plan.path));
    const result = await bridge.apply(plan.id);
    homeDescriptor = await bridge.resolveHome(result.homeId);
    assert.equal(homeDescriptor.credentialStore, 'file'); assert(!fs.existsSync(path.join(homeDescriptor.path, 'auth.json')));
    configFile = path.join(homeDescriptor.path, '.core-codex-fixture.json');
    fs.writeFileSync(configFile, JSON.stringify(fixtureConfig), { mode: 0o600, flag: 'wx' });
    report.codexHome = homeDescriptor;
  } finally { await bridge.close(); }
  const binding = { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: '', codexHomeId: homeDescriptor.id,
    codexHomeIdentity: homeDescriptor.identity, revision: 0, generation: 0 };
  const bot = { id: botId, name: botName, avatar: 'orbit', color: '#4b89dc', harness: '', providerId: '', model: '', temperature: 0,
    toolsEnabled: false, containerEnabled: false, executionLocation: 'local',
    agent: { id: 'codex', name: 'Codex', transport: 'appserver', acpSupported: true, model: '', codexHomeId: homeDescriptor.id },
    executorBinding: binding, executorState: { status: 'idle' }, persona: '', messages: [], files: [], skills: [], channels: {},
    memory: { profile: '', journal: [] }, createdAt: Date.now() };
  assert.equal(store.save({ bots: [bot], activeId: botId, primaryBotId: botId, view: 'chat', botMode: 'all', configOpen: false,
    orgMinimal: false, showProgress: true, shared: { files: [], skills: [] } }).ok, true);
  fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }), { mode: 0o600 });
}
async function launch() {
  if (packaged) assert.equal(sha(fs.readFileSync(asar)), options['--expected-asar']);
  assert.equal(sha(fs.readFileSync(fixture)), fixtureSha);
  const env = { HOME: home, USERPROFILE: home, PATH: controlledPath, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
    TMPDIR: scratch, LANG: 'en_US.UTF-8', OPENBOT_USERDATA: profile, CODEXHOME_REGISTRY: registry, CODEXHOME_PATHS: homeRoot,
    OPENBOT_CODEX_APP_SERVER_BIN: fixture, OPENBOT_CODEX_BIN: fixture, CODEX_C1_CONFIG: configFile,
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' };
  app = await _electron.launch({ executablePath: packaged ? executable : require('electron'), args: packaged ? ['--use-mock-keychain'] : [sourceRoot, '--use-mock-keychain'],
    cwd: sourceRoot, env, timeout: 90000 });
  const child = app.process(); report.launches.push({ spawnedPid: child.pid, mode: report.mode });
  child.stdout?.on('data', () => {}); child.stderr?.on('data', () => {});
  const appRoot = packaged ? asar : sourceRoot, workbench = path.join(appRoot, 'renderer/index.html');
  page = await until(async () => {
    for (const candidatePage of app.windows()) {
      if (candidatePage.isClosed()) continue;
      let url; try { url = new URL(candidatePage.url()); } catch (_) { continue; }
      if (url.protocol === 'file:' && decodeURIComponent(url.pathname) === workbench && await candidatePage.locator('#chat-input').isVisible().catch(() => false)) return candidatePage;
    }
    return false;
  }, 'workbench window');
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => { report.pageErrors.push(error.message); save(); });
  const identity = await app.evaluate(({ app }) => ({ pid: process.pid, packaged: app.isPackaged, executable: process.execPath,
    appPath: app.getAppPath(), userData: app.getPath('userData'), home: process.env.HOME, version: app.getVersion() }));
  assert.equal(identity.pid, child.pid); assert.equal(identity.packaged, packaged);
  assert.equal(identity.userData, profile); assert.equal(identity.home, home); assert.equal(identity.appPath, appRoot);
  if (packaged) {
    assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(executable));
    const open = execFileSync('/usr/sbin/lsof', ['-p', String(child.pid), '-Fn'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\n');
    assert(open.includes('n' + asar), 'Main process must hold the expected ASAR open');
    identity.actualOpenAsar = asar;
  }
  const info = await page.evaluate(() => window.grokbot.info());
  identity.sourceSha256 = info.runtime.build.sourceSha256; assert.equal(identity.sourceSha256, expectedSource);
  Object.assign(report.launches.at(-1), identity);
  await page.evaluate(() => {
    window.__a2Events = { terminal: [] };
    window.grokbot.onDone(row => window.__a2Events.terminal.push({ type: 'done', ...row }));
    window.grokbot.onError(row => window.__a2Events.terminal.push({ type: 'error', ...row }));
  });
  // Only native dialogs are answered: exact approval (command/cwd/title) and the folder picker for the owned root.
  await app.evaluate(({ dialog }, expected) => {
    globalThis.__a2Dialogs = [];
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [expected.cwd] });
    dialog.showMessageBox = async (...args) => {
      const o = args.at(-1), location = [{ command: expected.command, cwd: expected.cwd, reason: 'Owned fixture writes one exact artifact after a single approval', grantRoot: null }];
      const detail = '执行 Bot：' + expected.botName + '\n仅允许这一次操作。拒绝后智能体会收到取消结果。\n' +
        'item/commandExecution/requestApproval\n' + JSON.stringify(location);
      const valid = o.title === 'OpenBot 执行权限' && o.message === 'Codex 请求运行命令' && o.detail === detail &&
        JSON.stringify(o.buttons) === JSON.stringify(['拒绝', '仅允许一次']) && o.defaultId === 0 && o.cancelId === 0 && globalThis.__a2Dialogs.length === 0;
      globalThis.__a2Dialogs.push({ title: o.title, message: o.message, detail: o.detail, buttons: o.buttons, valid });
      return { response: valid ? 1 : 0, checkboxChecked: false };
    };
  }, { command, cwd, botName });
  check('Launched ' + report.mode + ' with managed identity, canonical userData and fixture-only Codex binding');
}
const bridge = async (method, input) => {
  const result = await page.evaluate(async ({ method, input }) => window.grokbot[method](input), { method, input: { spaceId: 'personal', scopeRevision: 1, ...input } });
  assert.notEqual(result?.ok, false, JSON.stringify(result)); return result;
};
const command_ = (action, input) => bridge('unifiedWorkspaceCommand', { action, operationId: action + ':a2:' + nonce + ':' + (input.tag || ''), ...stripTag(input) });
const stripTag = input => { const { tag, ...rest } = input; return rest; };
const ref = entity => ({ type: entity.type, id: entity.id });
const detail = entity => bridge('unifiedWorkspaceDetail', { ref: ref(entity) });
const inspect = () => page.evaluate(id => window.grokbot.inspectExecutor(id), botId).then(result => { assert.equal(result.ok, true); return result; });
function session() {
  const index = JSON.parse(fs.readFileSync(path.join(profile, 'codex-home-sessions', 'codex-home-sessions.json'), 'utf8'));
  const rows = Object.values(index.sessions).filter(row => row.botId === botId); assert.equal(rows.length, 1); return rows[0];
}
async function capture(name) {
  const file = path.join(output, name + '.png'); await page.screenshot({ path: file });
  report.screenshots.push({ file, sha256: sha(fs.readFileSync(file)) }); save();
}
// Engineering action via the public bridge. `operationId` is fixed per kind so a
// replay can be checked for duplicate handling; the receipt is the returned run id.
async function runTurn(kind, thread, text, rootId) {
  phase = kind; terminalFloor = (await page.evaluate(() => window.__a2Events.terminal.length));
  const started = await command_('sendThread', { threadId: thread.id, text: marker(kind) + ' ' + text, rootId, tag: 'send-' + kind });
  step('sent-' + kind, { runId: started.runId, operationId: 'sendThread:a2:' + nonce + ':send-' + kind, threadId: thread.id });
  return started;
}
async function waitRun(runId, label, terminalStatuses = ['done']) {
  return until(async () => {
    const row = await bridge('unifiedWorkspaceDetail', { ref: { type: 'Run', id: runId } });
    if (terminalStatuses.includes(row.entity.status)) return row;
    if (['failed', 'error', 'needs_review'].includes(row.entity.status)) throw new Error(label + ' failed: ' + JSON.stringify(row.entity));
    return false;
  }, label);
}
async function journey() {
  // Project, owned root, task and delegated Codex thread; all through the public bridge.
  const state = await bridge('unifiedWorkspaceState', {});
  const botRef = ref(state.bots.find(item => item.botId === botId));
  const project = (await command_('createProject', { name: 'A2 engineering journey', description: 'Fixture-owned engineering journey', tag: 'project' })).entity;
  const root = (await bridge('unifiedWorkspaceBindRoot', { operationId: 'a2-root:' + nonce, projectId: project.id })).entity;
  const task = (await command_('createTask', { ownerBotRef: botRef, primaryProjectId: project.id, tag: 'task',
    goal: 'Write one fixture artifact, follow up, hold and stop, then continue on the same thread.', acceptanceCriteria: 'One owned file; same thread; clean stop.' })).entity;
  await command_('relate', { subjectRef: botRef, predicate: 'bot_owns_project', objectRef: ref(project), tag: 'rel-project' });
  await command_('relate', { subjectRef: botRef, predicate: 'bot_owns_root', objectRef: ref(root), tag: 'rel-root' });
  const delegated = await command_('delegateTask', { taskId: task.id, assigneeBotRef: botRef, goal: 'Fixture engineering turns', tag: 'delegate' });
  const thread = delegated.thread;
  Object.assign(ids, { projectId: project.id, rootId: root.id, taskId: task.id, threadId: thread.id });
  // 1. WRITE: native approval -> fixture writes exact artifact -> persisted reply.
  const write = await runTurn('WRITE', thread, 'approve and write the single artifact', root.id);
  const writeRun = await waitRun(write.runId, 'WRITE run done');
  await until(async () => (await inspect()).state.status === 'idle', 'executor idle after WRITE');
  const dialogs = await app.evaluate(() => globalThis.__a2Dialogs); assert.equal(dialogs.length, 1); assert.equal(dialogs[0].valid, true);
  const written = protocol().filter(row => row.event === 'file-written'); assert.equal(written.length, 1);
  assert.equal(fs.readFileSync(path.join(cwd, filename), 'utf8'), content);
  report.artifact = { path: path.join(cwd, filename), sha256: sha(content), runId: write.runId, threadId: written[0].threadId, turnId: written[0].turnId };
  assert.equal(session().nativeSessionId, written[0].threadId);
  await capture('01-written'); check('Public engineering run wrote the owned artifact through one exact native approval');
  // 2. FOLLOW: same native thread, distinct turn.
  const writeMessages = (await detail({ type: 'Thread', id: thread.id })).messages;
  const delivered = writeMessages.filter(message => message.id === writeRun.entity.outputMessageId && message.runId === write.runId && message.role === 'bot');
  assert.equal(delivered.length, 1); assert.equal(delivered[0].text, fixtureConfig.answers.WRITE);
  // Engineering resumes the native thread instead of replaying the transcript.
  // The user's follow-up explicitly quotes the result just read from that thread.
  const follow = await runTurn('FOLLOW', thread, 'follow up on ' + delivered[0].text + ' without file operation', root.id);
  await waitRun(follow.runId, 'FOLLOW run done');
  const followRow = protocol().find(row => row.event === 'turn-accepted' && row.kind === 'FOLLOW');
  assert.equal(followRow.threadId, written[0].threadId); assert.notEqual(followRow.turnId, written[0].turnId);
  check('Follow-up reused the same native thread through a distinct turn');
  // 3. HOLD then stop via the original command's receipt (runId from sendThread).
  const hold = await runTurn('HOLD', thread, 'hold until stopped', root.id);
  const heldTurn = await until(() => protocol().find(row => row.event === 'turn-accepted' && row.kind === 'HOLD'), 'fixture accepted HOLD');
  const running = await bridge('unifiedWorkspaceDetail', { ref: { type: 'Run', id: hold.runId } });
  assert.equal(running.entity.status, 'running');
  await capture('02-running');
  await command_('cancelRun', { runId: hold.runId, receiptId: 'sendThread:a2:' + nonce + ':send-HOLD', tag: 'cancel-hold' });
  await until(() => protocol().find(row => row.event === 'terminal' && row.turnId === heldTurn.turnId && row.status === 'interrupted'), 'native interrupted terminal');
  await until(async () => { const s = await inspect(); return !s.busy && s.state.status === 'idle' && session().status === 'idle'; }, 'matched native cleanup');
  const stopped = await waitRun(hold.runId, 'HOLD run cancelled', ['canceled']);
  report.stop = { runId: hold.runId, threadId: heldTurn.threadId, turnId: heldTurn.turnId, runStatus: stopped.entity.status };
  check('Stop by original command receipt reached native interrupted terminal; owner released');
  // 4. Cross-scope and duplicate-operation checks fail closed without a second run.
  const before = protocol();
  const crossScope = await page.evaluate(async runId => window.grokbot.unifiedWorkspaceDetail({ spaceId: 'other-space', scopeRevision: 1, ref: { type: 'Run', id: runId } }).then(r => ({ ok: r?.ok !== false }), e => ({ ok: false, message: e.message })), write.runId);
  assert.equal(crossScope.ok, false, 'cross-scope detail must fail closed');
  const dup = await page.evaluate(async ({ threadId, rootId, text, opId }) => window.grokbot.unifiedWorkspaceCommand({ spaceId: 'personal', scopeRevision: 1,
    action: 'sendThread', operationId: opId, threadId, rootId, text }).then(r => ({ ok: r?.ok !== false, r }), e => ({ ok: false, message: e.message })),
    { threadId: thread.id, rootId: root.id, text: 'DIFFERENT PAYLOAD', opId: 'sendThread:a2:' + nonce + ':send-WRITE' });
  assert.equal(dup.ok, false, 'reused operation with different payload must fail closed');
  await delay(800);
  assert.equal(countEvents(protocol(), 'turn-accepted'), countEvents(before, 'turn-accepted'));
  report.negative = { crossScopeFailClosed: true, duplicateOperationFailClosed: true, newTurnsAfterNegative: 0 };
  check('Cross-scope read and reused-operation replay failed closed with no second run');
  // 5. NEXT after matched cleanup on the same thread.
  const next = await runTurn('NEXT', thread, 'continue after stop', root.id);
  await waitRun(next.runId, 'NEXT run done');
  const late = protocol().find(row => row.event === 'late-old-turn');
  if (late) { assert.equal(late.threadId, heldTurn.threadId); assert.notEqual(late.currentTurnId, late.turnId); }
  const disk = fs.readFileSync(path.join(profile, 'bots.json'), 'utf8'); assert(!disk.includes(fixtureConfig.staleText));
  check('Next run on same thread completed; stale old-turn text not persisted');
  await capture('03-next');
  report.refs = { projectId: project.id, taskId: task.id, rootId: root.id, threadId: thread.id, runs: [write.runId, follow.runId, hold.runId, next.runId] };
  report.before = { project: await detail(project), task: await detail(task), writeRun: writeRun.entity, thread: await detail({ type: "Thread", id: thread.id }) };
}
async function reopenProof() {
  const rows = protocol(), accepted = countEvents(rows, 'turn-accepted'), requests = rows.filter(row => row.event === 'request').length;
  const sha0 = sha(fs.readFileSync(path.join(cwd, filename)));
  await launch();
  const project = await detail({ type: 'Project', id: ids.projectId }), run = await detail({ type: 'Run', id: report.refs.runs[0] });
  assert.equal(project.entity.id, ids.projectId); assert.equal(run.entity.id, report.refs.runs[0]);
  assert.equal(run.entity.threadId, ids.threadId); assert.equal(session().nativeSessionId, report.artifact.threadId);
  assert.equal(sha(fs.readFileSync(path.join(cwd, filename))), sha0); assert.equal(sha0, report.artifact.sha256);
  await delay(1500);
  assert.equal(countEvents(protocol(), 'turn-accepted'), accepted); assert.equal(protocol().filter(row => row.event === 'request').length, requests);
  report.reopen = { runRef: run.entity.id, threadId: ids.threadId, artifactSha256: sha0, newTurns: 0, newRequests: 0 };
  await capture('04-reopened'); check('Quit/reopen kept the same SQLite Run/Thread refs, file hash and zero new protocol calls');
}
async function close() {
  if (!app) return;
  const closing = app, child = closing.process(), entry = { pid: child.pid, graceful: false, processSignalSent: false };
  report.teardowns.push(entry);
  const exited = new Promise(resolve => child.exitCode !== null || child.signalCode !== null
    ? resolve({ code: child.exitCode, signal: child.signalCode }) : child.once('exit', (code, signal) => resolve({ code, signal })));
  const file = path.join(output, 'quit-' + child.pid + '.jsonl');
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
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('"quit"'), 'actual quit event');
    browserSocket.terminate();
    let timer; entry.exit = await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Owned app did not quit')), 45000); timer.unref(); })]).finally(() => clearTimeout(timer));
    assert.deepEqual(entry.exit, { code: 0, signal: null });
    entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const name of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === name));
    entry.graceful = true; await closing.close();
  } catch (error) {
    entry.failure = error.message;
    // Only the exact PID spawned by this driver, and only after a failed normal exit.
    if (child.exitCode === null && child.signalCode === null) { entry.processSignalSent = true; child.kill('SIGKILL'); entry.failureCleanup = await exited; }
    throw error;
  } finally { app = null; page = null; save(); }
}
(async () => {
  console.log('EVIDENCE ' + output); save();
  try {
    await seed(); await launch();
    await journey();
    await close();
    await reopenProof();
    await close();
    const all = protocol();
    assert.equal(countEvents(all, 'fixture-error'), 0); assert.equal(countEvents(all, 'forbidden-cli'), 0);
    assert.equal(all.filter(row => row.event === 'request' && row.method === 'thread/start').length, 1);
    assert.equal(countEvents(all, 'turn-accepted'), 4);
    report.protocol = all;
    report.fixtureProcesses = [...new Set(all.filter(row => ['version', 'spawn'].includes(row.event)).map(row => row.pid))]
      .map(pid => { try { process.kill(pid, 0); return { pid, alive: true }; } catch (error) { if (error.code !== 'ESRCH') throw error; return { pid, alive: false }; } });
    assert(report.fixtureProcesses.every(row => !row.alive), 'Owned fixture processes must be retired after normal quit');
    assert.equal(report.pageErrors.length, 0);
    assert.equal(sha(fs.readFileSync(path.join(cwd, filename))), report.artifact.sha256);
    if (packaged) assert.equal(sha(fs.readFileSync(asar)), options['--expected-asar']);
    report.ok = true;
  } catch (error) {
    report.failures.push({ phase, message: error.message, stack: error.stack });
    if (page) await capture('failure').catch(() => {});
  } finally {
    if (app) try { await close(); } catch (error) { report.failures.push({ phase: 'cleanup', message: error.message }); report.ok = false; }
    report.protocol = protocol(); save();
    console.log(JSON.stringify({ ok: report.ok, report: path.join(output, 'report.json'), checks: report.checks.length, failures: report.failures.map(row => row.message) }));
    process.exitCode = report.ok ? 0 : 1;
  }
})();
