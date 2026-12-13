'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AcpClient } = require('../src/agents');
const { AgentRuntime } = require('../src/agent-runtime');
const { createAcpHostTools } = require('../src/acp-host-tools');

function directory(t, prefix) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
async function eventually(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Owned fixture did not produce its bounded receipt');
}

test('ACP retains chronological stdout/stderr tails at valid UTF-8 boundaries', async t => {
  const cwd = directory(t, 'acp-terminal-boundaries-');
  const tools = await createAcpHostTools({ cwd, approve: request => request.options[0].optionId });
  t.after(() => tools.close());
  let id = 0;
  for (const [script, limit, expected, truncated] of [
    ['process.stdout.write("世界")', 4, '界', true],
    ['process.stderr.write("EARLY");setTimeout(()=>process.stdout.write("LATE"),80)', 4, 'LATE', true],
    ['process.stderr.write("EARLY");setTimeout(()=>process.stdout.write("LATE"),80)', 100, 'EARLYLATE', false],
    ['const b=Buffer.from("界");process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.write(b.subarray(1)),30)', 4, '界', false]
  ]) {
    const terminal = await tools.invoke('terminal/create', { sessionId: 'owned', command: process.execPath,
      args: ['-e', script], outputByteLimit: limit }, ++id);
    const outcome = await tools.invoke('terminal/wait_for_exit', { sessionId: 'owned', ...terminal }, ++id);
    const output = await tools.invoke('terminal/output', { sessionId: 'owned', ...terminal }, ++id);
    assert.deepEqual(outcome, { exitCode: 0, signal: null });
    assert.equal(output.output, expected);
    assert.equal(output.truncated, truncated);
    assert.deepEqual(output.exitStatus, outcome);
    assert(Buffer.byteLength(output.output) <= limit);
    assert(!output.output.includes('\ufffd'));
    await tools.invoke('terminal/release', { sessionId: 'owned', ...terminal }, ++id);
  }
});

test('Kimi terminal environment stays exact, noninteractive and subject to host approval', async t => {
  const cwd = directory(t, 'acp-kimi-env-boundary-'), approvals = [];
  let allow = true, id = 0;
  const tools = await createAcpHostTools({ cwd, approve: request => {
    approvals.push(request);
    return request.options.find(option => option.kind === (allow ? 'allow_once' : 'reject_once')).optionId;
  } });
  t.after(() => tools.close());
  const env = [{ name: 'NO_COLOR', value: '1' }, { name: 'TERM', value: 'dumb' },
    { name: 'GIT_TERMINAL_PROMPT', value: '0' }, { name: 'SHELL', value: '/bin/sh' }];
  const args = ['-c', 'printf "%s|%s|%s|%s" "$NO_COLOR" "$TERM" "$GIT_TERMINAL_PROMPT" "$SHELL"'];
  const terminal = await tools.invoke('terminal/create', { sessionId: 'owned', command: '/bin/sh', args, env,
    outputByteLimit: 4 * 1024 * 1024 }, ++id);
  assert.deepEqual(await tools.invoke('terminal/wait_for_exit', { sessionId: 'owned', ...terminal }, ++id), { exitCode: 0, signal: null });
  const output = await tools.invoke('terminal/output', { sessionId: 'owned', ...terminal }, ++id);
  assert.equal(output.output, '1|dumb|0|/bin/sh');
  assert.deepEqual(approvals[0].toolCall.rawInput, { argv: ['/bin/sh', ...args], cwd, env });
  await tools.invoke('terminal/release', { sessionId: 'owned', ...terminal }, ++id);
  const marker = path.join(cwd, 'must-not-run');
  const blocked = { sessionId: 'owned', command: '/bin/sh', args: ['-c', 'printf reached > must-not-run'] };
  for (const invalid of [
    { env: env.map(item => item.name === 'SHELL' ? { ...item, value: '/bin/zsh' } : item) },
    { command: 'sh', env: env.map(item => item.name === 'SHELL' ? { ...item, value: 'sh' } : item) },
    { env: env.map(item => item.name === 'GIT_TERMINAL_PROMPT' ? { ...item, value: '1' } : item) },
    { env: env.map(item => item.name === 'GIT_TERMINAL_PROMPT' ? { ...item, value: '' } : item) }
  ]) await assert.rejects(tools.invoke('terminal/create', { ...blocked, ...invalid }, ++id), { code: 'ACP_HOST_DENIED' });
  assert.equal(approvals.length, 1, 'Invalid environment overrides never reach host approval or spawn');
  allow = false;
  await assert.rejects(tools.invoke('terminal/create', { ...blocked, env }, ++id), { code: 'ACP_HOST_DENIED' });
  assert.equal(approvals.length, 2, 'A compatible Kimi environment still needs exact command approval');
  assert.equal(fs.existsSync(marker), false);
  allow = true;
  const capped = await tools.invoke('terminal/create', { sessionId: 'owned', command: process.execPath,
    args: ['-e', 'process.stdout.write("x".repeat(1048580))'], outputByteLimit: 4 * 1024 * 1024 }, ++id);
  assert.deepEqual(await tools.invoke('terminal/wait_for_exit', { sessionId: 'owned', ...capped }, ++id), { exitCode: 0, signal: null });
  const cappedOutput = await tools.invoke('terminal/output', { sessionId: 'owned', ...capped }, ++id);
  assert.equal(cappedOutput.truncated, true);
  assert.equal(Buffer.byteLength(cappedOutput.output), 1024 * 1024);
  assert.equal(cappedOutput.output, 'x'.repeat(1024 * 1024));
  await tools.invoke('terminal/release', { sessionId: 'owned', ...capped }, ++id);
});

