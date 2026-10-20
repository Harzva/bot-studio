'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Artifacts, BrowserPageBackend } = require('../src/browser-page');
const { commandAction } = require('../src/browser-commands');
const { NodeBrowserWindows } = require('../src/node-browser-window');

test('browser artifacts are session owned immutable copies, reject symlinks and changed bytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-artifacts-'));
  try {
    const one = new Artifacts(path.join(dir, 'one')), two = new Artifacts(path.join(dir, 'two'));
    const source = path.join(dir, 'source.txt'); fs.writeFileSync(source, 'owned');
    const registered = one.register(source); fs.writeFileSync(source, 'changed');
    assert.equal(fs.readFileSync(one.get(registered.artifactId, 'upload').file, 'utf8'), 'owned');
    assert.equal(new Artifacts(path.join(dir, 'one')).get(registered.artifactId, 'upload').artifactId, registered.artifactId);
    assert.throws(() => two.get(registered.artifactId, 'upload'), { code: 'BROWSER_ARTIFACT_DENIED' });
    fs.symlinkSync(source, path.join(dir, 'link')); assert.throws(() => one.register(path.join(dir, 'link')), { code: 'BROWSER_UPLOAD_INVALID' });
    fs.writeFileSync(one.get(registered.artifactId, 'upload').file, 'wrong');
    assert.throws(() => one.get(registered.artifactId, 'upload'), { code: 'BROWSER_ARTIFACT_CHANGED' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('address command selects and navigates the same existing Playwright page', async () => {
  const calls = [], page = new EventEmitter();
  let url = 'https://owned.test/first', selected;
  Object.assign(page, { isClosed: () => false, url: () => url, title: async () => 'Owned',
    goto: async (next, options) => { calls.push({ next, options }); url = next; } });
  const backend = new BrowserPageBackend(new EventEmitter(), { mode: 'playwright',
    getPage: () => page, getContext: () => ({ pages: () => [page], newPage: () => { throw Error('must not create a new page'); } }),
    selectPage: target => { selected = target; } });
  const pageId = backend.bindPage(page), options = { beforeDispatch() {} };
  try {
    const command = commandAction({ type: 'tab', tabId: pageId, url: 'https://owned.test/second' });
    const result = await backend.tab(command, options);
    assert.equal(selected, page);
    assert.deepEqual(calls, [{ next: 'https://owned.test/second', options: { waitUntil: 'domcontentloaded', timeout: 15000 } }]);
    assert.equal(result.activeTabId, pageId); assert.equal(result.tabs.length, 1);
    assert.equal(result.tabs[0].url, 'https://owned.test/second');
    await backend.tab({ command: 'select', pageId }, options);
    assert.equal(calls.length, 1, 'plain tab switching must not reload');
  } finally { backend.dispose(); }
});

const executablePath = process.env.OPENBOT_TEST_BROWSER_EXECUTABLE;
test('owned Chromium uses one persistent session for DOM, iframe, tabs, dialogs, files and takeover guards', { skip: !executablePath, timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-page-live-'));
  const counts = { click: 0, upload: 0 };
  const server = http.createServer((req, res) => {
    if (req.url === '/download') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="report.txt"' }); res.end('report contents'); return; }
    if (req.url === '/frame') { res.setHeader('Content-Type', 'text/html'); res.end('<button onclick="this.textContent=\'Frame complete\'">Frame action</button>'); return; }
    if (req.url === '/clicked') { counts.click++; res.end('ok'); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><title>Owned browser</title><label>Display name<input id="name"></label><label>Secret<input type="password" value="do-not-expose-secret"></label><label>Choice<select><option value="a">A</option><option value="b">B</option></select></label><button onclick="fetch('/clicked');this.textContent='Saved'">Save record</button><button onclick="alert('Please confirm')">Open dialog</button><a href="/popup" target="_blank">Open popup</a><a href="/download" download>Download report</a><label>Upload document<input type="file"></label><iframe src="/frame"></iframe>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = new NodeBrowserWindows({ dir: path.join(dir, 'profiles'), executablePath });
  let dispatched = 0, permitted = true;
  const options = { assertActive() { if (!permitted) throw Object.assign(new Error('taken over'), { code: 'STALE_SCREEN' }); }, beforeDispatch() { dispatched++; } };
  try {
    const win = browser.createWindow('alpha'); await win.loadURL(base);
    const wc = win.webContents;
    const waitForFixture = async () => {
      // Navigation actions return at DOMContentLoaded. This fixture's iframe can
      // still navigate then, legitimately invalidating a DOM snapshot.
      await win._page.waitForLoadState('load', { timeout: 5000 });
      await win._page.frameLocator('iframe').getByRole('button').waitFor({ state: 'visible', timeout: 5000 });
    };
    await waitForFixture();
    const snap = () => wc.browserSnapshot(options);
    const act = async (type, targetName, rest = {}) => {
      const s = await snap(), node = s.nodes.find(n => n.ref && n.name === targetName);
      assert.ok(node, targetName + ' not found in ' + s.text);
      return wc.browserAction({ type, ref: node.ref, snapshotId: s.snapshotId, ...rest }, options);
    };
    let s = await snap(); assert.ok(!s.text.includes('do-not-expose-secret'));
    const stale = s.nodes.find(n => n.ref && n.name === 'Display name');
    await act('fill', 'Display name', { value: 'Bot value' });
    assert.equal(await win._page.locator('#name').inputValue(), 'Bot value');
    await assert.rejects(wc.browserAction({ type: 'fill', ref: stale.ref, snapshotId: s.snapshotId, value: 'stale' }, options), { code: 'BROWSER_REF_STALE' });
    s = await snap(); const name = s.nodes.find(n => n.ref && n.name === 'Display name');
    permitted = false;
    const before = dispatched;
    await assert.rejects(wc.browserAction({ type: 'fill', ref: name.ref, snapshotId: s.snapshotId, value: 'blocked' }, options), { code: 'STALE_SCREEN' });
    assert.equal(dispatched, before); permitted = true;
    await win._page.locator('#name').fill('Human value');
    assert.equal((await snap()).nodes.find(n => n.ref && n.name === 'Display name').value, 'Human value');
    await act('click', 'Save record');
    await win._page.waitForFunction(() => document.querySelector('button').textContent === 'Saved');
    await act('click', 'Frame action');
    assert.equal(await win._page.frames()[1].locator('button').innerText(), 'Frame complete');
    await act('select', 'Choice', { value: 'b' });
    await act('click', 'Open popup');
    await new Promise(resolve => setTimeout(resolve, 150));
    let tabs = await wc.browserTabs(options); assert.equal(tabs.tabs.length, 2);
    const popup = tabs.tabs.find(tab => tab.url.endsWith('/popup'));
    await wc.browserAction({ type: 'tab', command: 'select', pageId: popup.pageId }, options);
    assert.ok(win._page.url().endsWith('/popup'));
    await wc.browserAction({ type: 'tab', command: 'close' }, options);
    assert.equal(win._context.pages().length, 1);
    const originalPage = win._page, originalId = (await wc.browserTabs(options)).activeTabId, originalUrl = originalPage.url();
    await wc.browserAction(commandAction({ type: 'tab', tabId: originalId, url: base + '/address-entry' }), options);
    assert.equal(win._page, originalPage); assert.equal(win._page.url(), base + '/address-entry');
    assert.equal((await wc.browserTabs(options)).activeTabId, originalId);
    await waitForFixture();
    await wc.browserAction({ type: 'tab', command: 'back' }, options);
    assert.equal(win._page, originalPage); assert.equal(win._page.url(), originalUrl);
    await waitForFixture();
    await act('click', 'Download report');
    let files;
    for (let i = 0; i < 30; i++) { files = wc.browserFiles(options).files; if (files.some(f => f.direction === 'download' && f.status === 'ready')) break; await new Promise(resolve => setTimeout(resolve, 50)); }
    const downloaded = files.find(f => f.direction === 'download' && f.status === 'ready'); assert.ok(downloaded);
    assert.equal(wc.browserBackend.readDownload(downloaded.artifactId).bytes.toString(), 'report contents');
    const source = path.join(dir, 'upload.txt'); fs.writeFileSync(source, 'upload contents');
    const upload = wc.registerBrowserUpload(source);
    await act('upload', 'Upload document', { artifactId: upload.artifactId });
    assert.equal(await win._page.locator('input[type=file]').evaluate(el => el.files[0].size), 15);
    await act('click', 'Open dialog');
    s = await snap(); assert.equal(s.dialog.type, 'alert'); assert.equal(s.nodes.length, 0);
    await wc.browserAction({ type: 'dialog', accept: true }, options);
    assert.ok((await snap()).nodes.length > 0);
    assert.equal(counts.click, 1);
    await assert.rejects(wc.browserAction({ type: 'tab', command: 'new', url: 'file:///etc/passwd' }, options), { code: 'BAD_URL' });
  } finally {
    await browser.closeAll(); await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true });
  }
});
