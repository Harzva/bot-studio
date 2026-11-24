'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { WeixinClawbotManager } = require('../src/weixin-clawbot-manager');

function makePrivateTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function makeHostStub() {
  const state = {
    primaryBotId: 'bot-main',
    bots: [
      {
        id: 'bot-main',
        name: 'HarvisBrain',
        primary: true,
        providerId: 'p1',
        harness: 'legacy',
        executionLocation: 'local',
      },
    ],
  };
  const config = {
    view: () => ({ profiles: [{ id: 'p1', name: 'Test' }] }),
    _profiles: () => [{ id: 'p1', name: 'Test', apiKey: 'sk-test', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }],
    _profile: () => ({ id: 'p1', name: 'Test', apiKey: 'sk-test', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }),
    effective: () => ({ source: 'profile', apiKey: 'sk-test', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }),
  };
  return { getState: () => state, config };
}

class FakeDeliveryStore {
  constructor({ dir }) {
    this.file = path.join(dir, 'deliveries.json');
    this.records = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : [];
  }
  list() { return this.records; }
  enqueue(item) {
    const now = Date.now();
    const rec = { ...item, status: 'queued', errorCode: '', createdAt: now, updatedAt: now };
    this.records.push(rec);
    fs.writeFileSync(this.file, JSON.stringify(this.records), { mode: 0o600 });
    return { receipt: rec };
  }
  update(rec, patch) {
    Object.assign(rec, patch, { updatedAt: Date.now() });
    fs.writeFileSync(this.file, JSON.stringify(this.records), { mode: 0o600 });
  }
  close() {}
}

test('detectClawbotAgy & importFromClawbotAgy stay read-only on source dir and reject untrusted baseUrl', async (t) => {
  const home = makePrivateTmp('openbot-wx-home-');
  const agyDir = makePrivateTmp('openbot-wx-agy-');
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(agyDir, { recursive: true, force: true });
  });

  const tokenFile = path.join(agyDir, 'token.json');
  const stateFile = path.join(agyDir, 'state.json');
  fs.writeFileSync(tokenFile, JSON.stringify({
    accountId: 'acc123@im.bot',
    userId: 'user123@im.wechat',
    token: 'tok_secret_123456',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    savedAt: '2026-11-20T00:00:00.000Z',
  }));
  fs.writeFileSync(stateFile, JSON.stringify({
    users: {
      'user123@im.wechat': {
        contextToken: 'ctx_tok_xyz',
        lastSeenAt: '2026-11-24T12:00:00.000Z',
      },
    },
  }));
  const beforeTokenMtime = fs.statSync(tokenFile).mtimeMs;
  const beforeStateMtime = fs.statSync(stateFile).mtimeMs;

  const { getState, config } = makeHostStub();
  const mgr = new WeixinClawbotManager({
    home,
    getState,
    config,
    clawbotAgyDir: agyDir,
  });
  t.after(() => mgr.close());

  const initial = mgr.status();
  assert.equal(initial.bound, false);
  assert.equal(initial.clawbotAgyDetected.available, true);
  assert.equal(initial.clawbotAgyDetected.accountId, 'acc123@im.bot');
  assert.equal(initial.clawbotAgyDetected.hasContextToken, true);

  const imported = await mgr.importFromClawbotAgy({ autoStart: true });
  assert.equal(imported.ok, true);
  assert.equal(imported.status.bound, true);
  assert.equal(imported.status.botId, 'bot-main');
  assert.equal(imported.status.autoStart, true);
  assert.equal(imported.status.hasContextToken, true);

  // Source clawbot-agy directory must remain strictly untouched.
  assert.equal(fs.statSync(tokenFile).mtimeMs, beforeTokenMtime);
  assert.equal(fs.statSync(stateFile).mtimeMs, beforeStateMtime);

  // Untrusted baseUrl must be rejected.
  const badAgyDir = makePrivateTmp('openbot-wx-bad-');
  t.after(() => fs.rmSync(badAgyDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(badAgyDir, 'token.json'), JSON.stringify({
    accountId: 'acc@im.bot',
    userId: 'user@im.wechat',
    token: 'tok',
    baseUrl: 'https://evil.example.com',
  }));
  await assert.rejects(
    () => mgr.importFromClawbotAgy({ sourceDir: badAgyDir }),
    { code: 'WEIXIN_UNTRUSTED_HOST' }
  );
});

