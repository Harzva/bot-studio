/** 渠道运行时测试：假 Telegram + 假模型，验证「收到消息 → 四层上下文 → 回消息」全链路 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { ChannelHub } = require('../src/channel-hub');
const { Secrets } = require('../src/secrets');
const { Config } = require('../src/config');
const fakeLlm = require('./fake-server');
const fakeTg = require('./fake-telegram');

const TOKEN = '123456789:' + 'B'.repeat(35);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function update(id, chatId, text) {
  return {
    update_id: id,
    message: {
      message_id: id,
      from: { id: chatId, first_name: 'U' + chatId, username: 'u' + chatId },
      chat: { id: chatId, type: 'private', first_name: 'U' + chatId },
      date: Math.floor(Date.now() / 1000),
      text
    }
  };
}

async function waitFor(fn, label, ms) {
  const deadline = Date.now() + (ms || 5000);
  while (Date.now() < deadline) {
    let v = false;
    try { v = await fn(); } catch (e) {}
    if (v) return true;
    await sleep(40);
  }
  throw new Error('等待超时：' + (label || '条件未满足'));
}

function makeBot(id) {
  return {
    id,
    name: 'Grok 助手',
    model: 'grok-4',
    temperature: 0.6,
    persona: '你是我的常驻助手，说话直接，先给结论。',
    skills: [{ name: '网页抓取', desc: '抓网页正文并总结' }],
    memory: {
      profile: '用户偏好：先给结论再给理由，讨厌寒暄。',
      journal: [{ ts: Date.now() - 3600000, text: '确认左侧导航只管理机器人' }]
    },
    files: [],
    messages: [],
    summary: null,
    channels: { telegram: { connected: true } }
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// A real local Bot API endpoint with controllable delivery failures. No Telegram
// credentials, model calls or production userData are used by these tests.
async function unreliableTelegram(opts = {}) {
  const pending = [], attempts = [], sent = [];
  let fail = true;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const method = String(req.url).split('/').pop();
      const p = JSON.parse(body || '{}');
      const send = (result) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      };
      if (method === 'getMe') return send({ id: 123, is_bot: true, username: 'local_fixture_bot' });
      if (method === 'getUpdates') {
        const batch = pending.splice(0).filter((u) => u.update_id >= (p.offset || 0));
        return setTimeout(() => send(batch), 10);
      }
      if (method === 'sendMessage') {
        attempts.push(p);
        if (fail) {
          if (opts.loseResponse) {
            sent.push(p); // The provider accepted it, but the caller cannot know.
            return req.socket.destroy();
          }
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error_code: 503, description: 'local delivery unavailable' }));
        }
        sent.push(p);
        return send({ message_id: sent.length, chat: { id: p.chat_id }, text: p.text });
      }
      return send(true);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    push: (u) => pending.push(u), attempts, sent,
    recover: () => { fail = false; },
    close: () => new Promise((r) => server.close(r))
  };
}

async function outboxFixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-outbox-'));
  const bot = makeBot('outbox_bot');
  const make = () => new ChannelHub({ dir, config: {}, secrets: {}, getState: () => ({ bots: [bot] }), chatRunner: async () => {} });
  const hub = make();
  hub.record(bot.id).allowedChatIds = ['4242'];
  const st = { botId: bot.id, stopped: false, lastError: '', controller: new AbortController() };
  hub.running.set(bot.id, st);
  try { await fn({ dir, bot, hub, st, make }); }
  finally { await hub.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

// Hold getMe responses to order binding intent independently of network timing.
async function heldTelegram() {
  const pending = [], methods = [];
  let rejectPolls = false;
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const method = String(req.url).split('/').pop(); methods.push(method);
      const send = result => {
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      };
      if (method === 'getMe') pending.push({
        release: username => send({ id: 123, is_bot: true, username: username || 'held_fixture_bot', first_name: 'Held fixture' }),
        closed: () => res.destroyed
      });
      else if (method === 'getUpdates') setTimeout(() => {
        if (res.destroyed) return;
        if (rejectPolls) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error_code: 401, description: 'Owned old token rejected' }));
        }
        send([]);
      }, 5);
      else send(true);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: 'http://127.0.0.1:' + server.address().port, pending, methods,
    rejectPolls: value => { rejectPolls = value; },
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

async function fixture(opts, fn) {
  const o = opts || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-channel-release-'));
  const tgSrv = o.tg || await fakeTg.start(0, { pollDelay: 5 });
  const bot = makeBot('bot_release');
  if (o.agent) bot.agent = { id: 'local-test', transport: 'cli' };
  const config = { effective: () => ({ apiKey: '', baseUrl: 'http://127.0.0.1:1/v1' }), view: () => ({ summaryModel: 'test' }) };
  if (o.seed) o.seed(dir, bot);
  const secrets = new Secrets(dir);
  const hub = new ChannelHub({ dir, config, secrets, getState: () => ({ bots: [bot] }), tgApi: tgSrv.url, agentRunner: o.agentRunner });
  try {
    if (o.allow) assert.strictEqual(hub.setAccess(bot.id, o.allow).ok, true);
    if (o.start !== false) hub.start(bot.id, TOKEN);
    await fn({ dir, bot, hub, tg: tgSrv, config, secrets });
  } finally {
    hub.stopAll();
    await tgSrv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  const llmSrv = await fakeLlm.create(0);
  const tgSrv = await fakeTg.start(0, { pollDelay: 5 });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grokbot-hub-'));
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ apiKey: 'hub-key', baseUrl: llmSrv.url + '/v1' })
  );
  const config = new Config(dir);
  const secrets = new Secrets(dir);

  const bot = makeBot('bot_hub');
  const state = { bots: [bot] };
  const hub = new ChannelHub({ dir, config, secrets, getState: () => state, tgApi: tgSrv.url });
  assert.strictEqual(hub.setAccess(bot.id, ['4242', '9999']).ok, true);
  const evts = [];
  hub.on('message', (m) => evts.push(m));
  hub.on('status', (s) => evts.push({ status: s }));

  await check('绑定：Token 换到 bot 身份并存进 secrets.json', async () => {
    const r = await hub.bind(bot.id, TOKEN);
    assert.strictEqual(r.ok, true, r.message || '绑定失败');
    assert.strictEqual(r.username, 'grok_test_bot');
    assert.strictEqual(secrets.get(bot.id, 'telegram'), TOKEN);
    const raw = fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8');
    assert.ok(raw.indexOf(TOKEN) >= 0, 'secrets.json 里没有 Token');
  });

  await check('Token 只进 secrets.json，不进 channels.json', async () => {
    await waitFor(() => fs.existsSync(path.join(dir, 'channels.json')), 'channels.json 落盘');
    const raw = fs.readFileSync(path.join(dir, 'channels.json'), 'utf8');
    assert.ok(raw.indexOf(TOKEN) < 0, 'Token 泄漏进 channels.json');
  });

  await check('secrets.json 权限 600', async () => {
    const mode = (fs.statSync(path.join(dir, 'secrets.json')).mode & 0o777).toString(8);
    assert.strictEqual(mode, '600');
  });

  await check('Token 格式不对：本地就拒，不发请求', async () => {
    const r = await hub.bind(bot.id, 'abc');
    assert.strictEqual(r.ok, false);
    assert.ok(/格式/.test(r.message), r.message);
  });

  await check('收到消息 → 四层上下文送模型 → 回复回到 Telegram', async () => {
    tgSrv.push(update(1, 4242, '你好，帮我看下今天的计划'));
    await waitFor(() => tgSrv.sent.length >= 1, 'Telegram 收到回复');
    const req = llmSrv.requests.find((r) => r && r.stream === false);
    assert.ok(req, '模型接口没收到请求');
    const sys = String(req.messages[0].content);
    assert.ok(sys.includes('常驻助手'), '人设层没带上');
    assert.ok(sys.includes('先给结论'), '记忆层（profile）没带上');
    assert.ok(sys.includes('网页抓取'), '技能卡没带上');
    const last = req.messages[req.messages.length - 1];
    assert.strictEqual(last.role, 'user');
    assert.strictEqual(last.content, '你好，帮我看下今天的计划');
    assert.strictEqual(req.temperature, 0.6);
    const rec = tgSrv.sent[sgFind(tgSrv.sent, '4242')];
    assert.ok(rec.text.includes('假模型回复'), '回复内容不对：' + rec.text);
    assert.ok(evts.some((e) => e && e.dir === 'in' && e.botId === bot.id), '界面没收到「有消息进来」事件');
  });

  await check('会话按 chatId 隔离，不串台', async () => {
    tgSrv.push(update(2, 9999, '另一个人问：明天天气如何'));
    await waitFor(() => tgSrv.sent.filter((s) => String(s.chatId) === '9999').length >= 1, '第二个会话收到回复');
    const chats = hub.chats(bot.id);
    assert.strictEqual(chats.length, 2, '会话数 ' + chats.length);
    const reqs = llmSrv.requests.filter((r) => r && r.stream === false);
    const last = reqs[reqs.length - 1];
    assert.ok(
      !last.messages.some((m) => String(m.content).includes('今天的计划')),
      '第二个人的请求里带上了第一个人的原话'
    );
  });

  await check('/start 不花 token：直接回欢迎语', async () => {
    const before = llmSrv.requests.length;
    tgSrv.push(update(3, 8888, '/start'));
    await waitFor(() => tgSrv.sent.filter((s) => String(s.chatId) === '8888').length >= 1, '/start 没有回复');
    assert.strictEqual(llmSrv.requests.length, before, '命令消息不该打模型');
  });

  await check('offset 落盘：重启不重复消费旧消息', async () => {
    await waitFor(() => {
      const d = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'));
      return d.bots[bot.id] && d.bots[bot.id].offset >= 4;
    }, 'offset 没推进');
    hub.stopAll();
    const before = tgSrv.sent.length;
    const hub2 = new ChannelHub({ dir, config, secrets, getState: () => state, tgApi: tgSrv.url });
    hub2.start(bot.id, TOKEN);
    await sleep(400);
    assert.strictEqual(tgSrv.sent.length, before, '重启后重复回复了旧消息');
    hub2.stopAll();
  });

  await check('没配 API Key：明确提示，不静默失败', async () => {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'grokbot-hub-nokey-'));
    const cfg2 = { effective: () => ({ apiKey: '', baseUrl: llmSrv.url + '/v1' }), view: () => ({ summaryModel: 'test' }) };
    const sec2 = new Secrets(dir2);
    const tg2 = await fakeTg.start(0, { pollDelay: 5 });
    const hub3 = new ChannelHub({ dir: dir2, config: cfg2, secrets: sec2, getState: () => state, tgApi: tg2.url });
    assert.strictEqual(hub3.setAccess(bot.id, ['777']).ok, true);
    hub3.start(bot.id, TOKEN);
    await sleep(120);
    tg2.push(update(1, 777, '在吗'));
    await waitFor(() => tg2.sent.length >= 1, '没有给出无 Key 提示');
    assert.ok(/API Key/.test(tg2.sent[0].text), '提示内容：' + tg2.sent[0].text);
    hub3.stopAll();
    await tg2.close();
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  await check('Token 失效（401）：报错并停止轮询，不无限重试', async () => {
    const tg3 = await fakeTg.start(0, { pollDelay: 5 });
    const hub4 = new ChannelHub({ dir, config, secrets, getState: () => state, tgApi: tg3.url });
    hub4.start(bot.id, 'bad');
    await waitFor(() => !hub4.status(bot.id).running, '401 后没停下来');
    assert.ok(/Token 无效/.test(hub4.status(bot.id).lastError || ''), hub4.status(bot.id).lastError);
    await tg3.close();
  });

  hub.stopAll();
  await tgSrv.close();
  await llmSrv.close();
  fs.rmSync(dir, { recursive: true, force: true });

  for (const mirror of ['false', 'missing']) {
    await check('凭据恢复：connected ' + mirror + ' 时真实绑定、普通同步和重启保持 offset 与访问名单', async () => {
      let calls = 0;
      const agentRunner = async () => { calls++; return { text: '恢复后的本机结果' }; };
      await fixture({ start: false, agent: true, allow: ['4242'], agentRunner }, async ({ hub, bot, dir, tg, config, secrets }) => {
        if (mirror === 'false') bot.channels.telegram.connected = false;
        else delete bot.channels;
        assert.strictEqual((await hub.bind(bot.id, TOKEN)).ok, true);
        assert.strictEqual(secrets.get(bot.id, 'telegram'), TOKEN);
        assert.deepStrictEqual(hub.sync([bot]), [bot.id]);
        assert.strictEqual(hub.status(bot.id).running, true);
        tg.push(update(1, 4242, '重启前只执行一次'));
        await waitFor(() => tg.sent.length === 1 && hub.record(bot.id).receipts['1'].status === 'done', '绑定后的第一次回复');
        hub.stopAll();
        // 重启使用独立假服务，避免其破坏性取件队列被旧的已取消 HTTP 请求抢走。
        const tg2 = await fakeTg.start(0, { pollDelay: 5 });
        const hub2 = new ChannelHub({ dir, config, secrets: new Secrets(dir), getState: () => ({ bots: [bot] }), tgApi: tg2.url, agentRunner });
        try {
          assert.strictEqual(hub2.status(bot.id).offset, 2);
          assert.deepStrictEqual(hub2.access(bot.id).allowedChatIds, ['4242']);
          assert.deepStrictEqual(hub2.sync([bot]), [bot.id]);
          assert.strictEqual(hub2.status(bot.id).running, true);
          tg2.push(update(1, 4242, '不能重放的旧消息'));
          tg2.push(update(2, 9999, '不在名单里的消息'));
          await waitFor(() => hub2.status(bot.id).offset >= 3, '恢复后沿用 offset 和访问控制');
          assert.strictEqual(calls, 1);
          assert.strictEqual(tg2.sent.length, 0);
          tg2.push(update(3, 4242, '恢复后继续回复'));
          await waitFor(() => tg2.sent.length === 1, '重启恢复后的新消息');
          assert.strictEqual(calls, 2);
        } finally { hub2.stopAll(); await tg2.close(); }
      });
    });
  }

  for (const action of ['unbind', 'delete', 'stopAll', 'stop']) {
    await check('异步绑定：验证中' + action + '使旧请求失效，不保存Token或恢复轮询', async () => {
      const tg = await heldTelegram();
      await fixture({ start: false, tg }, async ({ hub, bot, dir, secrets }) => {
        const binding = hub.bind(bot.id, TOKEN);
        await waitFor(() => tg.pending.length === 1, 'getMe 请求等待');
        if (action === 'delete') hub.sync([]);
        else if (action === 'stopAll') hub.stopAll();
        else hub[action](bot.id);
        await waitFor(() => tg.pending[0].closed(), '失效验证的HTTP连接已取消');
        tg.pending[0].release();
        const result = await binding;
        assert.strictEqual(result.ok, false, '已取消的绑定不能在迟到后成功');
        assert.strictEqual(result.code, 'BIND_SUPERSEDED');
        assert.strictEqual(hub.pendingBindings.size, 0);
        assert.strictEqual(secrets.get(bot.id, 'telegram'), '');
        assert.strictEqual(new Secrets(dir).get(bot.id, 'telegram'), '');
        assert.strictEqual(hub.status(bot.id).running, false);
        assert.strictEqual(tg.methods.filter(method => method === 'getUpdates').length, 0);
      });
    });
  }

  await check('异步绑定：两个Token反序返回时仅最后一次绑定生效', async () => {
    const tg = await heldTelegram(), newerToken = '123456789:' + 'C'.repeat(35);
    await fixture({ start: false, tg }, async ({ hub, bot, dir, secrets }) => {
      const older = hub.bind(bot.id, TOKEN);
      await waitFor(() => tg.pending.length === 1, '较早 getMe');
      const newer = hub.bind(bot.id, newerToken);
      await waitFor(() => tg.pending.length === 2, '较新 getMe');
      tg.pending[1].release('newer_fixture_bot');
      assert.strictEqual((await newer).ok, true);
      tg.pending[0].release('older_fixture_bot');
      const result = await older;
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.code, 'BIND_SUPERSEDED');
      assert.strictEqual(secrets.get(bot.id, 'telegram'), newerToken);
      assert.strictEqual(new Secrets(dir).get(bot.id, 'telegram'), newerToken);
      assert.strictEqual(hub.status(bot.id).username, 'newer_fixture_bot');
      assert.strictEqual(hub.running.get(bot.id).token, newerToken);
      assert.strictEqual(hub.status(bot.id).running, true);
    });
  });

  await check('异步绑定：普通状态同步不因旧connected或尚无Token取消有效验证', async () => {
    const tg = await heldTelegram();
    await fixture({ start: false, tg }, async ({ hub, bot, secrets }) => {
      bot.channels.telegram.connected = false;
      const binding = hub.bind(bot.id, TOKEN);
      await waitFor(() => tg.pending.length === 1, '同步前 getMe');
      assert.deepStrictEqual(hub.sync([bot]), []);
      delete bot.channels;
      assert.deepStrictEqual(hub.sync([bot]), []);
      tg.pending[0].release();
      assert.strictEqual((await binding).ok, true);
      assert.strictEqual(secrets.get(bot.id, 'telegram'), TOKEN);
      assert.strictEqual(hub.status(bot.id).running, true);
    });
  });

  await check('异步绑定：实际状态删除但尚未同步时，落盘前再次核对Bot存在', async () => {
    const tg = await heldTelegram();
    await fixture({ start: false, tg }, async ({ hub, bot, secrets }) => {
      const binding = hub.bind(bot.id, TOKEN);
      await waitFor(() => tg.pending.length === 1, '删除前 getMe');
      hub.getState = () => ({ bots: [] });
      tg.pending[0].release();
      const result = await binding;
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.code, 'BOT_REMOVED');
      assert.strictEqual(secrets.get(bot.id, 'telegram'), '');
      assert.strictEqual(hub.status(bot.id).running, false);
      assert.strictEqual(hub.pendingBindings.size, 0);
    });
  });

  await check('异步绑定：旧轮询401只停止旧连接，不取消正在验证的新Token', async () => {
    const tg = await heldTelegram(), newerToken = '123456789:' + 'C'.repeat(35);
    await fixture({ start: false, tg }, async ({ hub, bot, secrets }) => {
      assert.strictEqual(secrets.set(bot.id, 'telegram', TOKEN), true);
      hub.start(bot.id, TOKEN, { username: 'old_fixture_bot' });
      const binding = hub.bind(bot.id, newerToken);
      await waitFor(() => tg.pending.length === 1, '新Token验证中');
      tg.rejectPolls(true);
      await waitFor(() => !hub.status(bot.id).running, '旧Token轮询401停止');
      assert.strictEqual(hub.pendingBindings.size, 1);
      assert.strictEqual(tg.pending[0].closed(), false, '旧连接失败不能取消新Token验证');
      tg.rejectPolls(false);
      tg.pending[0].release('newer_fixture_bot');
      assert.strictEqual((await binding).ok, true);
      assert.strictEqual(secrets.get(bot.id, 'telegram'), newerToken);
      assert.strictEqual(hub.status(bot.id).running, true);
      assert.strictEqual(hub.status(bot.id).username, 'newer_fixture_bot');
    });
  });

  await check('异步绑定：调用方取消信号中止验证且不保存凭据', async () => {
    const tg = await heldTelegram();
    await fixture({ start: false, tg }, async ({ hub, bot, secrets }) => {
      const controller = new AbortController();
      const binding = hub.bind(bot.id, TOKEN, { signal: controller.signal });
      await waitFor(() => tg.pending.length === 1, '取消前 getMe');
      controller.abort();
      const result = await binding;
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.code, 'ABORTED');
      assert.strictEqual(secrets.get(bot.id, 'telegram'), '');
      assert.strictEqual(hub.status(bot.id).running, false);
    });
  });

  await check('异步绑定：验证期间角色撤销在任何状态或凭据写入之前拒绝', async () => {
    const tg = await heldTelegram();
    await fixture({ start: false, tg }, async ({ hub, bot, dir, secrets }) => {
      let authorized = true, checked = 0;
      const before = JSON.stringify(hub.data);
      const binding = hub.bind(bot.id, TOKEN, { beforeCommit() {
        checked++;
        if (!authorized) throw Object.assign(new Error('PRIVATE_HOST_ERROR'), { code: 'SETTINGS_SCOPE_DENIED' });
      } });
      await waitFor(() => tg.pending.length === 1, '身份撤销前验证等待');
      authorized = false; tg.pending[0].release();
      const result = await binding;
      assert.strictEqual(result.ok, false); assert.strictEqual(result.code, 'SETTINGS_SCOPE_DENIED');
      assert.ok(!result.message.includes('PRIVATE_HOST_ERROR'));
      assert.strictEqual(checked, 1); assert.strictEqual(JSON.stringify(hub.data), before);
      assert.strictEqual(fs.existsSync(path.join(dir, 'channels.json')), false);
      assert.strictEqual(fs.existsSync(path.join(dir, 'secrets.json')), false);
      assert.strictEqual(secrets.get(bot.id, 'telegram'), '');
      assert.strictEqual(hub.pendingBindings.size, 0); assert.strictEqual(hub.running.size, 0);
      assert.strictEqual(tg.methods.filter(method => method === 'getUpdates').length, 0);
    });
  });

  await check('异步绑定：提交守卫先于record创建且合法同步授权可继续绑定', async () => {
    await fixture({ start: false }, async ({ hub, bot, secrets }) => {
      const order = [], record = hub.record.bind(hub);
      hub.record = id => { order.push('record'); return record(id); };
      const result = await hub.bind(bot.id, TOKEN, { beforeCommit() {
        assert.strictEqual(hub.data.bots[bot.id], undefined); order.push('guard'); return true;
      } });
      assert.strictEqual(result.ok, true); assert.strictEqual(order[0], 'guard'); assert.strictEqual(order[1], 'record');
      assert.strictEqual(secrets.get(bot.id, 'telegram'), TOKEN);
    });
  });

  await check('异步绑定：拒绝异步授权或false，不改旧身份及磁盘状态', async () => {
    for (const guard of [() => Promise.resolve(true), () => Promise.reject(new Error('async denied')), () => false]) {
      await fixture({ start: false }, async ({ hub, bot, dir, secrets }) => {
        hub.record(bot.id).info = { id: 55, username: 'retained_identity' }; hub._persist();
        const beforeMemory = JSON.stringify(hub.data), beforeDisk = fs.readFileSync(path.join(dir, 'channels.json'), 'utf8');
        const result = await hub.bind(bot.id, TOKEN, { beforeCommit: guard });
        assert.strictEqual(result.ok, false);
        assert.ok(['SETTINGS_HOST_INVALID', 'SETTINGS_SCOPE_DENIED'].includes(result.code));
        assert.strictEqual(JSON.stringify(hub.data), beforeMemory);
        assert.strictEqual(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'), beforeDisk);
        assert.strictEqual(secrets.get(bot.id, 'telegram'), ''); assert.strictEqual(hub.running.size, 0);
        await Promise.resolve();
      });
    }
  });

  await check('异步绑定：无效守卫本地拒绝，守卫内取消同样不产生写入', async () => {
    await fixture({ start: false }, async ({ hub, bot, dir, tg }) => {
      const invalid = await hub.bind(bot.id, TOKEN, { beforeCommit: 'actor' });
      assert.strictEqual(invalid.code, 'SETTINGS_HOST_INVALID'); assert.strictEqual(tg.countOf('getMe'), 0);
      const controller = new AbortController();
      const cancelled = await hub.bind(bot.id, TOKEN, { signal: controller.signal, beforeCommit() { controller.abort(); } });
      assert.strictEqual(cancelled.ok, false); assert.strictEqual(cancelled.code, 'ABORTED');
      assert.strictEqual(hub.data.bots[bot.id], undefined);
      assert.strictEqual(fs.existsSync(path.join(dir, 'channels.json')), false);
      assert.strictEqual(fs.existsSync(path.join(dir, 'secrets.json')), false);
    });
  });

  await check('凭据恢复：connected 为 true 但没有 Token 时不启动', async () => {
    await fixture({ start: false }, async ({ hub, bot, tg }) => {
      assert.strictEqual(bot.channels.telegram.connected, true);
      assert.deepStrictEqual(hub.sync([bot]), []);
      assert.strictEqual(hub.status(bot.id).running, false);
      assert.strictEqual(tg.countOf('getUpdates'), 0);
    });
  });

  await check('绑定无效机器人 ID：本地拒绝，不调用 Telegram 或保存凭据', async () => {
    await fixture({ start: false }, async ({ hub, tg, dir }) => {
      for (const id of ['../bot_release', '__proto__']) {
        const result = await hub.bind(id, TOKEN);
        assert.strictEqual(result.ok, false);
        assert.ok(result.message.includes('ID 无效'));
      }
      assert.strictEqual(tg.countOf('getMe'), 0);
      assert.strictEqual(fs.existsSync(path.join(dir, 'secrets.json')), false);
    });
  });

  await check('凭据恢复：重启后没有访问名单仍默认拒绝', async () => {
    let calls = 0;
    await fixture({ start: false, agent: true }, async ({ hub, bot, dir, tg, config }) => {
      delete bot.channels;
      assert.strictEqual((await hub.bind(bot.id, TOKEN)).ok, true);
      hub.stopAll();
      const tg2 = await fakeTg.start(0, { pollDelay: 5 });
      const hub2 = new ChannelHub({ dir, config, secrets: new Secrets(dir), getState: () => ({ bots: [bot] }), tgApi: tg2.url, agentRunner: async () => { calls++; return { text: '不应执行' }; } });
      try {
        assert.deepStrictEqual(hub2.sync([bot]), [bot.id]);
        assert.deepStrictEqual(hub2.access(bot.id).allowedChatIds, []);
        tg2.push(update(1, 4242, '未授权的恢复消息'));
        await waitFor(() => hub2.status(bot.id).offset >= 2, '恢复后的默认拒绝收件');
        assert.strictEqual(calls, 0);
        assert.strictEqual(tg2.sent.length, 0);
        assert.deepStrictEqual(hub2.chats(bot.id), []);
      } finally { hub2.stopAll(); await tg2.close(); }
    });
  });

  for (const action of ['delete', 'unbind']) {
    await check('凭据恢复：' + action + ' 后普通同步及重启不复活', async () => {
      await fixture({ start: false }, async ({ hub, bot, dir, tg, config, secrets }) => {
        assert.strictEqual((await hub.bind(bot.id, TOKEN)).ok, true);
        const bots = action === 'delete' ? [] : [bot];
        if (action === 'unbind') assert.strictEqual(hub.unbind(bot.id).ok, true);
        assert.deepStrictEqual(hub.sync(bots), []);
        assert.strictEqual(hub.status(bot.id).running, false);
        assert.strictEqual(!!secrets.get(bot.id, 'telegram'), action === 'delete');
        const hub2 = new ChannelHub({ dir, config, secrets: new Secrets(dir), getState: () => ({ bots }), tgApi: tg.url });
        try {
          assert.deepStrictEqual(hub2.sync(bots), []);
          assert.strictEqual(hub2.status(bot.id).running, false);
        } finally { hub2.stopAll(); }
      });
    });
  }

  await check('凭据恢复：渠道保存失败的绑定不留下可自动启用的新 Token', async () => {
    await fixture({ start: false }, async ({ hub, bot, dir, secrets }) => {
      bot.channels.telegram.connected = false;
      fs.mkdirSync(path.join(dir, 'channels.json'));
      const result = await hub.bind(bot.id, TOKEN);
      assert.strictEqual(result.ok, false);
      assert.ok(result.message.includes('渠道状态保存失败'));
      assert.strictEqual(hub.record(bot.id).info, null);
      assert.strictEqual(secrets.get(bot.id, 'telegram'), '');
      assert.strictEqual(new Secrets(dir).get(bot.id, 'telegram'), '');
      assert.deepStrictEqual(hub.sync([bot]), []);
      assert.strictEqual(hub.status(bot.id).running, false);
    });
  });

  await check('凭据恢复：Token 保存失败时回滚身份，不启动失败的绑定', async () => {
    await fixture({ start: false }, async ({ hub, bot, dir, secrets }) => {
      secrets._write = () => false;
      const result = await hub.bind(bot.id, TOKEN);
      assert.strictEqual(result.ok, false);
      assert.ok(result.message.includes('Token 保存失败'));
      assert.strictEqual(hub.record(bot.id).info, null);
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8')).bots[bot.id].info, null);
      assert.strictEqual(secrets.get(bot.id, 'telegram'), '');
      assert.strictEqual(new Secrets(dir).get(bot.id, 'telegram'), '');
      assert.deepStrictEqual(hub.sync([bot]), []);
    });
  });

  await check('凭据恢复：解绑凭据保存失败时当前运行保持暂停，可重新绑定恢复', async () => {
    await fixture({ start: false }, async ({ hub, bot, dir, secrets }) => {
      assert.strictEqual((await hub.bind(bot.id, TOKEN)).ok, true);
      const write = secrets._write.bind(secrets);
      secrets._write = () => false;
      const result = hub.unbind(bot.id);
      assert.strictEqual(result.ok, false);
      assert.ok(result.message.includes('重启后仍可能恢复'));
      assert.strictEqual(secrets.get(bot.id, 'telegram'), TOKEN);
      assert.strictEqual(new Secrets(dir).get(bot.id, 'telegram'), TOKEN);
      assert.deepStrictEqual(hub.sync([bot]), []);
      assert.strictEqual(hub.status(bot.id).running, false);
      secrets._write = write;
      assert.strictEqual((await hub.bind(bot.id, TOKEN)).ok, true);
      assert.deepStrictEqual(hub.sync([bot]), [bot.id]);
      assert.strictEqual(hub.status(bot.id).running, true);
    });
  });

  await check('默认拒绝：未授权消息既不创建会话也不调用执行器', async () => {
    let calls = 0;
    await fixture({ agent: true, agentRunner: async () => { calls++; return { text: '不应执行' }; } }, async ({ hub, bot, tg }) => {
      assert.deepStrictEqual(hub.access(bot.id).allowedChatIds, []);
      tg.push(update(1, 4242, '执行一项动作'));
      await waitFor(() => hub.status(bot.id).offset >= 2, '未授权消息收件');
      assert.strictEqual(calls, 0);
      assert.strictEqual(tg.sent.length, 0);
      assert.deepStrictEqual(hub.chats(bot.id), []);
      tg.push(update(2, 4242, '/start'));
      await waitFor(() => tg.sent.length === 1, '/start 返回 ID');
      assert.ok(tg.sent[0].text.includes('4242'));
      assert.strictEqual(calls, 0);
    });
  });

  await check('访问名单：去重、群负 ID 可保存，非法输入不覆盖原授权', async () => {
    await fixture({}, async ({ hub, bot, dir }) => {
      const ok = hub.setAccess(bot.id, '4242， -1001234567890 4242');
      assert.deepStrictEqual(ok.allowedChatIds, ['4242', '-1001234567890']);
      for (const invalid of ['@username', '0', '1.2', '../42', '01', '1e3', '+42', ['42', '__proto__'], Array.from({ length: 101 }, (_, i) => String(i + 1))]) {
        assert.strictEqual(hub.setAccess(bot.id, invalid).ok, false, JSON.stringify(invalid));
        assert.deepStrictEqual(hub.access(bot.id).allowedChatIds, ok.allowedChatIds);
      }
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'));
      assert.deepStrictEqual(saved.bots[bot.id].allowedChatIds, ok.allowedChatIds);
    });
  });

  await check('移除授权：后续消息不再调用执行器', async () => {
    let calls = 0;
    await fixture({ agent: true, allow: ['4242'], agentRunner: async () => { calls++; return { text: '已处理' }; } }, async ({ hub, bot, tg }) => {
      tg.push(update(1, 4242, '第一条'));
      await waitFor(() => tg.sent.length === 1, '授权回复');
      assert.strictEqual(hub.setAccess(bot.id, []).ok, true);
      tg.push(update(2, 4242, '第二条'));
      await waitFor(() => hub.status(bot.id).offset >= 3, '拒绝收件');
      assert.strictEqual(calls, 1);
      assert.strictEqual(tg.sent.length, 1);
      assert.strictEqual(hub.chats(bot.id)[0].messages, 2);
    });
  });

  await check('Agent 路由：无 API Key 仍执行，且 chat 上下文隔离', async () => {
    const calls = [];
    await fixture({ agent: true, allow: ['4242', '-10042'], agentRunner: async (o) => { calls.push(o); return { text: '本机结果 ' + o.chatId }; } }, async ({ hub, bot, tg }) => {
      tg.push(update(1, 4242, '会话甲的私有事实'));
      await waitFor(() => tg.sent.length === 1, 'Agent 第一会话');
      tg.push(update(2, -10042, '会话乙的问题'));
      await waitFor(() => tg.sent.length === 2, 'Agent 群会话');
      assert.deepStrictEqual(calls.map((c) => c.chatId), [4242, -10042]);
      assert.strictEqual(calls[0].bot.id, bot.id);
      assert.ok(calls[0].signal instanceof AbortSignal);
      assert.ok(calls[0].messages[0].content.includes('常驻助手'));
      assert.ok(!calls[1].messages.some((m) => String(m.content).includes('会话甲的私有事实')));
      assert.ok(tg.sent.every((s) => s.text.includes('本机结果')));
      assert.strictEqual(hub.chats(bot.id).length, 2);
    });
  });

  for (const action of ['stop', 'unbind']) {
    await check(action + '：中止 Agent 信号，迟到结果不发送', async () => {
      const gate = deferred();
      let signal;
      await fixture({ agent: true, allow: ['4242'], agentRunner: async (o) => { signal = o.signal; return gate.promise; } }, async ({ hub, bot, tg, dir }) => {
        tg.push(update(1, 4242, '等待的操作'));
        await waitFor(() => !!signal, 'Agent 开始');
        hub[action](bot.id);
        assert.strictEqual(signal.aborted, true);
        gate.resolve({ text: '已停止后才到的结果' });
        await waitFor(() => !hub.chains.size, 'Agent 释放');
        assert.strictEqual(tg.sent.length, 0);
        const saved = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'));
        assert.ok(!(saved.bots[bot.id].outbox || []).some((r) => r.text.includes('迟到')));
      });
    });
  }

  await check('撤销进行中授权：迟到结果不发送、不入 outbox', async () => {
    const gate = deferred();
    let called = false;
    await fixture({ agent: true, allow: ['4242'], agentRunner: async () => { called = true; return gate.promise; } }, async ({ hub, bot, tg }) => {
      tg.push(update(1, 4242, '进行中撤销'));
      await waitFor(() => called, 'Agent 开始');
      hub.setAccess(bot.id, []);
      gate.resolve({ text: '不应送出的结果' });
      await waitFor(() => !hub.chains.size, '撤销后完成');
      assert.strictEqual(tg.sent.length, 0);
      assert.strictEqual((hub.record(bot.id).outbox || []).length, 0);
    });
  });

  await check('outbox：供应商已接收但响应丢失时保留unknown，重启不重发且新消息可发送', async () => {
    const tg = await unreliableTelegram({ loseResponse: true });
    let calls = 0;
    await fixture({ tg, agent: true, allow: ['4242'], agentRunner: async () => { calls++; return { text: '应重发的结果' }; } }, async ({ hub, bot, dir }) => {
      tg.push(update(1, 4242, '只执行一次'));
      await waitFor(() => tg.attempts.length >= 1, '首次发送失败');
      await waitFor(() => {
        const d = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'));
        return d.bots[bot.id].outbox && d.bots[bot.id].outbox[0].status === 'unknown';
      }, '不确定回复持久化');
      hub.stopAll();
      const d = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'));
      assert.strictEqual(d.bots[bot.id].outbox[0].text, '应重发的结果');
      assert.strictEqual(tg.sent.length, 1);
      tg.recover();
      const hub2 = new ChannelHub({ dir, config: { effective: () => ({ apiKey: '' }), view: () => ({ summaryModel: 'test' }) }, secrets: new Secrets(dir), getState: () => ({ bots: [bot] }), tgApi: tg.url, agentRunner: async () => { calls++; return { text: '新请求的结果' }; } });
      try {
        hub2.start(bot.id, TOKEN);
        await sleep(120);
        assert.strictEqual(tg.attempts.length, 1, '不确定送达不能在重启后重发');
        assert.strictEqual(calls, 1);
        tg.push(update(2, 4242, '新的一次请求'));
        await waitFor(() => tg.sent.length === 2, '后续新消息仍可发送');
        assert.strictEqual(tg.sent[1].text, '新请求的结果');
        await waitFor(() => {
          const saved = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'));
          return saved.bots[bot.id].outbox.length === 1 && saved.bots[bot.id].outbox[0].status === 'unknown';
        }, '只保留原待核查记录');
      } finally { hub2.stopAll(); }
    });
  });

  await check('outbox：发送前持久sending，并发flush只发送一次', async () => outboxFixture(async ({ hub, st, bot, dir }) => {
    const rec = hub.record(bot.id), gate = deferred(); let accepted = 0;
    rec.outbox = [{ id: 'queued', chatId: 4242, text: 'one', status: 'queued' }];
    hub._send = async () => {
      accepted++;
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'))).bots[bot.id].outbox[0].status, 'sending');
      return gate.promise;
    };
    const first = hub._flushOutbox(bot.id, st), second = hub._flushOutbox(bot.id, st);
    first.catch(() => {}); second.catch(() => {});
    await new Promise(resolve => setImmediate(resolve)); assert.strictEqual(accepted, 1);
    gate.resolve({ message_id: 1 }); await Promise.all([first, second]);
    assert.strictEqual(accepted, 1); assert.strictEqual(rec.outbox.length, 0);
  }));

  await check('outbox：恢复sending和旧版无状态条目为unknown，仅queued未发项可发送', async () => outboxFixture(async ({ hub, st, bot, make, dir }) => {
    hub.record(bot.id).outbox = [
      { id: 'legacy', chatId: 4242, text: 'legacy', retryAt: 123 },
      { id: 'sending', chatId: 4242, text: 'sending', status: 'sending' },
      { id: 'queued', chatId: 4242, text: 'queued', status: 'queued' }
    ];
    assert(hub._persist()); const restored = make(), sent = [];
    restored.running.set(bot.id, st);
    restored._send = async (_st, _id, text) => { sent.push(text); return { message_id: 1 }; };
    try {
      await restored._flushOutbox(bot.id, st);
      assert.deepStrictEqual(sent, ['queued']);
      const pending = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'))).bots[bot.id].outbox;
      assert.deepStrictEqual(pending.map(item => item.status), ['unknown', 'unknown']);
      assert(pending.every(item => item.errorCode === 'DELIVERY_UNCERTAIN'));
    } finally { await restored.close(); }
  }));

  await check('outbox：发送前落盘失败不发，成功后落盘失败保留unknown并停止', async () => {
    await outboxFixture(async ({ hub, st, bot }) => {
      const rec = hub.record(bot.id); rec.outbox = [{ id: 'before', chatId: 4242, text: 'before', status: 'queued' }];
      let accepted = 0; hub._send = async () => { accepted++; return {}; }; hub._persist = () => false;
      await hub._flushOutbox(bot.id, st); assert.strictEqual(accepted, 0); assert(st.stopped); assert.strictEqual(rec.outbox.length, 1);
    });
    await outboxFixture(async ({ hub, st, bot, make }) => {
      const rec = hub.record(bot.id); rec.outbox = [{ id: 'after', chatId: 4242, text: 'after', status: 'queued' }];
      const persist = hub._persist.bind(hub); let writes = 0, accepted = 0;
      hub._persist = () => ++writes === 2 ? false : persist();
      hub._send = async () => { accepted++; return { message_id: 1 }; };
      await hub._flushOutbox(bot.id, st);
      assert.strictEqual(accepted, 1); assert(st.stopped); assert.strictEqual(rec.outbox[0].status, 'unknown');
      const restored = make(); try {
        restored._send = async () => { accepted++; return {}; };
        await restored._flushOutbox(bot.id, { ...st, stopped: false });
        assert.strictEqual(accepted, 1); assert.strictEqual(restored.record(bot.id).outbox[0].status, 'unknown');
      } finally { await restored.close(); }
    });
  });

  await check('outbox：发送中取消并丢失响应不自动重发', async () => outboxFixture(async ({ hub, st, bot }) => {
    const rec = hub.record(bot.id); rec.outbox = [{ id: 'abort', chatId: 4242, text: 'abort', status: 'queued' }];
    let accepted = 0; hub._send = async () => { accepted++; hub.stop(bot.id); return null; };
    await hub._flushOutbox(bot.id, st);
    assert.strictEqual(accepted, 1); assert.strictEqual(rec.outbox[0].status, 'unknown');
    await hub._flushOutbox(bot.id, { ...st, stopped: false }); assert.strictEqual(accepted, 1);
  }));

  await check('崩溃恢复：processing 收件改 interrupted，旧动作不重放', async () => {
    let calls = 0;
    await fixture({ agent: true, agentRunner: async () => { calls++; return { text: '不应重放' }; }, seed: (dir, bot) => {
      fs.writeFileSync(path.join(dir, 'channels.json'), JSON.stringify({ version: 1, bots: { [bot.id]: { offset: 0, chats: {}, allowedChatIds: ['4242'], receipts: { '1': { status: 'processing', at: Date.now() } } } } }));
    } }, async ({ hub, bot, tg }) => {
      assert.strictEqual(hub.record(bot.id).receipts['1'].status, 'interrupted');
      tg.push(update(1, 4242, '崩溃前已接受的动作'));
      await waitFor(() => tg.countOf('getUpdates') >= 3, '恢复轮询');
      assert.strictEqual(calls, 0);
      assert.strictEqual(tg.sent.length, 0);
    });
  });

  await check('收件持久化失败：停止渠道且不启动 Agent', async () => {
    let calls = 0;
    await fixture({ agent: true, allow: ['4242'], agentRunner: async () => { calls++; return { text: '不应执行' }; } }, async ({ hub, bot, tg, dir }) => {
      await waitFor(() => tg.countOf('getUpdates') >= 1, '轮询已启动');
      fs.unlinkSync(path.join(dir, 'channels.json'));
      fs.mkdirSync(path.join(dir, 'channels.json'));
      tg.push(update(1, 4242, '不可落盘的动作'));
      await waitFor(() => !hub.status(bot.id).running, '落盘失败停止');
      assert.strictEqual(calls, 0);
      assert.strictEqual(tg.sent.length, 0);
    });
  });

  await check('回复持久化失败：停止渠道，不能下一轮发送未落盘的内存回复', async () => {
    const gate = deferred();
    let called = false;
    await fixture({ agent: true, allow: ['4242'], agentRunner: async () => { called = true; return gate.promise; } }, async ({ hub, bot, tg, dir }) => {
      tg.push(update(1, 4242, '生成期间磁盘失效'));
      await waitFor(() => called, 'Agent 开始');
      fs.unlinkSync(path.join(dir, 'channels.json'));
      fs.mkdirSync(path.join(dir, 'channels.json'));
      gate.resolve({ text: '从未持久化的回复' });
      await waitFor(() => !hub.chains.size, '回复保存失败收尾');
      await sleep(80);
      assert.strictEqual(tg.sent.length, 0, '不能发送仅存在内存里的回复');
      assert.strictEqual(hub.status(bot.id).running, false, '存储故障后应停止渠道');
    });
  });

  await check('访问名单保存失败：报告失败并保留原授权', async () => {
    await fixture({ allow: ['4242'] }, async ({ hub, bot, dir }) => {
      fs.unlinkSync(path.join(dir, 'channels.json'));
      fs.mkdirSync(path.join(dir, 'channels.json'));
      const r = hub.setAccess(bot.id, ['9999']);
      assert.strictEqual(r.ok, false);
      assert.ok(r.message.includes('保存失败'));
      assert.deepStrictEqual(hub.access(bot.id).allowedChatIds, ['4242']);
    });
  });

  await check('解绑状态保存失败：报告失败，渠道仍保持停止', async () => {
    await fixture({ start: false, allow: ['4242'] }, async ({ hub, bot, dir, secrets }) => {
      assert.strictEqual((await hub.bind(bot.id, TOKEN)).ok, true);
      fs.unlinkSync(path.join(dir, 'channels.json'));
      fs.mkdirSync(path.join(dir, 'channels.json'));
      const r = hub.unbind(bot.id);
      assert.strictEqual(r.ok, false, '状态未保存不能报告解绑成功');
      assert.ok(r.message.includes('保存失败'));
      assert.strictEqual(secrets.get(bot.id, 'telegram'), '');
      assert.strictEqual(new Secrets(dir).get(bot.id, 'telegram'), '');
      assert.deepStrictEqual(hub.sync([bot]), []);
      assert.strictEqual(hub.status(bot.id).running, false);
    });
  });
  return results;
}

function sgFind(list, chatId) {
  for (let i = 0; i < list.length; i++) if (String(list[i].chatId) === chatId) return i;
  return -1;
}

module.exports = { run };
