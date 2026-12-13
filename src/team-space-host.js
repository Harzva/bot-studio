'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {openTeamBotMarket,ACTIONS,PERMISSIONS} = require('./team-bot-market');
const {run:runTeamCLI} = require('./team-cli-adapter');
const {createTeamBotReadRelay,ACTIONS:READ_ACTIONS}=require('./team-bot-read-relay');
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code,status=400) => {throw Object.assign(new Error(code),{code,status});};
function directory(parent,name) {
  const dir = path.join(parent,name);
  try {fs.mkdirSync(dir,{mode:0o700});} catch(e) {if(e.code!=='EEXIST')throw e;}
  const st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||st.mode&0o077||fs.realpathSync(dir)!==dir)fail('HT_UNSAFE_STORE');
  return dir;
}
function fields(value,keys) {
  if(!value||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).some(k=>!keys.includes(k)))fail('HT_INVALID_INPUT');
}
function snapshot(stage,teamId) {
  const entries=[];let bytes=0,visited=0;
  function walk(dir,relative,kind,depth=0) {
    if(depth>6)fail('HT_RESOURCE_LIMIT');
    let st;try{st=fs.lstatSync(dir);}catch(e){if(e.code==='ENOENT')return;throw e;}
    if(!st.isDirectory()||st.isSymbolicLink())fail('HT_UNSAFE_RESOURCE');
    for(const name of fs.readdirSync(dir).sort()) {
      if(++visited>2048)fail('HT_RESOURCE_LIMIT');
      if(name.startsWith('.'))continue;
      const file=path.join(dir,name),rel=relative+'/'+name,stat=fs.lstatSync(file);
      if(stat.isSymbolicLink())fail('HT_UNSAFE_RESOURCE');
      if(stat.isDirectory()){walk(file,rel,kind,depth+1);continue;}
      if(!name.endsWith('.md'))continue; // Executables and bundles are never installed.
      if(!stat.isFile()||stat.nlink!==1||stat.size>16000)fail('HT_UNSAFE_RESOURCE');
      let fd;
      try {
        fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
        const opened=fs.fstatSync(fd);
        if(opened.ino!==stat.ino||opened.dev!==stat.dev||!opened.isFile()||opened.nlink!==1||opened.size>16000)fail('HT_UNSAFE_RESOURCE');
        const rawBuf=Buffer.alloc(16001);let size=0,count;
        while(size<rawBuf.length&&(count=fs.readSync(fd,rawBuf,size,rawBuf.length-size,null)))size+=count;
        if(size>16000)fail('HT_UNSAFE_RESOURCE');
        const buffer=rawBuf.subarray(0,size);bytes+=buffer.length;
        if(bytes>512000||entries.length>=128)fail('HT_RESOURCE_LIMIT');
        let content;try{content=new TextDecoder('utf-8',{fatal:true}).decode(buffer);}catch{fail('HT_UNSAFE_RESOURCE');}
        if(content.includes('\0'))fail('HT_UNSAFE_RESOURCE');
        entries.push({id:'resource_'+hash([teamId,rel]).slice(0,32),kind,path:rel,sha256:hash([teamId,rel,content]),content});
      } finally {if(fd!==undefined)fs.closeSync(fd);}
    }
  }
  const base=path.join(stage,'.teamai');
  let baseSt;
  try{baseSt=fs.lstatSync(base);}catch(e){if(e.code==='ENOENT')return {teamId,digest:hash([teamId,entries]),entries};throw e;}
  if(baseSt.isSymbolicLink()||!baseSt.isDirectory())fail('HT_UNSAFE_RESOURCE');
  for(const kind of ['skills','rules','docs','agents'])walk(path.join(base,kind),kind,kind);
  return {teamId,digest:hash([teamId,entries]),entries};
}

