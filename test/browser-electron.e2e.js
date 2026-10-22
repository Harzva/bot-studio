'use strict';
// Actual Electron/Chromium, private profiles, owned loopback pages, no model.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { _electron } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-electron-evidence-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-electron-home-'));
fs.mkdirSync(output, { recursive: true });
const server = http.createServer((req, res) => {
  if (req.url === '/download') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="report.txt"' }); res.end('owned report'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'owned_login=accepted; SameSite=Lax; Path=/' });
  res.end(`<!doctype html><title>Owned browser acceptance</title><body style="font:18px sans-serif;padding:30px"><h1>Browser acceptance</h1><label>Display name <input id="name"></label><label>Password<input type="password" value="private-password"></label><button id="save" onclick="document.querySelector('#result').textContent='Saved '+document.querySelector('#name').value;window.submits=(window.submits||0)+1">Save record</button><p id="result"></p><a href="/popup" target="_blank" rel="opener">Open login popup</a><a href="/download" download>Download report</a><label>Upload file<input id="upload" type="file"></label><button onclick="alert('Owned dialog')">Open dialog</button></body>`);
});
let electron, receipt = { ok: false, checks: [] }, exit;
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const env = { ...process.env, OPENBOT_USERDATA: home };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  electron = await _electron.launch({ executablePath: process.env.OPENBOT_E2E_APP || require('electron'), args: process.env.OPENBOT_E2E_APP ? [] : [root], cwd: root, env, timeout: 20000 });
  const processHandle = electron.process();
  processHandle.once('exit', (code, signal) => { exit = { code, signal }; });
  await electron.firstWindow();
  receipt = await electron.evaluate(async ({ app, BrowserWindow }, { origin, home, output }) => {
    const load = process.mainModule.require.bind(process.mainModule);
    const assert = load('node:assert/strict'), fs = load('node:fs'), path = load('node:path');
    const { ScreenManager } = load(app.getAppPath() + '/src/screen');
    const manager = new ScreenManager({ dir: home, postInputFrameWaitMs: 2000 });
    const checks = [];
    const deadline = setTimeout(() => manager.closeAll(), 35000);
    const record = name => checks.push({ name, ok: true });
    globalThis.__browserChecks = checks;
    const must = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result; };
    const snapshot = async () => must(await manager.browserSnapshot('browser_acceptance', { actor: 'agent' }));
    const act = async (type, name, extra = {}) => {
      const s = await snapshot(), node = s.nodes.find(n => n.name.trim() === name && (type !== 'fill' || n.role === 'textbox'));
      assert.ok(node, name + ' missing: ' + s.text);
      return must(await manager.browserAct('browser_acceptance', { type, ref: node.ref, snapshotId: s.snapshotId, ...extra },
        { actor: 'agent', generation: s.generation, inputRevision: s.inputRevision, beforeDispatch: () => {} }));
    };
    try {
      must(await manager.navigate('browser_acceptance', origin, { actor: 'agent' }));
      const session = manager.sessions.get('browser_acceptance'), wrapper = session.win;
      const native = wrapper.browserView.webContents, initialId = native.id;
      const first = await snapshot();
      assert(!JSON.stringify(first).includes('private-password'));
      const oldName = first.nodes.find(node => node.name.trim() === 'Display name' && node.role === 'textbox');
      assert.ok(oldName);
      await act('fill', 'Display name', { value: 'Bot value' });
      assert.equal(await native.executeJavaScript('document.querySelector("#name").value'), 'Bot value');
      const capture = must(await manager.capture('browser_acceptance', { actor: 'agent', persist: false }));
      assert(capture.dataUrl.startsWith('data:image/png;base64,') && capture.dataUrl.length > 1000);
      record('same real WebContents supports DOM fill and fresh visual fallback');
      const stale = await manager.browserAct('browser_acceptance', { type: 'fill', ref: oldName.ref, snapshotId: first.snapshotId, value: 'stale' },
        { actor: 'agent', generation: first.generation, inputRevision: first.inputRevision });
      assert.equal(stale.ok, false); record('old references cannot be reused after input');
      must(manager.control('browser_acceptance', 'takeover'));
      const main = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('renderer/index.html'));
      assert.ok(main);
      wrapper.embed(main, { x: 250, y: 120, width: 650, height: 420 }); session.visible = true;
      assert.equal(wrapper.browserView.webContents.id, initialId);
      await native.executeJavaScript('document.querySelector("#name").focus();document.querySelector("#name").select()');
      await native.insertText('Human edited');
      assert.equal(await native.executeJavaScript('document.querySelector("#name").value'), 'Human edited');
      fs.writeFileSync(path.join(output, 'embedded-browser.png'), (await main.webContents.capturePage()).toPNG());
      must(manager.control('browser_acceptance', 'release'));
      const fresh = await snapshot();
      assert.equal(fresh.nodes.find(node => node.name.trim() === 'Display name' && node.role === 'textbox').value, 'Human edited');
      assert.equal(wrapper.browserView.webContents.id, initialId);
      assert((await native.session.cookies.get({ url: origin })).some(cookie => cookie.name === 'owned_login' && cookie.value === 'accepted'));
      record('takeover moves the same logged-in view; handback reads human edits');
      await act('click', 'Save record');
      assert.equal(await native.executeJavaScript('window.submits'), 1);
      assert.equal(await native.executeJavaScript('document.querySelector("#result").textContent'), 'Saved Human edited');
      record('Bot continues from the edited state and submits once');
      await act('click', 'Open login popup');
      await new Promise(resolve => setTimeout(resolve, 150));
      const tabs = must(await manager.browserTabs('browser_acceptance', { actor: 'human' }));
      assert.equal(tabs.tabs.length, 2);
      assert.equal(wrapper.browserView.webContents.id === initialId, false);
      assert.equal(await wrapper.browserView.webContents.executeJavaScript('!!window.opener'), true);
      const popupSnapshot = await snapshot();
      must(await manager.browserAct('browser_acceptance', { type: 'tab', command: 'close', snapshotId: popupSnapshot.snapshotId },
        { actor: 'agent', generation: popupSnapshot.generation, inputRevision: popupSnapshot.inputRevision, beforeDispatch: () => {} }));
      assert.equal(wrapper.browserView.webContents.id, initialId);
      record('popup retains opener and session; closing returns to the original document');
      must(manager.control('browser_acceptance', 'takeover'));
      const { browserCommand } = load(app.getAppPath() + '/src/browser-commands');
      const blank = must(await browserCommand(manager, 'browser_acceptance', { type: 'new-tab' }, { actor: 'human' }));
      assert.equal(blank.tabs.length, 2);
      assert.equal(blank.tabs.find(tab => tab.active).url, 'about:blank');
      must(await browserCommand(manager, 'browser_acceptance', { type: 'close-tab', pageId: blank.activeTabId }, { actor: 'human' }));
      assert.equal(wrapper.browserView.webContents.id, initialId);
      const addressBefore = must(await manager.browserTabs('browser_acceptance', { actor: 'human' }));
      const address = must(await browserCommand(manager, 'browser_acceptance',
        { type: 'tab', tabId: addressBefore.activeTabId, url: origin + '/address-entry' }, { actor: 'human' }));
      assert.equal(native.getURL(), origin + '/address-entry');
      assert.equal(wrapper.browserView.webContents.id, initialId);
      assert.equal(address.activeTabId, addressBefore.activeTabId); assert.equal(address.tabs.length, 1);
      record('human address navigation loads the existing native WebContents without creating another tab');
      must(manager.control('browser_acceptance', 'release'));
      record('human new blank tab initializes its document and returns a bounded state response');
      await act('click', 'Download report');
      let files;
      for (let i = 0; i < 30; i++) { files = must(await manager.browserFiles('browser_acceptance', { actor: 'human' })); if (files.files.some(file => file.direction === 'download' && file.status === 'ready')) break; await new Promise(resolve => setTimeout(resolve, 50)); }
      const file = files.files.find(file => file.direction === 'download' && file.status === 'ready');
      assert.ok(file);
      assert.equal(must(await manager.readBrowserDownload('browser_acceptance', file.artifactId, { actor: 'human' })).bytes.toString(), 'owned report');
      record('download stays in controlled artifacts and returns verified bytes');
      return { ok: true, checks, version: app.getVersion(), source: app.getAppPath() };
    } finally { clearTimeout(deadline); await manager.shutdown(); }
  }, { origin, home, output });
})().catch(async error => {
  const checks = electron ? await electron.evaluate(() => globalThis.__browserChecks || []).catch(() => []) : [];
  receipt = { ok: false, checks, error: error.stack || error.message };
  process.exitCode = 1;
}).finally(async () => {
  if (electron) await electron.close().catch(error => { receipt.closeError = error.message; process.exitCode = 1; });
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  receipt.exit = exit || null;
  receipt.output = output; receipt.at = new Date().toISOString();
  fs.writeFileSync(path.join(output, 'receipt.json'), JSON.stringify(receipt, null, 2));
  fs.rmSync(home, { recursive: true, force: true });
  console.log(JSON.stringify(receipt, null, 2));
});
