'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RemoteTaskProjection, MAX_PROJECTED_TASKS } = require('../src/remote-task-projection');

const host = 'local_00000000-0000-4000-8000-000000000081';
const otherHost = 'local_00000000-0000-4000-8000-000000000082';
const connection = () => ({ connected: true, host: { id: host }, epoch: 3 });
const state = () => ({ bots: [
  { id: 'worker', name: 'WorkerBot', executionLocation: 'node', nodeHostId: host },
  { id: 'peer', name: 'PeerBot', executionLocation: 'node', nodeHostId: host },
  { id: 'local', executionLocation: 'local', nodeHostId: host },
  { id: 'foreign', executionLocation: 'node', nodeHostId: otherHost },
  { id: 'unpinned', executionLocation: 'node' }
] });
const task = (id = 'node_one', extra = {}) => ({ id, hostId: host, botId: 'worker', status: 'running', createdAt: 1, title: id, ...extra });
const snapshot = (tasks = [task()], extra = {}) => ({ hostId: host, epoch: 3, cursor: 8, tasks, ...extra });
const artifact = { name: 'saved.txt', sha256: 'a'.repeat(64) };
const desktop = (extra = {}) => task('desktop_saved', { mode: 'desktop', screenDriverId: 'linux-desktop', status: 'done',
  completionStatus: 'confirmed', desktopArtifact: artifact, desktopArtifactResult: { ...artifact, bytes: 24 }, ...extra });

test('a valid snapshot creates stable read-only cards without altering local task lifecycle', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  const local = { id: 'desktop_task', botId: 'local', status: 'interrupted', nested: { count: 1 } };
  assert.equal(projection.replace(snapshot(), c, s), true);
  const list = projection.list([local], c, s);
  assert.deepEqual(list[0], local);
  assert.equal(list[1].remoteTaskId, 'node_one');
  assert.equal(list[1].hostId, host); assert.equal(list[1].botId, 'worker');
  assert.equal(list[1].status, 'running'); assert.equal(list[1].statusText, '执行中');
  assert.equal(list[1].remote, true); assert.equal(list[1].readOnly, true);
  assert.match(list[1].id, /^remote_view_[a-f0-9]{64}$/);
  assert.equal(projection.list([], c, s)[0].id, list[1].id);
  assert.equal(projection.truncated, false);
  assert.deepEqual(local, { id: 'desktop_task', botId: 'local', status: 'interrupted', nested: { count: 1 } });
});

test('invalid full snapshots clear old cards, rather than retaining stale state', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  for (const bad of [null, [], snapshot([], { hostId: otherHost }), snapshot([], { epoch: 2 }),
    snapshot([], { epoch: '3' }), snapshot([], { cursor: -1 }), snapshot([], { cursor: 1.5 }),
    snapshot([], { cursor: Number.MAX_SAFE_INTEGER + 1 }), snapshot(null), { hostId: host, epoch: 3, cursor: 8 }]) {
    projection.replace(snapshot(), c, s);
    assert.equal(projection.replace(bad, c, s), false);
    assert.deepEqual(projection.list([], c, s), []);
    assert.equal(projection.truncated, false);
  }
});

test('disconnected, host-changed and replaced connection scopes cannot read old cards', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  projection.replace(snapshot(), c, s);
  for (const changed of [null, {}, { ...c, connected: false }, { ...c, epoch: 4 }, { ...c, epoch: 0 },
    { ...c, epoch: '3' }, { ...c, host: { id: otherHost } }]) {
    assert.deepEqual(projection.list([], changed, s), []);
  }
  assert.equal(projection.list([], c, s).length, 1);
  projection.clear(); assert.deepEqual(projection.list([], c, s), []);
});

test('only explicit current host bindings and valid task identities/statuses enter the view', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  projection.replace(snapshot([task(), task('other_host', { hostId: otherHost }), task('missing_host', { hostId: undefined }),
    task('local_bot', { botId: 'local' }), task('foreign_bot', { botId: 'foreign' }), task('no_pin', { botId: 'unpinned' }),
    task('absent_bot', { botId: 'missing' }), task('traversal', { botId: '../worker' }), task('../bad'),
    task('status_unknown', { status: 'ready' }), task('status_object', { status: { toString: () => 'running' } }),
    task('bad_remote', { remoteTaskId: '../bad' }), null, []]), c, s);
  assert.deepEqual(projection.list([], c, s).map(t => t.remoteTaskId), ['node_one']);
  s.bots.find(b => b.id === 'worker').nodeHostId = otherHost;
  assert.deepEqual(projection.list([], c, s), [], 'rebinding is checked at every read');
  s.bots.find(b => b.id === 'worker').nodeHostId = host;
  s.bots.push({ id: 'worker', executionLocation: 'node', nodeHostId: host });
  assert.deepEqual(projection.list([], c, s), [], 'duplicate Bot identity is not an authorized binding');
});

test('a complete empty snapshot removes former cards without submitting or finishing tasks', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  const local = Object.freeze({ id: 'existing', botId: 'local', status: 'running' });
  projection.replace(snapshot(), c, s);
  projection.replace(snapshot([], { cursor: 9 }), c, s);
  assert.deepEqual(projection.list([local], c, s), [local]);
});

