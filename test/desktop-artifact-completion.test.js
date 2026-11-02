'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { SharedDesktopHost } = require('../desktop-runtime/shared-host');
const { LinuxDesktop } = require('../desktop-runtime/linux-desktop');
const { ACCEPTANCE_VERSION } = require('../src/desktop-screen-driver');
const { normalizeContract, normalizeDesktopArtifact, ActionLedger } = require('../src/action-ledger');
const { contractForDispatch } = require('../src/action-contract');
const { checkActionCompletion } = require('../src/action-completion');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { newTask, publicTask } = require('../src/tasks');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const content = 'OpenBot verified UTF-8 保存\n', artifact = { name:'result.txt',sha256:hash(content) };
const condition = (patch = {}) => ({ screenBotId:'alpha',kind:'workspace-file-sha256',...artifact,...patch });
const image = Buffer.alloc(24); Buffer.from('89504e470d0a1a0a','hex').copy(image); image.writeUInt32BE(1280,16); image.writeUInt32BE(820,20);
const dataUrl = 'data:image/png;base64,' + image.toString('base64');

async function fixture(t, { llm } = {}) {
  // Short basenames keep the real Unix sockets below 100 bytes even with an external TMPDIR.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'f')));
  fs.chmodSync(dir,0o700);
  const config = { version:1,acceptanceVersion:ACCEPTANCE_VERSION,runtimes:{} };
  for (const [i,id] of ['alpha','beta'].entries()) config.runtimes[id] = { socketPath:path.join(dir,String(i)),workspace:path.join(dir,id) };
  const host = new SharedDesktopHost({ config,home:path.join(dir,'homes'),workspace:path.join(dir,'default'),
    backendFactory(options) {
      const files = new LinuxDesktop(options);
      return { ...options,filesBackend:files,available:true,text:'',writes:0,
        async start() {}, async close() {}, async reset() {}, interrupt() {},
        async capture() { return { dataUrl,width:1280,height:820 }; },
        async launch() {},
        async act(action,{ state }) {
          state.dispatched = true;
          if (action.type === 'type') this.text = action.text;
          if (action.type === 'key' && action.key === 'Ctrl+S') { fs.writeFileSync(path.join(this.workspace,artifact.name),this.text); this.writes++; }
        }, files:() => files.files(),read:name => files.read(name),write:(...args) => files.write(...args) };
    } });
  await host.start();
  const file = path.join(dir,'desktop.json'); fs.writeFileSync(file,JSON.stringify(config),{ mode:0o600 });
  const runtime = new NodeRuntime({ home:path.join(dir,'node'),startChannels:false });
  runtime.replaceState({ primaryBotId:'alpha',bots:['alpha','beta'].map(id => ({ id,name:id,providerId:'owned',model:'owned',harness:'legacy',
    toolsEnabled:true,desktopEnabled:true,messages:[],files:[],skills:[],channels:{},memory:{ journal:[] } })),shared:{ files:[],skills:[] } });
  runtime.config.upsertProfile({ id:'owned',name:'fixture',apiKey:'owned-fixture',baseUrl:'http://127.0.0.1:1/v1',model:'owned' });
  const screens = new BrowserScreenDriver({ manager:new ScreenManager({ dir:runtime.home,createWindow() { throw Error('no browser in fixture'); } }) });
  const server = createNodeServer({ runtime,rateLimit:0,execution:{ screens,desktopConfigPath:file,...(llm ? { llm } : {}) } });
  const { port } = await server.listen(0,'127.0.0.1'); await runtime.execution.desktopProbe;
  t.after(async() => { try { await server.close(); } finally { await host.stop(); fs.rmSync(dir,{ recursive:true,force:true }); } });
  const call = async(route,body) => {
    const response = await fetch('http://127.0.0.1:' + port + '/api/v1/execution/' + route,{ method:body === undefined ? 'GET' : 'POST',
      headers:{ authorization:'Bearer ' + runtime.token,'content-type':'application/json' },...(body === undefined ? {} : { body:JSON.stringify(body) }) });
    return { status:response.status,body:await response.json() };
  };
  const opened = await call('session/open',{ clientId:'artifact-fixture' }); assert.equal(opened.body.ok,true);
  return { dir,host,config,runtime,execution:runtime.execution,driver:runtime.execution.desktopScreens,call,sessionId:opened.body.sessionId };
}
async function observe(f,id = 'alpha') {
  assert.equal((await f.driver.open(id,{ actor:'agent' })).ok,true);
  const frame = await f.driver.capture(id,{ actor:'agent',persist:false });
  assert.equal(frame.ok,true);
  return { actor:'agent',generation:frame.generation,inputRevision:frame.inputRevision };
}
async function until(fn) {
  const end = Date.now()+10000;
  while (Date.now()<end) { const value = await fn(); if (value) return value; await delay(10); }
  throw Error('controlled fixture did not settle');
}

