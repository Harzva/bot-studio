'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID, randomBytes } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { loadConfig } = require('../services/platform-account/start.cjs');
const { run: backup } = require('../services/platform-account/backup.cjs');
const { createPlatformAccountServer } = require('../src/platform-account-server');

const launcher = path.resolve(__dirname, '../services/platform-account/start.cjs');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-launcher-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const credential = path.join(root, 'credential.json'), config = path.join(root, 'config.json');
  fs.writeFileSync(credential, JSON.stringify({app_id:'wxsynthetic123456',app_secret:'syntheticSecretOnly123456'}), {mode:0o600});
  const value = {enabled:true,public_origin:'https://wave.sh.cn/openbot-account',trusted_proxy:true,port:14860,data_dir:path.join(root,'data'),wechat_config_file:credential};
  const write = () => fs.writeFileSync(config, JSON.stringify(value), {mode:0o600});
  write(); return {root,config,credential,value,write};
}
test('fails closed without explicit opt-in and without private regular files', t => {
  const f=fixture(t); assert.equal(loadConfig(f.config).publicOrigin,'https://wave.sh.cn/openbot-account');
  f.value.enabled=false; f.write(); assert.throws(()=>loadConfig(f.config));
  f.value.enabled=true; f.value.public_origin='https://attacker.invalid'; f.write(); assert.throws(()=>loadConfig(f.config));
  f.value.public_origin='https://wave.sh.cn/openbot-account'; f.value.trusted_proxy=false;f.write();assert.throws(()=>loadConfig(f.config));
  f.value.trusted_proxy=true; f.value.rate_limits={wechatStart:0};f.write();assert.throws(()=>loadConfig(f.config));
  f.value.rate_limits={notARealLimit:12};f.write();assert.throws(()=>loadConfig(f.config));
  f.value.rate_limits={wechatStart:12,wechatPoll:360}; f.write();assert.equal(loadConfig(f.config).rateLimits.wechatPoll,360);
  fs.chmodSync(f.credential,0o644); assert.throws(()=>loadConfig(f.config));
  fs.chmodSync(f.credential,0o600); const link=path.join(f.root,'link');fs.symlinkSync(f.credential,link);
  f.value.wechat_config_file=link;f.write();assert.throws(()=>loadConfig(f.config));
  f.value.wechat_config_file=f.credential; f.write(); fs.chmodSync(f.config,0o644); assert.throws(()=>loadConfig(f.config));
});
test('configuration check does not emit credential or open database', t => {
  const f=fixture(t);
  const r=spawnSync(process.execPath,[launcher,'--check'],{env:{...process.env,OPENBOT_ACCOUNT_CONFIG:f.config},encoding:'utf8'});
  assert.equal(r.status,0); assert.equal(r.stdout,'Configuration valid\n'); assert(!r.stdout.includes('syntheticSecretOnly')); assert(!r.stderr.includes('syntheticSecretOnly'));
  assert.equal(fs.existsSync(f.value.data_dir),false);
});
test('starts on loopback with isolated empty data and shuts down', async t => {
  const f=fixture(t), holder=net.createServer(); holder.listen(0,'127.0.0.1'); await once(holder,'listening');
  f.value.port=holder.address().port; f.write(); await new Promise(resolve=>holder.close(resolve));
  const child=spawn(process.execPath,[launcher],{env:{...process.env,OPENBOT_ACCOUNT_CONFIG:f.config},stdio:['ignore','pipe','pipe']});
  t.after(()=>{if(child.exitCode===null)child.kill('SIGKILL')});
  const ready = new Promise((resolve,reject)=>{ let output='';child.stdout.on('data',c=>{output+=c;if(output.includes('listening on loopback'))resolve()});child.once('exit',()=>reject(new Error('launcher exited early')));setTimeout(()=>reject(new Error('startup timeout')),5000).unref();});
  await ready;
  const status=await new Promise((resolve,reject)=>{const req=require('node:http').get({host:'127.0.0.1',port:f.value.port,path:'/openbot-account/v1/session',headers:{host:'wave.sh.cn'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode))});req.on('error',reject)});assert.equal(status,401);
  assert.equal(fs.existsSync(path.join(f.value.data_dir,'platform-account.sqlite')),true);
  child.kill('SIGTERM'); const [code,signal]=await once(child,'exit'); assert.equal(code,0);assert.equal(signal,null);
});