test('existing local proxies deduplicate by remoteTaskId or original requestId and retain their status', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  const local = [
    { id: 'desktop_one', remote: true, botId: 'worker', hostId: host, remoteTaskId: 'node_one', status: 'interrupted' },
    { id: 'desktop_two', executorKind: 'remote', botId: 'worker', hostId: host, status: 'queued' }
  ];
  projection.replace(snapshot([task(), task('node_two', { requestId: 'desktop_two', status: 'done' })]), c, s);
  assert.deepEqual(projection.list(local, c, s), local);
  const untrusted = local.map(t => ({ ...t, hostId: otherHost }));
  assert.equal(projection.list(untrusted, c, s).length, 4, 'same IDs on another host do not hide current Node tasks');
  assert.equal(projection.list([{ ...local[0], remote: false }], c, s).length, 3, 'an ordinary local task is not a proxy');
});

test('mapped active proxy IDs use the original Node remoteTaskId for view identity', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  projection.replace(snapshot([task('desktop_mapped', { remoteTaskId: 'node_one' })]), c, s);
  const first = projection.list([], c, s)[0];
  assert.equal(first.remoteTaskId, 'node_one');
  projection.replace(snapshot([task('node_one')]), c, s);
  assert.equal(projection.list([], c, s)[0].id, first.id);
  assert.equal(projection.list([{ id: 'local_proxy', remote: true, hostId: host, botId: 'worker', remoteTaskId: 'node_one' }], c, s).length, 1);
});

test('synthetic view IDs cannot replace a colliding local ID or a different Bot task', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  projection.replace(snapshot([task('same'), task('same', { botId: 'peer' })]), c, s);
  const views = projection.list([], c, s);
  assert.equal(new Set(views.map(t => t.id)).size, 2);
  const local = { id: views[0].id, botId: 'local', status: 'done' };
  const collided = projection.list([local], c, s);
  assert.deepEqual(collided[0], local);
  assert.equal(new Set(collided.map(t => t.id)).size, 3);
  assert.equal(collided[1].id, views[0].id + '_1');
  assert.equal(projection.list([local], c, s, 'worker').every(t => t.botId === 'worker'), true);
});

test('remote data is a bounded display whitelist, with no actionable approval, path or full output', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  const raw = task('private', { title: 't'.repeat(500), instruction: 'i'.repeat(7000), preview: 'p'.repeat(900),
    error: 'e'.repeat(1000), resultError: 'r'.repeat(1000), statusText: 'fake label', remote: false, readOnly: false,
    output: 'PRIVATE_FULL_OUTPUT', prompt: 'PRIVATE_PROMPT', cwd: '/private/node', attach: ['/private/file'],
    sessionId: 'PRIVATE_SESSION', approvalId: 'PRIVATE_APPROVAL', args: { action: 'delete' },
    apiExecution: { key: 'PRIVATE_KEY' }, credentials: { token: 'PRIVATE_TOKEN' },
    __proto__: { polluted: true }, createdAt: Infinity, ms: -1 });
  Object.setPrototypeOf(raw, { polluted: true });
  projection.replace(snapshot([raw]), c, s);
  // An object with an unusual prototype is rejected rather than copied.
  assert.deepEqual(projection.list([], c, s), []);
  const parsed = JSON.parse(JSON.stringify({ ...raw, __proto__: undefined }));
  Object.defineProperty(parsed, '__proto__', { value: { polluted: true }, enumerable: true });
  projection.replace(snapshot([parsed]), c, s);
  const view = projection.list([], c, s)[0];
  assert.equal(view.title.length, 240); assert.equal(view.instruction.length, 6000); assert.equal(view.preview.length, 400);
  assert.equal(view.error.length, 800); assert.equal(view.resultError.length, 800);
  assert.equal(view.statusText, '执行中'); assert.equal(view.remote, true); assert.equal(view.readOnly, true);
  for (const key of ['output', 'prompt', 'cwd', 'attach', 'sessionId', 'approvalId', 'args', 'credentials', 'apiExecution', '__proto__', 'createdAt', 'ms']) {
    assert.equal(Object.hasOwn(view, key), false, key);
  }
  assert.equal({}.polluted, undefined);
  assert.equal(JSON.stringify(view).includes('PRIVATE_'), false);
});

test('neither snapshot inputs nor returned task references can mutate cached views or local tasks', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection(), raw = task('frozen');
  const local = { id: 'local_one', botId: 'local', attach: [{ name: 'owned' }] };
  projection.replace(snapshot([raw]), c, s);
  raw.title = 'MUTATED_INPUT';
  const first = projection.list([local], c, s);
  first[0].attach[0].name = 'MUTATED_RETURN'; first[1].status = 'done'; first[1].title = 'MUTATED_VIEW';
  const next = projection.list([local], c, s);
  assert.equal(local.attach[0].name, 'owned'); assert.equal(next[0].attach[0].name, 'owned');
  assert.equal(next[1].title, 'frozen'); assert.equal(next[1].status, 'running');
});

