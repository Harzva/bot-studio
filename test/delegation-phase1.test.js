'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { TaskBoard } = require('../src/tasks');
const { ToolHistory } = require('../src/tool-history');
const { CliBridge } = require('../src/cli-bridge');
const { validateTaskReceiptAnchor } = require('../src/task-receipt');
const { createOpenBotMcpServerConfig } = require('../src/delegation-guard');
const {
  READ_NAMESPACE,
  semanticRequestDigest,
  scopeRef,
} = require('../src/delegation-capability');
const {
  createAuthorityOwner,
  createDelegatedReadSourceHost,
  createDelegatedReadTargetHost,
} = require('../src/delegation-phase1');

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return dir;
}

function makeBoard(file, opts = {}) {
  const requests = new Map();
  let initial = { version: 1, tasks: [], requests: {} };
  if (fs.existsSync(file)) {
    initial = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [k, v] of Object.entries(initial.requests || {})) requests.set(k, v);
  }
  const board = new TaskBoard({
    persist: tasks => fs.writeFileSync(file, JSON.stringify({ version: 1, tasks, requests: Object.fromEntries(requests) }, null, 2)),
    notify: () => {},
    runner: opts.runner || null,
    canStart: opts.canStart || (task => task?.delegationTarget ? task.delegationTarget.effectFence?.committed === true : true),
    preserveUnstartedQueued: true,
    requests,
  });
  board.load(initial.tasks || []);
  return board;
}

