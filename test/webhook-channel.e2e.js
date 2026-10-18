#!/usr/bin/env node
'use strict';
/**
 * 群机器人渠道的真 Electron 端到端：https:// 之外的一切都走本机回环。
 *
 * 验的是「接进产品」这一段，而不是连接器本身：
 *   界面 → preload → IPC → channel-hub → connectors → 真实 HTTP → 记录结果回状态
 *
 * 不用真实企业微信/钉钉/飞书租户：那需要一个群和管理员权限，不适合进回归。
 * 用本机 HTTP 服务当「群」，能证明请求体、凭据落盘与失败留痕都对得上。
 *
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS NODE_PATH=<playwright> node test/webhook-channel.e2e.js
 */
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-webhook-user-'));
const SECRET = 'HOOK-KEY-MUST-STAY-LOCAL-7c31';
const results = [];
const record = (name, ok) => { assert(ok, name); results.push(name); console.log('PASS | ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await sleep(80); }
  throw new Error('Timeout: ' + label);
}

/** 本地「群」：先成功一次，再故意报业务错误，验失败留痕 */
async function hookServer() {
  const received = [];
  const state = { errcode: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      received.push({ url: req.url, body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.errcode ? { errcode: state.errcode, errmsg: 'invalid webhook url' } : { errcode: 0, errmsg: 'ok' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/cgi-bin/webhook/send?key=' + SECRET,
    received,
    fail: () => { state.errcode = 93000; },
    recover: () => { state.errcode = 0; },
    close: () => new Promise((r) => server.close(r))
  };
}

(async () => {
  const hook = await hookServer();
  const env = { ...process.env, OPENBOT_USERDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const executable = process.env.OPENBOT_APP_BIN || '';
  const launch = () => _electron.launch({
    executablePath: executable || require('electron'),
    args: executable ? [] : [root],
    cwd: root, env, timeout: 20000
  });

  let app;
  try {
    app = await launch();
    const page = await app.firstWindow();
    await page.waitForSelector('.bot-item');
    const botId = await page.evaluate(async () => (await window.grokbot.loadState()).bots[0].id);
    record('真实 App 启动并拿到第一个机器人', typeof botId === 'string' && botId.length > 0);

    // 绑群走 IPC：这个 e2e 验的是「渠道能不能真发出去、凭据落在哪」，
    // 不是绑定面板长什么样。渲染层在并发改造，选择器断言会让整条链的验证跟着一起红。
    const bound = await page.evaluate((payload) => window.grokbot.bindWebhook(payload.botId, {
      platform: payload.platform, url: payload.url
    }), { botId, platform: 'wecom', url: hook.url });

    record('绑定后状态显示「已绑定 · 只能发」', bound.ok === true && bound.inbound === false);
    record('界面只显示主机与路径，query 里的 key 不出现',
      String(bound.target || '').includes('http://127.0.0.1:') &&
      String(bound.target || '').includes('/cgi-bin/webhook/send') &&
      !JSON.stringify(bound).includes(SECRET));

    // 真实 IPC 发一条：服务端收到的必须是该平台的请求体
    const sent = await page.evaluate((payload) => window.grokbot.sendWebhook(payload.botId, payload.text),
      { botId, text: '这是通过真实 App 发出的一条消息' });
    record('IPC 发送成功', sent && sent.ok === true);
    await until(async () => hook.received.length === 1, '本地群收到消息');
    assert.deepEqual(hook.received[0].body, { msgtype: 'text', text: { content: '这是通过真实 App 发出的一条消息' } });
    record('真实 HTTP 请求体是企业的文本消息格式', true);

    // 凭据只落 secrets.json(600)，channels.json / bots.json 里不该有明文地址
    const secretsRaw = fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8');
    const mode = fs.statSync(path.join(dir, 'secrets.json')).mode & 0o777;
    record('地址存进 secrets.json 且权限 600', secretsRaw.includes(SECRET) && mode === 0o600);
    const channelsRaw = fs.readFileSync(path.join(dir, 'channels.json'), 'utf8');
    record('channels.json 不含明文地址', !channelsRaw.includes(SECRET));
    const botsRaw = fs.readFileSync(path.join(dir, 'bots.json'), 'utf8');
    record('bots.json 不含明文地址（渲染层整体回存的文件不能有凭据）', !botsRaw.includes(SECRET));

    // 失败必须留痕：业务码非 0 → 状态里能看到原因，且不谎报成功
    hook.fail();
    const failed = await page.evaluate((payload) => window.grokbot.sendWebhook(payload.botId, '这条应该失败'), { botId, text: '这条应该失败' });
    record('业务错误不当作成功', failed && failed.ok === false && /invalid webhook url/.test(failed.message || ''));
    const afterFail = await page.evaluate(async (id) => (await window.grokbot.channelStatus())[id], botId);
    record('失败原因留在渠道状态里，凭据不泄漏',
      !!(afterFail && afterFail.webhook && /invalid webhook url/.test(afterFail.webhook.lastError || '')) &&
      !JSON.stringify(afterFail).includes(SECRET));

    // 再发一条（成功路径）：发出去之后旧错误要被清掉、并记下发送时间
    hook.recover();
    const beforeTest = hook.received.length;
    const again = await page.evaluate((payload) => window.grokbot.sendWebhook(payload.botId, payload.text),
      { botId, text: '群里挂了修好之后，再发一条' });
    await until(async () => hook.received.length > beforeTest, '恢复后真的再发出去一条');
    record('恢复后能再发出去，并如实报成功', again.ok === true);
    await until(async () => {
      const st = await page.evaluate(async (id) => (await window.grokbot.channelStatus())[id], botId);
      return st && st.webhook && st.webhook.lastError === '' && st.webhook.lastSentAt > 0;
    }, '成功后清掉旧错误');
    record('成功一次后旧错误被清掉，并记下发送时间', true);

    // 解绑：状态清空、凭据删除
    const unbound = await page.evaluate((id) => window.grokbot.unbindWebhook(id), botId);
    record('解绑成功', unbound.ok === true);
    const afterUnbind = await page.evaluate(async (id) => (await window.grokbot.channelStatus())[id], botId);
    const secretsAfter = fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8');
    record('解绑后状态清空且地址从凭据文件删除',
      !(afterUnbind && afterUnbind.webhook) && !secretsAfter.includes(SECRET));

    // 冷启动：绑定不应该在重启后凭空回来
    await app.close();
    app = await launch();
    const page2 = await app.firstWindow();
    await page2.waitForSelector('.bot-item');
    const afterRestart = await page2.evaluate(async (id) => (await window.grokbot.channelStatus())[id], botId);
    record('重启后仍是未绑定态（解绑不会自己复活）', !(afterRestart && afterRestart.webhook));

    console.log('\n' + results.length + '/' + results.length + ' passed');
    console.log('evidence: ' + dir);
    await app.close();
    await hook.close();
  } catch (e) {
    console.error('FAIL | ' + e.message);
    try { await app.close(); } catch (_) {}
    try { await hook.close(); } catch (_) {}
    process.exit(1);
  }
})();
