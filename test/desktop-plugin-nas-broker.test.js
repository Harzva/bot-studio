'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const protocol=require('../src/desktop-plugin-nas-protocol');
const {createDesktopNasBroker}=require('../src/desktop-plugin-nas-broker');
const {validateManifest,validateValue}=require('../src/desktop-plugin-contract');
const source=path.join(__dirname,'../plugins/nas');
const target={nodeId:'node-a',hostId:'host-a',botId:'bot-a'};
const scope=()=>({kind:'nas',mode:'private',...target,revision:'revision-1'});
const metadata=()=>({nodes:[{id:'node-a',name:'NAS',hostId:'host-a',connected:true,bots:[{id:'bot-a',name:'Personal BOT',desktopAvailable:true}]}],selectedBotId:'bot-a'});
const defer=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const scoped={code:'DESKTOP_PLUGIN_NAS_SCOPE'};
function harness(options={}){
  let authority=scope(),state=metadata(),current=true;
  const effects=[],life=new AbortController();
  const ctx={pluginId:'nas',scope:scope(),signal:life.signal,assertCurrent(){if(!current)throw Object.assign(new Error('stale runtime'),{code:'STALE_RUNTIME'});},own(){throw new Error('NAS must not own shared backend resources');}};
  const broker=createDesktopNasBroker({resolveScope:value=>{assert.deepEqual(value,ctx.scope);return authority;},overview:async(value,{guard,signal})=>{guard();assert.equal(signal,ctx.signal);effects.push('overview');return state;},navigate:async(intent,{guard,signal})=>{guard();assert.equal(signal,ctx.signal);effects.push(intent);return {opened:true,view:intent.view};},...options});
  return {ctx,broker,effects,life,call:(method,input={})=>broker['nas.'+method].invoke(input,ctx),setAuthority(value){authority=value;},setState(value){state=value;},stale(){current=false;}};
}
test('NAS package is a Mac UI-only manifest and matches its protocol',()=>{
  const manifest=JSON.parse(fs.readFileSync(path.join(source,'desktop-plugin.json')));
  assert.deepEqual(manifest,protocol.manifest(require('../plugins/nas/package.json').version));
  validateManifest(manifest);
  assert.deepEqual(manifest.requiredHostCapabilities,['nas.entry.v1']);
  assert.deepEqual(manifest.contributions.tools,[]);
  assert.deepEqual(manifest.contributions.actions.map(action=>action.id),['nas.open-connection','nas.open-desktop','nas.open-workspace']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(source,'protocol.json'))),protocol.inputs);
  assert.deepEqual(manifest.capabilities,['nas.read','nas.navigate']);
});
test('NAS worker forwards only its four methods and has no backend close action',async()=>{
  const worker=await require('../plugins/nas/worker.cjs').createPlugin(),calls=[];
  const context={call:async(...args)=>{calls.push(args);return {ok:true};}};
  for(const method of Object.keys(protocol.inputs))assert.deepEqual(await worker.invoke(method,{},context),{ok:true});
  assert.deepEqual(calls.map(call=>call[0]),Object.keys(protocol.inputs).map(method=>'nas.'+method));
  for(const method of ['constructor','__proto__','disconnect','stop','shell'])await assert.rejects(worker.invoke(method,{},context),/Unsupported/);
  await worker.close();assert.equal(calls.length,4);
});
test('overview independently redacts extra host, node and BOT metadata',async()=>{
  const h=harness(),raw=metadata();
  raw.credentials={token:'secret'};raw.url='https://private';raw.nodes[0].password='secret';raw.nodes[0].bots[0].cwd='/private/bot';
  // Unprojected data need not be JSON and must never reach canonical transport.
  raw.nodes[0].connection={socket:()=>{}};
  h.setState(raw);
  const result=await h.call('overview');assert.deepEqual(result,metadata());assert.equal(JSON.stringify(result).includes('secret'),false);
  assert.deepEqual(h.effects,['overview']);
});
test('connection navigation works with no selected BOT and does not initialize backends',async()=>{
  const h=harness(),empty={kind:'nas',mode:'private',botId:'',nodeId:'',hostId:'',revision:'personal-1'};
  h.ctx.scope=empty;h.setAuthority({...empty});h.setState({nodes:[],selectedBotId:''});
  assert.deepEqual(await h.call('overview'),{nodes:[],selectedBotId:''});
  assert.deepEqual(await h.call('open-connection'),{opened:true,view:'connection'});
  assert.deepEqual(h.effects,['overview',{view:'connection'}]);
});
test('unverified saved connections are visible without advertising navigation targets',async()=>{
  const h=harness(),raw=metadata();raw.nodes.push({id:'unverified',name:'Saved connection',hostId:'',connected:false,bots:[]});h.setState(raw);
  assert.deepEqual(await h.call('overview'),raw);
  raw.nodes[1].connected=true;await assert.rejects(h.call('overview'),scoped);
  raw.nodes[1].connected=false;raw.nodes[1].bots=[{id:'bot',name:'BOT',desktopAvailable:false}];await assert.rejects(h.call('overview'),scoped);
});
test('desktop and Workspace navigation use only fresh exact host/node/BOT tuples',async()=>{
  const h=harness();
  assert.deepEqual(await h.call('open-desktop',target),{opened:true,view:'desktop'});
  assert.deepEqual(await h.call('open-workspace',target),{opened:true,view:'workspace'});
  assert.deepEqual(h.effects,['overview',{view:'desktop',...target},'overview',{view:'workspace',...target}]);
});
test('wrong plugin, missing authority, organization and wrong scope kinds fail closed',async t=>{
  for(const mutation of [h=>h.ctx.pluginId='superterminal',h=>h.setAuthority(null),h=>{h.ctx.scope.mode='organization';h.setAuthority({...h.ctx.scope});},h=>{h.ctx.scope.kind='cloud';h.setAuthority({...h.ctx.scope});},h=>{h.ctx.scope.actor='organization';h.setAuthority({...h.ctx.scope});}])await t.test(String(mutation),async()=>{
    const h=harness();mutation(h);await assert.rejects(h.call('overview'),scoped);assert.deepEqual(h.effects,[]);
  });
});
test('canonical scope equality binds all scope fields and is independent of key order',async t=>{
  for(const key of ['nodeId','hostId','botId','revision'])await t.test(key,async()=>{
    const h=harness();h.setAuthority({...scope(),[key]:'changed'});await assert.rejects(h.call('overview'),scoped);assert.deepEqual(h.effects,[]);
  });
  const h=harness();h.setAuthority({revision:'revision-1',botId:'bot-a',hostId:'host-a',nodeId:'node-a',mode:'private',kind:'nas'});assert.deepEqual(await h.call('overview'),metadata());
});
test('arbitrary input keys and incomplete navigation are rejected before host calls',async t=>{
  for(const [method,input]of [['overview',{url:'https://bad'}],['open-connection',{botId:'bot-a'}],['open-desktop',{...target,path:'/tmp'}],['open-workspace',{nodeId:'node-a',hostId:'host-a'}],['open-desktop',{...target,botId:''}]])await t.test(method+JSON.stringify(input),async()=>{
    const h=harness();await assert.rejects(h.call(method,input),{code:'DESKTOP_PLUGIN_INVALID'});assert.deepEqual(h.effects,[]);
  });
});
test('caller cannot navigate to another scope host, BOT or node',async t=>{
  for(const key of ['nodeId','hostId','botId'])await t.test(key,async()=>{
    const h=harness();await assert.rejects(h.call('open-desktop',{...target,[key]:'other'}),scoped);assert.deepEqual(h.effects,[]);
  });
});
test('fresh metadata must still own the exact target and connected desktop availability',async t=>{
  const variants=[raw=>raw.nodes[0].hostId='other',raw=>raw.nodes[0].id='other',raw=>raw.nodes[0].bots[0].id='other',raw=>raw.nodes[0].connected=false,raw=>raw.nodes[0].bots[0].desktopAvailable=false];
  for(const mutation of variants)await t.test(String(mutation),async()=>{
    const h=harness(),raw=metadata();mutation(raw);h.setState(raw);await assert.rejects(h.call('open-desktop',target),scoped);assert.deepEqual(h.effects,['overview']);
  });
  const h=harness(),raw=metadata();raw.nodes[0].bots[0].desktopAvailable=false;h.setState(raw);await assert.rejects(h.call('open-workspace',target),scoped);assert.deepEqual(h.effects,['overview']);
});
test('rebind while overview awaits cannot reach navigation',async t=>{
  for(const mutation of [h=>h.setAuthority({...scope(),revision:'new'}),h=>h.ctx.scope.revision='new',h=>h.stale()])await t.test(String(mutation),async()=>{
    const pending=defer(),started=defer(),h=harness({overview:async()=>{started.resolve();return pending.promise;}});
    const call=h.call('open-desktop',target);await started.promise;mutation(h);pending.resolve(metadata());
    await assert.rejects(call);assert.deepEqual(h.effects,[]);
  });
});
test('cancellation is checked before and after every host await',async t=>{
  const aborted=harness();aborted.life.abort();await assert.rejects(aborted.call('overview'),scoped);assert.deepEqual(aborted.effects,[]);
  for(const phase of ['overview','navigate'])await t.test(phase,async()=>{
    const started=defer(),pending=defer(),options={[phase]:async()=>{started.resolve();return pending.promise;}},h=harness(options);
    const call=h.call('open-desktop',target);await started.promise;h.life.abort();pending.resolve(phase==='overview'?metadata():{opened:true,view:'desktop'});
    await assert.rejects(call,scoped);
  });
});
test('stale scope after navigation suppresses successful delivery and guards callbacks',async()=>{
  const h=harness({navigate:async(intent,{guard})=>{guard();h.setAuthority({...scope(),revision:'new'});assert.throws(guard,scoped);return {opened:true,view:intent.view};}});
  await assert.rejects(h.call('open-workspace',target),scoped);
});
test('host navigation acknowledgement is projected and a mismatched view is refused',async()=>{
  const h=harness({navigate:async()=>({opened:true,view:'connection',token:'secret',url:'https://private'})});
  assert.deepEqual(await h.call('open-connection'),{opened:true,view:'connection'});
  await assert.rejects(h.call('open-desktop',target),scoped);
});
test('node, aggregate BOT, string and duplicate metadata limits fail closed',async t=>{
  const variants=[raw=>raw.nodes=Array.from({length:51},(_,i)=>({...raw.nodes[0],id:'node-'+i})),raw=>raw.nodes[0].bots=Array.from({length:101},(_,i)=>({...raw.nodes[0].bots[0],id:'bot-'+i})),raw=>{raw.nodes.push({...raw.nodes[0],id:'node-b'});raw.nodes.forEach(node=>node.bots=Array.from({length:51},(_,i)=>({id:'bot-'+i,name:'BOT',desktopAvailable:true})));},raw=>raw.nodes[0].name='a'.repeat(201),raw=>raw.nodes.push({...raw.nodes[0]}),raw=>raw.nodes[0].bots.push({...raw.nodes[0].bots[0]})];
  for(const mutation of variants)await t.test(String(mutation),async()=>{
    const h=harness(),raw=metadata();mutation(raw);h.setState(raw);await assert.rejects(h.call('overview'));assert.deepEqual(h.effects,['overview']);
  });
  const h=harness(),raw=metadata();raw.nodes=Array.from({length:50},(_,i)=>({...raw.nodes[0],id:'node-'+i,bots:[{id:'a',name:'A',desktopAvailable:true},{id:'b',name:'B',desktopAvailable:false}]}));h.setState(raw);validateValue(protocol.outputs.overview,await h.call('overview'));
});
test('NAS metadata getters are not invoked during projection',async()=>{
  const h=harness(),raw=metadata();let reads=0;Object.defineProperty(raw.nodes[0],'name',{get(){reads++;return 'secret';}});h.setState(raw);await assert.rejects(h.call('overview'),scoped);assert.equal(reads,0);
});
