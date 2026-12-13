'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BotHealthCenter, summarizeBotUsage, identityOf, layersOf } = require('../src/bot-health-center');
const { activityId } = require('../src/bot-activity-host');

const BOT = {
  id: 'bot_a', name: 'Alpha', providerId: 'deepseek', model: 'deepseek-flash',
  harness: 'dsh', toolsEnabled: true,
};
const IDENTITY = {
  apiKey: 'sk-test-secret-abcdef123456', baseUrl: 'https://api.example.test/v1',
  model: 'deepseek-flash', providerId: 'deepseek',
};
const BINDING = { ok: true, executorId: 'dsh', transport: '' };
const WIRING = { ok: true, harness: 'dsh', evidence: 'static' };
const KEY = IDENTITY.apiKey;

function describeApi(bot) {
  return {
    identity: {
      apiKey: IDENTITY.apiKey, baseUrl: IDENTITY.baseUrl,
      model: String(bot.model || ''), providerId: IDENTITY.providerId,
    },
    binding: BINDING,
    wiring: WIRING,
  };
}

function chatFixture(options = {}) {
  const calls = [];
  const chat = async (request) => {
    calls.push({
      tools: Array.isArray(request.tools) ? request.tools.map((tool) => tool.function.name) : [],
      messages: request.messages,
    });
    if (options.throwOn) throw options.throwOn;
    if (Array.isArray(request.tools) && request.tools.length) {
      if (options.tool === 'missing') return { text: '好的', tool_calls: [] };
      if (options.tool === 'other') return { text: '', tool_calls: [{ function: { name: 'other_tool', arguments: '{}' } }] };
      return { text: '', tool_calls: [{ function: { name: 'health_ping', arguments: '{"ok":true}' } }] };
    }
    if (options.hello === 'empty') return { text: '   ' };
    return { text: options.hello || '你好！有什么可以帮你？' };
  };
  return { chat, calls };
}

