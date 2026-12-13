#!/usr/bin/env node
'use strict';

// Actual Electron, preload, IPC, Harness and durable meeting records. All data
// and HTTP endpoints belong to this test. Never launch the installed App, a
// real CLI, an external model or the user's default profile.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const http = require('node:http'), crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { seed, write, until, sleep, gracefulClose } = require('./org-chart-fixtures');
const { more } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { normalizeDocument } = require('../src/meeting-service');
const officePage = require('./office-page-harness');

const root = path.resolve(__dirname, '..'), sourceStart = fingerprint(root);
const harnessFiles = ['test/meetings.e2e.js', 'test/org-chart-fixtures.js', 'test/ui-helpers.js', 'test/office-page-harness.js'];
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const fileSha = file => sha(fs.readFileSync(file));
const harnessHashes = () => Object.fromEntries(harnessFiles.map(file => [file, fileSha(path.join(root, file))]));
const harnessStart = harnessHashes();
const selectedApp = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const canonical = path.join(os.homedir(), 'Applications', 'OpenBot.app');
if (selectedApp && (!selectedApp.endsWith('.app') || selectedApp === canonical ||
    (fs.existsSync(canonical) && fs.realpathSync(selectedApp) === fs.realpathSync(canonical)))) {
  throw new Error('Use a distinct owned candidate App, never the canonical App');
}
const asar = selectedApp && path.join(selectedApp, 'Contents/Resources/app.asar');
const asarStart = asar ? fileSha(asar) : null;
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-meetings-evidence-')));
const officeIdentity = officePage.admit(selectedApp,output,root,process.env.OPENBOT_E2E_APP);
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-meetings-owned-'));
const home = path.join(owned, 'data'), userHome = path.join(owned, 'user');
const downloads = path.join(output, 'owned-downloads');
const meetingFile = path.join(home, 'meetings/meetings.json');
const checks = [], screenshots = [], layouts = [], identities = [], teardown = [], errors = [];
const requests = [], delayedResponses = [], snapshots = [], recoveryFixtures = [];
const downloadObservers = [], downloadedFiles = [];
const participants = ['verify', 'build', 'longbot'];
const UI = {
  dialog: '#ob-meetings-dialog', list: '#ob-meetings-list', main: '#ob-meetings-main',
  title: '.ob-meetings-meeting-copy h3', new: '#ob-meetings-new',
  newTitle: '#ob-meetings-new-title', newTopic: '#ob-meetings-new-topic',
  chair: '#ob-meetings-new-chair', create: '#ob-meetings-new-submit',
  input: '#ob-meetings-composer-input', send: '#ob-meetings-send', stop: '#ob-meetings-stop-run',
  discussion: '#ob-meetings-tab-discussion', proposal: '#ob-meetings-tab-proposal',
  proposalInput: '#ob-meetings-proposal-input', finish: '#ob-meetings-finish',
  archive: '.ob-meetings-proposal-readonly', export: '#ob-meetings-export', status: '#ob-meetings-status'
};
let app, page, server, failure, held, mainMeetingId, manualMeetingId, recoveryMeetingId, recoveryRunId;
let modelFixtureError;

