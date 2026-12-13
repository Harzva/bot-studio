'use strict';
// Isolated Chromium review of the account panel. Owner actions are fixtures;
// this test never opens an authorization page or contacts a provider.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const repo = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_UI_EVIDENCE || path.join(repo, 'dist', 'direct-plan-ui-fixture'));
const accountId = '123456789abc';
(async () => {
  const executablePath = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
  fs.mkdirSync(evidence, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 760, height: 520 }, reducedMotion: 'reduce' });
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent('<!doctype html><meta charset="utf-8"><style>:root{--text:#202124;--text-2:#4d5156;--text-3:#6c7178;--accent:#1769d2;--danger:#b52c29;--ok:#19734c;--settings-line:#e2e5e9;--border-soft:#e2e5e9;--bg:#fff;--mac-control:#f4f5f7}body{margin:0;background:white;color:var(--text);font:14px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}main{padding:22px;box-sizing:border-box;max-width:760px;margin:auto}.btn{font:inherit;border:0;border-radius:5px;padding:6px 10px;background:#f2f3f5;color:var(--text);cursor:pointer}.btn.primary{background:var(--accent);color:#fff}.btn.danger{color:var(--danger)}h3{font-size:17px;margin:0 0 14px}*{box-sizing:border-box}</style><div id="set-mask"><main id="set-panel-apps"><article id="multi-codex-home-section"><h3>模型与账号</h3><div id="direct-plan-accounts-root"></div></article></main></div>');
    await page.addStyleTag({ path: path.join(repo, 'renderer/openbot-multi-codex-home.css') });
    await page.addScriptTag({ path: path.join(repo, 'renderer/openbot-direct-plan-accounts.js') });
    await page.evaluate(id => {
      const status = { available: true, ok: true, accounts: [], login: { status: 'idle' } };
      window.fixture = { status, calls: [], failNext: false };
      const invoke = async request => {
        fixture.calls.push(JSON.parse(JSON.stringify(request)));
        if (fixture.failNext) { fixture.failNext = false; return { ok: false }; }
        const { action, input } = request;
        switch (action) {
          case 'directPlanAccounts': break;
          case 'directPlanSignIn': status.login = { status: 'awaiting-browser' }; break;
          case 'directPlanCancelSignIn': status.login = { status: 'idle' }; break;
          case 'directPlanAcknowledge': if (input.accountId !== id) throw Error('wrong fixture account'); status.accounts[0].welcomeSeen = true; break;
          case 'directPlanSignOut': if (input.accountId !== id) throw Error('wrong fixture account'); status.accounts[0].status = 'signed-out'; break;
          case 'planUsage': return { ok: true };
          default: throw Error('unexpected action');
        }
        return { ok: true, directPlan: JSON.parse(JSON.stringify(status)) };
      };
      window.panel = OpenBotDirectPlanAccounts.mount(document.querySelector('#direct-plan-accounts-root'), { invoke });
      return panel.refresh();
    }, accountId);
    const control = action => page.locator('[data-direct-plan-action="' + action + '"]');
    assert.equal(await page.evaluate(() => fixture.calls.length), 1, 'opening only reads state');
    await control('sign-in').click(); await control('cancel').waitFor();
    assert.equal(await control('sign-in').count(), 0);
    await control('cancel').click(); await control('sign-in').waitFor();
    await control('sign-in').click(); await control('cancel').waitFor();
    await page.evaluate(id => {
      fixture.status.login = { status: 'idle' };
      fixture.status.accounts = [{ id, label: '个人订阅（测试账号）', status: 'connected', planEnabled: true, welcomeSeen: false }];
    }, accountId);
    await control('refresh').click(); await control('ack-' + accountId).waitFor();
    const accountGrouping=()=>control('more-'+accountId).evaluate(menu=>{
      const item=menu.closest('li');
      const label=item.querySelector('.multi-home-plan-account').getBoundingClientRect();
      const box=menu.getBoundingClientRect(), notice=item.querySelector('[data-plan-notice-for]').getBoundingClientRect();
      return {sameRow:Math.min(label.bottom,box.bottom)>Math.max(label.top,box.top),beforeNotice:box.bottom<=notice.top+1};
    });
    assert.deepEqual(await accountGrouping(),{sameRow:true,beforeNotice:true});
    await page.screenshot({ path: path.join(evidence, 'notice-desktop.png') });
    await page.setViewportSize({ width: 390, height: 560 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert((await accountGrouping()).beforeNotice,'Account actions should stay above the notice on narrow screens');
    await page.screenshot({ path: path.join(evidence, 'notice-compact.png') });
    await control('ack-' + accountId).click(); await page.getByText('已授权 · 可选择模型', { exact: true }).waitFor();
    const menu = control('more-' + accountId);
    assert(await control('usage').isHidden());
    await menu.press('ArrowDown');
    assert(await control('usage').evaluate(el=>document.activeElement===el));
    await page.keyboard.press('ArrowDown');
    assert(await control('exit-' + accountId).evaluate(el=>document.activeElement===el));
    await page.keyboard.press('Escape');
    assert(await menu.evaluate(el=>document.activeElement===el));
    await menu.click();
    await control('usage').click();
    await menu.click();
    await control('exit-' + accountId).click(); await control('confirm-exit-' + accountId).waitFor();
    await control('cancel-exit-' + accountId).click();
    assert(await menu.evaluate(el=>document.activeElement===el));
    await menu.click();await control('exit-' + accountId).waitFor();
    assert.equal(await page.evaluate(() => fixture.calls.filter(x => x.action === 'directPlanSignOut').length), 0);
    await page.evaluate(() => { fixture.failNext = true; });
    await control('exit-' + accountId).click(); await control('confirm-exit-' + accountId).click();
    await page.getByRole('status').filter({ hasText: '操作未确认' }).waitFor();
    assert.equal(await control('exit-' + accountId).count(), 0, 'unknown mutation requires a fresh read');
    await control('refresh').click();await menu.click();await control('exit-' + accountId).waitFor();
    await control('exit-' + accountId).click(); await control('confirm-exit-' + accountId).click(); await control('reconnect-' + accountId).waitFor();
    assert.deepEqual(errors, []);
    const calls = await page.evaluate(() => fixture.calls);
    assert.equal(calls.filter(x => x.action === 'directPlanSignIn').length, 2);
    assert.equal(calls.filter(x => x.action === 'directPlanAcknowledge').length, 1);
    assert.equal(calls.filter(x => x.action === 'directPlanSignOut').length, 2);
    assert.equal(calls.some(x => x.action === 'directPlanModels'), false);
    fs.writeFileSync(path.join(evidence, 'receipt.json'), JSON.stringify({ ok: true, isolated: true, checks: ['read-only initial mount', 'explicit sign-in/cancel', 'first-use notice', 'usage link action', 'explicit sign-out', 'unknown outcome refresh gate', '390px overflow', 'no page errors'], calls }, null, 2));
    // Exercise the actual settings module mount, not a hand-mounted panel.
    const mounted = await browser.newPage({ viewport: { width: 980, height: 700 }, reducedMotion: 'reduce' });
    await mounted.route('**/*', route => route.abort());
    mounted.on('pageerror', e => errors.push(String(e)));
    await mounted.setContent('<!doctype html><meta charset="utf-8"><main id="set-panel-apps"><article id="multi-codex-home-section"><div id="multi-codex-home-root"></div></article></main>');
    await mounted.addStyleTag({ path: path.join(repo, 'renderer/openbot-multi-codex-home.css') });
    await mounted.addScriptTag({ path: path.join(repo, 'renderer/openbot-direct-plan-accounts.js') });
    await mounted.evaluate(id => {
      window.mountCalls = [];
      window.fixtureAccount = { id, providerId:'chatgpt-plan_'+id, label:'Fixture subscription', status:'connected', planEnabled:true, welcomeSeen:true };
      window.grokbot = { multiCodexHomeAction: async req => {
        mountCalls.push(req.action);
        if (req.action==='status') return {ok:true,status:{available:true,homes:[],runtime:{available:false},bots:[],servers:[],runs:[],plan:{available:true}}};
        if (req.action==='directPlanAccounts') return {ok:true,directPlan:{available:true,accounts:[fixtureAccount],login:{status:'idle'}}};
        throw Error('unexpected mounted action');
      } };
    }, accountId);
    await mounted.addScriptTag({ path:path.join(repo,'renderer/openbot-multi-codex-home.js') });
    await mounted.locator('#direct-plan-accounts-root').getByText('已授权 · 可选择模型').waitFor();
    assert.equal(await mounted.locator('#direct-plan-accounts-title').count(),1);
    assert.deepEqual((await mounted.evaluate(()=>mountCalls.slice())).sort(),['directPlanAccounts','status']);
    await mounted.screenshot({path:path.join(evidence,'mounted-settings.png')});
    await mounted.close();

    // A read may overlap a browser login. Stale results may neither remove the
    // cancel button nor revive a canceled login. Hidden pages only handle an
    // owner notification for a sign-in already in progress.
    const race = await page.evaluate(async id => {
      panel.dispose();
      const host = document.getElementById('direct-plan-accounts-root');
      let late, visible=true, events=0, count=0, status='idle', accounts=[];
      const snapshot = () => ({ok:true,directPlan:{available:true,accounts,login:{status}}});
      const test = OpenBotDirectPlanAccounts.mount(host, {
        isVisible:()=>visible,
        onLoginReady:()=>events++,
        invoke:async ({action})=>{
          if(action==='directPlanSignIn')status='awaiting-browser';
          else if(action==='directPlanCancelSignIn')status='canceled';
          else if(action!=='directPlanAccounts')throw Error('unexpected request');
          else count++;
          const state = snapshot();
          if(count===2 && action==='directPlanAccounts')return new Promise(resolve=>{late=()=>resolve(state)});
          return state;
        }
      });
      const action = id=>host.querySelector('[data-direct-plan-action="'+id+'"]');
      await test.refresh();
      const pending=test.refresh(true);
      const other=test.refresh(true);
      const coalesced=count===2;
      action('sign-in').click();
      await new Promise(r=>setTimeout(r,0));
      late();await pending;await other;
      const cancellable=!!action('cancel');
      action('cancel').click();
      await new Promise(r=>setTimeout(r,0));
      const canceled=!!action('sign-in')&&!action('cancel');
      action('sign-in').click();
      await new Promise(r=>setTimeout(r,0));
      visible=false;test.pause();
      accounts=[{id,providerId:'chatgpt-plan_'+id,status:'connected',planEnabled:true,welcomeSeen:false}];
      status='completed';
      await test.refresh(true);
      const completed=count;
      await test.refresh(true);
      const hiddenStops=count===completed;
      visible=true;test.redraw();
      const focused=document.activeElement===action('ack-'+id);
      test.dispose();
      const desktopOnly=OpenBotDirectPlanAccounts.mount(host,{supported:false,invoke:async()=>{count++;throw Error('unavailable')}});
      await desktopOnly.refresh();
      const webHint=host.innerText.includes('桌面版')&&!host.querySelector('button')&&count===completed;
      desktopOnly.dispose();
      return {coalesced,cancellable,canceled,events,hiddenStops,focused,webHint};
    }, accountId);
    assert.deepEqual(race,{coalesced:true,cancellable:true,canceled:true,events:1,hiddenStops:true,focused:true,webHint:true});
    fs.writeFileSync(path.join(evidence,'account-race.json'),JSON.stringify(race,null,2));
    console.log('PASS shared read, stale read, cancel, hidden notification, focus and desktop-only fallback');

    // Real source-picker component with an isolated host projection. Account
    // refresh must not silently change a chosen subscription into default API.
    const creator = await browser.newPage({viewport:{width:390,height:560}, reducedMotion:'reduce'});
    await creator.route('**/*',route=>route.abort());
    creator.on('pageerror',e=>errors.push(String(e)));
    await creator.setContent('<!doctype html><meta charset="utf-8"><style>body{font:14px -apple-system,sans-serif;margin:18px}.cfg-row{margin-bottom:12px}.t{display:block;max-width:100%;width:100%;padding:6px}.cfg-note{font-size:12px;color:#666}.hidden,[hidden]{display:none!important}</style><h2>新建机器人</h2><div id="creation"></div><div id="ordinary">普通模型</div><button id="create">创建机器人</button>');
    await creator.addScriptTag({path:path.join(repo,'renderer/openbot-direct-plan-accounts.js')});
    await creator.evaluate(id=>{
      window.creatorContext={epoch:1,eligible:true,busy:false};window.creatorCalls=[];window.removed=false;
      const account={id,providerId:'chatgpt-plan_'+id,label:'Fixture',status:'connected',planEnabled:true,welcomeSeen:true};
      const invoke=async req=>{creatorCalls.push(req);if(req.action==='directPlanAccounts')return {ok:true,directPlan:{available:true,accounts:removed?[]:[account]}};
        if(req.action==='directPlanModels')return {ok:true,accountId:req.input.accountId,models:[{id:'fixture-model',name:'Fixture model'},{id:'auto'},{id:'custom'}]};throw Error('unexpected');};
      const render=()=>{const s=window.picker.sync(creatorContext);document.querySelector('#ordinary').hidden=s.selected;document.querySelector('#create').disabled=!s.ready;};
      window.picker=OpenBotDirectPlanAccounts.mountCreation(document.querySelector('#creation'),{invoke,onChange:render});render();window.renderCreationFixture=render;
    },accountId);
    const source=creator.locator('#m-plan-source'),model=creator.locator('#m-plan-model');
    await source.locator('option').filter({hasText:'ChatGPT · Fixture'}).waitFor({state:'attached'});
    await source.selectOption('chatgpt-plan_'+accountId);
    await model.locator('option[value="fixture-model"]').waitFor({state:'attached'});
    assert.equal(await creator.locator('#create').isDisabled(),true);
    assert.equal(await model.locator('option').count(),2);
    await model.selectOption('fixture-model');
    assert.equal(await creator.locator('#create').isEnabled(),true);
    assert.deepEqual(await creator.evaluate(()=>picker.selected()),{selected:true,ready:true,providerId:'chatgpt-plan_'+accountId,model:'fixture-model'});
    await creator.screenshot({path:path.join(evidence,'creation-picker-390.png')});
    await creator.evaluate(()=>{removed=true;});await creator.getByRole('button',{name:'刷新账号',exact:true}).click();
    await creator.getByRole('status').filter({hasText:'原账号已不可用'}).waitFor();
    assert.equal(await creator.locator('#create').isDisabled(),true);
    assert.equal(await creator.locator('#ordinary').isVisible(),false);
    await source.selectOption('');assert.equal(await creator.locator('#create').isEnabled(),true);
    await creator.evaluate(()=>{creatorContext.eligible=false;renderCreationFixture();});
    assert.equal(await creator.locator('#creation').isVisible(),false);
    assert.deepEqual(errors,[]);
    const html=fs.readFileSync(path.join(repo,'renderer/index.html'),'utf8');
    assert(html.indexOf('src="openbot-direct-plan-accounts.js"')<html.indexOf('src="openbot-multi-codex-home.js"'));
    assert(html.includes('request.providerId = planChoice.providerId'));
    fs.writeFileSync(path.join(evidence,'mounted-receipt.json'),JSON.stringify({ok:true,isolated:true,checks:['settings module mount','read-only owner inventory','selected source model list','no implicit model','no silent account fallback','disable non-eligible creation context','source payload binding']},null,2));
    await creator.close();
    console.log('PASS: isolated account panel 8 checks, mounted settings and creation picker 7 checks; evidence=' + evidence);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
