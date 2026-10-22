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
if (selected) {
  const allowed=require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "20261021-unified-workspace/package/frozen11/output/OpenBot-darwin-arm64/OpenBot.app");
  assert.equal(selected,allowed,'Only the frozen isolated candidate is allowed');
  assert.equal(fs.realpathSync(selected),selected,'Candidate bundle must not be a symlink');
  assert.equal(fs.realpathSync(executable),executable,'Candidate executable must not redirect');
  const asar=path.join(selected,'Contents/Resources/app.asar');assert.equal(fs.realpathSync(asar),asar,'Candidate asar must not redirect');
}
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-interactions-evidence-')));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-interactions-owned-')), data = path.join(owned, 'userdata');
const ids = { brain: 'interact_brain', alpha: 'interact_alpha', beta: 'interact_beta' };
const names = { brain: '协作主脑', alpha: '分析伙伴', beta: '校验伙伴' };
const tokens = { brain: 'OWNED_INTERACTIONS_BRAIN', alpha: 'OWNED_INTERACTIONS_ALPHA', beta: 'OWNED_INTERACTIONS_BETA' };
const checks = [], requests = [], errors = [], externalRequests = [], screenshots = [], snapshots = [];
const gates = new Map();
const appLogs=[];
let app, page, origin, failure, identity;
const identities=[],teardown=[],motionSamples=[],sourceBefore=fingerprint();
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
  const role = req.url.match(/^\/(brain|alpha|beta)\/v1\/chat\/completions$/)?.[1];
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
      assert.equal(children.length, 2); assert(children.every(task => task.id && task.parentRunId && task.delegatorBotId === ids.brain));
      entry.label = 'ACCEPTED'; entry.children = children.map(task => ({ id: task.id, botId: task.botId, delegatorBotId: task.delegatorBotId, parentRunId: task.parentRunId }));
      return hold('ACCEPTED', res, body, entry);
    }
    const label = text.includes('INTERACT_BLOCK_ALPHA') ? 'BLOCK_ALPHA' : text.includes('INTERACT_CHILD_ALPHA') ? 'CHILD_ALPHA' : text.includes('INTERACT_CHILD_BETA') ? 'CHILD_BETA' : '';
    assert(label, 'owned worker instruction'); entry.label = label;
    assert(!body.tools || !body.tools.length, 'text-only worker has no tools'); hold(label, res, body, entry);
  } catch (error) {
    entry.fixtureError = error.message;
    if (!res.destroyed) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Owned interaction fixture: ' + error.message } })); }
  }
});
function seed() {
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
const sideStack = id => page.locator('#bot-list .bot-item[data-id="' + id + '"] .bot-avatar-stack[data-owner-bot="' + id + '"]');
const headerStack = id => page.locator('#header-bot-switcher .bot-avatar-stack[data-owner-bot="' + id + '"]');
const peer = (stack, direction = 'outgoing') => stack.locator('.bot-peer-overlay[data-peer-direction="' + direction + '"]');
async function directionalGeometry(stack, direction) {
  return stack.evaluate((node, expected) => {
    const main = node.querySelector(':scope > .ob-avatar').getBoundingClientRect();
    const overlay = node.querySelector('.bot-peer-overlay[data-peer-direction="' + expected + '"]');
    const mini = overlay.querySelector('.ob-avatar--peer').getBoundingClientRect();
    const opposite = node.querySelector('.bot-peer-overlay[data-peer-direction="' + (expected === 'outgoing' ? 'incoming' : 'outgoing') + '"]');
    const flow = node.querySelector(':scope > .bot-peer-flow[data-peer-direction="' + expected + '"]');
    const oppositeFlow = node.querySelector(':scope > .bot-peer-flow[data-peer-direction="' + (expected === 'outgoing' ? 'incoming' : 'outgoing') + '"]');
    return { direction: expected, peer: overlay.dataset.peerBot, right: mini.x + mini.width / 2 > main.x + main.width / 2,
      vertical: expected === 'outgoing' ? mini.y + mini.height / 2 > main.y + main.height / 2 : mini.y + mini.height / 2 < main.y + main.height / 2,
      flowVisible: Boolean(flow && !flow.hidden && flow.getBoundingClientRect().width > 0 && flow.getBoundingClientRect().height > 0),
      oneLineOneDot: flow?.querySelectorAll('.bot-peer-flow-line').length === 1 && flow?.querySelectorAll('.bot-peer-flow-dot').length === 1,
      oppositeHidden: opposite.hidden && !opposite.dataset.peerBot && !opposite.querySelector('.ob-avatar--peer') && Boolean(oppositeFlow?.hidden) };
  }, direction);
}
const route = () => page.locator('#task-strip .task-summary-item');
async function taskStatus(id, status) { return until(async () => (await tasks()).find(task => task.id === id && task.status === status), 'task ' + id + ' ' + status); }
async function child(role) { return until(async () => (await tasks()).find(task => task.botId === ids[role] && task.delegatorBotId === ids.brain), 'child ' + role); }
async function approve(role) {
  const event = await until(async () => (await page.evaluate(() => window.__interactionApprovals)).find(event => event.name === 'tasks_dispatch' && event.botId === ids.brain && event.args.botId === ids[role]), 'real dispatch approval ' + role);
  const button = page.locator('[data-approval-allow="' + event.id + '"]'); await button.waitFor();
  assert.equal(await button.getAttribute('data-approval-bot'), ids.brain); await button.click();
}
async function mode() { await page.locator('#btn-more').click(); await page.locator('#btn-jarvis-toggle').click(); }
async function progress(enabled) {
  await appAction(page, '#btn-settings'); await page.locator('#set-tab-general').click();
  await page.locator('#set-show-progress').setChecked(enabled); await page.locator('#set-close').click();
  await until(async () => (await state()).showProgress === enabled, 'progress preference');
}
async function interactions(enabled, screenshot) {
  await appAction(page, '#btn-settings'); await page.locator('#set-tab-general').click();
  await page.locator('#set-show-bot-interactions').setChecked(enabled);
  await until(async () => (await state()).showBotInteractions === enabled, 'interaction preference');
  if (screenshot) await capture(screenshot);
  await page.locator('#set-close').click();
}

async function motion(stack,direction,moving,label) {
  const lane=stack.locator('.bot-peer-flow[data-peer-direction="'+direction+'"]');
  assert(await lane.isVisible(),label+' visible');
  const samples=await lane.evaluate(async node=>{
    const values=[];
    for(let i=0;i<12;i++) { const dot=node.querySelector('.bot-peer-flow-dot'),rect=dot.getBoundingClientRect();
      values.push({at:performance.now(),x:rect.x,y:rect.y,transform:getComputedStyle(dot).transform,phase:node.dataset.interactionPhase,
        animations:dot.getAnimations().filter(a=>a.playState==='running').length});
      await new Promise(resolve=>setTimeout(resolve,83)); }
    return values;
  });
  motionSamples.push({label,direction,moving,samples});
  const spread=Math.max(...samples.map(p=>p.x))-Math.min(...samples.map(p=>p.x));
  check(label,moving?spread>1:spread<0.15,{spread,samples});
  if(moving) {
    assert(samples.every(p=>p.phase==='running'));
    const forward=samples.slice(1).filter((p,i)=>{const dx=p.x-samples[i].x,dy=p.y-samples[i].y;return dy>.03 && (direction==='outgoing'?dx>.03:dx<-.03);});
    assert(forward.length>=3,label+' follows its actual dispatch direction');
  }
}
async function motionCaptures(label) {
  // Native theme preferences must control media queries during these captures.
  await page.emulateMedia({colorScheme:null});
  for(const width of [1280,980])for(const theme of ['light','dark']) {
    await (await app.browserWindow(page)).evaluate((win,width)=>win.setSize(width,780),width);
    await appAction(page,'#btn-settings');await page.locator('#set-theme').selectOption(theme);
    await until(async()=>await page.evaluate(async expected=>{
      const appearance=await window.grokbot.getAppearance();
      return appearance.theme===expected && matchMedia('(prefers-color-scheme: dark)').matches===(expected==='dark') && !document.querySelector('#set-theme').disabled;
    },theme),'native '+theme+' preference and renderer media agree');
    await page.locator('#set-close').click();
    await capture(label+'-'+theme+'-'+width,theme);
  }
}

async function sidebarGeometry() {
  return page.locator('#bot-list .bot-item').evaluateAll(rows=>rows.map(row=>{
    const box=node=>{if(!node)return null;const r=node.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom};};
    const stack=row.querySelector('.bot-avatar-stack'),name=row.querySelector('.bot-name-text');
    return {id:row.dataset.id,row:box(row),stack:box(stack),main:box(stack?.querySelector(':scope > .ob-avatar')),
      text:{box:box(name),clientWidth:name?.clientWidth,scrollWidth:name?.scrollWidth,nameWidth:row.querySelector('.bot-name')?.getBoundingClientRect().width},
      peers:Array.from(stack?.querySelectorAll('.bot-peer-overlay')||[]).map(peer=>({direction:peer.dataset.peerDirection,hidden:peer.hidden,peer:box(peer.querySelector('.ob-avatar--peer')),count:box(peer.querySelector('.bot-peer-count')),countText:peer.querySelector('.bot-peer-count')?.textContent||''})),
      flows:Array.from(stack?.querySelectorAll('.bot-peer-flow')||[]).map(flow=>({direction:flow.dataset.peerDirection,hidden:flow.hidden,lane:box(flow),line:box(flow.querySelector('.bot-peer-flow-line')),dot:box(flow.querySelector('.bot-peer-flow-dot'))}))};
  }));
}
async function capture(label,expectedTheme) {
  const themeProof=await page.evaluate(async()=>({appearance:await window.grokbot.getAppearance(),prefersDark:matchMedia('(prefers-color-scheme: dark)').matches,
    bodyBackground:getComputedStyle(document.body).backgroundColor,sidebarBackground:getComputedStyle(document.querySelector('#sidebar')).backgroundColor}));
  if(expectedTheme){assert.equal(themeProof.appearance.theme,expectedTheme);assert.equal(themeProof.prefersDark,expectedTheme==='dark');}
  assert.equal(await page.locator('#header-bot-switcher .bot-peer-flow:visible, #header-bot-switcher .bot-peer-arrow:visible, #task-strip .bot-task-route-arrow, #task-strip .bot-task-route-line, [data-chat-handoff] .chat-handoff-arrow').count(),0,'Formal conversation has no decorative connection glyphs');
  const pseudo=await page.locator('#task-strip .bot-task-route').evaluateAll(nodes=>nodes.map(node=>({before:getComputedStyle(node,'::before').content,after:getComputedStyle(node,'::after').content})));
  assert(pseudo.every(item=>['none','normal'].includes(item.before)&&['none','normal'].includes(item.after)),'Task identity route has no pseudo decoration');
  const exchange=page.locator('[data-chat-handoff-exchange]');
  if(await exchange.count())assert.equal(await exchange.locator('span').filter({hasText:/^[↔→]$/}).count(),0,'Pair exchange omits decorative arrow');
  await page.waitForTimeout(120);
  snapshots.push({ label, geometry:await sidebarGeometry(), expectedTheme:expectedTheme||null, themeProof, stacks: await page.locator('.bot-avatar-stack[data-owner-bot]').evaluateAll(stacks => stacks.map(stack => ({
    owner: stack.dataset.ownerBot, phase: stack.dataset.interactionPhase || '',
    peers: Array.from(stack.querySelectorAll('.bot-peer-overlay')).map(overlay => ({ direction: overlay.dataset.peerDirection,
      peer: overlay.dataset.peerBot || '', hidden: overlay.hidden, count: overlay.querySelector('.bot-peer-count')?.textContent || '' })),
    flows: Array.from(stack.querySelectorAll(':scope > .bot-peer-flow')).map(flow => ({ direction: flow.dataset.peerDirection, phase: flow.dataset.interactionPhase, hidden: flow.hidden })) }))),
    routes: await page.locator('#task-strip .task-summary-item').evaluateAll(rows => rows.map(row => ({ id: row.dataset.interactionTask, phase: row.dataset.interactionPhase, text: row.querySelector('.ti-sub').textContent }))) });
  const file = label + '.png'; await page.screenshot({ path: path.join(output, file) }); screenshots.push(file);
}
async function launch() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE','CLAUDE_CONFIG_DIR','KIMI_HOME'].includes(key)) delete env[key];
  Object.assign(env,{OPENBOT_USERDATA:data,HOME:userHome,CODEX_HOME:path.join(userHome,'.codex'),CLAUDE_CONFIG_DIR:path.join(userHome,'.claude'),KIMI_HOME:path.join(userHome,'.kimi'),PATH:'/usr/bin:/bin'});
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 35000 });
  const launchedChild=app.process(),launchedPid=launchedChild.pid;
  for(const stream of ['stdout','stderr'])launchedChild[stream]?.on('data',bytes=>appLogs.push({at:new Date().toISOString(),pid:launchedPid,stream,text:bytes.toString()}));
  for(const event of ['exit','close','error'])launchedChild.on(event,(code,signal)=>appLogs.push({at:new Date().toISOString(),pid:launchedPid,event,code:String(code),signal}));
  page = await app.firstWindow(); page.setDefaultTimeout(7000); page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url()) && !request.url().startsWith(origin + '/')) externalRequests.push(request.url()); });
  await page.locator('#chat-input').waitFor(); await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light' });
  identity = await app.evaluate(({ app }) => ({ version: app.getVersion(), packaged: app.isPackaged, executable: process.execPath, appPath: app.getAppPath(), userData: app.getPath('userData') }));
  assert.equal(identity.userData, data); assert.equal(identity.version, pkg.version); assert.equal(identity.packaged, Boolean(executable));
  const info = await page.evaluate(() => window.grokbot.info()); identity.sourceSha256 = info.runtime.build.sourceSha256;
  assert.equal(identity.sourceSha256,sourceBefore.sourceSha256);
  assert.equal(identity.appPath,executable?path.join(fs.realpathSync(selected),'Contents/Resources/app.asar'):root);
  identity.home=await app.evaluate(({app})=>({electronReportedHome:app.getPath('home'),envHome:process.env.HOME,nodeHome:process.getBuiltinModule('node:os').homedir(),codexHome:process.env.CODEX_HOME}));assert.equal(identity.home.envHome,userHome);assert.equal(identity.home.nodeHome,userHome);
  if(executable){identity.asarSha256=require('node:crypto').createHash('sha256').update(fs.readFileSync(identity.appPath)).digest('hex');assert.equal(fs.realpathSync(identity.executable),fs.realpathSync(executable));}
  identities.push({...identity});
  await page.evaluate(() => { window.__interactionApprovals = []; window.__interactionTasks = [];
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
    let diagnostic;const diagnosticTimer=setTimeout(()=>{diagnostic=diagnoseOwnedPid({child,output,entry});},5000);
    let timer;
    const result = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve(null), 45000); })]).finally(() => {clearTimeout(timer);clearTimeout(diagnosticTimer);});
    if(diagnostic)await diagnostic;
    assert(result, 'Owned Electron must exit after normal quit'); assert.equal(result.code, 0); assert.equal(result.signal, null);
    entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const event of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === event));
    Object.assign(entry, { exitCode: result.code, signal: result.signal, graceful: true });
    entry.archive=await preserveProfileArchive({home:data,output,pid:child.pid});
    await closing.close();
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


