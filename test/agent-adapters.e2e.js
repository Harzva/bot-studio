#!/usr/bin/env node
'use strict';

// The production renderer, preload, IPC, adapter store, workspace and ACP runtime
// run unchanged. Only native dialog answers and owned provider executables are
// fixtures. This script never uses an installed App or the user's login HOME.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { appAction } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { SCHEMA, VERSION } = require('../src/agent-adapter-manifest');

assert(!process.env.OPENBOT_E2E_APP, 'This acceptance runs the current source only, never an installed App');
const root = path.resolve(__dirname, '..');
const output = path.resolve(process.env.OPENBOT_E2E_OUT || path.join(root, '../native-mainline-evidence/20261021-heterogeneous-harness/ui'));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-adapter-ui-owned-'));
const userData = path.join(owned, 'data'), userHome = path.join(owned, 'home'), binDir = path.join(owned, 'bin');
const marker = path.join(owned, 'protocol.jsonl'), auth = path.join(owned, 'auth.json'), manifestFile = path.join(owned, 'custom.json');
const customId = 'owned-custom-acp', primaryId = 'adapter_preserved_primary';
const checks = [], screenshots = [], identities = [], errors = [], network = [], teardown = [], logs = [];
const sourceBefore = fingerprint();
let app, page, failure, codebuddyId, customBotId, originalBot;
fs.mkdirSync(output, { recursive: true });
function write(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 }); }
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const events = () => fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
const prompts = () => events().filter(row => row.event === 'prompt');
const current = () => page.evaluate(() => window.grokbot.loadState());
const snapshot = () => page.evaluate(() => window.grokbot.agentWorkspaceSnapshot());
const card = id => page.locator('[data-aw-bot="' + id + '"]');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, maximum = 18000) {
  const deadline = Date.now() + maximum;
  while (Date.now() < deadline) { const result = await fn(); if (result) return result; await sleep(60); }
  throw new Error('Timeout: ' + label);
}
function pass(name, detail) { checks.push({ name, ok: true, ...(detail ? { detail } : {}) }); console.log('PASS ' + name); }
async function capture(name) {
  await page.waitForTimeout(150);
  const filename = name + '.png'; await page.screenshot({ path: path.join(output, filename) }); screenshots.push(filename);
}
async function workspace() {
  if (!await page.locator('#agent-mask').isVisible()) await appAction(page, '#btn-agents');
  await page.locator('#aw-onboard').waitFor({ state: 'visible' });
  await until(async () => !await page.locator('#aw-onboard').isDisabled(), 'workspace is ready');
}
async function adapters() {
  await workspace();
  const details = page.locator('[data-aw-details="adapter-market"]');
  if (!await details.evaluate(node => node.open)) await details.locator('summary').click();
  await page.locator('[data-aw-adapter-import]').scrollIntoViewIfNeeded();
}
async function openChat(id) {
  await workspace(); await card(id).locator('[data-aw-chat]').click();
  await until(async () => !await page.locator('#agent-mask').isVisible(), 'workspace opens the bound Bot');
}
async function send(text) { await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click(); }
async function reply(id, text) {
  return until(async () => (await current()).bots.find(bot => bot.id === id)?.messages.some(message => message.role === 'bot' && message.text.includes(text)), text + ' is durably saved');
}
async function idle() { await until(async () => !await page.locator('#btn-send.stop').count(), 'composer leaves running state'); }

