'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawnSync}=require('node:child_process');
const {CODEX_VERSION,CLAUDE_VERSION,parseNativeText,prepareNativeFork}=require('../src/native-codex-fork-adapter');
const jl=a=>Buffer.from(a.map(x=>JSON.stringify(x)).join('\n')+'\n');
const cxMsg=(role,text)=>({type:'message',role,content:[{type:role==='user'?'input_text':'output_text',text}]});
const marker='BS-UNIVERSAL-CODEX-CLAUDE';
const codex=jl([
 {type:'response_item',payload:cxMsg('user','OLD-COMPACTED-MESSAGE')},
 {type:'compacted',payload:{replacement_history:[cxMsg('user',marker)]}},
 {type:'response_item',payload:cxMsg('developer','OMIT-DEVELOPER')},
 {type:'response_item',payload:{type:'function_call',name:'OMIT-TOOL'}},
 {type:'response_item',payload:cxMsg('assistant','Codex visible text')},
 {type:'event_msg',payload:{type:'agent_message',message:'OMIT-DUPLICATE-EVENT'}},
]);
const agy=jl([
 {step_index:1,source:'USER_EXPLICIT',type:'USER_INPUT',content:'<USER_REQUEST>BS-UNIVERSAL-AGY-CLAUDE</USER_REQUEST>'},
 {step_index:2,source:'MODEL',type:'PLANNER_RESPONSE',content:'AGY visible text'},
]);
function fixture(t){
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'bs-universal-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const inDir=n=>{const p=path.join(root,n);fs.mkdirSync(p,{mode:0o700});return p;};
 return {profile:inDir('home'),options:{kind:'codex',raw:codex,operationId:'codex-to-claude',spaceId:'test-space',
  ownerBotId:'same-bot',threadId:'same-thread',timestamp:new Date().toISOString(),
  projectRoot:inDir('project'),claudeHome:inDir('claude'),codexHome:inDir('codex'),codexVersion:CODEX_VERSION,claudeVersion:CLAUDE_VERSION}};
}
test('Codex resolves replacement history and never treats developer or tools as dialogue',()=>{
 assert.deepEqual(parseNativeText('codex',codex),[{role:'user',text:marker},{role:'assistant',text:'Codex visible text'}]);
 assert.throws(()=>parseNativeText('codex',jl([{type:'compacted',payload:{message:'unknown format'}}])),{code:'BRIDGE_COMPACTION_UNSUPPORTED'});
});
test('Codex and AGY share one Claude writer; round-trip and immutable IDs',t=>{
 const {options}=fixture(t);
 const a=prepareNativeFork('claude',options);
 assert.deepEqual(fs.readdirSync(options.claudeHome),[]);
 const first=a.publish();
 const second=prepareNativeFork('claude',options).publish();
 assert.equal(second.nativeId,first.nativeId);
 assert.equal(second.status,'reused');
 assert.equal(first.ownerBotId,options.ownerBotId);
 assert.equal(first.threadId,options.threadId);
 const raw=fs.readFileSync(first.path);
 assert.deepEqual(parseNativeText('claude',raw),parseNativeText('codex',codex));
 const other=prepareNativeFork('claude',{...options,kind:'agy',raw:agy,operationId:'agy-to-claude'}).publish();
 assert.notEqual(other.nativeId,first.nativeId);
 assert.deepEqual(parseNativeText('claude',fs.readFileSync(other.path)),parseNativeText('agy',agy));
 const round=prepareNativeFork('codex',{...options,kind:'claude',raw,operationId:'round-trip-to-codex'}).publish();
 assert.deepEqual(parseNativeText('codex',fs.readFileSync(round.path)),parseNativeText('codex',codex));
 assert.throws(()=>prepareNativeFork('claude',{...options,kind:'agy',raw:agy}).publish(),{code:'BRIDGE_TARGET_CONFLICT'});
 assert.deepEqual(fs.readFileSync(first.path),raw);
 assert.throws(()=>prepareNativeFork('agy',options),{code:'BRIDGE_TARGET_UNSUPPORTED'});
});
test('official Claude SDK locates and reads both Claude target histories offline', {skip:!process.env.BOTSTUDIO_CLAUDE_SDK_FILE},t=>{
 const {profile,options}=fixture(t);
 for(const [kind,raw,mark] of [['codex',codex,marker],['agy',agy,'BS-UNIVERSAL-AGY-CLAUDE']]){
  const r=prepareNativeFork('claude',{...options,kind,raw,operationId:kind+'-to-sdk-claude'}).publish();
  const script='import {pathToFileURL} from "node:url"; const [file,id,dir]=process.argv.slice(1);'+
    'const sdk=await import(pathToFileURL(file).href); const sessions=await sdk.listSessions({dir,includeWorktrees:false});'+
    'const entries=await sdk.getSessionMessages(id,{dir}); console.log(JSON.stringify({found:sessions.some(s=>s.sessionId===id),entries}));';
  const deny='http://127.0.0.1:1';
  const env={PATH:process.env.PATH,HOME:profile,CLAUDE_CONFIG_DIR:options.claudeHome,HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny,ANTHROPIC_BASE_URL:deny,DISABLE_TELEMETRY:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'};
  const child=spawnSync(process.execPath,['--input-type=module','-e',script,process.env.BOTSTUDIO_CLAUDE_SDK_FILE,r.nativeId,options.projectRoot],{env,cwd:options.projectRoot,encoding:'utf8',timeout:5000});
  assert.equal(child.status,0,child.stderr);
  const o=JSON.parse(child.stdout);
  assert.equal(o.found,true);
  assert.equal(o.entries.length,2);
  assert.ok(JSON.stringify(o.entries).includes(mark));
 }
});

test('Mac Claude CLI resumes both imported histories into a loopback-only model fixture', {skip:process.env.BOTSTUDIO_CLAUDE_LOOPBACK !== '1',timeout:22000},async t=>{
 const http=require('node:http');
 const {profile,options}=fixture(t);
 let captured=[];
 const server=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://localhost');
  if(req.method!=='POST'||u.pathname!=='/v1/messages'){
   res.writeHead(404,{'content-type':'application/json'});res.end(JSON.stringify({type:'error',error:{type:'not_found_error',message:'fixture endpoint only'}}));return;
  }
  const buf=[];let total=0;
  for await(const chunk of req){total+=chunk.length;if(total>1024*1024){res.destroy();return;}buf.push(chunk);}
  const body=JSON.parse(Buffer.concat(buf));
  captured.push(body.messages);
  const reply={id:'msg_fixture',type:'message',role:'assistant',model:'claude-sonnet-4-6',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:1}};
  const entries=[
   {type:'message_start',message:reply},
   {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
   {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'LOOPBACK_OK'}},
   {type:'content_block_stop',index:0},
   {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:1}},
   {type:'message_stop'},
  ];
  res.writeHead(200,{'content-type':'text/event-stream'});
  for(const event of entries)res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
  res.end();
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  for(const [kind,raw,mark] of [['codex',codex,marker],['agy',agy,'BS-UNIVERSAL-AGY-CLAUDE']]){
   captured=[];
   const r=prepareNativeFork('claude',{...options,kind,raw,operationId:kind+'-to-loopback'}).publish();
   const deny='http://127.0.0.1:1';
   const env={PATH:process.env.PATH,HOME:profile,CLAUDE_CONFIG_DIR:options.claudeHome,CI:'true',HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny,NO_PROXY:'127.0.0.1,localhost',ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,ANTHROPIC_API_KEY:'sk-ant-synthetic-loopback-only',DISABLE_TELEMETRY:'1',DISABLE_AUTOUPDATER:'1',DISABLE_ERROR_REPORTING:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_MAX_RETRIES:'0'};
   const result=await new Promise((resolve,reject)=>{
    const {execFile}=require('node:child_process');
    execFile('claude',['--print','--resume',r.nativeId,'--no-session-persistence','--setting-sources','','--tools','','--model','claude-sonnet-4-6','SYNTHETIC final marker?'],
      {env,cwd:options.projectRoot,timeout:8500},(error,stdout,stderr)=>resolve({error,stdout,stderr}));
   });
   const context=captured.find(m=>JSON.stringify(m).includes('SYNTHETIC final marker?'));
   assert.ok(context && JSON.stringify(context).includes(mark),JSON.stringify({kind,calls:captured.length,error:result.error?.message,out:result.stdout.slice(-250),stderr:result.stderr.slice(-250)}));
   assert.match(result.stdout,/LOOPBACK_OK/);
  }
 } finally { server.closeAllConnections();await new Promise(resolve=>server.close(resolve)); }
});

