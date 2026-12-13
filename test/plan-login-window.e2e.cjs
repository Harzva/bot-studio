'use strict';
// End-to-end account journey. Boundary fixtures only, no real login or API.
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { _electron } = require('playwright-core');
const {waitForProfileArchive} = require('../src/unified-workspace-profile');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.env.OPENBOT_UI_EVIDENCE || os.tmpdir());
fs.mkdirSync(out, {recursive:true,mode:0o700});
const run = fs.mkdtempSync(path.join(fs.realpathSync(out),'plan-window-'));
for (const name of ['profile','empty-home','empty-codex','empty-db','temp','web-cache']) fs.mkdirSync(path.join(run,name),{mode:0o700});
const checks = [], errors = [];
let desktop, page, child;
const el = selector => page.locator(selector);
const button = key => el('[data-direct-plan-action="'+key+'"]');
const control = prefix => el('[data-direct-plan-action^="'+prefix+'-"]').first();
const stats = () => desktop.evaluate(()=>global.__planWindow);
const state = () => page.evaluate(()=>window.grokbot.loadState());
const sleep = ms => new Promise(r=>setTimeout(r,ms));
function done(name) { console.log('PASS',name); checks.push(name); }
const snap = name => page.screenshot({path:path.join(run,name+'.png'),timeout:5000});
async function visible(locator) {
  await locator.waitFor({state:'visible'});
  assert.equal(await locator.evaluate(e=>{
    const r=e.getBoundingClientRect();
    return r.width>0 && r.height>0 && r.top>=0 && r.bottom<=innerHeight &&
      [0.2,0.5,0.8].every(k=>e.contains(document.elementFromPoint(r.left+r.width*k,r.top+r.height/2)));
  }),true,'button must be in view and receive clicks without scrolling');
}
async function launch() {
  const env={HOME:os.homedir(),OPENBOT_LOGIN_TEST:run,OPENBOT_LOGIN_OUTPUT:out,OPENBOT_USERDATA:path.join(run,'profile'),
    LANG:'en_US.UTF-8',PATH:path.dirname(process.execPath)+':/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR:path.join(run,'temp'),
    OPENBOT_NO_FOREGROUND:'1', OPENBOT_DISABLE_BG_DISCOVERY:'1',CODEX_HOME:path.join(run,'empty-codex'),
    CODEX_SQLITE_HOME:path.join(run,'empty-db'),OPENBOT_AGENT_HISTORY_SOURCES:'[]',OPENBOT_CODEX_HISTORY_SOURCES:'[]',
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]',OPENBOT_ACCOUNT_URL:''};
  desktop=await _electron.launch({executablePath:require('electron'),cwd:repo,env,
    args:[path.join(__dirname,'fixtures','plan-login-window.cjs'),'--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],timeout:30000});
  child=desktop.process();
  child.stderr.on('data',row=>{for(const line of String(row).split('\n'))if(/error|uncaught|not defined|failed|ENOENT|EADDR|exception|invalid|失败/i.test(line))console.log('offline',line.slice(0,160));});
  page=await desktop.firstWindow({timeout:20000});
  await page.waitForURL('**/renderer/index.html*');
  page.setDefaultTimeout(11000);
  page.on('pageerror',e=>errors.push(e.message.slice(0,180)));
  assert.equal(await desktop.evaluate(({app})=>app.getPath('userData')),env.OPENBOT_USERDATA);
  const win=await desktop.browserWindow(page);
  await win.evaluate(w=>w.setSize(980,740));
  assert.equal(await win.evaluate(w=>w.isVisible()),false);
  await el('#btn-settings').waitFor({state:'visible'});
  await state();
}
async function close() {
  if (!desktop) return;
  const current=child, instance=desktop;
  desktop=page=child=null;
  const start=Date.now();
  if (current.exitCode === null && current.signalCode === null) {
    const closed=new Promise(resolve=>current.once('exit',()=>resolve(true)));
    let timer;
    const deadline=new Promise(resolve=>{ timer=setTimeout(()=>resolve(false),9000); });
    try {
      // A normal quit must flush this profile and finish without any signal.
      // Force-killing a wedged fixture is cleanup only and must fail the test.
      instance.evaluate(({app})=>{setImmediate(()=>app.quit());}).catch(()=>{});
      if (!await Promise.race([closed,deadline])) {
        current.kill('SIGTERM');
        throw Error('Isolated Electron did not exit cleanly in 9 seconds');
      }
    } finally { clearTimeout(timer); }
  }
  console.log('Electron shutdown',Date.now()-start,'ms, code',current.exitCode,'signal',current.signalCode);
  assert.equal(current.signalCode,null,'Electron was terminated by a signal');
  assert.equal(current.exitCode,0,'Electron must exit cleanly');
  const archive=await waitForProfileArchive({home:path.join(run,'profile'),timeoutMs:30000});
  assert.equal(archive.status,'complete','Wait for the actual exit archive before re-opening this profile');
  console.log('PASS profile archive verified after exit');
}
async function settings(tab) {
  await el('#btn-settings').click();await el('#set-tab-'+tab).click();
  assert.equal(await el('#direct-plan-accounts-root').count(),1);
  await el('#set-panel-'+tab+' #direct-plan-accounts-root').waitFor({state:'visible'});
}
async function send(turn) {
  await el('#chat-input').fill('本机离线测试 '+turn);
  await el('#btn-send').click();
  for (let i=0; i<140; i++) {
    const bot=(await state()).bots[0];
    const count=bot?.messages?.filter(m=>m.role==='bot' && m.text==='本机登录测试回复 1').length;
    if (count===turn && bot.executorState?.status==='idle') {
      assert.equal(bot.executorState.receipt?.execution?.modelSourceKind,'chatgpt-plan');
      assert.equal((await stats()).requests,1);
      await el('#messages').getByText('本机登录测试回复 1',{exact:true}).last().waitFor();
      return;
    }
    await sleep(100);
  }
  throw Error('Reply or durable plan receipt missing');
}
async function test() {
  console.log('OUTPUT',path.basename(run));
  await launch();
  await settings('apps');
  await visible(button('sign-in'));
  await snap('01-apps');
  await el('#set-tab-model').click();
  await visible(button('sign-in'));
  await snap('02-model');
  await button('sign-in').click();
  await visible(button('cancel'));
  await snap('03-browser');
  await button('cancel').click();
  await visible(button('sign-in'));
  await button('sign-in').click();await visible(button('cancel'));
  assert.equal(await desktop.evaluate(()=>global.__finishPlanSignIn(true)),false);
  await el('#direct-plan-accounts-root .multi-home-message').filter({hasText:'已取消'}).waitFor();
  assert.equal((await stats()).exchanges,0);
  done('both entry points, cancel and declined consent');
  await button('sign-in').click();await visible(button('cancel'));
  await el('#set-tab-apps').click();
  await visible(button('cancel'));
  assert.equal(await desktop.evaluate(()=>global.__finishPlanSignIn(false)),true);
  await visible(control('use'));
  assert.equal(await control('ack').count(),0);
  await page.waitForFunction(()=>document.activeElement?.dataset?.directPlanAction?.startsWith('use-'));
  await snap('05-connected');
  const st=await stats();
  assert.equal(st.models,0);assert.equal(st.exchanges,1);assert.equal(st.requests,0);
  assert(st.reads<25,'account changes must not cause a read loop');
  done('validated browser callback reaches immediate model selection without a notice gate or manual refresh');
  await control('use').click();
  await el('#m-plan-model option[value=local-chat]').waitFor({state:'attached'});
  assert.equal(await el('#m-executor').inputValue(),'legacy');
  assert.match(await el('#m-plan-source').inputValue(),/^chatgpt-plan_[a-f0-9]{12}$/);
  assert.equal(await el('#m-create').isDisabled(),true);
  await el('#m-cancel').click();
  await visible(control('use'));
  assert.equal((await state()).bots.length,0);
  await el('#set-tab-model').click();
  await control('use').click();
  await el('#m-plan-model option[value=local-chat]').waitFor({state:'attached'});
  assert.equal(await el('#m-plan-model option').count(),2);
  const provider=await el('#m-plan-source').inputValue();
  await el('#m-plan-model').selectOption('local-chat');
  assert.equal(await el('#m-supervisor-preset-box').isVisible(),false);
  assert.equal(await el('#m-harness-auto').isVisible(),false);
  assert.equal(await el('#m-plan-source option[value=""]').count(),0);
  await visible(el('#m-create'));
  await snap('06-select');
  await el('#m-plan-advanced summary').first().click();
  assert(await el('#m-executor-trigger').isVisible());
  assert.equal(await el('#m-executor option').count(),3);
  await el('#m-plan-advanced summary').first().click();
  assert.equal((await stats()).requests,0);
  await el('#m-create').click();
  await el('#modal-mask.hidden').waitFor({state:'attached'});
  const b=(await state()).bots[0];
  assert.equal(b.providerId,provider);assert.equal(b.executorBinding.modelSource.accountId,provider.slice(-12));
  assert.equal(b.executorBinding.model,'local-chat');assert.equal(b.routingPolicy.fallbackEnabled,false);
  done('one explicit acknowledgment, preserved identity, cancel back, selected model and exact Bot binding');
  await send(1);await snap('07-reply');
  await settings('model');
  await visible(control('open'));
  assert.equal(await el('#set-api-section').isVisible(),false);
  assert.equal(await el('#set-save').isVisible(),false);
  assert.equal(await el('#set-key').isVisible(),false);
  assert.equal(await el('#set-status').innerText(),'');
  assert(!(await el('#set-panel-model').innerText()).includes('chatgpt-plan_'));
  assert(await el('#set-plan-change').isVisible());
  assert.equal(await el('#set-plan-change').count(),1);
  assert.equal(await el('#set-plan-binding').isVisible(),false);
  assert(await el('#set-panel-model #direct-plan-accounts-root #set-plan-change').isVisible());
  done('composer, local driver, synthetic response and execution receipt');
  await close();await launch();await settings('model');
  await visible(control('open'));
  assert.equal(await control('ack').count(),0);
  assert.equal((await stats()).browser,0);
  assert.equal((await state()).bots[0].providerId,provider);
  await snap('08-restored');
  assert.equal(await el('#set-api-section').isVisible(),false);
  assert(!(await el('#set-panel-model').innerText()).includes('chatgpt-plan_'));
  await el('#set-plan-change').click();
  await el('#ob-executor-switch-api-source').waitFor({state:'visible'});
  assert.equal(await el('#ob-executor-switch-api-source').inputValue(),provider);
  await page.keyboard.press('Escape');
  await settings('model');
  await control('open').click();await el('#set-mask.hidden').waitFor({state:'attached'});
  await send(2);await snap('09-continued');
  done('restart preserves account, usage choice, linked Bot and conversation continuation');
  await settings('apps');
  await control('more').press('ArrowDown');
  await visible(control('exit'));
  await snap('10-account-menu');
  await control('exit').click();await control('cancel-exit').click();
  assert(await control('more').evaluate(el=>el===document.activeElement));
  assert.equal((await stats()).revocations,0);
  await control('more').click();
  await control('exit').click();await control('confirm-exit').click();
  await visible(control('reconnect'));
  assert((await stats()).revocations>0);
  await close();await launch();await settings('model');
  await visible(control('reconnect'));
  assert.equal(await control('use').count(),0);
  const restored=(await state()).bots[0];
  assert.equal(restored.messages.filter(m=>m.role==='bot'&&m.text==='本机登录测试回复 1').length,2);
  assert.equal(restored.messages.filter(m=>m.text==='本机离线测试 2').length,1);
  done('both replies and the last sent message are intact after sign-out, shutdown and restore');
  assert.equal((await stats()).browser,0);
  done('explicit sign-out and restart cannot silently reconnect');
  assert.deepEqual(errors,[]);
}
test().catch(async e=>{
  console.error(e.stack?.slice(0,850));process.exitCode=1;
  if (page) { await snap('failure').catch(()=>{});console.log('stats',await stats().catch(()=>null),'errors',errors); }
}).finally(async()=>{
  await close();
  fs.writeFileSync(path.join(run,'report.json'), JSON.stringify({checks,errors,ok:!process.exitCode,synthetic:true},null,2));
});
