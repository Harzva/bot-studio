#!/usr/bin/env node
'use strict';
// Owned acceptance instance only: actual Mac App, real SSH transport loss and
// real Linux container/client restarts. No paid models or physical Mac sleep.
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { fingerprint } = require('../scripts/build-manifest');
const exec = promisify(execFile);
const root = path.resolve(__dirname, '..'), pkg = require('../package.json');
const privateDir = process.env.OPENBOT_CLOUD_LIFECYCLE_PRIVATE_DIR;
assert(typeof privateDir === 'string' && path.isAbsolute(privateDir), 'Set OPENBOT_CLOUD_LIFECYCLE_PRIVATE_DIR to a dedicated private acceptance directory');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = path.resolve(process.env.OPENBOT_E2E_OUT || path.join(root, '../0.9.1/verification/cloud-lifecycle'));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cloud-lifecycle-owned-'));
const desktopDir = path.join(owned, 'desktop'), run = crypto.randomBytes(9).toString('hex');
const ids = { brain: 'wave_brain', alpha: 'wave_scout', beta: 'wave_verify' };
const nodeUrl = 'http://127.0.0.1:15718', fixtureUrl = 'http://127.0.0.1:15720';
const remoteNodePort = String(process.env.OPENBOT_CLOUD_LIFECYCLE_REMOTE_PORT || '4718');
const sshTarget=process.env.OPENBOT_CLOUD_LIFECYCLE_SSH_TARGET;
const isolatedVM=sshTarget==='openbot-092-ubuntu-test';
assert(sshTarget==='wave-aliyun'||isolatedVM,'Only previously configured acceptance targets are allowed');
let fixtureRemoteHost='127.0.0.1';
assert(/^\d{1,5}$/.test(remoteNodePort) && Number(remoteNodePort) >= 1 && Number(remoteNodePort) <= 65535, 'Invalid lifecycle remote Node port');
const results = [], events = [], runtimeErrors = [], appLogs = [], tunnels = [], fixtureSnapshots = [], builds = [], ownedTasks = [];
const timeline = [], sshOperations = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
let app, page, tunnel, failure, description, nodeToken = '', fixtureToken = '', finalTasks, finalAudit;
function clean(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  for (const secret of [nodeToken, fixtureToken].filter(Boolean)) text = text.split(secret).join('[redacted]');
  return text;
}
function token(file) {
  const stat = fs.statSync(file); assert.equal(stat.mode & 0o077, 0, 'Private token file permissions');
  const text = fs.readFileSync(file, 'utf8').trim(); assert(text.length >= 24); return text;
}
async function until(fn, label, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(150); }
  throw Error('Timeout: ' + label);
}
async function request(base, secret, route, body) {
  const response = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + secret, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(6000), redirect: 'error' });
  const data = await response.json(); assert(response.ok && data.ok, clean(data)); return data;
}
const node = (route, body) => request(nodeUrl, nodeToken, '/api/v1/execution/' + route, body);
const state = () => request(fixtureUrl, fixtureToken, '/state');
const localTasks = async () => (await page.evaluate(() => window.grokbot.listTasks())).tasks;
const target = status => Object.fromEntries(['hostId', 'screenDriverId', 'screenId', 'generation', 'inputRevision']
  .filter(key => status[key] !== undefined).map(key => [key, status[key]]));
