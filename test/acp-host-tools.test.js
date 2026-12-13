'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AcpClient } = require('../src/agents');
const { AgentRuntime } = require('../src/agent-runtime');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture(t, { approve = true, callback, guard = () => {}, permissionTimeoutMs } = {}) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-acp-host-'))), approvals = [];
  const controller = new AbortController();
  const onPermission = approve === null ? undefined : async (request, context) => {
    approvals.push(request);
    if (callback) return callback(request, context);
    return request.options.find(option => option.kind === (approve ? 'allow_once' : 'reject_once')).optionId;
  };
  const client = new AcpClient({ cwd, signal: controller.signal, beforeExecute: guard, onPermission, permissionTimeoutMs, env: { PATH: process.env.PATH || '' } });
  const responses = new Map(); let id = 0;
  client.respond = (requestId, result) => responses.set(requestId, { result });
  client.respondError = (requestId, code, message, data) => responses.set(requestId, { error: { code, message, data } });
  await client.prepareHostTools(); client.sessionId = 'owned-session';
  t.after(async () => { await client.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  return { cwd, client, controller, approvals,
    async call(method, params = {}) {
      const requestId = ++id;
      await client.answerRequest({ id: requestId, method, params: { sessionId: 'owned-session', ...params } });
      return responses.get(requestId);
    }
  };
}
const command = script => ({ command: process.execPath, args: ['-e', script] });
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };

