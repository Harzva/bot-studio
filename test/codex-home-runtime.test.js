'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexHomeRuntime } = require('../src/codex-home-runtime');
const { runCodexWorkspaceTurn, codexHomeEnvironment } = require('../src/codex-workspace-executor');
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, runTurn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'runtime-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const homes = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'].map(id => {
    const home = path.join(dir, id); fs.mkdirSync(home);
    const stat = fs.statSync(home); return { id, path: home, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };
  });
  const bin = path.join(dir, 'codex');
  fs.writeFileSync(bin, '#!' + process.execPath + '\n' +
    'require("node:fs").appendFileSync(process.env.START_LOG, JSON.stringify({pid:process.pid,args:process.argv.slice(2),home:process.env.CODEX_HOME,sqlite:process.env.CODEX_SQLITE_HOME,api:process.env.OPENAI_API_KEY,base:process.env.OPENAI_BASE_URL})+"\\n");\n' +
    'require(' + JSON.stringify(path.join(__dirname, 'fixtures/codex-app-server.cjs')) + ');\n', { mode: 0o700 });
  const config = { dir: path.join(dir, 'index'), resolveHome: async id => homes.find(h => h.id === id), ...(runTurn ? { runTurn } : {}) };
  const runtime = new CodexHomeRuntime(config); t.after(() => runtime.closeAll());
  const opts = (n = 0, extra = {}) => ({ botId: 'bot-' + n, homeId: homes[n].id, bin, cwd: dir, sessionKey: 'chat-' + n,
    prompt: 'PRIVATE PROMPT', beforeExecute: () => true, env: { ...process.env, START_LOG: path.join(dir, 'starts.jsonl'), FAKE_LOG: path.join(dir, 'requests.jsonl'),
      OPENAI_API_KEY: 'AMBIENT PRIVATE', OPENAI_BASE_URL: 'https://ambient.invalid', CODEX_HOME: '/missing-ambient' }, ...extra });
  return { dir, homes, bin, runtime, config, opts, requests: () => fs.existsSync(path.join(dir, 'requests.jsonl')) ? fs.readFileSync(path.join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [] };
}
function fakeTurn(gate) {
  return async options => {
    const receipt = { sessionId: options.previousLink?.nativeSessionId || 'native-' + options.codexHome.id,
      environmentIdentity: options.codexHome.id.padEnd(64, '0'), nativeTurnStatus: 'completed', text: 'PRIVATE OUTPUT' };
    await options.onSession(receipt); await options.onDispatch();
    if (gate) await gate(options);
    return receipt;
  };
}

test('two real child AppServers use explicit Homes and persisted native resume without ambient credentials', async t => {
  const x = fixture(t);
  const result = await Promise.all([x.runtime.run(x.opts(0)), x.runtime.run(x.opts(1))]);
  assert.equal(result[0].text, 'hello'); assert.equal(result[1].text, 'hello');
  const starts = fs.readFileSync(path.join(x.dir, 'starts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(new Set(starts.map(s => s.pid)).size, 2);
  assert.deepEqual(starts.map(s => s.home).sort(), x.homes.map(h => h.path).sort());
  for (const start of starts) {
    assert.equal(start.sqlite, start.home); assert.equal(start.api, undefined); assert.equal(start.base, undefined);
    assert(start.args.includes('cli_auth_credentials_store="file"'));
  }
  const restarted = new CodexHomeRuntime(x.config); t.after(() => restarted.closeAll());
  await restarted.run(x.opts(0));
  assert.equal(x.requests().filter(r => r.method === 'thread/start').length, 2);
  assert.equal(x.requests().filter(r => r.method === 'thread/resume').length, 1);
  const saved = fs.readFileSync(x.runtime.file, 'utf8');
  assert(!saved.includes('PRIVATE')); assert(!saved.includes('prompt')); assert(!saved.includes('chat-0'));
});

test('different Homes and same-Home different sessions run concurrently; one cancellation owns only its lane', async t => {
  const gates = new Map();
  const x = fixture(t, fakeTurn(options => new Promise((resolve, reject) => {
    gates.set(options.sessionKey, resolve);
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('abort'), { code: 'ABORTED', outcomeUnknown: true })), { once: true });
  })));
  const ac = new AbortController();
  const a = x.runtime.run(x.opts(0, { signal: ac.signal })); a.catch(() => {});
  const b = x.runtime.run(x.opts(1)); const c = x.runtime.run(x.opts(0, { sessionKey: 'other' }));
  while (gates.size !== 3) await tick();
  assert.equal(x.runtime.activeForHome(x.homes[0].id), 2); assert.equal(x.runtime.activeForHome(x.homes[1].id), 1);
  await assert.rejects(x.runtime.run(x.opts(0)), { code: 'CODEX_SESSION_BUSY' });
  ac.abort(); await assert.rejects(a, { code: 'ABORTED' });
  gates.get('chat-1')(); gates.get('other')(); await Promise.all([b, c]);
  assert.equal(x.runtime.status().unknown, 1);
  const restarted = new CodexHomeRuntime(x.config); t.after(() => restarted.closeAll());
  await assert.rejects(restarted.run(x.opts(0)), { code: 'CODEX_SESSION_OUTCOME_UNKNOWN' });
  await restarted.reset('chat-0'); assert.equal(restarted.status().unknown, 0);
});

