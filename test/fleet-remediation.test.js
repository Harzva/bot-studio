'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const vm = require('node:vm');

const llm = require('../src/llm');
const agents = require('../src/agents');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { ExecutorService } = require('../src/executor-service');
const { createDshHost } = require('../src/dsh-host');
const { createPresenterBotRecord, ensurePresenterBotInState, PRESENTER_BOT_ID } = require('../src/seeduplex-voice');

function makeServiceFixture(botPatch = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-fleet-fix-'));
  const bot = {
    id: 'bot_test_1',
    name: 'Test Bot',
    harness: 'dsh',
    providerId: 'deepseek',
    model: 'deepseek-flash',
    toolsEnabled: false,
    executionLocation: 'local',
    executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 0, generation: 0 },
    ...botPatch
  };
  let state = { bots: [bot], primaryBotId: bot.id, shared: { files: [], skills: [] } };
  const catalog = new ExecutorCatalog({
    env: process.env,
    runtime: agents,
    listAguiConnections: () => [],
    resolveAguiConnection: () => null,
    resolveApiBinding: (b) => ({ executorId: b.harness || 'dsh', model: b.model || '' }),
    checkApi: () => true
  });
  const dispatch = new ExecutorDispatch();
  const service = new ExecutorService({
    catalog,
    getState: () => state,
    commitState: (next) => { state = next; return { ok: true }; },
    authorize: () => true,
    checkpoint: async (b) => ({
      schema: 'openbot.executor-files/1',
      botId: b.id,
      sha256: 'a'.repeat(64),
      entries: 0,
      bytes: 0,
      memory: {
        schema: 'openbot.executor-memory/1',
        botId: b.id,
        scopeSha256: 'b'.repeat(64),
        sha256: 'c'.repeat(64),
        records: 0
      }
    }),
    isBusy: () => false,
    closeSessions: async () => {},
    projectBinding: (b, p) => ({ ...b, agent: p.agent, harness: p.harness, model: p.model })
  });
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, catalog, dispatch, service, getBot: () => state.bots[0], cleanup };
}

test('ExecutorDispatch.markPreDispatchNotSent settles prepared runs to idle and refuses post-dispatch calls', async (t) => {
  const f = makeServiceFixture();
  t.after(f.cleanup);

  await assert.rejects(
    f.service.run({ botId: f.getBot().id, runId: 'run_pre_1' }, (lease) =>
      f.dispatch.withLease(lease, async () => {
        const err = Object.assign(new Error('No API Key'), { code: 'NO_KEY' });
        assert.equal(f.dispatch.markPreDispatchNotSent(f.getBot().id, err), true);
        throw err;
      })
    ),
    (err) => err.code === 'NO_KEY' && err.outcomeUnknown === false
  );
  assert.equal(f.getBot().executorState.status, 'idle');
  assert.equal(f.getBot().executorState.dispatch.state, 'not-sent');

  // Calling markPreDispatchNotSent after a dispatch boundary was marked must NOT unlock unknown state
  await assert.rejects(
    f.service.run({ botId: f.getBot().id, runId: 'run_post_2' }, (lease) =>
      f.dispatch.withLease(lease, async () => {
        lease.dispatch.markSent({ kind: 'model-request' });
        assert.equal(f.dispatch.markPreDispatchNotSent(f.getBot().id, new Error('late')), false);
        throw new Error('uncertified post-dispatch error');
      })
    ),
    (err) => err.outcomeUnknown === true
  );
  assert.equal(f.getBot().executorState.status, 'unknown');
});