test('ACP reads require current turn authority and reject replacement of the held parent', async t => {
  const cwd = directory(t, 'acp-read-boundaries-'), outside = directory(t, 'acp-read-outside-');
  const parent = path.join(cwd, 'parent'), moved = path.join(cwd, 'moved');
  fs.mkdirSync(parent);
  const file = path.join(parent, 'file.txt');
  fs.writeFileSync(file, 'authorized'); fs.writeFileSync(path.join(outside, 'file.txt'), 'outside-secret');
  let allowed = true, response;
  const beforeExecute = () => { if (!allowed) throw Error('Owned authority revoked'); };
  const client = new AcpClient({ cwd, beforeExecute }); client.sessionId = 'owned';
  client.respond = (_id, result) => { response = { result }; };
  client.respondError = (_id, code, message) => { response = { error: { code, message } }; };
  t.after(() => client.close());
  const read = async () => {
    response = null;
    await client.answerRequest({ id: 1, method: 'fs/read_text_file', params: { sessionId: 'owned', path: file } });
    return response;
  };
  assert.equal((await read()).result.content, 'authorized');
  allowed = false; assert((await read()).error);
  allowed = true; await client.clearHostContext(); assert((await read()).error);
  await client.setHostContext({ cwd, beforeExecute });
  assert.equal((await read()).result.content, 'authorized');
  const inode = fs.statSync(file).ino, originalRead = fs.readSync;
  let swapped = false;
  fs.readSync = function (fd, ...args) {
    if (!swapped && fs.fstatSync(fd).ino === inode) {
      swapped = true;
      fs.renameSync(parent, moved); fs.symlinkSync(outside, parent);
    }
    return originalRead.call(this, fd, ...args);
  };
  try {
    const result = await read();
    assert.equal(swapped, true);
    assert(result.error, 'A moved parent must reject rather than disclose the outside target');
    assert.equal(result.result, undefined);
  } finally { fs.readSync = originalRead; }
  assert.equal(fs.readFileSync(path.join(outside, 'file.txt'), 'utf8'), 'outside-secret');
  assert.equal(fs.readFileSync(path.join(moved, 'file.txt'), 'utf8'), 'authorized');
});

