'use strict';
// Loaded only by release39-first-start.e2e.cjs. This source instance uses
// newly created folders, synthetic data and a loopback-only report viewer.
const { app, dialog, BrowserWindow, shell } = require('electron');
const path = require('node:path'),
  fs = require('node:fs'),
  assert = require('node:assert/strict');
const repo = path.resolve(__dirname, '../..');
const profile = process.env.OPENBOT_USERDATA;
const base = fs.realpathSync(process.env.OPENBOT_TEST_FIRST_START);
assert.match(path.basename(base), /^botstudio-first-[A-Za-z0-9]{6}$/);
assert.equal(path.dirname(base), fs.realpathSync(process.env.OPENBOT_TEST_ROOT));
assert.equal(fs.lstatSync(base).mode & 0o077, 0);
assert.equal(process.env.OPENBOT_DISABLE_BG_DISCOVERY, '1');
const home = path.join(base, 'empty-home');
assert.equal(fs.realpathSync(home), home);
assert.equal(process.env.CODEX_HOME, path.join(base, 'empty-codex'));
const vault = process.env.OPENBOT_STUDIO_VAULT_ID;
if (vault) {
  assert.match(vault, /^[a-zA-Z0-9_-]+$/);
  const depot = path.join(base, 'depot');
  assert.equal(fs.realpathSync(profile), path.join(depot, vault, 'data'));
  const library = require(path.join(repo, 'src/vault-history-library'));
  library.canonicalDesktopVaultPaths = () => ({
    depot,
    osHome: home,
    defaultData: path.join(home, 'never-used'),
  });
} else assert.equal(fs.realpathSync(profile), path.join(base, 'profile'));
app.setPath('home', home);
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('appData', home);
app.setAppPath(repo);
app.setName(require(path.join(repo, 'package.json')).productName);
const standard = process.env.HOME;
process.env.HOME = home;
for (const flag of ['use-mock-keychain', 'password-store']) {
  app.commandLine.removeSwitch(flag);
  assert.equal(app.commandLine.hasSwitch(flag), false);
}
app.whenReady().then(() => {
  const storage = require('electron').safeStorage;
  try {
    process.env.HOME = standard;
    assert(storage.isEncryptionAvailable());
  } finally {
    process.env.HOME = home;
  }
});
app.disableHardwareAcceleration();
app.dock?.hide();
BrowserWindow.prototype.show = BrowserWindow.prototype.showInactive = () => {};
const state = (global.__fixture = { allow: false, picked: 0, confirmations: 0, rejected: 0, open: null });
const codex = path.join(base, 'empty-codex');
global.fetch = async () => {
  throw Error('Offline profile');
};
shell.openExternal = async (raw) => {
  assert(vault);
  const url = new URL(raw);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.protocol, 'http:');
  assert.equal(url.pathname, '/overview');
  state.open = raw;
};
dialog.showOpenDialog = async (win, o) => {
  if (!vault) {
    const project = path.join(base, 'chosen-project');
    if (o?.properties?.includes('openDirectory') && fs.existsSync(path.join(project, 'first-project.txt'))) {
      state.picked++;
      return { canceled: false, filePaths: [project] };
    }
    throw Error('Unexpected file picker');
  }
  if (
    !o?.properties?.includes('openDirectory') ||
    !o?.properties?.includes('showHiddenFiles') ||
    !/Codex/.test(o.title) ||
    !fs.existsSync(path.join(codex, 'state_5.sqlite'))
  )
    return { canceled: true, filePaths: [] };
  state.picked++;
  return { canceled: false, filePaths: [codex] };
};
dialog.showMessageBox = async (win, o) => {
  if (
    o?.type !== 'question' ||
    o.detail !== codex ||
    !vault ||
    !win?.webContents?.getURL().includes('/renderer/index.html') ||
    o.defaultId !== 1 ||
    o.cancelId !== 1 ||
    !/Codex/.test(o?.title || '')
  ) {
    state.rejected++;
    throw Error('Unexpected dialog');
  }
  state.confirmations++;
  return { response: state.allow ? 0 : 1 };
};
require(path.join(repo, 'main.js'));
