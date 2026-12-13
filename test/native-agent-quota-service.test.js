'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createNativeAgentQuotaService,
  parseKimiConfig,
  normalizeKimiUsagePayload,
  normalizeAgyUsagePayload
} = require('../src/native-agent-quota-service');
const { OpenBotCodexQuota } = require('../renderer/openbot-codex-quota');
const agents = require('../src/agents');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parseKimiConfig extracts models, cost hints, and providers while stripping secrets', () => {
  const toml = [
    'default_model = "kimi-code/kimi-for-coding"',
    '[providers."managed:kimi-code"]',
    'type = "kimi"',
    'api_key = "sk-secret-do-not-leak"',
    'base_url = "https://api.kimi.com/coding/v1"',
    '[providers."managed:kimi-code".oauth]',
    'storage = "file"',
    '[providers."custom-openai"]',
    'type = "openai"',
    'api_key = "sk-custom-secret"',
    'base_url = "https://api.example.com/v1"',
    '[models."kimi-code/k3.1-pro-highspeed"]',
    'provider = "managed:kimi-code"',
    'model = "k3.1-pro-highspeed"',
    'display_name = "K3.1 Pro Highspeed 2x Usage Cost"',
    'support_efforts = [ "low", "high", "max" ]',
    'default_effort = "high"',
    '[models."custom-openai/gpt-5"]',
    'provider = "custom-openai"',
    'model = "gpt-5"',
    'display_name = "Custom GPT-5"'
  ].join('\n');

  const parsed = parseKimiConfig(toml);
  assert.equal(parsed.defaultModel, 'kimi-code/kimi-for-coding');
  assert.equal(parsed.hasManagedProvider, true);
  assert.equal(parsed.providers['managed:kimi-code'].hasOauth, true);
  assert.equal(parsed.models.length, 2);
  assert.equal(parsed.models[0].isNativeSubscription, true);
  assert.equal(parsed.models[0].costHint, '2x Usage Cost');
  assert.deepEqual(parsed.models[0].supportEfforts, ['low', 'high', 'max']);
  assert.equal(parsed.models[1].isNativeSubscription, false);
  assert.equal(parsed.models[1].provider, 'custom-openai');
  assert.equal(JSON.stringify(parsed).includes('sk-secret-do-not-leak'), false);
  assert.equal(JSON.stringify(parsed).includes('sk-custom-secret'), false);
});

test('normalizeKimiUsagePayload parses 5h/7d usages and limits fallback', () => {
  const nowIso = '2026-12-02T00:00:00.000Z';
  const primary = normalizeKimiUsagePayload({
    usages: {
      limit_5h: { used_ratio: 0.0405, reset_time: '2026-12-02T03:00:00Z' },
      limit_7d: { used_ratio: 0.0774, reset_time: '2026-12-05T02:27:07Z' }
    }
  }, nowIso);
  assert.equal(primary.buckets.length, 2);
  assert.equal(primary.buckets[0].id, 'kimi:5h');
  assert.equal(primary.buckets[0].windowMinutes, 300);
  assert.equal(primary.buckets[0].remainingPercent, 95.95);
  assert.equal(primary.buckets[1].id, 'kimi:7d');
  assert.equal(primary.buckets[1].windowMinutes, 10080);
  assert.equal(primary.buckets[1].remainingPercent, 92.26);
  assert.equal(primary.restricted, false);

  const fallback = normalizeKimiUsagePayload({
    limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', remaining: '0', resetTime: '2026-12-02T03:00:00Z' } }]
  }, nowIso);
  assert.equal(fallback.buckets.length, 1);
  assert.equal(fallback.buckets[0].remainingPercent, 0);
  assert.equal(fallback.restricted, true);
});

