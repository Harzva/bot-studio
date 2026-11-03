'use strict';
// OpenScreen workers receive opaque recording identities only. The host
// resolves the BOT-owned recording, manages the executable and saves media.
function createOpenScreenBroker({host}) {
  if (typeof host !== 'function') throw new TypeError('OpenScreen host is required');
  return {'openscreen.process': {
    capability:'openscreen.process',
    input:{type:'object',properties:{mediaHandle:{type:'string',minLength:1,maxLength:80},captions:{type:'boolean'},annotation:{type:'string',maxLength:200}},required:['mediaHandle','captions','annotation'],additionalProperties:false},
    output:{type:'object',properties:{id:{type:'string',minLength:32,maxLength:32},state:{type:'string',maxLength:20}},required:['id','state'],additionalProperties:false},
    async invoke(input,ctx) {
      ctx.assertCurrent();
      if (ctx.pluginId !== 'openscreen' || ctx.contributionId !== 'openscreen.process' || typeof ctx.scope?.botId !== 'string') throw Object.assign(new Error('视频插件调用范围无效'),{code:'OPENSCREEN_SCOPE'});
      const identity={pluginId:ctx.pluginId,scope:ctx.scope,epoch:ctx.epoch,releaseDigest:ctx.releaseDigest};
      const h=host();const result=h.startJob({action:'process',botId:ctx.scope.botId,recordingId:input.mediaHandle,captions:input.captions,annotation:input.annotation},identity);
      let release;try {release=ctx.own(()=>h.cancelJob(result.id,identity),{busy:()=>true});h.observeJob(result.id,identity,()=>release().catch(()=>{}));ctx.assertCurrent();}
      catch(e){await h.cancelJob(result.id,identity);throw e;}return result;
    }
  }};
}
module.exports={createOpenScreenBroker};
