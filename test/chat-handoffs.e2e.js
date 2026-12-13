#!/usr/bin/env node
'use strict';
// Actual task dispatch, approvals, queue, cancellation and renderer snapshots.
// All providers and credentials below are owned loopback fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { appAction } = require('./ui-helpers');
const {preserveProfileArchive,diagnoseOwnedPid}=require('./unified-ui-archive-helper');
const { fingerprint } = require('../src/build-fingerprint');
const root = path.resolve(__dirname, '..'), pkg = require('../package.json');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);

const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-chat-handoffs-evidence-')));
const {validateConsolidatedCandidate}=require('./consolidation-candidate-helper');
if (selected && !validateConsolidatedCandidate(selected,output,root)) {
  const allowed=require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "20261021-unified-workspace/package/frozen11/output/OpenBot-darwin-arm64/OpenBot.app");
  assert.equal(selected,allowed,'Only the frozen isolated candidate is allowed');
  assert.equal(fs.realpathSync(selected),selected,'Candidate bundle must not be a symlink');
  assert.equal(fs.realpathSync(executable),executable,'Candidate executable must not redirect');
  const asar=path.join(selected,'Contents/Resources/app.asar');assert.equal(fs.realpathSync(asar),asar,'Candidate asar must not redirect');
}// Checkpoint admission rejects symlinked ancestors (macOS /var -> /private/var).
const owned = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-chat-handoffs-owned-'))), data = path.join(owned, 'userdata');
const ids = { brain: 'interact_brain', alpha: 'interact_alpha', beta: 'interact_beta', gamma: 'interact_gamma', delta: 'interact_delta' };
const names = { brain: '协作主脑', alpha: '分析伙伴', beta: '校验伙伴', gamma: '资料伙伴', delta: '整理伙伴' };
const tokens = { brain: 'OWNED_INTERACTIONS_BRAIN', alpha: 'OWNED_INTERACTIONS_ALPHA', beta: 'OWNED_INTERACTIONS_BETA', gamma: 'OWNED_INTERACTIONS_GAMMA', delta: 'OWNED_INTERACTIONS_DELTA' };
const checks = [], requests = [], errors = [], externalRequests = [], screenshots = [], snapshots = [];
const gates = new Map();
const appLogs=[];
let app, page, origin, failure, identity;
const identities=[],teardown=[], sourceBefore=fingerprint();
const userHome=path.join(owned,'home');fs.mkdirSync(userHome,{recursive:true});
fs.mkdirSync(output, { recursive: true }); fs.mkdirSync(data, { recursive: true, mode: 0o700 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, duration = 18000) {
  const end = Date.now() + duration;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(45); }
  throw Error('Timeout: ' + label);
}
const check = (name, pass, detail) => { assert.ok(pass, name + (detail ? '\n' + JSON.stringify(detail) : '')); checks.push(name); console.log('PASS ' + name); };
function respond(res, body, content, calls) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: content || null,
    ...(calls ? { tool_calls: calls } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
}
function hold(label, res, body, entry) { assert(!gates.has(label)); gates.set(label, { res, body, entry }); }
function release(label, text, calls) {
  const gate = gates.get(label); assert(gate, label); gate.entry.released = true;
  if (gate.res.destroyed) { gate.entry.lateResponseDropped = true; return; }
  respond(gate.res, gate.body, text, calls);
}
function dispatch(role) {
  return { id: 'interaction_dispatch_' + role, type: 'function', function: { name: 'tasks_dispatch', arguments: JSON.stringify({
    botId: ids[role], title: '协作 ' + names[role], instruction: 'INTERACT_CHILD_' + role.toUpperCase() + ' 只返回文字结果，不操作屏幕。' }) } };
}
function toolResults(body, name) {
  const namesById = new Map(body.messages.filter(message => message.role === 'assistant').flatMap(message => message.tool_calls || []).map(call => [call.id, call.function.name]));
  return body.messages.filter(message => message.role === 'tool' && namesById.get(message.tool_call_id) === name).map(message => JSON.parse(message.content));
}
const server = http.createServer(async (req, res) => {
  const role = req.url.match(/^\/(brain|alpha|beta|gamma|delta)\/v1\/chat\/completions$/)?.[1];
  if (!role) { res.writeHead(404); res.end(); return; }
  const entry = { role, at: Date.now() }; requests.push(entry); res.on('close', () => { entry.closed = true; });
  try {
    assert(requests.length <= 8, 'bounded owned model requests'); assert.equal(req.headers.authorization, 'Bearer ' + tokens[role]);
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); assert.equal(body.model, 'owned-interactions-' + role); assert.equal(Boolean(body.stream), false);
    const text = body.messages.filter(message => message.role === 'user').map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n');
    if (role === 'brain') {
      const children = toolResults(body, 'tasks_dispatch').filter(result => result.ok).map(result => result.data);
      if (!children.length) { entry.label = 'PLAN'; return hold('PLAN', res, body, entry); }
      assert.equal(children.length, 4); assert(children.every(task => task.id && task.parentRunId && task.delegatorBotId === ids.brain));
      entry.label = 'ACCEPTED'; entry.children = children.map(task => ({ id: task.id, botId: task.botId, delegatorBotId: task.delegatorBotId, parentRunId: task.parentRunId }));
      return hold('ACCEPTED', res, body, entry);
    }
    const label = text.match(/INTERACT_(BLOCK_ALPHA|CHILD_(?:ALPHA|BETA|GAMMA|DELTA))/)?.[1] || '';
    assert(label, 'owned worker instruction'); entry.label = label;
    assert(!body.tools || !body.tools.length, 'text-only worker has no tools'); hold(label, res, body, entry);
  } catch (error) {
    entry.fixtureError = error.message;
    if (!res.destroyed) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Owned interaction fixture: ' + error.message } })); }
  }
});
function seed() {
  fs.writeFileSync(path.join(data,'ui-appearance.json'),JSON.stringify({schema:1,theme:'light',language:'zh-CN'}));
  const config = new Config(data);
  for (const role of Object.keys(ids)) assert(config.upsertProfile({ id: 'interactions_' + role, name: 'Owned ' + role,
    baseUrl: origin + '/' + role + '/v1', apiKey: tokens[role], model: 'owned-interactions-' + role }).ok);
  assert(config.selectProfile('interactions_brain').ok);
  fs.writeFileSync(path.join(data, 'bots.json'), JSON.stringify({ version: 6, activeId: ids.brain, primaryBotId: ids.brain,
    orgMinimal: false, showProgress: true, showToolDetails: false, configOpen: false,
    bots: Object.keys(ids).map(role => ({ id: ids[role], name: names[role], providerId: 'interactions_' + role,
      model: '', harness: 'legacy', agent: null, toolsEnabled: role === 'brain', temperature: .2,
      avatar: role === 'brain' ? 'orbit' : role === 'alpha' ? 'pal-sprout' : 'pal-ink', color: '#5b8cff',
      messages: [], files: [], skills: [], persona: 'Owned bounded interaction fixture.', channels: {}, memory: { profile: '', journal: [] } })),
    shared: { files: [], skills: [] } }), { mode: 0o600 });
}
const state = () => page.evaluate(() => window.grokbot.loadState());
const tasks = async () => (await page.evaluate(() => window.grokbot.listTasks())).tasks;
async function taskStatus(id, status) {
  let last;
  return until(async () => {
    last = (await tasks()).find(task => task.id === id);
    if (last?.status === status) return last;
    assert(!last || !['done', 'failed', 'canceled', 'blocked'].includes(last.status),
      'Task reached an unexpected terminal state while waiting for ' + status + ': ' + JSON.stringify(last));
    return false;
  }, 'task ' + id + ' ' + status);
}
async function bindFixtureExecutors() {
  for (const [role, botId] of Object.entries(ids)) {
    const prior = await page.evaluate(id => window.grokbot.inspectExecutor(id), botId);
    assert.equal(prior.ok, true, JSON.stringify(prior));
    const result = await page.evaluate(request => window.grokbot.switchExecutor(request), {
      botId, executorId: 'legacy', model: 'owned-interactions-' + role,
      expectedRevision: prior.binding.revision, requestId: 'handoffs_bind_' + role
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.binding.executorId, 'legacy');
    assert.equal(result.binding.model, 'owned-interactions-' + role);
    assert.equal(result.state.status, 'idle');
  }
}
async function child(role) { return until(async () => (await tasks()).find(task => task.botId === ids[role] && task.delegatorBotId === ids.brain), 'child ' + role); }
async function approve(role) {
  const event = await until(async () => (await page.evaluate(() => window.__interactionApprovals)).find(event => event.name === 'tasks_dispatch' && event.botId === ids.brain && event.args.botId === ids[role]), 'real dispatch approval ' + role);
  const button = page.locator('[data-approval-allow="' + event.id + '"]'); await button.waitFor();
  if (role === 'alpha') {
    await page.mouse.move(0, 0);
    for (const action of ['allow', 'deny', 'stop']) {
      const control = page.locator('[data-approval-' + action + '="' + event.id + '"]');
      assert(await control.isVisible() && await control.isEnabled(), 'Pending approval ' + action + ' stays directly available without hover');
    }
    await capture('00-pending-approval-visible-zh');
    check('Allow, deny and stop stay directly visible while authorization is pending', true);
  }
  assert.equal(await button.getAttribute('data-approval-bot'), ids.brain); await button.click();
}
async function capture(label) {
  assert.equal(await page.locator('#header-bot-switcher .bot-peer-flow:visible, #header-bot-switcher .bot-peer-arrow:visible, #task-strip .bot-task-route-arrow, #task-strip .bot-task-route-line, [data-chat-handoff] .chat-handoff-arrow').count(),0,'Formal conversation has no decorative connection glyphs');
  // Bot changes and task pushes can replace #task-strip during one renderer
  // turn. Wait for its task/handoff signature to settle, then query current DOM
  // nodes and computed styles together in one evaluate (never serialize a
  // handle obtained before a repaint).
  await page.waitForFunction(() => {
    const strip=document.querySelector('#task-strip');
    const handoffs=Array.from(document.querySelectorAll('#messages [data-chat-handoff]')).map(node=>[
      node.dataset.chatHandoff,node.dataset.direction,node.textContent
    ].join(':')).join('|');
    const signature=[strip?.className||'',strip?.innerHTML||'',handoffs,!!document.querySelector('[data-chat-handoff-exchange]')].join('\n');
    const state=window.__handoffCaptureStability||(window.__handoffCaptureStability={signature:'',frames:0});
    state.frames=state.signature===signature?state.frames+1:0;
    state.signature=signature;
    return state.frames>=2;
  },null,{timeout:6000,polling:'raf'});
  const routeState=await page.evaluate(()=>{
    const strip=document.querySelector('#task-strip');
    const visible=node=>{
      const style=getComputedStyle(node),rect=node.getBoundingClientRect();
      return node.isConnected&&node.getClientRects().length>0&&style.display!=='none'&&style.visibility!=='hidden'&&Number(style.opacity)>0&&rect.width>0&&rect.height>0;
    };
    const nodes=strip?Array.from(strip.querySelectorAll('.bot-task-route')):[];
    const connected=nodes.filter(node=>node.isConnected);
    const visibleNodes=connected.filter(visible);
    const received=Array.from(document.querySelectorAll('#messages [data-chat-handoff][data-direction="received"] [data-handoff-task]'));
    const stripVisible=!!strip&&visible(strip);
    const summaryVisible=!!strip&&Array.from(strip.querySelectorAll('.task-summary-item')).some(visible);
    return {
      stripConnected:!!strip&&strip.isConnected,stripVisible,summaryVisible,
      expectedVisibleRoute:stripVisible&&summaryVisible&&received.length>0,
      queriedRouteCount:nodes.length,connectedRouteCount:connected.length,visibleRouteCount:visibleNodes.length,
      routes:connected.map(node=>({
        connected:node.isConnected,shown:visible(node),box:getComputedStyle(node).display,
        before:getComputedStyle(node,'::before').content,after:getComputedStyle(node,'::after').content,
        parent:node.parentElement?.className,dialog:!!document.querySelector('[data-chat-handoff-exchange]')
      }))
    };
  });
  assert(routeState.stripConnected,'Task strip remains attached after stable repaint '+JSON.stringify(routeState));
  if(routeState.expectedVisibleRoute)assert(routeState.visibleRouteCount>0,'Incoming handoff in a visible task strip must show its task identity avatar '+JSON.stringify(routeState));
  assert.equal(routeState.connectedRouteCount,routeState.queriedRouteCount,'Current route query contains only connected elements '+JSON.stringify(routeState));
  assert(routeState.routes.every(item=>item.connected&&['none','normal'].includes(item.before)&&['none','normal'].includes(item.after)),
    'Every current task identity route has computed pseudo styles and no decoration '+JSON.stringify(routeState));
  if(routeState.expectedVisibleRoute)assert(routeState.routes.some(item=>item.shown&&item.box!=='none'),'Expected route must be rendered and visible '+JSON.stringify(routeState));
  const exchange=page.locator('[data-chat-handoff-exchange]');
  if(await exchange.count())assert.equal(await exchange.locator('span').filter({hasText:/^[↔→]$/}).count(),0,'Pair exchange omits decorative arrow');
  await page.waitForTimeout(160);
  const file=label+'.png';await page.screenshot({path:path.join(output,file)});screenshots.push(file);
  snapshots.push({label,rows:await page.locator('[data-chat-handoff]').evaluateAll(nodes=>nodes.map(node=>({id:node.dataset.chatHandoff,direction:node.dataset.direction,text:node.textContent}))) });
}
async function launch() {
  require('./consolidation-candidate-helper').assertOfficeRegressionLaunch(selected,output,root,process.env.OPENBOT_E2E_APP);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE','CLAUDE_CONFIG_DIR','KIMI_HOME'].includes(key)) delete env[key];
  Object.assign(env,{OPENBOT_USERDATA:data,HOME:userHome,CODEX_HOME:path.join(userHome,'.codex'),CLAUDE_CONFIG_DIR:path.join(userHome,'.claude'),KIMI_HOME:path.join(userHome,'.kimi'),PATH:'/usr/bin:/bin'});
  var args=executable ? [] : [root];
  if(!executable && process.env.OPENBOT_E2E_HIDDEN==='1'){
    Object.assign(env,{OPENBOT_NO_FOREGROUND:'1',OPENBOT_DISABLE_BG_DISCOVERY:'1',OPENBOT_AGENT_HISTORY_SOURCES:'[]',
      OPENBOT_CODEX_HISTORY_SOURCES:'[]',OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]',CODEX_SQLITE_HOME:path.join(userHome,'.codex-db'),
      OWNED_HANDOFF_ORIGIN:origin, OWNED_ENCRYPTION_HOME:process.env.OWNED_ENCRYPTION_HOME||os.homedir()});
    // Electron reads product metadata from the launch package. Launching the
    // .cjs file directly would identify Electron itself as the product.
    const bootstrap=path.join(owned,'source-bootstrap');
    fs.mkdirSync(bootstrap,{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(bootstrap,'package.json'),JSON.stringify({name:pkg.name,version:pkg.version,productName:pkg.productName,main:'entry.cjs'}));
    fs.writeFileSync(path.join(bootstrap,'entry.cjs'),'require('+JSON.stringify(path.join(__dirname,'fixtures','hidden-handoff-host.cjs'))+');');
    args=[bootstrap,'--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'];
  }
  app = await _electron.launch({ executablePath: executable || require('electron'), args, cwd: root, env, timeout: 35000 });
  const launchedChild=app.process(),launchedPid=launchedChild.pid;
  for(const stream of ['stdout','stderr'])launchedChild[stream]?.on('data',bytes=>appLogs.push({at:new Date().toISOString(),pid:launchedPid,stream,text:bytes.toString()}));
  for(const event of ['exit','close','error'])launchedChild.on(event,(code,signal)=>appLogs.push({at:new Date().toISOString(),pid:launchedPid,event,code:String(code),signal}));
  page = await app.firstWindow(); page.setDefaultTimeout(7000); page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url()) && !request.url().startsWith(origin + '/')) externalRequests.push(request.url()); });
  await page.locator('#chat-input').waitFor(); await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: null });
  identity = await app.evaluate(({ app }) => ({ version: app.getVersion(), packaged: app.isPackaged, executable: process.execPath, appPath: app.getAppPath(), userData: app.getPath('userData') }));
  assert.equal(identity.userData, data); assert.equal(identity.version, pkg.version); assert.equal(identity.packaged, Boolean(executable));
  const info = await page.evaluate(() => window.grokbot.info()); identity.sourceSha256 = info.runtime.build.sourceSha256;
  assert.equal(identity.appPath, executable ? path.join(fs.realpathSync(selected), 'Contents/Resources/app.asar') : root);
  assert.equal(identity.sourceSha256, sourceBefore.sourceSha256);
  identity.home=await app.evaluate(({app})=>({electronReportedHome:app.getPath('home'),envHome:process.env.HOME,nodeHome:process.getBuiltinModule('node:os').homedir(),codexHome:process.env.CODEX_HOME}));assert.equal(identity.home.envHome,userHome);assert.equal(identity.home.nodeHome,userHome);
  if(executable) { const crypto=require('node:crypto'); identity.asarSha256=crypto.createHash('sha256').update(fs.readFileSync(identity.appPath)).digest('hex'); assert.equal(fs.realpathSync(identity.executable),fs.realpathSync(executable)); }
  identities.push({...identity});
  await page.evaluate(() => { window.__interactionApprovals = []; window.__interactionTasks = [];
    window.__handoffCopies=[];window.__messageClipboardWrites=[];
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{
      const value=String(text);window.__messageClipboardWrites.push(value);window.__handoffCopies.push(value);
    }}});
    window.grokbot.onToolApproval(event => window.__interactionApprovals.push(event));
    window.grokbot.onTaskUpdate(event => window.__interactionTasks.push({ task: event.task })); });
}

