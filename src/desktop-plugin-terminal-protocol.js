'use strict';
// Stable, data-only native terminal broker operations. Permissions, workspace
// ownership, writer leases, sequence fences and PTY cleanup remain host-owned.
const str=(n=128)=>({type:'string',maxLength:n}),int=(minimum=0,maximum=Number.MAX_SAFE_INTEGER)=>({type:'integer',minimum,maximum});
const bool={type:'boolean'},nullable=s=>({anyOf:[s,{type:'null'}]});
const obj=(properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const arr=(items,maxItems=50)=>({type:'array',items,maxItems});
const empty=obj({}),dims={rows:int(2,500),cols:int(10,1000)},terminalId=str(),lease=str(),sequence=int();
const settings=obj({...dims,defaultLauncher:str(64)});
const summary=obj({id:terminalId,launcher:str(64),pid:nullable(int(1)),state:str(40),...dims,writer:nullable(str()),exitCode:nullable(int(-1)),execution:obj({kind:{type:'string',enum:['local']},label:str(100),cwd:str(8192)})},['id','launcher','pid','state','rows','cols','writer','exitCode']);
const journalRecord=obj({id:str(),command:str(8192),commandTruncated:bool,output:str(32768),outputTruncated:bool,startedAt:int(),finishedAt:nullable(int()),durationMs:nullable({type:'number',minimum:0}),exitCode:nullable(int(-1)),status:str(40)});
const inputs={
  list:empty,open:obj({launcher:str(64),requestId:str(),...dims},['requestId']),read:obj({terminalId,offset:int()}),
  claim:obj({terminalId,viewerId:str()}),write:obj({terminalId,lease,sequence,data:{type:'string',minLength:1,maxLength:65536}}),resize:obj({terminalId,lease,...dims}),close:obj({terminalId,lease}),
  commands:obj({terminalId,lastN:int(1,50)},['terminalId']),rerun:obj({terminalId,commandId:str(),lease,sequence}),settings:empty,
  'settings-update':obj({expectedRevision:int(),...dims,defaultLauncher:str(64)},['expectedRevision'])
};
const outputs={
  list:obj({terminals:arr(summary,12),launchers:arr(obj({id:str(64),label:str(100),available:bool}),64),cwd:str(8192)}),open:summary,
  read:obj({data:str(65536),nextOffset:int(),baseOffset:int(),gap:bool,state:str(40),exitCode:nullable(int(-1))}),claim:obj({lease,nextSequence:int()}),write:obj({nextSequence:int()}),resize:obj(dims),close:obj({closed:bool}),
  commands:obj({terminalId,status:str(40),reason:str(1000),records:arr(journalRecord),truncated:bool,total:int()},['terminalId','status','records','truncated','total']),
  rerun:obj({nextSequence:int()}),settings:obj({revision:int(),settings}),'settings-update':obj({revision:int(),settings})
};
const capabilities=Object.fromEntries(Object.keys(inputs).map(op=>[op,['list','read','commands','settings'].includes(op)?'terminal.read':op==='open'?'terminal.open':op==='settings-update'?'terminal.configure':'terminal.write']));
function manifest(version){
  const tools=Object.entries(inputs).map(([method,input])=>({id:'terminal.'+method,title:'Terminal '+method,method,input,capabilities:[capabilities[method]]}));
  // Search/filter is plugin feature logic. The native broker returns bounded
  // command history; it never interprets transcript text as instructions.
  tools.find(t=>t.method==='commands').input=obj({...inputs.commands.properties,query:str(300),status:{type:'string',enum:['running','succeeded','failed','interrupted']}},['terminalId']);
  return {schema:'openbot.desktop-plugin/1',id:'superterminal',name:'DSH SuperTerminal',version,hostApi:'^1.0.0',platforms:['darwin'],architectures:['arm64','x64'],minimumOS:{},
    runtime:{kind:'node-process',node:'>=22 <23',nativeAddons:false},entry:'worker.cjs',dataVersion:1,capabilities:[...new Set(Object.values(capabilities))],
    contributions:{tools,actions:[],settings:[],panels:[{id:'terminal.panel',title:'Terminal',method:'list',input:empty,capabilities:['terminal.read']}]},nativeHelpers:[]};
}
module.exports={inputs,outputs,capabilities,manifest};
