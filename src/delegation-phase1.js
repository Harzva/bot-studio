'use strict';

const crypto = require('node:crypto');
const {
  digest,
  createApprovalRecord,
  decideApproval,
  classifyDispatchEvidence,
  createOutcome,
  applyOutcomeEvent,
} = require('./bot-service-contract');
const { createBotApprovalPolicy, modes: approvalModes } = require('./bot-approval-policy');
const {
  RECEIPT_PROTOCOL_VERSION,
  RECEIPT_PROJECTION_VERSION,
  RECEIPT_ACTION,
  RECEIPT_EVIDENCE_KIND,
  receiptIdFor,
  buildTaskReceiptSnapshot,
  validateTaskReceiptAnchor,
} = require('./task-receipt');
const {
  VERSION,
  ACTION,
  READ_NAMESPACE,
  SOURCE_NAMESPACE,
  MAX_LIFETIME_MS,
  UUID_V4,
  denied,
  commandDigest,
  signCapability,
  verifyCapability,
  scopeRef,
  taskKey,
  semanticRequestDigest,
  buildDelegatedReadCommand,
  evidenceSummary,
  narrowDelegatedReadCapability,
} = require('./delegation-capability');

function fail(code, message, status = 400, extra = {}) {
  return Object.assign(new Error(message || code), { code, status, ...extra });
}

function buildPhase1TaskReceiptAnchor({
  spaceId,
  taskId,
  runId,
  status = 'done',
  startedAt,
  endedAt,
  approval,
  executionUnknown = false,
  dispatchUnknown = false,
}) {
  const now = endedAt || startedAt || Date.now();
  const mappedTaskStatus = status === 'done' ? 'completed'
    : status === 'canceled' ? 'canceled'
    : (status === 'failed' || status === 'error') ? 'failed'
    : 'open';
  const safeTask = {
    type: 'WorkTask',
    id: taskId,
    revision: 1,
    title: 'Delegated read execution.describe',
    goal: 'Delegated read execution.describe',
    status: mappedTaskStatus,
    mode: 'delegated-read',
    createdAt: startedAt || now,
    updatedAt: endedAt || now,
    completedAt: mappedTaskStatus === 'completed' ? (endedAt || now) : null,
  };
  const runStatus = executionUnknown || dispatchUnknown || status === 'interrupted' ? 'unknown'
    : status === 'done' ? 'done'
    : status === 'canceled' ? 'canceled'
    : status === 'queued' ? 'queued'
    : 'failed';
  const runs = [
    {
      id: runId,
      taskId,
      revision: 1,
      status: runStatus,
      outcomeUnknown: runStatus === 'unknown',
      startedAt: startedAt || now,
      endedAt: runStatus === 'unknown' || runStatus === 'queued' ? null : (endedAt || now),
    },
  ];
  const activities = [];
  if (approval && typeof approval.approvalId === 'string' && approval.approvalId) {
    const requestedAt = Number.isSafeInteger(approval.requestedAt) ? approval.requestedAt : (startedAt || now);
    activities.push({
      id: `act_${approval.approvalId}_pending`,
      revision: 1,
      action: 'approval_requested',
      objectRef: { type: 'WorkTask', id: taskId },
      taskRef: { type: 'WorkTask', id: taskId },
      runRef: { type: 'Run', id: runId },
      occurredAt: new Date(requestedAt).toISOString(),
      evidence: {
        kind: 'native-approval',
        approvalId: approval.approvalId,
        phase: 'pending',
        decision: null,
      },
    });
    if (Number.isSafeInteger(approval.decidedAt)) {
      activities.push({
        id: `act_${approval.approvalId}_resolved`,
        revision: 2,
        action: 'approval_resolved',
        objectRef: { type: 'WorkTask', id: taskId },
        taskRef: { type: 'WorkTask', id: taskId },
        runRef: { type: 'Run', id: runId },
        occurredAt: new Date(approval.decidedAt).toISOString(),
        evidence: {
          kind: 'native-approval',
          approvalId: approval.approvalId,
          phase: 'resolved',
          decision: String(approval.decision || approval.status || 'resolved'),
        },
      });
    }
  }
  const snapshot = buildTaskReceiptSnapshot({
    task: safeTask,
    runs,
    contextSnapshots: [],
    relations: [],
    activities,
    completionReceipts: [],
  });
  const receiptId = receiptIdFor({
    spaceId,
    taskId,
    protocolVersion: RECEIPT_PROTOCOL_VERSION,
    projectionVersion: RECEIPT_PROJECTION_VERSION,
    evidenceSetDigest: snapshot.evidenceSetDigest,
  });
  const trigger = mappedTaskStatus === 'completed' ? 'task_completed' : 'run_settled';
  const asOf = new Date(now).toISOString();
  const anchor = {
    id: receiptId,
    action: RECEIPT_ACTION,
    objectRef: { type: 'WorkTask', id: taskId },
    taskRef: { type: 'WorkTask', id: taskId },
    occurredAt: asOf,
    evidence: {
      kind: RECEIPT_EVIDENCE_KIND,
      protocolVersion: RECEIPT_PROTOCOL_VERSION,
      projectionVersion: RECEIPT_PROJECTION_VERSION,
      receiptId,
      scope: 'task',
      trigger,
      watermark: {
        spaceRevision: 1,
        taskRevision: 1,
        asOf,
        runSetDigest: snapshot.runSetDigest,
        evidenceSetDigest: snapshot.evidenceSetDigest,
      },
      coverage: snapshot.coverage,
      unknownDomains: snapshot.unknownDomains,
      counts: snapshot.counts,
      overallCoverage: snapshot.overallCoverage,
      authorizationRef: null,
      projectionDigest: snapshot.projectionDigest,
    },
  };
  validateTaskReceiptAnchor(anchor, { spaceId });
  return anchor;
}

function createPolicyHarness({ getRevision, getTargetRevision, isRevoked, toolHistory, clock }) {
  return createBotApprovalPolicy({
    getAuthority: ({ entry }) => {
      if (typeof isRevoked === 'function' && isRevoked(entry)) {
        return { allowed: false };
      }
      const now = clock();
      return {
        allowed: true,
        grantId: `grant_${entry.id}`,
        revision: getRevision(),
        oneTime: true,
        expiresAt: now + 60_000,
      };
    },
    readCurrentScope: scope => ({
      botId: scope.botId,
      hostId: scope.hostId,
      runId: scope.runId,
      callId: scope.callId,
      operation: scope.operation,
      operationDigest: scope.operationDigest,
      targetRevision: typeof getTargetRevision === 'function' ? getTargetRevision(scope) : scope.targetRevision,
      authorityRevision: getRevision(),
    }),
    writeReceipt: receipt => {
      if (toolHistory && typeof toolHistory.recordApprovalDecision === 'function') {
        toolHistory.recordApprovalDecision(receipt);
      }
      return true;
    },
    clock,
  });
}

