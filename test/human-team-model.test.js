'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHumanTeamModel } = require('../src/human-team-model');

function fixture(t, options = {}) {
  const bot = { id: 'b', model: 'model', providerId: 'p', ...options.bot };
  for (const key of ['messages', 'memory', 'memories', 'persona', 'files', 'skills', 'projectFiles']) {
    Object.defineProperty(bot, key, { get() { throw Error('private Bot context read: ' + key); } });
  }
  const api = { apiKey: 'fixture-key', baseUrl: 'http://127.0.0.1:1/v1', model: 'model' };
  const calls = [];
  const model = createHumanTeamModel({ getBot: id => id === 'b' ? bot : null, getApi: () => api,
    chatOnce: async request => { calls.push(request); return { text: 'reply' }; }, ...options, });
  t.after(() => model.close());
  return { bot, api, calls, model, run: extra => model.run({ botId: 'b', context: [{ role: 'user', content: 'room only' }], scopeKey: 'instance1', ...extra }) };
}

test('API uses only supplied role/content and fresh connection; never reads private Bot fields', async t => {
  const f = fixture(t);
  assert.equal(f.model.available('b'), true);
  assert.equal(await f.run({ context: [{ role: 'user', content: 'room only', secret: 'drop me' }] }), 'reply');
  assert.deepEqual(f.calls[0].messages, [{ role: 'user', content: 'room only' }]);
  assert.deepEqual(f.calls[0].tools, []); assert.equal(f.calls[0].maxTokens, 2048);
  f.api.apiKey = 'rotated-key';
  await f.run({ context: [{ role: 'user', content: 'new room' }] });
  assert.equal(f.calls[1].apiKey, 'rotated-key');
  assert.deepEqual(f.calls[1].messages, [{ role: 'user', content: 'new room' }]);
});

test('changed Bot binding or API connection discards result', async t => {
  for (const mutation of ['bot', 'api']) {
    let f;
    f = fixture(t, { chatOnce: async () => { (mutation === 'bot' ? f.bot : f.api).model = 'different'; return { text: 'discard' }; } });
    await assert.rejects(f.run(), { code: 'HT_MODEL_BINDING_CHANGED' });
  }
});

test('rejects tool responses, malformed context, unsupported executors and async resolver', async t => {
  const f = fixture(t, { chatOnce: async () => ({ text: 'bad', tool_calls: [{ id: 'tool' }] }) });
  await assert.rejects(f.run(), { code: 'HT_MODEL_TOOL_RESPONSE' });
  await assert.rejects(f.run({ context: [{ role: 'tool', content: 'bad' }] }), { code: 'HT_MODEL_CONTEXT_INVALID' });
  for (const bot of [{ agent: { id: 'claude' } }, { executionLocation: 'remote' }, { workspaceBinding: {} }]) {
    assert.equal(fixture(t, { bot }).model.available('b'), false);
  }
  assert.equal(fixture(t, { getApi: async () => ({}) }).model.available('b'), false);
});

test('cancels API execution, refuses duplicate scopes, closes and scrubs provider errors', async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const f = fixture(t, { chatOnce: request => new Promise((resolve, reject) => {
    started(); request.signal.addEventListener('abort', () => reject(Error('fixture-key')));
  }) });
  const run = f.run();
  await ready;
  await assert.rejects(f.run(), { code: 'HT_MODEL_SCOPE_BUSY' });
  const cancelled = assert.rejects(run, { code: 'HT_MODEL_CANCELLED' });
  await f.model.close(); await cancelled;
  await assert.rejects(f.run(), { code: 'HT_MODEL_CANCELLED' });
  const failure = fixture(t, { chatOnce: async () => { throw Error('fixture-key private payload'); } });
  await assert.rejects(failure.run(), error => error.code === 'HT_MODEL_FAILED' && !error.message.includes('fixture-key'));
});

