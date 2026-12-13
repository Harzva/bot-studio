'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { createBotShortcuts, protectPinnedShortcuts } = require('../src/bot-shortcuts');

const BASE = process.env.TMPDIR || os.tmpdir();
const TMP = fs.mkdtempSync(path.join(BASE, 'bot-shortcuts-test-'));
after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

function bot(id, createdAt) {
  return { id, name: id, createdAt, pinnedShortcuts: [], pinnedShortcutsRevision: 0 };
}

function makeStore(bots) {
  let state = { bots: bots.map((item) => structuredClone(item)), activeId: bots[0] && bots[0].id };
  const commits = [];
  return {
    get state() { return state; },
    getState: () => state,
    commitState: (next) => { commits.push(next); state = next; return { ok: true }; },
    replace: (next) => { state = next; },
    commits,
  };
}

function makeService(store, overrides = {}) {
  const calls = { allowed: [], picked: 0, files: [], urls: [] };
  const service = createBotShortcuts({
    getState: store.getState,
    commitState: overrides.commitState || store.commitState,
    pickFiles: overrides.pickFiles || (async () => { calls.picked++; return []; }),
    openFile: overrides.openFile || (async (target) => { calls.files.push(target); return { ok: true }; }),
    openUrl: overrides.openUrl || (async (url) => { calls.urls.push(url); return { ok: true }; }),
    assertAllowed: overrides.assertAllowed || ((botId) => { calls.allowed.push(botId); }),
    ...(overrides.statFile ? { statFile: overrides.statFile } : {}),
    listFeatures: overrides.listFeatures,
    getFeatureScope: overrides.getFeatureScope,
  });
  return { service, calls };
}

test('A/B isolation: shortcuts stay on the requested Bot', async () => {
  const store = makeStore([bot('bot-a', 1), bot('bot-b', 2)]);
  const { service, calls } = makeService(store);
  const added = await service.addUrl({ botId: 'bot-a', expectedRevision: 0, url: 'https://example.com/a', label: 'A 站点' });
  assert.equal(added.ok, true);
  assert.equal(added.botId, 'bot-a');
  assert.equal(added.revision, 1);
  assert.equal(added.items.length, 1);
  assert.deepEqual((await service.list({ botId: 'bot-b' })).items, []);
  assert.equal((await service.list({ botId: 'bot-b' })).revision, 0);
  assert.equal((await service.list({ botId: 'bot-a' })).items[0].label, 'A 站点');
  const opened = await service.open({ botId: 'bot-a', id: added.items[0].id });
  assert.equal(opened.ok, true);
  assert.deepEqual(calls.urls, ['https://example.com/a']);
  const renamed = await service.rename({ botId: 'bot-a', expectedRevision: 1, id: added.items[0].id, label: 'A 改名' });
  assert.equal(renamed.revision, 2);
  assert.equal(renamed.items[0].label, 'A 改名');
  const removed = await service.remove({ botId: 'bot-a', expectedRevision: 2, id: added.items[0].id });
  assert.equal(removed.revision, 3);
  assert.deepEqual(removed.items, []);
  assert.deepEqual((await service.list({ botId: 'bot-a' })).items, []);
  assert.ok(calls.allowed.every((id) => id === 'bot-a' || id === 'bot-b'));
});

test('duplicate targets are rejected and shortcuts survive a service restart', async () => {
  const store = makeStore([bot('bot-a', 1)]);
  const first = makeService(store);
  await first.service.addUrl({ botId: 'bot-a', expectedRevision: 0, url: 'https://example.com/x', label: 'X' });
  await assert.rejects(
    first.service.addUrl({ botId: 'bot-a', expectedRevision: 1, url: 'https://example.com/x', label: 'X2' }),
    (error) => error.code === 'BOT_SHORTCUTS_DUPLICATE',
  );
  await assert.rejects(
    first.service.addUrl({ botId: 'bot-a', expectedRevision: 1, url: 'HTTPS://EXAMPLE.COM/x', label: 'X3' }),
    (error) => error.code === 'BOT_SHORTCUTS_DUPLICATE',
  );
  const second = makeService(store);
  const list = await second.service.list({ botId: 'bot-a' });
  assert.equal(list.revision, 1);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].target, 'https://example.com/x');
});

