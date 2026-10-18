'use strict';
const assert = require('assert');
const http = require('http');
const connectors = require('../src/connectors');
const { splitByBytes, byteLength, create, parseUrl } = require('../src/connectors/webhook');

/**
 * 假 fetch：按顺序回放响应，并记录每次调用的地址与请求体。
 * 用假实现是为了不联网、不花配额；只有「真 HTTP 回环」那一项用真服务器。
 */
function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    const next = responses.shift();
    if (!next) throw new Error('没有更多预置响应');
    if (next === 'throw') throw new Error('connect ECONNREFUSED');
    if (next === 'hang') {
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    }
    return {
      status: next.status,
      headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? String(next.retryAfter || '') : null) },
      json: async () => { if (next.notJson) throw new Error('not json'); return next.body; },
    };
  };
  impl.calls = calls;
  return impl;
}

async function run() {
  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };
  const checkAsync = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };

  check('目录区分「走本接口」与「产品可用但未迁移」：Telegram 已迁到契约上', () => {
    const all = connectors.list();
    const ready = all.filter((item) => item.viaContract).map((item) => item.id).sort();
    assert.deepEqual(ready, ['dingtalk', 'feishu', 'generic', 'telegram', 'wecom']);
    const telegram = all.find((item) => item.id === 'telegram');
    assert.equal(telegram.implemented, true, '产品里 Telegram 是能用的');
    assert.equal(telegram.viaContract, true, 'Telegram 已走统一契约（不再在 channel-hub 里轮询）');
    assert.equal(telegram.capabilities.inbound, true, '能收消息是它的关键能力');
    const wecomApp = all.find((item) => item.id === 'wecom-app');
    assert.equal(wecomApp.implemented, false);
    assert(/可信 IP/.test(wecomApp.note), '未实现的说清缺口，而不是留空');
  });

  check('未实现的连接器无法创建，错误说清是「接口已留、实现待补」', () => {
    assert.throws(() => connectors.create('wecom-app', {}), (e) => e.code === 'E_CONNECTOR_NOT_IMPLEMENTED' && /接口已留/.test(e.message));
    const v = connectors.validate('wecom-app', {});
    assert.equal(v.ok, false);
    assert(/还没接通/.test(v.errors.platform));
  });

  check('地址校验：https 放行，公网明文拒绝，回环明文允许，带账号密码拒绝', () => {
    assert.equal(parseUrl('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc').ok, true);
    assert.equal(parseUrl('http://example.com/hook').ok, false);
    assert.equal(parseUrl('http://127.0.0.1:8123/hook').ok, true);
    assert.equal(parseUrl('http://localhost:8123/hook').ok, true);
    assert.equal(parseUrl('https://user:pw@example.com/hook').ok, false);
    assert.equal(parseUrl('ftp://example.com/hook').ok, false);
    assert.equal(parseUrl('').ok, false);
    const v = connectors.validate('wecom', { url: 'http://example.com/hook' });
    assert.equal(v.ok, false);
    assert(/https/.test(v.errors.url));
  });

  check('按 UTF-8 字节切分：不切断中文与 emoji，拼回等于原文', () => {
    const source = '结论：' + '机器人已经跑完这一轮任务。'.repeat(20) + '🚀完成';
    const parts = splitByBytes(source, 100);
    assert(parts.length > 1);
    for (const part of parts) assert(byteLength(part) <= 100, '每段都不超过上限');
    assert.equal(parts.join(''), source);
  });

  await checkAsync('企业微信：请求体是 msgtype/text.content，errcode 0 视为成功', async () => {
    const fetchImpl = fakeFetch([{ status: 200, body: { errcode: 0, errmsg: 'ok' } }]);
    const client = create('wecom', { url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=SECRET' }, { fetchImpl, sleep: async () => {} });
    const result = await client.send({ text: '派单结论：已修复登录问题' });
    assert.equal(result.ok, true);
    assert.equal(result.parts, 1);
    assert.deepEqual(fetchImpl.calls[0].body, { msgtype: 'text', text: { content: '派单结论：已修复登录问题' } });
    assert.equal(fetchImpl.calls[0].headers['content-type'], 'application/json');
  });

  await checkAsync('企业微信业务错误：errcode 非 0 不当作成功，带上原文原因', async () => {
    const fetchImpl = fakeFetch([{ status: 200, body: { errcode: 93000, errmsg: 'invalid webhook url' } }]);
    const client = create('wecom', { url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=SECRET' }, { fetchImpl, sleep: async () => {} });
    const result = await client.send({ text: 'hi' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'E_WEBHOOK_BUSINESS');
    assert(/invalid webhook url/.test(result.message));
    assert(/93000/.test(result.message));
  });

  await checkAsync('飞书用 msg_type/content.text，code 非 0 报业务错误', async () => {
    const fetchImpl = fakeFetch([{ status: 200, body: { code: 19021, msg: 'sign match fail' } }]);
    const client = create('feishu', { url: 'https://open.feishu.cn/open-apis/bot/v2/hook/xxx' }, { fetchImpl, sleep: async () => {} });
    const result = await client.send({ text: 'hello' });
    assert.deepEqual(fetchImpl.calls[0].body, { msg_type: 'text', content: { text: 'hello' } });
    assert.equal(result.ok, false);
    assert(/sign match fail/.test(result.message));
  });

  await checkAsync('钉钉：errcode 310000 报业务错误，429 与 5xx 才重试', async () => {
    const business = fakeFetch([{ status: 200, body: { errcode: 310000, errmsg: 'keywords not in content' } }]);
    const ding = create('dingtalk', { url: 'https://oapi.dingtalk.com/robot/send?access_token=t' }, { fetchImpl: business, sleep: async () => {} });
    const first = await ding.send({ text: 'hi' });
    assert.equal(first.ok, false);
    assert.equal(business.calls.length, 1, '业务错误不重试');

    const flaky = fakeFetch([
      { status: 500, body: {} },
      { status: 200, body: { errcode: 0, errmsg: 'ok' } },
    ]);
    const retrying = create('dingtalk', { url: 'https://oapi.dingtalk.com/robot/send?access_token=t' }, { fetchImpl: flaky, sleep: async () => {} });
    const second = await retrying.send({ text: 'hi' });
    assert.equal(second.ok, true);
    assert.equal(flaky.calls.length, 2, '5xx 后重试一次并成功');
  });

  await checkAsync('429 尊重 Retry-After，用尽重试后如实失败', async () => {
    const waited = [];
    const fetchImpl = fakeFetch([
      { status: 429, retryAfter: '2', body: {} },
      { status: 429, retryAfter: '2', body: {} },
      { status: 429, retryAfter: '2', body: {} },
    ]);
    const client = create('wecom', { url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=SECRET' },
      { fetchImpl, retries: 2, sleep: async (ms) => { waited.push(ms); } });
    const result = await client.send({ text: 'hi' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'E_WEBHOOK_HTTP');
    assert.equal(fetchImpl.calls.length, 3, '首次 + 2 次重试');
    assert.deepEqual(waited, [2000, 2000], '按 Retry-After 等待，而不是固定退避');
  });

  await checkAsync('网络异常与超时分开报，并且错误里不含 key', async () => {
    const refused = create('wecom', { url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=TOPSECRET' },
      { fetchImpl: fakeFetch(['throw']), sleep: async () => {} });
    const down = await refused.send({ text: 'hi' });
    assert.equal(down.code, 'E_WEBHOOK_NETWORK');
    assert(!down.message.includes('TOPSECRET'));
    assert(/qyapi\.weixin\.qq\.com/.test(down.message), '只说主机，便于排查');

    const slow = create('wecom', { url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=TOPSECRET' },
      { fetchImpl: fakeFetch(['hang']), timeoutMs: 20, sleep: async () => {} });
    const timeout = await slow.send({ text: 'hi' });
    assert.equal(timeout.code, 'E_WEBHOOK_TIMEOUT');
    assert(!timeout.message.includes('TOPSECRET'));
  });

  await checkAsync('非 JSON 响应：有业务码的平台不敢说成功，通用 webhook 只认 2xx', async () => {
    const strict = create('wecom', { url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k' },
      { fetchImpl: fakeFetch([{ status: 200, notJson: true }]), sleep: async () => {} });
    const result = await strict.send({ text: 'hi' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'E_WEBHOOK_BODY');

    const loose = create('generic', { url: 'https://example.com/hook' },
      { fetchImpl: fakeFetch([{ status: 204, notJson: true }]), sleep: async () => {} });
    assert.equal((await loose.send({ text: 'hi' })).ok, true);
  });

  await checkAsync('长消息分段：报出总段数，中途失败说明已发几段', async () => {
    const ok = fakeFetch([
      { status: 200, body: { errcode: 0 } },
      { status: 200, body: { errcode: 0 } },
    ]);
    const long = '长'.repeat(1200); // 3600 字节，企业微信上限 2048 → 2 段
    const client = create('wecom', { url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k' }, { fetchImpl: ok, sleep: async () => {} });
    const sent = await client.send({ text: long });
    assert.equal(sent.ok, true);
    assert.equal(sent.parts, 2);
    assert(/2 段/.test(sent.message));

    const partial = fakeFetch([
      { status: 200, body: { errcode: 0 } },
      { status: 400, body: { errcode: 40058, errmsg: 'invalid param' } },
    ]);
    const broken = create('wecom', { url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k' }, { fetchImpl: partial, sleep: async () => {} });
    const result = await broken.send({ text: long });
    assert.equal(result.ok, false);
    assert.equal(result.sentParts, 1, '第一段真的发出去了，不能报成整条失败');
    assert.equal(result.totalParts, 2);
  });

  await checkAsync('空内容不发请求；群机器人 start() 明确说自己收不到消息', async () => {
    const fetchImpl = fakeFetch([]);
    const client = create('wecom', { url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k' }, { fetchImpl, sleep: async () => {} });
    const empty = await client.send({ text: '   ' });
    assert.equal(empty.code, 'E_WEBHOOK_EMPTY');
    assert.equal(fetchImpl.calls.length, 0);
    const started = await client.start({ onMessage: () => {} });
    assert.equal(started.ok, false);
    assert.equal(started.code, 'E_CONNECTOR_INBOUND');
    assert(/收不到消息/.test(started.message));
    assert.equal(client.capabilities.inbound, false);
  });

  check('status 只暴露主机与路径，不暴露 key', () => {
    const client = create('wecom', { url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=TOPSECRET' }, { fetchImpl: fakeFetch([]) });
    const status = client.status();
    assert.equal(status.target, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send');
    assert(!JSON.stringify(status).includes('TOPSECRET'));
  });

  await checkAsync('真 HTTP 回环：本机地址可发，服务端收到的就是文本消息', async () => {
    const received = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        received.push({ url: req.url, body: JSON.parse(raw) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const client = create('wecom', { url: 'http://127.0.0.1:' + port + '/hook?key=k' }, { sleep: async () => {} });
      const result = await client.send({ text: '真的发出去' });
      assert.equal(result.ok, true);
      assert.equal(received.length, 1);
      assert.deepEqual(received[0].body, { msgtype: 'text', text: { content: '真的发出去' } });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  return results;
}

module.exports = { run };
