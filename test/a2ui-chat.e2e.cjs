'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');

const out = process.argv[2];
const screenshots = [];
const surface = {
  version: '1.0',
  createSurface: {
    surfaceId: 'page',
    catalogId: 'https://github.com/Harzva/A2Page/catalogs/page-v1',
    components: [
      { id: 'root', component: 'Column', children: ['label', 'item1', 'item2', 'literal'] },
      { id: 'label', component: 'Text', text: '会后跟进', variant: 'caption' },
      { id: 'item1', component: 'CheckBox', label: '复核发布清单', value: { '@path': '/checked' } },
      { id: 'item2', component: 'CheckBox', label: '确认回滚负责人', value: { '@path': '/rollback' } },
      { id: 'literal', component: 'Text', text: '<strong>文本原样显示</strong>' },
    ],
    dataModel: { checked: false, rollback: false },
  },
};
const wire = data => '```a2ui\n' + JSON.stringify(data) + '\n```';
const reply = '已整理 **2 项**会后待确认事项。\n\n' + wire(surface);
const unsupported = structuredClone(surface);
unsupported.createSurface.components[3] = { id: 'item2', component: 'Image', url: 'https://fixture.invalid/image.png' };

async function main() {
  assert(out && path.isAbsolute(out) && out.startsWith('/Volumes/SanDisk/'), 'Pass an owned SanDisk evidence directory');
  const browser = await chromium.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--disable-background-networking'],
  });
  const errors = [];
  try {
    for (const { theme, width, language } of [
      { theme: 'light', width: 1440, language: 'zh-CN' },
      { theme: 'dark', width: 980, language: 'en' },
    ]) {
      const page = await browser.newPage({ viewport: { width, height: 860 }, colorScheme: theme });
      const outbound = [];
      await page.route(/^https?:/i, route => { outbound.push(route.request().url()); return route.abort(); });
      await seed(page, {
        errors, language,
        initialMessages: [
          { id: 'user', role: 'user', text: '把发布会后的跟进事项做成一份可勾选的清单。' },
          { id: 'valid', role: 'bot', text: reply },
        ],
      });
      const card = page.locator('#messages openbot-inline-a2ui[data-ready="true"]');
      await card.waitFor({ timeout: 5000 }).catch(async error => {
        const snapshot = await page.locator('#messages').innerText();
        throw new Error('Missing surface: ' + snapshot + '\n' + errors.join('\n'), { cause: error });
      });
      const composer = page.locator('#chat-input');
      await composer.fill('/a2ui 整理发布事项');
      const chatCount = await page.locator('#messages .msg').count();
      await composer.press('Enter');
      await page.waitForFunction(() => document.querySelector('#chat-input').value.includes('```a2ui'));
      assert.match(await composer.inputValue(), /^整理发布事项\n\n/);
      assert.match(await composer.inputValue(), /github\.com\/Harzva\/A2Page\/catalogs\/page-v1/);
      const draft = await composer.inputValue();
      await composer.dispatchEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
      assert.equal(await composer.inputValue(), draft);
      assert.equal(await page.locator('#messages .msg').count(), chatCount);
      const check = card.getByRole('checkbox', { name: '复核发布清单' });
      assert.equal(await check.isChecked(), false);
      await check.focus();
      await page.keyboard.press('Space');
      assert.equal(await check.isChecked(), true);
      await card.evaluate(view => {
        const wrapper = view.closest('.msg');
        const body = view.parentElement;
        const reply = { id: view.messageId, role: 'bot', text: view.original };
        const views = window.OpenBotA2uiChat.previousViews(wrapper, view.botId, [reply]);
        if (window.OpenBotA2uiChat.previousViews(wrapper, view.botId, [reply, reply]).size) {
          throw new Error('A duplicate message ID in the next render must not reuse checkboxes');
        }
        if (window.OpenBotA2uiChat.previousViews(wrapper, 'another-bot', [reply]).size) {
          throw new Error('Another Bot must not reuse checkboxes');
        }
        const duplicate = document.createElement('div');
        duplicate.className = 'msg-body';
        const clone = document.createElement('openbot-inline-a2ui');
        clone.botId = view.botId;
        clone.messageId = view.messageId;
        clone.dataset.ready = 'true';
        duplicate.append(clone);
        wrapper.append(duplicate);
        try {
          if (window.OpenBotA2uiChat.previousViews(wrapper, view.botId, [reply]).size) {
            throw new Error('A duplicate message ID from the previous render must not reuse checkboxes');
          }
        } finally {
          duplicate.remove();
        }
        body.replaceChildren();
        if (!window.OpenBotA2uiChat.renderReply(body, reply, views)) throw new Error('Same reply did not remount');
      });
      await check.focus();
      assert.equal(await check.isChecked(), true);
      assert.equal(await card.locator('strong').count(), 0);
      assert.match(await card.innerText(), /复核发布清单/);
      await page.getByText('<strong>文本原样显示</strong>', { exact: true }).waitFor();
      assert.match(await page.locator('#messages .msg.bot .msg-body').innerText(), /已整理 2 项/);
      const message = page.locator('#messages .msg.bot');
      const bodyBounds = await message.locator('.msg-body').boundingBox();
      const actionsBounds = await message.locator('.chat-message-actions').boundingBox();
      assert(bodyBounds && actionsBounds && actionsBounds.y >= bodyBounds.y + bodyBounds.height,
        'Existing message actions must not cover the interactive reply');
      const picture = path.join(out, 'chat-' + theme + '-' + width + '.png');
      await page.screenshot({ path: picture, animations: 'disabled' });
      screenshots.push(picture);
      assert.deepEqual(outbound, []);
      await page.close();
      const failures = await browser.newPage({ viewport: { width, height: 860 }, colorScheme: theme });
      await failures.route(/^https?:/i, route => { outbound.push(route.request().url()); return route.abort(); });
      await seed(failures, {
        errors, language,
        initialMessages: [
          { id: 'user', role: 'user', text: reply },
          { id: 'invalid', role: 'bot', text: '```a2ui\n{broken\n```' },
          { id: 'unsupported', role: 'assistant', text: wire(unsupported) },
          { id: 'stopped', role: 'bot', text: reply, stopped: true },
          { id: 'unknown', role: 'bot', text: reply, completionStatus: 'unknown' },
          { id: 'mixed-fences', role: 'bot', text: '```text\nJust an example.\n```\n' + reply },
        ],
      });
      await failures.getByText(/\{broken/).waitFor();
      assert.equal(await failures.locator('#messages openbot-inline-a2ui').count(), 0);
      assert.match(await failures.locator('#messages').innerText(), /fixture\.invalid/);
      assert.deepEqual(outbound, []);
      await failures.close();
    }
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(out, 'browser-report.json'), JSON.stringify({
      source: 'production Bot Studio renderer with an isolated fixture bridge',
      checks: [
        'A2UI v1.0 and existing Markdown summary render in a real chat',
        'Native checkbox is keyboard-operable, local only; repeated Enter does not send a drafted request',
        'Literal text cannot become HTML',
        'User, stopped, malformed, unsupported and ambiguous replies remain text',
        'Two themes and viewport sizes, no HTTP traffic or renderer exceptions',
      ],
      screenshots,
    }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
