'use strict';
// Actual Electron and a held localhost SSE provider. Histories are owned fixtures;
// no user's installation, data, credentials, model service or screen is used.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const { _electron } = require('playwright-core');
const { more, appAction } = require('./ui-helpers');

const { gracefulClose } = require('./org-chart-fixtures');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const { validateConsolidatedCandidate } = require('./consolidation-candidate-helper');
const { fingerprint } = require('../src/build-fingerprint');
const repo = path.resolve(__dirname, '..');
const appPath = process.argv[2] && path.resolve(process.argv[2]);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-history-data-'));
const out = process.env.OPENBOT_HISTORY_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-history-evidence-'));
if (process.env.OPENBOT_HISTORY_EVIDENCE) { assert(path.isAbsolute(out)); fs.mkdirSync(out, { recursive: false, mode: 0o700 }); }
const sourceStart = fingerprint(repo);
const candidateIdentity = appPath ? validateConsolidatedCandidate(appPath, out, repo) : null;
if (appPath) { assert(process.env.OPENBOT_HISTORY_EVIDENCE, 'Packaged run requires a fresh explicit evidence directory'); assert(candidateIdentity, 'Package must pass exact candidate verification'); }
const teardown = [], profileArchives = [];
const sourceSealed = () => assert.deepEqual(fingerprint(repo), sourceStart, 'Product source changed during acceptance');
const candidateSealed = () => { sourceSealed(); if (appPath) assert.deepEqual(validateConsolidatedCandidate(appPath, out, repo), candidateIdentity); };
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-history-env-'));
const isolated = Object.fromEntries(Object.entries({ HOME: 'home', CODEX_HOME: 'codex', XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'share', XDG_CACHE_HOME: 'cache', XDG_STATE_HOME: 'state', CLAUDE_CONFIG_DIR: 'claude', KIMI_HOME: 'kimi', TMPDIR: 'tmp' }).map(([key, dir]) => [key, path.join(isolatedRoot, dir)]));
for (const directory of Object.values(isolated)) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const checks = [], requests = [], externalRequests = [], errors = [], held = [];
let app, page, origin, failure;
const identities = [];

const duplicate = '这两个同文问题应分别跳到自己的位置。';
const literal = '<b id="history-injected">这是问题原文，不应创建 HTML</b> & 保留符号';
const literalAnswer = '<i id="history-answer-injected">这是真实回复中的原文，不应创建 HTML</i>';
function history(prefix, count) {
  return Array.from({ length: count }, (_, index) => {
    const text = prefix === '主脑' && [2, 4, 17, 20].includes(index) ? duplicate
      : prefix === '主脑' && index === 6 ? literal : prefix + '问题 ' + (index + 1) + '：请核对这一步的真实结论。';
    const user = { role: 'user', text, ts: 1700000000000 + index * 2000 };
    // A mixture of legacy missing IDs, ordinary IDs and two duplicate imported
    // IDs makes text/ID-only lookup bugs observable without migrating history.
    if (prefix === '主脑' && [4, 20].includes(index)) user.id = 'imported-duplicate-id';
    else if (index % 3 === 0) user.id = prefix + '-question-' + index;
    return [user, { role: 'bot', text: prefix + '答复 ' + (index + 1) + '\n\n' +
      ('保留材料、结论和后续安排，读完这一段再继续下一项。\n').repeat(5), ts: user.ts + 1000 }];
  }).flat();
}
function makeBot(id, name, avatar, messages) {
  return { id, name, avatar, color: '#5b8cff', model: 'history-' + id, toolsEnabled: false,
    temperature: .7, messages, files: [], skills: [], persona: '', channels: {}, memory: { profile: '', journal: [] },
    // Keep this UI acceptance bounded to its two held replies: prior fixture
    // rounds are already summarized, so completion cannot request a summary.
    summary: { text: '这段自有测试历史已整理为固定摘要。', upTo: messages.length, ts: 1700000100000 } };
}
const initialAlpha = history('主脑', 24);
initialAlpha[13].text = literalAnswer + '\n' + initialAlpha[13].text;
// Task/observation metadata is deliberately present but is not a human question.
initialAlpha.splice(19, 0, { id: 'history-task-result', role: 'bot', kind: 'task', taskId: 'fixture-task',
  text: duplicate, agent: 'fixture', ts: 1700000018500 });
