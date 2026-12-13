#!/usr/bin/env node
'use strict';

// Actual App two-target organization journey with an owned native protocol fixture.
// No real provider. Two independent noauth Homes. Targeted queued correction,
// selected-task stop, original-conversation delivery and normal reopen.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { CodexHomeBridge } = require('../src/codexhome-bridge');
const { fingerprint } = require('../src/build-fingerprint');

const source = fs.realpathSync(path.join(__dirname, '..'));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const VALUE_OPTIONS = ['--output', '--app', '--expected-asar', '--expected-source'];
const opts = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const key = argv[i];
  if (key === '--fixture') { assert(!opts.fixture, 'duplicate --fixture'); opts.fixture = true; continue; }
  assert(VALUE_OPTIONS.includes(key) && !Object.hasOwn(opts, key), 'Unknown or duplicate option: ' + key);
  assert(argv[i + 1] && !argv[i + 1].startsWith('--'), 'Missing value for ' + key);
  opts[key] = argv[++i];
}
assert.equal(opts.fixture, true, '--fixture is required: only the owned AppServer fixture is implemented');
assert(opts['--output'] && path.isAbsolute(opts['--output']), '--output must be an absolute fresh RUN directory');
const RUN = opts['--output'];
assert(!fs.existsSync(RUN), 'RUN must be fresh and not exist: ' + RUN);
assert(RUN !== source && !RUN.startsWith(source + path.sep), 'RUN must be outside the source tree');
const RUN_ROOTS = ['/Volumes/SanDisk/OpenBot/upgrade-execution-20261112-01a1ce33/', '/Volumes/T7/Builds/codex-subscriptions/codexma-20261112T145026Z-8b4783fc/tmp/'];
assert(RUN_ROOTS.some(root => RUN.startsWith(root)) && path.normalize(RUN) === RUN, '--output must be under an owned SanDisk execution run or the wrapper tmp (not /private/tmp)');

