'use strict';
const {panelFocus}=require('./fixtures/panel-focus.cjs');
// Actual desktop renderer with isolated, deterministic chat and session APIs.
// No stored credentials, local conversations, provider requests or native IPC.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const out=process.env.OPENBOT_UI_EVIDENCE;
assert(out&&path.isAbsolute(out));
fs.mkdirSync(out,{recursive:true,mode:0o700});
const checks=[],errors=[],net=[],samples=[];
let browser,page,prefix;
function verify(name,ok,detail){
  assert.ok(ok,prefix+' '+name+' '+(detail?JSON.stringify(detail).slice(0,700):''));
  checks.push(prefix+' '+name);console.log('PASS',prefix,name);
}
async function inspect(label,selector,min=24){
  const metrics=await page.evaluate(async sel=>{
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
    const host=document.querySelector(sel);
    const r=host.getBoundingClientRect();
    // CSS can resolve a color to rgb(), color(srgb ...) or a system color.
    // Read the browser's conversion to sRGB and composite flat layers in order.
    const paint=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
    function rgba(color){
      paint.clearRect(0,0,1,1);
      paint.fillStyle=color;paint.fillRect(0,0,1,1);
      return [...paint.getImageData(0,0,1,1).data];
    }
    function ratio(n,css){
      const composite=(below,above)=>below.map((v,i)=>v+(above[i]-v)*above[3]/255);
      const backgrounds=[];
      for(let el=n;el;el=el.parentElement){
        const style=getComputedStyle(el);
        if(style.backgroundImage!=='none'||style.opacity!=='1')return null;
        const c=rgba(style.backgroundColor);backgrounds.unshift(c);
        if(c[3]===255)break;
      }
      const bg=backgrounds.reduce(composite,[255,255,255]);
      const fg=composite(bg,rgba(css.color));
      const l=c=>c.reduce((v,x,i)=>{
        const y=x/255;
        return v+[.2126,.7152,.0722][i]*(y<=.04045?y/12.92:((y+.055)/1.055)**2.4);
      },.05);
      return Math.max(l(bg),l(fg))/Math.min(l(bg),l(fg));
    }
    const controls=Array.from(host.querySelectorAll('button,summary,textarea,input')).map(n=>{
      if(host.scrollHeight>host.clientHeight+1)n.scrollIntoView({block:'nearest',behavior:'instant'});
      let b=n.getBoundingClientRect();
      if(!b.height||!b.width)return null;
      const hit=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
      const css=getComputedStyle(n);
      return {id:n.id||n.dataset.shAction||n.dataset.steerAction||n.textContent?.slice(0,19),
        h:Math.round(b.height),w:b.width,hit:n.contains(hit),blocked:hit?.id||hit?.className,
        inside:b.x>=-1&&b.y>=-1&&b.right<=innerWidth+1&&b.bottom<=innerHeight+1,
        outline:css.borderWidth,ordinary:n.tagName==='BUTTON',overflow:n.scrollWidth-n.clientWidth,
        ratio:ratio(n,css),fg:css.color,bg:css.backgroundColor,disabled:n.disabled};
    }).filter(Boolean);
    return {width:r.width,x:r.x,overflow:host.scrollWidth-host.clientWidth,controls};
  },selector);
  samples.push({prefix,label,...metrics});
  verify(label+' control sizes, hits, overflow and button borders',metrics.width>0&&metrics.overflow<=1&&
    metrics.controls.length>0&&metrics.controls.every(n=>n.h>=min&&n.w>=min&&n.hit&&n.inside&&n.overflow<=1&&
      (!n.ordinary||n.outline==='0px')),metrics);
  verify(label+' enabled text contrast at least 4.5',metrics.controls.every(n=>n.disabled||(Number.isFinite(n.ratio)&&n.ratio>=4.5)),
    metrics.controls.filter(n=>!n.disabled&&!(n.ratio>=4.5)));
  await page.screenshot({path:path.join(out,prefix+'-'+label+'.png'),animations:'disabled'});
}
async function run({language,width,colorScheme,touch}){
  prefix=language+'-'+width+'-'+colorScheme;
  const zh=language==='zh-CN',min=touch?44:24;
  page=await browser.newPage({viewport:{width,height:900},hasTouch:touch,locale:language,colorScheme});
  await denyRendererNetwork(page,net);
  await seed(page,{root:process.env.OPENBOT_UI_ROOT,language,errors,personalSession:true});
  const panel=page.locator('#ob-session-health-mount'),input=page.locator('#chat-input');
  const tray=page.locator('#ob-composer-steer-tray'),queue=page.locator('#chat-followups');
  const action=id=>panel.locator('[data-sh-action="'+id+'"]');
  const refresh=patch=>page.evaluate(async patch=>{
    Object.assign(window.__fixture.health,patch);
    await window.OpenBotSessionHealth.getController().refresh();
  },patch);
  const reveal=async()=>{
    await page.locator('#btn-more').click();
    const entry=page.locator('#menu-session-details');
    await entry.waitFor();
    verify('only one entrance in the menu',await entry.count()===1);
    if(touch)await entry.tap();else{await entry.focus();await page.keyboard.press('Enter');}
    await panel.waitFor();
  };
  await page.waitForFunction(()=>window.OpenBotSessionHealth?.getController()?.hasPersonalDetails());
  verify('routine health is not announced as a permanent warning',await panel.isHidden());
  await reveal();
  const bar=panel.locator('.ob-sh-bar');
  const focus=await bar.evaluate(panelFocus);
  verify('no full frame on usage, keyboard focus still visible',
    !focus.frame&&focus.focused&&(touch&&!focus.keyboard||focus.keyboard&&focus.local),focus);
  if(!touch){
    await page.emulateMedia({forcedColors:'active'});
    try{
      const mark=await bar.evaluate(panelFocus);
      verify('forced colors retain the local usage indicator',
        mark.forced&&mark.focused&&mark.keyboard&&mark.local&&!mark.frame,mark);
    }finally{ await page.emulateMedia({forcedColors:'none'}); }
  }
  verify('unreported usage never shows zero as a bill',/暂无用量数据|Usage not yet reported/.test(await panel.innerText()));
  await inspect('details','#ob-session-health-mount',min);
  await refresh({usageOverview:{rounds:14,uniqueRuns:14,unknownRuns:1,conflictingRuns:1,hasUnknownUsage:true,
    tokens:{input:12574,output:3012,total:15586}},usage:{accounting:{cost:{byCurrency:{USD:{amount:0.0041}}}}}});
  verify('reported cost and uncertainty both retained',/0\.0041/.test(await panel.innerText())&&
    /未知|unknown/i.test(await panel.innerText()));
  await inspect('long-receipt','#ob-session-health-mount',min);
  await action('toggle-advice').click();
  const question=action('advice-question');
  await question.fill(zh?'哪条决定需要交接？':'Which decision should I carry forward?');
  await question.focus();await question.evaluate(n=>n.setSelectionRange(2,5));
  const adviceField=await question.elementHandle();
  await refresh({});
  const sameEditor=await adviceField.evaluate(el=>el.isConnected&&el===document.activeElement);
  verify('updates preserve advice selection',await question.evaluate(n=>document.activeElement===n&&n.selectionStart===2&&n.selectionEnd===5));
  verify('personal advice does not duplicate the ordinary action bar',!await panel.locator('.ob-sh-bar').count());
  await inspect('advice','#ob-session-health-mount',min);
  await action('request-advice').click();
  await page.waitForFunction(()=>!!window.__fixture.finishAdvice);
  await page.evaluate(()=>window.__fixture.finishAdvice({ok:true,advice:{advisorBotId:'jarvis',text:'Report the open decision.'}}));
  await panel.locator('.ob-sh-excerpt').waitFor();
  await action('close-advice').click();
  verify('advice can be collapsed after receiving an answer',await panel.locator('.ob-sh-excerpt').isHidden());
  if(touch)await action('collapse-details').tap();
  else {
    const close=action('collapse-details'),rect=await close.boundingBox();
    await page.mouse.move(rect.x+rect.width/2, rect.y+rect.height/2);
    await page.mouse.down();
    try { await refresh({}); } finally { await page.mouse.up(); }
    verify('an unchanged usage receipt cannot swallow a pointer click on Hide',await panel.isHidden(),{sameEditor});
  }
  verify('duplicate receipts keep the advice editor mounted and focused',sameEditor);
  verify('keyboard returned to the conversation menu',await panel.isHidden()&&await page.evaluate(()=>document.activeElement?.id==='btn-more'));
  await refresh({compactionCount:3,level:'recommend',canHandoff:true});
  verify('recommendation appears without a menu action and cannot be silently collapsed',
    await action('handoff-new').isVisible()&&await action('collapse-details').count()===0);
  await inspect('warning','#ob-session-health-mount',min);
  await refresh({compactionCount:0,level:'ok',activeHandoff:{status:'prepared',id:'mine'}});
  verify('unfinished handoff keeps both recovery actions',await action('handoff-recover').isVisible()&&await action('handoff-cancel').isVisible());
  await inspect('recovery','#ob-session-health-mount',min);
  await refresh({activeHandoff:null});
  verify('resolved handoff no longer occupies the conversation',await panel.isHidden());
  await input.fill(zh?'先整理这份会话。':'Summarize this conversation.');
  await input.press('Enter');
  await page.waitForFunction(()=>window.__fixture.chats.length===1);
  await page.locator('#btn-send.stop').waitFor();
  verify('empty draft has Stop and no empty controls',await tray.isHidden());
  const draft=zh?'补充说明项目的边界与待办。':'Include scope and remaining work.';
  await input.fill(draft);
  const stop=tray.locator('[data-steer-action="stop"]');
  await stop.waitFor();
  await inspect('draft','#ob-composer-steer-tray',min);
  await stop.hover();
  verify('hover stays borderless',await stop.evaluate(n=>getComputedStyle(n).borderWidth==='0px'));
  await input.press('Enter');
  await queue.locator('summary').waitFor();
  await queue.locator('summary').click();
  await inspect('queued','#chat-followups',min);
  verify('only one copy of the pending text',await page.getByText(draft,{exact:true}).count()===1);
  const edit=()=>queue.getByRole('button',{name:zh?'编辑':'Edit',exact:true}).click();
  const withdraw=()=>queue.getByRole('button',{name:zh?'撤回到草稿':'Return to draft',exact:true}).click();
  await edit();await queue.locator('textarea').fill(draft+' #1');
  await inspect('editing','#chat-followups',min);
  const retained=await queue.locator('textarea').evaluate(editor=>{
    const fx=window.__fixture, first=fx.queue[0], botId=first.botId;
    const report=items=>fx.notifyQueue({ok:true,botId,items:structuredClone(items)});
    editor.focus();editor.setSelectionRange(1,3);
    const expected=editor.value;
    const stillHere=()=>editor.isConnected&&document.activeElement===editor&&
      editor.value===expected&&editor.selectionStart===1&&editor.selectionEnd===3;
    const sibling={...first,id:'sibling',text:'Unrelated message'};
    report([sibling,first]);
    const added=stillHere()&&editor.parentElement.previousElementSibling?.innerText.includes(sibling.text);
    report([{...first,afterStreamId:'next-parent'}]);
    return {added:!!added,removed:stillHere()&&editor.parentElement.previousElementSibling===null};
  });
  verify('other queued messages preserve current edit, focus and selection',
    retained.added&&retained.removed,retained);
  const switchBack=async busy=>{
    const select=async id=>{
      await page.locator('#bot-list .bot-item[data-id="'+id+'"] .bot-select').click();
      await page.waitForFunction(value=>window.__fixture.state.activeId===value,id);
    };
    await select('ui_other');
    verify('the other Bot never sees a '+(busy?'pending':'local')+' queue edit',
      await queue.isHidden()&&!await queue.locator('textarea').count()&&!await input.inputValue());
    await select('ui_bot');
    await queue.locator('summary').click();
    const field=queue.locator('textarea');
    await field.waitFor();
    verify('return preserves the '+(busy?'pending':'local')+' edit and never commits it automatically',
      await field.inputValue()===draft+' #1'&&await field.evaluate(el=>el.readOnly)===busy&&
      await page.evaluate(()=>window.__fixture.queue.length===1&&!window.__fixture.events.some(e=>e.action==='edit')));
  };
  if(width===1300)await switchBack(false);
  await page.evaluate(()=>window.__fixture.rejectRemove=true);
  await withdraw();
  await queue.locator('button:enabled').last().waitFor();
  verify('failed withdrawal keeps the real queued item and does not duplicate it into chat',
    await page.evaluate(()=>window.__fixture.queue.length===1)&&!await input.inputValue());
  await page.evaluate(()=>{window.__fixture.rejectRemove=false;window.__fixture.holdRemove=true;});
  await withdraw();
  await page.waitForFunction(()=>typeof window.__fixture.resolveRemoval==='function');
  verify('in-flight withdrawal cannot race another edit or approval',
    await queue.locator('textarea').evaluate(n=>n.readOnly)&&
    await queue.locator('button:enabled').count()===0);
  if(width===1300)await switchBack(true);
  await input.fill(draft+' #2');
  await page.evaluate(()=>window.__fixture.resolveRemoval());
  await queue.waitFor({state:'hidden'});
  verify('late withdrawal cannot overwrite an unrelated draft',await input.inputValue()===draft+' #2');
  await input.fill('');
  await page.locator('#chat-primary-inbox-recover').click();
  verify('original withdrawn edit recoverable after intervening input',await input.inputValue()===draft+' #1');
  if(touch)await stop.tap();else{await stop.focus();await page.keyboard.press('Enter');}
  await page.waitForFunction(()=>window.__fixture.stops.length===1);
  await tray.waitFor({state:'hidden'});
  verify('Stop owns the current run and never sends or loses the draft',await input.inputValue()===draft+' #1'&&
    await page.evaluate(()=>{const f=window.__fixture;return f.stops[0]===f.chats[0].streamId&&f.chats.length===1&&
      !f.corrections.length&&!f.queue.length&&!f.approvals.length&&f.advice.length===1;}));
  await page.close();page=null;
}
(async()=>{
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
  for(const variant of [
    {language:'zh-CN',width:1300,colorScheme:'light',touch:false},
    {language:'en',width:390,colorScheme:'dark',touch:true},
    {language:'zh-CN',width:390,colorScheme:'light',touch:true},
    {language:'en',width:1024,colorScheme:'dark',touch:false}
  ])await run(variant);
  verify('no renderer errors or external requests',!errors.length&&!net.length,{errors,net});
})().catch(async error=>{
  console.error(error.message.slice(0,8192),error.stack.split('\n').filter(x=>x.includes('personal-session-details')).slice(0,2),errors);
  process.exitCode=1;
  if(page&&!page.isClosed())await page.screenshot({path:path.join(out,'failure.png'),animations:'disabled'}).catch(()=>{});
}).finally(async()=>{
  fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({checks,samples,errors,net,pass:!process.exitCode},null,2));
  await browser?.close();
});
