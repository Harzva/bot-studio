'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { HumanEscalationService, sanitizeEscalationText, isWithinQuietHours } = require('../src/human-escalation-service');
const { createToolPolicy } = require('../src/tools');
const { createNativeSettingsTools } = require('../src/native-settings-tools');

function makePrivateTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

test('sanitizeEscalationText redacts local home paths and credentials', () => {
  const raw = 'Failed reading /Users/alice/secret/file.txt and /home/bob/.env with sk-abcdefghijklmnop Bearer tok_secret_123456 cli_0123456789abcdef=sec_98765432 https://open.feishu.cn/open-apis/bot/v2/hook/secret123456';
  const clean = sanitizeEscalationText(raw);
  assert.equal(clean.includes('/Users/alice/'), false);
  assert.equal(clean.includes('/home/bob/'), false);
  assert.equal(clean.includes('sk-abcdefghijklmnop'), false);
  assert.equal(clean.includes('tok_secret_123456'), false);
  assert.equal(clean.includes('sec_98765432'), false);
  assert.equal(clean.includes('secret123456'), false);
  assert.match(clean, /~\/secret\/file\.txt/);
  assert.match(clean, /\[REDACTED_WEBHOOK\]/);
});

test('isWithinQuietHours handles overnight midnight wrapping accurately', () => {
  const qh = { enabled: true, start: '23:00', end: '08:00' };
  const at = (h, m) => new Date(2026, 10, 24, h, m, 0).getTime();
  assert.equal(isWithinQuietHours(qh, at(23, 30)), true);
  assert.equal(isWithinQuietHours(qh, at(2, 15)), true);
  assert.equal(isWithinQuietHours(qh, at(7, 59)), true);
  assert.equal(isWithinQuietHours(qh, at(8, 0)), false);
  assert.equal(isWithinQuietHours(qh, at(14, 0)), false);
});