const appMode = opts['--app'] !== undefined;
let candidate = null, asar = null, executable, expectedAsar = null;
if (appMode) {
  assert(opts['--expected-asar'] && opts['--expected-source'], '--app requires --expected-asar and --expected-source');
  candidate = fs.realpathSync(opts['--app']);
  assert.match(candidate, /^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[\w-]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/,
    'Only a managed SanDisk candidate is accepted; /Users/mac/Applications (formal) is rejected');
  expectedAsar = opts['--expected-asar'];
  assert.match(expectedAsar, /^[a-f0-9]{64}$/); assert.match(opts['--expected-source'], /^[a-f0-9]{64}$/);
  asar = path.join(candidate, 'Contents/Resources/app.asar');
  executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  assert.equal(sha(fs.readFileSync(asar)), expectedAsar, 'ASAR digest mismatch');
} else {
  // Default dev mode: the packaged-free Electron from node_modules runs this source tree.
  executable = path.join(source, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  fs.accessSync(executable, fs.constants.X_OK);
}
const sourceSha256 = fingerprint().sourceSha256;
if (opts['--expected-source']) assert.equal(sourceSha256, opts['--expected-source'], 'Source tree digest mismatch');

// Fresh owned wrapper: every writable location is below RUN.
const profile = path.join(RUN, 'profile'), home = path.join(RUN, 'home'), tmp = path.join(RUN, 'tmp'), bin = path.join(RUN, 'bin');
fs.mkdirSync(RUN, { mode: 0o700 });
for (const dir of [profile, home, tmp, bin]) fs.mkdirSync(dir, { mode: 0o700 });
const homeRoot = profile + '.codex-homes', registry = path.join(home, '.codexhome', 'registry.json');
const fixture = fs.realpathSync(path.join(__dirname, 'fixtures/multi-target-codex-app-server.cjs'));
const homeManager = fs.realpathSync(path.join(source, 'vendor/codexhome-manager/bin/darwin-arm64/codexhome'));
fs.accessSync(fixture, fs.constants.X_OK); fs.accessSync(homeManager, fs.constants.X_OK);
fs.symlinkSync(fixture, path.join(bin, 'codex'));
const controlledPath = [bin, path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');

const nonce = crypto.randomBytes(6).toString('hex');
const parentId = 'multi_parent_' + nonce;
const parentName = 'Multi-target primary ' + nonce;
const token = 'OWNED_MULTI_GATEWAY_' + nonce, model = 'owned-multi-dsh';
const parentMarker = 'MULTI_PARENT:' + nonce, finalParent = 'MULTI_PARENT_DONE:' + nonce;
const children = ['A', 'B'].map(role => ({ role, id: 'multi_' + role.toLowerCase() + '_' + nonce,
  name: 'Multi-target ' + role + ' ' + nonce, title: 'HOLD ' + role + ' ' + nonce,
  instruction: 'MULTI:' + nonce + ':HOLD Keep this task running until the owned fixture releases it.' }));
const codexId = children[0].id;
const answer = kind => 'MULTI_RESULT:' + nonce + ':' + kind;
const hasResultBody = (text, expected) => typeof text === 'string' && text.split('\n\n')[1] === expected;
const callA = 'multi_dispatch_a_' + nonce, callB = 'multi_dispatch_b_' + nonce;
const correction = 'MULTI:' + nonce + ':CORRECT Perform the exact second owned file operation next turn.';
const report = { schema: 'openbot.a2-multi-target/1', ok: false, mode: appMode ? 'managed-app-fixture' : 'dev-electron-fixture',
  sourceSha256, candidate, expectedAsar, fixture: { executable: fixture, sha256: sha(fs.readFileSync(fixture)) }, RUN, profile, home, tmp,
  parentId, codexId, checks: [], launches: [], requests: [], summaryRequests: [], uiTaskTargets: {}, summary: null, dialogsSnapshot: null,
  approvals: [], dialogs: [], screenshots: [], teardowns: [], pageErrors: [],
  fixtureErrors: [], failures: [], children: [],
  limitations: ['Owned synthetic native protocol, not a real provider or real Codex binary.',
    'Exact native command approval uses a process-local dialog double; parent approvals use actual renderer buttons.',
    'Two local noauth Homes and isolated fixtures; no formal App/profile writes or LaunchServices registration.'] };
let app, page, origin, phase = 'seed', terminalFloor = 0, activeRequests = 0;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const save = () => fs.writeFileSync(path.join(RUN, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
const check = text => { report.checks.push(text); save(); console.log('PASS ' + text); };
async function until(fn, label, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await delay(80); }
  throw new Error('Timed out: ' + label);
}
const protocol = () => fs.existsSync(path.join(RUN, 'protocol.jsonl')) ? fs.readFileSync(path.join(RUN, 'protocol.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const events = async () => page.evaluate(() => window.__a2Events);
const botsDisk = () => JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8')).bots;

// Loopback model in the core-dsh-workloop format: exact auth, model, JSON-only,
// and a bounded request budget. Only the parent's marked request may reach it.
function jsonReply(res, message, tools = false) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ model, choices: [{ message, finish_reason: tools ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } }));
}
const dispatchCall = (id, args) => ({ role: 'assistant', content: '', tool_calls: [{ id, type: 'function',
  function: { name: 'tasks_dispatch', arguments: JSON.stringify(args) } }] });
const server = http.createServer(async (req, res) => {
  activeRequests++;
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    let raw = ''; for await (const chunk of req) { raw += chunk; assert(raw.length < 2 * 1024 * 1024); }
    const body = JSON.parse(raw);
    assert.equal(body.model, model); assert.notEqual(body.stream, true, 'Ordinary tool chat is a JSON model call');
    const latest = body.messages.filter(m => m.role === 'user').at(-1)?.content;
    assert(typeof latest === 'string', 'Model request carries a string user prompt');
    assert(phase === 'parent', 'No model requests outside the parent journey (phase ' + phase + ')');
    assert(latest.includes(parentMarker), 'Only the parent marked run may reach the loopback');
    const names = (body.tools || []).map(t => t.function.name);
    assert(names.includes('tasks_dispatch'), 'Primary DSH receives tasks_dispatch');
    const toolMessages = body.messages.filter(m => m.role === 'tool');
    const entry = { index: report.requests.length + 1, step: toolMessages.length, toolNamesCount: names.length,
      hasTasksDispatch: true, priorToolIds: toolMessages.map(m => m.tool_call_id), startedAt: Date.now() };
    report.requests.push(entry); save();
    assert(report.requests.length <= 3, 'Bounded parent model requests (dispatch, dispatch, finish)');
    if (entry.step === 0) return jsonReply(res, dispatchCall(callA, { botId: children[0].id, title: children[0].title, instruction: children[0].instruction }), true);
    if (entry.step === 1) {
      assert.deepEqual(entry.priorToolIds, [callA], 'Second request follows the first dispatch result');
      return jsonReply(res, dispatchCall(callB, { botId: children[1].id, title: children[1].title, instruction: children[1].instruction }), true);
    }
    assert.deepEqual(entry.priorToolIds, [callA, callB], 'Final request follows both dispatch results');
    entry.finishedAt = Date.now(); save();
    return jsonReply(res, { role: 'assistant', content: finalParent });
  } catch (error) {
    report.fixtureErrors.push(error.message); save();
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    if (!res.destroyed) res.end(JSON.stringify({ error: { message: 'Owned A2 gateway rejected request' } }));
  } finally { activeRequests--; }
});

async function seed() {
  const env = { HOME: home, USERPROFILE: home, PATH: controlledPath, TMPDIR: tmp, LANG: 'en_US.UTF-8', CODEXHOME_REGISTRY: registry, CODEXHOME_PATHS: homeRoot };
  const bridge = new CodexHomeBridge({ home: profile, userHome: home, registryPath: registry, managedRoot: homeRoot, bin: homeManager, env });
  try {
    for (const child of children) {
      const plan = await bridge.plan({ kind: 'create', alias: 'multi' + child.role.toLowerCase(), label: 'Multi fixture ' + child.role });
      assert(!fs.existsSync(plan.path));
      const result = await bridge.apply(plan.id), descriptor = await bridge.resolveHome(result.homeId);
      assert.equal(descriptor.path, plan.path); assert.equal(descriptor.credentialStore, 'file');
      assert(!fs.existsSync(path.join(descriptor.path, 'auth.json')));
      const cwd = fs.realpathSync(new Store(profile).ensureWork(child.id));
      const writes = child.role === 'A' ? ['FIRST', 'CORRECT'].map(kind => {
        const filename = 'multi-' + kind.toLowerCase() + '-' + nonce + '.txt', content = kind + ':' + nonce + '\n';
        return { kind, filename, content, contentSha256: sha(content), command: 'fixture-write ' + JSON.stringify(path.join(cwd, filename)) + ' sha256=' + sha(content), answer: answer(kind) };
      }) : [];
      const config = { nonce, role: child.role, log: path.join(RUN, 'protocol.jsonl'), cwd,
        gateFile: path.join(RUN, 'release-' + child.role), writes };
      fs.writeFileSync(path.join(descriptor.path, '.multi-target-fixture.json'), JSON.stringify(config), {mode:0o600,flag:'wx'});
      Object.assign(child, { descriptor, config });
    }
  } finally { await bridge.close(); }
  assert(new Config(profile).upsertProfile({ id:'multi_owned', name:'Multi gateway', apiKey:token, baseUrl:origin+'/v1', model }).ok);
  assert(new Config(profile).selectProfile('multi_owned').ok);
  const common = { temperature:0, containerEnabled:false, executionLocation:'local', messages:[], files:[], skills:[], channels:{}, memory:{profile:'',journal:[]}, createdAt:Date.now() };
  const parent = { ...common, id:parentId,name:parentName,avatar:'fox',color:'#5b8cff',providerId:'multi_owned',model,harness:'dsh',toolsEnabled:true,agent:null,
    executorBinding:{schema:1,executorId:'dsh',transport:null,model,revision:0,generation:0},executorState:{status:'idle'},persona:'Coordinate exactly the two authorized child tasks.' };
  const bots = children.map(child => ({ ...common,id:child.id,name:child.name,avatar:'orbit',color:'#4b89dc',harness:'',providerId:'',model:'',toolsEnabled:false,persona:'',
    agent:{id:'codex',name:'Codex',transport:'appserver',acpSupported:true,model:'',codexHomeId:child.descriptor.id},
    executorBinding:{schema:1,executorId:'agent:codex',transport:'appserver',model:'',codexHomeId:child.descriptor.id,codexHomeIdentity:child.descriptor.identity,revision:0,generation:0},executorState:{status:'idle'} }));
  assert(new Store(profile).save({ bots:[parent,...bots],activeId:parentId,primaryBotId:parentId,view:'chat',botMode:'jarvis',configOpen:false,orgMinimal:true,showProgress:true,shared:{files:[],skills:[]} }).ok);
  fs.writeFileSync(path.join(profile,'ui-appearance.json'),JSON.stringify({schema:1,theme:'light',language:'zh-CN'}),{mode:0o600});
  report.nativeChildren = children.map(child=>({id:child.id,role:child.role,descriptor:child.descriptor,config:child.config}));
}
async function launch() {
  if (appMode) assert.equal(sha(fs.readFileSync(asar)), expectedAsar);
  const env = { HOME: home, USERPROFILE: home, PATH: controlledPath, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
    TMPDIR: tmp, LANG: 'en_US.UTF-8', OPENBOT_USERDATA: profile, CODEXHOME_REGISTRY: registry, CODEXHOME_PATHS: homeRoot,
    OPENBOT_CODEX_APP_SERVER_BIN: fixture, OPENBOT_CODEX_BIN: fixture,
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' };
  app = await _electron.launch({ executablePath: executable, args: appMode ? ['--use-mock-keychain'] : [source, '--use-mock-keychain'],
    cwd: source, env, timeout: 60000 });
  app.process().stdout?.on('data', () => {}); app.process().stderr?.on('data', () => {});
  const workbench = path.join(appMode ? asar : source, 'renderer/index.html');
  page = await until(async () => {
    for (const candidatePage of app.windows()) {
      if (candidatePage.isClosed()) continue;
      let url; try { url = new URL(candidatePage.url()); } catch (_) { continue; }
      if (url.protocol === 'file:' && decodeURIComponent(url.pathname) === workbench && await candidatePage.locator('#chat-input').isVisible()) return candidatePage;
    }
    return false;
  }, 'workbench with visible composer');
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => { report.pageErrors.push(error.message); save(); });
  await (await app.browserWindow(page)).evaluate(win => { win.setSize(1440, 940); win.setFocusable(false); win.showInactive(); });
  const identity = await app.evaluate(({ app }) => ({ pid: process.pid, packaged: app.isPackaged, executable: process.execPath,
    appPath: app.getAppPath(), userData: app.getPath('userData'), home: process.env.HOME, version: app.getVersion() }));
  assert.equal(identity.pid, app.process().pid); assert.equal(identity.userData, profile); assert.equal(identity.home, home);
  if (appMode) {
    assert.equal(identity.packaged, true); assert.equal(identity.appPath, asar);
    assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(executable));
    const openFiles = execFileSync('/usr/sbin/lsof', ['-p', String(identity.pid), '-Fn'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\n');
    assert(openFiles.includes('n' + asar), 'Owned main process must hold the expected ASAR open');
  } else {
    assert.equal(identity.packaged, false); assert.equal(identity.appPath, source);
  }
  const info = await page.evaluate(() => window.grokbot.info());
  identity.sourceSha256 = info.runtime?.build?.sourceSha256 ?? null;
  if (appMode) assert.equal(identity.sourceSha256, opts['--expected-source']);
  report.launches.push(identity);
  await page.evaluate(() => {
    window.__a2Events = { approvals: [], tools: [], terminal: [] };
    window.grokbot.onToolApproval(row => window.__a2Events.approvals.push(row));
    window.grokbot.onToolEvent(row => window.__a2Events.tools.push(row));
    window.grokbot.onDone(row => window.__a2Events.terminal.push({ type: 'done', ...row }));
    window.grokbot.onError(row => window.__a2Events.terminal.push({ type: 'error', ...row }));
  });
  await app.evaluate(({ dialog }, expectedRows) => {
    globalThis.__a2Dialogs = [];
    dialog.showMessageBox = async (...args) => {
      const o=args.at(-1), received={title:o.title,message:o.message,detail:o.detail,buttons:o.buttons,defaultId:o.defaultId,cancelId:o.cancelId};
      const expected=expectedRows[globalThis.__a2Dialogs.length];
      const valid=expected && JSON.stringify(received)===JSON.stringify(expected);
      globalThis.__a2Dialogs.push({valid:Boolean(valid),received,expected:expected||null});
      return {response:valid?1:0,checkboxChecked:false};
    };
  },children[0].config.writes.map(write=>({title:'OpenBot 执行权限',message:'Codex 请求运行命令',
    detail:'执行 Bot：'+children[0].name+'\n仅允许这一次操作。拒绝后智能体会收到取消结果。\nitem/commandExecution/requestApproval\n'+JSON.stringify([{command:write.command,cwd:children[0].config.cwd,reason:'Owned multi-target fixture write',grantRoot:null}]),
    buttons:['拒绝','仅允许一次'],defaultId:0,cancelId:0})));
  const state = await inspect(parentId); assert.equal(state.state.status, 'idle'); assert.equal(state.busy, false);
}
async function inspect(botId) {
  const result = await page.evaluate(id => window.grokbot.inspectExecutor(id), botId);
  assert.equal(result.ok, true); return result;
}
async function capture(name) {
  const file = path.join(RUN, name + '.png'); await page.screenshot({ path: file });
  report.screenshots.push({ file, sha256: sha(fs.readFileSync(file)) }); save();
}
async function visibleAndSaved(botId, text) {
  await page.waitForFunction(({ botId, text }) => [...document.querySelectorAll('#messages .msg.bot')].some(node =>
    node.dataset.chatBotId === botId && node.getClientRects().length && node.textContent.includes(text)), { botId, text });
  return until(() => botsDisk().find(b => b.id === botId)?.messages.find(m => m.role === 'bot' && m.text.trim() === text), 'durable reply ' + text);
}
const taskDisk = () => {
  const raw=JSON.parse(fs.readFileSync(path.join(profile,'tasks.json'),'utf8'));
  const payload=raw.payload || raw;
  return Array.isArray(payload)?payload:payload.tasks;
};
async function journey() {
  phase='parent';terminalFloor=(await events()).terminal.length;
  await page.locator('#chat-input').fill(parentMarker+' Use tasks_dispatch for the two exact tasks then finish.');await page.locator('#btn-send').click();
  const approved=new Set();
  await until(async()=>{
    const observed=await events();const failed=observed.terminal.slice(terminalFloor).find(row=>row.type==='error');
    if(failed)throw new Error('Parent failed: '+JSON.stringify(failed));
    for(const row of observed.approvals){
      if(approved.has(row.id))continue;
      const child=children[approved.size];assert(child,'No extra dispatch approval');
      assert.equal(row.name,'tasks_dispatch');assert.equal(row.botId,parentId);assert.equal(row.args.botId,child.id);
      assert.equal(row.args.title,child.title);assert.equal(row.args.instruction,child.instruction);
      const button=page.locator('[data-approval-allow="'+row.id+'"]');await button.waitFor();
      report.approvals.push({id:row.id,botId:row.botId,target:child.id,runId:row.runId});save();await button.click();approved.add(row.id);
    }
    return approved.size===2&&observed.terminal.some(row=>row.type==='done'&&row.text?.trim()===finalParent);
  },'two approved dispatches and parent done');
  await visibleAndSaved(parentId,finalParent);
  for(const child of children)child.task=await until(async()=>{
    const rows=(await page.evaluate(id=>window.grokbot.listTasks(id),child.id)).tasks||[];
    const match=rows.find(row=>row.title===child.title);
    if(match&&['failed','unknown','canceled'].includes(match.status))throw new Error('Initial child failed: '+JSON.stringify(match));
    return match?.status==='running'?match:false;
  },'both children active');
  await until(()=>protocol().filter(row=>row.event==='turn-accepted').length===2,'two actual native turns');
  const sourceTasks=taskDisk().filter(row=>children.some(child=>child.task.id===row.id));
  assert.equal(sourceTasks.length,2);assert.equal(sourceTasks[0].parentRunId,sourceTasks[1].parentRunId);
  for(const task of sourceTasks)assert.equal(task.conversationId,'chat:'+parentId);
  report.sourceTasks=sourceTasks;check('Two independent Homes/tasks accepted under the same original parent conversation');
  const target=page.locator('#composer-task-targets select');await target.waitFor();
  for(const child of children)await page.waitForFunction(id=>!!document.querySelector('#composer-task-targets option[value="'+id+'"]'),child.task.id);
  await capture('01-two-live-targets');
  const before={http:report.requests.length,turns:protocol().filter(row=>row.event==='turn-accepted').length,tasks:taskDisk().length};
  await page.locator('#chat-input').fill('Ambiguous message '+nonce);await page.locator('#btn-send').click();await delay(500);
  assert.equal(await page.locator('#chat-input').inputValue(),'Ambiguous message '+nonce);
  assert.equal(report.requests.length,before.http);assert.equal(taskDisk().length,before.tasks);
  assert.equal(protocol().filter(row=>row.event==='turn-accepted').length,before.turns);
  check('Ambiguous composer send rejected with zero new model/native/task work');
  await target.selectOption(children[0].task.id);await page.locator('#chat-input').fill(correction);await page.locator('#btn-send').click();
  await until(()=>taskDisk().find(row=>row.id===children[0].task.id)?.steerCommands?.some(row=>row.state==='queued-next-turn'),'durable selected-A next-turn command');
  assert.equal(protocol().filter(row=>row.event==='turn-accepted').length,2);
  assert.equal(report.requests.length,3);check('Selected A correction persisted once as next-turn without immediate native turn');
  await target.selectOption(children[1].task.id);await page.locator('#composer-task-targets button').click();
  await until(()=>['canceled','interrupted'].includes(taskDisk().find(row=>row.id===children[1].task.id)?.status),'selected B terminal');
  const b=taskDisk().find(row=>row.id===children[1].task.id);assert.notEqual(b.completionStatus,'unknown');
  assert.equal(taskDisk().find(row=>row.id===children[0].task.id).status,'running');
  const interrupted=protocol().filter(row=>row.event==='request'&&row.method==='turn/interrupt');assert.equal(interrupted.length,1);
  assert.equal(interrupted[0].threadId,protocol().find(row=>row.event==='turn-accepted'&&row.role==='B')?.threadId);
  check('Stop selected B interrupts B only; A remains running');await capture('02-selected-b-stopped');
  fs.writeFileSync(children[0].config.gateFile,'release\n',{mode:0o600,flag:'wx'});
  const completed=await until(()=>{
    const rows=taskDisk(),a=rows.find(row=>row.id===children[0].task.id),continuations=rows.filter(row=>row.continuation?.sourceTaskId===children[0].task.id);
    if(a?.status==='failed'||continuations.some(row=>['failed','unknown'].includes(row.status)))throw new Error('A work failed: '+JSON.stringify({a,continuations}));
    return a?.status==='done'&&continuations.length===1&&continuations[0].status==='done'?{a,next:continuations[0]}:false;
  },'A original and single queued continuation complete',60000);
  assert.equal(completed.next.botId,children[0].id);assert.equal(completed.next.conversationId,'chat:'+parentId);
  assert.equal(completed.a.followups.length,0);assert.equal(completed.a.continuationConsumed.childRunId,completed.next.id);
  for(const [task,text] of [[completed.a,answer('FIRST')],[completed.next,answer('CORRECT')]]){
    await until(()=>botsDisk().find(bot=>bot.id===parentId).messages.some(m=>m.taskId===task.id&&hasResultBody(m.text,text)),'original conversation task delivery');
    const rows=botsDisk().find(bot=>bot.id===parentId).messages.filter(m=>m.taskId===task.id&&m.role==='bot');
    assert.equal(rows.length,1);assert.equal(rows[0].taskResultSaved,true);
  }
  report.artifacts=children[0].config.writes.map(write=>{const file=path.join(children[0].config.cwd,write.filename);assert.equal(fs.readFileSync(file,'utf8'),write.content);return {path:file,sha256:sha(fs.readFileSync(file))};});
  assert.equal(fs.readdirSync(children[1].config.cwd).filter(name=>name.startsWith('multi-')).length,0);
  const rows=protocol();assert.equal(rows.filter(row=>row.event==='turn-accepted').length,3);assert.equal(rows.filter(row=>row.event==='file-written').length,2);
  assert.equal(rows.filter(row=>row.event==='fixture-error'||row.event==='forbidden-cli').length,0);
  const dialogs=await app.evaluate(()=>globalThis.__a2Dialogs);assert.equal(dialogs.length,2);assert(dialogs.every(row=>row.valid));report.dialogs=dialogs;
  report.completedTasks=[completed.a,completed.next,b];assert.equal(report.requests.length,3);
  check('A and its single continuation produce two exact artifacts and unique original-conversation deliveries; B writes none');
  await capture('03-delivered');
  return completed;
}
async function close() {
  if (!app) return;
  const closing = app, child = closing.process(), entry = { pid: child.pid, graceful: false, processSignalSent: false };
  report.teardowns.push(entry);
  const exited = new Promise(resolve => child.exitCode !== null || child.signalCode !== null
    ? resolve({ code: child.exitCode, signal: child.signalCode }) : child.once('exit', (code, signal) => resolve({ code, signal })));
  const file = path.join(RUN, 'quit-' + child.pid + '.jsonl');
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
    assert.deepEqual(entry.exit, { code: 0, signal: null });
    entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const name of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === name));
    entry.graceful = true; await closing.close();
  } catch (error) {
    entry.failure = error.message;
    if (child.exitCode === null && child.signalCode === null) { entry.processSignalSent = true; child.kill('SIGKILL'); entry.failureCleanup = await exited; }
    throw error;
  } finally { app = null; page = null; save(); }
}

