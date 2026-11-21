'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { runAgentTools } = require('../src/agent-driver');
const { resolveDshRuntimeModule } = require('../src/dsh-module');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { chatOnce } = require('../src/llm');

const runtimeModule = resolveDshRuntimeModule('@openbot/bot-agent-runtime');
const timeout = 120000;

function tool(name, args, id = 'provider-id') {
  return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
}

async function createBotEnv(t, { withPlugin = false } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-stage0-trunc-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const botId = withPlugin ? 'bot_plugin_auto' : 'bot_plain_auto';
  const dshRuntimeRoot = path.join(root, 'profiles');
  let catalog = null;
  if (withPlugin) {
    const { BotProfileStore } = await import(runtimeModule);
    const runtimeUrl = path.isAbsolute(runtimeModule) ? pathToFileURL(runtimeModule) : new URL(runtimeModule);
    const modulePath = fileURLToPath(new URL('../examples/identity-plugin.js', runtimeUrl));
    catalog = [{
      id: 'identity',
      version: '0.1.0',
      modulePath,
      risk: 'safe',
      capabilities: [{ id: 'bot.identity', title: 'BOT 身份能力', tools: ['bot_identity'] }]
    }];
    const store = new BotProfileStore({ rootDir: dshRuntimeRoot, pluginCatalog: catalog });
    await store.configure({ botId, plugins: [{ id: 'identity', config: { label: 'Stage0 Plugin Bot' } }] });
  }
  let state = {
    bots: [{
      id: botId,
      harness: 'dsh',
      agent: null,
      model: 'auto',
      toolsEnabled: true,
      settingsRevision: 0,
      permissionRevision: 0
    }]
  };
  const dispatch = new ExecutorDispatch();
  const service = new ExecutorService({
    catalog: new ExecutorCatalog(),
    getState: () => state,
    commitState: next => { state = structuredClone(next); return { ok: true }; },
    authorize: () => true,
    checkpoint: () => ({ fixture: true }),
    dependencyDrainTimeoutMs: 5000
  });
  const baseOptions = {
    botId,
    dshRuntimeRoot,
    dshRuntimeModule: '@openbot/bot-agent-runtime',
    messages: [{ role: 'user', content: 'Stage 0 truncation and switch verification' }],
    allowedTools: withPlugin ? ['bot_identity'] : ['files_write'],
    ...(catalog ? { dshPluginCatalog: catalog } : {})
  };
  const run = (extra = {}) => service.run({ botId }, lease => dispatch.withLease(lease, () =>
    runAgentTools(dispatch.api({ ...baseOptions, ...extra }, 'dsh'), 'dsh')
  ));
  return { root, botId, dshRuntimeRoot, service, run };
}

async function startMockGateway(t) {
  let requests = 0;
  let mode = 'limit';
  let heldPending = null;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests++;
      if (mode === 'limit') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            finish_reason: 'length',
            message: { content: 'PARTIAL_TRUNCATED', tool_calls: [tool('files_write', '{"name":')] }
          }]
        }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: 'OK_AFTER_SWITCH' } }]
        }));
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = { model: 'local-fixture', baseUrl: 'http://127.0.0.1:' + server.address().port, apiKey: 'fixture-key' };
  return {
    get requests() { return requests; },
    setMode(next) { mode = next; },
    chat: req => chatOnce({ ...base, ...req }),
    heldCall: () => {
      let entered;
      const started = new Promise(resolve => { entered = resolve; });
      return {
        started,
        callModel: req => {
          requests++;
          entered();
          return new Promise((_resolve, reject) => {
            const abort = () => reject(Object.assign(new Error('fixture aborted'), { code: 'ABORTED' }));
            if (req.signal.aborted) abort();
            else req.signal.addEventListener('abort', abort, { once: true });
          });
        }
      };
    }
  };
}

