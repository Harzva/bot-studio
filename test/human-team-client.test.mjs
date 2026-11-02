import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,stat,chmod,link,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { createIdentityService } from '../services/team-identity/index.mjs';
import clientModule from '../src/human-team-client.js';
const {HumanTeamClient}=clientModule;
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const encrypt=t=>Buffer.from(t).map(b=>b^0x55); // Deliberately fake encryption fixture, not production crypto.
const decrypt=b=>Buffer.from(b).map(n=>n^0x55).toString();
async function fixture(t){
 const dir=await mkdtemp(join(tmpdir(),'openbot-client-')),codes=[];let identity,url;
 const server=createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);if(req.url.startsWith('/api/human-team/')){res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');return;}const r=await identity.handler(new Request(url+req.url,{method:req.method,headers:req.headers,...(req.method==='GET'?{}:{body:Buffer.concat(chunks)})}));res.writeHead(r.status,Object.fromEntries(r.headers));res.end(Buffer.from(await r.arrayBuffer()));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));url=`http://127.0.0.1:${server.address().port}`;
 identity=await createIdentityService({dir:join(dir,'identity'),baseURL:url,secret:'test-private-client-identity-secret-at-least32',sendOTP:async c=>{codes.push(c);}});
 const clients=[];function client(fetch,options={}){const c=new HumanTeamClient({dir:join(dir,'client'),encrypt,decrypt,...(fetch?{fetch}:{}),...options});clients.push(c);return c;}
 t.after(async()=>{for(const c of clients)c.close();await new Promise(r=>server.close(r));identity.close();await rm(dir,{recursive:true,force:true});});
 async function login(c,email='alice@example.com'){await c.sendCode({email});return c.signIn({email,otp:codes.at(-1).otp,name:email.split('@')[0]});}
 return {dir,url,codes,client,login};
}
test('native client real OTP, encrypted persistence, stable restart and server-first signout',async t=>{
 const f=await fixture(t);const c=f.client();assert.deepEqual(await c.status(),{ok:true,configured:false,signedIn:false});
 await c.configure({identityURL:f.url+'/',nodeURL:f.url});const login=await f.login(c);assert.equal(login.signedIn,true);
 const token=c.authorization().slice(7),principal=await c.principal();assert.ok(principal.sessionId);assert.equal(principal.emailVerified,true);
 const publicJSON=JSON.stringify(await c.status());assert.equal(publicJSON.includes(token),false);assert.equal(publicJSON.includes(principal.sessionId),false);
 const file=join(f.dir,'client','settings.json'),stored=await readFile(file,'utf8');assert.equal(stored.includes(token),false);assert.equal(stored.includes(principal.sessionId),false);assert.equal((await stat(file)).mode&0o777,0o600);
 c.close();const reopened=f.client();assert.equal((await reopened.status()).user.id,principal.id);assert.equal((await reopened.principal()).sessionId,principal.sessionId);
 assert.deepEqual(await reopened.request('state',{}),{ok:true});await assert.rejects(reopened.request('executeCode',{}),/INVALID_ACTION/);
 await assert.rejects(reopened.configure({identityURL:f.url,nodeURL:f.url}),/SIGN_OUT_REQUIRED/);
 await reopened.signOut();assert.equal((await reopened.status()).signedIn,false);assert.equal(JSON.parse(await readFile(file,'utf8')).credential,undefined);
 const session=await fetch(f.url+'/api/auth/get-session',{headers:{authorization:'Bearer '+token}});assert.equal(await session.json(),null);
});
test('memory-only pilot never opens a keychain or persists a login credential',async t=>{
 const f=await fixture(t),forbidden=()=>{throw Error('Keychain must not be touched');};
 const c=f.client(undefined,{persistSession:false,encrypt:forbidden,decrypt:forbidden});
 await c.configure({identityURL:f.url,nodeURL:f.url});await f.login(c);const first=await c.principal();
 const saved=JSON.parse(await readFile(join(f.dir,'client','settings.json'),'utf8'));assert.equal(saved.credential,undefined);assert.equal(JSON.stringify(saved).includes(c.authorization().slice(7)),false);
 c.close();const next=f.client(undefined,{persistSession:false,encrypt:forbidden,decrypt:forbidden});assert.equal((await next.status()).signedIn,false);
 await f.login(next);assert.equal((await next.principal()).id,first.id,'email verification returns the same durable account');
});
test('origin and private-store validation fail closed',async t=>{
 const f=await fixture(t),c=f.client();
 for(const bad of ['http://localhost:4319','http://example.com','http://127.1','https://user:pass@example.com','https://example.com/path','https://example.com?x=1','https://example.com#frag',''])await assert.rejects(c.configure({identityURL:bad,nodeURL:f.url}),/INVALID_URL|HTTPS_REQUIRED/);
 await c.configure({identityURL:'https://EXAMPLE.com:443/',nodeURL:f.url});assert.equal((await c.status()).identityURL,'https://example.com');
 await chmod(join(f.dir,'client','settings.json'),0o644);assert.throws(()=>f.client(),/UNSAFE_STORE/);
 await chmod(join(f.dir,'client','settings.json'),0o600);await link(join(f.dir,'client','settings.json'),join(f.dir,'hardlinked-settings'));assert.throws(()=>f.client(),/UNSAFE_STORE/);
});
test('redirect never forwards bearer and signout failure retains retryable credential',async t=>{
 const f=await fixture(t);let failSignOut=false;
 const c=f.client((url,opts)=>{if(failSignOut&&url.endsWith('/sign-out'))return Promise.reject(new Error('SECRET-PROVIDER-DETAIL'));return fetch(url,opts);});
 let stolen=0;const sink=createServer((req,res)=>{stolen++;res.end('{}');});await new Promise(r=>sink.listen(0,'127.0.0.1',r));
 const redirect=createServer((req,res)=>{res.writeHead(302,{location:`http://127.0.0.1:${sink.address().port}/sink`});res.end();});await new Promise(r=>redirect.listen(0,'127.0.0.1',r));
 t.after(async()=>{await new Promise(r=>redirect.close(r));await new Promise(r=>sink.close(r));});
 await c.configure({identityURL:f.url,nodeURL:`http://127.0.0.1:${redirect.address().port}`});await f.login(c);const before=c.authorization();
 await assert.rejects(c.request('state',{}),/HT_CLIENT_NETWORK/);assert.equal(stolen,0);
 failSignOut=true;await assert.rejects(c.signOut(),/HT_CLIENT_NETWORK/);assert.equal(c.authorization(),before);
 failSignOut=false;await c.signOut();assert.equal((await c.status()).signedIn,false);
});
test('late old status cannot erase new session and configuration waits for authentication',async t=>{
 const f=await fixture(t);let delay=false,gate;
 const c=f.client((url,opts)=>{if(delay&&url.endsWith('/get-session')){delay=false;gate=deferred();return gate.promise;}return fetch(url,opts);});
 await c.configure({identityURL:f.url,nodeURL:f.url});await f.login(c);
 delay=true;const oldStatus=c.status();await new Promise(r=>setImmediate(r));assert.ok(gate);
 await c.sendCode({email:'bob@example.com'});const signing=c.signIn({email:'bob@example.com',otp:f.codes.at(-1).otp,name:'bob'});
 const configure=c.configure({identityURL:f.url,nodeURL:f.url});
 await signing;await assert.rejects(configure,/SIGN_OUT_REQUIRED/);const newAuthorization=c.authorization();
 gate.resolve(new Response('null',{headers:{'content-type':'application/json'}}));const state=await oldStatus;
 assert.equal(state.user.email,'bob@example.com');assert.equal(c.authorization(),newAuthorization);assert.equal((await c.status()).signedIn,true);
});

