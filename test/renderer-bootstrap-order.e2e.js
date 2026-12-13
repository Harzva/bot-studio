'use strict';
// Real renderer, delayed synthetic host IPC. No Electron or real profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');
// Usage: node test/renderer-bootstrap-order.e2e.js /absolute/result.json [/absolute/older-index.html]
const source = path.resolve(__dirname, '..');
const [outputArg, htmlArg] = process.argv.slice(2);
const output = outputArg || process.env.OPENBOT_BOOTSTRAP_REPORT;
const html = htmlArg || process.env.OPENBOT_BOOTSTRAP_HTML || source + '/renderer/index.html';
assert(output && path.isAbsolute(output), 'An explicit absolute result path is required (argument or OPENBOT_BOOTSTRAP_REPORT)');
assert(path.isAbsolute(html), 'A comparison HTML path must be absolute');
const req = createRequire(source + '/package.json');
const { chromium } = req('playwright-core');
const { seed } = req('./test/settings-renderer-fixture.cjs');
const htmlUrl = pathToFileURL(source + '/renderer/index.html').href;

function preload(kind) {
  const legacy = { version: 4, activeId: 'legacy_local', primaryBotId: 'legacy_local', view: 'chat',
    bots: [{ id: 'legacy_local', name: 'Legacy Local', messages: [{ id: 'legacy_msg', role: 'user', text: 'Keep old history' }], files: [], skills: [] }] };
  if (kind === 'legacy') localStorage.setItem('openbot.release.v1', JSON.stringify(legacy));
  const f = window.bootstrapFixture = { writes: [], events: [], host: null, orgCache: null, uwCache: null };
  function attach(bridge) {
    f.host = kind === 'existing' ? structuredClone(window.__fixture.state) : null;
    bridge.loadState = async () => structuredClone(f.host);
    bridge.saveState = next => {
      f.events.push({ action: 'save', ready: !!f.host });
      f.writes.push(structuredClone(next));
      if (f.writes.length === 1 && kind !== 'existing') return new Promise((resolve, reject) => {
        f.release = () => {
          if (kind === 'deny') { resolve({ ok: false, message: 'Owned first save denied' }); return; }
          if (kind === 'reject') { reject(new Error('Owned first save rejected')); return; }
          f.host = structuredClone(next); f.events.push({ action: 'commit', primary: f.host.primaryBotId }); resolve({ ok: true });
        };
      });
      f.host = structuredClone(next);
      return Promise.resolve({ ok: true });
    };
    bridge.orgWorkspaceState = async () => {
      const primary = f.host?.primaryBotId;
      f.events.push({ action: 'org', primary: primary || null });
      return f.orgCache ||= primary && f.host.bots.some(b => b.id === primary)
        ? { ok: true, revision: 0, primaryBotId: primary, bots: f.host.bots, spaces: [], organization: { primaryBotId: primary, botIds: [primary], spaces: [] } }
        : { ok: false, code: 'ORG_INVALID_HOST', message: '宿主主Bot身份无效。' };
    };
    bridge.unifiedWorkspaceState = async input => {
      f.events.push({ action: 'uw', primary: f.host?.primaryBotId || null });
      const org = f.uwCache ||= await bridge.orgWorkspaceState();
      return { ...input, ...(org.ok ? { ok: true, bots: [], projects: [], tasks: [], threads: [], roots: [], relations: [] } : org) };
    };
    // An early state event can render and enqueue a second snapshot.
    const stateChanged = bridge.onStateChanged;
    bridge.onStateChanged = listener => { f.pushState = listener; stateChanged(listener); };
    bridge.projectCollaboration = async () => {
      f.events.push({ action: 'collaboration', primary: f.host?.primaryBotId || null });
      return { ok: true, projects: [], bots: [] };
    };
    return bridge;
  }
  let current = window.grokbot;
  if (current) current = attach(current);
  Object.defineProperty(window, 'grokbot', { configurable: true, get: () => current,
    set: value => { current = attach(value); } });
}

