'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs'), os=require('node:os'), path=require('node:path');
const { createWebServer } = require('../server');
const { chromium } = require('playwright-core');
test('isolated Web task form: truthful preview, intact instruction, retry reuses request', {timeout:25000}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'botstudio-web-task-check-'));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
  const app=await createWebServer({host:'127.0.0.1',port:0,dataDir:path.join(root,'profile'),stateDir:path.join(root,'state'),
    runtimeRoot:root,desktopDataDir:path.join(root,'never-production'),isolated:true,testEchoLlm:true});
  const info=await app.listen(); let browser;
  try{
    assert.equal(info.mode,'ISOLATED_PROFILE');
    const anonymous=await fetch(info.baseUrl+'/api/v1/workspace/native-handoff/status');
    assert.ok([401,403].includes(anonymous.status));
    async function api(method,route,body) {
      const out=await fetch(info.baseUrl+route,{method,headers:{Authorization:'Bearer '+app.security.secret,'Content-Type':'application/json'},
        ...(body===undefined ? {} : {body:JSON.stringify(body)})});
      return {http:out.status,body:await out.json()};
    }
    const made=await api('POST','/api/v1/bots',{name:'验收 Bot'});
    assert.ok(made.body.bot?.id,JSON.stringify(made.body));
    const id=made.body.bot.id, url='/api/v1/tasks/dispatch';
    const command={bot:id,text:'验收指令不能丢失',workspace:path.join(root,'fixture'),requestId:'web-fixture-01'};
    const [a,b]=await Promise.all([api('POST',url,command),api('POST',url,command)]);
    assert.equal(a.http,200);assert.equal(b.http,200);
    assert.equal(a.body.task.id,b.body.task.id);
    assert.equal(a.body.task.instruction,command.text);
    assert.equal(a.body.task.cwd,command.workspace);
    assert.equal(a.body.deliveryMode,'preview-only');
    assert.deepEqual([a.body.duplicate,b.body.duplicate].sort(),[false,true]);
    assert.equal((await api('POST',url,{...command,text:'改变了任务'})).http,409);
    assert.equal((await api('GET','/api/v1/tasks')).body.tasks.filter(x=>x.id===a.body.task.id).length,1);
    browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--no-first-run','--disable-background-networking']});
    const ctx=await browser.newContext();
    await ctx.route('**/*',r=>r.request().url().startsWith(info.baseUrl+'/')?r.continue():r.abort());
    const page=await ctx.newPage();
    await page.goto(info.baseUrl+'/#secret='+app.security.secret);
    await page.waitForFunction(()=>window.__BOTSTUDIO_WEB__?.store?.getState()?.bots?.length>0);
    await page.evaluate(()=>window.__BOTSTUDIO_WEB__.store.setTab('tasks'));
    const panel=page.locator('#right-pane');
    if (!(await panel.isVisible())) await page.locator('button[data-action="toggle-workspace"]').click();
    const draft=panel.locator('textarea[placeholder*="任务指令"]');
    const button=panel.getByRole('button',{name:'保存任务预览'});
    await button.waitFor({state:'visible'});
    await panel.locator('select').first().selectOption(id);
    await draft.fill('浏览器合成任务');
    const seen=[];
    await page.route('**/api/v1/tasks/dispatch',r=>{
      seen.push(r.request().postDataJSON());
      if(seen.length===1)return r.fulfill({status:503,contentType:'application/json',body:JSON.stringify({ok:false,code:'FIXTURE_BUSY',message:'暂不可用'})});
      return r.continue();
    });
    await button.click();
    await page.waitForFunction(()=>document.querySelector('#right-pane textarea')?.disabled===false);
    assert.equal(await draft.inputValue(),'浏览器合成任务');
    await button.click();
    await page.waitForFunction(()=>document.querySelector('#right-pane textarea')?.value==='');
    assert.equal(seen.length,2);
    assert.equal(seen[0].requestId,seen[1].requestId);
    const after=await api('GET','/api/v1/tasks');
    assert.equal(after.body.tasks.filter(x=>x.instruction==='浏览器合成任务').length,1);
    assert.match(await panel.innerText(),/预览 · 未执行/);
    const preflight=await api('GET','/api/v1/workspace/native-handoff/status');
    assert.deepEqual(preflight.body,{ok:true,enabled:false,reason:'HOST_REQUIRED'});
    const denied=await api('POST','/api/v1/workspace/native-handoff',{action:'prepare'});
    assert.equal(denied.http,409);
    assert.equal(denied.body.code,'UW_NATIVE_HANDOFF_UNAVAILABLE');
    await page.goto(info.baseUrl+'/native-handoff.html');
    await page.getByText('这个 Web 目前没有原生接续宿主，不能在这里切换。现有会话不受影响。',{exact:true}).waitFor();
    assert.equal(await page.locator('#confirm').isHidden(),true);
    assert.equal(await page.locator('#followUp').isHidden(),true);
    console.log('WEB_CHROME: isolated, truthful capability state with no native mutation, same-ID task retry and no process dispatched');
  }finally{
    if(browser)await browser.close();
    await app.close();
  }
});
