'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {fixture,model}=require('./fixtures/claude-gateway.cjs');
const {isPeerTask,isolateClaudeTurn,hasCommittedPeerDelivery}=require('../src/claude-peer');
const {attachTaskNativeTerminal,recordClaudeTaskOutcome}=require('../src/task-native-terminal');
const {digest}=require('../src/bot-service-contract');
const {isSettledTerminal,publicTask}=require('../src/tasks');
const {coveredDeliveries}=require('../src/chat-handoffs');
const {AgentRuntime}=require('../src/agent-runtime');
const {getSpec}=require('../src/agents');
function frames({cwd,text}){
  const sid='aaaaa111-1111-4111-8111-aaaaaaaaaaaa';
  const uuid='bbbbbb22-2222-4222-8222-bbbbbbbbbbbb';
  return [{type:'system',subtype:'init',session_id:sid,cwd},
    {type:'assistant',session_id:sid,message:{role:'assistant',content:[{type:'text',text}]}},
    {type:'result',subtype:'success',session_id:sid,uuid,result:text,is_error:false}];
}
async function setup(t) {const f=await fixture(t);await f.choose();f.frames=frames;return f;}
async function ask(f,instruction='Reply OK.'){
  const api=f.request();
  const list=await api({action:'list'});
  return {action:'ask',recipient:list.bots[0].recipient,instruction};
}

test('peer tool is bound to a direct personal conversation and absent from other scopes',async t=>{
  const f=await setup(t);
  for(const scope of [{},{spaceId:'x'},{spaceId:null,mode:'group'},{spaceId:null,workspaceId:'x',projectId:'y'},
    {spaceId:null,primaryProjectId:'p'},{spaceId:null,thread:{primaryProjectId:'p'}},{spaceId:null,boundRootPath:'/tmp'}])
    assert.equal(f.request('sprout',scope),null);
  for(const opts of [{personalClaude:false},{guard:null},{approveRun:{id:'current-sprout',botId:'brain'}},
    {approveRun:{id:'current-sprout',botId:'sprout',sourceTaskId:'a'}}])
    assert.equal(f.request('sprout',{spaceId:null},opts),null);
  assert.equal(f.request('missing'),null);
  f.state.bots[1].orgScoped=true;assert.equal(f.request(),null);
  assert.equal(f.counts.turn,0);
});
test('directory includes only connected other Claude Bots with turn-bound opaque choices',async t=>{
  const f=await fixture(t);
  assert.deepEqual((await f.request()({action:'list'})).bots,[]);
  await f.choose();
  const list=await f.request()({action:'list'});
  assert.equal(list.bots.length,1);assert.equal(list.bots[0].name,'墨墨');assert.equal(list.bots[0].model,model);
  assert.match(list.bots[0].recipient,/^peer_[a-f0-9]{24}$/);
  assert(!JSON.stringify(list).includes('ink'));
  assert.deepEqual((await f.request('ink')({action:'list'})).bots,[]);
  const q=await ask(f);
  for(const api of [f.request('brain'),f.request('sprout',{spaceId:null},{runId:'new-run',approveRun:{botId:'sprout',id:'new-run'}})])
    await assert.rejects(api(q),{code:'CLAUDE_PEER_TARGET'});
  f.worker.name='日期不同';await assert.rejects(f.request()(q),{code:'CLAUDE_PEER_TARGET'});
  assert.equal(f.approvals.length,0);assert.equal(f.counts.turn,0);
});
test('an empty list explains how to get help without disclosing unconnected Bots',async t=>{
  const f=await fixture(t);
  const empty=await f.request()({action:'list'});
  assert.deepEqual(empty.bots,[]);
  assert.match(empty.guidance,/主 Bot.*Magpie.*OpenRouter/);
  assert(!JSON.stringify(empty).includes(f.worker.name));
  assert(!JSON.stringify(empty).includes(f.worker.id));
  assert.equal(f.approvals.length,0);assert.equal(f.counts.turn,0);
  await f.choose();
  const ready=await f.request()({action:'list'});
  assert.equal(ready.bots.length,1);assert(!Object.hasOwn(ready,'guidance'));
});