const initialBeta = history('伙伴独立', 12), initialLong = history('长列表',120);
const fixtureBots = [makeBot('history_alpha', 'HarvisBrain', 'orbit', initialAlpha),
  makeBot('history_beta', '资料伙伴', 'pal-sprout', initialBeta),
  makeBot('history_empty', '空白伙伴', 'pal-ink', []),
  makeBot('history_single', '单问伙伴', 'pal-jelly', [{ role: 'user', text: '只有一个问题。' }]),
  makeBot('history_long','长列表伙伴','peek',initialLong)];
const read = () => JSON.parse(fs.readFileSync(path.join(data, 'bots.json'), 'utf8'));
const check = (name, ok, detail) => { assert.ok(ok, name + (detail ? '\n' + JSON.stringify(detail) : '')); checks.push(name); console.log('PASS ' + name); };
async function until(fn, label, timeout = 16000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 60)); }
  throw new Error('Timeout: ' + label);
}
const settle = () => page.waitForTimeout(220);
async function shot(name) { await settle(); await page.screenshot({ path: path.join(out, name + '.png') }); }
async function chunk(response, text) {
  response.fixtureText = (response.fixtureText || '') + text;
  const activeExecutor = await page.evaluate(() => window.grokbot.inspectExecutor('history_alpha'));
  assert.equal(activeExecutor.state.status, 'running');
  const streamId = activeExecutor.state.runId;
  assert.ok(streamId, 'delta fixture uses the actual active owned run');
  await nativeEvent('llm:delta', { streamId, text });
}
function finish(response, text) {
  response.fixtureText = (response.fixtureText || '') + text;
  response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: response.fixtureText }, finish_reason: 'stop' }], usage: { prompt_tokens: 24, completion_tokens: 16, total_tokens: 40 } }));
}
const server = http.createServer(async (request, response) => {
  try {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404); response.end(); return;
    }
    let raw = ''; for await (const part of request) raw += part;
    const body = JSON.parse(raw);
    requests.push({ model: body.model, stream: body.stream === true, messages: body.messages });
    assert.equal(body.model, 'history-history_alpha');
    assert.equal(body.stream, false);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    held.push(response);
  } catch (error) {
    if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { message: error.message } }));
  }
});
async function launch() {
  candidateSealed();
  const env = { ...isolated, OPENBOT_USERDATA: data, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', TZ: process.env.TZ || 'UTC' };
  app = await _electron.launch({ executablePath: appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : require('electron'),
    args: appPath ? [] : [repo], cwd: repo, env, timeout: 45000 });
  page = await app.firstWindow();
  const identity = await app.evaluate(({ app }) => ({ version: app.getVersion(), packaged: app.isPackaged, appPath: app.getAppPath(), userData: app.getPath('userData') }));
  assert.equal(identity.userData, data); assert.equal(identity.packaged, Boolean(appPath));
  assert.equal(identity.appPath, appPath ? path.join(appPath, 'Contents/Resources/app.asar') : repo);
  if (candidateIdentity) assert.equal(identity.version, candidateIdentity.version);
  identities.push(identity);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url()) && !request.url().startsWith(origin + '/')) externalRequests.push(request.url()); });
  await page.waitForSelector('#chat-input');
  // Observe the actual run ID for the bounded native progress-event fixture.
  await page.evaluate(() => { window.__historyStreamIds = []; window.grokbot.onDelta(value => {
    if (value && value.streamId) window.__historyStreamIds.push(value.streamId);
  }); });
  await (await app.browserWindow(page)).evaluate(window => window.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await settle();
}
async function closeApp() {
  if (!app) return;
  const closing = app; app = null; page = null;
  try {
    teardown.push(await gracefulClose(closing, out, { timeoutMs: 60000 }));
    const startedAt = new Date().toISOString();
    try { const result = await waitForProfileArchive({ home: data, archiveRoot: data + '.unified-recovery', timeoutMs: 30000 });
      if (appPath) assert.equal(result.status, 'complete');
      profileArchives.push({ ok: true, home: data, helperAbsent: true, startedAt, finishedAt: new Date().toISOString(), result });
    } catch (error) { profileArchives.push({ ok: false, home: data, startedAt, code: error.code, message: error.message }); throw error; }
  } catch (error) { if (error.quitProof) teardown.push(error.quitProof); throw error; }
}
const rail = () => page.locator('#chat-history-rail button.chat-history-rail-item');
const tick = index => page.locator('#chat-history-rail button.chat-history-rail-item[data-question-index="' + index + '"]');
const question = index => page.locator('#messages .msg.user[data-question-index="' + index + '"]');
const noDirectory = () => page.locator('#chat-history-navigation,#chat-history-toggle,#chat-history-panel,#chat-history-list').count().then(count => count === 0);
const railLabels = () => rail().evaluateAll(items => items.map(item => item.getAttribute('aria-label')).join(' '));
async function jump(index) {
  const item = tick(index);
  await item.scrollIntoViewIfNeeded(); await item.click(); await settle();
  return item;
}
async function railGeometry() {
  return page.evaluate(() => {
    const rail = document.querySelector('#chat-history-rail'), r = rail.getBoundingClientRect();
    const messages = document.querySelector('#messages').getBoundingClientRect();
    const composer = document.querySelector('.chat-input-bar').getBoundingClientRect();
    return { centered: Math.abs((r.top+r.bottom-messages.top-messages.bottom)/2) <= 3,
      bounded: r.top >= messages.top+7 && r.bottom <= messages.bottom-7 && r.bottom <= composer.top,
      scrollable: rail.scrollHeight > rail.clientHeight+1, top:r.top, bottom:r.bottom, height:r.height };
  });
}
async function position(index) {
  return page.locator('#messages').evaluate((box, number) => {
    const target = Array.from(box.querySelectorAll('.msg.user[data-question-index]')).find(element => element.dataset.questionIndex === String(number));
    const rect = box.getBoundingClientRect(), targetRect = target && target.getBoundingClientRect();
    return { top: box.scrollTop, remaining: box.scrollHeight - box.clientHeight - box.scrollTop,
      targetTop: targetRect ? targetRect.top - rect.top : null,
      visible: !!targetRect && targetRect.top >= rect.top - 2 && targetRect.bottom <= rect.bottom + 2 };
  }, index);
}
const samePosition = (before, after) => Math.abs(before.top - after.top) <= 3 && Math.abs(before.targetTop - after.targetTop) <= 3;
const atBottom = () => page.locator('#messages').evaluate(box => box.scrollHeight - box.clientHeight - box.scrollTop <= 3);
async function selectBot(id) {
  const button = page.locator('#bot-list .bot-item[data-id="' + id + '"] .bot-select');
  await button.focus(); await button.press('Enter'); await settle();
}
async function nativeEvent(channel, value) {
  // This is an explicit owned main→preload event fixture, not DOM mutation or
  // a replacement implementation of product navigation/scroll behavior.
  await (await app.browserWindow(page)).evaluate((window, event) => window.webContents.send(event.channel, event.value), { channel, value });
  await settle();
}
async function send(text, requestNumber) {
  await page.fill('#chat-input', text); await page.locator('#btn-send').click();
  await until(() => held.length === requestNumber, 'held local HTTP request ' + requestNumber);
  await chunk(held[requestNumber - 1], 'HISTORY_STREAM_' + requestNumber + ' 已开始。');
  await until(async () => (await page.locator('#messages .streaming').innerText()).includes('HISTORY_STREAM_' + requestNumber), 'visible owned native delta ' + requestNumber);
  await settle();
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ apiKey: 'owned-history-fixture-only', baseUrl: origin + '/v1' }), { mode: 0o600 });
  fs.writeFileSync(path.join(data, 'bots.json'), JSON.stringify({ version: 6, bots: fixtureBots, activeId: 'history_alpha',
    primaryBotId: 'history_alpha', orgMinimal: false, configOpen: false, view: 'chat', showProgress: true,
    showToolDetails: false, shared: { files: [], skills: [] } }));
  fs.writeFileSync(path.join(data,'ui-appearance.json'),JSON.stringify({schema:1,theme:'light',language:'zh-CN'}));
  await launch();
  check('A long conversation starts quietly at its latest message without migrating legacy history',
    await noDirectory() && await atBottom() &&
    await page.locator('#messages').evaluate(box => box.scrollHeight > box.clientHeight * 6) &&
    JSON.stringify(read().bots[0].messages) === JSON.stringify(initialAlpha));

  check('The default quiet rail maps exactly to this Bot’s 24 questions without a second directory',
    await page.locator('#chat-history-rail').isVisible() && await rail().count() === 24 &&
    await rail().evaluateAll(items => items.every((item, index) => item.dataset.questionIndex === String(index))) &&
    await tick(23).getAttribute('aria-current') === 'location' && await noDirectory() &&
    await page.locator('#chat-history-preview').isHidden());

  await shot('00-light-unique-centered-short-rail');
  await tick(9).hover(); await page.locator('#chat-history-preview').waitFor({ state: 'visible' });
  const hoveredPreview = await page.locator('#chat-history-preview').evaluate(element => ({
    question: element.querySelector('strong').innerText, questionText: element.querySelector('strong').textContent,
    answer: element.querySelector('p').innerText, answerText: element.querySelector('p').textContent }));
  const taskExcluded = await page.locator('#chat-history-preview strong.chat-history-preview-question').innerText() === '主脑问题 10：请核对这一步的真实结论。' &&
    (await page.locator('#chat-history-preview p.chat-history-preview-answer').innerText()).includes('主脑答复 10') &&
    !(await page.locator('#chat-history-preview p.chat-history-preview-answer').innerText()).includes(duplicate);
  await shot('00-quiet-rail-preview');
  await tick(6).focus(); await settle();
  const focusedPreview = await page.locator('#chat-history-preview').evaluate(element => ({
    question: element.querySelector('strong').innerText, questionText: element.querySelector('strong').textContent,
    answer: element.querySelector('p').innerText, answerText: element.querySelector('p').textContent }));
  check('Hover and focus preview the matching question and its following actual assistant reply as plain text, excluding task results',
    taskExcluded && await page.locator('#chat-history-preview strong.chat-history-preview-question').innerText() === literal &&
    (await page.locator('#chat-history-preview p.chat-history-preview-answer').innerText()).includes(literalAnswer) &&
    await page.locator('#chat-history-preview #history-injected, #chat-history-preview #history-answer-injected').count() === 0,
    { taskExcluded, hoveredPreview, focusedPreview });

  await tick(2).click(); await settle(); const railFirst = await position(2);
  await tick(17).click(); await settle(); const railSecond = await position(17);
  check('Clicking quiet ticks precisely distinguishes repeated questions through the only navigation entry and updates the active tick',
    railFirst.visible && railSecond.visible && railSecond.top > railFirst.top + 500 &&
    await noDirectory() && await tick(17).getAttribute('aria-current') === 'location' &&
    await tick(2).getAttribute('aria-current') !== 'location');

  await tick(4).focus(); await tick(4).press('Enter'); await settle(); const enteredQuestion = await position(4);
  await tick(20).focus(); await page.locator('#chat-history-preview').waitFor({ state: 'visible' }); await page.keyboard.press('Escape');
  const escapedPreview = await page.locator('#chat-history-preview').isHidden() &&
    await tick(20).evaluate(element => element === document.activeElement);
  await tick(23).focus(); await page.keyboard.press('Tab');
  check('Rail keyboard activation locates its question, Escape dismisses preview, and Tab can leave without a preview focus trap',
    enteredQuestion.visible && await tick(4).getAttribute('aria-current') === 'location' && escapedPreview &&
    await page.locator('#chat-history-preview').evaluate(preview => !preview.contains(document.activeElement)) &&
    !await tick(23).evaluate(element => element === document.activeElement));

  check('There is one ordered question navigation, with no duplicate button or directory DOM',
    await noDirectory() && await rail().count() === 24 &&
    await rail().evaluateAll(items => items.every((item,index) => item.dataset.questionIndex === String(index) && !!item.getAttribute('aria-label'))) &&
    !(await railLabels()).includes('伙伴独立问题'));
  const shortRail = await railGeometry();
  check('A short question rail is naturally centered within the visible message area', shortRail.centered && shortRail.bounded && !shortRail.scrollable, shortRail);

  const legacyFirst = await jump(2), firstPosition = await position(2);
  const legacySecond = await jump(17), secondPosition = await position(17);
  check('Identical legacy question text navigates to two distinct actual message bubbles', firstPosition.visible && secondPosition.visible &&
    secondPosition.top > firstPosition.top + 500 && await question(2).innerText() === duplicate && await question(17).innerText() === duplicate &&
    await legacySecond.getAttribute('aria-current') === 'location' && await legacyFirst.getAttribute('aria-current') !== 'location');

  await jump(4); const importedFirst = await position(4); await jump(20); const importedSecond = await position(20); await jump(6);
  check('Duplicate imported IDs still map accurately and labels render hostile-looking text as plain text',
    importedFirst.visible && importedSecond.visible && importedSecond.top > importedFirst.top + 500 &&
    await question(6).innerText() === literal && await page.locator('#chat-history-rail #history-injected, #messages #history-injected').count() === 0 &&
    await page.locator('#messages .msg.user[data-question-index]').evaluateAll(items => items.every(item => !!item.id) && new Set(items.map(item => item.id)).size === items.length));

  await tick(6).focus(); await page.keyboard.press('Home');
  const firstReached = await tick(0).evaluate(element => document.activeElement === element && element.getBoundingClientRect().top >= element.parentElement.getBoundingClientRect().top);
  await page.keyboard.press('End');
  check('The only rail keyboard entry reaches its first and last questions without scrolling the conversation',
    firstReached && await tick(23).evaluate(element => document.activeElement === element && element.getBoundingClientRect().bottom <= element.parentElement.getBoundingClientRect().bottom) && (await position(6)).visible);
  await page.keyboard.press('Escape');
  check('Escape closes only the preview and retains keyboard focus on the rail', await page.locator('#chat-history-preview').isHidden() && await tick(23).evaluate(element => document.activeElement === element));

  await jump(8); const alphaReading = await position(8); await selectBot('history_beta');
  check('Changing Bot replaces the question index with that Bot’s independent conversation', await rail().count() === 12 &&
    (await railLabels()).includes('伙伴独立问题') &&
    !(await railLabels()).includes(duplicate));
  await jump(4); const betaReading = await position(4); await selectBot('history_alpha');
  const restoredAlpha = await position(8); await selectBot('history_beta');
  check('Each Bot restores its own reading position instead of inheriting another Bot’s scroll', samePosition(alphaReading, restoredAlpha) &&
    samePosition(betaReading, await position(4)));
  await page.click('[data-view="space"]'); await page.click('[data-view="chat"]'); await settle();
  check('Returning from space restores the visible conversation’s reading position', samePosition(betaReading, await position(4)));

  await page.fill('#chat-input', ('Owned unsent draft line\n').repeat(18));
  await page.locator('#composer-expand').click(); await settle();
  const expandedRail = await railGeometry();
  await (await app.browserWindow(page)).evaluate(window => window.setSize(980,800)); await settle();
  const resizedRail = await railGeometry();
  check('Composer expansion and a narrower native window keep the short rail centered and clear of the composer',
    expandedRail.centered && expandedRail.bounded && resizedRail.centered && resizedRail.bounded, {expandedRail,resizedRail});
  await shot('00b-light-short-rail-composer-expanded-980');
  await page.locator('#composer-expand').click(); await page.fill('#chat-input','');
  await (await app.browserWindow(page)).evaluate(window => window.setSize(1440,940)); await settle();

  await selectBot('history_long');
  await (await app.browserWindow(page)).evaluate(window => window.setSize(980,800)); await settle();
  const longRail=await railGeometry();
  check('A long history keeps its rail centered, height-limited and scrollable',longRail.centered&&longRail.bounded&&longRail.scrollable&&await rail().count()===120,longRail);
  await tick(119).focus();await page.keyboard.press('Home');
  const longFirst=await tick(0).evaluate(element=>document.activeElement===element&&element.getBoundingClientRect().top>=element.parentElement.getBoundingClientRect().top);
  await page.keyboard.press('Enter');const longFirstPosition=await position(0);
  await tick(0).focus();await page.keyboard.press('End');
  const longLast=await tick(119).evaluate(element=>document.activeElement===element&&element.getBoundingClientRect().bottom<=element.parentElement.getBoundingClientRect().bottom);
  await page.keyboard.press('Enter');await settle();
  check('Home and End scroll the bounded rail to both ends and activate the original first and last messages',longFirst&&longFirstPosition.visible&&longLast&&(await position(119)).visible);
  await shot('00c-light-bounded-long-rail-980');
  await (await app.browserWindow(page)).evaluate(window=>window.setSize(1440,940));await selectBot('history_beta');await settle();

  await selectBot('history_empty'); const emptyHidden = await noDirectory() && await page.locator('#chat-history-rail').isHidden();
  await selectBot('history_single');
  check('Empty and single-question Bots expose no unnecessary navigation entry', emptyHidden && await noDirectory() && await page.locator('#chat-history-rail').isHidden() &&
    await noDirectory());

  await more(page, '#btn-jarvis-toggle'); await page.locator('#sidebar').waitFor({ state: 'hidden' }); await jump(12);
  check('Jarvis keeps the same question navigation available without restoring the Bot sidebar', await page.locator('#sidebar').isHidden() &&
    await noDirectory() && await page.locator('#chat-history-rail').isVisible() && await rail().count() === 24 &&
    (await position(12)).visible && await page.locator('#bot-header .bot-name-text').innerText() === 'HarvisBrain');
  await shot('01-jarvis-question-navigation');

  await send('HISTORY_STREAM_ONE：在旧问题处主动交办应恢复跟随。', 1);

  check('Sending from an older question adds one current-Bot anchor and resumes following new output',
    await rail().count() === 25 && await question(24).innerText() === 'HISTORY_STREAM_ONE：在旧问题处主动交办应恢复跟随。' && await atBottom());
  await jump(2); const streamingReading = await position(2);
  await chunk(held[0], '\n继续到达的流式内容。'.repeat(25)); await settle();
  check('Owned native delta events cannot pull a reader away from the question they selected', samePosition(streamingReading, await position(2)) && !await atBottom());

  assert.ok(await question(2).evaluate(element => element === document.activeElement), 'navigation focuses its actual destination before a snapshot');
  await nativeEvent('state:changed', read());
  const snapshotPreserved = samePosition(streamingReading, await position(2)) &&
    await question(2).evaluate(element => element === document.activeElement);
  const streamId = await page.evaluate(() => window.__historyStreamIds.at(-1));
  assert.ok(streamId, 'native progress fixture uses the observed active run ID');
  await nativeEvent('llm:status', { streamId, botId: 'history_alpha', status: 'HISTORY_PROGRESS：正在核对这轮资料。' });
  const progressPreserved = samePosition(streamingReading, await position(2)) &&
    (await page.locator('#messages').innerText()).includes('HISTORY_PROGRESS');
  // Jarvis hides the sidebar account menu; use its visible mode control first.
  await more(page,'#btn-jarvis-toggle');await page.locator('#sidebar').waitFor({state:'visible'});
  await appAction(page, '#btn-settings'); await page.click('#set-tab-general');
  await page.locator('#set-show-progress').uncheck(); await page.locator('#set-show-progress').check(); await page.click('#set-close');
  await more(page,'#btn-jarvis-toggle');await page.locator('#sidebar').waitFor({state:'hidden'});
  await page.click('[data-view="space"]'); await page.click('[data-view="chat"]'); await settle();
  check('Native snapshot and progress events plus preference and view redraws preserve a paused reader and snapshot focus',
    snapshotPreserved && progressPreserved && samePosition(streamingReading, await position(2)) &&
    (await page.locator('#messages .streaming').innerText()).includes('继续到达的流式内容'));

  finish(held[0], '\nHISTORY_FINISHED_ONE：这轮已完成。');
  await until(async () => await page.locator('#messages .streaming').count() === 0, 'first response completion'); await settle();
  check('Replacing the streaming bubble with the saved final reply preserves the selected question', samePosition(streamingReading, await position(2)) &&
    (await page.locator('#messages').innerText()).includes('HISTORY_FINISHED_ONE') && !await atBottom());
  await shot('02-finished-while-reading');

  await send('HISTORY_STREAM_TWO：再验证手动滚动与回到最新。', 2);
  const bounds = await page.locator('#messages').boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2); await page.mouse.wheel(0, -620);
  await until(async () => !await atBottom(), 'real wheel leaves latest'); await settle();
  const manualReading = await position(25); await chunk(held[1], '\n手动上滚后继续到达。'.repeat(30)); await settle();
  const afterManual = await position(25);
  check('A real upward wheel gesture pauses automatic following without requiring a question click', Math.abs(manualReading.top - afterManual.top) <= 3 && !await atBottom());

  await page.locator('#chat-history-latest').click(); await settle();
  assert.ok(await atBottom(), 'Latest returns to the actual bottom');
  await chunk(held[1], '\n回到最新后继续跟随。'.repeat(30)); await settle(); const followsTokens = await atBottom();
  finish(held[1], '\nHISTORY_FINISHED_TWO：跟随已恢复。');
  await until(async () => await page.locator('#messages .streaming').count() === 0, 'second response completion'); await settle();
  check('Return to latest resumes following both subsequent tokens and the final saved response', followsTokens && await atBottom());
  await shot('03-latest-restored');

  const after = read();
  assert.deepEqual(after.bots[0].messages.slice(0, initialAlpha.length), initialAlpha, 'legacy messages and their original IDs stay exact');
  assert.deepEqual(after.bots[1].messages, initialBeta, 'other Bot conversation stays exact');
  assert.equal(after.bots[2].messages.length, 0); assert.equal(after.bots[3].messages.length, 1);
  assert.deepEqual(after.bots[4].messages,initialLong);
  await closeApp(); await launch();
  const identity = await app.evaluate(({ app }) => ({ version: app.getVersion(), packaged: app.isPackaged,
    appPath: app.getAppPath(), userData: app.getPath('userData') }));
  check('Cold restart preserves exact histories and new messages without replay, cross-Bot mutation or external requests',
    await rail().count() === 26 && await noDirectory() && requests.length === 2 && requests.every(request => request.model === 'history-history_alpha') &&
    identity.userData === data && !errors.length && !externalRequests.length && await page.locator('#sidebar').isHidden());
  console.log('PASS chat history navigation: ' + checks.length + ' checks\n' + out);
})().catch(async error => {
  failure = { message: error.message, stack: error.stack };
  console.error(error);
  if (page) {
    await page.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {});
    const state = await page.evaluate(() => ({ messagesText: document.querySelector('#messages')?.textContent, toastText: document.querySelector('#toast')?.textContent, active: document.querySelector('#bot-header .bot-name-text')?.textContent,
      view: document.body.dataset.view, duplicateDirectoryPresent: !!document.querySelector('#chat-history-navigation,#chat-history-panel'),
      rail: (() => { const element = document.querySelector('#chat-history-rail'); return element && { hidden: element.hidden, display: getComputedStyle(element).display }; })(),
      preview: (() => { const element = document.querySelector('#chat-history-preview'); return element && { hidden: element.hidden, display: getComputedStyle(element).display, text: element.textContent }; })(),
      focused: { id: document.activeElement?.id, tag: document.activeElement?.tagName, question: document.activeElement?.dataset.questionIndex },
      scroll: (() => { const box = document.querySelector('#messages'); return box && { top: box.scrollTop, height: box.scrollHeight, client: box.clientHeight }; })(),
      questions: Array.from(document.querySelectorAll('#chat-history-rail button')).map(item => ({ index: item.dataset.questionIndex, text: item.textContent, current: item.getAttribute('aria-current') })) })).catch(() => null);
    fs.writeFileSync(path.join(out, 'failure.json'), JSON.stringify({ error: error.stack, checks, errors, externalRequests, requests, state, runtimeTasks: await page.evaluate(() => window.grokbot.listTasks()).catch(() => null) }, null, 2) + '\n');
  }
  process.exitCode = 1;
}).finally(async () => {
  for (const response of held) if (!response.writableEnded) response.end();
  try { await closeApp(); candidateSealed(); } catch (error) { failure ||= { message: error.message, stack: error.stack }; process.exitCode = 1; }
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  try { if (!failure) { assert(profileArchives.length && profileArchives.every(proof => proof.ok && proof.helperAbsent)); fs.rmSync(data, { recursive: true }); fs.rmSync(isolatedRoot, { recursive: true }); } } catch (error) { failure ||= { message: error.message, stack: error.stack }; process.exitCode = 1; }
  fs.writeFileSync(path.join(out, 'chat-history-navigation-verification.json'), JSON.stringify({ ok: !failure, sourceSha256: sourceStart.sourceSha256, candidateIdentity, selectedApp: appPath || null, packaged: Boolean(appPath), checks, identities, normalQuit: teardown, profileArchives, errors, externalRequests, requests: requests.map(request => ({ model: request.model, stream: request.stream })), temporaryProfileRemoved: !fs.existsSync(data), failure, fixture: 'Five isolated Bots with short and bounded long histories; two held localhost JSON requests and bounded native delta events; no paid models, accounts, screens or user files' }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
});