test('Real llm HTTP 500 & truncated SSE settle to idle via WeakMap, while uncertified/post-tool errors remain unknown', async (t) => {
  let mode = 'http500';
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (mode === 'http500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream oops' } }));
        return;
      }
      if (mode === 'incomplete-sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        res.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  // 1. DSH stateless HTTP 500 through real createDshHost + runDshAgent + llm.chatOnce
  {
    const f = makeServiceFixture();
    t.after(f.cleanup);
    const dshHost = createDshHost({ rootDir: path.join(f.root, 'dsh') });
    await assert.rejects(
      f.service.run({ botId: f.getBot().id, runId: 'run_dsh_500' }, (lease) =>
        f.dispatch.withLease(lease, () => dshHost.runAgentTools(f.dispatch.api({
          botId: f.getBot().id,
          messages: [{ role: 'user', content: 'hi' }],
          callModel: async (req) => llm.chatOnce({ baseUrl, apiKey: 'sk-test', model: 'deepseek-flash' }, req.messages, { signal: req.signal })
        }, 'dsh'), 'dsh'))
      ),
      (err) => err.code === 'API_ERROR' && err.outcomeUnknown === false
    );
    assert.equal(f.getBot().executorState.status, 'idle');
  }

  // 2. Legacy/Pi truncated SSE STREAM_INCOMPLETE via real llm.chatStream
  {
    mode = 'incomplete-sse';
    const f = makeServiceFixture({
      harness: 'legacy',
      executorBinding: { schema: 1, executorId: 'legacy', transport: null, model: 'deepseek-flash', revision: 0, generation: 0 }
    });
    t.after(f.cleanup);
    await assert.rejects(
      f.service.run({ botId: f.getBot().id, runId: 'run_sse_inc' }, (lease) =>
        f.dispatch.withLease(lease, async () => {
          const apiOpts = f.dispatch.api({
            botId: f.getBot().id,
            callModel: (req) => llm.chatStream({ baseUrl, apiKey: 'sk-test', model: 'deepseek-flash', signal: req.signal }, [{ role: 'user', content: 'hi' }])
          }, 'legacy');
          return apiOpts.callModel({ signal: apiOpts.signal });
        })
      ),
      (err) => err.code === 'STREAM_INCOMPLETE' && err.outcomeUnknown === false
    );
    assert.equal(f.getBot().executorState.status, 'idle');
  }

  // 3. Fail-closed: error thrown OUTSIDE llm.js after model-request boundary stays unknown
  {
    const f = makeServiceFixture({
      harness: 'legacy',
      executorBinding: { schema: 1, executorId: 'legacy', transport: null, model: 'deepseek-flash', revision: 0, generation: 0 }
    });
    t.after(f.cleanup);
    await assert.rejects(
      f.service.run({ botId: f.getBot().id, runId: 'run_uncertified' }, (lease) =>
        f.dispatch.withLease(lease, async () => {
          const apiOpts = f.dispatch.api({
            botId: f.getBot().id,
            callModel: async () => { throw Object.assign(new Error('forged'), { code: 'STREAM_INCOMPLETE' }); }
          }, 'legacy');
          return apiOpts.callModel({ signal: apiOpts.signal });
        })
      ),
      (err) => err.outcomeUnknown === true
    );
    assert.equal(f.getBot().executorState.status, 'unknown');
  }

  // 4. Fail-closed: HTTP 500 AFTER a tool dispatch remains unknown
  {
    mode = 'http500';
    const f = makeServiceFixture({
      harness: 'legacy',
      executorBinding: { schema: 1, executorId: 'legacy', transport: null, model: 'deepseek-flash', revision: 0, generation: 0 }
    });
    t.after(f.cleanup);
    await assert.rejects(
      f.service.run({ botId: f.getBot().id, runId: 'run_after_tool' }, (lease) =>
        f.dispatch.withLease(lease, async () => {
          lease.dispatch.markSent({ kind: 'tool-call' });
          return llm.chatOnce({ baseUrl, apiKey: 'sk-test', model: 'deepseek-flash', signal: lease.signal }, [{ role: 'user', content: 'hi' }]);
        })
      ),
      (err) => err.outcomeUnknown === true
    );
    assert.equal(f.getBot().executorState.status, 'unknown');
  }
});

