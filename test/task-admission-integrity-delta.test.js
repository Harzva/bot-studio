'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const nodeInstanceLock = require('../src/node-instance-lock');

// The managed test sandbox denies Darwin's boot-session sysctl. Preserve the
// real migration path and supply only that host identity to this test process.
const realExecFileSync = childProcess.execFileSync;
childProcess.execFileSync = (...args) => {
  if (args[0] === '/usr/sbin/sysctl' && args[1]?.[1] === 'kern.bootsessionuuid') return 'task-admission-test-boot';
  if (args[0] === '/bin/ps' && args[1]?.[0] === '-o') return 'stub process start identity';
  return realExecFileSync(...args);
};

// The managed sandbox also denies the deterministic loopback listener. Keep a
// process-local mutual-exclusion stub; each test still owns a fresh home and
// exercises the real profile validation/archive/sealing code.
nodeInstanceLock.acquireNodeInstanceLock = async home => ({
  home: (fs.mkdirSync(home, { recursive: true, mode: 0o700 }), fs.realpathSync(home)),
  release: async () => {},
});

const { prepareUnifiedProfile } = require('../src/unified-workspace-profile');
const { createProfileOwnerStore, readProfileMarker } = require('../src/profile-owner-integrity');
const { TaskBoard, validAcceptedRecords, validTaskIntegrityRows } = require('../src/tasks');

function tempHome(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.tmp-task-admission-integrity-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return home;
}

function acceptedTask(id, botId, key, target = 'bot:' + botId) {
  return {
    id,
    runId: id,
    botId,
    status: 'interrupted',
    acceptedCommand: {
      schema: 1,
      routerVersion: 'openbot.bot-route.v1',
      scopeRef: 'scope',
      logicalTarget: target,
      ownerNamespace: 'taskboard',
      kind: 'submit',
      idempotencyKey: key,
      requestDigest: 'a'.repeat(64),
      planHash: 'b'.repeat(64),
      acceptedAt: Date.now(),
      acceptedRunRef: { ownerKind: 'taskboard', ownerRef: 'taskboard:owner', runId: id, generation: 0, revision: 0 },
    },
  };
}

function admission(id, botId, key, overrides = {}) {
  return {
    scopeRef: 'scope',
    logicalTarget: 'bot:' + botId,
    ownerNamespace: 'taskboard',
    idempotencyKey: key,
    ownerKind: 'taskboard',
    requestDigest: 'a'.repeat(64),
    planHash: 'b'.repeat(64),
    taskInput: { id, botId, instruction: 'owned fixture' },
    ...overrides,
  };
}

