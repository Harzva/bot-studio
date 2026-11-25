'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const agents=require('../src/agents');
const {AgentRuntime}=require('../src/agent-runtime');
const {createNativeSettingsTools,nativeSettingsSessionIdentity}=require('../src/native-settings-tools');
const {createNativeAppObservationTools}=require('../src/app-observation-tools');
function temp(t){const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'native-mcp-composition-')));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
const servers=()=>['openbot_settings','app_observation'].map((name,i)=>({name,command:process.execPath,args:['/owned/'+name],env:[{name:'OWNED_SECRET',value:'private-test-bridge-'+i}]}));
// Codex itself is App Server only; the TOML `-c mcp_servers.*` argv format is exercised through an approved codex-cli adapter.
let adapterSequence=0;
for(const id of ['codex-cli adapter','claude'])test(id+' real CLI receives both exact MCP configs and emits no secrets in results/status',async t=>{
 const toml=id!=='claude';
 const dir=temp(t),file=path.join(dir,'argv.json'),script=path.join(dir,'owned.js');
 fs.writeFileSync(script,`const fs=require('fs');let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(file)},JSON.stringify(process.argv.slice(2)));console.log(JSON.stringify(${JSON.stringify(toml?{type:'item.completed',item:{type:'agent_message',text:'owned completed'}}:{type:'result',result:'owned completed'})}));});`);
 const messages=[],mcpServers=servers();
 const spec=toml?agents.registerAdapter({schema:'openbot.agent-adapter',version:1,id:'owned-toml-composition-'+(++adapterSequence),name:'owned',command:'owned-toml-fixture',transports:{cli:{args:[script],prompt:'stdin',output:'events'}},capabilities:{mcp:'codex-cli'}}):{id,name:'owned',bin:process.execPath,cli:{args:[script],stdin:true}};
 const out=await agents.runAgent({spec,bin:process.execPath,cwd:dir,prompt:'owned',mcpServers,onStatus:x=>messages.push(x),onProtocolEvidence:x=>messages.push(x)});
 const argv=JSON.parse(fs.readFileSync(file));
 if(toml)for(const s of mcpServers)assert(argv.some(x=>x.startsWith('mcp_servers.'+s.name+'=')&&x.includes(s.command)&&x.includes(s.args[0])&&x.includes(s.env[0].value)));
 else {const config=JSON.parse(argv[argv.indexOf('--mcp-config')+1]);assert.deepEqual(Object.keys(config.mcpServers),mcpServers.map(s=>s.name));for(const s of mcpServers)assert.equal(config.mcpServers[s.name].env.OWNED_SECRET,s.env[0].value);}
 for(const s of mcpServers){assert(!JSON.stringify(out).includes(s.env[0].value));assert(!JSON.stringify(messages).includes(s.env[0].value));}
});
test('unsupported CLI still rejects any MCP bridge before spawning',async()=>{
 let started=false;await assert.rejects(agents.runAgent({spec:{id:'unsupported',name:'owned',bin:process.execPath,cli:{args:[],stdin:true}},prompt:'owned',cwd:os.tmpdir(),mcpServers:servers(),spawn:()=>{started=true;}}),{code:'AGENT_MCP_UNSUPPORTED'});assert.equal(started,false);
});
async function bridges(t,{scope={permissionRevision:1},observe=true,signal,guard=()=>{}}={}){
 const settings=await createNativeSettingsTools({botId:'owned',nodePath:process.execPath,signal,guard,getDeps:()=>({}),sessionScope:scope});t.after(()=>settings.close());
 const observation=observe?await createNativeAppObservationTools({botId:'owned',nodePath:process.execPath,signal,guard,observe:async()=>({ok:true})}):null;if(observation)t.after(()=>observation.close());
 return {settings,observation,options:{mcpServers:[...settings.mcpServers,...(observation?.mcpServers||[])],nativeSettingsSessionIdentity:settings.sessionIdentity,...(observation?{appObservationSessionIdentity:observation.sessionIdentity}:{})},async close(){await settings.close();await observation?.close();}};
}
for(const observe of [false,true])test('fresh '+(observe?'dual':'settings-only')+' guarded transports reload the existing ACP session and isolate permission/config/path changes',async t=>{
 const dir=temp(t),clients=[],loaded=[];let next=0;
 class Fake {constructor(o){this.options=o;this.onUpdate=o.onUpdate;clients.push(this);}async start(){this.started=true;}async initialize(){return {agentCapabilities:{loadSession:true}};}async newSession(){return 'session-'+(++next);}async loadSession(id){loaded.push(id);return id;}async configureModel(){}async prompt(){this.onUpdate({text:'owned fixture'});return {};}cancel(){}async close(){this.closed=true;}}
 const runtime=new AgentRuntime({dir,AcpClient:Fake});t.after(()=>runtime.closeAll());
 const base={sessionKey:'desktop:owned',botId:'owned',spec:{id:'owned',name:'owned',bin:process.execPath,acp:{args:['fixture']}},transport:'acp',prompt:'owned',cwd:dir};
 const first=await bridges(t,{observe});const a=await runtime.run({...base,...first.options});const provider=runtime.status(base.sessionKey).provider;await first.close();
 const second=await bridges(t,{observe});const b=await runtime.run({...base,...second.options});
 assert.equal(b.sessionId,a.sessionId);assert.equal(b.sessionMode,'loaded');assert.equal(runtime.status(base.sessionKey).provider,provider);assert.deepEqual(loaded,[a.sessionId]);assert(clients[0].closed);assert.deepEqual(clients[1].options.mcpServers,second.options.mcpServers);
 const index=fs.readFileSync(runtime.file,'utf8');for(const s of second.options.mcpServers)for(const e of s.env)if(e.value.length>8)assert(!index.includes(e.value));
 await second.close();const permission=await bridges(t,{observe,scope:{permissionRevision:2}});const c=await runtime.run({...base,...permission.options});assert.notEqual(c.sessionId,a.sessionId);assert.equal(c.sessionMode,'new');await permission.close();
 const config=await bridges(t,{observe,scope:{permissionRevision:2}});const d=await runtime.run({...base,spec:{...base.spec,acp:{args:['changed']}},...config.options});assert.notEqual(d.sessionId,c.sessionId);assert.equal(d.sessionMode,'new');await config.close();
 const cwd=path.join(dir,'other');fs.mkdirSync(cwd);const location=await bridges(t,{observe,scope:{permissionRevision:2}});const e=await runtime.run({...base,cwd,...location.options});assert.equal(e.sessionMode,'new');assert.notEqual(e.sessionId,a.sessionId);
});
test('settings stable identity is branded, exact, guarded and revoked by close/abort before ACP startup',async t=>{
 const dir=temp(t);let clients=0,allowed=true;const controller=new AbortController();const lease=await bridges(t,{observe:false,signal:controller.signal,guard:()=>{if(!allowed)throw Object.assign(Error('revoked'),{code:'HOST_DENIED'});}});
 const runtime=new AgentRuntime({dir,AcpClient:class {constructor(){clients++;}}});t.after(()=>runtime.closeAll());const base={sessionKey:'owned',spec:{id:'owned',name:'owned',bin:process.execPath,acp:{args:[]}},transport:'acp',prompt:'owned',cwd:dir};
 await assert.rejects(runtime.run({...base,...lease.options,nativeSettingsSessionIdentity:{kind:'native-settings-session'}}),{code:'SETTINGS_SESSION_AUTHORITY_REQUIRED'});
 const tampered=structuredClone(lease.options.mcpServers);tampered[0].args.push('forged');await assert.rejects(runtime.run({...base,...lease.options,mcpServers:tampered}),{code:'SETTINGS_SESSION_AUTHORITY_REQUIRED'});
 allowed=false;await assert.rejects(runtime.run({...base,...lease.options}),{code:'HOST_DENIED'});allowed=true;controller.abort();await assert.rejects(runtime.run({...base,...lease.options}),{code:'SETTINGS_SESSION_AUTHORITY_REQUIRED'});assert.equal(clients,0);
 const other=await bridges(t,{observe:false});assert(nativeSettingsSessionIdentity(other.settings.sessionIdentity,other.settings.mcpServers));await other.close();assert.throws(()=>nativeSettingsSessionIdentity(other.settings.sessionIdentity,other.settings.mcpServers),{code:'SETTINGS_SESSION_AUTHORITY_REQUIRED'});
});
