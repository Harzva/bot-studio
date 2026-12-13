'use strict';
// Actual source Electron + preload + renderer + ExecutorService. Only the
// subscription account/model boundary is a deterministic fixture. It never
// logs into a provider, opens OAuth, or uses a real account store.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../src/build-fingerprint');
const repo = path.resolve(__dirname, '..');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-direct-desktop-owned-')));
const userData = path.join(root, 'data'), home = path.join(root, 'home');
const evidence = path.resolve(process.env.OPENBOT_UI_EVIDENCE || path.join(repo, 'dist/direct-plan-desktop-qa'));
const primary = 'direct_fixture_primary', accountId = '123456789abc', model = 'fixture-plan-model';
const providerId = 'chatgpt-plan_' + accountId;
const record = { ok: false, isolated: true, checks: [], errors: [], screenshotFiles: [], teardown: null };
let instance, desktopPage;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function deadline(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(label + ' timed out')), ms); })]).finally(() => clearTimeout(timer));
}
async function until(fn, label, timeout = 22000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await fn(); if (result) return result; await sleep(100); }
  throw Error('Timed out: ' + label);
}
function write(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 }); }
function check(label) { record.checks.push(label); console.log('PASS: ' + label); }
function seed() {
  for (const p of [userData, home]) fs.mkdirSync(p, { mode: 0o700 });
  write(path.join(userData, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
  write(path.join(userData, 'bots.json'), { version: 3, primaryBotId: primary, activeId: primary,
    showProgress: true, showToolDetails: false, showBotInteractions: false, chatHistorySide: 'right', companionMode: 'quiet',
    view: 'chat', configOpen: false, boardLayout: 'grid', boardDrafts: {}, shared: { skills: [], files: [] },
    bots: [{ id: primary, name: '原有测试 Bot', color: '#5b8cff', avatar: 'orbit', persona: 'Keep this fixture',
      model: 'fixture-ordinary', providerId: '', harness: 'legacy', agent: null, executionLocation: 'local', toolsEnabled: false,
      messages: [{ role: 'bot', text: '原记录保留', ts: 101 }], files: [], skills: [], createdAt: 100,
      channels: { telegram: { connected: false } }, memory: { profile: '', journal: [] }, summary: null }] });
  write(path.join(userData, 'config.json'), { apiKey: 'FIXTURE_UNUSED_LOCAL_ONLY', baseUrl: 'http://127.0.0.1:9/v1', model: 'fixture-ordinary', defaultApiModel: 'fixture-ordinary', profiles: [] });
}
async function close() {
  if (!instance) return;
  const app = instance, child = app.process(); instance = null;
  const exit = new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve({ code: child.exitCode, signal: child.signalCode }) : child.once('exit', (code, signal) => resolve({ code, signal })));
  const file = path.join(evidence, 'quit-' + child.pid + '.jsonl');
  try {
    const impl = app._connection?.toImpl?.(app);
    const nodeSocket = impl?._nodeConnection?._transport?._ws;
    const browserSocket = impl?._browserContext?._browser?._connection?._transport?._ws;
    assert.equal(require('playwright-core/package.json').version, '1.62.1');
    assert.equal(typeof nodeSocket?.terminate, 'function'); assert.equal(typeof browserSocket?.terminate, 'function');
    await deadline(app.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      for (const event of ['before-quit','will-quit','quit']) app.on(event, (_e, code) => fs.appendFileSync(file, JSON.stringify({ event, code }) + '\n'));
      setTimeout(() => { inspector.close(); app.quit(); }, 500);
    }, file), 8000, 'owned quit scheduling');
    nodeSocket.terminate();
    await until(() => fs.existsSync(file) && fs.readFileSync(file,'utf8').includes('"event":"quit"'), 'owned Electron normal quit', 45000);
    browserSocket.terminate();
    let timer; const result = await Promise.race([exit, new Promise(resolve => { timer = setTimeout(() => resolve(null),45000); })]).finally(() => clearTimeout(timer));
    assert(result); assert.equal(result.code,0); assert.equal(result.signal,null); record.teardown = result;
    await deadline(app.close(), 8000, 'owned Playwright detach');
  } catch (error) {
    record.teardown = { error: error.message, forcedCleanup: true };
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await deadline(exit, 10000, 'owned forced cleanup'); }
    throw error;
  }
}
(async () => {
  seed(); fs.mkdirSync(evidence, { recursive: true });
  const before = fingerprint(repo).sourceSha256;
  const env = { HOME: home, OPENBOT_USERDATA: userData, PATH: '/usr/bin:/bin', TMPDIR: os.tmpdir(), LANG: 'en_US.UTF-8', CODEX_HOME: path.join(home,'.codex'),
    OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]', OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]',
    CODEXHOME_REGISTRY: path.join(home,'codex-homes.json'), CODEXHOME_PATHS: path.join(home,'codex-homes') };
  instance = await _electron.launch({ executablePath: require('electron'), args: [repo], cwd: repo, env, timeout: 35000 });
  const page = desktopPage = await instance.firstWindow(); page.setDefaultTimeout(20000);
  page.on('pageerror', error => record.errors.push(String(error)));
  await page.locator('#chat-input').waitFor({state:'attached'});
  await (await instance.browserWindow(page)).evaluate(win => win.setSize(1440,940));
  const identity = await instance.evaluate(({ app, session }, input) => {
    const assert = process.getBuiltinModule('node:assert/strict');
    assert.equal(app.getPath('userData'),input.userData); assert.equal(process.env.HOME,input.home); assert.equal(app.getAppPath(),input.repo); assert.equal(app.isPackaged,false);
    session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_details, done) => done({cancel:true}));
    // Test-only source instance fixture; no login, real auth, or real requests.
    const require = process.getBuiltinModule('node:module').createRequire(input.repo + '/main.js');
    const { ChatGPTPlanHost } = require('./src/chatgpt-plan-host');
    const account = { id:input.accountId, providerId:input.providerId, label:'Fixture plan account', status:'connected', planEnabled:true, welcomeSeen:true };
    const source = { kind:'chatgpt-plan', accountId:input.accountId, authorizationIdentity:'a'.repeat(64), authEpoch:1 };
    const log = global.__directDesktopFixture = { reads:0, models:0, preparations:0, runs:0, revoked:false };
    const fail = () => Object.assign(new Error('Fixture account signed out'),{code:'CHATGPT_SIGN_IN_REQUIRED'});
    function checkHost(host) { assert.equal(host.directory,input.userData+'.chatgpt-plan'); }
    ChatGPTPlanHost.prototype.directAccounts = async function() { checkHost(this); log.reads++; return {ok:true,available:true,accounts:[{...account,...(log.revoked?{status:'signed-out',planEnabled:false,requiresSignIn:true}:{})}],login:{status:'idle'}}; };
    ChatGPTPlanHost.prototype.directModels = async function(id) { checkHost(this); assert.equal(id,input.accountId); log.models++; if(log.revoked)throw fail(); return {ok:true,accountId:id,models:[{id:input.model,name:'Fixture model'}]}; };
    ChatGPTPlanHost.prototype.prepareDirectSource = async function(provider,model,signal) { checkHost(this); assert.equal(provider,input.providerId); assert.equal(model,input.model); log.preparations++; const assertCurrent=()=>{signal?.throwIfAborted();if(log.revoked)throw fail();};assertCurrent();return {modelSource:source,assertCurrent}; };
    ChatGPTPlanHost.prototype.runDirectAgent = async function(request) {
      checkHost(this); assert.equal(request.accountId,input.accountId); assert.equal(request.model,input.model); assert.deepEqual(request.expectedSource,source);
      if(log.revoked)throw fail();request.assertCurrent();log.runs++;
      const result=await request.executeDriver({...request.options,callModel:async()=>{request.assertCurrent();return {text:'OWNED_PLAN_DESKTOP_REPLY',message:{role:'assistant',content:'OWNED_PLAN_DESKTOP_REPLY'},finishReason:'stop',usage:{prompt_tokens:3,completion_tokens:2,total_tokens:5}};}},request.driver);
      const {messages:privateTranscript,...safe}=result;return {...safe,model:request.model,authKind:'chatgpt-plan'};
    };
    return { userData:app.getPath('userData'), source:app.getAppPath(), version:app.getVersion() };
  }, { userData,home,repo,accountId,providerId,model });
  record.identity=identity; record.sourceSha256=before; check('owned source Electron identity');
  await page.locator('#chat-input').waitFor({state:'visible',timeout:30000});
  await page.locator('#btn-settings').click(); await page.locator('#set-tab-apps').click();
  const panel=page.locator('#direct-plan-accounts-root');
  await panel.getByText('Fixture plan account',{exact:true}).waitFor();
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({path:path.join(evidence,'01-account-settings.png')});record.screenshotFiles.push('01-account-settings.png');
  check('actual account settings mount via owner IPC');
  await page.locator('#set-close').click();
  await page.locator('#set-mask.hidden').waitFor({state:'attached'});
  await page.locator('#btn-sidebar-create').click();
  await page.locator('#btn-new-bot').click(); await until(async()=>!await page.locator('#m-executor').isDisabled(),'creation inventory');
  await page.locator('#m-executor-trigger').click();
  const executor=page.locator('#m-executor-popover [data-executor-id="legacy"]'); await executor.scrollIntoViewIfNeeded(); await executor.click();
  await page.locator('#m-plan-source option[value="'+providerId+'"]').waitFor({state:'attached'});
  await page.locator('#m-plan-source').selectOption(providerId);
  await page.locator('#m-plan-model option[value="'+model+'"]').waitFor({state:'attached'});
  assert.equal(await page.locator('#m-create').isDisabled(),true);
  await page.locator('#m-plan-model').selectOption(model);
  await page.locator('#m-name').fill('订阅测试 Bot');
  await page.screenshot({path:path.join(evidence,'02-creation.png')});record.screenshotFiles.push('02-creation.png');
  await page.locator('#m-create').click();
  const readState=()=>page.evaluate(()=>window.grokbot.loadState());
  const bot=await until(async()=>{const state=await readState();return state.bots.find(b=>b.name==='订阅测试 Bot');},'created subscription Bot');
  assert.equal(bot.providerId,providerId);assert.equal(bot.executorBinding.modelSource.accountId,accountId);assert.equal(bot.executorBinding.model,model);assert.equal(bot.executorBinding.executorId,'legacy');
  assert.equal(bot.routingPolicy.fallbackEnabled,false);assert.equal(bot.agent,null);
  await page.locator('#modal-mask.hidden').waitFor({state:'attached'});
  check('actual creation IPC persists exact model-source binding');
  await page.locator('#chat-input').fill('isolated subscription message');
  await page.locator('#btn-send').click();
  const completed=await until(async()=>{const state=await readState();const current=state.bots.find(b=>b.id===bot.id);return current?.messages.some(m=>m.role==='bot'&&m.text==='OWNED_PLAN_DESKTOP_REPLY')&&current.executorState?.status==='idle'?current:null;},'durable completed reply');
  assert.equal(completed.executorState.receipt.execution.modelSourceKind,'chatgpt-plan');
  assert.equal(await instance.evaluate(()=>global.__directDesktopFixture.runs),1);
  await page.screenshot({path:path.join(evidence,'03-completed-chat.png')});record.screenshotFiles.push('03-completed-chat.png');
  check('actual composer, executor lease, driver and durable receipt');
  await instance.evaluate(()=>{global.__directDesktopFixture.revoked=true;});
  await page.locator('#chat-input').fill('revoked fixture message');await page.locator('#btn-send').click();
  await until(async()=>{const log=await instance.evaluate(()=>global.__directDesktopFixture);return log.preparations>=3;},'revoked source preflight');
  await until(async()=>!await page.locator('#btn-send.stop').count(),'revoked request terminal');
  assert.equal(await instance.evaluate(()=>global.__directDesktopFixture.runs),1);
  assert.equal((await readState()).bots.find(b=>b.id===bot.id).providerId,providerId);
  check('revoked source does not dispatch or fall back');
  assert.equal((await readState()).bots.find(b=>b.id===primary).messages[0].text,'原记录保留');
  assert.equal(fingerprint(repo).sourceSha256,before);
  assert.deepEqual(record.errors,[]);
  record.ok=true;
})().catch(async error=>{record.error=String(error.stack||error);console.error(record.error);process.exitCode=1;
  if(desktopPage)try{await desktopPage.screenshot({path:path.join(evidence,'failure.png'),timeout:3000});record.screenshotFiles.push('failure.png');
    record.ui=await desktopPage.evaluate(()=>({view:document.body.dataset.view,botMode:document.body.dataset.botMode,classes:document.body.className,
      composerAncestors:(()=>{const result=[];for(let el=document.querySelector('#chat-input');el;el=el.parentElement)result.push({id:el.id,className:String(el.className),display:getComputedStyle(el).display,visibility:getComputedStyle(el).visibility,hidden:el.hidden});return result;})()}));}catch(_){}
}).finally(async()=>{
  try{await close();}catch(error){record.ok=false;record.closeError=String(error);process.exitCode=1;}
  fs.mkdirSync(evidence,{recursive:true});write(path.join(evidence,'desktop-receipt.json'),record);
  if(record.ok)fs.rmSync(root,{recursive:true,force:true});else console.log('Isolated failure evidence: '+root);
  console.log('Desktop receipt: '+path.join(evidence,'desktop-receipt.json'));
});
