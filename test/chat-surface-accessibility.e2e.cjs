'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {chromium}=require('playwright-core');
const {seed}=require('./settings-renderer-fixture.cjs');
const {revealInspector}=require('./ui-helpers');
const root=process.env.OPENBOT_UI_ROOT||path.resolve(__dirname,'..'),out=process.env.OPENBOT_CHAT_SURFACE_EVIDENCE;
assert(out&&process.env.AXE_CORE_PATH,'Set OPENBOT_CHAT_SURFACE_EVIDENCE and AXE_CORE_PATH');fs.mkdirSync(out,{recursive:true});
const errors=[],requests=[],audits=[];let browser;
const inputs=()=>Object.fromEntries(['renderer/index.html','renderer/openbot-inspector.js','renderer/openbot-settings.css','renderer/openbot-chat-layout.js','renderer/openbot-chat-layout.css'].map(n=>[n,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,n))).digest('hex')]));
const sourceInputs=inputs();
async function audit(page,name,selector){
  const result=await page.evaluate(async selector=>axe.run(document.querySelector(selector),{resultTypes:['violations','passes','incomplete','inapplicable']}),selector);
  fs.writeFileSync(path.join(out,name+'.axe.json'),JSON.stringify(result,null,2)+'\n');
  await page.screenshot({path:path.join(out,name+'.png'),animations:'disabled'});
  fs.writeFileSync(path.join(out,name+'.aria.yml'),await page.locator(selector).ariaSnapshot());
  const row={name,selector,violations:result.violations.map(v=>({id:v.id,targets:v.nodes.map(n=>n.target)})),incomplete:result.incomplete.map(v=>({id:v.id,count:v.nodes.length}))};
  audits.push(row);console.log(JSON.stringify(row));
}
(async()=>{
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  for(const variant of [{language:'zh-CN',width:1440,colorScheme:'light'},{language:'en',width:1440,colorScheme:'light'},{language:'zh-CN',width:980,colorScheme:'dark'},{language:'en',width:640,colorScheme:'light'}]){
    const prefix=variant.language+'-'+variant.width+'-'+variant.colorScheme;
    const page=await browser.newPage({viewport:{width:variant.width,height:940},colorScheme:variant.colorScheme,reducedMotion:'reduce'});page.setDefaultTimeout(5000);
    await page.route(/^https?:/,r=>{requests.push(r.request().url());return r.abort();});
    await seed(page,{root,language:variant.language,errors});await page.addScriptTag({path:process.env.AXE_CORE_PATH});
    await page.locator('#chat-input').fill('Draft with enough detail for a careful review.\n'.repeat(35));
    await audit(page,prefix+'-composer','.chat-input-bar');
    await page.locator('#composer-expand').click();await audit(page,prefix+'-expanded','.chat-input-bar');
    await page.locator('#composer-focus').click();await audit(page,prefix+'-focused','.chat-input-bar');
    await page.locator('#composer-focus').click();
    await revealInspector(page,'#cfg-name');await audit(page,prefix+'-inspector-header','.inspector-header');
    assert.equal(await page.evaluate(()=>window.__fixture.dispatches.length+window.__fixture.tasks.length+window.__fixture.approvals.length),0);
    await page.close();
  }
  const sourceInputsAtEnd=inputs();const stable=JSON.stringify(sourceInputs)===JSON.stringify(sourceInputsAtEnd);
  fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({scope:'Target composer modes and inspector header in actual renderer, headless Chromium, isolated in-memory bridge; not whole App/native AX/real account.',audits,errors,blockedRequests:requests,sourceInputs,sourceInputsAtEnd,stable},null,2)+'\n');
  process.exitCode=audits.some(a=>a.violations.length)||errors.length||requests.length||!stable?1:0;
})().catch(error=>{fs.writeFileSync(path.join(out,'fatal.json'),JSON.stringify({error:error.stack,audits,errors},null,2));console.error(error);process.exitCode=1;}).finally(async()=>{await browser?.close();});