(async()=>{
  console.log('EVIDENCE '+RUN);save();
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});origin='http://127.0.0.1:'+server.address().port;
    await seed();await launch();check('Owned profile, two noauth Homes and actual App identity verified');
    const completed=await journey();
    const before={http:report.requests.length,turns:protocol().filter(row=>row.event==='turn-accepted').length,messages:botsDisk().map(bot=>({id:bot.id,messages:bot.messages})),tasks:taskDisk()};
    phase='reopen';await close();await launch();await visibleAndSaved(parentId,finalParent);await delay(1500);
    assert.equal(report.requests.length,before.http);assert.equal(protocol().filter(row=>row.event==='turn-accepted').length,before.turns);
    assert.deepEqual(botsDisk().map(bot=>({id:bot.id,messages:bot.messages})),before.messages);
    assert.deepEqual(taskDisk(),before.tasks);assert.equal(await app.evaluate(()=>globalThis.__a2Dialogs.length),0);
    for(const artifact of report.artifacts)assert.equal(sha(fs.readFileSync(artifact.path)),artifact.sha256);
    check('Normal quit/reopen preserves original tasks/artifacts/deliveries with zero native or model replay');await capture('04-reopened');
    await close();phase='closed';await until(()=>activeRequests===0,'HTTP drainage',15000);server.closeIdleConnections();await new Promise(resolve=>server.close(resolve));
    assert.equal(report.pageErrors.length,0);assert.equal(report.fixtureErrors.length,0);if(appMode)assert.equal(sha(fs.readFileSync(asar)),expectedAsar);report.ok=true;
  }catch(error){report.failures.push({message:error.message,stack:error.stack});if(app)report.dialogsSnapshot=await app.evaluate(()=>globalThis.__a2Dialogs||[]).catch(()=>[]);if(page)await capture('failure').catch(()=>{});}
  finally{if(app)try{await close();}catch(error){report.failures.push({phase:'cleanup',message:error.message});report.ok=false;}if(server.listening){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}report.protocol=protocol();save();console.log(JSON.stringify({ok:report.ok,report:path.join(RUN,'report.json'),checks:report.checks.length,failures:report.failures.map(row=>row.message)}));process.exitCode=report.ok?0:1;}
})();