async function close() {
  if (!app) return;
  const closing = app, child = closing.process(); app = null; page = null;
  const file = path.join(output, 'quit-' + child.pid + '.jsonl');
  const entry = { pid: child.pid, signalSent: false, graceful: false }; teardown.push(entry);
  const exited = new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve({ code: child.exitCode, signal: child.signalCode }) : child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    const hiddenSource=!executable && process.env.OPENBOT_E2E_HIDDEN==='1';
    if(hiddenSource) {
      await closing.evaluate(({app},filename)=>{
        const fs=process.getBuiltinModule('node:fs'),inspector=process.getBuiltinModule('node:inspector');
        const record=event=>fs.appendFileSync(filename,JSON.stringify({event,at:Date.now(),inspector:inspector.url()})+'\n');
        for (const event of ['before-quit','will-quit','quit'])app.on(event,(_e,code)=>
          fs.appendFileSync(filename,JSON.stringify({event,code,at:Date.now()})+'\n'));
        setImmediate(()=>{
          record('inspector-close-start');
          inspector.close();
          if(inspector.url()!==undefined)throw Error('Owned Electron inspector server still open');
          record('inspector-close-confirmed');
          app.quit();
        });
      },file);
    } else {
    const impl = closing._connection?.toImpl?.(closing);
    const nodeSocket = impl?._nodeConnection?._transport?._ws, browserSocket = impl?._browserContext?._browser?._connection?._transport?._ws;
    assert.equal(require('playwright-core/package.json').version, '1.62.1');
    assert.equal(typeof nodeSocket?.terminate, 'function'); assert.equal(typeof browserSocket?.terminate, 'function');
    entry.sockets=[];
    for(const [name,socket] of [['node',nodeSocket],['browser',browserSocket]]) {
      entry.sockets.push({name,event:'attached',at:Date.now(),readyState:socket.readyState});
      for(const event of ['close','error'])socket.on(event,error=>entry.sockets.push({name,event,at:Date.now(),readyState:socket.readyState,error:event==='error'?String(error):undefined}));
    }
    // Match the reviewed Electron44/Playwright teardown in agent-workspace.e2e:
    // normal App quit runs while attached, then the test debuggers detach.
    await closing.evaluate(({ app,BrowserWindow }, filename) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      const record=(event,code)=>fs.appendFileSync(filename,JSON.stringify({event,code,at:Date.now(),resources:process.getActiveResourcesInfo(),handles:process._getActiveHandles().map(h=>({type:h.constructor?.name,hasRef:typeof h.hasRef==='function'?h.hasRef():null})),inspector:inspector.url(),windows:BrowserWindow.getAllWindows().map(w=>({id:w.id,webContents:w.webContents.id}))})+'\n');
      for (const event of ['before-quit','will-quit','quit'])app.on(event,(_event,code)=>record(event,code));
      for(const event of ['beforeExit','exit'])process.on(event,code=>record('process-'+event,code));
      setTimeout(()=>{record('inspector-close-start');inspector.close();if(inspector.url()!==undefined)throw Error('Inspector server still open');record('inspector-close-confirmed');app.quit();},500);
      return { scheduled: true };
    }, file);
    entry.sockets.push({name:'node',event:'terminate',at:Date.now(),readyState:nodeSocket.readyState});nodeSocket.terminate();
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row => row.event === 'quit'), 'normal App quit', 45000);
    entry.sockets.push({name:'browser',event:'terminate-after-quit',at:Date.now(),readyState:browserSocket.readyState});browserSocket.terminate();
    }
    let diagnostic;const diagnosticTimer=setTimeout(()=>{diagnostic=diagnoseOwnedPid({child,output,entry});},5000);
    let timer;
    const result = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve(null), 45000); })]).finally(() => {clearTimeout(timer);clearTimeout(diagnosticTimer);});
    if(diagnostic)await diagnostic;
    assert(result, 'Owned Electron must exit after normal quit'); assert.equal(result.code, 0); assert.equal(result.signal, null);
    entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const event of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === event));
    if(hiddenSource)assert(entry.lifecycle.some(row=>row.event==='inspector-close-confirmed'),'Owned Node inspector must close before the app exits');
    Object.assign(entry, { exitCode: result.code, signal: result.signal, graceful: true });
    entry.archive=await preserveProfileArchive({home:data,output,pid:child.pid});
    if(!hiddenSource)await closing.close();
  } catch (error) {
    entry.error = error.message;entry.exitCode=child.exitCode;entry.signal=child.signalCode;
    const pending=path.join(data+'.unified-recovery','shutdown-pending.json');
    entry.archiveFailureEvidence={home:data,recovery:data+'.unified-recovery',retained:true,pendingExists:fs.existsSync(pending)};
    if(fs.existsSync(pending)){entry.archiveFailureEvidence.pendingCopy=path.join(output,'shutdown-pending-'+child.pid+'.json');fs.copyFileSync(pending,entry.archiveFailureEvidence.pendingCopy);}
    fs.writeFileSync(path.join(output,'profile-archive-failure-'+child.pid+'.json'),JSON.stringify(entry.archiveFailureEvidence,null,2)+'\n');
    entry.lifecycle=fs.existsSync(file)?fs.readFileSync(file,'utf8').split('\n').filter(Boolean).map(JSON.parse):[];
    if (child.exitCode === null && child.signalCode === null) { entry.signalSent = true; entry.forcedFailureCleanup = true; child.kill('SIGKILL'); await exited; }
    throw error;
  }
}

