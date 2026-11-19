'use strict';
// Production renderer, synthetic desktop bridge, no OS input method or audible audio.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const root=path.resolve(__dirname,'..');
const evidence=process.env.OPENBOT_UI_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-reply-speech-'));
const executablePath=process.env.OPENBOT_TEST_CHROMIUM||path.join(os.homedir(),'Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const checks=[],errors=[];
let browser;
async function run(){
  fs.mkdirSync(evidence,{recursive:true});
  browser=await chromium.launch({headless:true,executablePath});
  const page=await browser.newPage({viewport:{width:1440,height:960},colorScheme:'light'});
  page.setDefaultTimeout(10000);
  async function read(index=0){await page.locator('.msg:has(.chat-message-speak)').nth(index).hover();await page.locator('.chat-message-speak').nth(index).click();}
  page.on('pageerror',e=>{errors.push(e.message);console.error('PAGE ERROR:',e.stack||e.message);});
  await page.route(/^https?:/,r=>r.abort());
  await page.addInitScript(()=>{
    const noop=()=>{};
    const mkBot=(id,name,messages)=>({id,name,messages,avatar:'pal-sprout',color:'#5b8cff',model:'fixture',channels:{},memory:{profile:'',journal:[]}});
    const f=window.__speechFixture={speakCalls:[],stopCalls:0,chats:[],copied:[],status:{available:true,state:'idle',revision:0,ownerId:null,messageKey:null}};
    f.state={activeId:'voice-review',primaryBotId:'voice-review',view:'chat',botMode:'all',bots:[
      mkBot('voice-review','工作助手 / Project coordination assistant',[
        {id:'u1',role:'user',text:'请帮我整理今天的工作。',ts:1},
        {id:'b1',role:'bot',text:'今天先完成项目文档，再核对团队任务进度。\n需要我展开哪一项？',ts:2},
        {id:'b2',role:'bot',text:'第二条完整回复，用来验证朗读替换。',ts:3},
        {id:'err',role:'bot',text:'失败的任务不提供朗读入口',kind:'error',error:true,ts:4},
        {id:'halt',role:'bot',text:'中断片段不提供朗读入口',stopped:true,ts:5}]),
      mkBot('beta','另一位助手',[{id:'other',role:'bot',text:'这是另一个 BOT 的回复。',ts:1}])],shared:{files:[],skills:[]}};
    f.emit=(state,extra={})=>{f.status={...f.status,...extra,state,revision:f.status.revision+1};if(f.speechChanged)f.speechChanged({...f.status});};
    f.finish=text=>{const req=f.chats.at(-1);f.onDone({streamId:req.streamId,botId:req.botId,text,messageId:'reply-'+f.chats.length});};
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>f.copied.push(text)}});
    window.grokbot={superbotStatus:async()=>({enabled:false}),isDesktop:true,platform:'darwin',uiLanguage:new URLSearchParams(location.search).get('uiLanguage')||'zh-CN',loadState:async()=>structuredClone(f.state),
      saveState:async next=>{f.state=structuredClone(next);return{ok:true};},
      info:async()=>({version:'0.14.4'}),getConfig:async()=>({hasKey:true,model:'fixture',profiles:[]}),channelStatus:async()=>({}),
      listTasks:async()=>({ok:true,tasks:[]}),listAgents:async()=>({ok:true,agents:[]}),
      onDelta:cb=>f.onDelta=cb,onDone:cb=>f.onDone=cb,onError:noop,onStatus:noop,onChannelStatus:noop,onChannelMessage:noop,onTaskUpdate:noop,
      chat:async req=>{f.chats.push(req);return{ok:true};},
      replySpeechStatus:async()=>({ok:true,status:{...f.status}}),
      onReplySpeechChanged:cb=>{f.speechChanged=cb;return()=>{f.speechChanged=null;};},
      speakReply:async input=>{
        f.speakCalls.push(input);
        const bot=f.state.bots.find(b=>b.id===input.botId),m=bot&&bot.messages[input.index];
        if(!m||m.text!==input.expectedText||f.state.activeId!==input.botId)throw Error('stale speech fixture');
        f.emit('speaking',{ownerId:input.botId,messageKey:[input.botId,input.index,input.messageId].join(':')});
        return{ok:true,status:{...f.status}};
      },
      stopReplySpeech:async()=>{f.stopCalls++;f.emit('idle',{ownerId:null,messageKey:null});return{ok:true,status:{...f.status}};}
    };
  });
  await page.goto(pathToFileURL(path.join(root,'renderer/index.html')).href);
  await page.locator('.chat-message-speak').first().waitFor();
  assert.equal(await page.locator('.chat-message-speak').count(),2);
  assert.equal(await page.locator('.msg.user .chat-message-speak').count(),0);
  assert.equal(await page.locator('#reply-speech-mount').isVisible(),false);
  assert.equal(await page.evaluate(()=>__speechFixture.speakCalls.length),0);
  checks.push('Only completed BOT replies offer read aloud; no autoplay or idle gap');

  const input=page.locator('#chat-input');
  await input.focus();
  await input.evaluate(el=>{
    el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
    el.value='微信输入法的语音转文字';
    el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertCompositionText',data:el.value,isComposing:true}));
    el.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'Enter',keyCode:229,isComposing:true}));
  });
  assert.equal(await page.evaluate(()=>__speechFixture.chats.length),0);
  await input.evaluate(el=>{
    el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:el.value}));
    el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:el.value}));
    el.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'Enter'}));
  });
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.equal(await page.evaluate(()=>__speechFixture.chats.length),0);
  assert.equal(await input.inputValue(),'微信输入法的语音转文字');
  await input.press('Enter');
  await page.waitForFunction(()=>__speechFixture.chats.length===1);
  assert.equal(await page.locator('.msg.user').last().textContent().then(s=>s.includes('微信输入法的语音转文字')),true);
  await page.evaluate(()=>{const r=__speechFixture.chats[0];__speechFixture.onDelta({streamId:r.streamId,botId:r.botId,text:'正在生成'});});
  assert.equal(await page.locator('.msg.streaming .chat-message-speak').count(),0);
  await page.evaluate(()=>__speechFixture.finish('收到你的文字。我会先整理文档，再核对任务。'));
  await page.waitForFunction(()=>document.querySelectorAll('.chat-message-speak').length===3);
  assert.equal(await page.evaluate(()=>__speechFixture.speakCalls.length),0);
  checks.push('IME composition and commit do not send; explicit Enter sends once through original BOT path; streamed text is not playable');

  await input.fill('第二段听写只保留在输入框');
  await input.press('Shift+Enter');
  assert.equal(await page.evaluate(()=>__speechFixture.chats.length),1);
  await page.locator('#bot-list [data-id="beta"] .bot-select').click();
  await page.locator('#bot-list [data-id="voice-review"] .bot-select').click();
  assert.equal(await input.inputValue(),'第二段听写只保留在输入框\n');
  checks.push('Direct text insertion stays unsent; Shift+Enter and per-BOT draft restoration remain intact');

  await page.locator('.msg.bot').filter({hasText:'今天先完成项目文档'}).hover();
  await read();
  await page.locator('.reply-speech-stop').waitFor();
  await page.mouse.move(1,1);
  assert.equal(await page.locator('.reply-speech-stop:visible').count(),1);
  const sent=await page.evaluate(()=>__speechFixture.speakCalls[0]);
  assert.equal(sent.expectedText,'今天先完成项目文档，再核对团队任务进度。\n需要我展开哪一项？');
  assert.equal(sent.messageId,'b1');
  await page.screenshot({path:path.join(evidence,'light-1440-playing.png')});
  await page.locator('.chat-message-speak').nth(1).focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>__speechFixture.speakCalls.length===2);
  assert.equal(await page.evaluate(()=>__speechFixture.status.messageKey),'voice-review:2:b2');
  await page.locator('.reply-speech-stop').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelector('#reply-speech-mount').hidden);
  assert.equal(await page.locator('.chat-message-speak').nth(1).evaluate(e=>e===document.activeElement), true,
    'Stopping returns keyboard focus to the exact reply being read');
  checks.push('Exact selected reply reaches speech; keyboard can replace it; Stop remains visible without hover and returns idle');

  await read();
  await page.locator('.reply-speech-stop').waitFor();
  await input.focus();await input.press('Escape');
  await page.waitForFunction(()=>document.querySelector('#reply-speech-mount').hidden);
  await read();
  await page.locator('.reply-speech-stop').waitFor();
  const stops=await page.evaluate(()=>__speechFixture.stopCalls);
  await page.locator('#bot-list [data-id="beta"] .bot-select').click();
  await page.waitForFunction(n=>__speechFixture.stopCalls>n,stops);
  assert.equal(await page.locator('#reply-speech-mount').isVisible(),false);
  checks.push('Composer Escape and BOT navigation stop playback');

  await page.locator('#bot-list [data-id="voice-review"] .bot-select').click();
  await read();
  await page.locator('.reply-speech-stop').waitFor();
  for(const width of [1440,980]){
    await page.setViewportSize({width,height:960});
    for(const colorScheme of ['light','dark']){
      await page.emulateMedia({colorScheme});
      await page.screenshot({path:path.join(evidence,colorScheme+'-'+width+'-playing.png')});
      const box=await page.locator('.reply-speech-stop').boundingBox();
      assert(box&&box.x>=0&&box.x+box.width<=width&&box.y+box.height<=960);
    }
  }
  await page.goto(pathToFileURL(path.join(root,'renderer/index.html')).href+'?uiLanguage=en');
  await read();
  await page.locator('.reply-speech-stop').waitFor();
  assert.equal(await page.locator('.reply-speech-stop').textContent(),'Stop playback');
  await page.screenshot({path:path.join(evidence,'dark-980-en-playing.png')});
  await page.evaluate(()=>__speechFixture.emit('stopping'));
  assert.equal(await page.locator('.reply-speech-stop').isDisabled(),true);
  await page.evaluate(()=>__speechFixture.emit('stopping',{errorCode:'speech-stop-timeout'}));
  assert.equal(await page.locator('.reply-speech-stop').isEnabled(),true);
  assert.equal(await page.locator('.reply-speech-stop').textContent(),'Retry stop');
  await page.screenshot({path:path.join(evidence,'dark-980-stop-unconfirmed.png')});
  await page.locator('.reply-speech-stop').click();
  await page.waitForFunction(()=>document.querySelector('#reply-speech-mount').hidden);
  await page.evaluate(()=>__speechFixture.emit('error',{errorCode:'speech-playback-failed'}));
  await page.locator('.reply-speech-dismiss').waitFor();
  assert.equal(await page.locator('.reply-speech-stop').isVisible(),false);
  await page.screenshot({path:path.join(evidence,'dark-980-error.png')});
  await page.locator('.reply-speech-dismiss').click();
  assert.equal(await page.locator('#reply-speech-mount').isVisible(),false);
  checks.push('1440/980 light/dark persistent stop fits; English and dismissible errors render');
  await page.reload();
  await page.locator('.chat-message-speak').first().waitFor();
  assert.equal(await page.evaluate(()=>__speechFixture.speakCalls.length),0);
  await page.locator('.msg.bot').filter({hasText:'今天先完成项目文档'}).hover();
  await page.screenshot({path:path.join(evidence,'dark-980-en-hover-idle.png')});
  await page.locator('.msg.bot [data-chat-action=toggle]').first().click();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.msg.bot [data-chat-action=toggle]').first().evaluate(el=>document.activeElement===el),true);
  await page.keyboard.press('ArrowDown');
  await page.locator('.msg.bot [data-chat-action=copy]').first().click();
  assert.equal(await page.evaluate(()=>__speechFixture.copied[0]),'今天先完成项目文档，再核对团队任务进度。\n需要我展开哪一项？');
  assert.deepEqual(errors,[]);
  checks.push('Reload never resumes speech; production renderer has no page errors');
  fs.writeFileSync(path.join(evidence,'ui-result.json'),JSON.stringify({checks,errors,scope:'Headless production renderer with synthetic IPC/audio/model. Does not prove physical WeChat IME, Electron IPC or audible Bluetooth output.'},null,2));
  console.log(JSON.stringify({ok:true,checks:checks.length,evidence}));
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();});
