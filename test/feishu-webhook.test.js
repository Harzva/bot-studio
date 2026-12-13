'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  validateFeishuWebhookUrl,
  maskWebhookUrl,
  computeFeishuWebhookSign,
  buildFeishuWebhookPayload,
  sendFeishuWebhookNotification,
} = require('../src/feishu-webhook');

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-fwh-test-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

test('validateFeishuWebhookUrl enforces official Feishu/Lark HTTPS URLs and loopback opt-in', () => {
  assert.equal(
    validateFeishuWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc123456789'),
    'https://open.feishu.cn/open-apis/bot/v2/hook/abc123456789'
  );
  assert.equal(
    validateFeishuWebhookUrl('https://open.larksuite.com/open-apis/bot/v2/hook/lark_hook_012345'),
    'https://open.larksuite.com/open-apis/bot/v2/hook/lark_hook_012345'
  );

  for (const bad of [
    '',
    'http://open.feishu.cn/open-apis/bot/v2/hook/abc123456789',
    'https://169.254.169.254/latest/meta-data',
    'https://evil.example.com/open-apis/bot/v2/hook/abc123456789',
    'https://open.feishu.cn/open-apis/bot/v2/hook/abc123456789?token=1',
    'https://open.feishu.cn/open-apis/bot/v2/hook/abc123456789#frag',
    'https://user:pass@open.feishu.cn/open-apis/bot/v2/hook/abc123456789',
    'https://open.feishu.cn:8443/open-apis/bot/v2/hook/abc123456789',
    'https://open.feishu.cn/open-apis/im/v1/messages',
    'http://127.0.0.1:8080/hook',
  ]) {
    assert.throws(() => validateFeishuWebhookUrl(bad), { code: 'FEISHU_WEBHOOK_URL_INVALID' });
  }

  assert.equal(
    validateFeishuWebhookUrl('http://127.0.0.1:19876/hook/test', { allowLoopback: true }),
    'http://127.0.0.1:19876/hook/test'
  );
});