test('strict expectedRevision rejects stale mutations', async () => {
  const store = makeStore([bot('bot-a', 1)]);
  const { service } = makeService(store);
  await service.addUrl({ botId: 'bot-a', expectedRevision: 0, url: 'https://example.com/1', label: '1' });
  await assert.rejects(
    service.addUrl({ botId: 'bot-a', expectedRevision: 0, url: 'https://example.com/2', label: '2' }),
    (error) => error.code === 'STALE_REVISION',
  );
  const list = await service.list({ botId: 'bot-a' });
  assert.equal(list.revision, 1);
  assert.equal(list.items.length, 1);
});

test('only the registered feature can be pinned, with no automatic pins or external effects', async () => {
  const store = makeStore([bot('bot-a', 1), bot('bot-b', 2)]);
  const feature = { id: 'feishu-customer-service', label: '飞书客服' };
  let available = true;
  const catalog = async botId => botId === 'bot-a' && available ? [{ ...feature, hostPrivate: 'not exposed' }] : [];
  const { service, calls } = makeService(store, { listFeatures: catalog });
  assert.deepEqual((await service.list({ botId: 'bot-a' })).features, [feature]);
  assert.deepEqual((await service.list({ botId: 'bot-a' })).items, []);
  assert.deepEqual((await service.list({ botId: 'bot-b' })).features, []);
  assert.equal(store.commits.length, 0);
  const request = { botId: 'bot-a', expectedRevision: 0, featureId: feature.id };
  await assert.rejects(service.addFeature({ ...request, botId: 'bot-b' }), { code: 'BOT_SHORTCUTS_FEATURE_UNAVAILABLE' });
  await assert.rejects(service.addFeature({ ...request, featureId: 'javascript:alert(1)' }), { code: 'BOT_SHORTCUTS_INVALID' });
  await assert.rejects(service.addFeature({ ...request, featureId: 'other-feature' }), { code: 'BOT_SHORTCUTS_FEATURE_UNAVAILABLE' });
  await assert.rejects(service.addFeature({ ...request, target: 'https://example.com/' }), { code: 'BOT_SHORTCUTS_INVALID' });
  const result = await service.addFeature(request);
  const pin = result.items[0];
  assert.equal(result.revision, 1);
  assert.deepEqual({ kind: pin.kind, label: pin.label, target: pin.target, scope: pin.featureScope }, {
    kind: 'feature', label: feature.label, target: feature.id, scope: 'personal',
  });
  assert.equal(store.commits.length, 1);
  assert.deepEqual(calls.files, []);
  assert.deepEqual(calls.urls, []);
  assert.equal(calls.picked, 0);
  await assert.rejects(service.addFeature(request), { code: 'STALE_REVISION' });
  await assert.rejects(service.addFeature({ ...request, expectedRevision: 1 }), { code: 'BOT_SHORTCUTS_DUPLICATE' });
  const restart = makeService(store, { listFeatures: catalog });
  assert.equal((await restart.service.open({ botId: 'bot-a', id: pin.id })).featureId, feature.id);
  await assert.rejects(restart.service.open({ botId: 'bot-b', id: pin.id }), { code: 'BOT_SHORTCUTS_NOT_FOUND' });
  available = false;
  await assert.rejects(restart.service.open({ botId: 'bot-a', id: pin.id }), { code: 'BOT_SHORTCUTS_FEATURE_UNAVAILABLE' });
  assert.deepEqual(restart.calls.urls, []);
  assert.deepEqual(restart.calls.files, []);
});

test('feature pins stay in their original space while other shortcuts keep the existing order', async () => {
  const store = makeStore([bot('bot-a', 1)]);
  const id = 'feishu-customer-service';
  let space = 'space-a';
  const { service } = makeService(store, { listFeatures: () => [{ id, label: '飞书客服' }], getFeatureScope: () => space });
  const target = { botId: 'bot-a' };
  const first = (await service.addUrl({ ...target, expectedRevision: 0, url: 'https://example.com/one' })).items[0];
  const feature = (await service.addFeature({ ...target, expectedRevision: 1, featureId: id })).items[1];
  const second = (await service.addUrl({ ...target, expectedRevision: 2, url: 'https://example.com/two' })).items[2];
  space = 'space-b';
  assert.deepEqual((await service.list(target)).items.map(item => item.id), [first.id, second.id]);
  await assert.rejects(service.addFeature({ ...target, expectedRevision: 3, featureId: id, featureScope: 'space-a' }),
    { code: 'BOT_SHORTCUTS_SCOPE_CHANGED' });
  for (const method of ['open', 'rename', 'remove', 'move']) {
    await assert.rejects(service[method]({ ...target, expectedRevision: 3, id: feature.id, label: 'forged', direction: 1 }),
      { code: 'BOT_SHORTCUTS_NOT_FOUND' });
  }
  const moved = await service.move({ ...target, expectedRevision: 3, id: first.id, direction: 1 });
  assert.deepEqual(moved.items.map(item => item.id), [second.id, first.id]);
  const distinct = (await service.addFeature({ ...target, expectedRevision: 4, featureId: id })).items.find(item => item.kind === 'feature');
  assert.notEqual(distinct.id, feature.id);
  space = 'space-a';
  assert.deepEqual((await service.list(target)).items.map(item => item.id), [second.id, feature.id, first.id]);
  const renamed = await service.rename({ ...target, expectedRevision: 5, id: feature.id, label: '客服试点' });
  assert.equal(renamed.items[1].label, '客服试点');
  const removed = await service.remove({ ...target, expectedRevision: 6, id: feature.id });
  assert.deepEqual(removed.items.map(item => item.id), [second.id, first.id]);
  space = 'space-b';
  assert.equal((await service.open({ ...target, id: distinct.id })).featureId, id);
});