test('10x no-tool truncation repro and channel switch succeeds across plain and plugin-enabled DSH BOTs', { timeout }, async t => {
  const gateway = await startMockGateway(t);
  const plain = await createBotEnv(t, { withPlugin: false });
  const plugin = await createBotEnv(t, { withPlugin: true });
  let expectedRequests = 0;

  for (let i = 0; i < 10; i++) {
    const env = i % 2 === 0 ? plain : plugin;
    gateway.setMode('limit');
    expectedRequests++;
    await assert.rejects(
      env.run({ callModel: req => gateway.chat(req) }),
      { code: 'MODEL_OUTPUT_LIMIT', completionStatus: 'failed', outcomeUnknown: false }
    );
    const inspected = env.service.inspect(env.botId);
    assert.equal(inspected.busy, false, `cycle ${i}: busy must be false`);
    assert.equal(inspected.state.status, 'idle', `cycle ${i}: status must settle to idle`);
    assert.equal(inspected.state.effectMayHaveStarted, false);
    assert.equal(inspected.state.nativeTerminal.state, 'failed');
    await assert.rejects(fs.access(path.join(env.dshRuntimeRoot, env.botId, 'run.lock')), { code: 'ENOENT' });

    const switched = await env.service.switch({
      botId: env.botId,
      executorId: 'dsh',
      model: 'route-after-limit-' + i,
      expectedRevision: inspected.binding.revision,
      requestId: 'switch-limit-' + i
    });
    assert.equal(switched.binding.model, 'route-after-limit-' + i);

    gateway.setMode('ok');
    expectedRequests++;
    const next = await env.run({ callModel: req => gateway.chat(req) });
    assert.equal(next.text, 'OK_AFTER_SWITCH');
    assert.equal(env.service.inspect(env.botId).state.status, 'idle');
  }
  assert.equal(gateway.requests, expectedRequests, 'Zero unconfirmed auto-resends allowed');
});

test('20x consecutive send / interrupt / channel-switch runs with zero false lockups or stale run.lock', { timeout }, async t => {
  const gateway = await startMockGateway(t);
  const plain = await createBotEnv(t, { withPlugin: false });
  const plugin = await createBotEnv(t, { withPlugin: true });
  let expectedRequests = 0;

  for (let i = 0; i < 20; i++) {
    const env = i % 2 === 0 ? plain : plugin;
    const beforeRev = env.service.inspect(env.botId).binding.revision;
    if (i % 2 === 0) {
      const held = gateway.heldCall();
      expectedRequests++;
      const work = env.run({ callModel: held.callModel });
      work.catch(() => {});
      await held.started;
      const stopping = env.service.stop(env.botId);
      await assert.rejects(work, { code: 'ABORTED', completionStatus: 'failed', outcomeUnknown: false });
      const stopped = await stopping;
      assert.equal(stopped.busy, false);
      assert.equal(stopped.state.status, 'idle');
      assert.equal(stopped.state.nativeTerminal.state, 'canceled');
    } else {
      gateway.setMode('limit');
      expectedRequests++;
      await assert.rejects(
        env.run({ callModel: req => gateway.chat(req) }),
        { code: 'MODEL_OUTPUT_LIMIT', completionStatus: 'failed', outcomeUnknown: false }
      );
      assert.equal(env.service.inspect(env.botId).state.status, 'idle');
    }

    await assert.rejects(fs.access(path.join(env.dshRuntimeRoot, env.botId, 'run.lock')), { code: 'ENOENT' });

    const switched = await env.service.switch({
      botId: env.botId,
      executorId: 'dsh',
      model: 'cycle-model-' + i,
      expectedRevision: beforeRev,
      requestId: 'cycle-switch-' + i
    });
    assert.equal(switched.binding.model, 'cycle-model-' + i);

    gateway.setMode('ok');
    expectedRequests++;
    const followUp = await env.run({ callModel: req => gateway.chat(req) });
    assert.equal(followUp.text, 'OK_AFTER_SWITCH');
    assert.equal(env.service.inspect(env.botId).busy, false);
    assert.equal(env.service.inspect(env.botId).state.status, 'idle');
  }
  assert.equal(gateway.requests, expectedRequests, 'Total requests must strictly match explicit runs');
});

