// Actual source Electron with isolated fixtures and an owned buffered JSON endpoint.
// No installed App, user account, production service, CLI or paid model is used.
'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),assert=require('assert/strict'),http=require('http'),crypto=require('crypto');
const R=path.resolve(__dirname,'..'),E=process.env.OPENBOT_CHAT_DRAFTS_EVIDENCE?path.resolve(process.env.OPENBOT_CHAT_DRAFTS_EVIDENCE):fs.mkdtempSync(path.join(os.tmpdir(),'openbot-drafts-evidence-')),label='native';
const appPath=process.argv[2]?path.resolve(process.argv[2]):null;
fs.mkdirSync(E,{
  recursive:true
});
if(fs.existsSync(path.join(E,label+'-probe.json')))throw Error('Use a fresh evidence directory');
const {
  _electron
}=require(path.join(R,'node_modules/playwright-core')),{
  Store
}=require(path.join(R,'src/store')),{
  fingerprint
}=require(path.join(R,'src/build-fingerprint')),{
  more,revealInspector
}=require(path.join(R,'test/ui-helpers'));
const profile=fs.mkdtempSync(path.join(E,'owned-'+label+'-'));
const records=[],requests=[];
let app,p,exited,server,origin;
const harnessHash=()=>crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');
const harnessStart=harnessHash();
const result={
  harnessSha256:harnessStart,controlledPaths:['DOM composition events; physical OS IME not asserted','Delayed failure from owned llm:steer IPC handler','Same-ID re-add through owned saveState and explicit native snapshot'],checks:[],errors:[],externalRequests:[],fixture:'Owned synthetic Bots, two spaces and held JSON loopback model; no real account, CLI, production or paid model'
};
const alphaText='Alpha private draft\n'+Array.from({
  length:28
},(_,i)=>'Line '+i+' of Alpha draft').join('\n');
const betaText='Beta separate unsent draft';
function pass(s){
  result.checks.push(s);
}
async function until(f,name,ms=18000){
  let end=Date.now()+ms;
  while(Date.now()<end){
    if(await f())return;
    await new Promise(r=>setTimeout(r,25));
  }
  throw Error('Timeout: '+name);
}
async function frame(){
  await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
}
async function value(expected){
  await p.waitForFunction(v=>document.querySelector('#chat-input').value===v,expected);
}
async function choose(id){
  await p.locator('#bot-list [data-id="'+id+'"] .bot-select').click();
  await p.waitForFunction(id=>document.querySelector('#bot-list [data-id="'+id+'"]').classList.contains('active'),id);
  await frame();
}
async function shot(n){
  await p.screenshot({
    path:path.join(E,label+'-'+n+'.png'),animations:'disabled'
  });
}
async function inputState(){
  return p.locator('#chat-input').evaluate(n=>({
    value:n.value,start:n.selectionStart,end:n.selectionEnd,direction:n.selectionDirection,scroll:n.scrollTop,height:n.clientHeight
  }));
}
async function modeJarvis(){
  await more(p,'#btn-jarvis-toggle');
  await p.waitForFunction(()=>document.body.dataset.botMode==='jarvis');
  await frame();
}
async function modeAll(){
  if(await p.locator('#space-mode-trigger').isVisible()){
    await p.locator('#space-mode-trigger').click();
    await p.locator('[data-space-mode-all]').click();
  } else await more(p,'#btn-jarvis-toggle');
  await p.waitForFunction(()=>document.body.dataset.botMode==='all');
  await frame();
}
async function space(id,initial){
  if(initial)await more(p,'#btn-space-mode');
  else await p.locator('#space-mode-trigger').click();
  await p.locator('[data-space-mode-select="'+id+'"]').click();
  await p.locator('#org-workspaces-composer-input').waitFor();
  await p.locator('#org-workspaces-bot').selectOption('beta');
  await p.locator('#org-workspaces-mode-private').click();
  await p.waitForFunction(()=>document.querySelector('#org-workspaces-bot').value==='beta'&&!document.querySelector('#org-workspaces-composer-input').disabled);
  await frame();
}
async function theme(t){
  await p.locator('#btn-settings').click();
  await p.locator('#set-tab-general').click();
  await p.locator('#set-theme').selectOption(t);
  await p.waitForFunction(t=>matchMedia('(prefers-color-scheme:dark)').matches===(t==='dark'),t);
  await p.locator('#set-close').click();
  await frame();
}
function finish(index,text){
  const r=records[index];
  assert(r,'Held request exists');
  if(!r.response.destroyed&&!r.response.writableEnded){
    r.response.writeHead(200,{
      'Content-Type':'application/json'
    });
    r.response.end(JSON.stringify({
      id:'owned-'+index,choices:[{
        message:{
          role:'assistant',content:text
        },finish_reason:'stop'
      }],usage:{
        prompt_tokens:8,completion_tokens:4,total_tokens:12
      }
    }));
  }
}
async function close(){
  await app.close();
  app=null;
  const r=await exited;
  assert.equal(r.code,0);
  return r;
}
(async()=>{
  try{
    server=http.createServer(async(req,res)=>{
      let raw='';
      for await(const b of req)raw+=b;
      try{
        const body=JSON.parse(raw);
        requests.push({
          url:req.url,body
        });
        assert(req.url.endsWith('/chat/completions'));
        assert.equal(body.stream,false);
        records.push({
          response:res,body
        });
      } catch(e){
        result.serverError=e.stack;
        res.writeHead(500);
        res.end('{}');
      }
    });
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    origin='http://127.0.0.1:'+server.address().port;
    const bots=[['alpha','HarvisBrain','orbit'],['beta','ResearchBot','pal-peek'],['gamma','VerifyBot','pal-mochi']].map(([id,name,avatar])=>({
      id,name,avatar,color:'#075bff',model:'owned-draft-model',harness:'legacy',toolsEnabled:false,containerEnabled:false,persona:'用户人设保持原文',messages:[],skills:[],files:[]
    }));
    assert(new Store(profile).save({
      bots,activeId:'alpha',primaryBotId:'alpha',configOpen:false,botMode:'all',view:'chat'
    }).ok);
    fs.writeFileSync(path.join(profile,'config.json'),JSON.stringify({
      apiKey:'owned-loopback-only',baseUrl:origin+'/v1',model:'owned-draft-model',profiles:[],activeProfileId:''
    }));
    fs.writeFileSync(path.join(profile,'ui-appearance.json'),JSON.stringify({
      schema:1,theme:'dark',language:'en'
    }));
    const env={
      ...process.env
    };
    for(const k of Object.keys(env))if(/^(OPENBOT_|GROKBOT_)/.test(k)||/API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(k)||['ELECTRON_RUN_AS_NODE','NODE_OPTIONS'].includes(k))delete env[k];
    env.OPENBOT_USERDATA=profile;
    app=await _electron.launch({
      executablePath:appPath?path.join(appPath,'Contents/MacOS/OpenBot'):require(path.join(R,'node_modules/electron')),args:appPath?[]:[R],cwd:R,env
    });
    exited=new Promise(r=>app.process().once('exit',(code,signal)=>r({
      code,signal
    })));
    const seen=new WeakSet();
    const monitor=q=>{
      if(seen.has(q))return;
      seen.add(q);
      q.on('pageerror',e=>result.errors.push(e.message));
      q.on('request',r=>{
        if(/^https?:/.test(r.url())&&!r.url().startsWith(origin+'/'))result.externalRequests.push(r.url());
      });
    };
    app.on('window',monitor);
    p=await app.firstWindow();
    monitor(p);
    await p.emulateMedia({
      colorScheme:null
    });
    await app.evaluate(({
      BrowserWindow,app
    })=>{
      app.focus({
        steal:true
      });
      const w=BrowserWindow.getAllWindows()[0];
      w.setSize(1440,940);
      w.show();
      w.focus();
    });
    await p.waitForFunction(()=>document.querySelector('#set-theme')&&!document.querySelector('#set-theme').disabled);
    p.setDefaultTimeout(18000);
    result.identity=await app.evaluate(({
      app
    })=>({
      path:app.getAppPath(),data:app.getPath('userData'),version:app.getVersion()
    }));
    assert.equal(result.identity.path,appPath?path.join(appPath,'Contents/Resources/app.asar'):R);
    assert.equal(result.identity.data,profile);
    result.source=fingerprint(R);
    result.runtime=(await p.evaluate(()=>window.grokbot.info())).runtime;
    assert.equal(result.runtime.build.sourceSha256,result.source.sourceSha256);
    result.originalBots=(await p.evaluate(()=>window.grokbot.loadState())).bots;
    const input=p.locator('#chat-input');
    await input.fill(alphaText);
    await input.evaluate(n=>{
      n.setSelectionRange(18,26,'backward');
      n.scrollTop=90;
    });
    await frame();
    const aState=await inputState();
    result.alphaInitial=aState;
    await choose('beta');
    await value('');
    await input.fill(betaText);
    await input.evaluate(n=>n.setSelectionRange(2,7,'forward'));
    const bState=await inputState();
    result.betaInitial=bState;
    await choose('alpha');
    await value(alphaText);
    await frame();
    result.alphaRestored=await inputState();
    assert.equal(result.alphaRestored.start,aState.start);
    assert.equal(result.alphaRestored.end,aState.end);
    assert.equal(result.alphaRestored.direction,aState.direction);
    assert(Math.abs(result.alphaRestored.scroll-aState.scroll)<=2);
    assert.equal(result.alphaRestored.height,aState.height);
    await shot('alpha-draft');
    await input.evaluate(n=>{
      n.setSelectionRange(n.value.length,n.value.length);
      n.scrollTop=n.scrollHeight;
    });
    await frame();
    result.multilineBottom=await input.evaluate(n=>({top:n.scrollTop,height:n.clientHeight,total:n.scrollHeight}));
    assert(result.multilineBottom.total-result.multilineBottom.height-result.multilineBottom.top<=1);
    await shot('alpha-draft-bottom');
    await input.evaluate((n,s)=>{
      n.setSelectionRange(s.start,s.end,s.direction);
      n.scrollTop=s.scroll;
    },aState);
    await choose('beta');
    await value(betaText);
    const bRestored=await inputState();
    assert.equal(bRestored.start,bState.start);
    assert.equal(bRestored.end,bState.end);
    await shot('beta-draft');
    pass('Two Bots retain independent text, selection direction, caret, textarea scroll and multiline height');
    await p.locator('.view-tab[data-view="space"]').click();
    await p.locator('.view-tab[data-view="chat"]').click();
    await value(betaText);
    await p.locator('#btn-settings').click();
    await p.locator('#set-close').click();
    await value(betaText);
    pass('Personal Space view and settings preserve the current draft');
    await modeJarvis();
    await value(alphaText);
    await modeAll();
    await choose('beta');
    await value(betaText);
    pass('Brain mode uses Main Bot personal draft and ordinary mode restores separate partner draft');
    const s1=await p.evaluate(()=>window.grokbot.orgWorkspaceCreate({
      name:'Owned Design Space',leaderBotId:'beta',memberBotIds:['alpha','beta']
    }));
    assert(s1.spaces);
    const id1=s1.spaces.at(-1).id;
    const s2=await p.evaluate(()=>window.grokbot.orgWorkspaceCreate({
      name:'Owned Research Space',leaderBotId:'beta',memberBotIds:['alpha','beta']
    }));
    assert(s2.spaces);
    const id2=s2.spaces.at(-1).id;
    await value(betaText);
    await choose('alpha');
    await value(alphaText);
    await input.evaluate(n=>{
      n.setSelectionRange(18,26,'backward');
      n.scrollTop=90;
    });
    await frame();
    result.beforeScoped=await inputState();
    await space(id1,true);
    const scoped=p.locator('#org-workspaces-composer-input');
    assert.equal(await scoped.inputValue(),'');
    await scoped.fill('Owned space one draft');
    await space(id2,false);
    assert.equal(await scoped.inputValue(),'');
    await scoped.fill('Owned space two draft');
    await space(id1,false);
    assert.equal(await scoped.inputValue(),'Owned space one draft');
    await shot('space-draft');
    await modeAll();
    await choose('alpha');
    await value(alphaText);
    await frame();
    result.afterScoped=await inputState();
    assert.equal(result.afterScoped.start,result.beforeScoped.start);
    assert.equal(result.afterScoped.end,result.beforeScoped.end);
    assert(Math.abs(result.afterScoped.scroll-result.beforeScoped.scroll)<=2);
    assert.equal(result.afterScoped.height,result.beforeScoped.height);
    await choose('beta');
    await value(betaText);
    pass('Actual two Space private composers remain isolated from each other and personal draft through snapshots and mounting');
    await p.locator('.view-tab[data-view="board"]').click();
    const board=p.locator('.ob-board-panel[data-bot-id="beta"] textarea');
    await board.fill('Owned matrix draft');
    await p.locator('.view-tab[data-view="chat"]').click();
    await value(betaText);
    await p.locator('.view-tab[data-view="board"]').click();
    assert.equal(await board.inputValue(),'Owned matrix draft');
    await p.locator('.view-tab[data-view="chat"]').click();
    await value(betaText);
    pass('Matrix retains its independent draft without borrowing personal text');
    result.taskBaselineBots=(await p.evaluate(()=>window.grokbot.loadState())).bots;
    await choose('alpha');
    await input.fill('组合中的中文');
    await input.dispatchEvent('compositionstart',{
      data:''
    });
    await choose('beta');
    await input.evaluate(n=>{
      n.value='组合中的中文完整尾字';
      n.dispatchEvent(new InputEvent('input',{
        bubbles:true,data:'完整尾字',inputType:'insertCompositionText',isComposing:true
      }));
    });
    await p.locator('#btn-send').click();
    assert.equal(requests.length,0);
    await input.evaluate(n=>{
      n.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'完整尾字'}));
      n.value='组合中的中文完整尾字（确认）';
      n.dispatchEvent(new InputEvent('input',{
        bubbles:true,data:'（确认）',inputType:'insertText',isComposing:false
      }));
    });
    await value(betaText);
    await choose('alpha');
    await value('组合中的中文完整尾字（确认）');
    assert.equal(requests.length,0);
    pass('Controlled composition switch retains final Chinese input in source Bot and blocks sending to wrong Bot');
    await input.fill('Owned Alpha first task');
    await p.locator('#btn-send').click();
    await until(()=>records.length===1,'held JSON request');
    await value('');
    await input.fill('Alpha next draft during run');
    await choose('beta');
    await value(betaText);
    finish(0,'Owned Alpha completed result');
    await until(async()=>{
      const s=await p.evaluate(()=>window.grokbot.loadState());
      return s.bots.find(b=>b.id==='alpha').messages.some(m=>m.role==='bot'&&m.text==='Owned Alpha completed result');
    },'actual terminal Alpha reply');
    await value(betaText);
    await choose('alpha');
    await value('Alpha next draft during run');
    await shot('alpha-complete');
    pass('Real buffered loopback task sends only source draft and late completion preserves both next drafts');
    await input.fill('Owned Alpha held correction task');
    await p.locator('#btn-send').click();
    await until(()=>records.length===2,'second held JSON request');
    await value('');
    await app.evaluate(({
      ipcMain
    })=>{
      ipcMain.removeHandler('llm:steer');
      ipcMain.handle('llm:steer',(_event,request)=>new Promise(resolve=>{
        globalThis.__ownedDraftSteer={
          request,resolve
        };
      }));
    });
    await input.fill('Owned failed Alpha correction');
    await input.press('Enter');
    await until(()=>app.evaluate(()=>!!globalThis.__ownedDraftSteer),'controlled delayed correction IPC');
    await value('');
    await choose('beta');
    await value(betaText);
    await input.fill('Beta newer draft remains');
    await app.evaluate(()=>{
      globalThis.__ownedDraftSteer.resolve({
        ok:false,code:'OWNED_REJECT',message:'Owned correction rejection'
      });
      delete globalThis.__ownedDraftSteer;
    });
    await until(async()=>await p.locator('#toast').evaluate(n=>n.textContent.includes('Owned correction rejection')),'correction failure callback');
    await value('Beta newer draft remains');
    await choose('alpha');
    await value('Owned failed Alpha correction');
    await shot('alpha-recovered-correction');
    pass('Controlled delayed correction rejection recovers source Bot draft and never writes into current partner draft');
    await p.locator('#btn-send').click();
    await p.waitForFunction(()=>!document.querySelector('#btn-send').classList.contains('stop'));
    await value('Owned failed Alpha correction');
    result.cancelledResponse={
      attempted:true,connectionClosed:records[1].response.destroyed
    };
    finish(1,'Late cancelled result must be ignored');
    await choose('beta');
    await value('Beta newer draft remains');
    await frame();
    let saved=await p.evaluate(()=>window.grokbot.loadState());
    assert(!saved.bots.find(b=>b.id==='alpha').messages.some(m=>m.role==='bot'&&m.text==='Late cancelled result must be ignored'));
    pass('Stop preserves both drafts and the cancelled request cannot publish a result');
    await choose('gamma');
    await input.fill('Gamma draft must be discarded on removal');
    await revealInspector(p,'#btn-del');
    await p.locator('#btn-del').click();
    await p.locator('#del-yes').click();
    await until(async()=>!(await p.evaluate(()=>window.grokbot.loadState())).bots.some(b=>b.id==='gamma'),'actual Gamma deletion');
    const restored=await p.evaluate(()=>window.grokbot.loadState());
    restored.bots.push(result.originalBots.find(b=>b.id==='gamma'));
    const savedResult=await p.evaluate(s=>window.grokbot.saveState(s),restored);
    assert.notEqual(savedResult?.ok,false);
    const actualRestored=await p.evaluate(()=>window.grokbot.loadState());
    await app.evaluate(({
      BrowserWindow
    },s)=>BrowserWindow.getAllWindows()[0].webContents.send('state:changed',s),actualRestored);
    await p.locator('#bot-list [data-id="gamma"] .bot-select').waitFor();
    await choose('gamma');
    await value('');
    if(await p.locator('#config-panel').isVisible())await more(p,'#toggle-config');
    await choose('beta');
    await value('Beta newer draft remains');
    pass('Actual synthetic Bot deletion and controlled same-ID snapshot restore do not revive its removed draft');
    await theme('light');
    await value('Beta newer draft remains');
    await shot('light-beta');
    await theme('dark');
    await app.evaluate(({
      BrowserWindow
    })=>BrowserWindow.getAllWindows()[0].setSize(980,800));
    await value('Beta newer draft remains');
    await frame();
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await shot('dark-beta-980');
    pass('Light/dark and 980px retain draft and approved layout');
    result.finalBots=(await p.evaluate(()=>window.grokbot.loadState())).bots;
    const orig=result.taskBaselineBots.find(b=>b.id==='beta'),end=result.finalBots.find(b=>b.id==='beta');
    assert.deepEqual(end,orig);
    for(const b of result.finalBots){
      const o=result.originalBots.find(x=>x.id===b.id);
      for(const k of ['id','name','avatar','color','persona','harness','toolsEnabled','containerEnabled'])assert.deepEqual(b[k],o[k]);
    }assert.equal(requests.length,2);
    assert(requests.every(q=>q.body.stream===false));
    const payload=JSON.stringify(requests);
    assert(!payload.includes(betaText)&&!payload.includes('Alpha next draft during run')&&!payload.includes('Beta newer draft remains'));
    assert(!fs.readFileSync(path.join(profile,'bots.json'),'utf8').includes('Beta newer draft remains'));
    result.requests=requests.map(x=>({
      url:x.url,model:x.body.model,stream:x.body.stream
    }));
    assert.deepEqual(result.errors,[]);
    assert.deepEqual(result.externalRequests,[]);
    assert(!result.serverError);
    assert.equal(fingerprint(R).sourceSha256,result.source.sourceSha256);
    assert.equal(harnessHash(),harnessStart);
    result.exit=await close();
    result.ok=true;
  } catch(e){
    result.ok=false;
    result.error=e.stack;
    process.exitCode=1;
    if(p)await shot('failure').catch(()=>{
    });
  } finally{
    if(app)try{
      result.failureExit=await close();
    } catch(e){
      result.closeError=e.message;
    }for(const r of records)if(!r.response.writableEnded&&!r.response.destroyed)r.response.end();
    if(server){
      server.closeAllConnections();
      await new Promise(r=>server.close(r));
    }fs.rmSync(profile,{
      recursive:true,force:true
    });
    result.ownedProfileRemoved=!fs.existsSync(profile);
    result.requestsObserved=requests.length;
    fs.writeFileSync(path.join(E,label+'-probe.json'),JSON.stringify(result,null,2)+'\n');
    console.log(JSON.stringify({
      evidence:E,ok:result.ok,error:result.error,checks:result.checks,errors:result.errors,externalRequests:result.externalRequests,requests:result.requestsObserved,clean:result.ownedProfileRemoved
    },null,2));
  }
})();
