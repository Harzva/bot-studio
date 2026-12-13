'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { Config } = require('../src/config');
const {
  parseKimiToml,
  repairKimiDefaultModelText,
  isLoopbackMagpieUrl,
  matchMagpiePresetForUrl,
  createHarnessMagpieBridge
} = require('../src/harness-magpie-bridge');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parseKimiToml & repairKimiDefaultModelText preserve comments, providers, and hooks', () => {
  const sample = [
    '# User config comment',
    'default_model = "magpie/codex/gpt-6.1-sol" # stale',
    '',
    '[providers."managed:kimi-code"]',
    'type = "kimi"',
    '',
    '[models."kimi-code/kimi-for-coding"]',
    'provider = "managed:kimi-code"',
    '',
    '[[hooks]]',
    'event = "PreToolUse"'
  ].join('\n');

  const parsed = parseKimiToml(sample);
  assert.equal(parsed.defaultModel, 'magpie/codex/gpt-6.1-sol');
  assert.equal(parsed.hasManagedProvider, true);
  assert.deepEqual(parsed.kimiCodeModels, ['kimi-code/kimi-for-coding']);

  const fixed = repairKimiDefaultModelText(sample, 'kimi-code/kimi-for-coding');
  assert.match(fixed, /^default_model = "kimi-code\/kimi-for-coding" # stale/m);
  assert.ok(fixed.includes('# User config comment'));
  assert.ok(fixed.includes('[[hooks]]'));
  assert.ok(fixed.includes('[models."kimi-code/kimi-for-coding"]'));
});

test('isLoopbackMagpieUrl skips local Magpie gateway URLs without skipping custom test endpoints', () => {
  assert.equal(isLoopbackMagpieUrl('http://127.0.0.1:3425/v1'), true);
  assert.equal(isLoopbackMagpieUrl('http://localhost:3425/v1'), true);
  assert.equal(isLoopbackMagpieUrl('http://[::1]:3425/v1'), true);
  assert.equal(isLoopbackMagpieUrl('http://127.0.0.1:49999/v1', 'http://127.0.0.1:3425', 'deepseek'), false);
  assert.equal(isLoopbackMagpieUrl('http://127.0.0.1:49999/v1', '', 'magpie_abc123'), true);
  assert.equal(matchMagpiePresetForUrl('https://api.deepseek.com/v1'), 'deepseek');
  assert.equal(matchMagpiePresetForUrl('https://api.moonshot.cn/v1'), 'moonshot-cn');
  assert.equal(matchMagpiePresetForUrl('https://custom.example.com/v1'), '');
});