function nativeFixture(t, mode = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-model-fixture-'));
  const cli = path.join(dir, 'codex');
  fs.writeFileSync(cli, `#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2);
if(args.includes('--help')) {console.log('--ephemeral --ignore-user-config --ignore-rules --sandbox --json'); process.exit(0);}
if(args[0]==='features') {console.log('shell_tool stable true\\nmulti_agent stable true\\njs_repl removed false'); process.exit(0);}
let prompt=''; process.stdin.on('data', s=>prompt+=s); process.stdin.on('end',()=>{
 const text=JSON.stringify({args,prompt,cwd:process.cwd(),env:process.env,files:fs.readdirSync(process.cwd()),mode:fs.statSync(process.cwd()).mode & 511});
 fs.writeFileSync(${JSON.stringify(path.join(dir, 'started'))},process.cwd());
 ${mode === 'hang' ? 'setInterval(()=>{},1000);' : `console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));`}
});`, { mode: 0o700 });
  const home = path.join(dir, 'private-home'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'auth.json'), 'fixture auth');
  fs.writeFileSync(path.join(home, 'config.toml'), 'fixture private config');
  fs.writeFileSync(path.join(home, 'AGENTS.md'), 'fixture private instructions');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, env: { PATH: dir, HOME: home, CODEX_HOME: home, SECRET_FIXTURE: 'must not inherit' } };
}

test('CLI-shaped child fixture is private-only, has no resume, fixed args, independent cleaned cwd', async t => {
  const native = nativeFixture(t);
  const f = fixture(t, { bot: { model: 'api-model-must-not-be-used', agent: { id: 'codex', transport: 'cli', model: 'native-bound-model' } }, env: native.env,
    getApi: () => { throw Error('native path must not acquire API'); } });
  assert.equal(f.model.available('b'), false);
  assert.equal(f.model.availableForSuggestion('b'), true);
  await assert.rejects(f.run(), { code: 'HT_EXECUTOR_UNAVAILABLE' });
  const first = JSON.parse(await f.run({ privateSuggestion: true }));
  const second = JSON.parse(await f.run({ privateSuggestion: true }));
  assert.notEqual(first.cwd, second.cwd); assert.equal(first.mode, 0o700);
  assert.equal(fs.existsSync(first.cwd), false); assert.equal(fs.existsSync(second.cwd), false);
  assert.deepEqual(first.files, []);
  assert.deepEqual(JSON.parse(first.prompt), [{ role: 'user', content: 'room only' }]);
  assert.equal(first.env.SECRET_FIXTURE, undefined);
  assert.equal(first.env.CODEX_HOME, native.env.CODEX_HOME);
  assert.equal(first.args[first.args.indexOf('--model') + 1], 'native-bound-model');
  assert.equal(first.args.includes('api-model-must-not-be-used'), false);
  assert.ok(first.args.includes('--ignore-user-config')); assert.ok(first.args.includes('--ignore-rules'));
  assert.ok(first.args.includes('--ephemeral')); assert.ok(first.args.includes('read-only'));
  assert.ok(first.args.includes('approval_policy="never"')); assert.ok(first.args.includes('project_doc_max_bytes=0'));
  assert.ok(first.args.includes('shell_tool')); assert.ok(first.args.includes('multi_agent'));
  assert.equal(first.args.includes('js_repl'), false); // removed feature is never invented
  assert.equal(first.args.some(arg => /resume|fork|workspace-write|bypass/.test(arg)), false);
  assert.equal(fs.readFileSync(path.join(native.env.CODEX_HOME, 'auth.json'), 'utf8'), 'fixture auth');
});

test('private native cancellation drains actual child and removes cwd', async t => {
  const native = nativeFixture(t, 'hang');
  const f = fixture(t, { bot: { agent: { id: 'codex' } }, env: native.env });
  const controller = new AbortController();
  const result = f.run({ privateSuggestion: true, signal: controller.signal });
  const rejection = assert.rejects(result, { code: 'HT_MODEL_CANCELLED' });
  const started = path.join(native.dir, 'started');
  for (let i = 0; i < 100 && !fs.existsSync(started); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fs.existsSync(started), true);
  const cwd = fs.readFileSync(started, 'utf8');
  controller.abort(); await rejection;
  assert.equal(fs.existsSync(cwd), false);
});

test('private native result is discarded after binding change and concurrent scope is excluded', async t => {
  const native = nativeFixture(t);
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { bot: { agent: { id: 'codex' } }, env: native.env,
    runNativeTask: async request => { assert.deepEqual(request.mcpServers, []); started(); await pending; return { text: 'discard' }; } });
  const result = f.run({ privateSuggestion: true });
  await ready;
  await assert.rejects(f.run({ privateSuggestion: true }), { code: 'HT_MODEL_SCOPE_BUSY' });
  f.bot.agent = { id: 'claude' }; release();
  await assert.rejects(result, { code: 'HT_MODEL_BINDING_CHANGED' });
});
