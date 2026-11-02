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
const inputFiles=['renderer/index.html','renderer/openbot-inspector.js','renderer/openbot-computer-capabilities.js','renderer/openbot-settings.css'];
const inputHashes=()=>Object.fromEntries(inputFiles.map(file=>[file,require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex')]));
const sourceInputs=inputHashes();
const language=process.env.OPENBOT_TEST_LANGUAGE==='en'?'en':'zh-CN';
const agentBranch=process.env.OPENBOT_TEST_AGENT_BRANCH==='1';
const viewport={width:process.env.OPENBOT_TEST_VIEWPORT_WIDTH==='980'?980:1440,height:940};
const colorScheme=process.env.OPENBOT_TEST_COLOR_SCHEME==='dark'?'dark':'light';
const t=(zh,en)=>language==='en'?en:zh;
let browser;
const {seed}=require('./settings-renderer-fixture.cjs');
const write=(name,value)=>fs.writeFileSync(path.join(out,name),typeof value==='string'?value:JSON.stringify(value,null,2)+'\n');
async function audit(page,name,selector){
  await page.waitForTimeout(120);
  const scope=page.locator(selector);
  await page.screenshot({path:path.join(out,name+'.png'),animations:'disabled'});
  write(name+'.aria.yml',await scope.ariaSnapshot());
  const result=await page.evaluate(async selector=>await axe.run(document.querySelector(selector),{resultTypes:['violations','passes','incomplete','inapplicable']}),selector);
  write(name+'.axe.json',result);
  const inventory=await scope.locator('input,select,textarea,button,[role="switch"],[role="tab"],summary').evaluateAll(elements=>elements.map(e=>{
    const r=e.getBoundingClientRect(),style=getComputedStyle(e);
    let accessibleName='';try{accessibleName=axe.commons.text.accessibleText(e);}catch{}
    return {id:e.id,tag:e.tagName.toLowerCase(),type:e.type,role:e.getAttribute('role'),accessibleName,labels:Array.from(e.labels||[]).map(l=>l.textContent.trim()),ariaLabel:e.getAttribute('aria-label'),labelledby:e.getAttribute('aria-labelledby'),describedby:e.getAttribute('aria-describedby'),title:e.title,placeholder:e.placeholder,value:e.type==='password'?'[redacted]':e.value,checked:e.checked,expanded:e.getAttribute('aria-expanded'),disabled:e.disabled,visible:!!r.width&&!!r.height&&style.visibility!=='hidden',geometry:{x:r.x,y:r.y,width:r.width,height:r.height},outerHTML:e.outerHTML.slice(0,1400)};
  }));
  const controls=scope.locator('input,select,textarea,button,[role="switch"],[role="tab"],summary');
  await Promise.all(inventory.map(async(control,i)=>{
    control.accessibilitySnapshot=await controls.nth(i).ariaSnapshot();
    const first=control.accessibilitySnapshot.split('\n')[0]||'';
    const match=first.match(/^-\s+[\w-]+ "((?:[^"\\]|\\.)*)"/);
    control.accessibleName=match?match[1]:'';
    control.accessibilityExposed=!!first;
  }));
  write(name+'.controls.json',inventory);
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
  const blockedRequests=[];await page.route(/^https?:/,r=>{blockedRequests.push(r.request().url());return r.abort();});
  await seed(page,{root,language,agentBranch,errors});await page.addScriptTag({path:axePath});
  await appAction(page,'#btn-settings');
  for(const tab of ['general','model','apps','data']){
    await page.locator('#set-tab-'+tab).click();await audit(page,'global-'+tab,'#set-mask');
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
  await step('Bot harness selects by role/name and updates only harness',async()=>{
    await page.getByRole('combobox',{name:t('执行内核','Runtime'),exact:true}).selectOption('pi');
    await page.waitForFunction(()=>window.__fixture.state.bots.find(b=>b.id==='ui_bot').harness==='pi');
  });
  await step('Temperature slider operates by accessible role/name and ArrowLeft',async()=>{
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
    await step('Legacy AgentBot transport has localized name and available CLI/ACP options; saves both without executing an agent',async()=>{
      const control=()=>page.getByRole('combobox',{name:t('运行方式','Execution mode'),exact:true});
      const options=await control().locator('option').evaluateAll(nodes=>nodes.map(n=>({value:n.value,name:n.textContent,disabled:n.disabled})));
      assert.deepEqual(options.map(o=>o.value),['cli','acp']);
      assert.ok(options.every(o=>!o.disabled&&o.name.includes(o.value.toUpperCase())));
      assert.equal(await control().inputValue(),'cli');
      await control().selectOption('acp');
      await page.waitForFunction(()=>window.__fixture.state.bots.find(b=>b.id==='ui_agent').agent.transport==='acp');
      assert.equal(await control().inputValue(),'acp');
      await control().selectOption('cli');
      await page.waitForFunction(()=>window.__fixture.state.bots.find(b=>b.id==='ui_agent').agent.transport==='cli');
      assert.equal(await control().inputValue(),'cli');
      assert.equal(await page.evaluate(()=>window.__fixture.state.bots.find(b=>b.id==='ui_bot').agent||null),null);
      assert.equal(await page.evaluate(()=>window.__fixture.dispatches.length+window.__fixture.tasks.length),0);
    });
    await audit(page,'bot-agent-transport-after','#config-panel');
  }
  const sourceInputsAtEnd=inputHashes();
  checks.push({name:'Renderer and relevant UI inputs unchanged during audit',ok:rendererHash()===sourceSha256&&JSON.stringify(sourceInputs)===JSON.stringify(sourceInputsAtEnd)});
  const report={scope:'Actual complete renderer/index.html and actual styles/i18n in headless Chromium with synthetic in-memory desktop bridge adapted from test/dialog-layout.e2e.js. Browser DOM accessibility only; not native macOS AX or whole-app conformance.',root,language,agentBranch,viewport,colorScheme,browserVersion:browser.version(),sourceSha256,sourceSha256AtEnd:rendererHash(),sourceInputs,sourceInputsAtEnd,axeVersion:await page.evaluate(()=>axe.version),checks,audits,errors,blockedRequests,limitations:['No Electron/preload/main-process persistence','No paid model, health check, production profile or task execution','Violations and incomplete retained without exclusions; exit gate covers semantic naming/ARIA, heading order, landmark uniqueness, confirmed color contrast violations and keyboard checks only']};
  write('verification.json',report);
  const defects=audits.some(a=>a.semanticViolations.length)||checks.some(c=>!c.ok)||errors.length;
  process.exitCode=defects?1:0;
})().catch(e=>{write('fatal.json',{error:e.stack,errors,audits,checks});console.error(e);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();});
