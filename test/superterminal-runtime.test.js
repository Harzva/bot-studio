'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createSuperterminalHost } = require('../src/superterminal-host');
const { createSuperterminalDependency } = require('../src/superterminal-tools');
const { createDshHost } = require('../src/dsh-host');
const { createNativeSettingsTools } = require('../src/native-settings-tools');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
async function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ob-terminal-runtime-')));
  const workspace = path.join(home, 'workspace'); fs.mkdirSync(workspace);
  const host = createSuperterminalHost({home}), approvals = [];
  await host.install(); await host.enable();
  const invoke = createSuperterminalDependency({host:()=>host,scope:()=>({botId:'worker',cwd:workspace}),isPrimary:()=>false,guard:()=>{},approve:r=>{approvals.push(r.operation||r.args.operation);return true;}});
  t.after(async()=>{await host.close();fs.rmSync(home,{recursive:true,force:true});});
  return {home,workspace,host,invoke,approvals};
}
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
// Shell integration publishes the PTY bytes and command status asynchronously.
// Observe the isolated journal for readiness outside the simulated model. The
// model and MCP client must still read and verify the actual result themselves.
// Sending identical tool calls to poll a clock trips the real repetition guard.
async function waitJournal(f,terminalId,ready,attempts,interval) {
  const input={operation:'commands',json:JSON.stringify({terminalId,lastN:50})};
  for(let i=0;i<attempts;i++){
    if(ready(await f.invoke(input)))return;
    await sleep(interval);
  }
  assert.fail('Terminal command journal did not settle');
}
const succeeded=count=>snapshot=>snapshot.records.filter(row=>row.status==='succeeded').length===count;
for (const engine of ['legacy', 'dsh', 'pi']) {
  test(engine + ' real runtime routes per-BOT settings, command history and approved replay to actual PTY', {timeout:45000}, async t => {
    const f = await setup(t), runtime = createDshHost({rootDir:path.join(f.home,'dsh')});
    let step = 0, callNumber = 0, terminalId, lease, seenOutput = '', readAttempts = 0;
    const model = async request => {
      assert(request.tools.some(tool=>tool.function.name==='terminal_manage'));
      const last = request.messages.filter(m=>m.role==='tool').at(-1);
      const feedback = last && JSON.parse(last.content); if (feedback) assert.equal(feedback.ok,true,JSON.stringify(feedback));
      let operation, args = {};
      switch (step++) {
        case 0: operation='settings';break;
        case 1: operation='settingsUpdate';args={expectedRevision:feedback.data.revision,rows:31,cols:110};break;
        case 2: operation='open';args={requestId:'model-open',launcher:'shell'};break;
        case 3: terminalId=feedback.data.id;operation='claim';args={terminalId,viewerId:'model-'+engine};break;
        case 4: lease=feedback.data.lease;operation='write';args={terminalId,lease,sequence:feedback.data.nextSequence,data:'printf "REAL_%s\\n" "MODEL_LOOP"; printf ok > proof.txt\r'};break;
        case 5:
          for(let i=0;i<80&&!fs.existsSync(path.join(f.workspace,'proof.txt'));i++)await sleep(25);
          assert.equal(fs.readFileSync(path.join(f.workspace,'proof.txt'),'utf8'),'ok');
          await waitJournal(f,terminalId,succeeded(1),40,25);
          operation='read';args={terminalId,offset:0};break;
        case 6:
          seenOutput += feedback.data.data;
          // The file witness and PTY consumer settle independently. Follow the
          // returned cursor until the actual output arrives, without retyping.
          if (!/REAL_MODEL_LOOP\r?\n/.test(seenOutput) && readAttempts++ < 40) {
            await sleep(25); step--; operation='read';args={terminalId,offset:feedback.data.nextOffset};break;
          }
          assert.match(seenOutput,/REAL_MODEL_LOOP\r?\n/);operation='commands';args={terminalId,lastN:50};break;
        case 7: {
          const record=feedback.data.records.find(record=>record.status==='succeeded');
          assert(record,'The runtime must see the original completed command');
          operation='rerun';args={terminalId,commandId:record.id,lease,sequence:1};break;
        }
        case 8:
          assert.equal(feedback.data.nextSequence,2);
          await waitJournal(f,terminalId,succeeded(2),40,25);
          operation='commands';args={terminalId,lastN:50};break;
        case 9:
          assert(succeeded(2)(feedback.data),'The runtime must see exactly one replay');
          operation='close';args={terminalId,lease};break;
        default: return {message:{role:'assistant',content:'Terminal result verified.'}};
      }
      return {message:{role:'assistant',content:'',tool_calls:[{id:'call-'+(++callNumber),type:'function',function:{name:'terminal_manage',arguments:JSON.stringify({operation,json:JSON.stringify(args)})}}]}};
    };
    const result = await runtime.runAgentTools({botId:'worker',context:{botId:'worker',runId:'terminal-runtime'},messages:[{role:'user',content:'Run a local terminal verification.'}],allowedTools:['terminal_manage'],maxSteps:50,callModel:model,deps:{terminalInvoke:f.invoke}},engine);
    assert.equal(result.stop,'done');assert.match(result.text,/verified/);
    assert.deepEqual(f.approvals,['settingsUpdate','open','claim','write','rerun','close']);assert.equal((await f.host.status()).activeTerminals,0);
  });
}
test('native MCP exposes terminal tool only with host dependency and returns actual state', {timeout:20000}, async t=>{
  const f=await setup(t);
  const bridge=await createNativeSettingsTools({botId:'worker',runId:'native-terminal',guard:()=>{},nodePath:process.execPath,getDeps:()=>({terminalInvoke:f.invoke}),sessionScope:{botId:'worker'}});
  const server=bridge.mcpServers[0];
  const client=new Client({name:'owned-terminal-test',version:'1'},{capabilities:{}});
  const transport=new StdioClientTransport({command:server.command,args:server.args,env:{...process.env,...Object.fromEntries(server.env.map(({name,value})=>[name,value]))},stderr:'pipe'});
  t.after(async()=>{await client.close();await bridge.close();});
  await client.connect(transport);
  assert((await client.listTools()).tools.some(tool=>tool.name==='terminal_manage'));
  const response=await client.callTool({name:'terminal_manage',arguments:{operation:'status'}});
  const body=JSON.parse(response.content.find(part=>part.type==='text').text);
  assert.equal(body.ok,true);assert.equal(body.data.installed,true);assert.equal(body.data.enabled,true);
  const settings=await client.callTool({name:'terminal_manage',arguments:{operation:'settings'}});
  const values=JSON.parse(settings.content.find(part=>part.type==='text').text);
  const configured=await client.callTool({name:'terminal_manage',arguments:{operation:'settingsUpdate',json:JSON.stringify({expectedRevision:values.data.revision,rows:37})}});
  assert.equal(JSON.parse(configured.content.find(part=>part.type==='text').text).data.settings.rows,37);
  const denied=await client.callTool({name:'terminal_manage',arguments:{operation:'configure',json:'{"expectedRevision":2,"rows":33}'}});
  assert.match(JSON.stringify(denied),/TERMINAL_FORBIDDEN/);
  const call=async(operation,args={})=>{
    const response=await client.callTool({name:'terminal_manage',arguments:{operation,json:JSON.stringify(args)}});
    const result=JSON.parse(response.content.find(part=>part.type==='text').text);
    assert.equal(result.ok,true,JSON.stringify(result));return result.data;
  };
  const terminal=await call('open',{requestId:'mcp-live-pty',launcher:'shell'});
  assert.equal(terminal.rows,37,'MCP-created terminal uses this BOT’s saved settings');
  const control=await call('claim',{terminalId:terminal.id,viewerId:'native-mcp'});
  const until=async predicate=>{
    await waitJournal(f,terminal.id,predicate,100,30);
    const snapshot=await call('commands',{terminalId:terminal.id,lastN:50});
    assert(predicate(snapshot),'MCP must independently report the same journal milestone');
    return snapshot;
  };
  await until(snapshot=>snapshot.status==='ready');
  const command='printf "MCP_%s\\n" PROOF; printf x >> mcp-proof.txt';
  const written=await call('write',{terminalId:terminal.id,lease:control.lease,sequence:control.nextSequence,data:command+'\r'});
  const first=await until(snapshot=>snapshot.records[0]?.status==='succeeded');
  const found=await call('commands',{terminalId:terminal.id,query:'MCP_PROOF',status:'succeeded'});
  assert.equal(found.records.length,1);
  await call('rerun',{terminalId:terminal.id,commandId:first.records[0].id,lease:control.lease,sequence:written.nextSequence});
  await until(snapshot=>snapshot.records.filter(record=>record.status==='succeeded').length===2);
  assert.equal(fs.readFileSync(path.join(f.workspace,'mcp-proof.txt'),'utf8'),'xx');
  await call('close',{terminalId:terminal.id,lease:control.lease});
  assert.equal((await f.host.status()).activeTerminals,0);
  assert.throws(()=>process.kill(terminal.pid,0));
  assert.deepEqual(f.approvals,['settingsUpdate','open','claim','write','rerun','close']);
  const statusCall={name:'terminal_manage',arguments:{operation:'status'}};
  for(const ok of [true,true,false]){
    const response=await client.callTool(statusCall);
    const result=JSON.parse(response.content.find(part=>part.type==='text').text);
    assert.equal(result.ok,ok);
    if(!ok)assert.equal(result.code,'REPEAT_LIMIT');
  }
});