/** Company boundary. Network callers provide IDs; only the local host configures paths/repositories. */
function createTeamSpaceHost({dir,core,repositories={},runCLI=runTeamCLI}) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const root=fs.realpathSync(dir);
  if(fs.lstatSync(dir).isSymbolicLink()||fs.statSync(root).mode&0o077)fail('HT_UNSAFE_STORE');
  const teams=new Map(),pending=new Map(),running=new Map();let closed=false;
  const relay=createTeamBotReadRelay({authorize:(principal,teamId)=>authority(principal,teamId)});
  function authority(principal,teamId,write=false){if(closed)fail('HT_CLOSED',503);return core.teamAuthority(principal,{teamId,write});}
  async function team(teamId) {
    if(teams.has(teamId)){const t=teams.get(teamId);directory(root,hash(teamId));directory(t.dir,'market');directory(t.dir,'stage');return t;}
    if(pending.has(teamId))return pending.get(teamId);
    const opening=(async()=>{
      const dir=directory(root,hash(teamId)),stage=directory(dir,'stage'),market=await openTeamBotMarket({dir:directory(dir,'market'),teamId,mode:'team'});
      const t={dir,stage,market};teams.set(teamId,t);return t;
    })().finally(()=>pending.delete(teamId));
    pending.set(teamId,opening);return opening;
  }
  function avatar(a){return {kind:'avatar',teamId:a.teamId,memberId:a.memberId,classId:'avatar_class_'+hash([a.teamId,a.memberId]).slice(0,32),botId:a.botId,brainInstanceId:'brain_'+hash([a.teamId,a.memberId,a.botId]).slice(0,32)};}
  async function dispatch(principal,value,{signal,reauthorize=async()=>{}}={}) {
    fields(value,['teamId','action','input']);
    const {teamId,action,input={}}=value;
    if(typeof action!=='string')fail('HT_INVALID_INPUT');
    fields(input,Object.keys(input||{}));
    const before=authority(principal,teamId),t=await team(teamId);
    await reauthorize();const a=authority(principal,teamId);
    if(a.memberId!==before.memberId||a.aclRevision!==before.aclRevision||signal?.aborted)fail('HT_AUTHORITY_CHANGED',409);
    if(READ_ACTIONS.includes(action))return relay.dispatch(principal,{teamId,action,input});
    if(ACTIONS.includes(action))return t.market.dispatch(a,{...input,action});
    if(action==='catalog') {
      fields(input,[]);
      return {ok:true,teamId,avatar:avatar(a),permissionCatalog:PERMISSIONS,runtimeCapabilities:[],templates:t.market.dispatch(a,{action:'listTemplates'}).templates};
    }
    if(action==='previewResources') {fields(input,[]);if(running.has(teamId))fail('HT_TEAM_BUSY',409);return {ok:true,...snapshot(t.stage,teamId)};}
    if(!['repositoryStatus','initRepository','previewRepository','syncRepository'].includes(action))fail('HT_INVALID_ACTION');
    fields(input,[]);authority(principal,teamId,true);
    const config=Object.hasOwn(repositories,teamId)?repositories[teamId]:null;
    if(!config||typeof config.repo!=='string')fail('HT_REPOSITORY_NOT_CONFIGURED',409);
    if(running.has(teamId))fail('HT_TEAM_BUSY',409);
    const controller=new AbortController();const abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)controller.abort();
    running.set(teamId,controller);
    try {
      const cliAction={repositoryStatus:'status',initRepository:'init',previewRepository:'preview',syncRepository:'sync'}[action];
      const request={action:cliAction,workspace:t.stage,...(cliAction==='init'?{repo:config.repo,agent:'openbot'}:{})};
      const result=await runCLI(request,{env:{PATH:process.env.PATH,LANG:process.env.LANG,...config.env},signal:controller.signal,fileFence:{storageRoot:root,readPaths:config.readPaths||[]}});
      await reauthorize();const current=authority(principal,teamId,true);
      if(controller.signal.aborted||current.memberId!==a.memberId||current.aclRevision!==a.aclRevision)fail('HT_AUTHORITY_CHANGED',409);
      // Upstream diagnostics can contain host paths and provider text. Return an
      // allowlisted receipt, never raw stdout/stderr or environment values.
      if(!result.ok)fail(result.error==='CANCELLED'?'HT_CANCELLED':'HT_TEAMCLI_FAILED',409);
      return {ok:true,teamId,action,backend:result.backend,resources:snapshot(t.stage,teamId)};
    } finally {running.delete(teamId);signal?.removeEventListener('abort',abort);}
  }
  return {dispatch,authorityChanged({teamId}){running.get(teamId)?.abort();if(teamId)relay.authorityChanged({teamId});},async close(){closed=true;relay.close();for(const c of running.values())c.abort();await Promise.allSettled([...pending.values()]);await Promise.all([...teams.values()].map(t=>t.market.close()));}};
}
module.exports={createTeamSpaceHost,snapshot};