test('normalizeAgyUsagePayload parses agy /usage JSON cleanly and rejects non-zero num_turns', () => {
  const obs = '2026-12-02T00:00:00.000Z';
  const valid = normalizeAgyUsagePayload({
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.8772, reset_time: '2026-12-08T09:01:17Z' }]
        }]
      }
    }
  }, obs);
  assert.equal(valid.buckets.length, 1);
  assert.equal(valid.buckets[0].groupLabel, 'Gemini 模型');
  assert.equal(valid.buckets[0].windowMinutes, 10080);
  assert.equal(valid.buckets[0].remainingPercent, 87.72);

  assert.equal(normalizeAgyUsagePayload({ status: 'ERROR', num_turns: 0, command: { name: 'usage' } }, obs), null);
  assert.equal(normalizeAgyUsagePayload({ status: 'SUCCESS', num_turns: 1, command: { name: 'usage' } }, obs), null);
});

test('NativeAgentQuotaService reads Kimi usages, detects custom provider, handles 401/network fallback, and persists manual expiry', async t => {
  const dir = makeTempDir('openbot-native-quota-kimi-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cliHome = path.join(dir, 'home');
  const userDataDir = path.join(dir, 'userdata');
  const kimiDir = path.join(cliHome, '.kimi-code');
  fs.mkdirSync(path.join(kimiDir, 'credentials'), { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const secretTok = 'kimi-secret-access-token-xyz';
  const credFilePath = path.join(kimiDir, 'credentials', 'kimi-code.json');
  fs.writeFileSync(credFilePath, JSON.stringify({
    access_token: secretTok,
    refresh_token: 'kimi-refresh-secret-abc',
    expires_at: Math.floor(Date.parse('2026-12-02T00:15:00.000Z') / 1000),
    expires_in: 900,
    token_type: 'Bearer'
  }), { mode: 0o600 });

  fs.writeFileSync(path.join(kimiDir, 'config.toml'), [
    'default_model = "kimi-code/kimi-for-coding"',
    '[providers."managed:kimi-code"]',
    'type = "kimi"',
    'base_url = "https://api.kimi.com/coding/v1"',
    '[models."kimi-code/kimi-for-coding"]',
    'provider = "managed:kimi-code"',
    '[models."custom-openai/gpt-5"]',
    'provider = "custom-openai"'
  ].join('\n'), { mode: 0o600 });

  let fetchCalls = 0;
  let mode = 'ok';
  let currentTime = Date.parse('2026-12-02T00:00:00.000Z');

  const svc = createNativeAgentQuotaService({
    userDataDir,
    env: { ...process.env, HOME: cliHome, OPENBOT_CLI_HOME: cliHome },
    now: () => currentTime,
    fetchImpl: async (url, init) => {
      if (url === 'https://auth.kimi.com/api/oauth/token') {
        return {
          status: 400,
          ok: false,
          json: async () => ({ error: 'invalid_grant' })
        };
      }
      if (url === 'https://api.kimi.com/coding/v1/me') {
        return {
          status: 200,
          ok: true,
          json: async () => ({ user_level_name: 'Allegretto', region: 'REGION_CN' })
        };
      }
      fetchCalls++;
      assert.equal(url, 'https://api.kimi.com/coding/v1/usages');
      assert.equal(init.headers.Authorization, `Bearer ${secretTok}`);
      if (mode === '401') return { status: 401, ok: false, json: async () => ({}) };
      if (mode === 'err') throw new Error(`network fail with ${secretTok}`);
      return {
        status: 200,
        ok: true,
        json: async () => ({
          usages: {
            limit_5h: { used_ratio: 0.1, reset_time: '2026-12-02T05:00:00Z' },
            limit_7d: { used_ratio: 0.25, reset_time: '2026-12-08T00:00:00Z' }
          }
        })
      };
    }
  });

  // 1. Native subscription read + cache hit
  const acc1 = await svc.readQuota('agent:kimi');
  assert.equal(fetchCalls, 1);
  assert.equal(acc1.authState, 'authenticated');
  assert.equal(acc1.modelSource, 'native-subscription');
  assert.equal(acc1.planLabel, 'Allegretto');
  assert.equal(acc1.subscriptionTag, 'Kimi Code · Allegretto');
  assert.equal(acc1.subscriptionQuota.buckets[0].remainingPercent, 90);
  assert.equal(acc1.subscriptionQuota.buckets[1].remainingPercent, 75);
  assert.equal(JSON.stringify(acc1).includes(secretTok), false);

  const accCached = await svc.readQuota('agent:kimi');
  assert.equal(fetchCalls, 1, 'cached within 90s TTL');
  assert.equal(accCached.subscriptionQuota.buckets[0].remainingPercent, 90);

  // 2. Manual expiry persistence (0o600) + summary projection
  const meta = svc.setSubscriptionMeta({ executorId: 'agent:kimi', expiresAt: '2026-12-31' });
  assert.equal(meta.expiresAt, '2026-12-31T23:59:59.000Z');
  assert.equal(fs.statSync(path.join(userDataDir, 'native-subscription-meta.json')).mode & 0o777, 0o600);

  const summary = svc.cachedSummaryForBot({ agent: { id: 'kimi', model: 'kimi-code/kimi-for-coding' } });
  assert.equal(summary.subscriptionTag, 'Kimi Code · Allegretto');
  assert.equal(summary.remainingPercent, 75);
  assert.equal(summary.expiresAt, '2026-12-31T23:59:59.000Z');
  assert.equal(summary.expiresAtSource, 'manual');

  // 3. Same kimi harness + custom provider model
  const customAcc = await svc.readQuota('agent:kimi', { model: 'custom-openai/gpt-5' });
  assert.equal(customAcc.modelSource, 'custom-provider');
  assert.equal(customAcc.subscriptionTag, '自定义 Provider · custom-openai');

  // 4. Network error retains stale cached quota and scrubs secret
  mode = 'err';
  const staleAcc = await svc.readQuota('agent:kimi', { force: true });
  assert.equal(staleAcc.subscriptionQuota.freshUntil, 0);
  assert.equal(staleAcc.subscriptionQuota.buckets[0].remainingPercent, 90);
  assert.equal(staleAcc.error.includes(secretTok), false);
  assert.ok(staleAcc.error.includes('***'));

  // 5. 401 + refresh invalid_grant -> expired, and credentials file stays intact
  mode = '401';
  const expiredAcc = await svc.readQuota('agent:kimi', { force: true });
  assert.equal(expiredAcc.authState, 'expired');
  assert.equal(expiredAcc.expiresAt, '2026-12-31T23:59:59.000Z');
  const persistedAfterFail = JSON.parse(fs.readFileSync(credFilePath, 'utf8'));
  assert.equal(persistedAfterFail.access_token, secretTok);
  assert.equal(persistedAfterFail.refresh_token, 'kimi-refresh-secret-abc');
});

test('NativeAgentQuotaService proactively refreshes expired 15-min Kimi OAuth access_token with lock and reads /me tier', async t => {
  const dir = makeTempDir('openbot-kimi-proactive-refresh-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cliHome = path.join(dir, 'home');
  const kimiDir = path.join(cliHome, '.kimi-code');
  const credPath = path.join(kimiDir, 'credentials', 'kimi-code.json');
  fs.mkdirSync(path.dirname(credPath), { recursive: true });
  fs.writeFileSync(path.join(kimiDir, 'device_id'), 'dev-id-123\n', { mode: 0o600 });

  const oldAt = 'old-access-token-secret-111';
  const oldRt = 'old-refresh-token-secret-222';
  const newAt = 'new-access-token-secret-333';
  const newRt = 'new-refresh-token-secret-444';
  const nowMs = Date.parse('2026-12-02T02:00:00.000Z');

  fs.writeFileSync(credPath, JSON.stringify({
    access_token: oldAt,
    refresh_token: oldRt,
    expires_at: Math.floor(nowMs / 1000) - 300,
    expires_in: 900,
    scope: 'kimi-code',
    token_type: 'Bearer'
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(kimiDir, 'config.toml'), 'default_model = "kimi-code/kimi-for-coding"\n[providers."managed:kimi-code"]\nbase_url = "https://api.kimi.com/coding/v1"\n', { mode: 0o600 });

  const calls = [];
  const svc = createNativeAgentQuotaService({
    userDataDir: dir,
    env: { ...process.env, HOME: cliHome, OPENBOT_CLI_HOME: cliHome },
    now: () => nowMs,
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (url === 'https://auth.kimi.com/api/oauth/token') {
        assert.equal(init.method, 'POST');
        assert.equal(init.headers['X-Msh-Device-Id'], 'dev-id-123');
        const params = new URLSearchParams(init.body);
        assert.equal(params.get('grant_type'), 'refresh_token');
        assert.equal(params.get('refresh_token'), oldRt);
        assert.equal(params.get('client_id'), '17e5f671-d194-4dfb-9706-5516cb48c098');
        return {
          status: 200,
          ok: true,
          json: async () => ({
            access_token: newAt,
            refresh_token: newRt,
            expires_in: 900,
            scope: 'kimi-code',
            token_type: 'Bearer'
          })
        };
      }
      if (url === 'https://api.kimi.com/coding/v1/usages') {
        assert.equal(init.headers.Authorization, `Bearer ${newAt}`);
        return {
          status: 200,
          ok: true,
          json: async () => ({
            usages: {
              limit_5h: { used_ratio: 0.05, reset_time: '2026-12-02T07:00:00Z' },
              limit_7d: { used_ratio: 0.12, reset_time: '2026-12-08T00:00:00Z' }
            }
          })
        };
      }
      if (url === 'https://api.kimi.com/coding/v1/me') {
        assert.equal(init.headers.Authorization, `Bearer ${newAt}`);
        return {
          status: 200,
          ok: true,
          json: async () => ({ user_level_name: 'Allegretto', region: 'REGION_CN' })
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  const acc = await svc.readQuota('agent:kimi');
  assert.equal(acc.authState, 'authenticated');
  assert.equal(acc.planLabel, 'Allegretto');
  assert.equal(acc.subscriptionTag, 'Kimi Code · Allegretto');
  assert.equal(acc.subscriptionQuota.buckets[0].remainingPercent, 95);
  assert.equal(calls.map(c => c.url).join(','), 'https://auth.kimi.com/api/oauth/token,https://api.kimi.com/coding/v1/usages,https://api.kimi.com/coding/v1/me');
  assert.equal(fs.existsSync(path.join(kimiDir, 'oauth', 'kimi-code.lock')), false);
  const updated = JSON.parse(fs.readFileSync(credPath, 'utf8'));
  assert.equal(updated.access_token, newAt);
  assert.equal(updated.refresh_token, newRt);
  assert.equal(updated.expires_at, Math.floor(nowMs / 1000) + 900);
  assert.equal(fs.statSync(credPath).mode & 0o777, 0o600);
  const serialized = JSON.stringify(acc);
  assert.equal(serialized.includes(oldAt), false);
  assert.equal(serialized.includes(oldRt), false);
  assert.equal(serialized.includes(newAt), false);
  assert.equal(serialized.includes(newRt), false);
});

test('NativeAgentQuotaService retries /usages after reactive 401 refresh', async t => {
  const dir = makeTempDir('openbot-kimi-reactive-401-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cliHome = path.join(dir, 'home');
  const kimiDir = path.join(cliHome, '.kimi-code');
  const credPath = path.join(kimiDir, 'credentials', 'kimi-code.json');
  fs.mkdirSync(path.dirname(credPath), { recursive: true });
  const nowMs = Date.parse('2026-12-02T02:00:00.000Z');
  fs.writeFileSync(credPath, JSON.stringify({
    access_token: 'stale-at-secret',
    refresh_token: 'rt-secret-1',
    expires_at: Math.floor(nowMs / 1000) + 600,
    expires_in: 900
  }), { mode: 0o600 });

  let usageAttempt = 0;
  const svc = createNativeAgentQuotaService({
    userDataDir: dir,
    env: { ...process.env, HOME: cliHome, OPENBOT_CLI_HOME: cliHome },
    now: () => nowMs,
    fetchImpl: async (url, init) => {
      if (url === 'https://api.kimi.com/coding/v1/usages') {
        usageAttempt++;
        if (usageAttempt === 1) {
          assert.equal(init.headers.Authorization, 'Bearer stale-at-secret');
          return { status: 401, ok: false, json: async () => ({}) };
        }
        assert.equal(init.headers.Authorization, 'Bearer fresh-at-secret');
        return {
          status: 200,
          ok: true,
          json: async () => ({ usages: { limit_5h: { used_ratio: 0.2, reset_time: '2026-12-02T06:00:00Z' } } })
        };
      }
      if (url === 'https://auth.kimi.com/api/oauth/token') {
        return {
          status: 200,
          ok: true,
          json: async () => ({ access_token: 'fresh-at-secret', refresh_token: 'rt-secret-2', expires_in: 900 })
        };
      }
      return { status: 404, ok: false, json: async () => ({}) };
    }
  });

  const acc = await svc.readQuota('agent:kimi');
  assert.equal(usageAttempt, 2);
  assert.equal(acc.authState, 'authenticated');
  assert.equal(acc.subscriptionQuota.buckets[0].remainingPercent, 80);
});

test('NativeAgentQuotaService adopts token rotated by another kimi CLI process after invalid_grant', async t => {
  const dir = makeTempDir('openbot-kimi-cross-proc-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cliHome = path.join(dir, 'home');
  const kimiDir = path.join(cliHome, '.kimi-code');
  const credPath = path.join(kimiDir, 'credentials', 'kimi-code.json');
  fs.mkdirSync(path.dirname(credPath), { recursive: true });
  const nowMs = Date.parse('2026-12-02T02:00:00.000Z');
  fs.writeFileSync(credPath, JSON.stringify({
    access_token: 'proc1-at',
    refresh_token: 'proc1-rt',
    expires_at: Math.floor(nowMs / 1000) - 10,
    expires_in: 900
  }), { mode: 0o600 });

  const svc = createNativeAgentQuotaService({
    userDataDir: dir,
    env: { ...process.env, HOME: cliHome, OPENBOT_CLI_HOME: cliHome },
    now: () => nowMs,
    fetchImpl: async (url, init) => {
      if (url === 'https://auth.kimi.com/api/oauth/token') {
        fs.writeFileSync(credPath, JSON.stringify({
          access_token: 'winner-at-from-cli',
          refresh_token: 'winner-rt-from-cli',
          expires_at: Math.floor(nowMs / 1000) + 900,
          expires_in: 900
        }), { mode: 0o600 });
        return { status: 400, ok: false, json: async () => ({ error: 'invalid_grant' }) };
      }
      if (url === 'https://api.kimi.com/coding/v1/usages') {
        assert.equal(init.headers.Authorization, 'Bearer winner-at-from-cli');
        return {
          status: 200,
          ok: true,
          json: async () => ({ usages: { limit_7d: { used_ratio: 0.1, reset_time: '2026-12-08T00:00:00Z' } } })
        };
      }
      return { status: 500, ok: false };
    }
  });

  const acc = await svc.readQuota('agent:kimi');
  assert.equal(acc.authState, 'authenticated');
  assert.equal(acc.subscriptionQuota.buckets[0].remainingPercent, 90);
});

test('NativeAgentQuotaService keeps authenticated state and stale quota on transient refresh 500 error', async t => {
  const dir = makeTempDir('openbot-kimi-transient-500-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cliHome = path.join(dir, 'home');
  const kimiDir = path.join(cliHome, '.kimi-code');
  const credPath = path.join(kimiDir, 'credentials', 'kimi-code.json');
  fs.mkdirSync(path.dirname(credPath), { recursive: true });
  let nowMs = Date.parse('2026-12-02T02:00:00.000Z');
  fs.writeFileSync(credPath, JSON.stringify({
    access_token: 'tok-ok-secret',
    refresh_token: 'rt-ok-secret',
    expires_at: Math.floor(nowMs / 1000) + 600,
    expires_in: 900
  }), { mode: 0o600 });

  let phase = 'ok';
  const svc = createNativeAgentQuotaService({
    userDataDir: dir,
    env: { ...process.env, HOME: cliHome, OPENBOT_CLI_HOME: cliHome },
    now: () => nowMs,
    fetchImpl: async url => {
      if (url === 'https://auth.kimi.com/api/oauth/token') {
        return { status: 502, ok: false, json: async () => ({}) };
      }
      if (phase === 'ok' && url === 'https://api.kimi.com/coding/v1/usages') {
        return {
          status: 200,
          ok: true,
          json: async () => ({ usages: { limit_5h: { used_ratio: 0.15, reset_time: '2026-12-02T07:00:00Z' } } })
        };
      }
      if (url === 'https://api.kimi.com/coding/v1/usages') {
        return { status: 401, ok: false };
      }
      return { status: 404, ok: false };
    }
  });

  const first = await svc.readQuota('agent:kimi');
  assert.equal(first.subscriptionQuota.buckets[0].remainingPercent, 85);

  phase = '401';
  nowMs += 1000;
  const second = await svc.readQuota('agent:kimi', { force: true });
  assert.equal(second.authState, 'authenticated');
  assert.equal(second.subscriptionQuota.freshUntil, 0);
  assert.equal(second.subscriptionQuota.buckets[0].remainingPercent, 85);
  assert.ok(second.error.includes('502'));
  assert.equal(second.error.includes('rt-ok-secret'), false);
});

test('NativeAgentQuotaService routes global Kimi region to auth.kimi.ai and api.kimi.ai', async t => {
  const dir = makeTempDir('openbot-kimi-global-region-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cliHome = path.join(dir, 'home');
  const kimiDir = path.join(cliHome, '.kimi-code');
  const credPath = path.join(kimiDir, 'credentials', 'kimi-code.json');
  fs.mkdirSync(path.dirname(credPath), { recursive: true });
  const nowMs = Date.parse('2026-12-02T02:00:00.000Z');
  fs.writeFileSync(path.join(kimiDir, 'region'), 'global\n', { mode: 0o600 });
  fs.writeFileSync(path.join(kimiDir, 'config.toml'), 'default_model = "kimi-code/kimi-for-coding"\n[providers."managed:kimi-code"]\nbase_url = "https://api.kimi.ai/coding/v1"\n', { mode: 0o600 });
  fs.writeFileSync(credPath, JSON.stringify({
    access_token: 'global-old-at',
    refresh_token: 'global-rt',
    expires_at: Math.floor(nowMs / 1000) - 5,
    expires_in: 900
  }), { mode: 0o600 });

  const seenUrls = [];
  const svc = createNativeAgentQuotaService({
    userDataDir: dir,
    env: { ...process.env, HOME: cliHome, OPENBOT_CLI_HOME: cliHome },
    now: () => nowMs,
    fetchImpl: async url => {
      seenUrls.push(url);
      if (url === 'https://auth.kimi.ai/api/oauth/token') {
        return { status: 200, ok: true, json: async () => ({ access_token: 'global-new-at', refresh_token: 'global-rt-2', expires_in: 900 }) };
      }
      if (url === 'https://api.kimi.ai/coding/v1/usages') {
        return { status: 200, ok: true, json: async () => ({ usages: { limit_5h: { used_ratio: 0.02, reset_time: '2026-12-02T07:00:00Z' } } }) };
      }
      if (url === 'https://api.kimi.ai/coding/v1/me') {
        return { status: 200, ok: true, json: async () => ({ user_level_name: 'Pro', region: 'REGION_GLOBAL' }) };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  const acc = await svc.readQuota('agent:kimi');
  assert.deepEqual(seenUrls, [
    'https://auth.kimi.ai/api/oauth/token',
    'https://api.kimi.ai/coding/v1/usages',
    'https://api.kimi.ai/coding/v1/me'
  ]);
  assert.equal(acc.planLabel, 'Pro');
  assert.equal(acc.subscriptionTag, 'Kimi Code · Pro');
});

test('NativeAgentQuotaService reads AGY /usage and optional /credits cleanly', async t => {
  const dir = makeTempDir('openbot-native-quota-agy-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cliHome = path.join(dir, 'home');
  fs.mkdirSync(path.join(cliHome, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(
    path.join(cliHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    JSON.stringify({ auth_method: 'consumer', id_token_email: 'user@example.com', access_token: 'agy-secret-tok' }),
    { mode: 0o600 }
  );

  const calls = [];
  const svc = createNativeAgentQuotaService({
    userDataDir: dir,
    env: { ...process.env, HOME: cliHome, OPENBOT_CLI_HOME: cliHome, OPENBOT_AGY_BIN: '/mock/agy' },
    now: () => Date.parse('2026-12-02T00:00:00.000Z'),
    execFileImpl: async (bin, args) => {
      calls.push({ bin, args });
      if (args.includes('/usage')) {
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            num_turns: 0,
            command: {
              name: 'usage',
              data: {
                groups: [{
                  name: 'Gemini Models',
                  buckets: [{ id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.88, reset_time: '2026-12-08T09:01:17Z' }]
                }]
              }
            }
          }),
          stderr: ''
        };
      }
      throw new Error('no credits info found');
    }
  });

  const acc = await svc.readQuota('agent:agy');
  assert.equal(calls.length, 2);
  assert.equal(acc.providerId, 'agent:agy');
  assert.equal(acc.label, 'user@example.com');
  assert.equal(acc.subscriptionTag, 'Google AI 订阅');
  assert.equal(acc.creditsBalance, null);
  assert.equal(acc.subscriptionQuota.buckets[0].remainingPercent, 88);
  assert.equal(JSON.stringify(acc).includes('agy-secret-tok'), false);
});

test('OpenBotCodexQuota.format renders Kimi/AGY buckets, custom provider note, credits, and manual expiry countdown', () => {
  const now = Date.parse('2026-12-02T00:00:00.000Z');
  const tr = (zh, en) => zh;
  const rows = OpenBotCodexQuota.format({
    providerLabel: 'Kimi Code',
    authState: 'authenticated',
    modelSource: 'custom-provider',
    creditsBalance: 120,
    expiresAt: '2026-12-12T23:59:59.000Z',
    expiresAtSource: 'manual',
    subscriptionQuota: {
      observedAt: '2026-12-02T00:00:00.000Z',
      freshUntil: now + 90000,
      restricted: false,
      buckets: [
        { id: 'kimi:5h', windowMinutes: 300, remainingPercent: 96, resetAt: '2026-12-02T05:00:00.000Z' },
        { id: 'kimi:7d', groupLabel: 'Gemini 模型', windowMinutes: 10080, remainingPercent: 88, resetAt: '2026-12-08T09:00:00.000Z' }
      ]
    }
  }, tr, now);

  assert.ok(rows.some(r => r.includes('自定义模型来源')));
  assert.ok(rows.some(r => r.includes('5 小时') && r.includes('96%')));
  assert.ok(rows.some(r => r.includes('Gemini 模型 · 7 天') && r.includes('88%')));
  assert.ok(rows.some(r => r.includes('Credits · 120')));
  assert.ok(rows.some(r => r.includes('订阅到期') && r.includes('11 天后') && r.includes('（手动）')));
});

test('runAgent passes -m <model> for kimi CLI without changing kimi defaultTransport', async t => {
  assert.equal(agents.getSpec('kimi').defaultTransport, undefined);
  const dir = makeTempDir('openbot-kimi-cli-flag-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const argsOut = path.join(dir, 'argv.json');
  const mockKimi = path.join(dir, 'kimi');
  fs.writeFileSync(mockKimi, `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write('ok\\n');
`, { mode: 0o755 });

  const kimiSpec = agents.getSpec('kimi');
  const res = await agents.runAgent({
    spec: kimiSpec,
    transport: 'cli',
    bin: mockKimi,
    model: 'kimi-code/k3.1-pro',
    prompt: 'hello',
    cwd: dir,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH || ''}` }
  });
  assert.equal(res.text.trim(), 'ok');
  const argv = JSON.parse(fs.readFileSync(argsOut, 'utf8'));
  assert.ok(argv.includes('-m'));
  assert.equal(argv[argv.indexOf('-m') + 1], 'kimi-code/k3.1-pro');
});
