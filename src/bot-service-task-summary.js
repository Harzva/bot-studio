'use strict';
const tasks = require('./tasks');
const { digest, canonicalJson } = require('./bot-service-contract');
const { admitOwnerTask } = require('./bot-service-task-admission');
const fail = code => Object.assign(new Error(code), { code });
const POLICY = 'read-only-synthesis/1';
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);

function factsFor(board, cohort, readDelivery) {
  return cohort.members.map(ref => {
    const task = board.get(ref.runId);
    if (!task || task.summary || task.acceptedCommand?.acceptedRunRef.runId !== ref.runId ||
        !['ownerKind', 'ownerRef', 'runId', 'generation'].every(key => task.acceptedCommand.acceptedRunRef[key] === ref[key])) throw fail('SUMMARY_MEMBER_CHANGED');
    const terminal = tasks.validTerminalEvidence(task), settled = tasks.isSettledTerminal(task);
    const delivery = readDelivery(task);
    if (settled && (!delivery || task.resultPending || typeof delivery.text !== 'string' ||
        !delivery.evidenceRef || !/^[a-f0-9]{64}$/.test(delivery.digest || ''))) throw fail('SUMMARY_DELIVERY_UNCONFIRMED');
    return { runRef: { ...structuredClone(ref), revision: task.revision || 0 }, title: task.title, botId: task.botId,
      state: settled ? terminal.state : 'unknown', evidenceRef: settled ? terminal.evidenceRef : null,
      delivery: settled ? { evidenceRef: delivery.evidenceRef, digest: delivery.digest, text: delivery.text.slice(0, 12000) } : null };
  });
}

