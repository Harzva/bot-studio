'use strict';

// These are protocol-only child processes. No installed CLI, account, external
// model, browser or network service participates in this adapter verification.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AcpClient, runAgent, normalizeMcpServers } = require('../src/agents');
const { AgentRuntime } = require('../src/agent-runtime');

const FAKE = path.join(__dirname, 'fake-agent.js');
const fakeSpec = id => ({ id, name: 'Owned fixture', bin: process.execPath,
  cli: { args: [FAKE, 'exec', '--json', '-'], stdin: true }, acp: { args: [FAKE, 'acp'] } });
const bridge = (secret = 'owned-test-lease-A') => [{ name: 'openbot_browser', command: process.execPath,
  args: ['/owned/bridge with space.cjs', 'unicode-中文-😀', 'quote"slash\\\nline', '$(touch /must-not-execute)'],
  env: [{ name: 'OPENBOT_BRIDGE_LEASE', value: secret }, { name: 'OPENBOT_BRIDGE_URL', value: 'http://127.0.0.1:12345/' }] }];

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mcp-adapter-'));
  const log = path.join(dir, 'fixture-protocol.jsonl');
  const runtimes = [];
  t.after(async () => {
    await Promise.all(runtimes.map(runtime => runtime.closeAll()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, log, events: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [],
    options: { cwd: dir, prompt: 'owned protocol fixture', timeoutMs: 5000,
      env: { PATH: process.env.PATH || '', FAKE_AGENT_FAST: '1', FAKE_AGENT_LOG: log } },
    runtime() { const runtime = new AgentRuntime({ dir }); runtimes.push(runtime); return runtime; } };
}

test('Codex bridge configuration is per-invocation TOML argv, preserving literal values', async t => {
  const f = fixture(t), servers = bridge();
  const result = await runAgent({ ...f.options, spec: fakeSpec('codex'), mcpServers: servers });
  assert.match(result.text, /假智能体收到/);
  const argv = f.events()[0].argv;
  assert.deepEqual(argv.slice(0, 3), ['exec', '--json', '-']);
  assert.equal(argv.at(-2), '-c');
  assert.equal(argv.at(-1), 'mcp_servers.openbot_browser={command=' + JSON.stringify(process.execPath) +
    ',args=["/owned/bridge with space.cjs","unicode-中文-😀","quote\\\"slash\\\\\\nline","$(touch /must-not-execute)"],' +
    'env={"OPENBOT_BRIDGE_LEASE"="owned-test-lease-A","OPENBOT_BRIDGE_URL"="http://127.0.0.1:12345/"}}');
  assert.deepEqual(servers, bridge(), 'caller configuration is not mutated');
  assert.deepEqual(fs.readdirSync(f.dir), ['fixture-protocol.jsonl'], 'no global or temporary MCP config file is created');
});

test('Claude receives JSON MCP configuration without bypassing provider permission policy', async t => {
  const f = fixture(t), servers = bridge();
  await runAgent({ ...f.options, spec: fakeSpec('claude'), mcpServers: servers });
  const argv = f.events()[0].argv;
  const config = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]);
  assert.deepEqual(config, { mcpServers: { openbot_browser: { type: 'stdio', command: process.execPath,
    args: servers[0].args, env: Object.fromEntries(servers[0].env.map(entry => [entry.name, entry.value])) } } });
  assert(!argv.some(value => /bypass|dangerously|skip-permissions|permission-mode/.test(value)));
  assert.deepEqual(fs.readdirSync(f.dir), ['fixture-protocol.jsonl']);
});

test('ordinary CLI invocations preserve their original argv and accept explicit empty tools', async t => {
  const f = fixture(t);
  for (const id of ['codex', 'claude', 'pi']) {
    await runAgent({ ...f.options, spec: fakeSpec(id) });
    await runAgent({ ...f.options, spec: fakeSpec(id), mcpServers: [] });
  }
  for (const event of f.events()) assert.deepEqual(event.argv, ['exec', '--json', '-']);
});

