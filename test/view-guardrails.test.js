'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createViewCallLimiter } = require('../src/view-call-limiter');
const {
  createHiddenFrameLru,
  bindInlineCardHeightGuard,
  collectA2uiCheckboxes,
  bindSilentChecklistSync,
  createFreshMountFetcher,
} = require('../src/view-guardrails');

test('view call limiter caps concurrent calls at 4 per view and aborts in-flight calls on view close', () => {
  const limiter = createViewCallLimiter({ maxConcurrentPerView: 4 });
  const leases = [];
  for (let i = 0; i < 4; i++) {
    leases.push(limiter.acquire('plugin-panel:example'));
  }
  assert.equal(limiter.activeCount('plugin-panel:example'), 4);
  assert.throws(() => limiter.acquire('plugin-panel:example'), { code: 'VIEW_CONCURRENCY_LIMIT' });

  // Separate view still has independent capacity
  const other = limiter.acquire('plugin-panel:other');
  assert.equal(limiter.activeCount('plugin-panel:other'), 1);

  leases[0].release();
  assert.equal(limiter.activeCount('plugin-panel:example'), 3);
  const replacement = limiter.acquire('plugin-panel:example');

  const abortedCount = limiter.abortView('plugin-panel:example');
  assert.equal(abortedCount, 4);
  assert.equal(replacement.signal.aborted, true);
  assert.equal(leases[1].signal.aborted, true);
  assert.equal(other.signal.aborted, false);
  other.release();
  limiter.close();
});

test('hidden frame LRU keeps 5 hidden frames, never evicts visible frames, and evicts synchronously', () => {
  const evicted = [];
  const lru = createHiddenFrameLru({
    maxHidden: 5,
    onEvict: (id, entry) => evicted.push({ id, entry }),
  });
  lru.show('visible-1', { v: 1 });
  for (let i = 1; i <= 6; i++) {
    lru.hide(`hidden-${i}`, { i });
  }
  assert.deepEqual(evicted, [{ id: 'hidden-1', entry: { i: 1 } }]);
  assert.deepEqual(lru.hiddenIds(), ['hidden-2', 'hidden-3', 'hidden-4', 'hidden-5', 'hidden-6']);
  assert.equal(lru.isVisible('visible-1'), true);

  // Promoting hidden-2 keeps it when hidden-7 is added, evicting hidden-3 instead
  lru.show('hidden-2');
  lru.hide('hidden-2');
  lru.hide('hidden-7', { i: 7 });
  assert.equal(evicted[1].id, 'hidden-3');
  assert.equal(lru.has('hidden-2'), true);
});

test('inline card height guard sets 150px fallback after 100ms when height is 0 and clears once rendered', async () => {
  let currentHeight = 0;
  const props = new Map();
  const fakeEl = {
    dataset: {},
    children: [],
    style: { setProperty: (k, v) => props.set(k, v) },
    getBoundingClientRect: () => ({ height: currentHeight }),
  };
  const dispose = bindInlineCardHeightGuard(fakeEl, { fallbackPx: 150, maxPx: 800, settleMs: 40 });
  assert.equal(props.get('--ob-inline-card-max-height'), '800px');
  assert.equal(props.get('--ob-inline-card-fallback-height'), '150px');
  assert.equal(fakeEl.dataset.heightFallback, undefined);

  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(fakeEl.dataset.heightFallback, 'true');
  dispose();

  // Already rendered element does not trigger fallback
  currentHeight = 220;
  const fakeRendered = {
    dataset: {},
    children: [],
    style: { setProperty: () => {} },
    getBoundingClientRect: () => ({ height: currentHeight }),
  };
  const dispose2 = bindInlineCardHeightGuard(fakeRendered, { fallbackPx: 150, maxPx: 800, settleMs: 40 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(fakeRendered.dataset.heightFallback, undefined);
  dispose2();
});

test('collectA2uiCheckboxes reads light DOM and shadow DOM checkboxes, and fresh mount aborts stale requests', async () => {
  const shadowInput = {
    tagName: 'INPUT',
    type: 'checkbox',
    checked: true,
    id: 'shadow_cb',
    getAttribute: name => name === 'aria-label' ? 'Shadow Item' : null,
    closest: () => null,
  };
  const lightInput = {
    tagName: 'INPUT',
    type: 'checkbox',
    checked: false,
    id: 'light_cb',
    getAttribute: () => null,
    closest: sel => sel === 'label' ? { textContent: 'Light Item' } : null,
  };
  const container = {
    querySelectorAll: () => [lightInput],
    children: [{
      querySelectorAll: () => [],
      children: [],
      shadowRoot: {
        querySelectorAll: () => [shadowInput],
        children: [],
      },
    }],
  };
  const found = collectA2uiCheckboxes(container);
  assert.deepEqual(found, [
    { id: 'light_cb', label: 'Light Item', checked: false },
    { id: 'shadow_cb', label: 'Shadow Item', checked: true },
  ]);

  let calls = 0;
  let resolveFirst;
  const fetcher = createFreshMountFetcher((signal, name) => {
    calls++;
    if (name === 'first') {
      return new Promise(resolve => {
        resolveFirst = () => resolve({ name, aborted: signal.aborted });
      });
    }
    return Promise.resolve({ name, aborted: signal.aborted });
  });
  const firstPromise = fetcher.mount('first');
  const second = await fetcher.mount('second');
  resolveFirst();
  const first = await firstPromise;
  assert.equal(calls, 2);
  assert.equal(first.stale, true);
  assert.equal(second.stale, false);
  assert.deepEqual(second.value, { name: 'second', aborted: false });
});

test('bindSilentChecklistSync consolidates change wiring, deduplication, and cleanup', async () => {
  const listeners = new Map();
  let items = [
    { tagName: 'INPUT', type: 'checkbox', checked: false, id: 'c1', getAttribute: () => 'Item A', closest: () => null },
    { tagName: 'INPUT', type: 'checkbox', checked: true, id: 'c2', getAttribute: () => 'Item B', closest: () => null },
  ];
  const container = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
    querySelectorAll: () => items,
    children: [],
  };
  let metaActive = true;
  const sent = [];
  const dispose = bindSilentChecklistSync({
    container,
    debounceMs: 10,
    send: payload => sent.push(payload),
    getMeta: () => (metaActive ? {
      botId: 'bot-1',
      viewId: 'a2ui:msg-1',
      source: 'a2ui',
      title: 'Checklist',
      summaryLabel: 'Checklist',
      kind: 'a2ui-checklist',
      structured: { messageId: 'msg-1' },
    } : null),
  });

  assert.equal(listeners.has('change'), true);
  listeners.get('change')();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].botId, 'bot-1');
  assert.equal(sent[0].viewId, 'a2ui:msg-1');
  assert.deepEqual(sent[0].structuredContent, {
    kind: 'a2ui-checklist',
    messageId: 'msg-1',
    total: 2,
    checked: ['Item B'],
    unchecked: ['Item A'],
  });

  // Duplicate state is suppressed
  listeners.get('change')();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(sent.length, 1);

  // Changed checkbox triggers second emission
  items[0].checked = true;
  listeners.get('change')();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].structuredContent.checked, ['Item A', 'Item B']);

  // Null meta skips emission
  metaActive = false;
  items[1].checked = false;
  listeners.get('change')();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(sent.length, 2);

  // Dispose removes listener and suppresses pending schedule
  metaActive = true;
  dispose();
  assert.equal(listeners.has('change'), false);
});
