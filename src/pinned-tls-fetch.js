'use strict';
// HTTPS over an already trusted Unix forward. Standard TLS performs certificate
// chain + hostname verification before SPKI pin validation and HTTP headers.
const https=require('node:https'),tls=require('node:tls'),crypto=require('node:crypto');
const {Readable}=require('node:stream');
function pinnedTlsFetch(socketPath,origin,{ca,serverName,pins}={}){
 if(typeof socketPath!=='string'||!socketPath.startsWith('/')||socketPath.includes('\0'))throw Error('Invalid socket');
 let expected;try{const u=new URL(origin);if(u.protocol!=='https:'||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error();expected=u.origin;}catch{throw Error('Invalid origin');}
 if(!(typeof ca==='string'&&ca||Buffer.isBuffer(ca)&&ca.length)||typeof serverName!=='string'||!/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(serverName)||!Array.isArray(pins)||pins.length<1||pins.length>2)throw Error('Missing TLS trust');
 const fixedCa=Buffer.from(ca);const fixedPins=pins.map(p=>{if(!Buffer.isBuffer(p)||p.length!==32)throw Error('Invalid SPKI pin');return Buffer.from(p);});
 return (input,init={})=>new Promise((resolve,reject)=>{
  let u;try{u=new URL(String(input));if(u.origin!==expected||u.username||u.password)throw Error('Unexpected origin');}catch(e){reject(e);return;}
  const req=https.request({socketPath,path:u.pathname+u.search,method:init.method||'GET',headers:init.headers,signal:init.signal,agent:false,
   ca:fixedCa,servername:serverName,minVersion:'TLSv1.3',rejectUnauthorized:true,
   checkServerIdentity(host,cert){const err=tls.checkServerIdentity(host,cert);if(err)return err;const actual=crypto.createHash('sha256').update(new crypto.X509Certificate(cert.raw).publicKey.export({type:'spki',format:'der'})).digest();if(!fixedPins.some(pin=>crypto.timingSafeEqual(actual,pin)))return Error('Pinned service key mismatch');}},res=>{
   const status=res.statusCode||0;if(status>=300&&status<400){res.destroy();reject(Error('redirect forbidden'));return;}resolve({status,ok:status>=200&&status<300,body:Readable.toWeb(res)});
  });req.on('error',reject);if(init.body!==undefined)req.write(init.body);req.end();
 });
}
module.exports={pinnedTlsFetch};