function record(name) { checks.push({ name, ok: true }); console.log('PASS ' + name); }
function tree(dir) {
  if (!fs.existsSync(dir)) return null;
  const result = [];
  function visit(base, prefix) {
    for (const name of fs.readdirSync(base).sort()) {
      const file = path.join(base, name), stat = fs.lstatSync(file), relative = prefix + name;
      assert(!stat.isSymbolicLink(), 'Owned fixture trees cannot contain symlinks');
      if (stat.isDirectory()) { result.push([relative + '/', stat.mode & 0o777]); visit(file, relative + '/'); }
      else result.push([relative, stat.mode & 0o777, fileSha(file)]);
    }
  }
  visit(dir, ''); return result;
}
async function invoke(method, value) {
  return page.evaluate(async ({ method, value }) => {
    try { return await window.grokbot[method](value); }
    catch (error) { return { rejected: true, message: error.message }; }
  }, { method, value });
}
function accepted(value) { assert(!value?.rejected, JSON.stringify(value)); return value; }
async function state() {
  const value = accepted(await invoke('meetingState'));
  assert(Array.isArray(value.meetings) && Array.isArray(value.bots));
  assert(!/OWNED_PRIVATE_|OWNED_SPACE_PRIVATE_|requestDigest|apiKey/.test(JSON.stringify(value)));
  return value;
}
async function view(meetingId, label) {
  const value = accepted(await invoke('meetingView', { meetingId }));
  assert.equal(value.meeting.id, meetingId);
  assert(!/OWNED_PRIVATE_|OWNED_SPACE_PRIVATE_|requestDigest|apiKey/.test(JSON.stringify(value)));
  if (label) snapshots.push({ label, value });
  return value;
}
async function settle(meetingId, runId, expected = 'done') {
  return until(async () => {
    const value = await view(meetingId), run = value.runs.find(item => item.id === runId);
    if (!run || run.status === 'running' || value.meeting.activeRun) return false;
    assert.equal(run.status, expected, JSON.stringify(run)); return value;
  }, 'meeting run ' + runId + ' ' + expected);
}
async function selected(meetingId) {
  await until(async () => await page.locator(UI.list + ' [aria-current="true"]').getAttribute('data-meeting-id') === meetingId &&
    await page.evaluate(id => window.OpenBotMeetings.getMeeting()?.meeting.id === id, meetingId), 'selected meeting ' + meetingId);
}
async function select(meetingId) {
  await page.locator(UI.list + ' [data-meeting-id="' + meetingId + '"]').click(); await selected(meetingId);
}
async function capture(name) {
  await sleep(150);
  await page.screenshot({ path: path.join(output, name + '.png') }); screenshots.push(name + '.png');
  layouts.push(await page.evaluate(name => {
    const modal = document.querySelector('#ob-meetings-dialog .ob-meetings-window')?.getBoundingClientRect();
    return { name, width: innerWidth, height: innerHeight, dark: matchMedia('(prefers-color-scheme: dark)').matches,
      modal: modal ? { x: modal.x, y: modal.y, width: modal.width, height: modal.height } : null };
  }, name));
}
async function installDownloadObserver(label) {
  const observation = await (await app.browserWindow(page)).evaluate((win, options) => {
    const fs = process.getBuiltinModule('node:fs'), path = process.getBuiltinModule('node:path');
    const fixture = globalThis.__meetingDownloads = { entries: [], webContentsId: win.webContents.id };
    const emit = value => { fixture.entries.push(value); fs.appendFileSync(options.eventsFile, JSON.stringify(value) + '\n', { mode: 0o600 }); };
    const listener = (_event, item, initiator) => {
      const filename = item.getFilename();
      emit({ event: 'will-download', at: Date.now(), filename, url: item.getURL(), mimeType: item.getMimeType(),
        totalBytes: item.getTotalBytes(), receivedBytes: item.getReceivedBytes(), webContentsId: initiator?.id || null });
      if (!/^OpenBot-meeting-[A-Za-z0-9_-]+\.md$/.test(filename) || path.basename(filename) !== filename || initiator?.id !== fixture.webContentsId) {
        emit({ event: 'unexpected-download-rejected', at: Date.now(), filename }); item.cancel(); return;
      }
      const target = path.join(options.downloads, filename); item.setSavePath(target);
      emit({ event: 'owned-save-path', at: Date.now(), target });
      item.on('updated', (_event, state) => emit({ event: 'updated', at: Date.now(), state,
        receivedBytes: item.getReceivedBytes(), totalBytes: item.getTotalBytes() }));
      item.once('done', (_event, state) => emit({ event: 'done', at: Date.now(), state, filename,
        savePath: item.getSavePath(), receivedBytes: item.getReceivedBytes(), totalBytes: item.getTotalBytes() }));
    };
    win.webContents.session.on('will-download', listener);
    return { label: options.label, pid: process.pid, webContentsId: fixture.webContentsId,
      installedBeforeAnyTestAction: true, actualElectronSession: true, setsOwnedSavePath: true,
      synthesizesDownload: false, observerActiveUntilNormalQuit: true };
  }, { label, downloads, eventsFile: path.join(output, 'downloads-' + app.process().pid + '.jsonl') });
  downloadObservers.push(observation);
}
async function downloadEntries() { return app.evaluate(() => globalThis.__meetingDownloads.entries); }
async function launch(label) {
  officePage.admit(selectedApp,output,root,process.env.OPENBOT_E2E_APP);
  let env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) ||
      ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
  Object.assign(env, { HOME: userHome, OPENBOT_USERDATA: home, PATH: '/usr/bin:/bin' });
  if(officePage.isOffice(selectedApp))env=officePage.environment({owned,home,userHome});
  const executable = selectedApp && path.join(selectedApp, 'Contents/MacOS/OpenBot');
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 35000 });
  page = await app.firstWindow(); page.setDefaultTimeout(12000); page.on('pageerror', error => errors.push(error.message));
  await installDownloadObserver(label);
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1420, 960));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), home: app.getPath('userData'),
    version: app.getVersion(), packaged: app.isPackaged, pid: process.pid }));
  assert.equal(identity.path, selectedApp ? asar : root); assert.equal(identity.home, home);
  assert.equal(identity.packaged, Boolean(selectedApp)); assert.equal(identity.version, require('../package.json').version);
  if (selectedApp) {
    const info = accepted(await invoke('info'));
    assert.equal(info.runtime.build.sourceSha256, sourceStart.sourceSha256);
    identity.sourceSha256 = info.runtime.build.sourceSha256; identity.asarSha256 = fileSha(asar);
    assert.equal(identity.asarSha256, asarStart);
  }
  identities.push({ label, ...identity }); await sleep(300);
}
async function close(label) {
  if (!app) return;
  const closing = app, childPid = closing.process().pid;
  const observer = downloadObservers.findLast(item => item.pid === childPid);
  if (observer) {
    try { observer.entries = await downloadEntries(); }
    catch (error) { observer.snapshotError = error.message; failure ||= error; }
  }
  app = null; page = null;
  try {
    const proof = officePage.isOffice(selectedApp)?await officePage.close(closing,output,home):await gracefulClose(closing, output);
    teardown.push({ label, ...proof });
    write(path.join(output, 'lifecycle-' + childPid + '.json'), { label, ...proof });
  } catch (error) {
    const proof = { label, ...(error.quitProof || { graceful: false, error: error.message }) };
    teardown.push(proof); write(path.join(output, 'lifecycle-' + childPid + '.json'), proof); throw error;
  }
}
async function openRoom() {
  await more(page, '#btn-meetings'); await page.locator(UI.dialog).waitFor({ state: 'visible' });
  await until(async () => !(await page.locator(UI.status).innerText()).includes('正在读取'), 'meeting room initial state');
}
async function createUI(title, topic, ids = participants, chair = ids[0]) {
  await page.locator(UI.new).click(); await page.locator(UI.newTitle).fill(title); await page.locator(UI.newTopic).fill(topic);
  for (const botId of ids) await page.locator('.ob-meetings-participant-option input[value="' + botId + '"]').check();
  await page.locator(UI.chair).selectOption(chair); await page.locator(UI.create).click();
  const room = await until(async () => (await state()).meetings.find(item => item.title === title), 'created meeting ' + title);
  await selected(room.id); await page.locator(UI.input).waitFor({ state: 'visible' }); return room.id;
}
async function sendUI(meetingId, marker) {
  await page.locator(UI.input).fill(marker); await page.locator(UI.send).click();
  const value = await until(async () => {
    const value = await view(meetingId);
    const message = value.messages.find(item => item.role === 'user' && item.text === marker);
    return message ? { value, runId: message.runId } : false;
  }, 'user meeting message saved ' + marker);
  return value.runId;
}

