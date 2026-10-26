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
const {openEncryptedClient,runDeviceNetworkDaemon,readPrivateFile}=require('../../src/device-network-daemon');
const {Writable}=require('node:stream');

async function legacyMain(args){
  const options={};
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
function parseOptions(args,mode){
  const options={},allowed=mode==='enroll'?['--home','--identity','--hub','--email','--employee','--password-file']:['--home','--name','--execute-local','--node-token-file'];
  for(let i=0;i<args.length;i+=2){const key=args[i];if(!allowed.includes(key)||!args[i+1]||options[key]!==undefined)throw Error('INVALID_OPTIONS');options[key]=args[i+1];}
  if(!path.isAbsolute(options['--home']||''))throw Error('INVALID_OPTIONS');
  if(mode==='enroll'&&(!options['--identity']||!options['--hub']||Boolean(options['--email'])===Boolean(options['--employee'])||options['--password-file']&&!options['--employee']))throw Error('INVALID_OPTIONS');
  if(mode==='run'&&Boolean(options['--execute-local'])!==Boolean(options['--node-token-file']))throw Error('INVALID_OPTIONS');
  return options;
}
async function promptSecret(label,signal){
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Object.assign(Error('DEVICE_INTERACTIVE_REQUIRED'),{code:'DEVICE_INTERACTIVE_REQUIRED'});
  const muted=new Writable({write(chunk,encoding,done){done();}});
  const prompt=readline.createInterface({input:process.stdin,output:muted,terminal:true});
  process.stdout.write(label);
  try{return await prompt.question('',{signal});}finally{prompt.close();muted.end();process.stdout.write('\n');}
}
async function main(args=process.argv.slice(2)){
  if(args.includes('--help')){
    process.stdout.write('OpenBot device connection\n  enroll --home ABSOLUTE_DIR --identity HTTPS_ORIGIN --hub HTTPS_ORIGIN (--email EMAIL | --employee NUMBER [--password-file PRIVATE_0600_FILE])\n  run --home ABSOLUTE_DIR [--name NAME] [--execute-local http://127.0.0.1:PORT --node-token-file PRIVATE_0600_FILE]\nEnroll once interactively; run keeps the encrypted identity session and stable device ID across restarts. Passwords are never accepted in argv.\nThe original options-only email OTP connection remains available.\n');return;
  }
  if(!['enroll','run'].includes(args[0]))return legacyMain(args);
  const mode=args[0],options=parseOptions(args.slice(1),mode),home=options['--home'];
  const stop=new AbortController(),onStop=()=>stop.abort();
  process.once('SIGINT',onStop);process.once('SIGTERM',onStop);
  let client;
  try{
    const fetchWithStop=(url,init={})=>globalThis.fetch(url,{...init,signal:AbortSignal.any([init.signal,...(new URL(url).pathname.endsWith('/offline')?[]:[stop.signal])].filter(Boolean))});
    client=openEncryptedClient({home,create:mode==='enroll',fetch:fetchWithStop});
    if(mode==='enroll'){
      let stored;
      try{stored=JSON.parse(readPrivateFile(path.join(home,'account/settings.json'),65536));}catch(error){if(error.code!=='ENOENT')throw error;}
      const requestedOrigin=value=>{const url=new URL(value);if(url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('INVALID_OPTIONS');return url.origin;};
      // Re-enrollment for the same authority replaces its session through signIn;
      // it does not discard device credentials or require a working old session.
      if(stored?.credential){
        if(stored.identityURL!==requestedOrigin(options['--identity'])||stored.nodeURL!==requestedOrigin(options['--hub']))throw Object.assign(Error('HT_CLIENT_SIGN_OUT_REQUIRED'),{code:'HT_CLIENT_SIGN_OUT_REQUIRED'});
      }else await client.configure({identityURL:options['--identity'],nodeURL:options['--hub']});
      if(options['--employee']){
        let password=options['--password-file']?readPrivateFile(options['--password-file'],512).toString('utf8').replace(/\r?\n$/,''):await promptSecret('OpenBot account password: ',stop.signal);
        try{await client.signInPassword({employeeNumber:options['--employee'],password});}finally{password=null;}
      }else{
        await client.sendCode({email:options['--email']});
        let otp=await promptSecret('Email verification code: ',stop.signal);
        try{await client.signIn({email:options['--email'],otp:otp.trim()});}finally{otp=null;}
      }
      await client.principal();
      process.stdout.write(JSON.stringify({ok:true,enrolled:true})+'\n');
    }else{
      let execute;
      if(options['--execute-local'])execute=createLocalNodeExecutor({url:options['--execute-local'],token:readPrivateFile(options['--node-token-file']).toString('utf8').trim()});
      await runDeviceNetworkDaemon({home,client,signal:stop.signal,execute,name:options['--name'],onEvent:event=>process.stdout.write(JSON.stringify({ok:true,...event})+'\n')});
    }
  }finally{
    client?.close();
    process.removeListener('SIGINT',onStop);process.removeListener('SIGTERM',onStop);
  }
}
if(require.main===module)main().catch(e=>{if(e.name!=='AbortError'){process.stderr.write((e.code==='HT_PASSWORD_CHANGE_REQUIRED'?'HT_PASSWORD_CHANGE_REQUIRED: Complete the required password change in OpenBot before enrolling or running this device.':/^(?:HT|DEVICE)_[A-Z_]+$/.test(e.code||'')?e.code:'DEVICE_CONNECTION_FAILED')+'\n');process.exitCode=1;}});
module.exports={main,parseOptions};
