'use strict';

// Software-only bridge fixture in actual Chromium. No production App, phone,
// listener, credentials or model is accessed. Screenshots use the real index.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const ROOT = path.join(__dirname, '..');
const EVIDENCE = process.env.OPENBOT_UI_EVIDENCE_DIR || process.env.TMPDIR;
let browser;
test.before(async () => {
  assert(EVIDENCE && path.isAbsolute(EVIDENCE), 'Set an explicit verified test/evidence directory');
  fs.mkdirSync(EVIDENCE, { recursive: true });
  browser = await chromium.launch({ executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
});
test.after(async () => { await browser?.close(); });

function installFixture({ language = 'zh-CN', running = true, statePatch = {} } = {}) {
  const clone = value => JSON.parse(JSON.stringify(value)), noop = () => {};
  const state = { ok: true, enabled: running, running, changing: false, blocked: false, voice: 'Vivian', address: '192.168.4.10',
    origin: running ? 'https://192.168.4.10:42328' : '', connections: running ? 1 : 0, error: '',
    addresses: [{ address: '192.168.4.10', label: 'en0 · 192.168.4.10' }, { address: '192.168.4.11', label: 'en1 · 192.168.4.11' }],
    bots: [{ id: 'a', name: 'Research Bot' }, { id: 'b', name: 'Writing Bot' }],
    certificate: { fingerprint: Array(16).fill('A1:B2').join(':'), expiresAt: Date.now() + 86400000 },
    devices: [{ id: 'nvdevice_' + 'a'.repeat(32), name: 'Software fixture phone', botIds: ['a'], revokedAt: null, expiresAt: Date.now() + 86400000 }], ...statePatch };
  const f = window.__nativeFixture = { state, calls: [], effects: [], reads: 0, listener: null, pairNumber: 0, nextPairLifetime: 120000,
    holdPair: false, pending: [], failAction: '', failRejectAction: '', failStatus: false, unsubscribed: 0,
    emit() { this.listener?.(clone(state)); },
    release() { const release = this.pending.shift(); if (release) release(); } };
  window.grokbot = {
    isDesktop: true, uiLanguage: language,
    loadState: async () => ({ bots: [] }), saveState: async () => ({ ok: true }),
    getConfig: async () => ({ hasKey: false, profiles: [] }), channelStatus: async () => ({}), info: async () => ({ version: 'software-fixture' }),
    listTasks: async () => ({ ok: true, tasks: [] }), onDelta: noop, onDone: noop, onError: noop, onGameRoomRecordingChanged: noop, onTaskUpdate: noop,
    // Keep the neighboring, independent service card truthfully stopped in this
    // software fixture, so a missing mock method does not look like voice failure.
    botServiceStatus: async () => ({ ok: true, running: false, port: 4818, bots: [], publications: [], grants: [], metrics: { requests: 0, failures: 0, inFlight: 0 } }),
    async nativeVoiceStatus() { f.reads++; if (f.failStatus) throw new Error('synthetic status rejection'); return clone(state); },
    async nativeVoiceAction(request) {
      f.calls.push(clone(request));
      if (request.action === f.failRejectAction) throw Object.assign(new Error('synthetic IPC rejection'), { code: 'NATIVE_SCOPE_INVALID' });
      if (request.action === f.failAction) return { ok: false, code: 'NATIVE_PORT_CONFLICT' };
      if (request.action === 'pair') {
        const number = ++f.pairNumber;
        if (f.holdPair) await new Promise(resolve => f.pending.push(resolve));
        f.effects.push('pair:' + number);
        return { ok: true, code: 'np1_' + String(number).padStart(43, 'a'), expiresAt: Date.now() + f.nextPairLifetime, origin: state.origin };
      }
      f.effects.push(request.action);
      if (request.action === 'start') { state.running = state.enabled = true; state.address = request.input.address; state.voice = request.input.voice; state.origin = 'https://' + state.address + ':42328'; }
      if (request.action === 'stop') { state.running = state.enabled = false; state.origin = ''; }
      if (request.action === 'revoke') state.devices = state.devices.map(d => d.id === request.input.deviceId ? { ...d, revokedAt: Date.now() } : d);
      return { ok: true };
    },
    onNativeVoiceChanged(listener) { f.listener = listener; return () => { f.listener = null; f.unsubscribed++; }; }
  };
}
async function fixture(t, { full = false, language = 'zh-CN', running = true, width = 1440, theme = 'light', statePatch = {} } = {}) {
  const context = await browser.newContext({ locale: language, colorScheme: theme, viewport: { width, height: 1040 } });
  const page = await context.newPage(), errors = [];
  t.after(() => context.close()); page.setDefaultTimeout(6000); page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(installFixture, { language, running, statePatch });
  if (full) {
    await page.goto('file://' + path.join(ROOT, 'renderer/index.html'), { waitUntil: 'load' });
    await page.locator('#btn-settings').click(); await page.locator('#set-tab-apps').click();
    await page.evaluate(() => window.OpenBotDialogs.settings('apps', true));
  } else {
    await page.goto('about:blank');
    await page.setContent('<style>.hidden,[hidden]{display:none!important}</style><div id="set-mask"><div id="set-panel-apps"><div id="native-voice-root"></div></div></div>');
    await page.addScriptTag({ path: path.join(ROOT, 'renderer/openbot-i18n.js') });
    await page.addScriptTag({ path: path.join(ROOT, 'renderer/openbot-native-voice.js') });
    await page.evaluate(() => { window.__disposeNative = window.OpenBotNativeVoice.mount(document.querySelector('#native-voice-root')); });
  }
  await page.locator('.nvv-panel').waitFor();
  await page.waitForFunction(() => document.querySelector('#nvv-address option'));
  return { page, errors };
}
const count = (page, action) => page.evaluate(a => window.__nativeFixture.calls.filter(c => c.action === a).length, action);
async function selectBot(page, id = 'a') { await page.locator('#nvv-bots input[value="' + id + '"]').check(); }
async function pair(page) { await page.locator('#nvv-pair').click(); await page.locator('#nvv-pairing:not([hidden])').waitFor(); }
async function settle(page) { await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 40))); }

