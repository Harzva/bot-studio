'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readPrivate, configuration } = require('../node/credential-broker');

test('entrypoint accepts only private bounded files, never symlinks or public credentials', t => {
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'obbe-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir,'secret'), link = path.join(dir,'link'), secret = 'synthetic_entrypoint_canary';
  const safe = error => error.code === 'BROKER_CONFIGURATION' && !String(error.stack).includes(secret);
  fs.writeFileSync(file,secret+'\n',{mode:0o600}); assert.equal(readPrivate(file),secret);
  fs.symlinkSync(file,link); assert.throws(()=>readPrivate(link),safe);
  fs.chmodSync(file,0o644); assert.throws(()=>readPrivate(file),safe);
  fs.chmodSync(file,0o600); fs.writeFileSync(file,secret+'\nextra'); assert.throws(()=>readPrivate(file),safe);
  fs.writeFileSync(file,'x'.repeat(16385)); assert.throws(()=>readPrivate(file),safe);
  assert.throws(()=>readPrivate(dir),safe); assert.throws(()=>readPrivate('relative'),safe);
});

test('entrypoint configuration keeps credentials out of JSON and forbids public bind/unknown properties', t => {
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'obbc-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'config.json');
  const config={ home:dir,adminSocket:path.join(dir,'admin.sock'),runtimeHost:'10.203.0.1',runtimePort:14719,
    baoAddress:'http://127.0.0.1:8200',mount:'openbot',ownerId:'harzva',tokenFile:path.join(dir,'token'),
    metadataPassphraseFile:path.join(dir,'passphrase'),adminTokenFile:path.join(dir,'admin'),'githubClientId':'' };
  const write=value=>fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});
  write(config);assert.deepEqual(configuration(file),config);
  for(const extra of [{runtimeHost:'0.0.0.0'},{token:'synthetic_token_canary'},{home:'relative'},{runtimePort:80}]) {
    write({...config,...extra});assert.throws(()=>configuration(file),{code:'BROKER_CONFIGURATION'});
  }
  write(config);fs.chmodSync(file,0o666);assert.throws(()=>configuration(file),{code:'BROKER_CONFIGURATION'});
});

test('startup refuses missing token, sealed/expired/unreachable backend before publishing listeners and releases the home lock',async t=>{
  const http=require('node:http'),net=require('node:net');
  const {startCredentialBroker}=require('../node/credential-broker');
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'obbs-')),adminToken='a'.repeat(64),token='synthetic_bao_startup_canary';
  let mode=503,requests=0;
  const bao=http.createServer((req,res)=>{requests++;assert.equal(req.method,'GET');assert(req.url.includes('/metadata/owners/synthetic/connections/ac_'+ '0'.repeat(32)));assert.equal(req.headers['x-vault-token'],token);res.writeHead(mode,{'content-type':'application/json'});res.end('{}');});
  await new Promise(resolve=>bao.listen(0,'127.0.0.1',resolve));let running;
  t.after(async()=>{await running?.close();await new Promise(resolve=>bao.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
  const portServer=net.createServer();await new Promise(resolve=>portServer.listen(0,'127.0.0.1',resolve));const runtimePort=portServer.address().port;await new Promise(resolve=>portServer.close(resolve));
  const secret=name=>path.join(dir,name),config={home:path.join(dir,'home'),adminSocket:path.join(dir,'admin.sock'),runtimeHost:'127.0.0.1',runtimePort,
    baoAddress:`http://127.0.0.1:${bao.address().port}`,mount:'openbot',ownerId:'synthetic',tokenFile:secret('token'),metadataPassphraseFile:secret('passphrase'),adminTokenFile:secret('admin'),'githubClientId':''};
  fs.writeFileSync(config.metadataPassphraseFile,'synthetic_metadata_passphrase',{mode:0o600});fs.writeFileSync(config.adminTokenFile,adminToken,{mode:0o600});
  const file=path.join(dir,'config.json');fs.writeFileSync(file,JSON.stringify(config),{mode:0o600});
  const safe=e=>e.code==='BROKER_CONFIGURATION'&&!String(e.stack).includes(token)&&!String(e.stack).includes(adminToken);
  await assert.rejects(startCredentialBroker(file),safe);assert.equal(requests,0);assert(!fs.existsSync(config.adminSocket));assert(!fs.existsSync(path.join(config.home,'.node-instance.lock')));
  fs.writeFileSync(config.tokenFile,token,{mode:0o600});
  for(const rejected of [503,403]){mode=rejected;await assert.rejects(startCredentialBroker(file),safe);assert(!fs.existsSync(config.adminSocket));assert(!fs.existsSync(path.join(config.home,'.node-instance.lock')));}
  mode=404;running=await startCredentialBroker(file);assert(fs.existsSync(config.adminSocket));assert.equal(requests,3);await running.close();running=null;
  await new Promise(resolve=>bao.close(resolve));await assert.rejects(startCredentialBroker(file),safe);assert(!fs.existsSync(config.adminSocket));assert(!fs.existsSync(path.join(config.home,'.node-instance.lock')));
});
