'use strict';

// Host-only. No prompt, tool, or upstream request is part of this capability.
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process'),{createHash}=require('node:crypto');
const {CLAUDE_VERSION,prepareNativeFork,parseNativeText}=require('./native-codex-fork-adapter');
const {sourceIdentity}=require('./claude-native-session');
const deny='http://127.0.0.1:1';
const hash=x=>createHash('sha256').update(x).digest('hex');
const fault=code=>Object.assign(new Error(code),{code});
function exec(bin,args,options){
  try{return execFileSync(bin,args,{encoding:'utf8',timeout:6500,maxBuffer:512*1024,stdio:['pipe','pipe','pipe'],...options});}
  catch{throw fault('UW_CLAUDE_NATIVE_PROBE_FAILED');}
}
function createClaudeNativeHandoffPreparer({resolvePinnedOptions}){
 if(typeof resolvePinnedOptions!=='function')throw fault('UW_NATIVE_HANDOFF_UNAVAILABLE');
 return async ({spaceId,transaction,sourceThread,targetThread,execution,messages,assertStillCurrent})=>{
  const pin=await resolvePinnedOptions({spaceId,transaction,targetThread,execution});
  if(!pin||![pin.bin,pin.sdkFile,pin.claudeHome,pin.isolatedHome].every(p=>typeof p==='string'&&path.isAbsolute(p))||
    typeof pin.beforeExecute!=='function')throw fault('UW_NATIVE_HANDOFF_UNAVAILABLE');
  const cwd=fs.realpathSync(execution.cwd), home=fs.realpathSync(pin.claudeHome), runtimeHome=fs.realpathSync(pin.isolatedHome);
  const bin=fs.realpathSync(pin.bin), sdkFile=fs.realpathSync(pin.sdkFile);
  // A desktop host must pin a Node runtime explicitly. Electron's
  // process.execPath is the GUI application, not a safe Node interpreter.
  const nodePath=pin.nodeBin ?? (process.versions.electron ? null : process.execPath);
  if(typeof nodePath!=='string'||!path.isAbsolute(nodePath))throw fault('UW_CLAUDE_NATIVE_NODE_REQUIRED');
  const node=fs.realpathSync(nodePath);
  if(process.versions.electron && node===fs.realpathSync(process.execPath))throw fault('UW_CLAUDE_NATIVE_NODE_REQUIRED');
  const identity=p=>{const s=fs.statSync(p);return [s.dev,s.ino,s.mtimeMs,s.size];};
  const fingerprints=()=>[identity(bin),identity(node),identity(sdkFile),identity(home).slice(0,2),identity(cwd).slice(0,2)];
  const pinned=fingerprints();
  const guard=()=>{
    assertStillCurrent();
    pin.beforeExecute();
    if(fs.realpathSync(pin.bin)!==bin||fs.realpathSync(nodePath)!==node||fs.realpathSync(pin.sdkFile)!==sdkFile||fs.realpathSync(pin.claudeHome)!==home||
       fs.realpathSync(execution.cwd)!==cwd||JSON.stringify(fingerprints())!==JSON.stringify(pinned))throw fault('UW_NATIVE_HANDOFF_SOURCE_CHANGED');
  };
  const env={PATH:process.env.PATH,HOME:runtimeHome,CLAUDE_CONFIG_DIR:home,CI:'true',
    ANTHROPIC_BASE_URL:deny,HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny,DISABLE_AUTOUPDATER:'1',
    DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
    CLAUDE_CODE_MAX_RETRIES:'0',ANTHROPIC_API_KEY:'sk-ant-owned-offline-validation'};
  guard();
  if(!exec(bin,['--version'],{cwd,env,input:''}).startsWith(CLAUDE_VERSION+' '))throw fault('BRIDGE_TARGET_VERSION_UNVERIFIED');
  const raw=Buffer.from(messages.map(row=>JSON.stringify(row)).join('\n')+'\n');
  const plan=prepareNativeFork('claude',{kind:'botstudio',raw,operationId:transaction.id,timestamp:transaction.preparedAt,
    spaceId,ownerBotId:sourceThread.participatingBotRef?.id||sourceThread.botRef.id,threadId:targetThread.id,
    projectRoot:cwd,claudeHome:home,claudeVersion:CLAUDE_VERSION});
  guard();
  const published=plan.publish({managedPublication:pin.managedPublication,kind:'claude'});
  const prefix=fs.readFileSync(published.path);
  if(hash(prefix)!==plan.prefixDigest)throw fault('UW_CLAUDE_NATIVE_PROBE_FAILED');
  // SDK + app path checks: compare ordered role/text hashes, not contents in
  // subprocess output. The source resolver in this child only sees pinned home.
  const readScript=[
    'const fs=require("node:fs"),path=require("node:path"),{pathToFileURL}=require("node:url");',
    'const {createHash}=require("node:crypto");',
    'const [sdkPath,sourceModule,id,cwd]=process.argv.slice(1);',
    'const {sourceIdentity,locateClaudeNativeSource}=require(sourceModule);',
    '(async()=>{const sdk=await import(pathToFileURL(sdkPath).href);',
    'const sid=sourceIdentity(process.env.CLAUDE_CONFIG_DIR); const loc=locateClaudeNativeSource({home:process.env.CLAUDE_CONFIG_DIR,sourceId:sid,threadId:sid+":thread:"+id});',
    'const info=await sdk.getSessionInfo(id,{dir:cwd});const items=await sdk.getSessionMessages(id,{dir:cwd});',
    'const valid=items.every(i=>i.session_id===id&&["user","assistant"].includes(i.type)&&i.message?.role===i.type);',
    'const out=items.map(i=>({role:i.type,text:typeof i.message?.content==="string"?i.message.content:Array.isArray(i.message?.content)?i.message.content.filter(b=>b.type==="text").map(b=>b.text).join("\\n"):""}));',
    'console.log(JSON.stringify({id:info?.sessionId,cwd:loc.cwd,loc,valid,digest:createHash("sha256").update(JSON.stringify(out)).digest("hex")}));',
    '})().catch(()=>process.exitCode=1);',
  ].join(' ');
  guard();
  const result=JSON.parse(exec(node,['-e',readScript,sdkFile,path.join(__dirname,'claude-native-session.js'),plan.nativeId,cwd],{cwd,env,input:''}));
  if(result.id!==plan.nativeId||result.cwd!==cwd||result.valid!==true||result.digest!==hash(JSON.stringify(parseNativeText('botstudio',raw)))){
    throw fault('UW_NATIVE_HANDOFF_TEXT_MISMATCH');
  }
  guard();
  assertClaudeResumeNoTurn({bin,cwd,home,runtimeHome,nativeId:plan.nativeId});
  if(!fs.readFileSync(published.path).equals(prefix))throw fault('UW_CLAUDE_NATIVE_PROBE_FAILED');
  guard();
  return {verified:true,proof:'claude-sdk-id-directory-readback-and-cli-resume-accept',nativeSessionId:plan.nativeId,cwd,
    nativeContinuation:{...result.loc,mode:'resume',locatorRevision:execution.root?.locatorRevision ?? 0},
    environmentIdentity:hash(JSON.stringify([pinned,home,cwd,CLAUDE_VERSION]))};
 };
}
function assertClaudeResumeNoTurn({bin,cwd,home,runtimeHome,nativeId}){
 if(!/^[a-f0-9-]{36}$/i.test(nativeId||''))throw fault('UW_CLAUDE_NATIVE_PROBE_FAILED');
 const env={PATH:process.env.PATH,HOME:runtimeHome,CLAUDE_CONFIG_DIR:home,CI:'true',
   ANTHROPIC_BASE_URL:deny,HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny,DISABLE_AUTOUPDATER:'1',
   DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
   CLAUDE_CODE_MAX_RETRIES:'0',ANTHROPIC_API_KEY:'sk-ant-owned-offline-validation'};
 const requestId='botstudio_owned_cold_attach';
 const ack=exec(bin,['--print','--input-format','stream-json','--output-format','stream-json','--verbose',
   '--resume',nativeId,'--no-session-persistence','--setting-sources','','--tools',''],
   {cwd,env,input:JSON.stringify({type:'control_request',request_id:requestId,request:{subtype:'initialize'}})+'\n'});
 const replies=ack.trim().split('\n').map(JSON.parse);
 if(!replies.some(e=>e.type==='control_response'&&e.response?.request_id===requestId&&e.response?.subtype==='success')||
   replies.some(e=>e.type==='assistant'||e.type==='user'))throw fault('UW_CLAUDE_NATIVE_PROBE_FAILED');
}
module.exports={createClaudeNativeHandoffPreparer,assertClaudeResumeNoTurn};
