'use strict';
// Research-only adapter; callers pass secure in-memory TLS materials themselves.
const https=require('node:https'),tls=require('node:tls');
function fail(code){return Object.assign(new Error(code),{code});}
function isMaterial(v){return typeof v==='string' && v.length>0 || Buffer.isBuffer(v)&&v.length>0;}
function createOptionalTlsNode(node,tlsConfig){
 if(!node?.server||typeof node.listen!=='function'||typeof node.close!=='function')throw fail('INVALID_NODE');
 const handlers=node.server.listeners('request');if(handlers.length!==1)throw fail('INVALID_NODE_HANDLER');
 let server=null;const sockets=new Set();
 if(tlsConfig!==undefined){
  if(!tlsConfig||!isMaterial(tlsConfig.key)||!isMaterial(tlsConfig.cert)||Object.keys(tlsConfig).some(k=>!['key','cert'].includes(k)))throw fail('INVALID_TLS_IDENTITY');
  // No permissive fallback if a requested identity is invalid or mismatched.
  tls.createSecureContext({key:tlsConfig.key,cert:tlsConfig.cert,minVersion:'TLSv1.3'});
  server=https.createServer({key:tlsConfig.key,cert:tlsConfig.cert,minVersion:'TLSv1.3',handshakeTimeout:5000},handlers[0]);
  server.maxConnections=64;
  server.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));});
 }
 let closing=false,closed,nodeDone=false,tlsDone=!server;
 function loopback(host){if(host!=='127.0.0.1'&&host!=='::1')throw fail('LOOPBACK_REQUIRED');return host;}
 function portNumber(port){if(!Number.isInteger(port)||port<0||port>65535)throw fail('INVALID_PORT');return port;}
 async function listenHttp(port=0,host='127.0.0.1'){if(closing)throw fail('NODE_CLOSING');return node.listen(portNumber(port),loopback(host));}
 async function listenTls(port=0,host='127.0.0.1'){
  if(closing)throw fail('NODE_CLOSING');if(!server)throw fail('TLS_NOT_CONFIGURED');portNumber(port);loopback(host);
  return new Promise((resolve,reject)=>{const err=e=>reject(e);server.once('error',err);server.listen(port,host,()=>{server.removeListener('error',err);const a=server.address();resolve({port:a.port,host:a.address});});});
 }
 function close(){if(closed)return closed;closing=true;const attempt=(async()=>{
  const closeNode=nodeDone?Promise.resolve():Promise.resolve().then(()=>node.close()).then(()=>{nodeDone=true;});
  const closeTls=tlsDone?Promise.resolve():new Promise((resolve,reject)=>{server.close(e=>e&&e.code!=='ERR_SERVER_NOT_RUNNING'?reject(e):resolve());server.closeIdleConnections?.();for(const socket of sockets)socket.destroy();}).then(()=>{tlsDone=true;});
  const results=await Promise.allSettled([closeNode,closeTls]);const failed=results.find(r=>r.status==='rejected');if(failed)throw failed.reason;
 })();closed=attempt;attempt.catch(()=>{if(closed===attempt)closed=null;});return attempt;}
 return Object.freeze({listenHttp,listenTls,close});
}
module.exports={createOptionalTlsNode};
