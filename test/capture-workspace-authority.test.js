'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const agents=require('../src/agents');
const {AgentWorkspaceService}=require('../src/agent-workspace-service');
const {createWorkspaceSettingsAuthority}=require('../src/agent-workspace-binding');
const {createAppObservationAuthority,assertAppObservationAuthority,createNativeAppObservationTools,appObservationSessionIdentity}=require('../src/app-observation-tools');
function fixture(){
 const host={id:'bot',agent:{id:'codex',transport:'cli'},executionLocation:'local',toolsEnabled:false,workspaceBinding:{workspaceId:'aw_test',botId:'bot',agentInstanceId:'agent_'+'a'.repeat(24)}};
 const target={binding:{agentId:'codex',transport:'cli'},model:''};
 const service={_bound:()=>({host,bot:target})},controller=new AbortController();
 const server=name=>({name,command:process.execPath,args:['/owned/proxy'],env:[]});
 const settings=[server('openbot_settings')],observation=[server('app_observation')];
 const settingsLease=createWorkspaceSettingsAuthority({bot:host,mcpServers:settings,signal:controller.signal,guard:()=>true});
 const observationLease=createAppObservationAuthority({bot:host,mcpServers:observation,signal:controller.signal,guard:()=>true});
 const check=request=>AgentWorkspaceService.prototype.validateNative.call(service,'bot',request);
 return {host,settings,observation,settingsLease,observationLease,controller,check};
}
test('workspace accepts settings only, observation only, and their independently leased exact union',()=>{
 const f=fixture();assert(f.check({mcpServers:f.settings,workspaceSettingsAuthority:f.settingsLease}));
 assert(f.check({mcpServers:f.observation,workspaceAppObservationAuthority:f.observationLease}));
 assert(f.check({mcpServers:[...f.settings,...f.observation],workspaceSettingsAuthority:f.settingsLease,workspaceAppObservationAuthority:f.observationLease}));
});
test('workspace rejects duplicated, unknown, forged, swapped or altered bridge authority',()=>{
 const f=fixture(),mcpServers=[...f.settings,...f.observation];
 for(const servers of [[...f.settings,...f.settings],[{...f.settings[0],name:'untrusted'}],[...mcpServers,f.settings[0]]])assert.throws(()=>f.check({mcpServers:servers,workspaceSettingsAuthority:f.settingsLease,workspaceAppObservationAuthority:f.observationLease}));
 for(const extra of [{},{workspaceSettingsAuthority:{}},{workspaceSettingsAuthority:f.observationLease,workspaceAppObservationAuthority:f.settingsLease},{workspaceSettingsAuthority:f.settingsLease,workspaceAppObservationAuthority:{} }])assert.throws(()=>f.check({mcpServers,...extra}));
 assert.throws(()=>f.check({mcpServers:[...f.settings,{...f.observation[0],args:['/swapped']}],workspaceSettingsAuthority:f.settingsLease,workspaceAppObservationAuthority:f.observationLease}));
 f.controller.abort();assert.throws(()=>f.check({mcpServers,workspaceSettingsAuthority:f.settingsLease,workspaceAppObservationAuthority:f.observationLease}));
});
test('closing the actual observation bridge invalidates both its lease and stable runtime identity',async()=>{
 const f=fixture(),bridge=await createNativeAppObservationTools({botId:f.host.id,nodePath:process.execPath,guard:()=>true,observe:()=>({}),signal:f.controller.signal});
 const lease=createAppObservationAuthority({bot:f.host,mcpServers:bridge.mcpServers,signal:bridge.authoritySignal,guard:()=>true});
 assert(appObservationSessionIdentity(bridge.sessionIdentity,agents.normalizeMcpServers(bridge.mcpServers)));
 await bridge.close();
 assert.throws(()=>assertAppObservationAuthority(f.host,lease,{mcpServers:bridge.mcpServers}),{code:'APP_OBSERVATION_AUTHORITY_REQUIRED'});
 assert.throws(()=>appObservationSessionIdentity(bridge.sessionIdentity,agents.normalizeMcpServers(bridge.mcpServers)),{code:'APP_OBSERVATION_AUTHORITY_REQUIRED'});
});
