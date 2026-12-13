/**
 * 异构智能体接入层测试。
 * 全部打本地的假智能体（test/fake-agent.js），不联网、不花 token。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');

const {
  CATALOG, detectAgents, getSpec, findBin, buildCliArgs, composePrompt, pickVersion,
  extractEventText, extractFinalText, readAcpUpdate, AcpClient, runAgent, shutdownAgents
} = require('../src/agents');

const FAKE = path.join(__dirname, 'fake-agent.js');
const NODE = process.execPath;

// Exercise the production App Server client through a local JSON-RPC child.
// Never resolve a user's installed Codex or read its login for these checks.
async function codexExchange(dir, model) {
  const { CodexAppServerClient } = require('../src/codex-app-server');
  const log = path.join(dir, 'app-server-' + (model ? 'pinned' : 'default') + '.jsonl');
  const launches = [];
  const client = new CodexAppServerClient({
    cwd: dir, requestTimeoutMs: 3000, timeoutMs: 5000,
    env: { HOME: dir, FAKE_LOG: log },
    spawn(bin, args, options) {
      launches.push({ bin, args });
      return require('child_process').spawn(NODE, [path.join(__dirname, 'fixtures/codex-app-server.cjs')], options);
    }
  });
  try {
    await client.attach(model ? { model, expectedModelProvider: 'openai' } : {});
    assert.strictEqual((await client.runTurn({ text: 'fixture' })).text, 'hello');
  } finally { await client.close(); }
  assert.deepStrictEqual(launches, [{ bin: 'codex', args: getSpec('codex').appserver.args }]);
  const requests = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  const params = method => {
    const matches = requests.filter(row => row.method === method);
    assert.strictEqual(matches.length, 1, method);
    return matches[0].params;
  };
  return { thread: params('thread/start'), turn: params('turn/start') };
}

/** 造一个临时目录，里面放一个可执行的 `fake-agent`（指向假智能体脚本） */
function makeFakeBin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grokbot-agent-'));
  const bin = path.join(dir, 'fake-agent');
  fs.writeFileSync(bin, '#!/bin/sh\nexec "' + NODE + '" "' + FAKE + '" "$@"\n', { mode: 0o755 });
  return { dir, bin };
}

