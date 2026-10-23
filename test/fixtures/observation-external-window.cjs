'use strict';
// An owned, isolated window fixture. Never launches the product or reads its data.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const root = process.env.OBSERVATION_OWNED_ROOT;
if (!root || !path.isAbsolute(root)) throw Error('Owned fixture root required');
app.setPath('userData', path.join(root, 'data'));
app.setPath('sessionData', path.join(root, 'session'));
const role = process.env.OBSERVATION_OWNED_ROLE;
// Main-process-only test seam for Playwright's isolated evaluation realm.
globalThis.ownedRequire = require;
app.setName(role === 'host' ? 'Owned Observation Host' : 'Owned External Fixture');
let closing = false;
app.on('before-quit', event => {
  if (closing) return;
  event.preventDefault(); closing = true;
  Promise.resolve(globalThis.ownedTracker?.close()).then(() => app.exit(0), error => {
    console.error('OWNED_TRACKER_CLEANUP_FAILED', error.code || error.message); app.exit(2);
  });
});
app.whenReady().then(async () => {
  const external = role === 'external';
  const win = new BrowserWindow({ width: 820, height: 560, frame: external, show: false,
    backgroundColor: external ? '#165cbd' : '#7331a0', title: external ? 'OWNED EXTERNAL FIXTURE' : 'OWNED OBSERVATION HOST',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });
  const label = external ? 'OWNED EXTERNAL FIXTURE' : 'OWNED OBSERVATION HOST';
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><html><body style="margin:0;background:' +
    (external ? '#165cbd' : '#7331a0') + ';color:white;display:grid;place-items:center;height:100vh;font:700 36px system-ui"><div>' + label + '</div></body></html>'));
  win.setTitle(process.env.OBSERVATION_OWNED_TITLE || label);
  win.show(); app.focus({ steal: true }); win.focus();
});
app.on('window-all-closed', () => app.quit());