async function run() {
  const results = [];
  async function check(name, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-health-center-'));
    try { await fn(dir); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  await check('健康中心：未检测时只给三层静态行，不发任何请求', async (dir) => {
    const center = new BotHealthCenter(dir);
    const rows = center.rows([BOT], describeApi);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'unchecked');
    assert.equal(rows[0].score, null);
    assert.equal(rows[0].layers.bot.status, 'healthy');
    assert.equal(rows[0].layers.harness.status, 'healthy');
    assert.equal(rows[0].layers.model.status, 'unchecked');
    assert.equal(rows[0].avatar, '');
    assert.equal(rows[0].color, '');
    assert(!fs.existsSync(center.file));
    const avatarRows = center.rows([{
      ...BOT, avatar: 'pal-whale', color: '#075bff', createdAt: 12345, avatarChoice: 'manual',
    }], describeApi);
    assert.equal(avatarRows[0].avatar, 'pal-whale');
    assert.equal(avatarRows[0].color, '#075bff');
    assert.equal(avatarRows[0].createdAt, 12345);
    assert.equal(avatarRows[0].avatarChoice, 'manual');
  });

  await check('健康中心：绑定、Harness、模型全部通过时三层都是 100', async (dir) => {
    const center = new BotHealthCenter(dir);
    const { chat, calls } = chatFixture();
    const receipt = await center.check(BOT, {
      identity: IDENTITY, chat, wiring: WIRING, binding: BINDING,
    });
    assert.equal(receipt.status, 'healthy');
    assert.equal(receipt.score, 100);
    assert.equal(receipt.bottleneck, 'bot');
    assert.deepEqual(receipt.checks.map((row) => row.id), ['binding', 'config', 'hello', 'tools', 'wiring']);
    assert(receipt.checks.every((row) => row.status === 'pass'));
    assert.equal(receipt.layers.bot.score, 100);
    assert.equal(receipt.layers.harness.score, 100);
    assert.equal(receipt.layers.model.score, 100);
    assert.equal(calls.length, 2);
    assert(calls[0].messages[0].content.includes('你好'));
    assert.deepEqual(calls[1].tools, ['health_ping']);
    assert(receipt.checks.find((row) => row.id === 'hello').sample.includes('你好'));
  });

  await check('健康中心：不需要工具的 Bot 工具失败只降低模型层并标待改善', async (dir) => {
    const center = new BotHealthCenter(dir);
    const { chat } = chatFixture({ tool: 'missing' });
    const receipt = await center.check({ ...BOT, toolsEnabled: false }, {
      identity: IDENTITY, chat, wiring: WIRING, binding: BINDING,
    });
    assert.equal(receipt.layers.model.score, 65);
    assert.equal(receipt.layers.model.status, 'degraded');
    assert.equal(receipt.layers.harness.status, 'healthy');
    assert.equal(receipt.status, 'degraded');
    assert.equal(receipt.checks.find((row) => row.id === 'tools').detailCode, 'tool_missing');
  });

  await check('健康中心：需要工具的 Bot 工具失败是必要检查失败', async (dir) => {
    const center = new BotHealthCenter(dir);
    const { chat } = chatFixture({ tool: 'missing' });
    const receipt = await center.check(BOT, {
      identity: IDENTITY, chat, wiring: WIRING, binding: BINDING,
    });
    assert.equal(receipt.layers.model.score, 59);
    assert.equal(receipt.layers.model.status, 'unhealthy');
    assert.equal(receipt.status, 'unhealthy');
    assert.equal(receipt.bottleneck, 'model');
  });

  await check('健康中心：模型 401 只把模型层判坏，Harness 和 Bot 保持独立证据', async (dir) => {
    const center = new BotHealthCenter(dir);
    const error = Object.assign(new Error('401 for key ' + KEY + ' at https://api.example.test/v1?token=' + KEY),
      { code: 'API_ERROR', status: 401 });
    const { chat } = chatFixture({ throwOn: error });
    const receipt = await center.check(BOT, {
      identity: IDENTITY, chat, wiring: WIRING, binding: BINDING,
    });
    assert.equal(receipt.layers.bot.score, 100);
    assert.equal(receipt.layers.harness.score, 100);
    assert.equal(receipt.layers.model.score, 31);
    assert.equal(receipt.layers.model.status, 'unhealthy');
    assert.equal(receipt.status, 'unhealthy');
    assert.equal(receipt.bottleneck, 'model');
    const hello = receipt.checks.find((row) => row.id === 'hello');
    assert.equal(hello.detailCode, 'api_error');
    assert.equal(hello.httpStatus, 401);
    const persisted = fs.readFileSync(center.file, 'utf8');
    assert(!persisted.includes(KEY));
    assert(!persisted.includes('api.example.test/v1?token'));
    const reread = new BotHealthCenter(dir).rows([BOT], describeApi)[0];
    assert.equal(reread.status, 'unhealthy');
    assert.equal(reread.layers.model.status, 'unhealthy');
    assert(reread.checks.every((row) => !JSON.stringify(row).includes(KEY)));
  });

  await check('健康中心：429 后冷却 60 秒，force不能提前重试', async (dir) => {
    let now = 1000;
    const center = new BotHealthCenter(dir, { now: () => now });
    const error = Object.assign(new Error('rate limited'), { code: 'API_ERROR', status: 429 });
    const { chat, calls } = chatFixture({ throwOn: error });
    const first = await center.check(BOT, {
      identity: IDENTITY, chat, wiring: WIRING, binding: BINDING,
    });
    assert.equal(first.layers.model.score, 31);
    assert.equal(first.status, 'degraded');
    assert.equal(first.layers.model.status, 'degraded');
    assert.equal(first.restUntil, 61000);
    assert.equal(first.cooling, true);
    assert.equal(calls.length, 1);

    const skipped = await center.check(BOT, {
      identity: IDENTITY, chat, wiring: WIRING, binding: BINDING,
    });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.cooling, true);
    assert.equal(calls.length, 1, 'bulk checks must not spend another request during rest');

    const forced = await center.check(BOT, {
      identity: IDENTITY, chat, wiring: WIRING, binding: BINDING, force: true,
    });
    assert.equal(forced.cooling, true);
    assert.equal(calls.length, 1, 'force is not authority to bypass rest');

    const reread = new BotHealthCenter(dir, { now: () => now }).rows([BOT], describeApi)[0];
    assert.equal(reread.restUntil, 61000);
    assert.equal(reread.cooling, true);

    now = 61001;
    assert.equal(center.rows([BOT], describeApi)[0].cooling, false);
  });

  await check('健康中心：同配置的多个 Bot 只发一轮模型请求并共享模型证据', async (dir) => {
    const center = new BotHealthCenter(dir);
    const { chat, calls } = chatFixture();
    const twin = { ...BOT, id: 'bot_b', name: 'Beta' };
    await Promise.all([
      center.check(BOT, { identity: IDENTITY, chat, wiring: WIRING, binding: BINDING }),
      center.check(twin, { identity: IDENTITY, chat, wiring: WIRING, binding: BINDING }),
    ]);
    assert.equal(calls.length, 2, 'only one hello + one tool probe');
    const rows = center.rows([BOT, twin], describeApi);
    assert.equal(rows[0].sharedWith, 2);
    assert.equal(rows[1].sharedWith, 2);
    assert.equal(rows[0].layers.model.score, 100);
  });

  await check('共享模型缓存和批次不共享binding/wiring/tools要求，落盘仅模型证据', async (dir) => {
    const center = new BotHealthCenter(dir);
    const { chat, calls } = chatFixture({ tool: 'missing' });
    const [a, b] = await Promise.all([
      center.check(BOT, { identity: IDENTITY, chat, batchId: 'one', binding: { ok: false }, wiring: WIRING }),
      center.check({ ...BOT, toolsEnabled: false }, { identity: IDENTITY, chat, batchId: 'one', binding: BINDING,
        wiring: { ok: false, detailCode: 'owner_unknown' } }),
    ]);
    assert.equal(a.layers.bot.status, 'unhealthy');
    assert.equal(b.layers.bot.status, 'healthy');
    assert.equal(a.layers.harness.status, 'healthy');
    assert.equal(b.layers.harness.status, 'unhealthy');
    assert.equal(a.layers.model.status, 'unhealthy');
    assert.equal(b.layers.model.status, 'degraded');
    const [later] = await Promise.all([
      center.check({ ...BOT, id: 'bot_c' }, { identity: IDENTITY, chat, batchId: 'one', binding: BINDING, wiring: WIRING }),
      center.check({ ...BOT, id: 'bot_d' }, { identity: IDENTITY, chat, batchId: 'one', binding: BINDING, wiring: WIRING }),
    ]);
    assert.equal(later.layers.bot.status, 'healthy');
    assert.equal(calls.length, 2, 'later wave in one batch reuses probes');
    assert.equal(later.shared, true);
    const stored = Object.values(JSON.parse(fs.readFileSync(center.file)).receipts)[0];
    assert.deepEqual(stored.checks.map((r) => r.id), ['config', 'hello', 'tools']);
    center.endBatch('one');
    await center.check(BOT, { identity: IDENTITY, chat, batchId: 'two', binding: BINDING, wiring: WIRING });
    assert.equal(calls.length, 4);
  });

  await check('批次加入别批inflight后仍记住模型证据供第二波复用', async (dir) => {
    const center = new BotHealthCenter(dir);
    const { chat, calls } = chatFixture();
    const a = center.check(BOT, { identity: IDENTITY, chat, batchId: 'a' });
    const b = center.check(BOT, { identity: IDENTITY, chat, batchId: 'b' });
    await Promise.all([a, b]);
    await center.check(BOT, { identity: IDENTITY, chat, batchId: 'b' });
    assert.equal(calls.length, 2);
    center.endBatch('a'); center.endBatch('b');
  });

  await check('hello拒绝/认证/服务错误均不发tools，保留HTTP状态', async (dir) => {
    const center = new BotHealthCenter(dir);
    for (const status of [401, 429, 503]) {
      const { chat, calls } = chatFixture({ throwOn: Object.assign(new Error('upstream'), { code: 'API_ERROR', status }) });
      const result = await center.check(BOT, { identity: { ...IDENTITY, model: 'fixture-' + status }, chat, force: true });
      assert.equal(calls.length, 1);
      assert.equal(result.checks.find((r) => r.id === 'hello').httpStatus, status);
      assert.equal(result.checks.find((r) => r.id === 'tools').detailCode, 'hello_not_passed');
    }
  });

  await check('cooldown缓存也登记batch，跨retry时刻同批后续波次不再请求', async (dir) => {
    let now = 1000;
    const center = new BotHealthCenter(dir, { now: () => now });
    const { chat, calls } = chatFixture({ throwOn: Object.assign(new Error('rate'), { code: 'API_ERROR', status: 429 }) });
    await center.check(BOT, { identity: IDENTITY, chat, batchId: 'prior' }); center.endBatch('prior');
    const first = await center.check(BOT, { identity: IDENTITY, chat, batchId: 'same' });
    assert.equal(first.skipped, true); now = 61001;
    const second = await center.check(BOT, { identity: IDENTITY, chat, batchId: 'same', force: true });
    assert.equal(second.shared, true); assert.equal(calls.length, 1);
    center.endBatch('same');
    await center.check(BOT, { identity: IDENTITY, chat, batchId: 'next' });
    assert.equal(calls.length, 2, 'new batch may retry only after restUntil');
  });

  await check('401/403同identity即使force和TTL过期仍只读旧失败，新凭据允许重探', async (dir) => {
    let now = 1000;
    const center = new BotHealthCenter(dir, { now: () => now, ttlMs: 100 });
    for (const status of [401, 403]) {
      const identity = { ...IDENTITY, model: 'auth-' + status };
      const { chat, calls } = chatFixture({ throwOn: Object.assign(new Error('auth'), { code: 'API_ERROR', status }) });
      await center.check(BOT, { identity, chat, batchId: 'prior-' + status }); now += 1000;
      const reused = await new BotHealthCenter(dir, { now: () => now }).check(BOT, { identity, chat, force: true, batchId: 'again-' + status });
      assert.equal(reused.retryBlocked, 'authentication_identity_unchanged');
      assert.equal(reused.skipped, true); assert.equal(calls.length, 1);
      await center.check(BOT, { identity: { ...identity, apiKey: 'rotated-fixture-key' }, chat });
      assert.equal(calls.length, 2);
    }
  });

  await check('429/503保留Retry-After秒、日期或duration，force不越过过期receipt的冷却', async (dir) => {
    let now = Date.UTC(2026, 10, 12, 12);
    for (const [index, meta] of [
      { headers: { 'Retry-After': '120' } },
      { headers: { 'retry-after': new Date(now + 180000).toUTCString() } },
      { retryAfterMs: 240000, retryAfter: 120 },
    ].entries()) {
      const identity = { ...IDENTITY, model: 'retry-' + index };
      const center = new BotHealthCenter(dir, { now: () => now, ttlMs: 100 });
      const error = Object.assign(new Error('rate'), { code: 'API_ERROR', status: index === 1 ? 503 : 429 }, meta);
      const { chat, calls } = chatFixture({ throwOn: error });
      const first = await center.check(BOT, { identity, chat });
      assert.equal(first.restUntil - now, [120000, 180000, 240000][index]);
      const retryAt = first.restUntil; now += 101;
      const cached = await new BotHealthCenter(dir, { now: () => now }).check(BOT, { identity, chat, force: true });
      assert.equal(cached.skipped, true); assert.equal(calls.length, 1);
      now = retryAt;
      await center.check(BOT, { identity, chat, force: true }); assert.equal(calls.length, 2);
      // Keep the date-based case independent of the preceding clock advance.
      now = Date.UTC(2026, 10, 12, 12);
    }
  });

  await check('健康中心：未配置凭据时模型层为 0，且不再请求模型', async (dir) => {
    const center = new BotHealthCenter(dir);
    const { chat, calls } = chatFixture();
    const receipt = await center.check(BOT, {
      identity: { apiKey: '', baseUrl: 'https://api.example.test/v1', model: 'm', providerId: 'deepseek' },
      chat, wiring: WIRING, binding: BINDING,
    });
    assert.equal(receipt.checks.find((row) => row.id === 'config').detailCode, 'no_key');
    assert.equal(receipt.checks.find((row) => row.id === 'hello').status, 'skip');
    assert.equal(receipt.checks.find((row) => row.id === 'tools').status, 'skip');
    assert.equal(calls.length, 0);
    assert.equal(receipt.layers.model.score, 0);
    assert.equal(receipt.layers.model.status, 'unhealthy');
    assert.equal(receipt.status, 'unhealthy');
  });

  await check('健康中心：Bot 绑定坏了只坏 Bot 层，模型和 Harness 证据保留', async (dir) => {
    const center = new BotHealthCenter(dir);
    const { chat } = chatFixture();
    const receipt = await center.check(BOT, {
      identity: IDENTITY, chat, wiring: WIRING,
      binding: { ok: false, detailCode: 'binding_invalid', reason: '执行器绑定已变化' },
    });
    assert.equal(receipt.layers.bot.score, 0);
    assert.equal(receipt.layers.bot.status, 'unhealthy');
    assert.equal(receipt.layers.harness.score, 100);
    assert.equal(receipt.layers.model.score, 100);
    assert.equal(receipt.status, 'unhealthy');
    assert.equal(receipt.bottleneck, 'bot');
  });

  await check('健康中心：Harness 锁住时模型仍可显示健康，总体由 Harness 判定失败', async (dir) => {
    const center = new BotHealthCenter(dir);
    const { chat } = chatFixture();
    const receipt = await center.check(BOT, {
      identity: IDENTITY, chat, binding: BINDING,
      wiring: { ok: false, harness: 'dsh', detailCode: 'harness_locked', reason: 'DSH 仍保留执行锁' },
    });
    assert.equal(receipt.layers.bot.score, 100);
    assert.equal(receipt.layers.harness.score, 0);
    assert.equal(receipt.layers.harness.status, 'unhealthy');
    assert.equal(receipt.layers.model.score, 100);
    assert.equal(receipt.status, 'unhealthy');
    assert.equal(receipt.bottleneck, 'harness');
    assert.equal(receipt.checks.find((row) => row.id === 'wiring').detailCode, 'harness_locked');
  });

  await check('健康中心：TTL 过期只附加 stale，不篡改三层健康证据', async (dir) => {
    let now = 1000;
    const center = new BotHealthCenter(dir, { ttlMs: 500, now: () => now });
    const { chat } = chatFixture();
    await center.check(BOT, { identity: IDENTITY, chat, wiring: WIRING, binding: BINDING });
    assert.equal(new BotHealthCenter(dir, { ttlMs: 500, now: () => now }).inspect(IDENTITY).status, 'healthy');
    now = 5000;
    const stale = center.inspect(IDENTITY);
    assert.equal(stale.status, 'stale');
    assert.equal(stale.overall, 'healthy');
    assert.equal(stale.layers.model.status, 'healthy');
  });

  await check('健康中心：外部执行器是未验证而非 0 分失败', async (dir) => {
    const center = new BotHealthCenter(dir);
    const rows = center.rows([{ ...BOT, id: 'bot_ext' }], () => ({
      identity: null,
      external: true,
      status: 'unverified',
      detailCode: 'native_executor',
      binding: BINDING,
      wiring: { ok: false, status: 'unverified', detailCode: 'native_unprobed', harness: 'agent:codex' },
    }));
    assert.equal(rows[0].status, 'unverified');
    assert.equal(rows[0].external, true);
    assert.equal(rows[0].score, null);
    assert.equal(rows[0].layers.bot.score, 100);
    assert.equal(rows[0].layers.harness.score, null);
    assert.equal(rows[0].layers.model.score, null);
  });

  await check('健康中心：模型连接去重键区分 provider，并且不保存原始凭据', async () => {
    const one = identityOf({ ...IDENTITY, providerId: 'provider-a' });
    const two = identityOf({ ...IDENTITY, providerId: 'provider-b' });
    assert.notEqual(one, two);
    assert(!one.includes(KEY));
    const layers = layersOf([
      { id: 'binding', status: 'pass', detailCode: 'binding_ok' },
      { id: 'wiring', status: 'pass', detailCode: 'wiring_ok' },
      { id: 'config', status: 'pass', detailCode: 'config_ok' },
      { id: 'hello', status: 'pass', detailCode: 'reply_ok' },
      { id: 'tools', status: 'pass', detailCode: 'tool_ok' },
    ], { toolsEnabled: true });
    assert.equal(layers.bot.status, 'healthy');
    assert.equal(layers.harness.status, 'healthy');
    assert.equal(layers.model.status, 'healthy');
  });

  await check('健康中心：写盘失败只记警告，不丢弃本次内存结果', async (dir) => {
    const center = new BotHealthCenter(dir, { ttlMs: 1000, now: () => 2000 });
    const { chat } = chatFixture();
    const blocker = path.join(dir, 'bot-health-center.json');
    fs.mkdirSync(blocker);
    const receipt = await center.check(BOT, { identity: IDENTITY, chat, wiring: WIRING, binding: BINDING });
    assert.equal(receipt.score, 100);
    assert(center.warning);
    assert.equal(center.inspect(IDENTITY).status, 'healthy');
  });

  await check('健康中心：跨消息、tool-history 与 bot-activity 精确去重统计发言次数与 Token', async (dir) => {
    const center = new BotHealthCenter(dir);
    const hostId = 'local_host_test';
    const actId1 = activityId(hostId, 'chat', 'run_shared_1');
    const botA = {
      ...BOT,
      id: 'bot_usage_a',
      messages: [
        { id: 'u1', role: 'user', text: 'hello', ts: 1000 },
        {
          id: 'b1', role: 'bot', text: 'hi', ts: 1100, runId: 'run_shared_1',
          usage: { prompt_tokens: 8000, completion_tokens: 289, total_tokens: 8289 },
        },
        { id: 'u2', role: 'user', text: 'more', ts: 2000 },
        {
          id: 'b2', role: 'assistant', text: 'done', ts: 2200,
          usage: { input_tokens: 1500, output_tokens: 500 },
        },
      ],
    };
    const botCli = {
      ...BOT,
      id: 'bot_usage_cli',
      messages: [
        { id: 'u3', role: 'user', text: 'q', ts: 3000 },
        { id: 'b3', role: 'bot', text: 'cli answer', ts: 3100 },
      ],
    };
    const telemetry = {
      activityRecords: [
        {
          id: actId1, hostId, botId: 'bot_usage_a', source: 'chat', kind: 'invocation',
          startedAt: 1050, endedAt: 1105, status: 'done',
          usage: { prompt_tokens: 8000, completion_tokens: 289, total_tokens: 8289, prompt_cache_hit_tokens: 2000 },
        },
      ],
      toolRuns: [
        // Duplicate of run_shared_1: must NOT double-count invocations or tokens
        {
          id: 'run_shared_1', botId: 'bot_usage_a', startedAt: 1050, endedAt: 1105,
          usage: { prompt_tokens: 8000, completion_tokens: 289, total_tokens: 8289 },
        },
        // Background task run not in chat messages: MUST be added once
        {
          id: 'run_bg_2', botId: 'bot_usage_a', startedAt: 4000, endedAt: 4500,
          usage: { prompt_tokens: 4000, completion_tokens: 211, total_tokens: 4211 },
        },
      ],
      groups: [
        {
          id: 'grp_1',
          messages: [
            { id: 'gm1', role: 'bot', botId: 'bot_usage_a', text: 'group reply', ts: 5000 },
          ],
        },
      ],
      callStats: {
        status: 'recorded',
        bots: { bot_usage_cli: { total: 4, chat: 4, task: 0, space: 0 } },
      },
      tasks: [
        { id: 'task_collab_1', dispatchSource: 'bot', delegatorBotId: 'bot_usage_a', botId: 'bot_usage_cli', status: 'done' },
      ],
      meetings: [
        {
          id: 'meet_1',
          participantBotIds: ['bot_usage_a', 'bot_usage_cli'],
          messages: [
            { id: 'mm1', role: 'bot', speakerBotId: 'bot_usage_cli', text: 'meeting ping', at: 5500 },
          ],
        },
      ],
    };
    const rows = center.rows([
      { ...botA, name: 'AlphaBot', avatar: 'pal-shiba', color: '#f59e0b' },
      { ...botCli, name: 'CliBot', avatar: 'blob-mint', color: '#10b981' },
    ], describeApi, telemetry);
    assert.deepEqual(rows[0].usage, {
      botReplies: 3, // 2 direct + 1 group
      userMessages: 2,
      totalMessages: 5,
      invocations: 2, // run_shared_1 (deduped across 3 sources) + run_bg_2
      meteredRuns: 3, // run_shared_1 + msg b2 + run_bg_2
      inputTokens: 13500, // 8000 + 1500 + 4000
      outputTokens: 1000, // 289 + 500 + 211
      totalTokens: 14500, // 8289 + 2000 + 4211
      cachedTokens: 2000,
      partnerCount: 1,
      botInteractions: 2, // 1 delegation + 1 meeting turn
      topPartner: {
        botId: 'bot_usage_cli',
        name: 'CliBot',
        avatar: 'blob-mint',
        color: '#10b981',
        delegations: 1,
        chatRooms: 1,
        chatTurns: 1,
        interactions: 2,
      },
      spaces: [],
      spaceCount: 0,
      lastActiveAt: 5000,
    });
    assert.deepEqual(rows[1].usage, {
      botReplies: 2, // 1 direct + 1 meeting turn
      userMessages: 1,
      totalMessages: 3,
      invocations: 4, // reconciled from callStats
      meteredRuns: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedTokens: 0,
      partnerCount: 1,
      botInteractions: 2,
      topPartner: {
        botId: 'bot_usage_a',
        name: 'AlphaBot',
        avatar: 'pal-shiba',
        color: '#f59e0b',
        delegations: 1,
        chatRooms: 1,
        chatTurns: 1,
        interactions: 2,
      },
      spaces: [],
      spaceCount: 0,
      lastActiveAt: 5500,
    });
    const standalone = summarizeBotUsage({ id: 'bot_empty', messages: [] });
    assert.equal(standalone.botReplies, 0);
    assert.equal(standalone.totalTokens, 0);
    assert.equal(standalone.lastActiveAt, null);
  });

  // Organization spaces: membership/leadership classification plus where
  // recorded activity and named rooms actually happened. Damaged organization
  // data fails closed instead of inventing memberships.
  await check('space index: membership, activity and rooms merge per space', async () => {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-health-spaces-'));
    try {
      const center2 = new BotHealthCenter(dir2);
      const bots2 = [
        { ...BOT, id: 'bot_lead', name: 'LeaderBot', messages: [] },
        { ...BOT, id: 'bot_member', name: 'MemberBot', messages: [] },
        { ...BOT, id: 'bot_outsider', name: 'OutsiderBot', messages: [] },
      ];
      const telemetry2 = {
        activityRecords: [
          { id: 'act_sp1_a', hostId: 'h', botId: 'bot_lead', source: 'space', kind: 'invocation',
            startedAt: 1000, endedAt: 1200, status: 'done', spaceId: 'space_1' },
          { id: 'act_sp1_b', hostId: 'h', botId: 'bot_lead', source: 'space', kind: 'invocation',
            startedAt: 2000, endedAt: 2400, status: 'done', spaceId: 'space_1' },
          { id: 'act_nospace', hostId: 'h', botId: 'bot_lead', source: 'chat', kind: 'invocation',
            startedAt: 3000, endedAt: 3100, status: 'done' },
        ],
        groups: [
          { id: 'conv_space_1', name: '客户支持空间群聊',
            messages: [{ role: 'bot', botId: 'bot_member', ts: 2600 }] },
          { id: 'room_unnamed',
            messages: [{ role: 'bot', botId: 'bot_member', ts: 2700 }] },
        ],
        organization: {
          status: 'ready',
          organization: {
            primaryBotId: 'bot_lead',
            botIds: ['bot_lead', 'bot_member', 'bot_outsider'],
            spaces: [
              { id: 'space_1', name: '客户支持空间', leaderBotId: 'bot_lead',
                memberBotIds: ['bot_lead', 'bot_member'], groupConversationId: 'conv_space_1' },
            ],
          },
        },
      };
      const rows2 = center2.rows(bots2, describeApi, telemetry2);
      const byId = Object.fromEntries(rows2.map((row) => [row.id, row.usage]));
      assert.deepEqual(byId.bot_lead.spaces, [{
        spaceId: 'space_1', name: '客户支持空间', replies: 0, invocations: 2,
        lastActiveAt: 2400, role: 'leader',
      }]);
      assert.equal(byId.bot_lead.spaceCount, 1);
      assert.deepEqual(byId.bot_member.spaces, [{
        spaceId: 'space_1', name: '客户支持空间', replies: 1, invocations: 0,
        lastActiveAt: 2600, role: 'member',
      }]);
      assert.equal(byId.bot_member.spaceCount, 1);
      assert.deepEqual(byId.bot_outsider.spaces, []);
      assert.equal(byId.bot_outsider.spaceCount, 0);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });

  await check('space index: broken organization fails closed to zero spaces', async () => {
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-health-spaces-bad-'));
    try {
      const center3 = new BotHealthCenter(dir3);
      const rows3 = center3.rows([{ ...BOT }], describeApi, {
        organization: { status: 'ready', organization: { spaces: 'not-an-array' } },
      });
      assert.deepEqual(rows3[0].usage.spaces, []);
      assert.equal(rows3[0].usage.spaceCount, 0);
    } finally {
      fs.rmSync(dir3, { recursive: true, force: true });
    }
  });

  await check('R12: 429、402 与 insufficient_quota 判为黄色 degraded，401/500/no_key 保持 unhealthy', async (dir) => {
    const center = new BotHealthCenter(dir);
    for (const [idx, caseSpec] of [
      { error: Object.assign(new Error('Too Many Requests'), { code: 'API_ERROR', status: 429 }), model: 'm-429', expected: 'degraded', expectedScore: 31 },
      { error: Object.assign(new Error('Payment Required'), { code: 'API_ERROR', status: 402 }), model: 'm-402', expected: 'degraded', expectedScore: 31 },
      { error: Object.assign(new Error('insufficient_quota: billing limit'), { code: 'API_ERROR', status: 400 }), model: 'm-quota', expected: 'degraded', expectedScore: 31 },
      { error: Object.assign(new Error('Unauthorized'), { code: 'API_ERROR', status: 401 }), model: 'm-401', expected: 'unhealthy', expectedScore: 31 },
      { error: Object.assign(new Error('Server Error'), { code: 'API_ERROR', status: 500 }), model: 'm-500', expected: 'unhealthy', expectedScore: 31 },
    ].entries()) {
      const { chat } = chatFixture({ throwOn: caseSpec.error });
      const res = await center.check(BOT, {
        identity: { ...IDENTITY, model: caseSpec.model },
        chat,
        wiring: WIRING,
        binding: BINDING,
        force: true,
      });
      assert.equal(res.status, caseSpec.expected, `case ${idx} (${caseSpec.model}) status`);
      assert.equal(res.layers.model.status, caseSpec.expected, `case ${idx} (${caseSpec.model}) model status`);
      assert.equal(res.layers.model.score, caseSpec.expectedScore, `case ${idx} (${caseSpec.model}) score`);
    }
    const noKeyRes = await center.check(BOT, {
      identity: { ...IDENTITY, apiKey: '', model: 'm-nokey' },
      wiring: WIRING,
      binding: BINDING,
      force: true,
    });
    assert.equal(noKeyRes.status, 'unhealthy');
    assert.equal(noKeyRes.layers.model.status, 'unhealthy');
    assert.equal(noKeyRes.layers.model.score, 0);
  });

  return results;
}

module.exports = { run };

if (require.main === module) {
  run().then((results) => {
    for (const line of results) console.log(line);
    const failed = results.filter((line) => line.startsWith('FAIL'));
    process.exitCode = failed.length ? 1 : 0;
  });
}
