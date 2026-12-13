'use strict';
// Real isolated Electron with owned media metadata. No media is read or opened,
// no provider is configured, and no user's profile or application is touched.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { appAction } = require('./ui-helpers');

const repo = path.resolve(__dirname, '..');
const selectedApp = process.argv[2] && path.resolve(process.argv[2]);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-history-media-data-'));
const out = process.env.OPENBOT_HISTORY_MEDIA_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-history-media-evidence-'));
fs.mkdirSync(out, { recursive: true });
const checks = [], errors = [], networkRequests = [], screenshots = [], paints = [];
let app, page, identity, failure;
const botId = 'media_primary';
const questions = [
  '文字里提到视频与 https://example.invalid/movie.mp4，不是媒体附件。',
  '查看演示视频。', '查看参考图片。', '听一下访谈录音。', '这一段有三种媒体。', '一份非媒体报告。'
];
const files = [
  { id: 'file_video', name: '演示.mp4', kind: 'video', size: 1234 },
  { id: 'file_image', name: '参考.png', kind: 'image', size: 1234 },
  { id: 'f_audio_task', taskId: 'audio_task', name: '访谈.m4a', kind: 'audio', size: 1234 },
  { id: 'file_unknown', name: '报告.pdf', kind: 'pdf', size: 1234 }
];
const messages = [];
function card(id, name, kind) {
  return { id, role: 'bot', kind: 'file-card', text: '把文件「' + name + '」递给你查看。', fileView: { name, kind }, ts: 1700000000000 + messages.length };
}
questions.forEach((text, index) => {
  messages.push({ id: 'q_' + index, role: 'user', text, ts: 1700000000000 + index * 2000 });
  messages.push({ id: 'a_' + index, role: 'bot', text: '资料说明 ' + (index + 1) + '\n\n' + ('这段是自有验收资料，保留当前阅读位置，再继续下一段。\n').repeat(10), ts: 1700000001000 + index * 2000 });
  if (index === 1) messages.push(card('video_card', '演示.mp4', 'video'));
  if (index === 2) messages.push(card('image_card', '参考.png', 'image'));
  if (index === 3) messages.push({ id: 'audio_result', role: 'bot', kind: 'task', taskId: 'audio_task', text: '录音产物已完成。', ts: 1700000007100 });
  if (index === 4) messages.push(card('mixed_video', '演示.mp4', 'video'), card('mixed_image', '参考.png', 'image'), card('mixed_audio', '访谈.m4a', 'audio'));
  if (index === 5) messages.push(card('unknown_card', '报告.pdf', 'pdf'));
});
const initialMessages = JSON.parse(JSON.stringify(messages));
new Store(data).save({ bots: [{ id: botId, name: '媒体资料主脑', avatar: 'orbit', color: '#5b8cff', model: 'owned-no-provider',
  toolsEnabled: false, containerEnabled: false, executionLocation: 'local', messages, files, skills: [], persona: '',
  channels: {}, memory: { profile: '', journal: [] } }], primaryBotId: botId, activeId: botId,
  orgMinimal: false, view: 'chat', chatHistorySide: 'left', shared: { files: [], skills: [] } });
