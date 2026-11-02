'use strict';
// Real renderer + shared in-memory bridge. Background snapshots exercise normal repaint.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const {seed}=require('./settings-renderer-fixture.cjs');
const {revealInspector,appAction}=require('./ui-helpers');
const root=process.env.OPENBOT_UI_ROOT||path.resolve(__dirname,'..');
const out=process.env.OPENBOT_INSPECTOR_EVIDENCE;
assert(out,'Set OPENBOT_INSPECTOR_EVIDENCE to an owned output directory');
fs.mkdirSync(out,{recursive:true});
const language=process.env.OPENBOT_TEST_LANGUAGE==='en'?'en':'zh-CN';
const checks=[],errors=[],requests=[];
const hash=file=>require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex');
const inputs=()=>Object.fromEntries(['renderer/index.html','renderer/openbot-inspector.js','renderer/openbot-dialogs.js','renderer/openbot-settings.css'].map(f=>[f,hash(f)]));
const sourceInputs=inputs();
let browser;
async function check(name,fn){
  try{await fn();checks.push({name,ok:true});}
  catch(error){checks.push({name,ok:false,error:error.message});}
  console.log(JSON.stringify(checks.at(-1)));
}
(async()=>{
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:940},reducedMotion:'reduce'});
  page.setDefaultTimeout(5000);
  await page.route(/^https?:/,route=>{requests.push(route.request().url());return route.abort();});
  await seed(page,{root,language,agentBranch:true,errors});
  const repaint=()=>page.evaluate(()=>window.__fixture.stateChanged(JSON.parse(JSON.stringify(window.__fixture.state))));
  const focused=selector=>page.locator(selector).evaluate(el=>document.activeElement===el);
  const selectText=(selector,start,end)=>page.locator(selector).evaluate((el,{start,end})=>{el.focus();el.setSelectionRange(start,end);},{start,end});
  await check('Same-Bot background refresh preserves a name selection',async()=>{
    await revealInspector(page,'#cfg-name');
    await selectText('#cfg-name',0,1);
    await repaint();
    assert.deepEqual(await page.locator('#cfg-name').evaluate(el=>[document.activeElement===el,el.selectionStart,el.selectionEnd]),[true,0,1]);
  });
  await check('Persona refresh preserves its selection, text and scroll',async()=>{
    await revealInspector(page,'#cfg-persona');
    await page.locator('#cfg-persona').fill('边界与协作。\n'.repeat(35));
    await page.waitForFunction(()=>window.__fixture.state.bots.find(b=>b.id==='ui_bot').persona.length>100);
    await selectText('#cfg-persona',3,10);
    const before=await page.locator('#cfg-persona').evaluate(el=>{el.scrollTop=40;return {value:el.value,scrollTop:el.scrollTop};});
    await repaint();
    const after=await page.locator('#cfg-persona').evaluate(el=>({active:document.activeElement===el,start:el.selectionStart,end:el.selectionEnd,value:el.value,scrollTop:el.scrollTop}));
    assert.equal(after.active,true);assert.equal(after.start,3);assert.equal(after.end,10);assert.equal(after.value,before.value);assert.ok(Math.abs(after.scrollTop-before.scrollTop)<=1);
    await page.screenshot({path:path.join(out,'persona-selection.png')});
  });
  await check('An external value change is rendered without restoring a stale selection',async()=>{
    await revealInspector(page,'#cfg-persona');await selectText('#cfg-persona',1,5);
    await page.evaluate(()=>{const next=JSON.parse(JSON.stringify(window.__fixture.state));next.bots.find(b=>b.id==='ui_bot').persona='外部更新后的边界';window.__fixture.stateChanged(next);});
    assert.equal(await page.locator('#cfg-persona').inputValue(),'外部更新后的边界');
    assert.equal(await focused('#cfg-persona'),false);
  });
  await check('CLI to ACP to CLI keeps focus on the recreated transport control',async()=>{
    await page.getByRole('button',{name:/^(切换到 |Switch to )Agent fixture/}).click();
    await revealInspector(page,'#cfg-transport');await page.locator('#cfg-transport').focus();
    await page.locator('#cfg-transport').selectOption('acp');
    assert.equal(await page.locator('#cfg-transport').inputValue(),'acp');assert.equal(await focused('#cfg-transport'),true);
    await page.locator('#cfg-transport').selectOption('cli');
    assert.equal(await page.locator('#cfg-transport').inputValue(),'cli');assert.equal(await focused('#cfg-transport'),true);
    assert.equal(await page.evaluate(()=>window.__fixture.dispatches.length),0);
  });
  await check('Switching Bots does not carry the previous control focus into the new Bot',async()=>{
    await page.locator('#cfg-transport').focus();
    await page.getByRole('button',{name:/^(切换到 |Switch to )未修改伙伴/}).click();
    assert.equal(await page.locator('#cfg-name').inputValue(),'未修改伙伴');
    assert.equal(await page.locator('#config-panel').evaluate(p=>p.contains(document.activeElement)),false);
  });
  await check('A visible settings dialog keeps its search focus during a background refresh',async()=>{
    await appAction(page,'#btn-settings');await page.locator('#set-search').focus();
    await repaint();
    assert.equal(await focused('#set-search'),true);
    assert.equal(await page.locator('#set-mask').isVisible(),true);
    await page.keyboard.press('Escape');
  });
  await check('Focus metadata is not persisted into Bot settings',async()=>{
    const state=await page.evaluate(()=>window.__fixture.state);
    assert.ok(state.bots.every(bot=>!Object.hasOwn(bot,'tagFocus')&&!Object.hasOwn(bot,'focus')));
    assert.equal(await page.evaluate(()=>window.__fixture.tasks.length+window.__fixture.approvals.length),0);
  });
  checks.push({name:'Relevant renderer inputs stable during checks',ok:JSON.stringify(sourceInputs)===JSON.stringify(inputs())});
  const result={scope:'Headless Chromium real renderer with synthetic state and bridge notifications; no native AX, installed App, real profile or model.',language,sourceInputs,sourceInputsAtEnd:inputs(),checks,errors,blockedRequests:requests};
  fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify(result,null,2)+'\n');
  process.exitCode=checks.some(c=>!c.ok)||errors.length||requests.length?1:0;
})().catch(error=>{fs.writeFileSync(path.join(out,'fatal.json'),JSON.stringify({error:error.stack,checks,errors},null,2));console.error(error);process.exitCode=1;}).finally(async()=>{await browser?.close();});
