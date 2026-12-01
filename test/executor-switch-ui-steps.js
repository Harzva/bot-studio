'use strict';

const assert = require('node:assert/strict');

const TRIGGER = '[data-executor-switch-trigger]';
const OVERLAY = '[data-executor-switch-overlay]';
const SEARCH = '[data-executor-switch-search]';
const OPTIONS = '[data-executor-switch-options]';
const SUBMIT = '[data-executor-switch-submit]';
const ENGLISH_BUILTIN_DESCRIPTIONS = Object.freeze({
  dsh: 'Default executor',
  pi: 'Optional executor',
  legacy: 'Original tool loop',
  'agent:codex': 'App Server: persistent Home session; Codex CLI: one-shot calls.',
  'agent:claude': 'Official Anthropic coding CLI with stream-json events; permissions follow the CLI configuration',
  'agent:gemini': 'Google open-source CLI; this preset uses one-shot calls; permissions follow the CLI configuration',
  'agent:kimi': 'Kimi Code; new Bots default to public ACP, while the original CLI entry point remains available; permissions follow the CLI configuration',
  'agent:qwen': 'Qwen agent; new bindings default to ACP, with the original CLI entry point retained; permissions follow the CLI configuration',
  'agent:grok': 'Grok coding CLI; output parsing supports some JSON events, and ACP is not declared; permissions follow the CLI configuration',
  'agent:agy': 'Google Antigravity agent; new bindings connect over ACP; tool permissions follow Antigravity settings and Bot Studio approval',
  'agent:pi': 'pi-coding-agent with noninteractive -p and JSON output; permissions follow the CLI configuration',
  'agent:opencode': 'Open-source coding agent with ACP server support; permissions follow the CLI configuration',
  'agent:cursor-agent': 'Cursor command-line agent; permissions follow the CLI configuration',
  'agent:goose': 'Block open-source agent; this preset uses one-shot calls; permissions follow the CLI configuration',
  'agent:copilot': 'GitHub Copilot command-line agent; permissions follow the CLI configuration',
  'agent:amp': 'Sourcegraph terminal agent; permissions follow the CLI configuration',
  'agent:aider': 'Pair-programming CLI using one-shot question and answer calls; permissions follow the CLI configuration',
  'agent:codebuddy': 'Tencent CodeBuddy CLI via public ACP; separate from WorkBuddy Desktop. Permissions follow the CLI configuration',
  'agent:cline': 'Cline CLI via public ACP; permissions follow the CLI configuration'
});

