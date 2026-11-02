'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { detectAgentSelections } = require('../src/discovery-agent-selection');
const { LocalDiscoveryHost } = require('../src/local-discovery-host');
const scope = {spaceId:'personal',scopeRevision:1};
function fixture(t, runtimes = ['codex']) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'openbot-import-select-')));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const agentHomes = runtimes.map(runtime=>({runtime,path:path.join(base,runtime)}));
  for (const home of agentHomes) { fs.mkdirSync(home.path); fs.writeFileSync(path.join(home.path,'auth.json'),'PRIVATE_CREDENTIAL'); }
  const root = path.join(base,'project'); fs.mkdirSync(root); fs.writeFileSync(path.join(root,'package.json'),'{"name":"owned-project"}');
  const calls=[];
  const deps={dir:path.join(base,'state'),authorize:()=>true,getBots:()=>[],agentHomes,
    scanner:async options=>{calls.push(options);return require('../src/local-discovery').scanLocalDiscovery(options);}};
  return {base,root,agentHomes,calls,deps,host:new LocalDiscoveryHost(deps)};
}
test('Codex alone is selected by default; missing agents are disabled without exposing paths or secrets',t=>{
  const state=fixture(t).host.state(scope);
  assert.deepEqual(state.selectedAgentIds,['codex']);
  assert.equal(state.agentOptions.find(row=>row.id==='codex').status,'detected');
  assert(state.agentOptions.filter(row=>row.id!=='codex').every(row=>!row.available&&row.status==='missing'));
  assert.doesNotMatch(JSON.stringify(state),/PRIVATE_CREDENTIAL|auth\.json|homes|openbot-import-select/);
});
test('five detected agents can be narrowed to one, persisted and passed to the real scanner',async t=>{
  const f=fixture(t,['codex','kimi','claude','workbuddy','gemini']);
  assert.equal(f.host.state(scope).agentOptions.filter(row=>row.available).length,5);
  f.host.selectAgents(scope,['kimi']);await f.host.chooseRoots(scope,[f.root]);f.host.scan(scope,['kimi']);await f.host.job;
  assert.deepEqual(f.calls[0].agentHomes,[f.agentHomes[1]]);
  assert(f.host.state(scope).inventory.agentSources.every(row=>row.runtime==='kimi'));
  assert.deepEqual(new LocalDiscoveryHost(f.deps).state(scope).selectedAgentIds,['kimi']);
});
test('Codex configuration and skills are inventoried without copying credentials or raw instructions',async t=>{
  const f=fixture(t),home=f.agentHomes[0].path;
  fs.writeFileSync(path.join(home,'config.toml'),'model="owned-model"\napi_key="PRIVATE_CONFIG_KEY"');
  fs.mkdirSync(path.join(home,'skills','owned-skill'),{recursive:true});
  fs.writeFileSync(path.join(home,'skills','owned-skill','SKILL.md'),'PRIVATE_SKILL_BODY');
  await f.host.chooseRoots(scope,[f.root]);f.host.scan(scope,['codex']);await f.host.job;
  const state=f.host.state(scope);assert.equal(state.status,'scanned');assert.equal(state.inventory.agentSources[0].runtime,'codex');
  assert(state.inventory.skills.some(row=>row.name==='owned-skill'));
  assert.doesNotMatch(JSON.stringify(state.inventory),/PRIVATE_CONFIG_KEY|PRIVATE_CREDENTIAL|PRIVATE_SKILL_BODY/);
});
test('invalid selections fail before mutating existing results; a valid change invalidates the old proposal',async t=>{
  const f=fixture(t,['codex','kimi']);await f.host.chooseRoots(scope,[f.root]);f.host.scan(scope,['codex']);await f.host.job;
  const original=structuredClone(f.host.data);
  for(const ids of [['claude'],['invented'],['codex','codex'],[f.agentHomes[0].path],null]){
    assert.throws(()=>f.host.selectAgents(scope,ids),e=>/^DISCOVERY_AGENT_/.test(e.code));
    assert.throws(()=>f.host.scan(scope,ids),e=>/^DISCOVERY_AGENT_/.test(e.code));
    assert.deepEqual(f.host.data,original);
  }
  f.host.data.proposal={old:'proposal'};f.host.data.profileId='old-profile';
  const state=f.host.selectAgents(scope,['kimi']);assert.equal(state.status,'idle');assert.equal(state.inventory,null);assert.equal(state.proposal,null);assert.equal(state.profileId,undefined);
});
test('removed or symlinked sources cannot silently fall back; disappearance before async scan is rechecked',async t=>{
  const f=fixture(t,['codex','kimi']);await f.host.chooseRoots(scope,[f.root]);f.host.scan(scope,['codex']);
  fs.renameSync(f.agentHomes[0].path,path.join(f.base,'moved-codex'));await f.host.job;
  assert.equal(f.host.state(scope).error.code,'DISCOVERY_AGENT_UNAVAILABLE');assert.equal(f.calls.length,0);
  fs.symlinkSync(path.join(f.base,'moved-codex'),f.agentHomes[0].path);
  assert.equal(f.host.state(scope).agentOptions.find(row=>row.id==='codex').status,'unreadable');
  assert.throws(()=>f.host.selectAgents(scope,['codex']),e=>e.code==='DISCOVERY_AGENT_UNAVAILABLE');
});
test('selection freezes during work and pending initialization; empty selection scans project folders only',async t=>{
  const f=fixture(t);await f.host.chooseRoots(scope,[f.root]);f.host.scan(scope,[]);
  assert.throws(()=>f.host.selectAgents(scope,['codex']),e=>e.code==='DISCOVERY_BUSY');await f.host.job;
  assert.deepEqual(f.calls[0].agentHomes,[]);assert.deepEqual(f.host.state(scope).selectedAgentIds,[]);
  f.host.data.applyStarted=true;f.host.data.application={status:'partial'};
  assert.throws(()=>f.host.selectAgents(scope,['codex']),e=>e.code==='DISCOVERY_APPLY_PENDING');
});
test('multiple Codex homes share one checkbox while preserving the selected homes',t=>{
  const f=fixture(t),second=path.join(f.base,'codex-account');fs.mkdirSync(second);
  const rows=detectAgentSelections([...f.agentHomes,{runtime:'codex',path:second}]);
  assert.equal(rows.filter(row=>row.id==='codex').length,1);assert.equal(rows.find(row=>row.id==='codex').homes.length,2);
});
