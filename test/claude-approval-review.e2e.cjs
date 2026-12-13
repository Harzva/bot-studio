'use strict';
const {panelFocus}=require('./fixtures/panel-focus.cjs');
// Isolated renderer. The only approvals are simulated events captured by
// settings-renderer-fixture. No Claude binary, login, or provider call.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright-core');
const {seed,denyRendererNetwork} = require('./settings-renderer-fixture.cjs');
const {makeWorker, model} = require('./fixtures/claude-gateway.cjs');
const out = process.env.OPENBOT_UI_EVIDENCE;
assert(out && path.isAbsolute(out));
fs.mkdirSync(out, {recursive:true,mode:0o700});
const checks = [], errors = [], net = [], measurements = [], problems = [];
const verify = (name, ok) => {
  (ok ? checks : problems).push(name);
  console.log(ok ? 'PASS' : 'FAIL',name);
};
const stable = page => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
async function inspect(page, name) {
  await stable(page);
  const metrics=await page.evaluate(() => {
    const select = sel => document.querySelector('#messages .tool-approval-card.pending '+sel);
    const messages = document.getElementById('messages');
    const card=messages.querySelector('.tool-approval-card.pending');
    const rect = n => {
      if (!n) return null;
      const r=n.getBoundingClientRect();
      return {x:Math.round(r.x), y:Math.round(r.y), w:Math.round(r.width), h:Math.round(r.height),
        overflow:n.scrollWidth-n.clientWidth, scroll:n.scrollHeight-n.clientHeight, top:n.scrollTop};
    };
    const hit = el => {
      if(!el) return false;
      const r=el.getBoundingClientRect();
      return r.width>0 && r.height>0 && el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    };
    return {messages:rect(messages),card:rect(card),instruction:rect(select('.oca-instruction')),
      parties:rect(select('.oca-parties')),note:rect(select('.oca-note')),actions:rect(select('.tool-approval-actions')),
      visible:['.tool-approval-title','.oca-parties','.oca-note','[data-approval-allow]','[data-approval-deny]','[data-approval-stop]']
        .map(selector => [selector,hit(select(selector))])};
  });
  measurements.push({name,...metrics});
  await page.screenshot({path:path.join(out,name+'.png'),animations:'disabled'});
  verify(name+' approval fits the chat width', [metrics.messages,metrics.card,metrics.actions,metrics.instruction,metrics.parties,metrics.note]
    .filter(Boolean).every(r=>r.overflow<=1&&r.x>=-1&&r.x+r.w<=page.viewportSize().width+1));
  verify(name+' both edges of the approval are inside the chat viewport',
    metrics.card.y>=metrics.messages.y-1 && metrics.card.y+metrics.card.h<=metrics.messages.y+metrics.messages.h+1);
  verify(name+' allow, deny and stop all hit before scrolling',metrics.visible.slice(-3).every(([,ok])=>ok));
  return metrics;
}
async function headerInView(page, width) {
  await stable(page);
  const visible=await page.evaluate(()=>{
    const sample=selector=>{
      const el=document.querySelector(selector), r=el?.getBoundingClientRect();
      const hit=r&&document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
      return !!r && r.width>0 && r.height>0 && r.left>=-1 && r.right<=innerWidth+1 &&
        r.top>=-1 && r.bottom<=innerHeight+1 && el.contains(hit);
    };
    const missing=['#bot-header .hd-name','#llm-badge','#btn-more'].filter(selector=>!sample(selector));
    const switcher=document.getElementById('header-bot-switcher');
    const star=switcher?.querySelector('.bot-primary-corner')?.getBoundingClientRect();
    const clip=switcher?.getBoundingClientRect();
    if(!star || star.width<12 || star.height<12 || star.top<clip.top-0.5 || star.bottom>clip.bottom+0.5 ||
       star.left<clip.left-0.5 || star.right>clip.right+0.5) missing.push('main-bot-star');
    return missing;
  });
  if(visible.length)console.warn(width,visible);
  verify(width+' header, primary star, current model and menu are visible and unobstructed', !visible.length);
}
async function run(browser, spec) {
  const {name,width,height,language='zh-CN',dark=false,zoom=1,invalid=false,route=false}=spec;
  const en=language==='en';
  const page=await browser.newPage({viewport:{width,height},locale:language,colorScheme:dark?'dark':'light',
    hasTouch:width<600,reducedMotion:'reduce'});
  page.setDefaultTimeout(6500);
  try {
    await denyRendererNetwork(page,net);
    await seed(page,{errors,language,delegationFixture:{activeId:'ui_bot',primaryBotId:'ui_bot',tasks:[],
      bots:[{id:'ui_bot',name:'青禾',avatar:'pal-sprout'},makeWorker()]}});
    await page.waitForFunction(()=>typeof window.__fixture?.approval==='function');
    const pane=page.locator('#bot-right-pane');
    if(name==='narrow'){
      for (const w of [360,520,565,632,633,660,692,693,760,820,821,1080,1150,1170,1210,1357,1440,1920]) {
        await page.setViewportSize({width:w,height});
        await headerInView(page,w);
      }
      await page.setViewportSize({width:821,height});
      await pane.waitFor({state:'visible'});
      await page.setViewportSize({width:820,height});
      await pane.waitFor({state:'hidden'});
      await page.setViewportSize({width,height});
      await stable(page);
      await headerInView(page,width);
      verify('Implicit wide inspector no longer obstructs chat at 820 or 390',await pane.isHidden());
    }
    if(name==='route'){
      const more=page.locator('#btn-more');
      await more.tap();
      const menu=page.locator('#more-menu');
      verify('Both workspace sections stay accessible from the compact chat menu',
        await menu.locator('[data-compact-pane-entry][aria-controls="bot-right-pane"]').count()===2);
      await page.screenshot({path:path.join(out,'compact-menu.png'),animations:'disabled'});
      verify('Each compact menu action has a single aligned icon and readable name',
        await menu.locator('.more-item').evaluateAll(nodes=>nodes.filter(el=>el.getClientRects().length)
          .every(el=>el.querySelectorAll('svg').length===1 && el.innerText.trim().length>0)));
      await menu.locator('#compact-recent-projects').tap();
      const projects=page.locator('#recent-projects-menu');
      await projects.waitFor({state:'visible'});
      await page.screenshot({path:path.join(out,'projects.png'),animations:'disabled'});
      verify('Compact project list stays within the window',await projects.evaluate(n=>{
        const r=n.getBoundingClientRect();
        return r.x>=0 && r.right<=innerWidth+1 && r.bottom<=innerHeight+1 &&
          n.contains(document.elementFromPoint(r.x+12,r.y+12));
      }));
      await page.keyboard.press('Escape');
      await projects.waitFor({state:'hidden'});
      await more.tap();
      await menu.locator('#compact-organize').tap();
      await page.locator('#org-drawer').waitFor({state:'visible'});
      await page.screenshot({path:path.join(out,'hub.png'),animations:'disabled'});
      verify('Compact hub remains clear of the rail with a reachable close button',
        await page.locator('#org-drawer').evaluate(el=>{
          const r=el.getBoundingClientRect(), close=el.querySelector('#org-close'), c=close.getBoundingClientRect();
          return r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1&&
            el.contains(document.elementFromPoint(r.left+10,r.top+15))&&
            close.contains(document.elementFromPoint(c.left+c.width/2,c.top+c.height/2));
        }));
      await page.locator('#org-close').tap();
      await page.locator('#org-drawer').waitFor({state:'hidden'});
      verify('Compact hub closes without leaving the conversation',await page.locator('#chat-input').isVisible());
      await more.tap();
      await menu.locator('[data-compact-pane-entry="bot-sessions"]').tap();
      await pane.waitFor({state:'visible'});
      verify('Sessions opens from the menu',await pane.getAttribute('data-active-tab')==='sessions');
      await page.locator('#bot-pane-close').tap();
      await more.press('Enter');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await pane.waitFor({state:'visible'});
      verify('Keyboard can select files',await pane.getAttribute('data-active-tab')==='files');
    }
    const body=en?'Review the plan for next week. Summarize what is ready and propose a date for each outstanding item. Include source names and separate estimates from commitments.\n':
      '请把上周记录按已完成、待确认、负责人和交付日期整理。保留重要的例外，标明哪些日期还在讨论中，先给我三条结论，再列出行动项。\n';
    const suffix=en?'End of task.':'以上为全部要求。';
    const instruction=Array.from(body.repeat(60)).slice(0,(invalid?1801:1800)-Array.from(suffix).length).join('')+suffix;
    const review={kind:route?'route':'peer',botId:'ink',botName:'墨墨',modelId:model};
    if(!route) Object.assign(review,{fromId:'ui_bot',fromName:'青禾',instruction});
    await page.evaluate(({review,zoom,en})=>{
      document.documentElement.style.zoom=String(zoom);
      window.__fixture.reviewEvent={id:'review_only',botId:'ui_bot',name:review.kind==='peer'?'claude_bot':'settings',
        title:review.kind==='peer'?(en?'Review Claude collaboration':'请确认 Claude 协作'):(en?'Connect Claude':'为墨墨连接 Claude'),
        risk:'confirm',summary:'PRIVATE_NOT_SHOWN',args:{selection:'PRIVATE_NOT_SHOWN'},claudeReview:review};
      window.__fixture.approval(window.__fixture.reviewEvent);
    },{review,zoom,en});
    const card=page.locator('#messages .tool-approval-card.pending');
    await card.waitFor();
    await page.waitForTimeout(240);
    if(name==='route'){
      const link=page.locator('#bot-pane-review-pending');
      await link.waitFor({state:'visible'});
      await page.screenshot({path:path.join(out,'pending-drawer.png'),animations:'disabled'});
      verify('An explicit open inspector offers a way back to the pending request',await pane.isVisible());
      await link.tap();
      await pane.waitFor({state:'hidden'});
      verify('Returning focuses the pending card without approving',
        await card.evaluate(el=>el===document.activeElement)&&await page.evaluate(()=>!window.__fixture.approvals.length));
    }
    const surface=await card.evaluate(panelFocus);
    verify(name+' no idle border or full-panel outline',!surface.sides.length&&!surface.frame);
    if(name==='route'){
      // The drawer return above focuses the panel, never an approval action.
      await page.keyboard.press('Tab');
      await card.focus();
      const normal=await card.evaluate(panelFocus);
      verify('Keyboard return marks only the heading',normal.focused&&normal.keyboard&&normal.local&&!normal.frame);
      await page.emulateMedia({forcedColors:'active'});
      try {
        const forced=await card.evaluate(panelFocus);
        verify('Forced colors retain the local approval focus indicator',
          forced.forced&&forced.focused&&forced.keyboard&&forced.local&&!forced.frame);
      } finally { await page.emulateMedia({forcedColors:'none'}); }
    }
    if(width>=760){
      await card.hover({position:{x:24,y:20}});
      const hover=await card.evaluate(panelFocus);
      verify(name+' remains borderless on hover',hover.hover&&!hover.sides.length&&!hover.frame);
    }
    if(name==='zoom')await headerInView(page,'115%');
    const metrics=await inspect(page,name);
    if(!invalid)verify(name+' destination and cost information visible with the actions',
      metrics.visible.slice(0,3).every(([,ok])=>ok));
    const text=await card.innerText();
    verify(name+' only per-request approval and no raw arguments',
      (await card.locator('.tool-approval-mode,.tool-approval-details').count())===0 &&
      !text.includes('PRIVATE_NOT_SHOWN')&&!text.includes(model));
    const allow=card.locator('[data-approval-allow]');
    if(invalid) {
      verify(name+' incomplete preview cannot be approved',await allow.isDisabled()&&
        !text.includes(suffix)&&/无法显示完整|unavailable/.test(text));
    } else {
      verify(name+' visible recipient, model, gateway and costs',await allow.isEnabled() &&
        ['墨墨','Claude Haiku','Magpie','OpenRouter'].every(t=>text.includes(t))&&/收费|费用|Charges/.test(text));
      if(!route) {
        const original=card.locator('.oca-instruction');
        verify(name+' full instruction including last line',text.includes('青禾')&&
          (await original.textContent())===instruction&&metrics.instruction?.scroll>0);
        await original.focus();
        await original.press('End');
        await page.waitForFunction(()=>{const el=document.querySelector('.oca-instruction');
          return el.scrollTop+el.clientHeight>=el.scrollHeight-2;});
        verify(name+' keyboard can inspect complete instruction',
          await original.evaluate(el=>document.activeElement===el && el.scrollTop>0));
        await page.screenshot({path:path.join(out,name+'-end.png'),animations:'disabled'});
        await page.evaluate(()=>window.__fixture.approval(structuredClone(window.__fixture.reviewEvent)));
        await stable(page);
        verify(name+' reading position and keyboard focus survive the same pending event',
          await original.evaluate(el=>document.activeElement===el && el.scrollTop>0 &&
            el.scrollTop+el.clientHeight>=el.scrollHeight-2));
      }
    }
    verify(name+' no implicit answer',await page.evaluate(()=>!window.__fixture.approvals.length));
    const deny=card.locator('[data-approval-deny]');
    if(width<600) await deny.tap();
    else {
      await deny.focus();
      await page.evaluate(()=>window.__fixture.approval(structuredClone(window.__fixture.reviewEvent)));
      verify(name+' duplicate request keeps the focused choice until an explicit key press',
        await deny.evaluate(el=>document.activeElement===el));
      await deny.focus();await page.keyboard.press('Enter');
    }
    await page.waitForFunction(()=>window.__fixture.approvals.length>0);
    verify(name+' only the explicit refusal sent',await page.evaluate(()=>{
      const a=window.__fixture.approvals;
      return a.length===1&&a[0].id==='review_only'&&a[0].allow===false;
    }));
  } finally {await page.close();}
}
async function replayChecks(browser) {
  const page=await browser.newPage({viewport:{width:1140,height:800},locale:'zh-CN',reducedMotion:'reduce'});
  page.setDefaultTimeout(6500);
  try{
    await denyRendererNetwork(page,net);
    await seed(page,{errors,language:'zh-CN'});
    const event={id:'local_read_only',botId:'ui_bot',name:'read_bot_file',runId:'fixture_read_run',
      title:'读取 Bot 文件',risk:'confirm',summary:'只读取已选择的测试文本',args:{name:'example.txt'}};
    const emit=payload=>page.evaluate(evt=>window.__fixture.approval(evt),payload);
    const pending=page.locator('#messages .tool-approval-card.pending[data-approval-id="local_read_only"]');
    const allow=pending.locator('[data-approval-allow]');
    const decisions=()=>page.evaluate(()=>window.__fixture.approvals.slice());
    await emit(event);await allow.waitFor();
    const checkSurface=async (locator,label)=>{
      await locator.waitFor();
      const normal=await locator.evaluate(panelFocus);
      await locator.hover({position:{x:28,y:22}});
      const hover=await locator.evaluate(panelFocus);
      verify(label+' default and hover have no full frame',
        !normal.sides.length&&!normal.frame&&hover.hover&&!hover.sides.length&&!hover.frame);
    };
    await checkSurface(pending,'Personal file approval');
    const go=async view=>page.locator('.view-tab[data-view="'+view+'"]').click();
    const boardFile=page.locator('#board-view .ob-board-tools .tool-approval-card[data-approval-id="local_read_only"]');
    await go('board');
    await checkSurface(boardFile,'Work-board file approval');
    verify('Opening the board preserves the pending request without a decision',
      await boardFile.locator('[data-approval-deny]').isVisible()&&!(await decisions()).length);
    await go('chat');
    await allow.waitFor();
    const point=async()=>{
      await allow.scrollIntoViewIfNeeded();await stable(page);
      const b=await allow.boundingBox();assert.ok(b);
      await page.mouse.move(b.x+b.width/2,b.y+b.height/2);await page.mouse.down();
    };
    await point();
    const changed={...event,summary:'另一个测试文本',args:{name:'second.txt'}};
    await emit(changed);
    await page.mouse.up();await stable(page);
    verify('Changed request interrupts an in-progress pointer gesture',
      (await pending.textContent()).includes(changed.summary)&&!(await decisions()).length);
    await point();
    await emit(changed);
    await page.mouse.up();await stable(page);
    const results=await decisions();
    verify('Identical delivery during a click does not drop or duplicate the file decision',
      results.length===1&&results[0].id===event.id&&results[0].allow===true);
    if(results.length===1){
      await emit({...changed,state:'pending'});await stable(page);
      verify('A delayed pending notification cannot revive a decided action',
        !await pending.count()&&(await decisions()).length===1);
      const done=page.locator('#messages .tool-approval-card.done[data-approval-id="local_read_only"]');
      verify('Completed approvals stay out of routine chat',!await done.count());
      const toolDetails=value=>page.evaluate(on=>{
        const f=window.__fixture;
        f.stateChanged({...structuredClone(f.state),showToolDetails:on});
      },value);
      await toolDetails(true);
      await checkSurface(done,'Decided file approval');
      await go('board');
      await checkSurface(boardFile,'Decided work-board approval');
      verify('A completed board approval stays inert',!await boardFile.locator('[data-approval-allow]').count());
      await go('chat');
      await toolDetails(false);
      await done.waitFor({state:'hidden'});
    }
    // A host decision can arrive before the acknowledgment of a button press.
    // Reproduce the two orders without performing a file or provider operation.
    for(const failure of ['reply','reject']){
      const id='late_transport_'+failure;
      await page.evaluate(()=>{
        window.grokbot.toolApprove=req=>new Promise((resolve,reject)=>{
          window.__fixture.approvals.push(req);
          window.__fixture.finishDecision={resolve,reject};
        });
      });
      await emit({...event,id});
      const latest=page.locator('#messages .tool-approval-card.pending[data-approval-id="'+id+'"]');
      await latest.locator('[data-approval-deny]').click();
      await page.evaluate(({id,failure})=>{
        window.__fixture.toolEvent({type:'approval-resolved',id,botId:'ui_bot',ok:false,reason:'已处理'});
        const finish=window.__fixture.finishDecision;
        if(failure==='reply')finish.resolve({ok:false,message:'确认回执延迟'});
        else finish.reject(new Error('回执未收到'));
      },{id,failure});
      await stable(page);
      verify('Host decision survives a late transport '+failure,!await latest.count()&&
        (await decisions()).filter(r=>r.id===id&&!r.allow).length===1);
    }
    // Neither a missing review nor a missing model may fall through to
    // a generic one-click approval, including after an earlier valid card.
    const peer={kind:'peer',botId:'ui_other',botName:'伙伴',fromId:'ui_bot',fromName:'门门',modelId:model,instruction:'只回复 OK'};
    const start=(await decisions()).length;
    for(const [caseName,name,review] of [
      ['missing peer','claude_bot',undefined],
      ['missing route','settings_action',undefined],
      ['missing model','claude_bot',{...peer,modelId:''}],
      ['missing sender','claude_bot',{...peer,fromId:''}],
      ['empty text','claude_bot',{...peer,instruction:'   '}],
      ['text over limit','claude_bot',{...peer,instruction:'📌'.repeat(901)}],
      ['wrong preview','claude_bot',{...peer,kind:'route'}],
    ]){
      const id='review_projection',args=name==='settings_action'?{action:'claude.route-select'}:{};
      await emit({...event,id,name,args,claudeReview:review});
      const invalid=page.locator('#messages .tool-approval-card.pending[data-approval-id="'+id+'"]');
      await invalid.waitFor();
      verify('Incomplete approval stays inert for '+caseName,await invalid.locator('[data-approval-allow]').isDisabled()&&
        (await invalid.textContent()).includes('无法显示完整')&&await invalid.locator('[data-approval-deny]').isEnabled()&&
        await invalid.locator('[data-approval-stop]').isEnabled());
    }
    verify('Unresolved previews produce no decision',(await decisions()).length===start);
  }finally{await page.close();}
}

