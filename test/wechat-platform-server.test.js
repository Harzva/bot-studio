'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID, randomBytes } = require('node:crypto');
const { createPlatformAccountServer } = require('../src/platform-account-server');
const { PlatformAccountClient } = require('../src/platform-account-client');
const token = () => randomBytes(32).toString('base64url');
const tmpBase = '/Volumes/SanDisk/OpenBot/wechat-login-20261110/test-tmp';

async function fixture(run, overrides={}){
  mkdirSync(tmpBase, { recursive:true, mode:0o700 });
  const dir=mkdtempSync(join(tmpBase, 'authority-')); let exchanges=0;
  let clock=Date.now(); const provider={beginDevice:async()=>({deviceCode:'test-code',userCode:'TEST-1234',verificationUri:'https://github.com/login/device',expiresIn:900,interval:1}),pollDevice:async()=>({status:'authorized',accessToken:'test-code',scopes:['read:user'],tokenType:'bearer',expiresIn:null}),identify:async()=>({id:'12345',login:'fixture',displayName:'Fixture'})};
  const server=await createPlatformAccountServer({directory:dir,provider,now:()=>clock,wechat:{appId:'synthetic-app',exchange:async(code)=>{exchanges++;return {openid:code}}}, ...overrides});
  async function post(path, body, extra={}) { return fetch(server.url+path,{method:'POST',headers:{'Content-Type':'application/json',...extra},body:JSON.stringify(body),redirect:'manual'}); }
  try { await run({server,post,dir,advance:ms=>clock+=ms,now:()=>clock,exchanges:()=>exchanges}); } finally { await server.close();rmSync(dir,{recursive:true,force:true}); }
}

