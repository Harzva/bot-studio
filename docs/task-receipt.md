# TaskReceipt v0

TaskReceipt is an immutable evidence index for one `WorkTask` in one Space. It
records what the workspace store can prove about a task at a point in time, and
it never turns that record into completion, authorization, or a retry.

This document covers the protocol, store, service, and renderer contract. The
task-page strip is implemented in `renderer/openbot-unified-workspace.js` and
`.css`, and is exercised by the real Electron e2e suite. Updating the shared UI
baseline and shipping a packaged build remain separate release gates.

## Versions

| Constant | Value | Owner |
| --- | --- | --- |
| `RECEIPT_PROTOCOL_VERSION` | `openbot.task-receipt/1` | anchor shape, scope, digest semantics |
| `RECEIPT_PROJECTION_VERSION` | `task-receipt-projection/1` | projection body and coverage algorithm |
| `RECEIPT_ACTION` | `task_receipt_anchored` | ActivityEvent action |
| `RECEIPT_EVIDENCE_KIND` | `task-receipt-anchor` | activity evidence kind |

`v0` supports exactly one `WorkTask` in one Space. A project-level or
bot-level aggregate changes `objectRef`, `taskRef`, and `scope`; that is an
incompatible change and MUST bump `RECEIPT_PROTOCOL_VERSION`. Reusing the
digest and coverage semantics is fine; reusing the same anchor schema version
is not.

Changing any field that enters `evidenceSetDigest` or `projectionDigest` MUST
bump `RECEIPT_PROJECTION_VERSION`. A changed anchor schema, action, evidence
kind, or scope rule MUST bump `RECEIPT_PROTOCOL_VERSION`.

## Anchor

Stored as an immutable `ActivityEvent`. The caller supplies only these fields;
the store adds `type`, `schemaVersion`, `spaceId`, `actorRef`, `observedAt`,
`revision`, `createdAt`, `updatedAt`, `archivedAt`, and `deletedAt`.

```js
{
  id: "receipt_<32 lowercase hex>",
  action: "task_receipt_anchored",
  objectRef: { type: "WorkTask", id: "<taskId>" },
  taskRef: { type: "WorkTask", id: "<taskId>" },
  runRef: null,
  evidence: {
    kind: "task-receipt-anchor",
    protocolVersion: "openbot.task-receipt/1",
    projectionVersion: "task-receipt-projection/1",
    receiptId: "receipt_<32 lowercase hex>",
    scope: "task",
    trigger: "run_settled" | "task_completed" | "owner_requested",
    watermark: {
      spaceRevision,
      taskRevision,
      asOf,
      runSetDigest,
      evidenceSetDigest
    },
    coverage: { /* all 13 domains */ },
    unknownDomains: [{ domain, reason }],
    counts: { runs, contextSnapshots, fileReads, fileWrites, approvals,
      completions, activities, proposals: null, externalEffects: null },
    overallCoverage,
    authorizationRef: null,
    projectionDigest
  },
  occurredAt: "<optional canonical ISO>"
}
```

Rules enforced by `validateTaskReceiptAnchor()` before the store injects its own
fields:

- Strict allowlist at the event, `evidence`, `watermark`, `coverage`, `counts`,
  and `unknownDomains[]` levels. Unknown fields are rejected, not ignored.
- `id === evidence.receiptId`. A store write also re-derives the id from the
  Space, task id, versions, and the carried `evidenceSetDigest`.
- `objectRef` and `taskRef` must be the same `WorkTask`; `runRef` is absent or
  `null`.
- `authorizationRef` is `null` in v0. Free-form JSON cannot impersonate a grant.
- `counts.proposals` and `counts.externalEffects` are `null`, never `0`.
- `unknownDomains` has at most 16 entries, is deduplicated, and is sorted by
  `domain` in ascending code-unit order.
- All digests are 64 lowercase hex characters. `asOf` and `occurredAt` are
  canonical ISO strings (`new Date(value).toISOString() === value`).

Receipt identity:

```js
receiptId = "receipt_" + sha256(canonical({
  schema: "openbot.task-receipt.id/1",
  spaceId, taskId, protocolVersion, projectionVersion, evidenceSetDigest
})).slice(0, 32)
```

