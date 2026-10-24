'use strict';

const crypto=require('node:crypto');
const failure=()=>Object.assign(new Error('Plugin resource is absent, revoked or owned by another BOT'),{code:'DESKTOP_PLUGIN_RESOURCE'});

// Electron objects, filesystem paths and native process handles never cross IPC.
// Typed host adapters retain them here and give the child only random handles.
function createDesktopPluginResources(){
  const entries=new Map();
  function owner(ctx){
    ctx.assertCurrent();
    const bot=ctx.scope?.botId;
    if(typeof bot!=='string'||!bot||bot.length>256||typeof ctx.pluginId!=='string'||!Number.isSafeInteger(ctx.epoch))throw failure();
    return {pluginId:ctx.pluginId,epoch:ctx.epoch,botId:bot};
  }
  function lookup(ctx,id,kind){
    const o=owner(ctx),entry=entries.get(id);
    if(!entry||entry.closing||entry.kind!==kind||entry.owner.pluginId!==o.pluginId||entry.owner.epoch!==o.epoch||entry.owner.botId!==o.botId)throw failure();
    return entry;
  }
  return Object.freeze({
    retain(ctx,kind,value,close){
      const o=owner(ctx);if(typeof close!=='function'||!/^[a-z][a-z0-9.-]{0,99}$/.test(kind)||entries.size>=256)throw failure();
      const resourceId=crypto.randomUUID(),entry={owner:o,kind,value,closing:false};entries.set(resourceId,entry);
      try{entry.close=ctx.own(async()=>{entry.closing=true;await close(value);entries.delete(resourceId);});ctx.assertCurrent();}
      catch(e){entries.delete(resourceId);Promise.resolve().then(()=>close(value)).catch(()=>{});throw e;}
      return {resourceId,kind};
    },
    async use(ctx,id,kind,fn){const e=lookup(ctx,id,kind);const result=await fn(e.value);ctx.assertCurrent();return result;},
    async release(ctx,id,kind){const e=lookup(ctx,id,kind);await e.close();ctx.assertCurrent();return {closed:true};},
    size:()=>entries.size
  });
}
module.exports={createDesktopPluginResources};