const saved = () => JSON.parse(fs.readFileSync(path.join(data, 'bots.json'), 'utf8'));
const tick = index => page.locator('#chat-history-rail .chat-history-rail-item[data-question-index="' + index + '"]');
const preview = () => page.locator('#chat-history-preview');
const check = (name, ok, detail) => {
  assert.ok(ok, name + (detail ? '\n' + JSON.stringify(detail) : ''));
  checks.push(name); console.log('PASS ' + name);
};
async function until(fn, label) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await fn()) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw Error('Timeout: ' + label);
}
async function settle() { await page.waitForTimeout(190); }
async function outside() {
  const bounds = await page.locator('#chat-input').boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
}
async function closePreview() {
  await outside(); await page.locator('#chat-input').focus();
  await until(() => preview().isHidden(), 'preview closes');
}
async function focusPreview(index) {
  await outside(); await tick(index).focus();
  await until(async () => await preview().isVisible() &&
    await preview().locator('.chat-history-preview-question').textContent() === questions[index], 'preview ' + index);
  await settle();
}
async function paint(index) {
  return tick(index).evaluate(element => {
    const css = getComputedStyle(element, '::before');
    const sample = document.createElement('span'); element.append(sample);
    const token = name => { sample.style.background = 'var(--ob-history-media-' + name + ')'; return getComputedStyle(sample).backgroundColor; };
    const colors = { video: token('video'), image: token('image'), audio: token('audio') };
    sample.remove();
    return { backgroundColor: css.backgroundColor, backgroundImage: css.backgroundImage, width: parseFloat(css.width), colors };
  });
}
const samePaint = (a, b) => a.backgroundColor === b.backgroundColor && a.backgroundImage === b.backgroundImage;
const rgb = value => (value.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
function semanticColor(kind, color) {
  const [r, g, b] = rgb(color);
  if (kind === 'video') return r > g + 30 && r > b + 15;
  if (kind === 'image') return b > r + 30 && b > g + 15;
  if (kind === 'audio') return b > g + 25 && r > g + 15;
  return Math.max(r, g, b) - Math.min(r, g, b) < 25;
}
async function shot(name) {
  await page.screenshot({ path: path.join(out, name + '.png') }); screenshots.push(name + '.png');
}
async function snapshot(value) {
  await (await app.browserWindow(page)).evaluate((win, state) => win.webContents.send('state:changed', state), value);
  await until(() => JSON.stringify(saved().bots[0].messages) === JSON.stringify(value.bots[0].messages), 'owned real state snapshot persisted');
}

(async () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
  env.OPENBOT_USERDATA = data;
  app = await _electron.launch({ executablePath: selectedApp ? path.join(selectedApp, 'Contents/MacOS/OpenBot') : require('electron'),
    args: selectedApp ? [] : [repo], cwd: repo, env, timeout: 45000 });
  page = await app.firstWindow(); page.setDefaultTimeout(6500);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) networkRequests.push(request.url()); });
  await page.waitForSelector('#chat-input');
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  identity = await app.evaluate(({ app }) => ({ appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged, version: app.getVersion() }));
  assert.equal(identity.userData, data); assert.equal(identity.packaged, Boolean(selectedApp));
  const info = await page.evaluate(() => window.grokbot.info());
  identity.build = { sourceSha256: info.runtime.build.sourceSha256, status: info.runtime.build.status };
  assert.equal((await page.evaluate(() => window.grokbot.getConfig())).hasKey, false);
  await until(() => tick(5).count(), 'six question ticks');
  check('The rail retains one navigation anchor per question while aggregating its reply and task media',
    await page.locator('#chat-history-rail .chat-history-rail-item').count() === 6 &&
    await page.locator('#chat-history-rail .chat-history-rail-item').count() === 6);
  const types = await page.locator('#chat-history-rail .chat-history-rail-item').evaluateAll(items => items.map(item => item.dataset.mediaTypes));
  check('Explicit media metadata and task output files classify video, image, audio and mixed turns',
    JSON.stringify(types) === JSON.stringify(['text', 'video', 'image', 'audio', 'video image audio', 'text']), types);
  check('A prose media word or URL and an unsupported file do not become a false media marker', types[0] === 'text' && types[5] === 'text');
  for (const [index, labels] of [[1, ['视频']], [2, ['图片']], [3, ['音频']], [4, ['视频', '图片', '音频']]]) {
    const aria = await tick(index).getAttribute('aria-label'), title = await tick(index).getAttribute('title');
    assert.ok(labels.every(label => aria.includes(label) && title.includes(label)), 'type text in tick semantics ' + index);
  }
  check('Media type names are available in accessible labels and titles as well as color', true);

  for (const theme of ['light', 'dark']) {
    await closePreview(); await page.emulateMedia({ colorScheme: theme }); await settle();
    const textPaint = await paint(0);
    check(theme + ' text remains neutral grey', semanticColor('text', textPaint.backgroundColor), textPaint);
    for (const [index, kind] of [[1, 'video'], [2, 'image'], [3, 'audio']]) {
      await closePreview();
      const idle = await paint(index);
      assert.equal(idle.backgroundColor, idle.colors[kind], 'idle category paint ' + kind);
      assert.ok(semanticColor(kind, idle.backgroundColor), 'requested category hue ' + kind);
      await tick(index).hover(); await settle(); const hover = await paint(index);
      await tick(index).focus(); await settle(); const focus = await paint(index);
      await tick(index).click();
      await until(async () => await tick(index).getAttribute('aria-current') === 'location', 'current question ' + index);
      await settle(); const current = await paint(index);
      paints.push({ theme, index, kind, idle, hover, focus, current });
      assert.ok(samePaint(idle, hover) && samePaint(idle, focus) && samePaint(idle, current), 'category survives interactive states ' + kind);
      assert.equal(current.width, 26, 'current location still uses the established long tick');
    }
    check(theme + ' video red, image blue and audio purple persist on hover, focus and current location', true);
    const mixed = await paint(4);
    assert.ok(mixed.backgroundImage.startsWith('linear-gradient('));
    assert.ok(Object.values(mixed.colors).every(color => mixed.backgroundImage.includes(color)), 'all mixed colors remain visible');
    check(theme + ' a mixed turn keeps separate video/image/audio color segments', true, mixed);
    await focusPreview(4);
    const caption = preview().locator('.chat-history-preview-media');
    const captionText = await caption.innerText();
    check(theme + ' the mixed preview states its media types in readable text', await caption.isVisible() &&
      ['视频', '图片', '音频'].every(label => captionText.includes(label)));
    await shot('media-' + theme + '-mixed-preview');
  }

  await closePreview(); await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await tick(1).click(); await until(async () => await tick(1).getAttribute('aria-current') === 'location', 'reading video turn');
  await focusPreview(1);
  const before = saved();
  const beforeOffset = await page.locator('#messages .msg.user[data-question-index="1"]').evaluate(node => node.getBoundingClientRect().top);
  const changed = JSON.parse(JSON.stringify(before));
  const insertion = changed.bots[0].messages.findIndex(message => message.id === 'q_2');
  changed.bots[0].messages.splice(insertion, 0, card('late_image_card', '参考.png', 'image'));
  await snapshot(changed);
  await until(async () => await tick(1).getAttribute('data-media-types') === 'video image', 'snapshot updates segment media');
  const afterOffset = await page.locator('#messages .msg.user[data-question-index="1"]').evaluate(node => node.getBoundingClientRect().top);
  check('A real native same-Bot snapshot adds a new modality without losing reading position, keyboard focus or preview',
    Math.abs(afterOffset - beforeOffset) <= 3 && await preview().isVisible() &&
    await tick(1).evaluate(node => node === document.activeElement) &&
    (await preview().locator('.chat-history-preview-media').innerText()).includes('图片'), { beforeOffset, afterOffset });
  await snapshot(before);
  await until(async () => await tick(1).getAttribute('data-media-types') === 'video', 'owned snapshot restored');
  check('Modality decoration and explicit snapshot restoration do not rewrite original messages',
    JSON.stringify(saved().bots[0].messages) === JSON.stringify(initialMessages));
  await closePreview();
  await appAction(page, '#btn-settings'); await page.locator('#set-tab-general').click();
  await page.locator('#s-history-side').selectOption('right'); await page.locator('#set-close').click();
  await focusPreview(3);
  const rightBounds = await tick(3).boundingBox(), previewBounds = await preview().boundingBox();
  check('Right-side navigation keeps the same audio marker and opens the preview toward the conversation',
    await page.locator('body').getAttribute('data-history-side') === 'right' && previewBounds.x + previewBounds.width <= rightBounds.x + 1 &&
    semanticColor('audio', (await paint(3)).backgroundColor));
  check('Reduced motion retains color and keyboard-accessible media previews without tick transitions',
    await tick(3).evaluate(node => getComputedStyle(node, '::before').transitionDuration.split(',').every(value => parseFloat(value) === 0)));
  await focusPreview(0);
  check('Pure text previews keep the original compact layout without an empty media caption',
    await preview().locator('.chat-history-preview-media').isHidden());
  await shot('media-right-reduced-motion-text-preview');
  check('No model/network request, media load or uncaught renderer error occurred', errors.length === 0 && networkRequests.length === 0, { errors, networkRequests });
})().catch(error => { failure = error; console.error(error.stack); }).finally(async () => {
  if (page && failure) await page.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {});
  if (app) await app.close().catch(() => {});
  fs.rmSync(data, { recursive: true, force: true });
  fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify({ ok: !failure, identity, passed: checks.length, checks,
    errors, networkRequests, paints, screenshots, temporaryProfileRemoved: !fs.existsSync(data), failure: failure && failure.message,
    fixture: 'Owned synthetic media metadata, real Electron DOM/preload/main/disk and explicit native state snapshots; files are not opened and no model credentials are configured.' }, null, 2) + '\n');
  console.log(checks.length + ' checks; evidence ' + out); process.exitCode = failure ? 1 : 0;
});