test('large valid fleets keep the latest 500 unique records with a stable cap and truncation flag', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  const many = Array.from({ length: 610 }, (_, n) => task('node_' + n, { createdAt: n }));
  many.push(task('node_609', { createdAt: 1, status: 'failed' }));
  assert.equal(projection.replace(snapshot(many), c, s), true);
  const views = projection.list([], c, s);
  assert.equal(views.length, MAX_PROJECTED_TASKS); assert.equal(projection.truncated, true);
  assert.equal(views[0].remoteTaskId, 'node_609'); assert.equal(views[0].status, 'running');
  assert.equal(views.at(-1).remoteTaskId, 'node_110');
  projection.replace(snapshot([...many].reverse()), c, s);
  assert.deepEqual(projection.list([], c, s), views);
  projection.clear(); assert.equal(projection.truncated, false);
});

test('desktop mode and canonical file evidence survive a new connection snapshot without execution', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection(), raw = desktop();
  projection.replace(snapshot([raw]), c, s);
  const view = projection.list([], c, s)[0];
  assert.equal(view.mode, 'desktop'); assert.equal(view.screenDriverId, 'linux-desktop');
  assert.equal(view.status, 'done'); assert.deepEqual(view.desktopArtifactResult, { ...artifact, bytes: 24 });
  assert.deepEqual(projection.list([], { ...c, connected: false }, s), []);
  const reconnected = { ...c, epoch: 4 };
  assert.deepEqual(projection.list([], reconnected, s), []);
  projection.replace(snapshot([raw], { epoch: 4 }), reconnected, s);
  assert.equal(projection.list([], reconnected, s)[0].status, 'done');
  view.desktopArtifact.name = 'mutated'; view.desktopArtifactResult.sha256 = 'b'.repeat(64);
  assert.deepEqual(projection.list([], reconnected, s)[0].desktopArtifact, artifact);
  assert.equal(raw.status, 'done'); assert.equal(raw.desktopArtifactResult.sha256, artifact.sha256);
});

test('only compatible mode and driver pairs enter desktop history, and foreign hosts stay excluded', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  projection.replace(snapshot([desktop(), desktop({ id: 'foreign', hostId: otherHost }),
    desktop({ id: 'wrong_driver', screenDriverId: 'chromium-browser' }), desktop({ id: 'missing_driver', screenDriverId: undefined }),
    desktop({ id: 'bad_mode', mode: 'text' }), desktop({ id: 'mode_missing', mode: undefined }),
    desktop({ id: 'browser_desktop', mode: 'browser' }), task('legacy_browser'),
    task('current_browser', { mode: 'browser', screenDriverId: 'chromium-browser' })]), c, s);
  const views = projection.list([], c, s);
  assert.deepEqual(views.map(value => value.remoteTaskId).sort(), ['current_browser','desktop_saved','legacy_browser']);
  assert.equal(views.find(value => value.remoteTaskId === 'current_browser').screenDriverId, 'chromium-browser');
});

test('unsupported desktop completion claims become review-only display failures without altering authority', () => {
  const projection = new RemoteTaskProjection(), s = state(), c = connection();
  const invalid = [
    { desktopArtifactResult: undefined }, { desktopArtifactResult: { ...artifact, bytes: 1048577 } },
    { desktopArtifactResult: { ...artifact, bytes: -1 } }, { desktopArtifactResult: { ...artifact, bytes: 0.5 } },
    { desktopArtifactResult: { ...artifact, name: 'other.txt', bytes: 24 } },
    { desktopArtifactResult: { ...artifact, sha256: 'b'.repeat(64), bytes: 24 } },
    { desktopArtifactResult: { ...artifact, bytes: 24, content: 'PRIVATE_CONTENT' } },
    { desktopArtifact: { ...artifact, name: '../secret' } }, { desktopArtifact: { ...artifact, botId: 'peer' } },
    { desktopArtifact: null }, { completionStatus: 'unknown' }, { completionStatus: 'not-required' }, { completionStatus: undefined }
  ];
  for (const patch of invalid) {
    const raw = desktop(patch), original = JSON.stringify(raw);
    projection.replace(snapshot([raw]), c, s);
    const view = projection.list([], c, s)[0];
    assert.equal(view.status, 'failed'); assert.equal(view.reportedStatus, 'done');
    assert.equal(view.errorCode, 'DESKTOP_TASK_INCOMPLETE'); assert.equal(view.completionStatus, 'unknown');
    assert.equal(view.error, '节点报告已完成，但文件核验证据缺失或不一致，请核查。');
    assert.equal(view.desktopArtifactResult, undefined); assert.equal(JSON.stringify(raw), original);
    assert(!JSON.stringify(view).includes('PRIVATE_CONTENT'));
  }
  const legacy = desktop(); delete legacy.desktopArtifact; delete legacy.desktopArtifactResult;
  projection.replace(snapshot([legacy]), c, s);
  assert.equal(projection.list([], c, s)[0].status, 'done', 'legacy tasks without a declaration retain their reported state');
});
