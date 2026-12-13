'use strict';
// End-to-end check of the fleet health center against a local fake provider.
// No real credential, paid request or external network is used.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron: electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const options = {}, argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const key = argv[i];
  assert(['--app', '--expected-asar', '--expected-source'].includes(key) && !Object.hasOwn(options, key), 'Unknown or duplicate option: ' + key);
  assert(argv[i + 1] && !argv[i + 1].startsWith('--'), 'Missing value for ' + key);
  options[key] = argv[++i];
}
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const candidate = options['--app'] ? fs.realpathSync(options['--app']) : null;
let asar, executable;
if (candidate) {
  assert.match(candidate, /^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[\w-]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/);
  for (const key of ['--expected-asar', '--expected-source']) assert.match(options[key] || '', /^[a-f0-9]{64}$/);
  asar = path.join(candidate, 'Contents/Resources/app.asar');
  executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  assert.equal(sha(fs.readFileSync(asar)), options['--expected-asar'], 'ASAR digest mismatch');
  assert.equal(require('../src/build-fingerprint').fingerprint().sourceSha256, options['--expected-source'], 'Source tree digest mismatch');
} else {
  assert.equal(Object.keys(options).length, 0, 'Digests require --app');
  executable = require('electron');
}
const volume = execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/SanDisk']);
const volumeField = field => execFileSync('/usr/bin/plutil', ['-extract', field, 'raw', '-o', '-', '-'], { input: volume, encoding: 'utf8' }).trim();
assert.equal(volumeField('VolumeUUID'), 'D7B5671D-0661-4446-8AEF-08F7345F662B');
assert.equal(volumeField('FilesystemType'), 'apfs'); assert.equal(volumeField('MountPoint'), '/Volumes/SanDisk');
fs.accessSync('/Volumes/SanDisk', fs.constants.W_OK);
const space = fs.statfsSync('/Volumes/SanDisk'); assert(space.bavail * space.bsize >= 10 * 1024 ** 3);
const outputRoot = process.env.OPENBOT_HEALTH_EVIDENCE || '/Volumes/SanDisk/OpenBot/upgrade-execution-20261112-01a1ce33/health-driver';
assert.match(outputRoot, /^\/Volumes\/SanDisk\/OpenBot\//);
assert.equal(path.resolve(outputRoot), outputRoot);
fs.mkdirSync(outputRoot, { recursive: true }); assert.equal(fs.realpathSync(outputRoot), outputRoot);
const out = fs.mkdtempSync(path.join(outputRoot, 'run-')); fs.chmodSync(out, 0o700);
const data = path.join(out, 'data'), home = path.join(out, 'home'), scratch = path.join(out, 'tmp');
for (const dir of [data, home, scratch]) fs.mkdirSync(dir, { mode: 0o700 });

const GOOD_KEY = 'sk-health-good-1234567890';
const GOOD_TWIN_KEY = 'sk-health-good-1234567890';
const BAD_KEY = 'sk-health-bad-1234567890';
const RATE_KEY = 'sk-health-rate-1234567890';
const BASE_BOTS = 7, EXTRA_LOCAL_BOTS = 36, TOTAL_BOTS = BASE_BOTS + EXTRA_LOCAL_BOTS;
const providerCalls = new Map();
const checks = [];
const errors = [];
const report = { schema: 'openbot.health-app/1', ok: false,
  mode: candidate ? 'packaged-local-provider-fixture' : 'development-local-provider-fixture',
  candidate, expectedAsar: options['--expected-asar'] || null, expectedSource: options['--expected-source'] || null,
  source: root, out, data, home, scratch, checks, errors, launches: [], teardowns: [], failures: [],
  limitations: ['Local synthetic HTTP provider; no real provider or real remote node is exercised.',
    'The sidebar uses one synthetic platform identity for its event and status poll. No platform login is exercised.',
    'Mock Keychain is isolated test state and does not validate production TCC or credentials.'] };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function save() {
  report.providerCalls = Object.fromEntries([...providerCalls].map(([key, value]) => [key === 'Bearer ' + GOOD_KEY ? 'good' : key === 'Bearer ' + RATE_KEY ? 'rate' : 'bad', value]));
  report.screenshots = fs.readdirSync(out).filter(name => name.endsWith('.png')).map(name => ({ file: path.join(out, name), sha256: sha(fs.readFileSync(path.join(out, name))) }));
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}
let app;
let page;
let server;
let port = 0;

function check(name, value) {
  assert.ok(value, name);
  checks.push(name);
  save();
  console.log('PASS ' + name);
}

function startProvider() {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const auth = String(req.headers.authorization || '');
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        providerCalls.set(auth, (providerCalls.get(auth) || 0) + 1);
        if (auth === 'Bearer ' + RATE_KEY) {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'rate limited' } }));
          return;
        }
        if (auth !== 'Bearer ' + GOOD_KEY) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
          return;
        }
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch (_) {}
        const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0;
        const message = hasTools
          ? { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function',
            function: { name: 'health_ping', arguments: '{"ok":true}' } }] }
          : { role: 'assistant', content: '你好！我是本地测试助手，一切正常。' };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'chatcmpl-local', object: 'chat.completion', model: 'health-test',
          choices: [{ index: 0, message, finish_reason: hasTools ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); });
  });
}

function bot(id, name, extra) {
  return {
    id, name, avatar: 'pal-peek', color: '#5b8cff', model: '', temperature: 0.7, toolsEnabled: true,
    messages: [], files: [], skills: [], persona: '', channels: {}, memory: { profile: '', journal: [] },
    harness: 'dsh', ...extra,
  };
}

// Codex CLI is retired. The fixture represents a valid installed executor
// without a verified login, not a legacy unbound account.
function codexBinding() {
  return {
    agent: { id:'codex', transport:'appserver', model:'' },
    executorBinding: { schema:1, executorId:'agent:codex', transport:'appserver', codexHomeMode:'default',
      revision:1, generation:1, model:'' },
    model:'codex', toolsEnabled:false
  };
}