test('maskWebhookUrl hides token while preserving origin and tail 4 chars', () => {
  assert.equal(
    maskWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/1234567890abcdef'),
    'https://open.feishu.cn/open-apis/bot/v2/hook/••••cdef'
  );
  assert.equal(maskWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/ab'), 'https://open.feishu.cn/open-apis/bot/v2/hook/••••');
  assert.equal(maskWebhookUrl(''), '');
});

test('computeFeishuWebhookSign computes Feishu timestamp+secret HMAC-SHA256', () => {
  const ts = 1732440000;
  const secret = 'my_test_secret_123';
  const expected = crypto.createHmac('sha256', `${ts}\n${secret}`).update('').digest('base64');
  assert.equal(computeFeishuWebhookSign(ts, secret), expected);
  assert.throws(() => computeFeishuWebhookSign(-1, secret), { code: 'FEISHU_WEBHOOK_SIGN_INVALID' });
  assert.throws(() => computeFeishuWebhookSign(ts, ''), { code: 'FEISHU_WEBHOOK_SIGN_INVALID' });
});

test('buildFeishuWebhookPayload formats interactive cards, plain text, severity header, and keyword prefix', () => {
  const card = buildFeishuWebhookPayload({
    title: '任务需要审批',
    text: '是否允许写入目标目录？',
    severity: 'critical',
    keyword: 'Bot告警',
    msgType: 'interactive',
    timestamp: 1700000000,
    sign: 'sig123',
  });
  assert.equal(card.msg_type, 'interactive');
  assert.equal(card.card.header.template, 'red');
  assert.equal(card.card.header.title.content, '[Bot告警] 任务需要审批');
  assert.equal(card.card.elements[0].content, '是否允许写入目标目录？');
  assert.equal(card.timestamp, '1700000000');
  assert.equal(card.sign, 'sig123');

  const alreadyHasKeyword = buildFeishuWebhookPayload({
    title: 'Bot告警：编译卡住',
    text: '详细说明',
    severity: 'blocked',
    keyword: 'Bot告警',
    msgType: 'interactive',
  });
  assert.equal(alreadyHasKeyword.card.header.template, 'orange');
  assert.equal(alreadyHasKeyword.card.header.title.content, 'Bot告警：编译卡住');

  const plain = buildFeishuWebhookPayload({
    title: '完成通知',
    text: '任务已结束',
    severity: 'completed',
    keyword: 'Bot',
    msgType: 'text',
  });
  assert.equal(plain.msg_type, 'text');
  assert.match(plain.content.text, /^\[Bot\] 完成通知/);
});

test('sendFeishuWebhookNotification sends signed payload, enforces idempotency/conflict, and preserves unknown on 5xx', async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const requests = [];
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (mode === 'ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'success' }));
      } else if (mode === 'kw-reject') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 19024, msg: 'Key Words Not Found' }));
      } else {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('Bad Gateway');
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const hookUrl = `http://127.0.0.1:${port}/open-apis/bot/v2/hook/test`;

  const receipt1 = await sendFeishuWebhookNotification({
    dir,
    webhookId: 'fwh_unit_1',
    webhookUrl: hookUrl,
    signSecret: 'sec_unit',
    keyword: 'Bot',
    msgType: 'interactive',
    input: {
      requestId: 'req_unit_001',
      title: '测试卡点',
      text: '需要确认分支名',
      severity: 'urgent',
    },
    allowLoopback: true,
    now: () => 1732440000123,
  });

  assert.equal(receipt1.ok, true);
  assert.equal(receipt1.status, 'accepted');
  assert.equal(receipt1.duplicate, false);
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].sign,
    computeFeishuWebhookSign(Number(requests[0].timestamp), 'sec_unit')
  );

  // Idempotent replay does NOT resend HTTP request.
  const replay = await sendFeishuWebhookNotification({
    dir,
    webhookId: 'fwh_unit_1',
    webhookUrl: hookUrl,
    signSecret: 'sec_unit',
    keyword: 'Bot',
    msgType: 'interactive',
    input: {
      requestId: 'req_unit_001',
      title: '测试卡点',
      text: '需要确认分支名',
      severity: 'urgent',
    },
    allowLoopback: true,
    now: () => 1732440001123,
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);
  assert.equal(requests.length, 1);

  // Conflicting payload for same requestId is rejected.
  await assert.rejects(
    () => sendFeishuWebhookNotification({
      dir,
      webhookId: 'fwh_unit_1',
      webhookUrl: hookUrl,
      signSecret: 'sec_unit',
      keyword: 'Bot',
      msgType: 'interactive',
      input: {
        requestId: 'req_unit_001',
        title: '不同标题',
        text: '篡改正文',
        severity: 'urgent',
      },
      allowLoopback: true,
    }),
    { code: 'FEISHU_WEBHOOK_REQUEST_CONFLICT' }
  );

  // Feishu business rejection (19024).
  mode = 'kw-reject';
  const rejected = await sendFeishuWebhookNotification({
    dir,
    webhookId: 'fwh_unit_1',
    webhookUrl: hookUrl,
    input: { requestId: 'req_unit_002', title: 'Test', text: 'Hi' },
    allowLoopback: true,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.providerCode, 19024);

  // 502 server failure returns unknown (uncertain), never silently succeeds or drops state.
  mode = '502';
  const uncertain = await sendFeishuWebhookNotification({
    dir,
    webhookId: 'fwh_unit_1',
    webhookUrl: hookUrl,
    input: { requestId: 'req_unit_003', title: 'Test', text: 'Hi' },
    allowLoopback: true,
  });
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.status, 'unknown');
  assert.equal(uncertain.code, 'FEISHU_WEBHOOK_DELIVERY_UNCERTAIN');
});

test('sendFeishuWebhookNotification rejects non-private journal directory permissions', async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(dir, 0o755);

  await assert.rejects(
    () => sendFeishuWebhookNotification({
      dir,
      webhookId: 'fwh_unit_perm',
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdef123456',
      input: { requestId: 'req_perm_001', title: 'Perm', text: 'Check' },
      fetchImpl: async () => { throw new Error('should not fetch'); },
    }),
    { code: 'PRIVATE_STATE_REQUIRED' }
  );
});
