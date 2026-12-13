'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { verifyCatalog, assertCompatible, digest } = require('./desktop-plugin-contract');
const fail = message => Object.assign(new Error(message), { code: 'DESKTOP_PLUGIN_LOCAL_IMPORT' });

function boundedFile(file, maximum) {
  if (!path.isAbsolute(file || '')) throw fail('Local plugin paths must be absolute');
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maximum) throw fail('Unsafe or oversized local plugin file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size) throw fail('Local plugin file changed during open');
    const buffer = Buffer.alloc(opened.size + 1); let length = 0;
    while (length < buffer.length) { const count = fs.readSync(fd, buffer, length, buffer.length - length, null); if (!count) break; length += count; }
    const after = fs.lstatSync(file);
    if (length !== opened.size || after.ino !== opened.ino || after.dev !== opened.dev || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) throw fail('Local plugin file changed during read');
    return buffer.subarray(0, length);
  } finally { fs.closeSync(fd); }
}

function checkLocalPlugin({ catalogFile, archive, trust, host } = {}) {
  const envelope = JSON.parse(boundedFile(catalogFile, 1024 * 1024).toString('utf8'));
  verifyCatalog(envelope, { keys: trust.keys });
  const bytes = boundedFile(archive, 32 * 1024 * 1024);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const matches = envelope.payload.releases.filter(release => release.artifact.bytes === bytes.length && release.artifact.sha256 === sha256);
  if (matches.length !== 1) throw fail('The archive must match exactly one release in its signed catalog');
  const release = matches[0];
  assertCompatible(release.manifest, host);
  return { envelope, release };
}

async function stageLocalPlugin(manager, input, { guard = () => {}, signal } = {}) {
  const current = () => { signal?.throwIfAborted(); guard(); };
  current();
  const { envelope, release } = checkLocalPlugin(input);
  current();
  await manager.service.acceptCatalog(envelope);
  current();
  const id = release.manifest.id;
  const proposal = await manager.prepare(id, manager.status(id)?.installed ? 'update' : 'install', {
    sourcePath: input.archive, version: release.manifest.version, enabled: false, signal
  });
  try {
    current();
    if (proposal.pluginId !== id || proposal.releaseDigest !== digest(release)) throw fail('The selected plugin release changed');
  } catch (error) { manager.discard(proposal.token); throw error; }
  return proposal;
}

// Only the main process can supply the chosen paths. Renderer input never names
// a catalog, package, publisher or trust key, and approval is still host-owned.
function createLocalPluginPicker({ dialog, getWindow, getHost, assertOpen, text = (zh) => zh }) {
  let active = false;
  return async function importLocal({ selectHost = getHost, scopeGuard = () => {} } = {}) {
    assertOpen();
    if (active) throw fail('A plugin file import is already in progress');
    const window = getWindow();
    if (!window || window.isDestroyed()) throw fail('Open the Bot Studio window to install a plugin');
    active = true;
    const controller = new AbortController(), contents = window.webContents;
    const abort = () => controller.abort(fail('The plugin installation window changed'));
    const navigating = (_event, _url, _inPlace, mainFrame) => { if (mainFrame) abort(); };
    window.on('closed', abort);
    contents.on('did-start-navigation', navigating);
    contents.on('render-process-gone', abort);
    const guard = () => {
      assertOpen(); controller.signal.throwIfAborted();
      if (getWindow() !== window || window.isDestroyed() || contents.isDestroyed()) throw fail('The plugin installation window changed');
      scopeGuard();
    };
    try {
      guard();
      const catalog = await dialog.showOpenDialog(window, { title: text('选择插件签名目录', 'Choose a signed plugin catalog'), properties: ['openFile'], filters: [{ name: 'Signed plugin catalog', extensions: ['json'] }] });
      guard(); if (catalog.canceled || !catalog.filePaths[0]) return { canceled: true };
      const archive = await dialog.showOpenDialog(window, { title: text('选择插件安装包', 'Choose a plugin package'), properties: ['openFile'], filters: [{ name: 'Plugin package', extensions: ['tgz'] }] });
      guard(); if (archive.canceled || !archive.filePaths[0]) return { canceled: true };
      const host = selectHost();
      await host.importLocal({ catalogFile: catalog.filePaths[0], archive: archive.filePaths[0] }, { guard, signal: controller.signal });
      guard(); return host.manager.list();
    } finally {
      window.removeListener('closed', abort);
      contents.removeListener('did-start-navigation', navigating);
      contents.removeListener('render-process-gone', abort);
      active = false;
    }
  };
}

module.exports = { boundedFile, checkLocalPlugin, stageLocalPlugin, createLocalPluginPicker };