function writeState() {
  const base = 'http://127.0.0.1:' + port + '/v1';
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
    // The roster is supplied by this fixture. An empty vault keeps startup
    // from additionally seeding the built-in meeting presenter.
    studioVaultInitialization: 'empty',
    activeProfileId: 'good',
    profiles: [
      { id: 'good', name: 'Local good', baseUrl: base, apiKey: GOOD_KEY, model: 'unused-health-model' },
      { id: 'bad', name: 'Local bad', baseUrl: base, apiKey: BAD_KEY, model: 'health-test' },
      { id: 'rate', name: 'Local rate limited', baseUrl: base, apiKey: RATE_KEY, model: 'health-test' },
      { id: 'blank', name: 'Unconfigured', baseUrl: '', apiKey: '', model: '' },
    ],
  }, null, 2));
  const { activityId } = require('../src/bot-activity-host');
  const { normalizeUsage } = require('../src/usage-accounting');
  const nowTs = Date.now() - 120000;
  const hostId = 'local_e2e_host_1';
  const sharedRunId = 'run_health_ok_1';
  const bots = [
    bot('health_ok', '健康样例', {
      providerId: 'good', model: 'health-test',
      personality: { schema: 1, source: 'manual', mbti: 'INTJ', interactionStyle: 'challenger', note: '只对结论较真', injection: true, updatedAt: 1700000000000 },
      messages: [
        { id: 'm1', role: 'user', content: '你好', ts: nowTs - 3000 },
        {
          id: 'm2', role: 'bot', content: '你好！', ts: nowTs - 2000, runId: sharedRunId,
          usage: { prompt_tokens: 9000, completion_tokens: 1000, total_tokens: 10000 },
        },
        { id: 'm3', role: 'user', content: '总结一下', ts: nowTs - 1000 },
        {
          id: 'm4', role: 'bot', content: '已总结。', ts: nowTs,
          usage: { prompt_tokens: 4000, completion_tokens: 500, total_tokens: 4500 },
        },
      ],
    }),
    bot('health_twin', '共享样例', {
      providerId: 'good', model: 'health-test',
      personality: { schema: 1, source: 'manual', mbti: 'ENFP', interactionStyle: 'supporter', note: '', injection: false, updatedAt: 1700000000000 },
      messages: [
        { id: 't1', role: 'user', content: '1', ts: nowTs - 5000 },
        { id: 't2', role: 'bot', content: 'r1', ts: nowTs - 4800, usage: { prompt_tokens: 20000, completion_tokens: 2200, total_tokens: 22200 } },
        { id: 't3', role: 'user', content: '2', ts: nowTs - 4000 },
        { id: 't4', role: 'bot', content: 'r2', ts: nowTs - 3800, usage: { prompt_tokens: 24000, completion_tokens: 2000, total_tokens: 26000 } },
        { id: 't5', role: 'bot', content: 'r3', ts: nowTs - 3500 },
        { id: 't6', role: 'bot', content: 'r4', ts: nowTs - 3200 },
        { id: 't7', role: 'bot', content: 'r5', ts: nowTs - 3000 },
      ],
    }),
    bot('health_bad', '坏凭据样例', { providerId: 'bad', model: 'health-test' }),
    bot('health_rate', '限流样例', { providerId: 'rate', model: 'health-test' }),
    bot('health_empty', '未配置样例', { providerId: 'blank' }),
    bot('health_cli', 'CLI 样例', {
      ...codexBinding(), avatar: 'agent-openai',
      messages: Array.from({ length: 6 }, (_, idx) => ({ id: 'c' + idx, role: 'bot', content: 'ok', ts: nowTs - idx * 100 })),
    }),
    bot('health_remote', 'ScoutBot', {
      executionLocation: 'node', nodeHostId: 'aliyun-ts', ...codexBinding(), avatar: 'pal-whale',
    }),
  ];
  // 36 inert local Codex Bots: no providerId, no messages, never probed by a model request.
  // They fill the 43-Bot denominator; their model layer stays unverified, not failed.
  for (let i = 1; i <= EXTRA_LOCAL_BOTS; i += 1) {
    bots.push(bot('health_local_' + String(i).padStart(2, '0'), '本地伙伴 ' + String(i).padStart(2, '0'), {
      ...codexBinding(), avatar: 'agent-openai',
    }));
  }
  assert.equal(bots.length, TOTAL_BOTS);
  fs.writeFileSync(path.join(data, 'bots.json'), JSON.stringify({ version: 6, bots,
    activeId: bots[0].id, primaryBotId: bots[0].id, configOpen: false, view: 'chat', companionMode: 'natural',
    shared: { files: [], skills: [] } }));
  fs.writeFileSync(path.join(data, 'tool-history.json'), JSON.stringify({
    version: 1,
    runs: [
      {
        id: sharedRunId, botId: 'health_ok', model: 'health-test', status: 'done',
        startedAt: nowTs - 2500, endedAt: nowTs - 2000,
        usage: { prompt_tokens: 9000, completion_tokens: 1000, total_tokens: 10000 },
      },
    ],
    events: [],
  }));
  fs.writeFileSync(path.join(data, 'bot-activity.json'), JSON.stringify({
    version: 1,
    records: [
      {
        id: activityId(hostId, 'chat', sharedRunId),
        hostId, botId: 'health_ok', source: 'chat', kind: 'invocation',
        startedAt: nowTs - 2500, endedAt: nowTs - 2000, selection: 'unknown', status: 'done', completionStatus: 'unknown',
        accounting: normalizeUsage({ prompt_tokens: 9000, completion_tokens: 1000, total_tokens: 10000 }),
      },
    ],
    coverage: { since: nowTs - 5000, retainedFrom: nowTs - 5000, watermark: nowTs, gaps: [], reasons: [], truncated: false },
  }));
  fs.mkdirSync(path.join(data, 'meetings'), { recursive: true });
  fs.writeFileSync(path.join(data, 'meetings', 'meetings.json'), JSON.stringify({
    schema: 1,
    revision: 1,
    meetings: [
      {
        id: 'meet_e2e_1',
        kind: 'group-chat',
        title: '协作群聊',
        participantBotIds: ['health_ok', 'health_remote'],
        messages: [],
      },
      {
        id: 'meet_e2e_2',
        kind: 'group-chat',
        title: '双群聊',
        participantBotIds: ['health_ok', 'health_remote'],
        messages: [],
      },
    ],
  }));
}

async function launch() {
  const env = { HOME: home, USERPROFILE: home, TMPDIR: scratch, OPENBOT_USERDATA: data,
    OPENBOT_ACCOUNT_URL: '', PATH: [path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8' };
  if (candidate) assert.equal(sha(fs.readFileSync(asar)), options['--expected-asar']);
  app = await electron.launch({ executablePath: executable, args: candidate ? ['--use-mock-keychain'] : [root, '--use-mock-keychain'], cwd: root, env, timeout: 60000 });
  app.process().stdout?.on('data', () => {}); app.process().stderr?.on('data', () => {});
  const renderer = path.join(asar || root, 'renderer/index.html');
  for (let index = 0; index < 240 && !page; index += 1) {
    page = app.windows().find((candidatePage) => {
      try { const url = new URL(candidatePage.url()); return url.protocol === 'file:' && decodeURIComponent(url.pathname) === renderer; }
      catch (_) { return false; }
    });
    if (!page) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!page) throw new Error('main window did not appear');
  page.on('pageerror', (error) => { errors.push(error.message); console.error('PAGEERROR', error.message, '\n', error.stack || ''); });
  await page.waitForSelector('#bot-header .hd-name', { timeout: 180000 });
  const win = await app.browserWindow(page);
  await win.evaluate((handle) => { handle.setSize(1440, 940); handle.setFocusable(false); handle.showInactive(); });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const identity = await app.evaluate(({ app }) => ({ pid: process.pid, packaged: app.isPackaged, executable: process.execPath,
    appPath: app.getAppPath(), userData: app.getPath('userData'), home: process.env.HOME,
    osHome: process.getBuiltinModule('node:os').homedir(), version: app.getVersion() }));
  assert.equal(identity.pid, app.process().pid); assert.equal(identity.packaged, !!candidate);
  assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(executable));
  assert.equal(identity.appPath, asar || root); assert.equal(identity.userData, data);
  assert.equal(identity.home, home); assert.equal(identity.osHome, home);
  if (candidate) {
    const info = await page.evaluate(() => window.grokbot.info());
    identity.asarSha256 = sha(fs.readFileSync(asar)); identity.sourceSha256 = info.runtime.build.sourceSha256;
    assert.equal(identity.asarSha256, options['--expected-asar']); assert.equal(identity.sourceSha256, options['--expected-source']);
    const files = execFileSync('/usr/sbin/lsof', ['-p', String(identity.pid), '-Fn'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\n');
    assert(files.includes('n' + asar), 'Owned main process must hold the expected ASAR'); identity.actualOpenAsar = asar;
  }
  report.launches.push(identity); save();
}

async function close() {
  if (!app) return;
  const closing = app, child = closing.process(), entry = { pid: child.pid, graceful: false, processSignalSent: false };
  report.teardowns.push(entry);
  const exited = new Promise(resolve => child.exitCode !== null || child.signalCode !== null
    ? resolve({ code: child.exitCode, signal: child.signalCode }) : child.once('exit', (code, signal) => resolve({ code, signal })));
  const file = path.join(out, 'quit-' + child.pid + '.jsonl');
  try {
    assert.equal(require('playwright-core/package.json').version, '1.62.1');
    const impl = closing._connection?.toImpl?.(closing), nodeSocket = impl?._nodeConnection?._transport?._ws;
    const browserSocket = impl?._browserContext?._browser?._connection?._transport?._ws;
    assert.equal(typeof nodeSocket?.terminate, 'function'); assert.equal(typeof browserSocket?.terminate, 'function');
    await closing.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) =>
        fs.appendFileSync(file, JSON.stringify({ event, code: code ?? null, at: Date.now() }) + '\n'));
      setTimeout(() => { inspector.close(); app.quit(); }, 500);
    }, file);
    nodeSocket.terminate();
    const deadline = Date.now() + 45000;
    while (!(fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row => row.event === 'quit'))) {
      assert(Date.now() < deadline, 'Timed out waiting for actual quit event'); await delay(80);
    }
    browserSocket.terminate();
    let timer; entry.exit = await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Owned app did not quit')), 45000); timer.unref(); })]).finally(() => clearTimeout(timer));
    assert.deepEqual(entry.exit, { code: 0, signal: null }); entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const event of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === event));
    entry.graceful = true; await closing.close();
  } catch (error) {
    entry.failure = error.message;
    if (child.exitCode === null && child.signalCode === null) { entry.processSignalSent = true; child.kill('SIGKILL'); entry.failureCleanup = await exited; }
    throw error;
  } finally { app = null; page = null; save(); }
}