test('native controls validate address, explicit grants, service lifecycle, certificate, revoke and expiry', async t => {
  const { page, errors } = await fixture(t, { running: false });
  assert.equal(await count(page, 'start'), 0, 'mount must never start the service');
  await page.evaluate(() => { window.__nativeFixture.state.addresses = []; window.__nativeFixture.emit(); });
  assert.equal(await page.locator('#nvv-start').isDisabled(), true);
  assert.equal(await count(page, 'start'), 0);
  await page.evaluate(() => { window.__nativeFixture.state.addresses = [{ address: '192.168.4.11', label: 'en1 · 192.168.4.11' }]; window.__nativeFixture.emit(); });
  await page.locator('#nvv-voice').selectOption('Ryan'); await page.locator('#nvv-start').click();
  await page.locator('#nvv-setup:not([hidden])').waitFor();
  assert.deepEqual(await page.evaluate(() => window.__nativeFixture.calls.find(c => c.action === 'start')), { action: 'start', input: { address: '192.168.4.11', voice: 'Ryan' } });
  assert.equal(await page.locator('#nvv-pair').isDisabled(), true);
  await selectBot(page, 'b'); await pair(page);
  assert.deepEqual(await page.evaluate(() => window.__nativeFixture.calls.find(c => c.action === 'pair').input), { botIds: ['b'] });
  assert.match(await page.locator('#nvv-code').inputValue(), /^np1_[A-Za-z0-9_-]{43}$/);
  assert.equal(await page.locator('#nvv-cancel').innerText(), '作废配对码');
  await page.locator('#nvv-cancel').click(); await page.locator('#nvv-pairing[hidden]').waitFor({ state: 'attached' });
  await page.waitForFunction(() => window.__nativeFixture.effects.includes('clear-pairing'));
  await page.locator('#nvv-export').click(); await page.waitForFunction(() => document.querySelector('#nvv-message').textContent.includes('已导出'));
  await page.locator('.nvv-device button').click(); await page.waitForFunction(() => document.querySelector('.nvv-device button').disabled);
  assert.equal(await count(page, 'revoke'), 1);
  await page.evaluate(() => { window.__nativeFixture.nextPairLifetime = 50; }); await pair(page);
  await page.waitForFunction(() => document.querySelector('#nvv-pairing').hidden && document.querySelector('#nvv-message').textContent.includes('已过期'));
  assert.equal(await page.locator('#nvv-code').inputValue(), '');
  await page.locator('#nvv-stop').click(); await page.locator('#nvv-start:not([hidden])').waitFor();
  assert.equal(await count(page, 'stop'), 1); assert.deepEqual(errors, []);
});

