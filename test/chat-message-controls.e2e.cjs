'use strict';
// Actual chat markup with in-memory messages, clipboard and host. No OS clipboard,
// model, persistent data or external endpoints are used by this test.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const {chromium} = require('playwright-core');
const {seed,denyRendererNetwork} = require('./settings-renderer-fixture.cjs');
const out=process.env.OPENBOT_UI_EVIDENCE;
assert(out&&path.isAbsolute(out));
fs.mkdirSync(out,{recursive:true,mode:0o700});
const checks=[],errors=[],net=[],measurements=[];
function pass(name,condition,details) {
  assert(condition, name+(details?' '+JSON.stringify(details):''));
  checks.push(name);console.log('PASS',name);
}
const frames=page=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
async function inspect(page, index, touch) {
  return page.evaluate(({index,touch})=>{
    const chat=document.getElementById('messages');
    const bubble=chat.querySelector('[data-chat-index="'+index+'"]');
    const actions=bubble.querySelector('.chat-message-actions');
    const pane=chat.getBoundingClientRect();
    const visible=node=>node.getClientRects().length && getComputedStyle(node).visibility!=='hidden' && Number(getComputedStyle(node).opacity)>0;
    const rects=[];
    const overlaps=[];
    const cursor=document.createTreeWalker(chat,NodeFilter.SHOW_TEXT);
    while(cursor.nextNode()){
      const el=cursor.currentNode.parentElement;
      if (!cursor.currentNode.data.trim()||el.closest('.chat-message-actions,script,style,[hidden]')||!visible(el)) continue;
      // Chromium can return text rectangles for the unpainted contents of a
      // closed details element. Its summary is always part of the live layout.
      if(el.closest('details:not([open])')&&!el.closest('summary'))continue;
      const range=document.createRange();range.selectNodeContents(cursor.currentNode);
      for(const r of range.getClientRects())rects.push({top:r.top,left:r.left,right:r.right,bottom:r.bottom,
        width:r.width,height:r.height,tag:el.tagName,role:el.className?.toString().slice(0,42),
        painted:el.checkVisibility?el.checkVisibility({opacityProperty:true,visibilityProperty:true,contentVisibilityAuto:true}):true});
    }
    const metrics=[...actions.querySelectorAll('button:not([role="menuitem"])')].filter(visible).map(node=>{
      const r=node.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      const collisions=rects.filter(t=>t.width>1&&t.height>1&&r.top<t.bottom-1&&r.left<t.right-1&&r.bottom>t.top+1&&r.right>t.left+1);
      for(const item of collisions)overlaps.push({action:node.dataset.chatAction,area:item});
      return {action:node.dataset.chatAction,w:r.width,h:r.height,hit:node.contains(hit),
        inPane:r.left>=pane.left-1&&r.right<=pane.right+1&&r.top>=pane.top-1&&r.bottom<=pane.bottom+1,
        separated:collisions.length===0,
        named:!!(node.getAttribute('aria-label')||node.innerText.trim()),
        target:r.width>=(touch?44:24)&&r.height>=(touch?44:24)};
    });
    return {index,overlaps,visible:visible(actions),noScrollX:chat.scrollWidth<=chat.clientWidth+1,metrics};
  },{index,touch});
}
async function scenario(browser,language,width,touch) {
  const dark=language==='en', id=language+'-'+width+(touch?'-touch':'-mouse');
  const page=await browser.newPage({locale:language,colorScheme:dark?'dark':'light',hasTouch:touch,
    viewport:{width,height:844},reducedMotion:'reduce'});
  page.setDefaultTimeout(6500);
  try {
    await denyRendererNetwork(page,net);
    await page.addInitScript(()=>{
      window.__copied=[];
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.__copied.push(text);}}});
    });
    const first=dark?'OK':'好';
    const answer=dark?'I found our notes from last time.':'我找到了上次的讨论记录。';
    const last=dark?'Ask Moss to review the sign-in steps.':'请墨墨核对登录流程。';
    const initialMessages=[
      {id:'short',role:'user',text:first,ts:Date.now()-4000},
      {id:'answer',role:'bot',text:answer,requestId:'fixture-42',ts:Date.now()-3000},
      {id:'request',role:'user',text:last,ts:Date.now()-2000},
      {id:'offline',role:'error',error:true,errorSourceMessageId:'request',errorCode:'CODEX_SETTINGS_UNAVAILABLE',
        text:dark?'Task not sent.':'任务未发送。',ts:Date.now()-1000}
    ];
    await seed(page,{errors,language,initialMessages});
    const messages=page.locator('#messages');
    await messages.locator('.msg.error').waitFor();
    await page.evaluate(()=>document.fonts.ready.then(()=>true));
    await frames(page);
    const bubble=index=>messages.locator('.msg[data-chat-index="'+index+'"]');
    const shot=label=>page.screenshot({path:path.join(out,id+'-'+label+'.png'),animations:'disabled'});
    // Scroll the real surface first. A programmatic scroll alone is treated
    // as a layout change while the conversation is following its last reply.
    const scrollTo=async (msg)=>{
      const rect=await messages.boundingBox();
      await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
      await page.mouse.wheel(0,-70);
      await frames(page);
      await msg.evaluate(node=>node.scrollIntoView({block:'center',behavior:'instant'}));
      await frames(page);
    };
    await scrollTo(bubble(0));
    await frames(page);
    await shot('rest');
    for(const i of [0,1,2,3]){
      const msg=bubble(i);
      await scrollTo(msg);
      if(!touch)await msg.hover();
      await frames(page);
      if(i===1)await shot('answer');
      if(i<3)pass(id+' message '+i+' body stays free of action labels',
        (await msg.locator('.msg-body').textContent()).trim()===initialMessages[i].text&&
        !(await msg.locator('.msg-body .chat-message-actions').count()));
      const observed=await inspect(page,i,touch);
      measurements.push({id,...observed});
      if(!touch&&i===0)pass(id+' desktop still offers one-click copy, context and sharing',
        ['quick-copy','add-to-context','share-to-bot'].every(action=>observed.metrics.some(m=>m.action===action&&m.hit&&m.target)),observed);
      pass(id+' message '+i+' actions fit and do not cover text',observed.visible&&observed.noScrollX&&
        observed.metrics.some(m=>m.action==='toggle')&&observed.metrics.every(m=>m.named&&m.target&&m.hit&&m.inPane&&m.separated),observed);
    }
    const click=async item=>touch?item.tap():item.click();
    const menuOf=msg=>msg.locator('.chat-message-menu');
    const toggleOf=msg=>msg.locator('[data-chat-action="toggle"]');
    const error=bubble(3);
    const summary=error.locator('details.msg-guidance-detail > summary');
    await click(summary);
    await scrollTo(error);
    if(!touch)await error.hover();
    // A long error can be taller than the viewport with details expanded.
    // Verify its actual control after scrolling it into the reading area.
    const errorMore=toggleOf(error);
    await errorMore.scrollIntoViewIfNeeded();
    // The Back to latest button disappears on reaching the end. A second
    // layout must not push the last action back behind the composer.
    for(let n=0;n<4;n++)await frames(page);
    const details=await inspect(page,3,touch);
    await shot('details');
    measurements.push({id,expanded:true,...details});
    pass(id+' expanded technical details stay readable and offer no duplicate send',
      await error.locator('details[open]').count()===1&&await error.locator('[data-chat-action="retry"]').count()===0&&
      await error.locator('[data-smart-route-action="edit-request"]').count()===1&&
      details.visible&&details.metrics.length>0&&details.metrics.every(m=>m.separated&&m.target&&m.hit&&m.inPane),details);
    await click(summary);
    await frames(page);
    for(const i of [0,1,3]){
      const msg=bubble(i),button=toggleOf(msg),menu=menuOf(msg);
      await scrollTo(msg);
      if(!touch)await msg.hover();
      await click(button);
      await menu.waitFor({state:'visible'});await frames(page);
      const geometry=await menu.evaluate((el,touch)=>{
        const pane=document.getElementById('messages').getBoundingClientRect(),r=el.getBoundingClientRect();
        const items=[...el.querySelectorAll('[role="menuitem"]')];
        // Adjacent message controls used to paint on top of an open menu,
        // intercepting taps even when the menu's rectangle was correct.
        const accessible=items.filter(item=>{
          const b=item.getBoundingClientRect();
          return b.top>=r.top&&b.bottom<=r.bottom;
        });
        const exposed=accessible.length>0&&accessible.every(item=>{
          const b=item.getBoundingClientRect();
          return [0.2,0.5,0.8].every(x=>[0.2,0.5,0.8].every(y=>
            item.contains(document.elementFromPoint(b.x+x*b.width,b.y+y*b.height))));
        });
        return {left:r.left-pane.left,right:pane.right-r.right,top:r.top-pane.top,bottom:pane.bottom-r.bottom,exposed,
          noOverflow:el.scrollWidth<=el.clientWidth+1,labels:items.every(n=>!!(n.textContent.trim()||n.getAttribute('aria-label'))),
          size:items.every(n=>n.getBoundingClientRect().height>=(touch?44:24)),actions:items.map(n=>n.dataset.chatAction)};
      },touch);
      pass(id+' menu '+i+' is inside chat with usable targets',
        ['left','right','top','bottom'].every(k=>geometry[k]>=-1)&&geometry.noOverflow&&geometry.exposed&&geometry.labels&&geometry.size&&
        ['copy','copy-turn','copy-thread','menu-add-context','menu-share-bot','share-thread-bot'].every(k=>geometry.actions.includes(k)),geometry);
      if(i===1)await shot('menu');
      await page.keyboard.press('End');
      const end=await menu.evaluate(el=>el.querySelector('[role="menuitem"]:last-child')===document.activeElement);
      await page.keyboard.press('Home');
      const home=await menu.evaluate(el=>el.querySelector('[role="menuitem"]')===document.activeElement);
      await page.keyboard.press('Escape');
      pass(id+' menu '+i+' keyboard navigation and focus return',end&&home&&await menu.isHidden()&&
        await button.evaluate(b=>b===document.activeElement&&b.getAttribute('aria-expanded')==='false'));
    }
    const msg=bubble(1);
    await scrollTo(msg);
    if(!touch)await msg.hover();
    const copy=msg.locator('[data-chat-action="quick-copy"]');
    if (await copy.isVisible()) await click(copy);
    else {
      await click(toggleOf(msg));
      await click(menuOf(msg).locator('[data-chat-action="copy"]'));
    }
    await toggleOf(msg).press('ArrowUp');
    await menuOf(msg).locator('[data-chat-action="copy-request-id"]').press('Enter');
    const copied=await page.evaluate(()=>window.__copied);
    pass(id+' copy respects message and request identity',copied.length===2&&copied[0]===answer&&copied[1]==='fixture-42',copied);
    const retry=bubble(2);
    await scrollTo(retry);
    await toggleOf(retry).press('ArrowDown');
    await menuOf(retry).locator('[data-chat-action="retry"]').press('Enter');
    pass(id+' editing a prior turn creates a draft only',await page.locator('#chat-input').inputValue()===last&&
      await page.evaluate(()=>!window.__fixture.dispatches.length&&window.__fixture.state.bots[0].messages.length===4));
  } finally { await page.close(); }
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_TEST_CHROMIUM});
  try {
    for(const args of [['zh-CN',320,true],['en',390,true],['zh-CN',420,true],['en',768,true],['zh-CN',1357,false],['en',980,false]])await scenario(browser,...args);
    pass('No external calls or renderer errors',!net.length&&!errors.length);
  } finally{
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({checks,errors,net,measurements},null,2)+'\n');
    await browser.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
