#!/usr/bin/env node
'use strict';
// Opt-in installed-program test. Model responses are local deterministic SSE;
// vendor argv/specs and all OpenBot execution adapters are production code.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const mkdir = file => fs.mkdirSync(file, { recursive: true, mode: 0o700 });
const alive = pid => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
const sourceFiles = ['src/agents.js', 'src/agent-runtime.js', 'src/executor-catalog.js', 'src/executor-service.js',
  'src/executor-dispatch.js', 'src/executor-checkpoint.js', 'src/store.js', 'test/executor-native-local.e2e.js'];
const sourceHashes = () => Object.fromEntries(sourceFiles.map(file => [file, hash(fs.readFileSync(path.join(root, file)))]));

async function bootstrap() {
  const evidence = path.resolve(process.env.OPENBOT_NATIVE_LOCAL_EVIDENCE || path.join(root,
    '../native-mainline-evidence/20261021-unified-executors/native-local'));
  const output = path.join(evidence, new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex'));
  mkdir(output);
  const owned = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-native-local-')));
  const home = path.join(owned, 'home'), bins = path.join(owned, 'bin');
  for (const file of [home, bins, path.join(home, 'tmp'), path.join(home, 'cache'), path.join(home, '.codex'), path.join(home, '.claude')]) mkdir(file);
  const manifest = { output, owned, home, bins, binaries: {
    codex: fs.realpathSync(process.env.OPENBOT_NATIVE_LOCAL_CODEX),
    claude: fs.realpathSync(process.env.OPENBOT_NATIVE_LOCAL_CLAUDE ||
      require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "experiments/openbot-memory-handoff/.tools/claude/node_modules/@anthropic-ai/claude-code-darwin-arm64/claude"))
  } };
  write(path.join(output, 'manifest.json'), manifest);
  // Symlinks only: no executable wrappers, changed argv, custom spec or fake
  // runtime. Catalog discovery and its --version probes inherit this clean env.
  for (const [id, executable] of Object.entries(manifest.binaries)) fs.symlinkSync(executable, path.join(bins, id));
  const env = { PATH: bins + ':/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, USERPROFILE: home,
    CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    TMPDIR: path.join(home, 'tmp'), XDG_CACHE_HOME: path.join(home, 'cache'), XDG_CONFIG_HOME: path.join(home, '.config'),
    LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', SHELL: '/bin/sh',
    DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    CLAUDE_CODE_SIMPLE: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', NO_PROXY: 'localhost,127.0.0.1' };
  write(path.join(output, 'environment.json'), env);
  console.log('Evidence: ' + output);
  let result, failure;
  try {
    const child = spawn(process.execPath, [__filename, '--owned-child', path.join(output, 'manifest.json')],
      { cwd: owned, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', bytes => { fs.appendFileSync(path.join(output, 'driver.stdout.log'), bytes); process.stdout.write(bytes); });
    child.stderr.on('data', bytes => { fs.appendFileSync(path.join(output, 'driver.stderr.log'), bytes); process.stderr.write(bytes); });
    result = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
  } catch (error) { failure = error; }
  finally {
    // Preserve generated native transcripts/configuration, then delete the live
    // fixture home. tar never follows our binary symlinks.
    try {
      execFileSync('/usr/bin/tar', ['-czf', path.join(output, 'owned-runtime.tar.gz'), '-C', owned, '.'], { env, timeout: 30000 });
      fs.chmodSync(path.join(output, 'owned-runtime.tar.gz'), 0o600);
      fs.rmSync(owned, { recursive: true, force: true });
    } catch (error) { failure ||= error; }
    write(path.join(output, 'cleanup.json'), { driver: result, ownedProfileRemoved: !fs.existsSync(owned),
      ...(failure ? { error: failure.message } : {}) });
  }
  if (failure) throw failure;
  process.exitCode = result.code === 0 && !result.signal ? 0 : 1;
}

// Streaming framing reused from the memory-handoff prototype's
// test/native-model-fixture.mjs, with text-only responses and no tool effects.
function respond(res, protocol, model, reply, number) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'close' });
  const send = (event, value) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(value) + '\n\n');
  if (protocol === 'anthropic') {
    send('message_start', { type: 'message_start', message: { id: 'msg_' + number, type: 'message', role: 'assistant', model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } });
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } });
    send('content_block_stop', { type: 'content_block_stop', index: 0 });
    send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
    send('message_stop', { type: 'message_stop' });
  } else {
    const response = { id: 'resp_' + number, object: 'response', created_at: Math.floor(Date.now() / 1000), model,
      status: 'in_progress', output: [], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } };
    const item = { type: 'message', id: 'msg_' + number, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: reply, annotations: [] }] };
    const part = { output_index: 0, item_id: item.id, content_index: 0 };
    send('response.created', { type: 'response.created', response });
    send('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } });
    send('response.content_part.added', { type: 'response.content_part.added', ...part, part: { type: 'output_text', text: '', annotations: [] } });
    send('response.output_text.delta', { type: 'response.output_text.delta', ...part, delta: reply });
    send('response.output_text.done', { type: 'response.output_text.done', ...part, text: reply });
    send('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item });
    send('response.completed', { type: 'response.completed', response: { ...response, status: 'completed', output: [item] } });
  }
  res.end();
}

