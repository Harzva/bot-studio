import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createIdentityService} from '../services/team-identity/index.mjs';
import desktopModule from '../src/human-team-desktop.js';

test('real email identity sessions auto-enroll desktop devices, isolate another user, preserve device id on relogin and revoke',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-network-identity-')),codes=[],apps=[];
  let identity,url;
  const server=http.createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    const response=await identity.handler(new Request(url+req.url,{method:req.method,headers:req.headers,...(req.method==='GET'?{}:{body:Buffer.concat(chunks)})}));
    res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
  });await new Promise(r=>server.listen(0,'127.0.0.1',r));url='http://127.0.0.1:'+server.address().port;
  identity=await createIdentityService({dir:path.join(dir,'identity'),baseURL:url,secret:'controlled-network-test-identity-only-secret',sendOTP:async value=>codes.push(value)});
  t.after(async()=>{for(const a of apps.reverse())await a.close();await new Promise(r=>server.close(r));identity.close();fs.rmSync(dir,{recursive:true,force:true});});
  async function app(name){const a=await desktopModule.createHumanTeamDesktop({dir:path.join(dir,name),persistSession:false,getBots:()=>[],getPrimaryBotId:()=>'',model:{available:()=>false},pollMs:15000});apps.push(a);return a;}
  const a=await app('laptop'),b=await app('phone'),c=await app('stranger');
  const nodeURL=(await a.handle('startLocalNode',{identityURL:url})).result.nodeURL;
  async function login(client,email){await client.handle('configure',{identityURL:url,nodeURL});await client.handle('sendCode',{email});await client.handle('signIn',{email,otp:codes.at(-1).otp});return client.handle('status');}
  const first=await login(a,'owner@example.com'),second=await login(b,'owner@example.com');await login(c,'other@example.com');
  assert.equal(first.user.id,second.user.id);
  assert.equal((await a.handle('networkDevices')).devices.length,2);assert.equal((await c.handle('networkDevices')).devices.length,1);
  assert.ok(!JSON.stringify(await a.handle('status')).includes('secret'));
  await b.handle('signOut');
  const status=await a.handle('networkDevices');assert.equal(status.devices.find(d=>d.id===second.network.localDeviceId).online,false);
  const again=await login(b,'owner@example.com');assert.equal(again.network.localDeviceId,second.network.localDeviceId);
  await a.handle('networkRevoke',{deviceId:again.network.localDeviceId});
  assert.equal((await b.handle('status')).network.available,false);
});