test('Claude effective chain ignores trailing metadata anchored to an abandoned branch',()=>{
  const msg=(uuid,parentUuid,role,text,extra={})=>({uuid,parentUuid,type:role,message:{role,content:[{type:'text',text}]},...extra});
  const raw=jl([
    msg('u',null,'user','origin'),
    msg('old','u','assistant','abandoned reply'),
    msg('active','u','assistant','active reply'),
    msg('side','active','assistant','sidechain content',{isSidechain:true}),
    msg('meta','old','user','metadata outside the active branch',{isMeta:true}),
  ]);
  assert.deepEqual(parseNativeText('claude',raw),[{role:'user',text:'origin'},{role:'assistant',text:'active reply'}]);
});

test('Claude does not silently carry pre-compaction history from an unverified lineage',()=>{
  const msg=(uuid,parentUuid,role,text,extra={})=>({uuid,parentUuid,type:role,message:{role,content:[{type:'text',text}]},...extra});
  const raw=jl([
    msg('u',null,'user','old context'),
    msg('a','u','assistant','pre-compaction text'),
    {uuid:'boundary',parentUuid:'a',logicalParentUuid:'a',type:'system',subtype:'compact_boundary',
      compactMetadata:{preservedSegment:{unknownLayout:true}}},
    msg('summary','boundary','user','summary only',{isCompactSummary:true}),
    msg('recent','summary','user','recent question'),
    msg('answer','recent','assistant','recent answer'),
  ]);
  assert.throws(()=>parseNativeText('claude',raw),{code:'BRIDGE_COMPACTION_UNSUPPORTED'});
});