function writeTasks(home, tasks, bytes = JSON.stringify({ version: 1, tasks }) + '\n') {
  const file = path.join(home, 'tasks.json');
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return { file, bytes };
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

for (const variant of ['mismatched-logical-target', 'duplicate-run-id']) {
  test(`migration rejects and preserves the independent ${variant} counterexample`, async t => {
    const home = tempHome(t);
    const rows = [acceptedTask('same-run', 'botA', 'keyA')];
    if (variant === 'mismatched-logical-target') rows[0].acceptedCommand.logicalTarget = 'bot:botB';
    else rows.push(acceptedTask('same-run', 'botB', 'keyB'));
    const { file, bytes } = writeTasks(home, rows);

    assert.equal(validAcceptedRecords(rows), false);
    assert.equal(validTaskIntegrityRows(rows), false);
    await assert.rejects(
      prepareUnifiedProfile({ home, upgradeOwnerStores: true, isBoundaryHeld: () => true }),
      { code: 'UW_OWNER_INTEGRITY_REQUIRED' },
    );
    assert.deepEqual(fs.readFileSync(file), Buffer.from(bytes));
    assert.equal(readProfileMarker(home), null);

    let starts = 0;
    const board = new TaskBoard({
      preserveUnstartedQueued: true,
      persist: () => { throw new Error('must not save damaged admission'); },
      runner: async () => { starts++; },
    });
    board.load(rows);
    board.pump();
    await flush();
    assert.equal(board.acceptanceUncertain, true);
    assert.equal(starts, 0);
  });
}

test('real TaskBoard admission keeps legal idempotency and rejects cross-bot or run aliases', async t => {
  const home = tempHome(t);
  const file = path.join(home, 'tasks.json');
  let disk = null;
  let starts = 0;
  const persist = rows => { disk = { version: 1, tasks: structuredClone(rows) }; };
  const board = new TaskBoard({ persist, runner: async () => { starts++; return { text: 'done' }; } });

  const first = board.accept(admission('same-run', 'botA', 'keyA'));
  assert.equal(first.status, 'accepted');
  const duplicate = board.accept(admission('same-run', 'botA', 'keyA'));
  assert.equal(duplicate.status, 'duplicate');
  assert.deepEqual(duplicate.acceptedRunRef, first.acceptedRunRef);
  await flush();
  assert.equal(starts, 1);
  assert.equal(disk.tasks.filter(row => row.acceptedCommand).length, 1);

  assert.equal(board.accept(admission('same-run', 'botA', 'keyA', {
    requestDigest: 'c'.repeat(64),
  })).status, 'conflict');
  assert.throws(() => board.accept(admission('same-run', 'botB', 'keyB')), { code: 'DUPLICATE_TASK_ID' });
  assert.throws(() => board.accept(admission('other-run', 'botA', 'keyC', {
    logicalTarget: 'bot:botB',
  })), { code: 'TASK_ACCEPT_INVALID' });
  await flush();
  assert.equal(starts, 1);
  assert.equal(disk.tasks.length, 1);
  assert.equal(validTaskIntegrityRows(disk.tasks), true);

  fs.writeFileSync(file, JSON.stringify(disk), { mode: 0o600 });
  await prepareUnifiedProfile({ home, upgradeOwnerStores: true, isBoundaryHeld: () => true });
  const store = createProfileOwnerStore({ home, owner: 'taskboard' });
  const restarted = new TaskBoard({
    persist: rows => store.write({ version: 1, tasks: rows }),
    runner: async () => { starts++; return { text: 'unexpected' }; },
  });
  restarted.load(store.read().tasks);
  assert.equal(restarted.accept(admission('same-run', 'botA', 'keyA')).status, 'duplicate');
  await flush();
  assert.equal(starts, 1);
  assert.deepEqual(store.read(), disk);
});

test('legal legacy rows without accepted records still migrate and reload', async t => {
  const home = tempHome(t);
  const legacy = { id: 'legacy-task', botId: 'botA', status: 'done', output: 'original facts' };
  writeTasks(home, [legacy]);
  assert.equal(validAcceptedRecords([legacy]), true);
  assert.equal(validTaskIntegrityRows([legacy]), true);
  await prepareUnifiedProfile({ home, upgradeOwnerStores: true, isBoundaryHeld: () => true });
  assert.equal(readProfileMarker(home).state, 'ready');
  const store = createProfileOwnerStore({ home, owner: 'taskboard' });
  assert.deepEqual(store.read(), { version: 1, tasks: [legacy] });

  let starts = 0;
  const board = new TaskBoard({ persist: () => {}, runner: async () => { starts++; } });
  assert.equal(board.load(store.read().tasks)[0], board.get('legacy-task'));
  board.pump();
  await flush();
  assert.equal(starts, 0);
  assert.equal(board.acceptanceUncertain, false);
});

test('damaged legacy task bytes fail closed without migration rewriting them', async t => {
  const home = tempHome(t);
  const bytes = Buffer.from('{broken task bytes\n');
  const { file } = writeTasks(home, null, bytes);
  await assert.rejects(
    prepareUnifiedProfile({ home, upgradeOwnerStores: true, isBoundaryHeld: () => true }),
    { code: 'UW_OWNER_INTEGRITY_REQUIRED' },
  );
  assert.deepEqual(fs.readFileSync(file), Buffer.from(bytes));
  assert.equal(readProfileMarker(home), null);
});
