#!/usr/bin/env node
'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const readline=require('node:readline/promises');
const {setTimeout:delay}=require('node:timers/promises');
const {HumanTeamClient}=require('../../src/human-team-client');
const {createDeviceNetworkClient,createLocalNodeExecutor}=require('../../src/device-network-client');
const {account,digest}=require('../../src/device-network-protocol');

async function main(){
  const args=process.argv.slice(2),options={};
  if(args.includes('--help')){process.stdout.write('OpenBot device connection\nRequired: --home ABSOLUTE_DIR --identity HTTPS_ORIGIN --hub HTTPS_ORIGIN --email EMAIL\nOptional: --name NAME --execute-local http://127.0.0.1:PORT --node-token-file PRIVATE_FILE\nEmail OTP is requested interactively. Local execution is opt-in and covers this Node.\n');return;}
  for(let i=0;i<args.length;i+=2){const key=args[i];if(!['--home','--identity','--hub','--email','--name','--execute-local','--node-token-file'].includes(key)||!args[i+1]||options[key]!==undefined)throw Error('INVALID_OPTIONS');options[key]=args[i+1];}
  if(!path.isAbsolute(options['--home']||'')||!options['--identity']||!options['--hub']||!options['--email']||Boolean(options['--execute-local'])!==Boolean(options['--node-token-file']))throw Error('INVALID_OPTIONS');
  let execute;
  if(options['--execute-local']){
    const fd=fs.openSync(options['--node-token-file'],fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try{const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.mode&0o077||process.getuid&&st.uid!==process.getuid()||st.size>8192)throw Error('UNSAFE_TOKEN_FILE');execute=createLocalNodeExecutor({url:options['--execute-local'],token:fs.readFileSync(fd,'utf8').trim()});}finally{fs.closeSync(fd);}
  }
  const home=options['--home'];fs.mkdirSync(home,{recursive:true,mode:0o700});
  const st=fs.lstatSync(home);if(!st.isDirectory()||st.isSymbolicLink()||st.mode&0o077||process.getuid&&st.uid!==process.getuid())throw Error('UNSAFE_HOME');
  const client=new HumanTeamClient({dir:path.join(home,'account'),persistSession:false});
  let peer;
  const stop=new AbortController(),onStop=()=>{stop.abort();peer?.close();};
  process.once('SIGINT',onStop);process.once('SIGTERM',onStop);
  try{
    await client.configure({identityURL:options['--identity'],nodeURL:options['--hub']});
    await client.sendCode({email:options['--email']});
    const prompt=readline.createInterface({input:process.stdin,output:process.stdout});let otp;
    try{otp=await prompt.question('Email verification code: ',{signal:stop.signal});}finally{prompt.close();}
    await client.signIn({email:options['--email'],otp:otp.trim()});otp=null;
    const p=await client.principal();
    peer=createDeviceNetworkClient({dir:path.join(home,'devices',digest([account(p),new URL(options['--hub']).origin])),request:(...values)=>client.network(...values),name:options['--name']||os.hostname(),platform:process.platform,execute});
    await peer.register();process.stdout.write(JSON.stringify({ok:true,deviceId:peer.id,executor:Boolean(execute)})+'\n');
    let last=Date.now();
    while(!stop.signal.aborted){
      // No process-wide proxy, TUN interface, public listener or Node token upload.
      if(Date.now()-last>15000){await peer.register();last=Date.now();}
      if(execute)await peer.tick();
      await delay(1000,undefined,{signal:stop.signal});
    }
  }finally{
    try{await peer?.offline();}catch{}peer?.close();
    try{await client.signOut();}catch{}client.close();
    process.removeListener('SIGINT',onStop);process.removeListener('SIGTERM',onStop);
  }
}
if(require.main===module)main().catch(e=>{if(e.name!=='AbortError'){process.stderr.write((/^HT_[A-Z_]+$/.test(e.code||'')?e.code:'DEVICE_CONNECTION_FAILED')+'\n');process.exitCode=1;}});
module.exports={main};
