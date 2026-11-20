'use strict';

const { readFileSync } = require('node:fs');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

test('reruns only a failed script suffix after the same plugin is enabled again', async () => {
  let changed;
  let enabled = false;
  let epoch = 1;
  let digest = 'a'.repeat(64);
  let failSecond = true;
  let holdRuntime = false;
  let held;
  const loaded = [];
  const elements = new Set();
  class Asset extends EventTarget {
    dataset = {};
    remove() { elements.delete(this); }
  }
  const window = {
    grokbot: {
      onDesktopPluginChanged(callback) { changed = callback; },
      async desktopPluginRendererAssets(id) {
        const prefix = 'openbot-desktop-assets://' + id + '/' + epoch + '/';
        return {
          ok: true, bundle: enabled ? {
            epoch, releaseDigest: digest,
            styles: [prefix + 'theme.css'],
            scripts: [prefix + 'runtime.js', prefix + 'surface.js'],
          } : null,
        };
      },
    },
    document: {
      createElement() { return new Asset(); },
      head: {
        appendChild(asset) {
          elements.add(asset);
          const url = asset.src || asset.href;
          loaded.push(new URL(url).pathname);
          if (holdRuntime && url.endsWith('runtime.js')) {
            held = asset;
            holdRuntime = false;
            return;
          }
          const event = failSecond && url.endsWith('surface.js') ? 'error' : 'load';
          queueMicrotask(() => asset.dispatchEvent(new Event(event)));
        },
      },
    },
  };
  const source = readFileSync(path.join(__dirname, '../renderer/openbot-desktop-plugin-assets.js'), 'utf8');
  runInNewContext(source, { window, URL });
  const assets = window.OpenBotDesktopPluginAssets;
  assert.equal(await assets.load('virtual-office'), false);
  assert.deepEqual(loaded, []);
  enabled = true;
  changed();
  assert.equal(await assets.load('virtual-office'), false);
  assert.deepEqual(loaded, ['/1/theme.css', '/1/runtime.js', '/1/surface.js']);
  assert.equal(elements.size, 0);
  enabled = false;
  changed();
  assert.equal(await assets.available('virtual-office'), false);
  enabled = true;
  failSecond = false;
  epoch = 2;
  changed();
  assert.equal(await assets.load('virtual-office'), true);
  assert.deepEqual(loaded, ['/1/theme.css', '/1/runtime.js', '/1/surface.js', '/2/theme.css', '/2/surface.js']);
  assert.equal(elements.size, 1);
  digest = 'b'.repeat(64);
  epoch = 3;
  changed();
  assert.equal(await assets.needsReopen('virtual-office'), true);
  assert.equal(await assets.load('virtual-office'), false);
  assert.equal(elements.size, 0);

  holdRuntime = true;
  const old = assets.load('superterminal');
  await new Promise(resolve => setImmediate(resolve));
  assert(held);
  enabled = false;
  changed();
  assert.equal(await assets.available('superterminal'), false);
  epoch = 4;
  enabled = true;
  changed();
  const resume = assets.load('superterminal');
  await new Promise(resolve => setImmediate(resolve));
  held.dispatchEvent(new Event('error'));
  assert.equal(await old, false);
  assert.equal(await resume, true);
  assert.deepEqual(loaded.slice(-5),
    ['/3/theme.css', '/3/runtime.js', '/4/theme.css', '/4/runtime.js', '/4/surface.js']);
});
