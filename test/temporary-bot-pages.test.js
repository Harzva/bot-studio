'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTemporaryBotPages } = require('../src/temporary-bot-pages');
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const turn = () => new Promise(resolve => setImmediate(resolve));
function fixture(overrides = {}) {
  const visits = new Map(), calls = [], projects = new Set(['p']);
  const state = () => ({ spaces: ['a', 'b'].map(id => ({ id, memberBotIds: ['permanent', ...[...visits.values()].filter(v => v.spaceId === id).map(v => v.botId)], temporaryBotIds: [...visits.values()].filter(v => v.spaceId === id).map(v => v.botId) })) });
  const organization = { state, joinTemporary(input) {
    calls.push(['join', input]); if (input.botId !== 'permanent') visits.set(input.sessionId + ':' + input.botId, input); return state();
  }, leaveTemporary(token) {
    calls.push(['leave', token]); const removed = [...visits.values()].filter(v => v.sessionId === token);
    for (const [key, visit] of visits) if (visit.sessionId === token) visits.delete(key);
    return { ok: true, removed };
  } };
  const meetings = { view: () => ({ meeting: { id: 'm', status: 'open' } }), joinTemporary(input) {
    visits.set(input.sessionId, input); return { ok: true, temporary: true, duplicate: false, ...input };
  }, leaveTemporary(token) { visits.delete(token); return { ok: true, removed: [] }; } };
  const workspace = { selection() {}, read: (_spaceId, _type, id) => projects.has(id) ? { id } : null };
  let serial = 0;
  const revoked = [];
  const host = createTemporaryBotPages({ getOrganization: () => organization, getMeetings: () => meetings,
    getWorkspace: () => workspace, onRevoked: rows => revoked.push(rows), newToken: () => String(++serial), ...overrides });
  return { host, organization, meetings, workspace, visits, calls, projects, revoked, sender: {} };
}
const isStale = error => error.code === 'TEMP_PAGE_STALE';

test('page change synchronously revokes guests; old token cannot revoke new page', async () => {
  const f = fixture(), first = await f.host.enter(f.sender, { kind: 'space', id: 'a' });
  const joined = await f.host.join(f.sender, { token: first.token, botId: 'guest' });
  assert.equal(joined.temporary, true); assert.equal(joined.duplicate, false);
  const next = f.host.enter(f.sender, { kind: 'group', id: 'b' });
  assert.equal(f.visits.size, 0);
  const second = await next;
  await f.host.join(f.sender, { token: second.token, botId: 'guest' });
  assert.deepEqual(await f.host.leave(f.sender, { token: first.token }), { ok: true, stale: true });
  assert.equal(f.visits.size, 1); assert.equal(f.revoked.length, 1);
  await f.host.release(f.sender); assert.equal(f.visits.size, 0);
});

test('same context retains token; permanent membership and repeated drops are idempotent', async () => {
  const f = fixture(), page = { kind: 'space', id: 'a' };
  const [one, two] = await Promise.all([f.host.enter(f.sender, page), f.host.enter(f.sender, page)]);
  assert.equal(one.token, two.token);
  const input = { token: one.token, botId: 'guest' };
  await Promise.all([f.host.join(f.sender, input), f.host.join(f.sender, input)]);
  assert.equal(f.calls.filter(row => row[0] === 'join').length, 1);
  assert.equal((await f.host.join(f.sender, input)).duplicate, true);
  const permanent = await f.host.join(f.sender, { token: one.token, botId: 'permanent' });
  assert.equal(permanent.temporary, false); assert.equal(permanent.duplicate, true);
});

test('deferred service resolution cannot resurrect a page left before initialization', async () => {
  const gate = deferred(), f = fixture({ getOrganization: () => gate.promise });
  const enter = f.host.enter(f.sender, { kind: 'space', id: 'a' });
  const rejected = assert.rejects(enter, isStale);
  await turn(); await f.host.release(f.sender);
  gate.resolve(f.organization); await rejected;
  assert.equal(f.calls.length, 0); assert.equal(f.visits.size, 0);
});

test('concurrent enters accept only latest context despite delayed service handles', async () => {
  const gate = deferred(), f = fixture({ getOrganization: () => gate.promise });
  const first = f.host.enter(f.sender, { kind: 'space', id: 'a' });
  const rejected = assert.rejects(first, isStale);
  await turn(); const second = f.host.enter(f.sender, { kind: 'group', id: 'b' });
  gate.resolve(f.organization); await rejected;
  const page = await second; assert.equal(page.id, 'b');
  await f.host.join(f.sender, { token: page.token, botId: 'guest' });
  assert.equal([...f.visits.values()][0].spaceId, 'b');
});

