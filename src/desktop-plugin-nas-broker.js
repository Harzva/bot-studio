'use strict';

const {canonical,validateValue}=require('./desktop-plugin-contract');
const {inputs,outputs,capabilities,scope:scopeSchema}=require('./desktop-plugin-nas-protocol');
const failure=message=>Object.assign(new Error(message),{code:'DESKTOP_PLUGIN_NAS_SCOPE'});
function validateScope(value){
  try{return validateValue(scopeSchema,value);}catch{throw failure('NAS requires a current private personal scope');}
}
function projectNavigation(result,view,operation){
  if(field(result,'view')!==view)throw failure('NAS host returned a different navigation view');
  return validateValue(outputs[operation],{opened:field(result,'opened'),view});
}

// Read only explicitly declared data properties. Extra host metadata never
// enters the plugin transport, including credentials, URLs and local paths.
function field(value,key){
  if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw failure('Invalid NAS metadata');
  const descriptor=Object.getOwnPropertyDescriptor(value,key);
  if(!descriptor||!Object.hasOwn(descriptor,'value'))throw failure('Invalid NAS metadata field');
  return descriptor.value;
}
function projectOverview(raw){
  const nodes=field(raw,'nodes');
  if(!Array.isArray(nodes)||nodes.length>50)throw failure('NAS node metadata exceeds its limit');
  let botCount=0;
  const nodeIds=new Set();
  const projected=nodes.map(node=>{
    const id=field(node,'id'),bots=field(node,'bots'),hostId=field(node,'hostId'),connected=field(node,'connected');
    if(nodeIds.has(id))throw failure('Duplicate NAS node');nodeIds.add(id);
    if(!Array.isArray(bots)||(botCount+=bots.length)>100)throw failure('NAS BOT metadata exceeds its limit');
    if(hostId===''&&(connected!==false||bots.length))throw failure('Unverified NAS connection cannot advertise targets');
    const botIds=new Set();
    return {id,name:field(node,'name'),hostId,connected,bots:bots.map(bot=>{
      const id=field(bot,'id');if(botIds.has(id))throw failure('Duplicate NAS BOT');botIds.add(id);
      return {id,name:field(bot,'name'),desktopAvailable:field(bot,'desktopAvailable')};
    })};
  });
  return validateValue(outputs.overview,{nodes:projected,selectedBotId:field(raw,'selectedBotId')});
}

function createDesktopNasBroker({resolveScope,overview,navigate}={}){
  if([resolveScope,overview,navigate].some(fn=>typeof fn!=='function'))throw new TypeError('NAS scope resolver, overview and navigation callbacks are required');
  return Object.fromEntries(Object.keys(inputs).map(operation=>['nas.'+operation,{
    capability:capabilities[operation],input:inputs[operation],output:outputs[operation],
    async invoke(input,ctx){
      if(ctx?.pluginId!=='nas'||typeof ctx.assertCurrent!=='function')throw failure('NAS extension owner changed');
      // Capture an immutable grant before the first await. Comparing with both
      // the current context and authority catches in-place rebinds as well.
      const scope=Object.freeze(validateScope(ctx.scope)),expected=canonical(scope);
      const guard=()=>{
        ctx.assertCurrent();
        if(ctx.signal?.aborted)throw failure('NAS navigation cancelled');
        if(ctx.pluginId!=='nas'||canonical(validateScope(ctx.scope))!==expected)throw failure('NAS scope changed');
        const actual=resolveScope(scope);
        if(!actual||canonical(validateScope(actual))!==expected)throw failure('NAS identity or target changed');
        ctx.assertCurrent();
        if(ctx.signal?.aborted)throw failure('NAS navigation cancelled');
        return scope;
      };
      guard();
      const request=validateValue(inputs[operation],input);
      if(operation==='open-connection'){
        let result;
        guard();try{result=await navigate({view:'connection'},{signal:ctx.signal,guard});}finally{guard();}
        return projectNavigation(result,'connection',operation);
      }
      if(operation!=='overview'&&(request.nodeId!==scope.nodeId||request.hostId!==scope.hostId||request.botId!==scope.botId))throw failure('NAS navigation target differs from its scope');
      let raw;
      guard();try{raw=await overview(scope,{signal:ctx.signal,guard});}finally{guard();}
      const state=projectOverview(raw);
      if(operation==='overview')return state;
      const node=state.nodes.find(node=>node.id===request.nodeId&&node.hostId===request.hostId);
      const bot=node?.bots.find(bot=>bot.id===request.botId);
      if(!bot||!node.connected||!bot.desktopAvailable)throw failure('NAS navigation target is unavailable');
      const view=operation==='open-desktop'?'desktop':'workspace';
      let result;
      guard();try{result=await navigate({view,...request},{signal:ctx.signal,guard});}finally{guard();}
      // The host callback cannot redirect the declared operation or leak its
      // internal acknowledgement metadata through the plugin result.
      return projectNavigation(result,view,operation);
    }
  }]));
}
module.exports={createDesktopNasBroker};
