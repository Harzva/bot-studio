'use strict';
// Headless renderer regression, not actual native capture acceptance.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { openGameSpaceService } = require('../src/game-space-service');

test('idle recording polls preserve the owner select; changed capability and errors still update', { timeout: 20000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-recording-poll-'));
  const bots = [{ id: 'a', name: 'First Bot' }, { id: 'b', name: 'Second Bot' }];
  const organization = { state: () => ({ bots, spaces: [{ id: 's', name: 'Review', memberBotIds: ['a', 'b'] }], instances: [] }) };
  const service = openGameSpaceService({ home, organization });
  let browser;
  try {
    await service.command({ type: 'create-hall', expectedRevision: service.state().revision,
      spaceId: 's', name: 'Rails review', botIds: ['a', 'b'], gameId: 'rails', controller: 'rules' });
    const state = service.state();
    assert.equal(state.halls.length, 1);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.setContent('<!doctype html><html><body></body></html>');
    await page.evaluate(({ state, bots }) => {
      window.statusCalls = 0;
      window.statusFailure = '';
      window.recordingStatus = { ok: true, supported: true, plugin: { installed: true, enabled: true }, bots, active: null, recent: null, recordings: [] };
      window.grokbot = {
        gameSpaceState: async () => state,
        gameSpaceCommand: async () => ({ ok: true }),
        gameRoomRecording: async () => {
          window.statusCalls++;
          if (window.statusFailure) throw new Error(window.statusFailure);
          return structuredClone(window.recordingStatus);
        },
        onGameRoomRecordingChanged: callback => { window.recordingChanged = callback; return () => {}; },
        onGameSpaceChanged: () => () => {}
      };
    }, { state, bots });
    await page.addScriptTag({ path: path.resolve(__dirname, '../renderer/openbot-game-space.js') });
    await page.evaluate(() => window.OpenBotGameSpace.open());
    await page.locator('#obgs-view-hall').click();
    await page.locator('[data-gs-action="select-hall"]').first().click();
    await page.locator('[data-gs-action="toggle-recording-setup"]').click();
    await page.waitForFunction(() => window.statusCalls >= 2);
    await page.evaluate(() => { window.selectBeforePoll = document.querySelector('#obgs-recording-owner'); window.pollStart = window.statusCalls; });
    await page.waitForFunction(() => window.statusCalls >= window.pollStart + 2);
    assert.equal(await page.evaluate(() => window.selectBeforePoll === document.querySelector('#obgs-recording-owner') && window.selectBeforePoll.isConnected), true);
    await page.locator('#obgs-recording-owner').selectOption('b');
    assert.equal(await page.locator('#obgs-recording-owner').inputValue(), 'b');
    await page.evaluate(() => {
      window.selectBeforeChange = document.querySelector('#obgs-recording-owner');
      window.recordingStatus.plugin.enabled = false;
      window.recordingChanged(structuredClone(window.recordingStatus));
    });
    assert.equal(await page.evaluate(() => window.selectBeforeChange.isConnected), false);
    assert.equal(await page.locator('#obgs-recording-owner').inputValue(), 'b');
    await page.evaluate(() => { window.statusFailure = 'Recording service unavailable'; });
    await page.waitForFunction(() => document.body.textContent.includes('Recording service unavailable'));
    await page.evaluate(() => { window.selectBeforeErrorPoll = document.querySelector('#obgs-recording-owner'); window.pollStart = window.statusCalls; });
    await page.waitForFunction(() => window.statusCalls >= window.pollStart + 2);
    assert.equal(await page.evaluate(() => window.selectBeforeErrorPoll === document.querySelector('#obgs-recording-owner')), true);
    await page.evaluate(() => { window.statusFailure = ''; });
    await page.waitForFunction(() => !document.body.textContent.includes('Recording service unavailable'));
    assert.equal(await page.locator('#obgs-recording-owner').inputValue(), 'b');
  } finally {
    await browser?.close();
    await service.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