async function runCodexAccessScenario(browser, spec) {
  const {name,width,height,language='zh-CN',scope='connect'}=spec
  const en=language==='en'
  const page=await browser.newPage({viewport:{width,height},locale:language,colorScheme:'light',hasTouch:width<600,reducedMotion:'reduce'})
  page.setDefaultTimeout(6500)
  try {
    await denyRendererNetwork(page,net)
    await seed(page,{errors,language})
    await page.waitForFunction(()=>typeof window.__fixture?.approval==='function')
    const review=spec.missingReview ? undefined : {
      kind:spec.reviewKind || 'codex-access',
      scope:spec.reviewScope || scope,
      fromId:spec.fromId || 'ui_bot',
      ...(spec.extraField || {})
    }
    const event={id:name,botId:'ui_bot',name:spec.requestName || 'codex_claude_access',risk:spec.risk || 'confirm',
      title:'PRIVATE_NOT_SHOWN',summary:'PRIVATE_NOT_SHOWN',args:{selection:'PRIVATE_NOT_SHOWN'}}
    if(review)event.claudeReview=review
    if(spec.missingOwner)delete event.botId
    await page.evaluate(value=>window.__fixture.approval(value),event)
    const card=page.locator('#messages .tool-approval-card.pending[data-approval-id="'+name+'"]')
    await card.waitFor()
    await stable(page)
    await page.screenshot({path:path.join(out,name+'.png'),animations:'disabled'})
    const allow=card.locator('[data-approval-allow]')
    const deny=card.locator('[data-approval-deny]')
    const stop=card.locator('[data-approval-stop]')
    const text=await card.innerText()
    const valid=!spec.invalid
    verify(name+' allow is '+(valid?'available':'disabled'),valid?await allow.isEnabled():await allow.isDisabled())
    verify(name+' refusal and stop remain available',await deny.isEnabled()&&await stop.isEnabled())
    verify(name+' only the explicit query action is offered',
      (await allow.innerText()).trim()===(en?'Allow lookup this turn':'允许本轮查询')&&
      await card.locator('.tool-approval-mode,[data-approval-upgrade-auto],[data-approval-harvis]').count()===0)
    verify(name+' request details are not copied from generic fields',!text.includes('PRIVATE_NOT_SHOWN'))
    const geometry=await card.evaluate(el=>{
      const rect=el.getBoundingClientRect()
      return {left:rect.left,right:rect.right,width:rect.width,viewport:innerWidth,scroll:el.scrollWidth-el.clientWidth}
    })
    verify(name+' approval stays within the viewport',geometry.left>=-1&&geometry.right<=geometry.viewport+1&&geometry.scroll<=1)
    if(valid){
      const accessNote=card.locator('.oca-note')
      const note=await accessNote.innerText()
      verify(name+' current Codex identity and both brand marks are visible',
        await card.locator('.oca-parties .ob-agent-bot-avatar').count()===1&&
        await card.locator('.oca-access-line .oca-codex-logo').count()===1&&
        await card.locator('.oca-access-line .oca-claude-logo').count()===1)
      if(scope==='connect'){
        verify(name+' lists only the allowed directory and connection lookup',en
          ? ['Bot and space directories','names and IDs','Claude connection','available models','Results return to this Codex','separate approval'].every(value=>note.includes(value))
          : ['Bot 与空间目录（名称和编号）','Claude 连接及可用模型','结果返回当前 Codex','更改 Claude 连接或发送消息都需单独确认'].every(value=>note.includes(value)))
      }else{
        verify(name+' lists only available Claude Bot names and models',en
          ? ['names and models of available Claude Bots','Results return to this Codex','will not change settings or send a message','separate approval'].every(value=>note.includes(value))
          : ['可用 Claude Bot 的名称和模型','结果返回当前 Codex','不会更改设置或发送消息','单独确认'].every(value=>note.includes(value)))
      }
      const surface=await card.evaluate(panelFocus)
      verify(name+' has no default panel outline',!surface.sides.length&&!surface.frame)
    }else{
      verify(name+' explains that the preview is incomplete',/无法显示完整|unavailable/.test(text))
    }
    await stop.focus()
    verify(name+' stop remains keyboard reachable',await stop.evaluate(el=>document.activeElement===el))
    await deny.focus()
    verify(name+' refusal remains keyboard reachable',await deny.evaluate(el=>document.activeElement===el))
    verify(name+' has no implicit decision',await page.evaluate(()=>window.__fixture.approvals.length===0))
  } finally {await page.close()}
}

