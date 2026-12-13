'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

test('real main list and live events keep two drivers of one Bot out of the browser-only renderer cache', async () => {
  const bot = { id: 'cloud', executionLocation: 'node' };
  const browser = { botId: 'cloud', screenDriverId: 'chromium-browser', screenId: 'browser', running: true };
  const desktop = { botId: 'cloud', screenDriverId: 'linux-desktop', screenId: 'desktop', running: false };
  const other = { botId: 'unbound', screenDriverId: 'chromium-browser', running: true };
  const local = { botId: 'local', screenId: 'local-browser' };
  const events = [];
  const globals = { currentState: { bots: [bot] }, isNodeBot: id => id === bot.id,
    screens: { list: () => [local] }, remoteExecution: { status: () => ({ connected: true, anyConnected: true }), resolvedBotHost: () => 'owned_host', screens: async () => [browser, desktop, other] },
    sendWorkbench: (channel, payload) => events.push({ channel, payload }) };
  const start = source.indexOf('function workbenchBrowserScreens(');
  const end = source.indexOf('\nfunction ', source.indexOf('async function workbenchScreenList(', start));
  assert(start > 0 && end > start);
  const api = vm.runInNewContext(source.slice(start, end) +
    '\n({ list: workbenchScreenList, filter: workbenchBrowserScreens })', globals);
  const lifecycle = fs.readFileSync(path.join(__dirname, '../src/main-domains/window-lifecycle.js'), 'utf8');
  const poolStart = lifecycle.indexOf('mainCtx.remoteExecution = new mainCtx.RemoteExecutionPool(');
  const poolEnd = lifecycle.indexOf('mainCtx.cloudOnboarding =', poolStart);
  assert(poolStart > 0 && poolEnd > poolStart);
  const mainCtx = { ...globals, workbenchBrowserScreens: api.filter,
    RemoteExecutionPool: class { constructor(options) { api.event = options.onEvent; } } };
  vm.runInNewContext(lifecycle.slice(poolStart, poolEnd), { mainCtx });
  assert.equal(typeof api.event, 'function');
  const list = await api.list();
  assert.deepEqual(Array.from(list, item => item.screenId), ['local-browser', 'browser']);
  api.event('screen:update', { screens: [browser, desktop, other] });
  assert.deepEqual(Array.from(events[0].payload.screens, item => item.screenId), ['browser']);
  api.event('screen:update', { screen: desktop });
  assert.equal(events[1].payload.screens.length, 0);
  api.event('screen:update', { screen: { botId: 'cloud', screenId: 'legacy' } });
  assert.equal(events[2].payload.screens[0].screenId, 'legacy');
});
