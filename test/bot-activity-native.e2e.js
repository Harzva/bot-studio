'use strict';
// Real Electron/preload/main/worker acceptance. Run only in the parent's reserved
// GUI window; every profile, provider and message below is an owned fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const http = require('node:http'), { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { createIsolatedUiHome } = require('./full-integration-candidate-helper');
const { seed, write, until, gracefulClose } = require('./org-chart-fixtures');
const { more } = require('./ui-helpers');
const { BotActivityLedger } = require('../src/bot-activity-ledger');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const { verifyArchive } = require('../src/unified-workspace-recovery');
const { fingerprint } = require('../src/build-fingerprint');
const R = process.env.OPENBOT_ACTIVITY_ACCEPTANCE_RUN || '/Volumes/T7/Builds/openbot-bot-analytics/run-6yb5ie5n', root = path.resolve(__dirname, '..');
assert(path.isAbsolute(R) && R.startsWith('/Volumes/T7/Builds/'));
assert.equal(fs.realpathSync(R), R, 'Acceptance run must be a physical owned T7 directory');
const out = process.env.OPENBOT_UI_EVIDENCE, candidate = process.env.OPENBOT_ACTIVITY_CANDIDATE_APP;
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const volume = execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/T7']);
const volumeField = key => execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', '-'], { input: volume, encoding: 'utf8' }).trim();
assert.equal(volumeField('VolumeUUID'), 'B019D3F1-0252-492E-9BEB-5AB258838080'); assert.equal(volumeField('FilesystemType'), 'apfs');
const capacity = fs.statfsSync('/Volumes/T7'); assert(capacity.bavail * capacity.bsize > 10 * 1024 ** 3);
assert.equal(root, R + '/source'); assert(out && path.isAbsolute(out) && out.startsWith(R + '/evidence/'));
assert(process.env.TMPDIR?.startsWith(R + '/tmp/'), 'Set a fresh owned T7 TMPDIR under this run');
assert.equal(fs.realpathSync(process.env.TMPDIR), path.resolve(process.env.TMPDIR));
assert(!fs.existsSync(path.join(out, 'verification.json')), 'Use a fresh evidence directory');
fs.mkdirSync(out, { recursive: true, mode: 0o700 }); assert.equal(fs.realpathSync(out), out);
const sourceStart = fingerprint(root), harnessStart = hash(__filename);
let packageIdentity = null;
if (candidate) {
  assert.match(candidate, /^\/Volumes\/T7\/OpenBot\/build-runs\/build\.[^/]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/);
  assert.equal(fs.realpathSync(candidate), candidate);
  const archive = path.join(candidate, 'Contents/Resources/app.asar'), asar = require('@electron/asar');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  assert.equal(build.sourceSha256, sourceStart.sourceSha256);
  assert.deepEqual(build.uiBaseline, require('../scripts/check-ui-baseline').checkUiBaseline(root));
  require('../scripts/release-check').verifyPackagedApp(asar, archive, build, require('../package.json'), require('../package-lock.json'));
  packageIdentity = { app: candidate, sourceSha256: build.sourceSha256, asarSha256: hash(archive) };
}
const owned = createIsolatedUiHome('activity-native-');
assert(owned.owned.startsWith(R + '/tmp/')); const ledgerFile = path.join(owned.profile, 'bot-activity.json');
const legacyFile = path.join(owned.profile, 'bot-call-stats.json');
const checks = [], shots = [], exits = [], identities = [], errors = [], snapshots = [], requests = [], archiveWaits = [];
let app, page, server, failure, legacyHash, attribution;
const record = name => { checks.push(name); console.log('PASS ' + name); };
async function invoke(method, input) { return page.evaluate(({ method, input }) => window.grokbot[method](input), { method, input }); }
async function snapshot(query, label) {
  const result = await invoke('botDashboardSnapshot', query); assert.equal(result.ok, true, JSON.stringify(result));
  assert(!/ACTIVITY_PRIVATE|OWNED_PRIVATE_|OWNED_GRAPH_LOOPBACK_KEY|deleted_peer|127\.0\.0\.1|apiKey/.test(JSON.stringify(result)));
  if (label) snapshots.push({ label, result }); return result;
}
async function launch(label) {
  app = await _electron.launch({ executablePath: candidate ? path.join(candidate, 'Contents/MacOS/OpenBot') : require('electron'), args: candidate ? [] : [root], cwd: root, env: owned.env, timeout: 35000 });
  page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', e => errors.push(e.message));
  await page.locator('#chat-input').waitFor();
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), profile: app.getPath('userData'), packaged: app.isPackaged, version: app.getVersion(), pid: process.pid }));
  assert.equal(identity.path, candidate ? path.join(candidate, 'Contents/Resources/app.asar') : root);
  assert.equal(identity.profile, owned.profile); assert.equal(identity.packaged, !!candidate);
  if (candidate) { assert.equal(identity.version, require('../package.json').version); assert.equal((await invoke('info')).runtime.build.sourceSha256, sourceStart.sourceSha256); }
  identities.push({ label, ...identity }); await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 900));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
}
// The detached shutdown archive helper keeps copying the profile after the
// parent process exits; seeding the ledger or relaunching while it is still
// copying fails the fenced backup with SOURCE_CHANGED. Settle the shared
// archive wait after the 45s graceful quit and before any seed/reopen: the
// receipt must be complete, from this same just-exited parent pid, with the
// full helper identity (boot/PID/start) gone and a verified archive. Pending,
// failed, wrong-identity or invalid receipts throw here and block seed/reopen.
const ARCHIVE_SETTLE_MS = 60000;
function helperIdentityComplete(helper) {
  return !!helper && Number.isSafeInteger(helper.pid) && helper.pid > 0 &&
    typeof helper.boot === 'string' && helper.boot.length > 0 &&
    typeof helper.started === 'string' && helper.started.length > 0;
}
async function waitForCloseArchive(proof) {
  const startedAt = Date.now(), entry = { pid: proof?.pid, ok: false };
  archiveWaits.push(entry);
  try {
    const archive = await waitForProfileArchive({ home: owned.profile, timeoutMs: ARCHIVE_SETTLE_MS });
    entry.pending = archive; entry.status = archive?.status;
    if (archive?.status !== 'complete') {
      const error = new Error('Profile archive did not complete before seed/reopen: ' + (archive?.status || 'missing'));
      error.code = 'UW_PROFILE_ARCHIVE_PENDING'; throw error;
    }
    if (!Number.isSafeInteger(proof?.pid) || proof.pid < 1 || archive.parent?.pid !== proof.pid) {
      const error = new Error('Profile archive parent pid ' + archive.parent?.pid + ' does not match just-exited pid ' + proof?.pid);
      error.code = 'UW_PROFILE_RECOVERY_REQUIRED'; throw error;
    }
    if (!helperIdentityComplete(archive.helper)) {
      const error = new Error('Profile archive helper identity is incomplete');
      error.code = 'UW_PROFILE_RECOVERY_REQUIRED'; throw error;
    }
    // The shared waiter checks the full boot/PID/start identity before returning
    // complete. An unrelated process reusing this numeric PID must not block us.
    entry.helperExitConfirmedBy = 'waitForProfileArchive: boot/PID/start';
    const verified = await verifyArchive({ archiveDirectory: archive.archiveDirectory });
    entry.verification = verified;
    if (!verified || verified.valid !== true) {
      const error = new Error('Profile archive is not valid: ' + archive.archiveDirectory);
      error.code = 'UW_PROFILE_RECOVERY_REQUIRED'; throw error;
    }
    entry.archiveDirectory = archive.archiveDirectory; entry.valid = true; entry.ok = true;
    return entry;
  } catch (error) {
    entry.error = { code: error.code || null, message: error.message }; throw error;
  } finally {
    entry.waitedMs = Date.now() - startedAt;
  }
}
async function close() {
  if (!app) return; const closing = app; app = null; page = null;
  let proof;
  try { proof = await gracefulClose(closing, out, { timeoutMs: 45000 }); exits.push(proof); }
  catch (e) { exits.push(e.quitProof || { graceful: false, error: e.message }); throw e; }
  await waitForCloseArchive(proof);
}
async function dashboard() { await more(page, '#btn-bot-dashboard'); await page.locator('#org-bot-dashboard-activity-range').waitFor(); }
async function capture(name, width) {
  await (await app.browserWindow(page)).evaluate((win, width) => win.setSize(width, 900), width);
  await page.screenshot({ path: path.join(out, name + '.png') }); shots.push(name + '.png');
  const bounds = await page.locator('#org-workspaces-dialog .org-workspaces-window').boundingBox();
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  assert(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width + 1);
  assert(bounds.y + bounds.height <= viewport.height + 1);
}
const query = { botId: 'verify', range: '7d', timeZone: 'Asia/Shanghai', scope: 'class' };
(async () => {
  try {
    server = http.createServer(async (req, res) => {
      try {
        let raw = ''; for await (const part of req) raw += part;
        const body = JSON.parse(raw); assert(JSON.stringify(body.messages).includes('ACTIVITY_PRIVATE_LOOPBACK'));
        requests.push({ method: req.method, path: req.url, stream: !!body.stream });
        const choice = { choices: [{ delta: { content: 'Owned local response' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } };
        if (body.stream) { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('data: ' + JSON.stringify(choice) + '\n\ndata: [DONE]\n\n'); }
        else { choice.choices[0] = { message: { role: 'assistant', content: 'Owned local response' }, finish_reason: 'stop' }; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(choice)); }
      } catch (e) { errors.push('loopback: ' + e.message); res.writeHead(500); res.end('{}'); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    seed(owned.profile, 'http://127.0.0.1:' + server.address().port + '/v1');
    const state = JSON.parse(fs.readFileSync(path.join(owned.profile, 'bots.json')));
    state.bots = state.bots.filter(b => ['brain', 'verify'].includes(b.id)); state.activeId = 'verify'; write(path.join(owned.profile, 'bots.json'), state);
    write(legacyFile, { schema: 1, since: Date.now() - 20 * 86400000, bots: { verify: { total: 41, chat: 41, task: 0, space: 0 } }, spaces: {}, incomplete: false }); legacyHash = hash(legacyFile);
    await launch('empty');
    const empty = await snapshot(query, 'empty'); assert.equal(empty.activity.status, 'not-started'); assert.equal(empty.activity.summary.invocations, null);
    await dashboard(); assert.equal(await page.locator('#org-bot-dashboard-activity-range').inputValue(), '7d');
    await page.locator('#org-bot-dashboard-refresh').click(); await page.locator('#org-bot-dashboard-activity-range').waitFor();
    assert.equal(fs.existsSync(ledgerFile), false); assert.equal(hash(legacyFile), legacyHash); assert.equal(requests.length, 0);
    await page.keyboard.press('Escape'); record('actual default 7d dashboard reads leave absent ledger absent and legacy bytes unchanged');
    const a = await invoke('orgWorkspaceCreate', { name: 'Activity A', leaderBotId: 'brain', memberBotIds: ['brain', 'verify'] });
    const b = await invoke('orgWorkspaceCreate', { name: 'Activity B', leaderBotId: 'brain', memberBotIds: ['brain', 'verify'] });
    const aId = a.spaces.at(-1).id, bId = b.spaces.at(-1).id;
    const read = async (spaceId, botId) => (await invoke('orgWorkspaceInstanceRead', { spaceId, botId })).instance;
    attribution = { aId, bId, a: await read(aId, 'verify'), b: await read(bId, 'verify'), brain: await read(aId, 'brain') };
    assert.notEqual(attribution.a.instanceId, attribution.b.instanceId); await close();
    // Seed only while the App/worker has normally exited AND the detached
    // shutdown archive helper has fully settled; close() enforces that gate.
    // IDs/revisions are captured from the host, never rebuilt from current members.
    const now = Date.now(), ledger = new BotActivityLedger({ dir: owned.profile, now: () => now });
    const attr = (spaceId, instance) => ({ spaceId, workspaceInstanceId: instance.instanceId, workspaceInstanceRevision: instance.revision });
    const add = (id, extra = {}, age = 3600000) => {
      const startedAt = now - age;
      assert.equal(ledger.begin({ id, hostId: 'owned-native', botId: 'verify', source: 'task', kind: 'invocation', startedAt, selection: 'unknown', ...extra }), id);
      assert.equal(ledger.finish(id, { status: 'done', endedAt: startedAt + 1000 }), true);
    };
    add('seed_in', { taskId: 'pair_in', delegatorBotId: 'brain', ...attr(aId, attribution.a) });
    add('seed_retry', { taskId: 'pair_in', delegatorBotId: 'brain', ...attr(aId, attribution.a) }, 3500000);
    add('seed_out', { botId: 'brain', taskId: 'pair_out', delegatorBotId: 'verify', ...attr(aId, attribution.brain) });
    add('seed_other_space', attr(bId, attribution.b)); add('seed_unattributed'); add('seed_old', {}, 8 * 86400000);
    add('seed_deleted', { botId: 'deleted_peer', taskId: 'not_visible', delegatorBotId: 'verify' });
    const seededHash = hash(ledgerFile); await launch('seeded');
    const actual = await snapshot(query, 'class'); assert.equal(actual.activity.summary.invocations, 4);
    assert.equal(actual.activity.partners.length, 1); assert.equal(actual.activity.partners[0].botId, 'brain');
    assert.equal(actual.activity.partners[0].taskCount, 2); assert.equal(actual.activity.partners[0].incoming, 1); assert.equal(actual.activity.partners[0].outgoing, 1);
    const instance = await snapshot({ ...query, scope: 'instance', instanceId: attribution.a.instanceId }, 'instance'); assert.equal(instance.activity.summary.invocations, 2);
    const invalid = await invoke('botDashboardSnapshot', { ...query, scope: 'instance', instanceId: 'not-owned' }); assert.equal(invalid.ok, false); assert.equal(invalid.code, 'INVALID_ACTIVITY_REQUEST');
    const month = await snapshot({ ...query, range: '30d' }, '30d'); assert.equal(month.activity.summary.invocations, 5);
    assert.equal(hash(ledgerFile), seededHash); assert.equal(hash(legacyFile), legacyHash);
    record('real IPC verifies class and captured instance counts, range, partner dedup/direction and deleted-peer exclusion');
    await dashboard(); assert.equal(await page.locator('#org-bot-dashboard-activity-range').inputValue(), '7d');
    await page.locator('#org-bot-dashboard-subject-select').selectOption('verify');
    await until(async () => await page.locator('#org-bot-dashboard-profile .org-bot-dashboard-profile-name').textContent() === 'VerifyBot', 'selected Bot response rendered');
    assert.equal(await page.locator('[data-activity-metric="invocations"] .org-bot-dashboard-activity-value').innerText(), '4');
    await page.locator('#org-bot-dashboard-activity-scope').selectOption('instance'); await page.locator('#org-bot-dashboard-activity-instance').waitFor();
    await page.locator('#org-bot-dashboard-activity-instance').selectOption(attribution.a.instanceId);
    await until(async () => await page.locator('[data-activity-metric="invocations"] .org-bot-dashboard-activity-value').innerText() === '2', 'captured instance count rendered');
    await page.locator('#org-bot-dashboard-subject-select').selectOption('brain');
    await until(async () => await page.locator('#org-bot-dashboard-activity-scope').inputValue() === 'class', 'Bot change resets instance');
    assert.equal(await page.locator('#org-bot-dashboard-activity-instance').count(), 0);
    await page.locator('#org-bot-dashboard-activity-range').selectOption('30d');
    await until(async () => await page.locator('#org-bot-dashboard-activity-range').inputValue() === '30d' && await page.locator('.org-bot-dashboard-trend tbody tr').count() === 30, 'actual range refresh');
    await capture('activity-1440-light', 1440); await page.emulateMedia({ colorScheme: 'dark' }); await capture('activity-980-dark', 980);
    record('real rendered controls change range, reset instance on Bot switch and fit 1440/980 windows');
    await page.keyboard.press('Escape');
    await page.evaluate(() => { window.__activityChatEvents = []; window.grokbot.onDone(v => window.__activityChatEvents.push({ type: 'done', streamId: v.streamId })); window.grokbot.onError(v => window.__activityChatEvents.push({ type: 'error', message: v.message })); });
    const bot = page.locator('#bot-list .bot-item[data-id="verify"] .bot-select'); await bot.focus(); await bot.press('Enter');
    await page.locator('#chat-input').fill('ACTIVITY_PRIVATE_LOOPBACK never persist this prompt in analytics'); await page.locator('#btn-send').click();
    await until(() => page.evaluate(() => window.__activityChatEvents.length > 0), 'actual loopback chat finished');
    assert.equal((await page.evaluate(() => window.__activityChatEvents))[0].type, 'done'); assert.equal(requests.length, 1);
    await until(async () => (await snapshot(query)).activity.summary.invocations === 5, 'host worker invocation persisted');
    const disk = JSON.parse(fs.readFileSync(ledgerFile)); const real = disk.records.filter(r => !r.id.startsWith('seed_'));
    assert.equal(real.length, 1); assert.equal(real[0].source, 'chat'); assert.equal(real[0].status, 'done'); assert.equal(real[0].botId, 'verify');
    assert(!fs.readFileSync(ledgerFile, 'utf8').includes('ACTIVITY_PRIVATE')); assert.equal(hash(legacyFile), legacyHash);
    record('production chat host and worker persist one real terminal attempt; prompt absent and legacy frozen');
    const persisted = hash(ledgerFile); await close(); await launch('reopened');
    assert.equal((await snapshot(query, 'reopened')).activity.summary.invocations, 5); assert.equal(hash(ledgerFile), persisted);
    assert.equal(hash(legacyFile), legacyHash); assert.equal(requests.length, 1); assert.deepEqual(errors, []);
    await dashboard(); await capture('activity-reopened', 1440); await close();
    assert.equal(archiveWaits.length, 3); assert(archiveWaits.every(entry => entry.ok));
    assert.equal(fingerprint(root).sourceSha256, sourceStart.sourceSha256); assert.equal(hash(__filename), harnessStart);
    record('normal quit/reopen retains analytics without replay, and source/harness remain frozen');
  } catch (e) { failure = e; console.error(e.stack); }
  finally {
    try { await close(); } catch (e) { failure ||= e; }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    write(path.join(out, 'verification.json'), { ok: !failure, source: root, sourceSha256: sourceStart.sourceSha256, harnessSha256: harnessStart, packageIdentity,
      owned: owned.owned, profile: owned.profile, retainedOwnedProfile: true, checks, shots, exits, identities, errors, requests, snapshots, attribution, archiveWaits,
      hiddenPeerSemantics: 'Deleted/not-visible metadata peer excluded; hiddenBotIds remains a sidebar display collection.', failure: failure?.stack || null });
    if (failure) process.exitCode = 1;
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
