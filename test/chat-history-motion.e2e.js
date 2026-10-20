'use strict';

// Owned, credential-free Electron acceptance. Pointer/keyboard input and native
// main→preload snapshots exercise the product; observers only record behavior.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { appAction } = require('./ui-helpers');
const version = require('../package.json').version;
const repo = path.resolve(__dirname, '..');
const appPath = process.argv[2] && path.resolve(process.argv[2]);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-history-motion-data-'));
const out = process.env.OPENBOT_HISTORY_MOTION_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-history-motion-evidence-'));
const primaryId = 'motion_primary', otherId = 'motion_other';
const checks = [], errors = [], requests = [], screenshots = [], probes = [], geometries = [], pointerLog = [];
// Match production intent/dismissal budgets. A slow test driver must be
// recorded as an invalid stimulus, never mislabeled a product pass or failure.
const PREVIEW_INTENT_MS = 70, PREVIEW_EXIT_MS = 80, MAX_POINTER_TRIALS = 3;
let app, page, failure, identity, failureState;
fs.mkdirSync(out, { recursive: true });

function fixture(id, name, prefix, count) {
  const messages = Array.from({ length: count }, (_, index) => [
    { role: 'user', text: prefix + '问题 ' + (index + 1) + '：这是真实历史夹具的位置。', ts: 1700000000000 + index * 2000 },
    { id: id + '_answer_' + index, role: 'bot', text: prefix + '答复 ' + (index + 1) + '。\n\n' +
      ('保留原消息、记忆和权限，只观察阅读导航的交互。\n').repeat(3), ts: 1700000001000 + index * 2000 }
  ]).flat();
  return { id, name, avatar: id === primaryId ? 'orbit' : 'pal-sprout', color: '#5b8cff', model: 'grok-4',
    temperature: .7, providerId: '', harness: '', agent: null, persona: prefix + '原有职责',
    toolsEnabled: false, containerEnabled: false, permissionRevision: 0, executionLocation: 'local',
    messages, files: [], skills: [], channels: { telegram: { connected: false, token: '' } },
    memory: { profile: prefix + '原有记忆', journal: [{ ts: 1700000300000, text: prefix + '保留记录' }] },
    summary: { text: prefix + '固定摘要', upTo: messages.length, ts: 1700000301000 } };
}
const fixtureBots = [fixture(primaryId, '动效主脑', '主脑', 120), fixture(otherId, '另一个伙伴', '伙伴', 14)];
assert.equal(new Store(data).save({ bots: fixtureBots, activeId: primaryId, primaryBotId: primaryId,
  orgMinimal: false, chatHistorySide: 'left', configOpen: false, view: 'chat', shared: { files: [], skills: [] } }).ok, true);
fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ device: 'Owned motion fixture',
  node: { url: '', token: 'OWNED_INERT_HISTORY_MOTION_NO_ENDPOINT' } }) + '\n', { mode: 0o600 });
fs.writeFileSync(path.join(data, 'secrets.json'), '{}\n', { mode: 0o600 });
const credentialFiles = ['config.json', 'secrets.json'];
const credentialBytes = credentialFiles.map(file => fs.readFileSync(path.join(data, file)));
const saved = () => JSON.parse(fs.readFileSync(path.join(data, 'bots.json'), 'utf8'));
const protectedFields = bots => JSON.stringify(bots.map(bot => ({ id: bot.id, name: bot.name, persona: bot.persona,
  messages: bot.messages, memory: bot.memory, channels: bot.channels, toolsEnabled: bot.toolsEnabled,
  containerEnabled: bot.containerEnabled, permissionRevision: bot.permissionRevision })));