test('join awaiting a service handle rechecks lease before any mutation', async () => {
  const f = fixture(), page = await f.host.enter(f.sender, { kind: 'space', id: 'a' });
  const gate = deferred(), old = f.organization.state;
  f.organization.state = () => gate.promise;
  const join = f.host.join(f.sender, { token: page.token, botId: 'guest' });
  const rejected = assert.rejects(join, isStale);
  await turn(); await f.host.leave(f.sender, { token: page.token });
  gate.resolve(old()); await rejected;
  assert.equal(f.calls.filter(row => row[0] === 'join').length, 0);
});

test('async join completing after page exit is cleaned without touching replacement lease', async () => {
  const f = fixture(), page = await f.host.enter(f.sender, { kind: 'space', id: 'a' });
  const gate = deferred(), original = f.organization.joinTemporary;
  f.organization.joinTemporary = async input => { await gate.promise; return original(input); };
  const join = f.host.join(f.sender, { token: page.token, botId: 'late' });
  const rejected = assert.rejects(join, isStale);
  await turn(); await f.host.release(f.sender);
  f.organization.joinTemporary = original;
  const next = await f.host.enter(f.sender, { kind: 'space', id: 'b' });
  await f.host.join(f.sender, { token: next.token, botId: 'current' });
  gate.resolve(); await rejected;
  assert.deepEqual([...f.visits.values()].map(v => v.botId), ['current']);
});

test('project target must exist and is rechecked on join', async () => {
  const f = fixture();
  await assert.rejects(f.host.enter(f.sender, { kind: 'project', id: 'missing', spaceId: 'a' }), { code: 'TEMP_PAGE_UNAVAILABLE' });
  const page = await f.host.enter(f.sender, { kind: 'project', id: 'p', spaceId: 'a' });
  f.projects.delete('p');
  await assert.rejects(f.host.join(f.sender, { token: page.token, botId: 'guest' }), { code: 'TEMP_PAGE_UNAVAILABLE' });
  assert.equal(f.visits.size, 0);
});

test('meeting is isolated from organization and revoked on release', async () => {
  const f = fixture(), page = await f.host.enter(f.sender, { kind: 'meeting', id: 'm' });
  const result = await f.host.join(f.sender, { token: page.token, botId: 'guest' });
  assert.equal(result.meetingId, 'm'); assert.equal(f.calls.length, 0);
  await f.host.release(f.sender); assert.equal(f.visits.size, 0);
});

test('sender tokens cannot be reused by another webContents', async () => {
  const f = fixture(), page = await f.host.enter(f.sender, { kind: 'space', id: 'a' });
  await assert.rejects(f.host.join({}, { token: page.token, botId: 'guest' }), isStale);
  assert.equal(f.visits.size, 0);
});

test('new page waits for prior cleanup and cleanup failure fails closed', async () => {
  const f = fixture(), page = await f.host.enter(f.sender, { kind: 'space', id: 'a' });
  await f.host.join(f.sender, { token: page.token, botId: 'guest' });
  const gate = deferred(), original = f.organization.leaveTemporary;
  f.organization.leaveTemporary = token => { original(token); return gate.promise; };
  const next = f.host.enter(f.sender, { kind: 'space', id: 'b' });
  const rejected = assert.rejects(next, { code: 'CLEANUP_TEST' });
  assert.equal(f.visits.size, 0);
  gate.reject(Object.assign(new Error('failed'), { code: 'CLEANUP_TEST' }));
  await rejected;
  await assert.rejects(f.host.enter(f.sender, { kind: 'space', id: 'a' }), { code: 'CLEANUP_TEST' });
});

test('main-frame navigation/reload, renderer loss, destruction and window close release leases', async () => {
  const { EventEmitter } = require('node:events');
  const { bindTemporaryBotPageLifecycle } = require('../src/temporary-bot-pages');
  for (const event of ['did-start-navigation', 'render-process-gone', 'destroyed', 'close']) {
    const f = fixture(), window = new EventEmitter(); window.webContents = new EventEmitter();
    const errors = []; bindTemporaryBotPageLifecycle(window, () => f.host, error => errors.push(error));
    const page = await f.host.enter(window.webContents, { kind: 'space', id: 'a' });
    await f.host.join(window.webContents, { token: page.token, botId: 'guest' });
    window.webContents.emit('did-start-navigation', {}, 'iframe', false, false);
    assert.equal(f.visits.size, 1, 'subframe navigation cannot revoke main page');
    if (event === 'close') window.emit(event);
    else window.webContents.emit(event, {}, 'main', false, true);
    assert.equal(f.visits.size, 0, event + ' revokes synchronously');
    await turn(); assert.deepEqual(errors, []);
  }
});

test('meeting handle resolving after release never grants a guest', async () => {
  const gate = deferred(), f = fixture({ getMeetings: () => gate.promise });
  const enter = f.host.enter(f.sender, { kind: 'meeting', id: 'm' });
  const rejected = assert.rejects(enter, isStale);
  await turn(); await f.host.release(f.sender); gate.resolve(f.meetings);
  await rejected; assert.equal(f.visits.size, 0);
});
