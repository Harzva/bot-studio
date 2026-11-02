'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const exchange = require('../src/bot-exchange');
const bots = [{id:'main',name:'主脑',avatar:'orbit',color:'#123456'},{id:'worker',name:'执行者',avatar:'pal-ink'}];
const task = {id:'owned_task',botId:'worker',botName:'旧执行者',delegatorBotId:'main',dispatchSource:'bot',
  createdAt:10,endedAt:30,status:'done',instruction:'Actual instruction <script>',output:'Actual reply\n'.repeat(200),
  prompt:'PRIVATE_PROMPT_MEMORY',cwd:'/private/path',apiKey:'SECRET',model:'PRIVATE_MODEL'};
const read = (tasks=[task], options={}) => exchange.read({context:'personal',botId:'main',peerId:'worker',bots,tasks,...options});
test('exact pair exposes real instruction and retained reply beyond preview, no composed context or config',()=>{
  const before=JSON.stringify(task),result=read();
  assert.equal(result.ok,true);assert.equal(result.items.length,2);
  assert.equal(result.items[0].text,task.instruction);assert.equal(result.items[1].text,task.output);
  assert.equal(result.items[0].fromBotId,'main');assert.equal(result.items[1].fromBotId,'worker');
  assert.equal(result.items[1].kind,'result');assert.equal(JSON.stringify(task),before);
  for(const secret of ['PRIVATE_PROMPT_MEMORY','/private/path','SECRET','PRIVATE_MODEL'])assert(!JSON.stringify(result).includes(secret));
  assert.deepEqual(read([task],{botId:'worker',peerId:'main'}).items,result.items);
});
test('scope, provenance, identity and other pairs cannot be replaced by caller claims',()=>{
  for(const change of [{context:'space'},{botId:'missing'},{peerId:'other'},{peerId:'worker name'}])assert.equal(read([task],change).ok,false);
  for(const change of [{dispatchSource:'user'},{dispatchSource:undefined},{spaceId:'room'},{workspaceId:'room'},{instanceId:'other'},{readOnly:true},{botId:'other'},{delegatorBotId:'other'}])assert.equal(read([{...task,...change}]).ok,false);
});
test('duplicate task IDs cannot substitute a foreign pair or unsupported instance',()=>{
  const bad={...task,botId:'other',output:'FOREIGN_OUTPUT'};
  assert(!JSON.stringify(read([bad,task])).includes('FOREIGN_OUTPUT'));
  assert.deepEqual(read([{...task,readOnly:true,output:'FOREIGN_OUTPUT'},task]),read());
});
test('deleted Bot keeps the recorded identity, never matches another Bot by name',()=>{
  const result=read([task],{bots:[bots[0],{id:'other',name:'旧执行者'}]});
  assert.equal(result.peerBot.id,'worker');assert.equal(result.peerBot.name,'旧执行者');assert.equal(result.peerBot.deleted,true);
});
test('running has no invented response, cancellation/failure/pending save are feedback with actual text',()=>{
  assert.equal(read([{...task,status:'running',endedAt:0}]).items.length,1);
  for(const change of [{status:'failed',error:'actual error'},{status:'canceled'},{status:'interrupted'},{resultPending:true},{resultError:'actual save failure'}]){
    const result=read([{...task,...change}]);assert.equal(result.items[1].kind,'feedback');assert.equal(result.items[1].text,task.output);
  }
});
test('retained pair timeline is bounded, deterministic, deduplicated and payload sizes stay finite',()=>{
  const many=Array.from({length:70},(_,i)=>({...task,id:'task_'+String(i).padStart(3,'0'),createdAt:10+i,endedAt:100+i,instruction:'i'.repeat(7000),output:'o'.repeat(25000)}));
  const result=read(many);assert.equal(result.taskCount,50);assert.equal(result.omittedTasks,20);
  assert.equal(result.items.length,100);assert.equal(result.items[0].text.length,6000);assert.equal(result.items.at(-1).text.length,20000);
  assert.deepEqual(read(many.slice().reverse()),result);assert.deepEqual(read([task,task]),read());
  const pinned=read(many,{taskId:'task_000'});assert.equal(pinned.selectedTaskId,'task_000');
  assert.equal(pinned.taskCount,50);assert(pinned.items.some(item=>item.taskId==='task_000'));
  assert.equal(read(many,{taskId:'foreign'}).selectedTaskId,'');
});
test('equal timestamps preserve a deterministic direction and task identity order',()=>{
  const tasks=[{...task,id:'task_b',createdAt:10,endedAt:10},{...task,id:'task_a',createdAt:10,endedAt:10}];
  const result=read(tasks);assert.deepEqual(result,read(tasks.slice().reverse()));
  assert.deepEqual(result.items.map(item=>item.id),['dispatch:task_a','dispatch:task_b','result:task_a','result:task_b']);
});
test('real IPC handler pins host Bots/tasks, rejects host space view and is exposed through the existing trusted preload',()=>{
  const main=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
  const start=main.indexOf("  handle('bot:exchange',"),end=main.indexOf("  handle('task:cancel',",start),handlers=new Map();
  const state={bots,botMode:'all'};
  vm.runInNewContext(main.slice(start,end),{handle:(name,fn)=>handlers.set(name,fn),botExchange:exchange,currentState:state,board:{list:()=>[task]}});
  const handler=handlers.get('bot:exchange'),result=handler({}, {context:'personal',botId:'main',peerId:'worker',bots:[],tasks:[]});
  assert.equal(result.ok,true);assert.equal(result.items.length,2);
  state.botMode='space';assert.equal(handler({}, {context:'personal',botId:'main',peerId:'worker'}).ok,false);
  assert.match(fs.readFileSync(path.join(__dirname,'../preload.js'),'utf8'),/botExchange: \(request\) => ipcRenderer.invoke\('bot:exchange', request\)/);
});