test('startLogin generates GIF QR dataUrl, allows cancelLogin, and connect persists context_token', async (t) => {
  const home = makePrivateTmp('openbot-wx-login-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  let resolvePoll;
  const { getState, config } = makeHostStub();
  let loginAborted = false;
  let receiveCalled = false;
  let mgr;

  const loadModule = async () => ({
    DeliveryStore: FakeDeliveryStore,
    loginWeixin: async ({ onQr, signal }) => {
      onQr('https://ilinkai.weixin.qq.com/qr/unit_test_1');
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          loginAborted = true;
          reject(Object.assign(new Error('ABORTED'), { code: 'ABORTED' }));
        }, { once: true });
      });
    },
    createWeixinApi: () => ({
      getUpdates: async () => {
        if (!receiveCalled) {
          receiveCalled = true;
          return {
            msgs: [
              {
                message_type: 1,
                from_user_id: 'owner@im.wechat',
                to_user_id: 'bot@im.bot',
                context_token: 'fresh_ctx_999',
              },
            ],
            nextCursor: 'c2',
          };
        }
        return await new Promise((resolve) => { resolvePoll = resolve; });
      },
      sendText: async () => ({ ok: true }),
    }),
    createWeixinChannel: ({ api }) => {
      const store = new FakeDeliveryStore({ dir: path.join(home, 'weixin-clawbot') });
      return {
        store,
        start: () => {},
        pollOnce: async () => {
          const data = await api.getUpdates('');
          return { nextCursor: data.nextCursor, msgs: data.msgs };
        },
        receive: () => ({ accepted: true }),
        stop: async () => { if (resolvePoll) resolvePoll({ msgs: [] }); },
      };
    },
  });

  mgr = new WeixinClawbotManager({ home, getState, config, loadModule });
  t.after(() => mgr.close());

  const loginRes = await mgr.startLogin({ botId: 'bot-main' });
  assert.equal(loginRes.ok, true);
  // Wait microtask for async loadModule/onQr.
  await new Promise(r => setTimeout(r, 30));
  const duringLogin = mgr.status();
  assert.equal(duringLogin.state, 'logging_in');
  assert.equal(duringLogin.login.active, true);
  assert.match(duringLogin.login.qrDataUrl, /^data:image\/gif;base64,/);

  const canceled = await mgr.cancelLogin();
  assert.equal(canceled.ok, true);
  assert.equal(loginAborted, true);
  assert.equal(canceled.status.login.active, false);

  // Now simulate stored credentials (via private dir) and connect to verify getUpdates captures context_token.
  const agyTmp = makePrivateTmp('openbot-wx-seed-');
  t.after(() => fs.rmSync(agyTmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(agyTmp, 'token.json'), JSON.stringify({
    accountId: 'bot@im.bot',
    userId: 'owner@im.wechat',
    token: 'tok_live',
    baseUrl: 'https://ilinkai.weixin.qq.com',
  }));
  await mgr.importFromClawbotAgy({ sourceDir: agyTmp });
  assert.equal(mgr.status().hasContextToken, false);

  const connRes = await mgr.connect();
  assert.equal(connRes.ok, true);
  await new Promise(r => setTimeout(r, 50));

  const postPoll = mgr.status();
  assert.equal(postPoll.hasContextToken, true);
  assert.ok(fs.existsSync(path.join(home, 'weixin-clawbot', 'context-state.json')));
  const mode = fs.statSync(path.join(home, 'weixin-clawbot', 'context-state.json')).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('sendNotification serializes concurrent sends, dedups across restarts, and returns honest failures', async (t) => {
  const home = makePrivateTmp('openbot-wx-send-');
  const agyTmp = makePrivateTmp('openbot-wx-seed2-');
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(agyTmp, { recursive: true, force: true });
  });

  const { getState, config } = makeHostStub();
  let apiMode = 'ok';
  let sendCount = 0;
  let inFlight = 0;
  let maxInFlight = 0;

  const loadModule = async () => ({
    DeliveryStore,
    createWeixinApi: () => ({
      sendText: async () => {
        sendCount++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(r => setTimeout(r, 25));
        inFlight--;
        if (apiMode === 'expired') {
          throw Object.assign(new Error('expired'), { code: 'WEIXIN_SESSION_EXPIRED' });
        }
        if (apiMode === 'rejected') {
          throw Object.assign(new Error('rejected'), { code: 'WEIXIN_API_REJECTED' });
        }
        if (apiMode === 'network') {
          throw new Error('ECONNRESET');
        }
        return { ret: 0 };
      },
    }),
    loginWeixin: async () => {},
    createWeixinChannel: () => ({ store: { list: () => [] }, close: () => {} }),
  });

  // Use a lightweight real-compatible DeliveryStore shim imported dynamically or local wrapper.
  const { DeliveryStore } = await import('../integrations/channels/delivery-store.mjs');

  let mgr = new WeixinClawbotManager({ home, getState, config, loadModule });

  // Unbound -> WEIXIN_LOGIN_REQUIRED
  const unboundRes = await mgr.sendNotification({ requestId: 'req_unbound_1', text: 'hello' });
  assert.equal(unboundRes.ok, false);
  assert.equal(unboundRes.code, 'WEIXIN_LOGIN_REQUIRED');
  assert.ok(unboundRes.remediation.length >= 2);

  // Import without contextToken -> WEIXIN_CONTEXT_TOKEN_REQUIRED
  fs.writeFileSync(path.join(agyTmp, 'token.json'), JSON.stringify({
    accountId: 'bot@im.bot',
    userId: 'owner@im.wechat',
    token: 'tok_send',
    baseUrl: 'https://ilinkai.weixin.qq.com',
  }));
  await mgr.importFromClawbotAgy({ sourceDir: agyTmp });
  const noCtxRes = await mgr.sendNotification({ requestId: 'req_noctx_001', text: 'hello' });
  assert.equal(noCtxRes.ok, false);
  assert.equal(noCtxRes.code, 'WEIXIN_CONTEXT_TOKEN_REQUIRED');
  assert.ok(noCtxRes.remediation.length >= 2);

  // Activate contextToken and run two concurrent sends -> serialized (maxInFlight === 1).
  mgr.persistContextToken('owner@im.wechat', 'ctx_ready_001', Date.now());
  const [r1, r2] = await Promise.all([
    mgr.sendNotification({ requestId: 'req_conc_0001', text: 'msg 1' }),
    mgr.sendNotification({ requestId: 'req_conc_0002', text: 'msg 2' }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(maxInFlight, 1);
  assert.equal(sendCount, 2);

  // Conflicting text with existing requestId throws WEIXIN_REQUEST_CONFLICT.
  await assert.rejects(
    () => mgr.sendNotification({ requestId: 'req_conc_0001', text: 'different text' }),
    { code: 'WEIXIN_REQUEST_CONFLICT' }
  );

  // Restart manager and replay requestId -> duplicate: true without new sendText call.
  await mgr.close();
  mgr = new WeixinClawbotManager({ home, getState, config, loadModule });
  const replay = await mgr.sendNotification({ requestId: 'req_conc_0001', text: 'msg 1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);
  assert.equal(sendCount, 2);

  // Network error -> unknown
  apiMode = 'network';
  const netErr = await mgr.sendNotification({ requestId: 'req_net_00001', text: 'network drop' });
  assert.equal(netErr.ok, false);
  assert.equal(netErr.status, 'unknown');

  // -14 Session expired -> rejected + WEIXIN_SESSION_EXPIRED
  apiMode = 'expired';
  const expErr = await mgr.sendNotification({ requestId: 'req_exp_00001', text: 'session lost' });
  assert.equal(expErr.ok, false);
  assert.equal(expErr.status, 'rejected');
  assert.equal(expErr.code, 'WEIXIN_SESSION_EXPIRED');

  await mgr.close();
});