test('synthetic WeChat scan binds authenticated device and supports lost-response recovery',()=>fixture(async({server,post,exchanges})=>{
  const input={deviceName:'Mac',installationId:randomUUID(),installationProof:token()};
  const flow=await (await post('/v1/auth/wechat/start',input)).json();
  assert.equal(new URL(flow.qrUrl).origin,server.url);
  const state=new URL(flow.qrUrl).searchParams.get('state');
  const scanned=await fetch(flow.qrUrl,{redirect:'manual'});assert.equal(scanned.status,302);
  const cookie=scanned.headers.get('set-cookie').split(';')[0];
  assert(!scanned.headers.get('location').includes(flow.flowProof));
  const callback=await fetch(server.url+'/v1/auth/wechat/callback?state='+state+'&code=synthetic-alice',{redirect:'manual',headers:{cookie}});
  assert.equal(callback.status,200);const html=await callback.text();
  const csrf=html.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)[1];
  const bad=await fetch(server.url+'/v1/auth/wechat/confirm',{method:'POST',headers:{origin:'https://evil.test',cookie,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({state,csrf})});assert.equal(bad.status,403);
  const confirm=await fetch(server.url+'/v1/auth/wechat/confirm',{method:'POST',headers:{origin:server.url,cookie,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({state,csrf})});assert.equal(confirm.status,200);
  const request={flowId:flow.flowId,flowProof:flow.flowProof};
  const wrong=await post('/v1/auth/wechat/poll',{...request,flowProof:token()});assert.notEqual(wrong.status,200);
  const result=await (await post('/v1/auth/wechat/poll',request)).json();assert.equal(result.status,'complete');assert.equal(result.account.provider,'wechat');
  const again=await (await post('/v1/auth/wechat/poll',request)).json();assert.equal(again.token,result.token);assert.equal(exchanges(),1);
  const me=await fetch(server.url+'/v1/session',{headers:{Authorization:'Bearer '+result.token}});assert.equal((await me.json()).account.id,result.account.id);
  assert.equal((await post('/v1/auth/wechat/cancel',request)).status,200);
  assert.equal((await fetch(server.url+'/v1/session',{headers:{Authorization:'Bearer '+result.token}})).status,401);
}));

test('real desktop client logs in using synthetic phone and preserves distinct GitHub account',()=>fixture(async({server,dir,advance,now})=>{
 let startResult;const fetchImpl=async(url,opts)=>{const r=await fetch(url,opts);if(url.endsWith('/v1/auth/wechat/start'))startResult=await r.clone().json();return r;};
 const safeStorage={isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'keychain',encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
 const c=new PlatformAccountClient({directory:join(dir,'desktop'),url:server.url,safeStorage,fetchImpl,now});
 try{
  const ui=await c.startWechat({deviceName:'Mac'});assert.equal(ui.flow.provider,'wechat');assert(!JSON.stringify(ui).includes(startResult.flowProof));
  const state=new URL(startResult.qrUrl).searchParams.get('state');const scan=await fetch(startResult.qrUrl,{redirect:'manual'});const cookie=scan.headers.get('set-cookie').split(';')[0];
  const response=await fetch(server.url+'/v1/auth/wechat/callback?state='+state+'&code=alice',{headers:{cookie}});const html=await response.text(),csrf=html.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)[1];
  await fetch(server.url+'/v1/auth/wechat/confirm',{method:'POST',headers:{origin:server.url,cookie,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({state,csrf})});
  advance(3001);const logged=await c.poll({flowId:ui.flow.id});assert.equal(logged.connected,true);assert.equal(logged.account.provider,'wechat');const wxId=logged.account.id;await c.logout({accountId:wxId});
  const gh=await c.start({deviceName:'Mac'});advance(1001);const github=await c.poll({flowId:gh.flow.id});assert.equal(github.account.provider,'github');assert.notEqual(github.account.id,wxId);
 }finally{await c.close()}
}));

test('server restart restores only encrypted recovery with original device proof',async()=>{
  mkdirSync(tmpBase,{recursive:true,mode:0o700});const dir=mkdtempSync(join(tmpBase,'restart-'));let clock=Date.now(),server;
  const options={directory:dir,now:()=>clock,wechat:{appId:'synthetic-app',exchange:async code=>({openid:code})}};
  try {
    server=await createPlatformAccountServer(options);const post=async(path,body)=>fetch(server.url+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const flow=await (await post('/v1/auth/wechat/start',{deviceName:'Mac',installationId:randomUUID(),installationProof:token()})).json(),state=new URL(flow.qrUrl).searchParams.get('state');
    const scan=await fetch(flow.qrUrl,{redirect:'manual'}),cookie=scan.headers.get('set-cookie').split(';')[0];
    const page=await fetch(server.url+'/v1/auth/wechat/callback?state='+state+'&code=alice',{headers:{cookie}}),html=await page.text(),csrf=html.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)[1];
    await fetch(server.url+'/v1/auth/wechat/confirm',{method:'POST',headers:{origin:server.url,cookie,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({state,csrf})});
    const request={flowId:flow.flowId,flowProof:flow.flowProof},result=await (await post('/v1/auth/wechat/poll',request)).json();
    const {DatabaseSync}=require('node:sqlite');const check=new DatabaseSync(join(dir,'platform-account.sqlite'),{readOnly:true});
    const row=check.prepare('SELECT proof_digest,payload FROM wechat_recovery').get();assert(!Buffer.from(row.payload).includes(Buffer.from(result.token)));assert(!row.proof_digest.includes(flow.flowProof));check.close();
    await server.close();server=await createPlatformAccountServer(options);
    assert.notEqual((await post('/v1/auth/wechat/poll',{...request,flowProof:token()})).status,200);
    const restored=await (await post('/v1/auth/wechat/poll',request)).json();assert.equal(restored.token,result.token);assert.equal(restored.account.id,result.account.id);
    assert.equal((await post('/v1/auth/wechat/cancel',request)).status,200);
    assert.equal((await fetch(server.url+'/v1/session',{headers:{Authorization:'Bearer '+result.token}})).status,401);
    clock+=60001;assert.notEqual((await post('/v1/auth/wechat/poll',request)).status,200);
  } finally {if(server)await server.close();rmSync(dir,{recursive:true,force:true})}
});

test('Wave prefix remains same-origin across device, QR, callback, cookie and confirmation',async()=>{
 mkdirSync(tmpBase,{recursive:true,mode:0o700}); const dir=mkdtempSync(join(tmpBase,'prefix-')); let server,clock=Date.now(), started;
 const publicBase='https://wave.sh.cn/openbot-account';
 const safeStorage={isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'keychain',encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
 try {
  server=await createPlatformAccountServer({directory:dir,now:()=>clock,trustedProxy:true,wechat:{publicOrigin:publicBase,appId:'synthetic-app',exchange:async code=>({openid:code})}});
  const rawRequest=(target,options={},host='wave.sh.cn')=>new Promise((resolve,reject)=>{
    const req=require('node:http').request(server.url+target,{method:options.method||'GET',headers:{...options.headers,host}},res=>{
      const chunks=[];res.on('data',b=>chunks.push(b));res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers})));
    });req.on('error',reject);if(options.body)req.write(String(options.body));req.end();
  });
  const viaProxy=async(url,options={})=>{
    const u=new URL(url); assert.equal(u.origin,'https://wave.sh.cn');
    const r=await rawRequest(u.pathname+u.search,options);
    if(u.pathname.endsWith('/wechat/start'))started=await r.clone().json();
    return r;
  };
  const c=new PlatformAccountClient({directory:join(dir,'desktop'),url:publicBase,safeStorage,fetchImpl:viaProxy,now:()=>clock});
  try {
   const ui=await c.startWechat({deviceName:'Mac'}); assert.equal(ui.flow.provider,'wechat');
   const qr=new URL(started.qrUrl),state=qr.searchParams.get('state'); assert.match(state,/^[a-f0-9]{64}$/); assert.equal(qr.pathname,'/openbot-account/v1/auth/wechat/scan');
   const scan=await viaProxy(qr.href); assert.equal(scan.status,302);assert.match(scan.headers.get('set-cookie'),/Path=\/openbot-account\/v1\/auth\/wechat\/;/); assert.match(scan.headers.get('set-cookie'),/; Secure/);
   const upstream=new URL(scan.headers.get('location'));assert.equal(upstream.searchParams.get('redirect_uri'),publicBase+'/v1/auth/wechat/callback');
   const cookie=scan.headers.get('set-cookie').split(';')[0];
   const cb=await viaProxy(publicBase+'/v1/auth/wechat/callback?state='+state+'&code=alice',{headers:{cookie}});assert.equal(cb.status,200);
   const html=await cb.text(),csrf=html.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)[1]; assert.match(html,/action="\/openbot-account\/v1\/auth\/wechat\/confirm"/);
   let confirm=await viaProxy(publicBase+'/v1/auth/wechat/confirm',{method:'POST',headers:{origin:'https://evil.test',cookie,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({state,csrf})});assert.equal(confirm.status,403);
   confirm=await viaProxy(publicBase+'/v1/auth/wechat/confirm',{method:'POST',headers:{origin:'https://wave.sh.cn',cookie,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({state,csrf})});assert.equal(confirm.status,200);
   clock+=3001;const result=await c.poll({flowId:ui.flow.id});assert.equal(result.connected,true);assert.equal(result.account.provider,'wechat');
   const spoof=await rawRequest('/openbot-account/v1/auth/wechat/start',{method:'POST',headers:{'content-type':'application/json','x-forwarded-host':'wave.sh.cn'},body:'{}'},'evil.test');assert.equal(spoof.status,403);
   const unprefixed=await rawRequest('/v1/auth/wechat/scan?state='+state);assert.equal(unprefixed.status,404);
  } finally {await c.close()}
 } finally {if(server)await server.close();rmSync(dir,{recursive:true,force:true})}
});

test('polling has a separate rate limit and cannot consume new login attempts',async()=>{
 await fixture(async({post})=>{
  const body={deviceName:'Mac',installationId:randomUUID(),installationProof:token()};
  const first=await (await post('/v1/auth/wechat/start',body)).json();
  for(let i=0;i<15;i++)assert.equal((await post('/v1/auth/wechat/poll',{flowId:first.flowId,flowProof:first.flowProof})).status,200);
  assert.equal((await post('/v1/auth/wechat/start',body)).status,200);
 });
});

test('controlled rate limits retain separate action buckets and ignore forwarded client addresses',async()=>{
 await fixture(async({post})=>{
  const input={deviceName:'Mac',installationId:randomUUID(),installationProof:token()};
  const first=await (await post('/v1/auth/wechat/start',input)).json();
  for(let i=0;i<3;i++)assert.equal((await post('/v1/auth/wechat/poll',{flowId:first.flowId,flowProof:first.flowProof})).status,200);
  const secondResponse=await post('/v1/auth/wechat/start',input);assert.equal(secondResponse.status,200);const second=await secondResponse.json();
  assert.equal((await post('/v1/auth/wechat/start',input,{'X-Forwarded-For':'203.0.113.5'})).status,429);
  assert.equal((await post('/v1/auth/wechat/cancel',{flowId:first.flowId,flowProof:first.flowProof})).status,200);
  assert.equal((await post('/v1/auth/wechat/cancel',{flowId:second.flowId,flowProof:second.flowProof},{'X-Forwarded-For':'203.0.113.7'})).status,429);
  assert.equal((await post('/v1/auth/github/start',input)).status,200);
  assert.equal((await post('/v1/auth/github/start',input)).status,429);
 },{rateLimits:{wechatStart:2,wechatPoll:10,wechatCancel:1,githubStart:1,githubStartGlobal:1}});
});

test('reject invalid or unknown configured limits before starting service',async()=>{
 const directory=join(tmpBase,'invalid-limit-must-not-be-created');
 for(const rateLimits of [{wechatStart:0},{wechatStart:12001},{wechatStart:1.1},{wechatStart:'2'},{unrecognized:5},null,[]]) {
  await assert.rejects(createPlatformAccountServer({directory,rateLimits}),/Invalid platform account rate limits/);
 }
});

test('desktop restart recovers unreceived issuance using encrypted flow proof and removes it after success',()=>fixture(async({server,dir,advance,now})=>{
 const crypto=require('node:crypto'),key=crypto.randomBytes(32); let startResult, drop=true;
 const safeStorage={isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'keychain',encryptString:s=>{const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv);return Buffer.concat([iv,cipher.update(s,'utf8'),cipher.final(),cipher.getAuthTag()]);},decryptString:b=>{const d=crypto.createDecipheriv('aes-256-gcm',key,b.subarray(0,12));d.setAuthTag(b.subarray(b.length-16));return Buffer.concat([d.update(b.subarray(12,-16)),d.final()]).toString('utf8');}};
 const fetchImpl=async(url,opts)=>{const r=await fetch(url,opts);if(url.endsWith('/wechat/start'))startResult=await r.clone().json();if(url.endsWith('/wechat/poll')&&drop){drop=false;await r.arrayBuffer();throw new Error('simulated response loss');}return r;};
 const opts={directory:join(dir,'desktop-restart'),url:server.url,safeStorage,fetchImpl,now};let c=new PlatformAccountClient(opts);
 try {
  const ui=await c.startWechat({deviceName:'Mac'}),state=new URL(startResult.qrUrl).searchParams.get('state');
  const diskFile=join(dir,'desktop-restart','accounts.enc'),read=()=>JSON.parse(require('node:fs').readFileSync(diskFile,'utf8'));
  assert(!Buffer.from(read().ciphertext,'base64').includes(Buffer.from(startResult.flowProof)));
  const scan=await fetch(startResult.qrUrl,{redirect:'manual'}),cookie=scan.headers.get('set-cookie').split(';')[0];
  const page=await fetch(server.url+'/v1/auth/wechat/callback?state='+state+'&code=alice',{headers:{cookie}}),html=await page.text(),csrf=html.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)[1];
  await fetch(server.url+'/v1/auth/wechat/confirm',{method:'POST',headers:{origin:server.url,cookie,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({state,csrf})});
  advance(3001);await assert.rejects(c.poll({flowId:ui.flow.id}),{code:'PLATFORM_OFFLINE'});await c.close();
  c=new PlatformAccountClient(opts);const restored=await c.snapshot();assert.equal(restored.flow.id,ui.flow.id);assert(!JSON.stringify(restored).includes(startResult.flowProof));
  advance(3001);const logged=await c.poll({flowId:ui.flow.id});assert.equal(logged.account.provider,'wechat');assert.equal(logged.connected,true);await c.close();
  c=new PlatformAccountClient(opts);const reopened=await c.snapshot();assert.equal(reopened.connected,true);assert.equal(reopened.flow,null);
  const stored=JSON.parse(safeStorage.decryptString(Buffer.from(read().ciphertext,'base64')));assert.equal(stored.wechatFlow,undefined);
 } finally {await c.close()}
}));

