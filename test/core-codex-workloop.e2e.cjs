#!/usr/bin/env node
'use strict';

// Owned fixture, packaged ordinary-composer journey. No product runtime is
// substituted; only the native OS approval dialog is answered by the driver.
// node test/core-codex-workloop.e2e.cjs --app <managed.app> \
//   --expected-asar <sha256> --expected-source <sha256> --fixture
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { CodexHomeBridge } = require('../src/codexhome-bridge');
const { fingerprint } = require('../src/build-fingerprint');

const source = fs.realpathSync(path.join(__dirname, '..'));
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i++) {
  const key = args[i];
  assert(['--app', '--expected-asar', '--expected-source', '--fixture'].includes(key) && !Object.hasOwn(options, key), 'Unknown or duplicate option: ' + key);
  if (key === '--fixture') options[key] = true;
  else { assert(args[i + 1] && !args[i + 1].startsWith('--'), 'Missing value for ' + key); options[key] = args[++i]; }
}
assert.equal(options['--fixture'], true, 'Only the explicit --fixture mode is implemented; real Codex requires separate authorization and validation');
assert(options['--app'] && options['--expected-asar'] && options['--expected-source'], 'Explicit --app, --expected-asar and --expected-source are required');
const candidate = fs.realpathSync(options['--app']);
assert.match(candidate, /^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[\w-]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/);
const expectedAsar = options['--expected-asar'], expectedSource = options['--expected-source'];
assert.match(expectedAsar, /^[a-f0-9]{64}$/); assert.match(expectedSource, /^[a-f0-9]{64}$/);
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const asar = path.join(candidate, 'Contents/Resources/app.asar');
const executable = path.join(candidate, 'Contents/MacOS/OpenBot');
assert.equal(sha(fs.readFileSync(asar)), expectedAsar, 'ASAR digest mismatch');
assert.equal(fingerprint().sourceSha256, expectedSource, 'Source tree digest mismatch');
const volume = execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/SanDisk']);
const volumeField = field => execFileSync('/usr/bin/plutil', ['-extract', field, 'raw', '-o', '-', '-'], { input: volume, encoding: 'utf8' }).trim();
assert.equal(volumeField('VolumeUUID'), 'D7B5671D-0661-4446-8AEF-08F7345F662B');
assert.equal(volumeField('FilesystemType'), 'apfs'); assert.equal(volumeField('MountPoint'), '/Volumes/SanDisk');
fs.accessSync('/Volumes/SanDisk', fs.constants.W_OK);
const space = fs.statfsSync('/Volumes/SanDisk'); assert(space.bavail * space.bsize >= 10 * 1024 ** 3);
const runRoot = '/Volumes/SanDisk/OpenBot/upgrade-execution-20261112-01a1ce33';
const evidenceRoot = path.join(runRoot, 'evidence'), scratchRoot = path.join(runRoot, 'tmp');
assert.equal(fs.realpathSync(evidenceRoot), evidenceRoot); assert.equal(fs.realpathSync(scratchRoot), scratchRoot);
assert.equal(fs.realpathSync(process.env.TMPDIR || ''), scratchRoot, 'Set TMPDIR to the owned execution tmp root');
const output = fs.mkdtempSync(path.join(evidenceRoot, 'codex-c1-')); fs.chmodSync(output, 0o700);
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'codex-c1-'));
const profile = path.join(output, 'profile'), home = path.join(output, 'home');
for (const dir of [profile, home]) fs.mkdirSync(dir, { mode: 0o700 });
const registry = path.join(home, '.codexhome', 'registry.json'), homeRoot = profile + '.codex-homes';
const fixture = fs.realpathSync(path.join(__dirname, 'fixtures/core-codex-app-server.cjs'));
const homeManager = fs.realpathSync(path.join(source, 'vendor/codexhome-manager/bin/darwin-arm64/codexhome'));
fs.accessSync(fixture, fs.constants.X_OK); fs.accessSync(homeManager, fs.constants.X_OK);
const fixtureSha = sha(fs.readFileSync(fixture)), homeManagerSha = sha(fs.readFileSync(homeManager));
// Trap native CLI fallback as well as App Server selection. Never expose the
// host's Codex installation or its ambient PATH to the candidate.
const ownedBin = path.join(output, 'bin'); fs.mkdirSync(ownedBin, { mode: 0o700 });
fs.symlinkSync(fixture, path.join(ownedBin, 'codex'));
const controlledPath = [ownedBin, path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
const nonce = crypto.randomBytes(6).toString('hex'), botId = 'core_codex_' + nonce;
const botName = 'C1 Codex fixture ' + nonce;
const marker = kind => 'C1:' + nonce + ':' + kind;
const answer = kind => 'C1RES:' + nonce + ':' + kind;
const filename = 'core-codex-' + nonce + '.md';
const content = '# C1 fixture artifact\n\nnonce=' + nonce + '\n';
const store = new Store(profile), cwd = fs.realpathSync(store.ensureSpace(botId));
const command = 'fixture-write ' + JSON.stringify(path.join(cwd, filename)) + ' sha256=' + sha(content);
const fixtureConfig = { nonce, log: path.join(output, 'protocol.jsonl'), cwd, filename, content, contentSha256: sha(content), command,
  answers: { WRITE: answer('WRITE'), FOLLOW: answer('FOLLOW'), NEXT: answer('NEXT') }, staleText: answer('STALE_MUST_NOT_APPEAR') };
const report = { schema: 'openbot.core-codex-c1/1', ok: false, mode: 'owned-appserver-protocol-fixture',
  candidate, expectedAsar, expectedSource, source, fixture: { executable: fixture, sha256: fixtureSha },
  homeManager: { executable: homeManager, sha256: homeManagerSha }, profile, home, registry, homeRoot, scratch, output, botId,
  checks: [], launches: [], screenshots: [], teardowns: [], pageErrors: [], failures: [], protocol: [],
  limitations: ['Fixture protocol and synthetic file tool, not real Codex or provider inference.',
    'The exact native dialog is answered by a process-local test double; the actual macOS dialog click is not tested.',
    'No organization, project, multi-task, real login, real model, formal installation, global GUI operation, or LaunchServices registration is validated.'] };
let app, page, homeDescriptor, configFile, phase = 'seed', terminalFloor = 0;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const save = () => fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
const check = text => { report.checks.push(text); save(); console.log('PASS ' + text); };
const protocol = () => fs.existsSync(fixtureConfig.log) ? fs.readFileSync(fixtureConfig.log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const events = async () => page.evaluate(() => window.__c1Events);
async function until(fn, label, timeout = 45000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await fn(); if (value) return value; await delay(80); }
  throw new Error('Timed out: ' + label);
}
async function seed() {
  const env = { HOME: home, USERPROFILE: home, PATH: controlledPath, TMPDIR: scratch,
    LANG: 'en_US.UTF-8', CODEXHOME_REGISTRY: registry, CODEXHOME_PATHS: homeRoot };
  const bridge = new CodexHomeBridge({ home: profile, userHome: home, registryPath: registry, managedRoot: homeRoot, bin: homeManager, env });
  try {
    const plan = await bridge.plan({ kind: 'create', alias: 'c1fixture', label: 'C1 fixture Home' });
    assert.equal(plan.path, path.join(homeRoot, 'c1fixture')); assert(!fs.existsSync(plan.path));
    const result = await bridge.apply(plan.id);
    homeDescriptor = await bridge.resolveHome(result.homeId);
    assert.equal(homeDescriptor.path, plan.path); assert.equal(homeDescriptor.credentialStore, 'file');
    assert(!fs.existsSync(path.join(homeDescriptor.path, 'auth.json')));
    configFile = path.join(homeDescriptor.path, '.core-codex-fixture.json');
    fs.writeFileSync(configFile, JSON.stringify(fixtureConfig), { mode: 0o600, flag: 'wx' });
    report.codexHome = homeDescriptor; report.homeRegistryRevision = result.revision;
  } finally { await bridge.close(); }
  const binding = { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: '',
    codexHomeId: homeDescriptor.id, codexHomeIdentity: homeDescriptor.identity, revision: 0, generation: 0 };
  const bot = { id: botId, name: botName, avatar: 'orbit', color: '#4b89dc', harness: '', providerId: '', model: '',
    temperature: 0, toolsEnabled: false, containerEnabled: false, executionLocation: 'local',
    agent: { id: 'codex', name: 'Codex', transport: 'appserver', acpSupported: true, model: '', codexHomeId: homeDescriptor.id },
    executorBinding: binding, executorState: { status: 'idle' }, persona: '', messages: [], files: [], skills: [], channels: {},
    memory: { profile: '', journal: [] }, createdAt: Date.now() };
  assert.equal(store.save({ bots: [bot], activeId: botId, primaryBotId: botId, view: 'chat', botMode: 'all',
    configOpen: false, orgMinimal: false, showProgress: true, shared: { files: [], skills: [] } }).ok, true);
  fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }), { mode: 0o600 });
}
async function inspect() {
  const result = await page.evaluate(id => window.grokbot.inspectExecutor(id), botId);
  assert.equal(result.ok, true); assert.equal(result.binding.executorId, 'agent:codex');
  assert.equal(result.binding.transport, 'appserver'); assert.equal(result.binding.codexHomeId, homeDescriptor.id);
  return result;
}
async function launch() {
  assert.equal(sha(fs.readFileSync(asar)), expectedAsar); assert.equal(sha(fs.readFileSync(fixture)), fixtureSha);
  const env = { HOME: home, USERPROFILE: home, PATH: controlledPath, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
    TMPDIR: scratch, LANG: 'en_US.UTF-8', OPENBOT_USERDATA: profile, CODEXHOME_REGISTRY: registry, CODEXHOME_PATHS: homeRoot,
    OPENBOT_CODEX_APP_SERVER_BIN: fixture, OPENBOT_CODEX_BIN: fixture, CODEX_C1_CONFIG: configFile,
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' };
  app = await _electron.launch({ executablePath: executable, args: ['--use-mock-keychain'], cwd: source, env, timeout: 60000 });
  app.process().stdout?.on('data', () => {}); app.process().stderr?.on('data', () => {});
  const workbench = path.join(asar, 'renderer/index.html');
  page = await until(async () => {
    for (const candidatePage of app.windows()) {
      if (candidatePage.isClosed()) continue;
      let url; try { url = new URL(candidatePage.url()); } catch (_) { continue; }
      if (url.protocol === 'file:' && decodeURIComponent(url.pathname) === workbench && await candidatePage.locator('#chat-input').isVisible()) return candidatePage;
    }
    return false;
  }, 'packaged workbench and composer');
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => { report.pageErrors.push(error.message); save(); });
  await (await app.browserWindow(page)).evaluate(win => { win.setSize(1440, 940); win.setFocusable(false); win.showInactive(); });
  const identity = await app.evaluate(({ app }) => ({ pid: process.pid, packaged: app.isPackaged, executable: process.execPath,
    appPath: app.getAppPath(), userData: app.getPath('userData'), home: process.env.HOME,
    osHome: process.getBuiltinModule('node:os').homedir(), version: app.getVersion() }));
  assert.equal(identity.pid, app.process().pid); assert.equal(identity.packaged, true);
  assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(executable)); assert.equal(identity.appPath, asar);
  assert.equal(identity.userData, profile); assert.equal(identity.home, home); assert.equal(identity.osHome, home);
  const info = await page.evaluate(() => window.grokbot.info());
  identity.asarSha256 = sha(fs.readFileSync(asar)); identity.sourceSha256 = info.runtime.build.sourceSha256;
  assert.equal(identity.asarSha256, expectedAsar); assert.equal(identity.sourceSha256, expectedSource);
  const openFiles = execFileSync('/usr/sbin/lsof', ['-p', String(identity.pid), '-Fn'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\n');
  assert(openFiles.includes('n' + asar), 'The owned main process must actually hold the expected ASAR open');
  identity.actualOpenAsar = asar;
  report.launches.push(identity);
  await page.evaluate(() => {
    window.__c1Events = { terminal: [] };
    window.grokbot.onDone(row => window.__c1Events.terminal.push({ type: 'done', ...row }));
    window.grokbot.onError(row => window.__c1Events.terminal.push({ type: 'error', ...row }));
  });
  // Validate every byte of the sole allowed native dialog. Other dialogs are
  // rejected; this is a simulated response, not an OS-dialog interaction test.
  await app.evaluate(({ dialog }, expected) => {
    globalThis.__c1Dialogs = [];
    dialog.showMessageBox = async (...args) => {
      const o = args.at(-1), location = [{ command: expected.command, cwd: expected.cwd,
        reason: 'Owned fixture writes one exact artifact after a single approval', grantRoot: null }];
      const detail = '执行 Bot：' + expected.botName + '\n仅允许这一次操作。拒绝后智能体会收到取消结果。\n' +
        'item/commandExecution/requestApproval\n' + JSON.stringify(location);
      const valid = o.title === 'OpenBot 执行权限' && o.message === 'Codex 请求运行命令' && o.detail === detail &&
        JSON.stringify(o.buttons) === JSON.stringify(['拒绝', '仅允许一次']) && o.defaultId === 0 && o.cancelId === 0 &&
        globalThis.__c1Dialogs.length === 0;
      globalThis.__c1Dialogs.push({ title: o.title, message: o.message, detail: o.detail, buttons: o.buttons, valid });
      return { response: valid ? 1 : 0, checkboxChecked: false };
    };
  }, { command, cwd, botName });
  const state = await inspect(); assert.equal(state.state.status, 'idle'); assert.equal(state.busy, false); save();
}
async function capture(name) {
  const file = path.join(output, name + '.png'); await page.screenshot({ path: file });
  report.screenshots.push({ file, sha256: sha(fs.readFileSync(file)) }); save();
}
async function send(kind, text) {
  phase = kind; terminalFloor = (await events()).terminal.length;
  await page.locator('#btn-send.stop').waitFor({ state: 'hidden' });
  await page.locator('#chat-input').fill(marker(kind) + ' ' + text); await page.locator('#btn-send').click();
}
async function visibleAndSaved(text) {
  await page.waitForFunction(({ botId, text }) => [...document.querySelectorAll('#messages .msg.bot')].some(node =>
    node.dataset.chatBotId === botId && node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden' && node.textContent.includes(text)), { botId, text });
  return until(() => JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8')).bots.find(b => b.id === botId)?.messages
    .find(m => m.role === 'bot' && m.text.trim() === text), 'durable exact reply');
}
async function complete(text) {
  const terminal = await until(async () => {
    const rows = (await events()).terminal.slice(terminalFloor);
    const failed = rows.find(row => row.type === 'error'); if (failed) throw new Error('Composer failed: ' + failed.code + ': ' + failed.message);
    return rows.find(row => row.type === 'done' && row.text?.trim() === text);
  }, 'terminal ' + text);
  await visibleAndSaved(text);
  await until(async () => { const s = await inspect(); return !s.busy && s.state.status === 'idle'; }, 'executor released');
  return terminal;
}
function session() {
  const index = JSON.parse(fs.readFileSync(path.join(profile, 'codex-home-sessions', 'codex-home-sessions.json'), 'utf8'));
  const rows = Object.values(index.sessions).filter(row => row.botId === botId); assert.equal(rows.length, 1); return rows[0];
}
async function journey() {
  await send('WRITE', '仅批准并执行指定 fixture 文件操作，完成后回复 ' + answer('WRITE'));
  const terminal = await complete(answer('WRITE'));
  const dialogs = await app.evaluate(() => globalThis.__c1Dialogs); assert.equal(dialogs.length, 1); assert.equal(dialogs[0].valid, true);
  const rows = protocol(), written = rows.filter(row => row.event === 'file-written'); assert.equal(written.length, 1);
  assert.equal(store.readFile(botId, filename, { strict: true }), content);
  const history = JSON.parse(fs.readFileSync(path.join(profile, 'tool-history.json'), 'utf8'));
  const approvals = history.events.filter(row => row.type === 'native-approval' && row.botId === botId);
  assert.equal(approvals.length, 1); assert.equal(approvals[0].decision, 'allowed');
  assert.equal(approvals[0].callId, 'fixture-write'); assert.equal(approvals[0].runId, terminal.streamId);
  report.approval = { simulatedDialog: dialogs[0], nativeHistory: approvals[0] };
  report.artifact = { path: path.join(cwd, filename), sha256: sha(content), bytes: Buffer.byteLength(content), streamId: terminal.streamId,
    threadId: written[0].threadId, turnId: written[0].turnId, requestId: written[0].requestId, fixturePid: written[0].pid };
  assert.equal(session().nativeSessionId, written[0].threadId); assert.equal(session().status, 'idle');
  await capture('01-delivered'); check('固定 App Server Bot 的普通输入经一次精确测试批准写文件并持久回复');
  await send('FOLLOW', '承接上一轮，不操作文件，只回复 ' + answer('FOLLOW')); await complete(answer('FOLLOW'));
  const follow = protocol().find(row => row.event === 'turn-accepted' && row.kind === 'FOLLOW');
  assert.equal(follow.threadId, written[0].threadId); assert.notEqual(follow.turnId, written[0].turnId);
  check('追问通过同一原生 thread 的新 turn 完成并保存');
  await send('HOLD', '等待中止，不执行工具');
  const held = await until(() => protocol().find(row => row.event === 'turn-accepted' && row.kind === 'HOLD'), 'fixture accepted HOLD');
  const running = await inspect(); assert.equal(running.state.status, 'running');
  await page.locator('#btn-send.stop').waitFor(); await capture('02-stoppable'); await page.locator('#btn-send.stop').click();
  const stopped = await until(() => protocol().find(row => row.event === 'terminal' && row.turnId === held.turnId && row.status === 'interrupted'), 'native interrupted terminal');
  await until(async () => { const s = await inspect(); return !s.busy && s.state.status === 'idle' && session().status === 'idle'; }, 'clean stop released owner and native session');
  report.stop = { streamId: running.state.runId, threadId: held.threadId, turnId: held.turnId, terminal: stopped };
  check('停止请求指向原 thread/turn 并收到 interrupted，原生会话与执行器安全释放');
  await send('NEXT', '停止后新一轮，只回复 ' + answer('NEXT')); await complete(answer('NEXT'));
  const late = protocol().find(row => row.event === 'late-old-turn'); assert.equal(late.turnId, held.turnId);
  assert.equal(late.threadId, held.threadId); assert.notEqual(late.currentTurnId, late.turnId);
  const next = protocol().find(row => row.event === 'turn-accepted' && row.kind === 'NEXT'); assert.equal(next.turnId, late.currentTurnId);
  const disk = fs.readFileSync(path.join(profile, 'bots.json'), 'utf8'); assert(!disk.includes(fixtureConfig.staleText));
  assert(!(await page.locator('#messages').innerText()).includes(fixtureConfig.staleText));
  report.lateTurn = late; await capture('03-next'); check('停止后同 thread 下一轮完成，迟到旧 turn 的内容和终态未进入新答复');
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
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row => row.event === 'quit'), 'actual quit event');
    browserSocket.terminate();
    let timer; entry.exit = await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Owned app did not quit')), 45000); timer.unref(); })]).finally(() => clearTimeout(timer));
    assert.deepEqual(entry.exit, { code: 0, signal: null }); entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const name of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === name));
    entry.graceful = true; await closing.close();
  } catch (error) {
    entry.failure = error.message;
    if (child.exitCode === null && child.signalCode === null) { entry.processSignalSent = true; child.kill('SIGKILL'); entry.failureCleanup = await exited; }
    throw error;
  } finally { app = null; page = null; save(); }
}