test('unverified session cannot persist bearer and oversized responses are rejected',async t=>{
 const f=await fixture(t);let unverified=true;
 const c=f.client((url,options)=>{
  if(unverified&&url.endsWith('/get-session'))return Promise.resolve(new Response(JSON.stringify({user:{id:'unverified',email:'alice@example.com',emailVerified:false},session:{id:'session',expiresAt:new Date(Date.now()+60000).toISOString()}})));
  if(url.includes('/api/human-team/'))return Promise.resolve(new Response('x'.repeat(2*1024*1024+1)));
  return fetch(url,options);
 });
 await c.configure({identityURL:f.url,nodeURL:f.url});await assert.rejects(f.login(c),/AUTH_REQUIRED/);
 assert.equal(JSON.parse(await readFile(join(f.dir,'client','settings.json'),'utf8')).credential,undefined);
 unverified=false;await f.login(c);await assert.rejects(c.request('state'),/RESPONSE_TOO_LARGE/);
});

test('only strict human-team error codes survive remote error redaction',async t=>{
 const f=await fixture(t);let code='HT_FORBIDDEN';
 const c=f.client((url,opts)=>url.includes('/api/human-team/')?Promise.resolve(new Response(JSON.stringify({code,message:'PRIVATE-PROVIDER-SECRET'}),{status:403})):fetch(url,opts));
 await c.configure({identityURL:f.url,nodeURL:f.url});await f.login(c);
 await assert.rejects(c.request('state'),e=>e.code==='HT_FORBIDDEN'&&e.message==='HT_FORBIDDEN');
 code='SECRET-PROVIDER-DETAIL';await assert.rejects(c.request('state'),e=>e.code==='HT_CLIENT_REQUEST_FAILED'&&!e.message.includes('PRIVATE'));
});
