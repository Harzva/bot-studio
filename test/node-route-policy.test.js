'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const net=require('node:net');
const {spawn,spawnSync}=require('node:child_process');
const {buildSshInvocation,POLICY_ENV}=require('../src/route-policy');
const record={target:'owned-fixture',hostKeyAlias:'fixture-owned',machine:'a'.repeat(64),nodeId:'host-one',routes:[{kind:'mesh',host:'127.0.0.1',port:10001},{kind:'lan',host:'127.0.0.1',port:10002}]};
function selected(r,p){return JSON.parse(buildSshInvocation(r,p,{env:{}}).env[POLICY_ENV]);}
test('enabled puts all LAN first stably; disabled preserves enrolled default order',()=>{
 assert.deepEqual(selected(record,true).map(r=>r.kind),['lan','mesh']);
 assert.deepEqual(selected(record,false).map(r=>r.kind),['mesh','lan']);
});
test('binding snapshot is immutable after selection',()=>{
 const input=structuredClone(record), out=buildSshInvocation(input,true,{env:{}});input.machine='b'.repeat(64);input.routes[0].host='127.0.0.2';
 assert.equal(out.expectedMachine,'a'.repeat(64));assert.equal(JSON.parse(out.env[POLICY_ENV])[1].host,'127.0.0.1');
});
test('no implicit enrollment, shell interpolation or unbound host',()=>{
 for (const bad of [{...record,machine:''},{...record,nodeId:''},{...record,hostKeyAlias:'bad;echo'}, {...record,target:'-oBad'}, {...record,routes:[{kind:'lan',host:'127.0.0.1',port:1}]}, {...record,routes:[...record.routes,record.routes[0]]}]) assert.throws(()=>buildSshInvocation(bad,true,{env:{}}),{code:'INVALID_ENROLLED_ROUTE'});
 assert.throws(()=>buildSshInvocation(record,'true',{env:{}}),{code:'INVALID_ENROLLED_ROUTE'});
});
test('command-line proxy supersedes existing SSH alias while host checking remains strict',()=>{
 const inv=buildSshInvocation(record,true);const r=spawnSync('/usr/bin/ssh',['-F','/dev/null',...inv.options,'-G',inv.target],{encoding:'utf8',env:inv.env});assert.equal(r.status,0,r.stderr);
 assert.match(r.stdout,/^stricthostkeychecking true$/m);assert.match(r.stdout,/^hostkeyalias fixture-owned$/m);
 assert.match(r.stdout,/^controlmaster false$/m);assert.doesNotMatch(r.stdout,/^controlpath (?!none)/m);assert.match(r.stdout,/^proxycommand .*src\/route-proxy\.py'?$/m);
});
function listen(label){return new Promise(resolve=>{const server=net.createServer(s=>{s.end(label);});server.listen(0,'127.0.0.1',()=>resolve(server));});}
function port(s){return s.address().port;}
function proxy(routes){return new Promise((resolve,reject)=>{const child=spawn('/usr/bin/python3',[require('node:path').join(__dirname,'../src/route-proxy.py')],{cwd:__dirname,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1',[POLICY_ENV]:JSON.stringify(routes)},stdio:['pipe','pipe','pipe']});let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);child.on('error',reject);child.on('close',code=>resolve({code,out,err}));child.stdin.end();});}
test('proxy uses enabled LAN or disabled default order with actual local sockets',async()=>{
 const lan=await listen('LAN'),mesh=await listen('MESH');try{
  const r={...record,routes:[{kind:'mesh',host:'127.0.0.1',port:port(mesh)},{kind:'lan',host:'127.0.0.1',port:port(lan)}]};
  const a=await proxy(selected(r,true));assert.equal(a.code,0);assert.equal(a.out,'LAN');
  const b=await proxy(selected(r,false));assert.equal(b.code,0);assert.equal(b.out,'MESH');
 }finally{lan.close();mesh.close();}
});
test('proxy falls back only when connection fails and propagates bytes',async()=>{
 const gone=await listen('gone'),p=port(gone);await new Promise(resolve=>gone.close(resolve));const mesh=await listen('MESH');try{
  const r=[{kind:'lan',host:'127.0.0.1',port:p},{kind:'mesh',host:'127.0.0.1',port:port(mesh)}];const result=await proxy(r);assert.equal(result.code,0);assert.equal(result.out,'MESH');
 }finally{mesh.close();}
});
test('invalid route is rejected before connection',async()=>{const result=await proxy([{kind:'lan',host:'not-an-ip',port:22}]);assert.equal(result.code,1);assert.equal(result.out,'');});

test('cancellation ends the proxy and closes its selected socket',async()=>{
 let closed; const onClosed = new Promise(resolve=>closed=resolve); let accepted; const onAccepted=new Promise(resolve=>accepted=resolve);
 const server=net.createServer(s=>{accepted();s.on('close',closed);});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try {const routes=[{kind:'lan',host:'127.0.0.1',port:port(server)}];const child=spawn('/usr/bin/python3',[require('node:path').join(__dirname,'../src/route-proxy.py')],{cwd:__dirname,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1',[POLICY_ENV]:JSON.stringify(routes)},stdio:['pipe','pipe','pipe']});
 await onAccepted;const ended=new Promise(resolve=>child.on('exit',(code,signal)=>resolve({code,signal})));child.kill('SIGTERM');const exit=await ended;assert.equal(exit.signal,'SIGTERM');
 await Promise.race([onClosed,new Promise((_,reject)=>setTimeout(()=>reject(Error('socket not closed')),1500))]);
 } finally {server.close();}
});