const original = protectedFields(fixtureBots);
const credentialsIntact = () => credentialFiles.every((file, index) => fs.readFileSync(path.join(data, file)).equals(credentialBytes[index]));
const intact = () => protectedFields(saved().bots) === original && credentialsIntact() && saved().primaryBotId === primaryId;
const preview = () => page.locator('#chat-history-preview');
const rail = () => page.locator('#chat-history-rail');
const tick = index => page.locator('#chat-history-rail .chat-history-rail-item[data-question-index="' + index + '"]');
const item = index => page.locator('#chat-history-list .chat-history-item[data-question-index="' + index + '"]');
function check(name, condition, detail) {
  assert.ok(condition, name + (detail ? '\n' + JSON.stringify(detail) : ''));
  checks.push({ name, ok: true });
  console.log('PASS | ' + name);
}
async function until(fn, label, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise(resolve => setTimeout(resolve, 35));
  }
  throw new Error('Timeout: ' + label);
}
async function pause(ms = 280) { await page.waitForTimeout(ms); }
async function shot(name) {
  await page.screenshot({ path: path.join(out, name + '.png') });
  screenshots.push(name + '.png');
}
async function launch() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /^(?:ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/.test(key) ||
        /(?:API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD)$/.test(key)) delete env[key];
  }
  env.OPENBOT_USERDATA = data;
  app = await _electron.launch({ executablePath: appPath ? path.join(appPath, 'Contents/MacOS/OpenBot') : require('electron'),
    args: appPath ? [] : [repo], cwd: repo, env, timeout: 45000 });
  page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  identity = await app.evaluate(({ app }) => ({ version: app.getVersion(), packaged: app.isPackaged,
    appPath: app.getAppPath(), userData: app.getPath('userData') }));
  assert.equal(identity.userData, data);
  assert.equal(identity.packaged, Boolean(appPath));
  assert.equal(identity.version, version);
  const info = await page.evaluate(() => window.grokbot.info());
  assert.equal(info.runtime?.build.scope, 'desktop-source-v1');
  assert.equal(info.runtime.build.status, appPath ? 'manifest-recorded' : 'source-snapshot');
  assert.match(info.runtime.build.sourceSha256, /^[a-f0-9]{64}$/);
  identity.build = { scope: info.runtime.build.scope, status: info.runtime.build.status,
    sourceSha256: info.runtime.build.sourceSha256 };
  assert.equal((await page.evaluate(() => window.grokbot.getConfig())).hasKey, false);
  await pause();
}
async function center(index) {
  const bounds = await tick(index).boundingBox();
  assert.ok(bounds && bounds.width > 0 && bounds.height > 0, 'reachable tick ' + index);
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}
async function point(index) {
  await tick(index).scrollIntoViewIfNeeded();
  const p = await center(index);
  await page.mouse.move(p.x, p.y);
}
async function outside() {
  const bounds = await page.locator('#chat-input').boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
}
async function outsidePoint() {
  const bounds = await page.locator('#chat-input').boundingBox();
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}
async function closePreview() {
  await outside();
  await page.locator('#chat-input').focus();
  await until(() => preview().isHidden(), 'preview dismissed');
  await pause();
}
async function waitPreview(index, prefix = '主脑') {
  await until(async () => await preview().isVisible() &&
    await preview().locator('.chat-history-preview-question').textContent() === prefix + '问题 ' + (index + 1) + '：这是真实历史夹具的位置。' &&
    await tick(index).getAttribute('aria-describedby') === 'chat-history-preview', 'matching preview ' + prefix + index);
  await pause(180);
}
async function startProbe(name) {
  await page.evaluate(name => {
    const element = document.querySelector('#chat-history-preview');
    const rail = document.querySelector('#chat-history-rail');
    const probe = { name, events: [], inputs: [], samples: [], running: true };
    probe.input = event => probe.inputs.push({ type: event.type, time: performance.now(),
      eventTime: event.timeStamp, trusted: event.isTrusted, x: event.clientX, y: event.clientY,
      insideRail: rail.contains(event.target), index: event.target.closest('.chat-history-rail-item')?.dataset.questionIndex || null });
    // Observe browser-delivered real input only; do not synthesize product events.
    window.addEventListener('pointermove', probe.input, true);
    rail.addEventListener('pointerleave', probe.input);
    const sample = () => {
      const style = getComputedStyle(element);
      probe.samples.push({ time: performance.now(), hidden: element.hidden, opacity: Number(style.opacity),
        question: element.querySelector('.chat-history-preview-question').textContent,
        described: document.querySelector('.chat-history-rail-item[aria-describedby="chat-history-preview"]')?.dataset.questionIndex || null });
      if (probe.running) probe.frame = requestAnimationFrame(sample);
    };
    probe.observer = new MutationObserver(records => {
      records.forEach((record, index) => {
        const nextValue = index + 1 < records.length ? records[index + 1].oldValue : element.getAttribute('hidden');
        const wasHidden = record.oldValue !== null, hidden = nextValue !== null;
        if (wasHidden !== hidden) probe.events.push({ time: performance.now(), wasHidden, hidden });
      });
    });
    probe.observer.observe(element, { attributes: true, attributeFilter: ['hidden'], attributeOldValue: true });
    sample();
    window.__historyMotionProbe = probe;
  }, name);
}
async function stopProbe() {
  const result = await page.evaluate(() => {
    const probe = window.__historyMotionProbe;
    probe.running = false;
    cancelAnimationFrame(probe.frame);
    probe.observer.disconnect();
    window.removeEventListener('pointermove', probe.input, true);
    document.querySelector('#chat-history-rail').removeEventListener('pointerleave', probe.input);
    const result = { name: probe.name, events: probe.events, inputs: probe.inputs, samples: probe.samples };
    delete window.__historyMotionProbe;
    return result;
  });
  probes.push(result);
  return result;
}
const stayedVisible = probe => probe.events.length === 0 && probe.samples.length > 1 &&
  probe.samples.every(sample => !sample.hidden && sample.opacity > .08);
