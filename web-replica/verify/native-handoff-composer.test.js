'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {test}=require('node:test');
const {createWebServer}=require('../server');
const {chromium}=require('playwright-core');

test('Phase 4 Web composer serializes switch and send, preserves the draft and retries only the same request', {timeout:30000}, async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'botstudio-phase4-composer-'));
  let app,browser;
  const seen=[];
  let releaseSend,holdSend=new Promise(resolve=>releaseSend=resolve);
  try{
    app=await createWebServer({host:'127.0.0.1',port:0,dataDir:path.join(root,'profile'),stateDir:path.join(root,'state'),
      runtimeRoot:root,desktopDataDir:path.join(root,'not-production'),isolated:true});
    const {baseUrl}=await app.listen();
    browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--no-first-run','--disable-background-networking']});
    const ctx=await browser.newContext();
    await ctx.route('**/*',r=>r.request().url().startsWith(baseUrl+'/')?r.continue():r.abort());
    const page=await ctx.newPage();
    await page.route('**/api/v1/workspace/native-handoff/status',r=>r.fulfill({json:{ok:true,enabled:true}}));
    await page.route('**/api/v1/workspace/native-handoff',async r=>{
      const command=r.request().postDataJSON();
      seen.push(command);
      if(command.action==='preview')return r.fulfill({json:{preview:{target:'claude',digest:'a'.repeat(64),report:{retainedMessages:2,omittedRecords:0,redactedMessages:0}}}});
      if(command.action==='prepare')return r.fulfill({json:{transaction:{id:'fixture-tx',status:'ready'}}});
      if(command.action==='commit')return r.fulfill({json:{transaction:{id:'fixture-tx',status:'committed',targetThreadId:'fixture-segment'}}});
      if(command.action==='send'){
        if(seen.filter(x=>x.action==='send').length===1){await holdSend;return r.abort();}
        return r.fulfill({json:{accepted:true,logicalThreadId:command.sourceThreadId}});
      }
      return r.abort();
    });
    const url=baseUrl+'/native-handoff.html?spaceId=personal&threadId=fixture-logical';
    await page.goto(url+'#secret='+app.security.secret);
    await page.locator('#previewButton').click();
    await page.locator('#confirm').click();
    const draft=page.locator('#followUp'),send=page.locator('#sendFollowUp'),preview=page.locator('#previewButton');
    await draft.fill('相同正文也可能是下一条真实消息');
    await send.click();
    await page.waitForFunction(()=>document.querySelector('#followUp').readOnly);
    assert.equal(await preview.isDisabled(),true,'交接不能和发送同时起跑');
    releaseSend();
    await page.waitForFunction(()=>document.querySelector('#sendNotice').textContent.includes('尚未收到'));
    assert.equal(await draft.inputValue(),'相同正文也可能是下一条真实消息');
    assert.equal(await preview.isDisabled(),true,'结果未知时不能换执行者');
    await draft.fill('另一条文本');
    await send.click();
    await page.waitForFunction(()=>document.querySelector('#sendNotice').textContent.includes('不会发送'));
    assert.equal(seen.filter(x=>x.action==='send').length,1);
    await page.reload();
    await page.waitForFunction(()=>document.querySelector('#availability').textContent.includes('已连接'));
    assert.equal(await preview.isDisabled(),true);
    assert.equal(seen.filter(x=>x.action==='send').length,1,'重载不得自动发消息');
    await draft.fill('相同正文也可能是下一条真实消息');
    await send.click();
    await page.waitForFunction(()=>document.querySelector('#followUp').value==='');
    assert.equal(await preview.isEnabled(),true);
    assert.equal(seen.filter(x=>x.action==='send')[1].operationId,seen.filter(x=>x.action==='send')[0].operationId);
    await draft.fill('相同正文也可能是下一条真实消息');
    await send.click();
    await page.waitForFunction(()=>document.querySelector('#followUp').value==='');
    const sends=seen.filter(x=>x.action==='send');
    assert.equal(sends.length,3);
    assert.ok(sends.every(command=>command.expectedSegmentId==='fixture-segment'));
    assert.notEqual(sends[2].operationId,sends[1].operationId,'成功后重复正文是新消息，不按字符串去重');
    await page.goto(baseUrl+'/native-handoff.html?spaceId=personal&threadId=other-logical');
    await page.waitForFunction(()=>document.querySelector('#availability').textContent.includes('已连接'));
    assert.equal(await page.locator('#continuePanel').isVisible(),false);
  } finally {
    releaseSend();
    if(browser)await browser.close();
    if(app)await app.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
});
