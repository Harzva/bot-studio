'use strict';

// This fixture loads the ordinary host reader without installing any capture plugin.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent(`<!doctype html><div id="messages">
      <div class="msg user" data-chat-index="0">Saved screenshot</div>
      <div class="msg user" data-chat-index="1">Saved recording</div>
      </div><dialog id="preview"><header><strong id="title"></strong><button id="close">Close</button></header>
      <p id="status" hidden></p><button id="retry" hidden>Retry</button><video hidden></video>
      <footer><button id="send" hidden>Send</button></footer></dialog>`);
    await page.addStyleTag({ path: path.resolve(__dirname, '../renderer/openbot-capture-history.css') });
    await page.addScriptTag({ path: path.resolve(__dirname, '../renderer/openbot-capture-history.js') });
    const ids = { captureId: 'a'.repeat(32), recordingId: 'b'.repeat(32) };
    await page.evaluate(({captureId,recordingId}) => {
      const $ = selector => document.querySelector(selector);
      const video = $('video');
      video.load = () => {};
      window.reads = [];
      const shared = { at: 10, width: 1280, height: 720, source: 'application', targetName: 'Fixture' };
      const bot = { id: 'bot-history', messages: [
        { role: 'user', appObservation: { ...shared, captureId } },
        { role: 'user', appRecording: { ...shared, recordingId, durationSeconds: 12, bytes: 2048,
          audio: { system: true, microphone: false } } }
      ] };
      const history = window.OpenBotCaptureHistory.create({
        bridge: {
          async readAppCapture(input) {
            window.reads.push(input);
            return { ok: true, dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=' };
          },
          async readAppRecording(input) {
            window.reads.push(input);
            return { ok: true, mediaUrl: 'openbot-recording://bot-history/' + recordingId };
          }
        },
        dialog: $('#preview'), dialogTitle: $('#title'), dialogClose: $('#close'),
        dialogStatus: $('#status'), dialogRetry: $('#retry'), dialogSend: $('#send'), video
      });
      history.render(bot);
      history.render(bot);
    }, ids);

    assert.equal(await page.locator('.app-observation-thumb').count(), 1);
    assert.equal(await page.locator('.app-recording-attachment').count(), 1);
    await page.locator('.app-observation-thumb img:not([hidden])').waitFor();
    await page.locator('.app-observation-thumb').click();
    await page.locator('#app-observation-viewer[open]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.app-recording-attachment').click();
    await page.locator('#preview[open] video:not([hidden])').waitFor();
    assert.equal(await page.locator('video').getAttribute('src'), 'openbot-recording://bot-history/' + ids.recordingId);
    assert.equal(await page.locator('#send').isVisible(), false);
    await page.locator('#close').click();
    await page.waitForFunction(() => !document.querySelector('video').hasAttribute('src'));
    assert.equal(await page.locator('video').getAttribute('src'), null);
    assert.deepEqual(await page.evaluate(() => window.reads), [
      { botId: 'bot-history', captureId: ids.captureId },
      { botId: 'bot-history', recordingId: ids.recordingId }
    ]);
    assert.deepEqual(errors, []);
    console.log('Host-only screenshot and video reading passed without capture assets');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