test('renderer pendingFinalizedInBot prevents duplicate .msg.bot.streaming bubble when finalized message is already in bot.messages', () => {
  const fsSync = require('node:fs');
  const vm = require('node:vm');
  const htmlSrc = fsSync.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');

  const guardStart = htmlSrc.indexOf('function pendingFinalizedInBot(bot, cur){');
  const guardEnd = htmlSrc.indexOf('function appendToolUi(b, target){', guardStart);
  assert.ok(guardStart > 0 && guardEnd > guardStart, 'must locate pendingFinalizedInBot and ensurePendingUi in renderer/index.html');

  const deltaStart = htmlSrc.indexOf('  bridge.onDelta(function(p){');
  const deltaEnd = htmlSrc.indexOf('  bridge.onDone(function(p){', deltaStart);
  assert.ok(deltaStart > 0 && deltaEnd > deltaStart, 'must locate bridge.onDelta in renderer/index.html');

  function makeNode(tag, className) {
    const node = {
      tagName: tag.toUpperCase(),
      className: className || '',
      textContent: '',
      children: [],
      parentNode: null,
      get isConnected() { return this.parentNode !== null; },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentNode = null;
      },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      querySelector(sel) {
        if (sel === '.msg-body') return this.children.find(c => /\bmsg-body\b/.test(c.className)) || null;
        return null;
      }
    };
    return node;
  }

  const messagesBox = makeNode('div', 'messages');
  let activeBotObj = null;
  let pendingObj = null;
  let onDeltaHandler = null;
  let clearedStatus = false;

  const ctx = {
    document: { createElement: tag => makeNode(tag, '') },
    $: sel => sel === '#messages' ? messagesBox : null,
    state: { activeId: 'bot_auto_length', showProgress: true },
    activeBot: () => activeBotObj,
    botById: id => activeBotObj && activeBotObj.id === id ? activeBotObj : null,
    pendingFromEvent: p => pendingObj && p && pendingObj.id === p.streamId ? pendingObj : null,
    pendingStatusFeedback: () => ({ required: false, text: '' }),
    clearPendingStatus: () => { clearedStatus = true; },
    renderPendingStatus: () => {},
    refreshBoard: () => {},
    scrollChat: () => {},
    appendTyping: () => {
      const t = makeNode('div', 'typing');
      messagesBox.appendChild(t);
      return t;
    },
    appendMsg: (role, text) => {
      const m = makeNode('div', 'msg ' + role);
      const b = makeNode('div', 'msg-body uw-thread-markdown');
      b.textContent = text;
      m.appendChild(b);
      messagesBox.appendChild(m);
      return m;
    },
    bridge: {
      onDelta: fn => { onDeltaHandler = fn; }
    }
  };

  vm.runInNewContext(htmlSrc.slice(guardStart, guardEnd), ctx);
  vm.runInNewContext(htmlSrc.slice(deltaStart, deltaEnd), ctx);

  // Case 1: bot.messages already holds msg_executor_<streamId> when renderChat calls ensurePendingUi
  const streamId = 'run_123';
  const finalizedBubble = makeNode('div', 'msg bot');
  const finalizedBody = makeNode('div', 'msg-body uw-thread-markdown');
  finalizedBody.textContent = '缩短请求后发送';
  finalizedBubble.appendChild(finalizedBody);
  messagesBox.appendChild(finalizedBubble);

  const staleTyping = makeNode('div', 'typing');
  messagesBox.appendChild(staleTyping);

  activeBotObj = {
    id: 'bot_auto_length',
    messages: [{ id: 'msg_executor_' + streamId, role: 'bot', text: '缩短请求后发送', runId: streamId }]
  };
  pendingObj = { id: streamId, botId: 'bot_auto_length', text: '缩短请求后发送', node: null, typing: staleTyping };

  ctx.ensurePendingUi(pendingObj);
  assert.equal(pendingObj.node, null);
  assert.equal(pendingObj.typing, null);
  assert.equal(clearedStatus, true);
  assert.equal(messagesBox.children.filter(c => /\bmsg\b/.test(c.className) && /\bbot\b/.test(c.className)).length, 1);
  assert.equal(messagesBox.children.filter(c => /\bstreaming\b/.test(c.className)).length, 0);

  // Late onDelta for the same finalized streamId also skips creating a duplicate streaming bubble
  onDeltaHandler({ streamId, botId: 'bot_auto_length', text: ' trailing' });
  assert.equal(pendingObj.node, null);
  assert.equal(messagesBox.children.filter(c => /\bstreaming\b/.test(c.className)).length, 0);

  // Case 2: msg_executor_failure_<streamId> also blocks duplicate streaming bubble
  const failStreamId = 'run_fail_456';
  activeBotObj = {
    id: 'bot_auto_length',
    messages: [{ id: 'msg_executor_failure_' + failStreamId, role: 'error', error: true, text: 'failed' }]
  };
  pendingObj = { id: failStreamId, botId: 'bot_auto_length', text: 'partial', node: null, typing: null };
  ctx.ensurePendingUi(pendingObj);
  assert.equal(pendingObj.node, null);
  assert.equal(messagesBox.children.filter(c => /\bstreaming\b/.test(c.className)).length, 0);

  // Case 3: In-flight stream without finalized message still renders streaming bubble normally
  const liveStreamId = 'run_live_789';
  activeBotObj = { id: 'bot_auto_length', messages: [] };
  pendingObj = { id: liveStreamId, botId: 'bot_auto_length', text: 'streaming chunk', node: null, typing: null };
  ctx.ensurePendingUi(pendingObj);
  assert.ok(pendingObj.node);
  assert.equal(messagesBox.children.filter(c => /\bstreaming\b/.test(c.className)).length, 1);
});