function pointerTiming(probe, kind, index) {
  const start = probe.inputs.find(input => kind === 'quick-pass'
    ? input.type === 'pointermove' && input.insideRail && input.index === String(index)
    : input.type === 'pointerleave');
  const end = start && probe.inputs.find(input => input.time >= start.time && (kind === 'quick-pass'
    ? input.type === 'pointermove' && !input.insideRail
    : input.type === 'pointermove' && input.insideRail && input.index === String(index)));
  const limitMs = kind === 'quick-pass' ? PREVIEW_INTENT_MS : PREVIEW_EXIT_MS;
  const elapsedMs = start && end ? end.time - start.time : null;
  return { kind, limitMs, elapsedMs, valid: !!(start?.trusted && end?.trusted &&
    Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < limitMs),
    reason: !start || !end ? 'Missing real browser pointer transitions' :
      !start.trusted || !end.trusted ? 'Untrusted input' : elapsedMs >= limitMs ? 'Driver exceeded production timing budget' : null };
}
async function noLatePreview(label) {
  await until(() => preview().isHidden(), label + ' closes the current preview');
  await startProbe(label);
  await pause(360);
  const probe = await stopProbe();
  return probe.samples.every(sample => sample.hidden) && probe.events.length === 0 &&
    await rail().locator('[aria-describedby="chat-history-preview"]').count() === 0;
}
async function selectBot(id) {
  const button = page.locator('#bot-list .bot-item[data-id="' + id + '"] .bot-select');
  await button.focus();
  await page.keyboard.press('Enter');
  await until(() => saved().activeId === id, 'Bot selected: ' + id);
  await pause();
}
async function nativeSnapshot(snapshot) {
  const before = saved().savedAt;
  await (await app.browserWindow(page)).evaluate((win, value) => win.webContents.send('state:changed', value), snapshot);
  await until(() => saved().savedAt > before, 'real runtime snapshot rendered and saved');
}
async function setSide(side) {
  if (await page.locator('#org-drawer').isVisible()) await page.locator('#org-close').click();
  await appAction(page, '#btn-settings');
  await page.locator('#set-tab-general').click();
  await page.locator('#s-history-side').selectOption(side);
  await page.locator('#set-close').click();
  await until(() => saved().chatHistorySide === side, 'side saved: ' + side);
  await pause();
}
async function geometry(side) {
  return page.evaluate(side => {
    const bounds = selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
    };
    const surface = bounds('#chat-history-surface'), rail = bounds('#chat-history-rail'), preview = bounds('#chat-history-preview');
    const composer = bounds('.chat-input-bar'), drawer = bounds('#org-drawer');
    const railElement = document.querySelector('#chat-history-rail');
    const ticks = Array.from(railElement.querySelectorAll('.chat-history-rail-item')).map(item => {
      const rect = item.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom, height: rect.height };
    });
    const right = Math.min(surface.right, drawer.left), middle = (surface.left + right) / 2;
    const clippedTicks = ticks.filter(tick => tick.top < rail.top - 1 || tick.bottom > rail.bottom + 1).length;
    const overflow = getComputedStyle(railElement).overflowY;
    const safe = rail.top >= surface.top - 1 && rail.bottom <= surface.bottom + 1 && rail.bottom <= composer.top + 1 &&
      rail.left >= surface.left - 1 && rail.right <= right + 1 && (!clippedTicks || ['auto', 'scroll', 'hidden', 'clip'].includes(overflow)) &&
      preview.left >= surface.left - 1 && preview.right <= right + 1 && preview.top >= surface.top - 1 && preview.bottom <= surface.bottom + 1 &&
      preview.bottom <= composer.top + 1 && (side === 'left' ? rail.left + rail.width / 2 < middle : rail.left + rail.width / 2 > middle) &&
      document.body.scrollWidth <= innerWidth + 1;
    return { side, safe, surface, rail, preview, composer, drawer, tickCount: ticks.length, clippedTicks, overflow,
      firstTick: ticks[0], lastTick: ticks.at(-1) };
  }, side);
}
async function animations() {
  return page.evaluate(() => ['#chat-history-rail', '#chat-history-preview'].flatMap(selector =>
    document.querySelector(selector).getAnimations({ subtree: true }).map(animation => ({
      state: animation.playState, iterations: animation.effect?.getTiming().iterations,
      frames: animation.effect?.getKeyframes().map(frame => Object.fromEntries(Object.entries(frame)
        .filter(([key]) => ['transform', 'translate', 'scale', 'left', 'right', 'top', 'bottom', 'width', 'height', 'opacity'].includes(key))))
    }))));
}

