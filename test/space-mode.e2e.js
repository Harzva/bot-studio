#!/usr/bin/env node
'use strict';

// Real desktop/preload/service/TaskBoard/Harness. Only the model is an owned
// loopback endpoint; no account home or installed/default-data App is opened.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const http = require('node:http'), crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../src/build-fingerprint');
const { write, until, sleep, gracefulClose } = require('./org-chart-fixtures');
const { more, revealInspector } = require('./ui-helpers');

const root = path.resolve(__dirname, '..');
const selectedApp = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const canonical = path.join(os.homedir(), 'Applications', 'OpenBot.app');
if (selectedApp && (!selectedApp.endsWith('.app') || selectedApp === canonical ||
  fs.existsSync(canonical) && fs.realpathSync(selectedApp) === fs.realpathSync(canonical))) throw new Error('Use an owned candidate App, never the canonical App');
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-space-mode-evidence-')));
if (fs.existsSync(path.join(output, 'verification.json'))) throw new Error('Use a fresh evidence directory');
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-space-mode-owned-'));
let home = path.join(owned, 'data');
const userHome = path.join(owned, 'user');
const sourceStart = fingerprint(root);
const harnessFiles = ['test/space-mode.e2e.js', 'test/org-chart-fixtures.js', 'test/ui-helpers.js'];
const harnessHashes = () => Object.fromEntries(harnessFiles.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')]));
const harnessStart = harnessHashes();
const checks = [], screenshots = [], identities = [], teardown = [], errors = [], requests = [], holds = new Map();
let app, page, server, failure, endpoint, spaces;
function record(name) { checks.push({ name, ok: true }); console.log('PASS ' + name); }
function json(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
async function invoke(method, value) {
  return page.evaluate(async ({ method, value }) => {
    try { return await window.grokbot[method](value); }
    catch (error) { return { rejected: true, message: error.message }; }
  }, { method, value });
}
async function screenshot(name) { await sleep(120); await page.screenshot({ path: path.join(output, name + '.png') }); screenshots.push(name + '.png'); }
function seed() {
  const bots = [
    ['brain', 'HarvisBrain', 'dsh', 'orbit', '#54bff3'],
    ['pibot', '设计伙伴', 'pi', 'wink', '#a38af7'],
    ['dshbot', '研发伙伴', 'dsh', 'nook', '#ff953e'],
    ['shared', '评审伙伴', 'pi', 'sprout', '#99cd45'],
    ['remote', '云端伙伴', 'pi', 'pebble', '#ffce48'],
    ['clibot', '本机智能体', 'pi', 'peek', '#49cfd6']
  ].map(([id, name, harness, avatar, color]) => ({ id, name, harness, avatar, color, model: 'owned-space-model', providerId: '',
    persona: 'PERSONA_' + id, temperature: 0.5, executionLocation: id === 'remote' ? 'node' : 'local',
    agent: id === 'clibot' ? { id: 'codex', name: 'Codex', transport: 'cli' } : null,
    toolsEnabled: false, containerEnabled: false, skills: [],
    ...(id === 'remote' ? { tags: Array.from({ length: 24 }, (_, index) => ({ type: 'custom', label: '已有标签' + (index + 1) })) } : {}),
    messages: [{ id: 'global_' + id, role: 'user', text: 'GLOBAL_CHAT_SECRET_' + id, ts: 1 }],
    files: [{ id: 'global_file_' + id, name: 'global-private.txt', content: 'GLOBAL_FILE_SECRET_' + id }],
    memory: { profile: 'GLOBAL_MEMORY_SECRET_' + id, journal: [] }, createdAt: 1 }));
  write(path.join(home, 'bots.json'), { version: 3, bots, primaryBotId: 'brain', activeId: 'brain', orgMinimal: false,
    botMode: 'all', activeSpaceId: '', configOpen: false, showProgress: true, showToolDetails: false, view: 'chat', shared: { skills: [], files: [] } });
  write(path.join(home, 'config.json'), { apiKey: 'OWNED_SPACE_LOOPBACK_KEY', baseUrl: endpoint, model: 'owned-space-model', profiles: [], activeProfileId: '' });
  return bots;
}
async function launch(label) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) ||
    ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
  Object.assign(env, { HOME: userHome, OPENBOT_USERDATA: home, PATH: '/usr/bin:/bin' });
  const executable = selectedApp && path.join(selectedApp, 'Contents/MacOS/OpenBot');
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 35000 });
  page = await app.firstWindow(); page.setDefaultTimeout(10000); page.on('pageerror', error => errors.push(error.message));
  await page.locator('#chat-input').waitFor({ state: 'attached' });
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1420, 960));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), home: app.getPath('userData'), version: app.getVersion(), packaged: app.isPackaged, pid: process.pid }));
  assert.equal(identity.path, selectedApp ? path.join(selectedApp, 'Contents/Resources/app.asar') : root);
  assert.equal(identity.home, home); assert.equal(identity.packaged, Boolean(selectedApp));
  if (selectedApp) {
    assert.equal(identity.version, require('../package.json').version);
    const info = await invoke('info'); assert.equal(info.runtime.build.sourceSha256, sourceStart.sourceSha256);
    identity.sourceSha256 = info.runtime.build.sourceSha256;
  }
  identities.push({ label, ...identity }); await sleep(350);
}
async function close() {
  if (!app) return;
  const closing = app; app = null; page = null;
  try { teardown.push(await gracefulClose(closing, output)); }
  catch (error) { teardown.push(error.quitProof || { graceful: false, error: error.message }); throw error; }
}
async function visibleBots() { return page.locator('#bot-list .bot-item').evaluateAll(nodes => nodes.map(node => node.dataset.id)); }
async function chooseBot(id) { await page.locator('#bot-list .bot-item[data-id="' + id + '"] .bot-select').click(); }
async function chooseSpace(id, initial = false) {
  if (initial) await more(page, '#btn-space-mode');
  else await page.locator('#space-mode-trigger').click();
  await page.locator('[data-space-mode-select="' + id + '"]').click();
  await until(async () => await page.locator('body').getAttribute('data-bot-mode') === 'space' &&
    await page.locator('#org-workspaces-composer-input').isVisible(), 'space mode inline conversation');
}
async function chooseAll() {
  // The space picker owns the transition back to the ordinary Bot list.
  await page.locator('#space-mode-trigger').click();
  await page.locator('[data-space-mode-all]').click();
  await until(async () => await page.locator('body').getAttribute('data-bot-mode') === 'all', 'all Bot mode');
  assert.equal(await page.locator('#org-workspaces-inline').count(), 0, 'leaving space mode must release its inline surface');
  assert.equal(await page.locator('#chat-view').isVisible(), true);
}
async function selectInline(botId, mode, supported = true) {
  if (await page.locator('#org-workspaces-bot').inputValue() !== botId) await page.locator('#org-workspaces-bot').selectOption(botId);
  await page.locator('#org-workspaces-mode-' + mode).click();
  await until(async () => await page.locator('#org-workspaces-composer-input').isVisible() &&
    (await page.locator('#org-workspaces-composer-input').isDisabled()) === !supported, 'scoped composer ready');
}
async function sendInline(text) {
  const before = requests.length;
  await page.locator('#org-workspaces-composer-input').fill(text); await page.locator('#org-workspaces-send').click();
  await until(async () => requests.length > before && await page.locator('#org-workspaces-messages').innerText().then(value => value.includes('RESULT_' + text)), 'scoped reply ' + text);
}
async function listTasks() { const result = await invoke('listTasks'); assert.equal(result.ok, true); return result.tasks; }
async function taskStatus(id, status) { return until(async () => (await listTasks()).find(task => task.id === id)?.status === status, 'task ' + id + ' ' + status); }