test('effective text carry reports dropped attachments/tools without leaking their contents',()=>{
  const {inspectNativeCarry}=require('../src/native-codex-fork-adapter');
  const sample=jl([
    {type:'response_item',payload:cxMsg('user','obsolete text')},
    {type:'compacted',payload:{replacement_history:[{type:'message',role:'user',content:[
      {type:'input_text',text:'retained request'},{type:'input_image',image_url:'PRIVATE_IMAGE'}]}]}},
    {type:'response_item',payload:{type:'function_call_output',output:'PRIVATE_TOOL_RESULT'}},
    {type:'response_item',payload:{type:'reasoning',summary:'PRIVATE_REASON'}},
    {type:'response_item',payload:cxMsg('assistant','retained answer')},
  ]);
  const p=inspectNativeCarry('codex',sample);
  assert.deepEqual(p.messages,[{role:'user',text:'retained request'},{role:'assistant',text:'retained answer'}]);
  assert.deepEqual(p.lossReport,{schema:'botstudio.native-carry-loss/1',policy:'visible-text-only',countScope:'selected-effective-history',
    carriedMessages:2,unsupportedAttachments:1,omittedToolRecords:1,omittedInternalRecords:1,otherUnsupportedBlocks:0,toolReplay:false});
  assert.doesNotMatch(JSON.stringify(p),/PRIVATE_|obsolete text/);
});

test('a Claude persisted boundary must still be checked when the newest physical parent bypasses it',()=>{
 const m=(uuid,parentUuid,role,text,extra={})=>({uuid,parentUuid,type:role,message:{role,content:[{type:'text',text}]},...extra});
 const raw=jl([
   m('u',null,'user','obsolete'),
   m('a','u','assistant','old response'),
   {uuid:'b',parentUuid:null,logicalParentUuid:'a',type:'system',subtype:'compact_boundary'},
   m('s','b','user','compact summary',{isCompactSummary:true}),
   m('recent','a','user','fresh input on a physical parent edge'),
 ]);
 assert.throws(()=>parseNativeText('claude',raw),{code:'BRIDGE_COMPACTION_UNSUPPORTED'});
});