test('R15 Kimi scan/repair fails closed without credentials and repairs stale default_model atomically', async t => {
  const dir = makeTempDir('openbot-kimi-sub-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cliHome = path.join(dir, 'cli-home');
  const userDataDir = path.join(dir, 'userdata');
  fs.mkdirSync(cliHome, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const bridge = createHarnessMagpieBridge({
    userDataDir,
    env: { ...process.env, OPENBOT_CLI_HOME: cliHome, HOME: cliHome }
  });

  // 1. Unauthenticated -> repair fails closed (anti-false-green)
  const unauth = await bridge.scanHarnessSubscription('agent:kimi');
  assert.equal(unauth.item.status, 'unauthenticated');
  assert.equal(unauth.item.repairable, false);
  await assert.rejects(() => bridge.repairHarnessSubscription('agent:kimi'), { code: 'KIMI_REPAIR_PRECONDITION_FAILED' });

  // 2. Write valid credentials + config with stale default_model
  const kimiDir = path.join(cliHome, '.kimi-code');
  fs.mkdirSync(path.join(kimiDir, 'credentials'), { recursive: true });
  fs.writeFileSync(path.join(kimiDir, 'credentials', 'kimi-code.json'), JSON.stringify({ access_token: 'secret-tok-123' }), { mode: 0o600 });
  const origToml = [
    '# header comment',
    'default_model = "magpie/codex/removed-model"',
    '[providers."managed:kimi-code"]',
    'type = "kimi"',
    '[models."kimi-code/kimi-for-coding"]',
    'provider = "managed:kimi-code"',
    '[[hooks]]',
    'name = "keep-me"'
  ].join('\n');
  fs.writeFileSync(path.join(kimiDir, 'config.toml'), origToml, { mode: 0o600 });

  const stale = await bridge.scanHarnessSubscription('agent:kimi');
  assert.equal(stale.item.status, 'authenticated_model_stale');
  assert.equal(stale.item.repairable, true);
  assert.equal(stale.item.suggestedModel, 'kimi-code/kimi-for-coding');
  assert.equal(JSON.stringify(stale).includes('secret-tok-123'), false, 'Never expose credential tokens in scan output');

  const repaired = await bridge.repairHarnessSubscription('agent:kimi');
  assert.equal(repaired.ok, true);
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.currentModel, 'kimi-code/kimi-for-coding');
  assert.equal(repaired.scan.status, 'authenticated_ready');

  const updatedToml = fs.readFileSync(path.join(kimiDir, 'config.toml'), 'utf8');
  assert.match(updatedToml, /^default_model = "kimi-code\/kimi-for-coding"/m);
  assert.ok(updatedToml.includes('# header comment'));
  assert.ok(updatedToml.includes('[[hooks]]'));
  assert.equal(fs.readFileSync(path.join(kimiDir, 'config.toml.bak'), 'utf8'), origToml);
  assert.equal(fs.statSync(path.join(kimiDir, 'config.toml')).mode & 0o777, 0o600);
});

test('R15 loginHarnessSubscription invokes kimi login via execFile array args and opens verification URL', async t => {
  const dir = makeTempDir('openbot-kimi-login-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cliHome = path.join(dir, 'cli-home');
  fs.mkdirSync(cliHome, { recursive: true });

  const cliCalls = [];
  const openedUrls = [];
  const bridge = createHarnessMagpieBridge({
    userDataDir: dir,
    env: { ...process.env, OPENBOT_CLI_HOME: cliHome, OPENBOT_KIMI_BIN: '/mock/bin/kimi' },
    openExternal: async url => { openedUrls.push(url); },
    execFileImpl: async (bin, args, opts) => {
      cliCalls.push({ bin, args, home: opts?.env?.HOME });
      return { stdout: 'Visit https://auth.kimi.example/device?user_code=ABCD-1234 code: ABCD-1234', stderr: '' };
    }
  });

  const res = await bridge.loginHarnessSubscription('agent:kimi', { region: 'global' });
  assert.equal(res.ok, true);
  assert.equal(res.authUrl, 'https://auth.kimi.example/device?user_code=ABCD-1234');
  assert.equal(res.userCode, 'ABCD-1234');
  assert.deepEqual(openedUrls, ['https://auth.kimi.example/device?user_code=ABCD-1234']);
  assert.deepEqual(cliCalls, [{ bin: '/mock/bin/kimi', args: ['login', '--region', 'global'], home: cliHome }]);
});

test('R15 configureHarnessApi & syncStudioToMagpie are idempotent, skip loopback, write 0o600 SHA-256 ledger, and probe models', async t => {
  const dir = makeTempDir('openbot-magpie-sync-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cliHome = path.join(dir, 'cli-home');
  const userDataDir = path.join(dir, 'userdata');
  const codexHomeDir = path.join(dir, 'codex-home-1');
  fs.mkdirSync(cliHome, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(codexHomeDir, { recursive: true });
  fs.writeFileSync(path.join(codexHomeDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'codex-tok' } }), { mode: 0o600 });

  const gateway = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'moonshot-cn/kimi-k2.5' }, { id: 'codex/gpt-5' }] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const gwUrl = `http://127.0.0.1:${gateway.address().port}`;

  const config = new Config(userDataDir);
  // Pre-seed a loopback Magpie profile that MUST be skipped when pushing to Magpie
  assert.equal(config.upsertProfile({
    id: 'magpie_local',
    name: 'Magpie Loopback',
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: 'local-magpie-secret',
    model: 'group/omini-auto'
  }).ok, true);

  const magpieProviders = new Map();
  const calls = [];
  const bridge = createHarnessMagpieBridge({
    userDataDir,
    config,
    codexBotHomes: () => ({
      listHomes: async () => ({ homes: [{ path: codexHomeDir, authState: 'authenticated', hasAuth: true }] })
    }),
    magpieConnections: () => ({
      invoke: async op => op === 'status' ? { gatewayUrl: gwUrl } : { ok: true }
    }),
    env: { ...process.env, OPENBOT_CLI_HOME: cliHome, OPENBOT_MAGPIE_BIN: '/mock/bin/magpie' },
    execFileImpl: async (bin, args) => {
      calls.push({ bin, args });
      if (args[0] === 'providers') {
        const lines = [...magpieProviders.keys()].map(id => `  Provider  ${id}  api.example.com  ● active`);
        return { stdout: lines.join('\n'), stderr: '' };
      }
      if (args[0] === 'provider' && args[1] === 'add') {
        const idArg = args.find(a => a.startsWith('id='));
        const id = idArg ? idArg.slice(3) : 'custom';
        magpieProviders.set(id, { args });
        return { stdout: `added ${id}`, stderr: '' };
      }
      if (args[0] === 'provider' && args[1] === 'key') {
        magpieProviders.set(args[2], { keyUpdated: true });
        return { stdout: `updated ${args[2]}`, stderr: '' };
      }
      if (args[0] === 'accounts' && args[1] === '--json') {
        return { stdout: JSON.stringify([{ agent: 'codex', user: 'test@example.com', plan: 'plus', active: true }]), stderr: '' };
      }
      return { stdout: 'ok', stderr: '' };
    }
  });

  const secretKey1 = 'sk-moonshot-secret-111111';
  const res1 = await bridge.configureHarnessApi({
    harnessId: 'agent:kimi',
    name: 'Kimi Moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'kimi-k2.5',
    apiKey: secretKey1,
    syncToMagpie: true
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.magpieSynced, true);
  assert.equal(res1.syncResult.status, 'added');
  assert.equal(res1.gatewayReachable, true);
  assert.equal(res1.modelsCount, 2);
  assert.equal(JSON.stringify(res1).includes(secretKey1), false, 'API key never returned in response');

  // Verify ledger permissions & zero plaintext secrets on disk
  const ledgerFile = path.join(userDataDir, 'magpie-provider-sync.json');
  assert.equal(fs.statSync(ledgerFile).mode & 0o777, 0o600);
  const ledgerText = fs.readFileSync(ledgerFile, 'utf8');
  assert.equal(ledgerText.includes(secretKey1), false);
  assert.equal(ledgerText.includes('local-magpie-secret'), false);

  // Sync all first time -> harness_agent_kimi unchanged, magpie_local skipped loopback, codex imported w/ --access-only --yes
  const sync1 = await bridge.syncStudioToMagpie();
  assert.equal(sync1.ok, true);
  assert.equal(sync1.unchangedCount, 1);
  assert.equal(sync1.skippedLoopbackCount, 1);
  assert.equal(sync1.importedCodexCount, 1);
  assert.equal(sync1.accountsCount, 1);
  assert.equal(sync1.gatewayReachable, true);
  assert.equal(sync1.modelsCount, 2);
  assert.ok(calls.some(c => c.args[0] === 'accounts' && c.args[1] === 'import' && c.args.includes('--access-only') && c.args.includes('--yes')));
  assert.equal(calls.some(c => c.args.includes('local-magpie-secret')), false, 'Loopback Magpie profile must NEVER be pushed back into Magpie');

  // Update API key -> must use `provider key`, NOT duplicate `provider add`
  const secretKey2 = 'sk-moonshot-secret-222222';
  const res2 = await bridge.configureHarnessApi({
    harnessId: 'agent:kimi',
    name: 'Kimi Moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'kimi-k2.5',
    apiKey: secretKey2,
    syncToMagpie: true
  });
  assert.equal(res2.syncResult.status, 'updated');
  assert.equal(calls.filter(c => c.args[0] === 'provider' && c.args[1] === 'add').length, 1);
  assert.equal(calls.filter(c => c.args[0] === 'provider' && c.args[1] === 'key').length, 1);
});

test('R15 real subprocess failure with non-sk API keys never leaks plaintext secrets or Command failed argv', async t => {
  const dir = makeTempDir('openbot-magpie-redact-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cliHome = path.join(dir, 'cli-home');
  const userDataDir = path.join(dir, 'userdata');
  fs.mkdirSync(cliHome, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const mockBin = path.join(dir, 'mock-magpie.sh');
  fs.writeFileSync(
    mockBin,
    '#!/bin/sh\nif [ "$1" = "providers" ]; then exit 0; fi\necho "simulated magpie failure: $*" >&2\nexit 2\n',
    { mode: 0o755 }
  );

  const config = new Config(userDataDir);
  const bridge = createHarnessMagpieBridge({
    userDataDir,
    config,
    env: { ...process.env, OPENBOT_CLI_HOME: cliHome, OPENBOT_MAGPIE_BIN: mockBin }
  });

  const googleSecret = 'AIzaSyD_SuperSecretGoogleApiKey_987654321';
  const customSecret = 'custom_secret_token_987654321';

  const res = await bridge.configureHarnessApi({
    harnessId: 'agent:gemini',
    name: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-pro',
    apiKey: googleSecret,
    syncToMagpie: true
  });
  assert.equal(res.ok, true);
  assert.equal(res.magpieSynced, false);
  assert.equal(res.syncResult.status, 'sync_failed');
  assert.equal(JSON.stringify(res).includes(googleSecret), false);
  assert.equal(JSON.stringify(res).includes('AIzaSyD_SuperSecret'), false);
  assert.equal(JSON.stringify(res).includes('Command failed:'), false);
  assert.match(res.syncResult.error, /simulated magpie failure/);

  assert.equal(config.upsertProfile({
    id: 'custom_non_sk',
    name: 'Custom Endpoint',
    baseUrl: 'https://custom.example.com/v1',
    apiKey: customSecret,
    model: 'custom-model'
  }).ok, true);

  const syncRes = await bridge.syncStudioToMagpie();
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.errorCount, 2);
  const syncText = JSON.stringify(syncRes);
  assert.equal(syncText.includes(googleSecret), false);
  assert.equal(syncText.includes(customSecret), false);
  assert.equal(syncText.includes('Command failed:'), false);
});

test('R15 syncStudioToMagpie skips studio-default when activeProfileId is set, isolates XDG dirs, and avoids built-in provider IDs', async t => {
  const dir = makeTempDir('openbot-magpie-dedupe-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cliHome = path.join(dir, 'cli-home');
  const userDataDir = path.join(dir, 'userdata');
  fs.mkdirSync(cliHome, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const config = new Config(userDataDir);
  assert.equal(config.upsertProfile({
    id: 'ds_active',
    name: 'DeepSeek Active',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-ds-active-111111',
    model: 'deepseek-chat'
  }).ok, true);
  assert.equal(config.selectProfile('ds_active').ok, true);

  const calls = [];
  const envs = [];
  const magpieProviders = new Set(['codex']);
  const bridge = createHarnessMagpieBridge({
    userDataDir,
    config,
    env: {
      ...process.env,
      OPENBOT_CLI_HOME: cliHome,
      XDG_CONFIG_HOME: '/outside/xdg-config',
      XDG_DATA_HOME: '/outside/xdg-data',
      OPENBOT_MAGPIE_BIN: '/mock/bin/magpie'
    },
    execFileImpl: async (_bin, args, opts) => {
      calls.push(args);
      envs.push(opts?.env || {});
      if (args[0] === 'providers') {
        const lines = [...magpieProviders].map(id =>
          id === 'codex'
            ? '  Codex  codex  chatgpt.com  ● signed in as user@example.com  8 models'
            : `  Provider  ${id}  api.example.com  ● active`
        );
        return { stdout: lines.join('\n'), stderr: '' };
      }
      if (args[0] === 'provider' && args[1] === 'add') {
        const idArg = args.find(a => a.startsWith('id='));
        if (idArg) magpieProviders.add(idArg.slice(3));
      }
      return { stdout: 'ok', stderr: '' };
    }
  });

  const sync1 = await bridge.syncStudioToMagpie();
  assert.equal(sync1.addedCount, 1);
  assert.equal(sync1.providerResults.length, 1);
  assert.equal(sync1.providerResults[0].profileId, 'ds_active');
  assert.equal(sync1.providerResults.some(r => r.profileId === 'studio-default'), false);
  assert.equal(envs[0].HOME, cliHome);
  assert.equal(envs[0].XDG_CONFIG_HOME, path.join(cliHome, '.config'));
  assert.equal(envs[0].XDG_DATA_HOME, path.join(cliHome, '.local', 'share'));

  // Studio profile literally named `codex` must map to `studio-codex` via `provider add`, never `provider key codex`
  assert.equal(config.upsertProfile({
    id: 'codex',
    name: 'OpenAI Key',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-openai-key-222222',
    model: 'gpt-5'
  }).ok, true);
  const sync2 = await bridge.syncStudioToMagpie();
  assert.equal(sync2.addedCount, 1);
  assert.equal(sync2.unchangedCount, 1);
  assert.ok(calls.some(a => a[0] === 'provider' && a[1] === 'add' && a.includes('id=studio-codex')));
  assert.equal(calls.some(a => a[0] === 'provider' && a[1] === 'key' && a[2] === 'codex'), false);
});

test('upsertProviderAndSync supports model-optional custom endpoints, url updates, same-origin key reuse, loopback/uninstalled cases, and mid-flight auth guard', async t => {
  const dir = makeTempDir('openbot-upsert-sync-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cliHome = path.join(dir, 'cli-home');
  const userDataDir = path.join(dir, 'userdata');
  fs.mkdirSync(cliHome, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const gateway = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'qwen-vip/qwen3.7-max' }, { id: 'qwen-vip/deepseek-v4.1-flash' }] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const gwUrl = `http://127.0.0.1:${gateway.address().port}`;

  const config = new Config(userDataDir);
  const magpieProviders = new Map();
  const cliCalls = [];
  let magpieSyncInvocations = 0;
  let authorized = true;
  let blockMidFlight = false;

  const bridge = createHarnessMagpieBridge({
    userDataDir,
    config,
    assertAuthorized() {
      if (!authorized) throw Object.assign(new Error('revoked'), { code: 'SETTINGS_SCOPE_DENIED' });
    },
    magpieConnections: () => ({
      invoke: async op => {
        if (op === 'status') return { gatewayUrl: gwUrl };
        if (op === 'sync') { magpieSyncInvocations++; return { ok: true }; }
        return { ok: true };
      }
    }),
    env: { ...process.env, OPENBOT_CLI_HOME: cliHome, OPENBOT_MAGPIE_BIN: '/mock/bin/magpie' },
    execFileImpl: async (_bin, args) => {
      cliCalls.push(args);
      if (args[0] === 'providers') {
        if (blockMidFlight) authorized = false;
        const lines = [...magpieProviders.keys()].map(id => `  Provider  ${id}  api.example.com  ● active`);
        return { stdout: lines.join('\n'), stderr: '' };
      }
      if (args[0] === 'provider' && args[1] === 'add') {
        const idArg = args.find(a => a.startsWith('id='));
        if (idArg) magpieProviders.set(idArg.slice(3), { args });
        return { stdout: 'added', stderr: '' };
      }
      if (args[0] === 'provider' && (args[1] === 'key' || args[1] === 'set')) {
        magpieProviders.set(args[2], { updated: args });
        return { stdout: 'updated', stderr: '' };
      }
      if (args[0] === 'accounts' && args[1] === '--json') {
        return { stdout: '[]', stderr: '' };
      }
      return { stdout: 'ok', stderr: '' };
    }
  });

  // 1. New custom OpenAI-compatible provider without model
  const key1 = 'sk-sp-test-custom-key-111111';
  const res1 = await bridge.upsertProviderAndSync({
    id: 'qwen-vip',
    name: 'Qwen VIP',
    baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    apiKey: key1
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.savedToStudio, true);
  assert.equal(res1.magpieSynced, true);
  assert.equal(res1.syncResult.status, 'added');
  assert.equal(res1.syncResult.magpieProviderId, 'qwen-vip');
  assert.equal(res1.profile.model, '');
  assert.equal(res1.gatewayReachable, true);
  assert.equal(res1.modelsCount, 2);
  assert.equal(magpieSyncInvocations, 1);
  assert.equal(JSON.stringify(res1).includes(key1), false);
  assert.ok(cliCalls.some(a => a[0] === 'provider' && a[1] === 'add' && a.includes('url=https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1') && a.includes('id=qwen-vip')));
  const ledgerFile = path.join(userDataDir, 'magpie-provider-sync.json');
  assert.equal(fs.statSync(ledgerFile).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(ledgerFile, 'utf8').includes(key1), false);

  const summary = await bridge.getMagpieHubSummary();
  assert.deepEqual(summary.providerIds, ['qwen-vip']);

  // 2. Same-origin update without passing apiKey reuses stored key
  const resSameOrigin = await bridge.upsertProviderAndSync({
    id: 'qwen-vip',
    name: 'Qwen VIP Updated',
    baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v2',
    model: 'qwen3.7-max'
  });
  assert.equal(resSameOrigin.ok, true);
  assert.equal(resSameOrigin.syncResult.status, 'updated');
  assert.ok(cliCalls.some(a => a[0] === 'provider' && a[1] === 'set' && a[2] === 'qwen-vip' && a.includes('url=https://token-plan.maas.qianwenaiapi.com/compatible-mode/v2')));

  // 3. Missing key on new provider or changed origin rejects before mutation
  await assert.rejects(() => bridge.upsertProviderAndSync({
    id: 'new-missing-key',
    baseUrl: 'https://api.example.com/v1'
  }), { code: 'INVALID_API_KEY' });
  await assert.rejects(() => bridge.upsertProviderAndSync({
    id: 'qwen-vip',
    baseUrl: 'https://other-origin.example.com/v1'
  }), { code: 'INVALID_API_KEY' });
  assert.equal(config.view().profiles.some(p => p.id === 'new-missing-key'), false);

  // 4. Loopback Magpie URL saves to Studio and skips reverse sync
  const resLoopback = await bridge.upsertProviderAndSync({
    id: 'magpie_gw',
    name: 'Local Magpie',
    baseUrl: `${gwUrl}/v1`,
    apiKey: 'local-gw-key'
  });
  assert.equal(resLoopback.ok, true);
  assert.equal(resLoopback.magpieSynced, false);
  assert.equal(resLoopback.syncResult.status, 'skipped_loopback');

  // 5. Mid-flight revocation aborts before persisting to Studio config, calling `magpie provider add`, or writing ledger
  const callsBeforeRevoke = cliCalls.length;
  const ledgerBefore = fs.readFileSync(ledgerFile, 'utf8');
  blockMidFlight = true;
  await assert.rejects(() => bridge.upsertProviderAndSync({
    id: 'revoked-provider',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-revoked-test-123456'
  }), { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal(config.view().profiles.some(p => p.id === 'revoked-provider'), false);
  assert.equal(cliCalls.slice(callsBeforeRevoke).some(a => a[0] === 'provider'), false);
  assert.equal(fs.readFileSync(ledgerFile, 'utf8'), ledgerBefore);

  // 6. Magpie not installed still saves to Studio and reports magpie_not_installed honestly
  authorized = true;
  blockMidFlight = false;
  const noMagpieBridge = createHarnessMagpieBridge({
    userDataDir,
    config,
    env: { ...process.env, OPENBOT_CLI_HOME: cliHome, OPENBOT_MAGPIE_BIN: '/nonexistent/magpie-missing' },
    execFileImpl: async () => {
      const err = new Error('not found');
      err.code = 'ENOENT';
      throw err;
    }
  });
  const resNoMagpie = await noMagpieBridge.upsertProviderAndSync({
    id: 'no-magpie-prof',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-nomagpie-test-123456'
  });
  assert.equal(resNoMagpie.ok, true);
  assert.equal(resNoMagpie.savedToStudio, true);
  assert.equal(resNoMagpie.magpieSynced, false);
  assert.equal(resNoMagpie.syncResult.status, 'magpie_not_installed');
});

test('upsertProviderAndSync hardens CLI args, trailing ?/# URLs, pre-existing provider URLs, concurrency, and post-commit revocation', async t => {
  const dir = makeTempDir('openbot-magpie-hardening-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cliHome = path.join(dir, 'cli-home');
  const userDataDir = path.join(dir, 'userdata');
  fs.mkdirSync(cliHome, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const config = new Config(userDataDir);
  const magpieProviders = new Map([['preexisting', {}]]);
  const cliCalls = [];
  let authorized = true;
  let revokeDuringAdd = false;

  const bridge = createHarnessMagpieBridge({
    userDataDir,
    config,
    assertAuthorized() {
      if (!authorized) throw Object.assign(new Error('revoked'), { code: 'SETTINGS_SCOPE_DENIED' });
    },
    env: { ...process.env, OPENBOT_CLI_HOME: cliHome, OPENBOT_MAGPIE_BIN: '/mock/bin/magpie' },
    execFileImpl: async (_bin, args) => {
      cliCalls.push(args);
      if (args[0] === 'providers') {
        return { stdout: [...magpieProviders.keys()].map(id => `  Provider  ${id}  api.example.com  ● active`).join('\n'), stderr: '' };
      }
      if (args[0] === 'provider' && args[1] === 'add') {
        if (revokeDuringAdd) authorized = false;
        const idArg = args.find(a => a.startsWith('id='));
        if (idArg) magpieProviders.set(idArg.slice(3), { args });
        return { stdout: 'added', stderr: '' };
      }
      if (args[0] === 'provider' && args[1] === 'set') {
        magpieProviders.set(args[2], { args });
        return { stdout: 'updated', stderr: '' };
      }
      return { stdout: 'ok', stderr: '' };
    }
  });

  // 1. Trailing ?/# and whitespace-only / control-char inputs reject cleanly
  await assert.rejects(() => bridge.upsertProviderAndSync({
    id: 'bad-q', baseUrl: 'https://api.example.com/v1?', apiKey: 'sk-valid-1234'
  }), { code: 'INVALID_BASE_URL' });
  await assert.rejects(() => bridge.upsertProviderAndSync({
    id: 'bad-h', baseUrl: 'https://api.example.com/v1#', apiKey: 'sk-valid-1234'
  }), { code: 'INVALID_BASE_URL' });
  await assert.rejects(() => bridge.upsertProviderAndSync({
    id: 'bad-ws', baseUrl: 'https://api.example.com/v1', apiKey: '   '
  }), { code: 'INVALID_API_KEY' });
  await assert.rejects(() => bridge.upsertProviderAndSync({
    id: 'bad-ctrl', name: 'Bad\nRow', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-valid-1234'
  }), { code: 'SETTINGS_INVALID' });

  // 2. CLI arg injection guards on name (--help / id=codex / preset slug) & leading-dash apiKey
  await bridge.upsertProviderAndSync({
    id: 'openai',
    name: '--id=codex',
    baseUrl: 'https://custom-vendor.example.com/v1',
    apiKey: '-leading-dash-key-1234'
  });
  const addCall = cliCalls.find(a => a[0] === 'provider' && a[1] === 'add' && a.includes('id=openai'));
  assert.ok(addCall);
  assert.equal(addCall[2].startsWith('-'), false);
  assert.equal(addCall[2].includes('='), false);
  assert.notEqual(addCall[2], 'openai');
  assert.ok(addCall.includes('key=-leading-dash-key-1234'));

  // 3. Pre-existing Magpie provider missing from ledger uses `provider set <id> url=... key=...`
  await bridge.upsertProviderAndSync({
    id: 'preexisting',
    name: 'Preexisting',
    baseUrl: 'https://new-endpoint.example.com/v1',
    apiKey: 'sk-preexisting-key-1234'
  });
  assert.ok(cliCalls.some(a =>
    a[0] === 'provider' && a[1] === 'set' && a[2] === 'preexisting' &&
    a.includes('url=https://new-endpoint.example.com/v1') && a.includes('key=sk-preexisting-key-1234')
  ));

  // 4. Concurrent upsertProviderAndSync calls preserve both ledger entries
  await Promise.all([
    bridge.upsertProviderAndSync({ id: 'conc-a', baseUrl: 'https://a.example.com/v1', apiKey: 'sk-conc-a-1234' }),
    bridge.upsertProviderAndSync({ id: 'conc-b', baseUrl: 'https://b.example.com/v1', apiKey: 'sk-conc-b-1234' })
  ]);
  const ledgerAfterConc = JSON.parse(fs.readFileSync(path.join(userDataDir, 'magpie-provider-sync.json'), 'utf8'));
  assert.ok(ledgerAfterConc.entries['conc-a']);
  assert.ok(ledgerAfterConc.entries['conc-b']);

  // 5. Post-commit revocation during `magpie provider add` preserves committed receipt & updates ledger
  revokeDuringAdd = true;
  const postCommit = await bridge.upsertProviderAndSync({
    id: 'post-commit-revoked',
    baseUrl: 'https://post.example.com/v1',
    apiKey: 'sk-post-commit-1234'
  });
  assert.equal(postCommit.ok, true);
  assert.equal(postCommit.committed, true);
  assert.equal(postCommit.accessRevoked, true);
  assert.equal(postCommit.readbackRequired, true);
  assert.equal(postCommit.magpieSynced, true);
  const ledgerAfterPostCommit = JSON.parse(fs.readFileSync(path.join(userDataDir, 'magpie-provider-sync.json'), 'utf8'));
  assert.ok(ledgerAfterPostCommit.entries['post-commit-revoked']);
});