test('artifact declarations are bounded basenames and user-owned desktop contracts', () => {
  assert.deepEqual(normalizeDesktopArtifact(artifact),artifact);
  for (const name of ['', '.', '..', '.hidden', '../result.txt', 'dir/result.txt', '/etc/passwd', 'dir\\file','x\0y','x\ny','x'.repeat(161)]) {
    assert.throws(() => normalizeDesktopArtifact({ ...artifact,name }),{ code:'BAD_ACTION_CONTRACT' });
  }
  for (const patch of [{ sha256:'A'.repeat(64) },{ sha256:'abc' },{ screenBotId:'beta' },{ root:'/elsewhere' },{ data:'model success' }]) {
    assert.throws(() => normalizeDesktopArtifact({ ...artifact,...patch }),{ code:'BAD_ACTION_CONTRACT' });
  }
  const task = { id:'task_artifact',botId:'alpha',instruction:'Save the requested artifact',dispatchSource:'user',apiExecution:{ mode:'desktop' },desktopArtifact:artifact };
  assert.deepEqual(contractForDispatch(task).postconditions,[condition()]);
  assert.throws(() => contractForDispatch({ ...task,dispatchSource:'bot',dispatchApprovalId:'approval',parentTaskId:'parent',parentRunId:'run',delegatorBotId:'primary' }),{ code:'BAD_ACTION_CONTRACT' });
  assert.throws(() => contractForDispatch({ ...task,apiExecution:{ mode:'browser' } }),{ code:'BAD_ACTION_CONTRACT' });
  assert.throws(() => normalizeContract({ postconditions:[condition({ path:'/etc/passwd' })] },{ botId:'alpha' }),{ code:'BAD_ACTION_CONTRACT' });
});

test('real runtime reads confirm only exact bytes within the selected Bot workspace', async t => {
  const f = await fixture(t),opts = await observe(f);
  assert(f.driver.describe('alpha').capabilities.includes('workspace-file-verification'));
  fs.writeFileSync(path.join(f.config.runtimes.alpha.workspace,artifact.name),content);
  const checked = await f.driver.checkCondition('alpha',condition(),opts);
  assert.equal(checked.status,'confirmed'); assert.equal(checked.matched,true);
  assert.equal(checked.sha256,artifact.sha256); assert.equal(checked.bytes,Buffer.byteLength(content));
  assert(!('dataBase64' in checked)); assert(!JSON.stringify(checked).includes(content));
  assert.equal((await f.driver.checkCondition('alpha',condition({ sha256:hash('wrong') }),opts)).status,'unmet');
  assert.equal((await f.driver.checkCondition('alpha',condition({ name:'missing.txt' }),opts)).code,'DESKTOP_ARTIFACT_MISSING');
  const other = await observe(f,'beta');
  assert.equal((await f.driver.checkCondition('beta',condition({ screenBotId:'beta' }),other)).status,'unmet');
  assert.equal((await f.driver.checkCondition('alpha',condition({ screenBotId:'beta' }),opts)).code,'SCOPE_DENIED');
  assert.equal((await f.driver.checkCondition('alpha',condition({ root:'/elsewhere' }),opts)).code,'BAD_ACTION_CONTRACT');
  assert.equal((await f.driver.checkCondition('alpha',condition(),{ ...opts,hostId:'foreign_host' })).code,'UNKNOWN_EXECUTION_HOST');
  const completion = await checkActionCompletion({ task:{ contract:{ rules:[],postconditions:[condition()] },reservations:[{ state:'applied' }] },
    screens:f.driver,observations:new Map([['alpha',opts]]),assertScope:id => assert.equal(id,'alpha') });
  assert.equal(completion.status,'confirmed'); assert.equal(completion.checks[0].bytes,Buffer.byteLength(content));
  assert.equal((await checkActionCompletion({ task:{ contract:{ rules:[],postconditions:[condition()] },reservations:[{ state:'unknown' }] },
    screens:f.driver,observations:new Map([['alpha',opts]]),assertScope() {} })).status,'unknown','a matched file cannot conceal an uncertain side effect');
  const ledger = new ActionLedger(path.join(f.dir,'audit'));
  fs.mkdirSync(path.dirname(ledger.file),{ mode:0o700 });
  const action = ledger.open({ botId:'alpha',sourceTaskId:'owned_task',runId:'owned_run',contract:{ postconditions:[condition()] } });
  ledger.finish(action.id,{ completion });
  const reloaded = new ActionLedger(path.dirname(ledger.file)); assert.equal(reloaded.locked,false);
  assert.equal(reloaded.inspect(action.id).completion.checks[0].sha256,artifact.sha256);
  f.host.entries.get('alpha').backend.filesBackend.read = async() => { throw Object.assign(Error('unsupported endpoint'),{ code:'NOT_FOUND' }); };
  assert.equal((await checkActionCompletion({ task:{ contract:{ rules:[],postconditions:[condition()] },reservations:[] },
    screens:f.driver,observations:new Map([['alpha',opts]]),assertScope() {} })).status,'unknown','an unsupported file endpoint is not evidence of an absent file');
});