test('agents.js extracts agy & grok events and certifies pre-effect 401/ACP failures to idle', async (t) => {
  assert.equal(agents.extractEventText({
    event: 'step_update',
    step_update: { step_type: 'agent_response', text_delta: 'OK\n' }
  }), 'OK\n');
  assert.equal(agents.extractFinalText({
    event: 'result',
    result: { status: 'SUCCESS', response: 'FINAL_OK' }
  }), 'FINAL_OK');
  assert.equal(agents.extractEventText({ type: 'text', data: 'GROK_OK' }), 'GROK_OK');

  // Real fake CLI binary returning exit 1 with 401 Unauthorized on stderr and zero stdout
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-fake-cli-'));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const binPath = path.join(binDir, 'fake-codex');
  fs.writeFileSync(binPath, '#!/bin/sh\necho "401 Unauthorized" >&2\nexit 1\n', { mode: 0o755 });

  const f = makeServiceFixture({
    harness: '',
    providerId: '',
    model: 'codex',
    agent: { id: 'codex', name: 'Codex', model: '', transport: 'cli' },
    executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'cli', model: '', revision: 0, generation: 0 }
  });
  t.after(f.cleanup);

  const spec = agents.getSpec('codex');
  await assert.rejects(
    f.service.run({ botId: f.getBot().id, runId: 'run_cli_401' }, (lease) =>
      f.dispatch.withLease(lease, async () => {
        await agents.runAgent({
          spec,
          transport: 'cli',
          bin: binPath,
          prompt: 'hello',
          cwd: binDir,
          signal: lease.signal,
          executorSignal: lease.signal,
          onDispatch: () => lease.dispatch.markSent({ kind: 'harness-start' })
        });
      })
    ),
    (err) => err.code === 'AGENT_AUTH_REQUIRED' && err.outcomeUnknown === false
  );
  assert.equal(f.getBot().executorState.status, 'idle');

  // AcpClient prompt pre-tool failure settles idle via nativePreEffectTerminals
  const fAcp = makeServiceFixture({
    harness: '',
    providerId: '',
    model: 'codebuddy',
    agent: { id: 'codebuddy', name: 'CodeBuddy', model: '', transport: 'acp' },
    executorBinding: { schema: 1, executorId: 'agent:codebuddy', transport: 'acp', model: '', revision: 0, generation: 0 }
  });
  t.after(fAcp.cleanup);
  await assert.rejects(
    fAcp.service.run({ botId: fAcp.getBot().id, runId: 'run_acp_400' }, (lease) =>
      fAcp.dispatch.withLease(lease, async () => {
        const client = new agents.AcpClient({ bin: binPath, args: ['--acp'], cwd: binDir, signal: lease.signal, executorSignal: lease.signal });
        client.request = async () => ({ _meta: { 'codebuddy.ai/outcome': 'FAILED_MODEL_REQUEST', 'codebuddy.ai/errorMessage': JSON.stringify({ code: 400, message: 'bad model' }) } });
        lease.dispatch.markSent({ kind: 'harness-start' });
        await client.prompt('sess_1', 'hello', 5000);
      })
    ),
    (err) => err.code === 'ACP_MODEL_REQUEST_FAILED' && err.outcomeUnknown === false
  );
  assert.equal(fAcp.getBot().executorState.status, 'idle');
});

test('createPresenterBotRecord and ensurePresenterBotInState provide valid ExecutorCatalog bindings', () => {
  const catalog = new ExecutorCatalog({
    runtime: agents,
    resolveApiBinding: (b) => ({ executorId: b.harness || 'dsh', model: b.model || '' }),
    checkApi: () => true
  });
  const created = createPresenterBotRecord();
  assert.equal(created.harness, 'dsh');
  assert.equal(created.providerId, 'aliyun-token-plan');
  const binding = catalog.bindingForBot(created);
  assert.equal(binding.executorId, 'dsh');
  assert.equal(binding.model, 'qwen3.7-plus');

  const brokenState = {
    bots: [{
      id: PRESENTER_BOT_ID,
      name: '安晓心 · 会议演示官',
      profileId: 'aliyun-token-plan',
      model: 'qwen3.7-plus',
      executionLocation: 'local'
    }]
  };
  const repaired = ensurePresenterBotInState(brokenState);
  assert.equal(repaired.changed, true);
  assert.equal(catalog.bindingForBot(repaired.bot).executorId, 'dsh');
  assert.equal(repaired.bot.providerId, 'aliyun-token-plan');
});

test('main.js launchDesktopChat allows plain text chat on Node toolsEnabled bots without calling runDesktopToolChat', async () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = mainSource.indexOf('function launchDesktopChat(');
  const end = mainSource.indexOf('\nasync function acceptDesktopChat(', start);
  assert(start > 0 && end > start);
  const slice = mainSource.slice(start, end);
  assert.match(slice, /executionLocation\s*!==\s*'node'/);
  assert.match(slice, /isNodeBot\(bot\.id\)/);

  // Verify assertScreenTarget still blocks node bots with REMOTE_TASK_REQUIRED
  const scrStart = mainSource.indexOf('function assertScreenTarget(');
  const scrEnd = mainSource.indexOf('\n}', scrStart) + 2;
  const assertScreenTargetFn = vm.runInNewContext(
    mainSource.slice(scrStart, scrEnd) + '\nassertScreenTarget;',
    { isNodeBot: (id) => id === 'wave_scout', Object, Error }
  );
  assert.throws(() => assertScreenTargetFn('wave_scout', {}), { code: 'REMOTE_TASK_REQUIRED' });
});
