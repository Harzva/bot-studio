'use strict';
// Runs the same evaluator with OpenBot's existing Chromium/system networking.
// No BrowserWindow, canonical App, real userData, model aliases or proxy changes.
const { app } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-jev-network-'));
app.setPath('userData', home);
app.once('will-quit', () => {
  fs.rmSync(home, { recursive: true, force: true });
  app.exit(process.exitCode || 0);
});
app.whenReady().then(async () => {
  try { await require('./evaluate-jev').main(); }
  catch { console.error('JEV evaluation failed; no credentials logged.'); process.exitCode = 1; }
  finally { app.quit(); }
});
