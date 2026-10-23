import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {createTestIdP,CookieJar} from './fixtures/team-sso-idp.mjs';
const require=createRequire(import.meta.url),root=path.resolve(import.meta.dirname,'..');
async function portableSSO(t,kit,work){
  // The kit deliberately ships a lockfile, not node_modules. Reuse the already
  // installed locked test dependencies; every identity module comes from tar.
  fs.symlinkSync(path.join(root,'services/team-identity/node_modules'),path.join(kit,'services/team-identity/node_modules'),'dir');
  const {createIdentityService}=await import(pathToFileURL(path.join(kit,'services/team-identity/index.mjs')).href);
  const {loadSSOConfig}=await import(pathToFileURL(path.join(kit,'services/team-identity/sso-config.mjs')).href);
  const {createHumanTeamServer}=require(path.join(kit,'src/human-team-server.js'));
  const {HumanTeamClient}=require('../src/human-team-client.js');
  const idp=await createTestIdP(t),failures=[];
  let identity,url,team,client;
  const server=createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const response=await identity.handler(new Request(url+req.url,{method:req.method,headers:req.headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})}));
      const headers=Object.fromEntries(response.headers);if(response.headers.getSetCookie().length)headers['set-cookie']=response.headers.getSetCookie();
      res.writeHead(response.status,headers);res.end(Buffer.from(await response.arrayBuffer()));
    }catch(error){failures.push(error);res.writeHead(500);res.end('{}');}
  });
  try{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));url=`http://127.0.0.1:${server.address().port}`;
    const config=path.join(work,'private-sso.json');
    fs.writeFileSync(config,JSON.stringify({providers:[{id:'company',name:'Portable Company',issuer:idp.origin,clientId:'openbot-test',clientSecret:'test-secret',allowedEmailDomains:['example.test']}]}),{mode:0o600});
    identity=await createIdentityService({dir:path.join(work,'kit-identity-data'),baseURL:url,secret:'kit-only-private-sso-identity-secret-at-least32',sendOTP:async()=>{throw Error('SSO must not invoke SMTP');},ssoProviders:loadSSOConfig(config)});
    team=await createHumanTeamServer({dir:path.join(work,'kit-sso-team'),identityURL:url});
    client=new HumanTeamClient({dir:path.join(work,'kit-sso-client'),persistSession:false});
    await client.configure({identityURL:url,nodeURL:team.url});
    assert.deepEqual(await client.ssoProviders(),{ok:true,providers:[{id:'company',name:'Portable Company'}]});
    const started=await client.beginSSO({providerId:'company'}),jar=new CookieJar();
    const launch=await fetch(started.authorizationURL,{redirect:'manual'});assert.equal(launch.status,302);jar.absorb(launch);
    const authorization=new URL(launch.headers.get('location'));assert.equal(authorization.origin,idp.origin);
    const granted=await fetch(authorization,{redirect:'manual'});assert.equal(granted.status,302);
    const callback=await fetch(granted.headers.get('location'),{redirect:'manual',headers:{cookie:jar.header}});
    assert.ok([302,303].includes(callback.status));assert.equal(callback.headers.get('set-auth-token'),null);jar.absorb(callback);
    assert.equal(callback.headers.getSetCookie().some(c=>/session[_-](?:token|data)=/i.test(c)),false);
    const finish=await fetch(new URL(callback.headers.get('location'),url),{headers:{cookie:jar.header}});
    assert.equal(finish.status,200);const html=await finish.text();assert.match(html,/alice@example\.test/);assert.equal(html.includes(started.confirmationCode),false);
    const fields={};for(const match of html.matchAll(/<input\b[^>]*>/gi)){
      const attrs=Object.fromEntries([...match[0].matchAll(/([\w-]+)=["']([^"']*)["']/g)].map(m=>[m[1],m[2]]));if(attrs.name)fields[attrs.name]=attrs.value;
    }
    assert.ok(fields.flowId);assert.ok(fields.csrfToken);
    assert.deepEqual(await client.pollSSO(),{ok:true,pending:true});
    const approved=await fetch(url+'/api/auth/team-sso/approve',{method:'POST',redirect:'manual',headers:{origin:url,cookie:jar.header,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({flowId:fields.flowId,csrfToken:fields.csrfToken,code:started.confirmationCode,decision:'approve'})});
    assert.ok([302,303].includes(approved.status));assert.equal(approved.headers.get('set-auth-token'),null);
    const signed=await client.pollSSO();assert.equal(signed.signedIn,true);assert.equal(signed.user.email,'alice@example.test');
    assert.equal((await client.principal()).emailVerified,true);
    assert.deepEqual((await client.request('state')).teams,[],'packaged identity grants no automatic membership');
    const created=await client.request('createTeam',{name:'SSO portable center',operationId:'kit_sso_create_team'});
    assert.ok(created.result.teamId,'packaged team node accepts the packaged identity bearer');
    assert.equal(JSON.parse(fs.readFileSync(path.join(work,'kit-sso-client/settings.json'))).credential,undefined);
    assert.equal(idp.requests.filter(request=>request.path==='/token').length,1);
    assert.deepEqual(failures,[]);
  }finally{
    client?.close();await team?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));identity?.close();
  }
}
test('center kit is byte-verified, boots shared team/assets and real SSO identity, and persists receipts',{timeout:30000},async t=>{
  const work=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-center-kit-')),out=path.join(work,'kit'),unpacked=path.join(work,'unpacked');
  let service; t.after(async()=>{await service?.close();fs.rmSync(work,{recursive:true,force:true});});
  const built=JSON.parse(execFileSync(process.execPath,[path.join(root,'scripts/build-company-kit.mjs'),out],{encoding:'utf8'}));
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(built.archive)).digest('hex'),built.sha256);
  fs.mkdirSync(unpacked);execFileSync('/usr/bin/tar',['-xzf',built.archive,'-C',unpacked]);const kit=path.join(unpacked,'kit');
  const manifest=JSON.parse(fs.readFileSync(path.join(kit,'MANIFEST.json')));assert.equal(manifest.version,require('../package.json').version);
  for(const [file,sha]of Object.entries(manifest.files)){assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(kit,file))).digest('hex'),sha);assert.doesNotMatch(file,/node_modules|\.sqlite|auth\.json/);}
  for(const file of ['sso-config.mjs','sso-provider.mjs','sso-bridge.mjs','sso-page.mjs'].map(name=>'services/team-identity/'+name).concat('docs/team-sso-lan.md'))assert.ok(Object.hasOwn(manifest.files,file),`missing packaged SSO dependency: ${file}`);
  const examples=Object.keys(manifest.files).filter(file=>file.startsWith('deploy/company/sso/'));
  assert.ok(examples.length>0,'private SSO deployment examples ship in the verified runtime closure');
  assert.ok(examples.some(file=>/example/.test(file)),'SSO examples are identifiable without containing live secrets');
  const {createHumanTeamServer}=require(path.join(kit,'src/human-team-server.js'));
  const principal={issuer:'https://fixture.example.test',id:'alice',email:'alice@example.test',name:'Alice',sessionId:'isolated-fixture',emailVerified:true};
  const options={dir:path.join(work,'data'),verify:async h=>h.get('authorization')==='Bearer owned-fixture'?principal:null};
  service=await createHumanTeamServer(options);
  const call=async(route,data)=>{const response=await fetch(service.url+route,{method:'POST',headers:{authorization:'Bearer owned-fixture','content-type':'application/json'},body:JSON.stringify(data)});assert.equal(response.status,200);return response.json();};
  const teamId=(await call('/api/human-team/createTeam',{name:'Portable center',operationId:'create_kit_team'})).result.teamId;
  const deviceId=(await call('/api/assets/registerDevice',{teamId,deviceId:'portable_device',operationId:'register_device'})).deviceId;
  const record={schema:'openbot.company-source/1',deviceId,sourceId:'openbot-native',nativeId:'one_thread',revision:1,kind:'chat',title:'Kit smoke',visibility:'team',messages:[{id:'message_1',role:'user',text:'Receipt persists after normal restart.'}],coverage:{status:'complete'}};
  assert.equal((await call('/api/assets/putSource',{teamId,record,operationId:'upload_kit_record'})).committed,true);
  await service.close();service=await createHumanTeamServer(options);
  const records=(await call('/api/assets/search',{teamId,query:'Receipt'})).records;assert.equal(records.length,1);
  const consolePage=await fetch(service.url+'/teams/'+teamId+'/console/');assert.equal(consolePage.status,200);assert.match(await consolePage.text(),/console.js/);
  await portableSSO(t,kit,work);
});