(async () => {
  console.log('EVIDENCE ' + output); save();
  try {
    await seed(); await launch(); check('冻结候选与隔离 profile、无凭据 Home 和固定 Codex 绑定一致');
    await journey();
    const before = protocol(), acceptedBefore = before.filter(row => row.event === 'turn-accepted');
    assert.equal(acceptedBefore.length, 4); const nativeThread = session().nativeSessionId;
    phase = 'reopen'; await close(); await launch(); await visibleAndSaved(answer('WRITE')); await visibleAndSaved(answer('NEXT'));
    assert.equal(session().nativeSessionId, nativeThread); assert.equal(session().status, 'idle');
    assert.equal(store.readFile(botId, filename, { strict: true }), content);
    await delay(1500); assert.equal(protocol().filter(row => row.event === 'turn-accepted').length, 4);
    await capture('04-reopened'); check('正常 quit/reopen 保留原 thread、交付与对话，启动未重放');
    fs.writeFileSync(path.join(homeDescriptor.path, '.core-codex-resume-fail'), 'owned fixture negative case\n', { mode: 0o600, flag: 'wx' });
    const beforeFailure = protocol();
    await send('RECOVERY', '受控恢复失败检查，不得新建或发送');
    const failure = await until(async () => (await events()).terminal.slice(terminalFloor).find(row => row.type === 'error'), 'visible restore failure');
    await until(() => protocol().some(row => row.event === 'resume-rejected'), 'native resume rejected');
    await delay(1000);
    const afterFailure = protocol();
    for (const event of ['turn-accepted', 'forbidden-cli']) assert.equal(afterFailure.filter(row => row.event === event).length, beforeFailure.filter(row => row.event === event).length);
    assert.equal(afterFailure.filter(row => row.event === 'request' && row.method === 'thread/start').length, 1);
    assert.equal(session().nativeSessionId, nativeThread); assert.equal(session().status, 'idle');
    report.recoveryFailure = { error: failure, zeroPrompt: true, zeroNewThread: true, zeroCliFallback: true };
    check('恢复失败保留原 thread；零新 prompt、零新 thread、零 CLI 降级');
    await close(); report.protocol = protocol();
    assert.equal(report.protocol.filter(row => row.event === 'fixture-error').length, 0);
    assert.equal(report.protocol.filter(row => row.event === 'turn-accepted').length, 4);
    assert.equal(report.protocol.filter(row => row.event === 'request' && row.method === 'thread/start').length, 1);
    assert.equal(report.protocol.filter(row => row.event === 'forbidden-cli').length, 0);
    assert(report.protocol.filter(row => row.event === 'spawn').every(row => row.home === home && row.codexHome === homeDescriptor.path && row.forbiddenCredentialEnvNames.length === 0));
    report.fixtureProcesses = [...new Set(report.protocol.filter(row => ['version', 'spawn'].includes(row.event)).map(row => row.pid))]
      .map(pid => { try { process.kill(pid, 0); return { pid, alive: true }; } catch (error) { if (error.code !== 'ESRCH') throw error; return { pid, alive: false }; } });
    assert(report.fixtureProcesses.every(row => !row.alive), 'Owned fixture/version processes must be retired after normal App quit');
    assert.equal(report.pageErrors.length, 0); assert.equal(sha(fs.readFileSync(asar)), expectedAsar);
    assert.equal(sha(fs.readFileSync(fixture)), fixtureSha); assert.equal(fingerprint().sourceSha256, expectedSource);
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