async function run() {
  await launch();
  const available = await rail().locator('.chat-history-rail-item').evaluateAll(items => {
    const rail = document.querySelector('#chat-history-rail').getBoundingClientRect();
    return items.filter(item => { const rect = item.getBoundingClientRect(); return rect.top >= rail.top && rect.bottom <= rail.bottom; })
      .map(item => Number(item.dataset.questionIndex));
  });
  assert.ok(available.length >= 6, 'a useful long-history rail remains available');
  const a = available[Math.floor(available.length * .25)], b = available[Math.floor(available.length * .45)];
  const c = available[Math.floor(available.length * .6)], d = available[Math.floor(available.length * .75)];
  check('A 120-question history starts with no preview and keeps all original messages, memory and permissions',
    await preview().isHidden() && await page.locator('#chat-history-list .chat-history-item').count() === 120 && intact());

  let passed;
  for (let trial = 1; trial <= MAX_POINTER_TRIALS; trial++) {
    await closePreview();
    const transit = await center(a), exit = await outsidePoint();
    await startProbe('quick pass trial ' + trial);
    // No locator, layout or scrolling RPC is allowed between the two moves.
    await page.mouse.move(transit.x, transit.y);
    await page.mouse.move(exit.x, exit.y);
    await pause(360);
    const probe = await stopProbe();
    probe.stimulus = pointerTiming(probe, 'quick-pass', a);
    if (probe.stimulus.valid) { passed = probe; break; }
  }
  assert.ok(passed, 'No valid real pointer pass below ' + PREVIEW_INTENT_MS + 'ms within ' + MAX_POINTER_TRIALS + ' trials; inspect all recorded stimuli');
  check('A quick pointer pass does not flash a preview or leave a delayed tooltip',
    passed.samples.every(sample => sample.hidden) && passed.events.length === 0 && await preview().isHidden(), passed);

  const fastPoints = await Promise.all([a, b, c, d].map(center));
  for (const [index, p] of fastPoints.entries()) {
    await page.mouse.move(p.x, p.y);
    pointerLog.push(await page.evaluate(({ p, expected }) => {
      const hit = document.elementFromPoint(p.x, p.y), rail = document.querySelector('#chat-history-rail');
      return { expected, point: p, actual: hit?.closest('.chat-history-rail-item')?.dataset.questionIndex || null,
        hit: hit?.id || hit?.tagName, scrollTop: rail.scrollTop, height: rail.clientHeight };
    }, { p, expected: [a, b, c, d][index] }));
  }
  await waitPreview(d);
  check('Rapid movement ends with the final question, actual following reply and matching accessible target',
    (await preview().locator('.chat-history-preview-answer').textContent()).includes('主脑答复 ' + (d + 1)) &&
    await tick(d).getAttribute('aria-describedby') === 'chat-history-preview' &&
    await rail().locator('[aria-describedby="chat-history-preview"]').count() === 1);

  let interrupted;
  for (let trial = 1; trial <= MAX_POINTER_TRIALS; trial++) {
    await point(d);
    await waitPreview(d);
    const exit = await outsidePoint(), reentry = await center(b);
    await startProbe('interrupt leave and reenter trial ' + trial);
    await page.mouse.move(exit.x, exit.y);
    await pause(18);
    await page.mouse.move(reentry.x, reentry.y);
    await waitPreview(b);
    const probe = await stopProbe();
    probe.stimulus = pointerTiming(probe, 'reentry', b);
    if (probe.stimulus.valid) { interrupted = probe; break; }
  }
  assert.ok(interrupted, 'No valid real pointer reentry below ' + PREVIEW_EXIT_MS + 'ms within ' + MAX_POINTER_TRIALS + ' trials; inspect all recorded stimuli');
  check('Reentering during pointer exit interrupts dismissal without hiding and reopening the preview', stayedVisible(interrupted), interrupted);
  await outside();
  check('A completed pointer exit dismisses the preview and does not revive its last target', await noLatePreview('completed pointer exit'));

  await outside();
  await tick(c).focus();
  await waitPreview(c);
  await page.keyboard.press('Escape');
  check('Escape dismisses the keyboard preview without a late tooltip or lost rail focus',
    await noLatePreview('Escape') && await tick(c).evaluate(element => document.activeElement === element));
  await point(c);
  await waitPreview(c);
  await page.keyboard.press('Escape');
  await outside();
  check('Escape with mixed keyboard focus and pointer hover stays dismissed after the pointer leaves the rail',
    await noLatePreview('mixed-input Escape then pointerleave') &&
    await tick(c).evaluate(element => document.activeElement === element));
  await outside();
  await point(a);
  await tick(a).click();
  check('Clicking a tick cancels any pending preview and focuses the actual message without a late tooltip',
    await noLatePreview('tick click') && await page.locator('#messages .msg.user[data-question-index="' + a + '"]').evaluate(element => document.activeElement === element));
  await outside();
  await tick(b).focus();
  await page.locator('#chat-input').focus();
  check('Leaving rail keyboard focus cancels a pending preview immediately and keeps it dismissed', await noLatePreview('rail blur'));

  await tick(b).focus();
  await waitPreview(b);
  const beforeSnapshot = saved(), changed = JSON.parse(JSON.stringify(beforeSnapshot));
  changed.bots.find(bot => bot.id === primaryId).messages[b * 2 + 1].text = 'SNAPSHOT_UPDATED_REPLY：这是受控原生快照的新文本。';
  await startProbe('same-Bot snapshot continuity');
  await nativeSnapshot(changed);
  await until(async () => (await preview().locator('.chat-history-preview-answer').textContent()).includes('SNAPSHOT_UPDATED_REPLY'), 'preview receives actual snapshot text');
  await pause();
  const snapshotProbe = await stopProbe();
  check('A real same-Bot native snapshot updates preview text continuously and preserves its original keyboard focus',
    stayedVisible(snapshotProbe) && await tick(b).evaluate(element => document.activeElement === element) &&
    await tick(b).getAttribute('aria-describedby') === 'chat-history-preview', snapshotProbe.events);
  await nativeSnapshot(beforeSnapshot);
  await waitPreview(b);
  assert.equal(intact(), true, 'restore only the explicit owned snapshot text fixture');

  await closePreview();
  await page.locator('#bot-list .bot-item[data-id="' + otherId + '"] .bot-select').focus();
  await point(c);
  await page.keyboard.press('Enter');
  await until(() => saved().activeId === otherId, 'pending hover switches Bot');
  check('Switching Bot cancels pending work instead of resurrecting a preview from the previous conversation',
    await noLatePreview('Bot switch') && await page.locator('#chat-history-list .chat-history-item').count() === 14);
  await point(4);
  await waitPreview(4, '伙伴');
  check('The next Bot previews only its own matching question and answer',
    (await preview().locator('.chat-history-preview-answer').textContent()).includes('伙伴答复 5') &&
    !(await preview().innerText()).includes('主脑'));
  await selectBot(primaryId);

  await closePreview();
  await page.locator('#bot-header .view-tab[data-view="space"]').focus();
  await point(a);
  await page.keyboard.press('Enter');
  await page.locator('#space-view').waitFor({ state: 'visible' });
  await page.locator('#bot-header .view-tab[data-view="chat"]').click();
  check('Leaving and returning to chat cancels pending preview work without reviving an old target', await noLatePreview('view change'));
  await closePreview();
  await page.locator('#btn-organize').focus();
  await point(b);
  await page.keyboard.press('Enter');
  await page.locator('#org-drawer').waitFor({ state: 'visible' });
  check('Opening the real workspace cancels pending preview work before its layout can change', await noLatePreview('drawer change'));
  await page.locator('#org-close').click();

  for (const side of ['left', 'right']) {
    await closePreview();
    await point(a);
    await waitPreview(a);
    await setSide(side);
    assert.equal(await noLatePreview('side change ' + side), true);
    await (await app.browserWindow(page)).evaluate(win => win.setSize(1024, 780));
    await page.locator('#btn-organize').click();
    await pause();
    await point(c);
    await waitPreview(c);
    const bounds = await geometry(side);
    geometries.push(bounds);
    check(side + ' 120-question rail and animated preview remain bounded beside the 1024px workspace', bounds.safe, bounds);
    await shot(side + '-motion-preview-1024-workspace');
    await page.locator('#chat-history-toggle').click();
    await page.locator('#chat-history-panel').waitFor({ state: 'visible' });
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    const firstFocused = await page.locator('#messages .msg.user[data-question-index="0"]').evaluate(element => document.activeElement === element);
    await page.locator('#chat-history-toggle').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    check(side + ' complete directory still reaches the first and final original question with real keyboard navigation',
      firstFocused && await page.locator('#chat-history-list .chat-history-item').count() === 120 &&
      await page.locator('#messages .msg.user[data-question-index="119"]').evaluate(element => document.activeElement === element) &&
      await noLatePreview('directory jump ' + side));
    await page.locator('#org-close').click();
  }

  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await outside();
  await tick(a).focus();
  await waitPreview(a);
  await page.keyboard.press('ArrowDown');
  const nextIndex = await page.evaluate(() => Number(document.activeElement.dataset.questionIndex));
  await waitPreview(nextIndex);
  await page.keyboard.press('Home');
  const firstRailIndex = await page.evaluate(() => Number(document.activeElement.dataset.questionIndex));
  await waitPreview(0);
  await page.keyboard.press('End');
  const lastRailIndex = await page.evaluate(() => Number(document.activeElement.dataset.questionIndex));
  await waitPreview(119);
  const reducedAnimations = await animations();
  const hasSpatialMotion = reducedAnimations.some(animation => (animation.frames || []).some((frame, index, frames) =>
    Object.keys(frame).filter(key => key !== 'opacity').some(key => frames.some(other => other[key] !== frame[key]))));
  check('Reduced motion retains keyboard previews without spatial animation or an infinite animation',
    nextIndex !== a && firstRailIndex === 0 && lastRailIndex === 119 && !hasSpatialMotion &&
    reducedAnimations.every(animation => Number.isFinite(animation.iterations)), reducedAnimations);
  await shot('reduced-motion-keyboard-dark');
  await page.keyboard.press('Enter');
  check('Reduced-motion Enter still reaches the original message and suppresses any delayed tooltip',
    await page.locator('#messages .msg.user[data-question-index="119"]').evaluate(element => document.activeElement === element) &&
    await noLatePreview('reduced-motion jump'));
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await outside();
  await tick(b).focus();
  await waitPreview(b);
  await pause(500);
  const settledAnimations = await animations();
  check('Settled navigation has no looping animation and preserves original history, memory, permissions and credentials',
    settledAnimations.every(animation => Number.isFinite(animation.iterations) && animation.state !== 'running') && intact(), settledAnimations);
  const tasks = await page.evaluate(() => window.grokbot.listTasks());
  const screens = await page.evaluate(() => window.grokbot.screenList());
  check('The entire isolated motion flow calls no external service and starts no model task or screen',
    tasks.tasks.length === 0 && screens.length === 0 && errors.length === 0 && requests.length === 0 && intact());
}

