'use strict';
// Paired shutdown control. Identical isolated profile and renderer, launched
// with or without Playwright. The app receives no credentials or user data.
// This does not replace the interactive end-to-end test.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {once}=require('node:events'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
const {fingerprint}=require('../src/build-fingerprint');
const pkg=require('../package.json');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const out=process.env.OPENBOT_E2E_OUT;
assert(out&&path.isAbsolute(out));fs.mkdirSync(out,{recursive:true,mode:0o700});
const rounds=Number(process.env.OPENBOT_CONTROL_PAIRS || 1);
assert(Number.isInteger(rounds)&&rounds>=1&&rounds<=10);
const sha=fingerprint().sourceSha256;

function inside(){
  const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
  const {app}=require('electron');
  const own=path.dirname(process.env.OPENBOT_USERDATA);
  assert.match(path.basename(own),/^openbot-chat-handoffs-owned-[A-Za-z0-9]{6}$/);
  const log=(event,data={})=>fs.appendFileSync(path.join(own,'lifecycle.jsonl'),JSON.stringify({event,at:Date.now(),...data})+'\n');
  const inspector=process.getBuiltinModule('node:inspector');
  log('start',{debug:!!inspector.url()});
  for(const name of ['before-quit','will-quit','quit'])app.on(name,()=>log(name));
  process.on('exit',code=>log('process-exit',{code}));
  app.once('browser-window-created',(_e,win)=>win.webContents.once('did-finish-load',async()=>{
    try{
      const info=await win.webContents.executeJavaScript('window.grokbot.info()');
      const current=await win.webContents.executeJavaScript('window.grokbot.claudeRouteCurrent({botId:"peer_ink"})');
      assert(current.ok && !current.configured && !win.isVisible());
      assert.equal(info.runtime.build.sourceSha256,process.env.OWNED_EXPECT_SOURCE);
      log('ready',{version:app.getVersion(),hidden:!win.isVisible(),debug:!!inspector.url()});
      setTimeout(()=>{log('quit-request');app.quit();},1800);
    }catch(e){log('failure',{code:e.code||'ERROR'});app.quit();}
  }));
}
async function onceProbe(debug,index){
  const owned=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'openbot-chat-handoffs-owned-')));
  const data=path.join(owned,'userdata'),home=path.join(owned,'home'),bootstrap=path.join(owned,'source-bootstrap');
  for(const p of [data,home,bootstrap])fs.mkdirSync(p,{recursive:true,mode:0o700});
  const bots=['brain','ink'].map(i=>({id:'peer_'+i,createdAt:55,name:i==='brain'?'贾维斯':'墨墨',messages:[],skills:[],files:[],
    toolsEnabled:true,agent:i==='ink'?{id:'claude',name:'Claude Code',transport:'cli',model:''}:null}));
  fs.writeFileSync(path.join(data,'bots.json'),JSON.stringify({version:6,activeId:'peer_brain',primaryBotId:'peer_brain',
    orgMinimal:false,showToolDetails:false,configOpen:false,bots,shared:{files:[],skills:[]}}),{mode:0o600});
  fs.writeFileSync(path.join(bootstrap,'package.json'),JSON.stringify({name:pkg.name,version:pkg.version,productName:pkg.productName,main:'entry.cjs'}));
  fs.writeFileSync(path.join(bootstrap,'entry.cjs'),'require('+JSON.stringify(path.join(__dirname,'fixtures','hidden-handoff-host.cjs'))+');\n('+inside.toString()+')();\n');
  const env={HOME:home,USERPROFILE:home,TMPDIR:os.tmpdir(),LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin',
    OPENBOT_USERDATA:data,CODEX_HOME:path.join(home,'.codex'),CLAUDE_CONFIG_DIR:path.join(home,'.claude'),
    KIMI_HOME:path.join(home,'.kimi'),CODEX_SQLITE_HOME:path.join(home,'.codex-db'),
    OPENBOT_NO_FOREGROUND:'1',OPENBOT_DISABLE_BG_DISCOVERY:'1',OPENBOT_AGENT_HISTORY_SOURCES:'[]',
    OPENBOT_CODEX_HISTORY_SOURCES:'[]',OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]',OWNED_EXPECT_SOURCE:sha,
    OWNED_HANDOFF_ORIGIN:'http://127.0.0.1:1',OWNED_ENCRYPTION_HOME:process.env.OWNED_ENCRYPTION_HOME||os.homedir()};
  const args=[bootstrap,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'];
  const binary=require('electron'),start=Date.now();
  const app=debug?await require('playwright-core')._electron.launch({executablePath:binary,args,cwd:root,env,timeout:45000}):null;
  const proc=debug?app.process():require('node:child_process').spawn(binary,args,{cwd:root,env,stdio:['ignore','pipe','pipe'],detached:true});
  const file=path.join(owned,'lifecycle.jsonl');
  const record={debug,index,pid:proc.pid,start,loadBefore:os.loadavg()[0],owned};
  const exit=proc.exitCode===null&&proc.signalCode===null?once(proc,'exit'):Promise.resolve([proc.exitCode,proc.signalCode]);
  const logs=[];
  for(const stream of [proc.stdout,proc.stderr])stream?.on('data',d=>{const msg=d.toString();if(/fatal|error:|warn|inspector/i.test(msg))logs.push(msg.replace(/(key|token|secret|password|bearer).*/gi,'[private]').replace(/ws:\/\/[^ ]+/g,'[local]').slice(0,170));});
  const rows=()=>fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
  let timedOut=false;
  try{
    let firstSample=false;
    while(proc.exitCode===null&&proc.signalCode===null){
      const events=rows(),requested=events.find(r=>r.event==='quit-request')?.at,elapsed=Date.now()-(requested||start);
      if(requested&&elapsed>=6500&&!firstSample){
        firstSample=true;
        const file=path.join(out,'sample-'+proc.pid+'.txt');
        require('node:child_process').execFile('/usr/bin/sample',[String(proc.pid),'1','-file',file],{timeout:7000},()=>{});
      }
      if(elapsed>40000){timedOut=true;break;}
      await delay(80);
    }
    if(timedOut){proc.kill('SIGKILL');record.fixtureCleanup=true;}
    const status=await exit;
    record.exit=Date.now();record.status=status;record.events=rows();
    const quit=record.events.find(x=>x.event==='quit-request');
    record.elapsed=quit?record.exit-quit.at:null;
    record.loadAfter=os.loadavg()[0];
    record.lifecycle=!!quit && ['ready','before-quit','will-quit','quit'].every(e=>record.events.some(x=>x.event===e)) &&
      !record.events.some(e=>e.event==='failure')&&record.events.some(e=>e.event==='ready'&&e.debug===debug);
    if(!timedOut&&status[0]===0&&!status[1]){
      const {waitForProfileArchive}=require('../src/unified-workspace-profile');
      const archive=await waitForProfileArchive({home:data,timeoutMs:45000});
      record.archive={status:archive.status,at:Date.now(),helperPid:archive.helperPid,createdAt:archive.createdAt,finishedAt:archive.finishedAt};
    }
    record.ok=!timedOut&&record.lifecycle&&status[0]===0&&!status[1]&&record.archive?.status==='complete';
  }catch(e){record.error=String(e.code||e.name).slice(0,60);}
  finally{
    if(proc.exitCode===null&&proc.signalCode===null){proc.kill('SIGKILL');await exit;record.fixtureCleanup=true;}
    record.warnings=logs.slice(-8);
    fs.writeFileSync(path.join(out,'lifecycle-'+record.pid+'.json'),JSON.stringify(record,null,2));
  }
  console.log('CONTROL',index,debug?'attached':'native',record.ok,record.elapsed,record.archive?.status,record.error||'');
  return record;
}
(async()=>{
  const results=[];
  for(let i=0;i<rounds;i++){
    for(const debug of (i%2===0?[false,true]:[true,false])){
      const record=await onceProbe(debug,i);results.push(record);
      fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({sha,rounds,results},null,2));
      if(!record.lifecycle)throw Error('Control launch did not reach expected lifecycle');
    }
  }
  if(results.some(r=>!r.ok))process.exitCode=1;
})().catch(e=>{console.error(e.message.slice(0,120));process.exitCode=1;});