// Delay the actual production result after its permission checks. This wrapper
// never invents service data, bypasses a handler or replaces the preload bridge.
async function holdView(meetingId) {
  delayedResponses.push(await app.evaluate(({ ipcMain }, meetingId) => {
    if (!(ipcMain._invokeHandlers instanceof Map)) throw new Error('Review pinned Electron IPC registry');
    const channel = 'meetings:view', original = ipcMain._invokeHandlers.get(channel);
    if (typeof original !== 'function') throw new Error('Production meetings view handler missing');
    const fixture = globalThis.__meetingViewDelay = { original, meetingId, pending: false, restored: false, holdNext: true };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (...args) => {
      const actual = await original(...args);
      if (fixture.holdNext && args[1]?.meetingId === meetingId) {
        fixture.holdNext = false; fixture.pending = true;
        await new Promise(resolve => { fixture.release = resolve; }); fixture.pending = false;
      }
      return actual;
    });
    return { channel, meetingId, wrapsProductionHandler: true, suppliesSyntheticResponse: false };
  }, meetingId));
}
async function releaseView() {
  await app.evaluate(() => {
    const fixture = globalThis.__meetingViewDelay;
    if (!fixture?.release) throw new Error('Actual view delay was not reached'); fixture.release();
  });
  await until(() => app.evaluate(() => !globalThis.__meetingViewDelay.pending), 'actual view result released');
  await app.evaluate(({ ipcMain }) => {
    const fixture = globalThis.__meetingViewDelay;
    ipcMain.removeHandler('meetings:view'); ipcMain.handle('meetings:view', fixture.original); fixture.restored = true;
  });
  delayedResponses.at(-1).restoredOriginalHandler = true;
}

function modelResponse(res, body, answer) {
  if (body.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: answer }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }) + '\n\ndata: [DONE]\n\n');
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
  }
}
async function startModelFixture() {
  server = http.createServer(async (req, res) => {
    try {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), wire = JSON.stringify(body.messages || []);
      assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer OWNED_GRAPH_LOOPBACK_KEY');
      let context;
      for (const message of body.messages || []) {
        try { const value = JSON.parse(message.content); if (value.meeting && Array.isArray(value.transcript)) context = value; } catch (_) {}
      }
      const botId = /当前发言 Bot：([A-Za-z0-9_-]+)/.exec(wire)?.[1] || '';
      const summary = wire.includes('你是本会主持人');
      const marker = context?.transcript.filter(item => item.role === 'user').at(-1)?.text ||
        (wire.includes('OWNED_SPACE_PRIVATE_CHAT') ? 'OWNED_SPACE_PRIVATE_CHAT' : 'UNEXPECTED');
      const entry = { method: req.method, path: req.url, marker, botId, summary, meetingId: context?.meeting.id || null,
        model: body.model, stream: Boolean(body.stream), messages: body.messages, closed: false, answer: '' };
      requests.push(entry); res.on('close', () => { entry.closed = true; });
      if (!context) {
        assert.equal(marker, 'OWNED_SPACE_PRIVATE_CHAT');
        entry.answer = 'OWNED_SPACE_PRIVATE_RESPONSE'; modelResponse(res, body, entry.answer); return;
      }
      // The setup's ordinary private workspace request is not a meeting run.
      // Keep this strict boundary on every actual meeting request.
      assert(!body.tools?.length, 'Meeting requests cannot receive tools');
      assert(participants.includes(botId)); assert(wire.includes('OWNED_PRIVATE_PERSONA_' + botId));
      assert.equal(body.model, 'owned-meeting-' + botId + '-model');
      for (const other of seedIds) if (other !== botId) assert(!wire.includes('OWNED_PRIVATE_PERSONA_' + other), 'Other Bot persona leaked: ' + other);
      assert(!/OWNED_PRIVATE_(?:CHAT|MEMORY|SUMMARY|FILE|SKILL)_|OWNED_SPACE_PRIVATE_/.test(wire), 'Private source crossed into meeting context');
      if (context.meeting.id === mainMeetingId) assert(!/OWNED_MEETING_(?:MANUAL_ROUND|RECOVERY_ROUND)/.test(wire));
      if (context.meeting.id === manualMeetingId) assert(!/OWNED_MEETING_(?:ROUND_ONE|STOP|CONTINUE|RECOVERY_ROUND)/.test(wire));
      if (context.meeting.id === recoveryMeetingId) assert(!/OWNED_MEETING_(?:ROUND_ONE|STOP|CONTINUE|MANUAL_ROUND)/.test(wire));
      assert.equal(context.meeting.participants.length, context.meeting.participants.map(item => item.id).length);
      const currentRound = context.transcript.slice(context.transcript.findLastIndex(item => item.role === 'user'));
      if (!summary) assert.deepEqual(currentRound.slice(1).map(item => item.speakerBotId),
        context.meeting.participants.slice(0, context.meeting.participants.findIndex(item => item.id === botId)).map(item => item.id));
      entry.answer = summary ? 'OWNED_HOST_FINAL_PLAN\n\n1. 验证方案\n2. 用户决定后执行' : 'OWNED_REPLY_' + botId + '_' + marker;
      if (summary && context.meeting.topic.includes('OWNED_MEETING_ERROR_SUMMARY')) {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"owned summary fixture failure"}}'); return;
      }
      if (marker === 'OWNED_MEETING_STOP' && botId === 'build') { held = { res, body, entry }; return; }
      modelResponse(res, body, entry.answer);
    } catch (error) {
      modelFixtureError ||= error;
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"owned fixture assertion failed"}}');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
}
let seedIds = [];

