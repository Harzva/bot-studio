'use strict';

// NAS navigation is a host UI capability. This protocol exposes no transport,
// filesystem, credentials, process control, or autonomous model tools.
const str=(maxLength=128,minLength=0)=>({type:'string',minLength,maxLength});
const obj=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const bool={type:'boolean'},empty=obj({});
const target=obj({nodeId:str(128,1),hostId:str(128,1),botId:str(128,1)});
const bot=obj({id:str(128,1),name:str(200),desktopAvailable:bool});
// An unverified saved connection has no pinned host identity or target BOTs.
const node=obj({id:str(128,1),name:str(200),hostId:str(),connected:bool,bots:{type:'array',items:bot,maxItems:100}});
const overview=obj({nodes:{type:'array',items:node,maxItems:50},selectedBotId:str()});
const navigation=obj({opened:bool,view:{type:'string',enum:['connection','desktop','workspace']}});
const inputs={overview:empty,'open-connection':empty,'open-desktop':target,'open-workspace':target};
const outputs={overview,'open-connection':navigation,'open-desktop':navigation,'open-workspace':navigation};
const capabilities={overview:'nas.read','open-connection':'nas.navigate','open-desktop':'nas.navigate','open-workspace':'nas.navigate'};
const scope=obj({kind:{type:'string',enum:['nas']},mode:{type:'string',enum:['private']},botId:str(),hostId:str(),nodeId:str(),revision:str(256)});
function manifest(version='0.1.0'){
  const actions=['open-connection','open-desktop','open-workspace'].map(method=>({id:'nas.'+method,title:method==='open-connection'?'NAS connections':method==='open-desktop'?'Open NAS desktop':'Open NAS workspace',method,input:inputs[method],capabilities:[capabilities[method]]}));
  return {schema:'openbot.desktop-plugin/1',id:'nas',name:'NAS',version,hostApi:'^1.0.0',requiredHostCapabilities:['nas.entry.v1'],platforms:['darwin'],architectures:['arm64','x64'],minimumOS:{},
    runtime:{kind:'node-process',node:'>=22 <26',nativeAddons:false},entry:'worker.cjs',dataVersion:1,capabilities:['nas.read','nas.navigate'],
    contributions:{tools:[],actions,settings:[],panels:[{id:'nas.overview',title:'NAS',method:'overview',input:inputs.overview,capabilities:['nas.read']}]},nativeHelpers:[]};
}
module.exports={inputs,outputs,capabilities,scope,manifest};
