'use strict';
// Private Bot operations execute in the employee's local process. The request
// function contacts the company only for identity and explicitly shared assets.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {openTeamBotMarket,ACTIONS,PERMISSIONS}=require('./team-bot-market');
const hash=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail=(code)=>{throw Object.assign(new Error(code),{code});};
const PUBLIC_FIELDS=['name','persona','skills','knowledge','requiredPermissions'];
function createTeamLocalBots({dir,request,runText,getEpoch=()=>0}) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const root=fs.realpathSync(dir),stores=new Map(),pending=new Map();let closed=false;
  const deviceSeed=crypto.randomBytes(24).toString('hex');
  const runs=new Map();
  const cancel=()=>{for(const controller of runs.values())controller.abort();};
  function safe(folder){const st=fs.lstatSync(folder);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||st.mode&0o077||fs.realpathSync(folder)!==folder)fail('HT_UNSAFE_STORE');}
  safe(root);if(fs.lstatSync(dir).isSymbolicLink())fail('HT_UNSAFE_STORE');
  async function authority(teamId){
    if(closed)fail('HT_CLOSED');
    const state=await request('state',{}),team=state.teams.find(t=>t.id===teamId),member=state.members.find(m=>m.teamId===teamId&&m.accountId===state.account.id);
    if(!team||!member)fail('HT_FORBIDDEN');
    return {teamId,accountId:state.account.id,memberId:member.id,botId:member.botId,role:member.role,aclRevision:team.aclRevision};
  }
  async function local(a){
    const key=hash([a.teamId,a.memberId]),folder=path.join(root,key);safe(root);
    if(stores.has(key)){safe(folder);return stores.get(key);}
    if(pending.has(key))return pending.get(key);
    const promise=(async()=>{try{fs.mkdirSync(folder,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}safe(folder);const store=await openTeamBotMarket({dir:folder,teamId:a.teamId,mode:'local'});stores.set(key,store);return store;})().finally(()=>pending.delete(key));
    pending.set(key,promise);return promise;
  }
  async function current(a,epoch){if(getEpoch()!==epoch)fail('HT_CANCELLED');const b=await authority(a.teamId);if(getEpoch()!==epoch)fail('HT_CANCELLED');if(b.memberId!==a.memberId||b.accountId!==a.accountId||b.aclRevision!==a.aclRevision)fail('HT_AUTHORITY_CHANGED');return b;}
  async function handle({teamId,action,input={}}){
    if(!input||Object.getPrototypeOf(input)!==Object.prototype)fail('HT_INVALID_INPUT');
    const epoch=getEpoch(),a=await authority(teamId),store=await local(a);await current(a,epoch);
    const shared=(action,input)=>request('teamResources',{teamId,action,input});
    if(action==='catalog')return {ok:true,teamId,avatar:{kind:'avatar',teamId,memberId:a.memberId,classId:'avatar_class_'+hash([teamId,a.memberId]).slice(0,32),botId:a.botId,brainInstanceId:'brain_'+hash([teamId,a.memberId,a.botId]).slice(0,32)},bots:store.catalogBots(a),permissionCatalog:PERMISSIONS,runtimeCapabilities:[]};
    if(action==='runBot'){
      if(Object.keys(input).some(k=>!['botId','text'].includes(k))||typeof input.text!=='string'||!input.text.trim()||input.text.length>8000)fail('HT_INVALID_INPUT');
      const bot=store.dispatch(a,{action:'getBot',botId:input.botId}).bot;
      if(bot.ownerMemberId!==a.memberId)fail('HT_FORBIDDEN');
      if(typeof runText!=='function')fail('HT_EXECUTOR_UNAVAILABLE');
      const key=hash([teamId,a.memberId,bot.id]);if(runs.has(key))fail('HT_BOT_BUSY');
      const controller=new AbortController();runs.set(key,controller);
      try{
        const context=[{role:'system',content:'This is a local text-only Bot. No tools, filesystem, network browsing, or credentials are available. Use only the supplied material. Bot configuration: '+JSON.stringify({persona:bot.persona,skills:bot.skills,knowledge:bot.knowledge})},{role:'user',content:input.text}];
        const text=await runText({teamId,memberId:a.memberId,botId:bot.id,context,signal:controller.signal});
        await current(a,epoch);if(controller.signal.aborted||store.dispatch(a,{action:'getBot',botId:bot.id}).bot.revision!==bot.revision)fail('HT_CANCELLED');
        if(typeof text!=='string'||text.length>32000)fail('HT_AI_RESULT_INVALID');
        return {ok:true,teamId,botId:bot.id,revision:bot.revision,text,runtimeCapabilities:[]};
      }finally{runs.delete(key);}
    }
    if(action==='publishTemplate'){
      const bot=store.dispatch(a,{action:'getBot',botId:input.botId}).bot;
      if(bot.revision!==input.expectedRevision)fail('HT_STALE_REVISION');
      // Exactly what the user reviewed, never an automatic Bot/profile export.
      if(!input.fields||PUBLIC_FIELDS.some(k=>!Object.hasOwn(input.fields,k))||Object.keys(input.fields).some(k=>!PUBLIC_FIELDS.includes(k)))fail('HT_INVALID_INPUT');
      const {botId,...published}=input; // Local IDs stay local, too.
      const result=await shared(action,published);await current(a,epoch);return result;
    }
    if(action==='instantiateTemplate'){
      if(Object.keys(input).some(k=>!['templateId','version','name','operationId'].includes(k))||!Number.isSafeInteger(input.version))fail('HT_INVALID_INPUT');
      const result=await shared('getTemplate',{templateId:input.templateId,version:input.version});await current(a,epoch);
      return store.instantiateSnapshot(a,{template:result.template,operationId:input.operationId,...(input.name!==undefined?{name:input.name}:{})});
    }
    if(action==='applyResource'){
      if(Object.keys(input).some(k=>!['botId','expectedRevision','resourceId','digest','sha256','operationId'].includes(k)))fail('HT_INVALID_INPUT');
      const view=await shared('previewResources',{});await current(a,epoch);
      const entry=view.entries.find(e=>e.id===input.resourceId);
      if(view.teamId!==teamId||view.digest!==input.digest||!entry||entry.sha256!==input.sha256)fail('HT_RESOURCE_STALE');
      const bot=store.dispatch(a,{action:'getBot',botId:input.botId}).bot;
      const skill=entry.kind==='skills',key=skill?'skills':'knowledge';
      if(skill&&entry.content.length>2000)fail('HT_RESOURCE_TOO_LARGE');
      const row=skill?{id:entry.id,name:path.basename(path.dirname(entry.path)),description:entry.content}:{id:entry.id,title:path.basename(entry.path),content:entry.content};
      return store.dispatch(a,{action:'updateBot',botId:bot.id,expectedRevision:input.expectedRevision,patch:{[key]:[...bot[key].filter(r=>r.id!==entry.id),row]},operationId:input.operationId});
    }
    if(ACTIONS.includes(action)&&!['listTemplates','getTemplate'].includes(action))return store.dispatch(a,{...input,action});
    const result=await shared(action,input);await current(a,epoch);return result;
  }
  async function serveReads({teamId}={}){
    const epoch=getEpoch(),state=await request('state',{});
    for(const team of state.teams.filter(t=>teamId===undefined||t.id===teamId)){
      const a=await authority(team.id),store=await local(a),deviceId='device_'+hash([deviceSeed,a.teamId,a.memberId]).slice(0,32);
      await current(a,epoch);
      const shared=(action,input)=>request('teamResources',{teamId:a.teamId,action,input});
      await shared('registerBotDevice',{deviceId});
      const {read}=await shared('claimBotRead',{deviceId});if(!read)continue;
      await current(a,epoch);
      let bots,error;
      try{bots=read.botId?[store.dispatch(a,{action:'getBot',botId:read.botId}).bot]:store.catalogBots(a);if(Buffer.byteLength(JSON.stringify(bots))>60000)error='HT_PROFILE_TOO_LARGE';}
      catch(cause){if(cause.code!=='HT_NOT_FOUND')throw cause;error='HT_NOT_FOUND';}
      await shared('completeBotRead',{deviceId,readId:read.readId,nonce:read.nonce,...(error?{error}:{bots})});
    }
  }
  return {handle,serveReads,cancel,async close(){closed=true;cancel();await Promise.allSettled([...pending.values()]);await Promise.all([...stores.values()].map(s=>s.close()));}};
}
module.exports={createTeamLocalBots};