function record(name, detail = {}) { results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); }
function mark(phase, detail = {}) { timeline.push({ phase, at: Date.now(), ...detail }); }
async function startTunnel() {
  assert(!tunnel || tunnel.exited, 'Own tunnel must stop before restart');
  if(isolatedVM){const {stdout}=await exec('ssh',['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',sshTarget,"sudo docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' openbot-node"]);fixtureRemoteHost=stdout.trim();assert(/^172\.\d+\.\d+\.\d+$/.test(fixtureRemoteHost),'Owned VM Docker bridge address');}
  const child = spawn('ssh', ['-N', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none', '-o', 'ConnectTimeout=10', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=10',
    '-o', 'ServerAliveCountMax=2', '-L', '127.0.0.1:15718:127.0.0.1:' + remoteNodePort, '-L', '127.0.0.1:15720:'+fixtureRemoteHost+':4720', sshTarget],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  const current = tunnel = { child, pid: child.pid, startedAt: Date.now(), exited: false, stderr: '' };
  tunnels.push(current); child.stderr.on('data', chunk => { current.stderr += clean(String(chunk)); });
  child.on('exit', (code, signal) => { current.exited = true; current.exitCode = code; current.exitSignal = signal; });
  await until(async () => {
    assert(!current.exited, 'Own SSH tunnel exited: ' + current.stderr);
    try { return (await fetch(nodeUrl + '/api/v1/ping', { signal: AbortSignal.timeout(1500) })).ok; } catch (_) { return false; }
  }, 'own SSH tunnel ready', 18000);
  mark('tunnel-started', { pid: current.pid });
}
async function stopTunnel() {
  if (!tunnel || tunnel.exited) return;
  const current = tunnel; current.stoppedAt = Date.now(); current.child.kill('SIGTERM');
  await until(() => current.exited, 'own SSH tunnel stopped', 5000); mark('tunnel-stopped', { pid: current.pid });
}
function bot(role) {
  return { id: ids[role], name: role === 'brain' ? 'HarvisBrain' : role === 'alpha' ? 'ScoutBot' : 'VerifyBot',
    providerId: 'unconfigured_local_' + role, model: '', harness: role === 'beta' ? 'pi' : 'legacy', temperature: 0.2,
    toolsEnabled: role !== 'brain', executionLocation: role === 'brain' ? 'local' : 'node', agent: null,
    persona: 'Only perform this owned lifecycle acceptance.', avatar: role === 'brain' ? 'orbit' : role === 'alpha' ? 'sprout' : 'spark', color: '#7aa2f7',
    messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } };
}
function seed() {
  fs.mkdirSync(desktopDir, { recursive: true, mode: 0o700 });
  assert(new Config(desktopDir).setNode({ url: nodeUrl, token: nodeToken }).ok);
  fs.writeFileSync(path.join(desktopDir, 'bots.json'), JSON.stringify({ version: 6, activeId: ids.brain, primaryBotId: ids.brain,
    orgMinimal: true, showProgress: true, showToolDetails: false, configOpen: false, bots: ['brain', 'alpha', 'beta'].map(bot),
    shared: { files: [], skills: [] } }), { mode: 0o600 });
}
async function inspectBuild() {
  const expected = fingerprint();
  const files = Object.fromEntries(Object.entries(expected.files).filter(([name]) => !['package.json', 'package-lock.json'].includes(name)));
  const groups = [...new Set(Object.keys(files).map(name => name.includes('/') ? name.split('/')[0] : name))];
  const actual = await app.evaluate(({ app }, names) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), crypto = load('crypto'), files = {};
    const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    const visit = name => { const file = path.join(app.getAppPath(), name); if (fs.statSync(file).isDirectory()) fs.readdirSync(file).sort().forEach(child => visit(name + '/' + child)); else files[name] = hash(fs.readFileSync(file)); };
    names.forEach(visit); const buildFile = path.join(app.getAppPath(), 'build-info.json');
    const build = fs.existsSync(buildFile) ? JSON.parse(fs.readFileSync(buildFile)) : null;
    return { version: app.getVersion(), packaged: app.isPackaged, executable: process.execPath, appPath: app.getAppPath(),
      userData: app.getPath('userData'), sourceSha256: build?.sourceSha256 || null, runtimeSha256: hash(JSON.stringify(files)) };
  }, groups);
  assert.equal(actual.version, pkg.version); assert.equal(actual.userData, desktopDir); assert.equal(actual.runtimeSha256, sha(JSON.stringify(files)));
  if (executable) { assert(actual.packaged); assert.equal(actual.sourceSha256, expected.sourceSha256); assert.equal(fs.realpathSync(actual.executable), fs.realpathSync(executable)); actual.asarSha256 = sha(fs.readFileSync(actual.appPath)); }
  else actual.sourceSha256 = expected.sourceSha256;
  builds.push(actual);
}
async function launch() {
  const env = { ...process.env, OPENBOT_USERDATA: desktopDir };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|GROKBOT_USERDATA|OPENBOT_LIVE_PROVIDERS_FILE)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(key)) delete env[key];
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 30000 });
  for (const [stream, pipe] of [['stdout', app.process().stdout], ['stderr', app.process().stderr]]) if (pipe) pipe.on('data', chunk => appLogs.push({ stream, text: clean(String(chunk)) }));
  page = await app.firstWindow(); page.on('pageerror', error => runtimeErrors.push(clean(error.message)));
  await page.locator('.bot-item').first().waitFor(); await inspectBuild();
  await page.evaluate(() => { window.__lifecycleApprovals = []; window.__lifecycleEvents = [];
    window.grokbot.onToolApproval(event => window.__lifecycleApprovals.push(event)); window.grokbot.onToolEvent(event => window.__lifecycleEvents.push(event)); });
  mark('mac-launched');
}
async function connect() {
  const connected = await page.evaluate(() => window.grokbot.nodeExecutionConnect()); assert(connected.connected, clean(connected));
  assert.equal(connected.host.id, description.host.id); return connected;
}
async function ensureOwnedScreen() {
  let screen = await page.evaluate(id => window.grokbot.screenStatus(id), ids.alpha);
  if (screen.running && screen.owner !== 'human') {
    screen = await page.evaluate(({ id, target }) => window.grokbot.screenControl(id, 'takeover', target), { id: ids.alpha, target: target(screen) }); assert(screen.ok);
  }
  const opened = await page.evaluate(({ id, url, target }) => window.grokbot.openScreen(id, url, target),
    { id: ids.alpha, url: 'http://127.0.0.1:4720/page/alpha?run=' + run, target: target(screen) }); assert(opened.ok, clean(opened));
  const shot = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids.alpha); assert(shot.ok);
  const released = await page.evaluate(({ id, target }) => window.grokbot.screenControl(id, 'release', target), { id: ids.alpha, target: target(shot) }); assert(released.ok);
  return released;
}
async function heldTask(label) {
  const dispatched = await page.evaluate(({ id, run, label }) => window.grokbot.dispatchTask({ botId: id,
    title: 'Cloud lifecycle ' + label + ' ' + run, mode: 'browser', instruction: 'CLOUD_CANCEL_' + run + '_ALPHA ' + label + ' 只读取自己的屏幕标题并等待，不点击、不输入。' }),
    { id: ids.alpha, run, label }); assert(dispatched.ok, clean(dispatched)); ownedTasks.push(dispatched.task.id);
  await until(async () => (await state()).requests.some(item => item.held && !item.closed), label + ' owned model entered');
  const remote = await until(async () => (await node('tasks')).tasks.find(task => task.requestId === dispatched.task.id && task.status === 'running'), label + ' node running');
  await until(() => {
    const saved = JSON.parse(fs.readFileSync(path.join(desktopDir, 'tasks.json'), 'utf8'));
    return (Array.isArray(saved) ? saved : saved.tasks).some(task => task.id === dispatched.task.id && task.remoteTaskId === remote.id);
  }, 'accepted proxy durable');
  mark('task-started', { label, proxyTaskId: dispatched.task.id, nodeTaskId: remote.id }); return { proxy: dispatched.task, remote };
}
async function waitLeaseSince(start) {
  const untilAt = start + description.leaseMs + 1500;
  await until(() => Date.now() >= untilAt, 'actual remote lease interval elapsed', description.leaseMs + 3000);
  return Date.now() - start;
}
async function restartOwnedContainer(name) {
  assert(['openbot-node-acceptance', 'openbot-node-fixture'].includes(name), 'Only owned acceptance containers may restart');
  if(isolatedVM&&name==='openbot-node-acceptance'){
    await exec('ssh',['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',sshTarget,'sudo','docker','kill','--signal','KILL','openbot-node'],{timeout:15000});
    await until(async()=>{try{await exec('ssh',['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',sshTarget,'sudo','docker','inspect','openbot-node'],{timeout:5000});return (await fetch(nodeUrl+'/api/v1/ping',{signal:AbortSignal.timeout(2000)})).ok;}catch{return false;}},'systemd recreates the owned VM Node container',30000);
    sshOperations.push({operation:'docker kill + systemd recovery',container:'openbot-node',target:sshTarget,at:Date.now()});return;
  }
  if(isolatedVM&&name==='openbot-node-fixture'){
    const command="set -eu\nsudo docker rm -f openbot-node-fixture >/dev/null\nimage=$(sudo docker inspect --format '{{.Image}}' openbot-node)\nsudo docker run -d --name openbot-node-fixture --network container:openbot-node --user 10001:10001 --read-only --cpus 0.5 --memory 256m --pids-limit 64 --cap-drop ALL --security-opt no-new-privileges:true --mount type=bind,src=/var/lib/openbot-acceptance,dst=/fixture,readonly --env OPENBOT_FIXTURE_CONTROL_TOKEN_FILE=/fixture/control-token --env OPENBOT_FIXTURE_HOST=0.0.0.0 --entrypoint node \"$image\" /fixture/fixture.js";
    await exec('ssh',['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',sshTarget,command],{timeout:15000});sshOperations.push({operation:'recreate owned fixture in new Node namespace',container:name,target:sshTarget,at:Date.now()});return;
  }
  const { stdout } = await exec('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', sshTarget, ...(isolatedVM?['sudo']:[]), 'docker', 'restart', name], { timeout: 45000, maxBuffer: 1024 * 1024 });
  assert.equal(stdout.trim(), name); sshOperations.push({ operation: 'docker restart', container: name, at: Date.now() });
}
(async () => {
  assert.notEqual(process.env.OPENBOT_CLOUD_LIVE, '1', 'Lifecycle tests must not use paid provider profiles');
  nodeToken = token(process.env.OPENBOT_CLOUD_TOKEN_FILE || path.join(privateDir, 'node-token'));
  fixtureToken = token(process.env.OPENBOT_CLOUD_FIXTURE_TOKEN_FILE || path.join(privateDir, 'fixture-token'));
  const { stdout: sshConfig } = await exec('ssh', ['-G', sshTarget]);
  assert((isolatedVM?/^hostname 127\.0\.0\.1$/m.test(sshConfig)&&/^user mac$/m.test(sshConfig):/^hostname 47\.96\.68\.131$/m.test(sshConfig)&&/^user root$/m.test(sshConfig)) && /^stricthostkeychecking true$/m.test(sshConfig), 'Expected pinned SSH alias');
  fs.mkdirSync(output, { recursive: true }); await startTunnel();
  description = await node('describe'); assert(description.available && description.host.platform === 'linux'); assert.equal(description.leaseMs, 30000);
  assert.equal(description.bots.find(bot => bot.id === ids.alpha)?.plan?.apiExecution?.model, 'owned-cloud-alpha');
  await request(fixtureUrl, fixtureToken, '/reset', { run }); seed(); await launch(); await connect();
  const screenBeforeDrop = await ensureOwnedScreen(), first = await heldTask('OFFLINE_CANCEL');
  const beforeDrop = await state(); assert.equal(beforeDrop.requests.length, 1); assert.equal(beforeDrop.effects.length, 0);
  const disconnectedAt = Date.now(); await stopTunnel();
  await until(async () => !(await page.evaluate(() => window.grokbot.nodeExecutionStatus())).connected, 'Mac detects transport loss', 18000);
  assert((await page.evaluate(id => window.grokbot.cancelTask(id), first.proxy.id)).ok);
  await until(async () => (await localTasks()).find(task => task.id === first.proxy.id)?.remoteCancelPending === true, 'offline cancel intent persisted');
  const elapsed = await waitLeaseSince(disconnectedAt); await startTunnel();
  const expired = (await node('screens')).screens.find(screen => screen.botId === ids.alpha);
  assert(expired.owner === 'human' && expired.generation > screenBeforeDrop.generation, 'Real lease expiry invalidates prior screen generation');
  assert.equal((await state()).requests.length, 1, 'No automatic model replay while disconnected');
  await connect();
  await until(async () => (await node('tasks/' + first.remote.id)).task.status === 'canceled', 'reconnect cancels original Node task');
  await until(async () => (await state()).requests.every(item => item.closed), 'original held HTTP aborted');
  const afterOffline = await state(); fixtureSnapshots.push({ phase: 'offline-cancel-reconnected', state: afterOffline });
  assert.equal(afterOffline.requests.length, 1); assert.equal(afterOffline.effects.length, 0);
  const firstLocal = (await localTasks()).find(task => task.id === first.proxy.id); assert.equal(firstLocal.status, 'canceled'); assert(!firstLocal.remoteCancelPending);
  assert.equal((await page.evaluate(() => window.__lifecycleApprovals)).length, 0, 'No new approval enabled during reconciliation');
  await page.screenshot({ path: path.join(output, 'cloud-lifecycle-offline-cancel.png') });
  record('实际 SSH 断开与30秒租约到期后，Mac离线取消持久保存；重连先取消原云任务，旧屏幕代次失效且零模型重放', { leaseElapsedMs: elapsed, generationBefore: screenBeforeDrop.generation, generationAfter: expired.generation });

  const current = await page.evaluate(id => window.grokbot.captureScreen(id, { persist: false }), ids.alpha); assert(current.ok);
  assert((await page.evaluate(({ id, target }) => window.grokbot.screenControl(id, 'release', target), { id: ids.alpha, target: target(current) })).ok);
  const second = await heldTask('NODE_RESTART'), beforeRestart = await state(); fixtureSnapshots.push({ phase: 'before-node-restart', state: beforeRestart });
  assert.equal(beforeRestart.requests.length, 2); assert.equal(beforeRestart.effects.length, 0);
  await restartOwnedContainer('openbot-node-acceptance');
  await restartOwnedContainer('openbot-node-fixture');
  if(isolatedVM){await stopTunnel();await startTunnel();}
  await until(async () => { try { return (await fetch(nodeUrl + '/api/v1/ping', { signal: AbortSignal.timeout(2000) })).ok; } catch (_) { return false; } }, 'Node restarted');
  await until(async () => { try { return (await fetch(fixtureUrl + '/health', { signal: AbortSignal.timeout(2000) })).ok; } catch (_) { return false; } }, 'owned fixture joined fresh network namespace');
  const restarted = await node('describe'); assert.equal(restarted.host.id, description.host.id);
  assert.equal((await node('tasks/' + second.remote.id)).task.status, 'interrupted');
  assert.equal((await state()).requests.length, 0, 'Node restart must not automatically rerun a model');
  await until(async () => !(await page.evaluate(() => window.grokbot.nodeExecutionStatus())).connected, 'old Mac controller invalid after Node restart', 18000);
  await connect(); await sleep(1800);
  assert.equal((await node('tasks/' + second.remote.id)).task.status, 'interrupted'); assert.equal((await state()).requests.length, 0);
  const afterRestart = await state(); fixtureSnapshots.push({ phase: 'after-node-restart', state: afterRestart });
  record('实际 Linux Node容器重启后安装身份与访问令牌有效性保持，运行任务如实中断，重连不重新调用模型', { nodeTaskId: second.remote.id, stableHostId: restarted.host.id, modelRequestsAfterRestart: afterRestart.requests.length });

  await request(fixtureUrl, fixtureToken, '/reset', { run });
  const third = await heldTask('MAC_CRASH'), beforeCrash = await state(); assert.equal(beforeCrash.requests.length, 1);
  fixtureSnapshots.push({ phase: 'before-client-crash', state: beforeCrash });
  const crashedAt = Date.now(); await stopTunnel();
  events.push(...await page.evaluate(() => window.__lifecycleEvents));
  const processHandle = app.process(); processHandle.kill('SIGKILL');
  await until(() => processHandle.exitCode !== null || processHandle.signalCode !== null, 'owned Mac client crashed', 10000);
  app = null; page = null; mark('mac-crashed'); await launch();
  const recovered = (await localTasks()).find(task => task.id === third.proxy.id); assert.equal(recovered.status, 'interrupted');
  assert.equal((await page.evaluate(() => window.grokbot.nodeExecutionStatus())).connected, false, 'Client restart must not silently reconnect');
  const crashLeaseElapsed = await waitLeaseSince(crashedAt); await startTunnel();
  assert.equal((await state()).requests.length, 1, 'Mac restart must not submit another model request');
  await connect();
  await until(async () => (await node('tasks/' + third.remote.id)).task.status === 'canceled', 'restarted Mac reconciles interrupted proxy');
  await until(async () => (await state()).requests.every(item => item.closed), 'restarted Mac closes original held model request');
  const afterClientRestart = await state(); fixtureSnapshots.push({ phase: 'after-client-restart', state: afterClientRestart });
  assert.equal(afterClientRestart.requests.length, 1); assert.equal(afterClientRestart.effects.length, 0);
  assert.equal((await localTasks()).find(task => task.id === third.proxy.id).status, 'interrupted');
  assert.equal((await page.evaluate(() => window.__lifecycleApprovals)).length, 0);
  assert.equal(runtimeErrors.length, 0); assert(fixtureSnapshots.every(snapshot => snapshot.state.errors.length === 0));
  await page.screenshot({ path: path.join(output, 'cloud-lifecycle-client-restarted.png') });
  record('Mac客户端实际崩溃并用原数据重启，代理任务标中断；显式重连对账取消原云任务，不重派模型或页面操作', { leaseElapsedMs: crashLeaseElapsed, proxyTaskId: third.proxy.id, nodeTaskId: third.remote.id });
})().catch(error => { failure = { message: clean(error.message), stack: clean(error.stack) }; console.error(clean(error.stack)); process.exitCode = 1; }).finally(async () => {
  fs.mkdirSync(output, { recursive: true });
  if (!tunnel || tunnel.exited) try { await startTunnel(); } catch (_) {}
  if (page && !page.isClosed()) {
    try { events.push(...await page.evaluate(() => window.__lifecycleEvents || []));
      if (failure) for (const task of (await localTasks()).filter(task => ownedTasks.includes(task.id) && ['queued', 'running'].includes(task.status))) await page.evaluate(id => window.grokbot.cancelTask(id), task.id);
      await page.screenshot({ path: path.join(output, 'cloud-lifecycle-final.png') });
      fs.writeFileSync(path.join(output, 'cloud-lifecycle-dom.txt'), clean(await page.locator('body').innerText()));
    } catch (_) {}
  }
  if (app) await app.close().catch(error => { failure ||= { message: clean(error.message) }; process.exitCode = 1; });
  try { finalTasks = (await node('tasks')).tasks.filter(task => task.instruction.includes(run)); finalAudit = await node('audit?botId=' + ids.alpha + '&limit=100'); } catch (_) {}
  await stopTunnel().catch(() => {});
  fs.writeFileSync(path.join(output, 'cloud-lifecycle-receipt.json'), clean({ version: pkg.version, run, builds, cloudDescription: description,
    environment: 'Actual Mac Electron App, owned SSH tunnel transport loss, actual acceptance Linux Node/container restart and isolated Mac client crash/relaunch.',
    physicalMacSleepTested: false, realProviders: false, paidProviderCalls: 0, passed: results.length, totalPlanned: 3, failed: failure ? 1 : 0,
    remoteNodePort: Number(remoteNodePort), results, timeline, sshOperations, tunnels: tunnels.map(({ child, ...rest }) => rest), runtimeErrors, fixtureSnapshots, nodeTasks: finalTasks, audit: finalAudit, events,
    ...(failure ? { failure } : {}) }) + '\n');
  for (const stream of ['stdout', 'stderr']) fs.writeFileSync(path.join(output, 'cloud-lifecycle-' + stream + '.log'), clean(appLogs.filter(entry => entry.stream === stream).map(entry => entry.text).join('')));
  fs.rmSync(owned, { recursive: true, force: true }); console.log(results.length + '/3 passed' + (failure ? '; failed' : ''));
});
