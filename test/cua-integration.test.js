'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createNativeMacComputerTools, createMacComputerAuthority, macComputerSessionIdentity } = require('../src/mac-computer-tools');
const { AgentRuntime } = require('../src/agent-runtime');
const { runCodexWorkspaceTurn } = require('../src/codex-workspace-executor');
const targetId = 'a'.repeat(32), snapshotId = 'b'.repeat(32);
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzFUAAAAASUVORK5CYII=';
const dataUrl = 'data:image/png;base64,' + png;
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { resolve, promise }; };
function temp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mac-computer-mcp-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
async function bridge(t, options = {}) {
  const b = await createNativeMacComputerTools({ botId: 'owned', runId: 'owned-run', nodePath: process.execPath,
    guard: () => {}, cuaInvoke: async () => ({ targetId, observationId: snapshotId, dataUrl, width: 1, height: 1 }), ...options });
  t.after(() => b.close()); return b;
}
function client(t, b) {
  const config = b.mcpServers[0];
  const child = spawn(config.command, config.args, { env: { ...process.env, ...Object.fromEntries(config.env.map(e => [e.name, e.value])) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let sequence = 0, buffer = '', exited = false;
  const messages = [], events = new EventEmitter();
  child.stdin.on('error', () => {}); child.stderr.resume();
  child.stdout.on('data', chunk => {
    buffer += chunk; let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (line) { messages.push(JSON.parse(line)); events.emit('message'); }
    }
  });
  const exit = new Promise(resolve => child.once('close', (code, signal) => { exited = true; resolve({ code, signal }); }));
  t.after(async () => { if (!exited) child.kill('SIGTERM'); await exit; });
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  function rpc(method, params = {}, id = ++sequence) {
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { events.off('message', check); reject(Error('Owned MCP response timed out')); }, 7000);
      function check() {
        const result = messages.find(m => m.id === id);
        if (result) { clearTimeout(timer); events.off('message', check); resolve(result); }
      }
      events.on('message', check);
    });
    send({ jsonrpc: '2.0', id, method, params }); return response;
  }
  return { child, exit, send, rpc,
    initialize: () => rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'owned-mac-fixture', version: '1' } }),
    call: (args, id) => rpc('tools/call', { name: 'cua_computer', arguments: args }, id) };
}


test('CUA-only native transport preserves images and opaque receipt, rejects raw tools/scope', async t => {
  let calls=0;
  const b=await bridge(t,{cuaInvoke:async(a)=>{calls++;return {targetId,observationId:snapshotId,dataUrl,width:1,height:1,tree:'[0] owned'};}});
  const c=client(t,b);await c.initialize();
  const list=await c.rpc('tools/list');assert.deepEqual(list.result.tools.map(t=>t.name),['cua_computer']);
  const invalid=await c.call({operation:'observe',targetId,pid:23});assert.equal(invalid.error.code,-32602);assert.equal(calls,0);
  const raw=await c.rpc('tools/call',{name:'run_script',arguments:{}});assert(raw.error);assert.equal(calls,0);
  const observed=await c.call({operation:'observe',targetId});
  assert.equal(observed.result.structuredContent.data.observationId,snapshotId);
  assert.equal(observed.result.content.filter(v=>v.type==='image').length,1);
  assert.equal(calls,1);
});
test('CUA close reaches physical stop before waiting for blocked SDK-backed policy',async t=>{
  let release,entered;const ready=new Promise(r=>entered=r);let closed=0;
  const b=await bridge(t,{cuaInvoke:async()=>{entered();return await new Promise(r=>release=r);},close:async()=>{closed++;release?.({released:true});}});
  const c=client(t,b);await c.initialize();const pending=c.call({operation:'list'}).catch(()=>{});await ready;
  await Promise.race([b.close(),new Promise((_,r)=>setTimeout(()=>r(Error('cleanup deadlock')),2000))]);
  assert(closed>=1);await pending;
});
test('CUA-only source-bound turn brands only its tool and revokes on runtime identity change',async t=>{
  const {createNativeMacComputerTurn}=require('../src/native-mac-computer-turn');
  const scope={botId:'owned',runId:'r',hostId:'local',sourceMessageId:'source'};
  const status={enabled:true,driverVersion:'0.38.0',binarySha256:'a'.repeat(64)};
  const turn=await createNativeMacComputerTurn({backend:'cua',enabled:true,bot:{id:'owned'},scope,assertOwner:()=>scope,nodePath:process.execPath,computer:{status:()=>status,invoke:async()=>({}),closeTurn:async()=>{}}});t.after(()=>turn.close());
  assert.deepEqual(macComputerSessionIdentity(turn.sessionIdentity,turn.mcpServers).toolNames,['cua_computer']);
  status.binarySha256='b'.repeat(64);assert.throws(turn.guard,{code:'MAC_COMPUTER_GENERATION_CHANGED'});
});

test('CUA activation has its own durable action type and obeys an explicit zero budget',()=>{
 const {normalizeContract}=require('../src/action-ledger');
 const contract=normalizeContract({rules:[{screenBotId:'owned',limits:{activate:0}}]},{botId:'owned'});
 assert.equal(contract.rules[0].limits.activate,0);
});
