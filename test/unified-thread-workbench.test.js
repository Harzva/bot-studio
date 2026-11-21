'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer/openbot-unified-workspace.js'), 'utf8');
function logic() {
  const start = source.indexOf('  function threadWorkbenchActive(');
  assert(start > 0, 'Production thread workbench logic is present');
  return vm.runInNewContext(source.slice(start, source.indexOf('  function create(options)', start)) +
    '\n({threadWorkbenchActive,threadWorkbenchLatestRun,threadWorkbenchOutput,threadWorkbenchCompletion,threadWorkbenchFiles});');
}
function fixture() {
  const task = { id: 'task-1', status: 'awaiting_review', revision: 4 };
  const thread = { id: 'thread-1', primaryTaskId: task.id, messageSourceRef: { sourceType: 'unified-thread' } };
  const run = { id: 'run-1', status: 'done', threadId: thread.id, taskRef: { type: 'WorkTask', id: task.id }, outputMessageId: 'output-1', createdAt: '2026-11-03T10:00:00Z' };
  const message = { id: 'output-1', role: 'bot', runId: run.id, text: 'Actual result' };
  return { task, thread, run, message };
}
test('only the exact completed run output can be considered for task completion', () => {
  const l = logic(), f = fixture();
  assert(l.threadWorkbenchCompletion(f.task, f.thread, [f.run], [f.message], f.run.id));
  for (const patch of [{ id: 'other' }, { runId: 'other' }, { role: 'user' }, { text: '' }, { resultRef: { runId: f.run.id } }, { sourceAvailable: false }, { outputStatus: 'corrupt' }]) {
    assert.equal(l.threadWorkbenchCompletion(f.task, f.thread, [f.run], [{ ...f.message, ...patch }], f.run.id), false, JSON.stringify(patch));
  }
});
test('done is not task acceptance and blocked, unknown, failed or active work cannot be accepted', () => {
  const l = logic(), f = fixture();
  for (const patch of [{ status: 'failed' }, { status: 'needs_review' }, { status: 'canceled' }, { status: 'queued' }, { outcomeUnknown: true }, { outputStatus: 'missing' }, { outputStatus: 'corrupt' }, { outputError: { code: 'MISSING' } }, { returnStatus: 'blocked_missing_output' }, { error: { code: 'PERSIST_FAILED' } }, { archivedAt: '2026-11-03' }, { deletedAt: '2026-11-03' }, { asyncAttempt: {} }]) {
    assert.equal(l.threadWorkbenchCompletion(f.task, f.thread, [{ ...f.run, ...patch }], [f.message], f.run.id), false, JSON.stringify(patch));
  }
  for (const status of ['queued', 'running', 'waiting_input']) {
    assert(l.threadWorkbenchActive({ status }));
    const active = { ...f.run, id: 'other', status, createdAt: '2026-11-03T11:00:00Z' };
    assert.equal(l.threadWorkbenchCompletion(f.task, f.thread, [f.run, active], [f.message], f.run.id), false);
  }
  assert.equal(l.threadWorkbenchCompletion({ ...f.task, status: 'completed' }, f.thread, [f.run], [f.message], f.run.id), false);
  for (const unresolved of [{ status: 'needs_review' }, { status: 'failed', outcomeUnknown: true }]) {
    assert.equal(l.threadWorkbenchCompletion(f.task, f.thread, [{ ...f.run, id: 'older-unresolved', createdAt: '2026-11-02T00:00:00Z', ...unresolved }, f.run], [f.message], f.run.id), false);
  }
});
test('completion excludes legacy and governed team tasks and mismatched task/thread identities', () => {
  const l = logic(), f = fixture();
  for (const patch of [{ sourceRef: { sourceType: 'legacy-task' } }, { asyncTeam: {} }, { asyncParent: {} }, { archivedAt: '2026-11-03' }, { deletedAt: '2026-11-03' }]) {
    assert.equal(l.threadWorkbenchCompletion({ ...f.task, ...patch }, f.thread, [f.run], [f.message], f.run.id), false);
  }
  for (const patch of [{ primaryTaskId: 'another' }, { kind: 'team-attempt' }, { messageSourceRef: { sourceType: 'bot-messages' } }]) {
    assert.equal(l.threadWorkbenchCompletion(f.task, { ...f.thread, ...patch }, [f.run], [f.message], f.run.id), false);
  }
  assert.equal(l.threadWorkbenchCompletion(f.task, f.thread, [{ ...f.run, taskRef: { type: 'WorkTask', id: 'another' } }], [f.message], f.run.id), false);
});
test('recent run selection follows run creation, not late updates to an older run', () => {
  const l = logic(), f = fixture();
  const older = { ...f.run, id: 'old', createdAt: '2026-11-02T10:00:00Z', updatedAt: '2026-11-04T10:00:00Z' };
  assert.equal(l.threadWorkbenchLatestRun([f.run, older]).id, f.run.id);
  const newer = { ...f.run, id: 'new', createdAt: '2026-11-03T11:00:00Z' };
  assert.equal(l.threadWorkbenchCompletion(f.task, f.thread, [older, f.run, newer], [f.message], f.run.id), false);
  const simultaneousOld = { ...f.run, id: 'same-ms-old', createdRevision: 12, revision: 80 };
  const simultaneousNew = { ...f.run, id: 'same-ms-new', createdRevision: 30, revision: 40 };
  assert.equal(l.threadWorkbenchLatestRun([simultaneousNew, simultaneousOld]).id, 'same-ms-new', 'creation revision outranks later changes to the older run');
});

