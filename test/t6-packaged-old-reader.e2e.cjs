#!/usr/bin/env node
'use strict';

// Packaged T6 delta only. No real credentials, provider calls, product patches,
// formal App, restored writable legacy copy, or automatic task submission.
// Required: --app PATH --expected-asar SHA --expected-source SHA
//           --old-app PATH --old-asar SHA
// Output is always a fresh private directory below the owned RUN.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const owners = require('../src/profile-owner-integrity');
const { MARKER, waitForProfileArchive } = require('../src/unified-workspace-profile');
const { verifyArchive, restoreWorkspaceArchive } = require('../src/unified-workspace-recovery');

const RUN = '/Volumes/SanDisk/OpenBot/upgrade-execution-20261112-01a1ce33';
const SRC = path.resolve(__dirname, '..');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const args = process.argv.slice(2), options = {};
for (let i = 0; i < args.length; i += 2) {
  const key = args[i];
  assert(['--app', '--expected-asar', '--expected-source', '--old-app', '--old-asar'].includes(key) && !Object.hasOwn(options, key), 'Unknown/duplicate argument');
  assert(args[i + 1] && !args[i + 1].startsWith('--'), 'Missing argument');
  options[key] = args[i + 1];
}
for (const key of ['--expected-asar', '--expected-source', '--old-asar']) assert.match(options[key] || '', /^[a-f0-9]{64}$/);
function candidate(key, digestKey) {
  assert(options[key], 'An explicit managed App path is required');
  const dir = fs.realpathSync(options[key]);
  assert.match(dir, /^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[\w-]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/);
  const asar = path.join(dir, 'Contents/Resources/app.asar');
  assert.equal(hash(fs.readFileSync(asar)), options[digestKey]);
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', dir], { timeout: 45000, stdio: 'pipe' });
  return { dir, asar, executable: path.join(dir, 'Contents/MacOS/OpenBot'), sha256: options[digestKey] };
}
const current = candidate('--app', '--expected-asar'), prior = candidate('--old-app', '--old-asar');
assert.notEqual(current.dir, prior.dir);
assert.equal(prior.dir, '/Volumes/SanDisk/OpenBot/build-runs/build.zdh8i22o/output/OpenBot-darwin-arm64/OpenBot.app');
assert.equal(prior.sha256, '9cbae31bd4c7e0a9b2680c39bb85915d9a76b2440c2aba2fa2905873f79b5517');
const disk = execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/SanDisk']);
const field = key => execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', '-'], { input: disk, encoding: 'utf8' }).trim();
assert.equal(field('VolumeUUID'), 'D7B5671D-0661-4446-8AEF-08F7345F662B');
assert.equal(field('FilesystemType'), 'apfs'); assert.equal(field('MountPoint'), '/Volumes/SanDisk');
assert.equal(fs.realpathSync(RUN), RUN); fs.accessSync(RUN, fs.constants.W_OK);
const free = fs.statfsSync(RUN); assert(free.bavail * free.bsize >= 10 * 1024 ** 3);
const output = fs.mkdtempSync(path.join(RUN, 't6-packaged-')); fs.chmodSync(output, 0o700);
const profile = path.join(output, 'profile'), home = path.join(output, 'home'), scratch = path.join(output, 'tmp');
for (const dir of [profile, home, scratch]) fs.mkdirSync(dir, { mode: 0o700 });
const recovery = profile + '.unified-recovery';
const nonce = crypto.randomBytes(8).toString('hex'), botId = 't6_' + nonce, token = 'OWNED_T6_' + nonce;
const env = { PATH: process.env.PATH, HOME: home, OPENBOT_USERDATA: profile, TMPDIR: scratch,
  LANG: 'en_US.UTF-8', USER: process.env.USER, LOGNAME: process.env.LOGNAME };
