'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSuperterminalDependency } = require('../src/superterminal-tools');
const { createToolPolicy, TOOLS } = require('../src/tools');

function fixture(overrides = {}) {
  const calls = [], approvals = [], controller = new AbortController();
  let primary = false, valid = true;
  const service = {
    async status() { calls.push('status'); return { installed: true, enabled: true, revision: 2 }; },
    async configure(args) { calls.push(['configure', args]); return { revision: 3 }; },
    async invoke(scope, operation, args, options) { options.guard(); calls.push({ scope, operation, args }); return { nextSequence: 1 }; },
    ...overrides.host
  };
  const invoke = createSuperterminalDependency({ host: () => service,
    scope: () => ({ botId: 'worker', cwd: '/owned/worker' }), isPrimary: () => primary,
    guard: () => { if (!valid) throw Object.assign(Error('revoked'), { code: 'REVOKED' }); }, signal: controller.signal,
    approve: async request => { approvals.push(request); return overrides.approve ? overrides.approve(request) : true; }, ...overrides.deps });
  return { invoke, calls, approvals, controller, primary() { primary = true; }, revoke() { valid = false; } };
}
test('ordinary BOT reads state and operates only its host-bound terminal', async () => {
  const f = fixture();
  assert.equal((await f.invoke({ operation: 'status' })).revision, 2);
  assert.equal(f.approvals.length, 0);
  await f.invoke({ operation: 'write', json: JSON.stringify({ terminalId: 'own', lease: 'l', sequence: 0, data: 'echo ok\n' }) });
  assert.equal(f.approvals.length, 1); assert.equal(f.approvals[0].args.data, 'echo ok\n');
  assert.deepEqual(f.calls[1].scope, { botId: 'worker', cwd: '/owned/worker' });
});
test('model cannot choose another BOT or workspace or smuggle unknown operations', async () => {
  const f = fixture();
  for (const payload of [{botId:'other'}, {cwd:'/etc'}, {scope:{}}, JSON.parse('{"__proto__":{}}')]) {
    await assert.rejects(f.invoke({operation:'open',json:JSON.stringify(payload)}), {code:'TERMINAL_SCOPE'});
  }
  await assert.rejects(f.invoke({operation:'exec'}), {code:'TERMINAL_INVALID'});
  await assert.rejects(f.invoke({operation:'status',json:'[]'}), {code:'TERMINAL_SCOPE'});
  assert.equal(f.calls.length, 0); assert.equal(f.approvals.length, 0);
});
test('global configuration requires actual primary identity and approval', async () => {
  const f = fixture(), input = {operation:'configure',json:'{"expectedRevision":2,"rows":30}'};
  await assert.rejects(f.invoke(input), {code:'TERMINAL_FORBIDDEN'});
  f.primary(); assert.equal((await f.invoke(input)).revision, 3);
  assert.deepEqual(f.calls[0], ['configure',{expectedRevision:2,rows:30}]);
});
test('denial and revocation while waiting for approval produce no effects', async () => {
  const denied = fixture({approve: () => ({ok:false})});
  await assert.rejects(denied.invoke({operation:'open'}), {code:'TERMINAL_APPROVAL_DENIED'});
  assert.equal(denied.calls.length,0);
  let f; f = fixture({approve: () => {f.revoke();return true;}});
  await assert.rejects(f.invoke({operation:'open'}), {code:'REVOKED'});
  assert.equal(f.calls.length,0);
});
test('cancellation during approval produces no effects', async () => {
  let f; f = fixture({approve: () => {f.controller.abort();return true;}});
  await assert.rejects(f.invoke({operation:'write'}), {name:'AbortError'});
  assert.equal(f.calls.length,0);
});
test('bounded read never advances cursor past text actually returned', async () => {
  const original = '\u001b'.repeat(2000) + '🙂';
  const f = fixture({host:{async invoke(){return {data:original,nextOffset:50+original.length,baseOffset:0,gap:false,state:'running'};}}});
  const result = await f.invoke({operation:'read',json:'{"terminalId":"own","offset":50}'});
  assert.ok(result.truncated);assert.equal(result.nextOffset,50+result.data.length);
  assert.equal(result.data,original.slice(0,result.data.length));assert.ok(JSON.stringify(result).length<3000);
});
test('tool policy uses bound host dependency and hides JSON payload from history', async () => {
  const f = fixture(), events = [];
  const policy = createToolPolicy({allowedTools:['terminal_manage'],deps:{terminalInvoke:f.invoke},onEvent:e=>events.push(e),callModel:()=>{},context:{botId:'worker'}});
  assert.equal(TOOLS.find(t=>t.name==='terminal_manage').delegatedSettings,true);
  const [call] = policy.acceptReply({content:'',tool_calls:[{id:'one',type:'function',function:{name:'terminal_manage',arguments:JSON.stringify({operation:'write',json:JSON.stringify({terminalId:'own',lease:'l',sequence:0,data:'PRIVATE_COMMAND\n'})})}}]});
  const result = await policy.executeCall(call);
  assert.equal(JSON.parse(result.content).ok,true);assert.equal(f.approvals.length,1);
  assert.ok(!JSON.stringify(events).includes('PRIVATE_COMMAND'));
});
test('new plugin lifecycle asks once with the concrete version and keeps global primary scope',async()=>{
  let executions=0;
  const f=fixture({host:{manageLifecycle:async(operation,options)=>{
    options.guard();assert.equal(operation,'enable');
    if(await options.approve({token:'private',version:'0.2.0',capabilities:['terminal.read'],releaseDigest:'a'.repeat(64)})){options.guard();executions++;}
    return {enabled:true};
  }}});
  await assert.rejects(f.invoke({operation:'enable'}),{code:'TERMINAL_FORBIDDEN'});
  f.primary();assert.equal((await f.invoke({operation:'enable'})).enabled,true);
  assert.equal(executions,1);assert.equal(f.approvals.length,1);assert.equal(f.approvals[0].args.version,'0.2.0');assert.equal(f.approvals[0].args.token,undefined);
});
