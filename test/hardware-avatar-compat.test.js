'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { HardwareAvatarRenderer } = require('../src/hardware-avatar');
const characters = require('../renderer/openbot-characters').characters;
const agents = require('../renderer/openbot-agent-avatars').ids;
const ids = ['orbit', 'sprout', 'pebble', 'wink', 'luma', 'nook', 'peek', ...characters.map(c => 'pal-' + c.id), ...agents];
test('native avatar admission accepts the current family, aliases and Agent identities, and rejects path input', async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-admission-'));
  let attempts = 0;
  class BoundaryWindow { constructor() { attempts++; throw Error('native window boundary'); } }
  const renderer = new HardwareAvatarRenderer({ BrowserWindow: BoundaryWindow, root: path.resolve(__dirname, '..'), cacheDir, ffmpeg: process.execPath });
  t.after(() => { renderer.close(); fs.rmSync(cacheDir, { recursive: true, force: true }); });
  for (const avatar of ids) await assert.rejects(renderer.render({ avatar, name: 'fixture', pose: 'idle' }), { code: 'COMPANION_RENDER_FAILED' });
  assert.equal(attempts, ids.length);
  for (const avatar of ['../../secret', 'agent-unknown', '__proto__']) await assert.rejects(renderer.render({ avatar, name: 'fixture' }), { code: 'COMPANION_RENDER_INPUT_INVALID' });
  assert.equal(attempts, ids.length);
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});
test('real export page renders every current identity and waits for local image decoding before readiness', { timeout: 30000 }, async t => {
  const { chromium } = require('playwright-core');
  const executablePath = process.env.OPENBOT_TEST_BROWSER_EXECUTABLE || chromium.executablePath();
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 160, height: 160 } });
  const remote = [], errors = [];
  page.on('request', request => { if (/^https?:/.test(request.url())) remote.push(request.url()); });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(pathToFileURL(path.join(__dirname, '../renderer/hardware-avatar-render.html')).href);
  for (const avatar of ids) {
    const value = await page.evaluate(async avatar => {
      const result = await window.OpenBotHardwareAvatar.render({ avatar, name: '<literal>', profile: 'avatar-only', pose: 'idle' });
      return { result, ready: document.body.dataset.hardwareAvatarReady,
        images: Array.from(document.querySelectorAll('#pet-avatar img')).map(image => ({ loaded: image.complete && image.naturalWidth > 0 })) };
    }, avatar);
    assert.equal(value.result.avatar, avatar);
    assert.equal(value.result.width, 160);
    assert.equal(value.result.height, 160);
    assert.equal(value.result.overflow, false);
    assert.equal(value.result.nameHasMarkup, false);
    assert.equal(value.ready, 'true');
    assert(value.images.every(image => image.loaded), avatar + ' images must decode before readiness');
    if (agents.includes(avatar)) assert.equal(value.images.length, 2);
    if (avatar === 'orbit' || avatar === 'pal-capsule') assert.deepEqual(value.result.hardwarePlush, { asset: 'idle.png', frame: 208 });
  }
  const dual = await page.evaluate(async () => {
    const result = await window.OpenBotHardwareAvatar.render({ avatar: 'pal-tuantuan', secondaryAvatar: 'pal-ghost', name: 'Dual', profile: 'avatar-only', pose: 'idle' });
    await window.OpenBotHardwareAvatar.setTime(1125);
    return {
      result,
      dualAttr: document.documentElement.dataset.dualPets,
      avatars: document.querySelectorAll('#pet-touch .ob-avatar').length
    };
  });
  assert.equal(dual.dualAttr, 'true');
  assert.equal(dual.avatars, 2);
  assert.equal(dual.result.overflow, false);

  const triad = await page.evaluate(async () => {
    const result = await window.OpenBotHardwareAvatar.render({
      pets: [
        { avatar: 'pal-clawd', name: 'Clawd', pose: 'idle' },
        { avatar: 'pal-deepseek-whale', name: 'Whale', pose: 'working' },
        { avatar: 'pal-openai-spark', name: 'Spark', pose: 'idle' }
      ],
      profile: 'avatar-only'
    });
    await window.OpenBotHardwareAvatar.setTime(1500);
    return {
      result,
      petCountAttr: document.documentElement.dataset.petCount,
      multiAttr: document.documentElement.dataset.multiPets,
      avatars: document.querySelectorAll('#pet-touch .ob-avatar').length
    };
  });
  assert.equal(triad.petCountAttr, '3');
  assert.equal(triad.multiAttr, 'true');
  assert.equal(triad.avatars, 3);
  assert.equal(triad.result.overflow, false);

  const quad = await page.evaluate(async () => {
    const result = await window.OpenBotHardwareAvatar.render({
      pets: [
        { avatar: 'pal-clawd', name: 'Clawd', pose: 'idle' },
        { avatar: 'pal-deepseek-whale', name: 'Whale', pose: 'idle' },
        { avatar: 'pal-openai-spark', name: 'Spark', pose: 'waiting' },
        { avatar: 'pal-grok-saturn', name: 'Saturn', pose: 'idle' }
      ],
      profile: 'avatar-only'
    });
    await window.OpenBotHardwareAvatar.setTime(2250);
    return {
      result,
      petCountAttr: document.documentElement.dataset.petCount,
      multiAttr: document.documentElement.dataset.multiPets,
      avatars: document.querySelectorAll('#pet-touch .ob-avatar').length,
      bubbleText: document.getElementById('hw-pet-bubble').textContent
    };
  });
  assert.equal(quad.petCountAttr, '4');
  assert.equal(quad.multiAttr, 'true');
  assert.equal(quad.avatars, 4);
  assert.equal(quad.result.overflow, false);
  assert(quad.bubbleText.includes('待审批'), 'Waiting pet must show approval alert in hardware bubble');

  assert.deepEqual(remote, []);
  assert.deepEqual(errors, []);
});