const report = { schema: 'openbot.t6-packaged-old-reader/1', ok: false, output, profile, current, prior,
  expectedSource: options['--expected-source'], checks: [], launches: [], teardowns: [], requests: [], errors: [],
  limitations: 'Clean, fully archived isolated profile only. Old r41 may write cache/meta before its schema gate; no claim of whole-profile zero writes or unresolved-meta compatibility. Restored legacy data is inspection material, never launched. No formal installation or real model calls.' };
const save = () => fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
const check = name => { report.checks.push(name); save(); console.log('PASS ' + name); };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeout = 45000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const result = await fn(); if (result) return result; await delay(100); }
  throw new Error('Timed out: ' + label);
}
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); };
let app, page, oldChild, origin, payloads, originalMarker, originalOwners;
const server = http.createServer((req, res) => {
  report.requests.push({ at: Date.now(), method: req.method, path: req.url }); save();
  req.resume(); res.writeHead(503); res.end('No requests are authorized in this migration test');
});
const dayKey = () => { const d = new Date(); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-'); };
function seed() {
  const config = new Config(profile);
  assert(config.upsertProfile({ id: 'owned_t6', name: 'T6 zero-request sink', apiKey: token, baseUrl: origin + '/v1', model: 'owned-t6' }).ok);
  assert(config.selectProfile('owned_t6').ok);
  assert(new Store(profile).save({ bots: [{ id: botId, name: 'T6 隔离迁移核验', providerId: 'owned_t6', model: 'owned-t6',
    harness: 'dsh', agent: null, executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'owned-t6', revision: 0, generation: 0 },
    executionLocation: 'local', toolsEnabled: true, containerEnabled: false, avatar: 'fox', color: '#5b8cff',
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } }],
    activeId: botId, primaryBotId: botId, view: 'chat', botMode: 'all', configOpen: false, shared: { files: [], skills: [] } }).ok);
  write(path.join(profile, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
  const at = Date.now(), day = dayKey(); report.seedDay = day;
  const accepted = (owner, run, digest) => ({ schema: 1, routerVersion: 'openbot.bot-route.v1', scopeRef: 'desktop',
    logicalTarget: 'bot:' + botId, ownerNamespace: owner, kind: 'submit', idempotencyKey: 'accepted-' + run,
    requestDigest: digest.repeat(64), planHash: digest.repeat(64), ...(owner === 'taskboard' ? { acceptedAt: at } : {}),
    acceptedRunRef: { ownerRef: owner === 'desktop' ? 'desktop-chat:owner' : owner + ':owner', ownerKind: 'dsh', runId: run, generation: 0, revision: 0 } });
  payloads = {
    'health-scheduler': { version: 3, config: { enabled: false, dailyBudget: 6 }, state: { dayKey: day, spentToday: 3,
      requests: Object.fromEntries(['unknown', 'reserved', 'sent'].map((status, i) => [String(i + 1).repeat(32),
        { status, at, dayKey: day, requestId: 't6-prior-' + status }])) } },
    'health-history': { version: 1, events: [{ botId, layer: 'model', source: 'unknown', status: 'down', at,
      modelIdentityKey: 't6-prior-identity', runId: 't6-prior-run', httpStatus: 429, observationId: 't6-prior-observation' }],
      runs: { [JSON.stringify([botId, 'model', 't6-prior-identity', 'unknown'])]: { status: 'down', count: 1, signature: 'prior' } } },
    taskboard: { version: 1, tasks: [{ id: 't6-accepted-task', instanceId: 't6-accepted-task', botId, runId: 't6-accepted-task',
      status: 'interrupted', completionStatus: 'unknown', createdAt: at, acceptedCommand: accepted('taskboard', 't6-accepted-task', 'a') }] },
    'desktop-steering': { schema: 'openbot.desktop-steering/1', records: [{ kind: 'start', scope: 'desktop:' + botId, botId,
      streamId: 't6-accepted-desktop', requestId: 't6-prior-request', sourceMessageId: 't6-prior-message',
      status: 'interrupted', createdAt: at, updatedAt: at, revision: 0, acceptedCommand: accepted('desktop', 't6-accepted-desktop', 'b') }], blockedLanes: [] },
  };
  originalMarker = Buffer.from('{\n "schema": "openbot.unified-profile/1", "note": "T6 原始标记 ' + nonce + '"\n}\n');
  fs.writeFileSync(path.join(profile, MARKER), originalMarker, { mode: 0o600 });
  originalOwners = {};
  for (const [owner, file] of Object.entries(owners.OWNER_FILES)) {
    assert(owners.validPayload(owner, payloads[owner]), 'Fixture must satisfy actual owner validator: ' + owner);
    write(path.join(profile, file), payloads[owner]); originalOwners[owner] = fs.readFileSync(path.join(profile, file));
  }
  report.original = { markerSha256: hash(originalMarker), owners: Object.fromEntries(Object.entries(originalOwners).map(([k, b]) => [k, hash(b)])), payloads };
  save();
}
function loadedAsar(child, expected) {
  const raw = execFileSync('/usr/sbin/lsof', ['-a', '-p', String(child.pid), '-Fn'], { encoding: 'utf8', timeout: 10000 });
  assert(raw.split('\n').includes('n' + expected.asar), 'Actual PID must hold the expected ASAR');
  return raw.split('\n').filter(line => line === 'n' + expected.asar || line.startsWith('n' + profile + '/'));
}
function logs(child, kind) {
  const entry = { kind, pid: child.pid, files: {} }; report.launches.push(entry);
  child.once('error', error => { entry.spawnError = error.message; save(); });
  for (const name of ['stdout', 'stderr']) {
    const file = path.join(output, kind + '-' + child.pid + '-' + name + '.log'); entry.files[name] = file;
    const stream = fs.createWriteStream(file, { mode: 0o600 });
    child[name]?.on('data', data => stream.write(String(data).replaceAll(token, '[owned-token]')));
    child[name]?.once('end', () => stream.end());
  }
  save(); return entry;
}
async function launchNew(kind) {
  assert.equal(hash(fs.readFileSync(current.asar)), current.sha256);
  app = await _electron.launch({ executablePath: current.executable, args: ['--use-mock-keychain'], cwd: SRC, env, timeout: 60000 });
  const entry = logs(app.process(), kind);
  page = await until(async () => {
    for (const win of app.windows()) {
      if (win.isClosed()) continue;
      let url; try { url = new URL(win.url()); } catch (_) { continue; }
      if (url.protocol === 'file:' && decodeURIComponent(url.pathname) === path.join(current.asar, 'renderer/index.html') && await win.locator('#chat-input').isVisible()) return win;
    }
    return false;
  }, 'candidate workbench', 60000);
  entry.identity = await app.evaluate(({ app }) => ({ pid: process.pid, executable: process.execPath, appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged }));
  assert.equal(entry.identity.pid, app.process().pid); assert.equal(entry.identity.appPath, current.asar);
  assert.equal(entry.identity.userData, profile); assert.equal(entry.identity.packaged, true);
  assert.equal(fs.realpathSync(entry.identity.executable), fs.realpathSync(current.executable));
  entry.openFiles = loadedAsar(app.process(), current);
  const info = await page.evaluate(() => window.grokbot.info());
  entry.sourceSha256 = info.runtime.build.sourceSha256; assert.equal(entry.sourceSha256, options['--expected-source']);
  const idle = await page.evaluate(id => window.grokbot.inspectExecutor(id), botId);
  assert.equal(idle.ok, true); assert.equal(idle.busy, false); assert.equal(idle.state.status, 'idle');
  const tasks = await page.evaluate(id => window.grokbot.listTasks(id), botId);
  entry.tasks = tasks;
  await (await app.browserWindow(page)).evaluate(win => { win.setFocusable(false); win.showInactive(); });
  save(); return entry;
}
async function quitNew() {
  if (!app) return;
  const closing = app, child = closing.process(), entry = { pid: child.pid, graceful: false, signalSent: false };
  report.teardowns.push(entry);
  const exited = new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve({ code: child.exitCode, signal: child.signalCode }) : child.once('exit', (code, signal) => resolve({ code, signal })));
  const file = path.join(output, 'quit-' + child.pid + '.jsonl');
  try {
    assert.equal(require('playwright-core/package.json').version, '1.62.1');
    await closing.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_e, code) => fs.appendFileSync(file, JSON.stringify({ event, code: code ?? null, at: Date.now() }) + '\n'));
      setTimeout(() => { inspector.close(); app.quit(); }, 500);
    }, file);
    const impl = closing._connection.toImpl(closing);
    const nodeSocket = impl._nodeConnection._transport._ws, browserSocket = impl._browserContext._browser._connection._transport._ws;
    nodeSocket.terminate();
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row => row.event === 'quit'), 'actual quit lifecycle');
    browserSocket.terminate();
    await until(() => child.exitCode !== null || child.signalCode !== null, 'actual process exit');
    entry.exit = await exited; assert.deepEqual(entry.exit, { code: 0, signal: null });
    entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const event of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === event));
    entry.graceful = true; await closing.close();
  } catch (error) {
    entry.failure = error.message;
    if (child.exitCode === null && child.signalCode === null) { entry.signalSent = true; child.kill('SIGKILL'); entry.failureCleanup = await exited; }
    throw error;
  } finally { app = null; page = null; save(); }
}
function facts(label) {
  assert.equal(dayKey(), report.seedDay, 'Run crossed local midnight; do not misclassify daily budget rollover');
  const marker = owners.readProfileMarker(profile); assert.equal(marker.schema, owners.PROFILE_SCHEMA); assert.equal(marker.state, 'ready');
  const all = Object.fromEntries(Object.keys(owners.OWNER_FILES).map(owner => [owner, owners.createProfileOwnerStore({ home: profile, owner }).read()]));
  const requests = all['health-scheduler'].state.requests;
  assert.equal(all['health-scheduler'].config.enabled, false);
  assert.equal(all['health-scheduler'].config.dailyBudget, 6);
  assert.equal(all['health-scheduler'].state.spentToday, 3);
  assert.deepEqual(Object.keys(requests).sort(), Object.keys(payloads['health-scheduler'].state.requests).sort());
  for (const [key, before] of Object.entries(payloads['health-scheduler'].state.requests)) {
    const after = requests[key]; assert.equal(after.requestId, before.requestId); assert.equal(after.dayKey, before.dayKey); assert.equal(after.at, before.at);
    assert(before.status === 'reserved' ? ['reserved', 'unknown'].includes(after.status) : after.status === before.status);
  }
  const history = all['health-history']; assert.equal(history.events.length, 1);
  for (const key of ['botId', 'layer', 'source', 'status', 'at', 'modelIdentityKey', 'runId', 'httpStatus', 'observationId']) assert.deepEqual(history.events[0][key], payloads['health-history'].events[0][key]);
  assert.deepEqual(history.runs, payloads['health-history'].runs);
  assert.equal(all.taskboard.tasks.length, 1); assert.equal(all['desktop-steering'].records.length, 1);
  const task = all.taskboard.tasks[0], desktop = all['desktop-steering'].records[0];
  assert.equal(task.id, 't6-accepted-task'); assert.equal(task.status, 'interrupted'); assert.equal(task.completionStatus, 'unknown');
  assert.deepEqual(task.acceptedCommand, payloads.taskboard.tasks[0].acceptedCommand);
  assert.equal(desktop.streamId, 't6-accepted-desktop'); assert.equal(desktop.status, 'interrupted');
  assert.deepEqual(desktop.acceptedCommand, payloads['desktop-steering'].records[0].acceptedCommand);
  assert.deepEqual(all['desktop-steering'].blockedLanes, []);
  assert.deepEqual(report.requests, [], 'Zero HTTP requests including probes/retries/replay');
  const bots = json(path.join(profile, 'bots.json')).bots; assert.equal(bots.length, 1); assert.equal(bots[0].id, botId);
  // main's existing cold-start delivery projects already interrupted tasks
  // once. This historical status notification is not a new run/model reply.
  const messages = bots[0].messages; assert.equal(messages.length, 1);
  const message = messages[0]; assert.equal(message.id, 'msg_t6-accepted-task');
  assert.equal(message.taskId, task.id); assert.equal(message.kind, 'task'); assert.equal(message.role, 'bot');
  assert.equal(message.taskResultSaved, true); assert.match(message.text, /^派单已中断/);
  if (report.historicalTaskMessage) assert.deepEqual(message, report.historicalTaskMessage, 'Existing interrupted projection must not duplicate or change on reopen');
  else report.historicalTaskMessage = structuredClone(message);
  report.factSnapshots ||= []; report.factSnapshots.push({ label, all }); save(); return marker;
}
async function migrationEvidence() {
  const marker = facts('after-new-migration'), receiptBytes = fs.readFileSync(marker.ownerReceipt.file), receipt = JSON.parse(receiptBytes);
  assert.equal(hash(receiptBytes), marker.ownerReceipt.sha256); assert.equal(receipt.home, profile); assert.equal(receipt.id, marker.migrationId);
  assert.deepEqual(receipt.bindings, marker.owners); assert.equal(receipt.archiveDirectory, marker.preUpgradeArchive);
  assert.equal(receipt.originalMarker.exists, true); assert.equal(receipt.originalMarker.sha256, hash(originalMarker));
  assert.deepEqual(Buffer.from(receipt.originalMarker.base64, 'base64'), originalMarker);
  const verified = await verifyArchive({ archiveDirectory: marker.preUpgradeArchive });
  assert.equal(verified.manifestSha256, receipt.manifestSha256);
  for (const [owner, file] of Object.entries(owners.OWNER_FILES)) {
    assert.deepEqual(fs.readFileSync(path.join(marker.preUpgradeArchive, 'data/profile', file)), originalOwners[owner]);
    assert.equal(receipt.plan[owner].before.exists, true); assert.equal(receipt.plan[owner].before.sha256, hash(originalOwners[owner]));
    assert.equal(receipt.plan[owner].afterSha256, hash(JSON.stringify(owners.sealOwner(owner, marker.owners[owner].incarnation, 0, payloads[owner]))));
  }
  report.migration = { marker, receipt, verified }; save();
  check('Actual new package migrated four nonempty legacy owners and preserved original marker/bytes in verified archive+receipt');
}
async function settledArchive(label) {
  const pending = await waitForProfileArchive({ home: profile, timeoutMs: 90000 });
  assert.equal(pending.status, 'complete');
  const marker = facts(label);
  assert.equal(marker.lastPostUpgradeArchive, pending.archiveDirectory);
  const verified = await verifyArchive({ archiveDirectory: pending.archiveDirectory });
  for (const file of Object.values(owners.OWNER_FILES)) {
    assert.deepEqual(fs.readFileSync(path.join(pending.archiveDirectory, 'data/profile', file)), fs.readFileSync(path.join(profile, file)), 'Post archive must contain the actual final owner bytes');
  }
  return { pending, verified };
}
function tree(root) {
  const result = {};
  const visit = (dir, relative = '') => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name), key = path.join(relative, name), st = fs.lstatSync(file);
      if (st.isDirectory()) { result[key + '/'] = { kind: 'directory', mode: st.mode & 0o777 }; visit(file, key); }
      else if (st.isFile()) result[key] = { kind: 'file', mode: st.mode & 0o777, size: st.size, sha256: hash(fs.readFileSync(file)) };
      else if (st.isSymbolicLink()) result[key] = { kind: 'symlink', target: fs.readlinkSync(file) };
      else throw new Error('Unexpected special file in settled owned data: ' + file);
    }
  };
  visit(root); return result;
}
async function protectedSnapshot() {
  const marker = facts('protected-snapshot');
  const files = [path.join(profile, MARKER), ...Object.values(owners.OWNER_FILES).map(f => path.join(profile, f)), marker.ownerReceipt.file];
  const archives = {};
  for (const name of fs.readdirSync(recovery).sort()) {
    const dir = path.join(recovery, name);
    if (fs.lstatSync(dir).isDirectory() && fs.existsSync(path.join(dir, 'manifest.json'))) {
      await verifyArchive({ archiveDirectory: dir }); archives[dir] = tree(dir);
    }
  }
  assert(archives[marker.preUpgradeArchive] && archives[marker.lastPostUpgradeArchive]);
  return { files: Object.fromEntries(files.map(file => [file, hash(fs.readFileSync(file))])), archives };
}
// Native accessibility inspection targets only the exact spawned PID. It never
// presses a global key, activates a different App, or substitutes dialog APIs.
function nativeDialog(pid, click) {
  assert(Number.isSafeInteger(pid) && pid > 0);
  const script = `const se=Application('System Events');
    const ps=se.applicationProcesses.whose({unixId:${pid}})();
    if(ps.length!==1) throw Error('Owned PID is not unique');
    const found=[],windows=[];
    function get(e,k){try{return e[k]();}catch(_){return '';}}
    function walk(e,rows,depth){if(depth>12)return;const row={role:get(e,'role'),name:get(e,'name'),value:get(e,'value')};rows.push(row);
      if(row.role==='AXButton')found.push({element:e,row});let children=[];try{children=e.uiElements();}catch(_){};children.forEach(c=>walk(c,rows,depth+1));}
    ps[0].windows().forEach(w=>{const rows=[];walk(w,rows,0);windows.push(rows);});
    const text=JSON.stringify(windows),expected=text.includes('OpenBot 资料需要核查 / Profile recovery required')&&text.includes('此资料需要另一版本的 OpenBot');
    if(${click ? 'true' : 'false'}){if(!expected)throw Error('Exact schema refusal is absent');
      const buttons=found.filter(b=>['OK','好','确定'].includes(String(b.row.name)));if(buttons.length!==1)throw Error('Ambiguous dismiss button');buttons[0].element.click();}
    JSON.stringify({pid:${pid},expected,windows,clicked:${click ? 'true' : 'false'}});`;
  return JSON.parse(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8', timeout: 5000 }));
}
async function rejectOld() {
  assert.equal(json(path.join(recovery, 'shutdown-pending.json')).status, 'complete');
  assert(!fs.existsSync(path.join(profile, '.meta-profile-transaction.json')));
  const before = await protectedSnapshot(); report.beforeOld = before; save();
  oldChild = spawn(prior.executable, ['--use-mock-keychain'], { cwd: SRC, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const child = oldChild, entry = logs(child, 'old-r41'); entry.launchEnv = { HOME: home, OPENBOT_USERDATA: profile, TMPDIR: scratch };
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  let lastError;
  entry.dialog = await until(() => {
    assert.equal(child.exitCode, null, 'Old App exited before a schema-specific refusal was observed');
    assert(!entry.spawnError, entry.spawnError);
    try { const d = nativeDialog(child.pid, false); return d.expected ? d : false; }
    catch (error) { lastError = error.message; entry.lastNativeReadError = lastError; return false; }
  }, 'real old package schema refusal (native accessibility required)', 45000);
  entry.openFiles = loadedAsar(child, prior);
  const processEnvironment = execFileSync('/bin/ps', ['eww', '-p', String(child.pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 });
  assert(processEnvironment.includes('OPENBOT_USERDATA=' + profile), 'Running old process is bound to the owned upgraded profile');
  entry.exactProfileEnvironmentVerified = true;
  assert.equal(hash(fs.readFileSync(prior.asar)), prior.sha256);
  entry.dismiss = nativeDialog(child.pid, true); save();
  await until(() => child.exitCode !== null || child.signalCode !== null, 'old package quit after native refusal');
  entry.exit = await exited; assert.deepEqual(entry.exit, { code: 0, signal: null }); oldChild = null;
  const after = await protectedSnapshot(); report.afterOld = after; assert.deepEqual(after, before);
  check('Real retained r41 binary rejected /2 by exact native schema error, exited normally, and changed no owners/marker/receipt/archive bytes');
}

(async () => {
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
    seed(); await launchNew('new-migration'); await migrationEvidence(); await quitNew();
    report.firstArchive = await settledArchive('first-quit');
    const marker = owners.readProfileMarker(profile);
    report.restore = await restoreWorkspaceArchive({ archiveDirectory: marker.preUpgradeArchive, destination: path.join(output, 'inspection-only-restore') });
    for (const [owner, file] of Object.entries(owners.OWNER_FILES)) assert.deepEqual(fs.readFileSync(path.join(report.restore.destination, 'data/profile', file)), originalOwners[owner]);
    check('Normal exit and actual helper completion produced a SHA-verified post archive; private inspection restore retains all four legacy owners');
    await rejectOld();
    await launchNew('new-after-old'); facts('new-after-old');
    check('New candidate reopened the same upgraded profile after real old-reader refusal, retaining budget/history/accepted unknown facts with zero HTTP');
    await quitNew();
    // Intentionally do not wait for the helper here. The new package must own
    // and finish the actual immediate reopen/handoff path itself.
    report.immediateReopenLease = json(path.join(recovery, 'shutdown-pending.json')); save();
    await launchNew('new-immediate-reopen'); facts('immediate-reopen');
    const finished = json(path.join(recovery, 'shutdown-pending.json'));
    assert.equal(finished.nonce, report.immediateReopenLease.nonce); assert.equal(finished.status, 'complete');
    assert.deepEqual(finished.parent, report.immediateReopenLease.parent); assert.deepEqual(finished.helper, report.immediateReopenLease.helper);
    report.immediateReopenArchive = await verifyArchive({ archiveDirectory: finished.archiveDirectory });
    check('Candidate normal quit→immediate actual reopen completed the same helper lease and retained original facts without replay');
    await quitNew(); report.finalArchive = await settledArchive('final-quit');
    facts('final'); assert.equal(hash(fs.readFileSync(current.asar)), current.sha256); assert.equal(hash(fs.readFileSync(prior.asar)), prior.sha256);
    report.ok = true;
  } catch (error) { report.errors.push({ message: error.message, stack: error.stack }); process.exitCode = 1; }
  finally {
    if (app) { try { await quitNew(); } catch (error) { report.errors.push({ cleanup: error.message }); process.exitCode = 1; } }
    if (oldChild && oldChild.exitCode === null && oldChild.signalCode === null) {
      // Failure cleanup cannot become a successful refusal. Signal only the
      // process object this invocation created, never a discovered PID/name.
      report.oldFailureCleanup = { pid: oldChild.pid, signal: 'SIGKILL', successfulAcceptance: false }; oldChild.kill('SIGKILL');
      await until(() => oldChild.exitCode !== null || oldChild.signalCode !== null, 'owned old failure cleanup').catch(error => report.errors.push({ cleanup: error.message }));
    }
    await new Promise(resolve => server.close(resolve));
    if (report.errors.length) report.ok = false;
    save(); console.log(JSON.stringify({ ok: report.ok, report: path.join(output, 'report.json') }));
  }
})();
