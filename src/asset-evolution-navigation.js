'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// The historical task and candidate locators, plus individual reflection
// records. A locator never contains a Bot, space, path, instruction or grant.
const ids = new Map([
  ['task', /^clitask_[A-Za-z0-9_-]{1,120}$/],
  ['candidate', /^experience_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/],
  ['method', /^method_[a-f0-9]{64}$/],
]);
const type = 'asset-evolution:target';
const studioUrl = pathToFileURL(path.resolve(__dirname, '../renderer/index.html')).href;

function evolutionLink(kind, id) {
  if (typeof id !== 'string' || id.length > 128 || ids.get(kind)?.exec(id)?.[0] !== id) return null;
  return 'botstudio://evolution/' + kind + '/' + id;
}

function parseEvolutionLink(value) {
  if (typeof value !== 'string' || value.length > 180) return null;
  const match = /^botstudio:\/\/evolution\/(task|candidate|method)\/([A-Za-z0-9_-]+)$/.exec(value);
  if (!match || evolutionLink(match[1], match[2]) !== value) return null;
  return Object.freeze({ type, kind: match[1], id: match[2] });
}

function profileIdentity(directory) {
  try {
    const root = fs.realpathSync(directory);
    const stat = fs.statSync(root, { bigint: true });
    if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid())) return null;
    return JSON.stringify([root, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
  } catch { return null; }
}

function createEvolutionNavigation({ getProfile, getOwner, getWindow, focus }) {
  const received = new WeakMap();
  let cancelPending;
  function parse(value) {
    const target = parseEvolutionLink(value);
    if (target) received.set(target, profileIdentity(getProfile()));
    return target;
  }

  function open(target) {
    const profile = received.get(target);
    received.delete(target);
    const owner = getOwner();
    if (!profile || !owner || profile !== profileIdentity(getProfile())) return;
    cancelPending?.();
    focus();
    const window = getWindow();
    if (!window || window.isDestroyed()) return;
    const contents = window.webContents;
    const cancel = () => {
      contents.removeListener('did-finish-load', deliver);
      contents.removeListener('did-fail-load', failed);
      contents.removeListener('render-process-gone', cancel);
      contents.removeListener('destroyed', cancel);
      if (cancelPending === cancel) cancelPending = null;
    };
    function failed(_event, _code, _description, _url, mainFrame) {
      if (mainFrame !== false) cancel();
    }
    function deliver() {
      cancel();
      if (window !== getWindow() || window.isDestroyed() || window.webContents !== contents ||
          contents.isDestroyed() || owner !== getOwner() || profile !== profileIdentity(getProfile())) return;
      if (contents.mainFrame?.url?.split('#')[0] !== studioUrl) return;
      contents.send('plugin-bridge:event', target);
    }
    // The workbench script subscribes synchronously, before did-finish-load.
    // During launch/reload retain only the most recent destination.
    if (!contents.getURL() || contents.getURL() === 'about:blank' || contents.isLoadingMainFrame()) {
      cancelPending = cancel;
      contents.once('did-finish-load', deliver);
      contents.on('did-fail-load', failed);
      contents.once('render-process-gone', cancel);
      contents.once('destroyed', cancel);
    } else deliver();
  }
  return { parse, open, cancel: () => cancelPending?.() };
}

module.exports = { evolutionLink, parseEvolutionLink, createEvolutionNavigation };
