'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createBotPageStore } = require('../src/bot-page-store');

const bot = 'bot_a';
const create = { type: 'create' };
const update = ({ id, revision }) => ({ type: 'update', id, revision });
const expectedError = code => ({ code });

function draft(title = 'Follow up') {
  return {
    title,
    surface: {
      version: '1.0',
      createSurface: {
        surfaceId: 'page',
        catalogId: 'https://github.com/Harzva/A2Page/catalogs/page-v1',
        components: [{ id: 'root', component: 'Text', text: 'Review release notes' }],
      },
    },
  };
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bot-pages-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const open = (options = {}) => createBotPageStore({ home, assertBot: () => true, ...options });
  const root = path.join(home, 'a2pages');
  return {
    home, open, root,
    file: () => path.join(root, fs.readdirSync(root).find(name => name.endsWith('.json'))),
  };
}

function pause(t) {
  let arrived, resume;
  const reached = new Promise(resolve => { arrived = resolve; });
  const released = new Promise(resolve => { resume = resolve; });
  t.after(resume);
  return {
    reached, resume,
    async wait() { arrived(); await released; },
  };
}

function pauseAtCAS(gate) {
  return async () => {
    const { createPageService } = await import('a2page');
    return { createPageService: ({ store }) => createPageService({ store: {
      ...store,
      async compareAndSet(...args) { await gate.wait(); return store.compareAndSet(...args); },
    } }) };
  };
}

function reachedBeforeSettlement(gate, pending) {
  return Promise.race([gate.reached, pending.then(() => assert.fail('Expected operation to wait'))]);
}

test('creates private durable pages, with historical receipts and a current reference open', async t => {
  const { home, open, root, file } = fixture(t);
  const store = open();
  assert.deepEqual(await store.list(bot), { items: [], references: {} });
  assert.deepEqual(fs.readdirSync(home), []);

  const first = await store.commit(bot, 'msg_create', create, draft('  Review  '));
  assert.deepEqual(first, { id: first.id, title: 'Review', revision: 1 });
  const second = await store.commit(bot, 'msg_update', update(first), draft('Revised'));
  assert.deepEqual(second, { id: first.id, title: 'Revised', revision: 2 });
  const reopened = open();
  const page = await reopened.get(bot, first.id);
  assert.deepEqual(page.scope, { workspaceId: 'personal', threadId: 'bot:bot_a' });
  assert.deepEqual(page.surface, draft().surface);
  assert.deepEqual(await reopened.list(bot), {
    items: [{ ...second, createdAt: page.createdAt, updatedAt: page.updatedAt }],
    references: { msg_create: first, msg_update: second },
  });
  assert.deepEqual(await reopened.commit(bot, 'msg_create', create, draft()), first);
  assert.deepEqual(await reopened.commit(bot, 'msg_update', update(first), draft()), second);
  assert.equal(page.title, second.title);
  assert.equal(page.revision, second.revision);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
});

test('scopes pages and source IDs per Bot, including IDs that differ only by case', async t => {
  const { open, root } = fixture(t);
  const store = open();
  const first = await store.commit(bot, 'msg_shared', create, draft());
  const other = await store.commit('Bot_a', 'msg_shared', create, draft('Other Bot'));
  assert.notEqual(first.id, other.id);
  assert.deepEqual((await store.list(bot)).references, { msg_shared: first });
  assert.deepEqual((await store.list('Bot_a')).references, { msg_shared: other });
  await assert.rejects(store.get('Bot_a', first.id), expectedError('PAGE_NOT_FOUND'));
  await assert.rejects(store.commit('Bot_a', 'msg_cross', update(first), draft()), expectedError('PAGE_NOT_FOUND'));
  assert.equal(fs.readdirSync(root).length, 2);
});

test('rejects invalid identities, request shapes and A2Page drafts without creating storage', async t => {
  const { home, open } = fixture(t);
  const store = open();
  await assert.rejects(store.list('../bot'), expectedError('PAGE_INVALID_ARGUMENT'));
  await assert.rejects(store.get(bot, '../page'), expectedError('PAGE_INVALID_ARGUMENT'));
  await assert.rejects(store.commit(bot, 'constructor', create, draft()), expectedError('PAGE_INVALID_ARGUMENT'));
  await assert.rejects(store.commit(bot, 'msg_create', { ...create, scope: {} }, draft()), expectedError('PAGE_INVALID_ARGUMENT'));
  await assert.rejects(store.commit(bot, 'msg_update', { type: 'update', id: 'page', revision: 0 }, draft()), expectedError('PAGE_INVALID_ARGUMENT'));
  const invalid = draft();
  invalid.surface.createSurface.components[0].component = 'Button';
  await assert.rejects(store.commit(bot, 'msg_bad_surface', create, invalid), { name: 'ZodError' });
  await assert.rejects(store.commit(bot, 'msg_blank', create, draft('   ')), { name: 'ZodError' });
  assert.deepEqual(fs.readdirSync(home), []);
});