async function waitForBinding(inspect, executorId, model) {
  const deadline = Date.now() + 25000;
  let last;
  while (Date.now() < deadline) {
    last = await inspect();
    if (last && last.ok === true && last.binding && last.binding.executorId === executorId &&
        (model === undefined || last.binding.model === model) && last.state && last.state.status === 'idle') return last;
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw new Error('Timed out waiting for UI executor binding ' + executorId + ': ' + JSON.stringify(last));
}

async function waitForStatus(inspect, status) {
  const deadline = Date.now() + 35000;
  let last;
  while (Date.now() < deadline) {
    last = await inspect();
    if (last && last.ok === true && last.state && last.state.status === status) return last;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for executor state ' + status + ': ' + JSON.stringify(last));
}

async function waitForUnknownUi(page) {
  await page.waitForFunction(() => {
    const overlay = document.querySelector('[data-executor-switch-overlay]');
    const status = overlay && overlay.querySelector('.ob-executor-switch-status');
    const submit = overlay && overlay.querySelector('[data-executor-switch-submit]');
    const running = overlay && overlay.querySelector('.ob-executor-switch-running');
    const review = overlay && overlay.querySelector('.ob-executor-switch-review');
    return status && status.dataset.state === 'unknown' &&
      !/\bis running\b|正在执行/.test(status.textContent) &&
      submit && !/Saving|正在保存/.test(submit.textContent) &&
      running && running.hidden && review && !review.hidden;
  }, undefined, { timeout: 12000 });
}

async function assertUnknownReviewFitsViewport(page) {
  const layout = await page.evaluate(() => {
    const selectors = {
      dialog: '.ob-executor-switch-dialog',
      note: '[data-executor-switch-note]',
      confirm: '[data-executor-switch-confirm]',
      resolve: '[data-executor-switch-resolve]',
      footer: '.ob-executor-switch-footer',
      cancel: '[data-executor-switch-cancel]',
      submit: '[data-executor-switch-submit]'
    };
    const rectOf = node => {
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
        visible: rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden' };
    };
    const elements = Object.fromEntries(Object.entries(selectors).map(([key, selector]) => [
      key, rectOf(document.querySelector('[data-executor-switch-overlay] ' + selector))
    ]));
    return { width: innerWidth, height: innerHeight, elements };
  });
  const bounds = layout.elements.dialog;
  assert(bounds && bounds.visible, 'unknown review dialog remains visible at 980x720');
  for (const name of ['note', 'confirm', 'resolve', 'footer', 'cancel', 'submit']) {
    const rect = layout.elements[name];
    assert(rect && rect.visible, 'unknown review ' + name + ' is visible at ' + layout.width + 'x' + layout.height);
    assert(rect.left >= 0 && rect.top >= 0 && rect.right <= layout.width && rect.bottom <= layout.height,
      'unknown review ' + name + ' stays within the viewport: ' + JSON.stringify({ layout, name }));
    assert(rect.left >= bounds.left && rect.top >= bounds.top && rect.right <= bounds.right && rect.bottom <= bounds.bottom,
      'unknown review ' + name + ' stays within the dialog: ' + JSON.stringify({ layout, name }));
  }
  assert.equal(await page.locator('[data-executor-switch-note]').isEnabled(), true);
  assert.equal(await page.locator('[data-executor-switch-confirm]').isEnabled(), true);
  assert.equal(await page.locator('[data-executor-switch-resolve]').isEnabled(), false,
    'review still requires a note and explicit checkbox at the narrow viewport');
  assert.equal(await page.locator('[data-executor-switch-cancel]').isEnabled(), true,
    'the footer cancel action remains reachable at the narrow viewport');
  assert.equal(await page.locator(SUBMIT).isDisabled(), true,
    'switching remains disabled until review is complete at the narrow viewport');
}

async function waitForUiSwitchSettled(page, executorId, executorName) {
  await page.waitForFunction(({ id, name }) => {
    const overlay = document.querySelector('[data-executor-switch-overlay]');
    const status = overlay && overlay.querySelector('.ob-executor-switch-status');
    const submit = overlay && overlay.querySelector('[data-executor-switch-submit]');
    const row = overlay && overlay.querySelector('[data-executor-id="' + id + '"]');
    return status && submit && row && row.getAttribute('aria-selected') === 'true' &&
      status.textContent.includes(name) && /执行器已切换|Executor switched/.test(status.textContent) &&
      !/正在保存|Saving/.test(submit.textContent);
  }, { id: executorId, name: executorName }, { timeout: 25000 });
}

async function openPicker(page) {
  const trigger = page.locator(TRIGGER);
  await trigger.waitFor({ state: 'visible' });
  await trigger.click();
  const overlay = page.locator(OVERLAY);
  await overlay.waitFor({ state: 'visible' });
  const search = page.locator(SEARCH);
  await search.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const options = document.querySelector('[data-executor-switch-options]');
    return options && options.querySelector('[data-executor-id="pi"]') &&
      options.querySelector('[data-executor-id="agent:pi"]');
  });
  assert.equal(await search.evaluate(node => node === document.activeElement), true, 'opening the picker focuses its search field');
  return { trigger, overlay, search };
}

