'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('node:vm');
const { AgentRuntime } = require('../src/agent-runtime');
const FAKE = path.join(__dirname, 'fake-agent.js');
const spec = { id: 'test', name: 'Fake', bin: process.execPath,
  acp: { args: [FAKE, 'acp'] }, cli: { args: [FAKE, 'exec', '--json', '-'], stdin: true } };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('测试等待超时')), 3000); })]); }
  finally { clearTimeout(timer); }
}

async function run() {
  const results = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-runtime-'));
  let count = 0;
  const fixtures = [];
  const fixture = (extra = {}) => {
    const dir = path.join(root, String(++count)); fs.mkdirSync(dir);
    const log = path.join(dir, 'protocol.jsonl');
    const opts = { sessionKey: 'chat:a', spec, transport: 'acp', prompt: 'hello', cwd: dir, timeoutMs: 5000,
      env: { ...process.env, FAKE_AGENT_FAST: '1', FAKE_AGENT_ECHO: '1', FAKE_AGENT_LOG: log, ...extra } };
    const runtime = new AgentRuntime({ dir }); fixtures.push(runtime);
    return { runtime, opts, dir, log, events: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [] };
  };
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
    finally { await Promise.all(fixtures.splice(0).map((runtime) => runtime.closeAll())); }
  };
  const restart = async (f) => {
    await f.runtime.closeAll();
    const runtime = new AgentRuntime({ dir: f.dir }); fixtures.push(runtime); return runtime;
  };

  await check('运行时：两轮 ACP 复用同一进程与 session', async () => {
    const f = fixture();
    const first = await f.runtime.run(f.opts);
    const second = await f.runtime.run({ ...f.opts, prompt: 'again' });
    assert.strictEqual(second.sessionId, first.sessionId);
    assert.strictEqual(first.resumed, false); assert.strictEqual(first.sessionMode, 'new');
    assert.strictEqual(second.resumed, true); assert.strictEqual(second.sessionMode, 'reused');
    assert.ok(second.text.includes('|turn:2|prompt:again'), second.text);
    const events = f.events();
    assert.strictEqual(events.filter((e) => e.method === 'initialize').length, 1);
    assert.strictEqual(events.filter((e) => e.method === 'session/new').length, 1);
    assert.strictEqual(events.filter((e) => e.method === 'session/prompt').length, 2);
    assert.strictEqual(f.runtime.status('chat:a').active, true);
  });

  await check('运行时：同一 sessionKey 并发提交会串行', async () => {
    const f = fixture({ FAKE_AGENT_ENFORCE_SERIAL: '1', FAKE_AGENT_DELAY: '40' });
    const outputs = await Promise.all([f.runtime.run(f.opts), f.runtime.run({ ...f.opts, prompt: 'two' }), f.runtime.run({ ...f.opts, prompt: 'three' })]);
    assert.ok(outputs[0].text.includes('|turn:1|'));
    assert.ok(outputs[1].text.includes('|turn:2|'));
    assert.ok(outputs[2].text.includes('|turn:3|'));
  });

  await check('运行时：排队期间执行权失效不启动下一轮CLI，异步检查也不能放行', async () => {
    const dir = path.join(root, String(++count)); fs.mkdirSync(dir);
    const entered = deferred(), release = deferred(), calls = [];
    const runtime = new AgentRuntime({ dir, runAgent: async opts => {
      calls.push(opts.prompt);
      if (opts.prompt === 'first') { entered.resolve(); await release.promise; }
      return { text: 'ok' };
    } });
    fixtures.push(runtime);
    const opts = { sessionKey: 'queued-cli', spec, cwd: dir, transport: 'cli' };
    const first = runtime.run({ ...opts, prompt: 'first' });
    await bounded(entered.promise);
    let available = true;
    const second = runtime.run({ ...opts, prompt: 'must-not-run', beforeExecute: () => {
      if (!available) throw Object.assign(new Error('host unavailable'), { code: 'HOST_IDENTITY_UNAVAILABLE' });
    } });
    const rejected = assert.rejects(second, { code: 'HOST_IDENTITY_UNAVAILABLE' });
    available = false; release.resolve();
    await first; await rejected;
    await assert.rejects(runtime.run({ ...opts, prompt: 'async-must-not-run', beforeExecute: () => Promise.reject(new Error('late guard')) }), { code: 'ASYNC_EXECUTION_GUARD' });
    assert.deepStrictEqual(calls, ['first']);
  });

  await check('运行时：ACP初始化等待期间执行权失效，不新建会话或提交prompt', async () => {
    const dir = path.join(root, String(++count)); fs.mkdirSync(dir);
    const entered = deferred(), initialize = deferred();
    const calls = { starts: 0, sessions: 0, prompts: 0, closed: 0 };
    class FakeACP {
      constructor(opts) { this.onUpdate = opts.onUpdate; this.closed = false; this.started = false; }
      async start() { calls.starts++; this.started = true; }
      initialize() { entered.resolve(); return initialize.promise; }
      async newSession() { calls.sessions++; return 'must-not-create'; }
      async prompt() { calls.prompts++; this.onUpdate({ text: 'must-not-send' }); return {}; }
      cancel() {}
      async close() { calls.closed++; this.closed = true; }
    }
    const runtime = new AgentRuntime({ dir, AcpClient: FakeACP }); fixtures.push(runtime);
    let available = true;
    const work = runtime.run({ sessionKey: 'init-guard', spec, cwd: dir, transport: 'acp', prompt: 'must-not-send',
      beforeExecute: () => { if (!available) throw Object.assign(new Error('host unavailable'), { code: 'HOST_IDENTITY_UNAVAILABLE' }); } });
    const rejected = assert.rejects(work, { code: 'HOST_IDENTITY_UNAVAILABLE' });
    await bounded(entered.promise);
    available = false; initialize.resolve({ agentCapabilities: {} });
    await rejected;
    assert.deepStrictEqual(calls, { starts: 1, sessions: 0, prompts: 0, closed: 1 });
    assert.strictEqual(runtime.status('init-guard').active, false);
  });

  await check('运行时：不同 sessionKey 不共用上下文', async () => {
    const f = fixture();
    const [a, b] = await Promise.all([f.runtime.run(f.opts), f.runtime.run({ ...f.opts, sessionKey: 'chat:b' })]);
    assert.notStrictEqual(a.sessionId, b.sessionId);
    assert.ok(a.text.includes('|turn:1|') && b.text.includes('|turn:1|'));
    assert.strictEqual(new Set(f.events().filter((e) => e.method === 'initialize').map((e) => e.pid)).size, 2);
  });

  await check('运行时：重启后仅在 capability 明确支持时 session/load，抑制历史回放', async () => {
    const f = fixture({ FAKE_AGENT_ACP_LOAD: '1' });
    const first = await f.runtime.run(f.opts);
    const runtime = await restart(f);
    const statuses = [];
    const next = await runtime.run({ ...f.opts, prompt: 'after restart', onStatus: (s) => statuses.push(s) });
    assert.strictEqual(next.sessionId, first.sessionId);
    assert.strictEqual(next.resumed, true); assert.strictEqual(next.sessionMode, 'loaded');
    assert.ok(!next.text.includes('HISTORY_REPLAY'), next.text);
    assert.ok(next.text.includes('|turn:21|'));
    assert.strictEqual(f.events().filter((e) => e.method === 'session/load').length, 1);
    assert.strictEqual(f.events().filter((e) => e.method === 'session/prompt').length, 2);
    assert.ok(statuses.some((s) => s.includes('已恢复')));
  });

  await check('运行时：不支持 loadSession 时不发送 session/load 并明确新建', async () => {
    const f = fixture(); const first = await f.runtime.run(f.opts);
    const runtime = await restart(f); const statuses = [];
    const next = await runtime.run({ ...f.opts, onStatus: (s) => statuses.push(s) });
    assert.notStrictEqual(next.sessionId, first.sessionId); assert.strictEqual(next.resumed, false);
    assert.strictEqual(f.events().filter((e) => e.method === 'session/load').length, 0);
    assert.ok(statuses.some((s) => s.includes('未声明 loadSession')));
  });

  await check('运行时：load 失败创建新会话且本轮 prompt 只提交一次', async () => {
    const f = fixture({ FAKE_AGENT_ACP_LOAD: '1' }); const first = await f.runtime.run(f.opts);
    const runtime = await restart(f); const statuses = [];
    const next = await runtime.run({ ...f.opts, env: { ...f.opts.env, FAKE_AGENT_ACP_LOAD_FAIL: '1' }, prompt: 'unique-prompt', onStatus: (s) => statuses.push(s) });
    assert.notStrictEqual(next.sessionId, first.sessionId); assert.strictEqual(next.resumed, false);
    const prompts = f.events().filter((e) => e.method === 'session/prompt' && e.params.prompt[0].text === 'unique-prompt');
    assert.strictEqual(prompts.length, 1); assert.ok(statuses.some((s) => s.includes('恢复失败')));
  });

  await check('运行时：prompt 失败不重试，下轮可恢复会话', async () => {
    const f = fixture({ FAKE_AGENT_ACP_LOAD: '1' });
    await f.runtime.run(f.opts);
    await assert.rejects(f.runtime.run({ ...f.opts, prompt: '__fail__' }), /fake prompt failed/);
    assert.strictEqual(f.runtime.status('chat:a').active, false);
    const next = await f.runtime.run({ ...f.opts, prompt: 'recover' });
    assert.strictEqual(next.sessionMode, 'loaded');
    assert.strictEqual(f.events().filter((e) => e.method === 'session/prompt' && e.params.prompt[0].text === '__fail__').length, 1);
  });

  await check('运行时：修改 spec 或 cwd 都会创建独立 session', async () => {
    const f = fixture(); const first = await f.runtime.run(f.opts);
    const changedSpec = { ...spec, name: 'Changed' };
    const second = await f.runtime.run({ ...f.opts, spec: changedSpec });
    const secondDir = path.join(f.dir, 'other'); fs.mkdirSync(secondDir);
    const third = await f.runtime.run({ ...f.opts, spec: changedSpec, cwd: secondDir });
    assert.notStrictEqual(second.sessionId, first.sessionId); assert.notStrictEqual(third.sessionId, second.sessionId);
    assert.strictEqual(third.resumed, false);
  });

  await check('运行时：切换 CLI 明确一次性运行，切回 ACP 不串用旧会话', async () => {
    const f = fixture({ FAKE_AGENT_ACP_LOAD: '1' });
    const first = await f.runtime.run(f.opts); const statuses = [];
    const cli = await f.runtime.run({ ...f.opts, transport: 'cli', onStatus: (s) => statuses.push(s) });
    assert.strictEqual(cli.sessionId, null); assert.strictEqual(cli.sessionMode, 'oneshot');
    assert.ok(statuses.some((s) => s.includes('一次性')));
    const next = await f.runtime.run(f.opts); assert.notStrictEqual(next.sessionId, first.sessionId);
    assert.strictEqual(next.sessionMode, 'new');
  });

  await check('运行时：持久化仅包含 session/provider/cwd，不记录 prompt 或 env', async () => {
    const f = fixture(); await f.runtime.run({ ...f.opts, prompt: 'PRIVATE_PROMPT', env: { ...f.opts.env, SECRET: 'PRIVATE_SECRET' } });
    const raw = fs.readFileSync(path.join(f.dir, 'agent-sessions.json'), 'utf8');
    assert.ok(!raw.includes('PRIVATE_PROMPT') && !raw.includes('PRIVATE_SECRET') && !raw.includes('FAKE_AGENT'));
    const metadata = JSON.parse(raw).sessions['chat:a'];
    assert.deepStrictEqual(Object.keys(metadata).sort(), ['cwd', 'provider', 'sessionId']);
    assert.strictEqual(fs.statSync(path.join(f.dir, 'agent-sessions.json')).mode & 0o777, 0o600);
  });

  await check('运行时：reset 关闭活进程并清除恢复记录', async () => {
    const f = fixture({ FAKE_AGENT_ACP_LOAD: '1' }); const first = await f.runtime.run(f.opts);
    await f.runtime.reset('chat:a');
    assert.strictEqual(f.runtime.status('chat:a').sessionId, null);
    const next = await f.runtime.run(f.opts); assert.notStrictEqual(next.sessionId, first.sessionId);
    assert.strictEqual(next.resumed, false);
  });

  await check('主进程失败清理仅断开 ACP 连接并保留原生链接，显式重置仍能清除', async () => {
    const f = fixture({ FAKE_AGENT_ACP_LOAD: '1' });
    const first = await f.runtime.run(f.opts);
    const bytes = fs.readFileSync(f.runtime.file, 'utf8');
    const source = fs.readFileSync(path.join(__dirname, '../src/main-domains/window-lifecycle.js'), 'utf8');
    const block = source.match(/^        closeSessions: (async \(id, \{ operation \} = \{\}\) => \{[\s\S]+?^        \}),$/m);
    assert.ok(block);
    const closeSessions = vm.runInNewContext('(' + block[1] + ')', {mainCtx:{
      agentRuntime: f.runtime, sessionBotId: key => key.split(':')[1], codexHomeRuntime: null, superterminalManager: null,
    }});
    await closeSessions('a', { operation: 'cancel' });
    assert.strictEqual(f.runtime.status(f.opts.sessionKey).active, false);
    assert.strictEqual(fs.readFileSync(f.runtime.file, 'utf8'), bytes);
    const next = await f.runtime.run({ ...f.opts, prompt: 'explicit next turn after cleanup' });
    assert.strictEqual(next.sessionMode, 'loaded');
    assert.strictEqual(next.sessionId, first.sessionId);
    assert.strictEqual(f.events().filter(event => event.method === 'session/new').length, 1);
    assert.strictEqual(f.events().filter(event => event.method === 'session/load').length, 1);
    const draining = closeSessions('a', { operation: 'switch' });
    const reset = f.runtime.reset(f.opts.sessionKey);
    await Promise.all([draining, reset]);
    assert.strictEqual(f.runtime.status(f.opts.sessionKey).sessionId, null);
    assert.strictEqual(JSON.parse(fs.readFileSync(f.runtime.file, 'utf8')).sessions[f.opts.sessionKey], undefined);
  });

  await check('运行时：活动任务取消后释放队列并可恢复', async () => {
    const f = fixture({ FAKE_AGENT_DELAY: '300', FAKE_AGENT_ACP_LOAD: '1' });
    const controller = new AbortController();
    const work = f.runtime.run({ ...f.opts, signal: controller.signal });
    const rejected = assert.rejects(work, /已停止/);
    await new Promise((resolve) => setTimeout(resolve, 70)); controller.abort(); await rejected;
    const next = await f.runtime.run({ ...f.opts, env: { ...f.opts.env, FAKE_AGENT_DELAY: '0' } });
    assert.ok(next.text.includes('假智能体收到'));
  });

  await check('运行时：排队任务取消不影响前一轮且不会提交 prompt', async () => {
    const f = fixture({ FAKE_AGENT_DELAY: '150' });
    const first = f.runtime.run(f.opts); const controller = new AbortController();
    const second = f.runtime.run({ ...f.opts, prompt: 'must-not-submit', signal: controller.signal });
    controller.abort(); await assert.rejects(second, /已停止/); await first;
    await f.runtime.run({ ...f.opts, prompt: 'third' });
    assert.ok(!f.events().some((e) => e.method === 'session/prompt' && e.params.prompt[0].text === 'must-not-submit'));
  });

  await check('运行时：权限回调跨轮更新且默认拒绝', async () => {
    const f = fixture({ FAKE_AGENT_ACP_PERMISSION: '1' });
    const first = await f.runtime.run({ ...f.opts, onPermission: async () => ({ kind: 'reject_once' }) });
    const second = await f.runtime.run(f.opts);
    assert.ok(first.text.includes('misleading-allow-name'));
    assert.ok(second.text.includes('"outcome":"cancelled"'));
  });

  await check('运行时：复用ACP的权限回调取得本轮内部signal，reset能取消等待审批', async () => {
    const f = fixture({ FAKE_AGENT_ACP_PERMISSION: '1' });
    let firstSignal;
    await f.runtime.run({ ...f.opts, onPermission: (_params, operation) => {
      firstSignal = operation && operation.signal;
      return { kind: 'reject_once' };
    } });
    assert(firstSignal && typeof firstSignal.addEventListener === 'function');
    const controller = new AbortController();
    const entered = deferred();
    const work = f.runtime.run({ ...f.opts, prompt: 'wait-for-approval', signal: controller.signal,
      onPermission: (_params, operation) => {
        entered.resolve(operation);
        if (!operation || !operation.signal) return null;
        return new Promise(resolve => operation.signal.addEventListener('abort', () => resolve(null), { once: true }));
      } });
    const settled = work.then(value => ({ value }), error => ({ error }));
    const operation = await bounded(entered.promise);
    assert(operation && operation.signal);
    assert.notStrictEqual(operation.signal, firstSignal);
    assert.notStrictEqual(operation.signal, controller.signal);
    assert.strictEqual(operation.signal.aborted, false);
    await f.runtime.reset('chat:a');
    const outcome = await settled;
    assert(outcome.error && /已停止/.test(outcome.error.message));
    assert.strictEqual(operation.signal.aborted, true);
    assert.strictEqual(firstSignal.aborted, true, 'settled prior-turn approvals lose authority before the next turn');
    assert.strictEqual(f.runtime.status('chat:a').active, false);
  });

  await check('运行时：整体超时覆盖初始化阶段，关闭后不会卡住队列', async () => {
    const f = fixture({ FAKE_AGENT_ACP_HANG: 'initialize' });
    await assert.rejects(f.runtime.run({ ...f.opts, timeoutMs: 80 }), /超时/);
    const next = await f.runtime.run({ ...f.opts, env: { ...f.opts.env, FAKE_AGENT_ACP_HANG: '' } });
    assert.ok(next.text.includes('假智能体收到'));
  });

  await check('运行时：损坏的恢复记录明确降级并创建新会话', async () => {
    const f = fixture(); await f.runtime.closeAll();
    fs.writeFileSync(path.join(f.dir, 'agent-sessions.json'), '{broken');
    const runtime = new AgentRuntime({ dir: f.dir }); fixtures.push(runtime); const statuses = [];
    const next = await runtime.run({ ...f.opts, onStatus: (s) => statuses.push(s) });
    assert.strictEqual(next.sessionMode, 'new'); assert.ok(statuses.some((s) => s.includes('无法读取')));
  });

  await check('运行时：closeAll 终止活动请求并禁止新任务', async () => {
    const f = fixture({ FAKE_AGENT_DELAY: '5000' });
    const task = f.runtime.run(f.opts); const rejected = assert.rejects(task, /已停止|关闭/);
    await new Promise((resolve) => setTimeout(resolve, 60)); await f.runtime.closeAll(); await rejected;
    assert.strictEqual(f.runtime.sessions.size, 0);
    await assert.rejects(f.runtime.run(f.opts), /运行时已关闭/);
  });

  await check('运行时：活动 ACP 取消必须等待抗 SIGTERM 子进程退出再向调用方拒绝', async () => {
    const f = fixture({ FAKE_AGENT_DELAY: '5000', FAKE_AGENT_IGNORE_TERM: '1' });
    const pidFile = path.join(f.dir, 'resistant-acp.pid');
    const controller = new AbortController();
    let settled = false;
    const task = f.runtime.run({ ...f.opts, env: { ...f.opts.env, FAKE_AGENT_PID_FILE: pidFile }, signal: controller.signal }).finally(() => { settled = true; });
    const rejected = assert.rejects(task, /已停止/);
    const until = Date.now() + 3000;
    while (!f.events().some((e) => e.method === 'session/prompt')) {
      if (Date.now() > until) throw new Error('ACP prompt 未启动');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const pid = Number(fs.readFileSync(pidFile, 'utf8')); controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100)); assert.strictEqual(settled, false);
    await rejected;
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  });

  await check('运行时：openbot_mcp 跨轮次轮换 token 时保持 provider 一致并重载同一 ACP session (Omini A3)', async () => {
    const dir = path.join(root, String(++count)); fs.mkdirSync(dir);
    const clients = [];
    const loaded = [];
    class FakeMcpACP {
      constructor(opts) { this.options = opts; this.onUpdate = opts.onUpdate; clients.push(this); }
      async start() { this.started = true; }
      async initialize() { return { agentCapabilities: { loadSession: true } }; }
      async newSession() { return 'acp-mcp-sess-1'; }
      async loadSession(id) { loaded.push(id); return id; }
      async configureModel() {}
      async prompt() { this.onUpdate({ text: 'ok' }); return {}; }
      cancel() {}
      async close() { this.closed = true; }
    }
    const runtime = new AgentRuntime({ dir, AcpClient: FakeMcpACP }); fixtures.push(runtime);
    const makeOpts = (token, port) => ({
      sessionKey: 'acp-openbot-mcp',
      spec: { id: 'owned', name: 'owned', bin: process.execPath, acp: { args: [] } },
      transport: 'acp',
      prompt: 'turn',
      cwd: dir,
      mcpServers: [{
        name: 'openbot_mcp',
        command: process.execPath,
        args: ['/app/bin/openbot-mcp'],
        env: [
          { name: 'OPENBOT_USER_DATA', value: dir },
          { name: 'OPENBOT_DELEGATION_TOKEN', value: token },
        ],
      }],
      openbotMcpSessionIdentity: { capability: 'openbot-mcp-v1', spaceId: 'personal', threadId: 't1', token, port },
    });
    const turn1Opts = makeOpts('obdel_' + '1'.repeat(43), 10001);
    const first = await runtime.run(turn1Opts);
    const provider1 = runtime.status('acp-openbot-mcp').provider;

    // Simulate JSON serialization / structuredClone + rotated token & ephemeral port.
    const turn2Opts = structuredClone(JSON.parse(JSON.stringify(makeOpts('obdel_' + '2'.repeat(43), 20002))));
    const second = await runtime.run(turn2Opts);
    const provider2 = runtime.status('acp-openbot-mcp').provider;

    assert.strictEqual(provider2, provider1);
    assert.strictEqual(second.sessionId, first.sessionId);
    assert.strictEqual(second.sessionMode, 'loaded');
    assert.deepStrictEqual(loaded, [first.sessionId]);
    assert.strictEqual(clients.length, 2);
    assert.strictEqual(clients[0].closed, true);
    assert(clients[1].options.mcpServers[0].env.some(e => e.name === 'OPENBOT_DELEGATION_TOKEN' && e.value === 'obdel_' + '2'.repeat(43)));
  });

  await check('运行时：ACP 空回复保留 ACP_EMPTY_REPLY 不切模型重发，失效默认模型在派发前拒绝且显式模型可恢复', async () => {
    const dir = path.join(root, String(++count)); fs.mkdirSync(dir);
    const fakeKimi = path.join(dir, 'fake-kimi-empty.js');
    const callsLog = path.join(dir, 'calls.log');
    fs.writeFileSync(fakeKimi, `#!${process.execPath}
const readline = require('node:readline');
const fs = require('node:fs');
const rl = readline.createInterface({ input: process.stdin });
let currentModel = process.env.TEST_STALE_MODEL === '1' ? 'retired/old' : 'broken/default';
const opts = [{ value: 'kimi-code/kimi-for-coding', name: 'Kimi' }, { value: 'broken/default', name: 'Broken' }];
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'session/prompt' || msg.method === 'session/set_config_option') {
    fs.appendFileSync(${JSON.stringify(callsLog)}, msg.method + '\\n');
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses-k1', configOptions: [{ id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: currentModel, options: opts }] } }) + '\\n');
  } else if (msg.method === 'session/set_config_option') {
    currentModel = msg.params.value;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: currentModel, options: opts }] } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    if (currentModel === 'kimi-code/kimi-for-coding') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses-k1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'EXPLICIT_OK' } } } }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
  }
});
`, { mode: 0o755 });
    const runtime = new AgentRuntime({ dir }); fixtures.push(runtime);
    const kimiSpec = { id: 'kimi', name: 'Kimi', bin: fakeKimi, acp: { args: [] } };
    let dispatches = 0;
    await assert.rejects(
      runtime.run({ sessionKey: 'chat:kimi', spec: kimiSpec, bin: fakeKimi, transport: 'acp', prompt: 'hello', cwd: dir,
        env: { ...process.env, TEST_STALE_MODEL: '1' }, onDispatch: () => { dispatches++; } }),
      err => err.code === 'AGENT_MODEL_INVALID'
    );
    assert.strictEqual(dispatches, 0);
    assert.strictEqual(fs.existsSync(callsLog), false);

    await assert.rejects(
      runtime.run({ sessionKey: 'chat:kimi', spec: kimiSpec, bin: fakeKimi, transport: 'acp', prompt: 'hello', cwd: dir,
        env: process.env, onDispatch: () => { dispatches++; } }),
      err => err.code === 'ACP_EMPTY_REPLY' && err.outcomeUnknown === true && err.remediation?.category === 'outcome_unknown'
    );
    assert.strictEqual(dispatches, 1);
    assert.strictEqual(runtime.status('chat:kimi').active, false);
    assert.deepStrictEqual(fs.readFileSync(callsLog, 'utf8').trim().split('\n'), ['session/prompt']);

    const recovered = await runtime.run({ sessionKey: 'chat:kimi', spec: kimiSpec, bin: fakeKimi, transport: 'acp',
      model: 'kimi-code/kimi-for-coding', prompt: 'hello again', cwd: dir, env: process.env, onDispatch: () => { dispatches++; } });
    assert.strictEqual(recovered.text, 'EXPLICIT_OK');
    assert.strictEqual(dispatches, 2);
    assert.deepStrictEqual(fs.readFileSync(callsLog, 'utf8').trim().split('\n'), ['session/prompt', 'session/set_config_option', 'session/prompt']);
  });

  fs.rmSync(root, { recursive: true, force: true });
  return results;
}
module.exports = { run };
