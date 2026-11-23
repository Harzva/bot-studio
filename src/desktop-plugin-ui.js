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
async function desktopPluginContributionAction(raw,{contributions,mcpAppHost,resolveScope,listBots,approve,assertOpen}){
  assertOpen();const request=plain(raw);canonical(request);fields(request,['action','input']);const input=request.input;
  if(request.action==='list'){
    fields(input,['pluginId']);if(typeof input.pluginId!=='string')throw new Error('Invalid plugin id');
    const items=contributions
      ?contributions.list({caller:'app'}).filter(c=>c.pluginId===input.pluginId)
      :mcpAppHost.listTools({caller:'app',appId:input.pluginId});
    return {contributions:items,bots:listBots()};
  }
  if(request.action==='read-detail'){
    if(!contributions&&mcpAppHost){
      fields(input,['detailHandle','botId','viewId','offset','limit'],['detailHandle','botId','viewId']);
      const bound=resolveScope(input.botId);
      assertOpen();
      const view=mcpAppHost.getView(input.viewId);
      if(view.botId!==bound.botId)throw new Error('BOT workspace changed');
      return {detail:await mcpAppHost.handleRpc(input.viewId,{method:'openbot/read-detail',params:{detailHandle:input.detailHandle,offset:input.offset,limit:input.limit}},{caller:'app'})};
    }
    fields(input,['detailHandle','botId','pluginId','offset','limit'],['detailHandle','botId','pluginId']);
    if(typeof input.pluginId!=='string'||typeof input.botId!=='string')throw new Error('Invalid detail request');
    const bound=resolveScope(input.botId);
    assertOpen();
    return {detail:contributions.readDetail(input.detailHandle,{scope:{botId:bound.botId,pluginId:input.pluginId},offset:input.offset,limit:input.limit})};
  }
  if(request.action==='abort-view'){
    fields(input,['viewId']);
    const contribAborted=typeof contributions?.abortView==='function'?contributions.abortView(input.viewId):0;
    const hostAborted=typeof mcpAppHost?.abortView==='function'?mcpAppHost.abortView(input.viewId):0;
    return {aborted:contribAborted+hostAborted};
  }
  if(mcpAppHost){
    if(request.action==='open-view'){
      fields(input,['appId','botId','viewId','fileGrants','hidden'],['appId','botId']);
      const bound=resolveScope(input.botId);
      return mcpAppHost.openView({...input,botId:bound.botId});
    }
    if(request.action==='show-view'){
      fields(input,['viewId']);
      const view=mcpAppHost.getView(input.viewId);
      const bound=resolveScope(view.botId);
      if(bound.botId!==view.botId)throw new Error('BOT workspace changed');
      return mcpAppHost.showView(input.viewId);
    }
    if(request.action==='hide-view'){
      fields(input,['viewId']);
      const view=mcpAppHost.getView(input.viewId);
      const bound=resolveScope(view.botId);
      if(bound.botId!==view.botId)throw new Error('BOT workspace changed');
      return mcpAppHost.hideView(input.viewId);
    }
    if(request.action==='close-view'){fields(input,['viewId']);return mcpAppHost.closeView(input.viewId);}
    if(request.action==='mcp-rpc'){
      fields(input,['viewId','method','params'],['viewId','method']);
      const view=mcpAppHost.getView(input.viewId);
      const bound=resolveScope(view.botId);
      if(bound.botId!==view.botId)throw new Error('BOT workspace changed');
      return {result:await mcpAppHost.handleRpc(input.viewId,{method:input.method,...(input.params!==undefined?{params:input.params}:{})},{caller:'app',
        guard:()=>{assertOpen();if(canonical(bound)!==canonical(resolveScope(view.botId)))throw new Error('BOT workspace changed');}})};
    }
  }
  if(request.action!=='invoke')throw new Error('Unsupported plugin contribution action');
  if(!contributions&&mcpAppHost){
    fields(input,['pluginId','contributionId','botId','input','viewId'],['pluginId','contributionId','botId','input','viewId']);
    const bound=resolveScope(input.botId);
    const view=mcpAppHost.getView(input.viewId);
    if(view.botId!==bound.botId||view.appId!==input.pluginId)throw new Error('Plugin view scope mismatch');
    return {result:await mcpAppHost.handleRpc(input.viewId,{method:'tools/call',params:{name:input.contributionId,arguments:input.input}},{caller:'app',
      guard:()=>{assertOpen();if(canonical(bound)!==canonical(resolveScope(input.botId)))throw new Error('BOT workspace changed');}})};
  }
  fields(input,['pluginId','contributionId','botId','input','viewId'],['pluginId','contributionId','botId','input']);
  const bound=resolveScope(input.botId);
  return {result:await contributions.invoke({pluginId:input.pluginId,contributionId:input.contributionId,input:input.input},{scope:bound,approve,caller:'app',
    ...(input.viewId!==undefined?{viewId:input.viewId}:{}),
    guard:()=>{assertOpen();if(canonical(bound)!==canonical(resolveScope(input.botId)))throw new Error('BOT workspace changed');}})};
}
module.exports={desktopPluginAction,desktopPluginContributionAction};
