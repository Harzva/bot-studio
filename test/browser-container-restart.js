'use strict';
// Run twice in the SAME owned test container/data volume. The test controller
// SIGKILLs the entire container after "READY_FOR_CONTAINER_KILL", then starts
// it again. Never point this helper at a production data directory.
const fs = require('fs'), path = require('path'), http = require('http'), assert = require('assert/strict');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { readJson, writeJson } = require('../src/persistence');
const dir = process.env.OPENBOT_OWNED_RESTART_DIR;
assert(dir === '/owned-restart', 'Only the dedicated acceptance volume is allowed');
const marker = path.join(dir,'checkpoint.json'), receipt = path.join(dir,'receipt.json'), stateFile=path.join(dir,'fixture.json');
const state=readJson(stateFile,{requests:0,actions:0}).value, recovered=fs.existsSync(marker);
const base='http://127.0.0.1:4739', instruction='BOT=restart 查看自己的网页，点击最多1次，然后等待后续指令';
let node,heartbeat,held=false;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label){const end=Date.now()+30000;while(Date.now()<end){if(await fn())return;await sleep(40);}throw Error('Timeout: '+label);}
const fixture=http.createServer(async(req,res)=>{
  if(req.url==='/v1/chat/completions'){
    for await(const chunk of req){}
    const step=state.requests++;writeJson(stateFile,state);let result;
    const tool=(name,args)=>({choices:[{message:{role:'assistant',content:'',tool_calls:[{id:'owned_'+step,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]});
    if(step===0)result=tool('screen_open',{botId:'restart',url:base+'/page'});
    else if(step===1)result=tool('screen_click',{botId:'restart',x:75,y:40});
    else{held=true;return;}
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(result));return;
  }
  if(req.url==='/action'){state.actions++;writeJson(stateFile,state);res.end('ok');return;}
  res.writeHead(200,{'Content-Type':'text/html',...(req.url==='/login'?{'Set-Cookie':'owned_restart=retained; Max-Age=3600; HttpOnly; SameSite=Lax; Path=/'}:{})});
  res.end('<!doctype html><title>Owned restart</title><style>button{position:absolute;left:20px;top:20px;width:180px;height:50px}</style><button>Run</button><p>Waiting</p><script>'+
    (req.url==='/login'?'localStorage.setItem("owned_restart","retained");':'')+
    'document.querySelector("button").onclick=()=>{document.querySelector("p").textContent="Completed";fetch("/action",{method:"POST"})};</script>');
});
(async()=>{
  fs.mkdirSync(process.env.HOME,{recursive:true,mode:0o700});await new Promise(r=>fixture.listen(4739,'127.0.0.1',r));
  const runtime=new NodeRuntime({home:path.join(dir,'node'),startChannels:false});
  if(!recovered){
    runtime.replaceState({bots:[{id:'restart',name:'Restart fixture',model:'owned-model',providerId:'owned',harness:'legacy',toolsEnabled:true,
      executionLocation:'node',messages:[],files:[],skills:[],channels:{},memory:{journal:[]}}],shared:{files:[],skills:[]},primaryBotId:'restart'});
    runtime.config.upsertProfile({id:'owned',name:'Owned fixture',apiKey:'fixture-only',baseUrl:base+'/v1',model:'owned-model'});
  }
  node=createNodeServer({runtime,rateLimit:0,execution:{executablePath:process.env.OPENBOT_TEST_BROWSER_EXECUTABLE}});
  const bound=await node.listen(0,'127.0.0.1');
  const call=async(route,body)=>{const r=await fetch('http://127.0.0.1:'+bound.port+'/api/v1/execution/'+route,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+runtime.token,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});const value=await r.json();assert(r.ok&&value.ok,JSON.stringify(value));return value;};
  const sessionId=(await call('session/open',{clientId:'owned-container-restart'})).sessionId;
  const target=s=>({sessionId,...Object.fromEntries(['hostId','screenDriverId','screenId','generation','inputRevision'].filter(k=>s[k]!==undefined).map(k=>[k,s[k]]))});
  const screen=(command,fields={})=>call('screens/restart/'+command,{sessionId,...fields});
  const submit=()=>call('tasks',{sessionId,requestId:'owned_container_restart',botId:'restart',mode:'browser',instruction});
  heartbeat=setInterval(async()=>{try{await call('session/heartbeat',{sessionId});for(const a of runtime.execution.pendingApprovals())await call('approvals',{sessionId,id:a.id,decision:'approve'});}catch{}},80);
  if(!recovered){
    await screen('open',{...target(await screen('status')),url:base+'/login'});
    await screen('close',target(await screen('status')));
    await until(()=>runtime.execution.resources.describe().reserved===0,'login profile flushed');
    const task=(await submit()).task;
    await until(()=>state.actions===1&&held,'one action and pending model');
    writeJson(marker,{taskId:task.id,oldTarget:target(await screen('capture')),actions:state.actions,requests:state.requests});
    console.log('READY_FOR_CONTAINER_KILL');return;
  }
  const saved=JSON.parse(fs.readFileSync(marker));
  assert.equal(runtime.execution.board.get(saved.taskId).status,'interrupted');
  const duplicate=(await submit()).task;assert.equal(duplicate.id,saved.taskId);assert.equal(duplicate.status,'interrupted');
  await screen('open',{...target(await screen('status')),url:base+'/page'});
  const win=runtime.execution.browserWindows.windows.get('restart');await win._ready;
  assert.equal((await win._context.cookies(base)).find(c=>c.name==='owned_restart')?.value,'retained');
  assert.equal(await win._page.evaluate(()=>localStorage.getItem('owned_restart')),'retained');
  await assert.rejects(runtime.execution.screen('restart','input',{...saved.oldTarget,sessionId,action:{type:'click',x:75,y:40}}),{code:'STALE_SCREEN'});
  await sleep(200);assert.equal(state.actions,1);assert.equal(state.requests,saved.requests);
  writeJson(receipt,{ok:true,platform:process.platform,taskStatus:duplicate.status,persistentLogin:true,staleInputRejected:true,
    before:{actions:saved.actions,modelRequests:saved.requests},after:{actions:state.actions,modelRequests:state.requests},paidCalls:0});
  clearInterval(heartbeat);await node.close();fixture.closeAllConnections();await new Promise(r=>fixture.close(r));console.log('PASS | Actual container SIGKILL/restart retains login, interrupts task, rejects stale input and replays zero actions');
})().catch(async e=>{console.error(e);writeJson(receipt,{ok:false,error:e.stack,paidCalls:0});clearInterval(heartbeat);await node?.close();fixture.closeAllConnections();fixture.close();process.exitCode=1;});
