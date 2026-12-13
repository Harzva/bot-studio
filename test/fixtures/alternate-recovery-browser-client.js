'use strict';
const approve=document.querySelector('#approve'),decline=document.querySelector('#decline');
const status=document.querySelector('#status'),endpoint='/api/v1/fixture/alternate';
let generation=0;
const block=()=>{approve.disabled=true;decline.disabled=true;};
function invalidate(){++generation;block();}
async function refresh(){
 const token=++generation;block();
 try{
  const reply=await fetch(endpoint,{cache:'no-store',credentials:'same-origin'});
  if(!reply.ok)throw Error('unavailable');
  const state=await reply.json();
  if(generation!==token)return;
  const current=state.status==='reserved-not-dispatched';
  status.textContent=state.status;
  approve.disabled=!current;decline.disabled=!current;
 }catch{if(generation===token)status.textContent='unavailable';}
}
async function act(button,action,body){
 if(button.disabled)return;
 invalidate();status.textContent='checking';
 try{await fetch(endpoint+'/'+action,{method:'POST',headers:{'Content-Type':'application/json'},
  credentials:'same-origin',body:JSON.stringify(body)});}
 catch{}finally{await refresh();}
}
addEventListener('pagehide',invalidate);
addEventListener('pageshow',event=>{document.body.dataset.persisted=String(event.persisted);void refresh();});
approve.onclick=()=>act(approve,'confirm',{confirmed:true});
decline.onclick=()=>act(decline,'decline',{declined:true});
