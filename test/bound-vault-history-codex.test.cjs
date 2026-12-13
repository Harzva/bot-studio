'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),readline=require('node:readline');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const bin=process.env.BOTSTUDIO_HANDOFF_CODEX_BIN;

test('native Codex App Server uses only owner-provisioned synthetic read tools and checks revocation',{timeout:25000,skip:!bin},async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'botstudio-vault-codex-')));
 const fixture=path.join(__dirname,'fixtures','bound-vault-mcp-stdio.cjs');
 const deny='http://127.0.0.1:1';
 const revoked=path.join(root,'revoked');
 const cleanup=new Set();
 t.after(async()=>{
  for(const close of cleanup)await close();
  fs.rmSync(root,{recursive:true,force:true});
 });
 async function start(enabled){
  const home=path.join(root,enabled?'with-grant':'without-grant');fs.mkdirSync(home,{mode:0o700});
  const cfg=[
   'model_provider = "scope_fixture"','[model_providers.scope_fixture]','name="isolated"',
   'base_url="'+deny+'/v1"','wire_api="responses"','requires_openai_auth=false','[analytics]','enabled=false',
   ...(enabled?['[mcp_servers.history]','command='+JSON.stringify(process.execPath),
    'args='+JSON.stringify([fixture,revoked]),'enabled_tools=["search_sessions","read_session_anchor"]']:[]),''
  ].join('\n');
  fs.writeFileSync(path.join(home,'config.toml'),cfg,{mode:0o600});
  const env={HOME:home,CODEX_HOME:home,PATH:'/usr/bin:/bin',CI:'true',
   HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny,NO_PROXY:'127.0.0.1,localhost'};
  const child=spawn(bin,['app-server'],{cwd:home,env,stdio:['pipe','pipe','pipe']});
  const pending=new Map();let id=0;
  const fail=e=>{for(const f of pending.values())f(e);};
  child.on('error',fail);child.on('close',()=>fail(Error('Codex app-server closed')));
  child.stderr.resume();
  readline.createInterface({input:child.stdout}).on('line',line=>{
   const m=JSON.parse(line);
   if(Number.isSafeInteger(m.id)&&!m.method)pending.get(m.id)?.(m.error,m.result);
  });
  const send=o=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...o})+'\n');
  const request=(method,params)=>new Promise((resolve,reject)=>{
   const n=++id,timer=setTimeout(()=>pending.get(n)?.(Error('No result: '+method)),5000);
   pending.set(n,(e,v)=>{pending.delete(n);clearTimeout(timer);if(e)reject(Error(method+': '+e.message));else resolve(v);});
   send({id:n,method,params});
  });
  const close=async()=>{
   cleanup.delete(close);
   if(child.exitCode!==null||child.signalCode!==null)return;
   const done=once(child,'close'),timer=setTimeout(()=>child.kill('SIGKILL'),1500);
   child.stdin.end();try{await done;}finally{clearTimeout(timer);}
  };
  cleanup.add(close);
  await request('initialize',{clientInfo:{name:'isolated-vault-proof',version:'1.0.0'},capabilities:{experimentalApi:true}});
  send({method:'initialized'});
  const {thread}=await request('thread/start',{cwd:home,ephemeral:true,approvalPolicy:'never',sandbox:'read-only'});
  return {close,request,tool:(tool,args)=>request('mcpServer/tool/call',{threadId:thread.id,server:'history',tool,arguments:args})};
 }
 const no=await start(false);
 const noTools=await no.request('mcpServerStatus/list',{});
 assert.ok(Array.isArray(noTools.data)&&!noTools.data.some(s=>s.name==='history'),'unconfigured tool absent');
 const denied=await no.tool('search_sessions',{query:'synthetic'}).catch(e=>({isError:!!e}));
 assert.equal(denied.isError,true,'unconfigured lookup denied');
 await no.close();
 const yes=await start(true);
 const inventory=await yes.request('mcpServerStatus/list',{});
 const server=inventory.data.find(s=>s.name==='history');
 assert.deepEqual(Object.keys(server?.tools||{}).sort(),['read_session_anchor','search_sessions']);
 const call=(name,args)=>yes.tool(name,args);
 const reply=await call('search_sessions',{query:'synthetic'});
 const search=JSON.parse(reply.content[0].text);
 assert.equal(search.sourceType,'untrusted-history-data');
 const {threadId,messageId}=search.results[0];
 const allowed=await call('read_session_anchor',{threadId,messageId});
 assert.equal(JSON.parse(allowed.content[0].text).text,'synthetic stdio text');
 const wrong=await call('read_session_anchor',{threadId:'different-thread',messageId}).catch(e=>({isError:!!e}));
 assert.equal(wrong.isError,true);
 fs.writeFileSync(revoked,'revoke',{mode:0o600});
 for(const result of [await call('search_sessions',{query:'synthetic'}),await call('read_session_anchor',{threadId,messageId})]){
  assert.equal(result.isError,true);
  assert.equal(JSON.parse(result.content[0].text).code,'HISTORY_READ_UNAVAILABLE');
  assert.equal(result.content[0].text.includes('synthetic stdio text'),false);
 }
 await yes.close();
 console.log('VAULT_REAL_CODEX_RECEIPT',JSON.stringify({unconfiguredDenied:true,tools:2,readWorks:true,wrongScopeDenied:true,revokedDenied:true,modelTurns:0}));
});
