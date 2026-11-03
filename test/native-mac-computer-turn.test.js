'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createNativeMacComputerTurn } = require('../src/native-mac-computer-turn');
const { assertMacComputerAuthority } = require('../src/mac-computer-tools');
const scope = { botId: 'owned', runId: 'r1', sourceMessageId: 'persisted-message', hostId: 'this-mac' };
const bot = { id: 'owned', permissionRevision: 1 };
function fixture() {
  let owner = { ...scope }, status = { enabled: true, epoch: 1, releaseDigest: 'sealed-release' }, invoked = 0, closed = 0;
  const options = { enabled: true, bot, scope, assertOwner: () => owner, nodePath: process.execPath,
    computer: { status: () => status, invoke: async () => { invoked++; }, closeTurn: async actual => { assert.deepEqual(actual, scope); closed++; } } };
  return { options, owner: v => owner = v, status: v => status = v, counts: () => ({ invoked, closed }) };
}
test('turn requires explicit opt-in, persisted source ownership and enabled sealed generation', async () => {
  const f = fixture();
  await assert.rejects(createNativeMacComputerTurn({ ...f.options, enabled: false }), { code: 'MAC_COMPUTER_OPT_IN_REQUIRED' });
  for (const field of Object.keys(scope)) {
    f.owner({ ...scope, [field]: 'other' });
    await assert.rejects(createNativeMacComputerTurn(f.options), { code: 'MAC_COMPUTER_OWNER_CHANGED' });
  }
  f.owner(scope); f.status({ enabled: false });
  await assert.rejects(createNativeMacComputerTurn(f.options), { code: 'MAC_COMPUTER_PLUGIN_DISABLED' });
  assert.equal(f.counts().invoked, 0);
});
test('source mutation, sealed generation change and takeover revoke native authority without dispatch', async t => {
  const f = fixture(), turn = await createNativeMacComputerTurn(f.options); t.after(() => turn.close());
  assertMacComputerAuthority(bot, turn.executionOptions.workspaceMacComputerAuthority, turn.executionOptions);
  for (const field of Object.keys(scope)) {
    f.owner({ ...scope, [field]: 'other' });
    assert.throws(turn.guard, { code: 'MAC_COMPUTER_OWNER_CHANGED' });
  }
  f.owner(scope); f.status({ enabled: true, epoch: 2, releaseDigest: 'other' });
  assert.throws(turn.guard, { code: 'MAC_COMPUTER_GENERATION_CHANGED' });
  f.status({ enabled: true, epoch: 1, releaseDigest: 'sealed-release' });
  await turn.revoke();
  assert.throws(turn.guard, { code: 'ABORTED' });
  assert.throws(() => assertMacComputerAuthority(bot, turn.executionOptions.workspaceMacComputerAuthority, turn.executionOptions), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
  assert.deepEqual(f.counts(), { invoked: 0, closed: 1 });
});
test('Codex app-server receives only branded per-turn Mac MCP and revocation prevents its next submission', async t => {
  const { CodexAppServerClient } = require('../src/codex-app-server');
  const { spawn } = require('node:child_process');
  const f = fixture(), turn = await createNativeMacComputerTurn(f.options); t.after(() => turn.close());
  let launches = [];
  const client = new CodexAppServerClient({ cwd: __dirname, ...turn.executionOptions,
    spawn: (bin, args, options) => {
      launches.push(args);
      return spawn(process.execPath, [require('node:path').resolve(require.resolve('../src/codex-runtime-resolver'), '../../test/fixtures/codex-app-server.cjs'), ...args], options);
    } });
  t.after(() => client.close());
  await client.attach();
  assert.equal((await client.runTurn({ text: 'owned protocol fixture' })).text, 'hello');
  assert.equal(launches.length, 1);
  assert(launches[0].some(a => a.startsWith('mcp_servers.openbot_computer=') && a.includes(turn.mcpServers[0].command)));
  assert(launches[0].includes('mcp_servers.openbot_computer.tools.mac_computer.approval_mode="approve"'));
  await turn.revoke();
  await assert.rejects(client.runTurn({ text: 'must never submit' }), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
  assert.equal(f.counts().invoked, 0); // Protocol injection, never a real model or GUI call.
});

test('normal close also invalidates workspace authority; takeover requests owner cancellation once', async () => {
  const f = fixture(); let aborts = 0;
  const turn = await createNativeMacComputerTurn({ ...f.options, abortRun: () => aborts++ });
  await turn.close();
  assert.equal(turn.executionOptions.signal.aborted, true);
  assert.throws(() => assertMacComputerAuthority(bot, turn.executionOptions.workspaceMacComputerAuthority, turn.executionOptions), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
  await turn.revoke(); await turn.revoke(); assert.equal(aborts, 1);
});
test('fresh source/run leases keep stable native session identity while old authority stays revoked', async () => {
 const f=fixture(), first=await createNativeMacComputerTurn(f.options);
 const {macComputerSessionIdentity}=require('../src/mac-computer-tools');
 const a=macComputerSessionIdentity(first.sessionIdentity,first.mcpServers);await first.close();
 const next={...scope,runId:'r2',sourceMessageId:'next-persisted-message'};
 const second=await createNativeMacComputerTurn({...f.options,scope:next,assertOwner:()=>next,computer:{...f.options.computer,closeTurn:async()=>{}}});
 try{assert.deepEqual(macComputerSessionIdentity(second.sessionIdentity,second.mcpServers),a);
 assert.throws(()=>assertMacComputerAuthority(bot,first.executionOptions.workspaceMacComputerAuthority,first.executionOptions),{code:'MAC_COMPUTER_AUTHORITY_REQUIRED'});}
 finally{await second.close();}
});
test('throwing or rejecting owner abort callbacks cannot skip cleanup or run twice',async()=>{
 for(const asyncFailure of [false,true]){const f=fixture();let calls=0;const turn=await createNativeMacComputerTurn({...f.options,abortRun:()=>{calls++;if(asyncFailure)return Promise.reject(Error('owned abort failure'));throw Error('owned abort failure');}});
 await turn.revoke();await turn.revoke();assert.equal(calls,1);assert.deepEqual(f.counts(),{invoked:0,closed:1});}
});
