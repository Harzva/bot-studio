'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {execFileSync}=require('node:child_process');
const {allocateManagedNativeHome}=require('../src/native-managed-retirement');
const {makeStandaloneWebNativeRuntimes}=require('../src/standalone-web-native-runtimes');
const {openStandaloneWebNativeService}=require('../src/standalone-web-native-service');

const names=['claude','codex'];
const vars=['BOTSTUDIO_CLAUDE_PROBE_BIN','BOTSTUDIO_CLAUDE_PROBE_SDK','BOTSTUDIO_HANDOFF_CODEX_BIN'];
test('two pinned native runtimes overlap on separate linked worktrees with independent output receipts',
 {timeout:45000,skip:vars.some(key=>!process.env[key])}, async t=>{
 const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'phase8-native-worktrees-')));
 const state=path.join(home,'host'),workspace=path.join(state,'native-workspace'),main=path.join(home,'git-main');
 for(const d of [state,workspace,main])fs.mkdirSync(d,{mode:0o700});
 const git=(cwd,...args)=>execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],
  {cwd,env:{PATH:'/usr/bin:/bin',HOME:home,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'},encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 git(main,'init','-q');
 git(main,'-c','user.name=Isolated Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','fixture');
 const endpoints={claude:'/v1/messages',codex:'/v1/responses'};
 const needs={claude:'Only answer from isolated worktree ALPHA',codex:'Only answer from isolated worktree BRAVO'};
 const answers={claude:'SOURCE_OUTPUT_ALPHA',codex:'SOURCE_OUTPUT_BRAVO'};
 const arrivals=[],failures=[];
 const barrier=Promise.withResolvers();
 // Handlers remain individually held until both providers are active together.
 // No model tools or user data are present, and the socket only binds localhost.
 const server=http.createServer(async (req,res)=>{
  try{
   const route=new URL(req.url,'http://127.0.0.1').pathname;
   const kind=names.find(n=>endpoints[n]===route);
   if(req.method!=='POST'||!kind){res.writeHead(404).end();return;}
   let size=0;
   const pieces=[];
   for await(const chunk of req){size+=chunk.length;assert.ok(size<1048576);pieces.push(chunk);}
   const data=JSON.parse(Buffer.concat(pieces)),body=JSON.stringify(kind==='claude'?data.messages:data.input);
   const other=names.find(n=>n!==kind);
   assert.ok(body.includes(needs[kind])&&!body.includes(needs[other])&&!body.includes(answers[other]));
   assert.equal(data.previous_response_id==null&&data.conversation==null,true);
   // Native Codex also advertises some built-in definitions by default;
   // none is invoked and the reply emits no tool call.
   assert.ok(!arrivals.includes(kind));
   arrivals.push(kind);
   if(arrivals.length===2)barrier.resolve();
   const timer=setTimeout(()=>barrier.reject(Error('Both native requests did not arrive together')),14000);
   try{await barrier.promise;}finally{clearTimeout(timer);}
   const emit=(k,v)=>res.write('event: '+k+'\ndata: '+JSON.stringify({type:k,...v})+'\n\n');
   const reply=answers[kind];
   res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache',Connection:'close'});
   if(kind==='claude'){
    const msg={id:'msg_phase8_alpha',type:'message',role:'assistant',model:data.model,
      content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:2,output_tokens:0}};
    emit('message_start',{message:msg});
    emit('content_block_start',{index:0,content_block:{type:'text',text:''}});
    emit('content_block_delta',{index:0,delta:{type:'text_delta',text:reply}});
    emit('content_block_stop',{index:0});
    emit('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:4}});
    emit('message_stop',{});
   }else{
    const output={type:'message',id:'msg_phase8_bravo',role:'assistant',status:'completed',
      content:[{type:'output_text',text:reply,annotations:[]}]};
    const response={id:'resp_phase8_bravo',object:'response',created_at:Math.floor(Date.now()/1000),
      model:data.model,status:'in_progress',output:[],usage:{input_tokens:8,output_tokens:4,total_tokens:12}};
    const base={output_index:0,item_id:output.id,content_index:0};
    emit('response.created',{response});
    emit('response.output_item.added',{output_index:0,item:{...output,status:'in_progress',content:[]}});
    emit('response.content_part.added',{...base,part:{type:'output_text',text:'',annotations:[]}});
    emit('response.output_text.delta',{...base,delta:reply});
    emit('response.output_text.done',{...base,text:reply});
    emit('response.output_item.done',{output_index:0,item:output});
    emit('response.completed',{response:{...response,status:'completed',output:[output]}});
   }
   res.end();
  }catch(e){failures.push(String(e.message));if(!res.headersSent)res.writeHead(500);res.end();}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 let host;
 const all=[],sessions={},worktrees={},pins={};
 t.after(async()=>{await host?.close();await Promise.allSettled(all.map(x=>x.close()));server.closeAllConnections();
  await new Promise(r=>server.close(r));fs.rmSync(home,{recursive:true,force:true});});
 const url='http://127.0.0.1:'+server.address().port;
 for(const kind of names){
  const root=path.join(home,'run-'+kind);
  fs.mkdirSync(root,{mode:0o700});
  fs.mkdirSync(path.join(root,'runtime-home'),{mode:0o700});
  const cwd=path.join(root,'web-native-project');
  git(main,'worktree','add','-qb','fixture-'+kind,cwd);
  fs.chmodSync(cwd,0o700);worktrees[kind]=cwd;
  const codex=allocateManagedNativeHome(root),claude=allocateManagedNativeHome(root);
  fs.writeFileSync(path.join(codex.binding.home,'config.toml'),[
   'model="gpt-5.4"','model_provider="phase8_fixture"','model_reasoning_effort="low"',
   'approval_policy="never"','sandbox_mode="read-only"',
   '[model_providers.phase8_fixture]','name="Local fixture"','base_url="'+url+'/v1"','wire_api="responses"',
   'requires_openai_auth=false','request_max_retries=0','stream_max_retries=0',
   '[projects.'+JSON.stringify(main)+']','trust_level="untrusted"',''
  ].join('\n'),{mode:0o600});
  const runtime=makeStandaloneWebNativeRuntimes({privateRoot:root,approvedCwd:cwd,
   claude:{managed:claude,profileId:'claude-'+kind,bin:process.env[vars[0]],sdkFile:process.env[vars[1]],
     nodeBin:process.execPath,model:'claude-sonnet-4-6'},
   codex:{managed:codex,profileId:'codex-'+kind,bin:process.env[vars[2]],model:'gpt-5.4',modelProvider:'phase8_fixture'},
   promptLease:input=>{
    const binding=sessions[kind];
    if(input.spaceId!=='personal'||input.engine!==kind||input.profileId!==kind+'-'+kind||
      !binding||input.thread.id!==binding.thread.id||input.thread.rootId!==binding.root.id)return null;
    return {ok:true,isCurrent:()=>sessions[kind]===binding,environment:kind==='claude'
      ?{ANTHROPIC_BASE_URL:url,ANTHROPIC_API_KEY:'sk-ant-local-synthetic-only'}
      :{OPENAI_BASE_URL:url+'/v1',OPENAI_API_KEY:'local-synthetic-only'}};
   }
  });
  all.push(runtime);pins[kind]=runtime.runtimes[kind];
 }
 assert.notEqual(pins.claude.identity(),pins.codex.identity());
 assert.equal(git(worktrees.claude,'rev-parse','--path-format=absolute','--git-common-dir'),
   git(worktrees.codex,'rev-parse','--path-format=absolute','--git-common-dir'));
 host=openStandaloneWebNativeService({webStateDir:state,webWorkspaceDir:workspace,runtimes:pins,
  getSnapshot:()=>({bots:names.map(kind=>({id:'bot-'+kind,name:'Fixture '+kind})),primaryBotId:'bot-claude'})});
 let service=host.service;await service.files.ready();
 const scope={spaceId:'personal',scopeRevision:1};
 const cmd=(action,operationId,extra={})=>service.command({...scope,action,operationId,...extra});
 service.state(scope);
 const project=cmd('createProject','linked-phase8-project',{name:'Phase 8 synthetic worktrees'}).entity;
 for(const kind of names){
  const root=service.bindRoot({...scope,projectId:project.id,operationId:'attach-'+kind},worktrees[kind]).entity;
  const owner=service.botReference(scope.spaceId,'bot-'+kind);
  const task=cmd('createTask','task-'+kind,{ownerBotRef:owner,primaryProjectId:project.id,goal:'Return one synthetic marker'}).entity;
  const thread=cmd('botStartThread','thread-'+kind,{botRef:owner,primaryProjectId:project.id,rootId:root.id,
    executionChoice:kind==='claude'?'claude-cli':'codex-appserver',openbotMcpEnabled:false,taskId:task.id}).entity;
  sessions[kind]={root,task,thread,owner};
 }
 assert.notEqual(sessions.claude.root.filesystemIdentity,sessions.codex.root.filesystemIdentity);
 await assert.rejects(pins.claude.execute({cwd:worktrees.codex}),{code:'UW_NATIVE_HANDOFF_NOT_AUTHORIZED'});
 assert.deepEqual(arrivals,[]);
 const runIds=await Promise.all(names.map(async kind=>{
  const reply=await cmd('sendThread','send-'+kind,{threadId:sessions[kind].thread.id,text:needs[kind]});
  await service.active.get(reply.runId)?.promise;return reply.runId;
 }));
 assert.deepEqual(failures,[],JSON.stringify({arrivals,lanes:runIds.map(id=>{
  const run=service.read(scope.spaceId,'Run',id);return {status:run.status,error:run.error};
 })}));
 assert.deepEqual(arrivals.sort(),['claude','codex']);
 const checks=()=>names.map((kind,i)=>{
  const {root,task,thread}=sessions[kind];
  const run=service.read(scope.spaceId,'Run',runIds[i]);
  assert.equal(run.status,'done',JSON.stringify({kind,error:run.error}));
  assert.equal(run.threadId,thread.id);
  assert.ok(run.nativeSessionId);
  const botMessages=service.transcripts.read({spaceId:scope.spaceId,threadId:thread.id}).messages.filter(x=>x.role==='bot');
  assert.deepEqual(botMessages.map(x=>x.text),[answers[kind]]);
  assert.equal(botMessages[0].runId,run.id);
  assert.equal(service.thread(scope.spaceId,thread.id).rootId,root.id);
  assert.equal(service.read(scope.spaceId,'WorkTask',task.id).status,'awaiting_review');
  assert.equal(git(worktrees[kind],'status','--porcelain'),'');
  return run.nativeSessionId;
 });
 const native=checks();assert.notEqual(native[0],native[1]);
 await host.close();
 host=openStandaloneWebNativeService({webStateDir:state,webWorkspaceDir:workspace,runtimes:pins,
  getSnapshot:()=>({bots:names.map(kind=>({id:'bot-'+kind,name:'Fixture '+kind})),primaryBotId:'bot-claude'})});
 service=host.service;await service.files.ready();service.state(scope);
 assert.deepEqual(checks(),native);
 assert.equal(arrivals.length,2);
 console.log('PHASE8_NATIVE_PARALLEL',JSON.stringify({linkedRoots:2,actualCli:2,overlapAtLocalProvider:true,modelProvider:'synthetic-local',keptThreadReceipts:true,cleanWorktrees:true,reopenedWithoutReplay:true}));
});
