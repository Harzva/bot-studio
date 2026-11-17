'use strict';
// Source Electron + owned loopback fixture. Never launch canonical OpenBot or use real credentials.
// node test/desktop-primary-inbox.e2e.cjs --output /Volumes/SanDisk/Builds/openbot-primary-inbox-e2e/<fresh-run>
// Append --workers for independent dispatch/targeted continuation, or --stop-recovery for stop/reopen.
// --unknown-recovery seeds an uncertain durable starting record before boot; no crash is simulated.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { gracefulClose, until, write } = require('./org-chart-fixtures');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const root = path.resolve(__dirname, '..');
assert.deepEqual(process.argv.slice(2, 3), ['--output']);
assert([4, 5].includes(process.argv.length));
const workerMode = process.argv[4] === '--workers';
const stopMode = process.argv[4] === '--stop-recovery';
const unknownMode = process.argv[4] === '--unknown-recovery';
const queueMode = process.argv[4] === '--followup-queue';
const acceptanceMode = process.argv[4] === '--active-acceptance';
if (process.argv.length === 5) assert(workerMode || stopMode || unknownMode || queueMode || acceptanceMode, 'Unsupported scenario mode');
const out = process.argv[3];
assert(path.isAbsolute(out) && out === path.resolve(out));
const outputTarget = out.startsWith('/Volumes/SanDisk/Builds/openbot-primary-inbox-e2e/')
  ? { mount: '/Volumes/SanDisk', uuid: 'D7B5671D-0661-4446-8AEF-08F7345F662B' }
  : out.startsWith('/Volumes/T7/Builds/openbot-primary-inbox-e2e/')
    ? { mount: '/Volumes/T7', uuid: 'B019D3F1-0252-492E-9BEB-5AB258838080' }
    : null;
assert(outputTarget, 'Output directory must be under /Volumes/SanDisk/Builds/openbot-primary-inbox-e2e/ or /Volumes/T7/Builds/openbot-primary-inbox-e2e/');
const volume = execFileSync('/usr/sbin/diskutil', ['info', '-plist', outputTarget.mount], { encoding: 'utf8' });
const value = key => volume.match(new RegExp('<key>' + key + '</key>\\s*<(?:string|integer)>([^<]+)'))?.[1];
assert.equal(value('VolumeUUID'), outputTarget.uuid);
assert.equal(value('FilesystemType'), 'apfs');
assert.equal(value('MountPoint'), outputTarget.mount);
assert.equal(fs.realpathSync(outputTarget.mount), outputTarget.mount);
assert(Number(value('APFSContainerFree')) > 10 * 1024 ** 3);
fs.mkdirSync(out, { recursive: true, mode: 0o700 });
assert.equal(fs.realpathSync(out), out);
assert.equal(fs.readdirSync(out).length, 0, 'New empty evidence directory required');
const profile = path.join(out, 'data'), home = path.join(out, 'home'), scratch = path.join(out, 'tmp');
for (const dir of [profile, home, scratch]) fs.mkdirSync(dir, { mode: 0o700 });
const packagedApp = process.env.OPENBOT_INBOX_CANDIDATE;
const packagedHash = process.env.OPENBOT_INBOX_CANDIDATE_ASAR;
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
if (packagedApp) {
  assert.match(packagedApp, /^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[a-z0-9_]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/);
  assert.equal(fs.realpathSync(packagedApp), packagedApp);
  assert.match(packagedHash, /^[a-f0-9]{64}$/);
  assert.equal(sha256(path.join(packagedApp, 'Contents/Resources/app.asar')), packagedHash);
  execFileSync('/usr/bin/codesign', ['--verify','--deep','--strict',packagedApp]);
}
const report = { schema: 'openbot.primary-inbox-e2e/1', ok: false, mode: workerMode ? 'workers' : stopMode ? 'stop-recovery' : unknownMode ? 'unknown-recovery' : 'burst', root, out, profile, home,
  startedAt: new Date().toISOString(), checks: [], launches: [], exits: [], archives: [], modelRequests: [],
  rendererErrors: [], blockedExternal: [], ipc: [], screenshots: [],
  candidate: packagedApp ? { app:packagedApp, asarSha256:packagedHash } : null,
  limitations: ['Isolated Electron with mock keychain and synthetic loopback model, not formal App/provider acceptance.',
    workerMode ? 'Two synthetic API workers only; no native CLI or real-provider concurrency claim.' : 'This scenario verifies per-message coordinator turns; it does not prove delegated worker concurrency.'] };
