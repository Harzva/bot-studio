'use strict';
// Actual Electron, isolated sample identities, no model credentials or external services.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {_electron}=require('playwright-core');
const repo=path.resolve(__dirname,'..'),appPath=process.argv[2];
const out=process.env.OPENBOT_NATIVE_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-native-ui-evidence-'));
const data=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-native-ui-data-'));
fs.mkdirSync(out,{recursive:true});
const bots=[['HarvisBrain','orbit'],['资料伙伴','pal-sprout'],['写作伙伴','pal-strawberry'],['执行伙伴','pal-jelly'],['审阅伙伴','pal-ink']].map(([name,avatar],i)=>({id:'native_'+i,name,avatar,color:'#5b8cff',model:'',toolsEnabled:false,temperature:.7,messages:[],files:[],skills:[],persona:'',channels:{},memory:{profile:'',journal:[]}}));
bots[0].messages=[{role:'user',text:'帮我整理今天的工作。'},{role:'bot',text:'可以把任务交给我，也可以在工作区查看每位伙伴。\n\n先从你最想完成的一件事开始。'}];
fs.writeFileSync(path.join(data,'bots.json'),JSON.stringify({version:6,bots,activeId:'native_0',primaryBotId:'native_0',orgMinimal:true,configOpen:false,view:'chat',companionMode:'natural',shared:{files:[],skills:[]}}));
const env={...process.env,OPENBOT_USERDATA:data};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
const errors=[],requests=[],checks=[];let app,page;
const check=(name,ok)=>{assert.ok(ok,name);checks.push(name);console.log('PASS '+name);};
const saved=()=>JSON.parse(fs.readFileSync(path.join(data,'bots.json'),'utf8'));
async function shot(name){await page.waitForTimeout(160);await page.screenshot({path:path.join(out,name+'.png')});}
async function launch(){
  app=await _electron.launch({executablePath:appPath?path.join(appPath,'Contents/MacOS/OpenBot'):require('electron'),args:appPath?[]:[repo],cwd:repo,env,timeout:45000});
  page=await app.firstWindow();page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(/^https?:/.test(r.url()))requests.push(r.url());});
  await page.waitForSelector('#btn-more');await (await app.browserWindow(page)).evaluate(w=>w.setSize(1440,940));
  await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
}
(async()=>{
  await launch();await page.mouse.click(240,90);await shot('harvis-chat');
  check('Existing primary identity displays the approved blue role without rewriting saved data',await page.locator('#btn-avatar [data-avatar="orbit"] svg[data-character="capsule"]').count()===1&&saved().bots[0].avatar==='orbit');
  await page.click('#btn-avatar');
  check('Retired black roles are absent from the character picker',await page.locator('#bot-appearance-popover .avatar-option').count()===32&&await page.locator('#bot-appearance-popover .avatar-legacy').count()===0&&await page.locator('#bot-appearance-popover button.avatar-option[data-avatar="pal-capsule"]').getAttribute('aria-pressed')==='true');
  await shot('approved-character-picker');await page.keyboard.press('Escape');
  check('Four idle workers are discoverable without claiming they are working',await page.locator('[data-open-jarvis-work]').innerText()==='4 位伙伴'&&!/后台工作/.test(await page.locator('#bot-list').innerText()));
  await page.click('[data-open-jarvis-work]');await page.click('[data-org-tab="bots"]');
  check('The quiet worker entry still opens the actual organization',await page.locator('#org-drawer').isVisible()&&await page.locator('#org-body .org-bot-row').count()===5);
  await shot('harvis-workspace');await page.click('#org-close');
  await page.locator('#btn-more').press('ArrowDown');await shot('harvis-menu');
  check('More menu labels stay horizontal at useful target widths',await page.locator('#more-menu .more-item').evaluateAll(items=>items.length===4&&items.every(e=>e.getBoundingClientRect().width>=180&&e.querySelector('.ob-action-label').getBoundingClientRect().height<28)));
  await page.keyboard.press('End');check('Menu keyboard navigation reaches advanced settings',await page.locator('#toggle-config').evaluate(e=>document.activeElement===e));
  await page.keyboard.press('ArrowUp');await page.keyboard.press('Enter');await page.waitForSelector('#ctx-mask:not(.hidden)');await page.keyboard.press('Escape');
  check('Closing context restores focus to the real More trigger',await page.locator('#btn-more').evaluate(e=>document.activeElement===e));
  await page.click('[data-view="space"]');await shot('harvis-space');
  check('Empty workspace starts with no exposed creation or memory form',await page.locator('#new-file').isHidden()&&await page.locator('#new-skill').isHidden()&&await page.locator('#new-journal').isHidden()&&await page.locator('#mem-profile').isHidden());
  await page.locator('.space-help>summary').press('Enter');
  check('Browser scope and screenshot folder remain discoverable',await page.locator('#scr-reveal').isVisible()&&(await page.locator('.space-help').innerText()).includes('暂不支持完整系统桌面'));
  await page.locator('.space-help>summary').press('Enter');
  await page.locator('#profile-edit>summary').press('Enter');await page.fill('#mem-profile','回复简洁，重要事项分条说明。');await page.locator('#profile-edit>summary').click();
  check('A collapsed memory editor shows the newly saved preference',await page.locator('.profile-excerpt').innerText()==='回复简洁，重要事项分条说明。');
  await page.locator('#file-create>summary').press('Enter');await page.fill('#new-file','今日安排.md');await page.locator('#new-file').press('Enter');
  await page.locator('#skill-create>summary').press('Enter');await page.fill('#new-skill','写作习惯');await page.locator('#new-skill').press('Enter');
  await page.locator('#journal-create>summary').press('Enter');await page.fill('#new-journal','每周五复盘本周进度');await page.locator('#new-journal').press('Enter');
  await page.waitForFunction(()=>!document.querySelector('#toast').classList.contains('show'));await shot('harvis-space-with-content');
  const state=saved();check('File, skill, preference and journal save only to the intended Bot',state.bots[0].files[0].name==='今日安排.md'&&state.bots[0].skills[0].name==='写作习惯'&&state.bots[0].memory.journal[0].text==='每周五复盘本周进度'&&state.bots[0].memory.profile==='回复简洁，重要事项分条说明。'&&state.bots.slice(1).every(b=>!b.files.length&&!b.skills.length&&!b.memory.profile&&!b.memory.journal.length));
  await page.click('#btn-cloud');await page.waitForSelector('#cloud-mask:not(.hidden)');await shot('cloud-choices');
  await page.click('#cloud-existing');check('0.9.2 cloud connection flow remains reachable',await page.locator('[data-cloud-step="existing"]').isVisible());await page.click('#cloud-close');
  check('Cloud dialog returns to its sidebar entry',await page.locator('#btn-cloud').evaluate(e=>document.activeElement===e));
  await page.click('[data-view="chat"]');await page.fill('#chat-input','这是一条未发送的草稿。');await page.click('#btn-settings');await shot('harvis-settings');await page.click('#set-close');
  check('Global settings preserves the current draft',await page.locator('#chat-input').inputValue()==='这是一条未发送的草稿。');await page.fill('#chat-input','');
  for(const width of [1280,1024]){
    await (await app.browserWindow(page)).evaluate((w,n)=>w.setSize(n,820),width);await page.click('[data-view="space"]');
    check('Workspace fits without horizontal clipping at '+width+'px',await page.locator('#space-view').evaluate(e=>e.scrollWidth<=e.clientWidth));
    check('HarvisBrain name remains fully readable at '+width+'px',await page.locator('#bot-list .bot-name-text').evaluate(e=>e.scrollWidth<=e.clientWidth));
    await page.click('#btn-more');check('Menu stays inside the window at '+width+'px',await page.locator('#more-menu').evaluate(e=>{const b=e.getBoundingClientRect();return b.left>=0&&b.right<=innerWidth;}));await page.keyboard.press('Escape');
  }
  await shot('harvis-space-compact');await (await app.browserWindow(page)).evaluate(w=>w.setSize(1440,940));
  await page.emulateMedia({colorScheme:'dark'});await shot('harvis-space-dark');await page.click('[data-view="chat"]');await shot('harvis-chat-dark');
  check('Main character keeps at least 3:1 surface contrast in dark mode',await page.locator('#btn-avatar .obf-body>path').first().evaluate(e=>{
    const lum=color=>color.match(/[\d.]+/g).slice(0,3).map(Number).map(v=>v/255).map(v=>v<=.04045?v/12.92:Math.pow((v+.055)/1.055,2.4)).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
    const a=lum(getComputedStyle(e).fill),b=lum(getComputedStyle(document.querySelector('#bot-header')).backgroundColor);
    return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)>=3;
  }));
  check('Reduced motion leaves the main character still and readable',await page.locator('#btn-avatar .ob-avatar').evaluate(e=>e.getAnimations({subtree:true}).every(a=>a.playState!=='running')));
  await app.close();app=null;await launch();await page.click('[data-view="space"]');await page.locator('#profile-edit>summary').click();
  check('Memory and workspace content survive an actual app restart',await page.locator('#mem-profile').inputValue()==='回复简洁，重要事项分条说明。'&&await page.locator('.space-item').filter({hasText:'今日安排.md'}).count()===1&&await page.locator('.space-item').filter({hasText:'每周五复盘本周进度'}).count()===1);
  const identity=await app.evaluate(({app})=>({version:app.getVersion(),packaged:app.isPackaged,appPath:app.getAppPath(),userData:app.getPath('userData')}));
  check('Acceptance uses isolated data with no exceptions or external requests',identity.userData===data&&!errors.length&&!requests.length);
  fs.writeFileSync(path.join(out,'native-ui-verification.json'),JSON.stringify({ok:true,checks,identity,errors,requests,fixture:'Five isolated sample bots and seeded layout-only conversation; no real credentials, tasks, or user files'},null,2)+'\n');
})().catch(async e=>{console.error(e);if(page)await page.screenshot({path:path.join(out,'failure.png')}).catch(()=>{});process.exitCode=1;}).finally(async()=>{if(app)await app.close().catch(()=>{});});
