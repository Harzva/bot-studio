#!/usr/bin/env node
'use strict';
const path=require('node:path');
const {createService}=require('./server.cjs');
const {verifyHostContract}=require('./openbot-host.cjs');
async function main(){
  const args=process.argv.slice(2),options={};
  if(args.includes('--help')){console.log('Usage: node src/cli.cjs --data /absolute/private/lab --openbot-root /absolute/OpenBot/source --identity-url http://127.0.0.1:PORT [--port 0]\nLoopback only. Identity/SMTP must be configured separately. No credentials on command line.');return;}
  for(let i=0;i<args.length;i+=2){if(!['--data','--openbot-root','--identity-url','--port'].includes(args[i])||!args[i+1]||options[args[i]])throw Error('ZW_INVALID_ARGUMENTS');options[args[i]]=args[i+1];}
  if(!path.isAbsolute(options['--data']||'')||!path.isAbsolute(options['--openbot-root']||'')||!options['--identity-url'])throw Error('ZW_EXPLICIT_CONFIGURATION_REQUIRED');
  const port=Number(options['--port']||0);if(!Number.isSafeInteger(port)||port<0||port>65535)throw Error('ZW_INVALID_PORT');
  const contract=require('../host-contract.json');
  verifyHostContract(options['--openbot-root'],contract.team);
  const service=await createService({dir:options['--data'],openbotRoot:options['--openbot-root'],identityURL:options['--identity-url'],port});
  console.log(JSON.stringify({service:'zhitro-wave-company-assets',url:service.url,dataRoot:options['--data'],status:'running',modelsEnabled:false}));
  let closing=false;async function close(){if(closing)return;closing=true;await service.close();console.log(JSON.stringify({status:'stopped'}));}
  process.once('SIGINT',()=>close().catch(()=>{process.exitCode=1;}));process.once('SIGTERM',()=>close().catch(()=>{process.exitCode=1;}));
}
main().catch(error=>{console.error(/^(ZW_|HT_|NODE_)/.test(error.code||error.message)?error.code||error.message:'ZW_START_FAILED');process.exitCode=1;});