const tracked = ['main.js', 'preload.js', 'renderer/index.html', 'src/desktop-primary-inbox.js', 'src/state.js', 'src/organization.js'];
const hashes = () => Object.fromEntries(tracked.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')]));
report.sourceStart = hashes();
const save = () => write(path.join(out, 'report.json'), report);
const pass = name => { report.checks.push(name); save(); console.log('PASS ' + name); };
let app, page, server, held;
let holding = true;
const workerReleases = new Map(), workerCounts = { A: 0, B: 0 };
const workerText = role => 'PRIMARY_DISPATCH_' + role + '_UNIQUE: delegate one independent task to inbox_worker_' + role.toLowerCase() + ', acknowledge acceptance and finish without waiting';
const workerInstruction = role => 'WORKER_' + role + '_INPUT_ONLY: return exact owned result for ' + role;
const followupText = 'FOLLOWUP_A_EXACT: append the isolated follow-up result for A';
const queueBot = 'queue_fixture_bot';
const queueText = { initial: 'QUEUE_INITIAL', stale: 'QUEUE_EDIT_BEFORE', edited: 'QUEUE_EDIT_AFTER', removed: 'QUEUE_REMOVED', second: 'QUEUE_SECOND', cancel: 'QUEUE_CANCEL_PARENT', paused: 'QUEUE_PAUSED', workspace: 'QUEUE_WORKSPACE', correction: 'QUEUE_EXPLICIT_CORRECTION' };
const texts = Array.from({ length: 10 }, (_, i) => 'INBOX_CASE_' + String(i + 1).padStart(2, '0') + '_UNIQUE: return only ACK_' + (i + 1));
const diskBot = () => JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8')).bots.find(bot => bot.id === 'inbox_primary');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function shot(name) {
  const file = path.join(out, name + '.png');
  await page.screenshot({ path: file }); report.screenshots.push(file); save();
}
async function close() {
  if (!app) return;
  const closing = app; app = null;
  const pid = closing.process().pid;
  try { report.exits.push(await gracefulClose(closing, out, { timeoutMs: 45000 })); }
  catch (error) { report.exits.push(error.quitProof || { pid, error: error.message }); throw error; }
  report.archives.push(await preserveProfileArchive({ home: profile, output: out, pid }));
  page = null; save();
}
async function launch() {
  const env = { HOME: home, USERPROFILE: home, TMPDIR: scratch, OPENBOT_USERDATA: profile,
    CODEX_HOME: path.join(home, 'codex'), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'share'),
    XDG_CACHE_HOME: path.join(home, 'cache'), XDG_STATE_HOME: path.join(home, 'state'),
    PATH: [path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    LANG: 'zh_CN.UTF-8', TZ: 'Asia/Shanghai', OPENBOT_ACCOUNT_URL: '',
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' };
  const executable = packagedApp ? path.join(packagedApp, 'Contents/MacOS/OpenBot') : process.env.OPENBOT_INBOX_ELECTRON || require('electron');
  assert(packagedApp || executable === require('electron') || executable === '/Volumes/SanDisk/OpenBot/core-dsh-workloop-20261112/source/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  const appPath = packagedApp ? path.join(packagedApp, 'Contents/Resources/app.asar') : root;
  app = await _electron.launch({ executablePath: executable, args: [...(packagedApp ? [] : [root]), '--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver'], cwd: root, env, timeout: 60000 });
  const log = path.join(out, 'electron-' + app.process().pid + '.log');
  app.process().stdout?.on('data', data => fs.appendFileSync(log, data));
  app.process().stderr?.on('data', data => fs.appendFileSync(log, data));
  page = await until(() => app.windows().find(candidate => {
    try { return decodeURIComponent(new URL(candidate.url()).pathname) === path.join(appPath, 'renderer/index.html'); }
    catch (_) { return false; }
  }), 'main renderer instead of startup splash', 45000);
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => { report.rendererErrors.push(error.message); save(); });
  await page.route(/^https?:\/\//, route => {
    const url = route.request().url();
    if (new URL(url).hostname === '127.0.0.1') return route.continue();
    report.blockedExternal.push(url); return route.abort();
  });
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => { win.setSize(1280, 900); win.setFocusable(false); win.showInactive(); });
  const identity = await app.evaluate(({ app }) => ({ pid: process.pid, source: app.getAppPath(), profile: app.getPath('userData'), home: process.env.HOME, packaged: app.isPackaged }));
  assert.equal(identity.source, appPath); assert.equal(identity.profile, profile); assert.equal(identity.home, home); assert.equal(identity.packaged, !!packagedApp);
  report.launches.push(identity);
  // Observational wrapper only: delegate every request unchanged to its production IPC handler.
  await app.evaluate(({ ipcMain }) => {
    globalThis.__primaryInboxIpcAudit = [];
    for (const channel of ['llm:primary-inbox', 'llm:followup', 'llm:abort', 'llm:stop', 'llm:steer']) {
      const original = ipcMain._invokeHandlers.get(channel);
      if (!original) continue;
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, async (event, input) => {
        globalThis.__primaryInboxIpcAudit.push({ channel, input, at: Date.now() });
        return original(event, input);
      });
    }
  });
  await page.locator('#bot-header .hd-name').waitFor();
  await page.waitForFunction(() => !document.querySelector('#chat-input')?.disabled);
  save();
}
function complete(res, input, index) {
  const content = 'OWNED_INBOX_ACK_' + (index + 1);
  if (input.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of [{ choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]) res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    res.end('data: [DONE]\n\n');
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'owned-' + index, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
  }
}
function jsonReply(res, message) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
}
function workerFixture(res, input, row) {
  try {
    assert(report.modelRequests.length <= 12, 'Bounded worker scenario request budget');
    assert.notEqual(input.stream, true, 'Worker scenario uses JSON tool chat');
    if (/^owned-worker-[ab]$/.test(input.model)) {
      const role = input.model.endsWith('a') ? 'A' : 'B';
      // Trusted loopback fixture, standing in for the executor's workspace side
      // effect; production text API workers do not have file-writing tools.
      if (role==='A' && !JSON.stringify(input.messages).includes('FOLLOWUP_A_EXACT')) {
        const active = taskDisk().find(t=>t.botId==='inbox_worker_a'&&t.status==='running'&&t.cwd.includes('/task-instances/'));
        assert(active?.cwd.startsWith(profile+path.sep),'test writes only to this run’s owned workspace');
        fs.writeFileSync(path.join(active.cwd,'same-run.txt'),'verified worker A fixture bytes',{flag:'wx'});
      }
      row.worker = role; row.workerOrdinal = ++workerCounts[role]; save();
      assert(JSON.stringify(input.messages).includes(workerInstruction(role)), 'Worker receives its own instruction');
      assert(!JSON.stringify(input.messages).includes(workerInstruction(role === 'A' ? 'B' : 'A')), 'Worker does not receive sibling input');
      const answer = row.workerOrdinal === 1 ? 'WORKER_' + role + '_OWNED_RESULT' : 'WORKER_' + role + '_FOLLOWUP_RESULT';
      if (row.workerOrdinal === 1) workerReleases.set(role, () => { row.releasedAt = Date.now(); jsonReply(res, { role: 'assistant', content: answer }); save(); });
      else {
        assert.equal(role, 'A'); assert(JSON.stringify(input.messages).includes(followupText));
        jsonReply(res, { role: 'assistant', content: answer });
      }
      return;
    }
    assert.equal(input.model, 'owned-inbox-model');
    const latest = input.messages.filter(message => message.role === 'user').at(-1)?.content;
    const role = latest?.includes('PRIMARY_DISPATCH_A_UNIQUE') ? 'A' : latest?.includes('PRIMARY_DISPATCH_B_UNIQUE') ? 'B' : null;
    assert(role, 'Only the exact primary dispatch requests may call the coordinator model');
    assert.equal(latest, workerText(role), 'Primary receives the exact source message');
    if (role === 'A') assert(!JSON.stringify(input.messages).includes('PRIMARY_DISPATCH_B_UNIQUE'), 'A primary prompt excludes later B input');
    row.parentRole = role;
    const id = 'owned_dispatch_' + role;
    const result = input.messages.find(message => message.role === 'tool' && message.tool_call_id === id);
    if (result) {
      row.dispatchResult = result.content;
      assert(JSON.parse(result.content).ok, 'Real task dispatch succeeds');
      jsonReply(res, { role: 'assistant', content: 'DISPATCH_ACCEPTED_' + role });
    } else {
      assert((input.tools || []).some(tool => tool.function?.name === 'tasks_dispatch'));
      jsonReply(res, { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'tasks_dispatch',
        arguments: JSON.stringify({ botId: 'inbox_worker_' + role.toLowerCase(), title: 'Inbox independent ' + role, instruction: workerInstruction(role) }) } }] });
    }
  } catch (error) {
    report.fixtureErrors ||= []; report.fixtureErrors.push(error.message); save();
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: error.message } }));
  }
}
const taskDisk = () => {
  const file = path.join(profile, 'tasks.json'); if (!fs.existsSync(file)) return [];
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')), payload = raw.payload || raw;
  return Array.isArray(payload) ? payload : payload.tasks || [];
};
async function workersJourney() {
  await page.evaluate(() => {
    window.__inboxApprovals = []; window.__inboxTerminals = [];
    window.grokbot.onToolApproval(row => window.__inboxApprovals.push(row));
    window.grokbot.onDone(row => window.__inboxTerminals.push({ type: 'done', ...row }));
    window.grokbot.onError(row => window.__inboxTerminals.push({ type: 'error', ...row }));
  });
  report.approvals = [];
  for (const role of ['A', 'B']) {
    const target = page.locator('#composer-task-targets select');
    if (await target.isVisible()) assert.equal(await target.inputValue(), 'conversation', 'New primary requests default to main conversation');
    await page.locator('#chat-input').fill(workerText(role)); await page.locator('#chat-input').press('Enter');
    const approval = await until(async () => (await page.evaluate(() => window.__inboxApprovals)).find(row => row.args?.botId === 'inbox_worker_' + role.toLowerCase()), 'real dispatch approval ' + role, 20000);
    assert.equal(approval.name, 'tasks_dispatch'); assert.equal(approval.botId, 'inbox_primary');
    assert.equal(approval.args.instruction, workerInstruction(role));
    await page.locator('[data-approval-allow="' + approval.id + '"]').click(); report.approvals.push(approval); save();
    await until(() => workerReleases.has(role), 'worker ' + role + ' actual HTTP held', 20000);
    await until(() => diskBot().messages.some(row => row.text === 'DISPATCH_ACCEPTED_' + role), 'parent ' + role + ' ended without waiting for worker', 20000);
  }
  const tasks = taskDisk().filter(row => /^Inbox independent [AB]$/.test(row.title));
  assert.equal(tasks.length, 2); assert(tasks.every(task => task.status === 'running'));
  assert.equal(new Set(tasks.map(task => task.parentRunId)).size, 2);
  for (const task of tasks) assert.equal(task.conversationId, 'chat:inbox_primary');
  assert.equal(workerCounts.A, 1); assert.equal(workerCounts.B, 1);
  assert(report.modelRequests.filter(row => row.worker).every(row => !row.releasedAt && !row.aborted));
  report.heldTasks = tasks;
  pass('Two Enter requests independently dispatch to different API workers; both actual HTTP requests remain held after both primary turns finish');
  await shot('two-workers-held');
  const a = tasks.find(task => task.botId === 'inbox_worker_a'), b = tasks.find(task => task.botId === 'inbox_worker_b');
  const target = page.locator('#composer-task-targets select'); await target.waitFor();
  await page.waitForFunction(id => [...document.querySelectorAll('#composer-task-targets option')].some(option => option.value === id), a.id);
  await target.selectOption(a.id); const beforeFollowup = report.modelRequests.length;
  await page.locator('#chat-input').fill(followupText); await page.locator('#chat-input').press('Enter');
  await until(() => taskDisk().find(task => task.id === a.id)?.steerCommands?.some(command => command.state === 'queued-next-turn'), 'selected A followup durably accepted');
  assert.equal(report.modelRequests.length, beforeFollowup); assert.equal(workerCounts.A, 1); assert.equal(workerCounts.B, 1);
  const followup = diskBot().messages.find(row => row.text === followupText);
  assert.equal(followup.inboxTaskId, a.id);
  await until(async () => await target.inputValue() === 'conversation', 'recipient resets after one targeted followup');
  assert(!taskDisk().find(task => task.id === b.id)?.followups?.some(row => row.text === followupText));
  pass('Explicit A follow-up while both workers are held persists only on A, without new primary model request or replay');
  for (const role of ['A', 'B']) { const release = workerReleases.get(role); workerReleases.delete(role); release(); }
  await until(() => tasks.every(task => taskDisk().find(row => row.id === task.id)?.status === 'done'), 'both original workers done', 30000);
  const continuation = await until(() => {
    const task = taskDisk().find(task => task.continuation?.sourceTaskId === a.id);
    if (task && ['failed', 'canceled', 'interrupted'].includes(task.status)) {
      report.failedContinuation = task; throw Error('A continuation failed: ' + task.error + ' (' + task.status + ')');
    }
    return task?.status === 'done' && task;
  }, 'A followup distinct continuation done', 30000);
  assert.equal(continuation.botId, 'inbox_worker_a'); assert.equal(continuation.conversationId, 'chat:inbox_primary');
  assert.notEqual(continuation.cwd, taskDisk().find(task => task.id === a.id).cwd, 'Continuation owns a different private task workspace');
  assert(continuation.cwd.startsWith(profile + path.sep), 'Continuation workspace stays inside owned profile');
  assert.equal(workerCounts.A, 2); assert.equal(workerCounts.B, 1);
  await until(() => [...tasks, continuation].every(task => diskBot().messages.some(row => row.taskId === task.id && row.taskResultSaved)), 'all exact task results returned to original conversation');
  for (const task of tasks) {
    const stored = taskDisk().find(row => row.id === task.id); assert.equal(stored.deliveryEvidence.state, 'committed');
    assert.equal(stored.deliveryEvidence.conversationId, 'chat:inbox_primary');
    const expected = task.botId === 'inbox_worker_a' ? 'WORKER_A_OWNED_RESULT' : 'WORKER_B_OWNED_RESULT';
    assert.equal(stored.output.trim(), expected);
    assert(diskBot().messages.find(row => row.taskId === task.id && row.taskResultSaved).text.includes(expected));
  }
  assert.equal(continuation.output.trim(), 'WORKER_A_FOLLOWUP_RESULT');
  assert(diskBot().messages.find(row => row.taskId === continuation.id && row.taskResultSaved).text.includes('WORKER_A_FOLLOWUP_RESULT'));
  report.completedTasks = taskDisk();
  report.ipc = await app.evaluate(() => globalThis.__primaryInboxIpcAudit);
  assert(!report.ipc.some(row => ['llm:abort', 'llm:stop', 'llm:steer', 'llm:followup'].includes(row.channel)));
  assert.deepEqual(report.fixtureErrors || [], []);
  pass('Both workers and the separate A continuation finish once; exact durable results return to their original primary conversation');
  await shot('workers-returned');
  const firstResult = diskBot().messages.find(row => row.taskId === a.id && row.taskResultSaved);
  const reference = { botId:'inbox_primary', taskId:a.id, messageId:firstResult.id };
  const receipt = await page.evaluate(ref => window.grokbot.chatTaskDelivery({ ...ref, action:'inspect' }), reference);
  assert.equal(receipt.ok, true); assert.equal(receipt.runId, a.id); assert(receipt.file?.endsWith('.md'));
  assert.equal(receipt.workspaceChanges.status,'changed');
  assert.deepEqual(receipt.workspaceChanges.changes,[{kind:'added',name:'same-run.txt',
    hashes:[crypto.createHash('sha256').update('verified worker A fixture bytes').digest('hex')]}]);
  const mismatched = await page.evaluate(ref => window.grokbot.chatTaskDelivery({ ...ref, messageId:'unrelated', action:'inspect' }), reference);
  assert.equal(mismatched.ok, false);
  const card = page.locator('.msg.bot').filter({ hasText:'WORKER_A_OWNED_RESULT' }).locator('[data-task-delivery]');
  const openCard = async () => {
    if (!await card.evaluate(element => element.open)) await card.locator('summary').click();
    await card.getByText(receipt.file, {exact:true}).waitFor();
  };
  await openCard();
  await shot('verified-delivery-card');
  await card.getByRole('button', {name:'打开文件',exact:true}).click();
  const viewer = await until(() => app.windows().find(candidate => candidate.url().includes('/renderer/file-viewer.html')),
    'existing file viewer opens the verified artifact');
  await viewer.getByText('WORKER_A_OWNED_RESULT', {exact:true}).waitFor();
  await (await app.browserWindow(viewer)).evaluate(window => window.close());
  await card.getByRole('button', {name:'固定到右栏',exact:true}).click();
  await until(async () => (await page.evaluate(() => window.grokbot.listBotShortcuts({botId:'inbox_primary'}))).items?.length === 1,
    'same-run file pinned in original Bot sidebar');
  await openCard();
  await card.getByRole('button', {name:'保存为交付草稿',exact:true}).click();
  const pane = page.locator('#bot-workbench-panel');
  await pane.getByText('已保存的交付草稿',{exact:true}).click();
  const saved = await page.evaluate(async () => ({
    origin:await window.grokbot.botWorkbenchDeliveryDrafts({botId:'inbox_primary'}),
    peer:await window.grokbot.botWorkbenchDeliveryDrafts({botId:'inbox_worker_b'})
  }));
  const row=saved.origin.items[0];
  const preview=await page.evaluate(input=>window.grokbot.botWorkbenchDeliveryDrafts(input),
    {botId:'inbox_primary',workflowId:row.workflowId});
  assert.match(preview.preview,/WORKER_A_OWNED_RESULT/);
  await shot('saved-delivery-trial');
  assert.equal(saved.origin.items.length,1);
  assert.equal(saved.origin.items[0].status,'draft');
  assert.deepEqual(saved.peer.items,[]);
  pass('Original conversation verifies the exact delivered run; sidebar pin and saved local trial are scoped to its Bot');
  const requestsBeforeRestart = report.modelRequests.length;
  await close(); await launch(); await sleep(1500);
  assert.equal(report.modelRequests.length, requestsBeforeRestart);
  for (const task of [...tasks, continuation]) assert.equal(diskBot().messages.filter(row => row.taskId === task.id && row.taskResultSaved).length, 1);
  pass('Worker result identities survive normal quit/reopen with no extra model requests');
}
async function activeAcceptanceJourney() {
  const id='inbox_primary';
  const settings=()=>page.evaluate(id=>window.grokbot.botActiveAcceptance({botId:id}),id);
  assert.deepEqual(await settings(),{ok:true,mode:'off',revision:0});
  const dispatch=async (title,instruction,acceptance)=>page.evaluate(input=>window.grokbot.dispatchTask(input),{
    botId:id, title, instruction, acceptance, agentId:'bound:api', requestId:crypto.randomUUID()
  });
  const set=async mode=>page.evaluate(async ({id,mode})=>{
    const prior=await window.grokbot.botActiveAcceptance({botId:id});
    return window.grokbot.botActiveAcceptance({botId:id,mode,expectedRevision:prior.revision});
  },{id,mode});
  const result=async taskId=>until(()=>taskDisk().find(task=>task.id===taskId&&task.deliveryEvidence?.state==='committed'),'durable acceptance');
  assert.equal((await set('feedback')).ok,true);
  const fail=await dispatch('Acceptance feedback','ACCEPTANCE_FIXTURE_FEEDBACK',{contains:'ACCEPTANCE_REQUIRED'});
  assert.equal(fail.ok,true,JSON.stringify(fail));
  assert.equal((await result(fail.task.id)).activeAcceptanceResult.status,'unmet');
  assert(diskBot().messages.find(m=>m.taskId===fail.task.id).text.includes('主动验收：未达标'));
  assert.equal(taskDisk().filter(row=>row.activeAcceptance?.sourceId===fail.task.id).length,0);
  const missing=await dispatch('No criteria','ACCEPTANCE_FIXTURE_NOCHECK');
  assert.equal(missing.ok,true,JSON.stringify(missing));
  const unverified=await result(missing.task.id);
  assert.equal(unverified.activeAcceptanceResult.status,'unverifiable');
  const refused=await page.evaluate(ref=>window.grokbot.chatTaskDelivery({...ref,action:'save-workflow'}),
    {botId:id,taskId:unverified.id,messageId:unverified.deliveryEvidence.messageId});
  assert.equal(refused.code,'WORKFLOW_SOURCE_UNVERIFIED');
  pass('Feedback-only reports unmet without dispatch; no check reports unverified');
  if (!await page.locator('#bot-pane-tab-workbench').isVisible()) {
    await page.locator('#btn-more').click();await page.locator('#menu-bot-files').click();
  }
  await page.locator('#bot-pane-tab-workbench').click();
  const selector=page.getByLabel('主动验收',{exact:true});
  await selector.waitFor();
  await selector.selectOption('repair');
  await until(async ()=>(await settings()).mode==='repair','workbench persists active acceptance selection');
  await shot('active-acceptance-setting');
  const source=await dispatch('Acceptance repair','ACCEPTANCE_FIXTURE_REPAIR',{contains:'ACCEPTANCE_REQUIRED'});
  assert.equal(source.ok,true,JSON.stringify(source));
  const first=await result(source.task.id);
  assert.equal(first.activeAcceptanceResult.status,'unmet');
  const child=await until(()=>taskDisk().find(task=>task.activeAcceptance?.sourceId===first.id&&task.deliveryEvidence?.state==='committed'),'new verified repair result',22000);
  assert.equal(child.activeAcceptanceResult.status,'passed');
  assert.equal(child.botId,first.botId);
  assert.equal(child.parentRunId,first.id);
  assert.deepEqual(child.executionBudget.policy,first.executionBudget.policy);
  assert.notEqual(child.cwd,first.cwd);
  pass('Successful automatic repair uses one new run, same owner, condition and cumulative deadline');
  const stalled=await dispatch('Acceptance stalled','ACCEPTANCE_FIXTURE_STALLED',{contains:'ACCEPTANCE_REQUIRED'});
  assert.equal(stalled.ok,true,JSON.stringify(stalled));
  const stall=await result(stalled.task.id);
  const stallChild=await until(()=>taskDisk().find(task=>task.activeAcceptance?.sourceId===stall.id&&task.deliveryEvidence?.state==='committed'),'stalled repair settled',22000);
  assert.equal(stallChild.activeAcceptanceResult.status,'unmet');
  assert.equal(stallChild.executorDelivery.sha256,stall.executorDelivery.sha256);
  await sleep(300);
  assert.equal(taskDisk().filter(row=>row.activeAcceptance?.sourceId===stallChild.id).length,0);
  pass('An unchanged failed result stops automatic repair');
  const revoked=await dispatch('Revoke while running','ACCEPTANCE_FIXTURE_REVOKED',{contains:'ACCEPTANCE_REQUIRED'});
  assert.equal(revoked.ok,true,JSON.stringify(revoked));
  await until(()=>held,'active acceptance original admitted before revocation');
  assert.equal((await set('off')).ok,true);
  held();held=null;
  const revokedDone=await result(revoked.task.id);
  const stopped=await until(()=>taskDisk().find(t=>t.id===revokedDone.id)?.activeAcceptanceFollowup,'revocation stops repair');
  assert.equal(stopped.code,'REPAIR_AUTHORITY_CHANGED');
  assert.equal(taskDisk().filter(row=>row.activeAcceptance?.sourceId===revoked.task.id).length,0);
  assert.equal((await set('repair')).ok,true);
  pass('Revocation during the original run prevents automatic repair after it settles');
  const limited=await dispatch('Acceptance limit','ACCEPTANCE_FIXTURE_LIMIT',{contains:'ACCEPTANCE_REQUIRED'});
  assert.equal(limited.ok,true,JSON.stringify(limited));
  await result(limited.task.id);
  const limitedRows=await until(()=>{
    const rows=taskDisk().filter(row=>row.activeAcceptance?.rootId===limited.task.id);
    return rows.length===3&&rows.some(row=>row.activeAcceptanceFollowup?.code==='REPAIR_LIMIT_REACHED')&&rows;
  },'two repairs completed with changed but still unmet output');
  assert.deepEqual(limitedRows.map(row=>row.activeAcceptance.attempt).sort(),[0,1,2]);
  assert.equal(new Set(limitedRows.map(row=>row.executorDelivery.sha256)).size,3);
  const canceled=await dispatch('Acceptance cancel','ACCEPTANCE_FIXTURE_CANCELED',{contains:'ACCEPTANCE_REQUIRED'});
  assert.equal(canceled.ok,true,JSON.stringify(canceled));
  await until(()=>held,'acceptance run cancellable while model response is held');
  const canceledReply=await page.evaluate(taskId=>window.grokbot.cancelTask(taskId),canceled.task.id);
  assert.equal(canceledReply.ok,true,JSON.stringify(canceledReply));
  held=null;
  const canceledDone=await until(()=>taskDisk().find(t=>t.id===canceled.task.id&&t.status==='canceled'&&!t.cancelPending),'cancellation settles');
  assert.equal(taskDisk().filter(row=>row.activeAcceptance?.sourceId===canceledDone.id).length,0);
  pass('Changed but still failing output stops after two repairs; cancellation never queues one');
  const original=await dispatch('Reusable shipment outline','ACCEPTANCE_FIXTURE_WORKFLOW',{mode:'off'});
  assert.equal(original.ok,true,JSON.stringify(original));
  const artifact=await result(original.task.id);
  const saved=await page.evaluate(ref=>window.grokbot.chatTaskDelivery({...ref,action:'save-workflow'}),
    {botId:id,taskId:artifact.id,messageId:artifact.deliveryEvidence.messageId});
  assert.equal(saved.ok,true,JSON.stringify(saved));
  const entries=await page.evaluate(id=>window.grokbot.botWorkbenchDeliveryDrafts({botId:id}),id);
  assert.equal(entries.items[0].canTrial,true);
  const before=report.modelRequests.length;
  const pane=page.locator('#bot-workbench-panel');
  const list=pane.getByText('已保存的交付草稿',{exact:true});
  if (!await list.evaluate(summary=>summary.parentElement.open)) await list.click();
  await pane.getByRole('button',{name:'试跑',exact:true}).click();
  const tested=await until(()=>taskDisk().find(t=>t.workflowTrialOf===artifact.id&&t.deliveryEvidence?.state==='committed'),'trial clicked in the workbench');
  const duplicate=await page.evaluate(input=>window.grokbot.botWorkbenchDeliveryDrafts(input),{botId:id,action:'trial',
    workflowId:saved.workflow.workflowId,expectedRevision:saved.workflow.revision,requestId:tested.requestId});
  assert.equal(duplicate.trial.taskId,tested.id);
  await pane.getByText('试跑完成 · '+(JSON.parse(fs.readFileSync(path.join(profile,'bots.json'),'utf8')).bots[0].files.find(row=>row.taskId===tested.id)?.name),{exact:true}).waitFor();
  await shot('active-workflow-trial');
  assert.equal(tested.workflowTrialOf,artifact.id);
  assert.notEqual(tested.output,artifact.output);
  assert.equal(report.modelRequests.length,before+1);
  assert.equal(tested.deliveryEvidence.conversationId,artifact.deliveryEvidence.conversationId);
  pass('Workflow trial invokes the original Bot once and creates a new real file, duplicate request deduped');
  const checked=await dispatch('Reuse with an exact check','ACCEPTANCE_FIXTURE_CHECKED_WORKFLOW',{mode:'feedback',contains:'FROZEN_WORKFLOW_CHECK'});
  assert.equal(checked.ok,true,JSON.stringify(checked));
  const checkedSource=await result(checked.task.id);
  assert.equal(checkedSource.activeAcceptanceResult.status,'passed');
  const savedChecked=await page.evaluate(ref=>window.grokbot.chatTaskDelivery({...ref,action:'save-workflow'}),
    {botId:id,taskId:checkedSource.id,messageId:checkedSource.deliveryEvidence.messageId});
  assert.equal(savedChecked.ok,true,JSON.stringify(savedChecked));
  const checkedTrial=await page.evaluate(input=>window.grokbot.botWorkbenchDeliveryDrafts(input),{botId:id,
    workflowId:savedChecked.workflow.workflowId,expectedRevision:savedChecked.workflow.revision,requestId:crypto.randomUUID(),action:'trial'});
  assert.equal(checkedTrial.ok,true,JSON.stringify(checkedTrial));
  const checkedResult=await result(checkedTrial.trial.taskId);
  assert.equal(checkedResult.activeAcceptance.mode,'feedback');
  assert.equal(checkedResult.activeAcceptanceResult.status,'unmet');
  assert.deepEqual(checkedResult.activeAcceptance.requirement,checkedSource.activeAcceptance.requirement);
  const checkedStatus=await page.evaluate(input=>window.grokbot.botWorkbenchDeliveryDrafts(input),{botId:id,
    workflowId:savedChecked.workflow.workflowId,action:'status'});
  assert.equal(checkedStatus.trial.status,'failed');
  assert(!taskDisk().some(t=>t.activeAcceptance?.sourceId===checkedResult.id));
  pass('A trial that misses the source check is reported as failed and never auto-repaired');
  const onDiskBefore=report.modelRequests.length;
  await shot('active-acceptance-chat');
  await close();await launch();await sleep(800);
  assert.equal(report.modelRequests.length,onDiskBefore);
  assert.equal((await settings()).mode,'repair');
  pass('Graceful reopening persists the Bot mode and does not replay attempts');

  // Reconstruct the exact durable cut after TaskBoard saves terminal state
  // but before the final acceptance/delivery callback. This is an isolated
  // recovery fixture, not a claim of a physical crash or a replayed task.
  await close();
  const taskOwner=require('../src/profile-owner-integrity').createProfileOwnerStore({home:profile,owner:'taskboard'});
  const snapshot=taskOwner.read();
  const profileStore=new (require('../src/store').Store)(profile);
  const bots=profileStore.load();
  const target=snapshot.tasks.find(row=>row.id===first.id);
  assert.equal(target.status,'done');
  const oldMessage=target.deliveryEvidence.messageId;
  delete target.deliveryEvidence;delete target.activeAcceptanceResult;
  delete target.activeAcceptanceFollowup;delete target.completionStatus;delete target.terminalEvidence;
  target.activeAcceptance.authority='unverified-restart-fixture';
  for(const bot of bots.bots)bot.messages=(bot.messages||[]).filter(row=>row.id!==oldMessage);
  assert.equal(profileStore.save(bots).ok,true);
  taskOwner.write(snapshot);
  await launch();
  const recovered=await result(target.id);
  assert.equal(recovered.activeAcceptanceResult.status,'unverifiable');
  assert(diskBot().messages.find(row=>row.id===oldMessage).text.includes('无法验收'));
  assert.equal(report.modelRequests.length,onDiskBefore);
  pass('Terminal-before-verdict restart with missing proof records unverified and never dispatches');
}

