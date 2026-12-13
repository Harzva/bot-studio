'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createDesktopPluginDependency}=require('../src/desktop-plugin-contributions');
const html=fs.readFileSync(path.join(__dirname,'../renderer/index.html'),'utf8');
const route=html.slice(html.indexOf('function openNasView(intent){'),html.indexOf('\nfunction renderAppConnections(){'));

test('NAS UI-only actions are neither advertised to nor invocable by the model adapter',async()=>{
  let invoked=0,approved=0;
  const host={list:()=>[{pluginId:'nas',id:'nas.overview'},{pluginId:'superterminal',id:'terminal.list'}],invoke:()=>{invoked++;}};
  const invoke=createDesktopPluginDependency({host:()=>host,scope:()=>({botId:'local',cwd:'/fixture'}),guard:()=>{},approve:()=>{approved++;},allowPlugin:id=>id!=='nas'});
  assert.deepEqual((await invoke({operation:'list'})).contributions,[{pluginId:'superterminal',id:'terminal.list'}]);
  await assert.rejects(invoke({operation:'invoke',pluginId:'nas',contributionId:'nas.open-connection',json:'{}'}),/应用入口/);
  assert.equal(invoked,0);assert.equal(approved,0);
});

function routeFixture(mode='all'){
  const calls=[];
  const workspace={focus(){},scrollIntoView:()=>calls.push('workspace')};
  const card={dataset:{botId:'nas_scout'},querySelector:selector=>selector==='.ob-desktop-files'?workspace:null,scrollIntoView:()=>calls.push('desktop')};
  const bots=[{id:'nas_scout',executionLocation:'node',nodeHostId:'nas-host'},{id:'other',executionLocation:'node',nodeHostId:'other-host'}];
  const context={state:{botMode:mode},botById:id=>bots.find(bot=>bot.id===id),closeSettings:()=>calls.push('settings-close'),setBotMode:mode=>{context.state.botMode=mode;},
    selectVisibleBot:id=>{calls.push('bot:'+id);return true;},document:{querySelectorAll:()=>[card]},save:()=>calls.push('save'),
    window:{OpenBotCloud:{openExisting:()=>{calls.push('existing-connection');return true;}},OpenBotInspector:{reveal:()=>calls.push('reveal')}}};
  vm.createContext(context);vm.runInContext(route,context);
  return {open:context.openNasView,calls,state:context.state};
}
test('production NAS route opens only the exact Bot desktop or its remote Workspace controls',()=>{
  for(const view of ['desktop','workspace']){
    const f=routeFixture('jarvis');assert.equal(f.open({view,botId:'nas_scout',hostId:'nas-host'}),true);
    assert.ok(f.calls.includes('bot:nas_scout'));assert.ok(f.calls.includes(view));assert.ok(!f.calls.includes('bot:other'));
    assert.equal(f.state.botMode,'all');
  }
});
test('production route refuses changed host, missing Bot, org scope and arbitrary destinations',()=>{
  for(const intent of [{view:'desktop',botId:'nas_scout',hostId:'wrong'},{view:'workspace',botId:'missing',hostId:'nas-host'},{view:'shell',botId:'nas_scout',hostId:'nas-host'}]){
    const f=routeFixture();assert.equal(f.open(intent),false);assert.deepEqual(f.calls,[]);
  }
  const f=routeFixture('space');assert.equal(f.open({view:'connection'}),false);assert.deepEqual(f.calls,[]);
});
test('connection navigation reuses attach-existing wizard',()=>{
  const f=routeFixture();assert.equal(f.open({view:'connection'}),true);assert.deepEqual(f.calls,['settings-close','existing-connection']);
});
test('production NAS markup/scripts are connected and inline renderer JavaScript parses',()=>{
  assert.ok(html.includes('id="nas-app-root"'));assert.ok(html.includes('src="openbot-nas.js"'));assert.ok(html.includes('href="openbot-nas.css"'));
  for(const match of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)){
    if(!/\bsrc=|type="application\/json"/.test(match[1])&&match[2].trim())new vm.Script(match[2]);
  }
});
