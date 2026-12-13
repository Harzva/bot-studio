'use strict';

// Initial Web lane: only an owner-provisioned private scratch project.
// No fallback to the operator's original native accounts or shell environment.
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
const {AgentRuntime}=require('./agent-runtime');
const {getSpec}=require('./agents');
const {runCodexWorkspaceTurn}=require('./codex-workspace-executor');
const {createCodexNativeHandoffPreparer}=require('./native-handoff-host');
const {createClaudeNativeHandoffPreparer,assertClaudeResumeNoTurn}=require('./claude-native-handoff-probe');
const {assertClaudeNativeSource}=require('./claude-native-session');
const deny='http://127.0.0.1:1';
const id=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(v);
const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const failure=()=>Object.assign(Error('Web native profile or write scope is not approved'),{code:'UW_NATIVE_HANDOFF_NOT_AUTHORIZED'});
function fingerprint(name,directory){
 if(typeof name!=='string'||!path.isAbsolute(name)||fs.realpathSync(name)!==name)throw failure();
 const s=fs.lstatSync(name);
 if(s.uid!==process.getuid()||(directory?(!s.isDirectory()||(s.mode&0o077)):(!s.isFile()||(s.mode&0o022))))throw failure();
 return directory?[s.dev,s.ino]:[s.dev,s.ino,s.size,s.mtimeMs];
}
function endpoint(value){
 let url;
 try{url=new URL(value);}catch{throw failure();}
 const local=['127.0.0.1','[::1]'].includes(url.hostname);
 if(url.username||url.password||url.hash||url.search||(!local&&url.protocol!=='https:')||
   (local&&!['http:','https:'].includes(url.protocol)))throw failure();
 return {normalized:url.href.replace(/\/$/,''),host:url.hostname,local};
}
function makeStandaloneWebNativeRuntimes({privateRoot,approvedCwd,claude,codex,promptLease,allowLiveProviders=false}){
 if(typeof promptLease!=='function')throw failure();
 const base=fingerprint(privateRoot,true),root=fingerprint(approvedCwd,true);
 if(path.dirname(approvedCwd)!==privateRoot||path.basename(approvedCwd)!=='web-native-project')throw failure();
 const runtimeHome=path.join(privateRoot,'runtime-home'),personal=fingerprint(runtimeHome,true);
 const claudeRuntime=new AgentRuntime();
 function build(kind,pin){
  if(!pin||!id(pin.profileId)||!id(pin.model)||typeof pin.managed?.authorizeHome!=='function')throw failure();
  pin=Object.freeze({...pin});
  const home=pin.managed.binding.home;
  if(path.dirname(home)!==privateRoot)throw failure();
  const file=fs.realpathSync(pin.bin),binId=fingerprint(file,false);
  const homeId=fingerprint(home,true);
  const pinnedEndpoint=pin.endpoint?endpoint(pin.endpoint):null;
  if(pinnedEndpoint&&!pinnedEndpoint.local&&allowLiveProviders!==true)throw failure();
  const provider=kind==='codex'?pin.modelProvider:null;
  if(kind==='codex'&&!id(provider))throw failure();
  const config=kind==='codex'?path.join(home,'config.toml'):null;
  const configIdentity=()=>config?sha([fingerprint(config,false),fs.readFileSync(config).toString('base64')]):null;
  const verifiedConfig=configIdentity();
  const sdk=kind==='claude'?fs.realpathSync(pin.sdkFile):null;
  const node=kind==='claude'?fs.realpathSync(pin.nodeBin):null;
  const sdkId=sdk&&fingerprint(sdk,false),nodeId=node&&fingerprint(node,false);
  function guard(cwd=approvedCwd){
   if(cwd!==approvedCwd||sha(fingerprint(approvedCwd,true))!==sha(root)||sha(fingerprint(privateRoot,true))!==sha(base)||
      sha(fingerprint(runtimeHome,true))!==sha(personal)||sha(fingerprint(home,true))!==sha(homeId)||
      fs.realpathSync(pin.bin)!==file||sha(fingerprint(file,false))!==sha(binId)||
      sdk&&(fs.realpathSync(pin.sdkFile)!==sdk||sha(fingerprint(sdk,false))!==sha(sdkId))||
      node&&(fs.realpathSync(pin.nodeBin)!==node||sha(fingerprint(node,false))!==sha(nodeId))||
      configIdentity()!==verifiedConfig)throw failure();
   pin.managed.authorizeHome(home);
  }
  const baseEnv={PATH:process.env.PATH,HOME:runtimeHome,CI:'true',HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny,
    NO_PROXY:'127.0.0.1,localhost',DISABLE_TELEMETRY:'1',DISABLE_AUTOUPDATER:'1',DISABLE_ERROR_REPORTING:'1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_MAX_RETRIES:'0',
    ...(kind==='claude'?{CLAUDE_CONFIG_DIR:home}:{CODEX_HOME:home})};
  const prepareOptions=({execution})=>{
   guard(execution.cwd);
   return {bin:file,sdkFile:sdk,nodeBin:node,modelProvider:provider,model:pin.model,isolatedHome:runtimeHome,claudeHome:home,env:baseEnv,
     managedPublication:pin.managed,beforeExecute:()=>guard(execution.cwd)};
  };
  const prepare=(kind==='claude'?createClaudeNativeHandoffPreparer:createCodexNativeHandoffPreparer)({resolvePinnedOptions:prepareOptions});
  const executionIdentity=sha([kind,pin.profileId,pin.model,root,homeId,binId,sdkId,nodeId,provider,verifiedConfig,pinnedEndpoint?.normalized||null]);
  function getLease(input){
   const lease=promptLease({spaceId:input.spaceId,thread:input.thread,engine:kind,profileId:pin.profileId,model:pin.model});
   if(lease?.ok!==true||typeof lease.isCurrent!=='function'||lease.isCurrent()!==true)throw failure();
   const variables=kind==='claude'?['ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL']:['OPENAI_API_KEY','OPENAI_BASE_URL'];
   const env={...baseEnv};
   for(const k of Object.keys(lease.environment||{})){
    if(!variables.includes(k)||typeof lease.environment[k]!=='string'||lease.environment[k].includes('\0'))throw failure();
    env[k]=lease.environment[k];
   }
   if(!env[variables[0]]||!env[variables[1]])throw failure();
   const selected=endpoint(env[variables[1]]);
   if(pinnedEndpoint&&selected.normalized!==pinnedEndpoint.normalized)throw failure();
   if(!selected.local&&(allowLiveProviders!==true||!pinnedEndpoint))throw failure();
   if(!selected.local)env.NO_PROXY+=','+selected.host;
   return {lease,env};
  }
  async function execute(input){
   guard(input.cwd);
   const {lease,env}=getLease(input);
   const before=()=>{guard(input.cwd);input.beforeExecute();if(lease.isCurrent()!==true)throw failure();};
   const prior=input.previousNativeLink||null;
   const last=input.messages?.findLast(message=>message.role==='user');
   const prompt=last?.content;
   if(typeof prompt!=='string'||!prompt.trim())throw failure();
   const opts={bin:file,env,cwd:input.cwd,model:pin.model,signal:input.signal,timeoutMs:60000,
     beforeExecute:before,onSession:input.onSession,onDispatch:input.onDispatch,prompt};
   before();
   if(kind==='codex')return runCodexWorkspaceTurn({...opts,expectedModelProvider:provider,previousLink:prior,mcpServers:[]});
   const locator=input.thread?.nativeContinuation;
   if(prior&&(!locator||locator.adapterId!=='claude'||locator.nativeThreadId!==prior.nativeSessionId))throw failure();
   let nativeReplyVerified=false;
   if(locator){
    const check=()=>{
     before();
     assertClaudeNativeSource(locator,{env:baseEnv,cwd:input.cwd});
     if(locator.nativeThreadId!==prior?.nativeSessionId)throw failure();
    };
    check();
    assertClaudeResumeNoTurn({bin:file,cwd:input.cwd,home,runtimeHome,nativeId:locator.nativeThreadId});
    check();
    await input.onSession({sessionId:locator.nativeThreadId,sessionEvidence:'claude-cli-resume',transport:'cli',
       sessionMode:'loaded',resumed:true,cwd:input.cwd});
    opts.nativeResume={sessionId:locator.nativeThreadId,cwd:input.cwd};
    opts.verifyNativeResume=check;
    opts.onSession=receipt=>{
     check();
     if(receipt?.sessionId!==locator.nativeThreadId||receipt.sessionEvidence!=='claude-cli-resume'||
       receipt.resumed!==true||receipt.cwd!==input.cwd)
       throw Object.assign(Error('Native response did not verify the requested Claude session'),{code:'UW_RECEIPT_IDENTITY_MISMATCH'});
     nativeReplyVerified=true;
    };
   }
   const spec=getSpec('claude');
   const result=await claudeRuntime.run({...opts,captureClaudeTerminal:true,spec:{...spec,cli:{...spec.cli,
      args:[...spec.cli.args,'--setting-sources','','--tools','']}},sessionKey:input.sessionKey,transport:'cli'});
   if(locator&&!nativeReplyVerified)
     throw Object.assign(Error('Native response did not verify the requested Claude session'),{code:'UW_RECEIPT_IDENTITY_MISMATCH'});
   return result;
  }
  return Object.freeze({profileId:pin.profileId,identity:()=>executionIdentity,ready:()=>{try{guard();return true;}catch{return false;}},
    prepare,execute,managed:pin.managed});
 }
 return {runtimes:{claude:build('claude',claude),codex:build('codex',codex)},close:()=>claudeRuntime.closeAll()};
}
module.exports={makeStandaloneWebNativeRuntimes};