(async () => {
  try { await run(); }
  catch (error) {
    failure = error;
    console.error(error.stack);
    if (page) {
      await shot('failure').catch(() => {});
      failureState = await page.evaluate(() => ({ preview: { hidden: document.querySelector('#chat-history-preview').hidden,
        motion: document.querySelector('#chat-history-preview').dataset.motion, text: document.querySelector('#chat-history-preview').textContent },
      rail: { scrollTop: document.querySelector('#chat-history-rail').scrollTop, height: document.querySelector('#chat-history-rail').clientHeight,
        peeking: document.querySelector('#chat-history-rail').dataset.peeking }, focused: { id: document.activeElement.id,
        tag: document.activeElement.tagName, index: document.activeElement.dataset.questionIndex } })).catch(() => null);
    }
  } finally {
    if (app) await app.close().catch(error => { failure ||= error; app.process().kill('SIGKILL'); });
    fs.rmSync(data, { recursive: true, force: true });
    const receipt = { ok: !failure, at: new Date().toISOString(), sourceRoot: repo, selectedApp: appPath || null,
      environment: 'Real isolated Electron/DOM/preload/main/disk; owned 120+14-question histories and explicit native snapshot text update/restore; no models, accounts or channel credentials',
      identity, temporaryProfileRemoved: !fs.existsSync(data), passed: checks.length, failed: failure ? 1 : 0,
      checks, errors, requests, probes, geometries, pointerLog, screenshots,
      limitation: 'Bounded behavior, geometry and reduced-motion checks. Critical pointer stimuli use real browser input timestamps and at most three recorded attempts; driver events outside production timing budgets are invalid, never counted as product passes. No packet-capture claim. CX Luna owns visual acceptance.' };
    if (failure) { receipt.failure = failure.message; receipt.failureState = failureState; }
    fs.writeFileSync(path.join(out, 'chat-history-motion-verification.json'), JSON.stringify(receipt, null, 2) + '\n');
    console.log(checks.length + (failure ? ' checks passed before failure' : '/' + checks.length + ' passed'));
    if (failure) process.exitCode = 1;
  }
})();
