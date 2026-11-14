'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { OfficeRuntimeManager } = require('./office-runtime-manager');
const { componentRootForProfile } = require('./office-runtime-paths');
const { smokeOfficeEngine } = require('./office-runtime-smoke');

function physicalResolver() {
  const directory = __dirname.replace(/([\\/])app\.asar(?=[\\/])/, '$1app.asar.unpacked');
  return require(fs.realpathSync(path.join(directory, 'office-runtime-resolver.cjs')));
}

function createOfficeRuntimeHost({ profile, dialog, getWindow, assertOpen = () => {}, onChanged = () => {}, managerOptions = {} }) {
  const root = componentRootForProfile(profile);
  physicalResolver().configureOfficeRuntime(root);
  const manager = new OfficeRuntimeManager({ ...managerOptions, root, smoke: smokeOfficeEngine, onChanged });
  let choosing = false, closed = false;
  const open = () => { assertOpen(); if (closed) throw new Error('Office component is closing.'); };
  const status = () => ({ ...manager.status(), downloadBytes: manager.release.archiveBytes,
    installedBytes: manager.release.files.reduce((total, file) => total + file.size, 0) });

  async function pick(kind) {
    open();
    if (choosing) throw new Error('An Office component file picker is already open.');
    const window = getWindow();
    if (!window || window.isDestroyed()) throw new Error('请在 Bot Studio 窗口中选择安装包。');
    choosing = true;
    try {
      const result = await dialog.showOpenDialog(window, kind === 'app' ? {
        title: '从旧版 Bot Studio 保留 Office 文档组件', properties: ['openFile'], filters: [{ name: 'Bot Studio App', extensions: ['app'] }]
      } : {
        title: '导入 Office 文档组件离线包', properties: ['openFile'], filters: [{ name: 'LibreOffice component', extensions: ['tgz'] }]
      });
      open();
      if (getWindow() !== window || window.isDestroyed()) throw new Error('安装窗口已改变，请重新选择。');
      if (result.canceled || !result.filePaths?.[0]) return { canceled: true };
      if (kind === 'app') {
        const engine = path.join(result.filePaths[0], 'Contents/Resources/app.asar.unpacked/node_modules', manager.release.name);
        await manager.migratePackage(engine);
      } else await manager.importArchive(result.filePaths[0]);
      return { canceled: false };
    } finally { choosing = false; }
  }

  return Object.freeze({ root,
    status,
    async action(request) {
      open();
      if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some(key => key !== 'action') || typeof request.action !== 'string') throw new Error('Invalid Office component action.');
      let extra = {};
      if (request.action === 'status') return { status: status() };
      if (request.action === 'download') await manager.download();
      else if (request.action === 'cancel') manager.cancel();
      else if (request.action === 'import') extra = await pick('archive');
      else if (request.action === 'import-app') extra = await pick('app');
      else throw new Error('Unknown Office component action.');
      return { ...extra, status: status() };
    },
    busy: () => choosing || !!manager.current,
    async close() { closed = true; await manager.close(); }
  });
}

module.exports = { createOfficeRuntimeHost, physicalResolver };
