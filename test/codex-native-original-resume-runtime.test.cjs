'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {test}=require('node:test');
const {runCodexWorkspaceTurn}=require('../src/codex-workspace-executor');

test('Codex keeps its own native ID after process exit and refuses a different authorized directory', {
 skip:process.env.BOTSTUDIO_CODEX_ORIGINAL_RESUME_SMOKE!=='1',timeout:40000,
},async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'bs-codex-origin-')));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const mk=n=>{const p=path.join(root,n);fs.mkdirSync(p,{mode:0o700});return p;};
 const home=mk('home'), codex=mk('codex'), cwd=mk('project'), wrong=mk('other');
 const bin=process.env.BOTSTUDIO_CODEX_BIN;
 assert.ok(path.isAbsolute(bin||''));
 const start='SYNTH Codex origin marker', answer='SYNTH Codex prior response', next='SYNTH Codex resumed marker';
 const seen=[];
 const server=http.createServer(async(req,res)=>{
  try {
   if(req.method!=='POST'||new URL(req.url,'http://localhost').pathname!=='/v1/responses'){
     res.writeHead(404).end();return;
   }
   const pieces=[];let bytes=0;
   for await(const c of req){bytes+=c.length;if(bytes>1024*1024){req.destroy();return;}pieces.push(c);}
   const body=JSON.parse(Buffer.concat(pieces));
   const all=JSON.stringify(body.input||[]);
   const events={start:all.includes(start),prior:all.includes(answer),next:all.includes(next)};
   seen.push(events);
   const i=seen.length;
   const rsp={id:'resp_fixture'+i,object:'response',created_at:Math.floor(Date.now()/1000),model:body.model,status:'in_progress',output:[],
    usage:{input_tokens:54,output_tokens:4,total_tokens:58}};
   const msg={type:'message',id:'msg_fixture'+i,role:'assistant',status:'completed',content:[{type:'output_text',text:answer,annotations:[]}]};
   const base={output_index:0,item_id:msg.id,content_index:0};
   res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache',Connection:'close'});
   const send=(type,p)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...p})+'\n\n');
   send('response.created',{response:rsp});
   send('response.output_item.added',{output_index:0,item:{...msg,status:'in_progress',content:[]}});
   send('response.content_part.added',{...base,part:{type:'output_text',text:'',annotations:[]}});
   send('response.output_text.delta',{...base,delta:answer});
   send('response.output_text.done',{...base,text:answer});
   send('response.output_item.done',{output_index:0,item:msg});
   send('response.completed',{response:{...rsp,status:'completed',output:[msg]}});
   res.end();
  } catch{if(!res.headersSent)res.writeHead(500);res.end();}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try {
  const deny='http://127.0.0.1:1';
  const env={HOME:home,CODEX_HOME:codex,PATH:process.env.PATH,HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny,NO_PROXY:'127.0.0.1,localhost'};
  fs.writeFileSync(path.join(codex,'config.toml'),[
    'model="gpt-5.4"','model_provider="owned_fixture"','approval_policy="never"','model_reasoning_effort="low"','[model_providers.owned_fixture]',
    'name="Owned loopback only"','base_url="http://127.0.0.1:'+server.address().port+'/v1"','wire_api="responses"','requires_openai_auth=false',
    'request_max_retries=0','stream_max_retries=0',''
  ].join('\n'),{mode:0o600});
  const opt={bin,env,cwd,model:'gpt-5.4',expectedModelProvider:'owned_fixture'};
  const first=await runCodexWorkspaceTurn({...opt,prompt:start});
  assert.equal(first.sessionMode,'start');
  assert.match(first.sessionId,/^[a-f0-9-]{36}$/i);
  assert.ok(seen.some(x=>x.start));
  const previousLink={nativeSessionId:first.sessionId,nativeEnvironmentIdentity:first.environmentIdentity};
  const before=seen.length;
  await assert.rejects(runCodexWorkspaceTurn({...opt,expectedModelProvider:'wrong_fixture',previousLink,prompt:'must not dispatch'}),
    {code:'CODEX_MODEL_SOURCE_MISMATCH',outcomeUnknown:false});
  assert.equal(seen.length,before);
  await assert.rejects(runCodexWorkspaceTurn({...opt,cwd:wrong,previousLink,prompt:'must not dispatch'}),{code:'CODEX_SESSION_ENVIRONMENT_CHANGED'});
  assert.equal(seen.length,before);
  const second=await runCodexWorkspaceTurn({...opt,previousLink,prompt:next});
  assert.equal(second.sessionId,first.sessionId);
  assert.equal(second.sessionMode,'resume');
  assert.equal(second.environmentIdentity,first.environmentIdentity);
  assert.ok(seen.some(x=>x.next&&x.start&&x.prior));
  console.log('CODEX_SAME_ENGINE_RECEIPT',JSON.stringify({sameId:true,sameDirectory:true,wrongProviderDeniedBeforeApi:true,wrongDirectoryDeniedBeforeApi:true,priorContextObserved:true,newAppServerProcessPerTurn:true}));
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
