'use strict';
// Narrow new Kimi finding only: actual index functions, fake IPC/DOM ports.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../renderer/index.html'),'utf8');
function fn(name){const start=source.indexOf('function '+name+'(');assert(start>=0);for(let end=source.indexOf('}',start);end>=0;end=source.indexOf('}',end+1)){const code=source.slice(start,end+1);try{new vm.Script('('+code+')');return code;}catch{}}throw Error(name);}
const turn=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){const node={hidden:true,dataset:{}},calls=[];const state={activeId:'a',botMode:'all',bots:[{id:'a',executorState:{status:'unknown',runId:'run-a'}},{id:'b',executorState:{status:'unknown',runId:'run-b'}}]};
 const context=vm.createContext({state,$:()=>node,Promise,executorReviewEpoch:0,executorReviewKey:'',executorReviewRunId:'',unifiedWorkspaceScope:()=>({spaceId:'personal',scopeRevision:1}),bridge:{inspectExecutor(id){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});calls.push({id,resolve,reject});return promise;}}});
 vm.runInContext(['activeBot','botPaneContextKey','syncExecutorReview'].map(fn).join('\n'),context);return {context,state,node,calls};}
test('a current transient inspect rejection permits the next same-context review sync to retry',async()=>{
 const f=fixture();f.context.syncExecutorReview();await turn();f.calls[0].reject(Error('synthetic transient IPC rejection'));await turn();assert.equal(f.node.hidden,true);
 f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,2,'failure cached the key permanently; same-context sync never re-inspects');
 f.calls[1].resolve({ok:true,botId:'a',state:{status:'unknown',runId:'run-a'}});await turn();assert.equal(f.node.hidden,false);assert.equal(f.node.dataset.runId,'run-a');
});
test('typed ok:false produced by the real main workspaceRequest wrapper also permits a next-sync retry',async()=>{
 const f=fixture();f.context.syncExecutorReview();await turn();f.calls[0].resolve({ok:false,code:'AGENT_WORKSPACE_ERROR',message:'synthetic transient host failure'});await turn();assert.equal(f.node.hidden,true);
 f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,2,'typed host failure was cached as a successful inspection');
 f.calls[1].resolve({ok:true,botId:'a',state:{status:'unknown',runId:'run-a'}});await turn();assert.equal(f.node.hidden,false);assert.equal(f.node.dataset.runId,'run-a');
});
test('a late old-Bot failure cannot invalidate a newer already-verified review cache',async()=>{
 const f=fixture();f.context.syncExecutorReview();await turn();f.state.activeId='b';f.context.syncExecutorReview();await turn();f.calls[1].resolve({ok:true,botId:'b',state:{status:'unknown',runId:'run-b'}});await turn();assert.equal(f.node.hidden,false);
 f.calls[0].reject(Error('synthetic late old A'));await turn();f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,2);assert.equal(f.node.dataset.botId,'b');assert.equal(f.node.dataset.runId,'run-b');
});
test('valid idle or running inspections stay cached and never invent an unknown notice',async()=>{
 for(const status of ['idle','running']){const f=fixture();f.context.syncExecutorReview();await turn();f.calls[0].resolve({ok:true,botId:'a',state:{status,runId:'current-valid-run'}});await turn();f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,1);assert.equal(f.node.hidden,true);}
});
test('null, wrong-Bot and missing-state replies are unverified and permit retry without displaying foreign run data',async()=>{
 for(const response of [null,{ok:true,botId:'b',state:{status:'unknown',runId:'foreign-b'}},{ok:true,botId:'a'}]){const f=fixture();f.context.syncExecutorReview();await turn();f.calls[0].resolve(response);await turn();assert.equal(f.node.hidden,true);f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,2);f.calls[1].resolve({ok:true,botId:'a',state:{status:'unknown',runId:'run-a'}});await turn();assert.equal(f.node.dataset.runId,'run-a');}
});
test('same-context pending reads coalesce and failure waits for an ordinary later sync rather than recursively retrying',async()=>{
 const f=fixture();f.context.syncExecutorReview();f.context.syncExecutorReview();await turn();f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,1);
 f.calls[0].reject(Error('synthetic transient'));await turn();assert.equal(f.calls.length,1);f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,2);f.calls[1].resolve({ok:true,botId:'a',state:{status:'idle'}});await turn();
});
test('A to B to A late first rejection cannot clear the new same-Bot verified cache',async()=>{
 const f=fixture();f.context.syncExecutorReview();await turn();f.state.activeId='b';f.context.syncExecutorReview();await turn();f.calls[1].resolve({ok:true,botId:'b',state:{status:'idle'}});await turn();f.state.activeId='a';f.context.syncExecutorReview();await turn();f.calls[2].resolve({ok:true,botId:'a',state:{status:'unknown',runId:'run-a'}});await turn();
 f.calls[0].reject(Error('late first A'));await turn();f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,3);assert.equal(f.node.hidden,false);assert.equal(f.node.dataset.runId,'run-a');
});
