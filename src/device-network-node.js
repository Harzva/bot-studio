'use strict';
const {NodeClient}=require('./remote');
const {fail}=require('./device-network-protocol');
// Reserved non-routable URL identifies an account-bound transport, not an HTTP
// endpoint. The existing node configuration stores no identity/Node credential.
function accountDeviceNodeClient(selected,getDesktop){
  let u;try{u=new URL(selected.url);}catch{return null;}
  if(u.hostname!=='openbot-device.invalid')return null;
  const match=/^https:\/\/openbot-device\.invalid\/d\/([a-f0-9]{64})\/([a-zA-Z0-9_-]{8,80})$/.exec(selected.url);
  if(!match)throw fail('INVALID_TARGET');
  return new NodeClient({...selected,token:'account-device-'+match[1],timeout:15000,fetch:async(url,options)=>{
    if(!String(url).startsWith(selected.url+'/api/v1/execution/'))throw fail('OPERATION_FORBIDDEN',403);
    const service=await getDesktop();
    return service.deviceFetch(match[1],match[2],'https://openbot-device.invalid'+url.slice(selected.url.length),options);
  }});
}
module.exports={accountDeviceNodeClient};