(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  seed(); await launch();
  await until(async () => await sideStack(ids.beta).count() === 1, 'three ordinary Bot rows');
  check('Idle ordinary chat shows the existing Bot avatars without invented interaction peers',
    await page.locator('#header-bot-switcher').count() === 0 && await page.locator('#bot-list .bot-peer-overlay .ob-avatar--peer').count() === 0 && await page.locator('#bot-list .bot-peer-overlay[data-peer-bot]').count() === 0 && await page.locator('.bot-peer-flow:visible').count() === 0);
  const blocking = await page.evaluate(botId => window.grokbot.dispatchTask({ botId, title: '独立阻塞任务', instruction: 'INTERACT_BLOCK_ALPHA 等待文字结果。' }), ids.alpha);
  assert(blocking.ok); await taskStatus(blocking.task.id, 'running'); await until(() => gates.has('BLOCK_ALPHA'), 'owned independent blocker');
  check('An actual standalone task does not fabricate a Bot-to-Bot relationship', await page.locator('#bot-list .bot-peer-overlay .ob-avatar--peer').count() === 0 && await page.locator('#bot-list .bot-peer-overlay[data-peer-bot]').count() === 0);
  await page.locator('#chat-input').fill('INTERACT_DELEGATE 请给分析伙伴和校验伙伴各派一项文字任务。'); await page.locator('#btn-send').click();
  await until(() => gates.has('PLAN'), 'real primary request');
  check('Primary planning alone does not invent a peer before a child task exists', await page.locator('#bot-list .bot-peer-overlay .ob-avatar--peer').count() === 0 && await page.locator('#bot-list .bot-peer-overlay[data-peer-bot]').count() === 0);
  release('PLAN', null, [dispatch('alpha'), dispatch('beta')]);
  await approve('alpha'); await approve('beta');
  const alpha = await child('alpha'), beta = await child('beta');
  assert(alpha.parentRunId && alpha.parentRunId === beta.parentRunId && alpha.delegatorBotId === ids.brain);
  await taskStatus(alpha.id, 'queued'); await taskStatus(beta.id, 'running'); await until(() => gates.has('CHILD_BETA') && gates.has('ACCEPTED'), 'held actual child and parent');
  await until(async () => await peer(sideStack(ids.alpha), 'incoming').getAttribute('data-peer-bot') === ids.brain && await peer(sideStack(ids.beta), 'incoming').getAttribute('data-peer-bot') === ids.brain, 'reciprocal peers');
  check('Real accepted dispatches produce reciprocal counterpart avatars on source and both executors',
    [ids.alpha, ids.beta].includes(await peer(sideStack(ids.brain)).getAttribute('data-peer-bot')) &&
    await sideStack(ids.brain).locator('.ob-avatar--peer').count() === 1 && await sideStack(ids.alpha).locator('.ob-avatar--peer').count() === 1 && await sideStack(ids.beta).locator('.ob-avatar--peer').count() === 1);
  check('Two real collaborators share one mini avatar plus an explicit additional-peer count',
    (await peer(sideStack(ids.brain)).locator('.bot-peer-count').innerText()) === '+1' &&
    (await sideStack(ids.brain).getAttribute('title')).includes(names.alpha) && (await sideStack(ids.brain).getAttribute('title')).includes(names.beta));
  const directions = await Promise.all([
    directionalGeometry(sideStack(ids.brain), 'outgoing'),
    directionalGeometry(sideStack(ids.alpha), 'incoming'),
    directionalGeometry(sideStack(ids.beta), 'incoming')
  ]);
  check('Actual dispatch direction places targets at the lower right and delegators at the upper right with one line and one dot and no invented opposite relationship',
    directions.every(item => item.right && item.vertical && item.flowVisible && item.oneLineOneDot && item.oppositeHidden), { directions });
  check('Queued and running badges come from the actual queue rather than the busy presence of another task',
    await sideStack(ids.alpha).getAttribute('data-interaction-phase') === 'queued' && await sideStack(ids.beta).getAttribute('data-interaction-phase') === 'running');
  const actualTasks=await tasks();
  for (const [task,role,expected] of [[alpha,'alpha','queued'],[beta,'beta','running']]) {
    const actual=actualTasks.find(item=>item.id===task.id);
    assert.equal(actual.status,expected);assert.equal(actual.botId,ids[role]);assert.equal(actual.delegatorBotId,ids.brain);
  }
  await until(async()=>await route().count()===1,'one current-task summary');
  assert.equal(await route().locator('.bot-task-route > .ob-avatar').count(),1);
  assert.equal(await route().locator('.bot-task-route-line, .bot-task-route-arrow').count(),0);
  assert((await route().locator('.ti-sub').innerText()).trim());
  check('Task summary retains one identity avatar and readable real task metadata without decorative connections',true);
  await motion(sideStack(ids.alpha),'incoming',false,'Real queued incoming dot remains still');
  await motion(sideStack(ids.beta),'incoming',true,'Real running incoming dot moves through multiple positions');
  await capture('ordinary-light-queued-running');

  const draft = '未发送的协作草稿'; await page.locator('#chat-input').fill(draft); const draftNode = await page.locator('#chat-input').elementHandle();
  release('BLOCK_ALPHA', '独立阻塞任务已结束。'); await taskStatus(blocking.task.id, 'done'); await taskStatus(alpha.id, 'running'); await until(() => gates.has('CHILD_ALPHA'), 'alpha begins actual request');
  await until(async () => await sideStack(ids.alpha).getAttribute('data-interaction-phase') === 'running', 'queued badge changes to running');
  check('Live queue and peer updates preserve the exact composer node, focus and unsent draft',
    await draftNode.evaluate((node, text) => node.isConnected && document.activeElement === node && node.value === text, draft));
  await motion(sideStack(ids.brain),'outgoing',true,'Real running outgoing dot moves through multiple positions');
  for(let i=0;i<3;i++){const file='running-sidebar-sample-'+i+'.png';snapshots.push({label:file,geometry:await sidebarGeometry()});await page.locator('#bot-list').screenshot({path:path.join(output,file),animations:'allow'});screenshots.push(file);await page.waitForTimeout(250);}
  await motionCaptures('ordinary-running');
  await page.emulateMedia({reducedMotion:'reduce'});
  await motion(sideStack(ids.brain),'outgoing',false,'Reduced motion outgoing dot remains still');
  await motion(sideStack(ids.alpha),'incoming',false,'Reduced motion incoming dot remains still');
  await motionCaptures('ordinary-static-reduced');
  await page.emulateMedia({reducedMotion:'no-preference'});
  await appAction(page,'#btn-settings');await page.locator('#set-companion-mode').selectOption('quiet');await page.locator('#set-close').click();
  await until(async()=>(await state()).companionMode==='quiet','real quiet preference');
  await motion(sideStack(ids.brain),'outgoing',false,'Quiet outgoing dot remains still');
  await motion(sideStack(ids.alpha),'incoming',false,'Quiet incoming dot remains still');
  await appAction(page,'#btn-settings');await page.locator('#set-companion-mode').selectOption('natural');await page.locator('#set-close').click();
  await page.emulateMedia({ colorScheme: 'dark' }); await capture('ordinary-dark-both-running');

  await page.locator('#bot-list .bot-item[data-id="' + ids.beta + '"]').hover();
  await page.locator('#bot-list [data-bot-name="' + ids.beta + '"] .bot-rename').click();
  const rename = page.locator('#bot-list .bot-name-input'), renameNode = await rename.elementHandle();
  await rename.fill('未提交的伙伴名称');
  const canceled = await page.evaluate(id => window.grokbot.cancelTask(id), beta.id); assert(canceled.ok); await taskStatus(beta.id, 'canceled');
  await until(async () => await peer(sideStack(ids.beta), 'incoming').isHidden(), 'canceled executor peer clears');
  check('Cancellation refreshes peers in place without interrupting an unsubmitted sidebar name edit',
    await renameNode.evaluate(node => node.isConnected && document.activeElement === node && node.value === '未提交的伙伴名称'));
  await rename.press('Escape');
  check('Canceled work clears only its relationship and removes the extra-peer count',
    await peer(sideStack(ids.brain)).locator('.bot-peer-count').count() === 0 &&
    await peer(sideStack(ids.brain)).getAttribute('data-peer-bot') === ids.alpha && (await tasks()).find(task=>task.id===beta.id).status==='canceled' && await route().count() === 1);
  await until(() => gates.get('CHILD_BETA').entry.closed, 'actual canceled provider request closes'); release('CHILD_BETA', 'LATE_CANCELED_BETA_RESULT');

  await mode(); await until(async () => await page.locator('#sidebar').isHidden(), 'Jarvis sidebar hidden');
  await until(async () => await peer(headerStack(ids.brain)).getAttribute('data-peer-bot') === ids.alpha, 'header counterpart');
  const sizes = await page.locator('#header-bot-switcher .header-bot-option').evaluateAll(options => options.map(option => {
    const avatar = option.querySelector('.bot-avatar-stack > .ob-avatar'), stack = option.querySelector('.bot-avatar-stack');
    return { primary: option.dataset.primary === 'true', width: avatar.getBoundingClientRect().width,
      stackWidth: stack.getBoundingClientRect().width, optionWidth: option.getBoundingClientRect().width,
      computedAvatarWidth: getComputedStyle(avatar).width };
  }));
  check('Jarvis reuses the actual reciprocal relationship while keeping its existing larger primary avatar',
    await peer(headerStack(ids.alpha), 'incoming').getAttribute('data-peer-bot') === ids.brain &&
    sizes.find(item => item.primary).width === 44 && sizes.filter(item => !item.primary).every(item => item.width === 26) &&
    (await directionalGeometry(headerStack(ids.brain), 'outgoing')).vertical && (await directionalGeometry(headerStack(ids.alpha), 'incoming')).vertical, { sizes });
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1024, 780)); await capture('jarvis-dark-narrow-running');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check('Reduced motion keeps peer identity visible without running badge animation',
    await peer(headerStack(ids.brain)).isVisible() && await headerStack(ids.brain).evaluate(node => node.getAnimations({ subtree: true }).filter(animation => animation.playState === 'running' && animation.effect.getComputedTiming().duration > 1).length === 0));
  const preferenceRequestCount = requests.length;
  await interactions(false, 'interaction-preference-general-off');
  await page.reload(); await page.locator('#chat-input').waitFor();
  await until(async () => await route(alpha.id).isVisible(), 'task progress survives disabled interaction preference');
  check('Interaction display can be disabled and remains disabled after reload without canceling work or hiding task progress',
    (await state()).showBotInteractions === false && await page.locator('.bot-peer-overlay:visible').count() === 0 &&
    await page.locator('.bot-peer-flow:visible').count() === 0 && (await tasks()).find(task => task.id === alpha.id).status === 'running' &&
    requests.length === preferenceRequestCount);
  await capture('jarvis-dark-narrow-interactions-off');
  await interactions(true);
  await until(async () => await peer(headerStack(ids.brain)).getAttribute('data-peer-bot') === ids.alpha && await peer(headerStack(ids.brain)).isVisible(), 'interaction preference restores outgoing peer');
  check('Re-enabling interaction display restores both genuine peer identities with header decoration hidden without restarting the task',
    (await state()).showBotInteractions === true && await peer(headerStack(ids.alpha), 'incoming').getAttribute('data-peer-bot') === ids.brain &&
    await headerStack(ids.brain).locator('.bot-peer-flow:visible').count() === 0 && await headerStack(ids.alpha).locator('.bot-peer-flow:visible').count() === 0 &&
    (await tasks()).find(task => task.id === alpha.id).status === 'running' && requests.length === preferenceRequestCount);
  await progress(false);
  check('The existing progress preference hides task routes without canceling real work',
    await page.locator('#task-strip').isHidden() && (await tasks()).find(task => task.id === alpha.id).status === 'running');
  await progress(true); await until(async () => await route(alpha.id).isVisible(), 'progress restored');
  await capture('jarvis-dark-narrow-reduced-motion');
  await mode(); await until(async () => await page.locator('#sidebar').isVisible(), 'ordinary mode restored');
  release('ACCEPTED', 'INTERACT_PRIMARY_ACCEPTED：已交办，仍在执行的任务可以单独停止。');
  await until(async () => (await state()).bots.find(bot => bot.id === ids.brain).messages.some(message => message.role === 'bot' && message.text.includes('INTERACT_PRIMARY_ACCEPTED')), 'primary actual final reply');
  await until(async () => !await page.locator('#btn-send.stop').count(), 'primary request done');
  const requestCount = requests.length;
  await page.reload(); await page.locator('#chat-input').waitFor();
  await until(async () => await peer(sideStack(ids.brain)).getAttribute('data-peer-bot') === ids.alpha && await route(alpha.id).isVisible(), 'ordinary startup task snapshot restores peer');
  check('Ordinary renderer startup restores actual in-flight relationships from a display-only task snapshot',
    await sideStack(ids.alpha).getAttribute('data-interaction-phase') === 'running' && requests.length === requestCount && (await tasks()).find(task => task.id === alpha.id).status === 'running');
  release('CHILD_ALPHA', 'ALPHA_ACTUAL_RESULT：完成这项自有文字任务。'); await taskStatus(alpha.id, 'done');
  await until(async () => await peer(sideStack(ids.brain)).isHidden() && await peer(sideStack(ids.alpha), 'incoming').isHidden() && await page.locator('#task-strip').isHidden(), 'completed relationships clear');
  check('Actual completion removes reciprocal mini avatars and task routes without a lingering busy relationship',
    await page.locator('#bot-list .bot-peer-overlay .ob-avatar--peer').count() === 0 && await page.locator('#bot-list .bot-peer-overlay[data-peer-bot]').count() === 0 && await page.locator('.bot-peer-flow:visible').count() === 0 && await page.locator('#task-strip .task-summary-item').count() === 0);
  const final = await state();
  check('Late canceled output does not revive a relationship or rewrite the worker result',
    (await tasks()).find(task => task.id === beta.id).status === 'canceled' && !JSON.stringify(final.bots.find(bot => bot.id === ids.beta).messages).includes('LATE_CANCELED_BETA_RESULT'));
  check('Interaction UI leaves Bot identities and permissions unchanged and starts no duplicate model work',
    final.bots.length === 3 && final.bots.every(bot => bot.name === names[Object.keys(ids).find(role => ids[role] === bot.id)] && bot.toolsEnabled === (bot.id === ids.brain)) &&
    requests.length === 5 && requests.filter(request => request.role === 'brain').length === 2 && !requests.some(request => request.fixtureError));
  check('The isolated real lifecycle uses only its owned loopback provider and has no renderer errors', errors.length === 0 && externalRequests.length === 0);
  await capture('ordinary-terminal-clear');
  assert.equal(fingerprint().sourceSha256,sourceBefore.sourceSha256);
})().catch(error => { failure = { message: error.message, stack: error.stack }; console.error(error.stack); }).finally(async () => {
  if (page && failure) {
    await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    failure.ui = await page.evaluate(() => ({
      stacks: Array.from(document.querySelectorAll('.bot-avatar-stack')).map(stack => ({ owner: stack.dataset.ownerBot,
        phase: stack.dataset.interactionPhase || '',
        peers: Array.from(stack.querySelectorAll('.bot-peer-overlay')).map(overlay => ({ direction: overlay.dataset.peerDirection,
          peer: overlay.dataset.peerBot || '', hidden: overlay.hidden, count: overlay.querySelector('.bot-peer-count')?.textContent || '' })),
        avatarSizes: Array.from(stack.querySelectorAll('.ob-avatar')).map(avatar => ({ class: avatar.className, width: avatar.getBoundingClientRect().width, height: avatar.getBoundingClientRect().height })), avatarClasses: Array.from(stack.querySelectorAll('.ob-avatar')).map(avatar => avatar.className) })),
      arrows: Array.from(document.querySelectorAll('svg.bot-peer-arrow')).map(arrow => ({ direction: arrow.dataset.peerDirection, hidden: arrow.hasAttribute('hidden'), parentOwner: arrow.parentElement?.dataset.ownerBot })),
      routes: Array.from(document.querySelectorAll('#task-strip .task-summary-item')).map(row => ({ id: row.dataset.interactionTask,
        phase: row.dataset.interactionPhase, text: row.querySelector('.ti-sub')?.textContent || '' })),
      focus: document.activeElement && { tag: document.activeElement.tagName, id: document.activeElement.id, class: document.activeElement.className }
    })).catch(() => null);
  }
  try { await close(); } catch(error) { failure=failure||{message:error.message,stack:error.stack}; }
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  try{if(!failure)fs.rmSync(owned,{recursive:true,force:true});}catch(error){failure=failure||{message:error.message,stack:error.stack};}
  fs.writeFileSync(path.join(output, 'bot-interactions-verification.json'), JSON.stringify({ ok: !failure, version: pkg.version, identity,
    appLogs,sourceBefore,sourceAfter:fingerprint(),identities,teardown,motionSamples,unverifiedRuntimePhases:['approval','paused'],isolation:{ownedHome:true,ownedUserData:true,loopbackOnly:true},passed: checks.length, checks, requests, errors, externalRequests, screenshots, snapshots, temporaryProfileRemoved: !fs.existsSync(owned), failure,
    fixture: 'Actual isolated Electron/IPC/API task queue against owned held loopback providers. Dispatch and cancellation are real; no synthetic task/tool events, external service, user data or screen action.' }, null, 2) + '\n');
  console.log(checks.length + ' checks; evidence ' + output); process.exitCode = failure ? 1 : 0;
});