async function setTheme(page, theme) {
  const result = await page.evaluate(value => window.grokbot.setAppearance(value), theme);
  assert.equal(result && result.ok, true, 'the owned fixture accepts the requested appearance');
  if (theme === 'dark' || theme === 'light') assert.equal(result.effective, theme, 'the main process reports the requested effective appearance');
  const deadline = Date.now() + 30000;
  let observed;
  while (Date.now() < deadline) {
    observed = await page.evaluate(async () => ({
      appearance: await window.grokbot.getAppearance(),
      darkMedia: matchMedia('(prefers-color-scheme: dark)').matches
    }));
    if (observed.appearance.effective === result.effective && observed.darkMedia === (result.effective === 'dark')) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Appearance did not reach the renderer: ' + JSON.stringify({ requested: theme, result, observed }));
}

async function snapshotBot(page) {
  return page.evaluate(async () => {
    const state = await window.grokbot.loadState();
    const bot = state.bots.find(value => value.id === 'switcher');
    return bot && { id: bot.id, messages: bot.messages, files: bot.files, memory: bot.memory };
  });
}

async function closePicker(page, opened) {
  await page.keyboard.press('Escape');
  await opened.overlay.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement === document.querySelector('[data-executor-switch-trigger]'));
}

async function reviewUnknownInPicker({ page, opened, capture, pass, inspect, expectedReason, screenshot, checkName }) {
  const prior = await inspect();
  assert.equal(prior && prior.ok, true, JSON.stringify(prior));
  assert.equal(prior.state.status, 'unknown', 'human review starts only from a persisted unknown outcome');
  if (expectedReason) assert(String(prior.state.reason || '').includes(expectedReason),
    'unexpected unresolved execution reason: ' + JSON.stringify(prior.state.reason));

  await page.waitForFunction(() => {
    const node = document.querySelector('[data-executor-switch-overlay] .ob-executor-switch-status');
    return node && node.dataset.state === 'unknown';
  });
  const submit = page.locator(SUBMIT);
  const note = page.locator('[data-executor-switch-note]');
  const confirm = page.locator('[data-executor-switch-confirm]');
  const resolve = page.locator('[data-executor-switch-resolve]');
  await note.waitFor({ state: 'visible' });
  await resolve.waitFor({ state: 'visible' });
  assert.equal(await submit.isDisabled(), true, 'switch remains disabled until the unresolved outcome is reviewed');
  assert.equal(await resolve.isDisabled(), true, 'review submission requires both a note and explicit confirmation');
  assert.equal(await confirm.isChecked(), false);
  if (screenshot) await capture(screenshot);

  await note.fill('Owned fixture review: inspected the stopped turn result before resolving.');
  assert.equal(await resolve.isDisabled(), true, 'a note alone does not resolve an unknown outcome');
  await confirm.click();
  assert.equal(await resolve.isDisabled(), false, 'a note plus the review checkbox enables the human resolution');
  await resolve.click();

  const resolved = await waitForStatus(inspect, 'idle');
  assert.equal(resolved.binding.executorId, prior.binding.executorId, 'review does not switch the executor');
  assert.equal(resolved.binding.model, prior.binding.model);
  await page.waitForFunction(() => {
    const node = document.querySelector('[data-executor-switch-overlay] .ob-executor-switch-status');
    return node && node.dataset.state === 'idle';
  });
  assert.equal(await page.locator('.ob-executor-switch-review').isVisible(), false);
  assert.equal(await submit.isDisabled(), true, 'resolving the outcome does not automatically switch this Bot');
  const final = await inspect();
  assert.equal(final.binding.executorId, prior.binding.executorId);
  assert.equal(final.state.status, 'idle');
  await closePicker(page, opened);
  pass(checkName);
}

