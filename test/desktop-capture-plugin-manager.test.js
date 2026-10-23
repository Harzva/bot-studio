'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DesktopCapturePluginManager } = require('../src/desktop-capture-plugin-manager');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
async function fixture(t, options = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capture-manager-')));
  t.after(() => {
    function unlock(dir) { fs.chmodSync(dir, 0o700); for (const n of fs.readdirSync(dir)) { const p = path.join(dir,n), s = fs.lstatSync(p); if (s.isDirectory() && !s.isSymbolicLink()) unlock(p); } }
    unlock(root); fs.rmSync(root, { recursive:true, force:true });
  });
  const pkg = path.join(root, 'package'); fs.mkdirSync(path.join(pkg, 'native'), {recursive:true});
  const marker = path.join(root, 'loaded');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({name:'@openbot/dsh-desktop-capture',version:'0.1.1',exports:{'.':'./index.js','./host':'./host.cjs'},dsh:{bundle:{patch:'index.js'}}}));
  fs.writeFileSync(path.join(pkg, 'index.js'), 'export const inject = [];');
  fs.writeFileSync(path.join(pkg, 'host.cjs'), options.code || `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'loaded'); exports.createHostCapture = () => ({capture:{},recording:{active:false,blocked:false},busy:false,async close(){this.recording.active=false;this.closed=true;}});`);
  fs.writeFileSync(path.join(pkg, 'native/recording-helper'), 'pinned helper');
  if (options.symlink) fs.symlinkSync('/etc/passwd', path.join(pkg, 'escape'));
  const archive = path.join(root, 'capture.tgz'); execFileSync('tar', ['-czf',archive,'--format=ustar','-C',root,'package']);
  const bytes = fs.readFileSync(archive);
  const rt = await import('../src/dsh-module.js').then(m => import(m.resolveDshRuntimeModule('@openbot/bot-agent-runtime')));
  const bundleSha256 = options.symlink ? 'a'.repeat(64) : rt.fingerprintBundle(pkg,{version:'0.1.1'}).sha256;
  const release = {schema:1,id:'desktop-capture',packageName:'@openbot/dsh-desktop-capture',version:'0.1.1',platform:'darwin',arch:'arm64',minimumMacOS:15,asset:{url:'https://github.com/openbot/releases/download/v0.1.1/capture.tgz',sha256:sha(bytes),bytes:bytes.length},bundleSha256,helper:{relativePath:'native/recording-helper',sha256:sha('pinned helper')}};
  const home = path.join(root,'home');
  const manager = opts => new DesktopCapturePluginManager({home,release,...opts});
  return {root,pkg,home,archive,bytes,release,manager,marker};
}
test('install stays disabled and unloaded; enable, disable, restart, uninstall preserve history', async t => {
  const f = await fixture(t), m = f.manager();
  assert.equal(m.status().state,'not-installed'); assert.equal(fs.existsSync(f.home),false);
  assert.throws(()=>m.backend(),{code:'CAPTURE_PLUGIN_NOT_ENABLED'});
  await m.importFile(f.archive); assert.equal(m.status().state,'installed'); assert.equal(fs.existsSync(f.marker),false);
  const ids = fs.readdirSync(path.join(f.home,'bundles')); await m.importFile(f.archive); assert.deepEqual(fs.readdirSync(path.join(f.home,'bundles')),ids);
  const helper = path.join(f.home,'bundles',ids[0],'bundle/native/recording-helper'); assert.equal(fs.statSync(helper).mode&0o777,0o500);
  await m.setEnabled(true); assert.equal(m.status().enabled,true); assert.equal(fs.existsSync(f.marker),true);
  const first = m.backend(); first.recording.active = true;
  await assert.rejects(m.setEnabled(false),{code:'CAPTURE_PLUGIN_BUSY'}); await assert.rejects(m.uninstall(),{code:'CAPTURE_PLUGIN_BUSY'});
  first.recording.active = false; first.busy = true; await assert.rejects(m.setEnabled(false),{code:'CAPTURE_PLUGIN_BUSY'});
  first.busy = false; await m.setEnabled(false); assert.equal(first.closed,true);
  await m.setEnabled(true); const second = m.backend(); second.recording.active = true; await m.close(); assert.equal(second.closed,true);
  const restarted = f.manager(); assert.equal(restarted.status().state,'installed'); assert.equal(restarted.status().enabled,false);
  fs.writeFileSync(path.join(f.home,'video-history'),'keep'); await restarted.uninstall(); assert.equal(fs.readFileSync(path.join(f.home,'video-history'),'utf8'),'keep'); assert.equal(restarted.status().state,'not-installed');
});
test('checksum failure retries successfully and malicious archives never load', async t => {
  const f = await fixture(t), m=f.manager(); const bad=path.join(f.root,'bad.tgz'); fs.writeFileSync(bad,'bad');
  await assert.rejects(m.importFile(bad),{code:'CAPTURE_PLUGIN_CHANGED'}); assert.equal(fs.existsSync(f.marker),false);
  await m.importFile(f.archive); assert.equal(m.status().installed,true);
  const evil=await fixture(t,{symlink:true}), e=evil.manager(); await assert.rejects(e.importFile(evil.archive),/links|special/); assert.equal(e.status().installed,false);
  const link=path.join(f.root,'linked.tgz'); fs.symlinkSync(f.archive,link); await assert.rejects(m.importFile(link),{code:'CAPTURE_PLUGIN_STORAGE'});
});
test('restart refuses receipt escape, changed helper, links and missing components', async t => {
  for (const kind of ['receipt','helper','link','host']) {
    const f=await fixture(t),m=f.manager(); await m.importFile(f.archive); const state=JSON.parse(fs.readFileSync(path.join(f.home,'state.json'))),base=path.join(f.home,'bundles',state.bundleId),bundle=path.join(base,'bundle');
    if(kind==='receipt'){fs.writeFileSync(path.join(f.home,'state.json'),JSON.stringify({...state,bundleId:'../../outside'}));}
    if(kind==='helper'){const p=path.join(bundle,'native/recording-helper');fs.chmodSync(p,0o600);fs.writeFileSync(p,'changed');}
    if(kind==='link'){fs.chmodSync(bundle,0o700);fs.symlinkSync('/etc/passwd',path.join(bundle,'unknown'));}
    if(kind==='host'){fs.chmodSync(bundle,0o700);fs.unlinkSync(path.join(bundle,'host.cjs'));}
    const next=f.manager(); assert.equal(next.status().state,'failed'); assert.equal(next.status().installed,false); assert.throws(()=>next.backend(),{code:'CAPTURE_PLUGIN_NOT_ENABLED'}); assert.equal(fs.existsSync(f.marker),false);
  }
});
test('download exact bytes with progress, size/digest errors and retry', async t => {
  const f=await fixture(t); let tries=0;
  const m=f.manager({fetchImpl:async(url,opts)=> {assert.equal(opts.redirect,'manual');tries++;return new Response(tries===1?Buffer.alloc(f.bytes.length):f.bytes,{headers:{'content-length':String(f.bytes.length)}});}});
  await assert.rejects(m.download(),{code:'CAPTURE_PLUGIN_CHANGED'}); assert.equal(m.status().state,'failed');
  await m.download(); assert.equal(m.status().installed,true);assert.equal(m.status().enabled,false);assert.equal(m.status().bytes,f.bytes.length);
  const f2=await fixture(t),m2=f2.manager({fetchImpl:async()=>new Response(Buffer.alloc(f2.bytes.length+1))});await assert.rejects(m2.download(),{code:'CAPTURE_PLUGIN_DOWNLOAD'});
});
test('download is explicit, validates every redirect, and unavailable catalog never fetches',async t=>{
  const f=await fixture(t); let calls=0;
  const m=f.manager({fetchImpl:async()=>{calls++;return new Response(null,{status:302,headers:{location:'https://127.0.0.1/secret'}});}});
  assert.equal(calls,0);await assert.rejects(m.download(),{code:'CAPTURE_PLUGIN_DOWNLOAD_URL'});assert.equal(calls,1);
  f.release.asset.url=null; const no=f.manager({fetchImpl:()=>{throw Error('must not fetch');}}); assert.equal(no.status().downloadAvailable,false);await assert.rejects(no.download(),{code:'CAPTURE_PLUGIN_UNAVAILABLE'});
});
test('cancel and shutdown abort outstanding downloads without waiting for transfer',async t=>{
  for(const close of [false,true]){
    const f=await fixture(t);let entered;const ready=new Promise(r=>entered=r);
    const m=f.manager({fetchImpl:async(url,{signal})=>{entered();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(Error('cancelled'),{name:'AbortError'})),{once:true}));}});
    const pending=m.download();await ready;const rejected=assert.rejects(pending,{code:'CAPTURE_PLUGIN_CANCELLED'});
    if(close)await m.close();else m.cancelDownload();await rejected;assert.equal(m.status().installed,false);assert.equal(fs.existsSync(f.marker),false);
    if(!close){m.fetch=async()=>new Response(f.bytes);await m.download();assert.equal(m.status().installed,true);}
  }
});
test('missing component fails closed with no enabled backend or silent fallback',async t=>{
  const f=await fixture(t,{code:'exports.createHostCapture=()=>({capture:{},close:async()=>{}});'}),m=f.manager();await m.importFile(f.archive);
  await assert.rejects(m.setEnabled(true),{code:'CAPTURE_PLUGIN_COMPONENT'});assert.equal(m.status().enabled,false);assert.throws(()=>m.backend(),{code:'CAPTURE_PLUGIN_NOT_ENABLED'});
});
test('management mistakes during recording preserve the live backend and its stop path',async t=>{
  const f=await fixture(t),m=f.manager();await m.importFile(f.archive);await m.setEnabled(true);
  const backend=m.backend();backend.recording.active=true;
  const bad=path.join(f.root,'bad.tgz');fs.writeFileSync(bad,'not the pinned package');
  for(const input of [bad,path.join(f.root,'missing.tgz'),'relative.tgz',f.archive]){
    await assert.rejects(m.importFile(input),{code:'CAPTURE_PLUGIN_ENABLED'});
    assert.equal(m.status().state,'enabled');assert.equal(m.backend(),backend);assert.equal(backend.closed,undefined);
  }
  m.release.asset.url=null;
  await assert.rejects(m.download(),{code:'CAPTURE_PLUGIN_ENABLED'});
  await assert.rejects(m.setEnabled('yes'),{code:'CAPTURE_PLUGIN_STATE'});
  assert.equal((await m.setEnabled(true)).enabled,true);assert.equal(m.backend(),backend);
  await assert.rejects(m.setEnabled(false),{code:'CAPTURE_PLUGIN_BUSY'});
  backend.recording.active=false;await m.setEnabled(false);assert.equal(backend.closed,true);
});
test('repeat enable is idempotent; the next activation rejects changed bytes without retaining a backend',async t=>{
  const f=await fixture(t),m=f.manager();await m.importFile(f.archive);await m.setEnabled(true);
  const backend=m.backend();backend.recording.active=true;
  const state=JSON.parse(fs.readFileSync(path.join(f.home,'state.json'))),helper=path.join(f.home,'bundles',state.bundleId,'bundle/native/recording-helper');
  fs.chmodSync(helper,0o600);fs.writeFileSync(helper,'changed bytes');
  assert.equal((await m.setEnabled(true)).enabled,true);assert.equal(m.backend(),backend);
  backend.recording.active=false;await m.setEnabled(false);assert.equal(backend.closed,true);
  await assert.rejects(m.setEnabled(true),{code:'CAPTURE_PLUGIN_CHANGED'});assert.equal(m.instance,null);assert.equal(m.status().state,'failed');assert.throws(()=>m.backend(),{code:'CAPTURE_PLUGIN_NOT_ENABLED'});
});
test('activation storage failure drains the just-created backend before reporting failure',async t=>{
  const f=await fixture(t,{code:"exports.createHostCapture=({closedMarker})=>({capture:{},recording:{active:false},async close(){require('node:fs').writeFileSync(closedMarker,'closed');}});"});
  const closedMarker=path.join(f.root,'closed'),m=f.manager({hostOptions:{closedMarker}});await m.importFile(f.archive);
  m.persist=()=>{throw Object.assign(Error('simulated private storage failure'),{code:'CAPTURE_PLUGIN_STORAGE'});};
  await assert.rejects(m.setEnabled(true),{code:'CAPTURE_PLUGIN_STORAGE'});assert.equal(fs.readFileSync(closedMarker,'utf8'),'closed');assert.equal(m.instance,null);assert.equal(m.status().state,'failed');assert.throws(()=>m.backend(),{code:'CAPTURE_PLUGIN_NOT_ENABLED'});
});
test('download deadline releases stalled fetch and stalled response bodies and permits retry',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const phase of ['fetch','body']){
    const f=await fixture(t);let signal,cancelled=false,entered;const ready=new Promise(resolve=>entered=resolve);
    const m=f.manager({fetchImpl:async(_url,opts)=>{
      signal=opts.signal;entered();
      if(phase==='fetch')return new Promise(()=>{}); // deliberately ignores AbortSignal
      return new Response(new ReadableStream({cancel(){cancelled=true;}}));
    }});
    const pending=m.download(),rejected=assert.rejects(pending,{code:'CAPTURE_PLUGIN_DOWNLOAD_TIMEOUT'});await ready;
    await new Promise(resolve=>setImmediate(resolve));
    t.mock.timers.tick(59999);assert.equal(signal.aborted,false);assert.equal(m.status().state,'downloading');
    t.mock.timers.tick(1);await rejected;assert.equal(signal.aborted,true);assert.equal(m.status().state,'failed');assert.equal(m.controller,null);
    if(phase==='body')assert.equal(cancelled,true);
    assert.equal(fs.existsSync(f.home),false,'timeout leaves no partial package');
    m.fetch=async()=>new Response(f.bytes);await m.download();assert.equal(m.status().state,'installed');await m.close();
  }
});