test('ACP filesystem writes use real atomic provider, exact approval and session/workspace scope', async t => {
  const f = await fixture(t), file = path.join(f.cwd, 'note.txt');
  assert.deepEqual(await f.call('fs/write_text_file', { path: file, content: 'hello\n世界' }), { result: {} });
  assert.equal((await f.call('fs/read_text_file', { path: file })).result.content, 'hello\n世界');
  assert.equal(f.approvals.length, 1); assert.equal(f.approvals[0].toolCall.kind, 'edit');
  assert.equal(f.approvals[0].toolCall.rawInput.path, file);
  assert.match(f.approvals[0].toolCall.rawInput.contentSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(f.approvals[0].options.map(option => option.kind), ['allow_once', 'reject_once']);
  for (const params of [{ sessionId: 'wrong', path: file, content: 'bad' }, { path: path.join(f.cwd, '..', 'escape.txt'), content: 'bad' },
    { path: file, content: 'binary\0data' }, { path: file, content: 'x'.repeat(1048577) }]) assert((await f.call('fs/write_text_file', params)).error);
  const link = path.join(f.cwd, 'link.txt'); fs.symlinkSync(file, link);
  assert((await f.call('fs/write_text_file', { path: link, content: 'bad' })).error);
  assert.equal(f.approvals.length, 1); assert.equal(fs.readFileSync(file, 'utf8'), 'hello\n世界');
  f.client.sessionId = null;
  assert((await f.call('fs/write_text_file', { path: file, content: 'bad' })).error);
});

test('ACP terminal create/output/wait/kill/release use official managed processes and bounded output', async t => {
  const f = await fixture(t);
  const created = await f.call('terminal/create', { ...command('process.stdout.write("x".repeat(100));process.exitCode=7'), outputByteLimit: 16 });
  assert(created.result?.terminalId, JSON.stringify(created));
  const terminalId = created.result.terminalId;
  assert.equal((await f.call('terminal/wait_for_exit', { terminalId })).result.exitCode, 7);
  const output = (await f.call('terminal/output', { terminalId })).result;
  assert.equal(output.output, 'x'.repeat(16)); assert.equal(output.truncated, true); assert.equal(output.exitStatus.exitCode, 7);
  assert((await f.call('terminal/output', { terminalId, sessionId: 'other' })).error);
  assert.deepEqual(await f.call('terminal/release', { terminalId }), { result: {} });
  assert((await f.call('terminal/output', { terminalId })).error);
  const long = await f.call('terminal/create', command('console.log(process.pid);setInterval(()=>{},1000)'));
  assert.deepEqual(await f.call('terminal/kill', { terminalId: long.result.terminalId }), { result: {} });
  const exit = (await f.call('terminal/wait_for_exit', { terminalId: long.result.terminalId })).result;
  assert.notEqual(exit.signal, null);
  assert.equal(f.approvals.length, 2, 'one approval per command; read/cleanup are not extra command grants');
});

test('ACP rejects missing/denied permissions and unsafe command cwd/env without effects', async t => {
  const f = await fixture(t, { approve: false });
  assert((await f.call('terminal/create', command('process.exit(0)'))).error);
  assert((await f.call('fs/write_text_file', { path: path.join(f.cwd, 'denied'), content: 'bad' })).error);
  assert.equal(fs.existsSync(path.join(f.cwd, 'denied')), false);
  const before = f.approvals.length;
  for (const extra of [{ cwd: os.homedir() }, { env: [{ name: 'BASH_ENV', value: '/bad' }] }, { env: [{ name: 'HOME', value: '/bad' }] }]) {
    assert((await f.call('terminal/create', { ...command('process.exit(0)'), ...extra })).error);
  }
  assert.equal(f.approvals.length, before);
  const absent = await fixture(t, { approve: null });
  assert.equal(absent.client.hostTools, null);
  assert((await absent.call('terminal/create', command('process.exit(0)'))).error);
  let capabilities;
  absent.client.request = async (_method, params) => { capabilities = params.clientCapabilities; return { protocolVersion: 1 }; };
  await absent.client.initialize();
  assert.equal(capabilities.terminal, false); assert.equal(capabilities.fs.writeTextFile, false);
});

test('ACP stop/close joins a live child and scrubs ambient credentials/hooks while binding a private home', async t => {
  const f = await fixture(t);
  const pidFile = path.join(f.cwd, 'pid'), envFile = path.join(f.cwd, 'env');
  const script = `const child=require('child_process').spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(pidFile)},JSON.stringify([process.pid,child.pid]));require('fs').writeFileSync(${JSON.stringify(envFile)},JSON.stringify({home:process.env.HOME,hook:process.env.BASH_ENV,node:process.env.NODE_OPTIONS}));setInterval(()=>{},1000)`;
  assert((await f.call('terminal/create', command(script))).result);
  let pids, childEnv;
  for (let tries = 0; tries < 100; tries++) {
    try {
      pids = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      childEnv = JSON.parse(fs.readFileSync(envFile, 'utf8'));
      if (pids.length === 2 && childEnv.home) break;
    } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert(pids?.length === 2 && childEnv?.home, 'both complete fixture receipts must exist');
  assert(pids.every(alive)); assert.notEqual(childEnv.home, os.homedir());
  assert.equal(childEnv.hook, undefined); assert.equal(childEnv.node, undefined);
  f.client.cancel('owned-session'); await f.client.close();
  for (let tries = 0; pids.some(alive) && tries < 50; tries++) await new Promise(resolve => setTimeout(resolve, 10));
  assert(pids.every(pid => !alive(pid))); assert.equal(fs.existsSync(childEnv.home), false);
});

test('ACP permission deadline cancels the actual callback signal and a late allow cannot spawn', async t => {
  const release = deferred(); let approvalSignal;
  const f = await fixture(t, { permissionTimeoutMs: 30, callback: async (request, context) => {
    approvalSignal = context.signal; await release.promise; return request.options[0].optionId;
  } });
  t.after(() => release.resolve());
  const file = path.join(f.cwd, 'never-created');
  const result = await f.call('terminal/create', command('require("fs").writeFileSync(' + JSON.stringify(file) + ',"bad")'));
  assert(result.error); assert.equal(approvalSignal.aborted, true);
  release.resolve(); await f.client.close(); assert.equal(fs.existsSync(file), false);
});

test('ACP parent replacement while awaiting exact write approval cannot redirect publication', async t => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-outside-fixture-')));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  let parent, moved;
  const f = await fixture(t, { callback: request => {
    fs.renameSync(parent, moved); fs.symlinkSync(outside, parent);
    return request.options[0].optionId;
  } });
  parent = path.join(f.cwd, 'parent'); moved = path.join(f.cwd, 'original-parent'); fs.mkdirSync(parent);
  fs.writeFileSync(path.join(parent, 'file.txt'), 'original'); fs.writeFileSync(path.join(outside, 'file.txt'), 'outside');
  const result = await f.call('fs/write_text_file', { path: path.join(parent, 'file.txt'), content: 'approved replacement' });
  assert(result.error); assert.equal(fs.readFileSync(path.join(outside, 'file.txt'), 'utf8'), 'outside');
  assert.equal(fs.readFileSync(path.join(moved, 'file.txt'), 'utf8'), 'original');
});

test('ACP anchored publication rejects parent replacement after staging and cleans its original scratch', async t => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-staged-outside-'))), f = await fixture(t);
  const parent = path.join(f.cwd, 'parent'), moved = path.join(f.cwd, 'moved'); fs.mkdirSync(parent);
  fs.writeFileSync(path.join(parent, 'file.txt'), 'original'); fs.writeFileSync(path.join(outside, 'file.txt'), 'outside');
  const sync = fs.fsyncSync; let swapped = false;
  fs.fsyncSync = function (fd) {
    const result = sync(fd);
    if (!swapped && fs.fstatSync(fd).isFile()) { swapped = true; fs.renameSync(parent, moved); fs.symlinkSync(outside, parent); }
    return result;
  };
  t.after(() => { fs.fsyncSync = sync; fs.rmSync(outside, { recursive: true, force: true }); });
  const result = await f.call('fs/write_text_file', { path: path.join(parent, 'file.txt'), content: 'replacement' });
  assert.equal(swapped, true); assert(result.error);
  assert.equal(fs.readFileSync(path.join(outside, 'file.txt'), 'utf8'), 'outside');
  assert.equal(fs.readFileSync(path.join(moved, 'file.txt'), 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(moved), ['file.txt']);
});

test('ACP cancellation and session replacement during approval block late writes/spawns', async t => {
  for (const kind of ['cancel', 'session', 'guard']) {
    const entered = deferred(), release = deferred(); let allowed = true;
    const f = await fixture(t, { guard: () => allowed, callback: async request => { entered.resolve(); await release.promise; return request.options[0].optionId; } });
    const file = path.join(f.cwd, 'late');
    const pending = f.call('fs/write_text_file', { path: file, content: 'late' });
    await entered.promise;
    if (kind === 'cancel') f.client.cancel('owned-session');
    if (kind === 'session') f.client.sessionId = 'replacement';
    if (kind === 'guard') allowed = false;
    release.resolve(); assert((await pending).error); assert.equal(fs.existsSync(file), false);
  }
});

test('retained ACP sessions refresh and revoke their host context on every runtime turn', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-acp-rebind-'))), contexts = [], clears = [];
  let clients = 0;
  class Client {
    constructor(options) { this.onUpdate = options.onUpdate; clients++; }
    async setHostContext(options) { contexts.push(options); this.bound = options; }
    async clearHostContext() { clears.push(this.bound); this.bound = null; }
    async start() { this.started = true; }
    async initialize() { return {}; }
    async newSession() { return 'retained'; }
    async prompt() { this.bound.beforeExecute(); this.onUpdate({ text: 'done' }); return {}; }
    async close() { this.closed = true; }
  }
  const runtime = new AgentRuntime({ dir, AcpClient: Client });
  t.after(async () => { await runtime.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const first = () => {}, second = () => {};
  const base = { sessionKey: 'owned', spec: { id: 'owned', acp: { args: [] } }, prompt: 'owned', cwd: dir };
  await runtime.run({ ...base, beforeExecute: first }); await runtime.run({ ...base, beforeExecute: second });
  assert.equal(clients, 1); assert.equal(contexts.length, 2); assert.equal(clears.length, 2);
  assert.equal(contexts[0].beforeExecute, first); assert.equal(contexts[1].beforeExecute, second);
  assert.notEqual(contexts[0].signal, contexts[1].signal);
});

test('real ACP stdio provider performs the complete file and command baseline through reverse RPC', async t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-acp-wire-'))), script = path.join(cwd, 'provider.cjs');
  const file = path.join(cwd, 'wire.txt');
  fs.writeFileSync(script, `
const readline=require('node:readline');let seq=100,capabilities;const pending=new Map();
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const call=(method,params)=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});send({id,method,params:{sessionId:'wire-session',...params}});});
readline.createInterface({input:process.stdin}).on('line',async line=>{const msg=JSON.parse(line);
if(!msg.method){const task=pending.get(msg.id);if(task){pending.delete(msg.id);msg.error?task.reject(Error(msg.error.message)):task.resolve(msg.result);}return;}
if(msg.method==='initialize'){capabilities=msg.params.clientCapabilities;send({id:msg.id,result:{protocolVersion:1}});}
if(msg.method==='session/new')send({id:msg.id,result:{sessionId:'wire-session'}});
if(msg.method==='session/prompt'){try{
 await call('fs/write_text_file',{path:${JSON.stringify(file)},content:'wire-content'});
 const read=await call('fs/read_text_file',{path:${JSON.stringify(file)}});
 const term=await call('terminal/create',{command:${JSON.stringify(process.execPath)},args:['-e','process.stdout.write("wire-command")']});
 const exit=await call('terminal/wait_for_exit',term),output=await call('terminal/output',term);
 await call('terminal/release',term);
 send({method:'session/update',params:{sessionId:'wire-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify({read,exit,output,capabilities})}}}});
 send({id:msg.id,result:{stopReason:'end_turn'}});
}catch(error){send({id:msg.id,error:{code:-32000,message:error.message}});}}
});`);
  const runtime = new AgentRuntime({ dir: cwd }), approvals = [];
  t.after(async () => { await runtime.closeAll(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const out = await runtime.run({ sessionKey: 'wire', cwd, spec: { id: 'owned-wire', name: 'Owned wire provider',
    bin: process.execPath, acp: { args: [script] } }, prompt: 'execute baseline', timeoutMs: 5000,
    onPermission: request => { approvals.push(request); return request.options.find(option => option.kind === 'allow_once').optionId; } });
  const report = JSON.parse(out.text);
  assert.equal(report.read.content, 'wire-content'); assert.equal(report.output.output, 'wire-command');
  assert.equal(report.exit.exitCode, 0); assert.equal(report.capabilities.terminal, true);
  assert.equal(report.capabilities.fs.writeTextFile, true); assert.equal(approvals.length, 2);
  assert.equal(runtime.sessions.get('wire').client.hostTools, null, 'completed turn releases tool authority while ACP session remains');
});

test('ACP explicitly propagates unconfirmed public handle cleanup even when Cordis swallows provider disposal errors', async t => {
  const { resolveDshRuntimeModule } = require('../src/dsh-module');
  const { LocalSubprocessRuntime } = await import(resolveDshRuntimeModule(require.resolve('@deepseek-ai/dsh-subprocess-local')));
  const { createAcpHostTools } = require('../src/acp-host-tools');
  const original = LocalSubprocessRuntime.prototype.spawn;
  LocalSubprocessRuntime.prototype.spawn = function (spec) {
    const handle = original.call(this, spec), wait = handle.waitForExit.bind(handle);
    handle.waitForExit = async () => { await wait(); throw new Error('Controlled unconfirmed cleanup'); };
    return handle;
  };
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-cleanup-')));
  let home;
  t.after(() => { LocalSubprocessRuntime.prototype.spawn = original; fs.rmSync(cwd, { recursive: true, force: true }); if (home) fs.rmSync(home, { recursive: true, force: true }); });
  const tools = await createAcpHostTools({ cwd, approve: request => request.options[0].optionId });
  const created = await tools.invoke('terminal/create', { sessionId: 'owned', ...command('process.stdout.write(process.env.HOME)') }, 1);
  await tools.invoke('terminal/wait_for_exit', { sessionId: 'owned', ...created }, 2);
  home = (await tools.invoke('terminal/output', { sessionId: 'owned', ...created }, 3)).output;
  await assert.rejects(tools.close(), { code: 'AGENT_CLEANUP_FAILED', actionApplied: true });
  assert.equal(fs.existsSync(home), true, 'unknown cleanup retains its private execution home');
});
