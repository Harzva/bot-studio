'use strict';
// Test/demo fixture only. Production CLI has no mailbox sink or auto-verified identity route.
const {createServer}=require('node:http');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const crypto=require('node:crypto');
const {openbotRoot}=require('./helpers.cjs');
async function identityFixture(dir,{beforeDeliverOTP}={}){
  const {createIdentityService}=await import(pathToFileURL(path.join(openbotRoot,'services/team-identity/index.mjs')).href);
  let identity;const sent=[];
  const server=createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const response=await identity.handler(new Request(url+req.url,{method:req.method,headers:req.headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})}));
      res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
    }catch{res.writeHead(503);res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const url='http://127.0.0.1:'+server.address().port;
  try{identity=await createIdentityService({dir,baseURL:url,secret:crypto.randomBytes(32).toString('base64url'),sendOTP:async value=>{await beforeDeliverOTP?.(value);sent.push(value);}});}
  catch(error){await new Promise(resolve=>server.close(resolve));throw error;}
  async function request(route,body,token){return fetch(url+'/api/auth'+route,{method:body?'POST':'GET',headers:{...(body?{'content-type':'application/json',origin:url}:{}),...(token?{authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})});}
  async function login(name){
    const email=name+'@example.test';let response=await request('/email-otp/send-verification-otp',{email,type:'sign-in'});if(response.status!==200)throw Error('Fixture OTP send failed');
    const otp=sent.findLast(row=>row.email===email).otp;
    response=await request('/sign-in/email-otp',{email,otp,name});if(response.status!==200)throw Error('Fixture sign-in failed');
    const body=await response.json();return {token:response.headers.get('set-auth-token'),userId:body.user.id,unsignedToken:body.token};
  }
  return {url,login,request,identity,getOtpForTest(email){return sent.findLast(row=>row.email===email)?.otp;},async close(){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));identity.close();sent.length=0;}};
}
module.exports={identityFixture};
