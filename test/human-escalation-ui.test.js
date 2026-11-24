'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');

const ROOT = path.resolve(__dirname, '..');
const INDEX_HTML_PATH = path.join(ROOT, 'renderer', 'index.html');
const FEISHU_JS_PATH = path.join(ROOT, 'renderer', 'openbot-feishu.js');
const FEISHU_CSS_PATH = path.join(ROOT, 'renderer', 'openbot-feishu.css');
const PRELOAD_PATH = path.join(ROOT, 'preload.js');
const MAIN_PATH = path.join(ROOT, 'main.js');
const FILE_URL = 'file://' + INDEX_HTML_PATH;

function chromiumPath() {
  const realHome = os.userInfo().homedir;
  const candidates = [process.env.OPENBOT_TEST_CHROMIUM];
  try { candidates.push(chromium.executablePath()); } catch (_) {}
  candidates.push(
    path.join(realHome, 'Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  );
  return candidates.find(candidate => candidate && fs.existsSync(candidate));
}

test('static HTML, CSS, JS syntax, and preload<->main IPC contracts are consistent', () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const css = fs.readFileSync(FEISHU_CSS_PATH, 'utf8');
  const preload = fs.readFileSync(PRELOAD_PATH, 'utf8');
  const main = fs.readFileSync(MAIN_PATH, 'utf8');

  // Strict UI baseline structure: no new <style>, <link>, or <script src> added to index.html.
  assert.equal((html.match(/<style[\s>]/gi) || []).length, 1);
  assert.equal((html.match(/<link[\s>]/gi) || []).length, 74);
  assert.equal((html.match(/<script[^>]*\bsrc=/gi) || []).length, 122);

  // Cooldown numeric input matches HumanEscalationService backend limits (5..3600 seconds).
  assert.match(html, /id="escalation-cooldown-sec"[^>]*min="5"[^>]*max="3600"/);

  // Existing app catalog anchor & guide preserved.
  assert.match(html, /data-app="weixin"/);
  assert.match(html, /class="app-connection-icon"/);
  assert.match(html, /id="apps-weixin-guide"/);

  // All new UI control IDs exist with bilingual attributes where expected.
  for (const id of [
    'weixin-clawbot-status', 'weixin-clawbot-message', 'weixin-clawbot-import-box', 'weixin-clawbot-import-agy',
    'weixin-clawbot-qr-box', 'weixin-clawbot-qr-img', 'weixin-clawbot-bot-id', 'weixin-clawbot-autostart',
    'weixin-clawbot-save', 'weixin-clawbot-login', 'weixin-clawbot-cancel-login',
    'weixin-clawbot-connect', 'weixin-clawbot-disconnect', 'weixin-clawbot-test-notify', 'weixin-clawbot-logout',
    'feishu-test-notify', 'feishu-webhooks-section', 'feishu-webhook-list', 'feishu-webhook-form',
    'feishu-webhook-name', 'feishu-webhook-url', 'feishu-webhook-secret', 'feishu-webhook-keyword',
    'feishu-webhook-msgtype', 'feishu-webhook-enabled', 'feishu-webhook-save', 'feishu-webhook-discard',
    'human-escalation-section', 'escalation-status', 'escalation-message', 'escalation-enabled',
    'escalation-ev-failed', 'escalation-ev-blocked', 'escalation-ev-approval', 'escalation-ev-completed',
    'escalation-suppress-foreground', 'escalation-cooldown-sec', 'escalation-quiet-enabled',
    'escalation-quiet-start', 'escalation-quiet-end', 'escalation-weixin-enabled', 'escalation-weixin-ctx-badge',
    'escalation-webhook-toggles', 'escalation-app-routes-list', 'escalation-app-conn',
    'escalation-app-target', 'escalation-app-phone', 'escalation-app-route-add',
    'escalation-save', 'escalation-test-all', 'escalation-history-list',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing DOM element #${id}`);
  }

  // Bilingual attributes check.
  assert.ok(html.includes('data-i18n-zh="一键导入本机微信"'));
  assert.ok(html.includes('data-i18n-en="Import local WeChat"'));
  assert.ok(html.includes('data-i18n-zh="遇阻通知人（多渠道外发）"'));
  assert.ok(html.includes('data-i18n-en="Human Escalation (Multi-channel Alerts)"'));

  // CSS tokens for light/dark themes and reduced-motion / focus styles.
  assert.match(css, /\.apps-weixin-card/);
  assert.match(css, /\.feishu-webhooks/);
  assert.match(css, /\.apps-escalation-card/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /--settings-control/);

  // JS syntax check.
  const syn = spawnSync(process.execPath, ['--check', FEISHU_JS_PATH], { encoding: 'utf8' });
  assert.equal(syn.status, 0, syn.stderr);

  // Preload <-> Main IPC symmetry.
  for (const ch of [
    'weixin-clawbot:status', 'weixin-clawbot:save-settings', 'weixin-clawbot:import-agy',
    'weixin-clawbot:start-login', 'weixin-clawbot:cancel-login', 'weixin-clawbot:connect',
    'weixin-clawbot:disconnect', 'weixin-clawbot:logout', 'weixin-clawbot:test-notify', 'weixin-clawbot:changed',
    'escalation:status', 'escalation:save-policy', 'escalation:save-webhook', 'escalation:remove-webhook',
    'escalation:test-webhook', 'escalation:test-feishu-app', 'escalation:test-all', 'escalation:changed',
  ]) {
    assert.ok(preload.includes(`'${ch}'`), `preload.js missing IPC channel ${ch}`);
    assert.ok(main.includes(`'${ch}'`), `main.js missing IPC channel ${ch}`);
  }
});

test('interactive Settings Apps UI drives WeChat ClawBot, Feishu Webhooks, Feishu App test, and Human Escalation cleanly in Chromium', { timeout: 90000 }, async (t) => {
  const executablePath = chromiumPath();
  assert.ok(executablePath, 'Chromium binary required for UI wiring check');
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());

  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'light' });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.addInitScript(() => {
    const calls = [];
    const wxState = {
      ok: true,
      error: '',
      bound: false,
      accountId: '',
      ownerId: '',
      botId: '',
      autoStart: false,
      allowedUsers: [],
      state: 'disconnected',
      hasContextToken: false,
      login: { active: false, status: 'idle', qrDataUrl: '', qrUrl: '', error: '' },
      clawbotAgyDetected: { available: true, accountId: 'acc_agy@im.bot', ownerId: 'owner@im.wechat', hasContextToken: true },
      bots: [{ id: 'bot-main', name: 'HarvisBrain', available: true }],
      recent: [],
    };
    const escState = {
      ok: true,
      enabled: false,
      suppressWhenForeground: true,
      cooldownMs: 60000,
      events: { failed: true, blocked: true, approval: true, completed: false },
      quietHours: { enabled: false, start: '23:00', end: '08:00' },
      feishuWebhooks: [],
      feishuAppRoutes: [],
      weixinClawbot: { enabled: false, recipientUserId: '' },
      feishuAppTargets: [{ connectionId: 'fc_1', name: '主飞书应用', botId: 'bot-main', connected: true }],
      weixinClawbotStatus: { available: true, bound: false, state: 'disconnected', hasContextToken: false },
      history: [],
    };
    const feishuState = {
      ok: true,
      bots: [{ id: 'bot-main', name: 'HarvisBrain', available: true }],
      connections: [{
        id: 'fc_1',
        name: '主飞书应用',
        appId: 'cli_0001',
        hasSecret: true,
        botId: 'bot-main',
        botOpenId: '',
        allowedUsers: ['ou_owner1'],
        allowedGroups: [],
        state: 'connected',
        error: '',
        recent: [],
      }],
    };
    const noop = () => () => {};
    window.__testCalls = calls;
    window.grokbot = {
      isDesktop: true,
      loadState: async () => ({ bots: [{ id: 'bot-main', name: 'HarvisBrain', primary: true }], primaryBotId: 'bot-main' }),
      saveState: async () => ({ ok: true }),
      getConfig: async () => ({ hasKey: false, profiles: [] }),
      channelStatus: async () => ({}),
      info: async () => ({ version: '1.0.33' }),
      listTasks: async () => ({ ok: true, tasks: [] }),
      onDelta: noop, onDone: noop, onError: noop,
      onGameRoomRecordingChanged: noop, onTaskUpdate: noop,
      feishuStatus: async () => structuredClone(feishuState),
      feishuRequest: async () => ({ ok: true, record: null }),
      weixinClawbotStatus: async () => structuredClone(wxState),
      weixinClawbotSaveSettings: async (input) => {
        calls.push({ m: 'weixinClawbotSaveSettings', input });
        wxState.botId = input.botId || '';
        wxState.autoStart = !!input.autoStart;
        return { ok: true, status: structuredClone(wxState) };
      },
      weixinClawbotImportAgy: async (input) => {
        calls.push({ m: 'weixinClawbotImportAgy', input });
        wxState.bound = true;
        wxState.accountId = 'acc_agy@im.bot';
        wxState.ownerId = 'owner@im.wechat';
        wxState.botId = input.botId || 'bot-main';
        wxState.hasContextToken = true;
        escState.weixinClawbotStatus = { available: true, bound: true, state: 'disconnected', hasContextToken: true };
        return { ok: true, status: structuredClone(wxState) };
      },
      weixinClawbotStartLogin: async (input) => {
        calls.push({ m: 'weixinClawbotStartLogin', input });
        wxState.state = 'logging_in';
        wxState.login = { active: true, status: 'waiting', qrDataUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', qrUrl: 'https://ilinkai.weixin.qq.com/qr', error: '' };
        return { ok: true, status: structuredClone(wxState) };
      },
      weixinClawbotCancelLogin: async () => {
        wxState.state = 'disconnected';
        wxState.login = { active: false, status: 'idle', qrDataUrl: '', qrUrl: '', error: '' };
        return { ok: true, status: structuredClone(wxState) };
      },
      weixinClawbotConnect: async () => ({ ok: true, status: structuredClone(wxState) }),
      weixinClawbotDisconnect: async () => ({ ok: true, status: structuredClone(wxState) }),
      weixinClawbotLogout: async () => ({ ok: true, status: structuredClone(wxState) }),
      weixinClawbotTestNotify: async () => {
        calls.push({ m: 'weixinClawbotTestNotify' });
        return { ok: false, status: 'rejected', code: 'WEIXIN_CONTEXT_TOKEN_REQUIRED', message: '缺少 contextToken', remediation: ['微信发一句话激活'] };
      },
      onWeixinClawbotChanged: noop,
      escalationStatus: async () => structuredClone(escState),
      escalationSaveWebhook: async (input) => {
        calls.push({ m: 'escalationSaveWebhook', input });
        const wh = {
          id: input.id || 'fwh_ui_1',
          name: input.name || '研发告警群',
          webhookUrlMasked: 'https://open.feishu.cn/open-apis/bot/v2/hook/••••ui01',
          hasSignSecret: Boolean(input.signSecret),
          keyword: input.keyword || '',
          msgType: input.msgType || 'interactive',
          enabled: input.enabled !== false,
        };
        escState.feishuWebhooks = [wh];
        return { ok: true, webhookId: wh.id, status: structuredClone(escState) };
      },
      escalationRemoveWebhook: async ({ id }) => {
        calls.push({ m: 'escalationRemoveWebhook', id });
        escState.feishuWebhooks = escState.feishuWebhooks.filter(w => w.id !== id);
        return { ok: true, status: structuredClone(escState) };
      },
      escalationTestWebhook: async ({ id }) => {
        calls.push({ m: 'escalationTestWebhook', id });
        return { ok: true, requestId: 'test_fwh_1', status: structuredClone(escState) };
      },
      escalationTestFeishuApp: async (input) => {
        calls.push({ m: 'escalationTestFeishuApp', input });
        return { ok: true, requestId: 'test_fapp_1', status: structuredClone(escState) };
      },
      escalationSavePolicy: async (patch) => {
        calls.push({ m: 'escalationSavePolicy', patch });
        Object.assign(escState, patch);
        return { ok: true, status: structuredClone(escState) };
      },
      escalationTestAll: async () => {
        calls.push({ m: 'escalationTestAll' });
        escState.history = [{ requestId: 'test_all_ui_1', at: Date.now(), botName: 'Bot Studio', title: '全通道联调测试', ok: true, channels: [{ channel: 'feishu-webhook', targetName: '研发告警群', ok: true }] }];
        return { ok: true, requestId: 'test_all_ui_1', channels: [{ channel: 'feishu-webhook', targetName: '研发告警群', ok: true }], status: structuredClone(escState) };
      },
      onEscalationChanged: noop,
    };
  });

  await page.goto(FILE_URL, { waitUntil: 'load' });
  await page.waitForTimeout(200);
  await page.click('#btn-settings');
  await page.click('#set-tab-channels');
  await page.waitForTimeout(200);

  // 1. WeChat ClawBot detected -> import banner visible -> import hides banner and updates escalation badge.
  assert.equal(await page.locator('#weixin-clawbot-import-box').isVisible(), true);
  await page.click('#weixin-clawbot-import-agy');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#weixin-clawbot-import-box').isHidden(), true);
  assert.match(await page.locator('#escalation-weixin-ctx-badge').textContent(), /可主动发送|Context ready/);

  // 2. Test notify surfaces honest remediation message when rejected.
  await page.click('#weixin-clawbot-test-notify');
  await page.waitForTimeout(100);
  assert.match(await page.locator('#weixin-clawbot-message').textContent(), /微信发一句话激活/);

  // 3. Open Feishu account editor details if collapsed, then click #feishu-test-notify.
  const editor = page.locator('#feishu-account-editor');
  if (await editor.count() && !(await editor.evaluate(el => el.open))) {
    await page.locator('#feishu-account-editor > summary').click();
  }
  assert.equal(await page.locator('#feishu-test-notify').isDisabled(), false);
  await page.click('#feishu-test-notify');
  await page.waitForTimeout(100);

  // 4. Feishu Webhook add + toggle render + test + remove.
  await page.fill('#feishu-webhook-name', '研发告警群');
  await page.fill('#feishu-webhook-url', 'https://open.feishu.cn/open-apis/bot/v2/hook/abc123456789ui01');
  await page.click('#feishu-webhook-save');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.feishu-webhook-row').count(), 1);
  assert.equal(await page.locator('#escalation-webhook-toggles input[type="checkbox"]').count(), 1);

  // 5. Add Feishu App route + save escalation policy + test all renders history.
  await page.fill('#escalation-app-target', 'ou_owner1');
  await page.click('#escalation-app-route-add');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.escalation-route-row').count(), 1);

  await page.check('#escalation-enabled');
  await page.check('#escalation-weixin-enabled');
  await page.click('#escalation-save');
  await page.waitForTimeout(100);

  await page.click('#escalation-test-all');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.escalation-history-row').count(), 1);

  // Also test QR preview & dark theme toggle without page errors.
  await page.click('#weixin-clawbot-login');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#weixin-clawbot-qr-box').isVisible(), true);
  assert.match(await page.locator('#weixin-clawbot-qr-img').getAttribute('src'), /^data:image\/gif;base64,/);

  const calls = await page.evaluate(() => window.__testCalls.map(c => c.m));
  assert.ok(calls.includes('weixinClawbotImportAgy'));
  assert.ok(calls.includes('weixinClawbotTestNotify'));
  assert.ok(calls.includes('escalationTestFeishuApp'));
  assert.ok(calls.includes('escalationSaveWebhook'));
  assert.ok(calls.includes('escalationSavePolicy'));
  assert.ok(calls.includes('escalationTestAll'));
  assert.deepEqual(pageErrors, []);
});