test('file checks reject links, oversized data, stale frames, cancellation and replaced sessions', async t => {
  const f = await fixture(t); let opts = await observe(f);
  const workspace = f.config.runtimes.alpha.workspace, outside = path.join(f.dir,'outside.txt'); fs.writeFileSync(outside,content);
  fs.symlinkSync(outside,path.join(workspace,'linked.txt')); fs.linkSync(outside,path.join(workspace,'hard.txt'));
  fs.writeFileSync(path.join(workspace,'huge.txt'),Buffer.alloc(1048577));
  for (const name of ['linked.txt','hard.txt','huge.txt']) {
    const result = await f.driver.checkCondition('alpha',condition({ name }),opts);
    assert.equal(result.ok,false); assert.notEqual(result.status,'confirmed');
  }
  fs.renameSync(workspace,workspace + '-held'); fs.symlinkSync(workspace + '-held',workspace);
  assert.equal((await f.driver.checkCondition('alpha',condition(),opts)).code,'BAD_DESKTOP_FILE');
  fs.unlinkSync(workspace); fs.renameSync(workspace + '-held',workspace);
  assert.equal((await f.driver.checkCondition('alpha',condition(),{ ...opts,inputRevision:opts.inputRevision+1 })).code,'STALE_SCREEN');
  const stop = new AbortController(); stop.abort();
  assert.equal((await f.driver.checkCondition('alpha',condition(),{ ...opts,signal:stop.signal })).code,'ABORTED');
  assert.equal((await f.driver.act('alpha',{ type:'type',text:content },opts)).ok,true);
  assert.equal((await f.driver.checkCondition('alpha',condition(),opts)).code,'STALE_SCREEN');
  opts = await observe(f); await f.driver.close('alpha'); await observe(f);
  assert.equal((await f.driver.checkCondition('alpha',condition(),opts)).code,'STALE_SCREEN');
});

test('disconnect or cancellation while a real file read is pending cannot confirm the artifact', async t => {
  const f = await fixture(t),opts = await observe(f);
  fs.writeFileSync(path.join(f.config.runtimes.alpha.workspace,artifact.name),content);
  const files = f.host.entries.get('alpha').backend.filesBackend, original = files.read.bind(files);
  let release,entered;
  const reading = new Promise(resolve => { entered=resolve; });
  const barrier = new Promise(resolve => { release=resolve; });
  files.read = async name => { entered(); await barrier; return original(name); };
  const pending = f.driver.checkCondition('alpha',condition(),opts);
  await reading;
  assert.equal((await f.call('session/close',{ sessionId:f.sessionId })).body.ok,true);
  release();
  assert.equal((await pending).code,'STALE_SCREEN');
  await f.driver.whenClosed('alpha');
  // No automatic reopen, model redispatch or file rewrite occurs on lost authority.
  assert.equal(f.host.entries.get('alpha').backend.writes,0);
  assert.deepEqual(fs.readFileSync(path.join(f.config.runtimes.alpha.workspace,artifact.name)),Buffer.from(content));
});