// Exercise the real process/ACP lifecycle without an external executable.
function controlledChild(onInput = () => {}) {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.finished = false;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({ write(chunk, encoding, done) {
    try { onInput(chunk.toString(), child); done(); }
    catch (e) { done(e); }
  } });
  child.finish = (code = null, signal = 'SIGTERM') => {
    if (child.finished) return;
    child.finished = true;
    child.exitCode = code;
    child.signalCode = signal;
    child.stdout.end(); child.stderr.end();
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  child.kill = (signal) => { queueMicrotask(() => child.finish(null, signal)); return true; };
  return child;
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  const fake = makeFakeBin();
  const fakeSpec = {
    id: 'fake',
    name: '假智能体',
    vendor: 'test',
    bin: 'fake-agent',
    desc: '',
    cli: { args: ['exec', '--json', '-'], stdin: true },
    acp: { args: ['acp'] }
  };

  /* ---------------- 目录 ---------------- */
  await check('目录：id 唯一、每条都有 bin/name/至少一种传输', () => {
    const ids = CATALOG.map((c) => c.id);
    assert.strictEqual(new Set(ids).size, ids.length, 'id 有重复');
    CATALOG.forEach((c) => {
      assert.ok(c.id && c.name && c.bin, '缺字段：' + c.id);
      assert.ok(c.cli || c.acp || c.appserver, c.id + ' 没有可用传输');
    });
  });

  await check('目录：覆盖主流异构智能体（≥ 12 个）', () => {
    assert.ok(CATALOG.length >= 12, '只有 ' + CATALOG.length + ' 个');
    ['codex', 'claude', 'gemini', 'kimi', 'qwen', 'opencode', 'goose'].forEach((id) => {
      assert.ok(getSpec(id), '缺少 ' + id);
    });
  });

  await check('目录：声明 ACP 的必须给出启动参数', () => {
    CATALOG.filter((c) => c.acp).forEach((c) => {
      assert.ok(Array.isArray(c.acp.args) && c.acp.args.length, c.id + ' 的 acp.args 为空');
    });
  });

  /* ---------------- 探测 ---------------- */
  await check('探测：在指定 PATH 里找到可执行文件', () => {
    const p = findBin('fake-agent', fake.dir);
    assert.strictEqual(p, fake.bin);
    assert.strictEqual(findBin('definitely-not-here', fake.dir), '');
  });

  await check('探测：已安装/未安装 + 版本', async () => {
    const list = await detectAgents({
      pathEnv: fake.dir,
      catalog: [fakeSpec, { ...fakeSpec, id: 'nope', bin: 'nope-bin' }]
    });
    const ok = list.find((x) => x.id === 'fake');
    const no = list.find((x) => x.id === 'nope');
    assert.strictEqual(ok.installed, true);
    assert.strictEqual(ok.version, '1.2.3');
    assert.deepStrictEqual(ok.transports, { cli: true, acp: true });
    assert.strictEqual(no.installed, false);
    assert.strictEqual(no.version, '');
  });

  await check('版本：各种输出都能抠出纯版本号', () => {
    assert.strictEqual(pickVersion('codex-cli 0.149.0\n'), '0.149.0');
    assert.strictEqual(pickVersion('1.0.60 (01a8e1c591c0)'), '1.0.60');
    assert.strictEqual(pickVersion('v1.2.3'), '1.2.3');
    assert.strictEqual(pickVersion('没有版本号'), '');
    assert.strictEqual(pickVersion(''), '');
  });

  await check('探测：绝对路径版本子进程使用显式隔离环境且不修改父进程', async () => {
    const bin = path.join(fake.dir, 'environment-agent');
    const receipt = path.join(fake.dir, 'version-environment.json');
    const home = path.join(fake.dir, 'isolated-home');
    const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH };
    const expected = { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'),
      CODEX_SQLITE_HOME: path.join(home, '.codex'), PATH: fake.dir };
    fs.writeFileSync(bin, '#!' + NODE + '\n' +
      'const fs = require("fs");\n' +
      'fs.writeFileSync(' + JSON.stringify(receipt) + ', JSON.stringify(Object.fromEntries(' +
      JSON.stringify(Object.keys(expected)) + '.map(k => [k, process.env[k]]))));\n' +
      'console.log("environment-agent 2.3.4");\n', { mode: 0o755 });
    const list = await detectAgents({ pathEnv: path.join(fake.dir, 'missing-path'), env: expected,
      catalog: [{ ...fakeSpec, id: 'environment', bin }] });
    assert.strictEqual(list[0].version, '2.3.4');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')), expected);
    assert.deepStrictEqual({ HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH }, before);
  });

  await check('探测：版本拿不到也不影响「已安装」', async () => {
    const slow = path.join(fake.dir, 'slow-agent');
    fs.writeFileSync(slow, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    const list = await detectAgents({
      pathEnv: fake.dir,
      catalog: [{ ...fakeSpec, id: 'slow', bin: 'slow-agent' }],
      versionTimeout: 150
    });
    assert.strictEqual(list[0].installed, true);
    assert.strictEqual(list[0].version, '');
  });

  /* ---------------- 参数拼装 ---------------- */
  await check('参数：{prompt} 占位会被替换（非 stdin 型）', () => {
    const args = buildCliArgs({ cli: { args: ['-p', '{prompt}', '--json'], stdin: false } }, '你好');
    assert.deepStrictEqual(args, ['-p', '你好', '--json']);
  });

  await check('参数：stdin 型不把提示词塞进 argv（避免超长与转义问题）', () => {
    const args = buildCliArgs({ cli: { args: ['exec', '--json', '-'], stdin: true } }, '很长的提示词');
    assert.deepStrictEqual(args, ['exec', '--json', '-']);
  });

  /* ---------------- 事件解析 ---------------- */
  await check('解析：Codex item.completed', () => {
    assert.strictEqual(extractEventText({ type: 'item.completed', item: { type: 'agent_message', text: 'hi' } }), 'hi');
  });

  await check('解析：Codex 旧版 msg.agent_message', () => {
    assert.strictEqual(extractEventText({ msg: { type: 'agent_message', message: 'old' } }), 'old');
  });

  await check('解析：Claude assistant 整段', () => {
    assert.strictEqual(extractEventText({
      type: 'assistant',
      message: { content: [{ type: 'text', text: '你好' }, { type: 'tool_use' }] }
    }), '你好');
  });

  await check('解析：Claude stream_event 增量', () => {
    assert.strictEqual(extractEventText({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '你好' } }
    }), '你好');
  });

  await check('解析：ACP session/update（grok streaming-json 同形）', () => {
    assert.strictEqual(extractEventText({
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }
    }), 'hi');
  });

  await check('解析：无关事件不瞎猜', () => {
    assert.strictEqual(extractEventText({ type: 'turn.started' }), '');
    assert.strictEqual(extractEventText({ type: 'token_count', total: 10 }), '');
    assert.strictEqual(extractEventText(null), '');
  });

  await check('解析：result 只作兜底', () => {
    assert.strictEqual(extractFinalText({ type: 'result', result: '整段结果' }), '整段结果');
    assert.strictEqual(extractFinalText({ type: 'assistant' }), '');
  });

  await check('解析：ACP 工具调用会变成状态（不混进正文）', () => {
    const r = readAcpUpdate({ update: { sessionUpdate: 'tool_call', title: '跑测试' } });
    assert.strictEqual(r.text, '');
    assert.strictEqual(r.status, '跑测试');
    const t = readAcpUpdate({ update: { sessionUpdate: 'agent_thought_chunk', content: { text: '嗯' } } });
    assert.strictEqual(t.text, '');
    assert.strictEqual(t.status, '思考中…');
  });

  /* ---------------- 提示词组装 ---------------- */
  await check('提示词：人设 + 单轮 = 人设 + 用户话', () => {
    const p = composePrompt([
      { role: 'system', content: '你是巡场助手' },
      { role: 'user', content: '东门人多吗' }
    ]);
    assert.ok(p.startsWith('你是巡场助手'));
    assert.ok(p.includes('东门人多吗'));
  });

  await check('提示词：多轮压成上文 + 最后一句', () => {
    const p = composePrompt([
      { role: 'system', content: 'S' },
      { role: 'user', content: 'A' },
      { role: 'assistant', content: 'B' },
      { role: 'user', content: 'C' }
    ]);
    assert.ok(p.includes('用户：A') && p.includes('你：B') && p.includes('用户：C'));
    assert.ok(/直接回答用户最后这句话/.test(p));
  });

  await check('提示词：空输入不炸', () => {
    assert.strictEqual(composePrompt([]), '');
    assert.strictEqual(composePrompt(null), '');
  });

  /* ---------------- CLI 端到端（假智能体） ---------------- */
  await check('CLI：跑通并拿到流式文本', async () => {
    const chunks = [];
    const out = await runAgent({
      spec: fakeSpec,
      bin: fake.bin,
      pathEnv: fake.dir,
      transport: 'cli',
      prompt: '你好',
      onDelta: (t) => chunks.push(t),
      timeoutMs: 15000
    });
    assert.ok(out.text.includes('假智能体收到'), out.text);
    assert.strictEqual(out.transport, 'cli');
    assert.ok(chunks.length >= 3, '应该是增量吐出来的，实际 ' + chunks.length + ' 段');
    assert.strictEqual(out.text, chunks.join(''), '增量拼接要等于最终文本');
  });

  await check('CLI：result 兜底不会重复计入正文', async () => {
    const out = await runAgent({
      spec: fakeSpec, bin: fake.bin, pathEnv: fake.dir, transport: 'cli', prompt: 'x', timeoutMs: 15000
    });
    const first = out.text.indexOf('假智能体收到');
    assert.strictEqual(first, out.text.lastIndexOf('假智能体收到'), '同一段话只应出现一次');
  });

  await check('CLI：进程失败时把 stderr 带回来（不吞错）', async () => {
    let err = null;
    const old = process.env.FAKE_AGENT_FAIL;
    process.env.FAKE_AGENT_FAIL = '1';
    try {
      await runAgent({ spec: fakeSpec, bin: fake.bin, pathEnv: fake.dir, transport: 'cli', prompt: 'x', timeoutMs: 15000 });
    } catch (e) { err = e; }
    process.env.FAKE_AGENT_FAIL = old || '';
    assert.ok(err, '应该抛错');
    assert.ok(/code 1/.test(err.message), err.message);
  });

  await check('CLI：超时会杀掉进程并如实报错', async () => {
    const hang = path.join(fake.dir, 'hang-agent');
    fs.writeFileSync(hang, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    let err = null;
    try {
      await runAgent({
        spec: { ...fakeSpec, bin: 'hang-agent' },
        bin: hang, pathEnv: fake.dir, transport: 'cli', prompt: 'x', timeoutMs: 300
      });
    } catch (e) { err = e; }
    assert.ok(err && /超时/.test(err.message), err ? err.message : '没有报错');
  });

  /* ---------------- ACP 端到端（假 ACP 服务） ---------------- */
  await check('ACP：initialize → session/new → prompt 全链路', async () => {
    const updates = [];
    const client = new AcpClient({
      bin: fake.bin,
      args: ['acp'],
      cwd: fake.dir,
      onUpdate: (u) => { if (u.text) updates.push(u.text); }
    });
    await client.start();
    const init = await client.initialize();
    assert.strictEqual(init.protocolVersion, 1);
    const sid = await client.newSession(fake.dir);
    assert.ok(sid, '要拿到 sessionId');
    await client.prompt(sid, '你好', 15000);
    client.close();
    assert.ok(updates.join('').includes('假智能体收到'), updates.join(''));
  });

  await check('ACP：runAgent 包一层，走 ACP 也能增量返回', async () => {
    const chunks = [];
    const out = await runAgent({
      spec: fakeSpec, bin: fake.bin, pathEnv: fake.dir, transport: 'acp',
      prompt: '你好', onDelta: (t) => chunks.push(t), timeoutMs: 15000
    });
    assert.strictEqual(out.transport, 'acp');
    assert.ok(/ACP/.test(out.model), out.model);
    assert.ok(out.text.includes('假智能体收到'));
    assert.ok(chunks.length >= 3, '增量段数：' + chunks.length);
  });

  await check('ACP：启动、初始化及新会话等待期间执行权限失效，不发送下一请求', async () => {
    for (const gap of ['start', 'initialize', 'session/new']) {
      let available = true;
      const requests = [];
      const child = controlledChild((input, processChild) => {
        for (const line of input.trim().split('\n')) {
          const request = JSON.parse(line);
          if (!request.method) continue;
          requests.push(request.method);
          const result = request.method === 'initialize'
            ? { protocolVersion: 1, agentCapabilities: {} } : { sessionId: 'guarded-session' };
          setImmediate(() => {
            if (request.method === gap) available = false;
            processChild.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
          });
        }
      });
      try {
        await assert.rejects(runAgent({ spec: fakeSpec, bin: fake.bin, cwd: fake.dir,
          transport: 'acp', prompt: 'must-not-dispatch', timeoutMs: 5000,
          beforeExecute: () => {
            if (!available) throw Object.assign(new Error('host unavailable'), { code: 'HOST_IDENTITY_UNAVAILABLE' });
          },
          spawn: () => {
            setImmediate(() => { if (gap === 'start') available = false; child.emit('spawn'); });
            return child;
          } }), { code: 'HOST_IDENTITY_UNAVAILABLE' });
        assert.deepStrictEqual(requests, gap === 'start' ? [] : gap === 'initialize' ? ['initialize'] : ['initialize', 'session/new']);
        assert.strictEqual(child.finished, true, '拒绝后仍应清理已启动的 ACP 进程');
      } finally { child.finish(); await shutdownAgents(); }
    }
  });

  await check('执行：异步 thenable 检查被拒绝并消费，CLI 与 ACP 都不启动', async () => {
    let consumed = 0, spawned = 0;
    for (const transport of ['cli', 'acp']) {
      await assert.rejects(runAgent({ spec: fakeSpec, bin: fake.bin, prompt: 'must-not-run', transport,
        beforeExecute: () => ({ then(resolve, reject) { consumed++; reject(new Error('late authorization')); } }),
        spawn: () => { spawned++; throw new Error('must not spawn'); }
      }), { code: 'ASYNC_EXECUTION_GUARD' });
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(consumed, 2);
    assert.strictEqual(spawned, 0);
  });

  await check('ACP：没有 acp 配置的智能体要拒绝，而不是假装能用', async () => {
    let err = null;
    try {
      await runAgent({
        spec: { ...fakeSpec, acp: null }, bin: fake.bin, pathEnv: fake.dir, transport: 'acp', prompt: 'x'
      });
    } catch (e) { err = e; }
    assert.ok(err && /没有配置 ACP/.test(err.message), err ? err.message : '没有报错');
  });

  await check('执行：空提示词直接拒绝', async () => {
    let err = null;
    try {
      await runAgent({ spec: fakeSpec, bin: fake.bin, pathEnv: fake.dir, transport: 'cli', prompt: '   ' });
    } catch (e) { err = e; }
    assert.ok(err && /提示词是空的/.test(err.message));
  });

  await check('目录：Codex App Server 使用 workspace-write 沙箱，未启用权限绕过', async () => {
    const spec = getSpec('codex');
    assert.strictEqual(spec.cli, null);
    assert.strictEqual(spec.acp, null);
    const args = spec.appserver.args;
    assert.deepStrictEqual(args, ['app-server']);
    const { thread, turn } = await codexExchange(fake.dir);
    assert.strictEqual(thread.sandbox, 'workspace-write');
    assert.ok(!Object.hasOwn(thread, 'model'));
    assert.deepStrictEqual(turn.sandboxPolicy, { type: 'workspaceWrite', writableRoots: [fs.realpathSync(fake.dir)],
      networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true });
    for (const request of [thread, turn]) {
      assert.strictEqual(request.approvalPolicy, 'on-request');
      assert.strictEqual(request.approvalsReviewer, 'user');
    }
    assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.ok(!args.includes('--ignore-user-config'));
    CATALOG.filter((item) => !['codex', 'agy'].includes(item.id)).forEach((item) => assert.ok(item.desc.includes('权限由该 CLI 自身配置管理')));
    assert.ok(getSpec('agy').desc.includes('Antigravity 配置与 Bot Studio 审批'));
  });

  await check('目录：Claude 本体不会被误报为支持 --acp', () => {
    assert.strictEqual(getSpec('claude').acp, null);
    assert.ok(getSpec('claude').acpNote.includes('适配器'));
  });

  await check('目录：三档协议分级、ACP 首选、单一 App Server 旗舰及 legacy CLI 标记完整', () => {
    const acpIds = ['qwen', 'kimi', 'opencode', 'copilot', 'codebuddy', 'workbuddy', 'cline', 'hermes', 'openclaw', 'muse'];
    for (const id of acpIds) {
      const spec = getSpec(id);
      assert.strictEqual(spec.protocolTier, 'acp', id + ' protocolTier must be acp');
      assert.strictEqual(spec.defaultTransport || spec.preferredTransport, 'acp', id + ' preferredTransport must be acp');
    }
    const appServerSpecs = CATALOG.filter((item) => item.protocolTier === 'app-server');
    assert.deepStrictEqual(appServerSpecs.map((s) => s.id), ['codex']);
    assert.strictEqual(getSpec('codex').appServerFlagship, true);
    for (const id of ['goose', 'amp', 'aider']) {
      const spec = getSpec(id);
      assert.strictEqual(spec.protocolTier, 'cli');
      assert.strictEqual(spec.legacyCliFallback, true);
    }
    for (const item of CATALOG) {
      assert.ok(['acp', 'app-server', 'cli'].includes(item.protocolTier), item.id + ' missing protocolTier');
    }
  });

  await check('ACP：JSON-RPC id 0 的初始化响应可正确完成并清理请求', async () => {
    const client = new AcpClient({ bin: fake.bin, args: ['acp'] });
    try {
      await client.start();
      assert.strictEqual(client.seq, 0);
      await client.initialize();
      assert.strictEqual(client.pending.size, 0);
    } finally { await client.close(); }
  });

  await check('ACP：启动不存在的进程会失败并关闭客户端', async () => {
    const client = new AcpClient({ bin: path.join(fake.dir, 'missing') });
    await assert.rejects(client.start(), /起不来|启动/);
    assert.strictEqual(client.closed, true);
    assert.strictEqual(client.pending.size, 0);
    await client.close();
  });

  await check('ACP：超时立即清理所有 pending、timer 和进程', async () => {
    const client = new AcpClient({ bin: fake.bin, args: ['acp'], env: { ...process.env, FAKE_AGENT_ACP_HANG: 'initialize' } });
    try {
      await client.start();
      await assert.rejects(client.initialize(60), /超时/);
      assert.strictEqual(client.pending.size, 0);
      assert.strictEqual(client.closed, true);
    } finally { await client.close(); }
  });

  await check('ACP：进程中途退出会立刻拒绝等待请求', async () => {
    const client = new AcpClient({ bin: fake.bin, args: ['acp'], env: { ...process.env, FAKE_AGENT_ACP_EXIT: 'initialize' } });
    try {
      await client.start();
      await assert.rejects(client.initialize(5000), /进程退出/);
      assert.strictEqual(client.pending.size, 0);
    } finally { await client.close(); }
  });

  await check('ACP：无换行的超大输出会终止而不会无限增长缓冲', async () => {
    await assert.rejects(runAgent({ spec: fakeSpec, bin: fake.bin, transport: 'acp', prompt: 'x', maxBufferBytes: 100,
      env: { ...process.env, FAKE_AGENT_ACP_OVERFLOW: '1' }, timeoutMs: 5000 }), /缓冲|上限/);
  });

  await check('ACP：没有权限处理回调时默认 cancelled（服务端请求 id 0）', async () => {
    const out = await runAgent({ spec: fakeSpec, bin: fake.bin, transport: 'acp', prompt: 'x',
      env: { ...process.env, FAKE_AGENT_ACP_PERMISSION: '1', FAKE_AGENT_FAST: '1' }, timeoutMs: 5000 });
    assert.ok(out.text.includes('"outcome":"cancelled"'), out.text);
    assert.ok(!out.text.includes('"outcome":"selected"'));
  });

  await check('ACP：按真实 kind 选择拒绝项，不按 optionId 包含 allow 猜测', async () => {
    const out = await runAgent({ spec: fakeSpec, bin: fake.bin, transport: 'acp', prompt: 'x',
      onPermission: async () => ({ kind: 'reject_once' }),
      env: { ...process.env, FAKE_AGENT_ACP_PERMISSION: '1', FAKE_AGENT_FAST: '1' }, timeoutMs: 5000 });
    assert.ok(out.text.includes('"optionId":"misleading-allow-name"'), out.text);
  });

  await check('ACP：无效的权限选项默认 cancelled', async () => {
    const out = await runAgent({ spec: fakeSpec, bin: fake.bin, transport: 'acp', prompt: 'x', onPermission: async () => 'not-a-choice',
      env: { ...process.env, FAKE_AGENT_ACP_PERMISSION: '1', FAKE_AGENT_FAST: '1' }, timeoutMs: 5000 });
    assert.ok(out.text.includes('"outcome":"cancelled"'), out.text);
  });

  await check('ACP：read_text_file 支持行范围但拒绝父目录/符号链接越界/超大文件', async () => {
    const root = path.join(fake.dir, 'workspace');
    fs.mkdirSync(root);
    const inside = path.join(root, 'inside.txt');
    const outside = path.join(fake.dir, 'outside.txt');
    fs.writeFileSync(inside, 'one\ntwo\nthree\n');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(root, 'escape.txt'));
    const client = new AcpClient({ bin: fake.bin, args: ['acp'], cwd: root, maxFileBytes: 30 });
    assert.strictEqual(client.readTextFile({ path: inside, line: 2, limit: 1 }), 'two\n');
    assert.throws(() => client.readTextFile({ path: outside }), /超出工作目录/);
    assert.throws(() => client.readTextFile({ path: path.join(root, 'escape.txt') }), /超出工作目录/);
    assert.throws(() => client.readTextFile({ path: '../outside.txt' }), /绝对路径/);
    assert.throws(() => client.readTextFile({ path: inside, line: 0 }), /范围无效/);
    fs.writeFileSync(inside, 'x'.repeat(31));
    assert.throws(() => client.readTextFile({ path: inside }), /读取上限/);
  });

  await check('ACP：文件请求走协议，拒绝越界且不泄露内容', async () => {
    const out = await runAgent({ spec: fakeSpec, bin: fake.bin, transport: 'acp', prompt: 'x', cwd: path.join(fake.dir, 'workspace'),
      env: { ...process.env, FAKE_AGENT_ACP_READ: path.join(fake.dir, 'outside.txt'), FAKE_AGENT_FAST: '1' }, timeoutMs: 5000 });
    assert.ok(out.text.includes('超出工作目录'), out.text);
    assert.ok(!out.text.includes('secret'));
  });

  await check('CLI：有部分输出后以非零退出仍然是失败', async () => {
    await assert.rejects(runAgent({ spec: fakeSpec, bin: fake.bin, transport: 'cli', prompt: 'x',
      env: { ...process.env, FAKE_AGENT_FAIL: '1', FAKE_AGENT_PARTIAL_FAIL: '1' }, timeoutMs: 5000 }), /code 1/);
  });

  await check('执行：已取消的信号不会启动 CLI 或 ACP', async () => {
    const controller = new AbortController(); controller.abort();
    for (const transport of ['cli', 'acp']) await assert.rejects(runAgent({ spec: fakeSpec, bin: fake.bin, transport, prompt: 'x', signal: controller.signal }), /已停止/);
  });

  await check('ACP：取消正在等待的权限请求会返回 cancelled 并清理等待', async () => {
    const client = new AcpClient({ bin: fake.bin, args: ['acp'], onPermission: () => new Promise(() => {}),
      env: { ...process.env, FAKE_AGENT_ACP_PERMISSION: '1' } });
    try {
      await client.start(); await client.initialize();
      const sessionId = await client.newSession(fake.dir);
      const prompt = client.prompt(sessionId, 'x', 5000);
      await new Promise((resolve) => { const poll = () => client.permissions.size ? resolve() : setTimeout(poll, 5); poll(); });
      client.cancel(sessionId);
      assert.strictEqual(client.permissions.size, 0);
      const rejected = assert.rejects(prompt, /已停止/);
      await client.close(new Error('已停止'));
      await rejected;
      assert.strictEqual(client.pending.size, 0);
    } finally { await client.close(); }
  });

  const waitFor = async (predicate, timeout = 4000) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeout) throw new Error('waitFor 超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch (e) { return false; } };

  await check('CLI：等待旧进程清理期间执行权限失效，不启动新进程', async () => {
    const cwd = fs.mkdtempSync(path.join(fake.dir, 'cleanup-guard-'));
    const child = controlledChild();
    child.kill = () => true; // A failed cleanup must block a replacement run.
    try {
      await assert.rejects(runAgent({ spec: fakeSpec, bin: fake.bin, cwd, prompt: 'first',
        spawn: () => child, timeoutMs: 10, killGraceMs: 1 }), { code: 'AGENT_CLEANUP_FAILED' });
      let cleanupStarted;
      const cleaning = new Promise((resolve) => { cleanupStarted = resolve; });
      child.kill = () => { cleanupStarted(); return true; };
      let available = true, spawned = 0;
      const next = runAgent({ spec: fakeSpec, bin: fake.bin, cwd, prompt: 'must-not-run', timeoutMs: 5000,
        beforeExecute: () => {
          if (!available) throw Object.assign(new Error('host unavailable'), { code: 'HOST_IDENTITY_UNAVAILABLE' });
        },
        spawn: () => { spawned++; throw new Error('must not spawn'); }
      });
      const rejected = assert.rejects(next, { code: 'HOST_IDENTITY_UNAVAILABLE' });
      await cleaning;
      available = false;
      child.finish();
      await rejected;
      assert.strictEqual(spawned, 0);
    } finally { child.finish(); await shutdownAgents(); }
  });

  await check('CLI：TaskBoard parallel=1 取消后等待真实抗 SIGTERM 进程退出才运行下一任务', async () => {
    const { TaskBoard, newTask } = require('../src/tasks');
    const pidFile = path.join(fake.dir, 'resistant.pid');
    let oldPid;
    const board = new TaskBoard({ limits: { parallel: 1 }, runner: (task, ctx) => runAgent({ spec: fakeSpec, bin: fake.bin, transport: 'cli', prompt: task.prompt, cwd: fake.dir, signal: ctx.signal,
      env: task.prompt === 'first' ? { ...process.env, FAKE_AGENT_IGNORE_TERM: '1', FAKE_AGENT_HANG_LIVE: '1', FAKE_AGENT_PID_FILE: pidFile }
        : { ...process.env, FAKE_AGENT_PROBE_PID: String(oldPid) }, timeoutMs: 5000 }) });
    try {
      const first = newTask({ botId: 'same', prompt: 'first', cwd: fake.dir });
      const second = newTask({ botId: 'same', prompt: 'second', cwd: fake.dir });
      board.enqueue(first); board.enqueue(second);
      await waitFor(() => fs.existsSync(pidFile)); oldPid = Number(fs.readFileSync(pidFile, 'utf8'));
      assert.ok(alive(oldPid)); board.cancel(first.id);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.strictEqual(second.status, 'queued');
      assert.strictEqual(board.live.size, 1);
      await waitFor(() => second.status === 'done' || second.status === 'failed');
      assert.strictEqual(second.output, 'old-process-ended', second.error || second.output);
      assert.strictEqual(alive(oldPid), false);
    } finally { await shutdownAgents(); }
  });

  await check('CLI：取消结算前同时终止同组的抗 SIGTERM 后代进程', async () => {
    const pidFile = path.join(fake.dir, 'parent.pid'); const descendantFile = path.join(fake.dir, 'descendant.pid');
    const controller = new AbortController();
    const task = runAgent({ spec: fakeSpec, bin: fake.bin, prompt: 'x', signal: controller.signal,
      env: { ...process.env, FAKE_AGENT_IGNORE_TERM: '1', FAKE_AGENT_HANG_LIVE: '1', FAKE_AGENT_PID_FILE: pidFile, FAKE_AGENT_CHILD_PID_FILE: descendantFile }, timeoutMs: 5000 });
    const rejected = assert.rejects(task, /已停止/);
    try {
      await waitFor(() => fs.existsSync(pidFile) && fs.existsSync(descendantFile));
      const parentPid = Number(fs.readFileSync(pidFile, 'utf8')); const descendantPid = Number(fs.readFileSync(descendantFile, 'utf8'));
      controller.abort(); await rejected;
      assert.strictEqual(alive(parentPid), false); assert.strictEqual(alive(descendantPid), false);
    } finally { await shutdownAgents(); }
  });

  await check('CLI：JSONL 明确错误优先于 fallback warning，凭据脱敏且不作为正文', async () => {
    const chunks = [];
    const detail = 'Connection failed: Bearer private-bearer-value api_key=private-api-key token endpoint';
    let error;
    try { await runAgent({ spec: fakeSpec, bin: fake.bin, prompt: 'PRIVATE_PROMPT', onDelta: (text) => chunks.push(text),
      env: { ...process.env, FAKE_AGENT_JSON_ERROR: detail, FAKE_AGENT_FINAL_ERROR: 'generic last failure' }, timeoutMs: 5000 }); } catch (e) { error = e; }
    assert.ok(error && error.message.includes('Connection failed'), error && error.message);
    assert.ok(!error.message.includes('private-bearer-value') && !error.message.includes('private-api-key'));
    assert.ok(!error.message.includes('PRIVATE_PROMPT'));
    assert.deepStrictEqual(chunks, []);
  });

  await check('CLI：exit 0 的 turn.failed 仍失败，即使已有部分输出', async () => {
    for (const error of [{ message: 'rate limit' }, {}]) {
      const source = 'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"partial"}}));console.log(JSON.stringify({type:"turn.failed",error:' + JSON.stringify(error) + '}));';
      await assert.rejects(runAgent({ spec: { ...fakeSpec, bin: NODE, cli: { args: ['-e', source], stdin: false } }, bin: NODE, prompt: 'x', timeoutMs: 5000 }), /rate limit|报告执行失败/);
    }
  });

  await check('CLI：Claude result is_error 不会被当作成功回复', async () => {
    const source = 'console.log(JSON.stringify({type:"result",is_error:true,result:"rate limit"}));';
    const chunks = [];
    await assert.rejects(runAgent({ spec: { ...fakeSpec, bin: NODE, cli: { args: ['-e', source], stdin: false } }, bin: NODE, prompt: 'x', onDelta: (text) => chunks.push(text) }), /rate limit/);
    assert.deepStrictEqual(chunks, []);
  });

  await check('CLI：结构化错误缺失说明时仍拒绝之前的部分输出', async () => {
    for (const terminal of [{ type: 'result', is_error: true }, { type: 'error' }]) {
      const source = 'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"partial"}}));' +
        'console.log(' + JSON.stringify(JSON.stringify(terminal)) + ');';
      await assert.rejects(runAgent({ spec: { ...fakeSpec, bin: NODE, cli: { args: ['-e', source], stdin: false } },
        bin: NODE, prompt: 'x', timeoutMs: 5000 }), /报告执行失败/);
    }
  });

  await check('Codex 旧 CLI 入口拒绝启动，固定模型仅经 App Server 提交，不修改其它 CLI', async () => {
    let captured;
    const spawn = (...args) => { captured = args[1]; return require('child_process').spawn(...args); };
    for (const model of ['provider/gpt-5.6-sol', ' ', undefined]) {
      await assert.rejects(runAgent({ spec: { ...fakeSpec, id: 'codex' }, bin: fake.bin, prompt: 'x', model, spawn }),
        { code: 'CODEX_APPSERVER_REQUIRED', outcomeUnknown: false });
    }
    assert.strictEqual(captured, undefined);
    const { thread } = await codexExchange(fake.dir, 'verified-model');
    assert.strictEqual(thread.model, 'verified-model');
    await runAgent({ spec: fakeSpec, bin: fake.bin, prompt: 'x', model: 'ignored for this CLI', spawn, timeoutMs: 5000 });
    assert.ok(!captured.includes('--model'));
    const { CodexAppServerClient } = require('../src/codex-app-server');
    for (const model of [' ', '--dangerous', 'name; touch /tmp/nope', 'a'.repeat(121), 123]) {
      const client = new CodexAppServerClient({ cwd: fake.dir, spawn() { throw new Error('unexpected launch'); } });
      try { await assert.rejects(client.attach({ model }), { code: 'CODEX_MODEL_INVALID' }); }
      finally { await client.close(); }
    }
  });

  await check('执行：shutdownAgents 等待 CLI、ACP 及其进程组真实终止', async () => {
    const cliPidFile = path.join(fake.dir, 'shutdown-cli.pid'); const acpPidFile = path.join(fake.dir, 'shutdown-acp.pid');
    const cli = runAgent({ spec: fakeSpec, bin: fake.bin, prompt: 'x',
      env: { ...process.env, FAKE_AGENT_IGNORE_TERM: '1', FAKE_AGENT_HANG_LIVE: '1', FAKE_AGENT_PID_FILE: cliPidFile }, timeoutMs: 5000 });
    const rejected = assert.rejects(cli, /服务正在关闭/);
    const client = new AcpClient({ bin: fake.bin, args: ['acp'], env: { ...process.env, FAKE_AGENT_IGNORE_TERM: '1', FAKE_AGENT_PID_FILE: acpPidFile } });
    try {
      await client.start(); await client.initialize();
      // writeFileSync creates the file before writing its PID. Existence alone
      // can observe an empty file; Number('') is 0 (the caller's process group).
      const readReadyPid = (file) => {
        try {
          const text = fs.readFileSync(file, 'utf8');
          const pid = Number(text);
          return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(pid) && pid > 0 ? pid : null;
        } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      };
      let cliPid, acpPid;
      await waitFor(() => {
        cliPid = readReadyPid(cliPidFile); acpPid = readReadyPid(acpPidFile);
        return cliPid !== null && acpPid !== null;
      });
      assert.ok(cliPid > 0 && acpPid > 0, 'shutdown targets must be real positive PIDs');
      await shutdownAgents(); await rejected;
      assert.strictEqual(client.closed, true);
      assert.strictEqual(alive(cliPid), false, 'CLI process ' + cliPid + ' must terminate before shutdown resolves');
      assert.strictEqual(alive(acpPid), false, 'ACP process ' + acpPid + ' must terminate before shutdown resolves');
    } finally { await shutdownAgents(); }
  });

  try { fs.rmSync(fake.dir, { recursive: true, force: true }); } catch (e) {}
  return results;
}

module.exports = { run };
