'use strict';
// Use the complete browser renderer and the normal host state subscription.
// A display default such as acpSupported:false used to bounce between the
// renderer and the authoritative snapshot until the app was closed.
const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const errors=[],net=[];
const check=(name,ok)=>{assert(ok,name);console.log('PASS',name);};
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_TEST_CHROMIUM});
  try {
    const page=await browser.newPage({viewport:{width:1300,height:830}});
    await denyRendererNetwork(page,net);
    await seed(page,{errors});
    await page.waitForFunction(()=>window.__fixture.state.botMode==='all');
    await page.evaluate(()=>{
      const fx=window.__fixture;
      fx.saves=[];fx.saved=structuredClone(fx.state);
      fx.saved.bots[0].agent={id:'codex',name:'Codex',transport:'appserver',model:'synthetic'};
      fx.pushMode=(botMode,values={})=>{
        fx.saved={...fx.saved,botMode,orgMinimal:botMode==='jarvis',
          activeSpaceId:botMode==='space'?'synthetic_room':'',...values};
        fx.stateChanged(structuredClone(fx.saved));
      };
      // Defer delivery so tests can reproduce an old run finishing between
      // the user's click and the reply from state:save.
      window.grokbot.saveState=async data=>{
        const value=structuredClone(data);
        fx.saves.push({mode:value.botMode,id:value.activeId,previous:value.orgPreviousActiveId});
        if(fx.hold)await new Promise(resolve=>{fx.release=resolve;});
        fx.saved=value;
        return {ok:true};
      };
    });
    const read=()=>page.evaluate(()=>({mode:document.body.dataset.botMode,
      pressed:document.getElementById('btn-rail-jarvis').getAttribute('aria-pressed'),
      saves:window.__fixture.saves,stored:window.__fixture.saved.botMode}));
    const rail=page.locator('#btn-rail-jarvis');
    const other=page.locator('#bot-list .bot-item[data-id="ui_other"] .bot-select');
    for (const mode of ['all','jarvis','space','all']) {
      await page.evaluate(name=>window.__fixture.pushMode(name),mode);
      await page.waitForTimeout(680); // more than two 300 ms debounce periods
      const result=await read();
      check('Host renders '+mode+' without scheduling a write',result.mode===mode&&result.saves.length===0);
    }
    await other.click();
    await page.waitForFunction(()=>window.__fixture.saved.activeId==='ui_other');
    check('Personal selection persists exactly once',(await read()).saves.length===1);
    await page.evaluate(()=>{window.__fixture.hold=true;});
    await rail.click();
    await page.waitForFunction(()=>!!window.__fixture.release);
    await page.evaluate(()=>window.__fixture.pushMode('all'));
    let result=await read();
    check('Older update does not cancel pending Jarvis choice',result.mode==='jarvis'&&result.pressed==='true');
    await page.evaluate(()=>{const f=window.__fixture;f.hold=false;f.release();delete f.release;});
    await page.waitForFunction(()=>window.__fixture.saved.botMode==='jarvis');
    await page.waitForTimeout(680);
    result=await read();
    check('Primary and return Bot survived push',result.saves.length===2&&result.saves[1].id==='ui_bot'&&
      result.saves[1].previous==='ui_other'&&result.mode==='jarvis');
    await rail.click();
    await page.waitForFunction(()=>window.__fixture.saved.botMode==='all');
    await page.waitForTimeout(680);
    result=await read();
    check('Return to the exact personal Bot with no extra saves',result.mode==='all'&&result.saves.length===3&&
      result.saves[2].id==='ui_other'&&result.saves[2].previous===null);
    await page.evaluate(()=>{window.__fixture.hold=true;});
    await rail.click();
    await page.waitForFunction(()=>!!window.__fixture.release);
    await rail.click();
    await page.evaluate(()=>{
      const f=window.__fixture;
      // A second click chose personal mode while the first write was busy.
      f.pushMode('jarvis');
      f.hold=false;f.release();delete f.release;
    });
    check('An older Jarvis response cannot undo the second click',(await read()).mode==='all');
    await page.waitForFunction(()=>window.__fixture.saves.length===5 && window.__fixture.saved.botMode==='all');
    result=await read();
    check('Only the two explicit changes are written',result.saves[3].mode==='jarvis'&&
      result.saves[4].mode==='all'&&result.saves[4].id==='ui_other');
    await page.evaluate(()=>{
      const f=window.__fixture;
      document.getElementById('btn-rail-jarvis').click();
      f.pushMode('all',{ownerSettingsRevision:(f.saved.ownerSettingsRevision||0)+1,
        activeId:'ui_bot',bots:f.saved.bots.filter(b=>b.id==='ui_bot')});
    });
    await page.waitForTimeout(680);
    result=await read();
    check('Authoritative membership changes cancel a stale edit',result.mode==='all'&&
      result.saves.length===5&&await other.count()===0);
    await page.evaluate(()=>window.__fixture.pushMode('space'));
    check('Later host change takes effect once the choice is saved',(await read()).mode==='space');
    check('No renderer errors or network requests',!errors.length&&!net.length);
  } finally {await browser.close();}
})().catch(error=>{console.error(error,errors);process.exitCode=1;});
