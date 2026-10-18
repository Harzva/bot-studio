'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');
const crypto = require('crypto');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { ActionLedger } = require('../src/action-ledger');
const { ToolHistory } = require('../src/tool-history');
const { contractForMessage } = require('../src/action-contract');
const { validBotId } = require('../src/persistence');
const llm = require('../src/llm');

// Execute actual main entrypoints and the real model gateway against a server
// owned by each test; no installed CLI, external account or paid model is used.
function mainHandlers(globals) {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf('\nfunction botHealthPlan('), end = source.indexOf('\nconst executions =', start);
  const chatStart = source.indexOf("  handle('llm:chat',"), chatEnd = source.indexOf("  handle('llm:abort',", chatStart);
  assert(start >= 0 && end > start && chatStart > end && chatEnd > chatStart);
  const handlers = new Map();
  const finish = source.slice(source.indexOf('function finishCompanionRun('), source.indexOf('function openCompanionBot('));
  return vm.runInNewContext(finish + source.slice(start, end) + source.slice(chatStart, chatEnd) +
    '\n({botHealthPlan, runDesktopToolChat, chat: handlers.get("llm:chat")});', {
    desktopCompanion:null, companionOutcomes:new Map(), organization: require('../src/organization'), delegation: require('../src/delegation'), handlers, handle: (name, fn) => handlers.set(name, fn), AbortController, Buffer, validBotId, crypto,
    require: name => { assert.equal(name, './package.json'); return require('../package.json'); }, ...globals
  });
}
async function fixture(fn, rounds = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-api-routing-'));
  const requests = [], executions = [], events = [];
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push({ url: req.url, authorization: req.headers.authorization, ...body });
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'owned answer' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'owned tool answer' }, finish_reason: 'stop' }] }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    const config = new Config(dir), store = new Store(dir), ledger = new ActionLedger(dir), history = new ToolHistory(dir);
    assert(config.upsertProfile({ id: 'a', baseUrl: base + '/a/v1', apiKey: 'owned-key-a', model: 'owned-default-a' }).ok);
    assert(config.upsertProfile({ id: 'b', baseUrl: base + '/b/v1', apiKey: 'owned-key-b', model: 'owned-default-b' }).ok);
    assert(config.selectProfile('a').ok);
    const bot = { id: 'owned_bot', providerId: 'b', model: '', temperature: 0.4, toolsEnabled: false, harness: 'legacy',
      messages: [{ id: 'owned_user', role: 'user', text: '只回答这个受控测试，不执行外部操作' }] };
    const currentState = { bots: [bot], primaryBotId: bot.id }, streams = new Map(), toolRuns = new Map(), screenClaims = new Map();
    const hostId = 'local_00000000-0000-4000-8000-000000000062';
    let between = () => {}, nativeCalls = 0;
    const sender = { isDestroyed: () => false, send: (channel, payload) => events.push({ channel, payload }) };
    const api = mainHandlers({ config, llm, store, currentState, streams, toolRuns, screenClaims,
      trackExecution: promise => { executions.push(promise); return promise; },
      actionLedger: ledger, toolHistory: history, contractForMessage,
      checkActionCompletion: async () => ({ status: 'not-required' }),
      agentDriver: { describeAgentDriver: () => ({ id: 'legacy', version: 'owned', adapterVersion: 'owned' }) },
      executionHost: { requireCapability() {}, describe: () => ({ id: hostId }),
        runAgentTask: async opts => {
          for (let i = 0; i < rounds; i++) {
            await opts.callModel({ messages: opts.messages, tools: [], signal: opts.signal });
            if (i === 0) between();
          }
          return { stop: 'done', text: 'owned complete', usage: null, steps: rounds };
        } },
      screens: { describe: () => ({ id: 'chromium-browser' }), status: id => ({ screenId: 'screen_' + id, running: false }) },
      desktopTools: { depsFor: () => ({}), assertScope() {} },
      toolLib: require('../src/tools'), sendWorkbench() {}, requestToolPermission() { throw new Error('No permission needed by fixture'); },
      runAgentChat: async () => { nativeCalls++; return { ok: true, native: true }; }
    });
    const f = { ...api, bot, config, store, ledger, history, currentState, streams, requests, events, sender,
      event: { sender }, executions, base, setBetween: fn => { between = fn; }, nativeCalls: () => nativeCalls,
      wait: async () => { await Promise.all(executions); } };
    await fn(f);
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
async function run() {
  const results = [];
  const check = async (name, fn, rounds) => {
    try { await fixture(fn, rounds); results.push('PASS | API模型归属：' + name); }
    catch (error) { results.push('FAIL | API模型归属：' + name + ' → ' + error.stack); }
  };
  await check('工具与健康继承同一命名连接模型，真实HTTP、审计和完成回复一致', async f => {
    f.bot.toolsEnabled = true;
    const plan = f.botHealthPlan(f.bot);
    const result = f.runDesktopToolChat(f.event, 'owned_tools_inherit', { messages: [{ role: 'user', content: 'owned prompt' }] }, f.bot, f.config.effective(f.bot.providerId));
    assert(result.ok); await f.wait();
    assert.equal(f.requests.length, 1); assert.equal(f.requests[0].model, plan.identity.model);
    assert.equal(f.requests[0].model, 'owned-default-b'); assert.equal(f.requests[0].temperature, 0.4);
    assert.equal(f.requests[0].url, '/b/v1/chat/completions'); assert.equal(f.requests[0].authorization, 'Bearer owned-key-b');
    assert.equal(f.history.data.runs[0].model, 'owned-default-b');
    assert.equal(f.events.find(e => e.channel === 'llm:done').payload.model, 'owned-default-b');
    assert.equal(f.bot.messages.find(m => m.kind === 'tool-run').model, 'owned-default-b');
  });
  await check('普通聊天继承已保存连接，忽略renderer提供的模型、温度与provider', async f => {
    assert((await f.chat(f.event, { streamId: 'owned_plain_inherit', botId: f.bot.id, model: 'renderer-wrong',
      temperature: 1.9, providerId: 'a', agent: { id: 'forged-cli' }, messages: [{ role: 'user', content: 'owned prompt' }] })).ok);
    await f.wait(); assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].model, 'owned-default-b'); assert.equal(f.requests[0].temperature, 0.4);
    assert.equal(f.requests[0].url, '/b/v1/chat/completions'); assert.equal(f.requests[0].authorization, 'Bearer owned-key-b');
    assert.equal(f.events.find(e => e.channel === 'llm:done').payload.model, 'owned-default-b'); assert.equal(f.nativeCalls(), 0);
  });
  await check('Bot明确覆盖模型优先于连接默认，健康、普通与工具请求均使用覆盖值', async f => {
    f.bot.model = 'owned-bot-override';
    assert.equal(f.botHealthPlan(f.bot).identity.model, 'owned-bot-override');
    await f.chat(f.event, { streamId: 'owned_plain_override', botId: f.bot.id, model: 'renderer-wrong', messages: [{ role: 'user', content: 'owned prompt' }] });
    await f.wait(); f.bot.toolsEnabled = true;
    f.runDesktopToolChat(f.event, 'owned_tools_override', { messages: [{ role: 'user', content: 'owned prompt' }] }, f.bot, f.config.effective(f.bot.providerId));
    await f.wait(); assert.equal(f.requests.length, 2);
    assert(f.requests.every(r => r.model === 'owned-bot-override' && r.authorization === 'Bearer owned-key-b'));
  });
  await check('工具轮次在多轮模型请求间固定模型、凭据、地址和温度，记录不受中途配置变化改写', async f => {
    f.bot.toolsEnabled = true;
    f.setBetween(() => {
      f.bot.model = 'changed-bot-model'; f.bot.temperature = 1.8;
      assert(f.config.upsertProfile({ id: 'b', baseUrl: f.base + '/changed/v1', apiKey: 'owned-key-changed', model: 'changed-profile-model' }).ok);
    });
    f.runDesktopToolChat(f.event, 'owned_tools_snapshot', { messages: [{ role: 'user', content: 'owned prompt' }] }, f.bot, f.config.effective(f.bot.providerId));
    await f.wait(); assert.equal(f.requests.length, 2);
    for (const req of f.requests) {
      assert.equal(req.model, 'owned-default-b'); assert.equal(req.temperature, 0.4);
      assert.equal(req.url, '/b/v1/chat/completions'); assert.equal(req.authorization, 'Bearer owned-key-b');
    }
    assert.equal(f.history.data.runs[0].model, 'owned-default-b');
    assert.equal(f.events.find(e => e.channel === 'llm:done').payload.model, 'owned-default-b');
    assert.equal(f.bot.messages.find(m => m.kind === 'tool-run').model, 'owned-default-b');
  }, 2);
  await check('缺模型或占位模型在请求与执行账目前拒绝，renderer不能补造模型', async f => {
    assert(f.config.upsertProfile({ id: 'b', model: '' }).ok);
    for (const model of ['', '   ', 'custom', {}, 0]) {
      f.bot.model = model;
      assert.throws(() => f.botHealthPlan(f.bot), error => error.code === 'INVALID_MODEL');
      assert.throws(() => f.runDesktopToolChat(f.event, 'owned_invalid_tool', {}, f.bot, f.config.effective(f.bot.providerId)), error => error.code === 'INVALID_MODEL');
      await assert.rejects(f.chat(f.event, { streamId: 'owned_invalid_plain', botId: f.bot.id, model: 'renderer-fallback', messages: [{ role: 'user', content: 'owned prompt' }] }), error => error.code === 'INVALID_MODEL');
    }
    assert.equal(f.requests.length, 0); assert.equal(f.ledger.list().length, 0); assert.equal(f.history.data.runs.length, 0);
  });
  await check('未知或无凭据连接仍拒绝，绑定CLI继续独立且不要求API模型', async f => {
    for (const providerId of ['missing', 'empty']) {
      if (providerId === 'empty') assert(f.config.upsertProfile({ id: 'empty', baseUrl: f.base + '/empty/v1', model: 'empty-model' }).ok);
      f.bot.providerId = providerId;
      await assert.rejects(f.chat(f.event, { streamId: 'owned_wrong_provider', botId: f.bot.id, messages: [{ role: 'user', content: 'owned prompt' }] }));
    }
    f.bot.agent = { id: 'owned-cli', transport: 'cli' }; f.bot.model = 'custom';
    const result = await f.chat(f.event, { streamId: 'owned_native', botId: f.bot.id, messages: [{ role: 'user', content: 'owned prompt' }] });
    assert(result.native); assert.equal(f.nativeCalls(), 1); assert.equal(f.requests.length, 0);
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); console.log((results.filter(r => r.startsWith('PASS')).length) + '/' + results.length + ' passed'); if (results.some(r => r.startsWith('FAIL'))) process.exitCode = 1; });