test('raw ACP approval deadlines abort the callback and late choices stay cancelled', async t => {
  const cwd = directory(t, 'acp-raw-deadline-'), answer = deferred();
  let callbackSignal, response;
  const client = new AcpClient({ cwd, permissionTimeoutMs: 30,
    onPermission: async (_request, context) => { callbackSignal = context.signal; await answer.promise; return 'allow'; } });
  client.sessionId = 'owned';
  client.respond = (_id, result) => { response = result; };
  t.after(async () => { answer.resolve(); await client.close(); });
  await client.answerRequest({ id: 'owned', method: 'session/request_permission', params: { sessionId: 'owned',
    options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow once' }] } });
  assert.equal(callbackSignal.aborted, true);
  assert.deepEqual(response, { outcome: { outcome: 'cancelled' } });
  answer.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(response, { outcome: { outcome: 'cancelled' } });
});

test('ACP cannot reinterpret its bound workspace as a replacement symlink target', async t => {
  const base = directory(t, 'acp-read-root-boundary-');
  const cwd = path.join(base, 'owned'), outside = path.join(base, 'outside');
  fs.mkdirSync(cwd); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(cwd, 'file.txt'), 'authorized');
  fs.writeFileSync(path.join(outside, 'file.txt'), 'outside-secret');
  const client = new AcpClient({ cwd }); client.sessionId = 'owned';
  t.after(() => client.close());
  assert.equal(client.readTextFile({ sessionId: 'owned', path: path.join(cwd, 'file.txt') }), 'authorized');
  fs.renameSync(cwd, path.join(base, 'moved')); fs.symlinkSync(outside, cwd);
  assert.throws(() => client.readTextFile({ sessionId: 'owned', path: path.join(outside, 'file.txt') }));
  assert.throws(() => client.readTextFile({ sessionId: 'owned', path: path.join(cwd, 'file.txt') }));
});

test('real stdio ACP completion cancels pending approval and a fresh turn can approve', async t => {
  const cwd = directory(t, 'acp-stdio-turn-boundary-'), script = path.join(cwd, 'provider.cjs');
  const receipt = path.join(cwd, 'permissions.jsonl');
  fs.writeFileSync(script, `
const fs=require('node:fs'),readline=require('node:readline');let prompts=0,waiting;
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const complete=(id,text)=>{send({method:'session/update',params:{sessionId:'owned',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});send({id,result:{stopReason:'end_turn'}});};
readline.createInterface({input:process.stdin}).on('line',line=>{
 const request=JSON.parse(line);
 if(request.method==='initialize')send({id:request.id,result:{protocolVersion:1}});
 if(request.method==='session/new')send({id:request.id,result:{sessionId:'owned'}});
 if(request.method==='session/prompt'){
  const first=++prompts===1;
  if(!first)waiting=request.id;
  send({id:first?'permission-first':'permission-second',method:'session/request_permission',params:{sessionId:'owned',toolCall:{toolCallId:'owned',title:'Owned request'},options:[{optionId:'allow',kind:'allow_once',name:'Allow once'}]}});
  if(first)setTimeout(()=>complete(request.id,'first finished'),80);
 }
 if(!request.method&&String(request.id).startsWith('permission-')){
  fs.appendFileSync(${JSON.stringify(receipt)},JSON.stringify(request)+'\\n');
  if(request.id==='permission-second')complete(waiting,'second finished');
 }
});
`);
  const runtime = new AgentRuntime({ dir: cwd }), release = deferred();
  let firstSignal;
  t.after(async () => { release.resolve(); await runtime.closeAll(); });
  const options = { sessionKey: 'owned', cwd, spec: { id: 'owned-stdio', name: 'Owned stdio provider',
    bin: process.execPath, acp: { args: [script] } }, prompt: 'owned fixture', timeoutMs: 5000 };
  const first = await runtime.run({ ...options, onPermission: async (_request, context) => {
    firstSignal = context.signal; await release.promise; return 'allow';
  } });
  const client = runtime.sessions.get('owned').client;
  assert.equal(first.text, 'first finished');
  assert.equal(client.hostContext, null);
  assert.equal(client.permissions.size, 0);
  assert.equal(firstSignal.aborted, true);
  release.resolve();
  const rows = () => fs.existsSync(receipt) ? fs.readFileSync(receipt, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  await eventually(() => rows().some(row => row.id === 'permission-first'));
  assert.deepEqual(rows().filter(row => row.id === 'permission-first').map(row => row.result.outcome), [{ outcome: 'cancelled' }]);
  const second = await runtime.run({ ...options, onPermission: (_request, context) => {
    assert.equal(context.signal.aborted, false); return 'allow';
  } });
  assert.equal(second.text, 'second finished');
  assert.equal(runtime.sessions.get('owned').client, client, 'The same provider process refreshes its host turn');
  await eventually(() => rows().some(row => row.id === 'permission-second'));
  assert.deepEqual(rows().filter(row => row.id === 'permission-second').map(row => row.result.outcome), [{ outcome: 'selected', optionId: 'allow' }]);
});