function asyncFixture() {
  const base = fixture();
  base.task.type = 'WorkTask'; base.thread.type = 'Thread';
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const page = { key: 'Thread:thread-1', ref: { type: 'Thread', id: 'thread-1' }, body: { querySelector: () => null } };
  const writes = [], reads = [], renders = [], refreshes = [];
  const context = {
    Map, WeakMap, Promise, stopped: false, currentPageKey: page.key,
    pageCache: new Map([[page.key, page]]), snapshot: { tasks: [base.task] }, threadCompletions: new Map(),
    actionOperationIds: new WeakMap(), currentScope: scope, composerHost: {}, composerState: { threadId: base.thread.id, composing: false },
    composerInput: { value: 'Keep this draft', selectionStart: 3, selectionEnd: 8, focus: () => { context.focused = true; } },
    tr: (zh, en) => en, messageForError: error => error && error.message || 'error', errorDetailFor: error => error && error.code || '',
    getCurrentScope: () => context.currentScope,
    sameScope: (a, b) => a && b && a.spaceId === b.spaceId && a.scopeRevision === b.scopeRevision,
    validResponse: (r, s) => r && r.ok === true && r.spaceId === s.spaceId && r.scopeRevision === s.scopeRevision,
    commandError: (r, fallback) => Object.assign(new Error(r && r.message || fallback), { code: r && r.code }),
    renderPage: () => renders.push(context.threadCompletions.size), refresh: () => { refreshes.push(1); return Promise.resolve(); },
    setCommandStatus: () => {}, makeOperationId: () => 'completion-operation', stablePayload: JSON.stringify,
    isUnknownOutcome: error => error && error.unknownOutcome === true, readAfterUnknown: () => { context.unknownReads = (context.unknownReads || 0) + 1; },
  };
  context.read = async request => {
    const common = { ok: true, spaceId: request.spaceId, scopeRevision: request.scopeRevision };
    return request.ref.type === 'WorkTask'
      ? { ...common, entity: structuredClone(base.task), runs: [structuredClone(base.run)], threads: [structuredClone(base.thread)] }
      : { ...common, entity: structuredClone(base.thread), runs: [structuredClone(base.run)], messages: [structuredClone(base.message)] };
  };
  context.write = async request => ({ ok: true, spaceId: request.spaceId, scopeRevision: request.scopeRevision, entity: { ...base.task, status: 'completed', revision: 5 } });
  context.bridge = {
    unifiedWorkspaceDetail: request => { reads.push(request); return context.read(request); },
    unifiedWorkspaceCommand: request => { writes.push(request); return context.write(request); },
  };
  const helperStart = source.indexOf('  function threadWorkbenchActive(');
  const helperEnd = source.indexOf('  function create(options)', helperStart);
  const innerStart = source.indexOf('    function rememberThreadFocus(');
  const innerEnd = source.indexOf('    function renderThreadBody(', innerStart);
  const commandStart = source.indexOf('    function runCommand(');
  const commandEnd = source.indexOf('    function readAfterUnknown(', commandStart);
  vm.createContext(context);
  vm.runInContext(source.slice(helperStart, helperEnd) + source.slice(innerStart, innerEnd) + source.slice(commandStart, commandEnd), context);
  return { ...base, scope, page, context, writes, reads, renders, refreshes,
    state: () => context.threadCompletionState(base.task.id, scope),
    request: () => context.requestThreadCompletion(page, base.task.id, base.run.id),
    confirm: () => context.confirmThreadCompletion(page, base.task.id, base.run.id) };
}
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setImmediate(resolve));