test('an asynchronous feature catalog cannot pin or open after the same Bot switches spaces', async () => {
  const store = makeStore([bot('bot-a', 1)]);
  const entry = { id: 'feishu-customer-service', label: '飞书客服' };
  let space = 'space-a', switchWhenResolving = false;
  const { service } = makeService(store, {
    getFeatureScope: () => space,
    listFeatures: async () => {
      await Promise.resolve();
      if (switchWhenResolving) space = 'space-b';
      return [entry];
    },
  });
  const request = { botId: 'bot-a', expectedRevision: 0, featureId: entry.id };
  switchWhenResolving = true;
  await assert.rejects(service.addFeature(request), { code: 'BOT_SHORTCUTS_SCOPE_CHANGED' });
  assert.equal(store.commits.length, 0);
  space = 'space-a'; switchWhenResolving = false;
  const saved = await service.addFeature(request);
  switchWhenResolving = true;
  await assert.rejects(service.open({ botId: 'bot-a', id: saved.items[0].id }), { code: 'BOT_SHORTCUTS_SCOPE_CHANGED' });
  assert.equal(store.commits.length, 1);
});

test('a picker that changes the selected Bot still adds to the original Bot', async () => {
  const store = makeStore([bot('bot-a', 1), bot('bot-b', 2)]);
  const file = path.join(TMP, 'note.txt');
  fs.writeFileSync(file, 'fixture');
  const { service } = makeService(store, {
    pickFiles: async () => { store.replace({ ...store.state, activeId: 'bot-b' }); return [file]; },
  });
  const result = await service.addFiles({ botId: 'bot-a', expectedRevision: 0 });
  assert.equal(result.botId, 'bot-a');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].kind, 'file');
  assert.equal(result.items[0].target, file);
  assert.equal((await service.list({ botId: 'bot-a' })).items.length, 1);
  assert.equal((await service.list({ botId: 'bot-b' })).items.length, 0);
  const duplicate = makeService(store, { pickFiles: async () => [path.join(TMP, '.', 'note.txt')] });
  await assert.rejects(
    duplicate.service.addFiles({ botId: 'bot-a', expectedRevision: 1 }),
    (error) => error.code === 'BOT_SHORTCUTS_DUPLICATE',
  );
  const canceled = makeService(store, { pickFiles: async () => [] });
  const unchanged = await canceled.service.addFiles({ botId: 'bot-a', expectedRevision: 1 });
  assert.equal(unchanged.canceled, true);
  assert.equal(unchanged.revision, 1);
  assert.equal(unchanged.items.length, 1);
});

test('removing or recreating the Bot while the picker is open rejects the add', async () => {
  const file = path.join(TMP, 'picker.txt');
  fs.writeFileSync(file, 'fixture');
  const removedStore = makeStore([bot('bot-a', 1)]);
  const removed = makeService(removedStore, {
    pickFiles: async () => { removedStore.replace({ bots: [] }); return [file]; },
  });
  await assert.rejects(
    removed.service.addFiles({ botId: 'bot-a', expectedRevision: 0 }),
    (error) => error.code === 'BOT_SHORTCUTS_BOT_CHANGED',
  );
  assert.deepEqual(removedStore.state.bots, []);
  const recreatedStore = makeStore([bot('bot-a', 1)]);
  const recreated = makeService(recreatedStore, {
    pickFiles: async () => { recreatedStore.replace({ bots: [bot('bot-a', 99)] }); return [file]; },
  });
  await assert.rejects(
    recreated.service.addFiles({ botId: 'bot-a', expectedRevision: 0 }),
    (error) => error.code === 'BOT_SHORTCUTS_BOT_CHANGED',
  );
  assert.equal(recreatedStore.state.bots[0].pinnedShortcuts.length, 0);
  assert.equal(recreatedStore.state.bots[0].pinnedShortcutsRevision, 0);
});