The store verifies that the id matches the digest the caller carried. It does
not recompute the real evidence set; that is the service's job before sealing
and the projector's job when reading. A caller that bypasses the service with a
wrong digest gets an anchor that reads back as `stale` or `mismatch`, never as
`sealed`.

Writing an anchor MUST NOT change `Task.revision`, any existing relation,
snapshot, activity, or the current evidence digest. Only the Space revision
advances, because a new ActivityEvent was appended.

## Evidence set preimage

All digests use complete, scope-visible store metadata, independent of the file
worker's online state and independent of display truncation.

`evidenceSetDigest` covers:

```js
{
  schema: "openbot.task-receipt.evidence/1",
  task: {
    id, revision, status, goalDigest, acceptanceCriteriaDigest,
    ownerBotRef, primaryProjectId, parentWorkTaskId,
    creatorDigest, delegationContextDigest
  },
  runs: [runSetInput...],                       // sorted by id
  contextSnapshots: [{ id, revision, runId, completeness, itemDigest }],
  relations: [{ id, revision, predicate, subjectRef, objectRef, validFrom,
    endedAt, evidenceKind, endEvidenceDigest }],
  activities: [{ id, revision, action, objectRef, taskRef, runRef,
    occurredAt, evidenceDigest }],
  completions: [{ activityId, runId, messageId, operationId, outputDigest }]
}
```

`runSetDigest` is a diagnostic digest over the sorted run inputs only:

```js
{
  id, revision, status, outcomeUnknown, outputStatus, outputMessageId,
  outputErrorCode, errorCode, returnStatus, asyncAttemptId,
  archivedAt, deletedAt, taskRef, threadId, executorBotRef, rootId, projectRef
}
```

Collection rules:

- Runs are the task's Runs, including archived ones.
- Relations are the task's direct relations plus every Run's relations with
  `includeEnded: true`, deduplicated by relation id. Task relations alone miss
  Run-to-FileRef edges.
- ContextSnapshots are those whose `runId` belongs to the task's Runs.
- Activities are the task's direct activities plus each Run's activities,
  deduplicated by id. Run-only activities are not assumed to carry `taskRef`.
- Every activity with `action === "task_receipt_anchored"` is excluded from the
  preimage, counts, coverage, and projection digest. Adding an anchor therefore
  cannot change the digest that identifies it.
- A completion confirmation is indexed from the
  `task_completion_confirmed` activity. When the run's confirmed
  thread-execution operation exposes an `outputDigest`, it is included; a
  missing receipt leaves `operationId`/`outputDigest` as `null` rather than
  re-running completion verification.

Every sub-object uses a versioned domain separator and writes absent values as
`null` instead of omitting keys. Identifier ordering is UTF-16 code-unit order,
not locale collation, so the same store produces the same digest regardless of
the host's `LANG`/ICU locale.

## Projection

`detail({ ref: { type: "WorkTask", id } })` adds `taskReceipt`:

```js
{
  state: "unsealed" | "sealed" | "stale" | "mismatch",
  stateReason,
  sealed: null | {
    receiptId, trigger, sealedAt, watermark,
    overallCoverage, coverage, unknownDomains, counts,
    authorizationRef, projectionDigest
  },
  current: {
    watermark: { spaceRevision, taskRevision, asOf, runSetDigest, evidenceSetDigest },
    overallCoverage, coverage, unknownDomains, counts,
    runs: [{
      runRef, createdRevision, revision, status, outcomeUnknown,
      outputStatus, outputMessageId, outputErrorCode, errorCode, returnStatus,
      asyncAttemptId, contextSnapshots, fileReads, fileWrites,
      approvals, completions, truncated: { ... }
    }],
    limits: { maxRuns, maxRelationsPerRun, maxActivities, truncated },
    digestVerification: { runSet, evidenceSet, projection } // "match" | "changed"
  }
}
```

`sealed` only contains what the anchor actually stored. It never gains the
current Run groups. `current` is always the freshly derived evidence, even when
the state is `stale`, so the UI can show both without relabelling old evidence.

`projectionDigest` covers only stable projection data:

```js
{
  schema: "openbot.task-receipt.projection/1",
  protocolVersion, projectionVersion, taskRef, evidenceSetDigest,
  overallCoverage, coverage, unknownDomains, counts,
  runProjectionDigests: [{ runRef, digest }]
}
```

