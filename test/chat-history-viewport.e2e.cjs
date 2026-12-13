'use strict';
// Chat history is navigation, not a permanent blank margin on small screens.
// Exercise real channel updates and keyboard navigation in the local renderer.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core');
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const out=process.env.OPENBOT_UI_EVIDENCE;
assert(out&&path.isAbsolute(out));fs.mkdirSync(out,{recursive:true,mode:0o700});
const checks=[],errors=[],net=[],sizes=[];
function verify(name,ok,actual) {
  assert(ok,name+' '+JSON.stringify(actual||{}));
  checks.push(name);console.log('PASS',name);
}
const settle=page=>page.evaluate(async()=>{
  for(let i=0;i<5;i++) await new Promise(r=>requestAnimationFrame(r));
});
async function view(page){
  await settle(page);
  const values=await page.evaluate(()=>{
    const box=document.getElementById('messages'),rail=document.getElementById('chat-history-rail');
    const b=box.getBoundingClientRect(),r=rail.getBoundingClientRect(),s=getComputedStyle(box);
    return {width:innerWidth,chat:b.width,overflow:box.scrollHeight-box.clientHeight,
      top:box.scrollTop,x:box.scrollWidth-box.clientWidth,left:parseFloat(s.paddingLeft),right:parseFloat(s.paddingRight),
      gap:r.width,rail:!rail.hidden&&r.width>0,count:rail.querySelectorAll('button').length,
      side:r.left-b.left<b.right-r.right?'left':'right',
      inside:r.left>=b.left-1&&r.right<=b.right+1&&r.top>=b.top-1&&r.bottom<=b.bottom+1,
      entries:rail.querySelectorAll('button[tabindex="0"]').length};
  });
  sizes.push(values);return values;
}
function makeTurns(n,en) {
  return Array.from({length:n},(_,i)=>[
    {id:'ask-'+i,role:'user',text:en?'Step '+(i+1)+'?':'第 '+(i+1)+' 步呢？',ts:1700000000000+2*i},
    {id:'answer-'+i,role:'bot',text:en?'Check the draft.':'核对草稿。',ts:1700000000001+2*i}
  ]).flat();
}
async function scenario(browser,width,en,side) {
  const language=en?'en':'zh-CN';
  const page=await browser.newPage({viewport:{width,height:876},locale:language,hasTouch:width<600,
    colorScheme:en?'dark':'light',reducedMotion:'reduce'});
  page.setDefaultTimeout(6500);
  const id=language+'-'+width+'-'+side;
  const snap=suffix=>page.screenshot({path:path.join(out,id+'-'+suffix+'.png'),animations:'disabled'});
  await denyRendererNetwork(page,net);
  const update=async n=>{
    await page.evaluate(messages=>{
      const fx=window.__fixture,next=structuredClone(fx.state);next.bots[0].messages=messages;fx.stateChanged(next);
    },makeTurns(n,en));
    await page.waitForFunction(n=>document.querySelectorAll('#messages > .msg.user').length===n,n);
  };
  try {
    await seed(page,{errors,language,initialMessages:makeTurns(2,en)});
    await page.evaluate(side=>{
      const setting=document.getElementById('s-history-side');
      setting.value=side;setting.dispatchEvent(new Event('change',{bubbles:true}));
    },side);
    const initial=await view(page);
    await snap('short');
    verify(id+' two complete turns fit the screen',initial.overflow<=1&&initial.x<=1&&initial.count===2,initial);
    if(width<600)verify(id+' short chats use the available reading width',
      !initial.rail&&Math.abs(initial.left-initial.right)<=2&&initial.left+initial.right<=42,initial);
    await update(24);
    const long=await view(page);
    verify(id+' long history preserves the chosen side and one Tab stop',
      long.overflow>0&&long.x<=1&&long.count===24&&long.rail&&long.side===side&&long.inside&&long.entries===1,long);
    if(width<600) {
      // Changing the reading position must not cause another no-gutter
      // measurement of every question. Observe scroll-only frames separately.
      const result=await page.evaluate(async()=>{
        const surface=document.getElementById('chat-history-surface');
        const box=document.getElementById('messages');
        const changes=[];
        const watch=new MutationObserver(records=>changes.push(...records.map(r=>r.attributeName)));
        const frame=()=>new Promise(r=>requestAnimationFrame(r));
        box.dispatchEvent(new WheelEvent('wheel',{deltaY:-180}));
        // The first motion reveals Back to latest and deliberately reserves
        // 44px for it. Measure subsequent motion with that layout stable.
        box.scrollTop-=80;
        for(let frameNo=0;frameNo<6;frameNo++) await frame();
        const latest=document.getElementById('chat-history-latest');
        const height=box.clientHeight;
        watch.observe(surface,{attributes:true,attributeFilter:['data-history-rail-measuring']});
        const start=box.scrollTop;
        for(let i=1;i<=6;i++){
          box.scrollTop=start-30*i;
          await frame();await frame();
        }
        watch.disconnect();
        return {measures:changes.length,travel:start-box.scrollTop,samePane:box.clientHeight===height&&!latest.hidden};
      });
      verify(id+' scroll does not lay out the rail again',result.samePane&&result.measures===0&&result.travel>140,result);
      // With the rail visible, wrapping changes as the row for Back to latest
      // disappears. Returning manually must remain stable after that resize.
      const position=await page.locator('#messages').boundingBox();
      await page.mouse.move(position.x+position.width/2,position.y+position.height/2);
      await page.mouse.wheel(0,2400);
      await page.waitForFunction(()=>document.getElementById('chat-history-latest').hidden);
      await settle(page);
      const end=await view(page);
      verify(id+' manual scrolling reaches the last reply and stays there',
        Math.abs(end.top-end.overflow)<=2&&await page.locator('#chat-history-latest').isHidden(),end);
    }
    const active=page.locator('#chat-history-rail button[tabindex="0"]');
    await active.focus();
    await page.keyboard.press('Home');
    const rail=page.locator('#chat-history-rail');
    verify(id+' keyboard reaches first question',
      await rail.evaluate(el=>el.contains(document.activeElement)&&document.activeElement.dataset.questionIndex==='0'));
    await page.keyboard.press('Enter');
    const first=await view(page);
    verify(id+' rail moves the reading position without sending a message',
      first.top<60&&await page.evaluate(()=>document.activeElement?.matches('#messages .msg.user[data-question-index="0"]')&&
        window.__fixture.dispatches.length===0),first);
    await snap('first');
    const latest=page.locator('#chat-history-latest');
    await latest.click();
    const last=await view(page);
    verify(id+' return to latest restores the composer',Math.abs(last.top-last.overflow)<=2&&
      await page.locator('#chat-input').evaluate(input=>input===document.activeElement),last);
    await update(2);
    const shorter=await view(page);
    verify(id+' a shorter history reclaims its original space',shorter.overflow<=1&&shorter.rail===initial.rail&&
      shorter.left===initial.left&&shorter.right===initial.right,shorter);
    if(width<600) {
      await page.setViewportSize({width,height:440});
      const small=await view(page);
      verify(id+' less vertical room keeps overflow navigable',small.overflow>12&&small.rail&&small.count===2,small);
      await page.setViewportSize({width,height:876});
      const restored=await view(page);
      verify(id+' expanding the window releases the gutter again',restored.overflow<=1&&!restored.rail,restored);
    }
    if(width<600){
      // Images and expandable cards can grow without a new host state.
      const response=page.locator('#messages > .msg.bot .msg-body').first();
      await response.evaluate(el=>{
        const card=document.createElement('div');card.dataset.fixtureCard='true';
        card.style.height='905px';card.textContent='Preview';el.appendChild(card);
      });
      await page.waitForFunction(()=>document.querySelector('[data-fixture-card]')?.offsetHeight===905);
      await rail.waitFor({state:'visible'});
      const expanded=await view(page);
      await response.locator('[data-fixture-card]').evaluate(el=>el.remove());
      await rail.waitFor({state:'hidden'});
      const collapsed=await view(page);
      verify(id+' rail follows content changes without a new message',
        expanded.overflow>0&&expanded.count===2&&expanded.side===side&&collapsed.overflow<=1&&!collapsed.rail,collapsed);
    }
    await update(1);
    const one=await view(page);
    verify(id+' single turn has no empty navigation',!one.rail&&one.count===1,one);
    await update(0);
    const empty=await view(page);
    verify(id+' empty chat has no stale jump targets',!empty.rail&&empty.count===0,empty);
  } finally { await page.close(); }
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_TEST_CHROMIUM});
  try {
    for(const args of [[320,false,'left'],[390,true,'right'],[980,false,'right'],[1357,true,'left']])await scenario(browser,...args);
    verify('No external requests or renderer errors',!net.length&&!errors.length);
  } finally{
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({checks,errors,net,sizes},null,2)+'\n');
    await browser.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
