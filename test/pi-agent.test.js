'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const inspector = require('inspector');
const { fileURLToPath } = require('url');
const { runPiAgent } = require('../src/pi-agent');
const { runAgentTools, describeAgentDriver } = require('../src/agent-driver');
const toolsTest = require('./tools.test');

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzFUAAAAASUVORK5CYII=';

function call(name, args = {}, id = 'call-1') {
  return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
}

function reply(calls, content = '') {
  return { message: { role: 'assistant', content, tool_calls: calls } };
}

function script(replies) {
  const fn = async req => {
    fn.seen.push(req);
    assert.ok(replies.length, 'model must not be replayed after the script ends');
    return replies.shift();
  };
  fn.seen = [];
  return fn;
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function post(session, method, args = {}) {
  return new Promise((resolve, reject) => session.post(method, args, (error, result) => error ? reject(error) : resolve(result)));
}

async function run() {
  const results = [];
  const check = async (name, test) => {
    try { await test(); results.push('PASS | Pi：' + name); }
    catch (error) { results.push('FAIL | Pi：' + name + ' → ' + error.message); }
  };

  await check('执行安装的固定版本 SDK 模型循环与工具调度，而非仅导入包', async () => {
    const declared = require('../package.json').dependencies['@earendil-works/pi-agent-core'];
    assert.strictEqual(declared, '1.3.0');
    const session = new inspector.Session();
    session.connect();
    try {
      await post(session, 'Profiler.enable');
      await post(session, 'Profiler.startPreciseCoverage', { callCount: true, detailed: true });
      const model = script([reply([call('primary_get')]), { message: { content: 'Pi 已执行' } }]);
      const res = await runPiAgent({ messages: [{ role: 'user', content: '主脑是谁' }], callModel: model, deps: { getPrimary: async () => 'b1' } });
      const coverage = await post(session, 'Profiler.takePreciseCoverage');
      const sdk = coverage.result.filter(item => /\/pi-agent-core\/dist\/agent-loop\.js$/.test(item.url));
      const executed = sdk.flatMap(item => item.functions.filter(fn => fn.ranges.some(range => range.count > 0)).map(fn => fn.functionName));
      assert.ok(executed.some(name => name === 'agentLoop' || name === 'runAgentLoop'), 'installed SDK model loop must execute: ' + executed.join(', '));
      assert.ok(executed.some(name => /executeTool/.test(name)), 'installed SDK must schedule tool execution: ' + executed.join(', '));
      const root = path.dirname(path.dirname(fileURLToPath(sdk[0].url)));
      const installed = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      assert.strictEqual(installed.version, declared);
      assert.strictEqual(res.stop, 'done');
      assert.strictEqual(res.text, 'Pi 已执行');
      assert.strictEqual(res.calls[0].ok, true);
      assert.strictEqual(model.seen.length, 2);
    } finally {
      await post(session, 'Profiler.stopPreciseCoverage').catch(() => {});
      session.disconnect();
    }
  });

  // Run the same adversarial contract against both drivers. This includes
  // approvals, limits, cancellation, timeouts, multimodal ordering and private
  // DeepSeek protocol history, without duplicating the expected behavior.
  results.push(...(await toolsTest.run(runPiAgent)).map(line => line.replace(/^(PASS|FAIL) \| /, '$1 | Pi契约：')));

  await check('同批调用串行审批和执行，重复供应商ID不会串线', async () => {
    const gate = deferred(), entered = deferred(), order = [];
    const model = script([
      reply([call('bots_create', { name: '甲' }, 'same-id'), call('bots_remove', { botId: 'b2' }, 'same-id')]),
      { message: { content: '完成' } }
    ]);
    const running = runPiAgent({ messages: [{ role: 'user', content: '依次执行' }], callModel: model,
      approve: async req => { order.push('approve:' + req.name); return true; },
      deps: {
        createBot: async patch => { order.push('create:start'); entered.resolve(); await gate.promise; order.push('create:end'); return { id: 'new', name: patch.name }; },
        removeBot: async id => { order.push('remove:' + id); return { ok: true }; }
      } });
    await entered.promise;
    assert.deepStrictEqual(order, ['approve:bots_create', 'create:start']);
    gate.resolve();
    const res = await running;
    assert.deepStrictEqual(order, ['approve:bots_create', 'create:start', 'create:end', 'approve:bots_remove', 'remove:b2']);
    assert.deepStrictEqual(res.calls.map(item => [item.id, item.name, item.ok]), [['same-id', 'bots_create', true], ['same-id', 'bots_remove', true]]);
    const messages = model.seen[1].messages.filter(message => message.role === 'tool');
    assert.deepStrictEqual(messages.map(message => message.tool_call_id), ['same-id', 'same-id']);
    assert.strictEqual(JSON.parse(messages[0].content).data.name, '甲');
    assert.strictEqual(JSON.parse(messages[1].content).data.ok, true);
  });

  await check('同批达到错误或重复闸门后，不审批或执行剩余调用', async () => {
    for (const kind of ['errors', 'repeat']) {
      let asked = 0, removed = 0, reads = 0;
      const prefix = kind === 'errors' ? [call('missing_a'), call('missing_b')] : [call('primary_get'), call('primary_get')];
      const model = script([reply([...prefix, call('bots_remove', { botId: 'b2' })])]);
      const res = await runPiAgent({ messages: [{ role: 'user', content: '执行' }], callModel: model, maxErrors: 2, repeatLimit: 2,
        approve: async () => { asked++; return true; },
        deps: { getPrimary: async () => { reads++; return 'b1'; }, removeBot: async () => { removed++; } } });
      assert.strictEqual(res.stop, kind === 'errors' ? 'too-many-errors' : 'loop');
      assert.strictEqual(res.calls.length, 2);
      assert.strictEqual(asked, 0);
      assert.strictEqual(removed, 0);
      assert.strictEqual(reads, kind === 'repeat' ? 1 : 0);
      assert.strictEqual(model.seen.length, 1);
    }
  });

  await check('模型超时取消不合作通道，不重播模型或启动工具', async () => {
    let invoked = 0, modelSignal;
    const events = [];
    await assert.rejects(runPiAgent({ messages: [{ role: 'user', content: '执行' }], modelTimeoutMs: 10,
      callModel: async req => { invoked++; modelSignal = req.signal; return new Promise(() => {}); }, onEvent: event => events.push(event) }), { code: 'TIMEOUT' });
    assert.strictEqual(invoked, 1);
    assert.strictEqual(modelSignal.aborted, true);
    assert.deepStrictEqual(events.filter(event => event.type === 'final').map(event => event.stop), ['error']);
    assert.ok(!events.some(event => event.type === 'call'));
  });

  await check('审批超时后迟到的同意无效，同一操作不重复询问', async () => {
    const approval = deferred();
    let asked = 0, removed = 0, approvalSignal;
    const model = script([
      reply([call('bots_remove', { botId: 'b2' })]), reply([call('primary_get')]),
      reply([call('bots.remove', { botId: 'b2' })]), { message: { content: '未执行' } }
    ]);
    const res = await runPiAgent({ messages: [{ role: 'user', content: '删除' }], callModel: model, approvalTimeoutMs: 10,
      approve: async req => { asked++; approvalSignal = req.signal; return approval.promise; },
      deps: { getPrimary: async () => 'b1', removeBot: async () => { removed++; } } });
    approval.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(approvalSignal.aborted, true);
    assert.strictEqual(asked, 1);
    assert.strictEqual(removed, 0);
    assert.deepStrictEqual(res.calls.map(item => item.code), ['DENIED', '', 'ALREADY_DENIED']);
  });

  await check('交还后每次模型读取新观察，保留原始任务与协议推理', async () => {
    const original = [{ role: 'user', content: '继续原任务' }];
    const reasoning = '  private takeover reasoning\n原样保留\t';
    let hooks = 0, generation = 1;
    const model = script([
      { message: { content: '', reasoning_content: reasoning, tool_calls: [call('primary_get')] } },
      { message: { content: '已读新画面' } }
    ]);
    const res = await runPiAgent({ messages: original, callModel: model,
      beforeModel: async ({ messages, signal }) => {
        assert.ok(signal instanceof AbortSignal);
        hooks++;
        messages.push({ role: 'user', content: [{ type: 'text', text: 'fresh-generation:' + generation }, { type: 'image_url', image_url: { url: png } }] });
      },
      deps: { getPrimary: async () => { generation = 3; return 'b1'; } } });
    assert.strictEqual(hooks, 2);
    assert.strictEqual(model.seen[1].messages[0].content, '继续原任务');
    assert.strictEqual(model.seen[1].messages.at(-1).content[0].text, 'fresh-generation:3');
    assert.strictEqual(model.seen[1].messages.find(message => message.role === 'assistant').reasoning_content, reasoning);
    assert.deepStrictEqual(original, [{ role: 'user', content: '继续原任务' }]);
    assert.strictEqual(res.stop, 'done');
  });

  await check('只保留实际最新两张截图，错误结果不会产生观察', async () => {
    const model = script([
      reply([call('screen_capture', { botId: 'b1' }, '1'), call('screen_capture', { botId: 'b2' }, '2')]),
      reply([call('screen_capture', { botId: 'b3' }, '3'), call('screen_capture', { botId: 'bad' }, '4')]),
      { message: { content: '完成' } }
    ]);
    await runPiAgent({ messages: [{ role: 'user', content: '观察' }], callModel: model,
      deps: { screenCapture: async botId => botId === 'bad' ? { ok: false, code: 'SCREEN_TAKEN_OVER' } : ({ botId, dataUrl: png, generation: Number(botId.slice(1)) }) } });
    const messages = model.seen[2].messages;
    const observations = messages.filter(message => message.role === 'user' && Array.isArray(message.content));
    const retained = observations.flatMap(message => message.content.map((block, index) => block.type === 'image_url' ? message.content[index - 1].text : null).filter(Boolean));
    assert.strictEqual(retained.length, 2);
    assert.ok(retained[0].includes('b2'));
    assert.ok(retained[1].includes('b3'));
    assert.ok(!retained.some(text => text.includes('bad')));
    assert.deepStrictEqual(messages.slice(-3).map(message => message.role), ['tool', 'tool', 'user']);
  });

  await check('并发运行隔离原始调用、上下文、审批、事件和推理', async () => {
    const firstEntered = deferred(), releaseFirst = deferred(), eventsA = [], eventsB = [];
    const reasonA = 'ephemeral-run-A', reasonB = 'ephemeral-run-B';
    const modelA = script([{ message: { reasoning_content: reasonA, tool_calls: [call('bots_get', { botId: 'A' }, 'same')] } }, { message: { content: 'A完成' } }]);
    const modelB = script([{ message: { reasoning_content: reasonB, tool_calls: [call('bots_get', { botId: 'B' }, 'same')] } }, { message: { content: 'B完成' } }]);
    const runningA = runPiAgent({ messages: [{ role: 'user', content: '任务A' }], callModel: modelA, context: { turnId: 'turn-A' }, onEvent: event => eventsA.push(event),
      deps: { getBot: async (id, ctx) => { assert.strictEqual(id, 'A'); assert.strictEqual(ctx.turnId, 'turn-A'); firstEntered.resolve(); await releaseFirst.promise; return { id }; } } });
    await firstEntered.promise;
    const resultB = await runPiAgent({ messages: [{ role: 'user', content: '任务B' }], callModel: modelB, context: { turnId: 'turn-B' }, onEvent: event => eventsB.push(event),
      deps: { getBot: async (id, ctx) => { assert.strictEqual(id, 'B'); assert.strictEqual(ctx.turnId, 'turn-B'); return { id }; } } });
    releaseFirst.resolve();
    const resultA = await runningA;
    for (const [result, model, events, own, other] of [[resultA, modelA, eventsA, reasonA, reasonB], [resultB, modelB, eventsB, reasonB, reasonA]]) {
      assert.strictEqual(result.calls.length, 1);
      assert.strictEqual(result.steps, 2);
      assert.ok(JSON.stringify(model.seen[1].messages).includes(own));
      assert.ok(!JSON.stringify(result).includes(other));
      assert.ok(!JSON.stringify(events).includes('ephemeral-run-'));
      assert.strictEqual(events.filter(event => event.type === 'final').length, 1);
    }
  });

  await check('驱动默认选择DSH，显式Pi和legacy只运行一次，未知值拒绝且不回退', async () => {
    const previous = process.env.OPENBOT_AGENT_ENGINE;
    try {
      delete process.env.OPENBOT_AGENT_ENGINE;
      assert.strictEqual(describeAgentDriver().id, 'dsh');
      const modelPi = script([{ message: { content: '显式Pi' } }]);
      const resultPi = await runAgentTools({ messages: [{ role: 'user', content: 'x' }], callModel: modelPi }, 'pi');
      assert.strictEqual(resultPi.engine, 'pi');
      assert.strictEqual(resultPi.engineVersion, '1.3.0');
      assert.strictEqual(modelPi.seen.length, 1);
      const modelLegacy = script([{ message: { content: 'legacy' } }]);
      const resultLegacy = await runAgentTools({ messages: [{ role: 'user', content: 'x' }], callModel: modelLegacy }, 'legacy');
      assert.strictEqual(resultLegacy.engine, 'legacy');
      assert.strictEqual(resultLegacy.steps, 1);
      assert.strictEqual(modelLegacy.seen.length, 1);
      let requested = 0;
      await assert.rejects(runAgentTools({ callModel: async () => { requested++; } }, 'unknown'), { code: 'UNKNOWN_AGENT_ENGINE' });
      process.env.OPENBOT_AGENT_ENGINE = 'unknown';
      await assert.rejects(runAgentTools({ callModel: async () => { requested++; } }), { code: 'UNKNOWN_AGENT_ENGINE' });
      assert.strictEqual(requested, 0);
    } finally {
      if (previous === undefined) delete process.env.OPENBOT_AGENT_ENGINE;
      else process.env.OPENBOT_AGENT_ENGINE = previous;
    }
  });

  await check('两个Bot可同时选择不同Harness与模型，显式选择覆盖应用默认且互不污染', async () => {
    const previous = process.env.OPENBOT_AGENT_ENGINE;
    const bots = [{ id: 'pi-bot', harness: 'pi', model: 'model-A' }, { id: 'legacy-bot', harness: 'legacy', model: 'model-B' }];
    try {
      process.env.OPENBOT_AGENT_ENGINE = 'legacy';
      const runs = await Promise.all(bots.map(async bot => {
        let invoked = 0;
        const result = await runAgentTools({ messages: [{ role: 'user', content: bot.id }], context: { botId: bot.id },
          // The selected per-Bot model belongs to the existing gateway. Neither
          // Harness may replace that callback with its own provider client.
          callModel: async req => {
            invoked++;
            assert.strictEqual(req.messages[0].content, bot.id);
            return { message: { content: bot.model + ':' + bot.id } };
          }
        }, bot.harness);
        assert.strictEqual(invoked, 1);
        return result;
      }));
      assert.deepStrictEqual(runs.map(result => result.engine), ['pi', 'legacy']);
      assert.deepStrictEqual(runs.map(result => result.text), ['model-A:pi-bot', 'model-B:legacy-bot']);
      assert.strictEqual(describeAgentDriver().id, 'legacy', 'a Bot override must not mutate the application default');
    } finally {
      if (previous === undefined) delete process.env.OPENBOT_AGENT_ENGINE;
      else process.env.OPENBOT_AGENT_ENGINE = previous;
    }
  });

  await check('Pi失败原样返回且仅调用一次模型，绝不改用legacy重播任务', async () => {
    const previous = process.env.OPENBOT_AGENT_ENGINE;
    const error = Object.assign(new Error('gateway rejected test request'), { code: 'GATEWAY_REJECTED' });
    let invoked = 0;
    try {
      process.env.OPENBOT_AGENT_ENGINE = 'legacy';
      await assert.rejects(runAgentTools({ messages: [{ role: 'user', content: '执行一次' }],
        callModel: async () => { invoked++; throw error; }
      }, 'pi'), error);
      assert.strictEqual(invoked, 1);
    } finally {
      if (previous === undefined) delete process.env.OPENBOT_AGENT_ENGINE;
      else process.env.OPENBOT_AGENT_ENGINE = previous;
    }
  });

  return results;
}

module.exports = { run };