test('closing a pending pair fences late result and queues old clear before a newly opened pair', async t => {
  const { page, errors } = await fixture(t); await selectBot(page);
  await page.evaluate(() => { window.__nativeFixture.holdPair = true; });
  await page.locator('#nvv-pair').click(); await page.waitForFunction(() => window.__nativeFixture.pending.length === 1);
  await page.evaluate(() => { window.__disposeNative(); document.querySelector('#set-mask').classList.add('hidden'); });
  await page.evaluate(() => { document.querySelector('#set-mask').classList.remove('hidden'); window.__disposeNative = window.OpenBotNativeVoice.mount(document.querySelector('#native-voice-root')); });
  await selectBot(page); await page.locator('#nvv-pair').click(); await settle(page);
  assert.equal(await count(page, 'pair'), 1, 'new pairing waits behind the prior pairing and cancellation');
  await page.evaluate(() => window.__nativeFixture.release());
  await page.waitForFunction(() => window.__nativeFixture.pending.length === 1 && window.__nativeFixture.calls.filter(c => c.action === 'pair').length === 2);
  assert.equal(await page.locator('#nvv-pairing').isHidden(), true, 'old result cannot appear in the new mount');
  assert.deepEqual(await page.evaluate(() => window.__nativeFixture.effects), ['pair:1', 'clear-pairing']);
  await page.evaluate(() => window.__nativeFixture.release()); await page.locator('#nvv-pairing:not([hidden])').waitFor();
  assert.match(await page.locator('#nvv-code').inputValue(), /2$/);
  await settle(page); assert.deepEqual(await page.evaluate(() => window.__nativeFixture.effects), ['pair:1', 'clear-pairing', 'pair:2']);
  assert.equal(await page.evaluate(() => window.__nativeFixture.unsubscribed), 1); assert.deepEqual(errors, []);
});

test('hiding settings or document cancels the code and polling preserves action errors', async t => {
  const { page, errors } = await fixture(t); await selectBot(page); await pair(page);
  await page.evaluate(() => { document.querySelector('#set-panel-apps').hidden = true; });
  await page.waitForFunction(() => document.querySelector('#nvv-pairing').hidden); await settle(page);
  assert.equal(await count(page, 'clear-pairing'), 1);
  await page.evaluate(() => { document.querySelector('#set-panel-apps').hidden = false; }); await pair(page);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForFunction(() => document.querySelector('#nvv-pairing').hidden); await settle(page);
  assert.equal(await count(page, 'clear-pairing'), 2);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); window.__nativeFixture.failAction = 'export-certificate'; });
  await page.locator('#nvv-export').click(); await page.waitForFunction(() => document.querySelector('#nvv-message').dataset.kind === 'error');
  const errorText = await page.locator('#nvv-message').innerText(), reads = await page.evaluate(() => window.__nativeFixture.reads);
  await page.waitForFunction(previous => window.__nativeFixture.reads > previous, reads);
  assert.equal(await page.locator('#nvv-message').innerText(), errorText); assert.equal(await count(page, 'start'), 0);
  assert.deepEqual(errors, []);
});

test('removing a granted Bot invalidates the displayed pending pairing code', async t => {
  const { page } = await fixture(t); await selectBot(page); await pair(page);
  await page.evaluate(() => { window.__nativeFixture.state.bots = [{ id: 'b', name: 'Writing Bot' }]; window.__nativeFixture.emit(); });
  await page.waitForFunction(() => document.querySelector('#nvv-pairing').hidden);
  assert.equal(await page.locator('#nvv-code').inputValue(), '');
  await page.waitForFunction(() => window.__nativeFixture.effects.includes('clear-pairing'));
});

