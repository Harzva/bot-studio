#!/usr/bin/env node
'use strict';
const path=require('node:path');
const {parseArgs}=require('node:util');
const {createHumanTeamServer}=require('../src/human-team-server');
const {values}=parseArgs({options:{'identity-url':{type:'string'},'public-origin':{type:'string'},host:{type:'string',default:'127.0.0.1'},port:{type:'string',default:'4320'},data:{type:'string'}}});
const port=Number(values.port);
if(!values['identity-url']||!values.data||!path.isAbsolute(values.data)||!Number.isInteger(port)||port<1||port>65535)throw new Error('Usage: node node/human-team.js --identity-url https://identity.example --data /private/team-data [--host 127.0.0.1 --port 4320]');
let service,stopping=false;
async function stop(){if(stopping)return;stopping=true;try{await service?.close();}catch{process.exitCode=1;}}
(async()=>{
  if(!['127.0.0.1','::1'].includes(values.host))throw new Error('Use a TLS reverse proxy for remote clients');
  service=await createHumanTeamServer({dir:values.data,identityURL:values['identity-url'],host:values.host,port,publicOrigin:values['public-origin']});
  console.log('OpenBot team node listening on '+values.host+':'+port);
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
})().catch(()=>{console.error('Team node startup failed. Check identity URL, private data directory and port.');process.exitCode=1;});
