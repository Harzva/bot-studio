'use strict';
const str=maxLength=>({type:'string',maxLength}),bool={type:'boolean'};
const obj=(properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const empty=obj({}),ack=obj({completed:{type:'boolean',enum:[true]}});
const source={type:'string',enum:['app','application','screen']},targetId={type:'string',minLength:32,maxLength:32},audioMode={type:'string',enum:['system','system-and-microphone']};
const inputs={applications:empty,screenshot:obj({source,targetId},['source']),record:obj({source,targetId,audioMode,maxDurationSeconds:{type:'number',minimum:1,maximum:180}},['source','audioMode','maxDurationSeconds']),
  'demo-prepare':empty,voices:empty,narrate:empty};
const application=obj({targetId,name:str(1024),windowTitle:str(256)});
const outputs={applications:obj({ok:bool,applications:{type:'array',items:application,maxItems:100}}),screenshot:ack,record:ack,'demo-prepare':ack,voices:ack,narrate:ack};
const capabilities={applications:'capture.observe',screenshot:'capture.observe',record:'capture.record','demo-prepare':'capture.demo',voices:'capture.narrate',narrate:'capture.narrate'};
function manifest(version,nativeHelpers){
  const tools=Object.entries(inputs).map(([method,input])=>({id:'capture.'+method,title:'Capture '+method,method,input,capabilities:[capabilities[method]]}));
  tools.find(t=>t.method==='applications').input=obj({query:str(256)},[]);
  return {schema:'openbot.desktop-plugin/1',id:'desktop-capture',name:'DSH Desktop Capture',version,hostApi:'^1.0.0',platforms:['darwin'],architectures:['arm64'],minimumOS:{darwin:'24.0.0'},runtime:{kind:'node-process',node:'>=22 <26',nativeAddons:false},entry:'worker.cjs',dataVersion:1,
    capabilities:[...new Set(Object.values(capabilities))],contributions:{tools,actions:[],settings:[],panels:[]},nativeHelpers};
}
module.exports={inputs,outputs,capabilities,manifest};