test('does not recover from a stale backup when the primary is damaged or missing', async t => {
  const { open, file } = fixture(t);
  const store = open();
  const first = await store.commit(bot, 'msg_create', create, draft());
  await store.commit(bot, 'msg_update', update(first), draft('Revision two'));
  const filename = file(), backup = fs.readFileSync(filename + '.bak');
  const damaged = JSON.parse(fs.readFileSync(filename, 'utf8'));
  delete damaged.references.msg_create;
  fs.writeFileSync(filename, JSON.stringify(damaged));
  await assert.rejects(store.list(bot), expectedError('PAGE_RECOVERY_REQUIRED'));
  await assert.rejects(store.get(bot, first.id), expectedError('PAGE_RECOVERY_REQUIRED'));
  await assert.rejects(store.commit(bot, 'msg_create', create, draft()), expectedError('PAGE_RECOVERY_REQUIRED'));
  assert.deepEqual(JSON.parse(fs.readFileSync(filename, 'utf8')), damaged);

  fs.writeFileSync(filename, '{broken');
  await assert.rejects(store.list(bot), expectedError('PAGE_RECOVERY_REQUIRED'));
  fs.unlinkSync(filename);
  await assert.rejects(store.commit(bot, 'msg_create', create, draft()), expectedError('PAGE_RECOVERY_REQUIRED'));
  assert.equal(fs.existsSync(filename), false);
  assert.deepEqual(fs.readFileSync(filename + '.bak'), backup);
});

test('simultaneous creates from the same reply converge on one durable receipt', async t => {
  const { open } = fixture(t), gate = pause(t);
  const contender = open({ loadService: pauseAtCAS(gate) }).commit(bot, 'msg_create', create, draft());
  await reachedBeforeSettlement(gate, contender);
  const store = open();
  const winner = await store.commit(bot, 'msg_create', create, draft());
  gate.resume();
  assert.deepEqual(await contender, winner);
  const { items, references } = await store.list(bot);
  assert.equal(items.length, 1);
  assert.deepEqual(references, { msg_create: winner });
});

test('concurrent updates using one revision converge only for the same reply', async t => {
  const { open } = fixture(t), store = open();
  const first = await store.commit(bot, 'msg_create', create, draft());
  const gate = pause(t);
  const delayedStore = open({ loadService: pauseAtCAS(gate) });
  const duplicate = delayedStore.commit(bot, 'msg_winner', update(first), draft('Duplicate'));
  const stale = delayedStore.commit(bot, 'msg_stale', update(first), draft('Stale'));
  const rejected = assert.rejects(stale, expectedError('PAGE_CONFLICT'));
  await reachedBeforeSettlement(gate, duplicate);
  const winner = await store.commit(bot, 'msg_winner', update(first), draft('Winner'));
  gate.resume();
  assert.deepEqual(await duplicate, winner);
  await rejected;
  assert.deepEqual((await store.list(bot)).references, { msg_create: first, msg_winner: winner });
});

test('checks Bot access again after the loader and at the actual CAS', async t => {
  const { open } = fixture(t), store = open();
  const first = await store.commit(bot, 'msg_create', create, draft());
  let allowed = true;
  const importGate = pause(t);
  const reading = open({
    assertBot: () => allowed,
    loadService: async () => { await importGate.wait(); return import('a2page'); },
  });
  const pendingRead = reading.get(bot, first.id);
  await reachedBeforeSettlement(importGate, pendingRead);
  allowed = false;
  importGate.resume();
  await assert.rejects(pendingRead, expectedError('PAGE_SCOPE'));
  await assert.rejects(reading.list(bot), expectedError('PAGE_SCOPE'));

  allowed = true;
  const casGate = pause(t);
  const saving = open({ assertBot: () => allowed, loadService: pauseAtCAS(casGate) });
  const pendingWrite = saving.commit(bot, 'msg_revoke', update(first), draft('Revoked'));
  await reachedBeforeSettlement(casGate, pendingWrite);
  allowed = false;
  casGate.resume();
  await assert.rejects(pendingWrite, expectedError('PAGE_SCOPE'));
  assert.deepEqual((await store.list(bot)).references, { msg_create: first });
});

test('checks the synchronous source guard at entry, at CAS, and before returning a saved receipt', async t => {
  const { open, home } = fixture(t), store = open();
  await assert.rejects(store.commit(bot, 'msg_denied', create, draft(), () => false), expectedError('PAGE_SCOPE'));
  await assert.rejects(store.commit(bot, 'msg_async', create, draft(), async () => true), expectedError('PAGE_SCOPE'));
  assert.deepEqual(fs.readdirSync(home), []);

  let allowed = true;
  const gate = pause(t);
  const delayedStore = open({ loadService: pauseAtCAS(gate) });
  const pending = delayedStore.commit(bot, 'msg_revoke', create, draft(), () => allowed);
  await reachedBeforeSettlement(gate, pending);
  allowed = false;
  gate.resume();
  await assert.rejects(pending, expectedError('PAGE_SCOPE'));
  assert.deepEqual(fs.readdirSync(home), []);

  const first = await store.commit(bot, 'msg_create', create, draft(), () => {});
  let checks = 0;
  await assert.rejects(store.commit(bot, 'msg_create', create, draft(), () => ++checks === 1), expectedError('PAGE_SCOPE'));
  assert.equal(checks, 2);
  assert.deepEqual((await store.list(bot)).references, { msg_create: first });
});

test('rechecks the source guard before returning a concurrent same-reply winner', async t => {
  const { open } = fixture(t), store = open();
  const first = await store.commit(bot, 'msg_create', create, draft());
  const gate = pause(t);
  const delayedStore = open({ loadService: async () => { await gate.wait(); return import('a2page'); } });
  let allowed = true;
  const duplicate = delayedStore.commit(bot, 'msg_update', update(first), draft(), () => allowed);
  await reachedBeforeSettlement(gate, duplicate);
  const winner = await store.commit(bot, 'msg_update', update(first), draft('Winner'));
  allowed = false;
  gate.resume();
  await assert.rejects(duplicate, expectedError('PAGE_SCOPE'));
  assert.deepEqual((await store.list(bot)).references, { msg_create: first, msg_update: winner });
});