It excludes `state`, `stateReason`, `asOf`, `sealedAt`, `receiptId`, `trigger`,
`limits`, `spaceRevision`, and any UI copy. `runProjectionDigests` hash each
Run's stable group: Run fields, ContextSnapshot refs, file read/write relations,
approvals, and completions.

Display limits default to 50 Runs, 50 relations per Run, and 100 activities.
They truncate `current.runs` only. `evidenceSetDigest` and `runSetDigest` are
computed from the full sets first, so the 51st Run still makes a receipt
`stale`.

The projection is computed synchronously after `detail()`'s last await, from
the same authoritative store read. Two reads with unchanged evidence MUST be
byte-identical.

## Coverage

Thirteen domains: `authorization`, `context`, `runs`, `file_reads`,
`file_writes`, `approvals`, `proposals`, `external_effects`, `network`,
`process`, `credentials`, `delegation`, `external_api`.

With no Runs:

- A non-completed task: every domain is `not_applicable`,
  `overallCoverage = not_applicable`, `unknownDomains = []`.
- A `completed` task without a done Run: `runs = missing`,
  `overallCoverage = missing`.

With Runs:

| Domain | `observed` | `partial` | `missing` | `unknown` |
| --- | --- | --- | --- | --- |
| `runs` | all terminal and not `outcomeUnknown` | still running/waiting or `outcomeUnknown` | completed with no done Run | — |
| `context` | every Run has a snapshot | some Runs have a snapshot | — | no snapshots |
| `file_reads` / `file_writes` | at least one relation | an ended relation exists | — | no relation |
| `approvals` | every `approvalId` has `pending` and `resolved` with one decision | pending, unpaired, or conflicting decisions | — | no approval events |
| `authorization` | — | — | — | always, `NO_TYPED_GRANT_V0` |
| `proposals` | — | — | — | always, `NOT_IN_SCOPE_V0` |
| `external_effects` | — | — | — | always, `NO_TYPED_EVIDENCE_V0` |
| extended domains | — | — | — | always, `NO_TYPED_EVIDENCE_V0` |

Overall coverage priority:

1. Completed but no done Run -> `missing`.
2. No Runs and not completed -> `not_applicable`.
3. Runs exist and any domain is `partial`, `missing`, or `unknown` -> `partial`.
   A running Run is itself evidence, so missing observations cannot turn the
   overall result into `unknown`.
4. Every domain is `observed` or `not_applicable` -> `observed`.

Because v0 always leaves authorization, proposals, external effects, and the
five extended domains unknown, a normal receipt is at most `partial`. The UI
must never display "complete evidence", "secure", "authorized", or a safety
check for a receipt.

Zero relations or zero approval events mean `unknown`, never "zero times
occurred".

## State machine

Latest anchor selection: highest store `revision`; tie broken by
`occurredAt` descending, then `id` descending. Older anchors are read-only
history and never decide the current state.

Evaluation order:

1. No anchor -> `unsealed` / `no_anchor`.
2. Unsupported `protocolVersion` -> `mismatch` / `unsupported_protocol_version`.
3. Different `projectionVersion` -> `stale` / `projection_version_changed`.
4. Different current `evidenceSetDigest` -> `stale` / `evidence_changed`.
5. Same evidence but different `runSetDigest` -> `mismatch` /
   `run_set_inconsistent`.
6. Same evidence and run set but different `projectionDigest` -> `mismatch` /
   `projection_changed`.
7. Otherwise -> `sealed` / `verified`.

`spaceRevision` is recorded but never compared: writing the anchor itself
advances the Space revision. `asOf`, `state`, and `sealedAt` do not enter the
projection digest.

## Service commands

`unifiedWorkspaceCommand({ action: "sealTaskReceipt", taskId,
expectedEvidenceSetDigest, expectedTaskRevision?, trigger?, operationId })`

`expectedEvidenceSetDigest` is required for an owner seal and must be copied
from the current `detail.taskReceipt.current.watermark.evidenceSetDigest`. If it
no longer matches, the command returns `UW_RECEIPT_STALE` and writes nothing.
`trigger` defaults to `owner_requested`; an owner seal may not claim another
trigger.

Execution order:

