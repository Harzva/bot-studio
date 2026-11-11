'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BotHealthCenter, identityOf, layersOf } = require('../src/bot-health-center');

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
    assert.equal(receipt.layers.model.score, 20);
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

  await check('健康中心：429 后冷却 60 秒，批量复用结果，强制重试才再次请求', async (dir) => {
    let now = 1000;
    const center = new BotHealthCenter(dir, { now: () => now });
    const error = Object.assign(new Error('rate limited'), { code: 'API_ERROR', status: 429 });
    const { chat, calls } = chatFixture({ throwOn: error });
    const first = await center.check(BOT, {
      identity: IDENTITY, chat, wiring: WIRING, binding: BINDING,
    });
    assert.equal(first.layers.model.score, 20);
    assert.equal(first.status, 'unhealthy');
    assert.equal(first.restUntil, 61000);
    assert.equal(first.cooling, true);
    assert.equal(calls.length, 2);

    const skipped = await center.check(BOT, {
      identity: IDENTITY, chat, wiring: WIRING, binding: BINDING,
    });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.cooling, true);
    assert.equal(calls.length, 2, 'bulk checks must not spend another request during rest');

    const forced = await center.check(BOT, {
      identity: IDENTITY, chat, wiring: WIRING, binding: BINDING, force: true,
    });
    assert.equal(forced.cooling, true);
    assert.equal(calls.length, 4, 'an explicit retry bypasses rest');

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
