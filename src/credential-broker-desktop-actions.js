'use strict';
const fs = require('node:fs');
const path = require('node:path');
const CODES = new Set(['BROKER_INVALID','BROKER_DENIED','BROKER_UNAVAILABLE','BROKER_FAULT','BROKER_CLOSED','BROKER_ABORTED',
  'BROKER_TIMEOUT','BROKER_CAPACITY','BROKER_BUSY','BROKER_REPLAY','BROKER_CALL_FAILED','BROKER_INVALID_RESPONSE','BROKER_SETUP_CANCELED']);
const METHODS = Object.freeze({ status:'snapshot',begin:'beginAuthorization',poll:'pollAuthorization',cancel:'cancelAuthorization',registerBot:'registerBot',
  grant:'grant',revoke:'revokeGrant',activate:'activate',disconnect:'disconnect',cleanup:'cleanupConnection',audit:'audit',pruneAudit:'pruneAudit' });
const fail = () => { throw Object.assign(new Error('Credential broker request invalid.'),{code:'BROKER_INVALID'}); };
function readHarzvaBootstrap(file) {
  let fd;
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file)) fail();
    fd = fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const stat=fs.fstatSync(fd), current=fs.lstatSync(file);
    if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid()||(stat.mode&0o777)!==0o600||stat.size<1||stat.size>4096||stat.dev!==current.dev||stat.ino!==current.ino)fail();
    const raw=fs.readFileSync(fd),after=fs.fstatSync(fd);
    if(after.size!==stat.size||after.mtimeMs!==stat.mtimeMs||after.ctimeMs!==stat.ctimeMs)fail();
    const value=JSON.parse(raw.toString('utf8'));raw.fill(0);
    if(!value||Array.isArray(value)||Object.keys(value).length!==3||value.version!==1||value.target!=='harzva'||typeof value.adminToken!=='string'||!/^[a-f0-9]{64}$/.test(value.adminToken))fail();
    return value.adminToken;
  }catch(_){fail();}finally{if(fd!==undefined)fs.closeSync(fd);}
}
function createCredentialDesktopActions({getHost,getTunnel,chooseFile,openExternal,assertOpen=()=>{},changed=()=>{}}) {
  return async request => {
    try {
      assertOpen();
      if(!request||Array.isArray(request)||typeof request!=='object'||Object.keys(request).some(k=>!['action','input'].includes(k))||typeof request.action!=='string')fail();
      const action=request.action;
      const input=request.input===undefined?{}:request.input;
      if(!input||Array.isArray(input)||typeof input!=='object')fail();
      if(['status','audit','setup','openGitHub','manageGitHub'].includes(action)&&Object.keys(input).length)fail();
      if(action==='openGitHub'||action==='manageGitHub'){
        await openExternal(action==='openGitHub'?'https://github.com/login/device':'https://github.com/settings/applications');
        assertOpen();return {ok:true};
      }
      let result;
      if(action==='setup'){
        const chosen=await chooseFile();assertOpen();
        if(!chosen)return {ok:false,code:'BROKER_SETUP_CANCELED'};
        const adminToken=readHarzvaBootstrap(chosen), endpoint=await getTunnel().ensure();assertOpen();
        result=await getHost().configure({...endpoint,adminToken});
      }else{
        if(!Object.hasOwn(METHODS,action))fail();
        result=await getHost()[METHODS[action]](input);
      }
      assertOpen();
      if(!['status','audit','poll'].includes(action))changed();
      return result;
    }catch(error){return {ok:false,code:CODES.has(error?.code)?error.code:'BROKER_UNAVAILABLE'};}
  };
}
module.exports={createCredentialDesktopActions,readHarzvaBootstrap};