async function scenario(browser, kind) {
  const errors = [], requests = [], page = await browser.newPage({ viewport: { width: 1440, height: 940 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36 Electron/39.0.0' });
  let seeded;
  try {
    await page.route(/^https?:/i, route => { requests.push(new URL(route.request().url()).origin); return route.abort(); });
    if (html !== source + '/renderer/index.html') await page.route(htmlUrl, route => route.fulfill({ path: html, contentType: 'text/html' }));
    await page.addInitScript(preload, kind);
    seeded = seed(page, { root: source, errors }).then(() => null, error => error.message);
    if (kind === 'existing') {
      await page.waitForFunction(() => bootstrapFixture.uwCache !== null, null, { timeout: 8000 });
      const first = await page.evaluate(() => bootstrapFixture.events.find(e => e.action === 'uw'));
      assert.equal(first.primary, 'ui_bot');
      const eventOrder = await page.evaluate(() => bootstrapFixture.events.map(e => e.action));
      assert(eventOrder.indexOf('save') < 0 || eventOrder.indexOf('save') > eventOrder.indexOf('uw'), 'Existing host must have no added startup write before first workspace read');
      await page.waitForFunction(() => bootstrapFixture.writes.length === 1, null, { timeout: 5000 });
      assert.deepEqual(await page.evaluate(() => bootstrapFixture.writes.map(s => s.primaryBotId)), ['ui_bot']);
      return { kind, checks: ['existing primary starts first workspace read', 'only pre-existing renderAll snapshot write'], eventOrder };
    }
    await page.waitForFunction(() => !!bootstrapFixture.release, null, { timeout: 8000 });
    await page.evaluate(() => bootstrapFixture.pushState({ bots: [], primaryBotId: null }));
    // One frame is sufficient after the held IPC begins. On the old code
    // the first save is debounced; its earlier workspace request is recorded.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    const before = await page.evaluate(() => bootstrapFixture.events);
    await page.evaluate(() => bootstrapFixture.release());
    if (kind === 'deny' || kind === 'reject') {
      const errorText = kind === 'deny' ? 'Owned first save denied' : 'Owned first save rejected';
      await page.getByText(errorText, { exact: false }).waitFor({ state: 'visible', timeout: 3500 });
      await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
      const after = await page.evaluate(() => bootstrapFixture.events);
      assert.deepEqual(before.map(e => e.action), ['save']);
      assert.deepEqual(after.map(e => e.action), ['save'], 'Failed bootstrap must not read workspace or retry a write');
      assert.equal(await page.locator('.ouw-switcher').count(), 0);
      assert.deepEqual(errors, []); assert.deepEqual(requests, []);
      return { kind, checks: ['first save failure reported', 'early empty push and beforeunload cause no read/write retry'], events: after };
    }
    await page.waitForFunction(() => bootstrapFixture.uwCache !== null, null, { timeout: 8000 });
    const result = await page.evaluate(() => {
      const f = bootstrapFixture, first = f.writes[0];
      return { events: f.events, org: f.orgCache?.ok, uw: f.uwCache?.ok, primary: first.primaryBotId,
        active: first.activeId, bots: first.bots.map(b => ({ id: b.id, name: b.name, messages: b.messages.map(m => m.text) })) };
    });
    assert.deepEqual(before.map(e => e.action), ['save'], 'Workspace/Org read before host persisted the first Bot');
    assert.equal(result.uw, true); assert.equal(result.org, true);
    const commit = result.events.findIndex(e => e.action === 'commit');
    assert(commit >= 0);
    for (const key of ['uw', 'org']) {
      const first = result.events.findIndex(e => e.action === key);
      assert(first > commit, key + ' opened before host commit');
      assert.equal(result.events[first].primary, result.primary);
    }
    assert.equal(result.active, result.primary);
    assert.equal(result.bots.length, 1);
    assert.equal(result.bots[0].id, result.primary);
    if (kind === 'legacy') {
      assert.deepEqual(result.bots, [{ id: 'legacy_local', name: 'Legacy Local', messages: ['Keep old history'] }]);
    } else {
      assert.match(result.primary, /^bot_/);
      assert.deepEqual(result.bots, [{ id: result.primary, name: '我的 OpenBot', messages: [] }]);
    }
    assert.equal(await seeded, null);
    assert.deepEqual(errors, []); assert.deepEqual(requests, []);
    return { kind, checks: ['no read before commit', 'first workspace and organization use committed primary', 'Bot identity and messages preserved'], result };
  } finally {
    await page.close();
    await seeded;
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--disable-background-networking'] });
  const results = [];
  try {
    for (const kind of ['fresh','deny','reject','legacy','existing']) {
      try { results.push({ ok: true, ...await scenario(browser, kind) }); }
      catch (error) { results.push({ ok: false, kind, error: error.message }); }
    }
  } finally { await browser.close(); }
  const ok = results.every(r => r.ok);
  fs.writeFileSync(output, JSON.stringify({ ok, html, results }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(results.map(({ kind, ok, error }) => ({ kind, ok, error }))));
  if (!ok) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