test('Node task reaches confirmed done only after actual saved file matches the declared hash', async t => {
  let step = 0;
  const calls = [['desktop_open',{ botId:'alpha' }],['desktop_launch',{ botId:'alpha',app:'editor' }],
    ['screen_type',{ botId:'alpha',text:content }],['screen_key',{ botId:'alpha',key:'Ctrl+S' }]];
  const f = await fixture(t,{ llm:{ chatOnce:async() => {
    const call = calls[step++];
    return call ? { content:'',tool_calls:[{ id:'fixture_call_' + step,type:'function',function:{ name:call[0],arguments:JSON.stringify(call[1]) } }] }
      : { content:'Saved the artifact',tool_calls:[] };
  } } });
  const request = { sessionId:f.sessionId,requestId:'artifact_task_request',botId:'alpha',mode:'desktop',instruction:'Use the editor to save the requested workspace artifact.',desktopArtifact:artifact };
  const accepted = await f.call('tasks',request); assert.equal(accepted.body.ok,true,JSON.stringify(accepted));
  const task = await until(async() => {
    for (const approval of f.execution.pendingApprovals()) await f.call('approvals',{ sessionId:f.sessionId,id:approval.id,decision:'approve' });
    const current = f.execution.board.get(accepted.body.task.id); return ['done','failed','canceled'].includes(current.status) && current;
  });
  assert.equal(task.status,'done',JSON.stringify({ error:task.error,code:task.errorCode }));
  assert.equal(task.completionStatus,'confirmed');
  assert.deepEqual(task.desktopArtifactResult,{ ...artifact,bytes:Buffer.byteLength(content) });
  assert.deepEqual(fs.readFileSync(path.join(f.config.runtimes.alpha.workspace,artifact.name)),Buffer.from(content));
  assert.equal(f.host.entries.get('alpha').backend.writes,1); assert.equal(f.host.entries.get('beta').backend.writes,0);
  const projected = (await f.call('tasks/' + task.id)).body.task;
  assert.deepEqual(projected.desktopArtifact,artifact); assert.deepEqual(projected.desktopArtifactResult,task.desktopArtifactResult);
  assert(!JSON.stringify(task.desktopArtifactResult).includes(content));
  assert.equal((await f.call('tasks',request)).body.deduplicated,true);
  assert.equal((await f.call('tasks',{ ...request,desktopArtifact:{ ...artifact,sha256:hash('different') } })).body.code,'REQUEST_ID_CONFLICT');
  assert.equal((await f.call('tasks',{ ...request,requestId:'browser_artifact',mode:'browser' })).body.code,'BAD_ACTION_CONTRACT');
  assert.equal((await f.call('tasks',{ ...request,requestId:'foreign_artifact',desktopArtifact:{ ...artifact,screenBotId:'beta' } })).body.code,'BAD_ACTION_CONTRACT');
  assert.equal((await f.call('tasks',{ ...request,requestId:'fake_result',desktopArtifactResult:{ ...artifact,bytes:1 } })).body.ok,false);
  const plan = f.execution.current(f.runtime.state.bots[0],'desktop').plan;
  assert.throws(() => newTask({ ...plan,botId:'alpha',instruction:'Save',desktopArtifact:artifact,dispatchSource:'bot',
    delegatorBotId:'beta',parentTaskId:'parent',parentRunId:'run',dispatchApprovalId:'approval' }),{ code:'BAD_ACTION_CONTRACT' });
});

test('a model final answer cannot turn a wrong or absent saved artifact into success', async t => {
  const f = await fixture(t,{ llm:{ chatOnce:async() => ({ content:'The file is saved successfully',tool_calls:[] }) } });
  await observe(f); fs.writeFileSync(path.join(f.config.runtimes.alpha.workspace,artifact.name),'wrong bytes');
  const result = await f.call('tasks',{ sessionId:f.sessionId,requestId:'wrong_artifact',botId:'alpha',mode:'desktop',instruction:'Check the requested artifact.',desktopArtifact:artifact });
  const task = await until(() => { const value = f.execution.board.get(result.body.task.id); return value.status === 'failed' && value; });
  assert.equal(task.errorCode,'DESKTOP_TASK_INCOMPLETE'); assert.equal(task.completionStatus,'unmet');
  assert.equal(task.desktopArtifactResult,undefined); assert.equal(publicTask(task).desktopArtifactResult,undefined);
  assert.equal(f.execution.ledger.inspect(task.actionTaskId).status,'needs-review');
  fs.unlinkSync(path.join(f.config.runtimes.alpha.workspace,artifact.name));
  const missing = await f.call('tasks',{ sessionId:f.sessionId,requestId:'missing_artifact',botId:'alpha',mode:'desktop',instruction:'Check the requested artifact.',desktopArtifact:artifact });
  const unsaved = await until(() => { const value = f.execution.board.get(missing.body.task.id); return value.status === 'failed' && value; });
  assert.equal(unsaved.errorCode,'DESKTOP_TASK_INCOMPLETE'); assert.equal(unsaved.completionStatus,'unmet');
  assert.equal(f.execution.ledger.inspect(unsaved.actionTaskId).completion.checks[0].code,'DESKTOP_ARTIFACT_MISSING');
});