test('unchanged status refresh preserves checkbox focus and selected grants', async t => {
  const { page, errors } = await fixture(t); await selectBot(page);
  await page.locator('#nvv-bots input[value="b"]').focus();
  await page.evaluate(() => { window.__focusedBot = document.activeElement; window.__nativeFixture.emit(); });
  assert.equal(await page.evaluate(() => document.activeElement === window.__focusedBot), true);
  await page.waitForFunction(() => window.__nativeFixture.reads > 1);
  assert.equal(await page.evaluate(() => document.activeElement === window.__focusedBot), true);
  assert.equal(await page.locator('#nvv-bots input[value="a"]').isChecked(), true);
  assert.equal(await page.locator('#nvv-bots input[value="b"]').isChecked(), false);
  assert.deepEqual(errors, []);
});

test('a newly paired device consumes and hides the displayed code without revoking the device', async t => {
  const { page } = await fixture(t); await selectBot(page); await pair(page);
  await page.evaluate(() => { window.__nativeFixture.state.devices.push({ id: 'nvdevice_' + 'b'.repeat(32), name: 'New software phone', botIds: ['a'], revokedAt: null, expiresAt: Date.now() + 86400000 }); window.__nativeFixture.emit(); });
  await page.waitForFunction(() => document.querySelector('#nvv-pairing').hidden);
  assert.equal(await page.locator('#nvv-code').inputValue(), '');
  assert.equal(await count(page, 'revoke'), 0);
  assert.equal(await page.locator('.nvv-device').count(), 2);
});

test('stop during startup ignores the canceled startup error arriving after stop succeeds', async t => {
  const { page, errors } = await fixture(t, { running: false });
  await page.evaluate(() => {
    const original = window.grokbot.nativeVoiceAction;
    window.grokbot.nativeVoiceAction = request => {
      const f = window.__nativeFixture;
      if (request.action === 'start') {
        f.calls.push(request); f.state.changing = true; f.emit();
        return new Promise((_, reject) => { f.rejectStart = () => reject(Object.assign(new Error('canceled fixture start'), { code: 'NATIVE_CLOSED' })); });
      }
      if (request.action === 'stop') f.state.changing = false;
      return original(request);
    };
  });
  await page.locator('#nvv-start').click(); await page.locator('#nvv-stop').click();
  await page.waitForFunction(() => !document.querySelector('#nvv-start').hidden && !document.querySelector('#nvv-start').disabled);
  await page.evaluate(() => window.__nativeFixture.rejectStart()); await settle(page);
  assert.equal(await page.locator('#nvv-message').innerText(), '');
  assert.match(await page.locator('.nvv-state').innerText(), /未开启/);
  assert.equal(await count(page, 'stop'), 1); assert.deepEqual(errors, []);
});

test('actual workbench settings close disposes pending pairing before reopening a fresh pair', async t => {
  const { page, errors } = await fixture(t, { full: true }); await selectBot(page);
  await page.evaluate(() => { window.__nativeFixture.holdPair = true; });
  await page.locator('#nvv-pair').click(); await page.waitForFunction(() => window.__nativeFixture.pending.length === 1);
  await page.locator('#set-back').click(); await page.locator('#set-mask.hidden').waitFor({ state: 'attached' });
  await page.locator('#btn-settings').click(); await page.locator('#set-tab-apps').click();
  await selectBot(page); await page.locator('#nvv-pair').click();
  assert.equal(await count(page, 'pair'), 1);
  await page.evaluate(() => window.__nativeFixture.release());
  await page.waitForFunction(() => window.__nativeFixture.pending.length === 1 && window.__nativeFixture.pairNumber === 2);
  assert.equal(await page.locator('#nvv-pairing').isHidden(), true);
  assert.deepEqual(await page.evaluate(() => window.__nativeFixture.effects), ['pair:1', 'clear-pairing']);
  await page.evaluate(() => window.__nativeFixture.release()); await page.locator('#nvv-pairing:not([hidden])').waitFor();
  assert.match(await page.locator('#nvv-code').inputValue(), /2$/);
  assert.deepEqual(errors, []);
});