test('completion is an explicit fresh-read confirmation and a CAS write with exact run/output proof', async () => {
  const f = asyncFixture();
  assert.equal(await f.request(), true);
  assert.equal(f.state().phase, 'confirming');
  assert.equal(f.writes.length, 0, 'opening confirmation does not write or execute');
  assert.equal(f.reads.length, 2);
  assert.equal(await f.confirm(), true);
  assert.equal(f.reads.length, 4, 'confirmation re-reads both authoritative details');
  assert.equal(f.writes.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(f.writes[0])), { spaceId: 'personal', scopeRevision: 1, operationId: 'completion-operation',
    action: 'updateTask', id: f.task.id, expectedRevision: 4, expectedRunId: f.run.id, expectedOutputMessageId: f.message.id, patch: { status: 'completed' } });
  assert.equal(f.state().phase, 'recorded');
});
test('a task revision or exact output change while reviewing cannot be silently confirmed', async () => {
  for (const change of ['revision', 'output']) {
    const f = asyncFixture(); await f.request();
    if (change === 'revision') f.task.revision++;
    else f.message.id = 'replacement';
    assert.equal(await f.confirm(), false);
    assert.equal(f.writes.length, 0);
    assert.equal(f.state().phase, 'idle');
    assert(f.state().error);
  }
});
test('fresh queued work on another task thread blocks completion before any write', async () => {
  const f = asyncFixture(); await f.request();
  const originalRead = f.context.read;
  f.context.read = async request => { const result = await originalRead(request);
    if (request.ref.type === 'WorkTask') result.runs.push({ ...f.run, id: 'new-queued', threadId: 'other-thread', status: 'queued' });
    return result;
  };
  assert.equal(await f.confirm(), false); assert.equal(f.writes.length, 0);
});
test('late task details after scope switch or navigation cannot open confirmation or submit', async () => {
  for (const change of ['scope', 'page']) {
    const f = asyncFixture(), pending = deferred(), originalRead = f.context.read;
    f.context.read = request => pending.promise.then(() => originalRead(request));
    const request = f.request();
    if (change === 'scope') f.context.currentScope = { spaceId: 'other', scopeRevision: 2 };
    else f.context.currentPageKey = 'Thread:other';
    pending.resolve(); assert.equal(await request, false);
    assert.equal(f.state().phase, 'idle'); assert.equal(f.writes.length, 0);
  }
});
test('confirmation lock survives repeated state lookup and concurrent refresh while write is pending', async () => {
  const f = asyncFixture(); await f.request();
  const pending = deferred(); f.context.write = () => pending.promise;
  const confirming = f.confirm(); await tick();
  assert.equal(f.state().phase, 'saving');
  const target = f.state().commandTarget;
  f.context.renderPage(f.page); f.context.renderPage(f.page);
  assert.equal(f.state().commandTarget, target);
  assert.equal(await f.request(), false); assert.equal(await f.confirm(), false);
  assert.equal(f.writes.length, 1);
  pending.resolve({ ok: true, ...f.scope, entity: { ...f.task, status: 'completed' } });
  assert.equal(await confirming, true);
});
test('unknown completion receipt stays locked across redraw and explicit readback never repeats the write', async () => {
  const f = asyncFixture(); await f.request();
  f.context.write = async () => { throw Object.assign(new Error('reply lost'), { unknownOutcome: true }); };
  assert.equal(await f.confirm(), false); assert.equal(f.state().phase, 'unknown');
  const target = f.state().commandTarget;
  f.context.renderPage(f.page); assert.equal(f.state().commandTarget, target);
  assert.equal(await f.request(), false); assert.equal(f.writes.length, 1);
  f.context.readUnknownThreadCompletion(f.page, f.task.id, f.state()); await tick();
  assert.equal(f.state().phase, 'unknown'); assert.equal(f.writes.length, 1);
  f.task.status = 'completed';
  f.context.readUnknownThreadCompletion(f.page, f.task.id, f.state()); await tick();
  assert.equal(f.state().phase, 'recorded'); assert.equal(f.writes.length, 1);
});
test('a write reply after scope switch remains unknown rather than unlocking a retry', async () => {
  const f = asyncFixture(); await f.request(); const pending = deferred();
  f.context.write = () => pending.promise;
  const confirming = f.confirm(); await tick();
  f.context.currentScope = { spaceId: 'other', scopeRevision: 2 };
  pending.resolve({ ok: true, ...f.scope });
  assert.equal(await confirming, false); assert.equal(f.state().phase, 'unknown');
  f.context.currentScope = f.scope; assert.equal(await f.request(), false); assert.equal(f.writes.length, 1);
});
test('continue editing only focuses the same thread composer and preserves draft/caret without sending', () => {
  const f = asyncFixture();
  f.context.focusThreadComposer(f.page);
  assert.equal(f.context.focused, true); assert.equal(f.writes.length, 0);
  assert.equal(f.context.composerInput.value, 'Keep this draft');
  assert.equal(f.context.composerInput.selectionStart, 3); assert.equal(f.context.composerInput.selectionEnd, 8);
  f.context.focused = false; f.context.composerState.threadId = 'other'; f.context.focusThreadComposer(f.page);
  assert.equal(f.context.focused, false);
});