test('unsupported adapters and invalid bridge configurations fail before spawning a process', async t => {
  const f = fixture(t);
  const spawn = () => { assert.fail('invalid configuration must not spawn'); };
  for (const id of ['pi', 'kimi', 'gemini', 'unregistered']) {
    await assert.rejects(runAgent({ ...f.options, spec: fakeSpec(id), mcpServers: bridge(), spawn }), { code: 'AGENT_MCP_UNSUPPORTED' });
  }
  const invalid = [null, {}, new Array(1), [{ ...bridge()[0], name: 'injected.other' }], bridge().concat(bridge()),
    [{ ...bridge()[0], command: 'node' }], [{ ...bridge()[0], url: 'https://external.invalid' }],
    [{ ...bridge()[0], args: new Array(1) }], [{ ...bridge()[0], env: new Array(1) }],
    [{ ...bridge()[0], args: ['bad\0arg'] }], [{ ...bridge()[0], args: ['bad\ud800arg'] }],
    [{ ...bridge()[0], env: { SECRET: 'not-acp-shape' } }],
    [{ ...bridge()[0], env: [{ name: 'DUPLICATE', value: 'a' }, { name: 'DUPLICATE', value: 'b' }] }],
    [{ ...bridge()[0], env: [{ name: 'bad.name', value: 'secret' }] }],
    [{ ...bridge()[0], env: [{ name: 'SECRET', value: 'secret', extra: true }] }]];
  for (const mcpServers of invalid) {
    await assert.rejects(runAgent({ ...f.options, spec: fakeSpec('codex'), mcpServers, spawn }), { code: 'BAD_AGENT_MCP_CONFIG' });
  }
  assert.deepEqual(f.events(), []);
});

test('ACP new and load receive the bridge and only a digest enters the persistent index', async t => {
  const f = fixture(t);
  const opts = { ...f.options, spec: fakeSpec('opencode'), sessionKey: 'owned:bridge', transport: 'acp', mcpServers: bridge(),
    env: { ...f.options.env, FAKE_AGENT_ACP_LOAD: '1' } };
  const firstRuntime = f.runtime();
  const first = await firstRuntime.run(opts);
  await firstRuntime.closeAll();
  const second = await f.runtime().run({ ...opts, prompt: 'next fixture turn' });
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.sessionMode, 'loaded');
  for (const method of ['session/new', 'session/load']) {
    const calls = f.events().filter(event => event.method === method);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].params.mcpServers, normalizeMcpServers(opts.mcpServers));
  }
  const raw = fs.readFileSync(path.join(f.dir, 'agent-sessions.json'), 'utf8');
  for (const privateText of ['owned-test-lease-A', 'OPENBOT_BRIDGE', 'mcpServers', '/owned/bridge']) assert(!raw.includes(privateText));
  const record = JSON.parse(raw).sessions['owned:bridge'];
  assert.deepEqual(Object.keys(record).sort(), ['cwd', 'provider', 'sessionId']);
  assert.match(record.provider, /^[a-f0-9]{64}$/);
});

test('changed, removed, or newly enabled tools create independent ACP sessions', async t => {
  const f = fixture(t), runtime = f.runtime();
  const opts = { ...f.options, spec: fakeSpec('opencode'), sessionKey: 'owned:bridge', transport: 'acp', mcpServers: bridge() };
  const first = await runtime.run(opts);
  const same = await runtime.run({ ...opts, mcpServers: [{ ...bridge()[0], env: [...bridge()[0].env].reverse() }] });
  assert.equal(same.sessionId, first.sessionId, 'env ordering is not a different configuration');
  const changed = await runtime.run({ ...opts, mcpServers: bridge('owned-test-lease-B') });
  const removed = await runtime.run({ ...opts, mcpServers: [] });
  const added = await runtime.run(opts);
  assert.equal(new Set([first.sessionId, changed.sessionId, removed.sessionId, added.sessionId]).size, 4);
  assert.equal(f.events().filter(event => event.method === 'session/new').length, 4);
});

