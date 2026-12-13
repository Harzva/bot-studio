'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {fixture}=require('./desktop-plugin-fixture');
const protocol=require('../src/desktop-plugin-terminal-protocol');
const {createDesktopPluginHost}=require('../src/desktop-plugin-host');
const {createSuperterminalHost}=require('../src/superterminal-host');
test('composed host runs the actual terminal worker and PTY, then drains after core admission closes',async t=>{
  const f=await fixture(t);f.keys[0].pluginIds=['superterminal','desktop-capture'];
  const src=path.join(__dirname,'../plugins/superterminal'),artifact=f.archive('0.2.0',{manifest:protocol.manifest('0.2.0'),code:fs.readFileSync(path.join(src,'worker.cjs'),'utf8'),files:{'protocol.json':fs.readFileSync(path.join(src,'protocol.json'))}});
  let closing=false;const assertOpen=()=>{if(closing)throw new Error('Desktop admission closed');};
  const native=createSuperterminalHost({home:path.join(f.root,'native-terminal'),terminalHomeRoot:path.join(f.root,'terminal-homes'),assertOpen});
  f.cleanup.push(()=>native.close());
  const cwd=path.join(f.root,'workspace');fs.mkdirSync(cwd,{mode:0o700});
  const scope={botId:'owned-test-bot',cwd},approvals=[];
  const host=await createDesktopPluginHost({home:path.join(f.root,'host'),trust:{keys:f.keys,catalogs:[{publisher:'test-publisher',channel:'stable',url:'https://example.org/catalog.json'}]},
    nativeTerminal:native,resolveTerminalScope:id=>{assert.equal(id,scope.botId);return scope;},resolveBot:id=>id===scope.botId,assertOpen,
    fetch:async url=>url.endsWith('catalog.json')?new Response(JSON.stringify(f.sign([artifact.release]))):new Response(fs.readFileSync(artifact.file)),
    approve:async p=>{approvals.push(p);return true;}});
  f.cleanup.push(()=>host.close());await host.start();
  const installed=await host.terminal.install();assert.equal(installed.installed,true);assert.equal(installed.enabled,false);
  await host.terminal.enable();assert.equal(approvals.length,2);assert.equal(approvals[0].version,'0.2.0');assert.match(approvals[0].releaseDigest,/^[a-f0-9]{64}$/);
  const opened=await host.terminal.invoke(scope,'open',{requestId:crypto.randomUUID(),launcher:'shell',rows:24,cols:80});
  assert.ok(opened.pid>0);const lease=await host.terminal.invoke(scope,'claim',{terminalId:opened.id,viewerId:'source-check'});
  const file=path.join(cwd,'owned-proof.txt');
  await host.terminal.invoke(scope,'write',{terminalId:opened.id,lease:lease.lease,sequence:lease.nextSequence,data:"printf 'stable-kernel-pty' > owned-proof.txt\n"});
  const limit=Date.now()+8000;while(!fs.existsSync(file)&&Date.now()<limit)await new Promise(r=>setTimeout(r,40));
  assert.equal(fs.readFileSync(file,'utf8'),'stable-kernel-pty');
  assert.equal(host.manager.status('superterminal').busy,true);
  const epoch=host.manager.service.binding('superterminal').epoch;
  await host.terminal.enable();
  assert.equal(host.manager.service.binding('superterminal').epoch,epoch);
  process.kill(opened.pid,0);
  // Quit closes admission before optional-plugin cleanup. This must still close
  // the exact PTY, including its shell, rather than getting stuck at assertOpen.
  closing=true;await host.close();assert.equal(native.isBusy(),false);
  assert.throws(()=>process.kill(opened.pid,0),{code:'ESRCH'});
});

test('host cleanup drains every resource and retains all failures',async()=>{
  const {drainDesktopPluginHost}=require('../src/desktop-plugin-host');
  const seen=[];const a=new Error('manager failure'),b=new Error('capture failure');
  await assert.rejects(drainDesktopPluginHost([()=>{seen.push('manager');throw a;},async()=>{seen.push('bar');},async()=>{seen.push('capture');throw b;},async()=>{seen.push('terminal');}]),error=>error instanceof AggregateError&&error.errors[0]===a&&error.errors[1]===b);
  assert.deepEqual(seen,['manager','bar','capture','terminal']);
});