test('thread control focus survives a loading redraw without stealing newly chosen external focus', () => {
  const f = asyncFixture(), original = { dataset: { uwThreadFocus: 'technical' }, isConnected: true };
  const body = {}, replacement = { dataset: { uwThreadFocus: 'technical' }, focus: () => { f.context.focused = true; } };
  f.context.document = { activeElement: original, body };
  f.page.body.contains = node => node === original;
  f.page.body.querySelectorAll = () => [replacement];
  f.context.rememberThreadFocus(f.page);
  original.isConnected = false; f.context.document.activeElement = body;
  f.context.rememberThreadFocus(f.page); f.context.restoreThreadFocus(f.page);
  assert.equal(f.context.focused, true);
  f.context.focused = false; original.isConnected = true; f.context.document.activeElement = original;
  f.context.rememberThreadFocus(f.page);
  original.isConnected = false; f.context.document.activeElement = { isConnected: true };
  f.context.restoreThreadFocus(f.page); assert.equal(f.context.focused, false);
});


test('deliverable links only come from live exact typed task/file relations', () => {
  const l = logic(), f = fixture(); f.task.type = 'WorkTask';
  const relation = { predicate: 'file_produced_by_task', subjectRef: { type: 'FileRef', id: 'actual-file' }, objectRef: { type: 'WorkTask', id: f.task.id }, subjectLabel: 'review.txt' };
  const invalid = [{ ...relation, endedAt: '2026-11-03' }, { ...relation, predicate: 'run_in_root' }, { ...relation, objectRef: { type: 'WorkTask', id: 'other' } }, { ...relation, subjectRef: { type: 'RootBinding', id: 'root' } }];
  const files = l.threadWorkbenchFiles({ entity: f.task, relations: [relation, ...invalid, relation] });
  assert.deepEqual(JSON.parse(JSON.stringify(files)), [{ ref: { type: 'FileRef', id: 'actual-file' }, label: 'review.txt' }]);
  assert.equal(l.threadWorkbenchFiles({ entity: f.task, relations: invalid }).length, 0);
});
function linkedTaskReadFixture() {
  const f = asyncFixture(); f.page.epoch = 9; f.page.threadTaskDetail = null;
  const start = source.indexOf('    function loadThreadTaskDetail('), end = source.indexOf('    function loadDetail(', start);
  vm.runInContext(source.slice(start, end), f.context);
  f.load = () => f.context.loadThreadTaskDetail(f.page, { entity: f.thread }, f.scope, 9);
  return f;
}
test('linked task read requires current exact task/thread relation and clears inaccessible files', async () => {
  const f = linkedTaskReadFixture(); await f.load();
  assert.equal(f.page.threadTaskDetail.entity.id, f.task.id);
  const originalRead = f.context.read;
  f.context.read = async request => ({ ...await originalRead(request), threads: [] });
  await f.load(); assert.equal(f.page.threadTaskDetail, null); assert(f.page.threadTaskError);
});
test('late linked-task file data is discarded after scope change or newer detail request', async () => {
  for (const change of ['scope', 'epoch']) {
    const f = linkedTaskReadFixture(), pending = deferred(), originalRead = f.context.read;
    f.context.read = request => pending.promise.then(() => originalRead(request));
    const reading = f.load();
    if (change === 'scope') f.context.currentScope = { spaceId: 'other', scopeRevision: 2 };
    else f.page.epoch++;
    pending.resolve(); await reading;
    assert.equal(f.page.threadTaskDetail, null); assert.equal(f.page.threadTaskError, undefined);
  }
});


