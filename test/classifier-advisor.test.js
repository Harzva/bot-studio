'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { JevAdvisor } = require('../src/jev-advisor');
const { evaluateProfile, validateProfile, endpoint, CONTRACT } = require('../src/classifier-client');
const { criteria } = require('../src/jev-client');
const profile = (patch = {}) => ({ id: 'local', name: 'My classifier', provider: 'custom', endpoint: 'http://127.0.0.1:9999/classify', model: 'my-v1', instructions: '', threshold: 0.7, apiKey: '', ...patch });
function result(body) {
 return { contract: CONTRACT, model: body.model, answers: Object.fromEntries(Object.keys(body.questions).map(k => {
  const keys=Object.keys(criteria[k]); return [k,{ choice: keys[0], confidence:1, probabilities:Object.fromEntries(keys.map((v,i)=>[v,i===0?1:0])) }];
 })) };
}
function fixture(t, opts={}) {
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'classifier-owned-'));
 const state={bots:[{id:'one',name:'One',memory:{profile:'ONE'}},{id:'two',name:'Two',memory:{profile:'TWO'}},{id:'remote',executionLocation:'node'}]};
 const svc=new JevAdvisor({home,getState:()=>state,...opts});
 t.after(async()=>{await svc.close();fs.rmSync(home,{recursive:true,force:true});});
 const create=(patch={})=>svc.classifierSave({revision:svc.data.revision,name:'Mine',provider:'custom',endpoint:'http://127.0.0.1:9999/classify',model:'my-v1',instructions:'',threshold:0.7,...patch});
 const enable=(id)=>svc.save({revision:svc.data.revision,target:'global',enabled:true,features:{memory:true,routing:true,quality:true},classifierId:id});
 return {svc,home,state,create,enable};
}
test('profile creation, two BOT selection/inheritance and restart preserve private keys', t=>{
 const f=fixture(t);const status=f.create({apiKey:'secret-for-profile'});const id=status.classifiers[1].id;
 assert(!JSON.stringify(status).includes('secret-for-profile'));f.enable(id);
 f.svc.save({revision:f.svc.data.revision,target:'two',mode:'custom',classifierId:'jev',features:{memory:true,routing:false,quality:false}});
 assert.equal(f.svc.effective('one').classifierId,id);assert.equal(f.svc.effective('two').classifierId,'jev');
 const restart=new JevAdvisor({home:f.home,getState:()=>f.state});assert.equal(restart.status().classifiers[1].hasKey,true);assert.equal(restart.effective('one').classifierId,id);
 assert.equal(fs.statSync(f.svc.file).mode&0o777,0o600);assert.throws(()=>f.svc.bot('remote'));
});
test('in-use or builtin delete fails; unbound delete removes credentials and backups',t=>{
 const f=fixture(t),id=f.create({apiKey:'remove-secret'}).classifiers[1].id;f.enable(id);
 assert.throws(()=>f.svc.classifierRemove({revision:f.svc.data.revision,id}),{code:'CLASSIFIER_IN_USE'});
 assert.throws(()=>f.svc.classifierRemove({revision:f.svc.data.revision,id:'jev'}),{code:'CLASSIFIER_BUILTIN'});
 f.enable('jev');f.svc.classifierRemove({revision:f.svc.data.revision,id});
 assert(!fs.existsSync(f.svc.file+'.bak'));assert(!fs.readFileSync(f.svc.file,'utf8').includes('remove-secret'));
});
test('changing destination drops old key and stale updates cannot mutate state',t=>{
 const f=fixture(t),id=f.create({apiKey:'origin-secret'}).classifiers[1].id;
 const changed=f.create({id,endpoint:'https://example.com/new'});assert.equal(changed.classifiers[1].hasKey,false);
 assert.throws(()=>f.create({id,revision:0}),{code:'JEV_SETTINGS_CHANGED'});assert(!fs.readFileSync(f.svc.file,'utf8').includes('origin-secret'));
});
test('endpoint policy rejects credentials, insecure remote, query keys, redirects stay disabled',async()=>{
 for(const value of ['http://example.com','https://me:secret@example.com','https://example.com?k=secret','file:///etc/passwd'])assert.throws(()=>endpoint(value));
 assert.throws(()=>validateProfile(profile({provider:'tensorflow'})));
 await evaluateProfile(profile(),{text:'x'},['routing'],undefined,async(url,init)=>{
  assert.equal(init.redirect,'error');assert.equal(init.credentials,'omit');assert(init.signal);return Response.json(result(JSON.parse(init.body)));
 });
});
test('actual custom HTTP server receives contract, returns advice without task/memory mutation',async t=>{
 let received;const server=http.createServer(async(req,res)=>{let body='';for await(const b of req)body+=b;received=JSON.parse(body);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(result(received)));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const f=fixture(t),id=f.create({endpoint:'http://127.0.0.1:'+server.address().port+'/classify'}).classifiers[1].id;f.enable(id);
 const before=JSON.stringify(f.state),response=await f.svc.advise({botId:'one',text:'记住我的偏好',features:['memory','quality']});
 assert(response.ok);assert.equal(received.contract,CONTRACT);assert.equal(response.receipt.advice.quality.recommendation,'unknown');assert.equal(response.receipt.estimatedCostUsd,null);
 assert.equal(JSON.stringify(f.state),before);assert(!JSON.stringify(received).includes('TWO'));assert(!JSON.stringify(f.svc.records).includes('记住我的偏好'));
});
test('TierSense score and memory decisions retain service meanings and never become quality pass',async()=>{
 const seen=[];const p=profile({provider:'tierflow',endpoint:'https://tierflow.cn/tiersense/v1',model:'TierSense',apiKey:'fixture'});
 const r=await evaluateProfile(p,{text:'修复导出功能'},['routing','memory'],undefined,async(url,init)=>{
  seen.push(url);const body=JSON.parse(init.body);assert.equal(body.model,'TierSense');assert(body.messages.length);assert.equal(body.task,'修复导出功能');
  return Response.json(url.endsWith('/score')?{score:2.96,feature_scores:{domain1:1,domain2:0.2,domain3:1.2,domain4:1,domain5:0}}:{compression:{predicted:false,confidence:0.8},recall:{predicted:true,confidence:0.6},confidence_type:'ensemble_agreement'});
 });
 assert.deepEqual(seen,['https://tierflow.cn/tiersense/v1/score','https://tierflow.cn/tiersense/v1/memory/decide']);
 assert.equal(r.advice.routing.score,2.96);assert.equal(r.advice.memory.compression.predicted,false);assert.equal(r.advice.quality,undefined);assert.equal(r.usage,null);
});
test('TierSense unsupported quality does not call any service',async t=>{
 let calls=0;const f=fixture(t,{profileEvaluator:async()=>{calls++;throw Error('unexpected');}});
 const id=f.create({provider:'tierflow',endpoint:'https://tierflow.cn/tiersense/v1',model:'TierSense',apiKey:'fixture'}).classifiers[1].id;f.enable(id);
 assert.equal((await f.svc.advise({botId:'one',text:'x',features:['quality']})).skipped,'disabled');assert.equal(calls,0);
});
test('malformed probability/model and oversized response cannot be stored as advice',async()=>{
 for(const patch of [r=>({...r,model:'wrong'}),r=>{r.answers.routing.confidence=0.1;return r;},r=>({...r,contract:'wrong'})]) {
  await assert.rejects(evaluateProfile(profile(),{text:'x'},['routing'],undefined,async(url,init)=>Response.json(patch(result(JSON.parse(init.body))))),{code:'JEV_RESPONSE_INVALID'});
 }
 await assert.rejects(evaluateProfile(profile(),{text:'x'},['routing'],undefined,async()=>new Response('x'.repeat(300000))),{code:'JEV_RESPONSE_INVALID'});
});
test('profile save during in-flight response invalidates late receipts',async t=>{
 let done;const f=fixture(t,{profileEvaluator:()=>new Promise(r=>{done=r;})}),id=f.create().classifiers[1].id;f.enable(id);
 const pending=f.svc.advise({botId:'one',text:'x'});f.create({id,name:'Edited'});done({advice:{}});
 assert.equal((await pending).code,'JEV_CANCELLED');assert.equal(f.svc.records.length,0);
});
test('profile write errors preserve disk state and fail without exposing provider payloads',async t=>{
 const f=fixture(t),id=f.create().classifiers[1].id;const before=fs.readFileSync(f.svc.file,'utf8');f.svc.write=()=>{throw Error('disk secret');};
 assert.throws(()=>f.create({id,name:'Changed'}),{code:'JEV_SAVE_FAILED'});assert.equal(fs.readFileSync(f.svc.file,'utf8'),before);
});
test('post-rename failure still purges the old profile credential backup',t=>{
 const f=fixture(t),id=f.create({apiKey:'old-profile-secret'}).classifiers[1].id;const write=f.svc.write;
 f.svc.write=(file,data)=>{write(file,data);throw Error('after rename');};
 assert.throws(()=>f.create({id,clearKey:true}),{code:'JEV_SAVE_FAILED'});
 assert.equal(f.svc.status().classifiers[1].hasKey,false);assert(!fs.existsSync(f.svc.file+'.bak'));
 assert(!fs.readFileSync(f.svc.file,'utf8').includes('old-profile-secret'));
});
