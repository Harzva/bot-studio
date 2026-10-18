'use strict';
// Real Electron IPC, two Chromium partitions and a local deterministic SSE provider.
// This always uses isolated userData; no account, CLI or external service is used.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {_electron:electron}=require('playwright-core');
const root=path.resolve(__dirname,'..'),ud=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-board-desktop-'));
const out=process.env.OPENBOT_BOARD_DESKTOP_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-board-desktop-evidence-'));fs.mkdirSync(out,{recursive:true});
const checks=[],requests=[],held=new Map(),errors=[];let app;
const check=(name,value)=>{assert.ok(value,name);checks.push(name);console.log('PASS '+name);};
async function until(fn,label){const deadline=Date.now()+18000;while(Date.now()<deadline){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw new Error('Timeout: '+label);}
async function capture(page,name){await page.waitForFunction(()=>!document.querySelector('#toast').classList.contains('show'));await page.waitForTimeout(300);await page.screenshot({path:path.join(out,name+'.png')});}
function chunk(res,content){res.write('data: '+JSON.stringify({choices:[{delta:{content},finish_reason:null}]})+'\n\n');}
function finish(res,content){chunk(res,content);res.write('data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:24,completion_tokens:16,total_tokens:40}})+'\n\n');res.end('data: [DONE]\n\n');}
const server=http.createServer(async(req,res)=>{
  if(req.method==='GET'){
    const alpha=req.url.startsWith('/alpha'),name=alpha?'本周工作安排':'资料与灵感',title=alpha?'把这周安排得轻一点。':'整理好，再往前一步。';
    res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});
    res.end('<!doctype html><title>'+name+' · 本地验收页</title><body style="margin:0;background:'+(alpha?'#f5f2eb':'#edf2ee')+';color:#29342f;font:24px -apple-system,sans-serif"><main style="padding:52px 64px"><p style="font-size:18px;opacity:.6">OpenBot / 本地交互验收</p><h1 style="font-size:46px;font-weight:600;margin:32px 0">'+title+'</h1><p style="line-height:1.8;max-width:850px">'+(alpha?'先完成最重要的三件事，留一些时间给新的想法。':'把零散笔记放到一起，让下一步更清楚。')+'</p><div style="margin-top:36px;display:grid;gap:20px">'+(alpha?['确认本周目标','整理会议结论','准备周五回顾']:['产品观察笔记','用户反馈摘录','下一轮设计方向']).map((t,i)=>'<div style="padding:18px 0;border-bottom:1px solid #ccd2cc">'+(i+1)+'　'+t+'</div>').join('')+'</div><button id="ack" style="font:inherit;margin-top:28px;border:0;border-radius:8px;background:#dce5dc;padding:12px 24px" onclick="this.textContent=\'已确认\'">确认这份安排</button></main></body>');return;
  }
  try{let raw='';for await(const c of req)raw+=c;const body=JSON.parse(raw);requests.push(body);res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});chunk(res,body.model.includes('alpha')?'我先整理这周最重要的三件事。':'我正在把笔记整理成清晰的目录。');held.set(body.model,res);}
  catch(e){res.writeHead(500);res.end(e.message);}
});
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
  const make=(id,name,avatar,color)=>({id,name,avatar,color,model:'fixture-'+id,toolsEnabled:false,temperature:.7,messages:[],files:[],skills:[],channels:{},memory:{profile:'',journal:[]}});
  fs.writeFileSync(path.join(ud,'config.json'),JSON.stringify({apiKey:'fixture-only',baseUrl:origin+'/v1'}),{mode:0o600});
  fs.writeFileSync(path.join(ud,'bots.json'),JSON.stringify({version:6,bots:[make('alpha','门门','pal-peek','#5b8cff'),make('beta','芽芽','pal-sprout','#0ea5a4')],activeId:'alpha',primaryBotId:'alpha',view:'board',boardLayout:'grid',boardDrafts:{alpha:'先帮我整理本周的工作。',beta:'请归纳一下最近收集的资料。'},shared:{files:[],skills:[]}}));
  const env={...process.env,OPENBOT_USERDATA:ud};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
  const launch=()=>electron.launch({executablePath:process.argv[2]?path.join(process.argv[2],'Contents/MacOS/OpenBot'):require('electron'),args:process.argv[2]?[]:[root],cwd:root,env,timeout:45000});
  app=await launch();let page=await app.firstWindow();page.on('pageerror',e=>errors.push(e.message));await page.waitForSelector('.ob-board-panel');await page.setViewportSize({width:1440,height:1000});await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
  const panel=id=>page.locator('.ob-board-panel[data-bot-id="'+id+'"]'),input=id=>panel(id).locator('textarea'),send=id=>panel(id).locator('.ob-board-send');
  const clickCanvas=async(action)=>{await page.locator('.ob-board-toolbar').hover();await page.click('[data-canvas="'+action+'"]');};
  const clickPanel=async(id,selector)=>{await panel(id).hover({position:{x:12,y:12}});await panel(id).locator(selector).click();};
  check('Native app restores the saved board and both independent drafts',await input('alpha').inputValue()==='先帮我整理本周的工作。' && await input('beta').inputValue()==='请归纳一下最近收集的资料。');
  await clickCanvas('fit');await capture(page,'01-native-empty');
  // Exercise the existing page opening UI from each panel, not direct native injection.
  for(const id of ['alpha','beta']){await clickPanel(id,'.ob-board-launch');await page.fill('#scr-url',origin+'/'+id);await page.click('#scr-open');await page.waitForFunction(id=>window.grokbot.screenStatus(id).then(s=>s.running),id);await page.click('[data-view="board"]');}
  await page.bringToFront();
  await until(async()=>await panel('alpha').locator('.ob-board-screen').isVisible() && await panel('beta').locator('.ob-board-screen').isVisible(),'both real screen previews');
  const aPage=app.windows().find(p=>p.url()===origin+'/alpha'),bPage=app.windows().find(p=>p.url()===origin+'/beta');assert.ok(aPage && bPage);
  await aPage.evaluate(()=>localStorage.setItem('board_partition','alpha-only'));
  check('Work panels display two real Chromium screens with isolated storage',await bPage.evaluate(()=>localStorage.getItem('board_partition'))===null && (await panel('alpha').locator('img').getAttribute('src')).startsWith('data:image/png;base64,') && (await panel('beta').locator('img').getAttribute('src'))!==(await panel('alpha').locator('img').getAttribute('src')));
  await send('alpha').click();await send('beta').click();await until(()=>held.size===2,'two model requests');
  await until(async()=>/三件事/.test(await panel('alpha').locator('.ob-board-stream').innerText()) && /目录/.test(await panel('beta').locator('.ob-board-stream').innerText()),'interleaved native chunks');
  check('Native concurrent requests use each Bot’s model and message context',requests[0].model==='fixture-alpha' && requests[1].model==='fixture-beta' && !JSON.stringify(requests[0].messages).includes('最近收集'));
  await capture(page,'02-native-multi-bot');
  await clickPanel('alpha','.ob-board-takeover');await until(()=>page.evaluate(()=>window.grokbot.screenStatus('alpha').then(s=>s.owner==='human' && s.visible)),'native takeover');
  await aPage.locator('#ack').click();await page.bringToFront();
  check('Panel takeover opens the matching real window and manual clicks leave the other page untouched',await aPage.locator('#ack').innerText()==='已确认' && await bPage.locator('#ack').innerText()==='确认这份安排');
  await panel('alpha').locator('.ob-board-release').click();await until(()=>page.evaluate(()=>window.grokbot.screenStatus('alpha').then(s=>s.owner==='agent')),'native release');
  await panel('alpha').locator('.ob-board-release').waitFor({state:'hidden'});
  check('The same panel hands control back to its Bot',await panel('alpha').locator('.ob-board-release').isHidden());
  finish(held.get('fixture-beta'),'\n\n整理完成：先看产品观察，再核对用户反馈，最后确定下一轮方向。\n\n一、产品观察\n把有启发的界面和交互放在一起，标明可借鉴的细节。\n\n二、用户反馈\n先归纳反复出现的问题，再把零散的想法留作备选。\n\n三、下一轮方向\n把最值得改进的一件事写清楚，让每位伙伴知道下一步。\n\n原始笔记也保留好了，可以随时回头查看。');held.delete('fixture-beta');
  await panel('beta').locator('.ob-board-stream').waitFor({state:'hidden'});await send('alpha').click();held.get('fixture-alpha').end();held.delete('fixture-alpha');
  await input('alpha').fill('门门的下次安排，先留在这里。');await input('beta').fill('芽芽的独立草稿。');
  const messages=panel('beta').locator('.ob-board-transcript'),previousScroll=await messages.evaluate(e=>e.scrollTop),otherScroll=await panel('alpha').locator('.ob-board-transcript').evaluate(e=>e.scrollTop),cameraStyle=await page.locator('.ob-canvas-world').getAttribute('style'),composer=await panel('beta').locator('.ob-board-composer').boundingBox();
  const messageBox=await messages.boundingBox();await page.mouse.move(messageBox.x+messageBox.width/2,messageBox.y+messageBox.height/2);await page.mouse.wheel(0,-180);
  await until(async()=>await messages.evaluate(e=>e.scrollTop)<previousScroll,'independent message scrolling');
  check('Native long replies scroll inside their own small window while the composer and canvas stay fixed',await panel('alpha').locator('.ob-board-transcript').evaluate(e=>e.scrollTop)===otherScroll && await page.locator('.ob-canvas-world').getAttribute('style')===cameraStyle && JSON.stringify(await panel('beta').locator('.ob-board-composer').boundingBox())===JSON.stringify(composer));
  const head=await panel('alpha').locator('.ob-board-panel-head').boundingBox();
  await page.mouse.move(head.x+160*head.width/360,head.y+22*head.width/360);await page.mouse.down();await page.mouse.move(head.x+160*head.width/360+65,head.y+22*head.width/360+45,{steps:8});await page.mouse.up();await capture(page,'03-native-free-placement');
  check('Native canvas windows retain equal dimensions after moving one',Math.abs((await panel('alpha').boundingBox()).height-(await panel('beta').boundingBox()).height)<1);
  await clickCanvas('fit');await page.emulateMedia({colorScheme:'dark'});await capture(page,'04-native-dark');
  await page.setViewportSize({width:1024,height:700});await input('alpha').fill(('这是录音转成的长文本，先把想法完整写下来，再决定怎么发送。\n').repeat(14));await input('alpha').focus();await capture(page,'05-native-compact-long-draft');
  check('Native compact mode keeps the send control reachable with a long editor',await panel('alpha').evaluate(e=>e.offsetWidth===360 && e.offsetHeight===480) && await input('alpha').evaluate(e=>e.scrollHeight>e.clientHeight && e.clientHeight<=144));
  await input('alpha').fill('门门的下次安排，先留在这里。');await clickCanvas('fit');
  await until(()=>{const s=JSON.parse(fs.readFileSync(path.join(ud,'bots.json'),'utf8'));return s.view==='board' && s.boardCanvas && s.boardCanvas.camera && s.boardCanvas.positions.alpha.y>0 && s.boardDrafts.alpha==='门门的下次安排，先留在这里。';},'board persistence');
  const saved=JSON.parse(fs.readFileSync(path.join(ud,'bots.json'),'utf8'));check('Native window positions and shared zoom are persisted',saved.boardCanvas.positions.alpha.y>0 && saved.boardCanvas.camera.zoom>0);
  check('Complete and stopped replies are stored under their own Bot IDs',saved.bots[0].messages.some(m=>m.stopped && m.text.includes('三件事')) && saved.bots[1].messages.some(m=>m.role==='bot' && m.text.includes('整理完成')) && !saved.bots[0].messages.some(m=>m.text.includes('整理完成')));
  await app.close();app=await launch();page=await app.firstWindow();page.on('pageerror',e=>errors.push(e.message));await page.waitForSelector('.ob-board-panel');
  check('Restart restores view, layout, histories and unsent drafts without restarting model calls',await panel('alpha').evaluate(e=>parseFloat(e.style.top)>0) && await input('alpha').inputValue()==='门门的下次安排，先留在这里。' && await input('beta').inputValue()==='芽芽的独立草稿。' && requests.length===2);
  await page.setViewportSize({width:1440,height:1000});await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});await clickCanvas('fit');await capture(page,'06-native-restart');
  await clickCanvas('arrange');await panel('beta').locator('.ob-board-transcript').evaluate(e=>{e.scrollTop=0;});await capture(page,'07-native-small-canvas-overview');
  check('No native renderer exceptions',errors.length===0);
  fs.writeFileSync(path.join(out,'board-desktop-verification.json'),JSON.stringify({ok:true,checks,errors,app:process.argv[2]||'source Electron',fixture:'Isolated userData, local deterministic SSE and two owned HTML pages; no paid model, CLI or external website'},null,2));console.log('PASS desktop board: '+checks.length+' checks\n'+out);
})().catch(async e=>{console.error(e);if(app){const p=(await app.windows()).find(p=>p.url().includes('renderer/index.html'));if(p){await p.screenshot({path:path.join(out,'failure.png')});fs.writeFileSync(path.join(out,'failure.json'),JSON.stringify(await p.evaluate(async()=>({screens:await window.grokbot.screenList(),board:document.querySelector('#board-view').innerText,errors:Array.from(document.querySelectorAll('.ob-board-screen')).map(i=>({src:i.getAttribute('src')?.slice(0,60),hidden:i.hidden}))})),null,2));}}process.exitCode=1;}).finally(async()=>{for(const res of held.values())res.end();if(app)await app.close();server.closeAllConnections();await new Promise(r=>server.close(r));});