1. If `operationId` already has a result, return its saved anchor. The result is
   checked against the task, trigger, expected digest, and expected task
   revision. The presence and value of `expectedTaskRevision` are both part of
   the stored request identity, so first providing it and then omitting it (or
   the reverse) is `OPERATION_CONFLICT`. A different payload returns
   `OPERATION_CONFLICT`. This check runs before any digest recomputation, so a
   replay after new evidence still returns the first anchor.
2. If `expectedTaskRevision` is supplied and no longer matches, return
   `UW_RECEIPT_STALE`.
3. Rebuild the full evidence set. A digest mismatch returns `UW_RECEIPT_STALE`.
4. Derive `receiptId`. An existing anchor with the same id and the same
   `projectionDigest` is returned as `duplicate: true`. The same id with a
   different projection digest returns `UW_RECEIPT_CONFLICT`.
5. Write the anchor with the caller's `operationId`, then return it.

The command is synchronous. It returns the anchor, `duplicate`, and `replayed`;
the UI must re-read `detail()` before claiming `sealed`.

## Automatic sealing

- Run settlement: written in the run tail before `wakeContinuation()`, with
  trigger `run_settled`. The next continuation Run therefore starts after this
  anchor and only makes it `stale`.
- Task completion: written after the completion transaction commits, with
  trigger `task_completed`.
- Automatic sealing does not depend on `onRunSettled`; the host callback keeps
  its existing meaning and is no longer responsible for receipts.

Automatic seals are **at-most-once**. A failure is swallowed, does not retry,
does not backfill, and does not write a second status field. The visible result
is `unsealed` or an older anchor turning `stale`. The automatic operation id is
stable:

```js
"receipt-auto-" + sha256(canonical({
  schema: "openbot.task-receipt.auto-operation/1",
  spaceId, taskId, trigger, runId, evidenceSetDigest, projectionVersion
})).slice(0, 40)
```

A different evidence set produces a different operation id. Repeating the same
evidence set is a no-op.

## Idempotency boundary

The store enforces idempotency per `(spaceId, operationId)` and transactionally
rolls back a rejected anchor. Receipt de-duplication is per
`(spaceId, taskId, protocolVersion, projectionVersion, evidenceSetDigest)`.

This is a **single-process** guarantee: it relies on one workspace service
owning the SQLite connection and on the store's existing operation and
immutability rules. It does not add a distributed lock, multi-writer lease, or
cross-device coordination. Do not share a workspace file between concurrent
writers and expect anchor de-duplication to hold.

## Non-goals

- No new database table, entity type, or migration.
- No typed grant, ProjectWatch snapshot, or `authorizationRef` value in v0.
- No evidence collection for network, process, credentials, delegation, or
  external APIs.
- No previous-receipt chain, fork detection, or signature.
- No completion, authorization, retry, resume, or external side effect.
- No copying of file paths, transcript text, ContextSnapshot bodies, or tool
  output into the anchor or projection.
- No project-level or bot-level aggregation.
- No new IPC or preload surface, packaging change, or shared UI baseline update.
  Renderer changes are limited to the task receipt strip and its local styles.

## Verification

```sh
TMPDIR=/Volumes/T7/Builds/openbot-task-receipt-20261108/tmp \
  node --test test/unified-task-receipt-protocol.test.js \
  test/unified-workspace-task-receipt.test.js

TMPDIR=/Volumes/T7/Builds/openbot-task-receipt-20261108/tmp \
  npm run test:unified-workspace

TMPDIR=/Volumes/T7/Builds/openbot-task-receipt-20261108/tmp \
OPENBOT_UNIFIED_UI_EVIDENCE=/Volumes/T7/Builds/openbot-task-receipt-20261108/ui-evidence-r4 \
  node test/unified-workspace-ui.e2e.js
```

The protocol tests cover the allowlists, derived identity, digest order
independence, anchor exclusion, display truncation, coverage matrix, and state
ordering. The store/service tests cover immutable writes, replay, stale and
conflict handling, automatic sealing order, task-completion sealing, and
non-blocking failures. The current tree passes 49/49 targeted tests and 462/462
in the full `test:unified-workspace` group. The Electron e2e suite passes 20
checks including `RCPT01` through `RCPT07`, with no page errors, no external
requests, and a stable source fingerprint.
