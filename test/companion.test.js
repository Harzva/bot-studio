'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const c=require('../renderer/openbot-companion');
const {Store}=require('../src/store');
test('unknown modes migrate to natural; quiet preference survives disk round trip',()=>{
  assert.equal(c.normalizeMode('constructor'),'natural');
  assert.equal(c.normalizeMode(undefined),'natural');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-companion-mode-'));
  try{
    const store=new Store(dir);
    assert.equal(store.save({bots:[{id:'bot_test',avatar:'peek'}],companionMode:'quiet'}).ok,true);
    const state=store.load();assert.equal(state.companionMode,'quiet');assert.equal(state.bots[0].avatar,'peek');
    store.save({...state,companionMode:'not-a-mode'});assert.equal(store.load().companionMode,'natural');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('reassurance never presents failure or interruption as success',()=>{
  for(const mode of ['natural','lively']){
    assert.match(c.line('error',mode),/没完成|原因/);
    assert.match(c.line('interrupted',mode),/中断|停住/);
    assert.match(c.line('waiting',mode),/批准|点头/);
  }
  const html=c.panel({id:'bot',name:'A'}, {status:'working',label:'执行中',activeCount:1},()=>'<svg></svg>','lively',c.react('pet',0));
  assert.match(html,/执行中/);assert.match(html,/偷偷看你/);
});
test('quiet hides the conversation companion and interactions remain explicit local buttons',()=>{
  assert.equal(c.bar({name:'A'},{status:'idle'},()=>'', 'quiet'),'');
  assert.equal(c.react('run-command',0),null);
  const html=c.panel({name:'<script>x</script>'},{status:'idle',label:'待命'},()=>'', 'natural',null);
  assert.ok(!html.includes('<script>'));assert.match(html,/&lt;script&gt;/);
  assert.match(html,/不会发送消息或执行任务/);
});

test('attention states override reactions and desktop toggle reports its state',()=>{
  const bot={name:'门门'},presence={status:'error',label:'执行失败'};
  const html=c.panel(bot,presence,()=>'', 'natural',c.react('pet',0),{enabled:true});
  assert.match(html,/原因/);assert.ok(!html.includes('偷偷看你'));assert.match(html,/aria-pressed="true"/);assert.match(html,/收起桌面伙伴/);
  assert.match(c.panel(bot,presence,()=>'', 'natural',null,{busy:true}),/disabled>正在切换/);
});