async function stopAndReview({ page, app, capture, pass, inspect, expectedReason }) {
  assert(page && typeof capture === 'function' && typeof pass === 'function' && typeof inspect === 'function',
    'stopAndReview requires the parent-owned Playwright fixtures');
  const running = await inspect();
  assert.equal(running && running.ok, true, JSON.stringify(running));
  assert.equal(running.state.status, 'running', 'the owned model fixture must be in its deliberate active turn');
  const appearance = await page.evaluate(() => window.grokbot.getAppearance());
  const windowHandle = await app.browserWindow(page);
  const originalSize = await windowHandle.evaluate(win => win.getSize());
  const opened = await openPicker(page);
  try {
    const current = await inspect();
    assert.equal(current.state.status, 'running');
    assert.equal(current.binding.executorId, running.binding.executorId);
    assert.equal(current.state.runId, running.state.runId);
    const submit = page.locator(SUBMIT);
    const stop = page.locator('[data-executor-switch-stop]');
    assert.equal(await submit.isDisabled(), true, 'switching is disabled while the current executor is running');
    await stop.waitFor({ state: 'visible' });
    assert.equal(await stop.isDisabled(), false);
    await capture('05-executor-switch-running');

    await stop.click();
    const unknown = await waitForStatus(inspect, 'unknown');
    assert.equal(unknown.binding.executorId, running.binding.executorId);
    assert.equal(unknown.state.runId, running.state.runId);
    if (expectedReason) assert(String(unknown.state.reason || '').includes(expectedReason),
      'unexpected stopped outcome reason: ' + JSON.stringify(unknown.state.reason));
    assert.equal(await submit.isDisabled(), true, 'the unresolved stop result continues to block switching');
    await waitForUnknownUi(page);
    await capture('06-executor-switch-unknown');
    await setTheme(page, 'dark');
    await windowHandle.evaluate(win => win.setSize(980, 720));
    await waitForUnknownUi(page);
    await assertUnknownReviewFitsViewport(page);
    await capture('08-executor-switch-unknown-dark-980');
    await reviewUnknownInPicker({ page, opened, capture, pass, inspect, expectedReason,
      checkName: 'Running UI stops the turn explicitly; the unknown review stays reachable at dark 980x720 and requires a separate human decision before switching' });
    await page.waitForFunction(() => {
      const button = document.querySelector('#btn-send');
      const label = button && button.getAttribute('aria-label');
      return button && !button.classList.contains('stop') && (label === '发送' || label === 'Send');
    }, undefined, { timeout: 8000 });
    assert.equal(await page.locator('#btn-send').evaluate(button => button.classList.contains('stop')), false,
      'confirmed executor cancellation clears the old pending composer state before another message is sent');
  } finally {
    if (await page.locator(OVERLAY).isVisible().catch(() => false)) await closePicker(page, opened).catch(() => {});
    await setTheme(page, appearance.theme || 'system').catch(() => {});
    await windowHandle.evaluate((win, size) => win.setSize(size[0], size[1]), originalSize).catch(() => {});
  }
}

async function reviewUnknown({ page, capture, pass, inspect, expectedReason }) {
  assert(page && typeof capture === 'function' && typeof pass === 'function' && typeof inspect === 'function',
    'reviewUnknown requires the parent-owned Playwright fixtures');
  const before = await inspect();
  assert.equal(before && before.ok, true, JSON.stringify(before));
  assert.equal(before.state.status, 'unknown', 'the restarted source App must preserve its unresolved outcome');
  if (expectedReason) assert(String(before.state.reason || '').includes(expectedReason),
    'unexpected persisted execution reason: ' + JSON.stringify(before.state.reason));
  const opened = await openPicker(page);
  try {
    await reviewUnknownInPicker({ page, opened, capture, pass, inspect, expectedReason,
      screenshot: '07-executor-switch-unknown-after-restart',
      checkName: 'Restart preserves the unknown outcome until a human records a note and confirms review; no executor switch is automatic' });
  } finally {
    if (await page.locator(OVERLAY).isVisible().catch(() => false)) await closePicker(page, opened).catch(() => {});
  }
}

