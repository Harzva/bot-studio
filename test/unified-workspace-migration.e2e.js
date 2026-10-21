'use strict';

// Explicit, private acceptance rehearsal. The only historical input permitted
// here is the completed installation backup below; never active userData.
// Run: OPENBOT_UNIFIED_MIGRATION_EVIDENCE=/fresh/private/path node this-file [App.app]
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { _electron } = require('playwright-core');
const { RUNTIME_ENTRIES, MARKER, waitForProfileArchive } = require('../src/unified-workspace-profile');
const recovery = require('../src/unified-workspace-recovery');
const { openUnifiedThreadStore } = require('../src/unified-thread-store');
const root = path.resolve(__dirname, '..'), target = process.argv[2] && path.resolve(process.argv[2]);
const historical = '/Users/mac/Library/Application Support/OpenBot Backups/20261021004420966-team-b2078ab7';
const source = path.join(historical, 'openbot'), sourceManifest = path.join(historical, 'openbot-manifest.json');
const evidence = process.env.OPENBOT_UNIFIED_MIGRATION_EVIDENCE;
if (!evidence || !path.isAbsolute(evidence) || fs.existsSync(evidence)) throw new Error('A fresh absolute migration evidence directory is required');
if (target && fs.realpathSync(target) === '/Users/mac/Applications/OpenBot.app') throw new Error('Canonical installation is forbidden');
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
const home = path.join(evidence, 'owned-profile'), boundFiles = path.join(evidence, 'owned-bound-files');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const scope = { spaceId: 'personal', scopeRevision: 1 };
const message = { id: 'migration-offline-fixture-message', role: 'user', text: 'Explicit offline migration fixture message; no provider was invoked.', ts: 1792512000000 };
const draft = { text: 'Migration fixture draft', selectionStart: 3, selectionEnd: 8, scrollTop: 0 };
const report = { schema: 'openbot.actual-migration-lifecycle/1', ok: false, startedAt: new Date().toISOString(), target: target || null,
  harnessSha256: sha(fs.readFileSync(__filename)),
  historical, sourceManifestSha256: null, stages: [], launches: [], checks: [], fixture: { providerUsed: false, offlineMessage: true },
  limits: ['Historical installation backup only; current active home and canonical App are untouched.',
    'All outbound network is denied by an explicit test preloader before application main. No connect/probe/provider action is requested.',
    'New message is an offline append through the real transcript store after all writers and helper have exited.',
    'External bound directory remains at its authorized original path during restore; its file identity is retained, not silently rebound to copied inodes.',
    'Old pre-upgrade archive is restored into a new directory for inspection only; no old binary is launched.'] };
