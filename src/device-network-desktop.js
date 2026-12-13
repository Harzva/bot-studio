'use strict';
const path=require('node:path');
const os=require('node:os');
const {account,digest,fail}=require('./device-network-protocol');
const {createDeviceNetworkClient}=require('./device-network-client');
const {projectDeviceExecution}=require('./device-network-projection');

function createDeviceNetworkDesktop({dir,client,getExecutionStatus=()=>null}){
  let peer=null,scope=null,binding=null,epoch=0,closed=false,lastSeen=0,error=null;
  async function sync(){
    if(closed||typeof client.network!=='function')return null;
    const captured=epoch,p=await client.principal(),status=await client.status();
    if(captured!==epoch||closed)throw fail('SESSION_CHANGED');
    const next=digest([account(p),status.nodeURL,p.sessionId]);
    binding=digest([account(p),status.nodeURL]);
    if(scope!==next){peer?.close();scope=next;peer=createDeviceNetworkClient({dir:path.join(dir,digest([account(p),status.nodeURL])),request:(...args)=>client.network(...args),name:os.hostname(),platform:process.platform});lastSeen=0;}
    const current=peer;
    if(Date.now()-lastSeen>15000){await current.register();if(captured!==epoch||peer!==current)throw fail('SESSION_CHANGED');lastSeen=Date.now();}
    error=null;return current;
  }
  return {
    async status(){try{const current=await sync();if(!current)return {available:false};const result=await current.list();if(peer!==current||closed)throw fail('SESSION_CHANGED');return {available:true,localDeviceId:current.id,...projectDeviceExecution({devices:result.devices,localDeviceId:current.id,binding,snapshot:getExecutionStatus()})};}catch(e){error=e.code||'HT_NETWORK_UNAVAILABLE';return {available:false,error};}},
    async heartbeat(){if(Date.now()-lastSeen<15000)return;try{await sync();}catch(e){error=e.code||'HT_NETWORK_UNAVAILABLE';}},
    async revoke(deviceId){const current=await sync();if(!current)throw fail('UNAVAILABLE');return current.revoke(deviceId);},
    async nodeClient(deviceId){const current=await sync();if(!current)throw fail('UNAVAILABLE');const {NodeClient}=require('./remote');return new NodeClient({url:'https://openbot-device.invalid',token:'device-'+deviceId,fetch:current.fetchFor(deviceId),timeout:15000});},
    async descriptor(deviceId){
      const current=await sync();if(!current)throw fail('UNAVAILABLE');
      const captured=binding,listing=await current.list();
      const device=listing.devices.find(d=>d.id===deviceId&&!d.revoked&&d.online&&d.executor);if(!device)throw fail('DEVICE_OFFLINE',409);
      const client=await this.nodeClient(deviceId),info=await client.executionDescribe();
      if(peer!==current||binding!==captured)throw fail('SESSION_CHANGED');
      if(!info.ok||!info.available||typeof info.host?.id!=='string'||!Array.isArray(info.bots))throw fail('EXECUTOR_UNAVAILABLE',409);
      const bots=info.bots.filter(b=>b.available===true);
      if(!bots.length)throw fail('NO_READY_BOTS',409);
      return {hostId:info.host.id,name:device.name,bots,url:'https://openbot-device.invalid/d/'+captured+'/'+deviceId,token:'account-device-'+captured};
    },
    async fetch(expectedBinding,deviceId,url,options){
      const current=await sync();if(!current||binding!==expectedBinding)throw fail('ACCOUNT_CHANGED',403);
      return current.fetchFor(deviceId)(url,options);
    },
    reset(){epoch++;peer?.close();peer=null;scope=null;binding=null;lastSeen=0;},
    async offline(){const current=peer;try{await current?.offline();}catch{}finally{if(peer===current)this.reset();}},
    close(){closed=true;this.reset();}
  };
}
module.exports={createDeviceNetworkDesktop};
