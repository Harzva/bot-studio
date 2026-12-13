#!/usr/bin/env node
'use strict';

// Independent native Electron acceptance. The account, Feishu transport and
// model are fixture-only. Preload, owner checks, SQLite, customer panel,
// confirmation flow and shortcuts use the real desktop paths.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { prepareUnifiedProfile, waitForProfileArchive } = require('../src/unified-workspace-profile');
const { gracefulClose, until } = require('./org-chart-fixtures');

const source = path.resolve(__dirname, '..');
const evidence = process.env.OPENBOT_CUSTOMER_EVIDENCE;
assert(evidence && path.isAbsolute(evidence) && path.dirname(evidence) === path.dirname(source),
  'OPENBOT_CUSTOMER_EVIDENCE must be a fresh sibling directory of this source checkout');
assert.equal(fs.realpathSync(path.dirname(evidence)), path.dirname(source));
fs.mkdirSync(evidence, { mode: 0o700 });
function mkdir(name) {
  const dir = path.join(evidence, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}
const profile = mkdir('profile');
const home = mkdir('home');
const screenshots = mkdir('screenshots');
const BOT_A = { id: 'owned-customer-bot', name: '售后伙伴' };
const BOT_B = { id: 'owned-internal-bot', name: '内部伙伴' };
const model = 'owned-customer-draft';
const modelReply = '你好，请提供订单编号。我们会按审核过的政策核对。';
const privateMarker = 'OWNED_INTERNAL_MUST_NOT_LEAK_29181';
const siblingMarker = 'OWNED_OTHER_BOT_MUST_NOT_LEAK_76326';
const pendingMarker = 'OWNED_UNPUBLISHED_MUST_NOT_LEAK_17329';
const sharedTitle = '售后退货验收规范';
const ownTitle = '售后伙伴的专用知识';
const scriptTitle = '退货话术验收';
const pinText = '帮我添加飞书客服快捷按钮';
const feature = 'feishu-customer-service';
const scope = { spaceId: 'personal', scopeRevision: 1 };
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/OPENBOT|GROKBOT|API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|MOONSHOT|KIMI|CLAUDE|CODEX_HOME|NODE_OPTIONS|ELECTRON_RUN_AS_NODE/i.test(name)));
Object.assign(env, {
  HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: mkdir('config'), XDG_DATA_HOME: mkdir('data'),
  XDG_CACHE_HOME: mkdir('cache'), TMPDIR: mkdir('tmp'), PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  OPENBOT_USERDATA: profile, OPENBOT_ACCOUNT_URL: '', OPENBOT_CODEX_HISTORY_SOURCES: '[]',
  OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]',
  OPENBOT_FEISHU_PILOT_PREVIEW: '1', OPENBOT_FEISHU_PILOT_BOT_ID: BOT_A.id,
});
const bots = [BOT_A, BOT_B].map((bot, i) => ({ ...bot, avatar: i ? 'sprout' : 'orbit',
  color: i ? '#308b67' : '#3473da', createdAt: 1700000000000 + i, harness: 'dsh', model,
  messages: [], files: [], skills: [], persona: '', channels: {}, memory: { profile: '', journal: [] },
  toolsEnabled: false, containerEnabled: false, pinnedShortcuts: [], pinnedShortcutsRevision: 0 }));