(async () => {
  if (fs.existsSync(path.join(output, 'verification.json'))) throw new Error('Use fresh evidence output; previous results must remain intact');
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  fs.mkdirSync(downloads, { mode: 0o700 });
  try {
    await startModelFixture(); fs.mkdirSync(userHome, { recursive: true, mode: 0o700 });
    const bots = seed(home, 'http://127.0.0.1:' + server.address().port + '/v1'); seedIds = bots.map(bot => bot.id);
    const data = JSON.parse(fs.readFileSync(path.join(home, 'bots.json'), 'utf8'));
    for (const bot of data.bots) {
      bot.messages = [{ role: 'user', text: 'OWNED_PRIVATE_CHAT_' + bot.id, ts: 100 }];
      bot.summary = { text: 'OWNED_PRIVATE_SUMMARY_' + bot.id };
      bot.title = bot.id === 'verify' ? '质量验证' : bot.id === 'build' ? '方案工程' : '';
      if (participants.includes(bot.id)) bot.model = 'owned-meeting-' + bot.id + '-model';
    }
    write(path.join(home, 'bots.json'), data);
    await launch('initial');
    // The shipped unified sidebar initializes organization storage at startup.
    // Wait for that initialization, then prove opening meetings adds no writes.
    const startupOrgHome = path.join(home, 'org-workspaces');
    await until(() => fs.existsSync(path.join(startupOrgHome, 'organization-memory.json')) &&
      fs.existsSync(path.join(startupOrgHome, 'conversations.json')) &&
      fs.existsSync(path.join(startupOrgHome, 'instance-files')), 'startup organization initialized');
    const startupOrganization = JSON.parse(fs.readFileSync(path.join(startupOrgHome, 'organization-memory.json'), 'utf8')).organization;
    assert.equal(startupOrganization.primaryBotId, data.primaryBotId);
    assert.deepEqual([...startupOrganization.botIds].sort(), [...seedIds].sort());
    assert.deepEqual(startupOrganization.spaces, []);
    const startupOrgTree = tree(startupOrgHome);
    assert(!fs.existsSync(path.join(home, 'meetings'))); assert.equal(requests.length, 0);
    await page.locator('#chat-input').fill('普通聊天未发送的独立草稿');
    await openRoom(); assert.deepEqual((await state()).meetings, []);
    await capture('01-empty-light'); await page.emulateMedia({ colorScheme: 'dark' }); await capture('02-empty-dark');
    assert.deepEqual(tree(startupOrgHome), startupOrgTree, 'Opening empty meetings must not modify startup organization files');
    assert(!fs.existsSync(path.join(home, 'meetings'))); assert.equal(requests.length, 0);
    record('More → meeting room empty view preserves startup organization files, creates no meeting files and makes no model request');
    await page.keyboard.press('Escape'); await page.locator(UI.dialog).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#btn-more').evaluate(node => document.activeElement === node), true);
    assert.equal(await page.locator('#chat-input').inputValue(), '普通聊天未发送的独立草稿');
    await page.emulateMedia({ colorScheme: 'light' });
    record('Escape closes the modal, restores the actual More opener and preserves the ordinary chat draft');

    // Establish real pre-existing private workspace memory and conversation by
    // their normal IPC, after independently proving meeting open did not do it.
    const org = accepted(await invoke('orgWorkspaceCreate', { name: 'Owned private reference space', leaderBotId: 'verify', memberBotIds: ['verify', 'build'] }));
    const spaceId = org.spaces[0].id;
    for (const kind of ['bot-space', 'space']) accepted(await invoke('orgWorkspaceMemory', { spaceId, botId: 'verify', command: { type: 'remember',
      record: { id: 'owned_meeting_' + kind, kind, text: 'OWNED_SPACE_PRIVATE_MEMORY_' + kind } } }));
    const orgSelection = { spaceId, botId: 'verify', mode: 'group' };
    const orgRun = accepted(await invoke('orgWorkspaceSend', { ...orgSelection, text: 'OWNED_SPACE_PRIVATE_CHAT', requestId: 'owned-meeting-reference-space' }));
    await until(async () => {
      const value = accepted(await invoke('orgWorkspaceView', orgSelection)), run = value.runs.find(item => item.id === orgRun.runId);
      if (!run || run.status === 'running') return false; assert.equal(run.status, 'done'); return true;
    }, 'owned reference space group discussion');
    await sleep(180); const orgBefore = tree(path.join(home, 'org-workspaces'));

    await openRoom(); await page.locator(UI.new).click();
    assert.equal(await page.locator('.ob-meetings-participant-option input[value="remote"]').isDisabled(), true);
    assert((await page.locator('.ob-meetings-participant-option.is-disabled').innerText()).includes('暂不可用'));
    await capture('03-new-participants');
    mainMeetingId = await createUI('季度方案讨论与跨部门风险复核会议：长名称与多人参会的保留记录', 'OWNED_MEETING_MAIN 产品方向与交付验证');
    let value = await view(mainMeetingId, 'created-three-bot-meeting');
    assert.deepEqual(value.meeting.participantBotIds, participants); assert.equal(value.meeting.chairBotId, 'verify');
    assert.equal(value.messages.length, 0); assert.equal(value.meeting.status, 'open');
    assert.equal(fs.statSync(path.dirname(meetingFile)).mode & 0o777, 0o700); assert.equal(fs.statSync(meetingFile).mode & 0o777, 0o600);
    const durableCreated = JSON.parse(fs.readFileSync(meetingFile, 'utf8')).meetings.find(item => item.id === mainMeetingId);
    const repeatedCreate = accepted(await invoke('meetingCreate', { title: durableCreated.title, topic: durableCreated.topic,
      participantBotIds: durableCreated.participantBotIds, chairBotId: durableCreated.chairBotId, requestId: durableCreated.createRequestId }));
    assert.deepEqual(repeatedCreate, { meetingId: mainMeetingId, duplicate: true });
    await capture('04-empty-meeting-light');
    record('creation uses three actual configured API Bots and an explicit participant chair while remote Bot selection is disabled');

    const firstRun = await sendUI(mainMeetingId, 'OWNED_MEETING_ROUND_ONE'); value = await settle(mainMeetingId, firstRun);
    assert.deepEqual(value.messages.map(item => item.speakerBotId), [null, ...participants]);
    const firstRequestId = value.runs.find(item => item.id === firstRun).requestId, countBeforeDuplicate = requests.length;
    const repeatedRound = accepted(await invoke('meetingSend', { meetingId: mainMeetingId, text: 'OWNED_MEETING_ROUND_ONE', requestId: firstRequestId }));
    assert.deepEqual(repeatedRound, { runId: firstRun, duplicate: true }); assert.equal(requests.length, countBeforeDuplicate);
    assert.deepEqual(requests.filter(item => item.marker === 'OWNED_MEETING_ROUND_ONE').map(item => item.botId), participants);
    const lastRequest = requests.find(item => item.marker === 'OWNED_MEETING_ROUND_ONE' && item.botId === 'longbot');
    assert(JSON.stringify(lastRequest.messages).includes('OWNED_REPLY_verify_OWNED_MEETING_ROUND_ONE'));
    assert(JSON.stringify(lastRequest.messages).includes('OWNED_REPLY_build_OWNED_MEETING_ROUND_ONE'));
    await until(async () => (await page.locator('#ob-meetings-messages').innerText()).includes('OWNED_REPLY_longbot_OWNED_MEETING_ROUND_ONE'), 'actual sequential discussion rendered');
    await capture('05-discussion-light'); await page.emulateMedia({ colorScheme: 'dark' }); await capture('06-discussion-dark');
    record('sequential real Harness calls see earlier meeting opinions, their own persona and no other Bot private chat, persona or workspace memory');

    const stopRun = await sendUI(mainMeetingId, 'OWNED_MEETING_STOP');
    await until(() => held, 'second Bot actual HTTP request held'); await page.locator(UI.stop).waitFor({ state: 'visible' });
    await capture('07-running-stoppable-dark'); await page.locator(UI.stop).click();
    value = await settle(mainMeetingId, stopRun, 'cancelled');
    await until(() => held.entry.closed, 'cancelled model connection closed');
    held.entry.lateReplyAttempted = true; held.entry.responseDestroyedAtAttempt = held.res.destroyed;
    modelResponse(held.res, held.body, held.entry.answer); await sleep(220);
    const stoppedMessages = (await view(mainMeetingId)).messages.filter(item => item.runId === stopRun);
    assert.deepEqual(stoppedMessages.map(item => item.speakerBotId), [null, 'verify']);
    assert.deepEqual(requests.filter(item => item.marker === 'OWNED_MEETING_STOP').map(item => item.botId), ['verify', 'build']);
    record('stopping the real second Bot request preserves completed speech, drops the late response and never starts the third Bot');

    const nextRun = await sendUI(mainMeetingId, 'OWNED_MEETING_CONTINUE'); value = await settle(mainMeetingId, nextRun);
    assert.equal(value.messages.filter(item => item.runId === nextRun).length, 4);
    await page.locator(UI.proposal).click(); await page.locator(UI.finish).click();
    value = await until(async () => { const value = await view(mainMeetingId); return value.meeting.status === 'closed' && !value.meeting.activeRun ? value : false; }, 'chair final proposal archive');
    assert.equal(value.proposal.source, 'model'); assert.equal(value.proposal.authorBotId, 'verify');
    assert.equal(value.proposal.text, 'OWNED_HOST_FINAL_PLAN\n\n1. 验证方案\n2. 用户决定后执行');
    const finishRun = value.runs.find(item => item.id === value.proposal.runId), beforeRepeatedFinish = requests.length;
    const repeatedFinish = accepted(await invoke('meetingFinish', { meetingId: mainMeetingId, requestId: finishRun.requestId }));
    assert.deepEqual(repeatedFinish, { runId: finishRun.id, duplicate: true }); assert.equal(requests.length, beforeRepeatedFinish);
    await page.locator(UI.archive).waitFor({ state: 'visible' }); await capture('08-host-proposal-dark');
    await page.locator(UI.discussion).click(); assert.equal(await page.locator(UI.input).isDisabled(), true);
    const forbidden = await invoke('meetingSend', { meetingId: mainMeetingId, text: 'must not reopen', requestId: 'owned-after-archive' });
    assert.equal(forbidden.rejected, true);
    record('a stopped meeting accepts a fresh round and chair summary archives a complete proposal with closed conversation enforcement');
    record('repeated durable create, discussion and chair finish request IDs reuse their original results without extra model calls');

    await page.emulateMedia({ colorScheme: 'light' });
    manualMeetingId = await createUI('人工整理与失败恢复会议', 'OWNED_MEETING_ERROR_SUMMARY', ['verify', 'build']);
    const manualRound = await sendUI(manualMeetingId, 'OWNED_MEETING_MANUAL_ROUND'); await settle(manualMeetingId, manualRound);
    await page.locator(UI.proposal).click();
    await page.locator(UI.proposalInput).fill('OWNED_MANUAL_MEETING_PROPOSAL_DRAFT');
    recoveryMeetingId = await createUI('重启状态恢复夹具会议', 'OWNED_MEETING_RECOVERY', ['verify', 'build']);
    await page.locator(UI.proposal).click();
    await page.locator(UI.proposalInput).fill('OWNED_RECOVERY_MEETING_PROPOSAL_DRAFT');
    await select(manualMeetingId); await page.locator(UI.proposal).click();
    assert.equal(await page.locator(UI.proposalInput).inputValue(), 'OWNED_MANUAL_MEETING_PROPOSAL_DRAFT');
    await select(recoveryMeetingId); await page.locator(UI.proposal).click();
    assert.equal(await page.locator(UI.proposalInput).inputValue(), 'OWNED_RECOVERY_MEETING_PROPOSAL_DRAFT');
    await page.locator(UI.discussion).click();
    recoveryRunId = await sendUI(recoveryMeetingId, 'OWNED_MEETING_RECOVERY_ROUND');
    await settle(recoveryMeetingId, recoveryRunId);
    const refreshedRevision = (await state()).revision;
    await until(async () => await page.evaluate(revision => window.OpenBotMeetings.getState().revision >= revision, refreshedRevision),
      'actual meetings change notification revision rendered');
    // Each actual service change above refreshes the renderer through the
    // production meetings:changed subscription. Neither proposal is sent.
    await page.locator(UI.proposal).click();
    assert.equal(await page.locator(UI.proposalInput).inputValue(), 'OWNED_RECOVERY_MEETING_PROPOSAL_DRAFT');
    await select(manualMeetingId); await page.locator(UI.proposal).click();
    assert.equal(await page.locator(UI.proposalInput).inputValue(), 'OWNED_MANUAL_MEETING_PROPOSAL_DRAFT');
    assert.equal((await view(manualMeetingId)).proposal, null); assert.equal((await view(recoveryMeetingId)).proposal, null);
    record('manual proposal drafts stay separate across two meetings, navigation and real service notification refreshes');
    await page.locator(UI.proposalInput).fill('');
    await page.locator(UI.finish).click();
    const failedSummary = await until(async () => { const value = await view(manualMeetingId); return value.runs.find(item => item.kind === 'finish' && item.status === 'failed') ? value : false; }, 'failed chair summary persisted');
    assert.equal(failedSummary.meeting.status, 'open'); assert.equal(failedSummary.proposal, null);
    await until(async () => !await page.locator(UI.proposalInput).isDisabled(), 'manual proposal enabled after asynchronous summary failure');
    assert((await page.locator(UI.main).innerText()).includes('会议模型回复未完成'));
    await capture('09-summary-error-light');
    const beforeManual = requests.length;
    await page.locator(UI.proposalInput).fill('OWNED_MANUAL_FINAL_PLAN\n\n先完成验收，再由用户决定执行。'); await page.locator(UI.finish).click();
    value = await until(async () => { const value = await view(manualMeetingId); return value.meeting.status === 'closed' ? value : false; }, 'manual proposal closed');
    assert.equal(value.proposal.source, 'manual'); assert.equal(value.proposal.authorBotId, null); assert.equal(requests.length, beforeManual);
    await page.locator(UI.archive).waitFor({ state: 'visible' });
    assert(value.runs.some(item => item.kind === 'finish' && item.status === 'failed'), 'Historical failure remains in service records');
    assert.equal(await page.locator(UI.main + ' .ob-meetings-inline-error').count(), 0);
    assert(!(await page.locator(UI.main).innerText()).includes('会议模型回复未完成'));
    await capture('10-manual-archive-light');
    record('failed model summary preserves discussion and re-enables the manual proposal, which closes without another model call');
    record('successful manual archive clears the old summary failure from current UI errors while preserving its historical run');

    await select(mainMeetingId); await page.locator(UI.proposal).click();
    const expectedExport = accepted(await invoke('meetingExport', { meetingId: mainMeetingId }));
    assert(expectedExport.markdown.includes('OWNED_HOST_FINAL_PLAN')); assert(expectedExport.markdown.includes('OWNED_MEETING_ROUND_ONE'));
    assert(expectedExport.markdown.includes('负责跨空间验证与质量保障的机器人'));
    const downloadStart = (await downloadEntries()).length;
    // Preserve the actual production button click. Electron session events
    // observe the real download; Playwright's Electron default does not emit
    // page.download (independently demonstrated by the retained diagnostic).
    await page.locator(UI.export).click();
    const completion = await until(async () => (await downloadEntries()).slice(downloadStart)
      .find(item => item.event === 'done' && item.filename === expectedExport.filename), 'actual Electron Markdown download completion', 12000);
    assert.equal(completion.state, 'completed');
    const actualFile = path.join(downloads, expectedExport.filename);
    assert.equal(completion.savePath, actualFile); assert.equal(path.basename(actualFile), expectedExport.filename);
    assert.equal(fs.readFileSync(actualFile, 'utf8'), expectedExport.markdown);
    assert.equal(fileSha(actualFile), sha(expectedExport.markdown));
    assert.equal(completion.receivedBytes, Buffer.byteLength(expectedExport.markdown));
    downloadedFiles.push({ filename: expectedExport.filename, path: actualFile, bytes: completion.receivedBytes, sha256: fileSha(actualFile),
      expectedSha256: sha(expectedExport.markdown), actualElectronState: completion.state });
    record('archived meeting shows retained records and proposal and its visible export downloads the complete Markdown');

    await select(recoveryMeetingId); await page.locator(UI.discussion).click();
    await page.locator(UI.input).fill('恢复会议独立未发送草稿');
    await holdView(mainMeetingId); await page.locator(UI.list + ' [data-meeting-id="' + mainMeetingId + '"]').click();
    await until(() => app.evaluate(() => globalThis.__meetingViewDelay.pending), 'actual first meeting view held');
    await select(recoveryMeetingId); await page.locator(UI.input).fill('异步切会后保留的草稿');
    await releaseView(); await sleep(180); await selected(recoveryMeetingId);
    assert.equal(await page.locator(UI.input).inputValue(), '异步切会后保留的草稿');
    assert(!(await page.locator(UI.main).innerText()).includes('OWNED_HOST_FINAL_PLAN'));
    await holdView(mainMeetingId); await page.locator(UI.list + ' [data-meeting-id="' + mainMeetingId + '"]').click();
    await until(() => app.evaluate(() => globalThis.__meetingViewDelay.pending), 'view held before modal close');
    await page.keyboard.press('Escape'); await page.locator(UI.dialog).waitFor({ state: 'hidden' });
    await releaseView(); await sleep(180); assert.equal(await page.locator(UI.dialog).isVisible(), false);
    await openRoom(); await select(recoveryMeetingId);
    assert.equal(await page.locator(UI.input).inputValue(), '异步切会后保留的草稿');
    record('late production view responses cannot overwrite another meeting draft or reopen a closed modal');

    await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 740));
    await capture('11-compact-light'); await page.emulateMedia({ colorScheme: 'dark' }); await capture('12-compact-dark');
    const layout = await page.locator(UI.dialog + ' .ob-meetings-window').evaluate(node => {
      const rect = node.getBoundingClientRect(); return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom,
        width: innerWidth, height: innerHeight, client: node.clientWidth, scroll: node.scrollWidth };
    });
    assert(layout.x >= 0 && layout.y >= 0 && layout.right <= layout.width + 1 && layout.bottom <= layout.height + 1);
    assert(layout.scroll <= layout.client + 1, JSON.stringify(layout));
    await page.locator('#ob-meetings-close').focus(); await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest('#ob-meetings-dialog')), true);
    await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => !!document.activeElement?.closest('#ob-meetings-dialog')), true);
    await page.keyboard.press('Escape'); await page.locator(UI.dialog).waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#btn-more').evaluate(node => document.activeElement === node), true);
    assert.deepEqual(tree(path.join(home, 'org-workspaces')), orgBefore);
    assert.equal(modelFixtureError, undefined, modelFixtureError?.stack); assert.equal(errors.length, 0, JSON.stringify(errors));
    record('980px light and dark layouts fit the native viewport, keyboard focus stays inside, and meeting work preserves the reference workspace byte for byte');

    const archiveBeforeRestart = await view(mainMeetingId, 'archive-before-restart');
    const manualBeforeRestart = await view(manualMeetingId, 'manual-before-restart');
    const countBeforeRestart = requests.length; await close('normal-before-controlled-recovery-fixture');

    // This is deliberately a controlled persisted-state fixture, not evidence
    // of an actual crash. Every product process above and below quits normally.
    const persisted = JSON.parse(fs.readFileSync(meetingFile, 'utf8')), beforeHash = fileSha(meetingFile);
    const recoveryRoom = persisted.meetings.find(item => item.id === recoveryMeetingId);
    const recoveryRun = recoveryRoom.runs.find(item => item.id === recoveryRunId);
    recoveryRun.status = 'running'; recoveryRun.endedAt = 0; recoveryRun.error = '';
    recoveryRoom.messages = recoveryRoom.messages.filter(item => item.runId !== recoveryRunId || item.role === 'user' || item.speakerBotId === 'verify');
    persisted.revision++; normalizeDocument(persisted); write(meetingFile, persisted);
    recoveryFixtures.push({ type: 'controlled-durable-running-state-after-normal-product-quit', meetingId: recoveryMeetingId, runId: recoveryRunId,
      actualCrashExecuted: false, directOwnedFixtureMutation: true, beforeSha256: beforeHash, afterSha256: fileSha(meetingFile) });
    await launch('restart-with-controlled-running-state'); await openRoom();
    value = await view(recoveryMeetingId, 'interrupted-on-restart');
    assert.equal(value.meeting.status, 'open'); assert.equal(value.meeting.activeRun, null);
    assert.equal(value.runs.find(item => item.id === recoveryRunId).status, 'interrupted');
    assert.equal(value.messages.filter(item => item.runId === recoveryRunId).length, 2);
    assert.equal(requests.length, countBeforeRestart);
    const restoredArchive = await view(mainMeetingId, 'archive-after-restart');
    const restoredManual = await view(manualMeetingId, 'manual-after-restart');
    assert.deepEqual(restoredArchive, archiveBeforeRestart); assert.deepEqual(restoredManual, manualBeforeRestart);
    assert.equal(requests.length, 15); assert.equal(requests.filter(item => item.meetingId).length, 14);
    assert(!requests.some(item => item.marker === 'UNEXPECTED'));
    await select(mainMeetingId); await page.locator(UI.proposal).click(); await page.locator(UI.archive).waitFor({ state: 'visible' });
    await capture('13-reopened-archive-light');
    record('restart preserves both archived proposals and marks the controlled unfinished persisted run interrupted without replaying any model request');
    await close('normal-after-recovery-validation');
    assert.equal(fingerprint(root).sourceSha256, sourceStart.sourceSha256, 'Runtime source must remain frozen during acceptance');
    assert.deepEqual(harnessHashes(), harnessStart, 'Harness must remain frozen during acceptance');
    assert.equal(asar ? fileSha(asar) : null, asarStart);
    assert.equal(teardown.length, 2); assert(teardown.every(item => item.graceful && item.exitCode === 0 && item.signalCode === null));
    record('source, candidate ASAR and harness stay frozen and both actual product lifecycles exit normally with code zero and no process signal');
  } catch (error) {
    failure = error; console.error(error.stack);
    if (page) {
      try {
        await capture('failure-visible-state');
        fs.writeFileSync(path.join(output, 'failure-ui.aria.txt'), await page.locator(UI.dialog).ariaSnapshot(), { mode: 0o600 });
      } catch (_) {}
    }
  }
  finally {
    if (app) {
      try { await app.evaluate(({ ipcMain }) => {
        const fixture = globalThis.__meetingViewDelay;
        if (fixture && !fixture.restored) {
          if (fixture.release) fixture.release(); ipcMain.removeHandler('meetings:view'); ipcMain.handle('meetings:view', fixture.original); fixture.restored = true;
        }
      }); } catch (error) { failure ||= error; }
      if (page) {
        try {
          for (const room of (await state()).meetings) if (room.activeRun) await invoke('meetingStop', { meetingId: room.id, runId: room.activeRun.id });
        } catch (error) { failure ||= error; }
      }
    }
    if (held && !held.entry.lateReplyAttempted) {
      held.entry.lateReplyAttempted = true; held.entry.responseDestroyedAtAttempt = held.res.destroyed;
      modelResponse(held.res, held.body, held.entry.answer);
    }
    try { await close('normal-failure-cleanup'); } catch (error) { failure ||= error; }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    let ownedProfileRemoved = false;
    if (!failure && teardown.length && teardown.every(item => item.graceful && item.exitCode === 0 && item.signalCode === null)) {
      try {
        if(officePage.isOffice(selectedApp))officePage.assertArchives(teardown,home);
        assert(owned.startsWith(path.join(os.tmpdir(), 'openbot-meetings-owned-')));
        assert(fs.lstatSync(owned).isDirectory() && !fs.lstatSync(owned).isSymbolicLink());
        fs.rmSync(owned, { recursive: true, force: false }); ownedProfileRemoved = true;
      } catch (error) { failure ||= error; }
    }
    const sourceEnd = fingerprint(root), harnessEnd = harnessHashes(), asarEnd = asar ? fileSha(asar) : null;
    write(path.join(output, 'verification.json'), { ok: !failure, sourceRoot: root, sourceStart, sourceEnd,
      sourceSha256: sourceStart.sourceSha256, sourceFrozen: sourceEnd.sourceSha256 === sourceStart.sourceSha256,
      harnessFilesSha256: harnessStart, harnessEnd, harnessFrozen: JSON.stringify(harnessStart) === JSON.stringify(harnessEnd),
      asarStart, asarEnd, asarFrozen: asarStart === asarEnd, syntheticFixture: true, home,
      checks, screenshots, layouts, identities, teardown, rendererErrors: errors, modelRequestCount: requests.length,
      requests, snapshots, delayedResponses, recoveryFixtures, downloadObservers, downloadedFiles, ownedProfileRemoved,
      error: failure?.stack || null, modelFixtureError: modelFixtureError?.stack || null,
      installed: false, packaged: Boolean(selectedApp), candidateApp: selectedApp || null, candidateIdentity: officeIdentity || null });
    console.log('Evidence: ' + output); if (failure) process.exitCode = 1;
  }
})();
