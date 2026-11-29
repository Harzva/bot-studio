'use strict';
const fs=require('node:fs'),path=require('node:path');
const {parseArgs}=require('node:util');
const {createTeamLocalBots}=require('../src/team-local-bots');
const HELP=`Bot Studio company space CLI
  team space ACTION --url https://team.example --team-id TEAM
    [--local-dir /private/local-bots] [--input-file /path/input.json]

Local: catalog, listBots, getBot, createBot, updateBot, grantPermissions,
       publishTemplate, instantiateTemplate, applyResource
Shared: listTemplates, getTemplate, previewResources, repositoryStatus,
        initRepository, previewRepository, syncRepository
Admin: listBotDevices, requestBotRead, getBotRead
Local device: serve (keep this process online for administrator reads)

Set BOTSTUDIO_TEAM_SESSION_TOKEN or OPENBOT_TEAM_SESSION_TOKEN to an existing verified login token.
Private actions require --local-dir and never send private Bots to the server.
Publish requires an explicit fields snapshot; template use pins a version.
Tool permissions are disclosed metadata; executable capabilities are currently [].
`;
const LOCAL=new Set(['catalog','listBots','getBot','createBot','updateBot','grantPermissions','publishTemplate','instantiateTemplate','applyResource']);
function requester(url,token,signal){
  const endpoint=new URL(url);
  if(endpoint.username||endpoint.password||endpoint.pathname!=='/'||endpoint.search||endpoint.hash||!['https:','http:'].includes(endpoint.protocol)||endpoint.protocol==='http:'&&!/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/.test(url))throw Error('HTTPS required (numeric loopback HTTP allowed)');
  if(typeof token!=='string'||!/^\S{1,8192}$/.test(token))throw Error('BOTSTUDIO_TEAM_SESSION_TOKEN or OPENBOT_TEAM_SESSION_TOKEN is required');
  return async (action,input)=>{
    if(!['state','teamResources'].includes(action))throw Error('Invalid action');
    const body=JSON.stringify(input);if(Buffer.byteLength(body)>65536)throw Error('Input too large');
    const response=await fetch(endpoint.origin+'/api/human-team/'+action,{method:'POST',redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(125000)]),headers:{authorization:'Bearer '+token,'content-type':'application/json'},body});
    let bytes=0,chunks=[];for await(const chunk of response.body){bytes+=chunk.length;if(bytes>2*1024*1024)throw Error('Response too large');chunks.push(chunk);}
    const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(!response.ok||result.ok===false)throw Object.assign(new Error(result.code||'Team request failed'),{code:result.code});return result;
  };
}
async function main(argv){
  let local;const controller=new AbortController(),stop=()=>controller.abort();
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{
    const {values,positionals}=parseArgs({args:argv,allowPositionals:true,options:{url:{type:'string'},'team-id':{type:'string'},'local-dir':{type:'string'},'input-file':{type:'string'},help:{type:'boolean'},json:{type:'boolean'}}});
    if(values.help||!positionals.length){process.stdout.write(HELP);return 0;}
    if(positionals.length!==1||!values.url||!values['team-id'])throw Error('Use --url and --team-id');
    const action=positionals[0];let input={};
    if(values['input-file']){const file=values['input-file'];if(fs.statSync(file).size>65536)throw Error('Input too large');input=JSON.parse(fs.readFileSync(file,'utf8'));}
    const request=requester(values.url,process.env.BOTSTUDIO_TEAM_SESSION_TOKEN||process.env.OPENBOT_TEAM_SESSION_TOKEN,controller.signal);let result;
    if(LOCAL.has(action)||action==='serve'){
      if(!path.isAbsolute(values['local-dir']||''))throw Error('Private actions require explicit absolute --local-dir');
      local=createTeamLocalBots({dir:values['local-dir'],request});
      if(action==='serve'){
        process.stdout.write(JSON.stringify({ok:true,teamId:values['team-id'],status:'serving-local-bots'})+'\n');
        while(!controller.signal.aborted){await local.serveReads({teamId:values['team-id']});await new Promise(resolve=>{const done=()=>{clearTimeout(timer);controller.signal.removeEventListener('abort',done);resolve();};const timer=setTimeout(done,3000);controller.signal.addEventListener('abort',done,{once:true});if(controller.signal.aborted)done();});}
        return 0;
      }
      result=await local.handle({teamId:values['team-id'],action,input});
    }else result=await request('teamResources',{teamId:values['team-id'],action,input});
    process.stdout.write(JSON.stringify(result)+'\n');return 0;
  }catch(error){process.stderr.write(JSON.stringify({ok:false,code:error.code||'INVALID_ARGUMENT',message:error.message})+'\n');return controller.signal.aborted?130:1;}
  finally{await local?.close();process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
}
module.exports={main,requester,HELP};
