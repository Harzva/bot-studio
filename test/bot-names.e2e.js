'use strict';
// Exercise actual desktop persistence in isolated data; never use a paid provider.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..'),{_electron:electron}=require('playwright-core');
const appPath=process.argv[2],out=process.env.OPENBOT_NAMES_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-names-evidence-'));
const data=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-names-')),statePath=path.join(data,'bots.json');
fs.mkdirSync(out,{recursive:true});
const bots=[['门门','peek'],['莓莓','strawberry'],['蕉蕉','banana'],['菇菇','mushroom'],['冻冻','jelly'],['墨墨','ink']].map(([name,avatar],i)=>({id:'names_'+i,name,avatar:'pal-'+avatar,color:'#5b8cff',model:'',temperature:.7,toolsEnabled:false,messages:i===0?[{role:'user',text:'这是一条用于界面验收的消息。'},{role:'bot',text:'可以直接给伙伴起个自己喜欢的名字，聊天记录会保留在这里。'}]:[],files:[],skills:[],persona:'',channels:{},memory:{profile:'',journal:[]}}));
// Start with exactly the six supplied Bots, without automatic sample Bots.
fs.writeFileSync(path.join(data,'config.json'),JSON.stringify({studioVaultInitialization:'empty',profiles:[]}));
fs.writeFileSync(statePath,JSON.stringify({version:6,bots,activeId:bots[0].id,primaryBotId:bots[0].id,configOpen:false,view:'chat',companionMode:'natural',boardDrafts:{names_0:'矩阵里尚未发送的草稿'},shared:{files:[],skills:[]}}));
const env={...process.env,OPENBOT_USERDATA:data};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
const checks=[],errors=[],requests=[];let app,page,win;
const check=(name,value)=>{assert.ok(value,name);checks.push(name);console.log('PASS '+name);};
const read=()=>JSON.parse(fs.readFileSync(statePath,'utf8'));
const savedName=async(id,name)=>{await page.waitForFunction(async([id,name])=>(await window.grokbot.loadState()).bots.find(b=>b.id===id)?.name===name,[id,name]);};
const shot=async(name)=>{await page.screenshot({path:path.join(out,name+'.png')});};
const sidebar=id=>page.locator('.bot-item[data-id="'+id+'"]');
const card=id=>page.locator('.ob-board-panel[data-bot-id="'+id+'"]');
const input=()=>page.locator('.bot-name-input');
async function launch(){
  app=await electron.launch({executablePath:appPath?path.join(appPath,'Contents/MacOS/OpenBot'):require('electron'),args:appPath?[]:[root],cwd:root,env,timeout:45000});
  page=await app.firstWindow();page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(/^https?:/.test(r.url()))requests.push(r.url());});
  await page.waitForSelector('#bot-header .hd-name');win=await app.browserWindow(page);await win.evaluate(w=>w.setSize(1440,940));
  await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
}
(async()=>{
  await launch();await page.mouse.move(1100,500);
  await sidebar('names_1').waitFor({state:'visible'});
  await page.waitForFunction(()=>{
    const row=document.querySelector('#bot-list .bot-item[data-id="names_1"]');
    const edit=row?.querySelector('.bot-rename');
    return edit&&!row.matches(':hover,:focus-within')&&edit.getAnimations().every(item=>item.playState!=='running');
  });
  const still=await sidebar('names_1').locator('.bot-rename').evaluate(e=>({
    opacity:getComputedStyle(e).opacity,hovered:e.closest('.bot-item').matches(':hover,:focus-within'),
    hover:matchMedia('(hover: hover)').matches,coarse:matchMedia('(pointer: coarse)').matches}));
  console.log('Rename idle state',JSON.stringify(still));
  check('Rename controls stay quiet before hover or keyboard focus',still.opacity==='0'&&!still.hovered);
  await page.fill('#chat-input','不要丢失这段聊天草稿。');
  await sidebar('names_1').hover();await sidebar('names_1').locator('.bot-rename').click();
  check('One click edits a different Bot without changing the current conversation',await input().inputValue()==='莓莓' && await sidebar('names_0').evaluate(e=>e.classList.contains('active')) && await page.locator('#chat-input').inputValue()==='不要丢失这段聊天草稿。');
  check('The old name is selected and keyboard editing has instructions',await input().evaluate(e=>document.activeElement===e && e.selectionStart===0 && e.selectionEnd===e.value.length && !!document.getElementById(e.getAttribute('aria-describedby'))));
  await input().fill('  小番茄  ');await shot('sidebar-rename');await input().press('Enter');await savedName('names_1','小番茄');
  check('Enter trims and saves the new name, with focus returned to the edit button',await sidebar('names_1').locator('.bot-name-text').textContent()==='小番茄' && await sidebar('names_1').locator('.bot-rename').evaluate(e=>document.activeElement===e));
  const rename=page.locator('#bot-header .bot-rename');await rename.focus();await rename.press('Enter');await input().fill('不保存这个名字');await input().press('Escape');
  check('Escape keeps the original name and restores keyboard focus',await input().count()===0 && await rename.evaluate(e=>document.activeElement===e) && await page.locator('#bot-header .bot-name-text').textContent()==='门门');
  await rename.press('Enter');await input().fill('   ');await input().press('Enter');
  check('An empty name cannot be saved and remains editable',await input().getAttribute('aria-invalid')==='true' && read().bots[0].name==='门门');
  await input().fill('小管家');
  await input().evaluate(e=>{e.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));e.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}));});
  check('Chinese composition does not accidentally commit a name',await input().count()===1 && read().bots[0].name==='门门');
  await input().evaluate(e=>e.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true})));
  await input().press('Enter');await savedName('names_0','小管家');
  check('Header, sidebar and avatar accessible labels agree after keyboard renaming',await sidebar('names_0').locator('.bot-name-text').textContent()==='小管家' && await page.locator('#btn-avatar').getAttribute('aria-label')==='更换 小管家 的形象');
  await rename.click();await input().fill('我的小管家');await page.click('#btn-more');await savedName('names_0','我的小管家');
  check('Clicking away saves without swallowing the next action',await page.locator('#more-menu').isVisible() && await page.locator('#chat-input').inputValue()==='不要丢失这段聊天草稿。');
  await page.click('#toggle-config');
  const {revealInspector}=require('./ui-helpers');await revealInspector(page,'#cfg-name');
  await page.fill('#cfg-name','');await page.locator('#cfg-name').press('Enter');
  check('Advanced settings uses the same nonempty-name rule',await page.locator('#cfg-name').inputValue()==='我的小管家' && read().bots[0].name==='我的小管家');
  await page.fill('#cfg-name','小管家');await page.locator('#cfg-name').press('Enter');await savedName('names_0','小管家');
  await page.click('#btn-more');await page.click('#toggle-config');
  await page.click('#btn-organize');
  await page.click('[data-org-tab="bots"]');
  check('The work list immediately uses the customized name',await page.locator('[data-org-bot-open="names_0"] .org-row-title').textContent()==='小管家主 BOT');
  await page.click('#org-close');
  await page.waitForFunction(()=>!document.querySelector('#toast').classList.contains('show'));await page.locator('.header-identity').hover();await shot('chat-names');
  await page.click('[data-view="board"]');await page.waitForSelector('.ob-board-panel');
  await page.locator('.ob-board-mode-controls [data-board-mode="canvas"]').click();
  await page.locator('.ob-board-toolbar').hover();await page.click('[data-canvas="fit"]');
  const before=read(),positions=await page.locator('.ob-board-panel').evaluateAll(es=>es.map(e=>({id:e.dataset.botId,left:e.style.left,top:e.style.top,width:e.offsetWidth,height:e.offsetHeight})));
  const names=['小管家','小番茄','灵感蕉','菇问','冻冻','墨宝'];
  for(let i=2;i<names.length;i++){
    const el=card('names_'+i);await el.locator('.ob-board-panel-head').hover();await el.locator('.bot-rename').click();
    await input().fill(names[i]);if(i===2)await shot('matrix-rename');await input().press('Enter');await savedName('names_'+i,names[i]);
  }
  check('Every matrix Bot can be renamed independently',JSON.stringify(await page.locator('.ob-board-panel .bot-name-text').allTextContents())===JSON.stringify(names));
  check('Renaming preserves exact Bot IDs, messages, models, characters, permissions and memory',read().bots.every((b,i)=>['id','avatar','color','model','messages','memory','persona','toolsEnabled','channels','files','skills'].every(k=>JSON.stringify(b[k])===JSON.stringify(before.bots[i][k]))));
  check('Renaming preserves the matrix draft and equal window positions',await card('names_0').locator('textarea').inputValue()==='矩阵里尚未发送的草稿' && JSON.stringify(positions)===JSON.stringify(await page.locator('.ob-board-panel').evaluateAll(es=>es.map(e=>({id:e.dataset.botId,left:e.style.left,top:e.style.top,width:e.offsetWidth,height:e.offsetHeight})))));
  const longName='这是一个二十个汉字长度的机器人伙伴名称呀';
  await card('names_5').locator('.bot-rename').focus();await page.keyboard.press('Enter');await input().fill(longName);
  check('The name field enforces the existing twenty-character limit',await input().getAttribute('maxlength')==='20' && (await input().inputValue()).length===20);
  await input().press('Escape');
  await card('names_5').locator('.bot-rename').click();await input().fill('<b>墨宝</b>');await input().press('Enter');await savedName('names_5','<b>墨宝</b>');
  check('Names are displayed as text, never interpreted as HTML',await card('names_5').locator('.bot-name-text').textContent()==='<b>墨宝</b>' && await card('names_5').locator('.bot-name-text b').count()===0);
  await card('names_5').locator('.bot-rename').click();await input().fill('墨宝');await input().press('Enter');await savedName('names_5','墨宝');
  await page.mouse.move(240,110);await shot('matrix-names');await page.emulateMedia({colorScheme:'dark'});await card('names_1').locator('.bot-rename').focus();await page.keyboard.press('Enter');await shot('matrix-rename-dark');await input().press('Escape');
  await page.emulateMedia({colorScheme:'light'});await win.evaluate(w=>w.setSize(1024,780));await page.click('[data-view="chat"]');await rename.focus();await rename.press('Enter');await shot('compact-rename');
  check('Compact header keeps the name input inside its identity area',await input().evaluate(e=>{const b=e.getBoundingClientRect(),h=e.closest('.header-identity').getBoundingClientRect();return b.width>=70&&b.right<=h.right+1&&b.left>=h.left;}));
  check('The edit focus border is fully visible and the primary marker makes room',await input().evaluate(e=>{const h=e.closest('.hd-name');return getComputedStyle(h).overflow==='visible'&&getComputedStyle(h.querySelector('.primary-mark')).display==='none';}));
  await input().press('Escape');await page.click('[data-view="board"]');
  await app.close();app=null;await launch();await page.waitForSelector('.ob-board-panel');
  check('All customized names and independent drafts survive a full app restart',JSON.stringify(await page.locator('.ob-board-panel .bot-name-text').allTextContents())===JSON.stringify(names) && await card('names_0').locator('textarea').inputValue()==='矩阵里尚未发送的草稿');
  check('No renderer errors or external model requests',errors.length===0&&requests.length===0);
  const identity=await app.evaluate(({app})=>({path:app.getAppPath(),version:app.getVersion(),packaged:app.isPackaged}));
  await app.close();app=null;
  fs.writeFileSync(path.join(out,'bot-names-verification.json'),JSON.stringify({ok:true,at:new Date().toISOString(),appPath:appPath||null,identity,data,checks,errors,requests,screenshots:fs.readdirSync(out).filter(n=>n.endsWith('.png'))},null,2)+'\n');
})().catch(async e=>{console.error(e);if(page)await page.screenshot({path:path.join(out,'failure.png')}).catch(()=>{});if(app)await app.close().catch(()=>{});process.exitCode=1;});
