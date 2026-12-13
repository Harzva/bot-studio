'use strict';
// The rendered messages and actions use deterministic data. No authorization,
// chat, credential file access, connection change or external request is made.
const {chromium}=require('playwright-core');
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const path=require('node:path'),assert=require('node:assert/strict');
const out=process.env.OPENBOT_UI_EVIDENCE,errors=[],network=[];
const metrics=[];
assert(out && path.isAbsolute(out));
const frames=page=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
async function visit(browser,width,language,dark,touch){
  const id=language+'-'+width,zh=language==='zh-CN';
  const page=await browser.newPage({viewport:{width,height:width===320?690:860},
    locale:language,hasTouch:touch,colorScheme:dark?'dark':'light',reducedMotion:'reduce'});
  page.setDefaultTimeout(7000);
  const take=async name=>{await frames(page);await page.screenshot({path:path.join(out,id+'-'+name+'.png'),animations:'disabled'});};
  const bot={id:'ui_bot',name:zh?'青禾':'Sprout',avatar:'pal-sprout',toolsEnabled:true,
    agent:{id:'codex',name:'Codex',transport:'appserver',model:'fixture-4'},
    executorBinding:{executorId:'agent:codex',transport:'appserver',generation:1,revision:1,codexHomeMode:'default',model:'fixture-4'}};
  await denyRendererNetwork(page,network);
  await seed(page,{language,errors,delegationFixture:{activeId:'ui_bot',primaryBotId:'ui_bot',claude:true,bots:[bot],tasks:[]}});
  await page.evaluate(()=>{
    const f=window.__fixture;f.writes=[];
    window.grokbot.smartRouteAction=async req=>{f.writes.push(req.action);return{ok:false};};
    window.grokbot.codexBotHomeAction=async req=>{
      if(!['list','status','probe','probe-all'].includes(req.action))f.writes.push(req.action);
      return {ok:true,homes:[]};
    };
    window.grokbot.chat=async()=>{f.writes.push('send');return{ok:false};};
  });
  for(const [kind,text] of [['auth_invalid','CODEX_TURN_FAILED · HTTP 401 Unauthorized'],['quota_exhausted','HTTP 429 rate limit']]){
    await page.evaluate(({text,zh})=>{
      const f=window.__fixture,s=structuredClone(f.state);
      s.bots[0].messages=[{id:'q-1',role:'user',text:zh?'帮我整理今天的工作。':'Summarize today’s work.',ts:Date.now()-1000},
        {id:'r-1',role:'error',error:true,errorSourceMessageId:'q-1',text,ts:Date.now()}];
      f.recoveryState=structuredClone(s);
      f.stateChanged(s);
    },{text,zh});
    const card=page.locator('#messages .msg.error .msg-smart-route-bar[data-diag-kind="'+kind+'"]');
    await card.waitFor();await frames(page);
    await take(kind);
    const more=card.locator('details.msg-recovery-more');
    const summary=more.locator('summary');
    const primary=card.locator('button:visible');
    assert.equal(await primary.count(),1,id+' '+kind+' one prominent action');
    assert(await (kind==='auth_invalid'?card.locator('[data-codex-remedy="login"]'):card.locator('[data-action="switch-codex-home"]')).isVisible());
    assert.equal(await card.locator('[data-fault-owner="external"]').count(),1);
    assert.equal(await card.locator('[data-smart-route-action="dismiss-error"]').isVisible(),false);
    assert.doesNotMatch(await card.innerText(),/Studio OK|Studio 本机正常|auth.json|ln -s/);
    const measure=async state=>{
      const record=await card.evaluate((element,touch)=>{
        const rect=element.getBoundingClientRect();
        const bad=[...element.querySelectorAll('button,summary,span')].filter(el=>{
          const b=el.getBoundingClientRect();
          if(!el.getClientRects().length||!el.checkVisibility())return false;
          return b.left<rect.left-1||b.right>rect.right+1||el.scrollWidth>el.clientWidth+1&&el.clientWidth>0||
            el.matches('button,summary')&&b.height<(touch?44:24);
        }).map(el=>[el.className,el.tagName,el.clientWidth,el.scrollWidth,el.getBoundingClientRect().height]);
        return {height:Math.round(rect.height),clipped:rect.left<0||rect.right>innerWidth+1,bad};
      },touch);
      metrics.push({id,kind,state,...record});
      assert(!record.clipped && !record.bad.length,JSON.stringify(metrics.at(-1)));
    };
    await measure('collapsed');
    await summary.focus();
    if(touch)await summary.tap();else await summary.press('Enter');
    await more.locator('[data-smart-route-action="dismiss-error"]').waitFor({state:'visible'});
    assert(await card.locator('[data-action="switch-codex-home"]').isVisible());
    if(kind==='auth_invalid')assert(await card.locator('[data-codex-remedy="link-auth"]').isVisible());
    assert.doesNotMatch(await card.innerText(),/Studio OK|Studio 本机正常|auth\.json|ln -s/);
    assert.equal(await card.locator('button:visible').count(),kind==='auth_invalid'?8:5);
    await measure('expanded');await take(kind+'-more');
    if(touch){
      const chat=page.locator('#messages'), bounds=await chat.boundingBox();
      await page.mouse.move(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
      await page.mouse.wheel(0,3*bounds.height);
      const end=page.locator('#messages .msg.error .msg-guidance-detail > summary');
      await page.waitForFunction(()=>{
        const el=document.querySelector('#messages .msg.error .msg-guidance-detail > summary');
        const b=el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)) &&
          b.bottom<=document.querySelector('#messages').getBoundingClientRect().bottom+1;
      });
      const last=more.locator('[data-smart-route-action="dismiss-error"]');
      assert(await last.evaluate(e=>{
        const r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      }),id+' trailing action must be reachable without an overlay');
      await take(kind+'-end');
      const detailsBounds=await end.boundingBox();
      assert(detailsBounds.height>=44&&detailsBounds.width>=44,id+' technical details '+JSON.stringify(detailsBounds));
      const button=page.locator('#messages .msg.error > .chat-message-actions > .chat-message-more');
      const menu=page.locator('#messages .msg.error .chat-message-menu');
      const hit=await button.boundingBox();
      assert(hit&&hit.width>=44&&hit.height>=44&&hit.x>=detailsBounds.x+detailsBounds.width-1&&
        Math.abs(hit.y+hit.height/2-(detailsBounds.y+detailsBounds.height/2))<=6,
        id+' separate targets on the same row '+JSON.stringify({detailsBounds,hit}));
      await end.tap();
      assert(await end.evaluate(el=>el.parentElement.open));
      assert.equal(await button.getAttribute('aria-expanded'),'false');
      await take(kind+'-technical');
      await end.tap();
      assert(!await end.evaluate(el=>el.parentElement.open));
      await button.tap();
      await menu.waitFor({state:'visible'});
      assert(!await end.evaluate(el=>el.parentElement.open));
      await take(kind+'-options');
      await page.keyboard.press('Escape');
      await menu.waitFor({state:'hidden'});
      assert(await button.evaluate(el=>document.activeElement===el));
      console.log('PASS',id,kind,'independent touch targets and keyboard return');
    }
    await page.evaluate(()=>{
      const f=window.__fixture;
      f.stateChanged(structuredClone(f.recoveryState));
    });
    await frames(page);
    assert.equal(await more.count(),1,JSON.stringify(await page.evaluate(()=>[document.querySelector('#messages')?.innerText.slice(0,142),window.__fixture.writes])));
    assert(await more.evaluate(e=>e.open));
    await summary.press('Space');
    assert.equal(await more.evaluate(e=>e.open),false);
    assert.deepEqual(await page.evaluate(()=>window.__fixture.writes),[]);
    console.log('PASS',id,kind,'compact and expanded, no switching or replay');
  }
  await page.evaluate(zh=>{
    const f=window.__fixture,s=structuredClone(f.recoveryState);
    const worker={...s.bots[0],id:'worker',name:zh?'墨墨':'Ink',avatar:'pal-ink',messages:[]};
    s.bots[0].messages=[
      {id:'ask',role:'user',text:zh?'请墨墨整理周报。':'Ask Ink to prepare the weekly report.',ts:Date.now()-1000},
      {id:'dispatch',role:'bot',kind:'task',taskStatus:'failed',taskTargetBotId:worker.id,
        taskTargetExecutorId:'agent:codex',taskRawError:'HTTP 401 Unauthorized',taskErrorCode:'AGENT_AUTH_REQUIRED',
        agent:worker.name,text:zh?'墨墨还没有完成周报。':'Ink hasn’t finished the report yet.',ts:Date.now()}
    ];
    s.bots.push(worker);
    f.stateChanged(s);
  },zh);
  const delegated=page.locator('#messages .msg.bot[data-task-remediation-bot="worker"] .is-account-recovery');
  const owner=delegated.locator('.msg-smart-route-owner');
  await owner.waitFor();
  assert.equal(await owner.innerText(),zh?'墨墨':'Ink');
  assert(await owner.locator('.ob-agent-bot-avatar').isVisible());
  assert(await owner.locator('.ob-agent-bot-executor').isVisible());
  assert.equal(await delegated.locator('button:visible').count(),1);
  assert.equal(await delegated.locator('[data-smart-route-action$="-retry"]').count(),0);
  await take('worker');
  assert.deepEqual(await page.evaluate(()=>window.__fixture.writes),[]);
  console.log('PASS',id,'delegated task keeps worker and executor visible');
  await page.close();
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM,headless:true});
  try{
    for(const row of [[1280,'zh-CN',false,false],[390,'en',true,true],[320,'zh-CN',false,true],[980,'en',false,false]])await visit(browser,...row);
    assert.deepEqual(network,[]);assert.deepEqual(errors,[]);
    assert.equal(metrics.length,16);
    require('node:fs').writeFileSync(path.join(out,'report.json'),JSON.stringify({metrics,errors,network},null,2)+'\n');
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