(async () => {
  try {
    server = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), prompt = (body.messages || []).map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n');
      const entry = { method: req.method, path: req.url, model: body.model, stream: body.stream === true, prompt,
        tools: Array.isArray(body.tools) ? body.tools.length : 0, finished: false, closed: false };
      requests.push(entry); res.on('close', () => { entry.closed = true; });
      const marker = (prompt.match(/(?:INSTANCE|SCOPED)_[A-Z0-9_]+/g) || []).at(-1) || 'OWNED';
      const finish = () => {
        if (res.destroyed || entry.finished) return;
        entry.finished = true;
        const text = 'RESULT_' + marker;
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] }) + '\n\n');
          res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 7, total_tokens: 15 } }) + '\n\n');
          res.end('data: [DONE]\n\n');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 7, total_tokens: 15 } }));
        }
      };
      if (marker.startsWith('INSTANCE_') || marker.startsWith('SCOPED_LATE_')) holds.set(marker, { finish, entry }); else finish();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
    const bots = seed();
    await launch('empty-spaces');
    assert.deepEqual((await visibleBots()).sort(), bots.map(bot => bot.id).sort());
    assert.equal(fs.existsSync(path.join(home, 'org-workspaces')), false, 'ordinary startup must not initialize organization storage');
    record('all mode starts from the complete Bot directory without creating a model request');
    await screenshot('00-all-bots');
    await more(page, '#btn-jarvis-toggle');
    assert.deepEqual(await visibleBots(), ['brain']);
    assert.equal(await page.locator('body').getAttribute('data-bot-mode'), 'jarvis');
    assert.equal(fs.existsSync(path.join(home, 'org-workspaces')), false, 'Jarvis navigation must not initialize organization storage');
    record('Jarvis mode renders only the persistent primary Bot without opening organization storage');
    await screenshot('00-jarvis');

    // Spaces are created through the actual desktop-owner bridge, not by
    // constructing a renderer-only membership or inserting a display label.
    const a = await invoke('orgWorkspaceCreate', { name: '设计空间', leaderBotId: 'pibot', memberBotIds: ['pibot', 'shared'] });
    assert(!a.rejected, a.message); const spaceA = a.spaces.at(-1);
    const b = await invoke('orgWorkspaceCreate', { name: '研发空间', leaderBotId: 'dshbot', memberBotIds: ['dshbot', 'shared', 'remote', 'clibot'] });
    assert(!b.rejected, b.message); const spaceB = b.spaces.at(-1); spaces = { a: spaceA.id, b: spaceB.id };

    await more(page, '#btn-space-mode'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Escape');
    assert.equal(await page.locator('#space-mode-menu').isVisible(), false);
    assert.equal(await page.locator('#btn-more').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-more');
    await chooseSpace(spaces.a, true);
    const modeToast = page.locator('#toast');
    assert.equal(await modeToast.isVisible() && /贾维斯模式/.test(await modeToast.innerText()), false,
      'space entry must clear the previous mode toast without waiting for its timeout');
    record('entering space mode clears the previous Jarvis toast immediately');
    await page.locator('#space-mode-trigger').click(); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Escape');
    assert.equal(await page.locator('#space-mode-menu').isVisible(), false);
    assert.equal(await page.locator('#space-mode-trigger').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'space-mode-trigger');
    record('Escape returns mode-picker focus to its actual more or badge trigger and clears expanded');
    assert.deepEqual((await visibleBots()).sort(), ['pibot', 'shared']);
    assert.equal(await page.locator('#org-workspaces-bot').inputValue(), 'pibot');
    assert.equal(await page.locator('#chat-view').isVisible(), false);
    assert.equal(await page.locator('[data-view="space"]').isVisible(), false);
    assert.equal(await page.locator('#header-bot-switcher').count(), 0);
    assert.doesNotMatch(await page.locator('#org-workspaces-inline').innerText(), /GLOBAL_CHAT_SECRET|GLOBAL_MEMORY_SECRET|GLOBAL_FILE_SECRET/);
    await screenshot('01-space-design-light');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#org-workspaces-inline').isVisible(), true);
    assert.equal(await page.locator('#org-workspaces-composer-input').isVisible(), true);
    await page.emulateMedia({ colorScheme: 'dark' }); await screenshot('01-space-design-dark');
    await (await app.browserWindow(page)).evaluate(win => win.setSize(1040, 760));
    await screenshot('01-space-design-compact');
    await (await app.browserWindow(page)).evaluate(win => win.setSize(1420, 960));
    await page.emulateMedia({ colorScheme: 'light' });
    record('space mode selects its leader, projects actual members and hides the global chat/files/peer strip');

    await sendInline('SCOPED_A_GROUP');
    await selectInline('shared', 'private');
    await sendInline('SCOPED_A_PRIVATE');
    const privateRequest = requests.at(-1);
    assert.doesNotMatch(privateRequest.prompt, /GLOBAL_CHAT_SECRET|GLOBAL_MEMORY_SECRET|GLOBAL_FILE_SECRET|SCOPED_A_GROUP/);
    await page.locator('#org-workspaces-composer-input').fill('DRAFT_A_SHARED_PRIVATE');
    await chooseSpace(spaces.b);
    assert.deepEqual((await visibleBots()).sort(), ['clibot', 'dshbot', 'remote', 'shared']);
    await selectInline('shared', 'private');
    assert.doesNotMatch(await page.locator('#org-workspaces-messages').innerText(), /SCOPED_A_PRIVATE/);
    await sendInline('SCOPED_B_PRIVATE');
    assert.doesNotMatch(requests.at(-1).prompt, /SCOPED_A_PRIVATE|GLOBAL_CHAT_SECRET|GLOBAL_MEMORY_SECRET|GLOBAL_FILE_SECRET/);
    await page.locator('#org-workspaces-composer-input').fill('DRAFT_B_SHARED_PRIVATE');
    await chooseSpace(spaces.a); await selectInline('shared', 'private');
    assert.equal(await page.locator('#org-workspaces-composer-input').inputValue(), 'DRAFT_A_SHARED_PRIVATE');
    assert.match(await page.locator('#org-workspaces-messages').innerText(), /SCOPED_A_PRIVATE/);
    assert.doesNotMatch(await page.locator('#org-workspaces-messages').innerText(), /SCOPED_B_PRIVATE/);
    record('same Bot identity keeps independent space histories, contexts and unsent drafts');

    await more(page, '#btn-org-chart');
    await page.locator('#org-chart-view').waitFor({ state: 'visible' });
    await page.locator('#org-workspaces-close').click();
    await page.locator('#org-workspaces-inline').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#org-workspaces-composer-input').inputValue(), 'DRAFT_A_SHARED_PRIVATE');
    assert.equal(await page.locator('#org-workspaces-composer-input').count(), 1);
    record('opening and closing the organization graph restores the one inline composer and its draft');

    await selectInline('shared', 'group');
    assert.match(await page.locator('#org-workspaces-messages').innerText(), /SCOPED_A_GROUP/);
    assert.doesNotMatch(await page.locator('#org-workspaces-messages').innerText(), /SCOPED_A_PRIVATE/);
    await selectInline('shared', 'private');
    assert.equal(await page.locator('#org-workspaces-composer-input').inputValue(), 'DRAFT_A_SHARED_PRIVATE');
    await page.locator('#org-workspaces-composer-input').fill('SCOPED_LATE_A'); await page.locator('#org-workspaces-send').click();
    await until(() => holds.has('SCOPED_LATE_A'), 'late A scope model entered');
    await chooseSpace(spaces.b); await selectInline('shared', 'private');
    holds.get('SCOPED_LATE_A').finish();
    await until(async () => (await invoke('orgWorkspaceView', { spaceId: spaces.a, botId: 'shared', mode: 'private' })).messages?.some(message => message.text === 'RESULT_SCOPED_LATE_A'), 'late result written to original scope');
    assert.doesNotMatch(await page.locator('#org-workspaces-messages').innerText(), /SCOPED_LATE_A/);
    assert.equal(await page.locator('#org-workspaces-composer-input').inputValue(), 'DRAFT_B_SHARED_PRIVATE');
    record('inline group/private scopes and a late cross-space result retain their captured destinations');

    await chooseSpace(spaces.b); await selectInline('remote', 'private', false);
    assert.equal(await page.locator('#org-workspaces-composer-input').isDisabled(), true);
    assert.match(await page.locator('#org-workspaces-unsupported').innerText(), /远端|节点/);
    await selectInline('clibot', 'private', false);
    assert.equal(await page.locator('#org-workspaces-composer-input').isDisabled(), true);
    assert.match(await page.locator('#org-workspaces-unsupported').innerText(), /CLI|智能体/);
    record('unimplemented remote and CLI scoped paths remain unavailable without a global/API fallback');

    await page.locator('#btn-organize').click(); await page.locator('[data-org-tab="bots"]').click();
    await screenshot('01-space-member-join-controls');
    await page.locator('[data-space-add-member="pibot"]').click();
    await until(async () => (await visibleBots()).includes('pibot'), 'actual member addition projected in the sidebar');
    await page.locator('#org-close').click();
    assert.deepEqual((await visibleBots()).sort(), ['clibot', 'dshbot', 'pibot', 'remote', 'shared']);
    await selectInline('pibot', 'private');
    assert.doesNotMatch(await page.locator('#org-workspaces-messages').innerText(), /SCOPED_A_GROUP|SCOPED_B_PRIVATE/);
    const spaceTags = await page.locator('#bot-list .bot-item[data-id="pibot"] [data-tag-type="space"]').allTextContents();
    assert.deepEqual(spaceTags.sort(), ['研发空间', '设计空间'].sort());
    record('joining through the actual space-owner UI updates membership and derives both space tags on one Bot');

    await chooseAll(); await chooseBot('pibot');
    await revealInspector(page, '#cfg-tag-type');
    await page.locator('#cfg-tag-type').selectOption('style'); await page.locator('#cfg-tag-label').fill('严谨');
    await screenshot('01-advanced-typed-tags');
    await page.locator('#cfg-tag-add').click();
    await until(() => json(path.join(home, 'bots.json')).bots.find(bot => bot.id === 'pibot')?.tags?.some(tag => tag.type === 'style' && tag.label === '严谨'), 'typed tag persisted');
    assert.equal(await page.locator('#cfg-tag-label').inputValue(), '');
    assert.equal(await page.locator('#cfg-tag-type').inputValue(), 'style');
    assert.equal(await page.locator('#cfg-tag-type option[value="space"]').count(), 0);
    record('Advanced settings save typed tags without offering a forged space authority');

    const storedTags = botId => json(path.join(home, 'bots.json')).bots.find(bot => bot.id === botId)?.tags || [];
    await page.locator('#cfg-tag-type').selectOption('skill'); await page.locator('#cfg-tag-label').fill('PENDING_PI_TAG_DRAFT');
    await page.locator('#cfg-tags [data-tag-remove="0"]').click(); await until(() => storedTags('pibot').length === 0, 'saved tag deletion');
    assert.equal(await page.locator('#cfg-tag-label').inputValue(), 'PENDING_PI_TAG_DRAFT');
    assert.equal(await page.locator('#cfg-tag-type').inputValue(), 'skill');
    await chooseBot('dshbot'); await revealInspector(page, '#cfg-tag-type');
    assert.equal(await page.locator('#cfg-tag-label').inputValue(), '');
    await page.locator('#cfg-tag-type').selectOption('custom'); await page.locator('#cfg-tag-label').fill('PENDING_DSH_TAG_DRAFT');
    await chooseBot('pibot');
    assert.equal(await page.locator('#cfg-tag-label').inputValue(), 'PENDING_PI_TAG_DRAFT');
    assert.equal(await page.locator('#cfg-tag-type').inputValue(), 'skill');
    await chooseBot('dshbot');
    assert.equal(await page.locator('#cfg-tag-label').inputValue(), 'PENDING_DSH_TAG_DRAFT');
    assert.equal(await page.locator('#cfg-tag-type').inputValue(), 'custom');
    await sleep(400);
    assert.doesNotMatch(fs.readFileSync(path.join(home, 'bots.json'), 'utf8'), /PENDING_PI_TAG_DRAFT|PENDING_DSH_TAG_DRAFT/);
    record('unsent tag text and type survive saved-tag deletion and Bot switching without persistence or crossing Bots');

    await chooseBot('pibot'); await page.locator('#cfg-tag-label').fill('协同测试'); await page.locator('#cfg-tag-add').click();
    await until(() => storedTags('pibot').length === 1, 'successful draft add');
    assert.equal(await page.locator('#cfg-tag-label').inputValue(), ''); assert.equal(await page.locator('#cfg-tag-type').inputValue(), 'skill');
    await page.locator('#cfg-tag-label').fill('协同测试'); await page.locator('#cfg-tag-add').click();
    assert.equal(await page.locator('#cfg-tag-label').inputValue(), '协同测试'); assert.equal(await page.locator('#cfg-tag-type').inputValue(), 'skill');
    assert.equal(await page.locator('#cfg-tag-label').getAttribute('aria-invalid'), 'true');
    assert.match(await page.locator('#inspector-tags [role="status"]').innerText(), /已存在/);
    await sleep(400); assert.equal(storedTags('pibot').length, 1);
    await page.locator('#cfg-tag-label').fill('修改后清除错误');
    assert.notEqual(await page.locator('#cfg-tag-label').getAttribute('aria-invalid'), 'true');
    assert.equal(await page.locator('#inspector-tags [role="status"]').isVisible(), false);
    await chooseBot('remote'); await revealInspector(page, '#cfg-tag-type');
    const fullTags = storedTags('remote'); assert.equal(fullTags.length, 24);
    await page.locator('#cfg-tag-type').selectOption('skill'); await page.locator('#cfg-tag-label').fill('容量恢复后添加');
    await page.locator('#cfg-tag-add').click();
    assert.equal(await page.locator('#cfg-tag-label').inputValue(), '容量恢复后添加'); assert.equal(await page.locator('#cfg-tag-type').inputValue(), 'skill');
    assert.equal(await page.locator('#cfg-tag-label').getAttribute('aria-invalid'), 'true');
    assert.match(await page.locator('#inspector-tags [role="status"]').innerText(), /24/);
    await sleep(400); assert.deepEqual(storedTags('remote'), fullTags);
    await page.locator('#cfg-tags [data-tag-remove="0"]').click(); await until(() => storedTags('remote').length === 23, 'tag capacity released');
    assert.equal(await page.locator('#cfg-tag-label').inputValue(), '容量恢复后添加'); assert.equal(await page.locator('#cfg-tag-type').inputValue(), 'skill');
    await page.locator('#cfg-tag-add').click(); await until(() => storedTags('remote').some(tag => tag.label === '容量恢复后添加'), 'tag add after capacity release');
    assert.equal(storedTags('remote').length, 24); assert.equal(await page.locator('#cfg-tag-label').inputValue(), '');
    assert.equal(await page.locator('#cfg-tag-type').inputValue(), 'skill'); assert.equal(await page.locator('#inspector-tags [role="status"]').isVisible(), false);
    record('duplicate and full tag lists retain rejected drafts with feedback; only successful additions clear text');

    // The main-process dispatch path creates the real task instances. A model
    // request is held until both instances have entered the loopback handler.
    for (const [botId, engine] of [['pibot', 'PI'], ['dshbot', 'DSH']]) {
      await chooseBot(botId);
      if (await page.locator('#cfg-name').isVisible()) await more(page, '#toggle-config');
      const beforeBotIds = (await invoke('loadState')).bots.map(bot => bot.id);
      const aMarker = 'INSTANCE_' + engine + '_ALPHA', bMarker = 'INSTANCE_' + engine + '_BETA';
      const aTask = await invoke('dispatchTask', { botId, title: aMarker, instruction: '只交付本项文字结果：' + aMarker });
      const bTask = await invoke('dispatchTask', { botId, title: bMarker, instruction: '只交付本项文字结果：' + bMarker });
      assert.equal(aTask.ok, true, JSON.stringify(aTask)); assert.equal(bTask.ok, true, JSON.stringify(bTask));
      await until(() => holds.has(aMarker) && holds.has(bMarker), 'both actual ' + engine + ' model requests in flight', 30000);
      await taskStatus(aTask.task.id, 'running'); await taskStatus(bTask.task.id, 'running');
      assert.equal(holds.get(aMarker).entry.finished, false); assert.equal(holds.get(bMarker).entry.finished, false);
      assert.equal(holds.get(aMarker).entry.tools, 0); assert.equal(holds.get(bMarker).entry.tools, 0);
      assert.doesNotMatch(holds.get(aMarker).entry.prompt, new RegExp(bMarker));
      assert.doesNotMatch(holds.get(bMarker).entry.prompt, new RegExp(aMarker));
      await until(async () => await page.locator('#task-strip').innerText().then(text => /2\s*个任务进行中/.test(text)), 'aggregate two-task progress');
      assert.equal(await page.locator('#task-strip .task-item').count(), 1);
      assert.deepEqual((await invoke('loadState')).bots.map(bot => bot.id), beforeBotIds);
      await screenshot('02-two-' + engine.toLowerCase() + '-instances');
      await page.locator('[data-task-expand-bot="' + botId + '"]').click();
      await page.locator('[data-task-cancel-drawer="' + aTask.task.id + '"]').click();
      await taskStatus(aTask.task.id, 'canceled'); await taskStatus(bTask.task.id, 'running');
      holds.get(aMarker).finish(); holds.get(bMarker).finish();
      await taskStatus(bTask.task.id, 'done');
      const completed = (await listTasks()).find(task => task.id === bTask.task.id);
      assert.equal(completed.instanceId, completed.id);
      assert.match(completed.preview || '', new RegExp('RESULT_' + bMarker));
      assert.equal((await listTasks()).find(task => task.id === aTask.task.id).status, 'canceled');
      await page.locator('#org-close').click();
      record(engine + ' same-Bot tasks overlap in the real main runner, aggregate once and cancel independently');
    }

    await chooseSpace(spaces.b, true); await selectInline('shared', 'private');
    for (const invalidSpaceId of ['', 'missing_mounted_space']) {
      await page.evaluate(spaceId => window.OpenBotOrgWorkspaces.mountInline({ host: document.getElementById('chat-panel'),
        spaceId, botId: '', requireSpace: true }), invalidSpaceId);
      await until(async () => await page.locator('.org-workspaces-inline-empty').isVisible(), 'mounted invalid scope clears its pane');
      assert.equal(await page.locator('#org-workspaces-composer-input').count(), 0);
      assert.doesNotMatch(await page.locator('#org-workspaces-inline').innerText(), /SCOPED_B_PRIVATE|SCOPED_LATE_A/);
      await chooseSpace(spaces.b); await selectInline('shared', 'private');
    }
    record('changing an already-mounted controller to an empty/missing scope clears the previous conversation');
    await close(); const countBeforeRestart = requests.length;
    await launch('restore-space');
    await page.locator('#org-workspaces-composer-input').waitFor({ state: 'visible' });
    assert.equal(await page.locator('body').getAttribute('data-bot-mode'), 'space');
    assert.equal((await page.evaluate(() => window.OpenBotOrgWorkspaces.getSelection())).spaceId, spaces.b);
    assert.equal((await page.evaluate(() => window.OpenBotOrgWorkspaces.getSelection())).botId, 'shared');
    assert.deepEqual((await visibleBots()).sort(), ['clibot', 'dshbot', 'pibot', 'remote', 'shared']);
    assert.equal(requests.length, countBeforeRestart);
    record('normal restart restores space selection and does not replay completed/canceled tasks');
    await close();

    // Durable recovery input is explicit synthetic unfinished state. We do
    // not kill Electron or silently rerun a task to simulate a crash.
    const tasksFile = path.join(home, 'tasks.json'), savedTasks = json(tasksFile);
    const template = savedTasks.tasks.find(task => task.transport === 'api');
    for (const status of ['running', 'queued']) savedTasks.tasks.push({ ...template, id: 'recover_' + status, instanceId: 'recover_' + status,
      runId: 'recover_' + status, status, output: '', error: '', taskResultSaved: false, resultPending: false, endedAt: 0 });
    write(tasksFile, savedTasks);
    const saved = json(path.join(home, 'bots.json')); saved.botMode = 'space'; saved.activeSpaceId = 'missing_space'; write(path.join(home, 'bots.json'), saved);
    await launch('invalid-space-recovery');
    await until(async () => (await visibleBots()).length === 0 && await page.locator('.org-workspaces-inline-empty').isVisible(), 'invalid space empty state');
    assert.equal(await page.locator('#chat-view').isVisible(), false);
    assert.equal(await page.locator('#org-workspaces-composer-input').count(), 0);
    assert.equal(requests.length, countBeforeRestart);
    const restoredTasks = await listTasks();
    assert.equal(restoredTasks.find(task => task.id === 'recover_running').status, 'interrupted');
    assert.equal(restoredTasks.find(task => task.id === 'recover_queued').status, 'interrupted');
    await screenshot('03-invalid-space-empty');
    record('invalid space stays empty; seeded unfinished instances become interrupted without model replay');
    await chooseAll();
    assert.deepEqual((await visibleBots()).sort(), bots.map(bot => bot.id).sort());
    record('the missing-space empty state provides a usable explicit return to all Bots');
    await close();
    home = path.join(owned, 'empty-space-data'); seed();
    const empty = json(path.join(home, 'bots.json')); empty.botMode = 'space'; write(path.join(home, 'bots.json'), empty);
    await launch('no-spaces');
    await until(async () => await page.locator('.org-workspaces-inline-empty').isVisible(), 'zero-space empty state');
    assert.deepEqual(await visibleBots(), []);
    assert.match(await page.locator('.org-workspaces-inline-empty').innerText(), /还没有可用空间/);
    assert.equal(await page.locator('#chat-view').isVisible(), false);
    assert.equal(requests.length, countBeforeRestart);
    await screenshot('04-zero-spaces-empty');
    record('a fresh space-mode installation with no spaces shows an empty scoped surface instead of every Bot');
    // Queue a real read behind a fixture gate to exercise a user closing the
    // picker while its asynchronous refresh is outstanding. No organization
    // response or permission decision is fabricated.
    await page.evaluate(() => {
      const api = window.OpenBotOrgWorkspaces, original = api.refresh;
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      const fixture = { original, release, promise: null };
      window.__spaceE2EReadDelivery = fixture;
      api.refresh = function(...args) {
        fixture.promise = gate.then(() => original.apply(this, args));
        return fixture.promise;
      };
    });
    await page.locator('#space-mode-trigger').click();
    await until(async () => await page.locator('#space-mode-menu').isVisible(), 'picker visible during delayed read delivery');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#space-mode-menu').isVisible(), false);
    await page.evaluate(async () => {
      const fixture = window.__spaceE2EReadDelivery;
      fixture.release(); await fixture.promise; await new Promise(resolve => setTimeout(resolve, 30));
      window.OpenBotOrgWorkspaces.refresh = fixture.original; delete window.__spaceE2EReadDelivery;
    });
    assert.equal(await page.locator('#space-mode-menu').isVisible(), false, 'a dismissed picker must ignore an old read completion');
    record('dismissing the picker during a real asynchronous read prevents late reopening and focus theft');
    await chooseAll();
    assert.deepEqual((await visibleBots()).sort(), bots.map(bot => bot.id).sort());
    record('the zero-space empty state provides a usable explicit return to all Bots');
    assert.deepEqual(errors, []);
    record('renderer emitted no unexpected page errors');
  } catch (error) {
    failure = error; console.error(error.stack);
    if (page) {
      try { await screenshot('failure'); } catch (_) {}
      try {
        const diagnostic = await page.evaluate(() => ({ mode: document.body.dataset.botMode,
          selection: window.OpenBotOrgWorkspaces?.getSelection(),
          elements: ['workspace', 'chat-panel', 'chat-view', 'org-workspaces-inline', 'org-workspaces-main', 'bot-header'].map(id => {
            const node = document.getElementById(id), style = node && getComputedStyle(node), box = node && node.getBoundingClientRect();
            return { id, exists: !!node, hidden: node?.hidden, className: node?.className, display: style?.display,
              visibility: style?.visibility, width: box?.width, height: box?.height };
          }), inlineEmptyCount: document.querySelectorAll('.org-workspaces-inline-empty').length,
          sidebarBotIds: [...document.querySelectorAll('#bot-list .bot-item')].map(node => node.dataset.id) }));
        write(path.join(output, 'failure-dom.json'), diagnostic);
      } catch (_) {}
    }
  }
  finally {
    try { await close(); } catch (error) { failure ||= error; console.error(error.stack); }
    for (const hold of holds.values()) hold.finish();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    const sourceEnd = fingerprint(root), harnessEnd = harnessHashes();
    const sourceStable = sourceStart.sourceSha256 === sourceEnd.sourceSha256;
    const harnessStable = JSON.stringify(harnessStart) === JSON.stringify(harnessEnd);
    if (!sourceStable || !harnessStable) failure ||= new Error('Implementation or harness changed during this run; rerun on frozen input');
    const receipt = { ok: !failure, source: { start: sourceStart.sourceSha256, end: sourceEnd.sourceSha256, stable: sourceStable },
      harness: { start: harnessStart, end: harnessEnd, stable: harnessStable }, selectedApp, checks, screenshots, identities, teardown,
      requests: requests.map(({ prompt, ...entry }) => ({ ...entry, promptSha256: crypto.createHash('sha256').update(prompt).digest('hex') })),
      errors, spaces, failure: failure && { message: failure.message, stack: failure.stack }, ownedHome: owned };
    write(path.join(output, 'verification.json'), receipt);
    console.log(JSON.stringify({ ok: receipt.ok, checks: checks.length, output, requests: requests.length, sourceStable, harnessStable }));
    if (failure) process.exitCode = 1;
  }
})();
