'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWrite } = require('./unified-thread-store');
const { HumanTeamSSOClient } = require('./human-team-sso-client');
const { principalFromSession } = require('./human-team-principal');
const ACTIONS = new Set(['collaborationTask','collaboration','assignTask','acceptTask','submitTask','approveTask','cancelTask','handoffTask','state','messages','createTeam','createDepartment','createInvite','previewInvite','acceptInvite','revokeInvite','removeMember','setDepartmentMembers','transferAdmin','acceptTransfer','cancelTransfer','sendMessage','setTakeover','requestAI','registerDevice','claimAI','authorizeAI','renewAI','ackAIStopped','completeAI','addEmployee']);
const failure = code => Object.assign(new Error(code),{code});
function origin(value) {
  if(typeof value !== 'string' || !value) throw failure('HT_CLIENT_INVALID_URL');
  let url;try{url=new URL(value);}catch{throw failure('HT_CLIENT_INVALID_URL');}
  if(url.username||url.password||url.pathname!=='/'||url.search||url.hash||!['https:','http:'].includes(url.protocol))throw failure('HT_CLIENT_INVALID_URL');
  if(url.protocol==='http:'&&!['127.0.0.1','[::1]'].includes(url.hostname))throw failure('HT_CLIENT_HTTPS_REQUIRED');
  // WHATWG canonicalization must not turn an alternate numeric spelling into loopback.
  if(url.protocol==='http:'&&!/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/i.test(value))throw failure('HT_CLIENT_HTTPS_REQUIRED');
  return url.origin;
}
class HumanTeamClient {
  #dir;#file;#directoryFile;#encrypt;#decrypt;#persistSession;#fetch;#settings;#token=null;#generation=0;#invalidation=null;#queue=Promise.resolve();#controllers=new Set();#closed=false;#sso;#ssoEpoch=0;
  constructor({dir,encrypt,decrypt,persistSession=true,retrySecureStorage=false,fetch=globalThis.fetch}) {
    if(!path.isAbsolute(dir||'')||(persistSession&&(typeof encrypt!=='function'||typeof decrypt!=='function'))||typeof persistSession!=='boolean'||typeof retrySecureStorage!=='boolean'||typeof fetch!=='function')throw failure('HT_CLIENT_INVALID_OPTIONS');
    this.#persistSession=persistSession;
    this.#dir=dir;this.#file=path.join(dir,'settings.json');this.#directoryFile=path.join(dir,'network-directory.json');this.#encrypt=encrypt;this.#decrypt=decrypt;this.#fetch=fetch;
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const folder=fs.lstatSync(dir);if(!folder.isDirectory()||folder.isSymbolicLink()||(typeof process.getuid==='function'&&folder.uid!==process.getuid())||(folder.mode&0o077))throw failure('HT_CLIENT_UNSAFE_STORE');
    this.#settings={schema:'openbot.human-team-client/1',identityURL:null,nodeURL:null};
    try{
      const fd=fs.openSync(this.#file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
      let value;
      try{const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||(typeof process.getuid==='function'&&st.uid!==process.getuid())||(st.mode&0o077)||st.size>65536)throw failure('HT_CLIENT_UNSAFE_STORE');value=JSON.parse(fs.readFileSync(fd,'utf8'));}finally{fs.closeSync(fd);}
      if(value.schema!=='openbot.human-team-client/1'||!value.identityURL||!value.nodeURL||value.secureStorageRetryRequired!==undefined&&value.secureStorageRetryRequired!==true||Object.keys(value).some(k=>!['schema','identityURL','nodeURL','credential','secureStorageRetryRequired'].includes(k)))throw failure('HT_CLIENT_UNSAFE_STORE');
      this.#settings={schema:value.schema,identityURL:origin(value.identityURL),nodeURL:origin(value.nodeURL)};
      if(value.credential!==undefined&&persistSession){
        if(typeof value.credential!=='string'||!value.credential||value.credential.length>32768||!/^[A-Za-z0-9+/]+={0,2}$/.test(value.credential))throw failure('HT_CLIENT_UNSAFE_STORE');
        // A declined/unavailable Keychain must not be requested again by polling
        // or the next App launch. Keep the original ciphertext; only an explicit
        // trusted retry may attempt decryption and clear the persistent pause.
        if(value.secureStorageRetryRequired&&!retrySecureStorage)throw failure('HT_SECURE_STORAGE_RETRY_REQUIRED');
        let token;
        try{token=decrypt(Buffer.from(value.credential,'base64'));}
        catch{this.#persist({...this.#settings,credential:value.credential,secureStorageRetryRequired:true},null);throw failure('HT_SECURE_STORAGE_RETRY_REQUIRED');}
        if(typeof token!=='string'||!token.includes('.')||!/^[^\s]{1,8192}$/.test(token))throw failure('HT_CLIENT_UNSAFE_STORE');
        if(value.secureStorageRetryRequired)this.#persist({...this.#settings,credential:value.credential},token);
        else{this.#token=token;this.#settings.credential=value.credential;}
      }
    }catch(cause){if(cause.code==='HT_SECURE_STORAGE_RETRY_REQUIRED')throw cause;if(cause.code!=='ENOENT')throw failure('HT_CLIENT_UNSAFE_STORE');}
    this.#sso=new HumanTeamSSOClient({snapshot:()=>this.#snapshot(),http:(...args)=>this.#http(...args),accept:(...args)=>this.#acceptToken(...args)});
  }
  #assertOpen(){if(this.#closed)throw failure('HT_CLIENT_CLOSED');}
  #snapshot(){this.#assertOpen();if(!this.#settings.identityURL||!this.#settings.nodeURL)throw failure('HT_CLIENT_NOT_CONFIGURED');return {identityURL:this.#settings.identityURL,nodeURL:this.#settings.nodeURL,token:this.#token,generation:this.#generation};}
  #persist(settings,token){
    this.#assertOpen();const temp=this.#file+'.'+crypto.randomBytes(8).toString('hex')+'.tmp';let fd;
    try{fd=fs.openSync(temp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL,0o600);fs.writeFileSync(fd,JSON.stringify(settings));fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(temp,this.#file);}
    catch{if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(temp);}catch{}throw failure('HT_CLIENT_SAVE_FAILED');}
    this.#settings=settings;this.#token=token;this.#generation++;this.#invalidation=null;
  }
  #serial(fn){const result=this.#queue.then(()=>{this.#assertOpen();return fn();});this.#queue=result.catch(()=>{});return result;}
  #invalidate(snapshot){if(!this.#closed&&snapshot.generation===this.#generation&&snapshot.token===this.#token&&this.#token){
    const {credential,...settings}=this.#settings;this.#persist(settings,null);this.#clearNetworkDirectory();
    // Preserve only the exact passive invalidation's provenance. An in-flight
    // employee rotation may still prove its newly minted session afterwards.
    this.#invalidation={snapshot,generation:this.#generation};
  }}
  async #discardSession(identityURL,token){
    if(typeof token!=='string'||!token.includes('.')||!/^[^\s]{1,8192}$/.test(token)||token===this.#token)return;
    try{await this.#fetch(identityURL+'/api/auth/sign-out',{method:'POST',redirect:'error',signal:AbortSignal.timeout(3000),headers:{'content-type':'application/json',origin:identityURL,authorization:'Bearer '+token},body:'{}'});}catch{/* Discarded credentials are never retained; server expiry covers an offline cleanup. */}
  }
  async #http(url,{body,token,signal}={}) {
    this.#assertOpen();const controller=new AbortController();this.#controllers.add(controller);const timer=setTimeout(()=>controller.abort(),new URL(url).pathname==='/api/human-team/teamResources'?125000:15000);let response;
    try{
      response=await this.#fetch(url,{method:body===undefined?'GET':'POST',redirect:'error',signal:signal?AbortSignal.any([controller.signal,signal]):controller.signal,headers:{...(body===undefined?{}:{'content-type':'application/json',...(new URL(url).pathname.startsWith('/api/auth/')?{origin:new URL(url).origin}:{})}),...(token?{authorization:`Bearer ${token}`}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
      const maxBytes=new URL(url).pathname.startsWith('/api/openbot-network/')?4*1024*1024+65536:2*1024*1024;
      if(Number(response.headers.get('content-length'))>maxBytes)throw failure('HT_CLIENT_RESPONSE_TOO_LARGE');
      let size=0,chunks=[];
      if(response.body)for await(const chunk of response.body){size+=chunk.length;if(size>maxBytes)throw failure('HT_CLIENT_RESPONSE_TOO_LARGE');chunks.push(chunk);}
      let data;try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw Object.assign(failure('HT_CLIENT_INVALID_RESPONSE'),response.ok?{}:{status:response.status});}
      if(!response.ok){const code=typeof data?.code==='string'&&/^HT_[A-Z_]{1,64}$/.test(data.code)?data.code:response.status===401?'HT_CLIENT_AUTH_REQUIRED':'HT_CLIENT_REQUEST_FAILED';throw Object.assign(failure(code),{status:response.status});}
      return {data,headers:response.headers};
    }catch(cause){if(body!==undefined&&/^\/api\/auth\/(?:employees\/(?:sign-in|change-password|set-credentials|confirm-email)|sign-in\/email-otp)$/.test(new URL(url).pathname))await this.#discardSession(new URL(url).origin,response?.headers.get('set-auth-token'));
      if(typeof cause?.code==='string'&&(cause.code.startsWith('HT_CLIENT_')||(Number.isInteger(cause?.status)&&/^HT_[A-Z_]{1,64}$/.test(cause.code))))throw cause;throw failure(this.#closed?'HT_CLIENT_CLOSED':'HT_CLIENT_NETWORK');}
    finally{clearTimeout(timer);this.#controllers.delete(controller);}
  }
  async #session(snapshot,token=snapshot.token){
    if(!token)return null;
    let data;try{({data}=await this.#http(snapshot.identityURL+'/api/auth/get-session',{token}));}
    catch(cause){if(cause.status===401)return null;throw cause;}
    if(data===null)return null;
    const principal=principalFromSession(snapshot.identityURL,data,{allowPasswordChange:true});
    return principal?{...principal,hasPassword:data.user.hasPassword===true}:null;
  }
  #publicUser(principal){return {id:principal.id,name:principal.name,email:principal.email,emailVerified:principal.emailVerified,
    employeeNumber:principal.employeeNumber,accountType:principal.accountType,isAccountAdmin:principal.isAccountAdmin,
    mustChangePassword:principal.mustChangePassword,hasPassword:principal.hasPassword};}
  async #acceptToken(s,token,current=()=>true,{allowInvalidatedSnapshot=false}={}){
    if(!token?.includes('.')||!/^[^\s]{1,8192}$/.test(token))throw failure('HT_CLIENT_INVALID_RESPONSE');
    try{
    const principal=await this.#session(s,token);if(!principal)throw failure('HT_CLIENT_AUTH_REQUIRED');
    const invalidated=this.#invalidation;
    const rotatedAfterInvalidation=allowInvalidatedSnapshot&&invalidated&&invalidated.generation===this.#generation&&
      invalidated.snapshot.generation===s.generation&&invalidated.snapshot.token===s.token&&this.#token===null&&
      this.#settings.identityURL===s.identityURL&&this.#settings.nodeURL===s.nodeURL;
    // Passive expiry is not an explicit cancellation. The epoch/current fence
    // still rejects signOut, configure, cancelSSO, close and superseding sign-in.
    if(!current()||s.generation!==this.#generation&&!rotatedAfterInvalidation)throw failure('HT_SSO_CANCELLED');
    if(this.#persistSession){
      let encrypted;try{encrypted=this.#encrypt(token);if(!Buffer.isBuffer(encrypted)||!encrypted.length||encrypted.length>24576)throw Error();}catch{throw failure('HT_CLIENT_ENCRYPTION_FAILED');}
      this.#persist({...this.#settings,credential:encrypted.toString('base64')},token);
    }else{const {credential,...settings}=this.#settings;this.#persist(settings,token);}
    return {ok:true,configured:true,identityURL:s.identityURL,nodeURL:s.nodeURL,signedIn:true,user:this.#publicUser(principal)};
    }catch(error){await this.#discardSession(s.identityURL,token);throw error;}
  }
  configure({identityURL,nodeURL}) {const cancelled=this.cancelSSO();return this.#serial(async()=>{await cancelled;if(this.#token)throw failure('HT_CLIENT_SIGN_OUT_REQUIRED');const settings={schema:'openbot.human-team-client/1',identityURL:origin(identityURL),nodeURL:origin(nodeURL)};this.#persist(settings,null);this.#clearNetworkDirectory();return {ok:true,configured:true,identityURL:settings.identityURL,nodeURL:settings.nodeURL,signedIn:false};});}
  sendCode({email}) {const cancelled=this.cancelSSO();return this.#serial(async()=>{await cancelled;const s=this.#snapshot();if(typeof email!=='string'||email.length>254)throw failure('HT_CLIENT_INVALID_INPUT');await this.#http(s.identityURL+'/api/auth/email-otp/send-verification-otp',{body:{email,type:'sign-in'}});return {ok:true};});}
  signIn({email,otp,name}) {const cancelled=this.cancelSSO();return this.#serial(async()=>{
    await cancelled;const s=this.#snapshot();if(typeof email!=='string'||email.length>254||typeof otp!=='string'||otp.length>12||(name!==undefined&&(typeof name!=='string'||name.length>120)))throw failure('HT_CLIENT_INVALID_INPUT');
    const response=await this.#http(s.identityURL+'/api/auth/sign-in/email-otp',{body:{email,otp,...(name===undefined?{}:{name})}});
    return this.#acceptToken(s,response.headers.get('set-auth-token'));
  });}
  async authCapabilities(){const s=this.#snapshot();let data;
    try{({data}=await this.#http(s.identityURL+'/api/auth/employees/capabilities'));}
    catch(error){if(error.status!==404)throw error;data={passwordLogin:false,emailLogin:true,emailBinding:false};}
    if(s.generation!==this.#generation)throw failure('HT_CLIENT_SESSION_CHANGED');
    if(typeof data?.passwordLogin!=='boolean'||typeof data.emailLogin!=='boolean'||typeof data.emailBinding!=='boolean')throw failure('HT_CLIENT_INVALID_RESPONSE');
    return {ok:true,passwordLogin:data.passwordLogin,emailLogin:data.emailLogin,emailBinding:data.emailBinding};
  }
  signInPassword({employeeNumber,password}){const cancelled=this.cancelSSO(),epoch=this.#ssoEpoch;return this.#serial(async()=>{
    await cancelled;if(epoch!==this.#ssoEpoch)throw failure('HT_SSO_CANCELLED');const s=this.#snapshot();
    if(typeof employeeNumber!=='string'||employeeNumber.length>64||typeof password!=='string'||!password||password.length>128)throw failure('HT_CLIENT_INVALID_INPUT');
    const response=await this.#http(s.identityURL+'/api/auth/employees/sign-in',{body:{employeeNumber,password}});
    return this.#acceptToken(s,response.headers.get('set-auth-token'),()=>epoch===this.#ssoEpoch);
  });}
  #employeeAction(route,input,{rotate=false}={}){const cancelled=rotate?this.cancelSSO():Promise.resolve(),epoch=this.#ssoEpoch;return this.#serial(async()=>{
    await cancelled;if(rotate&&epoch!==this.#ssoEpoch)throw failure('HT_SSO_CANCELLED');const s=this.#snapshot();if(!s.token)throw failure('HT_CLIENT_AUTH_REQUIRED');
    try{const response=await this.#http(s.identityURL+'/api/auth/employees/'+route,{body:input,token:s.token});
      if(rotate)return this.#acceptToken(s,response.headers.get('set-auth-token'),()=>epoch===this.#ssoEpoch,{allowInvalidatedSnapshot:true});
      if(s.generation!==this.#generation)throw failure('HT_CLIENT_SESSION_CHANGED');
      return response.data;
    }catch(cause){if(cause.status===401&&cause.code!=='HT_INVALID_CREDENTIALS')this.#invalidate(s);throw cause;}
  });}
  changePassword(input){return this.#employeeAction('change-password',input,{rotate:true});}
  setEmployeeCredentials(input){return this.#employeeAction('set-credentials',input,{rotate:true});}
  requestEmailBinding(input){return this.#employeeAction('request-email',input);}
  confirmEmailBinding(input){return this.#employeeAction('confirm-email',input,{rotate:true});}
  listEmployees(input={}){return this.#employeeAction('admin/list',input);}
  createEmployee(input){return this.#employeeAction('admin/create',input);}
  resetEmployeePassword(input){return this.#employeeAction('admin/reset-password',input);}
  ssoProviders(){return this.#sso.providers();}
  beginSSO(input){const captured=this.#ssoEpoch;return this.#serial(()=>{if(captured!==this.#ssoEpoch)throw failure('HT_SSO_CANCELLED');return this.#sso.begin(input);});}
  pollSSO(){return this.#sso.poll();}
  cancelSSO(){this.#ssoEpoch++;return this.#sso.cancel();}
  async status(){this.#assertOpen();if(!this.#settings.identityURL)return {ok:true,configured:false,signedIn:false};const s=this.#snapshot(),principal=await this.#session(s);if(s.generation!==this.#generation)return this.status();if(!principal)this.#invalidate(s);return {ok:true,configured:true,identityURL:s.identityURL,nodeURL:s.nodeURL,signedIn:Boolean(principal),...(principal?{user:this.#publicUser(principal)}:{})};}
  async principal(){const s=this.#snapshot(),principal=await this.#session(s);if(s.generation!==this.#generation)throw failure('HT_CLIENT_SESSION_CHANGED');if(!principal){this.#invalidate(s);throw failure('HT_CLIENT_AUTH_REQUIRED');}if(principal.mustChangePassword)throw failure('HT_PASSWORD_CHANGE_REQUIRED');return principal;}
  // Trusted main-process integration only. Never register this method as renderer IPC.
  async network(action,input={},options={}){
    if(!['register','list','revoke','offline','request','poll','complete','result'].includes(action))throw failure('HT_CLIENT_INVALID_ACTION');
    const s=this.#snapshot();if(!s.token)throw failure('HT_CLIENT_AUTH_REQUIRED');
    try{const {data}=await this.#http(s.nodeURL+'/api/openbot-network/'+action,{body:input,token:s.token,signal:options.signal});if(s.generation!==this.#generation)throw failure('HT_CLIENT_SESSION_CHANGED');
      if(action==='list')this.#saveNetworkDirectory(data,s.nodeURL);
      if(action==='revoke'&&typeof input?.deviceId==='string')this.#purgeRevokedFromDirectory(input.deviceId);
      return data;}
    catch(cause){if(cause.status===401)this.#invalidate(s);throw cause;}
  }
  #clearNetworkDirectory(){
    try{fs.unlinkSync(this.#directoryFile);}catch{/* ignore missing cache */}
  }
  #purgeRevokedFromDirectory(deviceId){
    try{
      const fd=fs.openSync(this.#directoryFile,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      let value;
      try{value=JSON.parse(fs.readFileSync(fd,'utf8'));}finally{fs.closeSync(fd);}
      if(value&&Array.isArray(value.devices)){
        const next={...value,devices:value.devices.filter(d=>d?.id!==deviceId)};
        atomicWrite(this.#directoryFile,next);
      }
    }catch{/* ignore missing cache */}
  }
  #saveNetworkDirectory(data,nodeURL){
    if(!data||typeof data!=='object'||!Array.isArray(data.devices))return;
    const devices=data.devices.map(device=>{
      if(!device||typeof device.id!=='string'||!device.id)return null;
      const safe={id:device.id};
      for(const key of ['name','platform'])if(typeof device[key]==='string')safe[key]=device[key];
      for(const key of ['executor','online','revoked'])if(typeof device[key]==='boolean')safe[key]=device[key];
      for(const key of ['createdAt','lastSeen','observedAt','lastObservedAt'])if(Number.isSafeInteger(device[key])&&device[key]>0)safe[key]=device[key];
      return safe;
    }).filter(Boolean);
    const value={schema:1,nodeURL,observedAt:Date.now(),localDeviceId:typeof data.localDeviceId==='string'?data.localDeviceId:null,devices};
    try{atomicWrite(this.#directoryFile,value);}catch{/* A cache is advisory. The network operation already succeeded. */}
  }
  // Local cache only. This method deliberately never calls the identity service,
  // Hub list/expire, or any device probe.
  networkDirectory({nodeURL}={}){
    this.#assertOpen();let value;
    try{const fd=fs.openSync(this.#directoryFile,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);try{const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||(typeof process.getuid==='function'&&st.uid!==process.getuid())||(st.mode&0o077)||st.size>4*1024*1024)throw failure('HT_CLIENT_UNSAFE_STORE');value=JSON.parse(fs.readFileSync(fd,'utf8'));}finally{fs.closeSync(fd);}}
    catch(error){if(error.code==='ENOENT')return {available:false,readOnly:true,devices:[],observedAt:null};throw error.code?.startsWith('HT_CLIENT_')?error:failure('HT_CLIENT_UNSAFE_STORE');}
    if(value?.schema!==1||typeof value.nodeURL!=='string'||!Array.isArray(value.devices))throw failure('HT_CLIENT_UNSAFE_STORE');
    if(nodeURL!==undefined&&nodeURL!==value.nodeURL)return {available:false,readOnly:true,devices:[],observedAt:null};
    return {available:true,readOnly:true,source:'local-cache',observedAt:Number.isSafeInteger(value.observedAt)?value.observedAt:null,localDeviceId:value.localDeviceId||null,devices:value.devices.map(device=>({...device,dispatchable:false,canDelegate:false})),hosts:[]};
  }
  // Trusted main-process integration only. Never register this method as renderer IPC.
  authorization(){const s=this.#snapshot();if(!s.token)throw failure('HT_CLIENT_AUTH_REQUIRED');return 'Bearer '+s.token;}
  async request(action,input={},options={}){if(!ACTIONS.has(action)&&action!=='teamResources')throw failure('HT_CLIENT_INVALID_ACTION');const s=this.#snapshot();if(!s.token)throw failure('HT_CLIENT_AUTH_REQUIRED');try{const data=(await this.#http(s.nodeURL+'/api/human-team/'+action,{body:input,token:s.token,signal:options.signal})).data;if(s.generation!==this.#generation)throw failure('HT_CLIENT_SESSION_CHANGED');return data;}catch(cause){if(cause.status===401)this.#invalidate(s);throw cause;}}
  signOut(){const cancelled=this.cancelSSO();return this.#serial(async()=>{await cancelled;const s=this.#snapshot();if(s.token)await this.#http(s.identityURL+'/api/auth/sign-out',{body:{},token:s.token});const {credential,...settings}=this.#settings;this.#persist(settings,null);this.#clearNetworkDirectory();return {ok:true,configured:true,identityURL:s.identityURL,nodeURL:s.nodeURL,signedIn:false};});}
  close(){this.#ssoEpoch++;this.#sso.close();this.#closed=true;for(const controller of this.#controllers)controller.abort();this.#controllers.clear();this.#token=null;this.#invalidation=null;}
}
module.exports={HumanTeamClient};
