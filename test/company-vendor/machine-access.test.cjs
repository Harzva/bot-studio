'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {machineFixture}=require('./machine-fixture.cjs');
const {createShareReader}=require('../../vendor/zhitro-wave/src/peer-agent.cjs');
const {temporary}=require('./helpers.cjs');
test('CEO reaches enrolled scopes; workspace leaders reach their member devices; ordinary members cannot reach peers',async t=>{
  const f=await machineFixture(t),{alice,bob,carol}=f.people;
  assert.equal((await f.api(alice,'peer','read',f.request('alice'))).authorization.role,'ceo');
  assert.equal((await f.api(alice,'peer','read',f.request('alice','dave'))).result.ok,true);
  assert.equal((await f.api(bob,'peer','read',f.request('bob'))).authorization.role,'workspace-lead');
  assert.equal((await f.api(bob,'peer','read',f.request('bob','dave'),403)).code,'ZW_ACCESS_DENIED');
  assert.equal((await f.api(carol,'peer','read',f.request('carol'))).result.ok,true);
  assert.equal((await f.api(carol,'peer','read',f.request('carol','bob'),403)).code,'ZW_ACCESS_DENIED');
  const file=await f.api(bob,'peer','read',f.request('bob','carol','files.read',{path:'README.md'}));assert.match(file.result.text,/合成公司资料/);assert.doesNotMatch(file.result.text,/PRIVATE_SHARED_SECRET/);
  const audit=await f.api(alice,'assets','audit',{teamId:f.teamId});assert(audit.events.some(row=>row.action==='peer.denied'));assert(audit.events.some(row=>row.action==='peer.completed'));assert.doesNotMatch(JSON.stringify(audit),/README.md|PRIVATE_SHARED_SECRET/);
});
test('independent BOT credentials narrow owner authority and cannot impersonate a human or another BOT',async t=>{
  const f=await machineFixture(t),status=await f.api(f.people.bob,'access','delegateBot',{teamId:f.teamId,botId:'status-bot'}),reader=await f.api(f.people.bob,'access','delegateBot',{teamId:f.teamId,botId:'reader-bot'});
  assert.equal((await f.api(status,'peer','read',f.request('bob'))).authorization.actor.id,'status-bot');
  assert.equal((await f.api(status,'peer','read',f.request('bob','carol','files.read',{path:'README.md'}),403)).code,'ZW_ACCESS_DENIED');
  assert.equal((await f.api(reader,'peer','read',f.request('bob','carol','files.read',{path:'README.md'}))).result.ok,true);
  await f.api(reader,'peer','read',f.request('bob','dave','files.read',{path:'README.md'}),403);
  await f.api(status,'access','configure',{teamId:f.teamId,expectedVersion:1,policy:f.policy},401);
  await f.api(f.people.carol,'access','delegateBot',{teamId:f.teamId,botId:'status-bot'},403);
  await f.api(f.people.bob,'peer','read',{...f.request('bob'),botId:'reader-bot'},400);
  await f.identity.request('/sign-out',{},f.people.bob.token);await f.api(reader,'peer','read',f.request('bob','carol','files.read',{path:'README.md'}),401);
});
test('revocation during a peer read blocks the result and rotated/disabled node credentials stop access',async t=>{
  let release,seen;const gate=new Promise(resolve=>release=resolve),arrived=new Promise(resolve=>seen=resolve);
  const f=await machineFixture(t,{agentFetch:async(name,url,options)=>{if(name==='carol'&&url.endsWith('/reply')){seen();await gate;}return fetch(url,options);}});
  const pending=f.api(f.people.bob,'peer','read',f.request('bob','carol','files.read',{path:'README.md'}),403);
  await arrived;const updated=structuredClone(f.policy);updated.workspaces[0].leaderMemberIds=[];
  await f.api(f.people.alice,'access','configure',{teamId:f.teamId,expectedVersion:1,policy:updated});release();assert.equal((await pending).code,'ZW_ACCESS_REVOKED');
  await f.api(f.people.carol,'access','enroll',{teamId:f.teamId,deviceId:f.devices.carol,enrollment:{enabled:false}});
  const response=await fetch(f.service.url+'/api/node/poll',{method:'POST',headers:{authorization:'Bearer '+f.secrets.carol,'content-type':'application/json'},body:JSON.stringify({teamId:f.teamId,deviceId:f.devices.carol})});assert.equal(response.status,401);
  await f.api(f.people.alice,'peer','read',f.request('alice'),403);
  assert(!fs.readFileSync(f.service.store.file).includes(Buffer.from(f.secrets.carol)));
  const rotated=crypto.randomBytes(32).toString('hex');await f.api(f.people.carol,'access','enroll',{teamId:f.teamId,deviceId:f.devices.carol,enrollment:{enabled:true,secretHash:crypto.createHash('sha256').update(rotated).digest('hex'),workspaceIds:['scope-a'],capabilities:['device.status']}});
  const validate=secret=>fetch(f.service.url+'/api/node/reply',{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify({teamId:f.teamId,deviceId:f.devices.carol,requestId:'gone',result:{ok:true}})});
  assert.equal((await validate(f.secrets.carol)).status,401);assert.equal((await validate(rotated)).status,404);
});
test('standalone enrolled-node CLI reads a synthetic shared folder and exits cleanly without exposing its key',async t=>{
  const {spawn}=require('node:child_process'),f=await machineFixture(t);await f.agents[0].close();
  const secretFile=path.join(f.dir,'node-key'),configFile=path.join(f.dir,'node-config.json');fs.writeFileSync(secretFile,f.secrets.carol,{mode:0o600});fs.writeFileSync(configFile,JSON.stringify({url:f.service.url,teamId:f.teamId,deviceId:f.devices.carol,secretFile,shares:[{workspaceId:'scope-a',root:f.roots.carol}]}),{mode:0o600});
  const child=spawn(process.execPath,[path.join(__dirname,'../../vendor/zhitro-wave/src/peer-agent-cli.cjs'),'--config',configFile],{stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',data=>output+=data.toString());child.stderr.on('data',data=>output+=data.toString());
  const exit=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
  try{const result=await f.api(f.people.bob,'peer','read',f.request('bob','carol','files.read',{path:'README.md'}));assert.equal(result.result.ok,true);assert.doesNotMatch(output,new RegExp(f.secrets.carol));}
  finally{child.kill('SIGTERM');const ended=await Promise.race([exit,new Promise((_,reject)=>{const timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('Node CLI did not stop'));},5000);timer.unref();})]);assert.equal(ended.code,0);assert.match(output,/"status":"stopped"/);}
});
test('read-only share agent rejects traversal, hidden secrets, links, binary/oversized files and never mutates sources',t=>{
  const dir=temporary();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const root=path.join(dir,'share');fs.mkdirSync(root,{mode:0o700});
  fs.writeFileSync(path.join(root,'good.md'),'safe text',{mode:0o600});fs.writeFileSync(path.join(root,'auth.json'),'secret',{mode:0o600});fs.writeFileSync(path.join(dir,'outside.md'),'outside',{mode:0o600});fs.symlinkSync(path.join(dir,'outside.md'),path.join(root,'link.md'));fs.linkSync(path.join(dir,'outside.md'),path.join(root,'hard.md'));fs.writeFileSync(path.join(root,'big.md'),'x'.repeat(131073),{mode:0o600});fs.writeFileSync(path.join(root,'binary.txt'),Buffer.from([255,254]),{mode:0o600});
  const reader=createShareReader([{workspaceId:'scope',root}]),job=(capability,relative)=>({id:'request',workspaceId:'scope',capability,args:{path:relative}});
  const before=crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'good.md'))).digest('hex');assert.equal(reader.read(job('files.read','good.md')).text,'safe text');
  for(const relative of ['../outside.md','auth.json','link.md','hard.md','big.md','binary.txt','/etc/passwd','.env'])assert.throws(()=>reader.read(job('files.read',relative)));
  assert.throws(()=>reader.read(job('shell.run','good.md')),{code:'ZW_UNSUPPORTED_CAPABILITY'});
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'good.md'))).digest('hex'),before);
});
test('leaders cannot change their own policy, foreign teams stay isolated, and removing the console workspace revokes access',async t=>{
  const f=await machineFixture(t);
  await f.api(f.people.bob,'access','configure',{teamId:f.teamId,expectedVersion:1,policy:f.policy},403);
  const other=(await f.api(f.people.dave,'team','createTeam',{name:'其他团队'})).result.teamId;
  await f.api(f.people.bob,'peer','read',{...f.request('bob'),teamId:other},403);
  const config=structuredClone(f.consoleConfig);config.workspaceRefs=config.workspaceRefs.filter(row=>row.id!=='scope-a');
  await f.api(f.people.alice,'console','configure',{teamId:f.teamId,expectedVersion:1,config});await f.api(f.people.bob,'peer','read',f.request('bob'),403);
  const invalid=structuredClone(f.policy);invalid.workspaces[0].leaderMemberIds.push(f.members.alice);await f.api(f.people.alice,'access','configure',{teamId:f.teamId,expectedVersion:1,policy:invalid},400);
});
test('removing a member through the team authority also revokes its enrolled machine channel',async t=>{
  const f=await machineFixture(t);await f.api(f.people.alice,'team','removeMember',{teamId:f.teamId,memberId:f.members.carol,operationId:'remove-carol'});
  const response=await fetch(f.service.url+'/api/node/poll',{method:'POST',headers:{authorization:'Bearer '+f.secrets.carol,'content-type':'application/json'},body:JSON.stringify({teamId:f.teamId,deviceId:f.devices.carol})});assert.equal(response.status,401);
  await f.api(f.people.alice,'peer','read',f.request('alice'),403);
});
test('requester logout blocks an in-flight result without stopping the target node for other authorized users',async t=>{
  let release,seen,block=true;const gate=new Promise(resolve=>release=resolve),arrived=new Promise(resolve=>seen=resolve);
  const f=await machineFixture(t,{agentFetch:async(name,url,options)=>{if(block&&name==='carol'&&url.endsWith('/reply')){block=false;seen();await gate;}return fetch(url,options);}});
  const pending=f.api(f.people.bob,'peer','read',f.request('bob','carol','files.read',{path:'README.md'}),401);
  await arrived;await f.identity.request('/sign-out',{},f.people.bob.token);release();assert.equal((await pending).code,'ZW_AUTH_REQUIRED');
  assert.equal((await f.api(f.people.alice,'peer','read',f.request('alice'))).result.ok,true);assert.equal(f.agents[0].status().running,true);
});