function createAuthorityOwner(options = {}) {
  const accountId = options.accountId || 'acct_01';
  const vaultId = options.vaultId || 'vault_01';
  const sourceDeviceId = options.sourceDeviceId || 'device_source';
  const sourceOwnerId = options.sourceOwnerId || 'owner_source';
  let sourceEpoch = options.sourceEpoch || 'epoch_01';
  let policyRevision = Number.isSafeInteger(options.policyRevision) ? options.policyRevision : 1;
  let authorityRevision = Number.isSafeInteger(options.authorityRevision) ? options.authorityRevision : 1;
  const clock = typeof options.now === 'function' ? options.now : () => Date.now();
  const keysById = new Map();
  const revokedKeys = new Set();
  const revokedEpochs = new Set();

  let activeKeyId = options.keyId || 'key_source_01';
  if (options.privateKey && options.publicKey) {
    keysById.set(activeKeyId, { privateKey: options.privateKey, publicKey: options.publicKey });
  } else {
    const pair = crypto.generateKeyPairSync('ed25519');
    keysById.set(activeKeyId, { privateKey: pair.privateKey, publicKey: pair.publicKey });
  }

  return {
    get accountId() { return accountId; },
    get vaultId() { return vaultId; },
    get sourceDeviceId() { return sourceDeviceId; },
    get sourceOwnerId() { return sourceOwnerId; },
    get sourceEpoch() { return sourceEpoch; },
    get policyRevision() { return policyRevision; },
    get authorityRevision() { return authorityRevision; },
    get activeKeyId() { return activeKeyId; },
    getPublicKey(keyId) {
      if (revokedKeys.has(keyId)) return null;
      return keysById.get(keyId)?.publicKey || null;
    },
    isKeyRevoked(keyId) {
      return revokedKeys.has(keyId);
    },
    isEpochRevoked(epoch) {
      return revokedEpochs.has(epoch);
    },
    rotateKey({ keyId, privateKey, publicKey, revokePrevious = false } = {}) {
      const nextKeyId = keyId || `key_${crypto.randomUUID().slice(0, 8)}`;
      const pair = privateKey && publicKey ? { privateKey, publicKey } : crypto.generateKeyPairSync('ed25519');
      if (revokePrevious && activeKeyId) revokedKeys.add(activeKeyId);
      keysById.set(nextKeyId, pair);
      activeKeyId = nextKeyId;
      authorityRevision += 1;
      return { keyId: activeKeyId, publicKey: pair.publicKey, authorityRevision };
    },
    bumpEpoch({ revokePrevious = true, incrementPolicy = false } = {}) {
      if (revokePrevious) revokedEpochs.add(sourceEpoch);
      authorityRevision += 1;
      sourceEpoch = `epoch_${authorityRevision}`;
      if (incrementPolicy) policyRevision += 1;
      return { sourceEpoch, policyRevision, authorityRevision };
    },
    revokeKey(keyId) {
      revokedKeys.add(keyId);
      authorityRevision += 1;
      return { keyId, revoked: true, authorityRevision };
    },
    issueDelegatedRead(spec = {}) {
      const keyPair = keysById.get(spec.keyId || activeKeyId);
      if (!keyPair) throw fail('DELEGATION_KEY_MISSING', 'Missing signing key');
      const now = clock();
      const requestId = spec.requestId || crypto.randomUUID();
      if (!UUID_V4.test(requestId)) throw denied('DELEGATION_CAPABILITY_INVALID');
      const parentRunId = spec.parentRunId || `run_parent_${crypto.randomUUID().slice(0, 8)}`;
      const issuedAt = Number.isSafeInteger(spec.issuedAt) ? spec.issuedAt : now;
      const ttl = Number.isSafeInteger(spec.ttlMs) ? Math.min(Math.max(1, spec.ttlMs), MAX_LIFETIME_MS) : 30_000;
      const deadlineAt = Number.isSafeInteger(spec.deadlineAt) ? spec.deadlineAt : issuedAt + ttl;
      const chain = Array.isArray(spec.chain) && spec.chain.length > 0
        ? spec.chain
        : [{ deviceId: sourceDeviceId, botId: spec.sourceBotId || 'source_bot', runId: parentRunId }];
      const base = {
        version: VERSION,
        accountId: spec.accountId || accountId,
        vaultId: spec.vaultId || vaultId,
        sourceDeviceId,
        sourceOwnerId,
        sourceEpoch: spec.sourceEpoch || sourceEpoch,
        targetDeviceId: spec.targetDeviceId,
        targetBotId: spec.targetBotId || 'readonly_bot',
        targetRevision: Number.isSafeInteger(spec.targetRevision) ? spec.targetRevision : 1,
        parentRunId,
        requestId,
        correlationId: spec.correlationId || `corr_${requestId.slice(0, 8)}`,
        chain,
        hop: chain.length + 1,
        action: ACTION,
        requestDigest: '',
        policyRevision: Number.isSafeInteger(spec.policyRevision) ? spec.policyRevision : policyRevision,
        budget: Number.isSafeInteger(spec.budget) ? spec.budget : 1,
        issuedAt,
        deadlineAt,
        keyId: spec.keyId || activeKeyId,
      };
      const cmd = buildDelegatedReadCommand(base, spec.planHash);
      const capability = { ...base, requestDigest: commandDigest(cmd) };
      return signCapability(capability, cmd, keyPair.privateKey);
    },
    narrowDelegatedRead(parentWire, childSpec = {}, opts = {}) {
      const parentKey = keysById.get(parentWire?.capability?.keyId)?.publicKey || opts.parentPublicKey;
      const signKeyId = childSpec.keyId || activeKeyId;
      const signPair = keysById.get(signKeyId);
      if (!signPair) throw fail('DELEGATION_KEY_MISSING', 'Missing signing key');
      return narrowDelegatedReadCapability(parentWire, {
        ...childSpec,
        keyId: signKeyId,
      }, signPair.privateKey, {
        ...opts,
        parentPublicKey: parentKey,
        now: Number.isSafeInteger(opts.now) ? opts.now : clock(),
      });
    },
  };
}