test('queued turns capture the trusted bridge configuration before callers can mutate it', async t => {
  const f = fixture(t), seen = [];
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const runtime = new AgentRuntime({ dir: f.dir, runAgent: async opts => {
    seen.push(opts.mcpServers);
    if (seen.length === 1) { entered(); await gate; }
    return { text: 'owned fixture' };
  } });
  t.after(() => runtime.closeAll());
  const base = { ...f.options, spec: fakeSpec('codex'), sessionKey: 'owned:queued', mcpServers: bridge() };
  const first = runtime.run(base);
  await started;
  const second = runtime.run(base);
  base.mcpServers[0].env[0].value = 'mutated-after-queue';
  base.mcpServers[0].args.push('late-untrusted-value');
  release();
  await Promise.all([first, second]);
  assert.deepEqual(seen, [normalizeMcpServers(bridge()), normalizeMcpServers(bridge())]);
});

test('one-shot ACP also injects the bridge and CLI protocol failures redact lease values', async t => {
  const f = fixture(t);
  await runAgent({ ...f.options, spec: fakeSpec('opencode'), transport: 'acp', mcpServers: bridge() });
  assert.deepEqual(f.events().find(event => event.method === 'session/new').params.mcpServers, normalizeMcpServers(bridge()));
  await assert.rejects(runAgent({ ...f.options, spec: fakeSpec('claude'), mcpServers: bridge(),
    env: { ...f.options.env, FAKE_AGENT_JSON_ERROR: 'bridge failed owned-test-lease-A' } }), error => {
    assert(!error.message.includes('owned-test-lease-A'));
    assert.match(error.message, /\[REDACTED\]/);
    return true;
  });
});

test('ACP protocol errors redact a bridge lease before exposing the failure', async t => {
  const f = fixture(t);
  const source = `const rl=require('readline').createInterface({input:process.stdin});
    rl.on('line',line=>{const m=JSON.parse(line);let reply;
      if(m.method==='initialize')reply={result:{protocolVersion:1,agentCapabilities:{}}};
      else reply={error:{code:-32000,message:'fixture rejects '+m.params.mcpServers[0].env.find(e=>e.name==='OPENBOT_BRIDGE_LEASE').value}};
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,...reply})+'\\n');});`;
  const client = new AcpClient({ bin: process.execPath, args: ['-e', source], cwd: f.dir, mcpServers: bridge() });
  t.after(() => client.close());
  await client.start(); await client.initialize();
  await assert.rejects(client.newSession(f.dir), error => {
    assert(!error.message.includes('owned-test-lease-A'));
    assert.match(error.message, /fixture rejects \[REDACTED\]/);
    return true;
  });
});

test('ordinary ACP can load an index created with the original provider fingerprint schema', async t => {
  const f = fixture(t), spec = fakeSpec('opencode');
  const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
  const cwd = fs.realpathSync(f.dir);
  const provider = require('node:crypto').createHash('sha256').update(JSON.stringify(stable({ spec, bin: process.execPath, transport: 'acp', cwd }))).digest('hex');
  fs.writeFileSync(path.join(f.dir, 'agent-sessions.json'), JSON.stringify({ version: 1,
    sessions: { 'owned:ordinary': { provider, cwd, sessionId: 'owned-existing-session' } } }));
  const result = await f.runtime().run({ ...f.options, spec, transport: 'acp', sessionKey: 'owned:ordinary', mcpServers: [],
    env: { ...f.options.env, FAKE_AGENT_ACP_LOAD: '1' } });
  assert.equal(result.sessionId, 'owned-existing-session');
  assert.equal(result.sessionMode, 'loaded');
  assert.equal(f.events().filter(event => event.method === 'session/new').length, 0);
  assert.deepEqual(f.events().find(event => event.method === 'session/load').params.mcpServers, []);
});
