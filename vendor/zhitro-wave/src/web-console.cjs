'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {fail,fields,text,clean}=require('./protocol.cjs');
const decorate=value=>({...value,console:{...value.console,status:'hosted-default',entry:{...value.console.entry,implemented:true},customPagesMounted:false}});
function createWebConsole({identityURL,verifier,store,core,readBody}){
  if(identityURL)identityURL=new URL(identityURL).origin;
  const sessions=new Map();let loginWindow=0,loginCount=0;
  const cookieName='zw_console_session';
  const send=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(value));};
  function session(req){const value=(req.headers.cookie||'').split(';').map(row=>row.trim()).find(row=>row.startsWith(cookieName+'='))?.slice(cookieName.length+1),s=sessions.get(value);if(!s||s.expiresAt<=Date.now()){if(value)sessions.delete(value);return null;}return {...s,key:value};}
  function issue(res,authorization,principal,teamId,req){
    const previous=req&&session(req);if(previous)sessions.delete(previous.key);
    for(const [key,s] of sessions)if(s.expiresAt<=Date.now())sessions.delete(key);if(sessions.size>=100)fail('ZW_BUSY',503);
    const key=crypto.randomBytes(32).toString('hex');sessions.set(key,{authorization,principal,teamId,expiresAt:Date.now()+900000});
    res.setHeader('set-cookie',cookieName+'='+key+'; HttpOnly; SameSite=Strict; Path=/; Max-Age=900');
  }
  function origin(req,url){if(req.headers.origin&&req.headers.origin!==url)fail('ZW_ORIGIN_DENIED',403);}
  async function identity(action,input){
    if(!identityURL)fail('ZW_LOGIN_UNAVAILABLE',503);
    const response=await fetch(identityURL+'/api/auth/'+action,{method:'POST',headers:{'content-type':'application/json',origin:identityURL},body:JSON.stringify(input),redirect:'manual',signal:AbortSignal.timeout(5000)});
    const chunks=[];let size=0;for await(const chunk of response.body){size+=chunk.length;if(size>65536)fail('ZW_IDENTITY_UNAVAILABLE',503);chunks.push(chunk);}
    if(response.status>=500)fail('ZW_LOGIN_UNAVAILABLE',503);
    if(response.status!==200)fail('ZW_LOGIN_FAILED',401);return {token:response.headers.get('set-auth-token'),body:JSON.parse(Buffer.concat(chunks).toString('utf8'))};
  }
  return {
    async handle(req,res,url){
      const match=/^\/teams\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/console\/$/.exec(req.url||'');
      if(req.method==='GET'&&(match||req.url==='/console.js')){
        const script=req.url==='/console.js',file=path.join(__dirname,'../web',script?'console.js':'console.html');
        res.writeHead(200,{'content-type':script?'text/javascript; charset=utf-8':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"});res.end(fs.readFileSync(file));return true;
      }
      if(req.method!=='POST'||!['/api/console/loginSend','/api/console/loginVerify','/api/console/logout'].includes(req.url))return false;
      origin(req,url);const input=await readBody(req);
      if(req.url==='/api/console/logout'){fields(input,[]);const s=session(req);if(s)sessions.delete(s.key);res.setHeader('set-cookie',cookieName+'=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');send(res,200,{ok:true});return true;}
      if(Date.now()-loginWindow>=60000){loginWindow=Date.now();loginCount=0;}if(++loginCount>20)fail('ZW_LOGIN_RATE_LIMIT',429);
      fields(input,req.url.endsWith('loginSend')?['email']:['email','otp','name','teamId'],['email']);
      const email=text(input.email,254);if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))fail('ZW_INVALID_EMAIL');
      if(req.url.endsWith('loginSend')){await identity('email-otp/send-verification-otp',{email,type:'sign-in'});send(res,200,{ok:true});return true;}
      const result=await identity('sign-in/email-otp',{email,otp:text(input.otp,12),name:input.name?clean(input.name,120):email});
      if(!result.token)fail('ZW_LOGIN_FAILED',401);const authorization='Bearer '+result.token,principal=await verifier(new Headers({authorization}));
      if(!principal?.emailVerified)fail('ZW_LOGIN_FAILED',401);store.dispatch(principal,'getConsole',{teamId:input.teamId});issue(res,authorization,principal,input.teamId,req);send(res,200,{ok:true});return true;
    },
    cookieAuthorization(req,url){const s=session(req);if(!s)return null;if(req.headers.origin!==url)fail('ZW_ORIGIN_DENIED',403);return s;},
    isActive(value){const s=sessions.get(value.key);return !!s&&s.expiresAt>Date.now()&&s.authorization===value.authorization;},
    issue,
    summary(principal,teamId){
      const console=decorate(store.dispatch(principal,'getConsole',{teamId})),admin=console.console.access.canConfigure;
      const state=core.dispatch(principal,'state');return {ok:true,console:console.console,overview:store.dispatch(principal,'overview',{teamId,scope:admin?'company':'self'}),access:store.dispatch(principal,'getAccessPolicy',{teamId}),members:state.members.filter(row=>row.teamId===teamId),account:state.account,nodes:store.dispatch(principal,'listNodes',{teamId}).nodes,audit:admin?store.dispatch(principal,'audit',{teamId}).events:[]};
    },
    close(){sessions.clear();}
  };
}
module.exports={createWebConsole,decorate};