function createDelegatedReadSourceHost(options = {}) {
  const board = options.board;
  if (!board) throw new Error('Source TaskBoard is required');
  const owner = options.owner;
  const transport = options.transport;
  const toolHistory = options.toolHistory || null;
  const clock = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxConcurrentFanout = Number.isSafeInteger(options.maxConcurrentFanout) ? options.maxConcurrentFanout : 4;
  const pendingApprovals = new Map();
  const decidedApprovals = new Map();

  const approvalPolicy = options.approvalPolicy || createPolicyHarness({
    getRevision: () => (owner ? owner.authorityRevision : 1),
    isRevoked: () => false,
    toolHistory,
    clock,
  });

  function findSourceTaskByRequestId(requestId) {
    return board.tasks.find(t =>
      t?.delegationSource?.requestId === requestId ||
      t?.delegationSource?.taskKey === requestId
    ) || null;
  }

  function countInflightFanout(parentRunId) {
    return board.tasks.filter(t =>
      t?.delegationSource &&
      t.delegationSource.parentRunId === parentRunId &&
      ['queued', 'running', 'unknown', 'awaiting-approval'].includes(t.delegationSource.phase)
    ).length;
  }

  function reserveSourceRecord({ wire, semanticDigest, requiresApproval, approvalRecord = null, policyIssue = null, requestedAt = null }) {
    const cap = wire.capability;
    const key = taskKey(cap);
    const existing = findSourceTaskByRequestId(cap.requestId);
    if (existing) {
      if (existing.delegationSource.semanticDigest !== semanticDigest ||
          existing.delegationSource.requestDigest !== cap.requestDigest) {
        throw fail('IDEMPOTENCY_CONFLICT', 'Conflicting delegated-read parameters for the same requestId', 409);
      }
      return { existing: true, task: existing, key };
    }

    if (countInflightFanout(cap.parentRunId) >= maxConcurrentFanout) {
      throw fail('DELEGATION_FANOUT_LIMIT', 'Maximum concurrent delegation fanout reached', 429);
    }

    const now = clock();
    const taskId = `dsrc_${key.slice(0, 24)}`;
    const outcome = createOutcome({
      ownerRef: cap.sourceOwnerId,
      runId: taskId,
      generation: 1,
    });
    const sourceMeta = {
      namespace: SOURCE_NAMESPACE,
      taskKey: key,
      requestId: cap.requestId,
      correlationId: cap.correlationId,
      parentRunId: cap.parentRunId,
      requestDigest: cap.requestDigest,
      semanticDigest,
      capabilitySummary: evidenceSummary(cap),
      phase: requiresApproval ? 'awaiting-approval' : 'fence-pending',
      dispatchFence: {
        committed: false,
        committedAt: null,
        businessBytesWritten: 0,
        partialWrite: false,
        backpressure: false,
        writeThrew: false,
        firstAck: false,
        evidenceRef: `fence_${cap.requestId}`,
      },
      outcome,
      approval: approvalRecord ? {
        approvalId: approvalRecord.approvalId,
        policyRequestId: policyIssue?.id || null,
        policyDigest: policyIssue?.digest || null,
        status: approvalRecord.status || 'pending',
        requestedAt: requestedAt || now,
        authorityRevision: approvalRecord.authorityRevision,
        expiresAt: approvalRecord.expiresAt,
      } : null,
      revokedBeforeFence: false,
      revokedAfterFence: false,
      receiptAnchor: null,
      remoteSummary: null,
      updatedAt: now,
    };

    const admission = board.accept({
      scopeRef: scopeRef(cap),
      logicalTarget: wire.command.logicalTarget,
      ownerNamespace: SOURCE_NAMESPACE,
      kind: 'submit',
      idempotencyKey: cap.requestId,
      requestDigest: cap.requestDigest,
      planHash: wire.command.command.planHash,
      ownerKind: 'owner',
      expiresAt: cap.deadlineAt,
      taskInput: {
        id: taskId,
        botId: cap.targetBotId,
        botName: cap.targetBotId,
        title: `委派只读查询 ${cap.targetDeviceId}/${cap.targetBotId}`,
        instruction: ACTION,
        status: requiresApproval ? 'queued' : 'running',
        delegationSource: sourceMeta,
      },
    });
    if (admission.status === 'conflict') {
      throw fail('IDEMPOTENCY_CONFLICT', 'TaskBoard admission conflict', 409);
    }
    const task = board.get(taskId);
    return { existing: false, task, key };
  }

  function updateTaskReceipt(task, status, { approval = null, executionUnknown = false, dispatchUnknown = false } = {}) {
    const src = task.delegationSource;
    const anchor = buildPhase1TaskReceiptAnchor({
      spaceId: `${src.capabilitySummary.accountId}:${src.capabilitySummary.vaultId}`,
      taskId: task.id,
      runId: src.capabilitySummary.parentRunId,
      status,
      startedAt: task.createdAt || clock(),
      endedAt: clock(),
      approval,
      executionUnknown,
      dispatchUnknown,
    });
    src.receiptAnchor = anchor;
    return anchor;
  }

  function handleSendError(task, err) {
    const src = task.delegationSource;
    src.dispatchFence.writeThrew = true;
    src.dispatchFence.businessBytesWritten = Number.isSafeInteger(err?.businessBytesWritten)
      ? err.businessBytesWritten
      : 128;
    src.phase = 'unknown';
    src.updatedAt = clock();
    task.status = 'interrupted';
    const ev = classifyDispatchEvidence({
      trusted: true,
      adapterId: 'delegated-read-transport',
      evidenceRef: src.dispatchFence.evidenceRef,
      attemptPersisted: true,
      persistedBeforeBusinessBytes: true,
      boundary: 'unknown',
      businessBytesWritten: src.dispatchFence.businessBytesWritten,
      writeThrew: true,
      firstAck: false,
    });
    applyOutcomeEvent(src.outcome, {
      kind: 'dispatch-unknown',
      reason: err?.code || err?.message || 'TRANSPORT_ERROR',
    });
    updateTaskReceipt(task, 'interrupted', { approval: src.approval, dispatchUnknown: true });
    board.save();
    return {
      ok: false,
      state: ev.state,
      code: err?.code || 'DELEGATION_DISPATCH_UNKNOWN',
      taskKey: src.taskKey,
      requestId: src.requestId,
      evidence: ev,
      task,
    };
  }

  function handleSendResult(task, sendRes) {
    const src = task.delegationSource;
    if (sendRes && sendRes.unknown === true) {
      src.dispatchFence.businessBytesWritten = Number.isSafeInteger(sendRes.businessBytesWritten) ? sendRes.businessBytesWritten : 256;
      src.dispatchFence.partialWrite = sendRes.partialWrite === true;
      src.phase = 'unknown';
      src.updatedAt = clock();
      task.status = 'interrupted';
      const ev = classifyDispatchEvidence({
        trusted: true,
        adapterId: 'delegated-read-transport',
        evidenceRef: src.dispatchFence.evidenceRef,
        attemptPersisted: true,
        persistedBeforeBusinessBytes: true,
        boundary: 'unknown',
        businessBytesWritten: src.dispatchFence.businessBytesWritten,
        partialWrite: src.dispatchFence.partialWrite,
        firstAck: false,
      });
      applyOutcomeEvent(src.outcome, { kind: 'dispatch-unknown', reason: sendRes.code || 'PARTITION_UNKNOWN' });
      updateTaskReceipt(task, 'interrupted', { approval: src.approval, dispatchUnknown: true });
      board.save();
      return {
        ok: false,
        state: ev.state,
        code: sendRes.code || 'DELEGATION_DISPATCH_UNKNOWN',
        taskKey: src.taskKey,
        requestId: src.requestId,
        evidence: ev,
        task,
      };
    }

    if (sendRes && sendRes.ok === false && sendRes.status !== 'awaiting-approval') {
      const notSent = sendRes.notSent === true || ['DELEGATION_VERSION_UNSUPPORTED', 'DELEGATION_REVOKED', 'DELEGATION_EDGE_UNAUTHORIZED', 'DELEGATION_STALE_POLICY'].includes(sendRes.code);
      src.phase = 'failed';
      src.updatedAt = clock();
      task.status = 'failed';
      task.error = sendRes.code || 'DELEGATION_TARGET_REJECTED';
      task.endedAt = src.updatedAt;
      updateTaskReceipt(task, 'failed', { approval: src.approval });
      board.save();
      return {
        ok: false,
        state: notSent ? 'not-sent' : 'failed',
        code: task.error,
        taskKey: src.taskKey,
        requestId: src.requestId,
        task,
      };
    }

    src.dispatchFence.firstAck = true;
    src.dispatchFence.businessBytesWritten = Number.isSafeInteger(sendRes?.businessBytesWritten) ? sendRes.businessBytesWritten : 256;
    src.remoteSummary = {
      remoteTaskId: sendRes?.remoteTaskId || null,
      status: sendRes?.status || 'done',
      receiptAnchor: sendRes?.receiptAnchor || null,
      describe: sendRes?.describe || null,
    };
    const isUnknown = sendRes?.status === 'unknown' || sendRes?.status === 'interrupted';
    src.phase = isUnknown ? 'unknown' : (sendRes?.status === 'done' ? 'done' : (sendRes?.status || 'done'));
    src.updatedAt = clock();
    task.status = isUnknown ? 'interrupted' : (sendRes?.status === 'canceled' ? 'canceled' : (sendRes?.status === 'failed' || sendRes?.status === 'error' ? 'failed' : (sendRes?.status === 'awaiting-approval' ? 'queued' : 'done')));
    task.endedAt = isUnknown || task.status === 'queued' ? null : src.updatedAt;
    if (isUnknown) {
      applyOutcomeEvent(src.outcome, { kind: 'execution-unknown', reason: 'REMOTE_EXECUTION_UNKNOWN' });
    } else if (task.status === 'done') {
      applyOutcomeEvent(src.outcome, { kind: 'completed', reason: 'delegated-read-done' });
    }
    updateTaskReceipt(task, task.status, { approval: src.approval, executionUnknown: isUnknown });
    board.save();
    return {
      ok: task.status === 'done' || task.status === 'queued',
      state: isUnknown ? 'unknown' : 'sent',
      status: task.status,
      taskKey: src.taskKey,
      requestId: src.requestId,
      receiptAnchor: src.receiptAnchor,
      remoteSummary: src.remoteSummary,
      task,
    };
  }

  function dispatchOverTransport(task, wire) {
    const src = task.delegationSource;
    const cap = wire.capability;
    if (owner && (owner.isKeyRevoked(cap.keyId) || owner.isEpochRevoked(cap.sourceEpoch))) {
      src.revokedBeforeFence = true;
      src.phase = 'revoked';
      src.updatedAt = clock();
      task.status = 'canceled';
      task.error = 'DELEGATION_REVOKED';
      updateTaskReceipt(task, 'canceled', { approval: src.approval });
      board.save();
      return {
        ok: false,
        state: 'not-sent',
        code: 'DELEGATION_REVOKED',
        taskKey: src.taskKey,
        requestId: src.requestId,
        task,
      };
    }

    // Durable dispatch fence BEFORE emitting business bytes across the wire
    const now = clock();
    src.dispatchFence.committed = true;
    src.dispatchFence.committedAt = now;
    src.phase = 'dispatching';
    src.updatedAt = now;
    board.save();

    if (!transport || typeof transport.send !== 'function') {
      throw fail('DELEGATION_TRANSPORT_MISSING', 'Delegated read transport is not configured', 503);
    }

    let sendRes;
    try {
      sendRes = transport.send(wire, { taskKey: src.taskKey, sourceTaskId: task.id });
    } catch (err) {
      return handleSendError(task, err);
    }
    if (sendRes && typeof sendRes.then === 'function') {
      return sendRes.then(resolved => handleSendResult(task, resolved), err => handleSendError(task, err));
    }
    return handleSendResult(task, sendRes);
  }

  function handleQueryError(task, err) {
    const src = task.delegationSource;
    if (err?.code === 'NOT_FOUND' || err?.status === 404) {
      return {
        ok: false,
        state: src.dispatchFence?.committed ? 'unknown' : 'not-sent',
        code: 'TARGET_RECORD_NOT_FOUND',
        taskKey: src.taskKey,
        requestId: src.requestId,
        task,
      };
    }
    return {
      ok: false,
      state: 'unknown',
      code: err?.code || 'RECONCILE_UNREACHABLE',
      taskKey: src.taskKey,
      requestId: src.requestId,
      task,
    };
  }

  function handleQueryResult(task, remote) {
    const src = task.delegationSource;
    if (!remote || (remote.ok === false && remote.code === 'NOT_FOUND')) {
      return {
        ok: false,
        state: 'unknown',
        code: 'TARGET_RECORD_NOT_FOUND',
        taskKey: src.taskKey,
        requestId: src.requestId,
        task,
      };
    }
    src.remoteSummary = {
      remoteTaskId: remote.remoteTaskId || null,
      status: remote.status,
      receiptAnchor: remote.receiptAnchor || null,
      describe: remote.describe || null,
    };
    const isUnknown = remote.status === 'unknown' || remote.status === 'interrupted';
    src.phase = isUnknown ? 'unknown' : (remote.status || 'done');
    src.updatedAt = clock();
    task.status = isUnknown ? 'interrupted' : (remote.status === 'canceled' ? 'canceled' : (remote.status === 'failed' || remote.status === 'error' ? 'failed' : (remote.status === 'queued' ? 'queued' : 'done')));
    task.endedAt = isUnknown || task.status === 'queued' ? null : src.updatedAt;
    if (!isUnknown && task.status === 'done') {
      applyOutcomeEvent(src.outcome, { kind: 'completed', reason: 'reconciled-from-target' });
    }
    updateTaskReceipt(task, task.status, { approval: src.approval, executionUnknown: isUnknown });
    board.save();
    return {
      ok: task.status === 'done',
      reconciled: true,
      state: isUnknown ? 'unknown' : 'reconciled',
      status: task.status,
      taskKey: src.taskKey,
      requestId: src.requestId,
      receiptAnchor: src.receiptAnchor,
      remoteSummary: src.remoteSummary,
      task,
    };
  }

  return {
    get board() { return board; },
    get approvalPolicy() { return approvalPolicy; },
    acceptOwnerRequest(body = {}) {
      const wire = body.wire || body;
      if (!wire?.capability || !wire?.command || !wire?.signature) {
        throw fail('DELEGATION_CAPABILITY_INVALID', 'Signed delegated read capability wire is required', 400);
      }
      const cap = wire.capability;
      if (cap.action !== ACTION) throw fail('DELEGATION_ACTION_WIDENING_DENIED', 'Only execution.describe is allowed', 400);
      const semanticDigest = semanticRequestDigest(cap);
      const requiresApproval = body.requiresApproval === true;
      let approvalRecord = null;
      let policyIssue = null;
      const now = clock();

      if (requiresApproval && !findSourceTaskByRequestId(cap.requestId)) {
        const approvalId = `appr_${cap.requestId.slice(0, 12)}`;
        const opDigest = digest({
          requestDigest: cap.requestDigest,
          targetDeviceId: cap.targetDeviceId,
          targetBotId: cap.targetBotId,
        });
        approvalRecord = createApprovalRecord({
          approvalId,
          scopeRef: scopeRef(cap),
          ownerRef: cap.sourceOwnerId,
          runId: cap.parentRunId,
          generation: 1,
          turnId: `turn_${cap.correlationId}`,
          toolCallId: `call_${cap.requestId.slice(0, 12)}`,
          authorityRevision: owner ? owner.authorityRevision : 1,
          expiresAt: Math.min(cap.deadlineAt, now + 60_000),
        });
        policyIssue = approvalPolicy.issue({
          botId: cap.targetBotId,
          hostId: cap.targetDeviceId,
          runId: cap.parentRunId,
          callId: approvalRecord.toolCallId,
          operation: ACTION,
          operationDigest: opDigest,
          targetRevision: cap.targetRevision,
          authorityRevision: approvalRecord.authorityRevision,
        }, approvalModes.ASK);
        pendingApprovals.set(approvalId, {
          approvalRecord,
          policyIssue,
          wire,
          opDigest,
        });
      }

      const reserved = reserveSourceRecord({
        wire,
        semanticDigest,
        requiresApproval,
        approvalRecord,
        policyIssue,
        requestedAt: now,
      });

      if (reserved.existing) {
        const src = reserved.task.delegationSource;
        if (src.phase === 'awaiting-approval') {
          return {
            ok: true,
            status: 'awaiting-approval',
            approvalId: src.approval.approvalId,
            taskKey: src.taskKey,
            requestId: src.requestId,
            task: reserved.task,
          };
        }
        if (src.phase === 'unknown' || src.phase === 'dispatching' || src.phase === 'fence-pending') {
          return this.reconcileByRequestId(src.requestId);
        }
        return {
          ok: reserved.task.status === 'done',
          replayed: true,
          status: reserved.task.status,
          taskKey: src.taskKey,
          requestId: src.requestId,
          receiptAnchor: src.receiptAnchor,
          remoteSummary: src.remoteSummary,
          task: reserved.task,
        };
      }

      if (requiresApproval) {
        updateTaskReceipt(reserved.task, 'queued', {
          approval: { approvalId: approvalRecord.approvalId, requestedAt: now },
        });
        board.save();
        return {
          ok: true,
          status: 'awaiting-approval',
          approvalId: approvalRecord.approvalId,
          taskKey: reserved.key,
          requestId: cap.requestId,
          task: reserved.task,
        };
      }

      return dispatchOverTransport(reserved.task, wire);
    },
    decidePendingApproval(approvalId, decision = {}) {
      const currentAuthRev = Number.isSafeInteger(decision.currentAuthorityRevision)
        ? decision.currentAuthorityRevision
        : (owner ? owner.authorityRevision : 1);
      const choice = decision.choice === 'allow' || decision.choice === 'allow-once' || decision.choice === 'approved' ? 'allow' : 'deny';
      const now = clock();

      if (!pendingApprovals.has(approvalId) && decidedApprovals.has(approvalId)) {
        const prev = decidedApprovals.get(approvalId);
        const dup = decideApproval(prev.record, {
          approvalId: prev.record.approvalId,
          scopeRef: prev.record.scopeRef,
          ownerRef: prev.record.ownerRef,
          runId: prev.record.runId,
          generation: prev.record.generation,
          turnId: prev.record.turnId,
          toolCallId: prev.record.toolCallId,
          choice,
          expectedRevision: decision.expectedRevision ?? prev.record.revision,
        }, { now, currentAuthorityRevision: currentAuthRev });
        const task = findSourceTaskByRequestId(prev.requestId);
        return {
          ok: false,
          status: dup.status,
          code: 'APPROVAL_DUPLICATE_OR_STALE',
          effectAllowed: false,
          task,
        };
      }

      const entry = pendingApprovals.get(approvalId);
      if (!entry) throw fail('APPROVAL_NOT_FOUND', 'Unknown delegated-read approval', 404);
      const { approvalRecord, policyIssue, wire, opDigest } = entry;
      const task = findSourceTaskByRequestId(wire.capability.requestId);
      if (!task) throw fail('TASK_NOT_FOUND', 'Approval source task not found', 404);

      const busDecision = decideApproval(approvalRecord, {
        approvalId: approvalRecord.approvalId,
        scopeRef: approvalRecord.scopeRef,
        ownerRef: approvalRecord.ownerRef,
        runId: approvalRecord.runId,
        generation: approvalRecord.generation,
        turnId: approvalRecord.turnId,
        toolCallId: approvalRecord.toolCallId,
        choice,
        expectedRevision: decision.expectedRevision ?? approvalRecord.revision,
      }, { now, currentAuthorityRevision: currentAuthRev });

      let policyOutcome = 'denied';
      let finalBusStatus = busDecision.status;
      let finalEffectAllowed = busDecision.effectAllowed;
      if (finalBusStatus === 'allowed') {
        const policyResult = approvalPolicy.decide({
          id: policyIssue.id,
          digest: policyIssue.digest,
          actor: {
            type: 'owner',
            id: decision.actorId || wire.capability.sourceOwnerId,
          },
          outcome: 'allow',
        });
        if (policyResult?.status !== 'approved') {
          policyOutcome = policyResult?.status || 'denied';
          finalBusStatus = 'stale';
          finalEffectAllowed = false;
        } else {
          policyOutcome = 'approved';
        }
      } else {
        try {
          approvalPolicy.decide({
            id: policyIssue.id,
            digest: policyIssue.digest,
            actor: { type: 'owner', id: decision.actorId || wire.capability.sourceOwnerId },
            outcome: 'deny',
          });
        } catch {
          // best effort cancel/close when bus already rejected
        }
      }

      pendingApprovals.delete(approvalId);
      decidedApprovals.set(approvalId, {
        record: busDecision.record,
        requestId: wire.capability.requestId,
      });

      task.delegationSource.approval = {
        ...task.delegationSource.approval,
        status: finalBusStatus,
        decision: policyOutcome,
        decidedAt: now,
      };

      if (finalBusStatus !== 'allowed' || finalEffectAllowed !== true) {
        task.delegationSource.phase = finalBusStatus === 'expired' ? 'expired' : (finalBusStatus === 'stale' ? 'stale' : 'denied');
        task.delegationSource.updatedAt = now;
        task.status = 'canceled';
        task.error = finalBusStatus === 'stale' ? 'APPROVAL_STALE'
          : finalBusStatus === 'expired' ? 'APPROVAL_EXPIRED'
          : 'APPROVAL_DENIED';
        updateTaskReceipt(task, 'canceled', { approval: task.delegationSource.approval });
        board.save();
        return {
          ok: false,
          status: finalBusStatus,
          code: task.error,
          effectAllowed: false,
          task,
        };
      }

      return dispatchOverTransport(task, wire);
    },
    markRevokedAfterFence(requestId) {
      const task = findSourceTaskByRequestId(requestId);
      if (!task?.delegationSource) return null;
      if (task.delegationSource.dispatchFence?.committed) {
        task.delegationSource.revokedAfterFence = true;
        task.delegationSource.updatedAt = clock();
        board.save();
      }
      return task;
    },
    reconcileByRequestId(requestId) {
      const task = findSourceTaskByRequestId(requestId);
      if (!task?.delegationSource) {
        throw fail('TASK_NOT_FOUND', 'Unknown delegated-read requestId', 404);
      }
      const src = task.delegationSource;
      if (!transport || typeof transport.query !== 'function') {
        return { ok: false, state: 'unknown', taskKey: src.taskKey, requestId: src.requestId, task };
      }
      let remote;
      try {
        remote = transport.query(src.taskKey, {
          accountId: src.capabilitySummary.accountId,
          vaultId: src.capabilitySummary.vaultId,
        });
      } catch (err) {
        return handleQueryError(task, err);
      }
      if (remote && typeof remote.then === 'function') {
        return remote.then(resolved => handleQueryResult(task, resolved), err => handleQueryError(task, err));
      }
      return handleQueryResult(task, remote);
    },
    queryByRequestId(requestId) {
      const task = findSourceTaskByRequestId(requestId);
      if (!task?.delegationSource) {
        throw fail('TASK_NOT_FOUND', 'Unknown delegated-read requestId', 404);
      }
      if (['unknown', 'dispatching', 'fence-pending'].includes(task.delegationSource.phase) &&
          transport && typeof transport.query === 'function') {
        return this.reconcileByRequestId(requestId);
      }
      return {
        ok: task.status === 'done',
        status: task.status,
        taskKey: task.delegationSource.taskKey,
        requestId: task.delegationSource.requestId,
        receiptAnchor: task.delegationSource.receiptAnchor,
        remoteSummary: task.delegationSource.remoteSummary,
        task,
      };
    },
  };
}

