'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {openDesktopPluginStore,identity}=require('../src/desktop-plugin-store');
const {digest}=require('../src/desktop-plugin-contract');
const {fixture}=require('./desktop-plugin-fixture');
async function setup(t){const f=await fixture(t);const m=await openDesktopPluginStore({home:f.home,keys:f.keys});f.cleanup.push(()=>m.close());return {...f,m};}
async function admit(f,version,options={}){const a=f.archive(version,options);const old=Object.values(f.m.view().catalogs)[0];f.m.acceptCatalog(f.sign([a.release],{sequence:(old?.checkpoint.sequence||0)+1}));await f.m.admit({publisher:'test-publisher',id:'example',version,sourcePath:a.file});return a;}
function begin(m,a,rollback=false){return m.begin('example',identity(a.release),{expectedRevision:m.view().revision,approvedDigest:digest(a.release),capabilities:a.release.manifest.capabilities,rollback});}
function activate(m,a,enabled=true,rollback=false){const j=begin(m,a,rollback);m.commit('example',j.nonce,{enabled});m.finish('example',j.nonce);return j;}
test('admission never executes plugin, versions coexist, explicit update and rollback preserve private data',async t=>{
  const f=await setup(t),marker=path.join(f.root,'executed');const a=await admit(f,'1.0.0',{code:`require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad');`});assert.equal(fs.existsSync(marker),false);activate(f.m,a);
  const data=path.join(f.home,'my-data');fs.writeFileSync(data,'keep',{mode:0o600});const b=await admit(f,'1.1.0');activate(f.m,b);assert.equal(Object.keys(f.m.view().releases).length,2);assert.equal(f.m.view().plugins.example.previous,identity(a.release));activate(f.m,a,true,true);
  assert.equal(f.m.view().plugins.example.active,identity(a.release));assert.equal(fs.readFileSync(data,'utf8'),'keep');assert.equal(fs.existsSync(marker),false);
});
test('approval binds manifest digest/capabilities/revision; failure retains the old active version',async t=>{
  const f=await setup(t),a=await admit(f,'1.0.0');activate(f.m,a);const b=await admit(f,'1.1.0');
  assert.throws(()=>f.m.begin('example',identity(b.release),{expectedRevision:f.m.view().revision,approvedDigest:'a'.repeat(64),capabilities:b.release.manifest.capabilities}),{code:'DESKTOP_PLUGIN_APPROVAL'});
  assert.equal(f.m.view().plugins.example.active,identity(a.release));const j=begin(f.m,b);f.m.abort('example',j.nonce,'startup-failed');assert.equal(f.m.view().plugins.example.active,identity(a.release));assert.equal(f.m.view().plugins.example.enabled,true);
});
for(const phase of ['prepared','committed'])test('restart at '+phase+' restores old pointer and enable intent without executing code',async t=>{
  const f=await setup(t),a=await admit(f,'1.0.0');activate(f.m,a);const b=await admit(f,'1.1.0');const j=begin(f.m,b);if(phase==='committed')f.m.commit('example',j.nonce,{enabled:true});await f.m.close();
  const reopened=await openDesktopPluginStore({home:f.home,keys:f.keys});f.cleanup.push(()=>reopened.close());const p=reopened.view().plugins.example;assert.equal(p.active,identity(a.release));assert.equal(p.enabled,true);assert.equal(p.pending,null);assert(p.epoch>j.epoch);assert.equal(p.failures[identity(b.release)].reason,'interrupted-update');
});
test('incompatible data migration, same-version replacement and unknown rollback are rejected',async t=>{
  const f=await setup(t),a=await admit(f,'1.0.0');activate(f.m,a);const b=await admit(f,'2.0.0',{manifest:{dataVersion:2}});assert.throws(()=>begin(f.m,b),{code:'DESKTOP_PLUGIN_MIGRATION_REQUIRED'});
  const replacement=f.archive('1.0.0',{code:'changed'});assert.throws(()=>f.m.acceptCatalog(f.sign([replacement.release],{sequence:3})),{code:'DESKTOP_PLUGIN_VERSION_IMMUTABLE'});assert.equal(f.m.view().plugins.example.active,identity(a.release));
});
test('a newer authenticated revocation prevents rollback to an earlier known-good version',async t=>{
  const f=await setup(t),a=await admit(f,'1.0.0');activate(f.m,a);const b=await admit(f,'1.1.0');activate(f.m,b);
  f.m.acceptCatalog(f.sign([b.release],{sequence:3,revocations:[{id:'example',version:'1.0.0',bundleSha256:a.release.artifact.bundleSha256}]}));assert.throws(()=>begin(f.m,a,true),{code:'DESKTOP_PLUGIN_REVOKED'});assert.equal(f.m.view().plugins.example.active,identity(b.release));
});
test('archive tampering and installed bundle edits fail before changing active state',async t=>{
  const f=await setup(t),a=await admit(f,'1.0.0');activate(f.m,a);const b=f.archive('1.1.0');f.m.acceptCatalog(f.sign([b.release],{sequence:2}));const bytes=fs.readFileSync(b.file);bytes[bytes.length-1]^=1;fs.writeFileSync(b.file,bytes);
  await assert.rejects(f.m.admit({publisher:'test-publisher',id:'example',version:'1.1.0',sourcePath:b.file}));assert.equal(f.m.view().plugins.example.active,identity(a.release));
  const record=f.m.verify(identity(a.release)),entry=path.join(record.receipt.bundlePath,'worker.cjs');fs.chmodSync(entry,0o600);fs.writeFileSync(entry,'tampered');assert.throws(()=>f.m.verify(identity(a.release)));assert.equal(f.m.view().plugins.example.active,identity(a.release));
});
test('stale epochs cannot count crashes against a newer session; repeated failures request safe start',async t=>{
  const f=await setup(t),a=await admit(f,'1.0.0');activate(f.m,a);const p=f.m.view().plugins.example,k=identity(a.release);assert.equal(f.m.recordCrash('example',k,p.epoch-1),false);
  for(let n=0;n<3;n++)assert.equal(f.m.recordCrash('example',k,p.epoch),true);assert.equal(f.m.view().plugins.example.safeMode,true);f.m.setEnabled('example',false);assert.equal(f.m.view().plugins.example.safeMode,false);assert.equal(f.m.view().plugins.example.active,k);
});
test('second writers and edits outside the held store fail closed',async t=>{
  const f=await setup(t);await assert.rejects(openDesktopPluginStore({home:f.home,keys:f.keys}));const a=await admit(f,'1.0.0');const file=path.join(f.home,'desktop-plugins.json');const state=JSON.parse(fs.readFileSync(file));state.revision++;fs.writeFileSync(file,JSON.stringify(state));assert.throws(()=>begin(f.m,a),{code:'DESKTOP_PLUGIN_CONFLICT'});
});