test('single-hop and narrowed multi-hop delegated read succeed, share receipt anchor, and never persist secrets', t => {
  const dir = makeTempDir('p1-del-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const owner = createAuthorityOwner({ accountId: 'acct_01', vaultId: 'vault_01', sourceDeviceId: 'dev_a', sourceOwnerId: 'owner_a' });
  const srcFile = path.join(dir, 'source-tasks.json');
  const tgtFile = path.join(dir, 'target-tasks.json');
  const toolHistory = new ToolHistory(dir);

  let targetExecutions = 0;
  const tgtBoard = makeBoard(tgtFile);
  const targetHost = createDelegatedReadTargetHost({
    board: tgtBoard,
    targetDeviceId: 'dev_b',
    delegatedReadPilot: true,
    publicKeyResolver: keyId => owner.getPublicKey(keyId),
    revocationChecker: cap => owner.isKeyRevoked(cap.keyId) || owner.isEpochRevoked(cap.sourceEpoch),
    executor: cap => {
      targetExecutions += 1;
      return { ok: true, status: 'ready', deviceId: cap.targetDeviceId, botId: cap.targetBotId };
    },
  });

  const srcBoard = makeBoard(srcFile);
  const sourceHost = createDelegatedReadSourceHost({
    owner,
    board: srcBoard,
    toolHistory,
    transport: {
      send: wire => targetHost.accept(wire),
      query: key => targetHost.query(key),
    },
  });

  const wire1 = owner.issueDelegatedRead({
    targetDeviceId: 'dev_b',
    targetBotId: 'readonly_b',
    parentRunId: 'run_parent_01',
    budget: 2,
    ttlMs: 30_000,
  });

  const res1 = sourceHost.acceptOwnerRequest({ wire: wire1 });
  assert.equal(res1.ok, true);
  assert.equal(res1.state, 'sent');
  assert.equal(res1.receiptAnchor.evidence.authorizationRef, null);
  assert.equal(res1.receiptAnchor.evidence.counts.proposals, null);
  assert.equal(res1.receiptAnchor.evidence.counts.externalEffects, null);
  validateTaskReceiptAnchor(res1.receiptAnchor, { spaceId: 'acct_01:vault_01' });
  assert.equal(targetExecutions, 1);

  // Replay with same requestId & command never re-executes on target
  const replay = sourceHost.acceptOwnerRequest({ wire: wire1 });
  assert.equal(replay.replayed, true);
  assert.equal(targetExecutions, 1);

  // Semantic mismatch with same requestId fails with IDEMPOTENCY_CONFLICT
  const wireConflict = owner.issueDelegatedRead({
    targetDeviceId: 'dev_b',
    targetBotId: 'other_bot_b',
    parentRunId: 'run_parent_01',
    requestId: wire1.capability.requestId,
  });
  assert.throws(() => sourceHost.acceptOwnerRequest({ wire: wireConflict }), err => err.code === 'IDEMPOTENCY_CONFLICT');

  // Narrowed hop-3 delegation succeeds on third host dev_c
  const tgtCBoard = makeBoard(path.join(dir, 'target-c-tasks.json'));
  const targetCHost = createDelegatedReadTargetHost({
    board: tgtCBoard,
    targetDeviceId: 'dev_c',
    delegatedReadPilot: true,
    publicKeyResolver: keyId => owner.getPublicKey(keyId),
    executor: cap => ({ ok: true, status: 'ready', deviceId: cap.targetDeviceId, botId: cap.targetBotId }),
  });
  const wire2 = owner.narrowDelegatedRead(wire1, {
    targetDeviceId: 'dev_c',
    targetBotId: 'readonly_c',
    parentRunId: 'run_b_01',
    requestId: '22222222-2222-4222-8222-222222222222',
    budget: 1,
  }, { parentCallsUsed: 1 });
  const hop3Res = targetCHost.accept(wire2);
  assert.equal(hop3Res.ok, true);
  assert.equal(hop3Res.capabilitySummary.hop, 3);

  // Hop-4 exceeds MAX_DELEGATION_DEPTH=3
  assert.throws(() => owner.narrowDelegatedRead(wire2, {
    targetDeviceId: 'dev_d',
    targetBotId: 'readonly_d',
    parentRunId: 'run_c_01',
    requestId: '33333333-3333-4333-8333-333333333333',
    budget: 1,
  }, { parentCallsUsed: 0 }), err => err.code === 'DELEGATION_DEPTH_EXCEEDED');

  // Verify ZERO signatures, private keys, or bearer tokens in persisted files or MCP env
  const rawSrc = fs.readFileSync(srcFile, 'utf8');
  const rawTgt = fs.readFileSync(tgtFile, 'utf8');
  const secretPattern = /"(?:signature|privateKey|secret|token|credential|bearer|password)"|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer /i;
  assert.doesNotMatch(rawSrc, secretPattern);
  assert.doesNotMatch(rawTgt, secretPattern);
  assert.throws(() => makeBoard(path.join(dir, 'bad.json')).accept({
    scopeRef: scopeRef(wire1.capability),
    logicalTarget: 'bot:readonly_b',
    ownerNamespace: READ_NAMESPACE,
    kind: 'submit',
    idempotencyKey: '44444444-4444-4444-8444-444444444444',
    requestDigest: wire1.capability.requestDigest,
    planHash: 'a'.repeat(64),
    ownerKind: 'owner',
    expiresAt: Date.now() + 10_000,
    taskInput: {
      id: 'bad_secret_task',
      botId: 'readonly_b',
      delegationTarget: { signature: 'should-fail' },
    },
  }), err => err.code === 'DELEGATION_SECRET_PERSISTENCE_FORBIDDEN');

  const mcpCfg = createOpenBotMcpServerConfig({
    userDataDir: dir,
    command: process.execPath,
    mcpBinPath: path.resolve(__dirname, '../src/cli-bridge-mcp.js'),
    delegationToken: 'per-run-del-token',
  });
  const envMap = Object.fromEntries(mcpCfg.env.map(item => [item.name, item.value]));
  assert.equal(envMap.OPENBOT_CLI_TOKEN, undefined);
  assert.equal(envMap.OPENBOT_DELEGATION_TOKEN, 'per-run-del-token');
  assert.equal(envMap.OPENBOT_USER_DATA, dir);
});

test('ApprovalBus enforces CAS, TTL, and stale revision before fence commit, and ToolHistory persists no secrets', t => {
  const dir = makeTempDir('p1-appr-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let now = 1_700_000_000_000;
  const owner = createAuthorityOwner({ accountId: 'acct_01', vaultId: 'vault_01', sourceDeviceId: 'dev_a', sourceOwnerId: 'owner_a', now: () => now });
  const toolHistory = new ToolHistory(dir);
  let sentCount = 0;

  const srcHost = createDelegatedReadSourceHost({
    owner,
    board: makeBoard(path.join(dir, 'src.json')),
    toolHistory,
    now: () => now,
    transport: {
      send: wire => { sentCount += 1; return { ok: true, remoteTaskId: 'dtgt_1', status: 'done', describe: { ok: true } }; },
      query: () => ({ ok: false, code: 'NOT_FOUND' }),
    },
  });

  // 1. User denies -> ZERO network bytes sent
  const wDeny = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', ttlMs: 30_000 });
  const pendingDeny = srcHost.acceptOwnerRequest({ wire: wDeny, requiresApproval: true });
  assert.equal(pendingDeny.status, 'awaiting-approval');
  const denyOutcome = srcHost.decidePendingApproval(pendingDeny.approvalId, { choice: 'deny-once', actorId: 'owner_a' });
  assert.equal(denyOutcome.effectAllowed, false);
  assert.equal(sentCount, 0);

  // 2. Stale authorityRevision -> ZERO network bytes sent
  const wStale = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', ttlMs: 30_000 });
  const pendingStale = srcHost.acceptOwnerRequest({ wire: wStale, requiresApproval: true });
  owner.bumpEpoch({ revokePrevious: true });
  const staleOutcome = srcHost.decidePendingApproval(pendingStale.approvalId, { choice: 'allow-once', actorId: 'owner_a' });
  assert.equal(staleOutcome.status, 'stale');
  assert.equal(staleOutcome.effectAllowed, false);
  assert.equal(sentCount, 0);

  // 3. Approve once with valid revision -> sends once, logs ToolHistory receipt without secrets, records observed approval on TaskReceipt, and blocks duplicate approval
  const wAllow = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', ttlMs: 30_000 });
  const pendingAllow = srcHost.acceptOwnerRequest({ wire: wAllow, requiresApproval: true });
  const allowOutcome = srcHost.decidePendingApproval(pendingAllow.approvalId, { choice: 'allow-once', actorId: 'owner_a' });
  assert.equal(allowOutcome.ok, true);
  assert.equal(sentCount, 1);
  assert.equal(allowOutcome.receiptAnchor.evidence.counts.approvals, 1);
  assert.equal(allowOutcome.receiptAnchor.evidence.coverage.approvals, 'observed');

  const dupAllow = srcHost.decidePendingApproval(pendingAllow.approvalId, { choice: 'allow-once', actorId: 'owner_a' });
  assert.equal(dupAllow.ok, false);
  assert.equal(dupAllow.status, 'stale');
  assert.equal(dupAllow.effectAllowed, false);
  assert.equal(sentCount, 1);

  const histRaw = fs.readFileSync(path.join(dir, 'tool-history.json'), 'utf8');
  assert.doesNotMatch(histRaw, /"(?:signature|privateKey|secret|token|credential|bearer|password)"|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer /i);
});

test('revocation before fence blocks with not-sent; partition after fence recovers after expiry and key rotation across target restart', async t => {
  const dir = makeTempDir('p1-rec-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let now = 1_700_000_000_000;
  const owner = createAuthorityOwner({ accountId: 'acct_01', vaultId: 'vault_01', sourceDeviceId: 'dev_a', sourceOwnerId: 'owner_a', now: () => now });
  const tgtFile = path.join(dir, 'target-tasks.json');
  const srcFile = path.join(dir, 'source-tasks.json');

  // Target disabled pilot check
  const disabledTarget = createDelegatedReadTargetHost({
    board: makeBoard(path.join(dir, 'disabled.json')),
    targetDeviceId: 'dev_b',
    delegatedReadPilot: false,
    publicKeyResolver: k => owner.getPublicKey(k),
  });
  const wPilotOff = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b' });
  assert.throws(() => disabledTarget.accept(wPilotOff), err => err.code === 'DELEGATION_VERSION_UNSUPPORTED');

  // Revocation before dispatch fence -> blocked not-sent
  const wRev = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', ttlMs: 30_000 });
  const oldKeyId = wRev.capability.keyId;
  owner.revokeKey(oldKeyId);
  let transportCalled = false;
  const srcRevHost = createDelegatedReadSourceHost({
    owner,
    board: makeBoard(srcFile),
    now: () => now,
    transport: { send: () => { transportCalled = true; return { ok: true }; }, query: () => ({ ok: false }) },
  });
  const revResult = srcRevHost.acceptOwnerRequest({ wire: wRev });
  assert.equal(revResult.state, 'not-sent');
  assert.equal(revResult.code, 'DELEGATION_REVOKED');
  assert.equal(transportCalled, false);

  // Rotate to fresh key and simulate target executes then response drops (partition -> source unknown)
  owner.rotateKey({ keyId: 'key_source_02', revokePrevious: false });
  let tgtExec = 0;
  let targetHost = createDelegatedReadTargetHost({
    board: makeBoard(tgtFile),
    targetDeviceId: 'dev_b',
    delegatedReadPilot: true,
    now: () => now,
    publicKeyResolver: k => owner.getPublicKey(k),
    executor: () => { tgtExec += 1; return { ok: true, status: 'ready', snapshot: 'clean' }; },
  });

  const wPart = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', correlationId: 'corr_part', ttlMs: 5_000 });
  const srcHost = createDelegatedReadSourceHost({
    owner,
    board: makeBoard(srcFile),
    now: () => now,
    maxConcurrentFanout: 2,
    transport: {
      send: wire => {
        // Execute on target, then drop response across simulated partition
        targetHost.accept(wire);
        throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', businessBytesWritten: 256 });
      },
      query: key => targetHost.query(key),
    },
  });

  const partOut = srcHost.acceptOwnerRequest({ wire: wPart });
  assert.equal(partOut.state, 'unknown');
  assert.equal(tgtExec, 1);

  // Revoke AFTER fence never hides committed remote execution
  srcHost.markRevokedAfterFence(wPart.capability.requestId);
  assert.equal(srcHost.board.get(`dsrc_${partOut.taskKey.slice(0, 24)}`).delegationSource.revokedAfterFence, true);

  // Advance clock past capability deadlineAt AND rotate source key AND restart target host from disk
  now += 60_000;
  owner.rotateKey({ keyId: 'key_source_03', revokePrevious: true });
  targetHost = createDelegatedReadTargetHost({
    board: makeBoard(tgtFile),
    targetDeviceId: 'dev_b',
    delegatedReadPilot: true,
    now: () => now,
    publicKeyResolver: k => owner.getPublicKey(k),
    executor: () => { tgtExec += 1; return { ok: true }; },
  });

  // Query by original requestId reconciles cleanly WITHOUT re-signing or re-executing
  const reconciled = srcHost.queryByRequestId(wPart.capability.requestId);
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.remoteSummary.describe.snapshot, 'clean');
  assert.equal(tgtExec, 1);

  // Enforce correlation budget & fanout cap
  const wFan1 = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', parentRunId: 'run_fan', budget: 1, correlationId: 'corr_b1' });
  const wFan2 = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', parentRunId: 'run_fan', budget: 1, correlationId: 'corr_b2' });
  const wFan3 = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', parentRunId: 'run_fan', budget: 1, correlationId: 'corr_b3' });
  const fanTransport = { send: wire => targetHost.accept(wire), query: key => targetHost.query(key) };
  // Use unknown-returning send to keep fanout tasks in-flight
  const fanSrc = createDelegatedReadSourceHost({
    owner,
    board: makeBoard(path.join(dir, 'fan-src.json')),
    maxConcurrentFanout: 2,
    transport: { send: () => ({ unknown: true }), query: () => ({ ok: false, code: 'NOT_FOUND' }) },
  });
  assert.equal(fanSrc.acceptOwnerRequest({ wire: wFan1 }).state, 'unknown');
  assert.equal(fanSrc.acceptOwnerRequest({ wire: wFan2 }).state, 'unknown');
  assert.throws(() => fanSrc.acceptOwnerRequest({ wire: wFan3 }), err => err.code === 'DELEGATION_FANOUT_LIMIT');

  // Target correlation budget exceeded when reusing correlationId across distinct requestId
  const wBud1 = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', correlationId: 'corr_tight', budget: 1 });
  const wBud2 = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', correlationId: 'corr_tight', budget: 1 });
  assert.equal(targetHost.accept(wBud1).ok, true);
  assert.throws(() => targetHost.accept(wBud2), err => err.code === 'DELEGATION_BUDGET_EXCEEDED');
  assert.ok(semanticRequestDigest(wBud1.capability) === semanticRequestDigest(wBud2.capability));
  assert.ok(fanTransport);
});

test('target ApprovalBus, edge whitelist, out-of-order policy revision, partition fail-closed, and scoped query', t => {
  const dir = makeTempDir('p1-tgt-hardening-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let now = 1_700_000_000_000;
  let targetAuthRev = 1;
  let authorityThrows = false;
  let revokeDuringFence = false;
  let execCount = 0;

  const owner = createAuthorityOwner({
    accountId: 'acct_01',
    vaultId: 'vault_01',
    sourceDeviceId: 'dev_a',
    sourceOwnerId: 'owner_a',
    now: () => now,
  });
  const toolHistory = new ToolHistory(dir);
  const tgtBoard = makeBoard(path.join(dir, 'tgt-hard.json'));

  const targetHost = createDelegatedReadTargetHost({
    board: tgtBoard,
    targetDeviceId: 'dev_b',
    delegatedReadPilot: true,
    requireApproval: true,
    toolHistory,
    now: () => now,
    getTargetAuthorityRevision: () => targetAuthRev,
    publicKeyResolver: k => owner.getPublicKey(k),
    allowedEdges: [{
      accountId: 'acct_01',
      vaultId: 'vault_01',
      sourceDeviceId: 'dev_a',
      targetDeviceId: 'dev_b',
      targetBotId: 'ro_b',
    }],
    revocationChecker: cap => {
      if (authorityThrows) throw new Error('AUTHORITY_UNREACHABLE');
      return revokeDuringFence || owner.isKeyRevoked(cap.keyId) || owner.isEpochRevoked(cap.sourceEpoch);
    },
    executor: cap => {
      execCount += 1;
      return { ok: true, status: 'ready', bot: cap.targetBotId };
    },
  });

  // 1. Unauthorized delegation edge -> rejected, zero tasks admitted
  const wNoEdge = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'unlisted_bot', policyRevision: 5 });
  assert.throws(() => targetHost.accept(wNoEdge), err => err.code === 'DELEGATION_EDGE_UNAUTHORIZED');
  assert.equal(execCount, 0);

  // 2. Accept valid policyRevision=5 (pending approval), then submit out-of-order stale policyRevision=3 -> rejected
  const wAllow = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', policyRevision: 5, ttlMs: 30_000 });
  const pendAllow = targetHost.accept(wAllow);
  assert.equal(pendAllow.status, 'awaiting-approval');
  assert.equal(pendAllow.effectCommitted, false);
  assert.equal(execCount, 0);

  const wOldRev = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', policyRevision: 3, ttlMs: 30_000 });
  assert.throws(() => targetHost.accept(wOldRev), err => err.code === 'DELEGATION_STALE_POLICY');

  // 3. Approve once on target -> commits effectFence, runs once, writes ToolHistory & observed approval TaskReceipt; duplicate approval is stale
  const doneTarget = targetHost.decideTargetApproval(pendAllow.approvalId, { actorId: 'owner_a', choice: 'allow' });
  assert.equal(doneTarget.ok, true);
  assert.equal(doneTarget.effectCommitted, true);
  assert.equal(doneTarget.receiptAnchor.evidence.counts.approvals, 1);
  assert.equal(doneTarget.receiptAnchor.evidence.coverage.approvals, 'observed');
  assert.equal(execCount, 1);

  const dupTarget = targetHost.decideTargetApproval(pendAllow.approvalId, { actorId: 'owner_a', choice: 'allow' });
  assert.equal(dupTarget.ok, false);
  assert.equal(dupTarget.status, 'stale');
  assert.equal(execCount, 1);

  // 4. Target ApprovalBus deny / stale revision -> zero executions, effectCommitted stays false
  const wDeny = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', policyRevision: 5, ttlMs: 30_000 });
  const pendDeny = targetHost.accept(wDeny);
  const denyTarget = targetHost.decideTargetApproval(pendDeny.approvalId, { actorId: 'owner_a', choice: 'deny' });
  assert.equal(denyTarget.effectAllowed, false);
  assert.equal(denyTarget.effectCommitted, false);
  assert.equal(execCount, 1);

  const wStale = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', policyRevision: 5, ttlMs: 30_000 });
  const pendStale = targetHost.accept(wStale);
  targetAuthRev += 1;
  const staleTarget = targetHost.decideTargetApproval(pendStale.approvalId, { actorId: 'owner_a', choice: 'allow' });
  assert.equal(staleTarget.status, 'stale');
  assert.equal(staleTarget.effectCommitted, false);
  assert.equal(execCount, 1);

  // 5. Revocation right before effectFence commit throws DELEGATION_REVOKED and never executes
  const wRevFence = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', policyRevision: 5, ttlMs: 30_000 });
  const pendRev = targetHost.accept(wRevFence);
  revokeDuringFence = true;
  assert.throws(() => targetHost.decideTargetApproval(pendRev.approvalId, { actorId: 'owner_a', choice: 'allow' }), err => err.code === 'DELEGATION_REVOKED');
  assert.equal(execCount, 1);
  revokeDuringFence = false;

  // 6. Partition (revocationChecker throws) -> fail-closed DELEGATION_AUTHORITY_UNAVAILABLE, zero executions
  authorityThrows = true;
  const wPart = owner.issueDelegatedRead({ targetDeviceId: 'dev_b', targetBotId: 'ro_b', policyRevision: 5, ttlMs: 30_000 });
  assert.throws(() => targetHost.accept(wPart), err => err.code === 'DELEGATION_AUTHORITY_UNAVAILABLE');
  assert.equal(execCount, 1);
  authorityThrows = false;

  // 7. Scoped read-only query denies foreign account/vault, permits same account even after expiry & key rotation
  now += 60_000;
  owner.rotateKey({ keyId: 'key_source_99', revokePrevious: true });
  assert.throws(() => targetHost.query(doneTarget.taskKey, { callerAccountId: 'acct_other' }), err => err.code === 'DELEGATION_SCOPE_DENIED');
  assert.throws(() => targetHost.query(doneTarget.taskKey, { callerAccountId: 'acct_01', callerVaultId: 'vault_other' }), err => err.code === 'DELEGATION_SCOPE_DENIED');
  const okQuery = targetHost.query(doneTarget.taskKey, { callerAccountId: 'acct_01', callerVaultId: 'vault_01' });
  assert.equal(okQuery.ok, true);
  assert.equal(okQuery.describe.bot, 'ro_b');
});