function createDelegatedReadTargetHost(options = {}) {
  const board = options.board;
  if (!board) throw new Error('Target TaskBoard is required');
  const targetDeviceId = options.targetDeviceId || 'device_target';
  const clock = typeof options.now === 'function' ? options.now : () => Date.now();
  const executor = options.executor || (() => ({ ok: true, status: 'ready', mode: 'read-only' }));
  const publicKeyResolver = options.publicKeyResolver || (() => null);
  const revocationChecker = options.revocationChecker || (() => false);
  const edgeAuthorizer = options.edgeAuthorizer || null;
  const allowedEdges = Array.isArray(options.allowedEdges) ? options.allowedEdges : null;
  const minPolicyRevision = Number.isSafeInteger(options.minPolicyRevision) ? options.minPolicyRevision : 1;
  const maxCorrelationCalls = Number.isSafeInteger(options.maxCorrelationCalls) ? options.maxCorrelationCalls : 8;
  const toolHistory = options.toolHistory || null;
  const getTargetAuthorityRevision = typeof options.getTargetAuthorityRevision === 'function'
    ? options.getTargetAuthorityRevision : () => 1;
  const getTargetRevision = typeof options.getTargetRevision === 'function'
    ? options.getTargetRevision : cap => cap.targetRevision;

  const pendingApprovals = new Map();
  const decidedApprovals = new Map();
  const observedPolicyRevisions = new Map();

  for (const t of board.tasks) {
    const cap = t?.delegationTarget?.capabilitySummary;
    if (cap && Number.isSafeInteger(cap.policyRevision)) {
      const k = `${cap.accountId}::${cap.vaultId}::${cap.sourceDeviceId}`;
      observedPolicyRevisions.set(k, Math.max(observedPolicyRevisions.get(k) || 0, cap.policyRevision));
    }
  }

  const approvalPolicy = options.approvalPolicy || createPolicyHarness({
    getRevision: getTargetAuthorityRevision,
    getTargetRevision: scope => scope.targetRevision,
    isRevoked: entry => entry?.__revoked === true,
    toolHistory,
    clock,
  });

  function safeIsRevoked(verified) {
    try {
      return Boolean(revocationChecker(verified));
    } catch (err) {
      throw fail('DELEGATION_AUTHORITY_UNAVAILABLE', err?.message || 'Authority service unavailable', 503);
    }
  }

  function isEdgeAuthorized(verified) {
    if (typeof edgeAuthorizer === 'function') {
      return Boolean(edgeAuthorizer(verified));
    }
    if (allowedEdges) {
      return allowedEdges.some(edge =>
        edge &&
        (!edge.accountId || edge.accountId === verified.accountId) &&
        (!edge.vaultId || edge.vaultId === verified.vaultId) &&
        (!edge.sourceDeviceId || edge.sourceDeviceId === verified.sourceDeviceId) &&
        (!edge.targetDeviceId || edge.targetDeviceId === verified.targetDeviceId) &&
        (!edge.targetBotId || edge.targetBotId === verified.targetBotId) &&
        (!edge.action || edge.action === verified.action)
      );
    }
    return true;
  }

  function findTargetTaskByKey(key) {
    return board.tasks.find(t => t?.delegationTarget?.taskKey === key) || null;
  }

  function countCorrelationCalls(correlationId) {
    return board.tasks.filter(t => t?.delegationTarget?.correlationId === correlationId).length;
  }

  function projectTargetResult(task) {
    const tgt = task.delegationTarget;
    return {
      ok: task.status === 'done' || task.status === 'queued',
      taskKey: tgt.taskKey,
      remoteTaskId: task.id,
      status: task.status,
      effectCommitted: tgt.effectFence?.committed === true,
      revokedAfterFence: tgt.revokedAfterFence === true,
      receiptAnchor: tgt.receiptAnchor,
      describe: tgt.describe || null,
      capabilitySummary: tgt.capabilitySummary,
      ...(tgt.approval ? { approvalId: tgt.approval.approvalId, approvalStatus: tgt.approval.status } : {}),
    };
  }

  function commitFenceAndExecute(task, verified) {
    const now = clock();
    if (safeIsRevoked(verified)) {
      task.status = 'canceled';
      task.error = 'DELEGATION_REVOKED';
      task.endedAt = now;
      task.delegationTarget.updatedAt = now;
      task.delegationTarget.receiptAnchor = buildPhase1TaskReceiptAnchor({
        spaceId: `${verified.accountId}:${verified.vaultId}`,
        taskId: task.id,
        runId: verified.parentRunId,
        status: 'canceled',
        startedAt: task.createdAt || now,
        endedAt: now,
        approval: task.delegationTarget.approval,
      });
      board.save();
      throw denied('DELEGATION_REVOKED');
    }

    const commitTime = clock();
    task.delegationTarget.effectFence = { committed: true, committedAt: commitTime };
    task.delegationTarget.updatedAt = commitTime;
    task.status = 'running';
    board.save();

    if (options.failBeforeResult === true) {
      task.status = 'interrupted';
      task.delegationTarget.receiptAnchor = buildPhase1TaskReceiptAnchor({
        spaceId: `${verified.accountId}:${verified.vaultId}`,
        taskId: task.id,
        runId: verified.parentRunId,
        status: 'interrupted',
        startedAt: commitTime,
        approval: task.delegationTarget.approval,
        executionUnknown: true,
      });
      board.save();
      return {
        ...projectTargetResult(task),
        ok: false,
        unknown: true,
      };
    }

    const describe = executor(verified, task);
    const endedAt = clock();
    try {
      if (revocationChecker(verified)) {
        task.delegationTarget.revokedAfterFence = true;
      }
    } catch {
      // Do not rollback committed execution after execution completed
    }
    task.delegationTarget.describe = describe;
    task.delegationTarget.updatedAt = endedAt;
    task.status = 'done';
    task.endedAt = endedAt;
    task.delegationTarget.receiptAnchor = buildPhase1TaskReceiptAnchor({
      spaceId: `${verified.accountId}:${verified.vaultId}`,
      taskId: task.id,
      runId: verified.parentRunId,
      status: 'done',
      startedAt: commitTime,
      endedAt,
      approval: task.delegationTarget.approval,
    });
    board.save();
    return projectTargetResult(task);
  }

  return {
    get board() { return board; },
    get approvalPolicy() { return approvalPolicy; },
    accept(wire) {
      if (options.delegatedReadPilot !== true) {
        throw fail('DELEGATION_VERSION_UNSUPPORTED', 'Delegated read pilot is disabled on this node', 400);
      }
      const cap = wire?.capability;
      const pubKey = publicKeyResolver(cap?.keyId, cap);
      if (!pubKey) throw denied('DELEGATION_SIGNATURE_INVALID');
      const verified = verifyCapability(wire, pubKey, { now: clock() });
      if (verified.targetDeviceId !== targetDeviceId) {
        throw denied('DELEGATION_REQUEST_MISMATCH');
      }
      if (!isEdgeAuthorized(verified)) {
        throw fail('DELEGATION_EDGE_UNAUTHORIZED', 'Target delegation edge is not authorized', 403);
      }
      const revKey = `${verified.accountId}::${verified.vaultId}::${verified.sourceDeviceId}`;
      const observedHighWater = observedPolicyRevisions.get(revKey) || minPolicyRevision;
      if (verified.policyRevision < Math.max(minPolicyRevision, observedHighWater)) {
        throw denied('DELEGATION_STALE_POLICY');
      }
      if (safeIsRevoked(verified)) {
        throw denied('DELEGATION_REVOKED');
      }

      const key = taskKey(verified);
      const existing = findTargetTaskByKey(key);
      if (existing) {
        if (existing.delegationTarget.requestDigest !== verified.requestDigest) {
          throw fail('IDEMPOTENCY_CONFLICT', 'Conflicting requestDigest for existing taskKey', 409);
        }
        return {
          ...projectTargetResult(existing),
          replayed: true,
        };
      }

      if (countCorrelationCalls(verified.correlationId) >= Math.min(maxCorrelationCalls, verified.budget)) {
        throw denied('DELEGATION_BUDGET_EXCEEDED');
      }

      observedPolicyRevisions.set(revKey, Math.max(observedPolicyRevisions.get(revKey) || 0, verified.policyRevision));

      const now = clock();
      const needsApproval = typeof options.requireApproval === 'function'
        ? Boolean(options.requireApproval(verified))
        : options.requireApproval === true;
      const targetTaskId = `dtgt_${key.slice(0, 24)}`;

      let approvalRecord = null;
      let policyIssue = null;
      let opDigest = null;
      if (needsApproval) {
        const approvalId = `tappr_${key.slice(0, 16)}`;
        opDigest = digest({
          taskKey: key,
          requestDigest: verified.requestDigest,
          targetDeviceId: verified.targetDeviceId,
          targetBotId: verified.targetBotId,
        });
        const authRev = getTargetAuthorityRevision();
        const targetRev = getTargetRevision(verified);
        approvalRecord = createApprovalRecord({
          approvalId,
          scopeRef: scopeRef(verified),
          ownerRef: verified.sourceOwnerId,
          runId: verified.parentRunId,
          generation: 1,
          turnId: `turn_${verified.correlationId}`,
          toolCallId: `tcall_${key.slice(0, 16)}`,
          authorityRevision: authRev,
          expiresAt: Math.min(verified.deadlineAt, now + 60_000),
        });
        policyIssue = approvalPolicy.issue({
          botId: verified.targetBotId,
          hostId: targetDeviceId,
          runId: verified.parentRunId,
          callId: approvalRecord.toolCallId,
          operation: ACTION,
          operationDigest: opDigest,
          targetRevision: targetRev,
          authorityRevision: authRev,
        }, approvalModes.ASK);
      }

      const targetMeta = {
        namespace: READ_NAMESPACE,
        taskKey: key,
        requestId: verified.requestId,
        correlationId: verified.correlationId,
        requestDigest: verified.requestDigest,
        capabilitySummary: evidenceSummary(verified),
        effectFence: {
          committed: false,
          committedAt: null,
        },
        approval: approvalRecord ? {
          approvalId: approvalRecord.approvalId,
          status: 'pending',
          requestedAt: now,
          authorityRevision: approvalRecord.authorityRevision,
          expiresAt: approvalRecord.expiresAt,
        } : null,
        revokedAfterFence: false,
        receiptAnchor: null,
        describe: null,
        updatedAt: now,
      };

      const admission = board.accept({
        scopeRef: scopeRef(verified),
        logicalTarget: wire.command.logicalTarget,
        ownerNamespace: READ_NAMESPACE,
        kind: 'submit',
        idempotencyKey: verified.requestId,
        requestDigest: verified.requestDigest,
        planHash: wire.command.command.planHash,
        ownerKind: 'owner',
        expiresAt: verified.deadlineAt,
        taskInput: {
          id: targetTaskId,
          botId: verified.targetBotId,
          botName: verified.targetBotId,
          title: `只读委派执行 ${verified.targetBotId}`,
          instruction: ACTION,
          status: 'queued',
          delegationTarget: targetMeta,
        },
      });
      if (admission.status === 'conflict') {
        throw fail('IDEMPOTENCY_CONFLICT', 'Target TaskBoard admission conflict', 409);
      }
      const task = board.get(targetTaskId);

      if (needsApproval) {
        pendingApprovals.set(approvalRecord.approvalId, {
          approvalRecord,
          policyIssue,
          opDigest,
          verified,
          taskKey: key,
          targetRev: getTargetRevision(verified),
        });
        task.delegationTarget.receiptAnchor = buildPhase1TaskReceiptAnchor({
          spaceId: `${verified.accountId}:${verified.vaultId}`,
          taskId: task.id,
          runId: verified.parentRunId,
          status: 'queued',
          startedAt: now,
          approval: task.delegationTarget.approval,
        });
        board.save();
        return {
          ...projectTargetResult(task),
          ok: true,
          status: 'awaiting-approval',
          approvalId: approvalRecord.approvalId,
        };
      }

      return commitFenceAndExecute(task, verified);
    },
    decideTargetApproval(approvalId, decision = {}) {
      const currentAuthRev = Number.isSafeInteger(decision.currentAuthorityRevision)
        ? decision.currentAuthorityRevision
        : getTargetAuthorityRevision();
      const choice = decision.choice === 'allow' || decision.choice === 'allow-once' || decision.choice === 'approved' ? 'allow' : 'deny';
      const now = clock();

      if (!pendingApprovals.has(approvalId) && decidedApprovals.has(approvalId)) {
        const prev = decidedApprovals.get(approvalId);
        const dup = decideApproval(prev.record, {
          approvalId: prev.record.approvalId,
          scopeRef: prev.record.scopeRef,
          ownerRef: prev.record.ownerRef,
          runId: prev.record.runId,
          generation: prev.record.generation,
          turnId: prev.record.turnId,
          toolCallId: prev.record.toolCallId,
          choice,
          expectedRevision: decision.expectedRevision ?? prev.record.revision,
        }, { now, currentAuthorityRevision: currentAuthRev });
        const task = findTargetTaskByKey(prev.taskKey);
        return {
          ok: false,
          status: dup.status,
          code: 'APPROVAL_DUPLICATE_OR_STALE',
          effectAllowed: false,
          effectCommitted: Boolean(task?.delegationTarget?.effectFence?.committed),
          task,
        };
      }

      const entry = pendingApprovals.get(approvalId);
      if (!entry) throw fail('APPROVAL_NOT_FOUND', 'Unknown target delegated-read approval', 404);
      const { approvalRecord, policyIssue, verified, taskKey: key } = entry;
      const task = findTargetTaskByKey(key);
      if (!task) throw fail('TASK_NOT_FOUND', 'Target approval task not found', 404);

      const busDecision = decideApproval(approvalRecord, {
        approvalId: approvalRecord.approvalId,
        scopeRef: approvalRecord.scopeRef,
        ownerRef: approvalRecord.ownerRef,
        runId: approvalRecord.runId,
        generation: approvalRecord.generation,
        turnId: approvalRecord.turnId,
        toolCallId: approvalRecord.toolCallId,
        choice,
        expectedRevision: decision.expectedRevision ?? approvalRecord.revision,
      }, { now, currentAuthorityRevision: currentAuthRev });

      let policyOutcome = 'denied';
      let finalBusStatus = busDecision.status;
      let finalEffectAllowed = busDecision.effectAllowed;
      if (finalBusStatus === 'allowed') {
        const policyResult = approvalPolicy.decide({
          id: policyIssue.id,
          digest: policyIssue.digest,
          actor: { type: 'owner', id: decision.actorId || verified.sourceOwnerId },
          outcome: 'allow',
        });
        if (policyResult?.status !== 'approved') {
          policyOutcome = policyResult?.status || 'denied';
          finalBusStatus = 'stale';
          finalEffectAllowed = false;
        } else {
          policyOutcome = 'approved';
        }
      } else {
        try {
          approvalPolicy.decide({
            id: policyIssue.id,
            digest: policyIssue.digest,
            actor: { type: 'owner', id: decision.actorId || verified.sourceOwnerId },
            outcome: 'deny',
          });
        } catch {
          // ignore cleanup failures after bus rejection
        }
      }

      pendingApprovals.delete(approvalId);
      decidedApprovals.set(approvalId, { record: busDecision.record, taskKey: key });

      task.delegationTarget.approval = {
        ...task.delegationTarget.approval,
        status: finalBusStatus,
        decision: policyOutcome,
        decidedAt: now,
      };

      if (finalBusStatus !== 'allowed' || finalEffectAllowed !== true) {
        task.status = 'canceled';
        task.error = finalBusStatus === 'stale' ? 'APPROVAL_STALE'
          : finalBusStatus === 'expired' ? 'APPROVAL_EXPIRED'
          : 'APPROVAL_DENIED';
        task.endedAt = now;
        task.delegationTarget.updatedAt = now;
        task.delegationTarget.receiptAnchor = buildPhase1TaskReceiptAnchor({
          spaceId: `${verified.accountId}:${verified.vaultId}`,
          taskId: task.id,
          runId: verified.parentRunId,
          status: 'canceled',
          startedAt: task.createdAt || now,
          endedAt: now,
          approval: task.delegationTarget.approval,
        });
        board.save();
        return {
          ok: false,
          status: finalBusStatus,
          code: task.error,
          effectAllowed: false,
          effectCommitted: false,
          task,
        };
      }

      return commitFenceAndExecute(task, verified);
    },
    query(key, queryOptions = {}) {
      if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
        throw fail('INVALID_ARGUMENT', 'taskKey must be a 64-char hex digest', 400);
      }
      const task = findTargetTaskByKey(key);
      if (!task) {
        throw fail('NOT_FOUND', 'Delegated read record not found on target host', 404);
      }
      const cap = task.delegationTarget?.capabilitySummary;
      if (queryOptions.callerAccountId && cap?.accountId && queryOptions.callerAccountId !== cap.accountId) {
        throw fail('DELEGATION_SCOPE_DENIED', 'Cross-account query of delegated read record is forbidden', 403);
      }
      if (queryOptions.callerVaultId && cap?.vaultId && queryOptions.callerVaultId !== cap.vaultId) {
        throw fail('DELEGATION_SCOPE_DENIED', 'Cross-vault query of delegated read record is forbidden', 403);
      }
      return {
        ...projectTargetResult(task),
        reconciledReadOnly: true,
      };
    },
  };
}

module.exports = {
  createAuthorityOwner,
  createDelegatedReadSourceHost,
  createDelegatedReadTargetHost,
  buildPhase1TaskReceiptAnchor,
};
