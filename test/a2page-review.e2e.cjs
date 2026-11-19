'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { build } = require('esbuild');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const title = 'Release plan';
const surface = {
  version: '1.0',
  createSurface: {
    surfaceId: 'page',
    catalogId: 'https://github.com/Harzva/A2Page/catalogs/page-v1',
    components: [
      { id: 'root', component: 'Column', children: ['first', 'second'] },
      { id: 'first', component: 'Text', text: 'Same paragraph' },
      { id: 'second', component: 'Text', text: 'Same paragraph' },
    ],
  },
};

function mountFixture({ chinese, title, surface }) {
  const root = document.querySelector('#bot-pages-panel');
  const actor = (botId, disambiguator) => ({ kind: 'bot', name: 'Alex', botId, avatar: botId, disambiguator });
  const first = actor('alex-one', 'desk');
  const second = actor('alex-two', 'studio');
  const comment = (id, revision, blockKey, actor, comment, quote = 'Same paragraph') =>
    ({ id, revision, blockKey, actor, comment, quote });
  const snapshot = revision => ({ id: 'release', revision, title, surface });
  const fixture = window.fixture = {
    calls: [], updates: [], requests: [], revision: 3, confirmation: 'opaque-initial', rejectComment: false, rejectAdoption: false,
    comments: [
      comment('desk-note', 3, 'second', first, 'Clarify timing'),
      comment('studio-note', 3, 'second', second, 'Name a reviewer'),
      comment('history', 2, 'second', first, 'Old wording', 'Earlier paragraph'),
    ],
  };
  const tr = (zh, en) => chinese ? zh : en;
  fixture.controller = window.OpenBotPages.mountConsole({
    root, tr,
    bridge: {
      async listBotPages() {
        return {
          items: [snapshot(fixture.revision), { id: 'other', title: 'Other plan', revision: 1 }],
          references: { 'old-card': { id: 'release', title } },
        };
      },
      async openBotPage(owner, id) {
        return id === 'release' ? snapshot(fixture.revision) : { id, title: 'Other plan', revision: 1, surface };
      },
      async reviewBotPage(input) {
        fixture.calls.push(input);
        assertOwner(input);
        if (input.action === 'get') {
          if (input.pageId === 'other') {
            return { pageId: 'other', revision: 1, title: 'Other plan', blocks: [], comments: [], reviewers: [], requests: [] };
          }
          if (input.revision !== fixture.revision) throw new Error('Error: 页面版本已更新，请打开最新版重新核对。');
          const result = {
            pageId: input.pageId, revision: fixture.revision, title,
            blocks: ['first', 'second'].map(blockKey => ({ blockKey, text: 'Same paragraph' })),
            comments: structuredClone(fixture.comments),
            reviewers: [first, second].map(item => ({ ...item, id: item.botId, eligible: true, confirmation: fixture.confirmation })).concat({
              id: 'disabled', name: 'Busy Bot', eligible: false, reason: 'PAGE_REVIEW_MODEL',
            }),
            requests: structuredClone(fixture.requests),
          };
          if (fixture.deferRead) await new Promise(resolve => { fixture.releaseRead = resolve; });
          return result;
        }
        if (input.action === 'start') {
          if (input.confirmation !== fixture.confirmation) throw new Error('PAGE_REVIEW_CONFIRMATION_STALE');
          const request = { id: input.requestId, status: 'running', revision: input.revision, actor: input.reviewerId === first.botId ? first : second };
          fixture.requests.push(request);
          return { request: structuredClone(request) };
        }
        if (input.action === 'cancel') {
          const request = fixture.requests.find(item => item.id === input.requestId);
          request.status = 'canceled';
          return { request: structuredClone(request) };
        }
        if (input.action === 'comment') {
          if (fixture.rejectComment) throw new Error('internal fixture error');
          const row = comment('user-note', input.revision, input.blockKey, { kind: 'user', name: '你' }, input.comment);
          fixture.comments.push(row);
          return { comment: row };
        }
        throw new Error('Unexpected renderer action: ' + input.action);
      },
    },
    openPane() { fixture.show(true); },
    submit(ownerBotId, prompt, operation) { fixture.updates.push({ ownerBotId, prompt, operation }); return true; },
    async submitReview(ownerBotId, page, commentIds) {
      fixture.updates.push({ ownerBotId, pageId: page.id, revision: page.revision, commentIds });
      if (fixture.rejectAdoption) throw new Error('Error: 页面版本已更新，请打开最新版重新核对。');
      return true;
    },
    onReferences() {
      const message = document.querySelector('.msg-body');
      message.replaceChildren();
      fixture.controller.renderCard(message, {
        id: 'old-card', role: 'bot', text: 'Saved\n\n```a2page\n' + JSON.stringify({ title, surface }) + '\n```',
      }, tr);
    },
    reviewAvatar(actor) {
      if (actor.avatar !== first.avatar) return null;
      const node = document.createElement('span');
      node.dataset.fixtureAvatar = actor.avatar;
      node.textContent = 'A';
      return node;
    },
  });
  fixture.show = visible => fixture.controller.show('owner', visible, 'personal');
  fixture.show(true);
  function assertOwner(input) {
    if (input.ownerBotId !== 'owner') throw new Error('Incorrect page owner');
  }
}