function seed() {
  for (const dir of [binDir, userHome, userData]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  write(auth, { authenticated: false });
  write(manifestFile, { schema: SCHEMA, version: VERSION, id: customId, name: 'Owned custom ACP', vendor: 'Local acceptance',
    description: 'Owned local protocol fixture, not a real provider.', command: 'owned-custom-acp',
    transports: { acp: { args: ['acp'], protocolVersion: 1 } }, capabilities: { models: 'native-default', sessions: 'acp-load', mcp: 'none' } });
  const provider = `#!${process.execPath}
'use strict';
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const kind=path.basename(process.argv[1]),args=process.argv.slice(2);
const record=value=>fs.appendFileSync(process.env.OWNED_ADAPTER_MARKER,JSON.stringify({...value,agent:kind,pid:process.pid})+'\\n');
if(args.length===1&&args[0]==='--version'){record({event:'version'});console.log(kind+' owned-fixture 1.2.3');process.exit(0);}
if(!((args.length===1&&['--acp','acp'].includes(args[0])))){record({event:'wrong-transport',args});process.stderr.write('Only ACP is supported');process.exit(91);}
record({event:'start',args,cwd:process.cwd(),home:process.env.HOME});
const session='owned-'+kind+'-'+process.pid;
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
let pending;
process.on('SIGTERM',()=>{record({event:'terminated'});process.exit(0);});
readline.createInterface({input:process.stdin}).on('line',line=>{
 let request;try{request=JSON.parse(line);}catch{return;}
 record({event:'method',method:request.method,sessionId:request.params?.sessionId});
 if(request.method==='initialize')return send({id:request.id,result:{protocolVersion:1,agentInfo:{name:'Owned '+kind,version:'1.2.3'},authMethods:[{id:'native-login',name:'Native login'}],agentCapabilities:{loadSession:true}}});
 if(request.method==='session/new'){
  if(kind==='codebuddy'&&!JSON.parse(fs.readFileSync(process.env.OWNED_ADAPTER_AUTH,'utf8')).authenticated){record({event:'auth-required'});return send({id:request.id,error:{code:-32000,message:'OWNED_NATIVE_LOGIN_REQUIRED'}});}
  record({event:'session-new',sessionId:session,cwd:request.params.cwd,mcpServers:request.params.mcpServers});
  return send({id:request.id,result:{sessionId:session,modes:{currentModeId:'owned',availableModes:[{id:'owned',name:'Owned mode'}]}}});
 }
 if(request.method==='session/load'){record({event:'session-load',sessionId:request.params.sessionId});return send({id:request.id,result:{}});}
 if(request.method==='session/prompt'){
  const text=(request.params.prompt||[]).map(item=>item.text||'').join('');
  const label=text.includes('[WAIT]')?'WAIT':text.includes('[SECOND]')?'SECOND':text.includes('[CUSTOM_RESTART]')?'CUSTOM_RESTART':text.includes('[CUSTOM]')?'CUSTOM':'FIRST';
  record({event:'prompt',label,sessionId:request.params.sessionId});
  send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'OWNED_ACP_'+label}}}});
  if(label==='WAIT'){pending=request.id;return;}
  return send({id:request.id,result:{stopReason:'end_turn'}});
 }
 if(request.method==='session/cancel'){record({event:'canceled'});if(pending)send({id:pending,result:{stopReason:'cancelled'}});return;}
 if(request.id!=null)send({id:request.id,error:{code:-32601,message:'Unsupported owned fixture method'}});
});
`;
  for (const binary of ['codebuddy', 'qwen', 'owned-custom-acp']) fs.writeFileSync(path.join(binDir, binary), provider, { mode: 0o700 });
  write(path.join(userData, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
  write(path.join(userData, 'bots.json'), { version: 3, primaryBotId: primaryId, activeId: primaryId,
    showProgress: true, showToolDetails: false, showBotInteractions: false, chatHistorySide: 'right', companionMode: 'quiet',
    configOpen: false, view: 'chat', boardLayout: 'grid', boardDrafts: {}, shared: { skills: [], files: [] },
    bots: [{ id: primaryId, name: '原有主 Bot', color: '#5b8cff', avatar: 'orbit', persona: 'Preserve owned identity',
      model: 'unused-owned-model', providerId: '', harness: 'legacy', toolsEnabled: false, executionLocation: 'local',
      agent: null, createdAt: 100, messages: [{ role: 'bot', text: '原有记录保留', ts: 101 }], files: [], skills: [],
      channels: { telegram: { connected: false } }, memory: { profile: 'OWNED_MEMORY', journal: [] }, summary: null }] });
  write(path.join(userData, 'config.json'), { apiKey: 'OWNED_UNUSED_KEY', baseUrl: 'http://127.0.0.1:9/v1', model: 'unused-owned-model', profiles: [] });
}

async function launch(label) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) ||
    ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
  Object.assign(env, { OPENBOT_USERDATA: userData, HOME: userHome, CODEX_HOME: path.join(userHome, '.codex'),
    PATH: binDir + path.delimiter + '/usr/bin:/bin', OWNED_ADAPTER_MARKER: marker, OWNED_ADAPTER_AUTH: auth });
  app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 35000 });
  app.process().stdout?.on('data', bytes => logs.push({ label, stream: 'stdout', text: bytes.toString() }));
  app.process().stderr?.on('data', bytes => logs.push({ label, stream: 'stderr', text: bytes.toString() }));
  page = await app.firstWindow(); page.setDefaultTimeout(9000);
  page.on('pageerror', error => errors.push({ label, message: error.message }));
  page.on('request', request => { if (/^https?:/.test(request.url())) network.push({ label, url: request.url() }); });
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  const identity = await app.evaluate(({ app, session }) => {
    global.__adapterNetwork = [];
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
      global.__adapterNetwork.push(details.url); done({ cancel: true });
    });
    return { userData: app.getPath('userData'), appPath: app.getAppPath(), packaged: app.isPackaged, executable: process.execPath, version: app.getVersion() };
  });
  assert.equal(identity.userData, userData); assert.equal(identity.appPath, root); assert.equal(identity.packaged, false);
  const info = await page.evaluate(() => window.grokbot.info());
  identity.sourceSha256 = info.runtime.build.sourceSha256; identity.label = label;
  assert.equal(identity.sourceSha256, sourceBefore.sourceSha256, 'runtime must match this frozen source');
  identities.push(identity);
  await page.evaluate(() => {
    window.__adapterEvents = { done: [], errors: [] };
    window.grokbot.onDone(value => window.__adapterEvents.done.push(value));
    window.grokbot.onError(value => window.__adapterEvents.errors.push(value));
  });
  await sleep(600);
}