test('bridge rejections produce safe retryable messages without unhandled renderer errors', async t => {
  const { page, errors } = await fixture(t); await selectBot(page);
  await page.evaluate(() => { window.__nativeFixture.failRejectAction = 'pair'; }); await page.locator('#nvv-pair').click();
  await page.waitForFunction(() => document.querySelector('#nvv-message').dataset.kind === 'error' && !document.querySelector('#nvv-pair').disabled);
  assert.match(await page.locator('#nvv-message').innerText(), /授权范围已变化/);
  assert.equal(await page.locator('#nvv-pairing').isHidden(), true);
  await page.evaluate(() => { window.__nativeFixture.failRejectAction = ''; }); await pair(page);
  await page.evaluate(() => { window.__nativeFixture.failStatus = true; document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForFunction(() => document.querySelector('#nvv-message').textContent.includes('读取状态失败'));
  assert.deepEqual(errors, []);
});

test('Chromium shows the fixed bilingual log-directory reason without leaking messages or retrying start', async t => {
  const expected = {
    'zh-CN': '无法准备本地语音日志目录，请检查目录位置和写入权限。',
    en: 'Unable to prepare the local voice log directory. Check its location and write permissions.'
  };
  for (const language of ['zh-CN', 'en']) for (const reject of [false, true]) {
    const { page, errors } = await fixture(t, { full: true, running: false, language });
    await page.evaluate(reject => {
      const original = window.grokbot.nativeVoiceAction;
      window.grokbot.nativeVoiceAction = request => {
        if (request.action !== 'start') return original(request);
        window.__nativeFixture.calls.push(request);
        window.__nativeFixture.state.error = 'LOCAL_TTS_LOG_DIR_UNAVAILABLE';
        const error = { code: 'NATIVE_LOG_DIR_UNAVAILABLE', message: 'UNTRUSTED_SECRET /private/voice/logs <img src=x>' };
        if (reject) return Promise.reject(Object.assign(new Error(error.message), error));
        return Promise.resolve({ ok: false, ...error });
      };
    }, reject);
    await page.locator('#nvv-start').click();
    await page.waitForFunction(text => document.querySelector('#nvv-message').textContent === text && !document.querySelector('#nvv-start').disabled, expected[language]);
    assert.equal(await page.locator('#nvv-message').isVisible(), true);
    assert.equal(await page.locator('#nvv-message').getAttribute('data-kind'), 'error');
    const reads = await page.evaluate(() => window.__nativeFixture.reads);
    await page.waitForFunction(previous => window.__nativeFixture.reads > previous, reads);
    await page.locator('#nvv-refresh').click(); await settle(page);
    assert.equal(await page.locator('#nvv-message').innerText(), expected[language], 'status polling must retain the safe action reason');
    assert.equal(await count(page, 'start'), 1, 'only the explicit user start is attempted');
    assert.deepEqual(await page.evaluate(() => window.__nativeFixture.calls.map(row => row.action)), ['start']);
    assert.equal(await page.locator('#nvv-setup').isHidden(), true);
    assert.doesNotMatch(await page.locator('body').innerText(), /UNTRUSTED_SECRET|\/private\/voice|<img src=x>/);
    assert.deepEqual(errors, []);
  }
});

test('Chromium does not promote adjacent upstream or native error codes to the mapped reason', async t => {
  for (const code of ['NATIVE_LOG_DIR_UNAVAILABLE_EXTRA', 'LOCAL_TTS_LOG_DIR_UNAVAILABLE_EXTRA']) {
    const { page, errors } = await fixture(t, { running: false });
    await page.evaluate(code => {
      const original = window.grokbot.nativeVoiceAction;
      window.grokbot.nativeVoiceAction = request => {
        if (request.action !== 'start') return original(request);
        window.__nativeFixture.calls.push(request);
        return Promise.resolve({ ok: false, code, message: 'UNTRUSTED_SECRET /private/voice/logs' });
      };
    }, code);
    await page.locator('#nvv-start').click();
    await page.waitForFunction(() => document.querySelector('#nvv-message').dataset.kind === 'error' && !document.querySelector('#nvv-start').disabled);
    assert.equal(await page.locator('#nvv-message').innerText(), '操作未完成，请检查连接状态后重试。');
    assert.doesNotMatch(await page.locator('body').innerText(), /UNTRUSTED_SECRET|\/private\/voice|无法准备本地语音日志目录/);
    assert.equal(await count(page, 'start'), 1); assert.deepEqual(errors, []);
  }
});

test('unknown stop state permits read-only refresh and disables every native mutation', async t => {
  for (const language of ['zh-CN', 'en']) {
    const { page, errors } = await fixture(t, { language, statePatch: { blocked: true, cleanupUnknown: 1, error: 'NATIVE_CLEANUP_UNKNOWN' } });
    for (const selector of ['#nvv-start', '#nvv-stop', '#nvv-pair', '#nvv-export', '.nvv-device button', '#nvv-address', '#nvv-voice', '#nvv-bots input', '#nvv-copy', '#nvv-cancel']) {
      assert.equal(await page.locator(selector).first().isDisabled(), true, selector + ' must be disabled while stop is unknown');
    }
    assert.equal(await page.locator('#nvv-start').isHidden(), true); assert.equal(await page.locator('#nvv-stop').isHidden(), true);
    assert.equal(await page.locator('#nvv-refresh').isEnabled(), true);
    const recovery = await page.locator('#nvv-recovery').innerText();
    assert.match(recovery, language === 'en' ? /restarting is blocked/i : /阻止重新开启/);
    assert.match(recovery, language === 'en' ? /playback may not have stopped/i : /停止播放仍需确认/);
    assert.match(recovery, /2\.5/);
    const before = await page.evaluate(() => ({ reads: window.__nativeFixture.reads, calls: window.__nativeFixture.calls.length }));
    await page.locator('#nvv-refresh').click();
    await page.waitForFunction(previous => window.__nativeFixture.reads > previous, before.reads);
    assert.equal(await page.evaluate(() => window.__nativeFixture.calls.length), before.calls, 'refresh must only read status');
    assert.equal(await count(page, 'start'), 0); assert.equal(await count(page, 'stop'), 0);
    assert.equal(await page.locator('#nvv-refresh').isEnabled(), true); assert.deepEqual(errors, []);
  }
});

test('failed stop uses one recovery warning and removes it after status is confirmed', async t => {
  const { page, errors } = await fixture(t);
  await page.evaluate(() => {
    const original = window.grokbot.nativeVoiceAction;
    window.grokbot.nativeVoiceAction = async request => {
      if (request.action !== 'stop') return original(request);
      const f = window.__nativeFixture; f.calls.push(request);
      Object.assign(f.state, { running: false, blocked: true, cleanupUnknown: 1, error: 'NATIVE_CLEANUP_UNKNOWN' });
      return { ok: false, code: 'NATIVE_CLEANUP_UNKNOWN' };
    };
  });
  await page.locator('#nvv-stop').click();
  await page.locator('#nvv-recovery:not([hidden])').waitFor();
  assert.match(await page.locator('#nvv-recovery').innerText(), /阻止重新开启/);
  assert.equal(await page.locator('#nvv-message').innerText(), '', 'cleanup error must not repeat the dedicated recovery warning');
  await page.evaluate(() => {
    Object.assign(window.__nativeFixture.state, { blocked: false, cleanupUnknown: 0, error: '' });
    window.__nativeFixture.emit();
  });
  await page.locator('#nvv-recovery').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#nvv-recovery').innerText(), '');
  assert.equal(await page.locator('#nvv-message').innerText(), '');
  assert.equal(await count(page, 'stop'), 1); assert.deepEqual(errors, []);
});

test('real workbench index exposes native voice with Chinese/English light/dark responsive screenshots', { timeout: 60000 }, async t => {
  const screenshots = [];
  for (const [language, theme, width] of [['zh-CN','light',1440], ['zh-CN','dark',980], ['en','light',980], ['en','dark',1440]]) {
    const { page, errors } = await fixture(t, { full: true, language, theme, width, running: false });
    assert.equal(await count(page, 'start'), 0);
    await page.locator('#nvv-start').click(); await page.locator('#nvv-setup:not([hidden])').waitFor();
    await selectBot(page); await pair(page);
    if (language === 'en') assert.equal((await page.locator('.nvv-state').innerText()).includes('1 phones'), false, 'singular phone status must be grammatical');
    await page.locator('#native-voice-root').evaluate(node => node.scrollIntoView({ block: 'start' }));
    assert.equal(await page.locator('.nvv-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1), true, 'native panel must fit its workbench column');
    const file = path.join(EVIDENCE, 'native-voice-' + theme + '-' + language + '-' + width + '.png');
    await page.screenshot({ path: file }); screenshots.push(file);
    assert.deepEqual(errors, []);
  }
  fs.writeFileSync(path.join(EVIDENCE, 'native-voice-ui-evidence.json'), JSON.stringify({ softwareFixture: true, productionApp: false, physicalPhone: false, modelCalls: 0, screenshots }, null, 2) + '\n');
  process.stdout.write('Software bridge screenshots: ' + EVIDENCE + '\n');
});

test('real workbench covers stopped, loading, empty address, error, keyboard focus, narrow and unknown states', { timeout: 90000 }, async t => {
  const states = [
    { name: 'stopped', language: 'zh-CN', theme: 'light', width: 1440, running: false },
    { name: 'loading', language: 'en', theme: 'dark', width: 1440, running: false, statePatch: { changing: true } },
    { name: 'empty-address', language: 'zh-CN', theme: 'dark', width: 980, running: false, statePatch: { addresses: [] } },
    { name: 'error', language: 'en', theme: 'light', width: 980, running: false },
    { name: 'keyboard-focus', language: 'en', theme: 'dark', width: 1440, running: true },
    { name: 'compact', language: 'zh-CN', theme: 'light', width: 760, running: true },
    { name: 'unknown', language: 'zh-CN', theme: 'dark', width: 980, running: false, statePatch: { blocked: true, cleanupUnknown: 1, error: 'NATIVE_CLEANUP_UNKNOWN' } },
    { name: 'unknown', language: 'en', theme: 'light', width: 1440, running: false, statePatch: { blocked: true, cleanupUnknown: 1, error: 'NATIVE_CLEANUP_UNKNOWN' } }
  ];
  const screenshots = [];
  for (const state of states) {
    const { page, errors } = await fixture(t, { full: true, ...state });
    assert.equal(await count(page, 'start'), 0, 'viewing a fixture state never starts native voice');
    if (state.name === 'loading') {
      assert.match(await page.locator('.nvv-state').innerText(), /Preparing voice/i);
      assert.equal(await page.locator('#nvv-start').isDisabled(), true);
    }
    if (state.name === 'empty-address') assert.equal(await page.locator('#nvv-start').isDisabled(), true);
    if (state.name === 'error') {
      await page.evaluate(() => { window.__nativeFixture.failAction = 'start'; });
      await page.locator('#nvv-start').click(); await page.waitForFunction(() => document.querySelector('#nvv-message').dataset.kind === 'error');
      assert.match(await page.locator('#nvv-message').innerText(), /port is in use/i);
    }
    if (state.name === 'keyboard-focus') {
      await page.locator('#nvv-export').focus(); await page.keyboard.press('Tab');
      assert.equal(await page.locator('#nvv-bots input[value="a"]').evaluate(node => node === document.activeElement), true);
      await page.keyboard.press('Space'); await page.keyboard.press('Tab'); await page.keyboard.press('Tab');
      assert.equal(await page.locator('#nvv-pair').evaluate(node => node === document.activeElement), true);
      assert.equal(await page.locator('#nvv-bots input[value="a"]').isChecked(), true);
    }
    if (state.name === 'compact') { await selectBot(page); await pair(page); }
    if (state.name === 'unknown') assert.equal(await page.locator('#nvv-recovery').isVisible(), true);
    await page.locator('#native-voice-root').evaluate(node => node.scrollIntoView({ block: 'start' }));
    assert.equal(await page.locator('.nvv-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1), true, 'voice content must fit at ' + state.width);
    assert.equal(await page.locator('.settings-modal').evaluate(node => node.getBoundingClientRect().left >= -1 && node.getBoundingClientRect().right <= innerWidth + 1), true, 'settings must fit viewport at ' + state.width);
    const file = path.join(EVIDENCE, 'native-voice-state-' + state.name + '-' + state.theme + '-' + state.language + '-' + state.width + '.png');
    await page.screenshot({ path: file }); screenshots.push({ ...state, file });
    assert.deepEqual(errors, []);
  }
  fs.writeFileSync(path.join(EVIDENCE, 'native-voice-state-evidence.json'), JSON.stringify({ softwareFixture: true, productionApp: false, physicalPhone: false, modelCalls: 0, screenshots }, null, 2) + '\n');
});
