'use strict';
const {fail,uid}=require('./protocol.cjs');
// Bounded transient HTTP correlations, not a task executor or durable task queue.
function createPeerRelay(){
  const requests=new Map(),polls=new Map(),seen=new Map();let closed=false;
  const key=node=>node.teamId+':'+node.deviceId;
  async function deliver(node){
    const poll=polls.get(key(node));if(!poll)return;
    const request=[...requests.values()].find(row=>key(row.node)===key(node)&&!row.delivered);if(!request)return;
    request.delivered=true;
    try{await request.authorize();if(!requests.has(request.id))return;if(polls.get(key(node))!==poll){request.delivered=false;return;}poll.resolve({ok:true,job:{id:request.id,...request.job}});}
    catch(error){request.finish(error);}
  }
  return {
    request(node,job,authorize,{signal,timeoutMs=5000}={}){
      if(closed)fail('ZW_CLOSING',503);if(requests.size>=32)fail('ZW_BUSY',503);
      return new Promise((resolve,reject)=>{
        const request={id:uid('peer_'),node,job,authorize,delivered:false};
        const abort=()=>request.finish(Object.assign(new Error('ZW_PEER_ABORTED'),{code:'ZW_PEER_ABORTED',status:408}));
        request.finish=(error,result)=>{if(!requests.delete(request.id))return;clearTimeout(request.timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(result);};
        request.timer=setTimeout(()=>request.finish(Object.assign(new Error('ZW_PEER_OFFLINE_OR_TIMEOUT'),{code:'ZW_PEER_OFFLINE_OR_TIMEOUT',status:504})),timeoutMs);
        requests.set(request.id,request);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();else void deliver(node);
      });
    },
    poll(node,{signal}={}){
      if(closed)fail('ZW_CLOSING',503);if(polls.has(key(node)))fail('ZW_NODE_ALREADY_POLLING',409);if(polls.size>=100)fail('ZW_BUSY',503);
      seen.set(key(node),Date.now());return new Promise(resolve=>{
        const abort=()=>finish({ok:true,job:null});
        const finish=value=>{if(polls.get(key(node))!==poll)return;polls.delete(key(node));clearTimeout(poll.timer);signal?.removeEventListener('abort',abort);resolve(value);};
        const poll={resolve:finish,timer:setTimeout(()=>finish({ok:true,job:null}),8000)};
        polls.set(key(node),poll);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();else void deliver(node);
      });
    },
    async reply(node,requestId,result){
      const request=requests.get(requestId);if(!request||key(request.node)!==key(node)||!request.delivered)fail('ZW_PEER_REQUEST_GONE',404);
      seen.set(key(node),Date.now());try{await request.authorize();request.finish(null,result);return {ok:true};}catch(error){request.finish(error);throw error;}
    },
    isConnected(teamId,deviceId){return !closed&&Date.now()-(seen.get(teamId+':'+deviceId)||0)<15000;},
    close(){if(closed)return;closed=true;for(const request of [...requests.values()])request.finish(Object.assign(new Error('ZW_CLOSING'),{code:'ZW_CLOSING',status:503}));for(const poll of [...polls.values()])poll.resolve({ok:true,job:null});polls.clear();seen.clear();},
    state(){return {requests:requests.size,connectedPollingNodes:polls.size};}
  };
}
module.exports={createPeerRelay};