// All approvals, queued workers, state changes and retained replies below use the
// real application. The only provider is this owned loopback text fixture.
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin='http://127.0.0.1:'+server.address().port;
  seed();await launch();
  // The built-in meeting presenter is seeded at boot. Check every fixture
  // identity, including uniqueness, without assuming the whole list is ours.
  await until(async()=>{
    const listed=await page.locator('#bot-list .bot-item').evaluateAll(items=>items.map(item=>item.dataset.id));
    return Object.values(ids).every(id=>listed.filter(value=>value===id).length===1) &&
      listed.every(id=>Object.values(ids).includes(id)||id===require('../src/seeduplex-voice').PRESENTER_BOT_ID);
  },'all five owned Bots and no unrecognized identities');
  await bindFixtureExecutors();
  check('No task means no fabricated chat handoff',await page.locator('[data-chat-handoff]').count()===0);
  const blocking=await page.evaluate(botId=>window.grokbot.dispatchTask({botId,title:'独立等待任务',instruction:'INTERACT_BLOCK_ALPHA 等待文字结果。'}),ids.alpha);
  assert(blocking.ok);await taskStatus(blocking.task.id,'running');await until(()=>gates.has('BLOCK_ALPHA'),'independent blocker');
  check('User dispatch does not fabricate Bot exchange',await page.locator('[data-chat-handoff]').count()===0);
  await page.locator('#chat-input').fill('INTERACT_DELEGATE 请给四位伙伴各派一项文字任务。');await page.locator('#btn-send').click();
  await until(()=>gates.has('PLAN'),'primary planning');
  assert.equal(await page.locator('[data-chat-handoff]').count(),0);
  release('PLAN',null,['alpha','beta','gamma','delta'].map(dispatch));
  for(const role of ['alpha','beta','gamma','delta'])await approve(role);
  const children={};for(const role of ['alpha','beta','gamma','delta'])children[role]=await child(role);
  await until(()=>gates.has('ACCEPTED'),'approved real dispatches');
  assert.equal(new Set(Object.values(children).map(task=>task.parentRunId)).size,1);
  const sent=()=>page.locator('[data-chat-handoff][data-direction="sent"]');
  await until(async()=>await sent().count()===1,'one real run cue');
  await sent().locator('[data-handoff-toggle]').click();
  await until(async()=>await sent().locator('[data-handoff-details]:visible').count()===1,'expand all actual tasks');
  assert.equal(await sent().locator('[data-handoff-task]').count(),4);
  for(const task of Object.values(children))assert.equal(await sent().locator('[data-handoff-task="'+task.id+'"]').count(),1);
  check('One handoff groups four approved task identities with real queued/running status',true);
  await capture('01-handoff-four-peers-zh');
  const draft='未发送的交流草稿';await page.locator('#chat-input').fill(draft);await page.locator('#chat-input').focus();
  const composer=await page.locator('#chat-input').elementHandle();
  release('BLOCK_ALPHA','独立任务已结束。');await taskStatus(blocking.task.id,'done');await taskStatus(children.alpha.id,'running');
  await until(()=>gates.has('CHILD_ALPHA'),'queued actual worker starts');
  check('Task updates preserve the exact composer, focus and unsent draft',await composer.evaluate((node,text)=>node.isConnected&&node.value===text&&document.activeElement===node,draft));
  assert.equal(await sent().locator('[data-handoff-details]:visible').count(),1);
  const alphaTask=sent().locator('[data-handoff-task="'+children.alpha.id+'"]');
  const more=alphaTask.locator('summary[data-handoff-menu-task]');
  await alphaTask.hover();
  await more.hover();
  check('Hover keeps More visible and interactive',await more.evaluate(node=>{
    const actions=node.closest('.chat-handoff-task-actions');
    const style=getComputedStyle(actions);
    return node.isConnected&&node.getClientRects().length>0&&style.opacity==='1'&&style.pointerEvents==='auto'&&getComputedStyle(node).pointerEvents==='auto';
  }));
  await more.click();
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"] [data-handoff-copy-id]').click();
  assert.deepEqual(await page.evaluate(()=>window.__handoffCopies),[children.alpha.id]);
  check('Copy action passes exact task ID to owned clipboard sink without touching OS clipboard',true);
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"]').hover();
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"] [data-handoff-open-task]').click();
  await page.locator('#delegation-task-detail').waitFor();
  await until(async()=>(await page.locator('#delegation-task-detail').innerText()).includes('协作 '+names.alpha),'exact real task detail');
  await page.locator('#org-close').click();
  check('Task action opens the selected real retained task',true);
  // Follow the actual persisted delegations into the task graph. The graph
  // must show the recorded Bot-to-Bot relations and let the user drill into
  // the exact retained task from a relationship edge.
  await page.locator('#btn-organize').click();
  await page.locator('[data-org-tab="tasks"]').click();
  await page.locator('[data-task-view="graph"]').click();
  await until(async()=>await page.locator('[data-graph-relation]').count()>=4,'four real delegation relationships in graph');
  const graphEdges=await page.locator('[data-graph-relation]').evaluateAll(nodes=>nodes.map(node=>({source:node.dataset.graphSource,target:node.dataset.graphTarget})));
  assert(Object.keys(children).every(role=>graphEdges.some(edge=>edge.target.endsWith(ids[role]))),
    'Graph includes each actual delegated peer '+JSON.stringify(graphEdges));
  const alphaRelation=page.locator('[data-graph-relation][data-graph-target$="'+ids.alpha+'"]').first();
  const arrowPoint=await alphaRelation.evaluate(node=>{
    const length=node.getTotalLength(),point=node.getPointAtLength(length/2),matrix=node.getScreenCTM();
    const x=matrix.a*point.x+matrix.c*point.y+matrix.e,y=matrix.b*point.x+matrix.d*point.y+matrix.f;
    const hit=document.elementFromPoint(x,y);
    return {x,y,hit:hit===node,role:node.getAttribute('role'),tabindex:node.getAttribute('tabindex')};
  });
  assert(arrowPoint.hit&&arrowPoint.role==='button'&&arrowPoint.tabindex==='0','The SVG arrow itself is the pointer and keyboard interaction target '+JSON.stringify(arrowPoint));
  await page.mouse.click(arrowPoint.x,arrowPoint.y);
  await page.locator('#delegation-task-detail [data-graph-task="'+children.alpha.id+'"]').waitFor();
  assert((await page.locator('#delegation-task-detail').innerText()).includes('协作 '+names.alpha));
  const graphShot='task-relationship-graph-four-peers-zh.png';
  await page.screenshot({path:path.join(output,graphShot),animations:'disabled'});screenshots.push(graphShot);
  check('Task graph shows the real delegated peers and opens the selected retained task',true);
  await page.locator('#org-close').click();
  assert.equal(await sent().count(),1,'Graph drill-down returns to the existing chat without losing its handoff');
  // User-visible pair drill-down: actual instruction, actual pair, no composer.
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"]').hover();
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"] [data-handoff-open-exchange]').click();
  await page.locator('[data-chat-handoff-exchange]').waitFor();
  await until(async()=>(await page.locator('[data-chat-handoff-exchange]').innerText()).includes('INTERACT_CHILD_ALPHA'),'retained instruction in pair view');
  assert(!(await page.locator('[data-chat-handoff-exchange]').innerText()).includes('INTERACT_CHILD_BETA'));
  assert.equal(await page.locator('[data-chat-handoff-exchange] textarea').count(),0);
  await capture('02-pair-exchange-running-zh');
  await page.keyboard.press('Escape');await page.locator('[data-chat-handoff-exchange]').waitFor({state:'detached'});
  assert(await page.evaluate(()=>document.activeElement.matches('[data-handoff-open-exchange]')));
  check('Pair view reads actual instruction for exact peers and closes by Escape',true);
  await page.locator('#bot-list .bot-item[data-id="'+ids.alpha+'"] .bot-select').focus();await page.keyboard.press('Enter');
  await until(async()=>await page.locator('[data-direction="received"]').count()===1,'reciprocal incoming cue');
  await capture('03-incoming-handoff-zh');
  await page.locator('[data-direction="received"] .chat-handoff-summary').hover();
  await page.locator('[data-direction="received"] [data-handoff-direct-exchange]').click();
  await until(async()=>(await page.locator('[data-chat-handoff-exchange]').innerText()).includes('INTERACT_CHILD_ALPHA'),'single-cue reverse pair exchange');
  await page.keyboard.press('Shift+Tab');assert(await page.evaluate(()=>document.querySelector('[data-chat-handoff-exchange]').contains(document.activeElement)));
  await page.keyboard.press('Tab');assert(await page.evaluate(()=>document.querySelector('[data-chat-handoff-exchange]').contains(document.activeElement)));
  await page.keyboard.press('Escape');
  check('Single-peer cue opens reciprocal exchange directly and keyboard focus stays inside the dialog',true);
  await page.locator('#bot-list .bot-item[data-id="'+ids.brain+'"] .bot-select').focus();await page.keyboard.press('Enter');
  if(!await sent().locator('[data-handoff-details]').isVisible())await sent().locator('[data-handoff-toggle]').click();
  const stopDelta=sent().locator('[data-handoff-details] [data-handoff-stop="'+children.delta.id+'"]');
  await stopDelta.waitFor();await stopDelta.focus();await page.keyboard.press('Enter');
  await taskStatus(children.delta.id,'canceled');
  check('One keyboard action stops only the selected delegated task using the public chat control',true);
  await more.focus();await page.keyboard.press('Enter');
  assert(await more.evaluate(node=>node.closest('details').open));
  release('ACCEPTED','四项任务已交给对应伙伴。');
  await until(async()=>(await state()).bots.find(bot=>bot.id===ids.brain).messages.some(message=>message.role==='bot'&&message.text.includes('四项任务已交给')),'actual parent response');
  assert.equal(await sent().locator('[data-handoff-details]:visible').count(),1,'same-ID expansion survives parent reply render');
  await page.locator('#messages').getByText('四项任务已交给对应伙伴。',{exact:false}).first().waitFor();
  check('Parent response preserves the selected task menu and focus across the full transcript update',
    await more.evaluate(node=>node.closest('details').open&&document.activeElement===node));
  await page.keyboard.press('Escape');
  // Switch to Jarvis so real delegated-worker task updates repaint the primary
  // Bot transcript through onTaskUpdate while its message menu is open.
  await page.locator('#btn-rail-jarvis').click();
  await page.waitForFunction(()=>document.querySelector('#btn-rail-jarvis')?.getAttribute('aria-pressed')==='true');
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"]').hover();
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"] [data-handoff-open-exchange]').click();
  await until(async()=>(await page.locator('[data-chat-handoff-exchange]').innerText()).includes('INTERACT_CHILD_ALPHA'),'pair open before real completion');
  const liveDialog=await page.locator('[data-chat-handoff-exchange]').elementHandle();
  release('CHILD_ALPHA','分析结果：已核对三项事实。\n<details>这是普通结果文本，不应当作 HTML 执行。</details>\n'+'分析记录。'.repeat(180));
  await taskStatus(children.alpha.id,'done');
  await until(async()=>(await page.locator('[data-chat-handoff-exchange]').innerText()).includes('分析结果'),'same pair receives actual result while open');
  assert(await liveDialog.evaluate(node=>node.isConnected));
  await page.keyboard.press('Escape');
  assert(await page.evaluate(()=>document.activeElement.matches('[data-handoff-open-exchange]')));
  check('Live result refresh preserves the pair dialog and restores its updated cue on close',true);
  const parentReply=page.locator('#messages .msg.bot[data-chat-bot-id="'+ids.brain+'"]').filter({hasText:'四项任务已交给对应伙伴。'}).last();
  const messageMore=parentReply.locator('.chat-message-more');
  await parentReply.scrollIntoViewIfNeeded();await parentReply.hover();await messageMore.focus();await page.keyboard.press('ArrowDown');
  const sameMessageBeforeRefresh=await page.evaluate(async ({botId,reply})=>{
    const current=await window.grokbot.loadState();
    const message=current.bots.find(item=>item.id===botId)?.messages?.filter(item=>item.role==='bot'&&String(item.text||'').includes(reply)).at(-1);
    return message?{id:message.id,text:message.text}:null;
  },{botId:ids.brain,reply:'四项任务已交给对应伙伴。'});
  assert(sameMessageBeforeRefresh?.id,'Parent reply has a stable identity before the unrelated worker refresh');
  await page.waitForFunction(()=>document.activeElement?.dataset?.chatAction==='copy');
  const menuBeforeRefreshShot='chat-message-menu-before-unrelated-task-refresh-zh.png';
  await page.screenshot({path:path.join(output,menuBeforeRefreshShot),animations:'disabled'});screenshots.push(menuBeforeRefreshShot);
  release('CHILD_BETA','校验结果：检查已完成。');await taskStatus(children.beta.id,'done');
  // Let IPC task events, renderer paint, and screenshot composition settle
  // before recording state. Require repeated identical observations rather
  // than a single transient true immediately after the task completion reply.
  await page.waitForTimeout(250);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  async function inspectTaskRefreshMenu(){return page.evaluate(async ({botId,reply,expectedId,expectedText})=>{
    const current=await window.grokbot.loadState(),bot=current.bots.find(item=>item.id===botId);
    const message=bot?.messages?.find(item=>item.id===expectedId);
    const row=Array.from(document.querySelectorAll('#messages .msg.bot[data-chat-bot-id]')).find(node=>
      node.isConnected&&node.dataset.chatBotId===botId&&node.textContent.includes(reply)&&
      bot?.messages?.[Number(node.dataset.chatIndex)]?.id===expectedId);
    const trigger=row?.querySelector('.chat-message-more'),menu=row?.querySelector('.chat-message-menu');
    const item=menu?.querySelector('[data-chat-action="copy"]'),rect=menu?.getBoundingClientRect();
    const hit=rect&&document.elementFromPoint(rect.x+Math.min(rect.width-2,20),rect.y+Math.min(rect.height-2,18));
    const actionStyle=trigger&&getComputedStyle(trigger.parentElement),menuStyle=menu&&getComputedStyle(menu);
    return {sameId:message?.id===expectedId,sameText:message?.text===expectedText,rowConnected:!!row&&row.isConnected,
      menuOpen:!!menu&&!menu.hidden&&trigger?.getAttribute('aria-expanded')==='true',
      focusPreserved:document.activeElement?.dataset?.chatAction==='copy'&&document.activeElement?.isConnected&&menu?.contains(document.activeElement),
      documentHasFocus:document.hasFocus(),activeElement:document.activeElement?.outerHTML?.slice(0,180)||'',
      menuDisplay:menuStyle?.display||'',menuVisibility:menuStyle?.visibility||'',menuOpacity:menuStyle?.opacity||'',
      actionOpacity:actionStyle?.opacity||'',rect:rect?{x:rect.x,y:rect.y,width:rect.width,height:rect.height}:null,
      firstItemConnected:!!item&&item.isConnected,hitCurrentMenu:!!menu&&menu.contains(hit),
      taskUpdateCount:window.__interactionTasks?.length||0};
  },{botId:ids.brain,reply:'四项任务已交给对应伙伴。',expectedId:sameMessageBeforeRefresh.id,expectedText:sameMessageBeforeRefresh.text});}
  async function waitForStableMenuPaint(){try{
    await page.waitForFunction(async ({botId,reply,expectedId})=>{
      const state=await window.grokbot.loadState();
      const row=Array.from(document.querySelectorAll('#messages .msg.bot[data-chat-bot-id]')).find(node=>
        node.isConnected&&node.dataset.chatBotId===botId&&node.textContent.includes(reply)&&
        state?.bots?.find(bot=>bot.id===botId)?.messages?.[Number(node.dataset.chatIndex)]?.id===expectedId);
      const more=row?.querySelector('.chat-message-more'),menu=row?.querySelector('.chat-message-menu');
      const action=more?.parentElement,style=menu&&getComputedStyle(menu),actionStyle=action&&getComputedStyle(action);
      const item=menu?.querySelector('[data-chat-action="copy"]');
      const ready=!!row&&!!menu&&!menu.hidden&&more?.getAttribute('aria-expanded')==='true'&&
        document.activeElement?.isConnected&&menu.contains(document.activeElement)&&document.activeElement.dataset?.chatAction==='copy'&&
        style?.display==='flex'&&style.visibility==='visible'&&style.opacity!=='0'&&actionStyle?.opacity==='1'&&
        item?.getClientRects().length>0&&item.contains(document.elementFromPoint(item.getBoundingClientRect().x+12,item.getBoundingClientRect().y+12));
      const r=menu?.getBoundingClientRect();
      const signature=[ready,window.__interactionTasks?.length||0,r?.x,r?.y,r?.width,r?.height,document.activeElement?.outerHTML].join('|');
      const frame=window.__handoffMenuPaint||(window.__handoffMenuPaint={signature:'',count:0});
      frame.count=frame.signature===signature&&ready?frame.count+1:0;frame.signature=signature;
      return frame.count>=3;
    },{botId:ids.brain,reply:'四项任务已交给对应伙伴。',expectedId:sameMessageBeforeRefresh.id},{timeout:3500,polling:'raf'});
    return true;
  }catch(_){return false;}}
  let stableMenuPaintBeforeShot=await waitForStableMenuPaint();
  // Keep the window offscreen during isolation, but allow the final CSS hover
  // transition and compositor commit to settle before taking the comparison
  // image. The subsequent check also detects any delayed repaint.
  await page.waitForTimeout(220);
  stableMenuPaintBeforeShot=await waitForStableMenuPaint()&&stableMenuPaintBeforeShot;
  const taskRefreshObservation=await inspectTaskRefreshMenu();
  const menuAfterRefreshShot='chat-message-menu-after-unrelated-task-refresh-zh.png';
  if(stableMenuPaintBeforeShot&&taskRefreshObservation.menuOpen){await page.screenshot({path:path.join(output,menuAfterRefreshShot)});screenshots.push(menuAfterRefreshShot);}
  await page.waitForTimeout(180);
  const stableMenuPaintAfterShot=await waitForStableMenuPaint();
  const menuAfterSettledPaintShot='chat-message-menu-after-settled-paint-zh.png';
  if(stableMenuPaintAfterShot){await page.screenshot({path:path.join(output,menuAfterSettledPaintShot)});screenshots.push(menuAfterSettledPaintShot);}
  const afterScreenshotObservation=await inspectTaskRefreshMenu();
  const taskRefreshPreserved=taskRefreshObservation.sameId&&taskRefreshObservation.sameText&&taskRefreshObservation.rowConnected&&
    taskRefreshObservation.menuOpen&&taskRefreshObservation.focusPreserved&&taskRefreshObservation.menuDisplay==='flex'&&
    taskRefreshObservation.menuVisibility==='visible'&&taskRefreshObservation.menuOpacity!=='0'&&taskRefreshObservation.actionOpacity!=='0'&&
    taskRefreshObservation.rect?.width>0&&taskRefreshObservation.rect?.height>0&&taskRefreshObservation.hitCurrentMenu&&
    afterScreenshotObservation.sameId&&afterScreenshotObservation.sameText&&afterScreenshotObservation.rowConnected&&
    afterScreenshotObservation.menuOpen&&afterScreenshotObservation.focusPreserved&&afterScreenshotObservation.menuDisplay==='flex'&&
    afterScreenshotObservation.menuVisibility==='visible'&&afterScreenshotObservation.menuOpacity!=='0'&&afterScreenshotObservation.actionOpacity!=='0'&&
    afterScreenshotObservation.rect?.width>0&&afterScreenshotObservation.rect?.height>0&&afterScreenshotObservation.hitCurrentMenu&&
    stableMenuPaintBeforeShot&&stableMenuPaintAfterShot;
  snapshots.push({label:'chat-message-menu-unrelated-task-refresh',after:taskRefreshObservation,afterScreenshot:afterScreenshotObservation,
    stableMenuPaintBeforeShot,stableMenuPaintAfterShot,electronWindowFocused:await (await app.browserWindow(page)).evaluate(win=>win.isFocused())});
  checks.push((taskRefreshPreserved?'PASS ':'FAIL ')+'Unrelated delegated-task refresh preserves the open message menu for the same message id and text');
  console.log((taskRefreshPreserved?'PASS ':'FAIL ')+'Unrelated delegated-task refresh preserves the open message menu for the same message id and text');
  if(!taskRefreshPreserved){await messageMore.focus();await page.keyboard.press('ArrowDown');await page.waitForFunction(()=>document.activeElement?.dataset?.chatAction==='copy');}
  await page.keyboard.press('Escape');
  await until(()=>gates.has('CHILD_GAMMA'),'third actual worker begins');
  release('CHILD_GAMMA','资料结果：已整理引用。');await taskStatus(children.gamma.id,'done');
  await until(async()=>await page.locator('[data-direction="returned"] [data-handoff-task]').count()===3&&await page.locator('[data-direction="feedback"]').count()===1,'saved returns and canceled feedback');
  assert.equal(await sent().count(),1);
  check('Completed handoff remains visible; three saved results and one cancellation are distinct',true);
  // Test standalone copy and Escape after all task updates have settled.
  await parentReply.scrollIntoViewIfNeeded();
  await parentReply.scrollIntoViewIfNeeded();await parentReply.hover();await messageMore.focus();await page.keyboard.press('ArrowDown');
  const messageMenu=parentReply.locator('.chat-message-menu');
  async function messageMenuGeometry(){return page.evaluate(({botId,reply})=>{
    const rows=Array.from(document.querySelectorAll('#messages .msg.bot[data-chat-bot-id]'));
    const message=rows.filter(node=>node.isConnected&&node.dataset.chatBotId===botId&&node.textContent.includes(reply)).at(-1);
    const more=message?.querySelector('.chat-message-more'),menu=message?.querySelector('.chat-message-menu');
    const item=menu?.querySelector('[data-chat-action="copy"]'),rect=menu?.getBoundingClientRect(),itemRect=item?.getBoundingClientRect();
    const hit=itemRect&&document.elementFromPoint(itemRect.x+itemRect.width/2,itemRect.y+itemRect.height/2);
    return {connected:!!message&&message.isConnected,expanded:more?.getAttribute('aria-expanded')==='true',
      activeAction:document.activeElement?.dataset?.chatAction||'',hidden:!!menu?.hidden,display:menu?getComputedStyle(menu).display:'',
      visibility:menu?getComputedStyle(menu).visibility:'',rect:rect?{x:rect.x,y:rect.y,width:rect.width,height:rect.height}:null,
      firstItemRect:itemRect?{x:itemRect.x,y:itemRect.y,width:itemRect.width,height:itemRect.height}:null,
      viewport:{width:innerWidth,height:innerHeight},items:menu?.querySelectorAll('[role="menuitem"]').length||0,
      firstItemHit:!!item&&item.contains(hit)};
  },{botId:ids.brain,reply:'四项任务已交给对应伙伴。'});}
  await page.waitForFunction(({botId,reply})=>{
    const message=Array.from(document.querySelectorAll('#messages .msg.bot[data-chat-bot-id]')).filter(node=>node.isConnected&&node.dataset.chatBotId===botId&&node.textContent.includes(reply)).at(-1);
    const more=message?.querySelector('.chat-message-more'),menu=message?.querySelector('.chat-message-menu');
    return !!message&&more?.getAttribute('aria-expanded')==='true'&&!!menu&&!menu.hidden&&document.activeElement?.dataset?.chatAction==='copy';
  },{botId:ids.brain,reply:'四项任务已交给对应伙伴。'},{timeout:5000,polling:'raf'});
  const preRefreshMenu=await messageMenuGeometry();
  assert(preRefreshMenu.connected&&preRefreshMenu.expanded&&!preRefreshMenu.hidden&&preRefreshMenu.activeAction==='copy',
    'Message menu opens with its first item focused '+JSON.stringify(preRefreshMenu));
  let menuGeometry=await messageMenuGeometry();
  assert(menuGeometry.connected&&menuGeometry.expanded&&menuGeometry.activeAction==='copy'&&!menuGeometry.hidden&&
    menuGeometry.display!=='none'&&menuGeometry.visibility!=='hidden'&&menuGeometry.rect?.width>0&&menuGeometry.rect?.height>0&&
    menuGeometry.items>0&&menuGeometry.firstItemHit,'Keyboard-open message menu is visible and its first action is hit-testable '+JSON.stringify(menuGeometry));
  snapshots.push({label:'chat-message-menu-keyboard-zh',geometry:menuGeometry});
  check('Chat message More menu opens from the live Bot reply with keyboard focus on its first action',true);
  const messageMenuShot='chat-message-menu-keyboard-zh.png';
  await page.screenshot({path:path.join(output,messageMenuShot),animations:'disabled'});screenshots.push(messageMenuShot);
  menuGeometry=await messageMenuGeometry();
  if(menuGeometry.hidden||!menuGeometry.firstItemHit){
    await messageMore.focus();await page.keyboard.press('ArrowDown');await messageMenu.waitFor({state:'visible'});
    menuGeometry=await messageMenuGeometry();
  }
  assert(menuGeometry.connected&&!menuGeometry.hidden&&menuGeometry.firstItemHit,'Current menu item remains visibly hit-testable after capture '+JSON.stringify(menuGeometry));
  // Click the actual viewport point verified by elementFromPoint. Locator.click
  // scrolls clipped descendants; that scroll changes this absolutely placed
  // menu and can detach the target before the trusted click occurs.
  await page.mouse.click(menuGeometry.firstItemRect.x+menuGeometry.firstItemRect.width/2,
    menuGeometry.firstItemRect.y+menuGeometry.firstItemRect.height/2);
  await until(async()=>await page.evaluate(()=>window.__messageClipboardWrites.length===2),'controlled chat clipboard write');
  assert.equal(await page.evaluate(()=>window.__messageClipboardWrites.at(-1)),'四项任务已交给对应伙伴。');
  assert(await messageMenu.evaluate(node=>node.hidden));
  assert(await page.evaluate(()=>document.activeElement.matches('.chat-message-more')));
  check('Pointer copy writes the exact live reply to the isolated clipboard spy and restores focus',true);
  await messageMore.focus();await page.keyboard.press('ArrowDown');
  await messageMenu.waitFor({state:'visible'});
  await page.keyboard.press('Escape');
  assert(await messageMenu.evaluate(node=>node.hidden));
  assert(await page.evaluate(()=>document.activeElement.matches('.chat-message-more')));
  check('Escape closes the live message menu and returns focus to its More control',true);
  await capture('04-saved-results-and-cancellation-zh');
  if(!await sent().locator('[data-handoff-details]').isVisible())await sent().locator('[data-handoff-toggle]').click();
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"]').hover();
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"] [data-handoff-open-exchange]').click();
  await until(async()=>(await page.locator('[data-chat-handoff-exchange]').innerText()).includes('分析结果'),'actual reply in pair history');
  const exchange=await page.evaluate(({botId,peerId})=>window.grokbot.botExchange({context:'personal',botId,peerId}),{botId:ids.brain,peerId:ids.alpha});
  assert(exchange.ok);assert.equal(exchange.items.length,2);assert(exchange.items[1].text.length>400);
  assert((await page.locator('[data-chat-handoff-exchange]').innerText()).includes('<details>'));
  assert.equal(await page.locator('[data-chat-handoff-exchange] details').count(),0);
  await capture('05-pair-exchange-real-result-zh');
  check('Read-only pair history includes retained dispatch and full bounded reply, rendered as text',true);
  await page.keyboard.press('Escape');
  const before=await state(),requestCount=requests.length;
  await page.reload();await page.locator('#chat-input').waitFor();
  await until(async()=>await page.locator('[data-direction="returned"]').count()===1,'retained handoffs on reload');
  assert.equal(requests.length,requestCount);
  assert.deepEqual((await state()).bots.map(bot=>({id:bot.id,messages:bot.messages})),before.bots.map(bot=>({id:bot.id,messages:bot.messages})));
  check('Reload reconstructs history without duplicating messages or starting model work',true);
  await appAction(page,'#btn-settings');await page.locator('#set-language').selectOption('en');
  await page.waitForFunction(()=>/restart|重启/i.test(document.querySelector('#set-language-status').textContent));
  await page.locator('#set-close').click();await close();await launch();
  await until(async()=>await page.locator('[data-direction="sent"]').count()===1,'English retained cue');
  await (await app.browserWindow(page)).evaluate(win=>win.setSize(980,720));
  await capture('06-handoffs-en-980');
  await sent().locator('[data-handoff-toggle]').click();
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"]').hover();
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"] [data-handoff-open-exchange]').click();
  await until(async()=>(await page.locator('[data-chat-handoff-exchange]').innerText()).includes('分析结果'),'English pair result');
  await capture('07-pair-exchange-en-980');await page.keyboard.press('Escape');
  await appAction(page,'#btn-settings');await page.locator('#set-theme').selectOption('dark');await page.locator('#set-close').click();
  const avatarStates = await page.locator('#bot-list .ob-avatar[data-presence]').evaluateAll(nodes=>nodes.map(node=>({
    presence:node.dataset.presence,outlineWidth:getComputedStyle(node).outlineWidth,outlineStyle:getComputedStyle(node).outlineStyle
  })));
  check('Sidebar task states do not add decorative avatar outlines',avatarStates.length>0&&avatarStates.every(node=>node.outlineWidth==='0px'||node.outlineStyle==='none'),avatarStates);
  await capture('08-handoffs-dark-980');
  if(!await sent().locator('[data-handoff-details]').isVisible())await sent().locator('[data-handoff-toggle]').click();
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"]').hover();
  await sent().locator('[data-handoff-task="'+children.alpha.id+'"] [data-handoff-open-exchange]').click();
  await until(async()=>(await page.locator('[data-chat-handoff-exchange]').innerText()).includes('分析结果'),'dark pair result');
  await capture('09-pair-exchange-dark-980');await page.keyboard.press('Escape');
  check('English and dark views remain usable at 980×720',true);
  assert.equal(errors.length,0);assert.equal(externalRequests.length,0);assert.equal(requests.filter(entry=>entry.fixtureError).length,0);
  assert(taskRefreshPreserved,'Unrelated delegated-task refresh unexpectedly closed the menu for an unchanged message '+JSON.stringify(taskRefreshObservation));
  assert.equal(fingerprint().sourceSha256,sourceBefore.sourceSha256);
})().catch(async error=>{failure=error;console.error(error.stack);
  const bootLog=path.join(owned,'boot.log');
  if(fs.existsSync(bootLog))fs.copyFileSync(bootLog,path.join(output,'boot.log'));
  if(page)try{await capture('failure');fs.writeFileSync(path.join(output,'failure-dom.txt'),await page.locator('body').innerText());}catch(_){}
}).finally(async()=>{
  try{await close();}catch(error){failure=failure||error;console.error(error.stack);}
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  if(!failure)try{fs.rmSync(owned,{recursive:true,force:true});}catch(error){failure=error;}
  fs.writeFileSync(path.join(output,'receipt.json'),JSON.stringify({ok:!failure,failure:failure&&failure.stack,checks,screenshots,snapshots,identities,teardown,appLogs,
    temporaryProfileRemoved:!fs.existsSync(owned),rendererErrors:errors,externalRequests,requests,ownedFixture:owned,sourceBefore,sourceAfter:fingerprint(),isolation:{ownedHome:true,ownedUserData:true,loopbackOnly:true,realAppUntouched:true,clipboardSink:true}},null,2)+'\n');
  process.exitCode=failure?1:0;
});
