'use strict';
// Owned signed candidate only. No debugger, injected Electron code, network
// probe, process signal, force quit, canonical App or new profile creation.
// Required: OPENBOT_AGUI_PLAIN_APP, OPENBOT_AGUI_PLAIN_OUTPUT,
// OPENBOT_AGUI_NATIVE_PROFILE_REPORT, OPENBOT_EXPECTED_ASAR_SHA256,
// OPENBOT_AGUI_LOCK_NONCE. This script intentionally requires a successful
// native report from this exact candidate and preserves its existing profile.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const ROOT = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "");
const EVIDENCE = path.join(ROOT, 'research/external-agui-20261025');
const OWNER = 'EXTERNAL-AGUI-20261025';
const NONCE = '794d7b51-66f7-4989-96f6-a11e510a7cfe';
const LOCK = '/Users/mac/Applications/.OpenBot.canonical-install.lock/owner.json';
const NORMAL_QUIT_LABELS = Object.freeze(['Quit OpenBot', '退出 OpenBot']);
function normalQuitMenuScript() {
  return ['set normalQuitLabel to ""', ...NORMAL_QUIT_LABELS.map(label =>
    'if normalQuitLabel is "" and (exists menu item "' + label + '" of menu 1 of menu bar item 2 of menu bar 1) then set normalQuitLabel to "' + label + '"')];
}
const LIMITS = Object.freeze({ readyMs: 30000, quitExitMs: 60000, archiveMs: 60000, menuMs: 8000, commandMs: 3000, overallMs: 360000 });
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let output, app, executable, profile, isolated, nativeReport, expectedAsar, baseline, child, watchdog;
const report = { schema: 'openbot.agui-plain-lifecycle/1', ok: false, startedAt: new Date().toISOString(),
  limits: LIMITS, normalQuitLabels: NORMAL_QUIT_LABELS, launchArguments: ['--use-mock-keychain'], debuggerAttached: false, processSignalSent: false,
  cycles: [], checks: [],
  scope: 'Synthetic profile, same signed candidate, two ordinary native window/quit cycles. No model request or network probe is initiated by this driver.',
  noReplayEvidence: 'Unchanged durable Bot IDs, messages and aguiConversation only; this is not a network audit.',
  cleanupPolicy: 'On failure preserve the owned profile, evidence and live App PID; never signal, force quit, retry a live home or extend deadlines.',
  priorEvidencePolicy: 'Earlier debugger timeout and normal-exit evidence remains separate and is not overwritten by this run.' };
