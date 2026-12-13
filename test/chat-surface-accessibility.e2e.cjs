'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {chromium}=require('playwright-core');
const {auditIncompleteContrast}=require('./fixtures/semantic-contrast.cjs');
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const {more,revealInspector}=require('./ui-helpers');
const root=process.env.OPENBOT_UI_ROOT||path.resolve(__dirname,'..'),out=process.env.OPENBOT_CHAT_SURFACE_EVIDENCE;
assert(out&&process.env.AXE_CORE_PATH,'Set OPENBOT_CHAT_SURFACE_EVIDENCE and AXE_CORE_PATH');fs.mkdirSync(out,{recursive:true});
const errors=[],requests=[],audits=[];let browser,activePage;
const inputs=()=>Object.fromEntries(['renderer/index.html','renderer/openbot-inspector.js','renderer/openbot-settings.css','renderer/openbot-chat-layout.js','renderer/openbot-chat-layout.css','renderer/openbot-bot-workbench-pane.js','renderer/openbot-bot-workbench-pane.css','renderer/openbot-right-pane-v2.css','renderer/openbot-quiet-ui.css'].map(n=>[n,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,n))).digest('hex')]));
const sourceInputs=inputs();
async function audit(page,name,selector){
  const result=await page.evaluate(async selector=>axe.run(document.querySelector(selector),{resultTypes:['violations','passes','incomplete','inapplicable']}),selector);
  fs.writeFileSync(path.join(out,name+'.axe.json'),JSON.stringify(result,null,2)+'\n');
  await page.screenshot({path:path.join(out,name+'.png'),animations:'disabled'});
  fs.writeFileSync(path.join(out,name+'.aria.yml'),await page.locator(selector).ariaSnapshot());
  const row={name,selector,violations:result.violations.map(v=>({id:v.id,targets:v.nodes.map(n=>n.target)})),incomplete:result.incomplete.map(v=>({id:v.id,count:v.nodes.length}))};
  row.supplement=await auditIncompleteContrast(page,result,out,name);
  // Preserve axe's raw incomplete findings. A decorative '+' or '×' has
  // a localized accessible action name. Other inconclusive labels need review.
  row.symbols=[];
  for(const rule of result.incomplete){
    if(rule.id==='color-contrast')continue;
    if(rule.id==='scrollable-region-focusable'){
      // With an active-descendant grid, focus remains in the editor. Confirm
      // each item and actual scroll movement with physical arrow keys below.
      assert.ok(name.endsWith('-quick-commands'),name+' unexpected scroll region');
      assert.deepEqual(rule.nodes.map(n=>n.target),[['#ob-slash-popover']]);
      row.scrollCheckRequired=true;
      continue;
    }
    assert.equal(rule.id,'label-content-name-mismatch',name+' pending accessibility review');
    for(const entry of rule.nodes){
      assert.equal(entry.target.length,1);
      const symbol=await page.locator(entry.target[0]).evaluate(el=>({
        type:el.matches('#bot-pane-close')?'close':el.matches('.ob-slash-option-bind')?'attach':'other',
        glyph:el.textContent.trim(),name:el.getAttribute('aria-label')||''
      }));
      assert.ok(symbol.type==='close'&&symbol.glyph==='×'&&/^(收起右栏|Close sidebar)$/.test(symbol.name) ||
        symbol.type==='attach'&&symbol.glyph==='+'&&/^(绑定本机技能 .+ 到此 Bot|Attach local skill .+ to this Bot)$/.test(symbol.name),name+' '+JSON.stringify(symbol));
      row.symbols.push(symbol);
    }
  }
  for(const sample of row.supplement){
    const minimum=sample.target[0]==='#bot-pane-close'?3:4.5;
    assert.ok(sample.hit&&Number.isFinite(sample.ratio)&&sample.ratio>=minimum,name+' '+JSON.stringify(sample));
  }
  audits.push(row);console.log(JSON.stringify(row));
}
(async()=>{
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  for(const variant of [{language:'zh-CN',width:390,colorScheme:'light',touch:true},{language:'en',width:390,colorScheme:'dark',touch:true},{language:'en',width:421,colorScheme:'light',touch:true},{language:'zh-CN',width:1440,colorScheme:'light'},{language:'en',width:1440,colorScheme:'light'},{language:'zh-CN',width:980,colorScheme:'dark'},{language:'en',width:640,colorScheme:'light'}]){
    const prefix=variant.language+'-'+variant.width+'-'+variant.colorScheme;
    const page=await browser.newPage({viewport:{width:variant.width,height:940},colorScheme:variant.colorScheme,hasTouch:!!variant.touch,reducedMotion:'reduce'});activePage=page;page.setDefaultTimeout(5000);
    await denyRendererNetwork(page,requests);
    await seed(page,{root,language:variant.language,errors,skillFixture:'scroll'});await page.addScriptTag({path:process.env.AXE_CORE_PATH});
    const input=page.locator('#chat-input');
    const header=await page.evaluate(()=>['#btn-more','#llm-badge','#bot-header .hd-name','.view-switch .view-tab'].map(selector=>{
      const el=document.querySelector(selector),r=el.getBoundingClientRect();
      const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      return {selector,inside:r.left>=-1&&r.top>=-1&&r.right<=innerWidth+1&&r.height>0&&r.width>0,hit:el.contains(hit),
        target:hit?.id||hit?.className,box:[r.x,r.y,r.width,r.height]};
    }));
    assert.ok(header.every(e=>e.hit&&e.inside),prefix+' '+JSON.stringify(header));
    await input.fill('/');
    await page.locator('#ob-slash-popover:not([hidden])').waitFor();
    const selected=()=>input.evaluate(el=>{
      const list=document.getElementById(el.getAttribute('aria-controls'));
      const item=document.getElementById(el.getAttribute('aria-activedescendant'));
      return list&&!list.hidden&&list.contains(item)&&item.getAttribute('aria-selected')==='true'&&item.id;
    });
    const first=await selected();assert.ok(first);
    await input.press('ArrowDown');assert.ok(await selected());assert.notEqual(await selected(),first);
    await audit(page,prefix+'-quick-commands','.chat-input-bar');
    // Check the unfiltered list as well. A short filtered list can hide rows
    // compressed by the height of a flex popover, even with no axe violations.
    const rowIds=await page.locator('#ob-slash-popover [role="row"]').evaluateAll(rows=>rows.map(r=>r.id));
    assert.ok(rowIds.length>=5,prefix+' expected a scrollable skill list and quick commands');
    const seen=new Set(),positions=[];
    for(let i=0;i<rowIds.length;i++){
      const id=await selected();assert.ok(rowIds.includes(id)&&!seen.has(id),prefix+' '+id);
      seen.add(id);
      const geometry=await page.evaluate(id=>{
        const pop=document.getElementById('ob-slash-popover'),p=pop.getBoundingClientRect();
        const row=document.getElementById(id),r=row.getBoundingClientRect();
        const siblings=[...pop.children].filter(el=>el.getBoundingClientRect().height);
        const separated=siblings.every((el,index)=>!index||el.getBoundingClientRect().top>=siblings[index-1].getBoundingClientRect().bottom-1);
        const controls=[...row.querySelectorAll('button')].map(el=>{
          const b=el.getBoundingClientRect(),hit=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
          return {action:el.className,hit:el.contains(hit),top:b.top,bottom:b.bottom,width:b.width,height:b.height,
            fits:b.top>=r.top-1&&b.bottom<=r.bottom+1&&b.left>=r.left-1&&b.right<=r.right+1&&el.scrollWidth<=el.clientWidth+1};
        });
        return {id,separated,controls,top:r.top,bottom:r.bottom,viewport:[p.top,p.bottom],
          scroll:pop.scrollTop,overflow:pop.scrollHeight>pop.clientHeight+1,
          focused:document.activeElement===document.querySelector('#chat-input'),
          visible:r.top>=p.top-1&&r.bottom<=p.bottom+1&&p.left>=-1&&p.right<=innerWidth+1&&pop.scrollWidth<=pop.clientWidth+1};
      },id);
      positions.push(geometry);
      assert.ok(geometry.focused&&geometry.visible&&geometry.separated&&geometry.controls.length&&
        geometry.controls.every(v=>v.fits&&v.hit&&v.height>=(variant.touch?44:24)&&v.width>=(variant.touch?44:24)),
        prefix+' '+JSON.stringify(geometry));
      await input.press('ArrowDown');
    }
    const gridAudit=audits.at(-1);
    gridAudit.keyboardRows=positions;
    assert.ok(positions.some(p=>p.overflow),prefix+' require a real scrollable list');
    assert.ok(new Set(positions.map(p=>p.scroll)).size>1,prefix+' keyboard must scroll through clipped rows');
    assert.equal(await selected(),rowIds[1],prefix+' return to the same item after checking every row');
    await input.press('Escape');assert.equal(await page.locator('#ob-slash-popover').isHidden(),true);
    for(const name of ['aria-expanded','aria-activedescendant','aria-controls','aria-autocomplete'])
      assert.equal(await input.getAttribute(name),null);
    const query='Please review /research-meeting';
    await input.fill(query);
    const popover=page.locator('#ob-slash-popover');
    const bind=popover.locator('.ob-slash-option-bind');
    await bind.waitFor();
    const checkBounds=()=>popover.evaluate(list=>{
      const r=list.getBoundingClientRect();
      const children=[list,...list.querySelectorAll('[role="row"],[role="gridcell"],button,button span')];
      return {inside:r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1,
        overflow:children.filter(node=>node.clientWidth&&node.scrollWidth>node.clientWidth+1).map(node=>({className:node.className,client:node.clientWidth,scroll:node.scrollWidth,
          width:node.getBoundingClientRect().width,children:[...node.children].map(c=>[c.className,c.clientWidth,c.scrollWidth,c.getBoundingClientRect().width])}))};
    });
    assert.deepEqual(await checkBounds(),{inside:true,overflow:[]},prefix);
    const gap=await bind.evaluate(btn=>{
      const row=btn.closest('[role="row"]'),primary=row.querySelector('.ob-slash-option-main').getBoundingClientRect(),r=btn.getBoundingClientRect();
      return r.left-primary.right;
    });
    assert.ok(gap>=3,'Binding focus ring overlaps the description at '+prefix+' gap '+gap);
    await bind.hover();
    await audit(page,prefix+'-skill-hover','.chat-input-bar');
    await page.mouse.move(1,1);
    await input.press('Alt+ArrowRight');
    const target=await bind.evaluate(btn=>{
      const r=btn.getBoundingClientRect();
      return {visible:btn===document.activeElement&&btn.matches(':focus-visible')&&getComputedStyle(btn).outlineStyle!=='none',
        hit:btn.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),size:[r.width,r.height],touch:matchMedia('(pointer: coarse)').matches};
    });
    assert.ok(target.visible&&target.hit,JSON.stringify(target));
    if(variant.touch)assert.ok(target.touch&&target.size.every(n=>n>=44),JSON.stringify(target));
    await audit(page,prefix+'-skill-keyboard','.chat-input-bar');
    await page.keyboard.press('ArrowLeft');
    assert.ok(await input.evaluate(e=>document.activeElement===e));assert.equal(await input.inputValue(),query);
    assert.deepEqual(await page.evaluate(()=>window.__fixture.attachments),[]);
    await page.evaluate(()=>{
      const original=window.grokbot.attachBotLocalSkill;
      window.grokbot.attachBotLocalSkill=async function(){
        window.grokbot.attachBotLocalSkill=original;
        return {ok:false,message:document.documentElement.lang.startsWith('en')?
          'The skill is not available. Check your selection and try again.':'暂时无法绑定。请核对选择的技能，再试一次。'};
      };
    });
    await bind.click();
    const failure=page.locator('.ob-slash-feedback[data-state="error"]');
    await failure.waitFor();
    assert.ok(await failure.evaluate(el=>el.clientWidth+1>=el.scrollWidth&&el.getBoundingClientRect().bottom<=document.querySelector('#ob-slash-popover').getBoundingClientRect().top+1));
    assert.deepEqual(await page.evaluate(()=>window.__fixture.attachments),[]);
    await page.mouse.move(1,1);
    await audit(page,prefix+'-skill-error','.chat-input-bar');
    if(variant.touch)await bind.tap();
    else {await input.press('Alt+ArrowRight');await page.keyboard.press('Enter');}
    await popover.locator('[data-slash-group="enabled"]').waitFor();
    assert.deepEqual(await page.evaluate(()=>window.__fixture.attachments),[{botId:'ui_bot',slug:'research-meeting-notes-with-extended-technical-terminology'}]);
    assert.equal(await bind.count(),0);
    assert.equal(await page.locator('#toast.show').count(),0);
    assert.equal(await page.locator('.ob-slash-feedback[data-state="success"]').count(),1);
    assert.ok(await popover.locator('.ob-slash-option-badge').evaluate(el=>{
      const r=el.getBoundingClientRect();return r.width>=30&&r.height<=2*parseFloat(getComputedStyle(el).lineHeight)+1;
    }),'Attached badge has to remain readable');
    assert.deepEqual(await checkBounds(),{inside:true,overflow:[]},prefix);
    await audit(page,prefix+'-skill-attached','.chat-input-bar');
    await input.press('Escape');
    await page.locator('#chat-input').fill('Draft with enough detail for a careful review.\n'.repeat(35));
    await audit(page,prefix+'-composer','.chat-input-bar');
    if(variant.touch){
      await page.locator('#btn-more').tap();
      for(const id of ['compact-recent-projects','compact-organize','menu-input-size']){
        const item=page.locator('#'+id);await item.scrollIntoViewIfNeeded();
        assert.ok(await item.evaluate(e=>{
          const r=e.getBoundingClientRect();
          return r.x>=-1&&r.right<=innerWidth+1&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        }),prefix+' '+id);
      }
      await page.keyboard.press('Escape');
    }
    await more(page,'#menu-input-size');await audit(page,prefix+'-expanded','.chat-input-bar');
    await more(page,'#menu-chat-focus');await audit(page,prefix+'-focused','.chat-input-bar');
    await more(page,'#menu-chat-focus');
    await revealInspector(page,'#cfg-name');
    const title=variant.language==='en'?'Close sidebar':'收起右栏';
    assert.equal(await page.locator('#bot-pane-close').getAttribute('aria-label'),title);
    const controls=await page.evaluate(()=>[...document.querySelectorAll('#bot-pane-close,#bot-pane-detail-toggle,#bot-right-pane .bot-pane-header [role="tab"]')].map(el=>{
      const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      return {id:el.id,x:r.left,y:r.top,w:r.width,h:r.height,inside:r.left>=-1&&r.right<=innerWidth+1,hit:el.contains(hit)};
    }).filter(e=>e.w&&e.h));
    const actions=controls.filter(e=>['bot-pane-close','bot-pane-detail-toggle'].includes(e.id));
    const min=variant.touch?44:24;
    assert.ok(actions.length===2 && actions.every(a=>a.w>=min&&a.h>=min)&&controls.every(a=>a.inside&&a.hit),
      prefix+' '+JSON.stringify(controls));
    fs.writeFileSync(path.join(out,prefix+'-controls.json'),JSON.stringify(controls,null,2)+'\n');
    await audit(page,prefix+'-inspector-header','.ob-insp-id-bar');
    await audit(page,prefix+'-inspector-close','#bot-pane-close');
    assert.equal(await page.evaluate(()=>window.__fixture.dispatches.length+window.__fixture.tasks.length+window.__fixture.approvals.length),0);
    await page.close();
  }
  const sourceInputsAtEnd=inputs();const stable=JSON.stringify(sourceInputs)===JSON.stringify(sourceInputsAtEnd);
  fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({scope:'Target composer modes and inspector header in actual renderer, headless Chromium, isolated in-memory bridge; not whole App/native AX/real account.',audits,errors,blockedRequests:requests,sourceInputs,sourceInputsAtEnd,stable},null,2)+'\n');
  process.exitCode=audits.some(a=>a.violations.length)||errors.length||requests.length||!stable?1:0;
})().catch(async error=>{if(activePage&&!activePage.isClosed())await activePage.screenshot({path:path.join(out,'failed.png'),animations:'disabled'}).catch(()=>{});fs.writeFileSync(path.join(out,'fatal.json'),JSON.stringify({error:error.stack,audits,errors},null,2));console.error(error);process.exitCode=1;}).finally(async()=>{await browser?.close();});