async function dialogs(response) {
  await app.evaluate(({ dialog }, data) => {
    global.__adapterDialogs = [];
    dialog.showOpenDialog = async (...args) => {
      global.__adapterDialogs.push({ kind: 'file', options: args.at(-1) });
      return { canceled: false, filePaths: [data.file] };
    };
    dialog.showMessageBox = async (...args) => {
      global.__adapterDialogs.push({ kind: 'review', options: args.at(-1) });
      return { response: data.response, checkboxChecked: false };
    };
  }, { file: manifestFile, response });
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
    // Match the reviewed Electron44/Playwright teardown in agent-workspace.e2e:
    // normal App quit runs while attached, then the test debuggers detach.
    await closing.evaluate(({ app }, filename) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) => fs.appendFileSync(filename, JSON.stringify({ event, code }) + '\n'));
      setTimeout(() => { inspector.close(); app.quit(); }, 500);
      return { scheduled: true };
    }, file);
    nodeSocket.terminate();
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row => row.event === 'quit'), 'normal App quit', 45000);
    browserSocket.terminate();
    let timer;
    const result = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve(null), 45000); })]).finally(() => clearTimeout(timer));
    assert(result, 'Owned Electron must exit after normal quit'); assert.equal(result.code, 0); assert.equal(result.signal, null);
    entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const event of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === event));
    Object.assign(entry, { exitCode: result.code, signal: result.signal, graceful: true });
    await closing.close();
  } catch (error) {
    entry.error = error.message;
    if (child.exitCode === null && child.signalCode === null) { entry.signalSent = true; entry.forcedFailureCleanup = true; child.kill('SIGKILL'); await exited; }
    throw error;
  }
}