test('URL shortcuts only accept safe http/https targets', async () => {
  const store = makeStore([bot('bot-a', 1)]);
  const { service } = makeService(store);
  const bad = [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'http://user:pass@example.com/',
    'http://example.com@evil.example/',
    'ftp://example.com/file',
    'https://example.com/' + 'a'.repeat(4096),
    '',
  ];
  for (const url of bad) {
    await assert.rejects(
      service.addUrl({ botId: 'bot-a', expectedRevision: 0, url, label: 'bad' }),
      (error) => error.code === 'BOT_SHORTCUTS_URL_INVALID',
      url,
    );
  }
  assert.equal((await service.list({ botId: 'bot-a' })).items.length, 0);
  const local = await service.addUrl({ botId: 'bot-a', expectedRevision: 0, url: 'http://localhost:3000/x', label: '本地' });
  assert.equal(local.items[0].target, 'http://localhost:3000/x');
  const loopback = await service.addUrl({ botId: 'bot-a', expectedRevision: 1, url: 'https://127.0.0.1:8443/', label: '回环' });
  assert.equal(loopback.items.length, 2);
});

test('missing files fail explicitly and HTML opens through the injected adapter', async () => {
  const store = makeStore([bot('bot-a', 1)]);
  const missing = path.join(TMP, 'gone.txt');
  const picker = makeService(store, { pickFiles: async () => [missing] });
  await assert.rejects(
    picker.service.addFiles({ botId: 'bot-a', expectedRevision: 0 }),
    (error) => error.code === 'BOT_SHORTCUTS_FILE_MISSING',
  );
  assert.equal(store.state.bots[0].pinnedShortcuts.length, 0);
  const rawPath = makeService(store, { pickFiles: async () => [] });
  await assert.rejects(
    rawPath.service.addFiles({ botId: 'bot-a', expectedRevision: 0, path: '/etc/passwd' }),
    (error) => error.code === 'BOT_SHORTCUTS_INVALID',
  );
  assert.equal(store.state.bots[0].pinnedShortcuts.length, 0);
  const html = path.join(TMP, 'page.html');
  fs.writeFileSync(html, '<html></html>');
  const opened = [];
  const add = makeService(store, {
    pickFiles: async () => [html],
    openFile: async (target) => { opened.push(target); return { ok: true }; },
  });
  const added = await add.service.addFiles({ botId: 'bot-a', expectedRevision: 0 });
  assert.equal(added.items[0].kind, 'file');
  assert.equal((await add.service.open({ botId: 'bot-a', id: added.items[0].id })).ok, true);
  assert.deepEqual(opened, [html]);
  fs.unlinkSync(html);
  await assert.rejects(
    add.service.open({ botId: 'bot-a', id: added.items[0].id }),
    (error) => error.code === 'BOT_SHORTCUTS_FILE_MISSING',
  );
});