const save = () => fs.writeFileSync(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
function check(condition, name) { assert(condition, name); report.checks.push(name); save(); }
function read(file) { const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); try { return fs.readFileSync(fd); } finally { fs.closeSync(fd); } }
function copyPrivate(from, to) {
  const stat = fs.lstatSync(from); assert(!stat.isSymbolicLink(), 'Source links forbidden');
  if (stat.isDirectory()) { fs.mkdirSync(to, { mode: 0o700 }); for (const name of fs.readdirSync(from).sort()) copyPrivate(path.join(from, name), path.join(to, name)); }
  else { assert(stat.isFile() && stat.nlink === 1); const fd = fs.openSync(to, 'wx', 0o600); try { fs.writeFileSync(fd, read(from)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
}
const originalManifest = JSON.parse(read(sourceManifest));
report.sourceManifestSha256 = sha(read(sourceManifest));
function verifyHistorical() {
  const files = [];
  function walk(dir, prefix = '') {
    for (const name of fs.readdirSync(dir).sort()) {
      const relativePath = prefix ? prefix + '/' + name : name, file = path.join(dir, name), stat = fs.lstatSync(file), expected = originalManifest[relativePath];
      assert(expected && !stat.isSymbolicLink(), 'Historical manifest entry mismatch');
      if (stat.isDirectory()) { assert.equal(expected.type, 'directory'); walk(file, relativePath); }
      else { assert(stat.isFile() && expected.type === 'file'); const digest = sha(read(file)); assert.equal(digest, expected.sha256); assert.equal(stat.size, expected.bytes); files.push({ relativePath, size: stat.size, sha256: digest }); }
    }
  }
  walk(source); assert.equal(files.length, Object.values(originalManifest).filter(item => item.type === 'file').length);
  assert.equal(sha(read(sourceManifest)), report.sourceManifestSha256); return files;
}
function logicalSqlite(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const schema = db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all();
    const tables = schema.filter(row => row.type === 'table').map(row => {
      const stmt = db.prepare('SELECT * FROM "' + row.name.replaceAll('"', '""') + '"'); stmt.setReadBigInts(true);
      return { name: row.name, rows: stmt.all().map(value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { sqliteInt64: String(item) } : item)).sort() };
    });
    return sha(JSON.stringify({ version: db.prepare('PRAGMA user_version').get().user_version, schema, tables }));
  } finally { db.close(); }
}

// This runs via Electron's -r option before product main.js. It changes no
// business source and records counts only, never URLs, credentials or bodies.
function offlinePreloader(options) {
  const fs = require('node:fs'), path = require('node:path'), { app, dialog, net: electronNet } = require('electron');
  const counts = {}, events = [], recentPaths = [], log = path.join(options.evidence, 'offline-' + process.pid + '.json');
  const originalLstat = fs.lstatSync;
  fs.lstatSync = function (filename, ...args) {
    const stat = originalLstat.call(this, filename, ...args);
    if (!stat) return stat;
    recentPaths.push({ path: String(filename), links: String(stat.nlink), directory: stat.isDirectory(), file: stat.isFile(), symlink: stat.isSymbolicLink() });
    if (recentPaths.length > 80) recentPaths.shift(); return stat;
  };
  const record = () => fs.writeFileSync(log, JSON.stringify({ pid: process.pid, installedBeforeReady: true, counts, events }), { mode: 0o600 });
  const denied = kind => { counts[kind] = (counts[kind] || 0) + 1; record(); return Object.assign(new Error('Explicit offline migration harness denied ' + kind), { code: 'MIG_OFFLINE' }); };
  require('node:net').Socket.prototype.connect = function () { process.nextTick(() => this.destroy(denied('node-socket'))); return this; };
  globalThis.fetch = async () => { throw denied('node-fetch'); };
  electronNet.request = () => { throw denied('electron-request'); };
  electronNet.fetch = async () => { throw denied('electron-fetch'); };
  app.commandLine.appendSwitch('disable-background-networking'); app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
  app.on('session-created', session => session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, callback) => { denied('chromium-request'); callback({ cancel: true }); }));
  const cp = require('node:child_process');
  for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
    const original = cp[method]; cp[method] = function (file, args, ...rest) {
      const helper = file === process.execPath && Array.isArray(args) && args[0]?.endsWith('/src/unified-workspace-profile.js') && args[1] === '--archive-after-exit' && args[2] === options.home;
      const localInspection = ['ps', 'sysctl', 'which', 'uname', 'git'].includes(path.basename(String(file))) && Array.isArray(args);
      if (!helper && !localInspection) throw denied('child-' + method);
      return original.call(this, file, args, ...rest);
    };
  }
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [options.boundFiles] });
  dialog.showErrorBox = (title, detail) => { events.push({ errorBox: true, titleSha256: require('node:crypto').createHash('sha256').update(title).digest('hex'), detailSha256: require('node:crypto').createHash('sha256').update(detail).digest('hex') }); record(); };
  dialog.showMessageBox = async () => { events.push({ shutdownDialog: true }); record(); return { response: 0 }; };
  // Lazy observation must not load product modules from Electron's own app
  // before its actual app path is installed. Hook the known module on load.
  const Module = require('node:module'), originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const value = originalLoad.apply(this, arguments);
    if ((String(request).endsWith('unified-workspace-recovery') || String(request).endsWith('unified-workspace-recovery.js')) && !value.__migrationObserved) {
      Object.defineProperty(value, '__migrationObserved', { value: true });
      const verify = value.verifyArchive;
      value.verifyArchive = async input => {
        events.push({ verify: 'start', directory: input.archiveDirectory }); record();
        try { const result = await verify(input); events.push({ verify: 'done', directory: input.archiveDirectory }); record(); return result; }
        catch (error) { events.push({ verify: 'error', directory: input.archiveDirectory, code: error.code, stack: String(error.stack).split('\n').slice(0, 12), recentPaths: recentPaths.slice() }); record(); throw error; }
      };
    }
    if (String(request).endsWith('unified-workspace-profile') || String(request).endsWith('unified-workspace-profile.js')) {
      if (!value.__migrationObserved) {
        Object.defineProperty(value, '__migrationObserved', { value: true });
        const prepare = value.prepareUnifiedProfile;
        value.prepareUnifiedProfile = async input => {
          const status = () => { try { return JSON.parse(fs.readFileSync(input.home + '.unified-recovery/shutdown-pending.json')).status; } catch (_) { return null; } };
          events.push({ prepare: 'start', at: Date.now(), pending: status() }); record();
          try { const result = await prepare(input); events.push({ prepare: 'done', at: Date.now(), pending: status() }); record(); return result; }
          catch (error) { events.push({ prepare: 'error', code: error.code, stack: String(error.stack).split('\n').slice(0, 12), recentPaths: recentPaths.slice() }); record(); throw error; }
        };
      }
    }
    return value;
  };
  globalThis.__migrationOffline = { counts, evidence: options.evidence }; record();
}
let active;
async function launch(profile, label) {
  const guard = path.join(evidence, 'offline-' + label + '.cjs');
  fs.writeFileSync(guard, '(' + offlinePreloader.toString() + ')(' + JSON.stringify({ home: fs.realpathSync(profile), evidence, boundFiles }) + ');', { mode: 0o600, flag: 'wx' });
  const env = { ...process.env, OPENBOT_USERDATA: profile }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const app = await _electron.launch({ executablePath: target ? path.join(target, 'Contents/MacOS/OpenBot') : require('electron'), args: ['-r', guard, ...target ? [] : [root]], cwd: root, env, timeout: 45000 });
  const entry = { label, pid: app.process().pid, profile, startedAt: new Date().toISOString(), logs: { stdout: { bytes: 0 }, stderr: { bytes: 0 } } };
  const exit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  for (const stream of ['stdout', 'stderr']) app.process()[stream]?.on('data', data => { entry.logs[stream].bytes += data.length; });
  active = { app, entry, exit }; report.launches.push(entry); save();
  entry.runtime = await app.evaluate(({ app }) => {
    if (!globalThis.__migrationOffline) throw new Error('Offline preloader was not installed before main');
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/main.js'), fs = process.getBuiltinModule('fs'), path = process.getBuiltinModule('path'), crypto = process.getBuiltinModule('crypto');
    const files = ['main.js', 'preload.js', 'src/unified-workspace-profile.js', 'src/unified-workspace-recovery.js', 'src/unified-workspace-store.js', 'src/unified-workspace-service.js', 'src/unified-thread-store.js'];
    const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    return { ...load('./src/runtime-info').createRuntimeInfo({ root: app.getAppPath(), kind: 'desktop', packaged: app.isPackaged, appVersion: app.getVersion() }),
      appPath: app.getAppPath(), executableSha256: digest(process.execPath), criticalFiles: Object.fromEntries(files.map(file => [file, digest(path.join(app.getAppPath(), file))])) };
  });
  const page = await app.firstWindow(); await page.locator('#chat-input').waitFor({ state: 'attached', timeout: 30000 });
  active.page = page; save(); return active;
}
async function ipc(method, input = {}) {
  const result = await active.page.evaluate(({ method, input }) => window.grokbot[method](input), { method, input: { ...scope, ...input } });
  assert(result?.ok, method + ': ' + result?.code); return result;
}
const command = (action, operationId, input) => ipc('unifiedWorkspaceCommand', { action, operationId, ...input });
async function close({ wait = true } = {}) {
  const current = active; let timer;
  try { await Promise.race([current.app.close(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Owned App close timed out; profile and process retained')), 30000); })]); }
  finally { clearTimeout(timer); }
  current.entry.exit = await current.exit; assert.deepEqual(current.entry.exit, { code: 0, signal: null }); active = null;
  if (wait) current.entry.archive = await waitForProfileArchive({ home: current.entry.profile, timeoutMs: 90000 }); save(); return current.entry;
}
async function legacyProjection(expectedBots) {
  const before = await ipc('unifiedWorkspaceState'), threads = [];
  for (const thread of before.threads.filter(item => item.kind === 'daily')) {
    const detail = await ipc('unifiedWorkspaceDetail', { ref: { type: 'Thread', id: thread.id } });
    if (expectedBots) {
      const withoutAnchor = item => Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'id'));
      const original = expectedBots.find(bot => bot.id === thread.navigation?.botId); assert(original, 'Daily Thread must resolve an original Bot');
      assert.equal(sha(JSON.stringify(detail.messages.map(withoutAnchor))), sha(JSON.stringify((original.messages || []).map(withoutAnchor))), 'Legacy content fields must remain exact');
    }
    threads.push({ id: thread.id, botId: thread.navigation?.botId, count: detail.messages.length, messagesSha256: sha(JSON.stringify(detail.messages)) });
  }
  const state = await ipc('unifiedWorkspaceState');
  return { bots: state.bots.map(item => item.id).sort(), threads: threads.sort((a, b) => a.id.localeCompare(b.id)), count: threads.reduce((n, item) => n + item.count, 0), sourceRefsSha256: sha(JSON.stringify(state.bots.map(item => item.sourceRef))) };
}
async function verifyNew(ids, withMessage) {
  const state = await ipc('unifiedWorkspaceState');
  for (const [key, id] of [['projects', ids.project], ['tasks', ids.task], ['threads', ids.thread], ['roots', ids.root]]) assert.equal(state[key].filter(item => item.id === id).length, 1, 'Stable unique ' + key);
  const task = await ipc('unifiedWorkspaceDetail', { ref: { type: 'WorkTask', id: ids.task } });
  assert.deepEqual(task.relations.map(item => item.id).sort(), ids.taskRelations);
  assert.equal(task.entity.goal, 'Explicit offline migration fixture task');
  const project = await ipc('unifiedWorkspaceDetail', { ref: { type: 'Project', id: ids.project } });
  assert.equal(project.entity.name, 'Migration fixture project');
  assert.deepEqual(project.relations.map(item => item.id).sort(), ids.projectRelations);
  const detail = await ipc('unifiedWorkspaceDetail', { ref: { type: 'Thread', id: ids.thread } }); assert.deepEqual(detail.draft, draft);
  assert.deepEqual(detail.messages, withMessage ? [message] : []);
  const lookup = await ipc('unifiedWorkspaceSearch', { rootId: ids.root, queryId: 'migration-lookup-' + crypto.randomUUID(), kind: 'content', query: 'migration_fixture_search_token' });
  const file = lookup.items.find(item => item.fileId === ids.file); assert(file, 'Persisted file identity unavailable');
  const preview = await ipc('unifiedWorkspacePreview', { rootId: ids.root, fileId: ids.file, expectedRevision: file.revision, line: 1 });
  assert.equal(sha(preview.text), report.fixture.boundFileSha256);
  return { taskRelations: task.relations.map(item => item.id).sort(), projectRelations: project.relations.map(item => item.id).sort(), messagesSha256: sha(JSON.stringify(detail.messages)), draftSha256: sha(JSON.stringify(detail.draft)), fileId: file.fileId };
}

(async () => {
  const originals = verifyHistorical();
  const includePaths = fs.readdirSync(source).filter(name => !RUNTIME_ENTRIES.has(name) && name !== MARKER).sort();
  fs.mkdirSync(home, { mode: 0o700 }); for (const name of includePaths) copyPrivate(path.join(source, name), path.join(home, name));
  const copied = originals.filter(item => includePaths.includes(item.relativePath.split('/')[0]));
  for (const item of copied) assert.equal(sha(read(path.join(home, item.relativePath))), item.sha256);
  const sqlite = new Map(copied.filter(item => read(path.join(home, item.relativePath)).subarray(0, 16).toString('binary') === 'SQLite format 3\0').map(item => [item.relativePath, logicalSqlite(path.join(home, item.relativePath))]));
  const legacy = JSON.parse(read(path.join(home, 'bots.json'))), configSha256 = sha(read(path.join(home, 'config.json')));
  assert.equal(legacy.bots.length, 5); assert.equal(legacy.bots.reduce((n, bot) => n + (bot.messages || []).length, 0), 8);
  for (const bot of legacy.bots) assert(!bot.channels?.telegram?.connected && !bot.channels?.telegram?.token, 'Historical Telegram must be disconnected');
  report.source = { files: originals.length, copiedFiles: copied.length, includePaths, sqlite: [...sqlite].map(([relativePath, logicalSha256]) => ({ relativePath, logicalSha256 })), bots: 5, messages: 8, configSha256 };
  function verifyPre(home) {
    for (const item of copied) {
      if (sqlite.has(item.relativePath)) assert.equal(logicalSqlite(path.join(home, item.relativePath)), sqlite.get(item.relativePath), 'Original SQLite schema/row hash: ' + item.relativePath);
      else if (!/-(?:wal|shm)$/.test(item.relativePath) || !sqlite.has(item.relativePath.replace(/-(?:wal|shm)$/, ''))) assert.equal(sha(read(path.join(home, item.relativePath))), item.sha256, 'Original bytes: ' + item.relativePath);
    }
  }
  fs.mkdirSync(boundFiles, { mode: 0o700 }); const content = 'migration_fixture_search_token\nExplicit synthetic file for migration acceptance.\n';
  fs.writeFileSync(path.join(boundFiles, 'migration-fixture.txt'), content, { mode: 0o600 }); report.fixture.boundFileSha256 = sha(content);
  await launch(home, 'initial');
  const marker = JSON.parse(read(path.join(home, MARKER))); assert(marker.preUpgradeArchive); report.preUpgradeArchive = marker.preUpgradeArchive;
  await recovery.verifyArchive({ archiveDirectory: marker.preUpgradeArchive }); verifyPre(path.join(marker.preUpgradeArchive, 'data/profile'));
  check(true, 'Actual startup pre-upgrade backup retains every selected original ordinary file and logical SQLite schema/row digest');
  const first = await legacyProjection(legacy.bots); assert.equal(first.count, 8); assert.deepEqual(await legacyProjection(legacy.bots), first); report.legacyProjection = first;
  const state = await ipc('unifiedWorkspaceState'), botRef = { type: 'BotInstanceRef', id: state.bots[0].id };
  const project = (await command('createProject', 'migration-project', { name: 'Migration fixture project' })).entity;
  const task = (await command('createTask', 'migration-task', { ownerBotRef: botRef, goal: 'Explicit offline migration fixture task', primaryProjectId: project.id })).entity;
  const thread = (await command('createThread', 'migration-thread', { botRef, taskId: task.id, title: 'Migration fixture Thread' })).entity;
  await command('saveDraft', 'migration-draft', { threadId: thread.id, draft });
  const relation = (await command('relate', 'migration-bot-project', { subjectRef: botRef, predicate: 'bot_owns_project', objectRef: { type: 'Project', id: project.id } })).entity;
  const binding = (await ipc('unifiedWorkspaceBindRoot', { projectId: project.id, operationId: 'migration-bind-root' })).entity;
  await ipc('unifiedWorkspaceReindex', { rootId: binding.id });
  const lookup = await ipc('unifiedWorkspaceSearch', { rootId: binding.id, queryId: 'migration-initial-search', kind: 'content', query: 'migration_fixture_search_token' });
  assert.equal(lookup.items.length, 1); const file = lookup.items[0];
  const taskDetail = await ipc('unifiedWorkspaceDetail', { ref: { type: 'WorkTask', id: task.id } });
  const projectDetail = await ipc('unifiedWorkspaceDetail', { ref: { type: 'Project', id: project.id } });
  const ids = { project: project.id, task: task.id, thread: thread.id, root: binding.id, file: file.fileId, explicitRelation: relation.id,
    taskRelations: taskDetail.relations.map(item => item.id).sort(), projectRelations: projectDetail.relations.map(item => item.id).sort() }; report.fixture.ids = ids;
  report.fixture.initial = await verifyNew(ids, false);
  fs.writeFileSync(path.join(home, 'migration-fixture-artifact.txt'), content, { mode: 0o600, flag: 'wx' });
  // An explicitly synthetic 64 MiB/128-file hold makes the immediate restart
  // exercise a live helper lease, without invoking any system disk-full state.
  const pressure = path.join(home, 'migration-private-pressure'); fs.mkdirSync(pressure, { mode: 0o700 });
  for (let i = 0; i < 128; i++) fs.writeFileSync(path.join(pressure, String(i)), Buffer.alloc(512 * 1024, 7), { mode: 0o600 });
  report.fixture.pressure = { files: 128, bytes: 64 * 1024 * 1024, purpose: 'Keep helper lease live for immediate restart; synthetic private fixture, no disk-full simulation' };
  await close({ wait: false });
  report.pendingAtImmediateRestart = JSON.parse(read(home + '.unified-recovery/shutdown-pending.json')).status;
  await launch(home, 'immediate-restart');
  await ipc('unifiedWorkspaceState'); assert.equal(JSON.parse(read(home + '.unified-recovery/shutdown-pending.json')).status, 'complete');
  report.launches[0].archive = await waitForProfileArchive({ home, timeoutMs: 90000 });
  assert.deepEqual(await legacyProjection(legacy.bots), first); assert.deepEqual(await verifyNew(ids, false), report.fixture.initial);
  assert.equal((await command('createProject', 'migration-project', { name: 'Migration fixture project' })).entity.id, ids.project);
  assert.equal((await command('createTask', 'migration-task', { ownerBotRef: botRef, goal: 'Explicit offline migration fixture task', primaryProjectId: project.id })).entity.id, ids.task);
  assert.equal((await command('createThread', 'migration-thread', { botRef, taskId: task.id, title: 'Migration fixture Thread' })).entity.id, ids.thread);
  check(true, 'Immediate actual Electron restart waits for prior helper completion, preserving unique identities, source anchors, draft, relations and indexed file ID');
  await close();
  const transcript = openUnifiedThreadStore({ dir: path.join(home, 'unified-workspace/transcripts'), authorize: input => input.spaceId === scope.spaceId && input.threadId === ids.thread });
  transcript.append({ ...scope, threadId: ids.thread, operationId: 'migration-offline-message', messages: [message] });
  assert(transcript.append({ ...scope, threadId: ids.thread, operationId: 'migration-offline-message', messages: [message] }).duplicate);
  await launch(home, 'offline-fixture-read'); report.fixture.withMessage = await verifyNew(ids, true); assert.deepEqual(await legacyProjection(legacy.bots), first);
  const closed = await close(); report.postUpgradeArchive = closed.archive.archiveDirectory;
  const manifest = JSON.parse(read(path.join(report.postUpgradeArchive, 'manifest.json')));
  assert(manifest.files.some(item => item.path === 'data/profile/unified-workspace/file-index/file-identities.sqlite'));
  assert(manifest.files.some(item => item.path.startsWith('data/profile/Local Storage/')));
  assert.equal(sha(await recovery.readArchiveFile({ archiveDirectory: report.postUpgradeArchive, relativePath: 'data/profile/migration-fixture-artifact.txt', authorize: () => true })), report.fixture.boundFileSha256);
  const archivedTask = await recovery.readArchiveMetadata({ archiveDirectory: report.postUpgradeArchive, relativePath: 'data/profile/unified-workspace/workspace.db', spaceId: scope.spaceId, type: 'WorkTask', authorize: () => true });
  assert(archivedTask.some(item => item.id === ids.task && item.goal === task.goal));
  const restored = await recovery.restoreWorkspaceArchive({ archiveDirectory: report.postUpgradeArchive, destination: path.join(evidence, 'post-upgrade-restored') });
  const restoredHome = restored.roots[0].path; report.restoredHome = restoredHome;
  assert.equal(sha(read(path.join(restoredHome, 'config.json'))), configSha256);
  await launch(restoredHome, 'restored-reupgrade'); assert.deepEqual(await legacyProjection(legacy.bots), first); assert.deepEqual(await verifyNew(ids, true), report.fixture.withMessage); await close();
  check(true, 'Post-upgrade archive owner readback and actual restored/reupgraded App retain exact new task/message IDs, bodies, draft, relation IDs, file identity and persistent browser data');
  const old = await recovery.restoreWorkspaceArchive({ archiveDirectory: report.preUpgradeArchive, destination: path.join(evidence, 'pre-upgrade-inspection-only') });
  verifyPre(old.roots[0].path); assert(!fs.existsSync(path.join(old.roots[0].path, 'unified-workspace'))); report.preUpgradeInspectionHome = old.roots[0].path;
  check(true, 'Old rollback material is intact in a separate pre-upgrade directory; no upgraded sidecars and no old binary execution');
  assert.equal(sha(read(path.join(home, 'config.json'))), configSha256); assert.deepEqual(verifyHistorical(), originals);
  report.originalUnchanged = true;
  for (const item of report.launches) item.offline = JSON.parse(read(path.join(evidence, 'offline-' + item.pid + '.json')));
  if (target) assert.equal(new Set(report.launches.map(item => item.runtime.build.sourceSha256)).size, 1, 'Packaged fingerprint changed during acceptance');
  report.ok = true; report.finishedAt = new Date().toISOString(); save();
  console.log(JSON.stringify({ ok: true, evidence, launches: report.launches.length, bots: 5, legacyMessages: 8, checks: report.checks.length, originalUnchanged: true }));
})().catch(async error => {
  report.failure = { code: error.code || error.name, message: String(error.message).slice(0, 500), stack: String(error.stack).split('\n').slice(0, 7) };
  // Use only normal close. A stuck owned process is retained for diagnosis;
  // this harness never kills a process or erases a profile after failure.
  if (active) try { await close(); } catch (closeError) { report.closeFailure = { code: closeError.code, message: closeError.message }; }
  try { verifyHistorical(); report.originalUnchanged = true; } catch (_) { report.originalUnchanged = false; }
  save(); console.error(JSON.stringify({ ok: false, evidence, code: report.failure.code, originalUnchanged: report.originalUnchanged })); process.exitCode = 1;
});
