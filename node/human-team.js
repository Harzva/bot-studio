#!/usr/bin/env node
'use strict';
const path=require('node:path');
const fs=require('node:fs');
const {parseArgs}=require('node:util');
const {createHumanTeamServer}=require('../src/human-team-server');
const {values}=parseArgs({options:{'identity-url':{type:'string'},'public-origin':{type:'string'},host:{type:'string',default:'127.0.0.1'},port:{type:'string',default:'4320'},data:{type:'string'},repositories:{type:'string'}}});
const port=Number(values.port);
if(!values['identity-url']||!values.data||!path.isAbsolute(values.data)||!Number.isInteger(port)||port<1||port>65535)throw new Error('Usage: node node/human-team.js --identity-url https://identity.example --data /private/team-data [--host 127.0.0.1 --port 4320]');
let service,stopping=false;
async function stop(){if(stopping)return;stopping=true;try{await service?.close();}catch{process.exitCode=1;}}
(async()=>{
  if(!['127.0.0.1','::1'].includes(values.host))throw new Error('Use a TLS reverse proxy for remote clients');
  const teamRepositories={};
  if(values.repositories){
    const fd=fs.openSync(values.repositories,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    let config;try{const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.mode&0o077||st.uid!==process.getuid()||st.size>65536)throw Error('Private repository config required');config=JSON.parse(fs.readFileSync(fd,'utf8'));}finally{fs.closeSync(fd);}
    if(!config||Object.getPrototypeOf(config)!==Object.prototype)throw Error('Invalid repository config');
    for(const [teamId,row]of Object.entries(config)){
      if(!/^team_[A-Za-z0-9_-]+$/.test(teamId)||!row||Object.keys(row).some(k=>!['repo','tokenEnv'].includes(k))||typeof row.repo!=='string')throw Error('Invalid repository config');
      const env={};if(row.tokenEnv!==undefined){if(!/^[A-Z][A-Z0-9_]{1,100}$/.test(row.tokenEnv)||!process.env[row.tokenEnv])throw Error('Missing team repository credential');env.OPENBOT_TEAM_GITHUB_TOKEN=process.env[row.tokenEnv];}
      teamRepositories[teamId]={repo:row.repo,env};
    }
  }
  service=await createHumanTeamServer({dir:values.data,identityURL:values['identity-url'],host:values.host,port,publicOrigin:values['public-origin'],teamRepositories});
  console.log('Bot Studio team node listening on '+values.host+':'+port);
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
})().catch(()=>{console.error('Team node startup failed. Check identity URL, private data directory and port.');process.exitCode=1;});
