# Project async execution contract

Base: native-project-collaboration `6558b442bc04d9acbd90f19896a4714f168840bd`.
Reuse source: native-team-async-module `6ed60cc280045bab4180bc84dab622a54a037523`, repository MIT license retained. The coordinator/service/gate were copied from that fixed candidate and narrowly extended here. No main/preload/renderer/package/lock/UI baseline changes. Source tree A and original project tree N were not edited.

## Persistence and ownership

The coordinator uses the existing `workspace.repository` SQLite entities/history/operations and `workspace.transcripts`. `atomicOutboxVersion:1` adds entity CAS plus outbox intent/steps inside one existing `apply` transaction. Existing mutation digests without external operations are preserved. Existing creator validation and newer native workspace features remain intact. No second database or durable queue is introduced. Runtime admission is the reused process gate; its FIFO is only in-memory admission, not task truth.

New roots require a native `primaryProjectId`. `submitExisting` adopts an original native top-level `ready` WorkTask by `expectedRevision` CAS, retaining id, creator, goal, criteria, owner and project. It rejects imported tasks, children, other projects, a different leader, goal/criteria replacement, stale revisions, and any queued/running/unknown ordinary attempt. An already adopted matching request replays its root rather than resetting it. The first root mutation, plan Thread/Run, relations and outbox intent are one transaction. Member child WorkTasks inherit the project, and every plan/member/summary Run captures `projectRef`. Threads point at their business task. Attempt artifact roots are linked with `project_binds_root`.

The coordinator remains the business writer after adoption. Generic workspace start/update/delegate/cancelRun routes reject async roots/children/attempt threads instead of silently bypassing the coordinator. Do not update their status with ordinary `updateTask` or use ordinary Run acceptance as a substitute for coordinator acceptance.

## Host construction and commands

Construct exactly one `TeamAsyncService` for a workspace, with the existing `team.executionPolicy`, trusted API resolver, private artifact root and lifecycle callbacks. `authorizeProject({spaceId,projectId,action})` is synchronous and must return literal `true`; the default delegates only to native workspace Project visibility, so integrations with a stricter project ACL MUST supply their current trusted policy. Call `policyChanged()` on project/space/BOT policy changes. It aborts active/waiting drivers where authority is lost. Sources and grants are project-bound and checked at dispatch/read time. A Thread associated with another project cannot be selected. No private BOT memory/persona/tool catalog is copied into requests.

```js
await service.command({
  action: 'submitExisting', spaceId, projectId,
  taskId: originalLeadTask.id, expectedRevision: originalLeadTask.revision,
  requestId: stableUserOperationId,
  leaderBotId: originalNativeOwnerId,
  memberBotIds: [nativeDevId, nativeTestId],
  contextRefs: [] // explicit same-project sources only
});
```

This automatically calls the existing `advance`: plan -> up to two selected members -> exactly one leader summary. No human start of a leader/summary is needed. Existing restricted API executor support remains unchanged: unsupported native CLI/remote bindings fail explicitly; there is no fallback or provider credential conversion.

For a new work item use `action:'submit'` with `projectId`, goal and criteria, which creates one root. For supplementation/revision use the existing `amend` command with the root id, current revision and explicit context selection; do not resubmit an existing business task as a new root.

Read a result using the existing schema:

```js
await service.command({ action:'result', spaceId, projectId, rootId,
  runId: state.summaryRef.runId });
// {runId,text,origin,status,resultRef,artifacts,requestedModel,...}
```

Async result authority is `Run.asyncAttempt.resultRef` / root `asyncTeam.summaryRef`, with original transcript digest verification. It is not the ordinary Run `outputMessageId` contract. A project adapter must route async results through this service and preserve this schema. A successful summary leaves the root `awaiting_review`. Explicit full acceptance uses:

```js
await service.command({ action:'accept', spaceId, projectId, rootId,
  requestId: stableAcceptanceOperationId,
  expected: { taskRevision: state.taskRevision, generation: state.generation,
    summaryDigest: state.summaryRef.digest, criteriaSatisfied: true } });
```

Partial acknowledgement retains `acknowledgePartial`; it does not complete, wake, or spend budget. Unknown/blocked batches cannot be accepted as complete. The existing cancel/takeover/generation fences and late-result archive behavior remain.

## Shared gate hookup for the parent

`src/bot-runtime-gate.js` exports one `sharedBotRuntimeGate`, `keyForWorkspaceBot`, and `workspaceBotIdentity`. Use this exact module singleton; do not vendor another gate. Mapping accepts trusted resolved `{spaceId,botRef}` or `{spaceId,botId}`. The latter reproduces `UnifiedWorkspaceService.botReference` and is tested equal to the former. It intentionally excludes project/task/thread, so the same space/BOT serializes across projects. Different spaces have distinct keys.

```js
sharedBotRuntimeGate.runForWorkspaceBot(
  {spaceId, botRef: workspace.botReference(spaceId, nativeBotId)},
  () => executeWholeResolvedTurn(),
  {signal, ownerId: runId}
);
```

The async coordinator acquires that same resource for each whole attempt and releases the leader while members run. The org executor now uses the same mapping after current scope resolution; private conversations without a space retain the prior route. Parent main must wrap Unified/native project execution and same-space BOT chat at the real resolved execution boundary. Avoid acquiring the same gate twice with different owner ids. Nested calls belonging to the same admitted execution inherit its lease. `llm.js` is unchanged: existing independent resident task concurrency is preserved. This patch alone does not claim whole-app admission until parent entry points are connected.

## Recovery and validation evidence

Restore by opening the same native SQLite/transcript home, constructing the service and calling `restore(trustedSpaceIds)`. All roots recover before admission. Dispatched uncertain attempts are parked without model replay. An authorized never-dispatched prepared attempt can still be admitted under the original coordinator policy; an unknown dispatched outcome cannot be washed by a new generation.

`node --test test/project-async-contract.test.js`: 9 real native SQLite/transcript + loopback HTTP contract tests cover existing-root counts and creator identity; two-member automatic report/summary and explicit acceptance; new-root/artifact project links; duplicate/recovery without redispatch; known failure and unknown member handling; queued project revocation; wrong project/leader/revision/context; unresolved ordinary attempts; fixed gate identity and space separation.

Native workspace-store/service/org-executor regression tests passed (71 tests). Existing `task-instances.test.js` passed 10/10, including independent in-flight same-resident Pi and DSH tasks and cancellation isolation. The clean worktree initially lacked dependencies: bare run could not resolve `@openbot/bot-agent-runtime`; NODE_PATH alone did not satisfy Pi's ESM imports (two fixture timeouts). A local ignored symlink to N's existing node_modules fixed module resolution; no package/lock/dependency installation was performed. These setup failures were not concurrency regressions.

The tests use a deterministic loopback HTTP model, not an actual external provider. They do not establish desktop/UI/main wiring, installation, or production behavior. Earlier separate SIGKILL receipts cover the ordinary Unified route and earlier A async candidate; this new combined project-adoption patch has normal reopen/metadata-recovery coverage, not a new SIGKILL proof. Do not label those older receipts as acceptance of this new combination.

Final focused rerun after generic delegate/cancel guards: `node --test test/project-async-contract.test.js test/unified-workspace-service.test.js` passed 41/41. `git diff --check` passed.
