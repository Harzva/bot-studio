'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {openHumanTeamCore} = require('../src/human-team-core');
const {collaborationView} = require('../src/botbar-state');
const person = n => ({issuer:'https://identity.example.test', id:'person-'+n, name:n === 'a' || n === 'b' ? '同名同事' : n,
  email:n+'@example.test', sessionId:'session-'+n, emailVerified:true});
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-people-'));
  let core = await openHumanTeamCore({dir, executorAvailable:()=>true}), seq = 0;
  t.after(async()=>{await core.close(); fs.rmSync(dir,{recursive:true,force:true});});
  const users = ['a','b','c','d'].map(person);
  const call = (p,a,v={}) => core.dispatch(p,a,{...v,...(['state','messages','collaboration','collaborationTask'].includes(a)?{}:{operationId:v.operationId || 'op-'+ ++seq})});
  const team = call(users[0],'createTeam',{name:'协作团队'}).result;
  const join = p => {const invitation=call(users[0],'createInvite',{teamId:team.teamId}).result;return call(p,'acceptInvite',{code:invitation.code}).result;};
  const member = p => {const s=call(p,'state');return s.members.find(m=>m.accountId===s.account.id&&m.teamId===team.teamId);};
  join(users[1]);join(users[2]);
  return {users,call,team,join,member,dir,async restart(){await core.close();core=await openHumanTeamCore({dir,executorAvailable:()=>true});}};
}
test('each authenticated person keeps their own digital identity and message attribution',async t=>{
  const f=await fixture(t),[a,b]=f.users;
  const ma=f.member(a),mb=f.member(b);assert.notEqual(ma.accountId,mb.accountId);assert.notEqual(ma.botId,mb.botId);
  f.call(b,'sendMessage',{roomId:f.team.roomId,text:'请核对今日交接'});
  f.call(b,'setTakeover',{roomId:f.team.roomId,enabled:true});
  const inbox=f.call(a,'collaboration');
  const view=collaborationView({...inbox,connection:'connected'});
  assert.equal(view.people[0].accountId,ma.accountId);
  assert.equal(view.people.find(p=>p.id===mb.id).digitalStatus,'available');
  assert.equal(view.messages[0].actorType,'human');assert.equal(view.messages[0].memberId,mb.id);
  assert.equal(view.people.filter(p=>p.name==='同名同事').length,2);
  assert(!JSON.stringify(view).includes('@example.test'));assert(!JSON.stringify(view).includes('session-'));
});
test('assignment, acceptance, submission and creator review preserve exact responsible identities',async t=>{
  const f=await fixture(t),[a,b,c]=f.users;
  let task=f.call(a,'assignTask',{roomId:f.team.roomId,targetMemberId:f.member(b).id,title:'核对交付',description:'检查版本与结果'}).result.task;
  assert.equal(task.createdBy,f.member(a).accountId);assert.equal(task.assigneeAccountId,f.member(b).accountId);
  assert.equal(task.status,'assigned');
  assert.throws(()=>f.call(c,'acceptTask',{taskId:task.id,expectedRevision:1}),{code:'HT_FORBIDDEN'});
  task=f.call(b,'acceptTask',{taskId:task.id,expectedRevision:1}).result.task;
  assert.throws(()=>f.call(a,'approveTask',{taskId:task.id,expectedRevision:2}),{code:'HT_TASK_CONFLICT'});
  task=f.call(b,'submitTask',{taskId:task.id,expectedRevision:2,result:'已核对，附说明'}).result.task;
  assert.equal(task.status,'review');
  assert.throws(()=>f.call(b,'approveTask',{taskId:task.id,expectedRevision:3}),{code:'HT_FORBIDDEN'});
  task=f.call(a,'approveTask',{taskId:task.id,expectedRevision:3}).result.task;
  assert.equal(task.status,'done');assert.equal(task.history.length,4);
  const summary=f.call(b,'collaboration').tasks[0];assert.equal(summary.details,false);assert.equal(summary.result,undefined);assert.equal(summary.history,undefined);
  assert.equal(f.call(b,'collaborationTask',{taskId:task.id}).task.details,true);
  assert.throws(()=>f.call(b,'handoffTask',{taskId:task.id,expectedRevision:4,targetMemberId:f.member(c).id,note:'晚交接'}),{code:'HT_TASK_CLOSED'});
  await f.restart();assert.equal(f.call(b,'collaborationTask',{taskId:task.id}).task.result,'已核对，附说明');
});
test('handoff requires a note, returns to pending acceptance, and retries keep one receipt',async t=>{
  const f=await fixture(t),[a,b,c]=f.users;
  const task=f.call(a,'assignTask',{roomId:f.team.roomId,targetMemberId:f.member(b).id,title:'交接任务'}).result.task;
  const request={taskId:task.id,expectedRevision:1,targetMemberId:f.member(c).id,note:'资料已整理，待复核',operationId:'stable-handoff'};
  assert.throws(()=>f.call(b,'handoffTask',{...request,note:'',operationId:'empty-note'}),{code:'HT_INVALID_INPUT'});
  const first=f.call(b,'handoffTask',request).result;
  const again=f.call(b,'handoffTask',request).result;
  assert.equal(again.duplicate,true);assert.equal(again.task.revision,2);
  assert.equal(first.task.status,'assigned');assert.equal(first.task.history.at(-1).note,request.note);
  assert.equal(first.task.assigneeAccountId,f.member(c).accountId);
  assert.throws(()=>f.call(b,'acceptTask',{taskId:task.id,expectedRevision:2}),{code:'HT_FORBIDDEN'});
  assert.throws(()=>f.call(c,'acceptTask',{taskId:task.id,expectedRevision:1}),{code:'HT_STALE_REVISION'});
  f.call(c,'acceptTask',{taskId:task.id,expectedRevision:2});
});
test('task visibility honors room participation, original audience, removal and rejoining',async t=>{
  const f=await fixture(t),[a,b,c,d]=f.users;
  const department=f.call(a,'createDepartment',{teamId:f.team.teamId,name:'私有工作组',memberIds:[f.member(a).id,f.member(b).id],createGroup:true}).result;
  const task=f.call(a,'assignTask',{roomId:department.roomId,targetMemberId:f.member(b).id,title:'部门任务'}).result.task;
  assert.equal(f.call(c,'collaboration').tasks.length,0);
  assert.throws(()=>f.call(c,'collaborationTask',{taskId:task.id}),{code:'HT_FORBIDDEN'});
  assert.throws(()=>f.call(c,'acceptTask',{taskId:task.id,expectedRevision:1}),{code:'HT_FORBIDDEN'});
  assert.throws(()=>f.call(b,'handoffTask',{taskId:task.id,expectedRevision:1,targetMemberId:f.member(c).id,note:'越界'}),{code:'HT_FORBIDDEN'});
  const common=f.call(a,'assignTask',{roomId:f.team.roomId,targetMemberId:f.member(b).id,title:'加入之前的任务'}).result.task;
  f.join(d);assert.equal(f.call(d,'collaboration').tasks.length,0);
  assert.throws(()=>f.call(b,'handoffTask',{taskId:common.id,expectedRevision:1,targetMemberId:f.member(d).id,note:'向后来人交接'}),{code:'HT_FORBIDDEN'});
  f.call(a,'removeMember',{teamId:f.team.teamId,memberId:f.member(b).id});
  assert.equal(f.call(b,'collaboration').tasks.length,0);
  f.join(b);assert.equal(f.call(b,'collaboration').tasks.length,0);
  assert.throws(()=>f.call(b,'acceptTask',{taskId:common.id,expectedRevision:1}),{code:'HT_FORBIDDEN'});
});
test('cancel is creator-only; inputs cannot forge sender, state, or Agent authority',async t=>{
  const f=await fixture(t),[a,b]=f.users;
  const value={roomId:f.team.roomId,targetMemberId:f.member(b).id,title:'任务'};
  assert.throws(()=>f.call(a,'assignTask',{...value,createdBy:f.member(b).accountId}),{code:'HT_INVALID_INPUT'});
  const task=f.call(a,'assignTask',value).result.task;
  assert.throws(()=>f.call(b,'cancelTask',{taskId:task.id,expectedRevision:1}),{code:'HT_FORBIDDEN'});
  f.call(a,'cancelTask',{taskId:task.id,expectedRevision:1});
  const inbox=f.call(b,'collaboration');assert.equal(inbox.tasks[0].status,'cancelled');
  assert.equal(f.call(a,'messages',{roomId:f.team.roomId}).runs.length,0);
});
test('unknown or disconnected account clears all previously displayed collaboration data',()=>{
  const input={connection:'signed-out',account:{id:'someone'},members:[{id:'member',accountId:'someone',botId:'bot',teamId:'team'}],teams:[{id:'team',name:'Private'}],tasks:[{title:'Private'}]};
  const view=collaborationView(input);assert.equal(view.account,null);assert.deepEqual(view.people,[]);assert(!JSON.stringify(view).includes('Private'));
});