assert.equal(new Store(profile).save({
  bots, activeId: BOT_A.id, primaryBotId: BOT_A.id, botMode: 'all', view: 'chat',
  configOpen: false, sidebarNavigationMode: 'focused', sidebarViews: ['bots'],
}).ok, true);
const privateWrite = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
privateWrite(path.join(profile, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
const sourceFingerprint = fingerprint(source).sourceSha256;
const report = { ok: false, sourceFingerprint, fixture: 'Isolated source Electron; owned Feishu preview and loopback model, no external customer or formal application.',
  checks: [], screenshots: [], modelRequests: [], transportRequests: [], attempts: [], exits: [], pageErrors: [], unexpectedNetwork: [] };
function save() { privateWrite(path.join(evidence, 'report.json'), report); }
function pass(name, detail = {}) { report.checks.push({ name, ...detail }); console.log('PASS ' + name); save(); }
const server = http.createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.authorization, 'Bearer OWNED_CUSTOMER_LOOPBACK');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      assert(bytes <= 65536);
      chunks.push(chunk);
    }
    const request = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(request.model, model);
    const messages = JSON.stringify(request.messages);
    for (const marker of [privateMarker, siblingMarker, pendingMarker]) assert(!messages.includes(marker), 'unpublished or unauthorized marker in model prompt');
    assert.equal(request.tools, undefined, 'draft runner must not expose send tools');
    report.modelRequests.push({ model: request.model, seesSharedTitle: messages.includes(sharedTitle),
      seesScriptTitle: messages.includes(scriptTitle), seesStyle: messages.includes('简短而清晰'), noRestrictedMarkers: true });
    save();
    if (request.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const choice of [{ index: 0, delta: { role: 'assistant', content: modelReply }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' }]) {
        res.write('data: ' + JSON.stringify({ id: 'owned-draft-result', model, choices: [choice] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'owned-draft-result', model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: modelReply } }] }));
    }
  } catch (error) {
    report.modelError = error.message;
    save();
    res.writeHead(400).end();
  }
});
let app, page, endpoint;
async function installObservation() {
  // Observe requests made to the built-in synthetic transport, not callbacks
  // fabricated at the IPC layer. Native confirmation responses are test-owned.
  await app.evaluate(({ app, dialog, session, BrowserWindow }, options) => {
    const load = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json');
    const state = globalThis.__ownedPilotFx = { requests: [], confirms: [], confirmation: 'cancel', deniedFetch: [] };
    const mod = load('./src/feishu-customer-pilot');
    const make = mod.createFeishuCustomerPilot;
    if (typeof make !== 'function') throw Error('Expected an exported Feishu service factory');
    mod.createFeishuCustomerPilot = function (ports) {
      if (typeof ports.transport?.list !== 'function' || typeof ports.transport?.send !== 'function') throw Error('Preview must inject a transport');
      return make({ ...ports, transport: {
        list: async (input) => {
          state.requests.push({ action: 'list' });
          return ports.transport.list(input);
        },
        send: async (input) => {
          state.requests.push({ action: 'send', anchorId: input.anchorId, operationId: input.operationId, text: input.text });
          return ports.transport.send(input);
        },
      } });
    };
    const baseFetch = globalThis.fetch;
    globalThis.fetch = (value, ...args) => {
      const target = new URL(String(value?.url || value));
      if (target.origin !== options.loopbackOrigin) {
        state.deniedFetch.push(target.origin);
        throw Error('This fixture forbids external fetch');
      }
      return baseFetch(value, ...args);
    };
    const wnd = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/renderer/index.html'));
    wnd.setSize(1440, 940); wnd.show();
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) =>
      callback({ cancel: new URL(details.url).origin !== options.loopbackOrigin }));
    dialog.showMessageBox = async (_window, options) => {
      const confirm = state.confirmation;
      state.confirms.push({ title: options.title, message: options.message, detail: options.detail,
        buttonCount: options.buttons?.length, response: confirm, requestsBefore: state.requests.filter(r => r.action === 'send').length });
      return { response: confirm === 'approve' ? (options.cancelId === 0 ? 1 : 0) : options.cancelId };
    };
  }, { loopbackOrigin: new URL(endpoint).origin });
}
async function launch() {
  app = await _electron.launch({ executablePath: require('electron'), args: [source, '--use-mock-keychain'],
    cwd: home, env, timeout: 45000 });
  app.process().stderr?.on('data', bytes => fs.appendFileSync(path.join(evidence, 'electron-stderr.log'), bytes));
  page = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'isolated native renderer', 30000);
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('request', request => {
    const url = request.url();
    if (/^https?:/.test(url) && new URL(url).origin !== new URL(endpoint).origin) report.unexpectedNetwork.push(new URL(url).origin);
  });
  const runtime = await app.evaluate(({ app }) => ({ pid: process.pid, userData: app.getPath('userData'),
    home: process.env.HOME, packaged: app.isPackaged, appPath: app.getAppPath() }));
  assert.equal(runtime.userData, profile);
  assert.equal(runtime.home, home);
  assert.equal(runtime.appPath, source);
  assert.equal(runtime.packaged, false);
  report.attempts.push(runtime);
  await installObservation();
  await page.locator('#chat-input').waitFor();
  const info = await page.evaluate(() => window.grokbot.info());
  assert.equal(info.runtime.build.sourceSha256, sourceFingerprint);
}
async function observe(confirmation) {
  return app.evaluate(({}, confirmation) => {
    const fx = globalThis.__ownedPilotFx;
    if (confirmation) fx.confirmation = confirmation;
    return { ...fx, sends: fx.requests.filter(item => item.action === 'send') };
  }, confirmation);
}
async function close() {
  if (!app) return;
  const running = app;
  const effect = await observe().catch(() => null);
  if (effect) {
    report.transportRequests.push(...effect.requests);
    report.unexpectedNetwork.push(...effect.deniedFetch);
  }
  app = null;
  const proof = await gracefulClose(running, evidence, { timeoutMs: 35000 });
  assert(proof.graceful);
  assert.equal(proof.exitCode, 0);
  assert.equal(proof.signalCode, null);
  const archive = await waitForProfileArchive({ home: profile, archiveRoot: profile + '.unified-recovery', timeoutMs: 60000 });
  assert.equal(archive.status, 'complete');
  report.exits.push({ pid: proof.pid, exitCode: proof.exitCode, archive: archive.status }); save();
}
const route = (method, request) => page.evaluate(({ method, request }) => window.grokbot[method](request), { method, request });
async function call(method, input = {}) {
  const result = await route(method, { ...scope, ...input });
  assert.equal(result?.ok, true, JSON.stringify(result));
  return result.value || result;
}
const shortcutState = bot => call('listBotShortcuts', { botId: bot.id });
const knowledge = (bot, action, input = {}) => call('botKnowledge', { botId: bot.id, action, ...input });
const customer = (action, input = {}) => call('customerPilot', { botId: BOT_A.id, action, ...input });
const rail = () => page.locator('#bot-right-pane');
const library = () => page.locator('#bot-knowledge-panel');
const pilot = () => page.locator('#ob-customer-pilot');
const pinned = () => rail().locator('#bot-shortcuts .bot-shortcut-open').filter({ hasText: /飞书客服|Feishu customer/i });
const launchTab = () => page.locator('#btn-bot-sessions, #btn-bot-files, #btn-workspace-associations').filter({ visible: true }).first();
async function openRail() {
  if (!await rail().isVisible()) await launchTab().click();
  await rail().waitFor({ state: 'visible' });
}
async function switchBot(bot) {
  const row = page.locator('.bot-item[data-id="' + bot.id + '"]').filter({ visible: true }).first();
  await row.locator('button.bot-select').focus();
  await row.locator('button.bot-select').press('Enter');
  await page.waitForFunction(name => document.querySelector('#bot-header .hd-name')?.textContent.includes(name), bot.name);
  await openRail();
}
async function screenshot(name) {
  await page.screenshot({ path: path.join(screenshots, name + '.png'), animations: 'disabled' });
  report.screenshots.push(name + '.png'); save();
}
async function resizeForNarrowPreview() {
  const appearance = await page.evaluate(() => window.grokbot.setAppearance('dark'));
  assert.equal(appearance.ok, true);
  assert.equal(appearance.effective, 'dark');
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  const main = await app.browserWindow(page);
  await main.evaluate(window => window.setSize(980, 770));
  await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches && innerWidth <= 1000);
}
const selectKnowledge = async () => {
  await openRail();
  await page.locator('#bot-pane-tab-knowledge').click();
  await library().waitFor({ state: 'visible' });
};
async function saveKnowledge(bot, params) {
  const result = await knowledge(bot, 'save', { expectedRevision: 0, source: '仅验收夹具，非业务资料', ...params });
  assert(result.entry?.id && result.entry.revision > 0);
  return result.entry;
}
async function publishFromRail() {
  await library().locator('[data-knowledge-action=new]').click();
  const editor = page.locator('#ob-knowledge-edit');
  await editor.locator('input[name=title]').fill(sharedTitle);
  await editor.locator('textarea[name=body]').fill('客户咨询退货政策时，请先核对订单编号。');
  await editor.locator('input[name=source]').fill('仅验收夹具，非业务资料');
  await editor.locator('select[name=status]').selectOption('published');
  await editor.locator('input[name=external]').check();
  await editor.locator('[data-knowledge-action=save]').click();
  await editor.waitFor({ state: 'hidden' });
}
async function submitChat(text) {
  const composer = page.locator('#chat-input');
  await composer.fill(text);
  await composer.press('Enter');
}
async function openCustomer() {
  await openRail();
  await pinned().click();
  await pilot().waitFor({ state: 'visible' });
}
async function closeCustomer() {
  const dialog = pilot();
  if (await dialog.isVisible()) {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  }
}
async function selectCustomerThread() {
  const row = pilot().locator('[data-customer-conversation]').first();
  await row.waitFor({ state: 'visible' });
  const threadId = await row.getAttribute('data-customer-conversation');
  assert(threadId);
  return threadId;
}

