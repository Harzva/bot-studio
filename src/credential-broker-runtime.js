'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CredentialBrokerClient } = require('./credential-broker-client');
const { validBotId } = require('./persistence');

const MESSAGES = Object.freeze({
  BROKER_CONFIGURATION: 'Credential broker runtime configuration is unavailable.',
  BROKER_OWNER_REQUIRED: 'Broker administration requires the trusted desktop owner channel.',
  BROKER_INVALID: 'Invalid credential broker request.', BROKER_DENIED: 'Credential broker request denied.',
  BROKER_CLOSED: 'Credential broker is closed.', BROKER_ABORTED: 'Credential broker request cancelled.',
  BROKER_UNAVAILABLE: 'Credential broker is unavailable.', BROKER_TIMEOUT: 'Credential broker request timed out.',
  BROKER_FAULT: 'Credential broker requires owner recovery.', BROKER_CALL_FAILED: 'Credential broker operation failed.',
  BROKER_CAPACITY: 'Credential broker capacity reached.', BROKER_REPLAY: 'Credential broker request already consumed.',
  BROKER_BUSY: 'Credential broker mutation is busy.', BROKER_INVALID_RESPONSE: 'Invalid credential broker response.'
});
const fail = code => { throw Object.assign(new Error(MESSAGES[code]), { code }); };
const HASH = /^[a-f0-9]{64}$/;
const same = (a,b) => a.dev===b.dev&&a.ino===b.ino&&a.uid===b.uid&&a.mode===b.mode&&a.nlink===b.nlink&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
function readConfiguration(file) {
  let fd;
  try {
    if(typeof file!=='string'||!path.isAbsolute(file))fail('BROKER_CONFIGURATION');
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const before=fs.fstatSync(fd),named=fs.lstatSync(file);
    if(!before.isFile()||before.nlink!==1||before.uid!==process.getuid()||(before.mode&0o7777)!==0o600||before.size<1||before.size>8192||!same(before,named))fail('BROKER_CONFIGURATION');
    const bytes=Buffer.alloc(before.size);let offset=0;
    while(offset<bytes.length){const n=fs.readSync(fd,bytes,offset,bytes.length-offset,offset);if(!n)fail('BROKER_CONFIGURATION');offset+=n;}
    if(fs.readSync(fd,Buffer.alloc(1),0,1,before.size)!==0||!same(before,fs.fstatSync(fd))||!same(before,fs.lstatSync(file)))fail('BROKER_CONFIGURATION');
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes),config=JSON.parse(text);
    if(!config||Object.getPrototypeOf(config)!==Object.prototype||Object.keys(config).length!==3||Object.keys(config).some(k=>!['version','runtimeAddress','deviceToken'].includes(k))||config.version!==1||typeof config.deviceToken!=='string'||!HASH.test(config.deviceToken))fail('BROKER_CONFIGURATION');
    // The flat schema still rejects duplicate/escaped duplicate JSON keys.
    const names=new Set(),tokens=text.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]/g)||[];
    for(let i=0;i<tokens.length;i++)if(tokens[i].startsWith('"')&&tokens[i+1]===':'){
      const name=JSON.parse(tokens[i]);if(names.has(name))fail('BROKER_CONFIGURATION');names.add(name);
    }
    const match=typeof config.runtimeAddress==='string'&&/^http:\/\/(127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?\/?$/.exec(config.runtimeAddress);
    if(!match||match[2]&&(+match[2]<1||+match[2]>65535))fail('BROKER_CONFIGURATION');
    return config;
  } catch(_){fail('BROKER_CONFIGURATION');}
  finally{if(fd!==undefined)try{fs.closeSync(fd);}catch(_){fail('BROKER_CONFIGURATION');}}
}

/** Synchronous mode selection: explicit configuration can never fall through to
 * the local authorization store. This device-only adapter owns no admin API. */
function loadCredentialBrokerRuntime({client,configFile,getBot,env=process.env}={}) {
  const selected=configFile===undefined?env.OPENBOT_CREDENTIAL_BROKER_CONFIG:configFile;
  if(client===undefined&&selected===undefined)return null;
  if(client!==undefined&&selected!==undefined)fail('BROKER_CONFIGURATION');
  if(typeof getBot!=='function')fail('BROKER_CONFIGURATION');
  if(client===undefined){
    const initial=readConfiguration(selected),address=initial.runtimeAddress;
    try{client=new CredentialBrokerClient({runtimeAddress:address,getDeviceToken:()=>{
      const fresh=readConfiguration(selected);if(fresh.runtimeAddress!==address)fail('BROKER_CONFIGURATION');return fresh.deviceToken;
    }});}catch(_){fail('BROKER_CONFIGURATION');}
  }
  if(!client||typeof client.forBot!=='function')fail('BROKER_CONFIGURATION');
  let closed=false,closing;
  const controllers=new Set(),pending=new Set();
  const guard=()=>{if(closed)fail('BROKER_CLOSED');};
  const bot=id=>{let found;try{found=validBotId(id)&&getBot(id);}catch(_){fail('BROKER_DENIED');}if(!found||found.id!==id)fail('BROKER_DENIED');};
  function run(method,input={}) {
    guard();if(!input||Object.getPrototypeOf(input)!==Object.prototype)fail('BROKER_INVALID');
    if(input.actor!==undefined)fail('BROKER_OWNER_REQUIRED');
    const {botId,signal}=input;bot(botId);if(signal!==undefined&&!(signal instanceof AbortSignal))fail('BROKER_INVALID');
    const controller=new AbortController(),onAbort=()=>controller.abort();controllers.add(controller);
    signal?.addEventListener('abort',onAbort,{once:true});if(signal?.aborted)controller.abort();
    const check=()=>{guard();if(controller.signal.aborted)fail('BROKER_ABORTED');bot(botId);};
    const operation=(async()=>{
      try{
        check();const scoped=client.forBot(botId);if(!scoped||typeof scoped[method]!=='function')fail('BROKER_INVALID');
        const args=method==='listForBot'?{signal:controller.signal}:{connectionId:input.connectionId,action:input.action,params:input.params===undefined?{}:input.params,signal:controller.signal};
        const result=await scoped[method](args);check();return result;
      }catch(error){if(closed)fail('BROKER_CLOSED');if(controller.signal.aborted)fail('BROKER_ABORTED');fail(Object.hasOwn(MESSAGES,error?.code||'')?error.code:'BROKER_UNAVAILABLE');}
      finally{signal?.removeEventListener('abort',onAbort);controllers.delete(controller);}
    })();
    pending.add(operation);operation.then(()=>pending.delete(operation),()=>pending.delete(operation));return operation;
  }
  const owner=()=>{guard();fail('BROKER_OWNER_REQUIRED');};
  return Object.freeze({
    status:()=>({ok:true,mode:'broker',ready:false,ownerAdministrationRequired:true,closed}),
    listForBot:input=>run('listForBot',input),call:input=>run('call',input),
    listConnections:owner,audit:owner,pruneAudit:owner,importConnection:owner,beginAuthorization:owner,pollAuthorization:owner,
    cancelAuthorization:owner,grant:owner,revokeGrant:owner,disconnect:owner,cleanupConnection:owner,
    close(){if(closing)return closing;closed=true;for(const c of controllers)c.abort();closing=Promise.allSettled([...pending]).then(()=>undefined);return closing;}
  });
}
module.exports={loadCredentialBrokerRuntime};