async function ownedRun(manifestFile) {
  const { output, owned, home, binaries } = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  assert.equal(process.env.HOME, home); assert.ok(home.startsWith(owned + path.sep));
  assert.equal(process.cwd(), owned);
  const agents = require('../src/agents');
  const { AgentRuntime } = require('../src/agent-runtime');
  const { ExecutorCatalog } = require('../src/executor-catalog');
  const { ExecutorService } = require('../src/executor-service');
  const { ExecutorDispatch } = require('../src/executor-dispatch');
  const { createExecutorCheckpoint } = require('../src/executor-checkpoint');
  const { Store } = require('../src/store');
  const report = { ok: false, evidence: 'installed official CLI + production OpenBot adapters + deterministic loopback model; no account test',
    sourceBefore: sourceHashes(), checks: [], requests: [], turns: [], switches: [], processes: [], versions: {}, sessionIds: [],
    environmentIsolation: { inheritedEnvironment: false, accountCredentials: false, claudeSimpleMode: true }, errors: [] };
  const pass = name => { report.checks.push(name); console.log('PASS ' + name); };
  const dispatch = new ExecutorDispatch(), runtime = new AgentRuntime({ dir: path.join(owned, 'sessions') });
  const store = new Store(path.join(owned, 'store'));
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), 120000);
  const onSignal = () => abort.abort(); process.once('SIGTERM', onSignal); process.once('SIGINT', onSignal);
  let service, expected;
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url.includes('count_tokens')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"input_tokens":100}'); return; }
      const protocol = req.url.startsWith('/v1/messages') ? 'anthropic' : req.url === '/v1/responses' ? 'responses' : null;
      assert.ok(protocol, 'Unexpected model endpoint: ' + req.url);
      const strings = [];
      const collect = value => { if (typeof value === 'string') strings.push(value); else if (value && typeof value === 'object') Object.values(value).forEach(collect); };
      collect(body);
      const contextString = strings.find(text => text.includes('<openbot-native-local>'));
      assert.ok(contextString, 'Model request must carry authoritative host context');
      const context = JSON.parse(contextString.match(/<openbot-native-local>([\s\S]*?)<\/openbot-native-local>/)[1]);
      assert.deepEqual(context, expected.context);
      assert.equal(protocol, expected.id === 'claude' ? 'anthropic' : 'responses');
      assert.equal(body.model, expected.id === 'claude' ? 'claude-sonnet-4-6' : 'gpt-5.4');
      const row = { number: report.requests.length + 1, path: req.url, model: body.model, protocol, context,
        contextSha256: hash(JSON.stringify(context)), reply: expected.reply };
      report.requests.push(row); write(path.join(output, 'model-requests.json'), report.requests);
      respond(res, protocol, body.model, expected.reply, row.number);
    } catch (error) {
      report.errors.push(error.message); res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Owned local fixture rejected request' } }));
    }
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    Object.assign(process.env, { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'OPENBOT_LOCAL_FIXTURE_ONLY', ANTHROPIC_MODEL: 'claude-sonnet-4-6' });
    fs.writeFileSync(path.join(home, '.codex/config.toml'), [
      'model = "gpt-5.4"', 'model_provider = "openbot_local_fixture"', 'approval_policy = "never"',
      'model_reasoning_effort = "low"', '[model_providers.openbot_local_fixture]', 'name = "OpenBot local deterministic fixture"',
      'base_url = ' + JSON.stringify(url + '/v1'), 'wire_api = "responses"', 'requires_openai_auth = false', ''
    ].join('\n'), { mode: 0o600 });
    write(path.join(home, '.claude/settings.json'), { disableAllHooks: true, autoMemoryEnabled: false,
      permissions: { defaultMode: 'dontAsk', deny: ['Bash', 'Read', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'Agent'] }, enabledPlugins: {} });
    write(path.join(output, 'local-provider.json'), { url, codexConfig: fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8'),
      claudeSettings: JSON.parse(fs.readFileSync(path.join(home, '.claude/settings.json'), 'utf8')),
      claudeEnv: { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'OPENBOT_LOCAL_FIXTURE_ONLY', ANTHROPIC_MODEL: 'claude-sonnet-4-6' } });
    for (const id of ['codex', 'claude']) {
      const rows = await agents.detectAgents({ pathEnv: process.env.PATH, catalog: [agents.getSpec(id)], versionTimeout: 10000 });
      assert.equal(rows[0].installed, true); report.versions[id] = rows[0].version;
      assert.match(rows[0].version, id === 'codex' ? /0\.149\.0/ : /2\.1\.306/);
    }
    pass('Installed Codex 0.149.0 and Claude Code 2.1.306 detected in isolated environment');
    const botId = 'native_local';
    const bot = { id: botId, name: 'Owned native local Bot', agent: { id: 'codex', transport: 'cli', model: 'gpt-5.4' },
      model: 'codex', harness: '', messages: [], persona: 'OWNED_PERSONA', memory: { profile: 'OWNED_MEMORY' },
      permissionRevision: 0, settingsRevision: 0, toolsEnabled: false, containerEnabled: false, executionLocation: 'local', providerId: '' };
    assert.equal(store.save({ bots: [bot], primaryBotId: botId, activeId: botId }).ok, true);
    store.ensureWork(botId); assert.equal(store.writeFile(botId, 'handoff-note.txt', 'OWNED_FILE_MARKER\n').ok, true);
    const catalog = new ExecutorCatalog({ env: process.env });
    const sessionKeys = new Set();
    service = new ExecutorService({ catalog, getState: () => store.load(), commitState: state => store.save(state),
      authorize: (_action, { bot: current }) => current.id === botId,
      checkpoint: createExecutorCheckpoint({ store, dir: path.join(owned, 'checkpoints') }),
      closeSessions: async () => { for (const key of sessionKeys) await runtime.reset(key); },
      execute: lease => dispatch.withLease(lease, async () => {
        const id = lease.prepared.agent.id, phase = lease.options.phase;
        const context = { schema: 1, botId, phase, persona: lease.bot.persona, memory: lease.bot.memory,
          messages: lease.bot.messages, file: { name: 'handoff-note.txt', content: store.readFile(botId, 'handoff-note.txt', { strict: true }) } };
        const reply = 'LOCAL_' + id.toUpperCase() + '_PHASE_' + phase;
        expected = { id, context, reply };
        write(path.join(output, 'host-context-' + phase + '.json'), context);
        const stem = path.join(output, 'native-' + phase + '-' + id);
        const observeSpawn = (bin, args, options) => {
          assert.equal(bin, binaries[id]);
          const wantedArgs = [...agents.getSpec(id).cli.args, ...(id === 'codex' ? ['--model', 'gpt-5.4'] : [])];
          assert.deepEqual(args, wantedArgs, 'Vendor arguments must equal the production preset');
          assert.equal(options.env.HOME, home);
          const child = spawn(bin, args, options);
          const record = { phase, id, bin, args, pid: child.pid, cwd: options.cwd, closed: false };
          report.processes.push(record);
          child.stdout.on('data', bytes => fs.appendFileSync(stem + '.stdout.jsonl', bytes));
          child.stderr.on('data', bytes => fs.appendFileSync(stem + '.stderr.log', bytes));
          child.once('close', (code, signal) => Object.assign(record, { closed: true, code, signal }));
          return child;
        };
        const options = dispatch.native({ botId, spec: agents.getSpec(id), transport: lease.prepared.transport,
          model: lease.binding.model, sessionKey: 'desktop:' + botId, cwd: store.ensureWork(botId),
          env: { ...process.env }, timeoutMs: 40000, spawn: observeSpawn,
          prompt: 'Reply with one short text answer. Do not call any tools. Host context follows:\n<openbot-native-local>' + JSON.stringify(context) + '</openbot-native-local>' });
        sessionKeys.add(options.sessionKey);
        const result = await runtime.run(options);
        lease.guard();
        assert.equal(result.text, reply); assert.equal(result.sessionMode, 'oneshot'); assert.equal(result.resumed, false);
        const events = fs.readFileSync(stem + '.stdout.jsonl', 'utf8').trim().split('\n').map(JSON.parse);
        const session = id === 'codex' ? events.find(e => e.type === 'thread.started')?.thread_id : events.find(e => e.type === 'system' && e.subtype === 'init')?.session_id;
        assert.ok(session); assert.ok(!report.sessionIds.includes(session)); report.sessionIds.push(session);
        if (id === 'codex') assert.equal(events.filter(e => e.type === 'turn.completed').length, 1);
        else {
          const terminal = events.filter(e => e.type === 'result'); assert.equal(terminal.length, 1);
          assert.equal(terminal[0].subtype, 'success'); assert.equal(terminal[0].is_error, false);
          assert.deepEqual(terminal[0].permission_denials || [], []);
        }
        const state = store.load(); state.bots[0].messages.push({ role: 'user', text: 'Owned phase ' + phase }, { role: 'assistant', text: result.text });
        assert.equal(store.save(state).ok, true);
        return result;
      }) });
    const run = async phase => {
      const result = await service.run({ botId, phase, expectedRevision: service.binding(botId).revision, signal: abort.signal });
      const inspected = service.inspect(botId);
      assert.equal(inspected.state.status, 'idle'); assert.equal(inspected.state.receipt.output.sha256, hash(result.text));
      assert.equal(runtime.operations.size, 0); assert.equal(runtime.sessions.size, 0); assert.deepEqual({ ...runtime.saved }, {});
      assert.ok(report.processes.every(row => row.closed && !alive(row.pid)), 'Native processes have physically drained');
      report.turns.push({ phase, binding: inspected.binding, receipt: inspected.state.receipt, checkpoint: inspected.state.checkpoint });
      pass('Phase ' + phase + ': ' + inspected.binding.executorId + ' terminal, host output/checkpoint and drained process');
    };
    await run(1);
    for (const [phase, executorId, model] of [[2, 'agent:claude', ''], [3, 'agent:codex', 'gpt-5.4']]) {
      const switched = await service.switch({ botId, executorId, model, transport: 'cli', expectedRevision: service.binding(botId).revision, requestId: 'owned-switch-' + phase });
      report.switches.push(switched.binding); await run(phase);
    }
    assert.equal(report.requests.length, 3); assert.deepEqual(report.requests.map(row => row.context.messages.length), [0, 2, 4]);
    assert.equal(store.load().bots[0].messages.length, 6);
    assert.equal(store.readFile(botId, 'handoff-note.txt', { strict: true }), 'OWNED_FILE_MARKER\n');
    assert.equal(new Set(report.turns.map(row => row.checkpoint.sha256)).size, 1);
    assert.deepEqual(report.turns.map(row => row.binding.generation), [0, 1, 2]);
    assert.deepEqual(report.turns.map(row => row.binding.revision), [1, 3, 5]);
    assert.deepEqual(report.errors, []);
    pass('Codex → Claude → Codex preserves same Bot context, files and CAS revisions across fresh private sessions');
    write(path.join(output, 'bots-final.json'), store.load());
    report.ok = true;
  } catch (error) { report.failure = { message: error.message, stack: error.stack }; console.error(error); }
  finally {
    clearTimeout(deadline); abort.abort();
    try { if (service) await service.stop('native_local'); await runtime.closeAll(); await agents.shutdownAgents(); }
    catch (error) { report.ok = false; report.cleanupFailure = error.message; }
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    report.sourceAfter = sourceHashes(); report.sourceUnchanged = JSON.stringify(report.sourceBefore) === JSON.stringify(report.sourceAfter);
    report.processesDrained = report.processes.every(row => row.closed && !alive(row.pid));
    report.ok &&= report.sourceUnchanged && report.processesDrained;
    write(path.join(output, 'result.json'), report);
    process.removeListener('SIGTERM', onSignal); process.removeListener('SIGINT', onSignal);
    process.exitCode = report.ok ? 0 : 1;
  }
}

(process.argv[2] === '--owned-child' ? ownedRun(process.argv[3]) : bootstrap()).catch(error => { console.error(error); process.exitCode = 1; });