function save() { if (output) fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); }
function step(event) { fs.appendFileSync(path.join(output, 'steps.jsonl'), JSON.stringify({ at: new Date().toISOString(), event }) + '\n', { mode: 0o600 }); }
function regular(file, directory) {
  const stat = fs.lstatSync(file);
  assert(!stat.isSymbolicLink(), 'Admission paths cannot be symlinks');
  assert(directory ? stat.isDirectory() : stat.isFile(), 'Admission object type mismatch');
  assert.equal(stat.uid, process.getuid(), 'Owned admission object required');
  return stat;
}
function normalizedEnvPath(name) {
  const value = process.env[name];
  assert(value && path.isAbsolute(value) && path.resolve(value) === value, 'Explicit normalized absolute ' + name + ' required');
  return value;
}
function within(file, root) { const relative = path.relative(root, file); return relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative); }
function runCommand(cmd, args, timeout = LIMITS.commandMs) {
  return new Promise((resolve, reject) => execFile(cmd, args, { timeout, maxBuffer: 128 * 1024 }, (error, stdout) => {
    if (error) reject(Object.assign(new Error('Bounded lifecycle helper failed: ' + path.basename(cmd)), { code: 'AGUI_PLAIN_HELPER_FAILED' }));
    else resolve(stdout.trim());
  }));
}
function reservation() {
  const owner = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
  assert.equal(owner.owner, OWNER); assert.equal(owner.nonce, NONCE); assert.equal(process.env.OPENBOT_AGUI_LOCK_NONCE, NONCE);
  assert.equal(owner.canonicalMutation, false); assert.equal(owner.sourceTree, path.resolve(__dirname, '..'));
}
async function requireExited(pid) {
  assert(Number.isSafeInteger(pid) && pid > 1, 'Prior owned PID required');
  // ps is read-only. An existing PID is conservatively rejected even after reuse.
  const lines = await runCommand('/bin/ps', ['-axo', 'pid=']);
  assert(!lines.split(/\s+/).includes(String(pid)), 'Prior owned PID is still present; preserve it and do not reopen the home');
}
function snapshot() {
  const value = JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8'));
  assert(Array.isArray(value.bots) && value.bots.length, 'Synthetic Bot data required');
  const projection = value.bots.map(bot => ({ id: bot.id, messages: bot.messages || [], aguiConversation: bot.aguiConversation ?? null }));
  assert.equal(new Set(projection.map(bot => bot.id)).size, projection.length);
  const credentials = path.join(profile, 'agui-connections/accounts.enc');
  assert.equal(regular(credentials, false).mode & 0o777, 0o600);
  return { botIds: projection.map(bot => bot.id), historySha256: hash(JSON.stringify(projection)),
    encryptedConnectionsSha256: hash(fs.readFileSync(credentials)),
    messageCounts: projection.map(bot => ({ id: bot.id, messages: bot.messages.length,
      aguiMessages: Array.isArray(bot.aguiConversation?.messages) ? bot.aguiConversation.messages.length : 0 })) };
}
function unchanged(label) { const current = snapshot(); assert.deepEqual(current, baseline, label + ': Bot history or encrypted connections changed'); return current; }
function verifyCandidate() {
  reservation();
  assert.equal(hash(fs.readFileSync(path.join(app, 'Contents/Resources/app.asar'))), expectedAsar, 'Candidate ASAR changed');
}
async function readyWindow(pid, current) {
  const deadline = Date.now() + LIMITS.readyMs;
  const script = ['tell application "System Events"', 'set matches to every application process whose unix id is ' + pid,
    'if (count of matches) is not 1 then return "not-ready"',
    'tell (first application process whose unix id is ' + pid + ')',
    'if (count of windows) < 1 then return "not-ready"',
    ...normalQuitMenuScript(), 'if normalQuitLabel is "" then return "not-ready"',
    'return "unique-owned-window-ready"', 'end tell', 'end tell'].join('\n');
  while (Date.now() < deadline) {
    if (current.exitCode !== null || current.signalCode !== null) throw Object.assign(new Error('Owned App exited before its native window was ready'), { code: 'AGUI_PLAIN_EARLY_EXIT' });
    try {
      const value = await runCommand('/usr/bin/osascript', ['-e', script], Math.min(LIMITS.commandMs, deadline - Date.now()));
      if (value === 'unique-owned-window-ready') return { pid, uniqueOwnedProcess: true, nativeWindow: true, menuReady: true, rendererInspection: false };
    } catch (_) { /* Poll only this PID within the same readiness deadline. */ }
    await pause(Math.min(150, Math.max(0, deadline - Date.now())));
  }
  throw Object.assign(new Error('Owned native window readiness exceeded 30 seconds'), { code: 'AGUI_PLAIN_READY_TIMEOUT' });
}
async function quitByExactPid(pid) {
  reservation();
  const script = ['tell application "System Events"', 'set ownedTargets to every application process whose unix id is ' + pid,
    'if (count of ownedTargets) is not 1 then error "Owned process is not uniquely present"',
    'tell (first application process whose unix id is ' + pid + ')', 'set frontmost to true',
    'repeat 40 times', ...normalQuitMenuScript(), 'if normalQuitLabel is not "" then exit repeat', 'delay 0.1', 'end repeat',
    'if normalQuitLabel is "" then error "Exact normal Quit menu is unavailable"',
    'click menu item normalQuitLabel of menu 1 of menu bar item 2 of menu bar 1', 'end tell', 'end tell'].join('\n');
  await runCommand('/usr/bin/osascript', ['-e', script], LIMITS.menuMs);
}
function exitByDeadline(promise, deadline) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('Owned App exceeded the original 60-second menu Quit deadline'), { code: 'AGUI_PLAIN_EXIT_TIMEOUT' })), Math.max(0, deadline - Date.now()));
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
async function cycle(index) {
  if (child) assert.equal(child.exitCode, 0, 'Previous cycle must normally exit before reopening the same home');
  verifyCandidate(); unchanged('before cycle ' + index);
  const entry = { cycle: index, ok: false, args: report.launchArguments, processSignalSent: false }; report.cycles.push(entry); save();
  const fd = fs.openSync(path.join(output, 'app-' + index + '.log'), 'wx', 0o600);
  try { child = spawn(executable, report.launchArguments, { cwd: app, env: isolated.env, stdio: ['ignore', fd, fd] }); }
  finally { fs.closeSync(fd); }
  const current = child;
  entry.pid = current.pid; entry.launchedAt = new Date().toISOString(); step('launch-' + index); save();
  const exitPromise = new Promise((resolve, reject) => {
    current.once('error', reject);
    current.once('exit', (code, signal) => {
      const observation = { pid: current.pid, code, signal, observedAt: new Date().toISOString() };
      fs.writeFileSync(path.join(output, 'child-exit-' + current.pid + '.json'), JSON.stringify(observation, null, 2) + '\n', { mode: 0o600 }); resolve(observation);
    });
  });
  exitPromise.catch(() => {});
  entry.readiness = await readyWindow(current.pid, current); unchanged('ready cycle ' + index);
  const started = Date.now(); entry.quitRequestedAt = new Date(started).toISOString(); entry.deadlineAt = new Date(started + LIMITS.quitExitMs).toISOString(); step('exact-pid-menu-quit-' + index); save();
  await quitByExactPid(current.pid);
  entry.exit = await exitByDeadline(exitPromise, started + LIMITS.quitExitMs);
  entry.quitElapsedMs = Date.now() - started;
  assert.equal(entry.exit.code, 0); assert.equal(entry.exit.signal, null); assert(entry.quitElapsedMs <= LIMITS.quitExitMs);
  const archiveStarted = Date.now(); entry.archiveDeadlineAt = new Date(archiveStarted + LIMITS.archiveMs).toISOString();
  const archive = await preserveProfileArchive({ home: profile, output, pid: current.pid });
  entry.archiveElapsedMs = Date.now() - archiveStarted;
  assert(entry.archiveElapsedMs <= LIMITS.archiveMs, 'Archive must complete within the original 60-second boundary');
  assert.equal(archive.ok, true); assert.equal(archive.status.status, 'complete'); assert.equal(archive.copiedVerification.valid, true);
  entry.archiveEvidence = path.join(output, 'profile-archive-' + current.pid + '.json'); entry.archiveComplete = true;
  entry.after = unchanged('after normal exit ' + index); verifyCandidate(); entry.ok = true; save();
}
(async () => {
  try {
    app = normalizedEnvPath('OPENBOT_AGUI_PLAIN_APP'); output = normalizedEnvPath('OPENBOT_AGUI_PLAIN_OUTPUT');
    const nativeFile = normalizedEnvPath('OPENBOT_AGUI_NATIVE_PROFILE_REPORT');
    assert(within(output, EVIDENCE) && within(nativeFile, EVIDENCE), 'Evidence and source report must stay within this round');
    assert(!fs.existsSync(output), 'Fresh evidence directory required; preserve prior results');
    assert.equal(fs.realpathSync(path.dirname(output)), path.dirname(output), 'Evidence parent cannot be an alias');
    fs.mkdirSync(output, { mode: 0o700 });
    watchdog = setTimeout(() => {
      report.error = { code: 'AGUI_PLAIN_DRIVER_TIMEOUT', message: 'Node driver exceeded 360 seconds; owned App preserved without a signal' };
      report.liveOwnedPid = child && child.exitCode === null ? child.pid : null; report.finishedAt = new Date().toISOString(); save();
      child?.unref(); process.stdout.write(JSON.stringify({ ok: false, result: path.join(output, 'result.json'), liveOwnedPid: report.liveOwnedPid }) + '\n');
      process.exit(1); // This Node driver only; never Electron app.exit or a signal.
    }, LIMITS.overallMs);
    reservation();
    regular(app, true); assert.equal(fs.realpathSync(app), app); assert(app.endsWith('/OpenBot.app'));
    assert(![path.join(os.homedir(), 'Applications', 'OpenBot.app'), '/Applications/OpenBot.app'].includes(app), 'Never use canonical App');
    executable = path.join(app, 'Contents/MacOS/OpenBot'); regular(executable, false); assert.equal(fs.realpathSync(executable), executable); fs.accessSync(executable, fs.constants.X_OK);
    const asarFile = path.join(app, 'Contents/Resources/app.asar'); regular(asarFile, false); assert.equal(fs.realpathSync(asarFile), asarFile);
    expectedAsar = process.env.OPENBOT_EXPECTED_ASAR_SHA256; assert.match(expectedAsar || '', /^[a-f0-9]{64}$/); verifyCandidate();
    await runCommand('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], 15000);
    regular(nativeFile, false); assert.equal(fs.realpathSync(nativeFile), nativeFile);
    nativeReport = JSON.parse(fs.readFileSync(nativeFile, 'utf8'));
    assert.equal(nativeReport.ok, true); assert.match(nativeReport.fixture || '', /Synthetic Bots and local SSE/);
    assert.equal(nativeReport.identity?.path, path.join(app, 'Contents/Resources/app.asar'), 'Source native report must attest this exact packaged candidate');
    const build = JSON.parse(require('@electron/asar').extractFile(path.join(app, 'Contents/Resources/app.asar'), 'build-info.json').toString());
    assert.equal(build.sourceSha256, nativeReport.sourceSha256, 'Native profile report and candidate must have the same source fingerprint');
    if (nativeReport.asarSha256 !== undefined) assert.equal(nativeReport.asarSha256, expectedAsar);
    profile = nativeReport.profile; assert(path.isAbsolute(profile) && fs.realpathSync(profile) === profile && path.basename(profile) === 'data');
    assert.equal(nativeReport.identity.data, profile); regular(profile, true); await requireExited(nativeReport.identity.pid);
    for (const directory of [profile, path.join(profile, 'agui-connections')]) {
      const file = path.join(directory, '.node-instance.lock');
      if (fs.existsSync(file)) { regular(file, false); const owner = JSON.parse(fs.readFileSync(file, 'utf8')); await requireExited(owner.pid); }
    }
    assert(Array.isArray(nativeReport.exits) && nativeReport.exits.length && nativeReport.exits.every(exit => exit.graceful === true), 'Original native report must record normal owned exits');
    const owned = path.dirname(profile); assert.match(path.basename(owned), /^ob-agui-native-/); regular(owned, true);
    // Reconstruct the exact createIsolatedUiHome schema, reusing every existing
    // directory. Never create a profile, inherit the real HOME, or add flags.
    const env = { HOME: path.join(owned, 'home'), OPENBOT_USERDATA: profile, CODEX_HOME: path.join(owned, 'codex'),
      CODEX_CONFIG: path.join(owned, 'codex/config.toml'), CLAUDE_CONFIG_DIR: path.join(owned, 'claude'), KIMI_HOME: path.join(owned, 'kimi'),
      XDG_CONFIG_HOME: path.join(owned, 'config'), XDG_DATA_HOME: path.join(owned, 'share'), XDG_CACHE_HOME: path.join(owned, 'cache'),
      XDG_STATE_HOME: path.join(owned, 'state'), TMPDIR: path.join(owned, 'tmp'), PATH: '/usr/bin:/bin', LANG: 'zh_CN.UTF-8', TZ: 'Asia/Shanghai' };
    for (const key of ['HOME', 'OPENBOT_USERDATA', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'TMPDIR']) { regular(env[key], true); assert.equal(fs.realpathSync(env[key]), env[key]); }
    isolated = { owned, profile, env }; baseline = snapshot();
    report.candidate = { app, executable, asarSha256: expectedAsar, sourceSha256: build.sourceSha256, signedVerification: true }; report.nativeProfileReport = nativeFile;
    report.profile = profile; report.ownedHomeRoot = owned; report.baseline = baseline; save();
    await cycle(1); await cycle(2); report.ok = true;
  } catch (error) {
    report.error = { code: error.code || 'AGUI_PLAIN_LIFECYCLE_FAILED', message: String(error.message || 'Lifecycle failed').slice(0, 1000) };
    report.liveOwnedPid = child && child.exitCode === null ? child.pid : null;
  } finally {
    clearTimeout(watchdog); if (child?.exitCode === null) child.unref(); report.finishedAt = new Date().toISOString(); save();
    process.stdout.write(JSON.stringify({ ok: report.ok, result: output ? path.join(output, 'result.json') : null,
      normalCycles: report.cycles.filter(cycle => cycle.ok).length, liveOwnedPid: report.liveOwnedPid || null }) + '\n');
    if (!report.ok) process.exitCode = 1;
  }
})();
