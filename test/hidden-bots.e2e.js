#!/usr/bin/env node
'use strict';
// Actual source Electron, synthetic profile and an owned loopback model only.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { _electron } = require('playwright-core');
const { seed, write, until, sleep, gracefulClose } = require('./org-chart-fixtures');
const { more } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { FILE_NAME: ORGANIZATION_FILE } = require('../src/org-memory-store');
const root = path.resolve(__dirname, '..');
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hidden-evidence-')));
if (fs.existsSync(path.join(output, 'verification.json'))) throw Error('Use a new evidence directory');
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hidden-owned-'));
const home = path.join(owned, 'data'), userHome = path.join(owned, 'user');
const checks = [], errors = [], requests = [], screenshots = [], exits = [], identities = [];
const sourceStart = fingerprint(root);
let app, page, server, failure, releaseModel, originalBots, originalConfig, originalSecrets, afterTaskBots;
const json = file => JSON.parse(fs.readFileSync(file));
const saved = () => json(path.join(home, 'bots.json'));
const record = name => { checks.push(name); console.log('PASS ' + name); };
async function invoke(method, input) { return page.evaluate(({ method, input }) => window.grokbot[method](input), { method, input }); }
async function shot(name) { await page.screenshot({ path: path.join(output, name + '.png') }); screenshots.push(name + '.png'); }
async function list() { return page.locator('#bot-list .bot-item').evaluateAll(items => items.map(item => item.dataset.id)); }
async function choose(id) { await page.locator('#bot-list .bot-item[data-id="' + id + '"] .bot-select').click(); }
async function toggle(id, hidden) {
  await choose(id); await more(page, '#menu-hide-bot');
  await until(() => (saved().hiddenBotIds || []).includes(id) === hidden, 'saved visibility ' + id + '=' + hidden);
  await until(async () => (await list()).includes(id) === (await page.locator('body').getAttribute('data-bot-list-view') === 'hidden' ? hidden : !hidden), 'rendered visibility ' + id);
}
async function hiddenView(hidden) {
  if ((await page.locator('body').getAttribute('data-bot-list-view') === 'hidden') !== hidden) await page.locator('#btn-hidden-bots').click();
  await until(async () => await page.locator('body').getAttribute('data-bot-list-view') === (hidden ? 'hidden' : 'visible'), 'list view');
}
async function launch(label) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_|ELECTRON_RUN_AS_NODE|NODE_OPTIONS)/.test(key) || /(?:API_KEY|TOKEN|SECRET|PASSWORD|BASE_URL)$/.test(key)) delete env[key];
  Object.assign(env, { HOME: userHome, OPENBOT_USERDATA: home, PATH: '/usr/bin:/bin' });
  app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env, timeout: 45000 });
  page = await app.firstWindow(); page.setDefaultTimeout(10000); page.on('pageerror', e => errors.push(e.message));
  await page.locator('#chat-input').waitFor(); await (await app.browserWindow(page)).evaluate(w => w.setSize(1440, 940));
  await until(async () => await page.evaluate(() => Boolean(document.querySelector('#bot-list .bot-item')) && Boolean(document.body.dataset.botListView)), 'Bot directory rendered');
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const identity = await app.evaluate(({ app }) => ({ home: app.getPath('userData'), path: app.getAppPath(), pid: process.pid, packaged: app.isPackaged }));
  assert.equal(identity.home, home); assert.equal(identity.path, root); assert.equal(identity.packaged, false); identities.push({ label, ...identity });
}
async function close(label) {
  if (!app) return;
  const pid = app.process().pid, proof = await gracefulClose(app, output);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }); exits.push({ label, ...proof }); app = null; page = null;
}
async function model() {
  server = http.createServer(async (req, res) => {
    try {
      let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw);
      assert.equal(req.headers.authorization, 'Bearer OWNED_GRAPH_LOOPBACK_KEY'); assert.equal(req.url, '/v1/chat/completions');
      assert(JSON.stringify(body.messages).includes('OWNED_HIDDEN_TASK')); assert(!body.tools?.length);
      requests.push({ model: body.model, tools: body.tools?.length || 0 });
      releaseModel = () => {
        const text = 'OWNED_HIDDEN_TASK_DONE';
        res.writeHead(200, { 'Content-Type': body.stream ? 'text/event-stream' : 'application/json' });
        res.end(body.stream ? 'data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } }) + '\n\ndata: [DONE]\n\n' : JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
      };
    } catch (error) { failure ||= error; res.writeHead(500); res.end('owned fixture rejected request'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
}
(async () => {
  try {
    await model(); fs.mkdirSync(userHome, { recursive: true, mode: 0o700 });
    seed(home, 'http://127.0.0.1:' + server.address().port + '/v1');
    const data = saved(); for (const bot of data.bots) bot.messages = [{ id: 'private_' + bot.id, role: 'user', text: 'OWNED_PRIVATE_CHAT_' + bot.id, ts: 1 }];
    write(path.join(home, 'bots.json'), data); write(path.join(home, 'secrets.json'), {});
    originalBots = data.bots; originalConfig = fs.readFileSync(path.join(home, 'config.json')); originalSecrets = fs.readFileSync(path.join(home, 'secrets.json'));
    await launch('initial'); assert.equal((await list()).length, 21); assert.equal(requests.length, 0);
    await page.locator('#btn-more').click(); assert(await page.locator('#menu-hide-bot').isDisabled()); await page.keyboard.press('Escape');
    record('legacy profile shows every Bot and primary Bot cannot be hidden');
    await choose('verify'); await page.locator('#chat-input').fill('OWNED_HIDDEN_DRAFT');
    await more(page, '#menu-hide-bot'); await until(() => saved().hiddenBotIds?.includes('verify'), 'first hide saved');
    await until(async () => !(await list()).includes('verify'), 'first hide rendered');
    assert.equal(saved().activeId, 'verify'); assert.equal(await page.locator('#chat-input').inputValue(), 'OWNED_HIDDEN_DRAFT');
    assert.equal(saved().bots.length, 21); assert(!fs.existsSync(path.join(home, 'org-workspaces')));
    record('hiding only removes the sidebar row while current conversation and draft remain usable');
    await shot('01-hidden-from-list-light'); await hiddenView(true); assert.deepEqual(await list(), ['verify']);
    await more(page, '#menu-hide-bot'); await until(() => !saved().hiddenBotIds?.includes('verify'), 'restore saved');
    await until(async () => (await list()).length === 0, 'empty hidden space');
    assert.equal(await page.locator('#chat-input').inputValue(), 'OWNED_HIDDEN_DRAFT'); await shot('02-empty-hidden-light');
    await hiddenView(false); assert((await list()).includes('verify'));
    assert(await page.evaluate(() => document.activeElement !== document.body && !!document.activeElement?.getClientRects().length), 'return from empty hidden space retains visible keyboard focus');
    record('hidden space restores a Bot through the same menu and offers an empty-state return');
    await toggle('verify', true); await toggle('build', true);
    const before = saved().bots.map(b => ({ id: b.id, memory: b.memory, messages: b.messages, toolsEnabled: b.toolsEnabled, containerEnabled: b.containerEnabled }));
    assert.deepEqual(before, originalBots.map(b => ({ id: b.id, memory: b.memory, messages: b.messages, toolsEnabled: b.toolsEnabled, containerEnabled: b.containerEnabled })));
    await hiddenView(true); assert.deepEqual((await list()).sort(), ['build', 'verify']);
    await page.emulateMedia({ colorScheme: 'dark' }); await shot('03-hidden-space-dark');
    await (await app.browserWindow(page)).evaluate(w => w.setSize(980, 780)); await shot('04-hidden-compact-dark');
    assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    record('multiple hidden Bots retain their complete identities, history, memory and permissions');
    const task = await invoke('dispatchTask', { botId: 'verify', title: 'OWNED_HIDDEN_TASK', instruction: '只输出本项结果：OWNED_HIDDEN_TASK', mode: 'text' });
    assert.equal(task.ok, true, JSON.stringify(task)); await until(() => releaseModel, 'hidden Bot model started');
    const running = await invoke('listTasks'); assert.equal(running.tasks.find(t => t.id === task.task.id).status, 'running');
    await hiddenView(false); assert(!(await list()).includes('verify')); releaseModel(); releaseModel = null;
    await until(async () => (await invoke('listTasks')).tasks.find(t => t.id === task.task.id)?.status === 'done', 'hidden task completed');
    assert.equal(requests.length, 1); assert(saved().bots.find(b => b.id === 'verify').messages.some(m => String(m.text).includes('OWNED_HIDDEN_TASK_DONE')));
    afterTaskBots = saved().bots.map(b => ({ id: b.id, memory: b.memory, messages: b.messages, toolsEnabled: b.toolsEnabled, containerEnabled: b.containerEnabled }));
    const taskJournal = afterTaskBots.find(b => b.id === 'verify').memory.journal;
    assert.equal(taskJournal.length, 1); assert.equal(taskJournal[0].taskId, task.task.id); assert(taskJournal[0].text.includes('OWNED_HIDDEN_TASK_DONE'));
    assert((await invoke('meetingState')).bots.some(b => b.id === 'verify'));
    record('a hidden Bot still executes an actual task and remains available as a meeting participant');
    const created = await invoke('orgWorkspaceCreate', { name: 'OWNED_HIDDEN_SPACE', leaderBotId: 'devlead', memberBotIds: ['devlead', 'verify'] });
    const space = created.spaces.find(s => s.name === 'OWNED_HIDDEN_SPACE'); assert(space);
    await more(page, '#btn-space-mode'); await page.locator('[data-space-mode-select="' + space.id + '"]').click();
    await until(async () => await page.locator('body').getAttribute('data-bot-mode') === 'space', 'space mode');
    await until(async () => JSON.stringify(await list()) === JSON.stringify(['devlead']), 'space hides only its hidden member');
    await hiddenView(true); assert.deepEqual(await list(), ['verify']); assert(!(await list()).includes('build'));
    await hiddenView(false); await toggle('devlead', true); assert.deepEqual(await list(), []);
    assert.match(await page.locator('#bot-list').innerText(), /隐藏/); assert(!/暂无成员/.test(await page.locator('#bot-list').innerText()));
    assert.deepEqual((await invoke('orgWorkspaceState')).spaces.find(s => s.id === space.id).memberBotIds, ['devlead', 'verify']);
    await shot('05-all-space-members-hidden-dark');
    record('space filtering stays within actual membership and distinguishes hidden members from an empty organization');
    await page.locator('#space-mode-trigger').click(); await page.locator('[data-space-mode-all]').click();
    await more(page, '#btn-jarvis-toggle'); assert.equal(await page.locator('body').getAttribute('data-bot-mode'), 'jarvis');
    assert.equal(await page.locator('#sidebar').isVisible(), false); await more(page, '#btn-jarvis-toggle');
    assert(!(await list()).includes('verify')); assert((await list()).includes('brain'));
    record('Jarvis keeps its primary-only layout and returning preserves hidden preferences');
    await choose('visual'); await page.locator('#chat-input').fill('OWNED_FAILURE_DRAFT');
    await app.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('node:fs'), path = process.getBuiltinModule('node:path');
      const target = path.join(app.getPath('userData'), 'bots.json'), original = fs.renameSync;
      globalThis.__ownedHiddenWriteFailure = { hits: 0, restore: () => { fs.renameSync = original; } };
      fs.renameSync = function(from, to) {
        if (to === target && JSON.parse(fs.readFileSync(from, 'utf8')).hiddenBotIds?.includes('visual')) {
          fs.renameSync = original; globalThis.__ownedHiddenWriteFailure.hits++;
          throw Object.assign(new Error('OWNED_CONTROLLED_VISIBILITY_SAVE_FAILURE'), { code: 'EIO' });
        }
        return original.apply(this, arguments);
      };
    });
    await more(page, '#menu-hide-bot');
    await until(async () => await app.evaluate(() => globalThis.__ownedHiddenWriteFailure.hits === 1), 'controlled write failure actually injected');
    await until(async () => /未|失败|无法|保存|OWNED_CONTROLLED_VISIBILITY_SAVE_FAILURE/.test(await page.locator('#toast').innerText()), 'failed save feedback');
    await until(async () => (await list()).includes('visual'), 'failed hide rolled back');
    assert(!saved().hiddenBotIds.includes('visual')); assert.equal(await page.locator('#chat-input').inputValue(), 'OWNED_FAILURE_DRAFT');
    await toggle('visual', true); record('a controlled failed save restores visibility and preserves the draft; an explicit retry succeeds');
    const hiddenIds = saved().hiddenBotIds.slice().sort(); const organizationBefore = fs.readFileSync(path.join(home, 'org-workspaces', ORGANIZATION_FILE));
    await close('before-restart'); await launch('restored');
    assert.equal(await page.locator('body').getAttribute('data-bot-list-view'), 'visible');
    assert.deepEqual(saved().hiddenBotIds.slice().sort(), hiddenIds); assert(!(await list()).some(id => hiddenIds.includes(id)));
    await hiddenView(true); assert.deepEqual((await list()).sort(), hiddenIds); await shot('06-restored-hidden-light');
    await sleep(600); assert.equal(requests.length, 1);
    assert(fs.readFileSync(path.join(home, 'org-workspaces', ORGANIZATION_FILE)).equals(organizationBefore));
    assert(fs.readFileSync(path.join(home, 'config.json')).equals(originalConfig)); assert(fs.readFileSync(path.join(home, 'secrets.json')).equals(originalSecrets));
    assert.deepEqual(saved().bots.map(b => ({ id: b.id, memory: b.memory, messages: b.messages, toolsEnabled: b.toolsEnabled, containerEnabled: b.containerEnabled })), afterTaskBots);
    for (const bot of saved().bots) { const old = originalBots.find(b => b.id === bot.id); assert.equal(bot.memory.profile, old.memory.profile); assert.deepEqual(bot.messages.slice(0, 1), old.messages); }
    assert.equal(errors.length, 0); assert(!failure); assert.deepEqual(fingerprint(root), sourceStart);
    record('normal restart retains hidden collection and original private data without replaying completed work');
  } catch (error) { failure ||= error; console.error(error.stack); if (page) await shot('failure').catch(() => {}); }
  finally {
    if (releaseModel) { releaseModel(); releaseModel = null; }
    if (app) await app.evaluate(() => { globalThis.__ownedHiddenWriteFailure?.restore(); delete globalThis.__ownedHiddenWriteFailure; }).catch(() => {});
    if (app) try { await close('final'); } catch (error) { failure ||= error; console.error('Normal exit failed; no signals used', error.message); }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (!app) fs.rmSync(owned, { recursive: true, force: true });
    const receipt = { ok: !failure, checks, passed: checks.length, sourceSha256: sourceStart.sourceSha256, inputs: Object.keys(sourceStart.files).length,
      sourceFrozen: JSON.stringify(fingerprint(root)) === JSON.stringify(sourceStart), requests, errors, screenshots, identities, exits,
      ownedProfilesRemoved: !fs.existsSync(owned), paidModelCalls: 0, installedAppTouched: false, failure: failure?.message };
    write(path.join(output, 'verification.json'), receipt); console.log(JSON.stringify({ ok: receipt.ok, passed: checks.length, failure: receipt.failure })); if (failure) process.exitCode = 1;
  }
})();