(async () => {
  seed(); await launch('zh-initial'); originalBot = (await current()).bots.find(bot => bot.id === primaryId);
  await adapters();
  const initial = await snapshot(), detected = initial.agents.find(agent => agent.id === 'codebuddy');
  assert(detected?.installed); assert.deepEqual(detected.transports, { cli: false, acp: true });
  assert.equal(events().filter(row => row.event === 'start').length, 0, 'detection cannot launch a protocol or authenticate');
  assert.match(await page.locator('[data-aw-details="adapter-market"]').innerText(), /登录与协议能力尚未核实/);
  await capture('01-adapter-declarations-zh');
  pass('Visible adapter inventory distinguishes installation detection from authentication and protocol negotiation');

  await dialogs(0); await page.locator('[data-aw-adapter-import]').click();
  await until(async () => (await app.evaluate(() => global.__adapterDialogs)).some(row => row.kind === 'review'), 'native manifest review is invoked');
  await until(async () => !await page.locator('[data-aw-adapter-import]').isDisabled(), 'canceled import settles');
  assert(!(await snapshot()).agents.some(agent => agent.id === customId));
  assert(!fs.existsSync(path.join(userData, 'agent-adapters', 'approved.json')));
  pass('Declining the actual host review does not register, persist or run the custom adapter');

  await dialogs(1); await page.locator('[data-aw-adapter-import]').click();
  await until(async () => (await snapshot()).agents.some(agent => agent.id === customId && agent.installed), 'approved custom manifest is detected');
  const review = (await app.evaluate(() => global.__adapterDialogs)).find(row => row.kind === 'review');
  assert.match(review.options.detail, /owned-custom-acp/); assert.match(review.options.detail, /SHA-256: [a-f0-9]{64}/);
  const saved = read(path.join(userData, 'agent-adapters', 'approved.json'));
  assert.equal(saved.records.length, 1); assert.equal(saved.records[0].manifest.id, customId);
  assert.equal(events().filter(row => row.event === 'start').length, 0);
  await capture('02-custom-adapter-approved-zh');
  pass('Visible import registers a reviewed JSON manifest through the actual IPC/store and launches no task');

  await page.locator('#aw-onboard').click();
  await until(async () => (await snapshot()).bots.some(bot => bot.agentId === customId), 'visible onboarding creates custom and built-in ACP Bots');
  await until(async () => !await page.locator('#aw-onboard').isDisabled(), 'onboarding settles');
  const bound = await snapshot(); codebuddyId = bound.bots.find(bot => bot.agentId === 'codebuddy').id; customBotId = bound.bots.find(bot => bot.agentId === customId).id;
  const state = await current(), boundBot = state.bots.find(bot => bot.id === codebuddyId);
  assert.equal(boundBot.agent.transport, 'acp'); assert.equal(boundBot.toolsEnabled, false); assert.equal(boundBot.executionLocation, 'local');
  assert.deepEqual(state.bots.find(bot => bot.id === primaryId), originalBot); assert.equal(state.primaryBotId, primaryId);
  const details = card(codebuddyId).locator('[data-aw-details]'); if (!await details.evaluate(node => node.open)) await details.locator('summary').click();
  assert.equal(await card(codebuddyId).locator('[data-aw-model]').isDisabled(), true);
  assert.equal(await card(codebuddyId).locator('[data-aw-effort]').isDisabled(), true);
  await capture('03-codebuddy-bound-native-default');
  pass('ACP-only CodeBuddy binds ACP with original host identity and tools-off policy; unimplemented model/effort controls stay disabled');

  await openChat(codebuddyId); await send('[AUTH] Check the existing native login without authenticating for me.');
  await until(async () => (await page.evaluate(() => window.__adapterEvents.errors)).some(error => error.message.includes('OWNED_NATIVE_LOGIN_REQUIRED')), 'native authentication failure returns visibly');
  await idle(); assert.equal(prompts().length, 0); assert(events().some(row => row.event === 'auth-required'));
  assert(!events().some(row => row.method === 'authenticate'));
  await capture('04-native-login-required');
  pass('A missing native login is reported without auto-login, provider fallback or prompt replay');

  write(auth, { authenticated: true });
  await send('[FIRST] First owned ACP turn.'); await reply(codebuddyId, 'OWNED_ACP_FIRST'); await idle();
  await send('[SECOND] Second owned ACP turn.'); await reply(codebuddyId, 'OWNED_ACP_SECOND'); await idle();
  const two = prompts().filter(row => row.agent === 'codebuddy');
  assert.deepEqual(two.map(row => row.label), ['FIRST', 'SECOND']); assert.equal(two[0].pid, two[1].pid); assert.equal(two[0].sessionId, two[1].sessionId);
  const processEvents = events().filter(row => row.pid === two[0].pid);
  assert.equal(processEvents.filter(row => row.method === 'initialize').length, 1); assert.equal(processEvents.filter(row => row.event === 'session-new').length, 1);
  assert.equal(processEvents.find(row => row.event === 'start').home, userHome);
  assert.equal(processEvents.find(row => row.event === 'session-new').cwd, fs.realpathSync(path.join(userData, 'spaces', codebuddyId, 'files')));
  await capture('05-two-acp-turns-same-session');
  pass('Two real composer turns traverse the bound host runner and reuse one owned ACP process/session with the fixed Bot cwd');

  const count = prompts().length;
  const wrong = await page.evaluate(id => window.grokbot.dispatchTask({ botId: id, title: 'Reject wrong transport', instruction: 'MUST_NOT_EXECUTE', agentId: 'codebuddy', transport: 'cli' }), codebuddyId);
  assert.equal(wrong.ok, false); assert.match([wrong.code, wrong.message].filter(Boolean).join(' '), /绑定|执行器|固定|MISMATCH|transport/i);
  assert.equal(prompts().length, count); assert(!events().some(row => row.event === 'wrong-transport'));
  pass('A public task request cannot switch an ACP binding to CLI or start the wrong executable');

  await send('[WAIT] Keep the owned ACP operation running until stopped.');
  await until(() => prompts().some(row => row.agent === 'codebuddy' && row.label === 'WAIT'), 'owned held ACP prompt starts');
  await capture('06-acp-running-stop-visible'); await page.locator('#btn-send').click();
  await until(() => events().some(row => row.pid === two[0].pid && (row.event === 'canceled' || row.event === 'terminated')), 'actual ACP process is canceled'); await idle();
  assert.equal(prompts().filter(row => row.label === 'WAIT').length, 1);
  await capture('07-acp-stopped');
  pass('The visible Stop action cancels the actual bound ACP process without replaying the prompt');

  await openChat(customBotId); await send('[CUSTOM] Exercise the imported manifest through the real runtime.'); await reply(customBotId, 'OWNED_ACP_CUSTOM'); await idle();
  assert(prompts().some(row => row.agent === 'owned-custom-acp' && row.label === 'CUSTOM'));
  await adapters(); await capture('08-custom-and-codebuddy-registered-zh');
  assert.deepEqual(await app.evaluate(() => global.__adapterNetwork), []);
  await page.keyboard.press('Escape'); await appAction(page, '#btn-settings');
  await page.locator('#set-language').selectOption('en');
  await page.waitForFunction(() => /restart|重启/i.test(document.querySelector('#set-language-status').textContent));
  await close();
  pass('An imported ACP manifest executes through the same real host boundary and the first source App exits normally');

  const beforeRestart = prompts().length;
  await launch('en-restart'); await adapters();
  assert.match(await page.locator('[data-aw-details="adapter-market"]').innerText(), /authentication and protocol capabilities unverified/);
  const restored = await snapshot(); assert(restored.agents.some(agent => agent.id === customId && agent.installed));
  assert.equal(restored.bots.find(bot => bot.agentId === customId).id, customBotId);
  assert.equal((await current()).bots.find(bot => bot.id === codebuddyId).agent.transport, 'acp');
  assert.equal(prompts().length, beforeRestart, 'restart and inventory must not replay any task');
  await capture('09-adapters-restored-en');
  await openChat(customBotId); await send('[CUSTOM_RESTART] The reviewed adapter survives a real App restart.'); await reply(customBotId, 'OWNED_ACP_CUSTOM_RESTART'); await idle();
  await capture('10-restored-custom-acp-reply-en');
  assert.equal(prompts().filter(row => row.label === 'CUSTOM_RESTART').length, 1);
  assert.deepEqual((await current()).bots.find(bot => bot.id === primaryId), originalBot);
  pass('A real App restart restores the approved manifest and ACP binding without replay; the same Bot executes again in English UI');

  await workspace(); await adapters();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 940));
  await capture('11-adapters-en-980');
  assert.deepEqual(await app.evaluate(() => global.__adapterNetwork), []); assert.deepEqual(network, []); assert.deepEqual(errors, []);
  assert(!events().some(row => row.event === 'wrong-transport'));
  assert.equal(fingerprint().sourceSha256, sourceBefore.sourceSha256, 'source must remain frozen for the complete run');
  pass('Bilingual and 980px UI run without renderer exceptions, external HTTP(S), real providers, or source changes');
})().catch(error => { failure = { message: error.message, stack: error.stack }; console.error(error.stack); }).finally(async () => {
  if (page && failure) {
    await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    failure.ui = await page.evaluate(() => ({ workspace: document.querySelector('#agent-mask')?.innerText,
      errors: window.__adapterEvents?.errors, active: document.querySelector('#chat-title')?.textContent })).catch(() => null);
  }
  const protocol = events();
  await close().catch(error => { failure ||= { message: error.message, stack: error.stack }; });
  if (!failure) fs.rmSync(owned, { recursive: true, force: true });
  const receipt = { schema: 'openbot.agent-adapter-ui-acceptance/1', ok: !failure, passed: checks.length, checks, screenshots,
    sourceBefore, sourceAfter: fingerprint(), identities, rendererErrors: errors, network, teardown, logs, protocol,
    temporaryProfilesRemoved: !fs.existsSync(owned), retainedFailureFixtures: failure ? owned : null, failure,
    limits: 'Local protocol fixtures only; proves UI/host routing and lifecycle, not vendor login, model quality, or production compatibility. Only native dialog responses are replaced; IPC/store/runtime remain production code.' };
  write(path.join(output, 'agent-adapters-verification.json'), receipt);
  console.log(checks.length + ' checks; evidence ' + output); process.exitCode = failure ? 1 : 0;
});
