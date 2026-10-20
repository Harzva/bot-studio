#!/usr/bin/env node
'use strict';
// Actual task dispatch, approvals, queue, cancellation and renderer snapshots.
// All providers and credentials below are owned loopback fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { appAction } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const root = path.resolve(__dirname, '..'), pkg = require('../package.json');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-interactions-evidence-')));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-interactions-owned-')), data = path.join(owned, 'userdata');
const ids = { brain: 'interact_brain', alpha: 'interact_alpha', beta: 'interact_beta' };
const names = { brain: '协作主脑', alpha: '分析伙伴', beta: '校验伙伴' };
const tokens = { brain: 'OWNED_INTERACTIONS_BRAIN', alpha: 'OWNED_INTERACTIONS_ALPHA', beta: 'OWNED_INTERACTIONS_BETA' };
const checks = [], requests = [], errors = [], externalRequests = [], screenshots = [], snapshots = [];
const gates = new Map();
let app, page, origin, failure, identity;
fs.mkdirSync(output, { recursive: true }); fs.mkdirSync(data, { recursive: true, mode: 0o700 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, duration = 18000) {
  const end = Date.now() + duration;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(45); }
  throw Error('Timeout: ' + label);
}
const check = (name, pass, detail) => { assert.ok(pass, name + (detail ? '\n' + JSON.stringify(detail) : '')); checks.push(name); console.log('PASS ' + name); };
function respond(res, body, content, calls) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: content || null,
    ...(calls ? { tool_calls: calls } : {}) }, finish_reason: calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
}
function hold(label, res, body, entry) { assert(!gates.has(label)); gates.set(label, { res, body, entry }); }
function release(label, text, calls) {
  const gate = gates.get(label); assert(gate, label); gate.entry.released = true;
  if (gate.res.destroyed) { gate.entry.lateResponseDropped = true; return; }
  respond(gate.res, gate.body, text, calls);
}
function dispatch(role) {
  return { id: 'interaction_dispatch_' + role, type: 'function', function: { name: 'tasks_dispatch', arguments: JSON.stringify({
    botId: ids[role], title: '协作 ' + names[role], instruction: 'INTERACT_CHILD_' + role.toUpperCase() + ' 只返回文字结果，不操作屏幕。' }) } };
}
function toolResults(body, name) {
  const namesById = new Map(body.messages.filter(message => message.role === 'assistant').flatMap(message => message.tool_calls || []).map(call => [call.id, call.function.name]));
  return body.messages.filter(message => message.role === 'tool' && namesById.get(message.tool_call_id) === name).map(message => JSON.parse(message.content));
}
const server = http.createServer(async (req, res) => {
  const role = req.url.match(/^\/(brain|alpha|beta)\/v1\/chat\/completions$/)?.[1];
  if (!role) { res.writeHead(404); res.end(); return; }
  const entry = { role, at: Date.now() }; requests.push(entry); res.on('close', () => { entry.closed = true; });
  try {
    assert(requests.length <= 8, 'bounded owned model requests'); assert.equal(req.headers.authorization, 'Bearer ' + tokens[role]);
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); assert.equal(body.model, 'owned-interactions-' + role); assert.equal(Boolean(body.stream), false);
    const text = body.messages.filter(message => message.role === 'user').map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n');
    if (role === 'brain') {
      const children = toolResults(body, 'tasks_dispatch').filter(result => result.ok).map(result => result.data);
      if (!children.length) { entry.label = 'PLAN'; return hold('PLAN', res, body, entry); }
      assert.equal(children.length, 2); assert(children.every(task => task.id && task.parentRunId && task.delegatorBotId === ids.brain));
      entry.label = 'ACCEPTED'; entry.children = children.map(task => ({ id: task.id, botId: task.botId, delegatorBotId: task.delegatorBotId, parentRunId: task.parentRunId }));
      return hold('ACCEPTED', res, body, entry);
    }
    const label = text.includes('INTERACT_BLOCK_ALPHA') ? 'BLOCK_ALPHA' : text.includes('INTERACT_CHILD_ALPHA') ? 'CHILD_ALPHA' : text.includes('INTERACT_CHILD_BETA') ? 'CHILD_BETA' : '';
    assert(label, 'owned worker instruction'); entry.label = label;
    assert(!body.tools || !body.tools.length, 'text-only worker has no tools'); hold(label, res, body, entry);
  } catch (error) {
    entry.fixtureError = error.message;
    if (!res.destroyed) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Owned interaction fixture: ' + error.message } })); }
  }
});
function seed() {
  const config = new Config(data);
  for (const role of Object.keys(ids)) assert(config.upsertProfile({ id: 'interactions_' + role, name: 'Owned ' + role,
    baseUrl: origin + '/' + role + '/v1', apiKey: tokens[role], model: 'owned-interactions-' + role }).ok);
  assert(config.selectProfile('interactions_brain').ok);
  fs.writeFileSync(path.join(data, 'bots.json'), JSON.stringify({ version: 6, activeId: ids.brain, primaryBotId: ids.brain,
    orgMinimal: false, showProgress: true, showToolDetails: false, configOpen: false,
    bots: Object.keys(ids).map(role => ({ id: ids[role], name: names[role], providerId: 'interactions_' + role,
      model: '', harness: 'legacy', agent: null, toolsEnabled: role === 'brain', temperature: .2,
      avatar: role === 'brain' ? 'orbit' : role === 'alpha' ? 'pal-sprout' : 'pal-ink', color: '#5b8cff',
      messages: [], files: [], skills: [], persona: 'Owned bounded interaction fixture.', channels: {}, memory: { profile: '', journal: [] } })),
    shared: { files: [], skills: [] } }), { mode: 0o600 });
}
const state = () => page.evaluate(() => window.grokbot.loadState());
const tasks = async () => (await page.evaluate(() => window.grokbot.listTasks())).tasks;
const sideStack = id => page.locator('#bot-list .bot-item[data-id="' + id + '"] .bot-avatar-stack[data-owner-bot="' + id + '"]');
const headerStack = id => page.locator('#header-bot-switcher .bot-avatar-stack[data-owner-bot="' + id + '"]');
const peer = (stack, direction = 'outgoing') => stack.locator('.bot-peer-overlay[data-peer-direction="' + direction + '"]');
async function directionalGeometry(stack, direction) {
  return stack.evaluate((node, expected) => {
    const main = node.querySelector(':scope > .ob-avatar').getBoundingClientRect();
    const overlay = node.querySelector('.bot-peer-overlay[data-peer-direction="' + expected + '"]');
    const mini = overlay.querySelector('.ob-avatar--peer').getBoundingClientRect();
    const opposite = node.querySelector('.bot-peer-overlay[data-peer-direction="' + (expected === 'outgoing' ? 'incoming' : 'outgoing') + '"]');
    const arrow = node.querySelector(':scope > svg.bot-peer-arrow[data-peer-direction="' + expected + '"]');
    const oppositeArrow = node.querySelector(':scope > svg.bot-peer-arrow[data-peer-direction="' + (expected === 'outgoing' ? 'incoming' : 'outgoing') + '"]');
    return { direction: expected, peer: overlay.dataset.peerBot, right: mini.x + mini.width / 2 > main.x + main.width / 2,
      vertical: expected === 'outgoing' ? mini.y + mini.height / 2 > main.y + main.height / 2 : mini.y + mini.height / 2 < main.y + main.height / 2,
      main: { x: main.x, y: main.y, width: main.width, height: main.height }, mini: { x: mini.x, y: mini.y, width: mini.width, height: mini.height },
      arrowVisible: Boolean(arrow && !arrow.hasAttribute('hidden') && arrow.getBoundingClientRect().width > 0 && arrow.getBoundingClientRect().height > 0),
      oppositeHidden: opposite.hidden && !opposite.dataset.peerBot && !opposite.querySelector('.ob-avatar--peer') && Boolean(oppositeArrow?.hasAttribute('hidden')) };
  }, direction);
}
const route = id => page.locator('#task-strip .task-item[data-interaction-task="' + id + '"]');
async function taskStatus(id, status) { return until(async () => (await tasks()).find(task => task.id === id && task.status === status), 'task ' + id + ' ' + status); }
async function child(role) { return until(async () => (await tasks()).find(task => task.botId === ids[role] && task.delegatorBotId === ids.brain), 'child ' + role); }
async function approve(role) {
  const event = await until(async () => (await page.evaluate(() => window.__interactionApprovals)).find(event => event.name === 'tasks_dispatch' && event.botId === ids.brain && event.args.botId === ids[role]), 'real dispatch approval ' + role);
  const button = page.locator('[data-approval-allow="' + event.id + '"]'); await button.waitFor();
  assert.equal(await button.getAttribute('data-approval-bot'), ids.brain); await button.click();
}
async function mode() { await page.locator('#btn-more').click(); await page.locator('#btn-jarvis-toggle').click(); }
async function progress(enabled) {
  await appAction(page, '#btn-settings'); await page.locator('#set-tab-general').click();
  await page.locator('#set-show-progress').setChecked(enabled); await page.locator('#set-close').click();
  await until(async () => (await state()).showProgress === enabled, 'progress preference');
}
async function interactions(enabled, screenshot) {
  await appAction(page, '#btn-settings'); await page.locator('#set-tab-general').click();
  await page.locator('#set-show-bot-interactions').setChecked(enabled);
  await until(async () => (await state()).showBotInteractions === enabled, 'interaction preference');
  if (screenshot) await capture(screenshot);
  await page.locator('#set-close').click();
}
async function capture(label) {
  await page.waitForTimeout(120);
  snapshots.push({ label, stacks: await page.locator('.bot-avatar-stack[data-owner-bot]').evaluateAll(stacks => stacks.map(stack => ({
    owner: stack.dataset.ownerBot, phase: stack.dataset.interactionPhase || '',
    peers: Array.from(stack.querySelectorAll('.bot-peer-overlay')).map(overlay => ({ direction: overlay.dataset.peerDirection,
      peer: overlay.dataset.peerBot || '', hidden: overlay.hidden, count: overlay.querySelector('.bot-peer-count')?.textContent || '' })),
    arrows: Array.from(stack.querySelectorAll(':scope > svg.bot-peer-arrow')).map(arrow => ({ direction: arrow.dataset.peerDirection, hidden: arrow.hasAttribute('hidden') })) }))),
    routes: await page.locator('#task-strip [data-interaction-task]').evaluateAll(rows => rows.map(row => ({ id: row.dataset.interactionTask, phase: row.dataset.interactionPhase, text: row.querySelector('.ti-sub').textContent }))) });
  const file = label + '.png'; await page.screenshot({ path: path.join(output, file) }); screenshots.push(file);
}
async function launch() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
  env.OPENBOT_USERDATA = data;
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 35000 });
  page = await app.firstWindow(); page.setDefaultTimeout(7000); page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url()) && !request.url().startsWith(origin + '/')) externalRequests.push(request.url()); });
  await page.locator('#chat-input').waitFor(); await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light' });
  identity = await app.evaluate(({ app }) => ({ version: app.getVersion(), packaged: app.isPackaged, executable: process.execPath, appPath: app.getAppPath(), userData: app.getPath('userData') }));
  assert.equal(identity.userData, data); assert.equal(identity.version, pkg.version); assert.equal(identity.packaged, Boolean(executable));
  const info = await page.evaluate(() => window.grokbot.info()); identity.sourceSha256 = info.runtime.build.sourceSha256;
  if (executable) assert.equal(identity.sourceSha256, fingerprint().sourceSha256);
  await page.evaluate(() => { window.__interactionApprovals = []; window.__interactionTasks = [];
    window.grokbot.onToolApproval(event => window.__interactionApprovals.push(event));
    window.grokbot.onTaskUpdate(event => window.__interactionTasks.push({ task: event.task })); });
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  seed(); await launch();
  await until(async () => await sideStack(ids.beta).count() === 1, 'three ordinary Bot rows');
  check('Idle ordinary chat shows the existing Bot avatars without invented interaction peers',
    await page.locator('#header-bot-switcher').count() === 0 && await page.locator('#bot-list .bot-peer-overlay .ob-avatar--peer').count() === 0 && await page.locator('#bot-list .bot-peer-overlay[data-peer-bot]').count() === 0 && await page.locator('svg.bot-peer-arrow:visible').count() === 0);
  const blocking = await page.evaluate(botId => window.grokbot.dispatchTask({ botId, title: '独立阻塞任务', instruction: 'INTERACT_BLOCK_ALPHA 等待文字结果。' }), ids.alpha);
  assert(blocking.ok); await taskStatus(blocking.task.id, 'running'); await until(() => gates.has('BLOCK_ALPHA'), 'owned independent blocker');
  check('An actual standalone task does not fabricate a Bot-to-Bot relationship', await page.locator('#bot-list .bot-peer-overlay .ob-avatar--peer').count() === 0 && await page.locator('#bot-list .bot-peer-overlay[data-peer-bot]').count() === 0);
  await page.locator('#chat-input').fill('INTERACT_DELEGATE 请给分析伙伴和校验伙伴各派一项文字任务。'); await page.locator('#btn-send').click();
  await until(() => gates.has('PLAN'), 'real primary request');
  check('Primary planning alone does not invent a peer before a child task exists', await page.locator('#bot-list .bot-peer-overlay .ob-avatar--peer').count() === 0 && await page.locator('#bot-list .bot-peer-overlay[data-peer-bot]').count() === 0);
  release('PLAN', null, [dispatch('alpha'), dispatch('beta')]);
  await approve('alpha'); await approve('beta');
  const alpha = await child('alpha'), beta = await child('beta');
  assert(alpha.parentRunId && alpha.parentRunId === beta.parentRunId && alpha.delegatorBotId === ids.brain);
  await taskStatus(alpha.id, 'queued'); await taskStatus(beta.id, 'running'); await until(() => gates.has('CHILD_BETA') && gates.has('ACCEPTED'), 'held actual child and parent');
  await until(async () => await peer(sideStack(ids.alpha), 'incoming').getAttribute('data-peer-bot') === ids.brain && await peer(sideStack(ids.beta), 'incoming').getAttribute('data-peer-bot') === ids.brain, 'reciprocal peers');
  check('Real accepted dispatches produce reciprocal counterpart avatars on source and both executors',
    [ids.alpha, ids.beta].includes(await peer(sideStack(ids.brain)).getAttribute('data-peer-bot')) &&
    await sideStack(ids.brain).locator('.ob-avatar--peer').count() === 1 && await sideStack(ids.alpha).locator('.ob-avatar--peer').count() === 1 && await sideStack(ids.beta).locator('.ob-avatar--peer').count() === 1);
  check('Two real collaborators share one mini avatar plus an explicit additional-peer count',
    (await peer(sideStack(ids.brain)).locator('.bot-peer-count').innerText()) === '+1' &&
    (await sideStack(ids.brain).getAttribute('title')).includes(names.alpha) && (await sideStack(ids.brain).getAttribute('title')).includes(names.beta));
  const directions = await Promise.all([
    directionalGeometry(sideStack(ids.brain), 'outgoing'),
    directionalGeometry(sideStack(ids.alpha), 'incoming'),
    directionalGeometry(sideStack(ids.beta), 'incoming')
  ]);
  check('Actual dispatch direction places targets at the lower right and delegators at the upper right with matching arrows and no invented opposite relationship',
    directions.every(item => item.right && item.vertical && item.arrowVisible && item.oppositeHidden), { directions });
  check('Queued and running badges come from the actual queue rather than the busy presence of another task',
    await sideStack(ids.alpha).getAttribute('data-interaction-phase') === 'queued' && await sideStack(ids.beta).getAttribute('data-interaction-phase') === 'running');
  for (const [task, role, expected] of [[alpha, 'alpha', 'queued'], [beta, 'beta', 'running']]) {
    await until(async () => await route(task.id).count() === 1, 'source progress route ' + role);
    assert.equal(await route(task.id).locator('.bot-task-route > .ob-avatar').count(), 2);
    const text = await route(task.id).locator('.ti-sub').innerText();
    assert(text.includes(names.brain) && text.includes(names[role]) && text.includes('→'));
    assert.ok(expected === 'queued' ? /排队|等待|等候/.test(text) : /执行|处理/.test(text), 'human-readable task phase');
    assert.equal(await route(task.id).getAttribute('data-interaction-phase'), expected);
  }
  check('Ordinary source chat exposes two real task routes with source, arrow, executor and readable state', true);
  await capture('ordinary-light-queued-running');

  const draft = '未发送的协作草稿'; await page.locator('#chat-input').fill(draft); const draftNode = await page.locator('#chat-input').elementHandle();
  release('BLOCK_ALPHA', '独立阻塞任务已结束。'); await taskStatus(blocking.task.id, 'done'); await taskStatus(alpha.id, 'running'); await until(() => gates.has('CHILD_ALPHA'), 'alpha begins actual request');
  await until(async () => await sideStack(ids.alpha).getAttribute('data-interaction-phase') === 'running', 'queued badge changes to running');
  check('Live queue and peer updates preserve the exact composer node, focus and unsent draft',
    await draftNode.evaluate((node, text) => node.isConnected && document.activeElement === node && node.value === text, draft));
  await page.emulateMedia({ colorScheme: 'dark' }); await capture('ordinary-dark-both-running');

  await page.locator('#bot-list .bot-item[data-id="' + ids.beta + '"]').hover();
  await page.locator('#bot-list [data-bot-name="' + ids.beta + '"] .bot-rename').click();
  const rename = page.locator('#bot-list .bot-name-input'), renameNode = await rename.elementHandle();
  await rename.fill('未提交的伙伴名称');
  const canceled = await page.evaluate(id => window.grokbot.cancelTask(id), beta.id); assert(canceled.ok); await taskStatus(beta.id, 'canceled');
  await until(async () => await peer(sideStack(ids.beta), 'incoming').isHidden(), 'canceled executor peer clears');
  check('Cancellation refreshes peers in place without interrupting an unsubmitted sidebar name edit',
    await renameNode.evaluate(node => node.isConnected && document.activeElement === node && node.value === '未提交的伙伴名称'));
  await rename.press('Escape');
  check('Canceled work clears only its relationship and removes the extra-peer count',
    await peer(sideStack(ids.brain)).locator('.bot-peer-count').count() === 0 &&
    await peer(sideStack(ids.brain)).getAttribute('data-peer-bot') === ids.alpha && await route(beta.id).count() === 0 && await route(alpha.id).count() === 1);
  await until(() => gates.get('CHILD_BETA').entry.closed, 'actual canceled provider request closes'); release('CHILD_BETA', 'LATE_CANCELED_BETA_RESULT');

  await mode(); await until(async () => await page.locator('#sidebar').isHidden(), 'Jarvis sidebar hidden');
  await until(async () => await peer(headerStack(ids.brain)).getAttribute('data-peer-bot') === ids.alpha, 'header counterpart');
  const sizes = await page.locator('#header-bot-switcher .header-bot-option').evaluateAll(options => options.map(option => {
    const avatar = option.querySelector('.bot-avatar-stack > .ob-avatar'), stack = option.querySelector('.bot-avatar-stack');
    return { primary: option.dataset.primary === 'true', width: avatar.getBoundingClientRect().width,
      stackWidth: stack.getBoundingClientRect().width, optionWidth: option.getBoundingClientRect().width,
      computedAvatarWidth: getComputedStyle(avatar).width };
  }));
  check('Jarvis reuses the actual reciprocal relationship while keeping its existing larger primary avatar',
    await peer(headerStack(ids.alpha), 'incoming').getAttribute('data-peer-bot') === ids.brain &&
    sizes.find(item => item.primary).width === 44 && sizes.filter(item => !item.primary).every(item => item.width === 26) &&
    (await directionalGeometry(headerStack(ids.brain), 'outgoing')).vertical && (await directionalGeometry(headerStack(ids.alpha), 'incoming')).vertical, { sizes });
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1024, 780)); await capture('jarvis-dark-narrow-running');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check('Reduced motion keeps peer identity visible without running badge animation',
    await peer(headerStack(ids.brain)).isVisible() && await headerStack(ids.brain).evaluate(node => node.getAnimations({ subtree: true }).filter(animation => animation.playState === 'running' && animation.effect.getComputedTiming().duration > 1).length === 0));
  const preferenceRequestCount = requests.length;
  await interactions(false, 'interaction-preference-general-off');
  await page.reload(); await page.locator('#chat-input').waitFor();
  await until(async () => await route(alpha.id).isVisible(), 'task progress survives disabled interaction preference');
  check('Interaction display can be disabled and remains disabled after reload without canceling work or hiding task progress',
    (await state()).showBotInteractions === false && await page.locator('.bot-peer-overlay:visible').count() === 0 &&
    await page.locator('svg.bot-peer-arrow:visible').count() === 0 && (await tasks()).find(task => task.id === alpha.id).status === 'running' &&
    requests.length === preferenceRequestCount);
  await capture('jarvis-dark-narrow-interactions-off');
  await interactions(true);
  await until(async () => await peer(headerStack(ids.brain)).getAttribute('data-peer-bot') === ids.alpha && await peer(headerStack(ids.brain)).isVisible(), 'interaction preference restores outgoing peer');
  check('Re-enabling interaction display restores both genuine directions and arrows without restarting the task',
    (await state()).showBotInteractions === true && await peer(headerStack(ids.alpha), 'incoming').getAttribute('data-peer-bot') === ids.brain &&
    (await directionalGeometry(headerStack(ids.brain), 'outgoing')).arrowVisible && (await directionalGeometry(headerStack(ids.alpha), 'incoming')).arrowVisible &&
    (await tasks()).find(task => task.id === alpha.id).status === 'running' && requests.length === preferenceRequestCount);
  await progress(false);
  check('The existing progress preference hides task routes without canceling real work',
    await page.locator('#task-strip').isHidden() && (await tasks()).find(task => task.id === alpha.id).status === 'running');
  await progress(true); await until(async () => await route(alpha.id).isVisible(), 'progress restored');
  await capture('jarvis-dark-narrow-reduced-motion');
  await mode(); await until(async () => await page.locator('#sidebar').isVisible(), 'ordinary mode restored');
  release('ACCEPTED', 'INTERACT_PRIMARY_ACCEPTED：已交办，仍在执行的任务可以单独停止。');
  await until(async () => (await state()).bots.find(bot => bot.id === ids.brain).messages.some(message => message.role === 'bot' && message.text.includes('INTERACT_PRIMARY_ACCEPTED')), 'primary actual final reply');
  await until(async () => !await page.locator('#btn-send.stop').count(), 'primary request done');
  const requestCount = requests.length;
  await page.reload(); await page.locator('#chat-input').waitFor();
  await until(async () => await peer(sideStack(ids.brain)).getAttribute('data-peer-bot') === ids.alpha && await route(alpha.id).isVisible(), 'ordinary startup task snapshot restores peer');
  check('Ordinary renderer startup restores actual in-flight relationships from a display-only task snapshot',
    await sideStack(ids.alpha).getAttribute('data-interaction-phase') === 'running' && requests.length === requestCount && (await tasks()).find(task => task.id === alpha.id).status === 'running');
  release('CHILD_ALPHA', 'ALPHA_ACTUAL_RESULT：完成这项自有文字任务。'); await taskStatus(alpha.id, 'done');
  await until(async () => await peer(sideStack(ids.brain)).isHidden() && await peer(sideStack(ids.alpha), 'incoming').isHidden() && await page.locator('#task-strip').isHidden(), 'completed relationships clear');
  check('Actual completion removes reciprocal mini avatars and task routes without a lingering busy relationship',
    await page.locator('#bot-list .bot-peer-overlay .ob-avatar--peer').count() === 0 && await page.locator('#bot-list .bot-peer-overlay[data-peer-bot]').count() === 0 && await page.locator('svg.bot-peer-arrow:visible').count() === 0 && await page.locator('#task-strip [data-interaction-task]').count() === 0);
  const final = await state();
  check('Late canceled output does not revive a relationship or rewrite the worker result',
    (await tasks()).find(task => task.id === beta.id).status === 'canceled' && !JSON.stringify(final.bots.find(bot => bot.id === ids.beta).messages).includes('LATE_CANCELED_BETA_RESULT'));
  check('Interaction UI leaves Bot identities and permissions unchanged and starts no duplicate model work',
    final.bots.length === 3 && final.bots.every(bot => bot.name === names[Object.keys(ids).find(role => ids[role] === bot.id)] && bot.toolsEnabled === (bot.id === ids.brain)) &&
    requests.length === 5 && requests.filter(request => request.role === 'brain').length === 2 && !requests.some(request => request.fixtureError));
  check('The isolated real lifecycle uses only its owned loopback provider and has no renderer errors', errors.length === 0 && externalRequests.length === 0);
  await capture('ordinary-terminal-clear');
})().catch(error => { failure = { message: error.message, stack: error.stack }; console.error(error.stack); }).finally(async () => {
  if (page && failure) {
    await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    failure.ui = await page.evaluate(() => ({
      stacks: Array.from(document.querySelectorAll('.bot-avatar-stack')).map(stack => ({ owner: stack.dataset.ownerBot,
        phase: stack.dataset.interactionPhase || '',
        peers: Array.from(stack.querySelectorAll('.bot-peer-overlay')).map(overlay => ({ direction: overlay.dataset.peerDirection,
          peer: overlay.dataset.peerBot || '', hidden: overlay.hidden, count: overlay.querySelector('.bot-peer-count')?.textContent || '' })),
        avatarSizes: Array.from(stack.querySelectorAll('.ob-avatar')).map(avatar => ({ class: avatar.className, width: avatar.getBoundingClientRect().width, height: avatar.getBoundingClientRect().height })), avatarClasses: Array.from(stack.querySelectorAll('.ob-avatar')).map(avatar => avatar.className) })),
      arrows: Array.from(document.querySelectorAll('svg.bot-peer-arrow')).map(arrow => ({ direction: arrow.dataset.peerDirection, hidden: arrow.hasAttribute('hidden'), parentOwner: arrow.parentElement?.dataset.ownerBot })),
      routes: Array.from(document.querySelectorAll('#task-strip [data-interaction-task]')).map(row => ({ id: row.dataset.interactionTask,
        phase: row.dataset.interactionPhase, text: row.querySelector('.ti-sub')?.textContent || '' })),
      focus: document.activeElement && { tag: document.activeElement.tagName, id: document.activeElement.id, class: document.activeElement.className }
    })).catch(() => null);
  }
  if (app) await app.close().catch(error => { if (!failure) failure = { message: error.message }; });
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  fs.rmSync(owned, { recursive: true, force: true });
  fs.writeFileSync(path.join(output, 'bot-interactions-verification.json'), JSON.stringify({ ok: !failure, version: pkg.version, identity,
    passed: checks.length, checks, requests, errors, externalRequests, screenshots, snapshots, temporaryProfileRemoved: !fs.existsSync(owned), failure,
    fixture: 'Actual isolated Electron/IPC/API task queue against owned held loopback providers. Dispatch and cancellation are real; no synthetic task/tool events, external service, user data or screen action.' }, null, 2) + '\n');
  console.log(checks.length + ' checks; evidence ' + output); process.exitCode = failure ? 1 : 0;
});
