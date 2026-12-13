'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const repo=path.resolve(__dirname,'..');
const out=process.env.OPENBOT_WORKBENCH_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-workbench-evidence-')),appPath=process.argv[2];
fs.mkdirSync(out,{recursive:true});
const {_electron:electron}=require(path.join(repo,'node_modules/playwright-core'));
const data=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-matrix-appearance-'));
const bots=[['门门','peek'],['莓莓','strawberry'],['蕉蕉','banana'],['菇菇','mushroom'],['冻冻','jelly'],['墨墨','ink']].map(([name,avatar],i)=>({id:'preview_'+i,name,avatar:'pal-'+avatar,color:'#5b8cff',model:'',temperature:.7,toolsEnabled:false,messages:[],files:[],skills:[],persona:'',channels:{},memory:{profile:'',journal:[]}}));
fs.writeFileSync(path.join(data,'bots.json'),JSON.stringify({version:6,bots,activeId:'preview_0',primaryBotId:'preview_0',configOpen:false,view:'board',companionMode:'natural',shared:{files:[],skills:[]}}));
const env={...process.env,OPENBOT_USERDATA:data};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
const errors=[],requests=[],checks=[];let app;
const check=(name,value)=>{assert.ok(value,name);checks.push(name);console.log('PASS '+name);};
async function shot(page,name){await page.waitForTimeout(180);await page.screenshot({path:path.join(out,name+'.png')});}
(async()=>{
  const launch=()=>electron.launch({executablePath:appPath?path.join(appPath,'Contents/MacOS/OpenBot'):require(path.join(repo,'node_modules/electron')),args:appPath?[]:[repo],cwd:repo,env,timeout:45000});
  app=await launch();let page=await app.firstWindow();page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(/^https?:/.test(r.url()))requests.push(r.url());});
  await page.waitForSelector('.ob-board-panel');
  const win=await app.browserWindow(page);await win.evaluate(w=>w.setSize(1440,940));
  await page.emulateMedia({colorScheme:'light',reducedMotion:'no-preference'});
  await page.locator('.ob-board-toolbar').hover();await page.click('[data-canvas="fit"]');await page.mouse.click(240,110);
  await shot(page,'matrix-preview');
  check('Six approved SVG roles are visible in equal-sized matrix windows',await page.locator('.ob-board-panel.is-resting').count()===6 && await page.locator('.ob-board-character svg[data-character]').count()===6);
  check('Six compact windows fit at full text size in a 1440px workspace',Number(await page.locator('.ob-canvas-viewport').getAttribute('data-zoom'))===1);
  check('Visible characters really animate',await page.locator('.ob-board-character').first().evaluate(e=>e.getAnimations({subtree:true}).some(a=>a.playState==='running')));
  if(appPath && process.env.OPENBOT_RECORD_MOTION==='1'){
    const frames=path.join(out,'motion-frames');fs.mkdirSync(frames,{recursive:true});const start=Date.now();
    for(let i=0;i<70;i++){await page.waitForTimeout(Math.max(0,start+i*100-Date.now()));await page.screenshot({path:path.join(frames,String(i).padStart(3,'0')+'.png')});}
  }
  const character=page.locator('[data-bot-id="preview_0"] .ob-board-character');await character.click();
  const picker=page.locator('#bot-appearance-popover');
  check('All 32 animated roles are directly reachable',await picker.locator('.avatar-picker>.avatar-family-options .avatar-option').count()===32);
  check('Character labels fit below their own icons without overlapping adjacent rows',await picker.locator('.avatar-picker>.avatar-family-options .avatar-option').evaluateAll(options=>options.every(e=>{const b=e.getBoundingClientRect(),icon=e.querySelector('.ob-avatar').getBoundingClientRect(),name=e.querySelector('.avatar-option-name').getBoundingClientRect();return icon.bottom<=name.top && name.bottom<=b.bottom;})));
  await shot(page,'character-picker');
  await picker.locator('button[data-avatar="pal-sprout"]').click();await picker.waitFor({state:'detached'});await page.waitForTimeout(400);
  const saved=JSON.parse(fs.readFileSync(path.join(data,'bots.json'),'utf8'));
  check('Character choice is written through actual Electron persistence',saved.bots[0].avatar==='pal-sprout' && saved.bots[1].avatar==='pal-strawberry');
  await character.click();await picker.locator('button[data-avatar="pal-peek"]').click();await picker.waitFor({state:'detached'});
  await page.emulateMedia({colorScheme:'dark'});await page.mouse.move(240,110);await shot(page,'matrix-dark');
  await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
  check('System reduced-motion disables decorative character animation',await character.evaluate(e=>e.getAnimations({subtree:true}).every(a=>a.playState!=='running')));
  await page.click('[data-view="chat"]');await page.click('#btn-avatar');
  check('Single-chat header opens the same character picker',await picker.isVisible());await page.keyboard.press('Escape');await picker.waitFor({state:'detached'});
  await page.click('#btn-organize');await win.evaluate(w=>w.setSize(1280,820));
  await page.waitForTimeout(160);
  const header=await page.locator('#bot-header').evaluate(el=>{
    const selectors=['.header-identity','.view-switch','.header-actions'];
    const boxes=selectors.map(s=>({s,b:el.querySelector(s).getBoundingClientRect()})).filter(x=>x.b.width&&x.b.height);
    const overlaps=[];for(let i=0;i<boxes.length;i++)for(let j=i+1;j<boxes.length;j++){const a=boxes[i],b=boxes[j];if(Math.min(a.b.right,b.b.right)-Math.max(a.b.left,b.b.left)>1 && Math.min(a.b.bottom,b.b.bottom)-Math.max(a.b.top,b.b.top)>1)overlaps.push([a.s,b.s]);}
    return {overlaps,overflow:el.scrollWidth>el.clientWidth};
  });
  check('1280px work drawer leaves a readable header with no overlapping controls',header.overlaps.length===0&&!header.overflow);
  await shot(page,'compact-work-drawer');
  await page.click('[data-view="space"]');await shot(page,'compact-space');
  check('Space sections remain readable beside the work drawer',await page.locator('#space-view').evaluate(e=>{const h=e.querySelector('.space-card-head').getBoundingClientRect(),d=e.querySelector('.screen-boundary').getBoundingClientRect();return e.scrollWidth<=e.clientWidth && d.top>=h.bottom;}));
  await page.click('#org-close');await win.evaluate(w=>w.setSize(1440,940));
  await shot(page,'space-preview');
  check('Space creation forms start collapsed',await page.locator('#new-file').isHidden() && await page.locator('#new-skill').isHidden() && await page.locator('#new-journal').isHidden());
  await page.locator('#file-create>summary').press('Enter');await page.fill('#new-file','布局验收笔记.md');await page.click('#add-file');
  await page.waitForFunction(()=>!document.querySelector('#toast').classList.contains('show'));await shot(page,'space-with-file');
  check('Creating a file through the disclosure shows it in the current Bot only',await page.locator('.space-item').filter({hasText:'布局验收笔记.md'}).count()===1 && JSON.parse(fs.readFileSync(path.join(data,'bots.json'),'utf8')).bots[1].files.length===0);
  await page.click('[data-view="chat"]');
  await page.fill('#chat-input','这里是尚未发送的排版验收草稿。');
  await page.click('#btn-settings');await shot(page,'settings-preview');
  check('Settings has one persistent application entry in the sidebar',await page.locator('#sidebar #btn-settings').count()===1 && await page.locator('#bot-header #btn-settings').count()===0);
  await page.click('#set-tab-model');await shot(page,'settings-model');await page.click('#set-tab-data');await shot(page,'settings-data');await page.click('#set-close');
  check('Global settings returns to its trigger and preserves the chat draft',await page.locator('#btn-settings').evaluate(e=>document.activeElement===e) && await page.locator('#chat-input').inputValue()==='这里是尚未发送的排版验收草稿。');
  await page.fill('#chat-input','');await page.locator('#btn-new-bot').focus();await page.keyboard.press('Enter');await shot(page,'create-bot');await page.keyboard.press('Escape');
  check('New Bot is reachable by keyboard and cancel restores focus',await page.locator('#modal-mask').isHidden() && await page.locator('#btn-new-bot').evaluate(e=>document.activeElement===e));
  await page.click('#btn-organize');
  await page.locator('[data-org-tab="bots"]').focus();await page.keyboard.press('ArrowRight');
  check('Work tabs skip uninstalled Office and keep one keyboard tab stop',await page.locator('[data-org-tab="office"]').isHidden() && await page.locator('[data-org-tab="companion"]').evaluate(e=>document.activeElement===e&&e.getAttribute('aria-selected')==='true') && await page.locator('.org-tab[tabindex="0"]').count()===1);
  for(const tab of ['bots','companion','tasks','screens','audit']){await page.click('[data-org-tab="'+tab+'"]');await shot(page,'work-'+tab);}
  await page.click('#org-close');await page.click('#btn-more');await page.click('#toggle-config');await shot(page,'inspector-preview');
  await page.click('#btn-more');await page.click('#toggle-config');
  await page.click('#btn-more');await page.click('#btn-ctx');await shot(page,'context-preview');await page.keyboard.press('Escape');
  await page.click('#btn-settings');await page.click('#set-tab-general');await page.emulateMedia({colorScheme:'dark'});await shot(page,'settings-dark');await page.emulateMedia({colorScheme:'light'});

  await page.click('#set-close');
  await app.close();app=null;
  {
    const state=JSON.parse(fs.readFileSync(path.join(data,'bots.json'),'utf8'));
    state.bots[0].messages=[{role:'user',text:'帮我整理一下这轮界面调整的重点。'},{role:'bot',text:'先把常用的操作放在顺手的位置。\n\n聊天留足阅读宽度；工作面板按内容展开；矩阵里的每个 Bot 都有自己的消息和输入区。\n\n不常用的功能收进菜单，角色继续陪在你身边。'}];
    state.bots[1].messages=[{role:'user',text:'我们下一步先看哪里？'},{role:'bot',text:'可以先看矩阵。\n\n每个小窗都能独立滚动，输入内容会留在自己的 Bot 里。'}];
    state.view='chat';state.activeId='preview_0';fs.writeFileSync(path.join(data,'bots.json'),JSON.stringify(state));
  }
  app=await launch();page=await app.firstWindow();page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(/^https?:/.test(r.url()))requests.push(r.url());});await (await app.browserWindow(page)).evaluate(w=>w.setSize(1440,940));await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});await page.waitForSelector('#messages .msg.bot');await page.mouse.click(240,110);await shot(page,'chat-preview');
  await page.emulateMedia({colorScheme:'dark'});await shot(page,'chat-dark');await page.emulateMedia({colorScheme:'light'});
  for(const width of [1440,1280,1024]){
    await (await app.browserWindow(page)).evaluate((w,width)=>w.setSize(width,820),width);
    const good=await page.locator('#bot-header').evaluate(e=>{const boxes=['.header-identity','.view-switch','.header-actions'].map(s=>e.querySelector(s).getBoundingClientRect());return e.scrollWidth<=e.clientWidth && boxes.every((a,i)=>boxes.slice(i+1).every(b=>Math.min(a.right,b.right)-Math.max(a.left,b.left)<=1||Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)<=1));});
    check('Header remains separated and readable at '+width+'px',good);
  }
  await shot(page,'chat-compact');await (await app.browserWindow(page)).evaluate(w=>w.setSize(1440,940));

  await page.click('#btn-more');await shot(page,'more-menu');
  check('All four More actions retain readable horizontal labels',await page.locator('#more-menu .more-item').evaluateAll(items=>items.length===4&&items.every(e=>e.getBoundingClientRect().width>150&&e.querySelector('.ob-action-label').getBoundingClientRect().height<28)));
  await page.keyboard.press('Escape');await page.click('[data-view="board"]');await page.locator('.ob-board-toolbar').hover();await page.click('[data-canvas="fit"]');await page.mouse.click(240,110);await shot(page,'matrix-conversations');
  const identity=await app.evaluate(({app})=>({version:app.getVersion(),packaged:app.isPackaged,userData:app.getPath('userData'),appPath:app.getAppPath()}));
  check('Only isolated preview data was used',identity.userData===data);check('No renderer exceptions or external requests',!errors.length&&!requests.length);
  fs.writeFileSync(path.join(out,'workbench-verification.json'),JSON.stringify({ok:true,checks,identity,errors,requests,fixture:'Six isolated preview bots; two have explicitly seeded layout sample messages, with no real account or model call'},null,2)+'\n');
})().catch(async e=>{console.error(e);if(app){const page=await app.firstWindow();await page.screenshot({path:path.join(out,'capture-failure.png')}).catch(()=>{});}process.exitCode=1;}).finally(async()=>{if(app)await app.close().catch(()=>{});});
