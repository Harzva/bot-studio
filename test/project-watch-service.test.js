'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openUnifiedWorkspaceStore } = require('../src/unified-workspace-store');
const { ProjectWatchService } = require('../src/project-watch-service');
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-service-'));
  const repository = openUnifiedWorkspaceStore({ file: path.join(dir, 'state.db'), authorize: () => true });
  let at = Date.UTC(2026, 9, 22, 12), n = 0;
  const put = entity => repository.putEntity({ spaceId: 'personal', operationId: 'seed' + n++, actorRef: { sourceType: 'human', hostId: 'local', nativeId: 'owner' }, entity });
  put({ type: 'Project', id: 'p', name: 'Project' });
  for (const id of ['a', 'b']) put({ type: 'WorkTask', id, primaryProjectId: 'p', goal: id, status: 'ready' });
  let snapshot = { revisionKey: 'r1', planRevision: 1, tasks: [{ id: 'a', status: 'ready' }, { id: 'b', status: 'ready' }], occupancy: 'idle', progressKey: 'initial', completed: false };
  const calls = { dispatch: [], assess: [], notify: [], cancel: [] };
  const host = { authorize: async () => true, observe: async () => structuredClone(snapshot),
    assess: async (w, s) => { calls.assess.push(s); return { action: 'needs_user', message: 'Need decision' }; },
    dispatch: async (w, s, a) => { calls.dispatch.push(a); return { status: 'admitted', rootId: a.rootId, requestId: a.requestId, admittedAt: at }; },
    cancel: async (w, a) => { calls.cancel.push(a); return { status: 'canceled' }; },
    notify: async (w, e) => { calls.notify.push(e); return { status: 'submitted' }; } };
  let service;
  const make = () => new ProjectWatchService({ repository, host, now: () => at });
  service = make();
  t.after(() => { service.close(); repository.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const input = { spaceId: 'personal', projectId: 'p', supervisorBotId: 'supervisor', ownerHostId: 'local', objective: 'Approved goal', mode: 'advance',
    steps: [{ taskId: 'a' }, { taskId: 'b', dependsOn: ['a'] }], approvedPlanRevision: 1, rootBudget: { modelRequests: 2, toolCalls: 1 }, intervalMs: 1000, stalledAfterMs: 3000, restartAllowed: true, ...options };
  return { repository, host, calls, input, get service() { return service; }, state: () => service.state(input).watch,
    create: () => service.create(input), tick: () => service.tick(), advance: ms => { at += ms; }, snapshot: patch => Object.assign(snapshot, patch),
    restart: () => { service.close(); service = make(); }, command: action => service.command({ ...input, action }) };
}
test('same tick/event wakes serialize into one durable action; original task order and human acceptance hold', async t => {
  const f = fixture(t); await f.create();
  f.service.invalidate({ spaceId: 'personal', projectId: 'p' });
  await Promise.all([f.tick(), f.tick(), f.tick()]);
  assert.equal(f.calls.dispatch.length, 1); assert.equal(f.calls.assess.length, 0);
  f.snapshot({ revisionKey: 'r2', tasks: [{ id: 'a', status: 'awaiting_review' }, { id: 'b', status: 'ready' }] });
  f.advance(1000); await f.tick(); assert.equal(f.calls.dispatch.length, 1);
  f.snapshot({ revisionKey: 'r3', tasks: [{ id: 'a', status: 'completed', acceptanceSatisfied: false }, { id: 'b', status: 'ready' }] });
  f.advance(1000); await f.tick(); assert.equal(f.calls.dispatch.length, 1);
  f.snapshot({ revisionKey: 'r4', tasks: [{ id: 'a', status: 'completed', acceptanceSatisfied: true }, { id: 'b', status: 'ready' }] });
  f.advance(1000); await f.tick(); assert.equal(f.calls.dispatch.length, 2); assert.equal(f.calls.dispatch[1].taskId, 'b');
});
test('observe makes no dispatch and 48 unchanged polling checks make no model or notice requests', async t => {
  const f = fixture(t, { mode: 'observe', intervalMs: 1800000 }); await f.create();
  f.snapshot({ occupancy: 'active' });
  for (let i = 0; i < 48; i++) { f.advance(1800000); await f.tick(); }
  assert.equal(f.calls.dispatch.length, 0); assert.equal(f.calls.assess.length, 0); assert.equal(f.calls.notify.length, 0);
});
test('observed online stagnation evaluates once, sleeping/restarting does not accrue idle', async t => {
  const f = fixture(t, { mode: 'observe', steps: [] }); await f.create(); await f.tick();
  f.advance(86400000); await f.tick(); assert.equal(f.state().eligibleIdleMs, 0);
  for (let i = 0; i < 3; i++) { f.advance(1000); await f.tick(); }
  assert.equal(f.calls.assess.length, 1); assert.equal(f.calls.notify.length, 1);
  for (let i = 0; i < 5; i++) { f.advance(1000); await f.tick(); }
  assert.equal(f.calls.assess.length, 1);
  f.restart(); await f.tick(); assert.equal(f.calls.assess.length, 1);
});
test('stop fences a late dispatch receipt and cancels only durable owned actions', async t => {
  const f = fixture(t); await f.create(); let release; let entered;
  const started = new Promise(r => { entered = r; });
  f.host.dispatch = async (w, step, a) => { f.calls.dispatch.push(a); entered(); await new Promise(r => { release = r; }); return { status: 'admitted', rootId: a.rootId, requestId: a.requestId, admittedAt: Date.UTC(2026, 9, 22, 12) }; };
  const checking = f.tick(); await started;
  const action = f.calls.dispatch[0];
  await f.command('stop');
  assert.throws(() => f.service.assertExecution({ spaceId: 'personal', rootId: action.rootId, requestId: action.requestId }), { code: 'WATCH_FENCED' });
  release(); await checking;
  assert.equal(f.state().status, 'stopped'); assert.equal(f.calls.cancel[0].taskId, 'a'); assert.equal(f.calls.dispatch.length, 1);
  f.restart(); await f.tick(); assert.equal(f.calls.dispatch.length, 1);
});
test('crash after durable intent never blindly redispatches on restart', async t => {
  const f = fixture(t); await f.create();
  f.host.dispatch = async () => { throw new Error('socket closed before receipt'); };
  await f.tick(); assert.equal(f.state().status, 'needs_user');
  f.restart(); await f.tick(); assert.equal(f.state().status, 'needs_user'); assert.equal(Object.values(f.state().actions)[0].status, 'unknown');
});
test('root usage preoccupies durably, same usage is idempotent, retry and restart cannot wash limits', async t => {
  const f = fixture(t); await f.create(); await f.tick();
  const a = f.calls.dispatch[0], base = { spaceId: 'personal', rootId: a.rootId, requestId: a.requestId, generation: a.generation, watchId: a.watchId, kind: 'model' };
  f.service.reserveUsage({ ...base, usageId: 'planning' }); f.service.reserveUsage({ ...base, usageId: 'planning' });
  assert.equal(f.state().budget.modelRequests, 1);
  f.restart(); f.service.reserveUsage({ ...base, usageId: 'member' });
  assert.throws(() => f.service.reserveUsage({ ...base, usageId: 'retry' }), { code: 'WATCH_BUDGET' });
  assert.equal(f.state().budget.modelRequests, 2);
  await f.command('pause'); assert.throws(() => f.service.reserveUsage({ ...base, kind: 'tool', usageId: 'tool1' }), { code: 'WATCH_FENCED' });
});
test('expiry admits no new roots and only already admitted batch drains within frozen cutoff', async t => {
  const f = fixture(t, { drainGraceMs: 5000 }); f.input.expiresAt = Date.UTC(2026, 9, 22, 12) + 2000;
  await f.create(); await f.tick(); const a = f.calls.dispatch[0];
  const args = { spaceId: 'personal', rootId: a.rootId, requestId: a.requestId };
  f.advance(2000); await f.tick(); assert.equal(f.state().status, 'expired');
  assert.doesNotThrow(() => f.service.assertExecution(args));
  f.service.reserveUsage({ ...args, kind: 'model', usageId: 'member-after-expiry' });
  assert.equal(f.calls.dispatch.length, 1);
  f.advance(5000); assert.throws(() => f.service.assertExecution(args), { code: 'WATCH_FENCED' }); await f.tick(); assert.equal(f.calls.cancel.length, 1);
});
test('quiet hours defer a stable candidate; resolved facts discard it; sender unknown never replays', async t => {
  const f = fixture(t, { mode: 'observe', quietHours: { startHour: 12, endHour: 13, timeZone: 'UTC' } });
  await f.create(); f.snapshot({ needsUser: { conditionId: 'review-a', message: 'Review A' } }); await f.tick();
  assert.equal(f.calls.notify.length, 0); assert.ok(f.state().pendingNotice);
  f.advance(3600000); await f.tick(); assert.equal(f.calls.notify.length, 1);
  f.restart(); await f.tick(); assert.equal(f.calls.notify.length, 1);
  const g = fixture(t, { mode: 'observe', quietHours: { startHour: 12, endHour: 13, timeZone: 'UTC' } }); await g.create();
  g.snapshot({ needsUser: { conditionId: 'review-a', message: 'Review A' } }); await g.tick();
  g.snapshot({ needsUser: null, revisionKey: 'resolved' }); g.advance(3600000); await g.tick(); assert.equal(g.calls.notify.length, 0); assert.equal(g.state().pendingNotice, null);
});
test('contract revision drift fences admitted work and old generation calls', async t => {
  const f = fixture(t); await f.create(); await f.tick(); const a = f.calls.dispatch[0];
  f.snapshot({ planRevision: 2, revisionKey: 'changed' }); f.advance(1000); await f.tick();
  assert.equal(f.state().status, 'needs_user'); assert.equal(f.calls.cancel.length, 1);
  assert.throws(() => f.service.assertExecution({ spaceId: 'personal', rootId: a.rootId, requestId: a.requestId }), { code: 'WATCH_FENCED' });
});
test('late semantic output cannot overwrite a paused user decision', async t => {
  const f = fixture(t, { mode: 'observe', steps: [] }); await f.create();
  let release, entered; const started = new Promise(r => { entered = r; });
  f.host.assess = async () => { entered(); await new Promise(r => { release = r; }); return { action: 'needs_user', message: 'Late output' }; };
  f.snapshot({ meaningfulChange: true }); const checking = f.tick(); await started;
  const paused = await f.command('pause'); release(); await checking;
  assert.equal(f.state().status, 'paused'); assert.equal(f.state().generation, paused.generation); assert.equal(f.state().decision, null); assert.equal(f.calls.notify.length, 0);
});
test('resume CAS rejects stale UI revision; stop still fences newest state', async t => {
  const f = fixture(t, { mode: 'observe' }); const created = await f.create(); const paused = await f.command('pause');
  await assert.rejects(f.service.command({ ...f.input, action: 'resume', expectedRevision: created.revision }), { code: 'WATCH_STALE' });
  const resumed = await f.service.command({ ...f.input, action: 'resume', expectedRevision: paused.revision }); assert.equal(resumed.status, 'active');
  const stopped = await f.service.command({ ...f.input, action: 'stop', expectedRevision: created.revision }); assert.equal(stopped.status, 'stopped');
});
test('same blocked condition remains deduped across unrelated project revisions', async t => {
  const f = fixture(t, { mode: 'observe' }); await f.create();
  f.snapshot({ blocked: { conditionId: 'dependency-a', message: 'Waiting for A' } }); await f.tick();
  for (let i = 0; i < 5; i++) { f.snapshot({ revisionKey: 'unrelated-' + i }); f.advance(3600001); await f.tick(); }
  assert.equal(f.calls.notify.length, 1);
});
test('stagnation with wait assessment does not retrigger on revision-only heartbeats', async t => {
  const f = fixture(t, { mode: 'observe', steps: [] }); await f.create();
  f.host.assess = async (w, s) => { f.calls.assess.push(s); return { action: 'wait' }; };
  await f.tick(); for (let i = 0; i < 8; i++) { f.snapshot({ revisionKey: 'heartbeat-' + i }); f.advance(1000); await f.tick(); }
  assert.equal(f.calls.assess.length, 1);
});
test('cancel unknown is reconciled after stop without new models or execution', async t => {
  const f = fixture(t); await f.create(); await f.tick();
  let calls = 0; f.host.cancel = async () => ({ status: ++calls === 1 ? 'unknown' : 'canceled' });
  await f.command('stop'); assert.equal(Object.values(f.state().actions)[0].status, 'cancel_unknown');
  f.restart(); await f.tick(); assert.equal(Object.values(f.state().actions)[0].status, 'canceled'); assert.equal(f.calls.dispatch.length, 1);
});
test('failing to persist a stop fence closes every future execution gate', async t => {
  const f = fixture(t); await f.create(); await f.tick(); const a = f.calls.dispatch[0];
  const broken = new ProjectWatchService({ repository: { getEntity: f.repository.getEntity, listEntities: f.repository.listEntities, apply: () => { throw new Error('disk full'); } }, host: f.host });
  await assert.rejects(broken.command({ ...f.input, action: 'stop' }), /disk full/);
  assert.throws(() => broken.assertExecution({ spaceId: 'personal', rootId: a.rootId, requestId: a.requestId }), { code: 'WATCH_FENCED' });
});
test('explicit dependency waiting never accrues stagnation or invokes semantic model', async t => {
  const f = fixture(t, { mode: 'observe' }); await f.create();
  f.snapshot({ tasks: [{ id: 'a', status: 'ready', dependenciesSatisfied: false }] });
  for (let i = 0; i < 10; i++) { f.advance(1000); await f.tick(); }
  assert.equal(f.calls.assess.length, 0); assert.equal(f.state().eligibleIdleMs, 0);
});
test('only host-verified resolution of the matching decision resumes approved progression', async t => {
  const f = fixture(t); await f.create();
  f.snapshot({ needsUser: { conditionId: 'review:a', message: 'Review A' } }); await f.tick(); assert.equal(f.state().status, 'needs_user');
  f.snapshot({ needsUser: null, revisionKey: 'reviewed-a', resolvedConditionIds: ['review:other'], tasks: [{ id: 'a', status: 'completed', acceptanceSatisfied: true }, { id: 'b', status: 'ready' }] });
  f.advance(1000); await f.tick(); assert.equal(f.calls.dispatch.length, 0);
  f.snapshot({ resolvedConditionIds: ['review:a'] }); f.advance(1000); await f.tick(); assert.equal(f.calls.dispatch.length, 1); assert.equal(f.calls.dispatch[0].taskId, 'b');
});
test('admission recovery never revives terminal actions or expands drain contract', async t => {
  const f = fixture(t); await f.create(); await f.tick(); const a = f.calls.dispatch[0];
  f.snapshot({ revisionKey: 'completed-a', tasks: [{ id: 'a', status: 'completed', acceptanceSatisfied: true }, { id: 'b', status: 'awaiting_review' }],
    recoveredActions: [{ ...a, admittedAt: a.createdAt, rootDeadline: a.drainDeadline + 100000 }] });
  f.advance(1000); await f.tick();
  assert.equal(f.state().actions[a.actionKey].status, 'completed'); assert.equal(f.state().actions[a.actionKey].drainDeadline, a.drainDeadline);
  f.snapshot({ revisionKey: 'later-projection', tasks: [{ id: 'a', status: 'running' }, { id: 'b', status: 'awaiting_review' }] });
  f.advance(1000); await f.tick(); assert.equal(f.state().actions[a.actionKey].status, 'completed');
});
test('expiry is checked before a later polling deadline and reconciles completed root without cancellation', async t => {
  const f = fixture(t, { intervalMs: 1800000 }); f.input.expiresAt = Date.UTC(2026, 9, 22, 12) + 1000;
  await f.create(); await f.tick(); const a = f.calls.dispatch[0];
  f.snapshot({ tasks: [{ id: 'a', status: 'completed', acceptanceSatisfied: true }, { id: 'b', status: 'ready' }], recoveredActions: [{ ...a, admittedAt: a.createdAt }] });
  f.advance(1000); await f.tick(); assert.equal(f.state().status, 'expired'); assert.equal(f.state().actions[a.actionKey].status, 'completed'); assert.equal(f.calls.cancel.length, 0);
  const rev = f.state().revision; await f.tick(); assert.equal(f.state().revision, rev); assert.equal(f.calls.dispatch.length, 1);
});
test('crashed intent recovers an authoritative pre-expiry admitted batch without redispatch', async t => {
  const f = fixture(t); f.input.expiresAt = Date.UTC(2026, 9, 22, 12) + 1000;
  await f.create(); f.host.dispatch = async (w, step, a) => { f.calls.dispatch.push(a); throw new Error('crash after root admitted'); }; await f.tick();
  const a = f.calls.dispatch[0]; assert.equal(f.state().status, 'needs_user');
  f.snapshot({ recoveredActions: [{ ...a, admittedAt: a.createdAt, rootDeadline: a.drainDeadline }] });
  f.advance(1000); f.restart(); await f.tick();
  assert.equal(f.state().status, 'expired'); assert.equal(f.state().actions[a.actionKey].status, 'admitted');
  assert.doesNotThrow(() => f.service.assertExecution({ spaceId: 'personal', rootId: a.rootId, requestId: a.requestId })); assert.equal(f.calls.dispatch.length, 1);
});
test('tombstoned approved task cannot prevent a durable stop fence', async t => {
  const f = fixture(t); await f.create(); await f.tick();
  const task = f.repository.getEntity({ spaceId: 'personal', ref: { type: 'WorkTask', id: 'a' } });
  f.repository.tombstoneEntity({ spaceId: 'personal', operationId: 'delete-task', actorRef: { sourceType: 'human', hostId: 'local', nativeId: 'owner' }, ref: { type: 'WorkTask', id: 'a' }, expectedRevision: task.revision });
  await f.command('stop'); assert.equal(f.state().status, 'stopped'); assert.ok(f.state().generation > 1);
});
test('completed watch delivers its deferred completion once quiet hours end without business checks', async t => {
  const f = fixture(t, { mode: 'observe', quietHours: { startHour: 12, endHour: 13, timeZone: 'UTC' } }); await f.create();
  f.snapshot({ completed: true }); await f.tick(); assert.equal(f.state().status, 'completed'); assert.ok(f.state().pendingNotice); assert.equal(f.calls.notify.length, 0);
  f.host.observe = async () => { throw new Error('completed watch must not do another project check'); };
  f.advance(3600000); await f.tick(); assert.equal(f.calls.notify.length, 1); assert.equal(f.calls.notify[0].category, 'completed'); assert.equal(f.state().pendingNotice, null);
  f.restart(); await f.tick(); assert.equal(f.calls.notify.length, 1); assert.equal(f.calls.assess.length, 0);
});
test('completion rate-limited by a preceding alert is eventually sent exactly once', async t => {
  const f = fixture(t, { mode: 'observe' }); await f.create(); f.snapshot({ needsUser: { conditionId: 'review:a', message: 'Review A' } }); await f.tick(); assert.equal(f.calls.notify.length, 1);
  f.snapshot({ revisionKey: 'accepted-completed', needsUser: null, completed: true }); f.advance(1000); await f.tick(); assert.equal(f.state().status, 'completed'); assert.ok(f.state().pendingNotice);
  f.advance(3600000); await Promise.all([f.tick(), f.tick()]); assert.equal(f.calls.notify.length, 2); assert.equal(f.calls.notify[1].category, 'completed');
});
test('assessment decision remains pending through quiet polling until addressed or delivered', async t => {
  const f = fixture(t, { mode: 'observe', quietHours: { startHour: 12, endHour: 13, timeZone: 'UTC' } }); await f.create();
  f.snapshot({ meaningfulChange: true }); await f.tick(); assert.equal(f.calls.assess.length, 1); assert.ok(f.state().pendingNotice);
  for (let i = 0; i < 5; i++) { f.advance(1000); await f.tick(); assert.ok(f.state().pendingNotice); }
  f.advance(3600000); await f.tick(); assert.equal(f.calls.notify.length, 1); assert.equal(f.calls.assess.length, 1);
});
test('closing during create authorization cannot persist a new active contract', async t => {
  const f = fixture(t); let release, entered; const started = new Promise(r => { entered = r; });
  f.host.authorize = async () => { entered(); await new Promise(r => { release = r; }); return true; };
  const creating = f.create(); await started; f.service.close(); release();
  await assert.rejects(creating, { code: 'WATCH_CLOSED' }); assert.equal(f.state(), null);
});
test('closing during resume authorization cannot persist a reactivated watch', async t => {
  const f = fixture(t, { mode: 'observe' }); await f.create(); const paused = await f.command('pause');
  let release, entered; const started = new Promise(r => { entered = r; });
  f.host.authorize = async () => { entered(); await new Promise(r => { release = r; }); return true; };
  const resuming = f.command('resume'); await started; f.service.close(); release();
  await assert.rejects(resuming, { code: 'WATCH_CLOSED' }); assert.equal(f.state().status, 'paused'); assert.equal(f.state().generation, paused.generation);
});
test('expiry preserves an execution-settled result for human acceptance after drain grace', async t => {
  const f = fixture(t, { drainGraceMs: 1000 }); f.input.expiresAt = Date.UTC(2026, 9, 22, 12) + 1000;
  await f.create(); await f.tick(); const a = f.calls.dispatch[0];
  f.snapshot({ revisionKey: 'reviewable', tasks: [{ id: 'a', status: 'awaiting_review', executionSettled: true, settlementRef: { runId: 'summary-a', digest: 'confirmed' } }, { id: 'b', status: 'ready' }], needsUser: { conditionId: 'review:a', message: 'Review A' } });
  f.advance(1000); await f.tick(); assert.equal(f.state().status, 'expired'); assert.equal(f.state().actions[a.actionKey].status, 'settled');
  f.advance(2000); await f.tick(); assert.equal(f.calls.cancel.length, 0); assert.equal(f.state().actions[a.actionKey].status, 'settled');
  assert.throws(() => f.service.reserveUsage({ spaceId: 'personal', rootId: a.rootId, requestId: a.requestId, kind: 'model', usageId: 'after-settlement' }), { code: 'WATCH_FENCED' });
  f.snapshot({ revisionKey: 'accepted-a', needsUser: null, tasks: [{ id: 'a', status: 'completed', acceptanceSatisfied: true }, { id: 'b', status: 'ready' }] });
  f.advance(1000); await f.tick(); assert.equal(f.state().actions[a.actionKey].status, 'completed'); assert.equal(f.calls.dispatch.length, 1);
});
test('stopping settled work keeps the original reviewable result and audit mapping', async t => {
  const f = fixture(t); await f.create(); await f.tick(); const a = f.calls.dispatch[0];
  f.snapshot({ revisionKey: 'reviewable', tasks: [{ id: 'a', status: 'awaiting_review', executionSettled: true }, { id: 'b', status: 'ready' }], needsUser: { conditionId: 'review:a', message: 'Review A' } });
  f.advance(1000); await f.tick(); await f.command('stop');
  assert.equal(f.state().actions[a.actionKey].status, 'settled'); assert.equal(f.calls.cancel.length, 0); assert.equal(Object.keys(f.state().actions).length, 1);
});
test('unknown admission and repeated recovery wakes deliver one actionable notice', async t => {
  const f = fixture(t); await f.create(); f.host.dispatch = async () => { throw new Error('unknown admission'); };
  await f.tick(); assert.equal(f.calls.notify.length, 1);
  for (let i = 0; i < 4; i++) { f.advance(1000); await f.tick(); }
  assert.equal(f.calls.notify.length, 1, 'unknown admission and unresolved execution share a stable condition');
  const notifications = f.calls.notify.length; f.restart(); await f.tick(); assert.equal(f.calls.notify.length, notifications);
});
test('host observation errors produce a deduped actionable notice and defer the next retry', async t => {
  const f = fixture(t, { mode: 'observe' }); await f.create(); f.host.observe = async () => { throw Object.assign(new Error('Observation unavailable'), { code: 'SCOPE_DENIED' }); };
  await f.tick(); assert.equal(f.calls.notify.length, 1); const revision = f.state().revision;
  await f.tick(); assert.equal(f.state().revision, revision); assert.equal(f.calls.notify.length, 1);
  f.advance(1000); await f.tick(); assert.equal(f.calls.notify.length, 1); assert.equal(f.state().status, 'needs_user');
});
test('explicit authorization denial and revision drift alert once after the durable fence', async t => {
  const f = fixture(t, { mode: 'observe' }); await f.create(); f.host.authorize = async () => false; await f.tick(); assert.equal(f.calls.notify.length, 1); assert.equal(f.state().status, 'needs_user');
  const g = fixture(t); await g.create(); await g.tick(); g.snapshot({ planRevision: 2, revisionKey: 'drifted' }); g.advance(1000); await g.tick();
  assert.equal(g.calls.notify.length, 1); assert.equal(g.calls.cancel.length, 1); assert.equal(g.state().status, 'needs_user');
});
test('deferred error notice is canceled by stop before quiet hours end', async t => {
  const f = fixture(t, { mode: 'observe', quietHours: { startHour: 12, endHour: 13, timeZone: 'UTC' } }); await f.create();
  f.host.observe = async () => { throw new Error('Observation unavailable'); }; await f.tick(); assert.ok(f.state().pendingNotice);
  await f.command('stop'); f.advance(3600000); f.restart(); await f.tick(); assert.equal(f.calls.notify.length, 0); assert.equal(f.state().pendingNotice, null);
});

test('observe respects an explicitly tighter zero root model budget', async t => {
  const f = fixture(t, { mode: 'observe', rootBudget: { modelRequests: 0, toolCalls: 0 } }); await f.create();
  f.snapshot({ meaningfulChange: true }); await f.tick(); assert.equal(f.calls.assess.length, 0); assert.equal(f.state().budget.modelRequests, 0); assert.equal(f.state().decision.conditionId, 'budget_model');
});
test('stop aborts the in-flight assessment signal and discards a provider late response', async t => {
  const f = fixture(t, { mode: 'observe', steps: [] }); await f.create();
  let signal, release, entered; const started = new Promise(r => { entered = r; });
  f.host.assess = async (_w, _snapshot, options) => { signal = options.signal; entered(); await new Promise(r => { release = r; }); return { action: 'needs_user', message: 'Late decision' }; };
  f.snapshot({ meaningfulChange: true }); const checking = f.tick(); await started; await f.command('stop'); assert.equal(signal.aborted, true);
  release(); await checking; assert.equal(f.state().status, 'stopped'); assert.equal(f.calls.notify.length, 0); assert.equal(f.calls.dispatch.length, 0);
});
test('close aborts assessment HTTP and tick settles without waiting for provider timeout', async t => {
  const f = fixture(t, { mode: 'observe', steps: [] }); await f.create();
  let signal, entered; const started = new Promise(r => { entered = r; });
  f.host.assess = async (_w, _snapshot, options) => { signal = options.signal; entered(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })), { once: true })); };
  f.snapshot({ meaningfulChange: true }); const checking = f.tick(); await started; f.service.close(); assert.equal(signal.aborted, true); await checking;
  assert.equal(f.state().status, 'active', 'shutdown preserves the prior durable opt-in without a fabricated failure'); assert.equal(f.calls.notify.length, 0); assert.equal(f.calls.dispatch.length, 0);
});
test('expiry cancels the assessment signal and does not archive a late decision as new authority', async t => {
  const f = fixture(t, { mode: 'observe', steps: [] }); f.input.expiresAt = Date.UTC(2026, 9, 22, 12) + 1000; await f.create();
  let signal, entered; const started = new Promise(r => { entered = r; });
  f.host.assess = async (_w, _snapshot, options) => { signal = options.signal; entered(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); };
  f.snapshot({ meaningfulChange: true }); const checking = f.tick(); await started; f.advance(1000); await Promise.all([checking, f.tick()]);
  assert.equal(signal.aborted, true); assert.equal(f.state().status, 'expired'); assert.equal(f.calls.dispatch.length, 0); assert.equal(f.calls.notify.length, 0);
});
test('assessment expiry timer aborts HTTP even without another scheduler tick', async t => {
  const f = fixture(t, { mode: 'observe', steps: [] }); f.input.expiresAt = Date.UTC(2026, 9, 22, 12) + 40; await f.create();
  let signal, entered; const started = new Promise(r => { entered = r; });
  f.host.assess = async (_w, _snapshot, options) => { signal = options.signal; entered(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('deadline abort')), { once: true })); };
  f.snapshot({ meaningfulChange: true }); const checking = f.tick(); await started; f.advance(40);
  let timeout; try { await Promise.race([checking, new Promise((_resolve, reject) => { timeout = setTimeout(() => reject(new Error('assessment did not abort at expiry')), 2000); })]); } finally { clearTimeout(timeout); }
  assert.equal(signal.aborted, true); assert.equal(f.state().status, 'expired'); assert.equal(f.calls.dispatch.length, 0);
});

test('original project completion clears the resolved review decision while preserving action history', async t => {
  const f = fixture(t); await f.create(); await f.tick(); const actionKey = f.calls.dispatch[0].actionKey;
  f.snapshot({ revisionKey: 'review-a', tasks: [{ id: 'a', status: 'awaiting_review', executionSettled: true }, { id: 'b', status: 'ready' }], needsUser: { conditionId: 'review:a', message: 'Waiting for review' } });
  f.advance(1000); await f.tick(); assert.equal(f.state().decision.conditionId, 'review:a');
  f.snapshot({ revisionKey: 'project-completed', completed: true, needsUser: null, tasks: [{ id: 'a', status: 'completed', acceptanceSatisfied: true }, { id: 'b', status: 'completed', acceptanceSatisfied: true }] });
  f.advance(1000); await f.tick(); assert.equal(f.state().status, 'completed'); assert.equal(f.state().decision, null); assert.equal(f.state().lastConditionId, null);
  assert.equal(f.state().actions[actionKey].status, 'completed'); assert.equal(Object.keys(f.state().actions).length, 1);
});
