'use strict';

// Full renderer and production handoff component, with a closed local bridge.
// No native session, external model, real user profile, or secret is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { seed, denyRendererNetwork } = require('./settings-renderer-fixture.cjs');

const out = process.env.OPENBOT_UI_EVIDENCE;
assert(out && path.isAbsolute(out));
fs.mkdirSync(out, { recursive: true, mode: 0o700 });
const errors = [], network = [], checks = [], pictures = [];
function pass(name) { checks.push(name); console.log('PASS', name); }

async function check(browser, language, width, colorScheme, target) {
  const zh = language === 'zh-CN';
  const prefix = [language, width, colorScheme, target].join('-');
  const page = await browser.newPage({ viewport: { width, height: 880 }, hasTouch: width < 600, colorScheme, locale: language });
  page.setDefaultTimeout(6500);
  await denyRendererNetwork(page, network);
  await seed(page, { language, errors, root: process.env.OPENBOT_UI_ROOT });
  await page.locator('#chat-input').waitFor({ state: 'visible' });
  const panel = page.locator('#ob-native-handoff-mount');
  const button = (cn, en) => panel.getByRole('button', { name: zh ? cn : en, exact: true });
  const preview = button('查看原生预览', 'Preview native handoff');
  const confirm = button('确认接续', 'Confirm native handoff');
  const cancel = button('取消原生交接', 'Cancel native handoff');
  const checkUnavailable = async () => {
    const unavailable = panel.locator('button').filter({ hasText: zh ? /^确认接续$/ : /^Confirm native handoff$/ });
    assert.equal(await unavailable.count(), 1);
    assert(await unavailable.isDisabled());
    assert(await unavailable.isHidden());
  };
  const follow = panel.getByRole('textbox');
  const send = button('发送到原会话', 'Send to same conversation');
  const shot = async state => {
    if (state === 'preview' || state === 'pending') {
      const logo = panel.locator('.ob-nh-target-logo[data-brand="' + target + '"] img');
      await logo.waitFor({ state: 'visible' });
      assert(await logo.evaluate(async img => {
        await img.decode();
        const r = img.getBoundingClientRect();
        return img.naturalWidth > 0 && r.width >= 16 && r.height >= 16 &&
          new URL(img.currentSrc).protocol === 'file:';
      }), 'display the local logo for ' + target);
    }
    const geometry = await panel.evaluate(el => {
      const r = el.getBoundingClientRect();
      const controls = Array.from(el.querySelectorAll('textarea,button')).filter(b => b.getClientRects().length).map(b => {
        const c = b.getBoundingClientRect(), style = getComputedStyle(b);
        return { label: b.getAttribute('aria-label') || b.textContent, text: b.textContent,
          top: c.top, left: c.left, right: c.right, disabled: b.disabled,
          width: c.width, height: c.height, border: parseFloat(style.borderLeftWidth),
          hit: b.contains(document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2)) };
      });
      return { left: r.left, right: r.right, width: r.width, height: r.height, overflow: el.scrollWidth - el.clientWidth, controls };
    });
    const file = prefix + '-' + state + '.png';
    await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
    pictures.push({ file, geometry });
    assert(geometry.width > 0 && geometry.left >= -1 && geometry.right <= width + 1 && geometry.overflow <= 1, JSON.stringify(geometry));
    assert(geometry.controls.every(c => c.hit && c.left >= -1 && c.right <= width + 1), JSON.stringify(geometry.controls));
    assert(geometry.controls.every(c => c.height >= (width < 600 ? 44 : 32)), 'touch and pointer target heights');
    if (state === 'pending') {
      const buttons = geometry.controls;
      assert.equal(buttons.length, 2, 'show only continue and cancel when a receipt is pending');
      assert(buttons.every(b => b.text && !b.disabled && !b.border && b.label.includes(b.text)));
      assert(Math.abs(buttons[0].top - buttons[1].top) <= 1, 'keep the two related actions together');
    }
  };
  const actions = () => page.evaluate(() => window.__handoffFixture.calls.map(c => c.action));
  const change = threadId => page.evaluate(thread => window.__handoffFixture.ui.update(thread ? { threadId: thread, spaceId: 'personal' } : null), threadId);
  await page.evaluate(async target => {
    const root = document.querySelector('#ob-native-handoff-mount');
    const f = window.__handoffFixture = { calls: [], target, enabled: false, retryCommit: true, retrySend: true };
    f.bridge = {
      sessionHandoffNativeEnabled: async () => ({ ok: true, enabled: f.enabled }),
      sessionHandoffNative: async r => {
        f.calls.push(structuredClone(r));
        if (r.action === 'preview') {
          if (f.hold) await new Promise(done => { f.resolve = done; });
          return { ok: true, preview: { target: f.target, digest: '4'.repeat(64),
            report: { retainedMessages: 23, omittedRecords: 2, redactedMessages: 1 } } };
        }
        if (r.action === 'prepare') return { ok: true, transaction: { id: 'transaction-fixture' } };
        if (r.action === 'commit' && f.retryCommit) { f.retryCommit = false; return { ok: false }; }
        if (r.action === 'commit') return { ok: true, transaction: { status: 'committed' } };
        if (r.action === 'cancel') return { ok: true, transaction: { status: 'canceled' } };
        if (r.action === 'send') {
          const other = f.retrySend;
          f.retrySend = false;
          return { accepted: true, logicalThreadId: other ? 'unrelated' : r.sourceThreadId };
        }
        throw Error('unexpected fixture action');
      }
    };
    f.ctx = { spaceId: 'personal', threadId: 'sample-a' };
    f.mount = async () => {
      f.ui = window.OpenBotNativeHandoff.mount(root, f.bridge);
      await f.ui.update(f.ctx);
    };
    await f.mount();
  }, target);
  assert(await panel.isHidden());
  assert.deepEqual(await actions(), []);
  await page.evaluate(async () => { const f = window.__handoffFixture; f.enabled = true; await f.mount(); });
  await preview.waitFor({ state: 'visible' });
  await checkUnavailable();
  await preview.focus();
  await page.keyboard.press('Enter');
  await panel.getByText(zh ? /只读预览/ : /Read-only preview/).waitFor();
  const copy = await panel.innerText();
  assert(copy.includes(target === 'claude' ? 'Claude Code' : 'Codex') && copy.includes('23') && copy.includes('2') && copy.includes('1'));
  assert.deepEqual(await actions(), ['preview']);
  await confirm.focus();
  await shot('preview');
  pass(prefix + ' disabled state, keyboard and read-only preview');

  await page.keyboard.press('Enter');
  await panel.getByText(zh ? /宿主尚未确认/ : /Not confirmed by the host/).waitFor();
  assert.deepEqual(await actions(), ['preview', 'prepare', 'commit']);
  await page.evaluate(() => window.__handoffFixture.mount());
  await panel.getByText(zh ? /刷新(?:不会自动继续|页面后需要手动继续)/ : /Reloading will not continue/).waitFor();
  await shot('pending');
  assert.deepEqual(await actions(), ['preview', 'prepare', 'commit']);
  await button('继续已确认的接续', 'Continue confirmed handoff').click();
  await follow.waitFor({ state: 'visible' });
  assert.deepEqual(await actions(), ['preview', 'prepare', 'commit', 'commit']);
  assert(await page.evaluate(() => {
    const c = window.__handoffFixture.calls;
    return c[1].previewDigest === '4'.repeat(64) && c[2].operationId === c[3].operationId &&
      c[2].transactionId === 'transaction-fixture' && c.every(i => i.spaceId === 'personal');
  }));
  pass(prefix + ' reconnect never auto-commits, explicit continuation reuses receipt');

  const draft = zh ? '接着核对登录状态' : 'Continue checking the sign-in state';
  await follow.fill(draft);
  await send.click();
  await panel.getByText(zh ? /没有收到回执/ : /No receipt/).waitFor();
  assert.equal(await follow.inputValue(), draft);
  await shot('draft');
  await send.click();
  await panel.getByText(zh ? /消息已送到原会话/ : /Message sent to the same conversation/).waitFor();
  assert.equal(await follow.inputValue(), '');
  assert(await page.evaluate(() => {
    const sent = window.__handoffFixture.calls.filter(c => c.action === 'send');
    return sent.length === 2 && sent[0].operationId === sent[1].operationId && sent.every(c => c.sourceThreadId === 'sample-a');
  }));
  pass(prefix + ' a mismatched thread receipt keeps the draft, matching retry clears it');

  await change('sample-b');
  assert(await follow.isHidden());
  await page.evaluate(() => { window.__handoffFixture.retryCommit = true; });
  await preview.click();
  await confirm.click();
  await cancel.click();
  await panel.getByText(zh ? /原生交接已取消/ : /Native handoff canceled/).waitFor();
  assert.deepEqual((await actions()).slice(-4), ['preview', 'prepare', 'commit', 'cancel']);
  await checkUnavailable();
  await page.evaluate(() => { window.__handoffFixture.hold = true; });
  await preview.click();
  await page.waitForFunction(() => typeof window.__handoffFixture.resolve === 'function');
  await change('sample-c');
  await page.evaluate(() => window.__handoffFixture.resolve());
  await checkUnavailable();
  assert(!/23/.test(await panel.innerText()));
  await change(null);
  assert(await panel.isHidden());
  pass(prefix + ' canceled receipt and stale preview cannot cross threads');
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.OPENBOT_TEST_CHROMIUM, headless: true,
    args: ['--disable-background-networking', '--no-first-run'] });
  let ok = false;
  try {
    for (const task of [['zh-CN', 1440, 'light', 'claude'], ['en', 980, 'dark', 'codex'], ['zh-CN', 420, 'dark', 'codex']]) {
      await check(browser, ...task);
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(network, []);
    ok = true;
  } finally {
    await browser.close();
    fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify({
      ok, checks, pictures, errors, network, scope: 'Full renderer, synthetic session handoff bridge only.'
    }, null, 2) + '\n', { mode: 0o600 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