test('reply actions use fresh task-wide runs so another thread cannot leave a stale completion entry', () => {
  const f = asyncFixture();
  function node(tag, cls) { return { tag, className: cls, children: [], dataset: {}, classList: { add() {} }, appendChild(child) { this.children.push(child); }, setAttribute() {} }; }
  f.context.el = node; f.context.button = (label, cls) => ({ ...node('button', cls), label });
  const detail = { entity: f.thread, runs: [f.run], messages: [f.message] };
  const rendered = () => { const item = node('article'); f.context.renderThreadResultActions(f.page, detail, f.message, item); return item.children.flatMap(child => child.children || []); };
  f.page.threadTaskDetail = { entity: f.task, runs: [f.run] };
  assert(rendered().some(child => child.dataset.uwThreadComplete === f.run.id), 'exact current task output exposes completion');
  for (const state of [{ status: 'queued' }, { status: 'done' }, { status: 'needs_review', outcomeUnknown: true }]) {
    const other = { ...f.run, ...state, id: 'other-thread-new-run', threadId: 'other-thread', createdRevision: 20, createdAt: '2026-11-03T11:00:00Z' };
    f.page.threadTaskDetail = { entity: f.task, runs: [f.run, other] };
    assert.equal(rendered().some(child => child.dataset.uwThreadComplete), false, JSON.stringify(state));
  }
  f.page.threadTaskDetail = { entity: f.task };
  assert.equal(rendered().some(child => child.dataset.uwThreadComplete), false, 'missing fresh task runs never falls back to thread-only eligibility');
});