test('a failed commit leaves live state unchanged and the snapshot guard preserves host fields', async () => {
  const store = makeStore([bot('bot-a', 1), bot('bot-b', 2)]);
  const before = structuredClone(store.state);
  const { service } = makeService(store, {
    commitState: () => ({ ok: false, code: 'STORE_FAILED', message: '磁盘只读' }),
  });
  await assert.rejects(
    service.addUrl({ botId: 'bot-a', expectedRevision: 0, url: 'https://example.com/fail', label: '失败' }),
    (error) => error.code === 'STORE_FAILED',
  );
  assert.deepEqual(store.state, before);
  const current = { bots: [
    { ...bot('bot-a', 1), pinnedShortcuts: [{ id: 'sc_1', kind: 'url', label: '真实', target: 'https://example.com/real', createdAt: 5 }], pinnedShortcutsRevision: 3 },
    bot('bot-b', 2),
  ] };
  const incoming = { bots: [
    { ...bot('bot-a', 1), pinnedShortcuts: [{ id: 'sc_evil', kind: 'url', label: '注入', target: 'https://evil.example/', createdAt: 6 }], pinnedShortcutsRevision: 99 },
    { ...bot('bot-b', 2), pinnedShortcuts: [{ id: 'sc_new', kind: 'url', label: '新 Bot 注入', target: 'https://evil.example/new', createdAt: 7 }], pinnedShortcutsRevision: 4 },
    { ...bot('bot-c', 3), pinnedShortcuts: [{ id: 'sc_c', kind: 'url', label: '新 Bot', target: 'https://evil.example/c', createdAt: 8 }], pinnedShortcutsRevision: 2 },
  ] };
  const guarded = protectPinnedShortcuts(incoming, current);
  assert.deepEqual(guarded.bots[0].pinnedShortcuts, current.bots[0].pinnedShortcuts);
  assert.equal(guarded.bots[0].pinnedShortcutsRevision, 3);
  assert.deepEqual(guarded.bots[1].pinnedShortcuts, []);
  assert.equal(guarded.bots[1].pinnedShortcutsRevision, 0);
  assert.deepEqual(guarded.bots[2].pinnedShortcuts, []);
  assert.equal(guarded.bots[2].pinnedShortcutsRevision, 0);
  assert.equal(incoming.bots[0].pinnedShortcutsRevision, 99);
  assert.equal(incoming.bots[2].pinnedShortcuts.length, 1);
  const omitted = protectPinnedShortcuts({ bots: [{ id: 'bot-a', createdAt: 1 }] }, current);
  assert.deepEqual(omitted.bots[0].pinnedShortcuts, current.bots[0].pinnedShortcuts);
  assert.equal(omitted.bots[0].pinnedShortcutsRevision, 3);
});


test('file open rechecks current permission and record after asynchronous stat, before any OS effect', async () => {
  for (const change of ['revoke', 'remove']) {
    const store = makeStore([bot('bot-a', 1)]);
    store.state.bots[0].pinnedShortcuts = [{ id: 'fixed', kind: 'file', label: 'owned', target: path.join(TMP, 'owned.html'), createdAt: 1 }];
    let allowed = true, effects = 0;
    const { service } = makeService(store, {
      assertAllowed: () => allowed,
      statFile: async () => { if (change === 'revoke') allowed = false; else store.state.bots[0].pinnedShortcuts = []; return { isFile: () => true }; },
      openFile: async () => { effects++; },
    });
    await assert.rejects(service.open({ botId: 'bot-a', id: 'fixed' }), e => ['BOT_SHORTCUTS_FORBIDDEN', 'BOT_SHORTCUTS_BOT_CHANGED'].includes(e.code));
    assert.equal(effects, 0, change);
  }
});

test('normal renderer saves cannot erase host pins by omitting or altering Bot createdAt', () => {
  const current = { bots: [{ ...bot('bot-a', 1), pinnedShortcutsRevision: 4,
    pinnedShortcuts: [{ id: 'fixed', kind: 'url', label: 'owned', target: 'https://example.com/', createdAt: 1 }] }] };
  for (const createdAt of [undefined, 999]) {
    const saved = protectPinnedShortcuts({ bots: [{ id: 'bot-a', createdAt, pinnedShortcuts: [] }] }, current);
    assert.deepEqual(saved.bots[0].pinnedShortcuts, current.bots[0].pinnedShortcuts);
    assert.equal(saved.bots[0].pinnedShortcutsRevision, 4);
  }
});

test('reordering is revision checked and does not change another Bot’s shortcuts', async () => {
  const store = makeStore([bot('bot-a', 1), bot('bot-b', 2)]);
  const { service } = makeService(store);
  const a = await service.addUrl({ botId: 'bot-a', expectedRevision: 0, url: 'https://example.com/a' });
  const b = await service.addUrl({ botId: 'bot-a', expectedRevision: 1, url: 'https://example.com/b' });
  const foreign = await service.addUrl({ botId: 'bot-b', expectedRevision: 0, url: 'https://example.com/b' });
  const moved = await service.move({ botId: 'bot-a', expectedRevision: 2, id: b.items[1].id, direction: -1 });
  assert.deepEqual(moved.items.map(row => row.id), [b.items[1].id, a.items[0].id]);
  assert.deepEqual((await service.list({ botId: 'bot-b' })).items, foreign.items);
  await assert.rejects(service.move({ botId: 'bot-a', expectedRevision: 2, id: a.items[0].id, direction: -1 }), { code: 'STALE_REVISION' });
  await assert.rejects(service.move({ botId: 'bot-a', expectedRevision: 3, id: foreign.items[0].id, direction: -1 }), { code: 'BOT_SHORTCUTS_NOT_FOUND' });
  assert.deepEqual((await makeService(store).service.list({ botId: 'bot-a' })).items, moved.items);
});
