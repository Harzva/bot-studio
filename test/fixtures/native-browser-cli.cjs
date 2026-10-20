#!/usr/bin/env node
'use strict';

// A Codex-shaped protocol fixture, not an AI model. It launches the actual
// injected stdio MCP proxy and uses only schemas/results that proxy returns.
const fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const readline = require('node:readline');
const assert = require('node:assert/strict');
const argv = process.argv.slice(2);
const log = value => fs.appendFileSync(process.env.OPENBOT_BROWSER_FIXTURE_LOG, JSON.stringify({ ...value, pid: process.pid, at: Date.now() }) + '\n');
assert.equal(argv[0], '--fixture-agent', 'all fixture invocations must name their owned installation');
const agentId = argv[1]; argv.splice(0, 2);
if (argv.includes('--version')) { log({ event: 'version', agentId, executable: process.argv[1] }); console.log(agentId + ' owned-browser-fixture 1.0.0'); process.exit(0); }
assert.equal(agentId, 'codex', 'non-Codex owned installations permit only version scans');
if (argv[0] === 'app-server') {
  // Exercise the real workspace's read-only installation/model/quota protocol.
  // No account file is consulted, and this fixture rejects every other method.
  const send = value => process.stdout.write(JSON.stringify(value) + '\n');
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    log({ event: 'inspect', method: request.method, codexHome: process.env.CODEX_HOME });
    if (request.id == null) return;
    let result;
    if (request.method === 'initialize') result = { userAgent: 'owned-browser-fixture' };
    else if (request.method === 'model/list') result = { data: [{ id: 'owned-browser-model', model: 'owned-browser-model', displayName: '自有浏览器验收模型',
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'low', hidden: false }], nextCursor: null };
    else if (request.method === 'account/rateLimits/read') {
      const quota = JSON.parse(fs.readFileSync(process.env.OPENBOT_BROWSER_FIXTURE_QUOTA, 'utf8'));
      log({ event: 'quota-read', usedPercent: quota.usedPercent });
      result = { rateLimits: { limitId: 'codex', primary: { usedPercent: quota.usedPercent, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
        secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 } } };
    } else { send({ id: request.id, error: { code: -32601, message: 'Fixture permits read-only model/quota inspection only' } }); return; }
    send({ id: request.id, result });
  });
} else {
let input = '', proxy, seq = 0, mode;
const pending = new Map();
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => run().catch(error => {
  // Never echo the injected MCP config or its ephemeral credential.
  log({ event: 'fixture-error', message: error.message });
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: error.message } }));
  process.exitCode = 1;
}).finally(async () => {
  if (proxy && proxy.exitCode === null && proxy.signalCode === null) { proxy.stdin.end(); await new Promise(resolve => proxy.once('close', resolve)); }
}));
function rpc(method, params = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Fixture MCP timeout: ' + method)); }, 45000);
    pending.set(id, { resolve, reject, timer });
    proxy.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
async function call(name, args = {}) {
  log({ event: 'tool-call', mode, name });
  const result = await rpc('tools/call', { name, arguments: args });
  const value = result.structuredContent || JSON.parse(result.content.find(block => block.type === 'text').text);
  log({ event: 'tool-result', mode, name, ok: value.ok === true, code: value.code || '', text: value.data?.text || '', imageBlocks: result.content.filter(block => block.type === 'image').length });
  return value;
}
async function run() {
  assert.equal(argv[0], 'exec', 'fixture only accepts exec');
  const settings = argv.flatMap((value, index) => value === '-c' ? [argv[index + 1]] : []);
  const assignment = settings.find(value => value?.startsWith('mcp_servers.openbot_browser='));
  const bound = input.includes('[WORKSPACE_BOUND]');
  // composePrompt intentionally includes earlier turns. The deterministic
  // fixture follows only the last explicit test request, just as the CLI is
  // instructed to answer the last user message.
  const marker = [...input.matchAll(/\[BRIDGE_(PLAIN|STOP|REVOKE|SUCCESS)\]/g)].at(-1)?.[1];
  assert(marker, 'missing current user fixture request');
  mode = (bound ? 'bound_' : '') + marker.toLowerCase();
  const modelIndex = argv.findIndex(value => value === '-m' || value === '--model');
  const model = modelIndex >= 0 ? argv[modelIndex + 1] : '';
  const reasoning = settings.find(value => value.startsWith('model_reasoning_effort=')) || '';
  if (bound) { assert.equal(model, 'owned-browser-model'); assert.equal(reasoning, 'model_reasoning_effort="high"'); }
  const context = { mode, cwd: process.cwd(), model, reasoning, codexHome: process.env.CODEX_HOME, executable: process.argv[1] };
  if (marker === 'PLAIN') {
    assert(!argv.some(value => value.startsWith('mcp_servers.')), 'ordinary chat unexpectedly received browser tools');
    log({ event: 'exec-start', ...context, hasBridge: false });
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: (bound ? 'OWNED_BOUND_PLAIN_FIXTURE' : 'OWNED_PLAIN_FIXTURE') + ': no injected browser tools.' } }));
    log({ event: 'exec-done', mode }); return;
  }
  assert(assignment?.startsWith('mcp_servers.openbot_browser='), 'missing per-run MCP config');
  // Independent TOML parsing, including escaping, rather than mirroring the
  // product encoder or extracting its credential with a regular expression.
  const parsed = spawnSync(process.env.OPENBOT_FIXTURE_PYTHON, ['-c', 'import sys,json,tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())["mcp_servers"]["openbot_browser"]))'], { input: assignment, encoding: 'utf8' });
  assert.equal(parsed.status, 0, 'independent TOML parser rejected the invocation');
  const config = JSON.parse(parsed.stdout);
  log({ event: 'exec-start', ...context, hasBridge: true });
  proxy = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  log({ event: 'proxy-start', mode, proxyPid: proxy.pid, endpoint: config.env.OPENBOT_COMPUTER_BRIDGE_ENDPOINT,
    proxyFile: config.args[0] });
  proxy.on('error', () => { for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Fixture proxy process failed')); } pending.clear(); });
  proxy.on('close', () => { for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Fixture proxy closed')); } pending.clear(); });
  readline.createInterface({ input: proxy.stdout }).on('line', line => {
    const message = JSON.parse(line), entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id); clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error('MCP protocol error: ' + message.error.message));
    else entry.resolve(message.result);
  });
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'owned-fixture', version: '1' } });
  proxy.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const listing = await rpc('tools/list');
  assert(listing.tools.some(tool => tool.name === 'browser_snapshot'));
  assert(!listing.tools.some(tool => /file_write|shell|bots_update/.test(tool.name)), 'unexpected non-browser authority');
  assert(listing.tools.every(tool => !Object.hasOwn(tool.inputSchema.properties, 'botId')));
  log({ event: 'tools-listed', names: listing.tools.map(tool => tool.name), mode });
  const origin = process.env.OPENBOT_BROWSER_FIXTURE_ORIGIN;
  const opened = await call('screen_open', { url: origin + '/?mode=' + mode });
  assert.equal(opened.ok, true, 'screen_open rejected');
  const snap = await call('browser_snapshot');
  assert.equal(snap.ok, true, 'browser_snapshot rejected');
  const target = snap.data.nodes.find(node => node.name.trim() === 'Owned submit');
  assert(target, 'real page button is absent from browser snapshot');
  const clicked = await call('browser_click', { ref: target.ref });
  if (mode.endsWith('stop') || mode.endsWith('revoke')) { assert.equal(clicked.ok, false, 'stopped or revoked run applied an input'); return; }
  assert.equal(clicked.ok, true, 'browser click rejected');
  const fresh = await call('browser_snapshot');
  assert.equal(fresh.ok, true);
  assert.match(fresh.data.text, /count: 1/);
  const next = fresh.data.nodes.find(node => node.name.trim() === 'Owned submit');
  const blocked = await call('browser_click', { ref: next.ref });
  assert.equal(blocked.ok, false, 'second click bypassed the user action budget');
  assert.equal(blocked.code, 'ACTION_BUDGET_EXCEEDED');
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: (bound ? 'OWNED_BOUND_BROWSER_FIXTURE' : 'OWNED_BROWSER_FIXTURE') + ': observed count: 1; second click rejected by host budget.' } }));
  log({ event: 'exec-done', mode });
}
}