async function exercise(page, chinese) {
  const tr = (zh, en) => chinese ? zh : en;
  const root = page.locator('#bot-pages-panel');
  const review = root.locator('#ob-page-review');
  const status = review.getByRole('status');
  const calls = action => page.evaluate(action => fixture.calls.filter(call => call.action === action), action);
  const list = () => root.getByRole('button', { name: tr('返回列表', 'Back to pages') }).click();
  const open = title => root.getByRole('button', { name: new RegExp(title) }).click();
  const toggle = root.getByRole('button', { name: tr('审阅', 'Review'), exact: true });
  const reviewer = review.getByRole('combobox', { name: tr('请其他 Bot 审阅', 'Ask another Bot to review') });
  const start = review.getByRole('button', { name: tr('确认送审', 'Confirm and send review') });

  await page.getByRole('button', { name: tr('打开页面', 'Open page'), exact: true }).click();
  await root.getByRole('heading', { name: title, exact: true }).waitFor();
  await root.locator('.ob-page-surface').getByText('Same paragraph', { exact: true }).first().waitFor();
  assert.deepEqual(await calls('get'), []);
  await toggle.press('Enter');
  await reviewer.waitFor();
  assert.equal(await review.locator('h3').evaluate(node => node === document.activeElement), true);
  assert.deepEqual(await calls('start'), []);
  await reviewer.focus();
  await reviewer.selectOption('alex-two');
  assert.equal(await reviewer.evaluate(node => node === document.activeElement), true);
  assert.match(await review.locator('.ob-review-confirm').innerText(), /Alex[\s\S]*studio[\s\S]*Release plan/);
  await review.locator('.ob-review-confirm').getByText(tr('第 3 版', 'Revision 3'), { exact: false }).waitFor();
  assert.equal(await review.locator('option[value="disabled"]').isDisabled(), true);
  assert.deepEqual(await calls('start'), []);
  await page.evaluate(() => {
    fixture.confirmation = 'opaque-refreshed';
    fixture.show(false);
    fixture.show(true);
  });
  await start.press('Enter');
  await status.getByText(tr('请重新选择并确认送审。', 'Select the Bot and confirm again.'), { exact: false }).waitFor();
  assert.equal((await calls('start'))[0].confirmation, 'opaque-initial');
  assert.equal(await start.isDisabled(), true);
  assert.equal(await reviewer.inputValue(), '');
  await reviewer.selectOption('alex-two');
  const beforeStart = (await calls('get')).length;
  await start.press('Enter');
  await review.getByRole('button', { name: tr('取消审阅', 'Cancel review') }).waitFor();
  const starts = await calls('start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].reviewerId, 'alex-two');
  assert.equal(starts[1].revision, 3);
  assert.equal(starts[1].confirmation, 'opaque-refreshed');
  assert.match(starts[1].requestId, /^[0-9a-f-]{36}$/i);
  await page.waitForFunction(before => fixture.calls.filter(row => row.action === 'get').length >= before + 2, beforeStart);
  await page.evaluate(() => fixture.show(false));
  const stoppedAt = (await calls('get')).length;
  await page.clock.runFor(1700);
  assert.equal((await calls('get')).length, stoppedAt);
  await page.evaluate(() => fixture.show(true));
  await review.getByRole('button', { name: tr('取消审阅', 'Cancel review') }).click();
  await review.getByText(tr('已取消', 'Canceled'), { exact: false }).waitFor();
  assert.equal((await calls('cancel')).length, 1);

  await review.locator('summary').filter({ hasText: tr('历史批注', 'Historical comments') }).press('Enter');
  assert.equal(await review.getByRole('checkbox', { name: /Old wording/ }).isDisabled(), true);
  await review.getByText('Earlier paragraph', { exact: true }).waitFor();
  assert.equal(await review.locator('[data-fixture-avatar="alex-one"]').count() >= 1, true);
  assert.equal(await review.locator('.ob-review-avatar-fallback').getByText('A', { exact: true }).count() >= 1, true);
  const duplicate = review.getByRole('combobox', { name: tr('批注段落', 'Paragraph to comment on') });
  await duplicate.selectOption('second');
  const draft = review.getByRole('textbox', { name: tr('你的批注', 'Your comment') });
  const save = review.getByRole('button', { name: tr('保存批注', 'Save comment') });
  await draft.fill('User correction');
  await page.evaluate(() => { fixture.rejectComment = true; });
  await save.press('Enter');
  await status.getByText(tr('批注未能保存。', 'Could not save the comment.'), { exact: false }).waitFor();
  assert.equal(await draft.inputValue(), 'User correction');
  assert.equal(await save.evaluate(node => node === document.activeElement), true);
  await page.evaluate(() => { fixture.rejectComment = false; });
  await save.press('Enter');
  await review.locator('.ob-review-name').getByText(tr('你', 'You'), { exact: true }).waitFor();
  assert.equal((await calls('comment')).at(-1).blockKey, 'second');
  assert.equal(await review.getByRole('heading', { name: tr('段落 1', 'Paragraph 1') }).count(), 0);

  const first = review.getByRole('checkbox', { name: /desk.*Clarify timing/ });
  const second = review.getByRole('checkbox', { name: /studio.*Name a reviewer/ });
  const user = review.getByRole('checkbox', { name: /User correction/ });
  await first.press('Space');
  await user.check();
  assert.equal(await second.isChecked(), false);
  assert.equal(await page.evaluate(() => fixture.updates.length), 0);
  const adopt = review.getByRole('button', { name: tr('采纳并让原 Bot 更新', 'Apply selected comments and update') + ' (2)' });
  await page.evaluate(() => { fixture.rejectAdoption = true; fixture.revision = 4; });
  await adopt.press('Enter');
  await status.getByText(tr('已保留勾选', 'Your selections are kept'), { exact: false }).waitFor();
  assert.equal(await first.isChecked(), true);
  assert.equal(await first.isDisabled(), true);
  assert.equal(await user.isChecked(), true);
  assert.equal(await root.locator('.ob-page-meta').innerText().then(text => text.includes(tr('第 3 版', 'Revision 3'))), true);
  assert.deepEqual(await page.evaluate(() => fixture.updates), [
    { ownerBotId: 'owner', pageId: 'release', revision: 3, commentIds: ['desk-note', 'user-note'] },
  ]);
  await page.evaluate(() => {
    fixture.rejectAdoption = false;
    fixture.comments.push({ ...fixture.comments[0], id: 'latest', revision: 4, comment: 'Preserve the schedule' });
  });
  await review.getByRole('button', { name: tr('打开最新版', 'Open latest revision') }).click();
  await root.locator('.ob-page-meta').getByText(tr('第 4 版', 'Revision 4'), { exact: true }).waitFor();
  await review.locator('summary').filter({ hasText: tr('历史批注', 'Historical comments') }).click();
  assert.equal(await review.getByRole('checkbox', { name: /Clarify timing/ }).isDisabled(), true);
  const ordinary = root.getByRole('button', { name: tr('让 Bot 更新', 'Ask Bot to update') });
  assert.equal(await ordinary.isEnabled(), true);
  await review.getByRole('checkbox', { name: /Preserve the schedule/ }).check();
  await review.getByRole('button', { name: tr('采纳并让原 Bot 更新', 'Apply selected comments and update') + ' (1)' }).click();
  assert.equal(await ordinary.isDisabled(), true);
  await page.evaluate(() => {
    fixture.revision = 5;
    fixture.controller.finished('owner', { id: 'release', revision: 5 });
  });
  await root.locator('.ob-page-meta').getByText(tr('第 5 版', 'Revision 5'), { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.updates.at(-1)),
    { ownerBotId: 'owner', pageId: 'release', revision: 4, commentIds: ['latest'] });
  assert.equal(await ordinary.isEnabled(), true);

  await list();
  await open(title);
  await page.evaluate(() => { fixture.deferRead = true; });
  await toggle.click();
  await page.waitForFunction(() => typeof fixture.releaseRead === 'function');
  await list();
  await open('Other plan');
  await toggle.click();
  await review.getByText(tr('此版本没有可批注的段落。', 'This revision has no paragraphs to comment on.')).waitFor();
  await page.evaluate(() => fixture.releaseRead());
  await page.clock.runFor(100);
  assert.equal(await review.getByText('Clarify timing', { exact: true }).count(), 0);
  assert.equal(await root.getByRole('heading', { name: 'Other plan', exact: true }).count(), 1);
}

async function main() {
  const compiled = await build({
    absWorkingDir: root, entryPoints: ['renderer/openbot-a2ui-chat.mjs'],
    bundle: true, format: 'iife', target: 'chrome120', write: false,
  });
  const css = await fs.readFile(path.join(root, 'renderer/openbot-a2ui-chat.css'), 'utf8');
  const browser = await chromium.launch({
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
    args: ['--disable-background-networking'],
  });
  try {
    for (const colorScheme of ['light', 'dark']) {
      const chinese = colorScheme === 'light';
      const page = await browser.newPage({ viewport: { width: 380, height: 800 }, colorScheme });
      page.setDefaultTimeout(6000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      try {
        await page.route('**/*', route => route.request().url() === 'https://a2page.fixture/' ? route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
            '<style>:root{--text:light-dark(#242424,#eee);--text-2:light-dark(#575757,#bbb);--bg:Canvas;' +
            '--border:light-dark(#cfcfcf,#575757);--bg-hover:light-dark(#f4f4f4,#333);--accent:#527dbb}body{font:14px system-ui}</style>' +
            '<main class="msg" data-chat-bot-id="owner"><div class="msg-body"></div></main>' +
            '<section id="bot-pages-panel" aria-label="Pages" hidden></section>',
        }) : route.abort());
        await page.goto('https://a2page.fixture/');
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: compiled.outputFiles[0].text });
        await page.clock.install();
        await page.evaluate(mountFixture, { chinese, title, surface });
        await exercise(page, chinese);
        assert.deepEqual(errors, []);
        console.log('A2Page review fixture passed (' + colorScheme + ', ' + (chinese ? 'zh-CN' : 'en') + ')');
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
