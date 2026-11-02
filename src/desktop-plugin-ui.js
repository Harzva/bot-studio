'use strict';
const {plain,canonical,fields}=require('./desktop-plugin-contract');
async function desktopPluginAction(manager,raw,assertOpen){
  assertOpen();const request=plain(raw);canonical(request);fields(request,['action','input'],['action']);
  const input=request.input??{};
  switch(request.action){
    case 'list':fields(input,[]);return manager.list();
    case 'refresh':fields(input,[]);await manager.refresh();return manager.list();
    case 'prepare':
      fields(input,['pluginId','operation','version'],['pluginId','operation']);
      return {proposal:await manager.prepare(input.pluginId,input.operation,input.version===undefined?{}:{version:input.version})};
    case 'commit':fields(input,['token']);if(typeof input.token!=='string')throw new Error('Invalid approval token');return manager.commit(input.token);
    case 'discard':fields(input,['token']);manager.discard(input.token);return {};
    case 'cancel-download':fields(input,['pluginId']);manager.cancelDownload(input.pluginId);return manager.list();
    default:throw new Error('Unsupported desktop plugin action');
  }
}
async function desktopPluginContributionAction(raw,{contributions,resolveScope,listBots,approve,assertOpen}){
  assertOpen();const request=plain(raw);canonical(request);fields(request,['action','input']);const input=request.input;
  if(request.action==='list'){
    fields(input,['pluginId']);if(typeof input.pluginId!=='string')throw new Error('Invalid plugin id');
    return {contributions:contributions.list().filter(c=>c.pluginId===input.pluginId),bots:listBots()};
  }
  if(request.action!=='invoke')throw new Error('Unsupported plugin contribution action');
  fields(input,['pluginId','contributionId','botId','input']);
  const bound=resolveScope(input.botId);
  return {result:await contributions.invoke({pluginId:input.pluginId,contributionId:input.contributionId,input:input.input},{scope:bound,approve,
    guard:()=>{assertOpen();if(canonical(bound)!==canonical(resolveScope(input.botId)))throw new Error('BOT workspace changed');}})};
}
module.exports={desktopPluginAction,desktopPluginContributionAction};
