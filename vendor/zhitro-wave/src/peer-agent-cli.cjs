#!/usr/bin/env node
'use strict';
const fs=require('node:fs'),path=require('node:path');
const {fields,fail}=require('./protocol.cjs');
const {openPeerAgent}=require('./peer-agent.cjs');
function privateRead(file,max){
  if(!path.isAbsolute(file||''))fail('ZW_PRIVATE_CONFIG_REQUIRED');
  const before=fs.lstatSync(file);if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.mode&0o077||before.uid!==process.getuid()||before.size>max)fail('ZW_UNSAFE_NODE_CONFIG');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{const opened=fs.fstatSync(fd);if(opened.ino!==before.ino||opened.dev!==before.dev)fail('ZW_UNSAFE_NODE_CONFIG');const data=Buffer.alloc(before.size+1);let count=0,n;while(count<data.length&&(n=fs.readSync(fd,data,count,data.length-count,null)))count+=n;const after=fs.fstatSync(fd);if(count!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs)fail('ZW_UNSAFE_NODE_CONFIG');return data.subarray(0,count).toString('utf8');}finally{fs.closeSync(fd);}
}
async function main(){
  const args=process.argv.slice(2);if(args.includes('--help')){console.log('Usage: node src/peer-agent-cli.cjs --config /absolute/private/node.json\nExplicit enrolled node and read-only workspace shares. Keys are read from a private file, never CLI arguments.');return;}
  if(args.length!==2||args[0]!=='--config')fail('ZW_PRIVATE_CONFIG_REQUIRED');
  const config=JSON.parse(privateRead(args[1],65536));fields(config,['url','teamId','deviceId','secretFile','shares'],['url','teamId','deviceId','secretFile','shares']);
  const secret=privateRead(config.secretFile,128).trim();const agent=openPeerAgent({...config,secret});agent.start();
  console.log(JSON.stringify({status:'running',deviceId:config.deviceId,readOnly:true,shares:config.shares.map(row=>row.workspaceId)}));
  let closing=false;async function close(){if(closing)return;closing=true;await agent.close();console.log(JSON.stringify({status:'stopped'}));}
  process.once('SIGINT',()=>close().catch(()=>{process.exitCode=1;}));process.once('SIGTERM',()=>close().catch(()=>{process.exitCode=1;}));
  await agent.wait();if(!closing&&agent.status().lastError)fail(agent.status().lastError);
}
main().catch(error=>{console.error(/^ZW_/.test(error.code||'')?error.code:'ZW_NODE_START_FAILED');process.exitCode=1;});