async function openHealth() {
  await page.click('#btn-more');
  await page.click('#btn-bot-health');
  await page.waitForSelector('#ob-health-dialog:not([hidden])');
  await page.waitForSelector('.ob-health-card');
}

function rowOf(botId) {
  return page.locator('.ob-health-card[data-bot-id="' + botId + '"]');
}

async function layerScore(botId, id) {
  return (await rowOf(botId).locator('.ob-health-layer[data-layer="' + id + '"] .ob-health-layer-score').textContent()).trim();
}

async function waitForSettled() {
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('.ob-health-card')];
    const runAll = document.querySelector('#ob-health-run-all');
    return runAll && !runAll.disabled && cards.length > 0 && cards.every((card) => card.dataset.status !== 'checking') &&
      cards.some((card) => card.dataset.overall === 'healthy' || card.dataset.overall === 'unhealthy');
  }, null, { timeout: 120000 });
}

(async () => {
  console.log('EVIDENCE ' + out); save();
  assert.equal(GOOD_KEY, GOOD_TWIN_KEY);
  await startProvider();
  writeState();
  await launch();

  // Verify remote node Bot passive status poll does NOT trigger unsolicited "录制暂不可用" banner
  await page.click('.bot-item[data-id="health_remote"] .bot-select');
  await page.waitForTimeout(1600);
  check('远端节点 Bot 被动轮询不弹出录制暂不可用横幅',
    await page.locator('#app-recording-status').evaluate((node) => node.hidden === true));
  await page.click('.bot-item[data-id="health_ok"] .bot-select');
  await page.waitForFunction(() => document.querySelector('#bot-header .hd-name')?.textContent.includes('健康样例'));

  // The isolated profile has no platform credentials. Keep the existing synthetic
  // sidebar identity consistent across account events, focus and periodic reads.
  // Replacing only the DOM event would turn the next status read into a logout.
  const sidebarAccount = {
    configured: true, connected: true,
    account: { id: 'wx_demo_1', provider: 'wechat', login: 'wx_user', displayName: '微信用户' },
  };
  await app.evaluate(({ ipcMain }, status) => {
    ipcMain.removeHandler('platform-account:action');
    ipcMain.handle('platform-account:action', (_event, request) =>
      request?.action === 'status' ? { ok: true, status } : { ok: false, code: 'FIXTURE_STATUS_ONLY' });
  }, sidebarAccount);
  // Verify leftmost #app-rail buttons for Health Center, Skin Market, Settings, and bottom-most Account Avatar ("微")
  await page.evaluate(detail => document.dispatchEvent(new CustomEvent('openbot:platform-account-status', { detail })), sidebarAccount);
  check('最左小侧边栏底部依次排列健康中心、皮肤、管理侧边栏、设置与最底部微信号头像',
    await page.evaluate(() => {
      const h = document.querySelector('#app-rail #btn-rail-health')?.getBoundingClientRect();
      const s = document.querySelector('#app-rail #btn-rail-skin')?.getBoundingClientRect();
      const c = document.querySelector('#app-rail #btn-rail-customize')?.getBoundingClientRect();
      const g = document.querySelector('#app-rail #btn-settings')?.getBoundingClientRect();
      const a = document.querySelector('#app-rail #ob-sidebar-account-trigger')?.getBoundingClientRect();
      const avText = document.querySelector('#app-rail #ob-sidebar-account .ob-account-avatar')?.textContent?.trim();
      const inSidebar = Boolean(document.querySelector('#sidebar #ob-sidebar-account'));
      return Boolean(h && s && c && g && a && h.width >= 32 && c.width >= 32 && a.width >= 32
        && h.top < s.top && s.top < c.top && c.top < g.top && g.top < a.top
        && avText === '微' && !inSidebar);
    }));

  await page.click('#app-rail #btn-rail-skin');
  await page.waitForSelector('#ob-skin-dialog:not([hidden])');
  report.skinScope = await page.evaluate(() => { const ids = [...document.querySelectorAll('[id]')].map(el => el.id).filter(Boolean); return { cards: document.querySelectorAll('#ob-skin-dialog .skin-card').length, expanded: document.querySelector('#app-rail #btn-rail-skin')?.getAttribute('aria-expanded'), target: document.querySelector('#ob-skin-dialog [data-skin-el="target-bot"]')?.textContent, duplicates: [...new Set(ids.filter((id,index) => ids.indexOf(id) !== index))] }; });
  save();
  check('点击最左侧栏皮肤按钮打开主题皮肤与桌宠工坊、高亮侧栏按钮并显示当前头像目标且无重复 DOM ID',
    await page.locator('#ob-skin-dialog .skin-card').count() > 0
    && (await page.locator('#app-rail #btn-rail-skin').getAttribute('aria-expanded')) === 'true'
    && (await page.locator('#ob-skin-dialog [data-skin-el="target-bot"]').innerText()).includes('健康样例')
    && await page.evaluate(() => {
      const ids = [...document.querySelectorAll('[id]')].map((el) => el.id).filter(Boolean);
      return ids.length === new Set(ids).size;
    }));
  const skinDetails=page.locator('#ob-skin-dialog .skin-card').first().locator('.skin-card-customize > summary');
  await skinDetails.press('Enter');
  await page.locator('#ob-skin-dialog .skin-card').first().locator('button[data-action="apply-avatar"]').click();
  check('皮肤工坊内点击换头像即时标记当前头像',
    (await page.locator('#ob-skin-dialog .skin-card').first().getAttribute('data-current-avatar')) === 'true'
    && (await page.locator('#ob-skin-dialog .skin-card').first().locator('button[data-action="apply-avatar"]').innerText()).includes('当前头像'));
  await page.screenshot({ path: path.join(out, 'skin-light.png') });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.screenshot({ path: path.join(out, 'skin-dark.png') });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.keyboard.press('Escape');
  check('展开的形象调整先收起并还原焦点', await skinDetails.evaluate(el=>document.activeElement===el&&!el.parentElement.open));
  await page.keyboard.press('Escape');
  check('Escape 关闭皮肤工坊并恢复最左侧栏按钮焦点与状态',
    await page.locator('#ob-skin-dialog').isHidden()
    && (await page.locator('#app-rail #btn-rail-skin').getAttribute('aria-expanded')) === 'false'
    && await page.evaluate(() => document.activeElement && document.activeElement.id === 'btn-rail-skin'));

  await page.click('#app-rail #btn-rail-health');
  await page.waitForSelector('#ob-health-dialog:not([hidden])');
  await page.waitForSelector('.ob-health-card');
  check('最左侧栏一键打开健康中心并列出全部 Bot', await page.locator('.ob-health-card').count() === TOTAL_BOTS);
  check('健康中心每张卡片均显示 Bot 头像且尺寸正常', await page.locator('.ob-health-card').evaluateAll((cards, totalBots) =>
    cards.length === totalBots && cards.every((card) => {
      const av = card.querySelector('.ob-health-avatar .ob-avatar');
      if (!av) return false;
      const rect = av.getBoundingClientRect();
      return rect.width >= 30 && rect.height >= 30;
    }), TOTAL_BOTS));
  await page.keyboard.press('Escape');
  check('Escape 关闭从侧栏打开的健康中心并恢复侧栏焦点',
    await page.locator('#ob-health-dialog').isHidden()
    && await page.evaluate(() => document.activeElement && document.activeElement.id === 'btn-rail-health'));

  await openHealth();
  await page.waitForFunction(() => document.querySelectorAll('.ob-health-card').length === 1);
  check('聊天菜单的执行器诊断直接定位当前 Bot', await page.locator('.ob-health-card').getAttribute('data-bot-id') === 'health_ok');
  await page.click('.ob-health-chip-focus');
  check('菜单打开后可解除筛选并列出全部 Bot', await page.locator('.ob-health-card').count() === TOTAL_BOTS);
  await page.evaluate(() => window.OpenBotHealthCenter.open({ botId: 'health_bad' }));
  await page.waitForFunction(() => document.querySelectorAll('.ob-health-card').length === 1);
  check('从总控台按 Bot 深链时只显示目标 Bot', await page.locator('.ob-health-card').getAttribute('data-bot-id') === 'health_bad'
    && (await page.locator('.ob-health-chip-focus').innerText()).includes('坏凭据样例'));
  await page.click('.ob-health-chip-focus');
  check('清除深链筛选后恢复全部 Bot', await page.locator('.ob-health-card').count() === TOTAL_BOTS);
  check('未检测时模型分数为空且不预约付费请求',
    await page.locator('.ob-health-layer[data-layer="model"] .ob-health-layer-score')
      .evaluateAll((nodes) => nodes.every((node) => node.textContent.trim() === '—')) && providerCalls.size === 0);
  await page.waitForFunction(() => {
    const toggle = document.querySelector('#ob-health-scheduler-toggle');
    return toggle && toggle.disabled === false;
  });
  check('自动检测默认关闭且开启前不发出模型请求',
    !(await page.locator('#ob-health-scheduler-toggle').isChecked())
    && (await page.locator('.ob-health-scheduler-status').innerText()).includes('已关闭') && providerCalls.size === 0);
  await page.click('#ob-health-scheduler-toggle');
  await page.waitForFunction(() => {
    const toggle = document.querySelector('#ob-health-scheduler-toggle');
    return toggle && toggle.checked === true && toggle.disabled === false;
  });
  check('显式开启后展示费用提示与每日预算，且不会立即探测',
    (await page.locator('.ob-health-scheduler-warn').innerText()).includes('可能产生费用')
    && (await page.locator('.ob-health-scheduler-status').innerText()).includes('今日 0/6')
    && providerCalls.size === 0);
  await page.click('#ob-health-scheduler-toggle');
  await page.waitForFunction(() => {
    const toggle = document.querySelector('#ob-health-scheduler-toggle');
    return toggle && toggle.checked === false && toggle.disabled === false;
  });
  check('关闭自动检测后回到零自动请求状态',
    (await page.locator('.ob-health-scheduler-status').innerText()).includes('已关闭') && providerCalls.size === 0);
  check('自动检测开关保存后保留键盘焦点',
    await page.evaluate(() => document.activeElement && document.activeElement.id === 'ob-health-scheduler-toggle'));
  await page.evaluate(() => document.querySelector('#ob-health-tab-bots').focus());
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.querySelector('#ob-health-tab-harness').getAttribute('aria-selected') === 'true');
  check('Tab 支持左右方向键切换并保持焦点',
    await page.evaluate(() => document.activeElement && document.activeElement.id === 'ob-health-tab-harness'));
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(() => document.querySelector('#ob-health-tab-bots').getAttribute('aria-selected') === 'true');
  check('1440 宽度使用三列网格', await page.locator('.ob-health-grid').evaluate((node) =>
    getComputedStyle(node).gridTemplateColumns.split(' ').length >= 3));
  await page.screenshot({ path: path.join(out, 'health-unchecked.png') });

  await page.click('#ob-health-run-all');
  await waitForSettled();
  check('健康 Bot 的 Bot 层是 100', await layerScore('health_ok', 'bot') === '100');
  check('健康 Bot 的 Harness 层是 100', await layerScore('health_ok', 'harness') === '100');
  check('健康 Bot 的模型层是 100', await layerScore('health_ok', 'model') === '100');
  // Unknown/skipped tool checks no longer count as failures in the denominator:
  // config=20 passes and hello=45 fails, so the measured model score is 31.
  check('坏凭据只影响模型层，未执行的工具检查不计失败', await layerScore('health_bad', 'model') === '31'
    && await layerScore('health_bad', 'harness') === '100' && await layerScore('health_bad', 'bot') === '100');
  check('限流只影响模型层，未执行的工具检查不计失败', await layerScore('health_rate', 'model') === '31'
    && await layerScore('health_rate', 'harness') === '100');
  check('未配置凭据把模型层降到 0', await layerScore('health_empty', 'model') === '0');
  check('未实测的原生 Codex 不显示为 0 分', await layerScore('health_cli', 'harness') === '—'
    && (await rowOf('health_cli').locator('.ob-health-status').textContent()).trim() === '未验证');
  check('坏凭据显示 HTTP 401 原因', (await rowOf('health_bad').locator('.ob-health-issue').innerText())
    .includes('凭据被拒绝，请更新 API Key（HTTP 401）'));
  check('限流 Bot 显示 HTTP 429 与冷却', (await rowOf('health_rate').locator('.ob-health-issue').innerText())
    .includes('请求受限或额度不足（HTTP 429）')
    && (await rowOf('health_rate').locator('.ob-health-card-foot').innerText()).includes('冷却'));
  check('R12: 限流 Bot 以黄色 degraded 呈现且无红色文案', await rowOf('health_rate').evaluate((card) => {
    const overall = card.dataset.overall;
    const badge = card.querySelector('.ob-health-status');
    const issue = card.querySelector('.ob-health-issue');
    const isCrimson = (rgb) => {
      const m = String(rgb || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return false;
      const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
      return r > 140 && g < 80 && b < 80;
    };
    const issueColor = issue ? getComputedStyle(issue).color : '';
    const badgeColor = badge ? getComputedStyle(badge).color : '';
    return overall === 'degraded'
      && Boolean(badge && badge.classList.contains('ob-health-status-degraded'))
      && !isCrimson(issueColor)
      && !isCrimson(badgeColor);
  }));
  check('R14: 401/缺Key 等外部故障卡片以琥珀色给出对应操作，不推断本机健康（零红字）', await Promise.all(['health_bad', 'health_empty'].map((bid) => rowOf(bid).evaluate((card) => {
    const overall = card.dataset.overall;
    const owner = card.dataset.faultOwner;
    const badge = card.querySelector('.ob-health-status');
    const origin = card.querySelector('.ob-health-origin');
    const issue = card.querySelector('.ob-health-issue');
    const modelLayer = card.querySelector('.ob-health-layer[data-layer="model"]');
    const isCrimson = (rgb) => {
      const m = String(rgb || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return false;
      const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
      return r > 140 && g < 80 && b < 80;
    };
    return overall === 'degraded'
      && owner === 'external'
      && Boolean(origin && origin.textContent.includes(card.dataset.botId === 'health_bad' ? '核对账号登录状态' : '检查模型连接配置'))
      && !/Studio 本机正常|Studio 正常|Studio OK/.test(card.textContent)
      && Boolean(badge && badge.classList.contains('ob-health-status-degraded'))
      && Boolean(modelLayer && modelLayer.classList.contains('ob-health-layer-degraded'))
      && !isCrimson(badge ? getComputedStyle(badge).color : '')
      && !isCrimson(origin ? getComputedStyle(origin).color : '')
      && !isCrimson(issue ? getComputedStyle(issue).color : '')
      && !isCrimson(modelLayer ? getComputedStyle(modelLayer).color : '');
  }))).then((results) => results.every(Boolean)));
  check('43 Bot 汇总分母与未验证范围可见', (await page.locator('.ob-health-summary').innerText()).includes('当前 43 / 全部 43 个 Bot')
    && (await page.locator('.ob-health-summary').innerText()).includes('未验证'));
  check('共享模型只显示共享标记', (await rowOf('health_ok').locator('.ob-health-card-foot').innerText()).includes('共享 ×2'));
  check('汇总分别显示 Bot、Harness、模型以及全队发言与 Token 统计', (await page.locator('.ob-health-summary').innerText()).includes('Bot ')
    && (await page.locator('.ob-health-summary').innerText()).includes('Harness ')
    && (await page.locator('.ob-health-summary').innerText()).includes('模型 ')
    && (await page.locator('.ob-health-summary').innerText()).includes('累计发言 13 次')
    && (await page.locator('.ob-health-summary').innerText()).includes('累计 Token 62.7k'));
  check('卡片显示去重后的发言次数、Token 用量、常搭档伙伴小头像，且同行卡片等高对齐',
    (await rowOf('health_ok').locator('.ob-health-usage').innerText()).includes('2 次')
    && (await rowOf('health_ok').locator('.ob-health-usage').innerText()).includes('14.5k')
    && (await rowOf('health_ok').locator('.ob-health-partner').innerText()).includes('ScoutBot')
    && await rowOf('health_ok').locator('.ob-health-partner-avatar .ob-avatar').isVisible()
    && (await rowOf('health_remote').locator('.ob-health-partner').innerText()).includes('健康样例')
    && await rowOf('health_remote').locator('.ob-health-partner-avatar .ob-avatar').isVisible()
    && (await rowOf('health_twin').locator('.ob-health-usage').innerText()).includes('5 次')
    && (await rowOf('health_twin').locator('.ob-health-usage').innerText()).includes('48.2k')
    && (await rowOf('health_cli').locator('.ob-health-usage').innerText()).includes('6 次')
    && (await rowOf('health_cli').locator('.ob-health-usage').innerText()).includes('未上报')
    && (await rowOf('health_bad').locator('.ob-health-usage').innerText()).includes('0 次')
    && await page.evaluate(() => {
      const c1 = document.querySelector('.ob-health-card[data-bot-id="health_cli"]')?.getBoundingClientRect();
      const c2 = document.querySelector('.ob-health-card[data-bot-id="health_remote"]')?.getBoundingClientRect();
      return Boolean(c1 && c2 && Math.abs(c1.top - c2.top) < 2 && Math.abs(c1.height - c2.height) < 2);
    }));
  await rowOf('health_remote').locator('.ob-health-partner-jump').click();
  check('点击常搭档胶囊可平滑定位并高亮对应伙伴 Bot 卡片',
    await rowOf('health_ok').evaluate((el) => el.classList.contains('is-spotlight')));
  check('健康中心提供一键打开关系与数据面板按钮',
    await page.locator('#ob-health-open-dashboard').isVisible());

  await page.click('.ob-health-sort[data-sort="tokens"]');
  check('按 Token 最多排序时将高消耗 Bot 排在最前',
    await page.locator('.ob-health-card').nth(0).getAttribute('data-bot-id') === 'health_twin'
    && await page.locator('.ob-health-card').nth(1).getAttribute('data-bot-id') === 'health_ok');
  await page.click('.ob-health-sort[data-sort="replies"]');
  check('按发言最多排序时将高频发言 Bot 排在最前',
    await page.locator('.ob-health-card').nth(0).getAttribute('data-bot-id') === 'health_cli'
    && await page.locator('.ob-health-card').nth(1).getAttribute('data-bot-id') === 'health_twin');
  await page.click('.ob-health-sort[data-sort="partners"]');
  check('按互动最多排序时将常群聊/协作 Bot 排在最前',
    ['health_ok', 'health_remote'].includes(await page.locator('.ob-health-card').nth(0).getAttribute('data-bot-id'))
    && ['health_ok', 'health_remote'].includes(await page.locator('.ob-health-card').nth(1).getAttribute('data-bot-id')));
  await page.click('.ob-health-sort[data-sort="status"]');

  await rowOf('health_ok').locator('.ob-health-expand').click();
  check('详情按钮展开无障碍状态', (await rowOf('health_ok').locator('.ob-health-expand').getAttribute('aria-expanded')) === 'true');
  const detail = rowOf('health_ok').locator('.ob-health-detail');
  check('展开详情显示会话与 Token 精确明细及三层检查项', (await detail.innerText()).includes('会话与 Token 统计')
    && (await detail.innerText()).includes('14,500')
    && (await detail.innerText()).includes('Bot 绑定')
    && (await detail.innerText()).includes('模型配置') && (await detail.innerText()).includes('工具调用'));
  check('展开详情展示“你好”的真实回复', (await detail.locator('.ob-health-sample').textContent()).includes('你好'));

  await page.click('.ob-health-filter[data-filter="model"]');
  check('模型异常筛选只留下模型层异常', await page.locator('.ob-health-card').count() === 3);
  await page.click('.ob-health-filter[data-filter="harness"]');
  check('Harness 异常筛选当前没有红色项', await page.locator('.ob-health-card').count() === 0);
  await page.click('.ob-health-filter[data-filter="cooling"]');
  check('冷却筛选只留下限流配置', await page.locator('.ob-health-card').count() === 1
    && await page.locator('.ob-health-card').first().getAttribute('data-bot-id') === 'health_rate');
  await page.click('.ob-health-filter[data-filter="all"]');
  await page.fill('#ob-health-search', 'CLI');
  check('搜索按 Bot 名称筛选', await page.locator('.ob-health-card').count() === 1);
  await page.fill('#ob-health-search', '');

  const rateCalls = providerCalls.get('Bearer ' + RATE_KEY) || 0;
  const goodCalls = providerCalls.get('Bearer ' + GOOD_KEY) || 0;
  check('共享配置只发一轮模型请求', goodCalls === 2);
  check('限流 Bot 只发一次请求并停止重试', rateCalls === 1);
  await page.click('#ob-health-run-all');
  await page.waitForTimeout(1500);
  check('批量检测跳过冷却中的配置', (providerCalls.get('Bearer ' + RATE_KEY) || 0) === rateCalls);
  await rowOf('health_rate').locator('.ob-health-card-run').click();
  await page.waitForTimeout(900);
  check('单个 Bot 手动重试仍遵守供应商冷却', (providerCalls.get('Bearer ' + RATE_KEY) || 0) === rateCalls);

  // ---- Health Center 2.0: Harness / provider·model tabs. ----
  await page.click('.ob-health-tab[data-tab="harness"]');
  await page.waitForSelector('.ob-health-harness');
  check('Harness Tab 按真实执行器分组并显示成员 Bot',
    await page.locator('.ob-health-harness').count() >= 2
    && await page.locator('.ob-health-harness[data-harness="dsh"]').count() === 1
    && await page.locator('.ob-health-harness[data-harness="agent:codex"]').count() === 1
    && (await page.locator('.ob-health-harness[data-harness="dsh"] .ob-health-botchip').count()) >= 5);
  check('未自检的原生 Harness 保持“未知”而不是伪造通过',
    (await page.locator('.ob-health-harness[data-harness="agent:codex"] .ob-health-lamptext').innerText()).includes('未知'));
  check('非 BOT Tab 隐藏 Bot 专用检测与筛选工具条',
    await page.locator('.ob-health-toolbar').isHidden()
    && await page.locator('.ob-health-controls').isHidden());
  await page.screenshot({ path: path.join(out, 'health-harness-tab-light.png') });

  await page.click('.ob-health-tab[data-tab="providers"]');
  await page.waitForSelector('.ob-health-provider');
  check('供应商 Tab 按配置列出全部供应商且含未使用模型',
    await page.locator('.ob-health-provider').count() === 4
    && (await page.locator('.ob-health-provider[data-provider-id="good"]').innerText()).includes('unused-health-model'));
  check('供应商视图不显示任何 API Key 明文',
    !(await page.locator('#ob-health-dialog').innerText()).includes(GOOD_KEY)
    && !(await page.locator('#ob-health-dialog').innerText()).includes(BAD_KEY));
  await page.click('.ob-health-provider[data-provider-id="good"]');
  await page.waitForSelector('.ob-health-modelrow');
  check('供应商下钻以“未观测”诚实标注未被 Bot 使用的模型',
    await page.locator('.ob-health-modelrow').count() === 2
    && (await page.locator('.ob-health-modelrow').filter({ hasText: 'unused-health-model' }).innerText()).includes('未观测'));
  await page.screenshot({ path: path.join(out, 'health-provider-drill-light.png') });
  await page.click('.ob-health-tab[data-tab="bots"]');
  await page.waitForSelector('.ob-health-card');

  await page.mouse.move(200, 300);
  await page.screenshot({ path: path.join(out, 'health-expanded-light.png') });
  await rowOf('health_ok').locator('.ob-health-card-advice').click();
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('[data-trend-for="health_ok"] .ob-health-trendsummary')];
    return rows.length === 3 && rows.every((node) => node.textContent && !node.textContent.includes('正在读取'));
  }, null, { timeout: 15000 });
  await page.waitForSelector('[data-suggestions-for="health_ok"] .ob-health-suggestion');
  check('Bot 详情展示 72 小时健康趋势且样本不足时明确说明',
    await page.locator('[data-trend-for="health_ok"] .ob-health-spark').count() === 3
    && (await page.locator('[data-trend-for="health_ok"]').innerText()).includes('数据不足')
    && (await page.locator('[data-trend-for="health_ok"]').innerText()).includes('保留事件'));
  check('Bot 详情展示规则引擎建议卡片并支持显式静音',
    await page.locator('[data-suggestions-for="health_ok"] .ob-health-suggestion').count() >= 1);
  await page.click('[data-suggestions-for="health_ok"] .ob-health-adopt');
  await page.waitForFunction(() => document.querySelector('[data-suggestions-for="health_ok"] .ob-health-adopt')?.textContent.includes('已静音'));
  check('点击静音后显示已静音且不冒充已处理',
    await page.locator('[data-suggestions-for="health_ok"] .ob-health-adopt').isDisabled()
    && (await page.locator('[data-suggestions-for="health_ok"] .ob-health-adopt').innerText()).includes('已静音'));
  await page.screenshot({ path: path.join(out, 'health-detail-trend-suggestions-light.png') });
  await page.click('.ob-health-sort[data-sort="tokens"]');
  await page.screenshot({ path: path.join(out, 'health-tokens-sort-light.png') });
  await page.click('.ob-health-sort[data-sort="status"]');
  await page.screenshot({ path: path.join(out, 'health-light.png') });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.screenshot({ path: path.join(out, 'health-dark.png') });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  // ---- List view: same fleet facts as flat rows, plus spaces and the office
  // projection shared with the pixel office. ----
  await page.click('#ob-health-dialog .ob-health-view[data-view="list"]');
  await page.waitForSelector('.ob-health-listrow');
  check('切换列表模式后按行展示全部 Bot 且列头齐全',
    await page.locator('.ob-health-listrow').count() === TOTAL_BOTS
    && (await page.locator('.ob-health-list thead').innerText()).includes('Token')
    && (await page.locator('.ob-health-list thead').innerText()).includes('常搭档')
    && (await page.locator('.ob-health-list thead').innerText()).includes('空间')
    && (await page.locator('.ob-health-list thead').innerText()).includes('办公室')
    && (await page.locator('.ob-health-list thead').innerText()).includes('最近活跃'));
  check('列表每行显示名称、状态与发言/Token 数值',
    await page.locator('.ob-health-listrow').evaluateAll((rows) => rows.every((row) =>
      (row.querySelector('.ob-health-cell-name')?.textContent || '').length > 0
      && (row.querySelector('.ob-health-cellstatuslabel')?.textContent || '').length > 0
      && (row.querySelector('.ob-health-cellnumval')?.textContent || '').length > 0)));
  check('列表办公室列复用像素办公室同一实时状态投影',
    await page.evaluate(() => typeof window.OpenBotHealthOfficeBridge === 'function')
    && await page.locator('.ob-health-listrow').evaluateAll((rows) => rows.every((row) =>
      (row.querySelector('.ob-health-officepresence')?.textContent || '').length > 0)));
  check('列表空间列在无组织空间数据时显示占位符不伪造归属',
    (await page.locator('.ob-health-listrow[data-bot-id="health_ok"] .ob-health-cell-spaces').innerText()).trim() === '—');
  check('列表性格列显示人工标注徽章且未标注显示占位符',
    (await page.locator('.ob-health-listrow[data-bot-id="health_ok"] .ob-health-cell-traits').innerText()).includes('INTJ')
    && (await page.locator('.ob-health-listrow[data-bot-id="health_ok"] .ob-health-cell-traits').innerText()).includes('反驳型')
    && (await page.locator('.ob-health-listrow[data-bot-id="health_twin"] .ob-health-cell-traits').innerText()).includes('捧场型')
    && (await page.locator('.ob-health-listrow[data-bot-id="health_cli"] .ob-health-cell-traits').innerText()).trim() === '—');
  await page.click('#ob-health-dialog .ob-health-view[data-view="cards"]');
  await page.waitForSelector('.ob-health-card');
  check('卡片视图显示 MBTI 徽章与风格彩色 chip 且注释为人工标注',
    await page.locator('.ob-health-card[data-bot-id="health_ok"] .ob-health-mbti').evaluate((node) => node.textContent.trim() === 'INTJ')
    && (await page.locator('.ob-health-card[data-bot-id="health_ok"] .ob-health-stylechip').innerText()).includes('反驳型')
    && ((await page.locator('.ob-health-card[data-bot-id="health_ok"] .ob-health-badges').getAttribute('title')) || '').includes('人工标注'));
  await page.click('.ob-health-filter[data-filter="challenger"]');
  check('交互风格筛选只留反驳型 Bot 且其余走未标注占位',
    await page.locator('.ob-health-card').count() === 1
    && await page.locator('.ob-health-card[data-bot-id="health_ok"]').isVisible());
  await page.click('.ob-health-filter[data-filter="unlabeled"]');
  check('未标注筛选排除已标注 Bot',
    await page.locator('.ob-health-card').count() === TOTAL_BOTS - 2
    && !(await page.locator('.ob-health-card[data-bot-id="health_ok"]').isVisible())
    && !(await page.locator('.ob-health-card[data-bot-id="health_twin"]').isVisible()));
  await page.click('.ob-health-filter[data-filter="all"]');
  await page.click('#ob-health-dialog .ob-health-view[data-view="list"]');
  await page.waitForSelector('.ob-health-listrow');
  await page.click('.ob-health-listcol.is-sortable[data-col="tokens"]');
  check('点击 Token 列头按 Token 最多排序并标记 aria-sort',
    await page.locator('.ob-health-listrow').nth(0).getAttribute('data-bot-id') === 'health_twin'
    && (await page.locator('.ob-health-listcol[data-col="tokens"]').getAttribute('aria-sort')) === 'descending');
  await page.click('.ob-health-listcol.is-sortable[data-col="replies"]');
  check('点击发言列头按发言最多排序',
    await page.locator('.ob-health-listrow').nth(0).getAttribute('data-bot-id') === 'health_cli');
  await page.click('.ob-health-listcol.is-sortable[data-col="status"]');
  await page.mouse.move(200, 300);
  await page.screenshot({ path: path.join(out, 'health-list-light.png') });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.screenshot({ path: path.join(out, 'health-list-dark.png') });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.locator('.ob-health-listrow[data-bot-id="health_remote"] .ob-health-listdetail').click();
  check('列表行详情按钮回到卡片视图并高亮对应 Bot',
    await page.locator('.ob-health-card').count() === TOTAL_BOTS
    && await rowOf('health_remote').evaluate((el) => el.classList.contains('is-spotlight')));
  check('虚拟办公室未安装时隐藏快捷入口并保留健康中心状态投影', await page.locator('#ob-health-open-office').isHidden()
    && await page.evaluate(() => {
      const ctx = window.OpenBotHealthOfficeBridge();
      return Boolean(ctx && ctx.openOffice === null && typeof ctx.presenceFor === 'function');
    }));
  await page.click('#ob-health-dialog .ob-health-view[data-view="list"]');
  await page.waitForSelector('.ob-health-listrow');
  await page.keyboard.press('Escape');
  check('列表视图下 Escape 关闭健康中心', await page.locator('#ob-health-dialog').isHidden());
  await page.click('#app-rail #btn-rail-health');
  await page.waitForSelector('#ob-health-dialog:not([hidden])');
  check('重开健康中心保持上次选择的列表视图', await page.locator('.ob-health-listrow').count() === TOTAL_BOTS);
  await page.click('#ob-health-dialog .ob-health-view[data-view="cards"]');
  await page.waitForSelector('.ob-health-card');

  await rowOf('health_twin').locator('.ob-health-expand').click();
  await rowOf('health_twin').locator('.ob-health-jump-chat').click();
  check('展开详情点击去对话关闭健康中心并直接切换至该 Bot 会话',
    await page.locator('#ob-health-dialog').isHidden()
    && (await page.locator('#bot-header .hd-name').innerText()).trim() === '共享样例');
  // Re-read the same fixture through the actual sidebar refresh path before opening.
  await page.screenshot({ path: path.join(out, 'workspace-rail-light.png') });
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('openbot:platform-account-closed')));
  await page.click('#app-rail #ob-sidebar-account-trigger');
  await page.waitForSelector('#ob-sidebar-account-menu:not([hidden])');
  const menuProjection=await page.evaluate(()=>{
    const menu=document.querySelector('#ob-sidebar-account-menu:not([hidden])');
    return !!menu && menu.innerText.includes('微信用户') && !!menu.querySelector('[data-account-action="logout"]') &&
      document.getElementById('ob-sidebar-account-trigger').getAttribute('aria-label').includes('微信用户');
  });
  check('点击侧栏头像后账号菜单显示当前昵称和可用操作', menuProjection);
  await page.screenshot({ path: path.join(out, 'workspace-rail-account-menu.png') });
  await page.keyboard.press('Escape');

  // Verify user-customizable left rail shortcuts (#btn-rail-customize + #ob-rail-customizer-dialog + Settings header pin)
  await page.click('#app-rail #btn-rail-customize');
  await page.waitForSelector('#ob-rail-customizer-dialog:not([hidden])');
  check('点击管理侧边栏快捷显示按钮打开自定义面板并列出当前快捷入口与可选设置项',
    (await page.locator('#ob-rail-active-list .ob-rail-active-row').count()) === 2
    && (await page.locator('#ob-rail-catalog-settings .ob-rail-catalog-card').count()) === 6
    && (await page.locator('#ob-rail-catalog-panels .ob-rail-catalog-card').count()) === 6);
  await page.click('#ob-rail-customizer-dialog button[data-rail-customizer-action="toggle"][data-rail-key="settings-plugins"]');
  await page.click('#ob-rail-customizer-dialog button[data-rail-customizer-action="toggle"][data-rail-key="settings-channels"]');
  await page.click('#ob-rail-customizer-dialog button[data-rail-customizer-action="toggle"][data-rail-key="bot-dashboard"]');
  await page.click('#ob-rail-customizer-dialog button[data-rail-customizer-action="up"][data-rail-key="settings-plugins"]');
  check('在自定义面板中添加设置项与数据面板并上移排序后实时生效',
    await page.evaluate(() => {
      const keys = [...document.querySelectorAll('#rail-custom-shortcuts > button')].map((b) => b.dataset.railShortcut);
      return JSON.stringify(keys) === JSON.stringify(['bot-health', 'settings-plugins', 'skin-market', 'settings-channels', 'bot-dashboard']);
    }));
  await page.screenshot({ path: path.join(out, 'rail-customizer-light.png') });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.screenshot({ path: path.join(out, 'rail-customizer-dark.png') });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.keyboard.press('Escape');
  check('Escape 关闭侧边栏管理弹窗并恢复管理按钮焦点',
    await page.locator('#ob-rail-customizer-dialog').isHidden()
    && await page.evaluate(() => document.activeElement?.id === 'btn-rail-customize'));
  await page.screenshot({ path: path.join(out, 'workspace-rail-custom-shortcuts-light.png') });

  // Click pinned Settings shortcut directly on #app-rail
  await page.click('#app-rail #btn-rail-shortcut-settings-plugins');
  await page.waitForSelector('#set-mask:not(.hidden)');
  check('点击左侧栏已固定的设置快捷图标直接打开对应设置分类且顶栏显示已在左侧栏',
    (await page.locator('#set-page-title').textContent()).trim() === '插件与组件'
    && (await page.locator('#set-pin-to-rail').getAttribute('aria-pressed')) === 'true');
  await page.screenshot({ path: path.join(out, 'settings-pinned-header-light.png') });

  // Switch to 模型接入 inside Settings and pin it in one click from the Settings page header
  await page.click('#set-tab-model');
  check('切换到未固定的设置分类时顶栏按钮显示添加到左侧栏',
    (await page.locator('#set-pin-to-rail').getAttribute('aria-pressed')) === 'false');
  await page.click('#set-page-more');
  check('打开更多选项后显示侧边栏操作', await page.locator('#set-pin-to-rail').isVisible()
    && await page.locator('#set-manage-rail').isVisible());
  await page.click('#set-pin-to-rail');
  check('从设置页更多选项固定分类后立即显示侧边栏入口',
    (await page.locator('#set-pin-to-rail').getAttribute('aria-pressed')) === 'true'
    && await page.evaluate(() => Boolean(document.querySelector('#rail-custom-shortcuts #btn-rail-shortcut-settings-model'))));
  await page.keyboard.press('Escape');
  await page.waitForSelector('#set-mask.hidden', { state: 'attached' });
  check('关闭设置后恢复原左侧栏快捷按钮焦点且新固定的模型接入图标可见',
    await page.locator('#app-rail #btn-rail-shortcut-settings-model').isVisible()
    && await page.evaluate(() => document.activeElement?.id === 'btn-rail-shortcut-settings-plugins'));

  // Remove a shortcut and restore defaults
  await page.click('#app-rail #btn-rail-customize');
  await page.waitForSelector('#ob-rail-customizer-dialog:not([hidden])');
  await page.click('#ob-rail-customizer-dialog button[data-rail-customizer-action="remove"][data-rail-key="skin-market"]');
  check('在侧边栏管理弹窗中点击移除可删除对应侧栏快捷显示',
    await page.evaluate(() => !document.querySelector('#rail-custom-shortcuts #btn-rail-skin')));
  await page.click('#ob-rail-customizer-reset');
  check('点击恢复默认后恢复健康中心与皮肤两个默认快捷入口且原有点击事件完好',
    await page.evaluate(() => {
      const keys = [...document.querySelectorAll('#rail-custom-shortcuts > button')].map((b) => b.dataset.railShortcut);
      return JSON.stringify(keys) === JSON.stringify(['bot-health', 'skin-market']);
    }));
  await page.keyboard.press('Escape');

  check('页面无脚本错误', errors.length === 0);
  await page.click('#app-rail #btn-rail-health');
  await page.waitForSelector('#ob-health-dialog:not([hidden])');
  await (await app.browserWindow(page)).evaluate(win => { win.setMinimumSize(320, 480); win.setSize(390, 844); });
  await page.waitForTimeout(250);
  check('390px 健康中心弹窗保持在视口内', await page.locator('#ob-health-dialog').evaluate(node => {
    const rect = node.getBoundingClientRect(); return rect.left >= 0 && rect.right <= window.innerWidth + 1;
  }));
  await page.screenshot({ path: path.join(out, 'health-narrow-light.png') });
  report.narrowActions = await page.locator('#ob-health-dialog .ob-health-actions').evaluate(node => {
    const win = node.closest('.ob-health-window').getBoundingClientRect();
    return [...node.querySelectorAll('button')].map(button => {
      const rect = button.getBoundingClientRect();
      return { id: button.id, hidden: button.hidden, left: rect.left, right: rect.right, width: rect.width, height: rect.height,
        inside: rect.left >= win.left && rect.right <= win.right && rect.top >= win.top && rect.bottom <= win.bottom };
    });
  });
  save();
  check('390px 操作栏所有按钮完整位于弹窗内',
    report.narrowActions.some(b => b.id === 'ob-health-run-all' && !b.hidden)
    && report.narrowActions.some(b => b.id === 'ob-health-refresh' && !b.hidden)
    && report.narrowActions.every(b => b.hidden ? b.width === 0 && b.height === 0 : b.inside && b.width > 0 && b.height > 0));
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.screenshot({ path: path.join(out, 'health-narrow-dark.png') });
  const filterToggle = page.locator('#ob-health-dialog .ob-health-filter-toggle');
  report.narrowFirstCard = await page.locator('#ob-health-dialog .ob-health-card').first().evaluate(node => {
    const rect = node.getBoundingClientRect();
    const header = node.querySelector('.ob-health-card-head').getBoundingClientRect();
    return {top:rect.top, headerEnd:header.bottom, viewport:innerHeight};
  });
  save();
  check('390px 首屏完整显示首个 Bot 的身份与状态', report.narrowFirstCard.headerEnd <= report.narrowFirstCard.viewport);
  check('390px 常用搜索可见，筛选与排序默认收起', await filterToggle.isVisible() &&
    await page.locator('#ob-health-search').isVisible() && !await page.locator('#ob-health-sorts').isVisible());
  await filterToggle.click();
  await page.locator('.ob-health-sort[data-sort="tokens"]').click();
  check('390px 排序项数随选择更新，保留键盘焦点', (await filterToggle.innerText()).includes('1') &&
    await page.locator('.ob-health-sort[data-sort="tokens"]').evaluate(node => node === document.activeElement));
  await page.keyboard.press('Escape');
  check('Esc 收起筛选并回到入口，保留健康中心', await filterToggle.evaluate(node => node === document.activeElement &&
    node.getAttribute('aria-expanded') === 'false'));
  await page.keyboard.press('Enter');
  await page.locator('.ob-health-sort[data-sort="status"]').click();
  await filterToggle.click();
  check('恢复默认排序后不再标记已改项', !(await filterToggle.innerText()).includes('1'));
  const narrowCard = page.locator('#ob-health-dialog .ob-health-card').first();
  await narrowCard.scrollIntoViewIfNeeded();
  check('390px 向下滚动可完整到达首张Bot卡片', await narrowCard.evaluate(node => {
    const rect = node.getBoundingClientRect(), win = node.closest('.ob-health-window').getBoundingClientRect();
    return rect.top >= win.top && rect.bottom <= win.bottom && rect.left >= win.left && rect.right <= win.right;
  }));
  await page.screenshot({ path: path.join(out, 'health-narrow-scrolled-dark.png') });
  const narrowHealthy = rowOf('health_ok');
  await narrowHealthy.scrollIntoViewIfNeeded();
  const narrowExpand = narrowHealthy.locator('.ob-health-expand');
  if ((await narrowExpand.getAttribute('aria-expanded')) !== 'true') await narrowExpand.click();
  await narrowHealthy.locator('.ob-health-detail').scrollIntoViewIfNeeded();
  check('390px 展开详情保留横向边界', await narrowHealthy.locator('.ob-health-detail').evaluate(node => {
    const rect = node.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= window.innerWidth + 1;
  }));
  await page.screenshot({ path: path.join(out, 'health-narrow-detail-dark.png') });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.screenshot({ path: path.join(out, 'health-narrow-detail-light.png') });
  // The last tab used to disappear at the narrow edge of the dialog.
  const windowHandle = await app.browserWindow(page);
  report.narrowTabs = [];
  for (const width of [390, 320]) {
    await windowHandle.evaluate((win, w) => win.setSize(w, 844), width);
    await page.waitForFunction(w => window.innerWidth === w, width);
    if (width === 320) {
      await filterToggle.click();
      check('320px 展开筛选与排序不溢出', await page.locator('#ob-health-dialog .ob-health-controls').evaluate(group =>
        Array.from(group.querySelectorAll('button,input')).every(x => {
          const r=x.getBoundingClientRect();
          return !r.width || (r.left>=-1 && r.right<=innerWidth+1);
        })));
      await filterToggle.click();
    }
    await page.locator('#ob-health-tab-bots').focus();
    await page.keyboard.press('End');
    await page.waitForFunction(() => document.activeElement.id === 'ob-health-tab-workflows' &&
      document.activeElement.getAttribute('aria-selected') === 'true');
    await page.waitForFunction(() => document.querySelector('#ob-health-workflows-plugin-disabled, #ob-health-body .ob-health-load-error'));
    const workflows = page.locator('#ob-health-body');
    const wfText = await workflows.innerText();
    if (!(await workflows.locator('#ob-health-workflows-plugin-disabled').count())) {
      const details = await page.evaluate(async () => {
        const list = await window.grokbot.desktopPluginAction({action:'list'});
        return { catalogStatus:list?.ok, startupCategory:String(list?.refreshError || '').match(
          /ETIMEDOUT|EACCES|EIO|ENOENT|EBUSY|ENOSPC|EPERM|timeout|lock|failed|unavailable|initializ/i)?.[0] || 'unknown' };
      });
      console.log('Workflow inventory unavailable', details);
    }
    check(width + 'px 新资料正确提示工作流未启用，无内部错误', wfText.includes('n8n 工作流插件未启用') &&
      !/Cannot read|undefined|TypeError|ReferenceError|\.binding\b/i.test(wfText));
    const tabs = await page.locator('#ob-health-dialog .ob-health-tabs').evaluate(el => {
      const box = el.getBoundingClientRect();
      return Array.from(el.querySelectorAll('[role=tab]'), element => {
        const r = element.getBoundingClientRect();
        return { tab:element.dataset.tab, width:r.width, height:r.height, clipped:
          r.left < Math.max(0, box.left) - 1 || r.right > Math.min(innerWidth, box.right) + 1 ||
          r.top < box.top - 1 || r.bottom > box.bottom + 1 || element.scrollWidth > element.clientWidth + 1 ||
          document.elementFromPoint(r.left + r.width / 2,r.top + r.height / 2)?.closest('[role=tab]') !== element };
      });
    });
    report.narrowTabs.push({width,tabs});
    await page.screenshot({path:path.join(out, 'health-focus-' + width + '.png')});
    save();
    check(width + 'px 四组页签完整可见，键盘可到工作流', tabs.length === 4 && tabs.every(tab => !tab.clipped && tab.height >= 24));
    await page.keyboard.press('Home');
    check(width + 'px 键盘返回 Bot 列表', await page.locator('#ob-health-tab-bots').evaluate(node =>
      document.activeElement === node && node.getAttribute('aria-selected') === 'true'));
  }
  const finalSnapshot = await page.evaluate(() => window.grokbot.botHealthSnapshot()); report.finalHealth = finalSnapshot;
  const modelFailRows = finalSnapshot.rows.filter(row => ['unhealthy', 'degraded'].includes(row.layers?.model?.status));
  const localExtraRows = finalSnapshot.rows.filter(row => String(row.id).startsWith('health_local_'));
  check('43 个 Bot 分母完整：36 个新增本地伙伴模型层未验证而非失败，原坏凭据/限流/未配置仍为 3 个模型异常',
    finalSnapshot.rows.length === TOTAL_BOTS && localExtraRows.length === EXTRA_LOCAL_BOTS
    && localExtraRows.every(row => row.layers?.model?.status === 'unverified')
    && modelFailRows.length === 3);
  check('远端Harness保持远端未检测，不能显示本机程序检测证据',
    finalSnapshot.rows.find(row => row.id === 'health_remote')?.layers.harness.detailCode === 'remote_unprobed');
  const finalScheduler = await page.evaluate(() => window.grokbot.botHealthSchedulerState()); report.finalScheduler = finalScheduler;
  const actualRequests = [...providerCalls.values()].reduce((a, b) => a + b, 0);
  check('持久请求计量与本地HTTP实际收到数一致，无预留或未知遗留',
    finalScheduler.spentToday === actualRequests && finalScheduler.requestsToday === actualRequests &&
    finalScheduler.reservedRequests === 0 && finalScheduler.unknownRequests === 0);
  const disabled = await page.evaluate(() => window.grokbot.botHealthSchedulerConfigure({ enabled: false }));
  report.disabledBeforeQuit = disabled;
  const callsBeforeQuit = [...providerCalls.values()].reduce((a, b) => a + b, 0);
  await close();
  check('正常退出期间未新增健康模型请求', [...providerCalls.values()].reduce((a, b) => a + b, 0) === callsBeforeQuit);
  await launch();
  const reopened = await page.evaluate(() => window.grokbot.botHealthSchedulerState()); report.reopenedScheduler = reopened;
  check('同一隔离资料重开后自动探测仍关闭', reopened.config?.enabled === false);
  await delay(1500);
  check('重开后未自动发出健康模型请求', [...providerCalls.values()].reduce((a, b) => a + b, 0) === callsBeforeQuit);
  await close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  report.ok = true; save();
})().catch(async (error) => {
  report.failures.push({ message: error.message, stack: error.stack }); save();
  console.error(error);
  if (page) { try {
    report.failureSnapshot = await page.evaluate(async () => ({ health: await window.grokbot.botHealthSnapshot(),
      scheduler: await window.grokbot.botHealthSchedulerState(), text: document.querySelector('#ob-health-dialog')?.innerText }));
    await page.screenshot({ path: path.join(out, 'failure.png') }); save();
  } catch (_) {} }
  if (app) { try { await close(); } catch (cleanupError) { report.failures.push({ message: cleanupError.message, phase: 'cleanup' }); } }
  if (server) { try { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } catch (_) {} }
  process.exitCode = 1;
  save();
});
