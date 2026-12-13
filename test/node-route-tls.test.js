'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),https=require('node:https'),tls=require('node:tls'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process');
const {createNodeServer}=require('../node/server');
const {NodeClient}=require('../src/remote');
const {createOptionalTlsNode}=require('../src/optional-node-tls');const {pinnedTlsFetch}=require('../src/pinned-tls-fetch');
const token='synthetic-token-only';
function certificate(dir,name){const key=path.join(dir,name+'.key'),cert=path.join(dir,name+'.pem');const p=spawnSync('/usr/bin/openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=node.test/OU='+name],{encoding:'utf8'});assert.equal(p.status,0,p.stderr);return {key:fs.readFileSync(key),cert:fs.readFileSync(cert)};}
function digest(cert){return crypto.createHash('sha256').update(new crypto.X509Certificate(cert).publicKey.export({type:'spki',format:'der'})).digest();}
function runtime(){return {name:'fixture',runtimeDescriptor:()=>({appVersion:'fixture'}),keys:{ready:false,list:()=>[],listAgents:()=>[]},stop:async()=>{}};}
function node(){return createNodeServer({runtime:runtime(),token});}
function bridge(dir,name,port,capture){const sockets=[];const server=net.createServer(incoming=>{const out=net.connect(port,'127.0.0.1');sockets.push(incoming,out);incoming.on('data',b=>capture.push(Buffer.from(b)));incoming.on('error',()=>{});out.on('error',()=>{});incoming.pipe(out).pipe(incoming);});return new Promise((resolve,reject)=>server.listen(path.join(dir,name+'.sock'),()=>resolve({socket:path.join(dir,name+'.sock'),close:()=>{for(const s of sockets)s.destroy();return new Promise(r=>server.close(r));}})).once('error',reject));}
function client(socket,ca,pins){const url='https://node.test';return new NodeClient({url,token,timeout:3000,fetch:pinnedTlsFetch(socket,url,{ca,serverName:'node.test',pins})});}
function stop(server){return new Promise(resolve=>server.close(()=>resolve()));}
test('existing Node HTTP remains local; opt-in TLS uses pinned identity before bearer, with rotation', {timeout:12000},async()=>{
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ob-node-tls-')));let service,forward,rogue,rogueForward;const encrypted=[],rogueReceived=[];
 try{
  const current=certificate(dir,'current'),next=certificate(dir,'next'),ca=Buffer.concat([current.cert,next.cert]),currentPin=digest(current.cert),nextPin=digest(next.cert);
  const mismatch=node();try{assert.throws(()=>createOptionalTlsNode(mismatch,{key:current.key,cert:next.cert}));}finally{await mismatch.close();}
  service=createOptionalTlsNode(node(),current);await assert.rejects(service.listenHttp(0,'0.0.0.0'),e=>e.code==='LOOPBACK_REQUIRED');await assert.rejects(service.listenTls(0,'0.0.0.0'),e=>e.code==='LOOPBACK_REQUIRED');
  const httpAddr=await service.listenHttp(),tlsAddr=await service.listenTls();
  const legacy=new NodeClient({url:'http://127.0.0.1:'+httpAddr.port,token});assert.equal((await legacy.ping()).ok,true);assert.equal((await legacy.keys()).ok,true);
  forward=await bridge(dir,'forward',tlsAddr.port,encrypted);const secured=client(forward.socket,ca,[currentPin]);assert.equal((await secured.ping()).ok,true);assert.equal((await secured.keys()).ok,true);assert(!Buffer.concat(encrypted).includes(Buffer.from(token)));
  rogue=https.createServer({key:next.key,cert:next.cert,minVersion:'TLSv1.3'},(req,res)=>{rogueReceived.push(req.headers.authorization);res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');});rogue.on('tlsClientError',()=>{});await new Promise(r=>rogue.listen(0,'127.0.0.1',r));rogueForward=await bridge(dir,'rogue',rogue.address().port,[]);
  assert.equal((await client(rogueForward.socket,ca,[currentPin]).keys()).ok,false);assert.equal(rogueReceived.length,0);
  assert.equal((await client(rogueForward.socket,ca,[currentPin,nextPin]).keys()).ok,true);assert.equal(rogueReceived.length,1);
  assert.equal((await client(forward.socket,ca,[nextPin]).keys()).ok,false);
  const stalled=net.connect(tlsAddr.port,'127.0.0.1');const stalledClosed=new Promise(resolve=>stalled.once('close',resolve));stalled.resume();await new Promise((resolve,reject)=>{stalled.once('connect',resolve);stalled.once('error',reject);});
  const pending=tls.connect({host:'127.0.0.1',port:tlsAddr.port,servername:'node.test',ca:current.cert,rejectUnauthorized:true},()=>pending.write('POST /api/v1/agents HTTP/1.1\r\nHost: node.test\r\nAuthorization: Bearer '+token+'\r\nContent-Length: 100\r\n\r\n{'));pending.on('error',()=>{});await new Promise(resolve=>pending.once('secureConnect',resolve));await new Promise(resolve=>setTimeout(resolve,30));
  await Promise.race([service.close(),new Promise((_,reject)=>setTimeout(()=>reject(Error('Node close blocked on partial upload')),1500))]);pending.destroy();await Promise.race([stalledClosed,new Promise((_,reject)=>setTimeout(()=>reject(Error('pre-handshake connection still open')),500))]);stalled.destroy();
 }finally{if(forward)await forward.close();if(rogueForward)await rogueForward.close();if(rogue)await stop(rogue);if(service)await service.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('missing TLS configuration stays local HTTP; invalid requested TLS never silently falls back',async()=>{
 const service=createOptionalTlsNode(node());try{await assert.rejects(service.listenTls(),e=>e.code==='TLS_NOT_CONFIGURED');const addr=await service.listenHttp();assert.equal((await new NodeClient({url:'http://127.0.0.1:'+addr.port}).ping()).ok,true);}finally{await service.close();}
 assert.throws(()=>createOptionalTlsNode(node(),null),e=>e.code==='INVALID_TLS_IDENTITY');assert.throws(()=>createOptionalTlsNode(node(),{key:'bad',cert:'bad'}));
 assert.throws(()=>pinnedTlsFetch('/tmp/x','https://node.test',{ca:'x',serverName:'node.test',pins:[]}));
});
test('pending TLS handshakes are bounded and shutdown closes them',{timeout:10000},async()=>{
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ob-node-tls-')));let service;const sockets=[];
 try{const identity=certificate(dir,'bounds');service=createOptionalTlsNode(node(),identity);const addr=await service.listenTls();
  for(let i=0;i<65;i++){const socket=net.connect(addr.port,'127.0.0.1');sockets.push(socket);socket.on('error',()=>{});socket.resume();await new Promise(resolve=>{socket.once('connect',resolve);socket.once('error',resolve);});}
  await new Promise(resolve=>setTimeout(resolve,100));assert(sockets.some(socket=>socket.destroyed),'excess connections must be closed');
  await Promise.race([service.close(),new Promise((_,reject)=>setTimeout(()=>reject(Error('close blocked on pre-handshake sockets')),1000))]);
 }finally{for(const socket of sockets)socket.destroy();if(service)await service.close().catch(()=>{});fs.rmSync(dir,{recursive:true,force:true});}
});
test('TLS shutdown failure may be retried without reopening the Node',{timeout:5000},async()=>{
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ob-node-tls-')));let service;const original=https.createServer;let calls=0;
 try{const identity=certificate(dir,'retry');https.createServer=(...args)=>{const server=original(...args),close=server.close.bind(server);server.close=cb=>{if(++calls===1){setImmediate(()=>cb(Error('synthetic close failure')));return server;}return close(cb);};return server;};
  try{service=createOptionalTlsNode(node(),identity);}finally{https.createServer=original;}
  await service.listenTls();await assert.rejects(service.close(),/synthetic close failure/);await service.close();assert.equal(calls,2);
 }finally{https.createServer=original;if(service)await service.close().catch(()=>{});fs.rmSync(dir,{recursive:true,force:true});}
});