// Invoked only by an explicit owner action. Completion events never call this.
// The original TaskBoard persists a closed cohort before the facade admission;
// no new scheduler or receipt store is introduced.
async function admitTaskSummary({ host, board, ownerStore, anchorTaskId, requestId, partial = false,
  caller, authorize, parentWindow, readDelivery, getSnapshot, prepare, timeoutMs = 120000 }) {
  if (!validId(anchorTaskId) || !validId(requestId) || typeof partial !== 'boolean') throw fail('SUMMARY_REQUEST_INVALID');
  ownerStore.assertCurrent();
  const selected = board.get(anchorTaskId);
  if (!selected?.acceptedCommand || !selected.conversationId || selected.summary) throw fail('SUMMARY_ANCHOR_INVALID');
  const scopeRef = selected.acceptedCommand.scopeRef;
  authorize(selected);
  const window = parentWindow(selected); // trusted original parent owner, never renderer timestamps
  if (!window || !Number.isFinite(window.opensAt) || !Number.isFinite(window.closesAt) ||
      window.closesAt <= window.opensAt) throw fail('SUMMARY_DISPATCH_WINDOW_OPEN');
  const cohortId = 'cohort_' + digest([scopeRef, selected.conversationId, selected.parentRunId || selected.runId]);
  let cohort = board.getCohort(cohortId);
  const checkEligibility = rows => {
    if (partial && rows.some(row => row.status === 'queued' || row.status === 'running' || row.cancelPending === true || board.live.has(row.id)))
      throw fail('COHORT_MEMBER_ACTIVE');
    if (!partial && rows.some(row => !tasks.isSettledTerminal(row))) throw fail('COHORT_MEMBERS_NOT_TERMINAL');
  };
  if (!cohort) {
    const members = board.tasks.filter(row => row.acceptedCommand?.scopeRef === scopeRef &&
      row.conversationId === selected.conversationId && !row.summary &&
      (selected.parentRunId ? row.parentRunId === selected.parentRunId : row.id === selected.id))
      .sort((a,b) => a.id.localeCompare(b.id));
    if (!members.length || members.length > 40) throw fail('SUMMARY_MEMBER_LIMIT');
    members.forEach(authorize);
    checkEligibility(members);
    // Fail before persisting a cohort for missing delivery or unready members.
    factsFor(board, { members: members.map(row => ({ ...row.acceptedCommand.acceptedRunRef, revision: row.revision || 0 })) }, readDelivery);
    const anchor = members[0];
    cohort = board.beginCohort({ cohortId, anchorTaskId: anchor.id, dispatchWindow: window,
      members: members.map(row => ({ ...row.acceptedCommand.acceptedRunRef, revision: row.revision || 0 })) }).cohort;
  }
  if (cohort.status === 'open') {
    const closed = board.closeCohort({ cohortId, expectedVersion: cohort.version });
    if (!closed.ok) throw fail(closed.code);
    cohort = closed.cohort;
  }
  // A repeated explicit request reads its frozen intent, even if delivery facts
  // changed later. Changed request IDs/policies cannot replace this cohort Run.
  const prior = cohort.summaryRunRef && board.get(cohort.summaryRunRef.runId);
  if (prior && (prior.summary?.summaryRequestId !== requestId || prior.summary.partial !== partial)) throw fail('SUMMARY_ALREADY_ADMITTED');
  if (!prior) checkEligibility(cohort.members.map(ref => board.get(ref.runId)).filter(Boolean));
  const snapshot = prior?.summary?.snapshot || factsFor(board, cohort, readDelivery);
  const memberDigest = prior?.summary?.memberDigest || tasks.cohortMemberDigest(board, cohort);
  const target = getSnapshot(selected);
  if (target.binding.executorId !== 'dsh' || target.binding.transport) throw fail('SUMMARY_PROFILE_UNSUPPORTED');
  const summary = { cohortId, summaryRequestId: requestId, expectedCohortVersion: cohort.version,
    expectedDispatchWindow: cohort.dispatchWindow, expectedMemberDigest: memberDigest,
    policyRevision: POLICY, snapshot, sourceTaskId: selected.id, parentWindow: window,
    authoritySnapshot: prior?.summary?.authoritySnapshot || { binding: target.binding,
      authorityRevision: target.authorityRevision, configurationDigest: target.configurationDigest },
    consent: { partial, ...(partial ? { factBarrier: {
      unknownMemberRunRefs: snapshot.filter(row => row.state === 'unknown').map(row => row.runRef),
      note: '用户明确请求部分总结；未知项保持未知，不解除占用或重放执行。' } } : {}) } };
  const intent = { task: { botId: target.bot.id }, summary };
  const check = () => {
    ownerStore.assertCurrent(); authorize(selected);
    cohort.members.forEach(ref => { const member = board.get(ref.runId); if (!member) throw fail('SUMMARY_MEMBER_CHANGED'); authorize(member); });
    if (canonicalJson(parentWindow(selected)) !== canonicalJson(window)) throw fail('SUMMARY_PARENT_CHANGED');
  };
  return admitOwnerTask({ host, board, ownerStore, scopeRef, caller, requestId, intent, timeoutMs,
    authorize: check, getSnapshot: () => getSnapshot(selected),
    prepare: () => {
      const task = prepare({ botId: target.bot.id, taskId: 'summary_' + digest([cohortId, requestId]), selected,
        prompt: '请仅依据以下冻结的工作结果作总结。未知、失败、取消必须分别说明；不得声称全部完成，不执行新工作。\n' + JSON.stringify(snapshot) });
      task.conversationId = selected.conversationId;
      return { ok: true, task };
    }, commitAdmission: input => {
      const result = board.admitSummary({ ...input, hostToken: tasks.HOST_ADMISSION_TOKEN,
        summary: { ...summary, authorization: summary.consent, summaryDigest: input.requestDigest } });
      if (result.status === 'rejected') throw fail(result.code);
      return result;
    } });
}

function assertSummaryProfile(task) {
  if (!task.summary || task.summary.policyRevision !== POLICY || !Array.isArray(task.summary.snapshot) ||
      task.executorKind !== 'api' || task.transport !== 'api' || task.apiExecution?.harness !== 'dsh' ||
      (task.apiExecution.mode || 'text') !== 'text' || task.attach?.length) throw fail('SUMMARY_PROFILE_INVALID');
  return true;
}

function rejectSummaryToolCalls(response) {
  // Normalized LLM replies are the only input. Reject before the DSH policy can
  // enqueue even a denied invocation, so all write/dispatch/MCP call counts stay zero.
  if (response?.tool_calls?.length || response?.toolCalls?.length || response?.function_call ||
      response?.choices?.some(choice => choice.message?.tool_calls?.length || choice.message?.function_call))
    throw fail('SUMMARY_TOOLS_FORBIDDEN');
  return response;
}
module.exports = { admitTaskSummary, assertSummaryProfile, rejectSummaryToolCalls, factsFor, POLICY };