async function run({ page, app, capture, pass, inspect }) {
  assert(page && app && typeof capture === 'function' && typeof pass === 'function' && typeof inspect === 'function',
    'executor switch UI helper requires the parent-owned Playwright fixtures');
  const before = await inspect();
  assert.equal(before && before.ok, true, JSON.stringify(before));
  assert.equal(before.binding.executorId, 'dsh');
  assert.equal(before.state.status, 'idle');

  const appearance = await page.evaluate(() => window.grokbot.getAppearance());
  const windowHandle = await app.browserWindow(page);
  const originalSize = await windowHandle.evaluate(win => win.getSize());
  let opened = null;
  try {
    await setTheme(page, 'light');
    const more = page.locator('#btn-more');
    const moreMenu = page.locator('#more-menu');
    for (const [width, height] of [[1380, 920], [1280, 850], [980, 720]]) {
      await windowHandle.evaluate((win, size) => win.setSize(size[0], size[1]), [width, height]);
      await more.click();
      await moreMenu.waitFor({ state: 'visible' });
      const headerLayout = await page.evaluate(() => {
        const header = document.querySelector('#bot-header');
        const trigger = header && header.querySelector('[data-executor-switch-trigger]');
        return {
          childCount: header ? header.children.length : 0,
          headerTrigger: Boolean(trigger),
          composerTriggerCount: document.querySelectorAll('#composer-executor-mount [data-executor-switch-trigger]').length
        };
      });
      assert.equal(headerLayout.childCount, 3,
        'the executor control must stay within the identity column at ' + width + 'px');
      assert.equal(headerLayout.headerTrigger, false, 'no duplicate executor control in the header');
      assert.equal(headerLayout.composerTriggerCount, 1, 'one executor control below the composer');
      await capture('00-more-menu-' + width);
      await page.keyboard.press('Escape');
      await moreMenu.waitFor({ state: 'hidden' });
    }
    pass('Actual More clicks open at 1380, 1280, and 980px while the header keeps its three-column structure');

    await windowHandle.evaluate(win => win.setSize(1280, 850));
    opened = await openPicker(page);
    if (await page.evaluate(() => window.OpenBotI18n && window.OpenBotI18n.locale) === 'en') {
      const descriptions = await page.locator(OPTIONS).evaluate(list => Object.fromEntries(
        Array.from(list.querySelectorAll('[data-executor-id]')).map(row => [
          row.getAttribute('data-executor-id'),
          row.querySelector('.ob-executor-switch-option-description')?.textContent || ''
        ])
      ));
      for (const [id, expected] of Object.entries(ENGLISH_BUILTIN_DESCRIPTIONS)) {
        assert.equal(descriptions[id], expected, 'English built-in executor description: ' + id);
      }
    }
    await capture('02-executor-switch-picker-light');

    await setTheme(page, 'dark');
    await windowHandle.evaluate(win => win.setSize(980, 720));
    await capture('03-executor-switch-picker-dark-980');
    if (await page.evaluate(() => window.OpenBotI18n && window.OpenBotI18n.locale) === 'en') {
      await capture('04-executor-switch-picker-english');
    }

    await setTheme(page, appearance.theme || 'system');
    await windowHandle.evaluate((win, size) => win.setSize(size[0], size[1]), originalSize);
    await page.locator('[data-executor-switch-close]').click();
    await opened.overlay.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement === document.querySelector('[data-executor-switch-trigger]'));
    assert.equal(await opened.trigger.evaluate(node => node === document.activeElement), true, 'close button restores focus to the executor control');
    pass('Picker opens with search focus, closes with focus return, and renders light plus dark 980px captures');

    opened = await openPicker(page);
    const rows = page.locator(OPTIONS + ' [data-executor-id]');
    await opened.search.fill('Pi Agent Core');
    const piCore = page.locator(OPTIONS + ' [data-executor-id="pi"]');
    const piCli = page.locator(OPTIONS + ' [data-executor-id="agent:pi"]');
    await piCore.waitFor({ state: 'visible' });
    assert.equal(await piCli.count(), 0, 'searching Pi Agent Core does not conflate the API executor with Pi CLI');
    assert.equal(await rows.count(), 1);
    await opened.search.fill('Pi CLI');
    await piCli.waitFor({ state: 'visible' });
    assert.equal(await piCore.count(), 0, 'searching Pi CLI does not conflate it with Pi Agent Core');
    assert.equal(await rows.count(), 1);
    assert.match(await piCli.innerText(), /Pi CLI/);
    assert.equal(await piCli.getAttribute('aria-disabled'), 'true', 'Pi CLI remains listed but unavailable without its program fixture');

    await opened.search.fill('Pi Agent Core');
    await piCore.waitFor({ state: 'visible' });
    assert.match(await piCore.innerText(), /API/);
    assert.equal(await piCore.getAttribute('aria-disabled'), 'false');
    await piCore.click();
    const model = page.locator('[data-executor-switch-api-model]');
    await model.waitFor({ state: 'visible' });
    assert.equal(await model.inputValue(), 'owned-model', 'the API model comes from the owned fixture model list');
    assert.equal(await page.locator('[data-executor-switch-transport]').isVisible(), false, 'API selection does not expose a native protocol selector');
    assert.equal(await piCore.getAttribute('aria-selected'), 'true');
    const submit = page.locator(SUBMIT);
    assert.equal(await submit.isDisabled(), false);
    await submit.click();
    await waitForBinding(inspect, 'pi', 'owned-model');
    await waitForUiSwitchSettled(page, 'pi', 'Pi Agent Core');
    pass('Actual picker clicks select Pi Agent Core with owned-model; Pi CLI stays a separate unavailable row');

    await opened.search.fill('DeepSeek Harness');
    const dsh = page.locator(OPTIONS + ' [data-executor-id="dsh"]');
    await dsh.waitFor({ state: 'visible' });
    await dsh.click();
    assert.equal(await model.inputValue(), 'owned-model', 'the API model remains selected when selecting DSH again');
    await page.waitForFunction(() => {
      const row = document.querySelector('[data-executor-switch-options] [data-executor-id="dsh"]');
      const submit = document.querySelector('[data-executor-switch-submit]');
      return row && row.getAttribute('aria-selected') === 'true' && submit && !submit.disabled;
    }, undefined, { timeout: 12000 });
    assert.equal(await submit.isDisabled(), false);
    const beforeBot = await snapshotBot(page);
    await submit.click();
    await waitForBinding(inspect, 'dsh', 'owned-model');
    await waitForUiSwitchSettled(page, 'dsh', 'DeepSeek Harness');
    assert.equal(await opened.overlay.evaluate(node => node.contains(document.activeElement)), true,
      'late executor state updates keep keyboard focus inside the open modal');
    assert.deepEqual(await snapshotBot(page), beforeBot, 'same-Bot messages, work files, and memory remain unchanged');
    assert.equal((await inspect()).state.status, 'idle');
    pass('Actual picker clicks switch back to DSH without starting a turn or changing Bot chat, files, or memory');

    await page.keyboard.press('Escape');
    await opened.overlay.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement === document.querySelector('[data-executor-switch-trigger]'));
    assert.equal(await opened.trigger.evaluate(node => node === document.activeElement), true, 'Escape restores focus to the executor control');
    pass('Escape closes the picker and returns keyboard focus to its opener');
  } finally {
    if (opened && await page.locator(OVERLAY).isVisible().catch(() => false)) {
      await page.keyboard.press('Escape').catch(() => {});
    }
    const current = await page.evaluate(() => window.grokbot.getAppearance()).catch(() => null);
    if (current && current.theme !== (appearance.theme || 'system')) await setTheme(page, appearance.theme || 'system').catch(() => {});
    await windowHandle.evaluate((win, size) => win.setSize(size[0], size[1]), originalSize).catch(() => {});
  }
}

module.exports = { run, stopAndReview, reviewUnknown };
