'use strict';
// Actual complete renderer + deterministic in-memory bridge, adapted from dialog-layout.e2e.js.
// No Electron, native AX, real profile, credential store, model or paid requests.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const {more,revealInspector,appAction}=require('./ui-helpers');
const root=process.env.OPENBOT_UI_ROOT||path.resolve(__dirname,'..');
assert(process.env.OPENBOT_SEMANTIC_EVIDENCE,'Set OPENBOT_SEMANTIC_EVIDENCE to an owned evidence directory');
const out=path.resolve(process.env.OPENBOT_SEMANTIC_EVIDENCE);
const axePath=process.env.AXE_CORE_PATH||require.resolve('axe-core/axe.min.js');
fs.mkdirSync(out,{recursive:true});
const errors=[],checks=[],audits=[];
const rendererHash=()=>require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(root,'renderer/index.html'))).digest('hex');
const sourceSha256=rendererHash();
const inputFiles=['renderer/index.html','renderer/openbot-inspector.js','renderer/openbot-computer-capabilities.js','renderer/openbot-settings.css','renderer/openbot-right-pane-v2.css','renderer/openbot-mcp-skin.js','renderer/openbot-settings-connections.css'];
const inputHashes=()=>Object.fromEntries(inputFiles.map(file=>[file,require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex')]));
const sourceInputs=inputHashes();
const language=process.env.OPENBOT_TEST_LANGUAGE==='en'?'en':'zh-CN';
const agentBranch=process.env.OPENBOT_TEST_AGENT_BRANCH==='1';
const viewport={width:process.env.OPENBOT_TEST_VIEWPORT_WIDTH==='980'?980:1440,height:940};
const colorScheme=process.env.OPENBOT_TEST_COLOR_SCHEME==='dark'?'dark':'light';
const t=(zh,en)=>language==='en'?en:zh;
let browser;
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const {auditIncompleteContrast}=require('./fixtures/semantic-contrast.cjs');
const write=(name,value)=>fs.writeFileSync(path.join(out,name),typeof value==='string'?value:JSON.stringify(value,null,2)+'\n');
async function audit(page,name,selector){
  await page.waitForTimeout(120);
  const scope=page.locator(selector);
  await page.screenshot({path:path.join(out,name+'.png'),animations:'disabled'});
  write(name+'.aria.yml',await scope.ariaSnapshot());
  const started=Date.now();
  const result=await page.evaluate(async selector=>await axe.run(document.querySelector(selector),{resultTypes:['violations','passes','incomplete','inapplicable']}),selector);
  write(name+'.axe.json',result);
  const measured={axeMs:Date.now()-started};
  const controls=scope.locator('input,select,textarea,button,[role="switch"],[role="tab"],summary');
  const inventory=await controls.evaluateAll(elements=>elements.map(e=>{
    const r=e.getBoundingClientRect(),style=getComputedStyle(e);
    // The Playwright AX read below supplies the exported name. Recomputing
    // it via axe here forced another layout walk per node and was overwritten.
    return {id:e.id,tag:e.tagName.toLowerCase(),type:e.type,role:e.getAttribute('role'),labels:Array.from(e.labels||[]).map(l=>l.textContent.trim()),ariaLabel:e.getAttribute('aria-label'),labelledby:e.getAttribute('aria-labelledby'),describedby:e.getAttribute('aria-describedby'),title:e.title,placeholder:e.placeholder,value:e.type==='password'?'[redacted]':e.value,checked:e.checked,expanded:e.getAttribute('aria-expanded'),disabled:e.disabled,visible:!!r.width&&!!r.height&&style.visibility!=='hidden',geometry:{x:r.x,y:r.y,width:r.width,height:r.height},outerHTML:e.outerHTML.slice(0,1400)};
  }));
  // One settings root holds all six pages. Read a display:none subtree once
  // and require its entire AX snapshot to be empty. Every control outside
  // those subtrees keeps its individual read, even if it is offscreen.
  const indexControls=(nodes,selector)=>{
    const cache=new Map();
    function hiddenGroup(p){
      if(!p||p.matches(selector)) return '';
      if(!cache.has(p)){
        const ancestor=hiddenGroup(p.parentElement);
        const hidden=!ancestor&&/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(p.id)&&getComputedStyle(p).display==='none';
        cache.set(p,ancestor||(hidden?p.id:''));
      }
      return cache.get(p);
    }
    return nodes.map(node=>[node.id,node.localName,node.getAttribute('role'),
      node.getClientRects().length?'':hiddenGroup(node.parentElement)]);
  };
  const index=await controls.evaluateAll(indexControls,selector);
  assert.deepEqual(index.map(row=>row.slice(0,3)),inventory.map(c=>[c.id,c.tag,c.role]),
    name+' control identity changed before reading the accessibility tree');
  measured.inventoryMs=Date.now()-started-measured.axeMs;
  const hiddenSnapshots=new Map();
  async function inspectControl(control,i){
    const group=index[i][3];
    if(group){
      assert.equal(control.visible,false,name+' visible control in a hidden panel');
      if(!hiddenSnapshots.has(group)) hiddenSnapshots.set(group,scope.locator('#'+group).ariaSnapshot());
      control.accessibilitySnapshot=await hiddenSnapshots.get(group);
      assert.equal(control.accessibilitySnapshot,'',name+' hidden subtree exposed in the accessibility tree: '+group);
      control.hiddenSubtree=group;
    }else{
      const target=/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(control.id)?scope.locator('#'+control.id):controls.nth(i);
      control.accessibilitySnapshot=await target.ariaSnapshot();
    }
    const first=control.accessibilitySnapshot.split('\n')[0]||'';
    const match=first.match(/^-\s+[\w-]+ "((?:[^"\\]|\\.)*)"/);
    control.accessibleName=match?match[1]:'';
    control.accessibilityExposed=!!first;
  }
  const batchSize=4;
  let offset=0;
  try{
    for(;offset<inventory.length;offset+=batchSize){
      await Promise.all(inventory.slice(offset,offset+batchSize).map((c,i)=>inspectControl(c,offset+i)));
    }
  }finally{
    write(name+'.timing.json',{...measured,completed:Math.min(offset,inventory.length),controls:inventory.length,
      axMs:Date.now()-started-measured.axeMs-measured.inventoryMs});
  }
  assert.deepEqual(await controls.evaluateAll(indexControls,selector),index,
    name+' control identity or hidden panel changed while reading the accessibility tree');
  write(name+'.controls.json',inventory);
  const duplicateIds=await scope.evaluate(root=>{
    const counts=new Map();
    for(const node of document.querySelectorAll('[id]'))counts.set(node.id,(counts.get(node.id)||0)+1);
    return [...new Set([root,...root.querySelectorAll('[id]')].map(e=>e.id)
      .filter(id=>id&&counts.get(id)>1))];
  });
  const switches=inventory.filter(c=>c.role==='switch'&&c.visible);
  const unnamed=switches.filter(c=>!c.accessibleName.trim()).map(c=>c.id||c.outerHTML);
  const contrast=await auditIncompleteContrast(page,result,out,name);
  write(name+'.supplement.json',{duplicateIds,switches:switches.length,unnamed,contrast,
    subtreeReads:hiddenSnapshots.size,individualReads:index.filter(row=>!row[3]).length,
    hiddenControls:index.filter(row=>row[3]).length});
  await step(name+' controls have unique document IDs',()=>assert.deepEqual(duplicateIds,[]));
  await step(name+' visible switches have accessible names',()=>assert.deepEqual(unnamed,[]));
  await step(name+' enabled contrast candidates are visible and reach 4.5:1',()=>{
    assert.deepEqual(contrast.filter(c=>c.enabled!==false&&(!c.hit||!(c.ratio>=4.5))),[]);
  });
  const semanticRules=/^(label|button-name|select-name|input-button-name|input-image-alt|aria-|duplicate-id-aria|heading-order|landmark-unique|color-contrast)/;
  const semantic=result.violations.filter(v=>semanticRules.test(v.id));
  const summary={name,selector,controls:inventory.length,violations:result.violations.map(v=>({id:v.id,impact:v.impact,count:v.nodes.length})),semanticViolations:semantic.map(v=>({id:v.id,targets:v.nodes.map(n=>n.target)})),incomplete:result.incomplete.map(v=>({id:v.id,count:v.nodes.length}))};
  audits.push(summary);write('audit-summary.json',audits);console.log(JSON.stringify(summary));
}
async function step(name,fn){try{await fn();checks.push({name,ok:true});}catch(e){checks.push({name,ok:false,error:e.message});console.error('FAIL '+name+': '+e.message);}}
(async()=>{
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  const page=await browser.newPage({viewport,colorScheme,reducedMotion:'reduce'});
  page.setDefaultTimeout(3000);
  const blockedRequests=[];await denyRendererNetwork(page,blockedRequests);
  await seed(page,{root,language,agentBranch,errors});await page.addScriptTag({path:axePath});
  await appAction(page,'#btn-settings');
  for(const tab of ['general','model','apps','plugins','channels','data']){
    await page.locator('#set-tab-'+tab).click();await audit(page,'global-'+tab,'#set-mask');
    if(tab==='apps')await step('All four MCP appearance names match their visible title with exactly one visible selection',async()=>{
      const cards=page.locator('#set-mask [data-mcp-skin]');
      assert.equal(await cards.count(),4);
      const split=await page.locator('#set-apps-connect-layout').getAttribute('data-split')==='true';
      assert.equal(await cards.locator('.ob-mcp-skin-badge:visible').count(),split?0:1);
      assert.equal(await page.locator('#set-mask [data-mcp-skin][aria-checked="true"]').count(),1);
      for(const card of await cards.all()){
        const title=(await card.locator('.ob-mcp-skin-card-title').innerText()).trim();
        const ax=await card.ariaSnapshot();
        const active=await card.evaluate((el,split)=>{
          if(!el.getClientRects().length)return false;
          if(!split)return el.querySelector('.ob-mcp-skin-badge').getClientRects().length>0;
          const line=getComputedStyle(el,'::after');
          return line.content!=='none'&&parseFloat(line.height)>=2&&parseFloat(line.width)>0&&
            !['transparent','rgba(0, 0, 0, 0)'].includes(line.backgroundColor);
        },split);
        assert.equal(await card.locator('.ob-mcp-skin-badge').isVisible(),!split&&active,title);
        assert.ok(title&&ax.startsWith('- radio "')&&ax.split('"')[1].includes(title),title+' · '+ax);
        assert.equal(ax.includes('[checked]'),active,ax);
        assert.equal(await card.getAttribute('tabindex'),active?'0':'-1');
      }
    });
  }
  await step('Super mode current state and action stay in the localized accessible name after Enter/Space',async()=>{
    const off=t('Super 模式：已关闭（点击开启）','Super mode: Off (click to turn on)');
    const on=t('Super 模式：已开启（点击关闭）','Super mode: On (click to turn off)');
    await page.getByRole('button',{name:off,exact:true}).press('Enter');
    await page.getByRole('button',{name:on,exact:true}).waitFor();
    assert.equal(await page.evaluate(async()=> (await grokbot.superbotStatus()).enabled),true);
    await page.getByRole('button',{name:on,exact:true}).press('Space');
    await page.getByRole('button',{name:off,exact:true}).waitFor();
    assert.equal(await page.evaluate(async()=> (await grokbot.superbotStatus()).enabled),false);
  });
  await page.locator('#set-tab-general').click();
  await step('Global execution progress switches by accessible role/name and Space; saves isolated state',async()=>{
    const control=page.getByRole('switch',{name:t('显示执行进度','Show execution progress'),exact:true});
    const before=await control.isChecked();await control.focus();await control.press('Space');
    await page.waitForFunction(v=>window.__fixture.state.showProgress===v,!before);
    assert.equal(await control.isChecked(),!before);
  });
  await step('Chat font and size change by role/name with bridge readback and rendered CSS',async()=>{
    await page.getByRole('combobox',{name:t('字体','Font'),exact:true}).selectOption('mono');
    await page.waitForFunction(()=>window.__fixture.appearance.chatFont==='mono');
    await page.getByRole('combobox',{name:t('字号','Text size'),exact:true}).selectOption('18');
    await page.waitForFunction(()=>window.__fixture.appearance.chatFontSize===18&&getComputedStyle(document.documentElement).getPropertyValue('--ob-chat-font-size').trim()==='18px');
    await page.getByRole('combobox',{name:t('字体','Font'),exact:true}).selectOption('system');
    await page.getByRole('combobox',{name:t('字号','Text size'),exact:true}).selectOption('14');
  });
  await page.keyboard.press('Escape');await more(page,'#toggle-config');
  await audit(page,'bot-basic','#config-panel');
  await revealInspector(page,'#cfg-temp');
  // Open each real disclosure through its keyboard event; capture all settings groups.
  const disclosures=page.locator('#config-panel details');
  for(let i=0;i<await disclosures.count();i++)if(!await disclosures.nth(i).evaluate(e=>e.open)){
    const summary=disclosures.nth(i).locator(':scope > summary');if(await summary.isVisible())await summary.press('Enter');
  }
  await audit(page,'bot-expanded','#config-panel');
  await step('Bot name edits by role/name persist only to selected isolated Bot',async()=>{
    const textbox=page.getByRole('textbox',{name:/^(名称|Name|Bot 名称|机器人名称)$/});
    await textbox.fill('语义验收伙伴');await textbox.press('Enter');
    await page.waitForFunction(()=>window.__fixture.state.bots.find(b=>b.id==='ui_bot').name==='语义验收伙伴');
  });
  await step('Bot model selects by role/name and updates only its config key',async()=>{
    await page.getByRole('combobox',{name:t('模型名称','Model name'),exact:true}).selectOption('grok-4-fast');
    await page.waitForFunction(()=>window.__fixture.state.bots.find(b=>b.id==='ui_bot').model==='grok-4-fast');
    assert.equal(await page.evaluate(()=>window.__fixture.state.bots.find(b=>b.id==='ui_other').model),'grok-4');
  });
  await step('Bot persona edits by visible purpose label and updates persona',async()=>{
    const textbox=page.getByRole('textbox',{name:/^(说话方式与边界|人设（系统提示词）|Voice and boundaries)$/});
    await textbox.fill('保持语义名称与用途一致。');await textbox.press('Tab');
    await page.waitForFunction(()=>window.__fixture.state.bots.find(b=>b.id==='ui_bot').persona==='保持语义名称与用途一致。');
  });
  await step('Runtime has a stable name, explains its fixed binding and rejects changes',async()=>{
    await revealInspector(page,'#cfg-harness');
    const control=page.getByRole('textbox',{name:t('执行内核','Runtime'),exact:true});
    const bindings=()=>page.evaluate(()=>window.__fixture.state.bots.map(({id,harness,executorBinding})=>({id,harness,executorBinding})));
    const before=await bindings();
    const original=await control.inputValue();
    assert(original.trim());
    assert(await control.evaluate(el=>el.readOnly&&!!document.getElementById(el.getAttribute('aria-describedby'))?.textContent.trim()));
    await control.focus();
    await control.press('ArrowDown');
    await control.evaluate(el=>{el.value='pi';el.dispatchEvent(new Event('change',{bubbles:true}));});
    assert.equal(await control.inputValue(),original);
    assert.deepEqual(await bindings(),before);
  });
  await step('Temperature slider operates by accessible role/name and ArrowLeft',async()=>{
    await revealInspector(page,'#cfg-temp');
    const slider=page.getByRole('slider',{name:/temperature|随机度|温度/i});
    const before=Number(await slider.inputValue());await slider.focus();await slider.press('ArrowLeft');
    await page.waitForFunction(v=>window.__fixture.state.bots.find(b=>b.id==='ui_bot').temperature===v,Number(Math.max(0,before-.1).toFixed(1)));
    assert.equal(await page.evaluate(()=>window.__fixture.state.bots.find(b=>b.id==='ui_other').temperature),.7);
  });
  await audit(page,'bot-after-keyboard','#config-panel');
  if(agentBranch){
    await page.getByRole('button',{name:/^(切换到 |Switch to )Agent fixture/}).press('Enter');
    await revealInspector(page,'#cfg-transport');
    await audit(page,'bot-agent-transport','#config-panel');
    await step('Only host snapshots switch CLI and ACP, both reject stale writes and retain localized, readable controls',
      ()=>require('./fixtures/inspector-transport.cjs').checkTransport(page,language));
    await audit(page,'bot-agent-transport-after','#config-panel');
  }
  const sourceInputsAtEnd=inputHashes();
  checks.push({name:'Renderer and relevant UI inputs unchanged during audit',ok:rendererHash()===sourceSha256&&JSON.stringify(sourceInputs)===JSON.stringify(sourceInputsAtEnd)});
  const report={scope:'Actual complete renderer/index.html and actual styles/i18n in headless Chromium with synthetic in-memory desktop bridge adapted from test/dialog-layout.e2e.js. Browser DOM accessibility only; not native macOS AX or whole-app conformance.',root,language,agentBranch,viewport,colorScheme,browserVersion:browser.version(),sourceSha256,sourceSha256AtEnd:rendererHash(),sourceInputs,sourceInputsAtEnd,axeVersion:await page.evaluate(()=>axe.version),checks,audits,errors,blockedRequests,limitations:['No Electron/preload/main-process persistence','No paid model, health check, production profile or task execution','Violations and incomplete retained without exclusions; exit gate covers semantic naming/ARIA, heading order, landmark uniqueness, confirmed color contrast violations and keyboard checks only']};
  write('verification.json',report);
  const defects=audits.some(a=>a.semanticViolations.length)||checks.some(c=>!c.ok)||errors.length;
  process.exitCode=defects?1:0;
})().catch(e=>{write('fatal.json',{error:e.stack,errors,audits,checks});console.error(e);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();});