test('malformed requests, credentials, hidden text and arbitrary authority fields never reach approval',async t=>{
  const f=await setup(t),req=f.request(),q=await ask(f);
  for(const value of [null,[],{action:'list',recipient:q.recipient},{action:'ask'},{...q,botId:'brain'},
    {...q,files:['item']},{...q,apiKey:'not-a-key'},{...q,hostId:'local'},...['',' ',true,'\u0000','\u202e',
      'x'.repeat(1801),'Authorization: Bearer example-not-authentication-0000'].map(instruction=>({...q,instruction}))])
    await assert.rejects(req(value));
  assert.equal(f.approvals.length,0);assert.equal(f.counts.launch,0);assert.equal(f.board.tasks.length,0);
});
test('a declined request, including duplicate tool calls, sends nothing',async t=>{
  const f=await setup(t);f.allow=false;
  const req=f.request(),q=await ask(f);
  await assert.rejects(req(q),{code:'CLAUDE_PEER_DECLINED'});
  assert.equal(f.approvals[0].userConfirmationOnly,true);
  assert.deepEqual(f.approvals[0].claudeReview,{kind:'peer',botId:'ink',botName:'墨墨',modelId:model,
    fromId:'sprout',fromName:'青禾',instruction:q.instruction});
  assert.equal((await req(q)).code,'CLAUDE_PEER_DUPLICATE');
  assert.equal(f.counts.turn,0);assert.deepEqual(f.runs,[]);
});
test('authority, target, owner, connection, config and conversation are rechecked after approval',async t=>{
  for(const change of [f=>{f.state.primaryBotId='sprout';},f=>{f.worker.name='renamed';},f=>{f.parent='changed';},
    f=>{f.ownerRevision++;},f=>{f.snapshot='new';},f=>{f.state.bots[1].permissionRevision++;},f=>{f.signal.abort();},
    f=>f.choose('ink','native')]){
    const f=await setup(t);
    f.beforeApprove=()=>change(f);
    await assert.rejects(f.ask());
    assert.equal(f.counts.turn,0);assert.equal(f.board.tasks.length,0);
  }
});
test('approval enters the task board once and releases access only after a trusted CLI result',async t=>{
  const f=await setup(t),req=f.request(),q=await ask(f);
  let release,opened;const prompt=new Promise(done=>{opened=done;});
  f.beforeApprove=()=>new Promise(resolve=>{release=resolve;opened();});
  const running=req(q);await prompt;
  assert.equal(f.runs.length,0);assert.equal((await req(q)).code,'CLAUDE_PEER_DUPLICATE');
  release();
  const result=await running;
  assert.equal(result.ok,true);assert.equal(result.reply,'OK');assert.equal(result.truncated,false);
  assert.equal(result.recipient,q.recipient);assert.equal(result.name,'墨墨');
  assert.equal(f.counts.turn,1);assert.equal(f.approvals.length,1);assert.equal(f.deliveries[0].botId,'sprout');
  const [task]=f.board.tasks;
  assert(isPeerTask(task)&&isSettledTerminal(task)&&f.recorded&&f.attached);
  assert.equal(task.status,'done');assert.equal(task.parentRunId,'current-sprout');
  assert.equal(f.service.inspect('ink').busy,false);assert.equal(f.router.currentRoute('ink').current,model);
  assert.throws(()=>f.peers.assertTask(task),{code:'CLAUDE_PEER_CHANGED'});
  assert.deepEqual(Object.keys(publicTask(task).execution).sort(),['executorId','generation','runId','schema','transport']);
  assert(!JSON.stringify(publicTask(task)).includes(f.settled.sessionId));
  assert.equal((await req(q)).code,'CLAUDE_PEER_DUPLICATE');
});
test('child receives only approved text, no tools, user home, memory, attachments or provider credentials',async t=>{
  const f=await setup(t);let isolated;
  f.observeLaunch=o=>{
    isolated=path.dirname(o.cwd);
    assert.equal(o.prompt,'Only this line');
    assert.notEqual(o.cwd,f.dir);assert.equal(path.dirname(o.env.HOME),isolated);
    assert.deepEqual(fs.readdirSync(o.cwd),[]);assert.deepEqual(o.mcpServers,[]);
    assert.equal(o.env.ANTHROPIC_API_KEY,'');
    assert(!o.env.CLAUDE_CODE_OAUTH_TOKEN&&!o.env.OPENROUTER_API_KEY&&!o.env.CLAUDE_CODE_USE_BEDROCK);
    const a=o.spec.cli.args;
    assert.equal(a[a.indexOf('--tools')+1],'');assert(a.includes('--no-session-persistence')&&a.includes('--strict-mcp-config'));
  };
  const result=await f.ask('Only this line');
  assert.equal(result.ok,true);assert(isolated&&!fs.existsSync(isolated));
  assert.deepEqual(f.calls.at(-1).body.messages,[{role:'user',content:'Only this line'}]);
  const args={botId:'ink',spec:getSpec('claude'),transport:'cli',claudeTextOnly:true};
  assert.throws(()=>isolateClaudeTurn({...args,nativeResume:{}}),{code:'CLAUDE_PEER_SCOPE'});
  assert.throws(()=>isolateClaudeTurn({...args,mcpServers:[{}]}),{code:'CLAUDE_PEER_SCOPE'});
  const unconfigured=new AgentRuntime({dir:f.profiles,runAgent:()=>assert.fail('unscoped invocation')});
  t.after(()=>unconfigured.closeAll());
  await assert.rejects(unconfigured.runOnce({...args,prompt:'only test',sessionKey:'oneshot:test'}),{code:'CLAUDE_PEER_SCOPE'});
  await assert.rejects(f.runtime.runOnce({...args,prompt:'test',spaceId:'project',sessionKey:'oneshot:project'}),{code:'CLAUDE_PEER_SCOPE'});
});
test('an OK string or a provider HTTP 200 does not establish CLI completion',async t=>{
  const f=await fixture(t);await f.choose();
  const r=await f.ask();
  assert.equal(f.counts.turn,1);assert.equal(f.routes[0]().completed,1);
  assert.equal(f.recorded,false);assert.equal(r.ok,false);assert(!r.reply);
  assert(!isSettledTerminal(f.board.tasks[0]));
});
test('missing init, unrelated cwd, a second terminal frame or mismatched result text cannot attest',async t=>{
  for(const change of [rows=>rows.slice(1),rows=>[{...rows[0],cwd:'/'},...rows.slice(1)],
    rows=>[...rows,rows.at(-1)],rows=>[...rows.slice(0,-1),{...rows.at(-1),result:'other'}],
    rows=>[...rows.slice(0,-1),{...rows.at(-1),uuid:'missing'}]]) {
    const f=await setup(t);f.frames=o=>change(frames(o));
    const r=await f.ask();
    assert.equal(r.ok,false);assert(!r.reply);assert(!isSettledTerminal(f.board.tasks[0]));
    assert.equal(f.counts.turn,1);
  }
});
test('cloning or replaying a terminal object cannot create a new lease outcome',async t=>{
  const f=await setup(t);
  f.beforeRecord=(result,task,lease)=>{
    assert.equal(recordClaudeTaskOutcome(task,lease,structuredClone(result)),false);
  };
  assert.equal((await f.ask()).ok,true);
  const [task]=f.board.tasks;
  assert.equal(recordClaudeTaskOutcome(task,{},f.settled),false);
  const original=f.service.inspect('ink');
  for(const change of [(t,s,r)=>{t.output+=' changed';},(t,s)=>{s.busy=true;},(t,s)=>{s.state.nativeTerminal.turnId='other';},
    (t,s)=>{s.state.receipt.output.sha256='0'.repeat(64);},(t,s)=>{s.state.nativeTerminal.source='untrusted';},
    (t,s,r)=>{r.claudeTerminal.resultId='other';},(t,s,r)=>{r.sessionId='other';},(t,s,r)=>{r.executorReceipt.runId='other';}]){
    const [copy,observed,result]=structuredClone([task,original,f.settled]);
    delete copy.terminalEvidence;change(copy,observed,result);
    assert.equal(attachTaskNativeTerminal(copy,observed,result,{save:()=>assert.fail('invalid receipt')}),false);
  }
});
test('stopping the caller during a request cancels the child without a second provider attempt',async t=>{
  const f=await setup(t);
  let confirm;
  const started=new Promise(resolve=>{confirm=resolve;});
  f.replyHook=(req,res)=>{confirm();res.on('error',()=>{});};
  const pending=f.ask();await started;f.signal.abort();
  await assert.rejects(pending);
  assert.equal(f.counts.turn,1);assert.equal(f.runs.length,1);
  assert.throws(()=>f.peers.assertTask(f.board.tasks[0]));
});
test('restart accepts only a correlated committed pair and never reconstructs the turn grant',async t=>{
  const f=await setup(t);assert((await f.ask()).ok);
  const [task]=f.board.tasks;
  const msg={id:'msg_'+task.id,taskId:task.id,role:'bot',kind:'task',text:'派单完成 · OK',taskResultSaved:true,
    consultationRunId:task.parentRunId};
  const callerMsg={...msg,taskSourceBotId:'ink',taskSourceRunId:task.id,taskConversationId:'chat:sprout'};
  const reply={role:'bot',kind:'tool-run',runId:task.parentRunId,text:'墨墨回复了 OK。'};
  const state={bots:[{id:'ink',messages:[msg]},{id:'sprout',messages:[callerMsg,reply]}]};
  task.deliveryEvidence={state:'committed',conversationId:'chat:sprout',messageId:msg.id,digest:digest(msg.text)};
  assert(hasCommittedPeerDelivery(task,state));
  for (const alter of [(t,s)=>s.bots.pop(),(t,s)=>{s.bots[0].messages[0].text='changed';},
    (t,s)=>s.bots[1].messages.push({...callerMsg}),t=>{delete t.deliveryEvidence;},t=>{delete t.terminalEvidence;},
    t=>{t.output='modified';},t=>{t.delegatorBotId='other';},t=>{t.deliveryEvidence.conversationId='chat:other';}]) {
    const [row,copy]=structuredClone([task,state]);alter(row,copy);assert(!hasCommittedPeerDelivery(row,copy));
  }
  const view=publicTask(task),sender=state.bots[1];
  assert.deepEqual([...coveredDeliveries(sender,[view])],[0]);
  assert.equal(coveredDeliveries(state.bots[0],[view]).size,0);
  for(const change of [(r,b)=>{b.messages[1].runId='another';},(r,b)=>{b.messages[1].text='BOOK';},
    (r,b)=>{b.messages[1].text='unrelated';},(r,b)=>{b.messages.pop();},r=>{r.resultPending=true;},
    r=>{r.chars=700;},r=>{r.status='failed';}]){
    const [row,copy]=structuredClone([view,sender]);change(row,copy);
    assert.equal(coveredDeliveries(copy,[row]).size,0);
  }
});