(async () => {
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
    privateWrite(path.join(profile, 'config.json'), {
      apiKey: 'OWNED_CUSTOMER_LOOPBACK', baseUrl: endpoint, model, profiles: [], activeProfileId: '',
    });
    await prepareUnifiedProfile({ home: profile, archiveRoot: profile + '.unified-recovery', upgradeOwnerStores: true, isBoundaryHeld: () => !app });
    await launch();
    await openRail();
    assert.deepEqual((await shortcutState(BOT_A)).items, []);
    assert.deepEqual((await shortcutState(BOT_B)).items, []);
    assert.equal(await pinned().count(), 0);
    assert.equal(await page.locator('[data-bot-pane-tab="customer"],[data-bot-pane-tab="customer-service"],[data-bot-pane-tab="feishu-customer-service"]').count(), 0);
    assert.equal((await observe()).sends.length, 0);
    pass('Fresh A/B have no channel pin or preset channel tab');

    await selectKnowledge();
    await publishFromRail();
    const own = await saveKnowledge(BOT_A, { library: 'bot', kind: 'knowledge', title: ownTitle,
      body: '售后专属内部培训内容 ' + privateMarker, external: false, status: 'published' });
    await saveKnowledge(BOT_A, { library: 'bot', kind: 'script', title: scriptTitle,
      body: '退货话术：您好，请提供订单编号。', external: true, status: 'published' });
    await saveKnowledge(BOT_A, { library: 'bot', kind: 'knowledge', title: '待审的退货规则',
      body: '退货时不能引用：' + pendingMarker, external: true, status: 'draft' });
    await selectKnowledge();
    await library().getByText(sharedTitle, { exact: true }).waitFor({ state: 'visible' });
    await library().locator('input[name=query]').fill('退货');
    await library().locator('[data-knowledge-action=search]').click();
    await library().getByText(sharedTitle, { exact: true }).waitFor({ state: 'visible' });
    await screenshot('knowledge-shared-1440');
    const a = await knowledge(BOT_A, 'list', { query: '退货' });
    assert(a.entries.some(item => item.title === sharedTitle), 'two Chinese characters must match known text');
    assert(a.entries.some(item => item.title === scriptTitle), 'short query finds published script');
    assert(a.entries.every(item => item.id !== own.id || item.library === 'bot'));
    await library().locator('[data-knowledge-view=script]').click();
    await library().locator('[data-knowledge-library=bot]').click();
    await library().getByText(scriptTitle, { exact: true }).waitFor({ state: 'visible' });
    await screenshot('knowledge-scripts-1440');
    await page.locator('#bot-pane-tab-profile').click();
    await page.locator('[data-bot-reply-style]').click();
    const style = page.locator('#ob-bot-reply-style');
    await style.locator('textarea[name=style]').fill('简短而清晰');
    await screenshot('bot-style-separate-1440');
    await style.locator('[data-knowledge-action=style-save]').click();
    await style.waitFor({ state: 'hidden' });
    assert.equal((await knowledge(BOT_A,'list')).style.value, '简短而清晰');
    pass('Shared library, two-character Chinese query, scripts and reply-style entry are separate');

    await switchBot(BOT_B);
    await saveKnowledge(BOT_B, { library: 'bot', kind: 'knowledge', title: '另一个 Bot 的退货知识',
      body: siblingMarker, external: true, status: 'published' });
    const b = await knowledge(BOT_B, 'list');
    assert(b.entries.some(item => item.title === sharedTitle));
    assert(!b.entries.some(item => item.id === own.id || item.title === scriptTitle));
    assert.notEqual(b.style?.value, '简短而清晰');
    const forbidden = await route('customerPilot', { ...scope, action: 'list', botId: BOT_B.id });
    assert.equal(forbidden.ok, false, 'non-owner Bot cannot call pilot directly');
    await selectKnowledge();
    await library().getByText(sharedTitle, { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await library().getByText(ownTitle, { exact: true }).count(), 0);
    pass('Second Bot can read shared knowledge but has separate content, style and channel authority');

    await switchBot(BOT_A);
    await library().getByText(sharedTitle, { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await library().getByText(/知识库操作未完成|Could not update knowledge/).count(), 0);
    await submitChat(pinText);
    await pinned().waitFor({ state: 'visible' });
    assert.equal(await pinned().locator('img').getAttribute('src'),'assets/app-logos/feishu.png');
    const pin = (await shortcutState(BOT_A)).items.find(item => item.kind === 'feature' && item.target === feature);
    assert(pin, 'chat request created the real typed feature pin');
    assert.deepEqual((await shortcutState(BOT_B)).items, []);
    assert.equal((await observe()).sends.length, 0);
    pass('Human request to Bot adds a typed shortcut only to that Bot without sending');
    await openCustomer();
    const mark = pilot().locator('.ob-feishu-mark');
    await mark.waitFor({ state: 'visible' });
    await until(() => mark.evaluate(img => img.complete && img.naturalWidth > 0),'bundled Feishu brand loaded');
    await selectCustomerThread();
    await until(async () => !(await pilot().getAttribute('aria-busy')), 'initial customer thread detail ready');
    await pilot().locator('[data-customer-action=sync]').click();
    const threadId = await selectCustomerThread();
    const detail = await until(async () => {
      const loaded = await customer('detail', { threadId });
      return loaded.messages.length > 0 && loaded;
    }, 'incoming preview messages');
    assert(detail.messages.some(m => m.actor === 'customer'));
    assert(detail.messages.some(m => m.actor === 'human'));
    const duplicateSync = await customer('sync');
    assert.equal(duplicateSync.added, 0, 'refreshing the same preview data must deduplicate');
    assert.equal((await customer('detail', { threadId })).messages.length, detail.messages.length);
    assert.equal((await observe()).sends.length, 0);
    await pilot().locator('[data-customer-action=draft]').click();
    const draft = await until(async () => (await customer('detail', { threadId })).draft, 'saved Bot draft');
    assert.equal(draft.origin,'model');
    assert(draft.sources.some(ref=>ref.title===sharedTitle) && draft.sources.some(ref=>ref.title===scriptTitle));
    const forged = await route('customerPilot', { ...scope, action: 'send', botId: BOT_A.id,
      threadId, draftId: draft.id, expectedRevision: draft.revision - 1, text: draft.text });
    assert.equal(forged.ok, false, 'stale revision must fail before invoking confirmation');
    assert.equal((await observe()).confirms.length, 0);
    assert.equal((await observe()).sends.length, 0, 'drafting itself must not dispatch');
    await pilot().locator('.ob-feishu-sources summary').click();
    await pilot().locator('.ob-feishu-sources').getByText(sharedTitle,{exact:false}).waitFor();
    await screenshot('customer-draft-before-send-1440');
    pass('Customer, imported human reply and Bot draft use the same conversation; zero outbound before approval', { threadId });

    await observe('cancel');
    await pilot().locator('[data-customer-action=send]').click();
    await until(async () => (await observe()).confirms.length === 1, 'human cancellation reached');
    assert.equal((await observe()).sends.length, 0);
    assert((await customer('detail', { threadId })).draft);
    await observe('approve');
    await pilot().locator('[data-customer-action=send]').click();
    const sent = await until(async () => {
      const value = await observe();
      return value.sends.length === 1 ? value : null;
    }, 'one approved send');
    assert.equal(sent.confirms.length, 2);
    assert(sent.confirms.every(row => row.requestsBefore === 0));
    assert.equal(sent.sends[0].anchorId, 'preview-customer-01');
    assert.equal(sent.sends[0].operationId, draft.id);
    assert.equal(sent.sends[0].text, draft.text);
    assert(sent.confirms.every(confirmation => confirmation.detail === draft.text), 'native approval shows exact outbound body');
    const persisted = await until(async () => {
      const result = await customer('detail', { threadId });
      return result.messages.some(message => message.actor === 'bot' && /accept|sent/i.test(message.state)) && result;
    }, 'accepted Bot reply in original customer thread');
    assert(persisted.messages.some(message => message.actor === 'customer'));
    assert(persisted.messages.some(message => message.actor === 'human'));
    assert(!persisted.messages.some(message => /delivered/i.test(message.state)), 'preview response is not delivery evidence');
    await pilot().locator('li[data-customer-actor=bot]').filter({ hasText: draft.text }).waitFor({ state: 'visible' });
    assert.match(await pilot().locator('li[data-customer-actor=bot]').innerText(),/未发到飞书|Not sent to Feishu/);
    await screenshot('customer-reply-original-1440');
    await resizeForNarrowPreview();
    await screenshot('customer-reply-original-dark-980');
    pass('Cancel sends nothing; approval sends once and stores the Bot-origin reply with original actors', { threadId, operationId: sent.sends[0].operationId });
    assert(report.modelRequests.length >= 1 && report.modelRequests.every(request => request.noRestrictedMarkers));
    assert(report.modelRequests.some(request => request.seesSharedTitle && request.seesScriptTitle && request.seesStyle),
      'the real drafting port must use published scoped knowledge, scripts and selected style');
    await closeCustomer();
    await close();
    await launch();
    await openRail();
    assert((await shortcutState(BOT_A)).items.some(item => item.id === pin.id));
    await openCustomer();
    assert.equal(await selectCustomerThread(),threadId);
    await until(async () => !(await pilot().getAttribute('aria-busy')), 'restored customer thread detail ready');
    const reloaded = await customer('detail', { threadId });
    assert.equal(reloaded.messages.length, persisted.messages.length);
    assert.equal((await observe()).sends.length, 0);
    await pilot().locator('[data-customer-action=draft]').click();
    const second = await until(async () => (await customer('detail', { threadId })).draft, 'second draft');
    const originalPolicy = (await knowledge(BOT_A, 'list', {query:'退货'})).entries.find(item => item.title === sharedTitle);
    assert(originalPolicy);
    await knowledge(BOT_A, 'withdraw', {id:originalPolicy.id, expectedRevision:originalPolicy.revision});
    assert(!(await knowledge(BOT_A,'list',{query:'退货'})).entries.some(item => item.id === originalPolicy.id));
    await observe('approve');
    const stalePolicy = await route('customerPilot', { ...scope, botId: BOT_A.id, action:'send', threadId,
      draftId:second.id, expectedRevision:second.revision, text:second.text });
    assert.equal(stalePolicy.ok, false, 'withdrawn source invalidates an existing draft even with approval');
    assert.equal(stalePolicy.code, 'DRAFT_STALE');
    assert.equal((await observe()).sends.length, 0);
    await pilot().locator('[data-customer-action=draft]').click();
    await until(async () => {
      const next = (await customer('detail', { threadId })).draft;
      return next?.id !== second.id && next;
    }, 'new draft after knowledge withdrawal');
    assert.equal(report.modelRequests.at(-1)?.seesSharedTitle, false, 'withdrawn document does not reach new drafts');
    assert.equal(report.modelRequests.at(-1)?.seesScriptTitle, true);
    pass('Withdrawn knowledge invalidates a saved draft; a fresh draft excludes it without dispatch', { threadId });
    await pilot().locator('[data-customer-action=takeover]').click();
    const takenOver = await until(async () => {
      const result = await customer('detail', { threadId });
      return result.thread.status === 'taken_over' && result;
    }, 'takeover persists and prevents a second dispatch');
    assert.equal(takenOver.draft, null);
    assert.equal((await route('customerPilot', { ...scope, botId: BOT_A.id, action: 'draft', threadId })).ok, false);
    assert.equal((await observe()).sends.length, 0);
    pass('Human takeover discards the second draft and blocks later Bot drafting without another send', { threadId });
    await closeCustomer();
    await switchBot(BOT_B);
    assert.equal(await pinned().count(), 0);
    assert.deepEqual((await shortcutState(BOT_B)).items, []);
    await close();
    assert.deepEqual(report.pageErrors, []);
    assert.deepEqual(report.unexpectedNetwork, []);
    assert.equal(report.transportRequests.filter(item => item.action === 'send').length, 1);
    assert.equal(fingerprint(source).sourceSha256, sourceFingerprint);
    pass('Normal restart preserves the exact conversation and Bot A pin, with no replay or Bot B pin', { threadId });
    report.ok = true;
  } catch (error) {
    report.error = error.stack || error.message;
    console.error(error);
    if (page && app) await screenshot('failure').catch(() => {});
    process.exitCode = 1;
  } finally {
    try { await close(); } catch (error) { report.teardownError = error.stack; process.exitCode = 1; }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    save();
  }
})();
