'use strict';
// This suite uses an ephemeral test publisher key and an in-memory network
// replacement. It does not publish or admit a release to the real host.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {fixture}=require('./desktop-plugin-fixture');
const {fingerprintBundle}=require('../vendor/dsh-magpie-openbot/src/bundle-fingerprint');
const {createDesktopPluginManager}=require('../src/desktop-plugin-manager');
const {createDesktopPluginContributions}=require('../src/desktop-plugin-contributions');

async function setup(t,{invalidSignature=false,missingSignature=false}={}){
  const f=await fixture(t),base=path.join(f.root,'openscreen-package'),pkg=path.join(base,'package');
  fs.mkdirSync(base,{mode:0o700});fs.cpSync(path.join(__dirname,'../plugins/openscreen'),pkg,{recursive:true});
  const manifest=JSON.parse(fs.readFileSync(path.join(pkg,'desktop-plugin.json'),'utf8'));
  const packageJSON=JSON.parse(fs.readFileSync(path.join(pkg,'package.json'),'utf8'));
  const archive=path.join(base,'openscreen.tgz');execFileSync('tar',['--format=ustar','-czf',archive,'-C',base,'package']);
  const bytes=fs.readFileSync(archive),url='https://example.org/openscreen.tgz';
  const release={manifest,packageName:packageJSON.name,artifact:{url,bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex'),bundleSha256:fingerprintBundle(pkg).sha256}};
  const key={...f.keys[0],pluginIds:['openscreen']};
  const trust={keys:[key],catalogs:[{publisher:'test-publisher',channel:'stable',url:'https://example.org/catalog.json'}]};
  const catalog=f.sign([release]);if(invalidSignature)catalog.signature=Buffer.alloc(64).toString('base64');if(missingSignature)delete catalog.signature;
  const requests=[];const fetch=async(uri)=>{requests.push(uri);if(uri==='https://example.org/catalog.json')return new Response(JSON.stringify(catalog));if(uri===url)return new Response(bytes);return new Response('missing',{status:404});};
  const seen=[];
  const shape=manifest.contributions.tools[0].input;
  const broker={'openscreen.process':{capability:'openscreen.process',input:shape,output:{type:'object',properties:{id:{type:'string'},state:{type:'string'}},required:['id','state'],additionalProperties:false},invoke:async(input,ctx)=>{ctx.assertCurrent();seen.push({input,scope:ctx.scope,pluginId:ctx.pluginId,contributionId:ctx.contributionId});return {id:'a'.repeat(32),state:'running'};}}};
  const manager=await createDesktopPluginManager({home:f.home,trust,fetch,broker,host:{osVersion:'25.6.0'},processOptions:{startupMs:5000,shutdownMs:1000}});f.cleanup.push(()=>manager.close());
  return {manager,requests,release,seen};
}
const input={mediaHandle:'recording_123',captions:true,annotation:'Demo'};
const request={pluginId:'openscreen',contributionId:'openscreen.process',input};
function workerChildren(){const rows=execFileSync('/bin/ps',['-axo','pid=,ppid=,command='],{encoding:'utf8'}).split('\n');return rows.map(s=>s.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(m=>m&&Number(m[2])===process.pid&&m[3].includes('desktop-plugin-worker.js')).map(m=>Number(m[1]));}

test('test-signed real OpenScreen plugin is downloaded, admitted, enabled and invokes scoped host broker in a child',async t=>{
  const s=await setup(t),m=s.manager;assert.equal(m.status('openscreen').installed,false);
  const p=await m.prepare('openscreen','install',{version:'0.2.0'});assert.equal(m.status('openscreen').installed,false);
  assert.ok(s.requests.includes('https://example.org/catalog.json'));assert.ok(s.requests.includes('https://example.org/openscreen.tgz'));
  await m.commit(p.token);assert.equal(m.status('openscreen').version,'0.2.0');assert.equal(m.status('openscreen').enabled,false);
  await m.commit((await m.prepare('openscreen','enable')).token);assert.equal(m.status('openscreen').enabled,true);
  const children=workerChildren();assert.equal(children.length,1);assert.notEqual(children[0],process.pid);
  const contributions=createDesktopPluginContributions({getService:()=>m.service});
  const out=await contributions.invoke(request,{scope:{botId:'bot-owned'},approve:async details=>{assert.deepEqual(details.capabilities,['openscreen.process']);return true;}});
  assert.deepEqual(out,{id:'a'.repeat(32),state:'running'});assert.equal(s.seen.length,1);assert.deepEqual(s.seen[0],{input,scope:{botId:'bot-owned'},pluginId:'openscreen',contributionId:'openscreen.process'});
  await assert.rejects(m.service.invoke('openscreen','openscreen.process',input,{scope:{botId:'bot-owned'},capabilities:[]}),{code:'DESKTOP_PLUGIN_DENIED'});assert.equal(s.seen.length,1);
  await assert.rejects(contributions.invoke(request,{scope:{botId:'bot-owned'},approve:async()=>false}));assert.equal(s.seen.length,1);
  await m.close();assert.throws(()=>process.kill(children[0],0),{code:'ESRCH'});
});

test('a catalog without valid publisher signature cannot admit or download the plugin',async t=>{
  const s=await setup(t,{invalidSignature:true});const result=await s.manager.refresh();assert.equal(result[0].ok,false);assert.match(result[0].message,/signature/i);
  await assert.rejects(s.manager.prepare('openscreen','install',{version:'0.2.0'}));assert.equal(s.manager.status('openscreen').installed,false);assert.equal(s.seen.length,0);assert.equal(s.requests.includes('https://example.org/openscreen.tgz'),false);
});

test('a catalog with no signature field cannot admit or download the plugin',async t=>{const s=await setup(t,{missingSignature:true});const result=await s.manager.refresh();assert.equal(result[0].ok,false);await assert.rejects(s.manager.prepare('openscreen','install',{version:'0.2.0'}));assert.equal(s.manager.status('openscreen').installed,false);assert.equal(s.requests.includes('https://example.org/openscreen.tgz'),false);});
