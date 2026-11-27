'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');
const { buildUserInputFormCard } = require('../src/a2ui-interactive-cards');

const ROOT = path.resolve(__dirname, '..');

test('main.js, preload.js, and renderer/index.html wire live AG-UI activity strips and A2UI requestUserInput', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');

  assert.match(mainSrc, /const pendingUserInputs = new Map\(\);/);
  assert.match(mainSrc, /function requestAgentUserInput\(/);
  assert.match(mainSrc, /handle\('a2ui:respond-user-input'/);
  assert.match(mainSrc, /buildUserInputFormCard\(/);
  assert.match(mainSrc, /buildApprovalCard\(/);
  assert.match(mainSrc, /pendingUserInputs\.clear\(\)/);
  assert.match(mainSrc, /'TEXT_MESSAGE_CONTENT'/);
  assert.match(mainSrc, /target\.send\('llm:delta', \{ streamId, botId, text: aguiEvent\.delta/);
  assert.match(mainSrc, /!controller\?\.aguiTextStreaming/);
  assert.match(preloadSrc, /respondA2uiUserInput:\s*\(req\)\s*=>\s*ipcRenderer\.invoke\('a2ui:respond-user-input',\s*req\)/);
  assert.match(preloadSrc, /onAguiEvent:\s*\(cb\)\s*=>\s*subscribe\('llm:agui-event',\s*cb\)/);
  assert.match(htmlSrc, /function showAguiActivity\(/);
  assert.match(htmlSrc, /bridge\.onAguiEvent\(/);
  assert.match(htmlSrc, /mountActivityStrip\(/);
  assert.match(htmlSrc, /bridge\.respondA2uiUserInput\(/);
});

test('renderer mounts generic collapsed AG-UI strip and submits interactive Codex user_input card', async () => {
  const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  assert.equal(fs.existsSync(chromePath), true, 'Google Chrome binary is required for Wave 3 UI E2E');
  const browser = await chromium.launch({
    executablePath: chromePath,
    args: ['--disable-background-networking'],
  });
  const errors = [];
  const outbound = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 }, colorScheme: 'light' });
    await page.route(/^https?:/i, route => {
      outbound.push(route.request().url());
      return route.abort();
    });
    await page.addInitScript(() => {
      let currentBridge;
      const aguiListeners = [];
      window.__wave3Mock = {
        submitted: [],
        emitAgui(ev) {
          for (const listener of aguiListeners) listener(ev);
        },
      };
      Object.defineProperty(window, 'grokbot', {
        configurable: true,
        enumerable: true,
        get() { return currentBridge; },
        set(next) {
          currentBridge = next;
          if (next && typeof next === 'object') {
            next.onAguiEvent = cb => { aguiListeners.push(cb); };
            next.respondA2uiUserInput = async req => {
              window.__wave3Mock.submitted.push(req);
              return { ok: true, actionId: req.actionId };
            };
          }
        },
      });
    });

    await seed(page, {
      root: ROOT,
      errors,
      language: 'zh-CN',
      initialMessages: [{ id: 'm1', role: 'user', text: '测试 AG-UI 与表单交互' }],
    });

    await page.evaluate(() => {
      window.__wave3Mock.emitAgui({
        type: 'ACTIVITY_SNAPSHOT',
        streamId: 'stream-wave3',
        botId: 'ui_bot',
        messageId: 'activity:generic-1',
        activityType: 'generic',
        replace: true,
        content: {
          title: '底层诊断摘要',
          sourceType: 'custom/probe',
          status: 'running',
        },
      });
    });

    const genericStrip = page.locator('.ob-activity-strip[data-activity-type="generic"]');
    await genericStrip.waitFor({ timeout: 5000 });
    assert.equal(await genericStrip.evaluate(el => el.open), false, 'generic strip defaults to collapsed');
    await genericStrip.locator('summary').click();
    assert.equal(await genericStrip.evaluate(el => el.open), true);
    assert.match(await genericStrip.innerText(), /custom\/probe/);

    const card = buildUserInputFormCard({
      requestId: 'req_wave3_e2e',
      botId: 'ui_bot',
      title: '确认发布参数',
      questions: [
        {
          id: 'env',
          header: '环境',
          question: '选择目标部署环境',
          options: [{ label: 'staging' }, { label: 'prod' }],
        },
        {
          id: 'note',
          header: '备注',
          question: '请输入发布备注',
          isOther: true,
        },
      ],
    });

    await page.evaluate(inputCard => {
      window.__wave3Mock.emitAgui({
        type: 'ACTIVITY_SNAPSHOT',
        streamId: 'stream-wave3',
        botId: 'ui_bot',
        messageId: inputCard.cardId,
        activityType: 'user_input',
        replace: true,
        content: { ...inputCard, status: 'pending' },
      });
    }, card);

    const userInputStrip = page.locator('.ob-activity-strip[data-activity-type="user_input"]');
    await userInputStrip.waitFor({ timeout: 5000 });
    assert.equal(await userInputStrip.evaluate(el => el.open), true, 'user_input strip defaults to expanded');

    await page.selectOption('#ob-act-q-env', 'staging');
    await page.fill('#ob-act-q-note', 'verified in wave3');
    await userInputStrip.locator('.ob-activity-action-btn[data-action-id="submit"]').click();

    await page.waitForFunction(() => window.__wave3Mock.submitted.length === 1);
    const submitted = await page.evaluate(() => window.__wave3Mock.submitted);
    assert.deepEqual(submitted, [{
      requestId: 'req_wave3_e2e',
      cardId: 'user-input:req_wave3_e2e',
      actionId: 'submit',
      operationId: 'user-input:submit:req_wave3_e2e',
      payload: {
        answers: {
          env: { answers: ['staging'] },
          note: { answers: ['verified in wave3'] },
        },
      },
    }]);

    await page.waitForFunction(() => !document.querySelector('.ob-activity-strip[data-activity-type="user_input"]'));
    assert.deepEqual(outbound, []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