test('online SQLite snapshots restore, retain only owned backups and reject unsafe paths', async t => {
  const f=fixture(t), source=path.join(f.root,'source'), copies=path.join(f.root,'copies');
  fs.mkdirSync(source,{mode:0o700});fs.mkdirSync(copies,{mode:0o700});
  const dbPath=path.join(source,'platform-account.sqlite'), db=new DatabaseSync(dbPath);
  fs.chmodSync(dbPath,0o600); db.exec('CREATE TABLE example(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO example VALUES (1,\'one\')');
  fs.writeFileSync(path.join(copies,'unrelated.sqlite'),'untouched',{mode:0o600});
  try {
    await backup({sourceDir:source,backupDir:copies,keep:2});
    db.exec("INSERT INTO example VALUES (2,'two')"); await backup({sourceDir:source,backupDir:copies,keep:2});
    db.exec("INSERT INTO example VALUES (3,'three')"); const result=await backup({sourceDir:source,backupDir:copies,keep:2});
    const restoredPath=path.join(copies,result.name), restored=new DatabaseSync(restoredPath,{readOnly:true});
    try { assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check,'ok');assert.equal(restored.prepare('SELECT count(*) AS n FROM example').get().n,3); }
    finally { restored.close(); }
    assert.equal(fs.statSync(restoredPath).mode & 0o777,0o600);
    assert.equal(fs.readdirSync(copies).filter(name=>/^openbot-.*\.sqlite$/.test(name)).length,2);
    assert.equal(fs.readFileSync(path.join(copies,'unrelated.sqlite'),'utf8'),'untouched');
    fs.chmodSync(copies,0o755);await assert.rejects(backup({sourceDir:source,backupDir:copies,keep:2}));
  } finally { db.close(); }
});

test('backs up a live candidate authority and restores its synthetic account and device', async t => {
  const f=fixture(t), source=path.join(f.root,'authority'), copies=path.join(f.root,'copies');
  fs.mkdirSync(copies,{mode:0o700});
  const app=await createPlatformAccountServer({directory:source,wechat:{appId:'synthetic-app',exchange:async()=>({openid:'synthetic-user'})}});
  try {
    const post=(p,body)=>fetch(app.url+p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const start=await (await post('/v1/auth/wechat/start',{deviceName:'test',installationId:randomUUID(),installationProof:randomBytes(32).toString('base64url')})).json();
    const state=new URL(start.qrUrl).searchParams.get('state');
    const scan=await fetch(start.qrUrl,{redirect:'manual'}),cookie=scan.headers.get('set-cookie').split(';')[0];
    const callback=await fetch(app.url+'/v1/auth/wechat/callback?state='+state+'&code=synthetic',{headers:{cookie}}), html=await callback.text();
    const csrf=html.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)[1];
    const confirm=await fetch(app.url+'/v1/auth/wechat/confirm',{method:'POST',headers:{origin:app.url,cookie,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({state,csrf})});assert.equal(confirm.status,200);
    const issued=await (await post('/v1/auth/wechat/poll',{flowId:start.flowId,flowProof:start.flowProof})).json();assert.equal(issued.status,'complete');
    const result=await backup({sourceDir:source,backupDir:copies,keep:2});
    const copy=new DatabaseSync(path.join(copies,result.name),{readOnly:true});
    try {assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check,'ok');assert.equal(copy.prepare('SELECT count(*) AS n FROM accounts').get().n,1);assert.equal(copy.prepare('SELECT count(*) AS n FROM sessions').get().n,1);assert.equal(copy.prepare('SELECT count(*) AS n FROM devices').get().n,1);}
    finally {copy.close();}
    const restoredDir=path.join(f.root,'restored');fs.mkdirSync(restoredDir,{mode:0o700});
    fs.copyFileSync(path.join(copies,result.name),path.join(restoredDir,'platform-account.sqlite'));fs.chmodSync(path.join(restoredDir,'platform-account.sqlite'),0o600);
    const restored=await createPlatformAccountServer({directory:restoredDir});
    try {const response=await fetch(restored.url+'/v1/session',{headers:{authorization:'Bearer '+issued.token}});assert.equal(response.status,200);const session=await response.json();assert.equal(session.account.id,issued.account.id);assert.equal(session.device.id,issued.device.id);}
    finally {await restored.close();}
  } finally {await app.close()}
});
