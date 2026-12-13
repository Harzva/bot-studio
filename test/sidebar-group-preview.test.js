'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mount } = require('../renderer/openbot-sidebar-group-preview');

const turn = () => new Promise(resolve => setImmediate(resolve));
const groups = [{ name: '<img src=x>', botIds: ['sky'] }, { name: '测试', botIds: ['sea', 'ink'] }];
const reply = { ok: true, brain: { id: 'sky', name: 'North' }, scopeRevision: 'revision-one', groups };
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
class Element extends EventTarget {
  constructor(tag, document) {
    super();
    this.tag = tag;
    this.ownerDocument = document;
    this.children = [];
    this.attributes = {};
    this.textContent = '';
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); return node; }
  replaceChildren() { this.children = []; }
  click() { this.dispatchEvent(new Event('click')); }
  focus() { this.ownerDocument.activeElement = this; }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatchEvent(new Event('close')); }
}
function fixture({ save } = {}) {
  const document = { createElement(tag) { return new Element(tag, this); } };
  const dialog = document.createElement('dialog'), trigger = document.createElement('button');
  const ui = Object.fromEntries(['title', 'status', 'list', 'apply', 'retry', 'cancel'].map(name => [name, document.createElement(name)]));
  dialog.querySelector = selector => ui[selector.slice('[data-sg-'.length, -1)];
  const context = { scope: { mode: 'all', spaceId: '' }, brain: { id: 'sky', name: 'North' },
    bots: [{ id: 'sea', name: 'Twins' }, { id: 'sky', name: 'North' }, { id: 'ink', name: 'Twins' }],
    assignmentsKey: 'before', language: 'en' };
  const calls = [], writes = [];
  const api = mount({ dialog, trigger, getContext: () => context,
    request(payload) { const wait = deferred(); calls.push({ payload, ...wait }); return wait.promise; },
    apply(value, seen) { writes.push({ value, seen }); return save?.(); },
    tr: (zh, en) => context.language === 'en' ? en : zh });
  return { document, dialog, trigger, ui, context, api, calls, writes };
}
async function preview(f, response = reply) {
  f.trigger.click();
  f.calls.at(-1).resolve(structuredClone(response));
  await turn();
}
test('shows complete review using literal names and stable identities, no writes until same revision is verified', async () => {
  const f = fixture();
  f.trigger.click();
  assert.equal(f.document.activeElement, f.ui.cancel);
  assert.match(f.ui.status.textContent, /North/);
  assert.deepEqual(f.calls[0].payload, { scope: { mode: 'all', spaceId: '' }, botIds: ['sea', 'sky', 'ink'], language: 'en' });
  f.ui.apply.click();
  assert.equal(f.calls.length, 1);
  f.calls[0].resolve(reply);
  await turn();
  assert.deepEqual(f.ui.list.children.map(section => [section.children[0].textContent, section.children[1].children.map(li => li.textContent)]),
    [['<img src=x>', ['North']], ['测试', ['Twins (sea)', 'Twins (ink)']]]);
  assert.equal(f.writes.length, 0);
  f.context.bots.reverse();
  f.api.refresh();
  f.ui.apply.click(); f.ui.apply.click();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1].payload, { ...f.calls[0].payload, validateOnly: true, expectedBrainId: 'sky', expectedScopeRevision: 'revision-one' });
  assert.equal(f.writes.length, 0);
  f.calls[1].resolve({ ok: true, scopeRevision: reply.scopeRevision });
  await turn();
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.writes[0].value, groups);
  assert.equal(f.writes[0].seen.assignmentsKey, 'before');
  assert.equal(f.dialog.open, false);
});
test('cancellation during generation and confirmation invalidates late responses, including when reopened', async () => {
  const f = fixture();
  f.api.open();
  const esc = new Event('cancel', { cancelable: true });
  f.dialog.dispatchEvent(esc);
  assert.ok(esc.defaultPrevented);
  f.api.open();
  f.calls[0].resolve(reply); await turn();
  assert.ok(f.ui.apply.disabled);
  assert.equal(f.ui.list.children.length, 0);
  f.calls[1].resolve(reply); await turn();
  f.ui.apply.click();
  f.ui.cancel.click();
  f.api.open();
  f.calls[2].resolve({ ok: true, scopeRevision: reply.scopeRevision });
  await turn();
  assert.ok(f.dialog.open);
  assert.equal(f.writes.length, 0);
  assert.equal(f.ui.list.children.length, 0);
});
test('a changed scope, member, main Bot or membership assignment immediately clears the old preview', async () => {
  for (const change of [
    c => { c.scope.mode = 'space'; c.scope.spaceId = 'other'; },
    c => c.bots.shift(), c => { c.bots[1].name = 'South'; },
    c => { c.brain.id = 'ink'; }, c => { c.assignmentsKey = 'other'; }
  ]) {
    const f = fixture(); await preview(f);
    change(f.context); f.api.refresh();
    assert.equal(f.ui.list.children.length, 0);
    assert.equal(f.ui.retry.hidden, false);
    assert.ok(f.ui.apply.disabled);
    f.ui.apply.click();
    assert.equal(f.calls.length, 1);
    assert.equal(f.writes.length, 0);
  }
});
test('confirmation rejects local drift during validation and server rejection or mismatched revisions', async () => {
  for (const variant of ['local', 'server', 'revision']) {
    const f = fixture(); await preview(f); f.ui.apply.click();
    if (variant === 'local') f.context.assignmentsKey = 'new-assignment';
    f.calls[1].resolve(variant === 'server' ? { ok: false, message: 'Recheck roster.' } :
      { ok: true, scopeRevision: variant === 'revision' ? 'another' : reply.scopeRevision });
    await turn();
    assert.equal(f.ui.list.children.length, 0);
    assert.equal(f.writes.length, 0);
    assert.equal(f.ui.retry.hidden, false);
  }
});
test('rejects incomplete, duplicate, foreign, empty, oversized or wrongly attributed model output', async () => {
  const variants = [
    { groups: [] }, { groups: [{ name: '', botIds: ['sea', 'ink', 'sky'] }] },
    { groups: [{ name: 'x', botIds: ['sea', 'ink', 'sky'] }, { name: 'Empty', botIds: [] }] },
    { groups: [{ name: 'A', botIds: ['sea'] }, { name: 'Ａ', botIds: ['ink', 'sky'] }] },
    { groups: [{ name: 'A', botIds: ['sea', 'sea', 'ink', 'sky'] }] },
    { groups: [{ name: 'A', botIds: ['sea', 'ink', 'other'] }] },
    { groups: [{ name: 'A', botIds: ['sea'] }] },
    { groups: [{ name: 'a'.repeat(65), botIds: ['sea', 'ink', 'sky'] }] },
    { brain: { id: 'other' } }, { scopeRevision: '' }
  ];
  for (const invalid of variants) {
    const f = fixture(); await preview(f, { ...reply, ...invalid });
    assert.ok(f.ui.apply.disabled);
    assert.equal(f.ui.retry.hidden, false);
    assert.equal(f.ui.list.children.length, 0);
    assert.equal(f.writes.length, 0);
  }
});
test('empty or unavailable inputs do not invoke the model, retry recovers from transport errors', async () => {
  const f = fixture();
  f.context.language = 'zh';
  f.context.bots = [];
  f.api.open();
  assert.match(f.ui.status.textContent, /没有可分组/);
  f.context.bots = [{ id: 'sky', name: '北' }];
  f.context.brain = null; f.ui.retry.click();
  assert.match(f.ui.status.textContent, /指定主脑/);
  assert.equal(f.calls.length, 0);
  f.context.brain = { id: 'sky', name: '北' };
  f.ui.retry.click(); f.ui.retry.click();
  assert.equal(f.calls.length, 1);
  f.calls[0].reject(new Error('transport')); await turn();
  assert.match(f.ui.status.textContent, /重试/);
  f.ui.retry.click();
  f.calls[1].resolve({ ...reply, brain: f.context.brain, groups: [{ name: '甲', botIds: ['sky'] }] });
  await turn();
  assert.match(f.ui.status.textContent, /北/);
  assert.equal(f.ui.apply.disabled, false);
});
test('pending async save ignores duplicate apply and cancellation, surfaces a persistence failure', async () => {
  const saving = deferred(), f = fixture({ save: () => saving.promise });
  await preview(f); f.ui.apply.click();
  f.calls[1].resolve({ ok: true, scopeRevision: reply.scopeRevision }); await turn();
  f.ui.apply.click(); f.ui.cancel.click();
  assert.equal(f.writes.length, 1);
  assert.ok(f.dialog.open);
  saving.resolve({ ok: false }); await turn();
  assert.match(f.ui.status.textContent, /save/);
  assert.equal(f.ui.retry.hidden, false);
});
test('queued native close and an earlier async save cannot dismiss a later opening', async () => {
  const saving = deferred(), f = fixture({ save: () => saving.promise });
  await preview(f); f.ui.apply.focus(); f.ui.apply.click();
  assert.equal(f.document.activeElement, f.ui.cancel);
  f.calls[1].resolve({ ok: true, scopeRevision: reply.scopeRevision }); await turn();
  // e.g. a host dismisses all its dialogs on a session change.
  f.dialog.close();
  f.api.open();
  f.dialog.dispatchEvent(new Event('close'));
  saving.resolve(true); await turn();
  assert.ok(f.dialog.open);
  assert.equal(f.ui.list.children.length, 0);
  f.calls[2].resolve(reply); await turn();
  assert.equal(f.ui.apply.disabled, false);
  assert.equal(f.writes.length, 1);
});
