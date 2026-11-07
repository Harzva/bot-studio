'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const agents = require('../src/agents');
const { ExecutorCatalog } = require('../src/executor-catalog');

const names = ['openbot_settings', 'app_observation', 'android_phone', 'openbot_computer'];
const servers = () => names.map(name => ({ name, command: process.execPath, args: ['/owned/' + name],
  env: [{ name: 'OWNED_BRIDGE', value: 'literal-中文-"-$()-' + name }] }));

test('all four trusted native MCP bridges compose without weakening their exact validation', () => {
  const input = servers(), normalized = agents.normalizeMcpServers(input);
  assert.deepEqual(normalized, input);
  normalized[0].args.push('copy'); assert.equal(input[0].args.length, 1);
  for (const invalid of [input.concat({ ...input[0], name: 'openbot_browser' }), input.concat(input[0]),
    input.map((server, i) => i ? server : { ...server, name: 'desktop_plugin' }),
    input.map((server, i) => i ? server : { ...server, args: ['bad\ud800'] }),
    input.map((server, i) => i ? server : { ...server, command: 'relative-node' }),
    [{ ...input[0], name: 'openbot_browser' }, input[1]]]) {
    assert.throws(() => agents.normalizeMcpServers(invalid), { code: 'BAD_AGENT_MCP_CONFIG' });
  }
});

for (const strategy of ['codex-cli', 'claude-cli']) test('admitted custom ' + strategy + ' maps the real CLI argv and catalog consistently', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-custom-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec = agents.registerAdapter({ schema: 'openbot.agent-adapter', version: 1,
    id: 'owned-' + strategy, name: 'Owned MCP fixture', command: 'owned-fixture',
    transports: { cli: { args: ['exec', '--json', '-'], prompt: 'stdin', output: 'events' } }, capabilities: { mcp: strategy } });
  const catalog = new ExecutorCatalog();
  assert.equal(catalog.describe('agent:' + spec.id).capabilities.mcp, strategy);
  assert.equal(agents.agentMcpStrategy(spec, 'cli'), strategy);
  assert.equal(agents.agentMcpStrategy(spec, 'acp'), 'none');
  const mcpServers = agents.normalizeMcpServers(servers().slice(0, 3));
  let argv;
  const out = await agents.runAgent({ spec, bin: process.execPath, cwd: dir, prompt: 'owned task', mcpServers,
    env: { PATH: process.env.PATH || '', FAKE_AGENT_FAST: '1' },
    spawn: (bin, args, options) => { argv = [...args]; return spawn(bin, [path.join(__dirname, 'fake-agent.js'), ...args], options); } });
  assert.match(out.text, /假智能体收到/);
  assert.deepEqual(argv.slice(0, 3), ['exec', '--json', '-']);
  if (strategy === 'codex-cli') {
    assert.equal(argv.length, 9);
    for (const server of mcpServers) {
      assert(argv.includes('mcp_servers.' + server.name + '={command=' + JSON.stringify(server.command) +
        ',args=[' + server.args.map(JSON.stringify).join(',') + '],env={"OWNED_BRIDGE"=' + JSON.stringify(server.env[0].value) + '}}'));
    }
  } else {
    assert.equal(argv[3], '--mcp-config');
    assert.deepEqual(JSON.parse(argv[4]), { mcpServers: Object.fromEntries(mcpServers.map(server => [server.name,
      { type: 'stdio', command: server.command, args: server.args, env: { OWNED_BRIDGE: server.env[0].value } }])) });
  }
  assert(!argv.some(value => /bypass|dangerously|skip-permissions/.test(value)));
});

test('strategy selection retains native CLI defaults and rejects unsupported injection', () => {
  assert.equal(agents.agentMcpStrategy(agents.getSpec('codex'), 'appserver'), 'codex-cli');
  assert.equal(agents.agentMcpStrategy(agents.getSpec('pi'), 'appserver'), 'none');
  for (const [id, strategy] of [['codex', 'codex-cli'], ['claude', 'claude-cli'], ['pi', 'none'], ['kimi', 'none']]) {
    assert.equal(agents.agentMcpStrategy(agents.getSpec(id), 'cli'), strategy);
  }
  const spec = { id: 'unknown', cli: { args: [] }, adapter: { capabilities: { mcp: 'acp' } } };
  assert.equal(agents.agentMcpStrategy(spec, 'cli'), 'none');
  assert.throws(() => agents.appendMcpArgs([], spec, agents.normalizeMcpServers(servers().slice(0, 1))), { code: 'AGENT_MCP_UNSUPPORTED' });
});

async function piEvents(t, frames) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-pi-protocol-'))), script = path.join(cwd, 'pi-fixture.cjs');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(script, 'process.stdin.resume();process.stdin.on("end",()=>{for(const event of ' + JSON.stringify(frames) + ')console.log(JSON.stringify(event));});');
  return agents.runAgent({ spec: { id: 'pi', name: 'Owned Pi fixture', bin: process.execPath, cli: { args: [script], stdin: true } },
    cwd, prompt: 'PRIVATE_PROMPT_SENTINEL', timeoutMs: 3000 });
}

test('Pi native JSON model errors reject even with partial text and zero process exit, preserving bounded redacted detail', async t => {
  for (const type of ['message_end', 'turn_end', 'agent_end']) {
    const message = { role: 'assistant', content: [], stopReason: 'error', errorMessage: '404 unknown model · Bearer OWNED_SECRET_123456 · PRIVATE_PROMPT_SENTINEL' };
    await assert.rejects(piEvents(t, [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'partial' } },
      { type, ...(type === 'agent_end' ? { messages: [message] } : { message }) }]), error => {
      assert.equal(error.code, 'PI_MODEL_ERROR'); assert.match(error.message, /404 unknown model/);
      assert(!error.message.includes('OWNED_SECRET_123456')); assert(!error.message.includes('PRIVATE_PROMPT_SENTINEL')); return true;
    });
  }
});

test('Pi native JSON text deltas/final fallback render once and interrupted messages remain failures', async t => {
  const message = { role: 'assistant', content: [{ type: 'text', text: 'Hello world' }], stopReason: 'stop' };
  assert.equal((await piEvents(t, [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello ' } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'world' } }, { type: 'message_end', message }, { type: 'agent_end', messages: [message] }])).text, 'Hello world');
  assert.equal((await piEvents(t, [{ type: 'message_end', message }])).text, 'Hello world');
  await assert.rejects(piEvents(t, [{ type: 'message_end', message: { ...message, stopReason: 'aborted', errorMessage: 'Request interrupted' } }]), { code: 'PI_REQUEST_ABORTED' });
});
