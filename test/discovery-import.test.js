'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { LocalDiscoveryHost } = require('../src/local-discovery-host');
const { scanLocalDiscovery } = require('../src/local-discovery');
const { parseDiscoveryImport, readDiscoveryImport } = require('../src/discovery-import');
const scope = { spaceId:'personal', scopeRevision:1 };
async function fixture(t) {
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'meta-import-'));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const root=path.join(base,'project'); await fs.mkdir(root); await fs.writeFile(path.join(root,'package.json'),'{"name":"Project"}');
  const inventory=await scanLocalDiscovery({roots:[root]}); const project=inventory.projects[0];
  const proposal={schemaVersion:'openbot.discovery-recommendations/1',workspaces:[{id:'workspace',name:'Business',projectIds:[project.id],botIds:['draft'],evidenceRefs:project.evidenceRefs,reason:'Observed project'}],bots:[{id:'draft',name:'Engineer',role:'Delivery',action:'create',projectIds:[project.id],skillIds:[],evidenceRefs:project.evidenceRefs,reason:'Delivery role'}],skills:[],continuity:[]};
  const document={schemaVersion:'openbot.meta-profile-export/1',roots:[{path:root,dev:'forged',ino:'forged'}],inventory,proposal,profileId:'FORGED',application:{status:'complete'}};
  let scans=0, applications=0;
  const deps={dir:path.join(base,'state'),authorize:s=>s.spaceId==='personal'&&s.scopeRevision===1,getBots:()=>[],analyze:async()=>{throw Error('Import must not call a model');},scanner:args=>{scans++;return scanLocalDiscovery(args);},apply:async input=>{applications++;return {status:'complete',profileId:input.profileId,spaces:[{id:'created_once'}]};}};
  const host=new LocalDiscoveryHost(deps);
  const load=async (h=host,doc=document)=>{await h.importProfile(scope,parseDiscoveryImport(doc));await h.job;return h.state(scope);};
  return {base,root,inventory,proposal,document,host,deps,load,counts:()=>({scans,applications})};
}
test('imports fresh filesystem evidence, ignores foreign authority, and applies only explicitly',async t=>{
  const f=await fixture(t); f.document.inventory.projects[0].name='Reviewed business name';
  f.document.inventory.projects[0].canonicalPath='/forged/path';
  const state=await f.load(); assert.equal(state.status,'ready');assert.match(state.profileId,/^import_/);assert.equal(state.application,null);assert.equal(state.inventory.projects[0].canonicalPath,await fs.realpath(f.root));assert.equal(state.inventory.projects[0].name,'Reviewed business name');assert.equal(f.counts().applications,0);
  f.host.apply(scope,state.proposal);await f.host.job;assert.equal(f.host.state(scope).status,'applied');assert.equal(f.counts().applications,1);
});
test('restart and reimport after another selection return the original complete receipt without rescanning or creating',async t=>{
  const f=await fixture(t);const state=await f.load();f.host.apply(scope,state.proposal);await f.host.job;
  const before=f.host.state(scope);await f.host.chooseRoots(scope,[f.root]);
  const restarted=new LocalDiscoveryHost(f.deps);const after=await f.load(restarted);
  assert.equal(after.status,'applied');assert.equal(after.profileId,before.profileId);assert.deepEqual(after.inventory,before.inventory);assert.deepEqual(after.application,before.application);assert.deepEqual(f.counts(),{scans:1,applications:1});
});
test('unknown references and removed local projects fail before any initialization',async t=>{
  const f=await fixture(t);f.document.proposal.workspaces[0].projectIds=['invented'];const state=await f.load();assert.equal(state.status,'failed');assert.equal(state.error.code,'DISCOVERY_INVALID_IMPORT');assert.equal(state.proposal,null);assert.equal(f.counts().applications,0);
});
test('replaced directories cannot reuse cached trusted evidence',async t=>{
  const f=await fixture(t);await f.load();await fs.rename(f.root,f.root+'-old');await fs.mkdir(f.root);await fs.writeFile(path.join(f.root,'package.json'),'{"name":"Replacement"}');const state=await f.load();assert.equal(state.status,'failed');assert.equal(state.error.code,'DISCOVERY_ROOT_CHANGED');assert.equal(f.counts().applications,0);
});
test('interrupted apply blocks switching imports and recovers the same operation identity',async t=>{
  const f=await fixture(t);const state=await f.load();f.host.applyPlan=async()=>{throw Error('Interrupted');};f.host.apply(scope,state.proposal);await f.host.job;
  await assert.rejects(f.load(),e=>e.code==='DISCOVERY_APPLY_PENDING');
  const restarted=new LocalDiscoveryHost(f.deps);restarted.apply(scope,restarted.state(scope).proposal);await restarted.job;assert.equal(restarted.state(scope).status,'applied');assert.equal(restarted.state(scope).profileId,state.profileId);
});
test('native file reader is bounded and rejects malformed data, symlinks and unsupported schemas',async t=>{
  const f=await fixture(t), file=path.join(f.base,'profile.json');await fs.writeFile(file,JSON.stringify(f.document));assert.equal((await readDiscoveryImport(file)).roots[0],f.root);
  const alias=path.join(f.base,'alias.json');await fs.symlink(file,alias);await assert.rejects(readDiscoveryImport(alias));
  await fs.writeFile(file,'not json');await assert.rejects(readDiscoveryImport(file),e=>e.code==='DISCOVERY_INVALID_IMPORT');
  await fs.truncate(file,16*1024*1024+1);await assert.rejects(readDiscoveryImport(file),e=>e.code==='DISCOVERY_INVALID_IMPORT');
  assert.throws(()=>parseDiscoveryImport({...f.document,schemaVersion:'openbot.discovery-plan/0.1'}));assert.throws(()=>parseDiscoveryImport({...f.document,roots:['relative/path']}));assert.throws(()=>parseDiscoveryImport({...f.document,roots:[f.root,f.root]}));
});
test('a generated export retains apply identity on later import instead of recreating its graph',async t=>{
  const f=await fixture(t);await f.host.chooseRoots(scope,[f.root]);f.host.scan(scope);await f.host.job;
  f.host.model=async()=>JSON.stringify(f.proposal);f.host.analyze(scope);await f.host.job;const state=f.host.state(scope);assert.equal(state.status,'ready');
  const doc=JSON.parse(f.host.export(scope).json);f.host.apply(scope,state.proposal);await f.host.job;await f.host.chooseRoots(scope,[f.root]);const loaded=await f.load(f.host,doc);assert.equal(loaded.status,'applied');assert.equal(loaded.profileId,state.profileId);assert.equal(f.counts().applications,1);
});
test('cancellation and revoked scope cannot publish an import proposal',async t=>{
  const f=await fixture(t);let release, entered;const started=new Promise(resolve=>entered=resolve);const hold=new Promise(resolve=>release=resolve);
  f.host.scanner=async args=>{entered();await hold;return scanLocalDiscovery(args);};await f.host.importProfile(scope,parseDiscoveryImport(f.document));await started;f.host.cancel(scope);release();await f.host.job;assert.equal(f.host.state(scope).status,'cancelled');assert.equal(f.host.state(scope).proposal,null);
});
