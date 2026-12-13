'use strict';

const {createBoundVaultHistoryAuthority}=require('./bound-vault-history-authority');
const denied=()=>Object.assign(new Error('No approved history scope'),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
const safeId=/^[A-Za-z0-9_.:-]{1,160}$/;

// One disposable, owner-authorized local mount. The host, not CLI arguments
// or a request body, owns the execution resolver and the opaque approval.
// The resolver must return the same immutable admission object throughout
// the active execution, or null when that turn closes.
function createBoundVaultHistoryTurn(service,{resolveActiveTurn}={}){
  if(typeof resolveActiveTurn!=='function')throw new TypeError('Missing trusted active turn resolver');
  const authority=createBoundVaultHistoryAuthority(service);
  const approvals=new WeakMap();
  const issued=new WeakSet();
  const current=(turn)=>{
    try{return resolveActiveTurn(turn.executionId)===turn;}catch{return false;}
  };
  function approve({turn,historyRead,signal=null}={}){
    if(historyRead!==true||!turn||!Object.isFrozen(turn)||typeof turn.executionId!=='string'||
       !safeId.test(turn.executionId)||(signal!==null&&(!(signal instanceof AbortSignal)||signal.aborted))||
       issued.has(turn)||!current(turn))throw denied();
    const grant=authority.approve({...turn,historyRead:true,expectedBinding:turn});
    const key=Object.freeze(Object.create(null));
    approvals.set(key,{turn,grant,signal});
    issued.add(turn);
    return key;
  }
  async function mount(key,{transport}={}){
    const approval=approvals.get(key);
    if(!approval)throw denied();
    approvals.delete(key);
    const {turn,grant,signal}=approval;
    if(!current(turn)||signal?.aborted||!transport){
      authority.revoke(grant);
      throw denied();
    }
    const server=authority.open(grant,{isActive:()=>!signal?.aborted&&current(turn)});
    let closed;
    const revoke=()=>{
      authority.revoke(grant);
      signal?.removeEventListener('abort',onAbort);
    };
    const close=()=>{
      revoke();
      return closed??=(Promise.resolve().then(()=>server.close()));
    };
    const onAbort=()=>{void close().catch(()=>{});};
    server.server.onclose=revoke;
    signal?.addEventListener('abort',onAbort,{once:true});
    try{
      await server.connect(transport);
      if(!current(turn)||signal?.aborted)throw denied();
    }catch(error){
      await close().catch(()=>{});
      throw error;
    }
    return Object.freeze({close});
  }
  return Object.freeze({approve,mount});
}
module.exports={createBoundVaultHistoryTurn};
