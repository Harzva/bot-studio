import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import vm from 'node:vm';
const require=createRequire(import.meta.url);
const {MarketFleetService}=require('../src/market-fleet-service');
const {MarketDesktopHost}=require('../src/market-desktop-host');
const {MemorySummaryReceipts}=require('../src/memory-summary');
function service(){return new MarketFleetService({root:'/unused/fleet',home:'/unused/home',appVersion:'0.13.0',getState:()=>({bots:[]}),commitState:()=>({ok:true})});}
test('quit closes Fleet admission, cancels accepted precommit work and drains the queue',async()=>{
 const s=service();let release,commits=0;
 const gate=new Promise(r=>release=r);
 const accepted=s.write(async()=>{await gate;s.allowed();commits++;});
 assert.equal(s.isBusy(),true,'queued writes block profile replacement immediately');
 s.stopAdmission();
 assert.equal((await s.install({id:'openbot/bookkeeper'})).code,'MARKET_CLOSED');
 const closing=s.close();release();
 assert.equal((await accepted).code,'MARKET_CLOSED');await closing;assert.equal(commits,0);assert.equal(s.isBusy(),false);
});
test('blocked Fleet drain fails visibly and retry succeeds after pending settles',async()=>{
 const s=service();let release;s.pending=new Promise(r=>release=r);
 await assert.rejects(s.close({timeoutMs:5}),{code:'MARKET_DRAIN_PENDING'});
 release();await s.close({timeoutMs:100});
});
test('window close waits for admitted account receipt and flush; never waits indefinitely',async()=>{
 const h=new MarketDesktopHost({});let release,flushed=false,closed=false;
 h.requests.add(new Promise(r=>release=r));h.accountStore={async flush(){flushed=true;}};h.marketApp={close(){closed=true;}};
 await assert.rejects(h.close({timeoutMs:5}),{code:'MARKET_DRAIN_PENDING'});
 assert.equal(flushed,false);release();await h.close({timeoutMs:100});assert(flushed&&closed);assert(h.closed);
});
test('renderer ledger forgery is replaced by host ledger before durable save',()=>{
 const source=fs.readFileSync(new URL('../main.js',import.meta.url),'utf8');
 const start=source.indexOf('function saveRendererState('),end=source.indexOf('  const refreshWorkspaceBindings',start);
 const fragment=source.slice(start,end)+'return state;\n}';
 const currentState={bots:[{id:'owner'}],marketInstalled:[{id:'trusted'}]};
 const context={currentState,JSON,require:createRequire(new URL('../main.js',import.meta.url)),memorySummaryReceipts:new MemorySummaryReceipts(),validBotId:()=>true,mergeTaskResults:x=>x,protectExecutorState:x=>x,protectWorkspaceBindings:x=>x,protectRendererBotSettings:x=>({state:x}),protectRendererPreferences:x=>({state:x}),sendWorkbench(){}};
 vm.createContext(context);vm.runInContext(fragment,context);
 const saved=context.saveRendererState({bots:[{id:'owner'}],marketInstalled:[{id:'forged'}]});assert.equal(saved.marketInstalled,currentState.marketInstalled);
});
