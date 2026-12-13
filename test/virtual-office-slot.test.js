'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const begin = html.indexOf('var projectOffice = null;');
const end = html.indexOf('var boardNotices = ', begin);
assert(begin >= 0 && end > begin);

function fixture() {
  const tab = { hidden: true };
  const shortcut = { hidden: true };
  const body = { dataset: {} };
  let installed = false;
  let loadCount = 0, destroyCount = 0, renderCount = 0, focusCount = 0, projectCount = 0;
  let finishLoad;
  const loading = new Promise(resolve => { finishLoad = resolve; });
  const drawer = {
    contains: current => current === body,
    querySelector(selector) {
      assert.equal(selector, '[data-org-tab="bots"]');
      return { focus: () => { focusCount++; } };
    },
  };
  const window = {
    OpenBotDesktopPluginAssets: {
      async available(id) {
        assert.equal(id, 'virtual-office');
        return installed;
      },
      load(id) {
        assert.equal(id, 'virtual-office');
        loadCount++;
        return loading;
      },
    },
    OpenBotHabblaudProjection: { create() { projectCount++; return () => ({}); } },
    OpenBotHabblaudOffice: { destroy(container) { assert.equal(container, body); destroyCount++; } },
    OpenBotHabblaudRuntime: {},
  };
  const context = vm.createContext({
    window, orgTab: 'bots', officeFleetCache: { token: 1 },
    document: {
      activeElement: body,
      querySelector(selector) {
        assert.equal(selector, '[data-org-tab="office"]');
        return tab;
      },
    },
    $: selector => ({
      '#org-drawer': drawer,
      '#org-body': body,
      '#ob-health-open-office': shortcut,
    })[selector],
    renderOrgDrawer: () => { renderCount++; },
  });
  vm.runInContext(html.slice(begin, end), context);
  return {
    context, tab, shortcut, body, finishLoad,
    async installed(value) { installed = value; await context.syncOfficeSlot(); },
    counts: () => [loadCount, destroyCount, renderCount, focusCount, projectCount],
  };
}

test('virtual office remains unloaded until visited and cleans the mounted view on uninstall', async () => {
  const f = fixture(), c = f.context;
  await f.installed(false);
  c.loadOfficeSlot();
  assert.equal(f.tab.hidden, true);
  assert.equal(f.shortcut.hidden, true);
  assert.deepEqual(f.counts(), [0, 0, 0, 0, 0]);

  await f.installed(true);
  assert.equal(f.tab.hidden, false);
  assert.equal(f.shortcut.hidden, false);
  assert.deepEqual(f.counts(), [0, 0, 0, 0, 0]);

  c.orgTab = 'office';
  c.loadOfficeSlot();
  c.loadOfficeSlot();
  f.finishLoad(true);
  await c.officeSlotLoad;
  assert.deepEqual(f.counts(), [1, 0, 1, 0, 1]);
  f.body.dataset.officePlugin = 'habblaud';

  await f.installed(false);
  assert.equal(c.orgTab, 'bots');
  assert.equal(c.projectOffice, null);
  assert.equal(f.body.dataset.officePlugin, undefined);
  assert.equal(f.tab.hidden, true);
  assert.equal(f.shortcut.hidden, true);
  assert.deepEqual(f.counts(), [1, 1, 2, 1, 1]);
});

test('a resource load that completes after disable does not mount the old office', async () => {
  const f = fixture(), c = f.context;
  await f.installed(true);
  c.orgTab = 'office';
  c.loadOfficeSlot();
  const pending = c.officeSlotLoad;
  await f.installed(false);
  f.finishLoad(true);
  await pending;
  assert.equal(c.orgTab, 'bots');
  assert.equal(c.projectOffice, null);
  assert.deepEqual(f.counts(), [1, 0, 1, 1, 0]);
});
