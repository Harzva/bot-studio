import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync,spawn} from 'node:child_process';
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
async function portableEmployees(kit,work){
  // portableSSO installed only a link to the existing locked dependencies. This
  // smoke executes the extracted CLI/modules; it does not test a fresh npm install.
  const probe=createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
  const origin=`http://127.0.0.1:${port}`,data=path.join(work,'kit-employee-identity'),file=path.join(work,'kit-employee-bootstrap.json');
  const secret='portable-employee-cli-private-secret-long32',temporary='Portable-initial-password-2026!',password='Portable-admin-password-2026!',employeePassword='Portable-employee-password-2026!';
  const env={...process.env,MAIL_PROVIDER:'none',BETTER_AUTH_SECRET:secret,BETTER_AUTH_URL:origin};
  for(const name of Object.keys(env))if(/^(SMTP_|AGENTLY_|OPENBOT_SSO_CONFIG$|BETTER_AUTH_TRUSTED_ORIGINS$)/.test(name))delete env[name];
  fs.writeFileSync(file,JSON.stringify({employeeNumber:'kit.admin',name:'Portable administrator',password:temporary}),{mode:0o600});
  const output=execFileSync(process.execPath,[path.join(kit,'services/team-identity/manage-employees.mjs'),'bootstrap-admin','--data',data,'--file',file],{cwd:kit,env,encoding:'utf8',timeout:15000});
  assert.deepEqual(JSON.parse(output),{ok:true,employeeNumber:'kit.admin',mustChangePassword:true});assert.equal(output.includes(temporary),false);
  const child=spawn(process.execPath,[path.join(kit,'services/team-identity/cli.mjs'),'--data',data,'--host','127.0.0.1','--port',String(port)],{cwd:kit,env,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='',service;
  const exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
  try{
    await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('packaged employee identity did not start')),15000);child.stdout.on('data',chunk=>{stdout+=chunk;if(stdout.includes('OpenBot identity listening')){clearTimeout(timer);resolve();}});child.stderr.on('data',chunk=>{stderr+=chunk;});child.once('error',error=>{clearTimeout(timer);reject(error);});child.once('exit',()=>{clearTimeout(timer);reject(Error('packaged identity exited before readiness'));});});
    const auth=async(route,body,token)=>{const response=await fetch(origin+'/api/auth'+route,{method:body===undefined?'GET':'POST',headers:{...(body===undefined?{}:{origin,'content-type':'application/json'}),...(token?{authorization:'Bearer '+token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});assert.equal(response.status,200,await response.clone().text());return {body:await response.json(),token:response.headers.get('set-auth-token')};};
    assert.deepEqual((await auth('/employees/capabilities')).body,{ok:true,passwordLogin:true,emailLogin:false,emailBinding:false});
    const adminFirst=await auth('/employees/sign-in',{employeeNumber:'kit.admin',password:temporary});assert.equal(adminFirst.body.user.mustChangePassword,true);assert.equal(adminFirst.body.user.email,null);
    const admin=await auth('/employees/change-password',{currentPassword:temporary,newPassword:password},adminFirst.token);assert.equal(admin.body.user.id,adminFirst.body.user.id);assert.equal(admin.body.user.isAccountAdmin,true);
    const created=await auth('/employees/admin/create',{employeeNumber:'KIT.001',name:'Portable employee',password:temporary},admin.token);assert.equal(created.body.employee.isAccountAdmin,false);
    const {createHumanTeamServer}=require(path.join(kit,'src/human-team-server.js'));
    const options={dir:path.join(work,'kit-employee-business'),identityURL:origin};service=await createHumanTeamServer(options);
    const call=async(token,action,value={})=>{const response=await fetch(service.url+'/api/human-team/'+action,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(value)});return {status:response.status,body:await response.json()};};
    const team=await call(admin.token,'createTeam',{name:'Portable employee team',operationId:'portable_employee_team'});assert.equal(team.status,200);const teamId=team.body.result.teamId;
    const assigned=await call(admin.token,'addEmployee',{teamId,employeeNumber:'kit.001',departmentIds:[],operationId:'portable_employee_assign'});assert.equal(assigned.status,200);
    const first=await auth('/employees/sign-in',{employeeNumber:'kit.001',password:temporary});assert.equal((await call(first.token,'state')).status,401);
    const ready=await auth('/employees/change-password',{currentPassword:temporary,newPassword:employeePassword},first.token);assert.equal(ready.body.user.id,created.body.employee.id);assert.equal(ready.body.user.email,null);assert.equal(ready.body.user.mustChangePassword,false);
    const before=await call(ready.token,'state');assert.equal(before.status,200);assert.equal(before.body.teams[0].id,teamId);assert.equal(before.body.account.employeeNumber,'kit.001');
    const session=(await auth('/get-session',undefined,ready.token)).body;assert.ok(session.session.id);assert.equal(session.user.email,null);
    await service.close();service=await createHumanTeamServer(options);
    const after=await call(ready.token,'state');assert.equal(after.status,200);assert.equal(after.body.account.id,before.body.account.id);assert.equal(after.body.teams[0].id,teamId);
    assert.equal((await auth('/get-session',undefined,ready.token)).body.session.id,session.session.id,'business restart retains the real identity session');
    for(const value of [secret,temporary,password,employeePassword])assert.equal((stdout+stderr).includes(value),false);
  }finally{
    await service?.close();if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
    const result=await Promise.race([exited,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('packaged daemon did not stop')),10000);timer.unref();})]);assert.equal(result.code,0);
  }
}
test('center kit is byte-verified, boots shared team/assets, real SSO and no-mail employees, and persists receipts',{timeout:60000},async t=>{
  const work=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-center-kit-')),out=path.join(work,'kit'),unpacked=path.join(work,'unpacked');
  let service; t.after(async()=>{await service?.close();fs.rmSync(work,{recursive:true,force:true});});
  const built=JSON.parse(execFileSync(process.execPath,[path.join(root,'scripts/build-company-kit.mjs'),out],{encoding:'utf8'}));
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(built.archive)).digest('hex'),built.sha256);
  fs.mkdirSync(unpacked);execFileSync('/usr/bin/tar',['-xzf',built.archive,'-C',unpacked]);const kit=path.join(unpacked,'kit');
  const manifest=JSON.parse(fs.readFileSync(path.join(kit,'MANIFEST.json')));assert.equal(manifest.version,require('../package.json').version);
  const archiveFiles=execFileSync('/usr/bin/tar',['-tzf',built.archive],{encoding:'utf8'}).trim().split('\n').filter(file=>!file.endsWith('/'));
  assert.deepEqual(archiveFiles.sort(),Object.keys(manifest.files).concat('MANIFEST.json').map(file=>'kit/'+file).sort(),'portable archive contains only its declared source closure, without OS metadata or private files');
  for(const [file,sha]of Object.entries(manifest.files)){assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(kit,file))).digest('hex'),sha);assert.doesNotMatch(file,/node_modules|\.sqlite|auth\.json/);}
  for(const file of ['package.json','package-lock.json','src/mika-relay-hub.js','src/human-team-execution-protocol.js','src/human-team-collaboration.js','src/device-network-hub.js','src/device-network-protocol.js'])assert.ok(Object.hasOwn(manifest.files,file),`packaged team dependency is declared and hash-verified: ${file}`);
  for(const file of ['sso-config.mjs','sso-provider.mjs','sso-bridge.mjs','sso-page.mjs'].map(name=>'services/team-identity/'+name).concat('docs/team-sso-lan.md'))assert.ok(Object.hasOwn(manifest.files,file),`missing packaged SSO dependency: ${file}`);
  const examples=Object.keys(manifest.files).filter(file=>file.startsWith('deploy/company/sso/'));
  assert.ok(examples.length>0,'private SSO deployment examples ship in the verified runtime closure');
  assert.ok(examples.some(file=>/example/.test(file)),'SSO examples are identifiable without containing live secrets');
  for(const file of ['services/team-identity/employees.mjs','services/team-identity/manage-employees.mjs','src/human-team-principal.js','docs/team-employees-lan.md','deploy/company/employees/identity.env.example','deploy/company/employees/Caddyfile.example','deploy/company/employees/bootstrap-admin.example.json'])assert.ok(Object.hasOwn(manifest.files,file),`missing packaged employee dependency: ${file}`);
  const lock=require(path.join(kit,'package-lock.json'));
  assert.deepEqual(lock.packages['node_modules/ws'],require('../package-lock.json').packages['node_modules/ws']);
  assert.equal(require('ws/package.json').version,lock.packages['node_modules/ws'].version);
  // Mirror only the locked WebSocket dependency, never the desktop dependency tree.
  fs.mkdirSync(path.join(kit,'node_modules'));
  fs.symlinkSync(path.dirname(require.resolve('ws/package.json')),path.join(kit,'node_modules','ws'),'dir');
  const {createHumanTeamServer}=require(path.join(kit,'src/human-team-server.js'));
  const principal={issuer:'https://fixture.example.test',id:'alice',email:'alice@example.test',name:'Alice',sessionId:'isolated-fixture',emailVerified:true};
  const options={dir:path.join(work,'data'),verify:async h=>h.get('authorization')==='Bearer owned-fixture'?principal:null};
  service=await createHumanTeamServer(options);
  const call=async(route,data)=>{const response=await fetch(service.url+route,{method:'POST',headers:{authorization:'Bearer owned-fixture','content-type':'application/json'},body:JSON.stringify(data)});assert.equal(response.status,200);return response.json();};
  const teamId=(await call('/api/human-team/createTeam',{name:'Portable center',operationId:'create_kit_team'})).result.teamId;
  const inbox=await call('/api/human-team/collaboration',{});assert.deepEqual(inbox.tasks,[],'packaged collaboration endpoint starts with no tasks');
  const catalog=await call('/api/human-team/teamResources',{teamId,action:'catalog'});
  assert.deepEqual(catalog.templates,[],'packaged team template service uses the shared team authority');
  const deviceId=(await call('/api/assets/registerDevice',{teamId,deviceId:'portable_device',operationId:'register_device'})).deviceId;
  const record={schema:'openbot.company-source/1',deviceId,sourceId:'openbot-native',nativeId:'one_thread',revision:1,kind:'chat',title:'Kit smoke',visibility:'team',messages:[{id:'message_1',role:'user',text:'Receipt persists after normal restart.'}],coverage:{status:'complete'}};
  assert.equal((await call('/api/assets/putSource',{teamId,record,operationId:'upload_kit_record'})).committed,true);
  await service.close();service=await createHumanTeamServer(options);
  const records=(await call('/api/assets/search',{teamId,query:'Receipt'})).records;assert.equal(records.length,1);
  const consolePage=await fetch(service.url+'/teams/'+teamId+'/console/');assert.equal(consolePage.status,200);assert.match(await consolePage.text(),/console.js/);
  await portableSSO(t,kit,work);
  await portableEmployees(kit,work);
});
