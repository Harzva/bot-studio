#!/usr/bin/env node
'use strict';
const {more, appAction}=require('./ui-helpers');
// Upgrade acceptance uses only sanitized old data, an owned local HTTP sink
// and a CLI trap. No user installation, external account or paid API is used.
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { _electron } = require('playwright-core');
const { gracefulClose } = require('./org-chart-fixtures');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const { execFileSync } = require('node:child_process');
const { validateConsolidatedCandidate } = require('./consolidation-candidate-helper');
const { fingerprint } = require('../scripts/build-manifest');
const { selectDataDirectory } = require('../src/migration');
const { VERSION: storeVersion } = require('../src/store');
const { newTask } = require('../src/tasks');
const { LocalExecutionHost } = require('../src/execution-hosts');

const root = path.resolve(__dirname, '..');
const expectedVersion = require('../package.json').version;
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-upgrade-evidence-'));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-upgrade-owned-'));
const appData = path.join(owned, 'Application Support'), legacy = path.join(appData, 'grok-bot-desktop');
const probe = path.join(owned, 'cli'), firstId = 'retained_grok', secondId = 'retained_emma';
const keys = { a: 'UPGRADE_FIXTURE_API_KEY_A_ONLY', b: 'UPGRADE_FIXTURE_API_KEY_B_ONLY', channel: 'UPGRADE_FIXTURE_CHANNEL_TOKEN_ONLY' };
const results = [], requests = [], runtimeErrors = [], launches = [], nativeLogs = [], checkpoints = [];
let app, page, actualBuild, identity, dir, original, legacyBefore, failure = null, launchCount = 0;
fs.mkdirSync(output, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const read = name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const write = (name, value) => {
  const file = path.join(legacy, name); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
};
const record = (name, detail = {}) => { results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name); };
async function until(fn, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await fn()) return; await sleep(60); }
  throw new Error('Timeout: ' + label);
}
function tree(directory) {
  const files = {};
  function walk(current, prefix) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) walk(path.join(current, entry.name), relative);
      else { assert(entry.isFile(), 'the owned fixture contains no links'); files[relative] = sha(fs.readFileSync(path.join(current, entry.name))); }
    }
  }
  walk(directory, ''); return files;
}
function cliEvents() {
  const file = path.join(probe, 'started.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}
const server = http.createServer((req, res) => {
  requests.push({ method: req.method, path: req.url }); req.resume();
  res.writeHead(503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'Upgrade acceptance must not send model requests' } }));
});
function fixture(origin) {
  fs.mkdirSync(legacy, { recursive: true, mode: 0o700 });
  fs.mkdirSync(probe, { recursive: true, mode: 0o700 });
  const script = path.join(probe, 'trap.js');
  fs.writeFileSync(script, `'use strict';
if(process.argv.includes('--version')){console.log('codex-cli owned-upgrade-fixture');process.exit(0);}
require('fs').appendFileSync(${JSON.stringify(path.join(probe, 'started.jsonl'))},JSON.stringify({event:'unexpected-execution',pid:process.pid})+'\\n');
process.exit(90);
`, { mode: 0o600 });
  const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
  fs.writeFileSync(path.join(probe, 'codex'), '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(script) + ' "$@"\n', { mode: 0o700 });
  const host = new LocalExecutionHost({ dir: legacy }).describe(); assert(host.available);
  identity = host.id;
  const bot = (id, name, index) => ({ id, name, avatar: index ? 'nook' : 'sprout', color: index ? '#af8cff' : '#5b8cff',
    title: index ? '保留职衔乙' : '保留职衔甲', section: '原有分区', persona: '升级不改变的职责 ' + index,
    model: 'upgrade-model-' + index, temperature: .3, providerId: index ? 'upgrade_b' : 'upgrade_a', harness: index ? 'pi' : 'legacy',
    toolsEnabled: false, createdAt: 10 + index,
    messages: [{ id: 'retained_user_' + index, role: 'user', text: '这是已保存的真实使用痕迹 ' + index, ts: 100 + index },
      { id: 'retained_reply_' + index, role: 'bot', text: '原有回复必须完整保留 ' + index, ts: 110 + index }],
    files: [{ id: 'retained_file_' + index, name: '原有资料' + index + '.txt', content: '旧文件完整正文 ' + index, size: 24, ts: 80 }],
    skills: [{ id: 'retained_skill_' + index, name: '旧技能', desc: '保留已有技能' }],
    channels: { telegram: { connected: false, username: 'owned_upgrade_channel' } },
    memory: { profile: '旧画像 ' + index, journal: [{ ts: 70 + index, text: '旧承诺 ' + index }] },
    summary: { text: '旧摘要 ' + index, upTo: 1 },
    agent: index ? { id: 'codex', name: '原有 Codex 执行器', transport: 'cli', model: 'upgrade-cli-model', acpSupported: false } : null });
  // The former name-only seed migration must never discard these real records.
  original = { version: 3, activeId: firstId, primaryBotId: secondId, orgMinimal: true,
    showProgress: false, showToolDetails: true, configOpen: false, view: 'chat',
    bots: [bot(firstId, 'Grok 助手', 0), bot(secondId, '英语陪练 Emma', 1)],
    shared: { files: [{ id: 'shared_old', name: '共享旧资料.txt', content: '原有共享内容', ts: 60 }], skills: [] } };
  write('bots.json', original);
  write('config.json', { activeProfileId: 'upgrade_a', profiles: [
    { id: 'upgrade_a', name: '原连接甲', baseUrl: origin + '/api-a/v1', model: 'upgrade-model-0', apiKey: keys.a },
    { id: 'upgrade_b', name: '原连接乙', baseUrl: origin + '/api-b/v1', model: 'upgrade-model-1', apiKey: keys.b }
  ] });
  write('secrets.json', { [firstId]: { telegram: keys.channel } });
  const tasks = [newTask({ id: 'task_upgrade_running', botId: firstId, botName: original.bots[0].name, agentId: 'codex',
    title: '旧运行任务', instruction: 'UPGRADE_MUST_NOT_REPLAY_RUNNING', hostId: identity, runId: 'run_upgrade_running', dispatchSource: 'user', createdAt: 300 }),
  newTask({ id: 'task_upgrade_queued', botId: secondId, botName: original.bots[1].name, agentId: 'codex',
    title: '旧排队任务', instruction: 'UPGRADE_MUST_NOT_REPLAY_QUEUED', hostId: identity, runId: 'run_upgrade_queued',
    dispatchSource: 'bot', delegatorBotId: firstId, delegatorBotName: original.bots[0].name, createdAt: 301 })];
  tasks[0].status = 'running'; tasks[0].startedAt = 310; tasks[1].status = 'queued';
  write('tasks.json', { version: 1, tasks });
  write('tool-history.json', { version: 1, events: [], runs: tasks.map(task => ({ id: task.runId, botId: task.botId,
    hostId: identity, status: task.status === 'running' ? 'running' : 'approval', startedAt: 310, usage: null })) });
  original.bots.forEach(item => {
    const file = path.join(legacy, 'spaces', item.id, 'files', item.files[0].name);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, item.files[0].content, { mode: 0o600 });
  });
  const retainedPartition = path.join(legacy, 'Partitions', 'retained-session', 'owned-marker');
  fs.mkdirSync(path.dirname(retainedPartition), { recursive: true, mode: 0o700 }); fs.writeFileSync(retainedPartition, 'retained-browser-partition', { mode: 0o600 });
}
async function inspectBuild() {
  const actual = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path'), file = path.join(app.getAppPath(), 'build-info.json');
    const build = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    return { version: app.getVersion(), packageVersion: load(app.getAppPath() + '/package.json').version,
      packaged: app.isPackaged, appPath: app.getAppPath(), userData: app.getPath('userData'), executablePath: process.execPath,
      buildInfoVersion: build && build.version || null, sourceSha256: build && build.sourceSha256 || null };
  });
  assert.equal(actual.version, expectedVersion); assert.equal(actual.packageVersion, expectedVersion);
  assert.equal(actual.userData, dir, 'only the copied owned data directory is used');
  if (executable) {
    assert(actual.packaged); assert.equal(fs.realpathSync(actual.executablePath), fs.realpathSync(executable));
    assert.equal(actual.buildInfoVersion, expectedVersion); assert.equal(actual.sourceSha256, fingerprint().sourceSha256);
  } else {
    assert.equal(actual.packaged, false); assert.equal(path.resolve(actual.appPath), root); actual.sourceSha256 = fingerprint().sourceSha256;
  }
  return { ...actual, candidateSource: !actual.packaged,
    versionMeaning: actual.packaged ? 'Actual packaged App and current runtime fingerprint verified' : 'Source-only Electron acceptance, not packaged release evidence' };
}
const sourceBefore = fingerprint().sourceSha256, teardown = [], archiveProofs = [];
function validateCandidate() {
  assert.equal(fingerprint().sourceSha256, sourceBefore, 'Runtime source changed');
  if (selected) assert(validateConsolidatedCandidate(selected, output, root), 'Use exact owned consolidated candidate');
}
async function archiveAfterExit(home) {
  const started = Date.now();
  try {
    const result = await waitForProfileArchive({ home, timeoutMs: 30000 });
    assert(['complete', 'unused'].includes(result.status));
    if (result.status === 'unused') assert(!fs.existsSync(path.join(home, 'unified-workspace/workspace.db')));
    const helpers = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter(line => line.includes(' --archive-after-exit ' + home + ' '));
    assert.deepEqual(helpers, [], 'Owned profile archive helper must exit before restart/removal');
    archiveProofs.push({ ok: true, home, elapsedMs: Date.now() - started, result, ownedHelpers: [] });
  } catch (error) {
    archiveProofs.push({ ok: false, home, elapsedMs: Date.now() - started, error: { code: error.code, message: error.message } });
    throw error;
  }
}
async function closeApp() {
  if (!app) return;
  const closing = app; app = null; page = null;
  try { teardown.push(await gracefulClose(closing, output, { timeoutMs: 55000 })); await archiveAfterExit(dir); }
  catch (error) { teardown.push(error.quitProof || { graceful: false, error: error.message }); throw error; }
}
async function launch() {
  validateCandidate();
  const env = { ...process.env, OPENBOT_USERDATA: dir, PATH: probe + path.delimiter + (process.env.PATH || '') };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|GROKBOT_USERDATA)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(key)) delete env[key];
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 20000 });
  launchCount++;
  const child = app.process();
  for (const [stream, pipe] of [['stdout', child.stdout], ['stderr', child.stderr]]) if (pipe) pipe.on('data', chunk => nativeLogs.push({ launch: launchCount, stream, text: String(chunk) }));
  page = await app.firstWindow(); page.on('pageerror', error => runtimeErrors.push({ launch: launchCount, message: error.message }));
  await page.locator('#btn-more').waitFor();
  const build = await inspectBuild(); if (actualBuild) assert.deepEqual(build, actualBuild); else actualBuild = build;
  const info = await page.evaluate(() => window.grokbot.info());
  assert.equal(info.appVersion, expectedVersion);
  assert.equal(info.runtime?.kind, 'desktop');
  assert.equal(info.runtime.appVersion, expectedVersion);
  assert.equal(info.runtime.build.scope, 'desktop-source-v1');
  assert.equal(info.runtime.build.status, executable ? 'manifest-recorded' : 'source-snapshot');
  assert.equal(info.runtime.build.sourceSha256, build.sourceSha256);
  assert.equal(info.primaryStatus, 'ready'); assert.equal(info.primaryBotId, secondId);
  assert.equal(info.primaryBot.id, secondId, 'saved primary remains authoritative, independently of selection');
  assert.match(info.runtime.runtimeId, /^runtime_[a-f0-9-]{36}$/);
  assert(!launches.some(item => item.runtimeId === info.runtime.runtimeId), 'a cold restart gets a new runtime instance');
  assert(info.executionHost.available); assert.equal(info.executionHost.id, identity);
  await until(() => page.evaluate(async () => (await window.grokbot.listTasks()).tasks.every(task => task.status === 'interrupted' && !task.resultPending)), 'old active tasks interrupted and results saved');
  await sleep(450);
  launches.push({ launch: launchCount, pid: child.pid, sourceSha256: build.sourceSha256, hostId: info.executionHost.id,
    runtimeId: info.runtime.runtimeId, buildStatus: info.runtime.build.status, primaryBotId: info.primaryBotId });
}
async function snapshot(label) {
  const state = await page.evaluate(() => window.grokbot.loadState());
  const tasks = (await page.evaluate(() => window.grokbot.listTasks())).tasks;
  const config = await page.evaluate(() => window.grokbot.getConfig());
  const value = { state, disk: read('bots.json'), tasks, config };
  checkpoints.push({ label, botIds: state.bots.map(bot => bot.id), taskStatuses: tasks.map(({ id, status }) => ({ id, status })),
    primaryBotId: state.primaryBotId, showProgress: state.showProgress, showToolDetails: state.showToolDetails });
  return value;
}
function preserved(snapshot) {
  for (const state of [snapshot.state, snapshot.disk]) {
    assert.deepEqual(state.bots.map(bot => bot.id), original.bots.map(bot => bot.id));
    assert.equal(state.activeId, secondId, 'Jarvis mode focuses the retained primary Bot');
    assert.equal(state.orgPreviousActiveId, firstId, 'the old active Bot remains the mode exit target');
    assert.equal(state.primaryBotId, secondId); assert.equal(state.orgMinimal, true);
    assert.deepEqual(state.shared, original.shared);
    for (const expected of original.bots) {
      const actual = state.bots.find(bot => bot.id === expected.id);
      for (const key of ['id', 'name', 'avatar', 'color', 'title', 'section', 'persona', 'model', 'providerId', 'harness', 'temperature', 'toolsEnabled', 'agent', 'summary', 'createdAt', 'skills']) assert.deepEqual(actual[key], expected[key], expected.id + '.' + key);
      assert.deepEqual(actual.messages.filter(message => expected.messages.some(old => old.id === message.id)), expected.messages);
      assert.deepEqual(actual.files, expected.files); assert.deepEqual(actual.memory, expected.memory);
      assert.equal(fs.readFileSync(path.join(dir, 'spaces', expected.id, 'files', expected.files[0].name), 'utf8'), expected.files[0].content);
    }
    assert.equal(state.version, storeVersion, 'data schema version is separate from the App version');
  }
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fixture('http://127.0.0.1:' + server.address().port);
  legacyBefore = tree(legacy);
  const migration = selectDataDirectory(appData, {}); dir = migration.dir;
  assert.equal(dir, path.join(appData, 'openbot')); assert.equal(migration.warning, '');
  assert.deepEqual(tree(dir), legacyBefore); assert.deepEqual(tree(legacy), legacyBefore);
  for (const file of Object.keys(legacyBefore)) assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
  record('真实旧目录迁移保留全部文件并限制权限，原目录字节不变', { fileCount: Object.keys(legacyBefore).length });

  await launch();
  record('实际App身份与源码指纹通过核对，使用隔离迁移目录及原本机身份', { packaged: actualBuild.packaged, sourceSha256: actualBuild.sourceSha256 });
  const first = await snapshot('first-start'); preserved(first);
  const renderedIds = await page.locator('.bot-item').evaluateAll(nodes => nodes.map(node => node.dataset.id));
  assert.deepEqual(renderedIds, [secondId], 'Jarvis mode shows only the primary; worker data remains preserved');
  await more(page, '#btn-jarvis-toggle');
  await until(() => page.evaluate(id => document.querySelector('.bot-item.active')?.dataset.id === id, firstId), 'exit restores old worker');
  const expandedIds = await page.locator('.bot-item').evaluateAll(nodes => nodes.map(node => node.dataset.id));
  assert.deepEqual(expandedIds.sort(), [firstId, secondId].sort());
  assert.equal(await page.locator('.bot-item[data-id="' + firstId + '"] .ob-avatar[data-avatar="sprout"]').count(), 1);
  assert.equal(await page.locator('.bot-item[data-id="' + secondId + '"] .ob-avatar[data-avatar="nook"]').count(), 1);
  await more(page, '#btn-jarvis-toggle');
  await until(() => read('bots.json').activeId === secondId && read('bots.json').orgPreviousActiveId === firstId, 'Jarvis re-entry persisted');
  assert.equal(first.state.showProgress, false); assert.equal(first.state.showToolDetails, true);
  record('旧默认名字不会触发重置，ID、头像、模型、Harness、会话、记忆和文件全部保留');

  const exposed = JSON.stringify({ state: first.state, disk: first.disk, config: first.config });
  for (const key of Object.values(keys)) assert(!exposed.includes(key), 'raw credentials do not reach renderer or Bot snapshot');
  assert.equal(first.config.activeProfileId, 'upgrade_a'); assert.deepEqual(first.config.profiles.map(profile => profile.id), ['upgrade_a', 'upgrade_b']);
  const config = read('config.json'), secrets = read('secrets.json');
  assert.equal(config.profiles[0].apiKey, keys.a); assert.equal(config.profiles[1].apiKey, keys.b); assert.equal(secrets[firstId].telegram, keys.channel);
  for (const file of ['config.json', 'secrets.json']) assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
  const routes = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const { Config } = load(app.getAppPath() + '/src/config'), { Store } = load(app.getAppPath() + '/src/store');
    const config = new Config(app.getPath('userData')), state = new Store(app.getPath('userData')).load();
    return state.bots.map(bot => {
      const effective = config.effective(bot.providerId);
      return { botId: bot.id, profileId: effective.profileId, model: effective.model,
        keySha256: load('crypto').createHash('sha256').update(effective.apiKey).digest('hex') };
    });
  });
  assert.deepEqual(routes, [{ botId: firstId, profileId: 'upgrade_a', model: 'upgrade-model-0', keySha256: sha(keys.a) },
    { botId: secondId, profileId: 'upgrade_b', model: 'upgrade-model-1', keySha256: sha(keys.b) }]);
  record('API配置和渠道凭据保留在各自0600文件，界面仅掩码且原连接绑定不串台', { routes });

  assert.deepEqual(first.tasks.map(task => [task.id, task.status]).sort(), [['task_upgrade_queued', 'interrupted'], ['task_upgrade_running', 'interrupted']]);
  assert(first.tasks.every(task => task.endedAt > 0 && task.resultPending === false && /中断|没跑完/.test(task.error)));
  assert.equal(first.tasks.find(task => task.id === 'task_upgrade_running').dispatchSource, 'user');
  assert.equal(first.tasks.find(task => task.id === 'task_upgrade_queued').delegatorBotId, firstId);
  const history = read('tool-history.json'); assert(history.runs.every(run => run.status === 'interrupted' && run.stop === 'restart'));
  for (const bot of first.state.bots) {
    const messages = bot.messages.filter(message => message.kind === 'task'); assert.equal(messages.length, 1);
    assert.match(messages[0].text, /中断/); assert(!messages[0].text.includes('派单完成'));
  }
  assert.equal(requests.length, 0); assert.equal(cliEvents().length, 0);
  record('旧running和queued任务如实标中断，审计保留且无CLI或模型重放');

  await appAction(page, '#btn-settings');
  assert.equal(await page.locator('#set-show-progress').isChecked(), false); assert.equal(await page.locator('#set-show-tool-details').isChecked(), true);
  await page.locator('#set-show-progress').check(); await page.locator('#set-show-tool-details').uncheck();
  await page.locator('#set-close').click();
  await until(() => read('bots.json').showProgress === true && read('bots.json').showToolDetails === false, 'native display preference save');
  const beforeRestart = await snapshot('before-restart'); preserved(beforeRestart);
  record('升级后真实界面开关可保存，对话默认细节偏好不改变Bot身份或模型绑定');

  await closeApp();
  await launch(); const second = await snapshot('cold-restart'); preserved(second);
  assert.equal(second.state.showProgress, true); assert.equal(second.state.showToolDetails, false);
  assert.deepEqual(second.tasks, beforeRestart.tasks);
  assert.deepEqual(second.state.bots, beforeRestart.state.bots);
  assert.deepEqual(read('tool-history.json'), history);
  assert.equal(requests.length, 0); assert.equal(cliEvents().length, 0); assert.equal(runtimeErrors.length, 0);
  record('冷启动保留升级后数据与新偏好，结果消息去重且不重跑任何执行器');

  assert.deepEqual(tree(legacy), legacyBefore);
  assert.equal(fs.readFileSync(path.join(dir, 'Partitions', 'retained-session', 'owned-marker'), 'utf8'), 'retained-browser-partition');
  record('迁移后使用与重启均未改写旧目录，保留浏览器分区及可恢复原件');
})().catch(error => {
  failure = { message: error.message, stack: error.stack }; console.error(error.stack || error); process.exitCode = 1;
}).finally(async () => {
  if (page && !page.isClosed()) {
    try { await page.screenshot({ path: path.join(output, 'upgrade-final.png') }); } catch (_) {}
  }
  if (app) await closeApp().catch(error => { failure ||= { message: 'App cleanup: ' + error.message }; process.exitCode = 1; });
  try { validateCandidate(); } catch (error) { failure ||= { message: error.message }; process.exitCode = 1; }
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  const receipt = { ok: !failure && results.length === 8, generatedAt: new Date().toISOString(), version: expectedVersion,
    checks: results, teardown, archiveProofs, sourceBefore, sourceAfter: fingerprint().sourceSha256, actualBuild: actualBuild || null, selectedExecutable: executable || null, sourceRoot: root,
    environment: 'Real isolated Electron + production legacy directory copy + old Store/TaskBoard data + owned HTTP/CLI replay traps',
    userDataIsolated: true, realProviders: false, realAccounts: false, automaticReruns: 0,
    schemaVersion: storeVersion, legacyFixtureVersion: 3, legacyNamesPreserved: ['Grok 助手', '英语陪练 Emma'],
    legacySourceUnchanged: !!legacyBefore && JSON.stringify(tree(legacy)) === JSON.stringify(legacyBefore),
    hostId: identity || null, results, passed: results.length, failed: failure ? 1 : 0, launches, checkpoints,
    modelRequests: requests.length, requests, cliExecutions: cliEvents(), runtimeErrors, ...(failure ? { failure } : {}) };
  fs.writeFileSync(path.join(output, 'upgrade-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  fs.writeFileSync(path.join(output, 'upgrade-native-log.json'), JSON.stringify(nativeLogs, null, 2) + '\n');
  console.log(results.length + '/8 passed' + (failure ? '; failed' : ''));
  if (!failure) fs.rmSync(owned, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
});