async function runCodexAccessChecks(browser) {
  for(const spec of [
    {name:'codex-access-zh-connect',width:860,height:720,language:'zh-CN',scope:'connect'},
    {name:'codex-access-en-delegate',width:760,height:700,language:'en',scope:'delegate'},
    {name:'codex-access-narrow',width:360,height:760,language:'zh-CN',scope:'connect'},
    {name:'codex-access-invalid-missing',width:520,height:760,invalid:true,missingReview:true},
    {name:'codex-access-invalid-sender',width:520,height:760,invalid:true,fromId:'ui_other'},
    {name:'codex-access-invalid-scope',width:520,height:760,invalid:true,reviewScope:'unknown'},
    {name:'codex-access-invalid-extra',width:520,height:760,invalid:true,extraField:{modelId:'unexpected'}},
    {name:'codex-access-invalid-risk',width:520,height:760,invalid:true,risk:'danger'},
    {name:'codex-access-invalid-name',width:520,height:760,invalid:true,requestName:'other_request'},
    {name:'codex-access-invalid-owner',width:520,height:760,invalid:true,missingOwner:true}
  ]) {
    try {await runCodexAccessScenario(browser,spec)}
    catch(error) {problems.push(spec.name+' '+error.message);console.error(error)}
  }
}

(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_TEST_CHROMIUM});
  try {
    await runCodexAccessChecks(browser);
    await replayChecks(browser);
    for(const spec of [
      {name:'desktop',width:980,height:720},
      {name:'dark-en',width:760,height:700,language:'en',dark:true},
      {name:'zoom',width:564,height:632,zoom:1.15},
      {name:'narrow',width:390,height:844,dark:true},
      {name:'route',width:390,height:760,route:true},
      {name:'invalid',width:760,height:720,invalid:true}
    ]) {
      try {await run(browser,spec);} catch(e) {problems.push(spec.name+' '+e.message);console.error(e);}
    }
    verify('No renderer errors or external calls',errors.length===0&&net.length===0);
    assert.deepEqual(problems,[]);
  } finally {
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({checks,problems,measurements,errors,net},null,2));
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
