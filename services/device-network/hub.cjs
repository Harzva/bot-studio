#!/usr/bin/env node
'use strict';
const {parseArgs}=require('node:util');
const path=require('node:path');
const {createHumanTeamServer}=require('../../src/human-team-server');

async function main(args=process.argv.slice(2)) {
  const {values}=parseArgs({args,options:{identity:{type:'string'},origin:{type:'string'},data:{type:'string'},port:{type:'string',default:'17430'}}});
  const port=Number(values.port),origin=new URL(values.origin);
  if(origin.protocol!=='https:'||origin.origin!==values.origin||!values.identity||!path.isAbsolute(values.data||'')||!Number.isInteger(port)||port<1024||port>65535)throw Error('INVALID_OPTIONS');
  // Reuse account verification and the existing hub; no public local listener,
  // company file service, model executor, or general-purpose proxy is enabled.
  const service=await createHumanTeamServer({dir:values.data,identityURL:values.identity,host:'127.0.0.1',port,allowedOrigins:[origin.origin],companyData:false,publicOrigin:origin.origin});
  let closing=false;
  const close=async()=>{if(closing)return;closing=true;await service.close();};
  process.once('SIGTERM',close);process.once('SIGINT',close);
  process.stdout.write(JSON.stringify({ok:true,listen:'127.0.0.1',port})+'\n');
  return service;
}
if(require.main===module)main().catch(()=>{process.stderr.write('OPENBOT_HUB_START_FAILED\n');process.exitCode=1;});
module.exports={main};