let chromium;
try { chromium=require('playwright-core').chromium; } catch {}
test('Chromium confirms with real same-origin form and keeps OAuth query out of referrer', {skip:!chromium}, async()=>{
 const net=require('node:net');const reservation=net.createServer();await new Promise((resolve,reject)=>reservation.once('error',reject).listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
 mkdirSync(tmpBase,{recursive:true,mode:0o700});const dir=mkdtempSync(join(tmpBase,'chromium-form-'));let server,browser;
 const origin=`http://127.0.0.1:${port}`,base=origin+'/openbot-account';
 try {
  server=await createPlatformAccountServer({directory:dir,host:'127.0.0.1',port,wechat:{publicOrigin:base,appId:'test-app',exchange:async code=>({openid:code})}});
  const post=(p,b,headers={})=>fetch(base+p,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(b)});
  const flow=await (await post('/v1/auth/wechat/start',{deviceName:'Mac',installationId:randomUUID(),installationProof:token()})).json();
  const state=new URL(flow.qrUrl).searchParams.get('state');const scan=await fetch(flow.qrUrl,{redirect:'manual'});assert.equal(scan.headers.get('referrer-policy'),'no-referrer');
  const cookie=scan.headers.get('set-cookie').split(';')[0],cookieValue=cookie.split('=')[1];
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  const context=await browser.newContext({viewport:{width:360,height:740},isMobile:true,hasTouch:true});await context.addCookies([{name:'ob_wx_phone',value:cookieValue,domain:'127.0.0.1',path:'/openbot-account/v1/auth/wechat/'}]);
  const page=await context.newPage(),callbackUrl=base+'/v1/auth/wechat/callback?state='+state+'&code=synthetic-user';
  const response=await page.goto(callbackUrl);assert.equal(response.status(),200);assert.equal(response.headers()['referrer-policy'],'origin');
  const evidence=process.env.OPENBOT_ACCOUNT_PAGE_EVIDENCE;
  const capture=name=>evidence&&page.screenshot({path:join(evidence,name)});
  assert.equal(await page.locator('.bs-public-brand').innerText(),'Bot Studio');
  assert.equal(await page.locator('.account-pair strong').innerText(),flow.label);
  assert.equal(await page.getByRole('heading',{name:'确认这次登录'}).count(),1);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await capture('wechat-confirmation-360.png');
  const csrf=await page.locator('input[name=csrf]').inputValue();
  const invalid=async(headers,body)=>fetch(base+'/v1/auth/wechat/confirm',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',...headers},body:new URLSearchParams(body)});
  assert.equal((await invalid({origin:'null',cookie},{state,csrf})).status,403);
  assert.equal((await invalid({origin:'https://attacker.test',cookie},{state,csrf})).status,403);
  assert.equal((await invalid({cookie},{state,csrf})).status,403);
  assert.equal((await invalid({origin,cookie,'content-type':'application/json'},{state,csrf})).status,403);
  assert.notEqual((await invalid({origin},{state,csrf})).status,200);
  assert.notEqual((await invalid({origin,cookie},{state,csrf:token()})).status,200);
  const requestPromise=page.waitForRequest(r=>r.method()==='POST'&&r.url()===base+'/v1/auth/wechat/confirm');
  const confirmedPromise=page.waitForResponse(r=>r.request().method()==='POST'&&r.url()===base+'/v1/auth/wechat/confirm');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(()=>document.activeElement===document.querySelector('button[type=submit]')),true);
  await page.keyboard.press('Enter');const request=await requestPromise,confirmed=await confirmedPromise;
  assert.equal(confirmed.status(),200);assert.equal(confirmed.headers()['referrer-policy'],'no-referrer');
  const sent=await request.allHeaders();assert.equal(sent.origin,origin);assert.equal(sent.referer,origin+'/');assert(!sent.referer.includes(state));assert(!sent.referer.includes('synthetic-user'));
  await page.getByRole('heading',{name:'微信登录已确认'}).waitFor();
  assert.equal(await page.locator('.bs-public-brand').innerText(),'Bot Studio');
  assert.equal(await page.locator('form').count(),0);
  await capture('wechat-approved-360.png');
  const result=await (await post('/v1/auth/wechat/poll',{flowId:flow.flowId,flowProof:flow.flowProof})).json();assert.equal(result.status,'complete');
  const staleApi=await fetch(flow.qrUrl,{redirect:'manual'});
  assert.equal(staleApi.status,500);
  assert.deepEqual(await staleApi.json(),{error:'server_error'});
  const staleBrowser=await page.goto(flow.qrUrl);
  assert.equal(staleBrowser.status(),staleApi.status);assert.equal(staleBrowser.headers()['referrer-policy'],'no-referrer');
  assert.equal(await page.getByRole('heading',{name:'无法完成微信登录'}).count(),1);
  assert.equal(await page.locator('.bs-public-brand').innerText(),'Bot Studio');
  assert.match(await page.locator('main').innerText(),/重新获取二维码/);
  assert(!((await staleBrowser.text()).includes(state)));
  await capture('wechat-used-code-360.png');
 } finally {if(browser)await browser.close();if(server)await server.close();rmSync(dir,{recursive:true,force:true})}
});