test('HumanEscalationService manages policy/webhooks, fans out across Feishu Webhook + App + urgent phone + WeChat, and gates attention events', async (t) => {
  const home = makePrivateTmp('openbot-esc-svc-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const webhookBodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      webhookBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0 }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const hookUrl = `http://127.0.0.1:${server.address().port}/open-apis/bot/v2/hook/esc123`;

  const calls = { dm: [], group: [], phone: [], weixin: [] };
  const fakeFeishu = {
    notificationTargets: () => ({
      ok: true,
      connections: [{
        connectionId: 'conn_1',
        name: 'BotStudio 飞书',
        botId: 'bot-main',
        connected: true,
        connectionRevision: 3,
        allowedUsers: ['ou_owner1'],
        allowedGroups: ['oc_ops1'],
      }],
    }),
    sendDirectNotification: async (req) => {
      calls.dm.push(req);
      return { ok: true, status: 'accepted' };
    },
    sendGroupAlert: async (req) => {
      calls.group.push(req);
      return { ok: true, status: 'accepted' };
    },
    phoneNotify: async (req) => {
      calls.phone.push(req);
      return { ok: true, status: 'accepted' };
    },
  };
  const fakeWeixin = {
    status: () => ({
      ok: true,
      bound: true,
      accountId: 'acc@im.bot',
      ownerId: 'owner@im.wechat',
      botId: 'bot-main',
      state: 'connected',
      hasContextToken: true,
    }),
    sendNotification: async (req) => {
      calls.weixin.push(req);
      return { ok: true, status: 'accepted', recipientUserId: 'owner@im.wechat' };
    },
  };

  let clock = new Date(2026, 10, 24, 14, 0, 0).getTime();
  const svc = new HumanEscalationService({
    home,
    feishuManager: fakeFeishu,
    weixinManager: fakeWeixin,
    getBot: id => ({ id, name: '主控 Bot' }),
    allowLoopback: true,
    now: () => clock,
  });
  t.after(() => svc.close());

  // Webhook CRUD hides URL token & secret in status().
  const savedWh = await svc.saveFeishuWebhook({
    name: '研发告警群',
    webhookUrl: hookUrl,
    signSecret: 'super_hmac_secret',
    keyword: 'Bot',
    msgType: 'interactive',
    enabled: true,
  });
  assert.equal(savedWh.ok, true);
  assert.equal(savedWh.status.feishuWebhooks.length, 1);
  assert.equal(savedWh.status.feishuWebhooks[0].hasSignSecret, true);
  assert.equal(savedWh.status.feishuWebhooks[0].webhookUrl, undefined);
  assert.equal(savedWh.status.feishuWebhooks[0].signSecret, undefined);
  assert.match(savedWh.status.feishuWebhooks[0].webhookUrlMasked, /••••c123$/);

  // Save invalid cooldown / route fails cleanly.
  await assert.rejects(() => svc.savePolicy({ cooldownMs: 1000 }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(
    () => svc.savePolicy({ feishuAppRoutes: [{ connectionId: 'conn_1', targetType: 'user', targetId: 'bad_id' }] }),
    { code: 'INVALID_ARGUMENT' }
  );

  // Save multi-channel policy.
  const polRes = await svc.savePolicy({
    enabled: true,
    suppressWhenForeground: true,
    cooldownMs: 30000,
    quietHours: { enabled: true, start: '23:00', end: '08:00' },
    feishuAppRoutes: [
      { id: 'r_dm', connectionId: 'conn_1', targetType: 'user', targetId: 'ou_owner1', urgentPhoneOnCritical: true, enabled: true },
      { id: 'r_grp', connectionId: 'conn_1', targetType: 'group', targetId: 'oc_ops1', urgentPhoneOnCritical: false, enabled: true },
    ],
    weixinClawbot: { enabled: true, recipientUserId: '' },
  });
  assert.equal(polRes.ok, true);

  // Test single webhook + feishu app + all channels.
  const whTest = await svc.testFeishuWebhook({ id: savedWh.webhookId });
  assert.equal(whTest.ok, true);
  assert.equal(webhookBodies.length, 1);

  const appTest = await svc.testFeishuApp({ connectionId: 'conn_1' });
  assert.equal(appTest.ok, true);
  assert.equal(calls.dm.length, 1);

  const allTest = await svc.testAllChannels({ message: '联调测试' });
  assert.equal(allTest.ok, true);
  assert.equal(allTest.deliveredCount, 4); // 1 webhook + 1 dm + 1 group + 1 weixin

  // Attention event suppressed in foreground; explicit notify_human STILL delivers!
  const fgSuppressed = await svc.escalate({ botId: 'bot-main', kind: 'blocked', title: 'FG' }, { foreground: true, source: 'attention' });
  assert.equal(fgSuppressed.suppressed, true);
  assert.equal(fgSuppressed.reason, 'FOREGROUND_SUPPRESSED');

  const botCtx = svc.forBot('bot-main');
  const toolEscalation = await botCtx.notifyFromBot({
    requestId: 'tool_req_0001',
    title: '仓库权限不足',
    reason: '写入 /Users/bob/proj 时被拦截 sk-secret9999999999',
    severity: 'critical',
    options: ['授权写入', '改用临时目录'],
  });
  assert.equal(toolEscalation.ok, true);
  assert.equal(toolEscalation.deliveredCount, 4);
  assert.equal(calls.phone.length, 1); // critical severity triggered urgent phone!
  // Check redaction in outgoing webhook card.
  const lastCardText = webhookBodies[webhookBodies.length - 1].card.elements[0].content;
  assert.equal(lastCardText.includes('/Users/bob/'), false);
  assert.equal(lastCardText.includes('sk-secret9999999999'), false);
  assert.match(lastCardText, /~\/proj/);

  // Quiet hours at 23:30 blocks non-critical failed/blocked attention event, allows approval breakthrough!
  clock = new Date(2026, 10, 24, 23, 30, 0).getTime();
  const quietSuppressed = await svc.escalate({ botId: 'bot-main', kind: 'failed', title: '夜间失败' }, { foreground: false, source: 'attention' });
  assert.equal(quietSuppressed.suppressed, true);
  assert.equal(quietSuppressed.reason, 'QUIET_HOURS');

  const approvalBreak = await svc.escalate({ botId: 'bot-main', kind: 'approval', title: '高危写入审批' }, { foreground: false, source: 'attention' });
  assert.equal(approvalBreak.ok, true);

  // Same requestId in notifyFromBot deduplicates cleanly; changing payload throws conflict.
  const dupTool = await botCtx.notifyFromBot({
    requestId: 'tool_req_0001',
    title: '仓库权限不足',
    reason: '写入 /Users/bob/proj 时被拦截 sk-secret9999999999',
    severity: 'critical',
    options: ['授权写入', '改用临时目录'],
  });
  assert.equal(dupTool.duplicate, true);
  await assert.rejects(
    () => botCtx.notifyFromBot({ requestId: 'tool_req_0001', title: '不同', reason: '内容' }),
    { code: 'ESCALATION_REQUEST_CONFLICT' }
  );

  // Tool cooldown blocks immediate non-critical notify_human call; hourly limit blocks after 20 calls.
  const firstWindowCall = await botCtx.notifyFromBot({ requestId: 'tool_req_cd_1', title: '首个通知', reason: '说明1' });
  assert.equal(firstWindowCall.ok, true);

  const cdRes = await botCtx.notifyFromBot({ requestId: 'tool_req_0002', title: '普通阻塞', reason: '稍等' });
  assert.equal(cdRes.suppressed, true);
  assert.equal(cdRes.code, 'ESCALATION_COOLDOWN');

  for (let i = 2; i <= 20; i++) {
    clock += 31000;
    const res = await botCtx.notifyFromBot({ requestId: 'tool_rate_' + String(i).padStart(4, '0'), title: 'T' + i, reason: 'R' + i });
    assert.equal(res.ok, true);
  }
  clock += 31000;
  const rateLimited = await botCtx.notifyFromBot({ requestId: 'tool_rate_limit', title: 'Over', reason: 'Over' });
  assert.equal(rateLimited.suppressed, true);
  assert.equal(rateLimited.code, 'ESCALATION_RATE_LIMITED');

  // Remove webhook cleanly.
  const rmRes = await svc.removeFeishuWebhook({ id: savedWh.webhookId });
  assert.equal(rmRes.ok, true);
  assert.equal(rmRes.status.feishuWebhooks.length, 0);
});

test('createToolPolicy & createNativeSettingsTools expose and invoke escalation_channels_status and notify_human only when provided', async (t) => {
  const home = makePrivateTmp('openbot-esc-tools-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const delivered = [];
  const humanEscalation = {
    channelsStatus: () => ({ ok: true, enabled: true, hasAnyEnabledChannel: true, weixinClawbotEnabled: true }),
    notifyFromBot: async (args) => {
      delivered.push(args);
      return { ok: true, requestId: args.requestId, deliveredCount: 1, channels: [{ channel: 'weixin-clawbot', ok: true, status: 'accepted' }] };
    },
  };

  // Without humanEscalation -> hidden from tool schemas.
  const withoutPolicy = createToolPolicy({ context: { botId: 'bot-1' }, callModel: () => ({ content: 'ok' }) });
  assert.equal(withoutPolicy.schemas.some(s => s.function.name === 'notify_human'), false);

  // With humanEscalation -> visible & callable via executeCall.
  const withPolicy = createToolPolicy({
    context: { botId: 'bot-1', humanEscalation },
    callModel: () => ({ content: 'ok' }),
  });
  assert.equal(withPolicy.schemas.some(s => s.function.name === 'escalation_channels_status'), true);
  assert.equal(withPolicy.schemas.some(s => s.function.name === 'notify_human'), true);

  const [c1] = withPolicy.acceptReply({
    content: '',
    tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'escalation_channels_status', arguments: '{}' } }],
  });
  const r1 = await withPolicy.executeCall(c1);
  withPolicy.finishBatch();
  assert.equal(JSON.parse(r1.content).data.hasAnyEnabledChannel, true);

  const [c2] = withPolicy.acceptReply({
    content: '',
    tool_calls: [{
      id: 'tc2',
      type: 'function',
      function: {
        name: 'notify_human',
        arguments: JSON.stringify({
          requestId: 'tool_call_001',
          title: '需要人工登录',
          reason: '浏览器会话失效',
          severity: 'urgent',
          options: ['扫码登录', '切换账号'],
        }),
      },
    }],
  });
  const r2 = await withPolicy.executeCall(c2);
  withPolicy.finishBatch();
  assert.equal(JSON.parse(r2.content).data.ok, true);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].requestId, 'tool_call_001');

  // Also test native-settings-tools MCP bridge registration with humanEscalation.
  const native = await createNativeSettingsTools({
    botId: 'bot-1',
    nodePath: process.execPath,
    guard: () => ({}),
    getDeps: () => ({}),
    humanEscalation,
  });
  t.after(() => native.close());
  assert.ok(Array.isArray(native.mcpServers) && native.mcpServers.length === 1);
  assert.equal(native.mcpServers[0].name, 'openbot_settings');
});