test('resume rejects different Home, cwd, binary metadata, MCP configuration and moved directory without a new turn', async t => {
  const x = fixture(t); await x.runtime.run(x.opts(0));
  const before = x.requests().filter(r => r.method === 'turn/start').length;
  await assert.rejects(x.runtime.run(x.opts(0, { homeId: x.homes[1].id })), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  await assert.rejects(x.runtime.run(x.opts(0, { cwd: x.homes[0].path })), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  await assert.rejects(x.runtime.run(x.opts(0, { mcpServers: [{ name: 'app_observation', command: '/usr/bin/true', args: [] }] })), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  fs.appendFileSync(x.bin, '\n// replacement\n');
  await assert.rejects(x.runtime.run(x.opts(0)), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  fs.renameSync(x.homes[0].path, x.homes[0].path + '-old'); fs.mkdirSync(x.homes[0].path);
  await assert.rejects(x.runtime.run(x.opts(0)), { code: 'CODEX_HOME_CHANGED' });
  assert.equal(x.requests().filter(r => r.method === 'turn/start').length, before);
});

test('unkeyed turns always start independently, carry no synthetic durable receipt, and resetBot drains only owned work', async t => {
  const x = fixture(t, fakeTurn());
  await Promise.all([x.runtime.run(x.opts(0, { sessionKey: undefined })), x.runtime.run(x.opts(0, { sessionKey: undefined }))]);
  assert.equal(x.runtime.status().sessions, 0); assert.equal(fs.existsSync(x.runtime.file), false);
  await x.runtime.run(x.opts(0)); await x.runtime.run(x.opts(1));
  await x.runtime.resetBot('bot-0'); assert.equal(x.runtime.status().sessions, 1);
  assert.equal(Object.values(JSON.parse(fs.readFileSync(x.runtime.file)).sessions)[0].botId, 'bot-1');
});

test('dispatch persists uncertainty before callback, restart never replays, reset explicitly permits a fresh thread', async t => {
  let calls = 0;
  const x = fixture(t, fakeTurn(async () => { calls++; throw Object.assign(new Error('lost connection'), { outcomeUnknown: true }); }));
  await assert.rejects(x.runtime.run(x.opts(0, { onDispatch: () => assert.equal(JSON.parse(fs.readFileSync(x.runtime.file)).sessions[Object.keys(x.runtime.saved)[0]].status, 'unknown') })));
  const restarted = new CodexHomeRuntime({ ...x.config, runTurn: fakeTurn() }); t.after(() => restarted.closeAll());
  await assert.rejects(restarted.run(x.opts(0)), { code: 'CODEX_SESSION_OUTCOME_UNKNOWN' }); assert.equal(calls, 1);
  await restarted.reset('chat-0'); assert.equal((await restarted.run(x.opts(0))).nativeTurnStatus, 'completed');
});

test('host guard refusal and explicit missing Home fail before child spawn with no environment fallback', async t => {
  const x = fixture(t);
  await assert.rejects(x.runtime.run(x.opts(0, { beforeExecute: () => false })), { code: 'HOST_DENIED' });
  await assert.rejects(runCodexWorkspaceTurn({ ...x.opts(0), codexHome: { ...x.homes[0], path: path.join(x.dir, 'missing') } }), { code: 'CODEX_HOME_CHANGED' });
  assert.equal(x.requests().length, 0);
  assert.deepEqual(codexHomeEnvironment({ PATH: '/bin', OPENAI_API_KEY: 'key', CODEX_AUTH_TOKEN: 'token', AZURE_OPENAI_ENDPOINT: 'url', CODEX_HOME: 'old' }, '/selected'),
    { PATH: '/bin', CODEX_HOME: '/selected', CODEX_SQLITE_HOME: '/selected' });
});

test('binding directory identity is checked at every run even with a supplied trusted descriptor', async t => {
  const x = fixture(t, fakeTurn());
  await assert.rejects(x.runtime.run(x.opts(0, { codexHomeIdentity: '0:0' })), { code: 'CODEX_HOME_CHANGED' });
  await assert.rejects(x.runtime.run(x.opts(0, { codexHome: { ...x.homes[0], identity: '0:0' } })), { code: 'CODEX_HOME_CHANGED' });
  assert.equal(x.runtime.status().sessions, 0);
});

test('resetBot drains active owned sessions and denies new work until cancellation settles', async t => {
  const release = new Map(), arrived = new Set();
  const x = fixture(t, fakeTurn(options => new Promise((resolve, reject) => {
    arrived.add(options.botId);
    release.set(options.botId, () => options.signal.aborted ? reject(Object.assign(new Error('abort'), { code: 'ABORTED', outcomeUnknown: true })) : resolve());
  })));
  const a = x.runtime.run(x.opts(0)); a.catch(() => {}); const b = x.runtime.run(x.opts(1));
  while (arrived.size !== 2) await tick();
  const reset = x.runtime.resetBot('bot-0');
  await assert.rejects(x.runtime.run(x.opts(0, { sessionKey: 'new-lane' })), { code: 'CODEX_SESSION_BUSY' });
  release.get('bot-0')(); await assert.rejects(a, { code: 'ABORTED' }); await reset;
  assert.equal(x.runtime.activeForHome(x.homes[1].id), 1);
  release.get('bot-1')(); await b;
  assert.equal(Object.values(x.runtime.saved).some(row => row.botId === 'bot-0'), false);
});

test('known protocol failure receipt permits safe resume and never stores receipt text', async t => {
  let failTurn = true;
  const x = fixture(t, fakeTurn(async options => {
    if (failTurn) throw Object.assign(new Error('terminal failure'), { code: 'CODEX_TURN_FAILED', outcomeUnknown: false, nativeTurnStatus: 'failed',
      nativeEvidence: { sessionId: 'native-' + options.codexHome.id, environmentIdentity: options.codexHome.id.padEnd(64, '0') } });
  }));
  await assert.rejects(x.runtime.run(x.opts(0)), { code: 'CODEX_TURN_FAILED' });
  assert.equal(x.runtime.status().unknown, 0); failTurn = false;
  assert.equal((await x.runtime.run(x.opts(0))).nativeTurnStatus, 'completed');
});

test('project continuation stays externally owned while Home execution is counted and scoped', async t => {
  let received;
  const x = fixture(t, fakeTurn(options => { received = options; assert.equal(x.runtime.activeForHome(x.homes[0].id), 1); }));
  const continuation = { mode: 'resume', home: x.homes[0].path, homeIdentity: x.homes[0].identity, nativeThreadId: 'project-native' };
  const previousLink = { nativeSessionId: 'project-native', nativeEnvironmentIdentity: x.homes[0].id.padEnd(64, '0') };
  await x.runtime.runThread(x.opts(0, { sessionKey: undefined, continuation, previousLink }));
  assert.deepEqual(received.continuation, continuation); assert.deepEqual(received.previousLink, previousLink);
  assert.equal(x.runtime.status().sessions, 0); assert.equal(fs.existsSync(x.runtime.file), false);
  assert.equal(x.runtime.activeForHome(x.homes[0].id), 0);
  await assert.rejects(x.runtime.runThread(x.opts(0)), { code: 'CODEX_SESSION_KEY_INVALID' });
});

test('stopping one Home drains its keyed and project runs, preserves uncertainty and leaves other Homes active', async t => {
  const release = new Map();
  const x = fixture(t, fakeTurn(options => new Promise((resolve, reject) => {
    release.set(options.botId, () => options.signal.aborted
      ? reject(Object.assign(new Error('abort'), { code: 'ABORTED', outcomeUnknown: true })) : resolve());
  })));
  const a = x.runtime.run(x.opts(0)); a.catch(() => {});
  const project = x.runtime.runThread(x.opts(0, { botId: 'project', sessionKey: undefined })); project.catch(() => {});
  const other = x.runtime.run(x.opts(1));
  while (release.size !== 3) await tick();
  const stopping = x.runtime.stopHome(x.homes[0].id);
  assert.equal(x.runtime.stopHome(x.homes[0].id), stopping);
  await assert.rejects(x.runtime.run(x.opts(0, { sessionKey: 'new' })), { code: 'CODEX_HOME_BUSY' });
  release.get('bot-0')(); release.get('project')();
  await Promise.all([assert.rejects(a, { code: 'ABORTED' }), assert.rejects(project, { code: 'ABORTED' }), stopping]);
  assert.equal(x.runtime.activeForHome(x.homes[0].id), 0);
  assert.equal(x.runtime.activeForHome(x.homes[1].id), 1);
  assert.equal(Object.values(x.runtime.saved).filter(row => row.homeId === x.homes[0].id).length, 1);
  await assert.rejects(x.runtime.run(x.opts(0)), { code: 'CODEX_SESSION_OUTCOME_UNKNOWN' });
  release.get('bot-1')(); await other;
  assert.equal(x.runtime.status().unknown, 1);
});