async function stopRecoveryJourney() {
  const text = 'INBOX_STOP_REVIEW_UNIQUE: keep this request held until stopped';
  await page.locator('#chat-input').fill(text); await page.locator('#chat-input').press('Enter');
  await until(() => held, 'stop scenario actual model request held', 20000);
  const source = diskBot().messages.find(row => row.text === text && row.kind === 'primary-inbox-user');
  assert(source); assert.equal(report.modelRequests.length, 1);
  // The existing send control becomes Stop while the composer is empty.
  assert.equal(await page.locator('#chat-input').inputValue(), '');
  report.stopControl = await page.locator('#btn-send').evaluate(button => ({ text: button.textContent, title: button.title, ariaLabel: button.getAttribute('aria-label') }));
  await page.locator('#btn-send').click();
  await until(() => diskBot().primaryInbox?.[source.id]?.status === 'review', 'stopped inbox requires review', 20000);
  await until(() => report.modelRequests[0].aborted, 'held HTTP request physically canceled', 10000);
  held = null;
  report.stoppedExecutor = await page.evaluate(() => window.grokbot.inspectExecutor('inbox_primary'));
  assert.equal(report.modelRequests.length, 1);
  assert(!diskBot().messages.some(row => row.role === 'bot' && row.runId === 'inbox_' + source.id.slice('msg_inbox_'.length)));
  report.ipc = await app.evaluate(() => globalThis.__primaryInboxIpcAudit);
  assert(report.ipc.some(row => ['llm:stop', 'llm:abort'].includes(row.channel)));
  pass('Real Stop cancels the held HTTP request, retains the original source for review, and fabricates no success reply');
  await shot('stopped-needs-review');
  await close(); await launch(); await sleep(1500);
  assert.equal(diskBot().primaryInbox?.[source.id]?.status, 'review'); assert.equal(report.modelRequests.length, 1);
  const duplicate = await page.evaluate(input => window.grokbot.primaryInbox(input), { botId: 'inbox_primary', id: source.id.slice('msg_inbox_'.length), text });
  assert.equal(duplicate.ok, true); assert.equal(duplicate.duplicate, true); assert.equal(duplicate.status, 'review');
  await sleep(300); assert.equal(report.modelRequests.length, 1);
  assert.equal(diskBot().messages.filter(row => row.id === source.id).length, 1);
  report.recoveredReceipt = duplicate;
  pass('Normal restart and same-ID resubmission preserve review state without replaying stopped work');
  await shot('reopened-stopped-review');
}
async function followupQueueJourney() {
  await page.evaluate(() => {
    window.__queueApprovals = [];
    window.grokbot.onToolApproval(row => window.__queueApprovals.push(row.name));
  });
  const composer = () => page.locator('#chat-input');
  const send = async text => { await composer().fill(text); await composer().press('Enter'); };
  const rows = () => page.evaluate(id => window.grokbot.chatFollowup({ action: 'list', botId: id }), queueBot).then(result => {
    assert(result.ok); return result.items;
  });
  const readBot = () => JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8')).bots.find(bot => bot.id === queueBot);
  const pending = page.locator('#chat-followups');
  await send(queueText.initial);
  await until(() => held, 'non-primary original HTTP held');
  await send(queueText.stale);
  await send(queueText.removed);
  await send(queueText.second);
  await until(async () => (await rows()).length === 3, 'three durable queued messages');
  assert.equal(report.modelRequests.length, 1);
  assert.equal(report.modelRequests[0].aborted, false);
  await pending.locator('summary').click();
  const edit = pending.locator('#chat-followups-items > div').filter({ hasText: queueText.stale });
  await edit.getByRole('button', { name: '编辑', exact: true }).click();
  await pending.locator('textarea').fill(queueText.edited);
  await pending.getByRole('button', { name: '保存', exact: true }).click();
  await pending.locator('#chat-followups-items > div').filter({ hasText: queueText.removed }).getByRole('button', { name: '移除', exact: true }).click();
  await until(async () => JSON.stringify((await rows()).map(row => row.text)) === JSON.stringify([queueText.edited, queueText.second]), 'edit and remove committed');
  held(); held = null;
  await until(() => report.modelRequests.length === 3 && readBot().messages.filter(row => row.role === 'bot').length === 3,
    'durably successful parent and sequential queue', 30000);
  const latest = row => row.input.messages.filter(message => message.role === 'user').at(-1)?.content;
  assert.deepEqual(report.modelRequests.map(latest), [queueText.initial, queueText.edited, queueText.second]);
  assert.deepEqual(await rows(), []);
  await page.waitForFunction(() => document.querySelector('#btn-send')?.getAttribute('aria-label') === '发送', null, { timeout: 12000 });
  pass('Non-primary Enter durably queues; visible edit and remove persist; successful exits release the remaining messages in order');
  await composer().press('ArrowUp');
  assert.equal(await composer().inputValue(), queueText.second);
  await composer().press('Enter');
  report.recallUiAfterEnter = await page.evaluate(() => ({ draft: document.querySelector('#chat-input')?.value,
    sendLabel: document.querySelector('#btn-send')?.getAttribute('aria-label'),
    queueHidden: document.querySelector('#chat-followups')?.hidden }));
  save();
  await until(() => report.modelRequests.length === 4 && readBot().messages.filter(row => row.role === 'bot').length === 4, 'recalled message sent once', 30000);
  assert.equal(latest(report.modelRequests[3]), queueText.second);
  pass('Real Electron Up recalls the latest text, and Enter sends it once');
  await send(queueText.workspace);
  await until(() => readBot().messages.some(row => row.text === 'WORKSPACE_VERIFIED'), 'host workspace lookup returns to conversation', 30000);
  assert.equal(report.workspaceLookup.cwd, path.join(profile, 'spaces', queueBot, 'files'));
  assert.deepEqual(await page.evaluate(() => window.__queueApprovals), []);
  pass('Actual desktop model tool path returns only the owned Bot cwd without requesting approval');
  await send(queueText.cancel);
  await until(() => held, 'cancel parent model request held');
  await send(queueText.paused);
  await until(async () => (await rows()).some(row => row.text === queueText.paused), 'pause fixture saved');
  await composer().fill(queueText.correction);
  await page.locator('#chat-correct-now').click();
  await until(() => report.modelRequests.at(-1)?.aborted, 'parent cancellation observed');
  held = null;
  await until(async () => await composer().inputValue() === queueText.correction ||
    report.modelRequests.some(row => latest(row) === queueText.correction), 'explicit correction accepted or draft held for review');
  assert(!report.modelRequests.some(row => latest(row) === queueText.paused));
  await close(); await launch();
  const count = report.modelRequests.length;
  await until(async () => (await rows()).some(row => row.text === queueText.paused && row.paused), 'queued follow-up survives as paused');
  await sleep(700);
  assert.equal(report.modelRequests.length, count);
  assert(!readBot().messages.some(row => row.text === queueText.paused));
  pass('Canceled parent does not release queued work; normal reopen preserves it for review without replay');
}
async function unknownRecoveryJourney() {
  const original = report.uncertainFixture.message;
  await until(() => diskBot().primaryInbox?.[original.id]?.status === 'review', 'starting receipt recovered as review');
  assert.deepEqual(diskBot().messages.find(row => row.id === original.id), original);
  assert.equal(diskBot().messages.filter(row => row.id === original.id).length, 1);
  assert.equal(report.modelRequests.length, 0);
  assert(!diskBot().messages.some(row => row.role === 'bot' && row.runId === 'inbox_' + report.uncertainFixture.id));
  await page.waitForFunction(text => [...document.querySelectorAll('.msg.user .msg-body')].some(node => node.textContent === text), original.text);
  pass('Boot recovery converts a durable starting receipt to review and preserves the exact source message without model execution');
  const duplicate = await page.evaluate(input => window.grokbot.primaryInbox(input), {
    botId: 'inbox_primary', id: report.uncertainFixture.id, text: original.text,
  });
  assert.equal(duplicate.ok, true); assert.equal(duplicate.duplicate, true); assert.equal(duplicate.status, 'review');
  assert.deepEqual(duplicate.message, original);
  await sleep(500); assert.equal(report.modelRequests.length, 0);
  assert.equal(diskBot().messages.filter(row => row.id === original.id).length, 1);
  report.recoveredReceipt = duplicate;
  pass('Same-ID submission returns the uncertain original receipt with zero replay or duplicate message');
  await shot('uncertain-starting-restored-review');
}
(async () => {
  try {
    server = http.createServer((req, res) => {
      let body = ''; req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        if (req.method === 'GET' && req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'owned-inbox-model' }] })); return;
        }
        const input = JSON.parse(body || '{}'), index = report.modelRequests.length;
        const row = { index, url: req.url, input, startedAt: Date.now(), aborted: false };
        report.modelRequests.push(row); save();
        res.on('close', () => { if (!res.writableEnded) row.aborted = true; save(); });
        if (workerMode) return workerFixture(res, input, row);
        if (acceptanceMode) {
          const user = input.messages.filter(item=>item.role==='user').at(-1);
          const body = String(user?.content || '').split('# 任务').at(-1).split('# 背景')[0];
          const isRepair = body.includes('只返工上一轮');
          const text = body.includes('ACCEPTANCE_FIXTURE_REPAIR') && isRepair ? 'REPAIRED ACCEPTANCE_REQUIRED'
            : body.includes('ACCEPTANCE_FIXTURE_CHECKED_WORKFLOW') ?
              (body.includes('试跑：') ? 'TRIAL_WITHOUT_FROZEN_CHECK' : 'SOURCE FROZEN_WORKFLOW_CHECK')
            : body.includes('ACCEPTANCE_FIXTURE_WORKFLOW') ? 'REAL_WORKFLOW_OUTPUT_' + index
            : body.includes('ACCEPTANCE_FIXTURE_LIMIT') ? 'CHANGED_BUT_WRONG_' + index : 'DELIVERY_WITHOUT_REQUIRED_TEXT';
          if ((body.includes('ACCEPTANCE_FIXTURE_REVOKED')||body.includes('ACCEPTANCE_FIXTURE_CANCELED')) && !isRepair) {
            held=()=>jsonReply(res,{role:'assistant',content:text});return;
          }
          return jsonReply(res,{role:'assistant',content:text});
        }
        if (queueMode) {
          const latest = input.messages.filter(message => message.role === 'user').at(-1)?.content;
          if (latest === queueText.workspace) {
            const id = 'owned_workspace_tool';
            const result = input.messages.find(message => message.role === 'tool' && message.tool_call_id === id);
            if (!result && (input.tools || []).some(tool => tool.function?.name === 'harness_workspace_info')) {
              return jsonReply(res, { role:'assistant', content:'', tool_calls:[{ id, type:'function', function:{ name:'harness_workspace_info', arguments:'{}' } }] });
            }
            if (result) {
              try {
                const outcome = JSON.parse(result.content);
                if (outcome.ok && outcome.data?.tool === 'harness_workspace_info' && !outcome.data.actionApplied) {
                  report.workspaceLookup = outcome.data.value;
                }
              } catch (_) {}
              if (report.workspaceLookup?.cwd) return jsonReply(res, { role:'assistant', content:'WORKSPACE_VERIFIED' });
            }
            return jsonReply(res, { role:'assistant', content:'WORKSPACE_NOT_AVAILABLE' });
          }
          if (index === 0 || latest === queueText.cancel) { held = () => complete(res, input, index); return; }
          return complete(res, input, index);
        }
        if (holding && index === 0) held = () => { holding = false; complete(res, input, index); };
        else complete(res, input, index);
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const binding = { schema: 1, executorId: 'dsh', transport: null, model: 'owned-inbox-model', revision: 0, generation: 0 };
    const bot = { id: 'inbox_primary', name: 'Inbox Primary', avatar: 'orbit', color: '#54bff3', harness: 'dsh', providerId: 'inbox-loopback',
      model: 'owned-inbox-model', temperature: 0.5, toolsEnabled: workerMode, containerEnabled: false, executionLocation: 'local', agent: null,
      messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, createdAt: 100, executorBinding: binding, executorState: { status: 'idle' } };
    if (unknownMode) {
      const inbox = require('../src/desktop-primary-inbox');
      const id = 'c'.repeat(32);
      const parsed = inbox.parsePrimaryInboxInput({ botId: bot.id, id, text: 'UNCERTAIN_STARTING_EXACT: preserved prior request; never replay automatically' });
      const message = inbox.createPrimaryInboxMessage(parsed, Date.now() - 1000);
      bot.messages = [message];
      bot.primaryInbox = { [message.id]: { status: 'starting', authority: crypto.createHash('sha256').update('owned-prior-authority').digest('hex') } };
      report.uncertainFixture = { id, message, entry: bot.primaryInbox[message.id], kind: 'preboot durable-state fixture; no physical crash claim' };
    }
    const workers = queueMode ? [{ ...bot, id: queueBot, name: 'Queue Fixture', toolsEnabled: true }] : workerMode ? ['a', 'b'].map(role => ({ ...bot, id: 'inbox_worker_' + role, name: 'Inbox Worker ' + role.toUpperCase(),
      toolsEnabled: false, providerId: 'worker-' + role, model: 'owned-worker-' + role, executorBinding: { ...binding, model: 'owned-worker-' + role } })) : [];
    write(path.join(profile, 'bots.json'), { version: 7, bots: [bot, ...workers], primaryBotId: bot.id, activeId: queueMode ? queueBot : bot.id, botMode: workerMode ? 'jarvis' : 'all', orgMinimal: workerMode, view: 'chat', configOpen: false, shared: { files: [], skills: [] } });
    const provider = { id: 'inbox-loopback', name: 'Owned loopback', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'SYNTHETIC_NOT_A_CREDENTIAL', model: 'owned-inbox-model' };
    write(path.join(profile, 'config.json'), { activeProfileId: 'inbox-loopback', profiles: [provider, ...workers.filter(worker => worker.providerId !== provider.id).map(worker => ({ ...provider, id: worker.providerId, name: worker.name, model: worker.model }))] });
    write(path.join(profile, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
    // The synthetic profile is exclusively owned and no application has opened it.
    // Use the actual migration before Chromium creates runtime SQLite files during startup.
    // This scenario tests messaging, not the migration/runtime-file startup race.
    report.profilePreparation = await require('../src/unified-workspace-profile').prepareUnifiedProfile({
      home: profile, upgradeOwnerStores: true, isBoundaryHeld: () => !app,
    });
    save();
    await launch();
    if (queueMode) {
      await followupQueueJourney(); assert.deepEqual(report.rendererErrors, []); report.ok = true; return;
    }
    if (unknownMode) {
      await unknownRecoveryJourney(); assert.deepEqual(report.rendererErrors, []); report.ok = true; return;
    }
    if (acceptanceMode) {
      await activeAcceptanceJourney(); assert.deepEqual(report.rendererErrors, []); report.ok = true; return;
    }
    else if (workerMode) {
      await workersJourney(); assert.deepEqual(report.rendererErrors, []); report.ok = true; return;
    }
    if (stopMode) {
      await stopRecoveryJourney(); assert.deepEqual(report.rendererErrors, []); report.ok = true; return;
    }
    for (let index = 0; index < texts.length; index++) {
      await page.locator('#chat-input').fill(texts[index]);
      await page.locator('#chat-input').press('Enter');
      await until(() => diskBot().messages.some(row => row.text === texts[index] && row.kind === 'primary-inbox-user'), 'durable Enter receipt ' + index, 15000);
      if (index === 0) await until(() => held, 'first loopback request held', 25000);
    }
    const sources = diskBot().messages.filter(row => row.kind === 'primary-inbox-user');
    assert.deepEqual(sources.map(row => row.text), texts); assert.equal(new Set(sources.map(row => row.id)).size, 10);
    assert.equal(report.modelRequests.length, 1); assert.equal(report.modelRequests[0].aborted, false);
    assert.equal(await page.locator('#chat-followups').isVisible(), false);
    const shown = await page.locator('.msg.user .msg-body').allTextContents();
    for (const text of texts) assert(shown.includes(text), 'durable bubble visible: ' + text);
    assert.equal(await page.locator('#chat-input').inputValue(), '');
    pass('Ten standard Enter messages persist and show individual bubbles while first model response stays held; no waiting queue UI');
    await shot('ten-messages-first-held');
    const first = sources[0], id = first.id.slice('msg_inbox_'.length);
    const responses = await page.evaluate(async input => ({ same: await window.grokbot.primaryInbox(input), conflict: await window.grokbot.primaryInbox({ ...input, text: input.text + '_CONFLICT' }) }), { botId: bot.id, id, text: first.text });
    report.duplicateResponses = responses;
    assert.equal(responses.same.ok, true); assert.equal(responses.same.duplicate, true);
    assert.equal(responses.conflict.ok, false); assert.equal(responses.conflict.code, 'PRIMARY_INBOX_CONFLICT');
    assert.equal(diskBot().messages.filter(row => row.kind === 'primary-inbox-user').length, 10);
    assert.equal(report.modelRequests.length, 1);
    pass('Same stable ID returns original receipt and conflicting content is rejected without duplicate source or model request');
    held(); held = null;
    await until(() => {
      const current = diskBot();
      const failed = Object.values(current.primaryInbox || {}).some(entry => entry.status === 'review');
      if (failed) throw Error('Inbox entered review: ' + JSON.stringify(current.primaryInbox));
      return sources.every(source => current.messages.some(row => row.role === 'bot' && row.runId === 'inbox_' + source.id.slice('msg_inbox_'.length)));
    }, 'all ten exact per-message results', 60000);
    assert.equal(report.modelRequests.length, 10);
    for (let index = 0; index < texts.length; index++) {
      const input = report.modelRequests[index].input;
      const serialized = JSON.stringify(input.messages);
      const users = input.messages.filter(row => row.role === 'user');
      assert.equal(users.at(-1)?.content, texts[index]);
      for (const future of texts.slice(index + 1)) assert(!serialized.includes(future), 'Future message leaked into earlier prompt');
      assert.equal(report.modelRequests[index].aborted, false);
    }
    report.ipc = await app.evaluate(() => globalThis.__primaryInboxIpcAudit);
    assert(!report.ipc.some(row => ['llm:abort', 'llm:stop', 'llm:steer', 'llm:followup'].includes(row.channel)), 'Burst must never stop/steer/queue another turn');
    pass('All ten turns reach the loopback in message order with exact current input and no later-message leakage; no stop/steer/followup IPC');
    await shot('ten-results');
    report.completedSources = sources.map(row => ({ id: row.id, text: row.text, runId: 'inbox_' + row.id.slice('msg_inbox_'.length) }));
    await close();
    await launch();
    await sleep(2000);
    const reopened = diskBot();
    assert.equal(report.modelRequests.length, 10);
    assert.equal(reopened.messages.filter(row => row.kind === 'primary-inbox-user').length, 10);
    for (const source of report.completedSources) assert.equal(reopened.messages.filter(row => row.role === 'bot' && row.runId === source.runId).length, 1);
    const replay = await page.evaluate(input => window.grokbot.primaryInbox(input), { botId: bot.id, id, text: first.text });
    assert.equal(replay.ok, true); assert.equal(replay.duplicate, true); await sleep(300); assert.equal(report.modelRequests.length, 10);
    pass('Normal quit/reopen preserves all ten source/result identities and completed-ID resubmission launches no work');
    await shot('reopened-ten-results');
    assert.deepEqual(report.rendererErrors, []);
    report.ok = true;
  } catch (error) {
    report.error = { message: error.message, stack: error.stack }; console.error(error); process.exitCode = 1;
    if (page) await shot('failure').catch(() => {});
  } finally {
    if (held) { held(); held = null; }
    for (const release of workerReleases.values()) release(); workerReleases.clear();
    try { await close(); } catch (error) { report.closeError = error.message; report.ok = false; process.exitCode = 1; }
    if (server) { server.closeIdleConnections(); await new Promise(resolve => server.close(resolve)); }
    report.sourceEnd = hashes(); report.sourceChangedDuringRun = Object.keys(report.sourceStart).filter(file => report.sourceStart[file] !== report.sourceEnd[file]);
    if (packagedApp && sha256(path.join(packagedApp, 'Contents/Resources/app.asar')) !== packagedHash) {
      report.ok = false; report.closeError = 'Candidate ASAR changed during acceptance'; process.exitCode = 1;
    }
    report.finishedAt = new Date().toISOString(); save(); console.log('EVIDENCE ' + out);
  }
})();
