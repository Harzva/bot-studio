'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createFormDraftHandler } = require('../src/desktop-plugin-form-draft');
const { createPlugin } = require('../plugins/form-draft/worker.cjs');
const manifest = require('../plugins/form-draft/desktop-plugin.json');
const cases = {
  bot:{ name:'Report editor', persona:'Read the supplied report.' },
  project:{ name:'Review', description:'Check the report.' },
  task:{ goal:'Run the checks', acceptanceCriteria:'Every entry has a receipt.' },
  delegation:{ title:'Review data', instruction:'Return a list of incomplete fields.' }
};
function fixture(kind = 'bot') {
  const worker = createPlugin(), config = { profileId:'owned', apiKey:'fixture-only', baseUrl:'https://model.invalid/v1', model:'fixture', source:'profile' };
  const binding = { record:{release:{manifest:structuredClone(manifest)}}, epoch:7, releaseDigest:'initial' };
  const data = { config, binding, dialogs:[], modelCalls:[], workers:[], response:1, answer:{text:JSON.stringify(cases[kind])} };
  const sender = Object.assign(new EventEmitter(), {mainFrame:{},isDestroyed:()=>false});
  const event = {sender,senderFrame:sender.mainFrame};
  const service = {
    binding(id) { assert.equal(id,manifest.id); return binding; },
    async invoke(id, action, input, ctx) {
      assert.equal(id,manifest.id);assert.deepEqual(ctx.capabilities,[]);
      assert.equal(ctx.scope.surface,'personal-form');assert.equal(Object.hasOwn(ctx.scope,'botId'),false);
      data.workers.push({action,input});ctx.guard();
      return worker.invoke(action.slice(id.length+1), input, ctx);
    }
  };
  const ctx = {
    win:{webContents:sender,isDestroyed:()=>false},desktopPluginHost:{manager:{service}},
    uiText:(_zh,en)=>en,assertExecutionOpen(){},config:{effective:()=>({...config})},
    dialog:{async showMessageBox(win,opts){assert.equal(win,ctx.win);data.dialogs.push(opts);return {response:await data.response};}},
    llm:{async chatOnce(opts){data.modelCalls.push(opts);return data.answer;}},
    trackExecution: promise=>promise
  };
  const handler = createFormDraftHandler(ctx);
  const input = {kind,brief:'Write a report',language:'en'};
  return Object.assign(data,{sender,ctx,service,event,run:(request=input)=>handler(event,request)});
}
for (const [kind,fields] of Object.entries(cases)) test('draft '+kind+' uses a single approved default API call and only two worker operations', async()=>{
  const f=fixture(kind);assert.deepEqual(await f.run(),{ok:true,fields});
  assert.deepEqual(f.workers.map(w=>w.action),['form-draft.prepare','form-draft.preview']);
  assert.equal(f.modelCalls.length,1);const req=f.modelCalls[0];
  assert.equal(req.rejectRedirect,true);assert.equal(req.tools,undefined);assert.equal(req.model,f.config.model);
  assert.equal(req.messages[1].content,'Write a report');
  assert.equal(f.dialogs.length,1);assert.equal(f.dialogs[0].defaultId,0);assert.equal(f.dialogs[0].cancelId,0);
  assert.match(f.dialogs[0].detail,/https:\/\/model.invalid/);
  assert(!JSON.stringify([f.dialogs,f.workers]).includes('fixture-only'));assert.equal(f.sender.listenerCount('destroyed'),0);
});
test('unknown shapes, missing model, subscriptions and disabled plugin never reach the model',async()=>{
  const f=fixture();
  for(const request of [null,{kind:'x'}, {kind:'bot',language:'en',brief:'a'.repeat(2001)},{kind:'bot',language:'en',brief:'a',model:'other'}])
    assert.equal((await f.run(request)).code,'FORM_DRAFT_INPUT');
  f.config.source='chatgpt-plan';assert.equal((await f.run()).code,'FORM_DRAFT_MODEL_REQUIRED');
  f.config.source='profile';f.config.apiKey='';assert.equal((await f.run()).code,'FORM_DRAFT_MODEL_REQUIRED');
  f.config.apiKey='fixture-only';f.ctx.desktopPluginHost=null;assert.equal((await f.run()).code,'FORM_DRAFT_PLUGIN_REQUIRED');
  assert.equal(f.dialogs.length+f.workers.length+f.modelCalls.length,0);
});
test('stale frame, capability changes, refusal and navigation prevent sending',async()=>{
  for(const change of ['frame','capability','deny','navigate','profile','epoch','digest']){
    const f=fixture();if(change==='frame')f.event.senderFrame={};
    if(change==='capability')f.binding.record.release.manifest.capabilities.push('file');
    if(change==='deny')f.response=0;
    const work=f.run();
    if(change==='navigate')f.sender.emit('did-start-navigation',{},'',false,true);
    if(change==='profile')f.config.profileId='changed';
    if(change==='epoch')f.binding.epoch++;
    if(change==='digest')f.binding.releaseDigest='changed';
    assert.equal((await work).ok,false,change);assert.equal(f.workers.length+f.modelCalls.length,0);
  }
});
test('repeated submit is serialized and invalid replies are never applied',async()=>{
  const f=fixture();const first=f.run();assert.equal((await f.run()).code,'FORM_DRAFT_BUSY');assert.equal((await first).ok,true);
  for (const answer of [{text:'invalid'}, {text:JSON.stringify({...cases.bot,model:'other'})},
    {text:JSON.stringify(cases.bot),tool_calls:[{}]}, {text:JSON.stringify({...cases.bot,name:'x'.repeat(21)})}]) {
    f.answer=answer;assert.equal((await f.run()).code,'FORM_DRAFT_INVALID');
  }
});
test('plugin replacement or API changes during inference never apply a stale result',async()=>{
  for (const key of ['epoch','model','destroyed']) {
    const f=fixture();
    f.ctx.llm.chatOnce=async opts=>{
      if(key==='model')f.config.model='new';else if(key==='epoch')f.binding.epoch++;else f.sender.emit('destroyed');
      return f.answer;
    };
    assert.equal((await f.run()).code,'FORM_DRAFT_SCOPE');assert.equal(f.workers.length,1);
  }
});
