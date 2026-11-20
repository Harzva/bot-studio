'use strict';

const { sha } = require('./unified-provenance');
const { normalizeUsage, summarizeRunUsage } = require('./usage-accounting');

const TASK_STATES = ['draft', 'ready', 'running', 'waiting_input', 'awaiting_review', 'completed', 'failed', 'canceled'];
const RUN_STATES = ['queued', 'running', 'waiting_input', 'waiting_approval', 'done', 'failed', 'canceled', 'interrupted', 'needs_review'];
const FINISHED_RUN_STATES = new Set(['done', 'failed', 'canceled', 'interrupted']);
const NATIVE_TRANSPORTS = new Set(['appserver', 'acp', 'cli']);
const MODEL_SOURCES = new Set(['provider-response', 'acp-session-state']);
const emptyCounts = statuses => Object.fromEntries([...statuses, 'unknown'].map(status => [status, 0]));
const array = value => Array.isArray(value) ? value : [];
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
const id = value => typeof value === 'string' && /^[a-z0-9][-a-z0-9_.:@+\/]{0,255}$/i.test(value) ? value : null;
const ref = (value, type) => value?.type === type ? id(value.id) : null;
const live = row => row && id(row.id) && !row.deletedAt && !row.archivedAt;
const ordered = values => [...values].sort();
const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const byId = (rows, accept = live) => new Map(array(rows).filter(accept).map(row => [row.id, row]));
const relationKey = (from, to) => JSON.stringify([from, to]);
const bucket = (rows, key, create) => {
  if (!rows.has(key)) rows.set(key, create());
  return rows.get(key);
};

function scopedPairs(relations, predicate, source, target) {
  return new Set(relations.filter(row => row.predicate === predicate && row.subjectRef?.type === source && row.objectRef?.type === target)
    .map(row => relationKey(row.subjectRef.id, row.objectRef.id)));
}

function originOf(thread, root) {
  if (!root) return null;
  const native = thread.nativeContinuation;
  if (native?.selectionEvidence?.kind === 'explicit-owner-selection' && ['resume', 'fork'].includes(native.mode) &&
      native.cwd === root.canonicalPath && id(native.sourceId) && id(native.sourceThreadId) && id(native.nativeThreadId)) {
    return { mode: native.mode, adapterId: native.adapterId === 'kimi' ? 'kimi' : 'codex', sourceId: native.sourceId, sourceSessionId: native.nativeThreadId };
  }
  const source = thread.creationRequest?.historySource;
  const handoff = thread.historyHandoff;
  if (handoff?.status !== 'ready' || handoff.selectionEvidence?.kind !== 'explicit-owner-selection' ||
      source?.locatorRevision !== root.locatorRevision || handoff.sourceSnapshotRef?.threadId !== thread.id ||
      !id(source?.sourceRuntime) || !id(source?.sourceStoreRef) || !id(source?.sourceConversationId) ||
      source.sourceRuntime !== handoff.sourceRuntime || source.sourceStoreRef !== handoff.sourceStoreRef ||
      source.sourceConversationId !== handoff.sourceConversationId) return null;
  return { mode: 'excerpt', adapterId: source.sourceRuntime, sourceId: source.sourceStoreRef, sourceSessionId: source.sourceConversationId };
}

function knownSession(run, link, origin) {
  if (!link || !id(link.nativeSessionId) || link.threadId !== run.threadId || link.adapterId !== run.adapterId ||
      link.hostId !== run.hostId || link.nativeSessionId !== run.nativeSessionId || !id(link.evidence?.kind)) return null;
  // A raw provider ID is not globally unique. Prefer an exact verified source,
  // then a host-supplied account scope, then the stored environment or link.
  const exactSource = origin?.mode === 'resume' && origin.adapterId === run.adapterId && origin.sourceSessionId === link.nativeSessionId;
  const scope = exactSource ? origin.sourceId : id(link.sessionScopeId) || id(link.nativeEnvironmentIdentity) || link.id;
  return { id: 'session_' + sha([run.hostId, run.adapterId, scope, link.nativeSessionId]),
    linkId: link.id, nativeSessionId: link.nativeSessionId, evidence: link.evidence.kind };
}

function nativeLinkIndex(rows) {
  const links = new Map(), disputed = new Set();
  for (const row of array(rows).filter(live)) {
    const previous = links.get(row.id);
    const identity = value => [value.threadId, value.hostId, value.adapterId, value.nativeSessionId,
      value.sessionScopeId, value.nativeEnvironmentIdentity, value.evidence?.kind];
    if (!previous) links.set(row.id, row);
    else if (sha(identity(previous)) !== sha(identity(row))) disputed.add(row.id);
  }
  for (const key of disputed) links.delete(key);
  return links;
}

function harnessFor(run) {
  if (id(run.harnessId)) return run.harnessId;
  const transport = run.capabilities?.transport;
  if (!id(run.adapterId) || run.adapterId === 'unknown') return null;
  if (NATIVE_TRANSPORTS.has(transport)) return 'agent:' + run.adapterId;
  if (transport === 'api' || ['dsh', 'pi', 'legacy'].includes(run.adapterId) && transport == null) return run.adapterId;
  return null;
}

function executionOf(run, session) {
  const model = run.modelEvidence;
  const evidence = MODEL_SOURCES.has(model?.evidence?.kind) && model.adapterId === run.adapterId && label(model.reported) ? model.evidence.kind : null;
  const reportedModel = evidence === 'provider-response' ? model.reported : null;
  const observedSessionModel = evidence === 'acp-session-state' && session && model.evidence.nativeSessionId === session.nativeSessionId ? model.reported : null;
  return {
    requestedModel: label(run.requestedModel), resolvedModel: label(run.resolvedModel), reportedModel, observedSessionModel,
    modelEvidence: reportedModel || observedSessionModel ? evidence : null,
  };
}

function runObservation(run) {
  // The service can read durable outbox steps. A committed result is another
  // positive proof; queued/running state or a selected executor is insufficient.
  if (run.dispatchStatus === 'confirmed') return 'confirmed';
  if (run.outputStatus === 'committed' && run.status === 'done') return run.dispatchStatus === 'not-sent' ? 'unknown' : 'confirmed';
  return run.dispatchStatus === 'not-sent' ? 'not-sent' : 'unknown';
}

function contributionCounts(rows) {
  const acceptedTasks = new Set(), files = new Set();
  let dispatchedRuns = 0, finishedRuns = 0, successfulRuns = 0, returnedOutputCount = 0;
  for (const run of rows) {
    if (run.observation !== 'confirmed') continue;
    dispatchedRuns++;
    if (FINISHED_RUN_STATES.has(run.status)) finishedRuns++;
    if (run.status === 'done') successfulRuns++;
    if (run.contribution.acceptanceEvidenceId) acceptedTasks.add(run.taskId);
    if (run.contribution.returnEvidenceId) returnedOutputCount++;
    for (const fileId of run.contribution.linkedDeliverableIds) files.add(fileId);
  }
  return { dispatchedRuns, finishedRuns, successfulRuns, acceptedTaskCount: acceptedTasks.size, returnedOutputCount, linkedDeliverableCount: files.size };
}

function fillActivity(rows) {
  const projectIds = new Set(), sessionIds = new Set(), botIds = new Set();
  for (const fact of rows) {
    if (fact.projectId) projectIds.add(fact.projectId);
    if (fact.nativeSession) sessionIds.add(fact.nativeSession.id);
    if (fact.botId) botIds.add(fact.botId);
  }
  return { runCount: rows.length, projectIds: ordered(projectIds), nativeSessionCount: sessionIds.size,
    botIds: ordered(botIds), contribution: contributionCounts(rows) };
}

function projectExecutionPanorama({ bots, projects, tasks, threads, roots, runs, nativeLinks, relations, activities, files, sessionMetrics } = {}) {
  const botRows = byId(bots, row => live(row) && !row.executionThreadId && !row.id.startsWith('threadexec_'));
  const projectRows = byId(projects), rootRows = byId(roots, row => live(row) && !row.revokedAt && row.status === 'online');
  const allRelations = array(relations).filter(row => row && !row.deletedAt && !row.archivedAt && !row.endedAt);
  const projectRoots = scopedPairs(allRelations, 'project_binds_root', 'Project', 'RootBinding');
  const taskProjects = scopedPairs(allRelations, 'task_in_project', 'WorkTask', 'Project');
  const taskThreads = scopedPairs(allRelations, 'task_uses_thread', 'WorkTask', 'Thread');
  const participantThreads = scopedPairs(allRelations, 'bot_participates_thread', 'BotInstanceRef', 'Thread');
  const taskRows = byId(tasks);
  const linkRows = nativeLinkIndex(nativeLinks);
  const fileRows = byId(files, row => live(row) && rootRows.has(row.rootId));
  const relationById = byId(allRelations);
  const activityByRun = new Map(), deliverablesByRun = new Map();
  for (const event of array(activities)) {
    const runId = ref(event?.runRef, 'Run');
    if (id(event?.id) && runId) bucket(activityByRun, runId, () => []).push(event);
  }
  for (const relation of allRelations) {
    if (relation.predicate !== 'file_produced_by_task' || relation.evidence?.kind !== 'manual_attestation' || !id(relation.evidence.runId)) continue;
    bucket(deliverablesByRun, relation.evidence.runId, () => []).push(relation);
  }
  const projectReports = new Map([...projectRows.values()].map(row => [row.id, {
    id: row.id, name: label(row.name), rootIds: [], bots: [], taskProgress: emptyCounts(TASK_STATES), tasks: [], sessions: [], runs: [], runProgress: emptyCounts(RUN_STATES),
  }]));
  const botReports = new Map([...botRows.values()].map(row => [row.id, {
    id: row.id, name: label(row.name), configuredHarnessId: id(row.configuredHarnessId), configuredModel: label(row.configuredModel),
    projects: [], taskIds: [], threadIds: [], runIds: [],
  }]));
  for (const relation of allRelations) {
    if (relation.predicate === 'project_binds_root') {
      const project = projectReports.get(ref(relation.subjectRef, 'Project'));
      const rootId = ref(relation.objectRef, 'RootBinding');
      if (project && rootRows.has(rootId)) project.rootIds.push(rootId);
    }
    const role = relation.predicate === 'bot_owns_project' ? 'owner' : relation.predicate === 'bot_participates_project' ? 'participant' : null;
    if (!role) continue;
    const bot = botReports.get(ref(relation.subjectRef, 'BotInstanceRef'));
    const project = projectReports.get(ref(relation.objectRef, 'Project'));
    if (bot && project) {
      bot.projects.push({ projectId: project.id, role });
      project.bots.push({ botId: bot.id, role });
    }
  }

  const taskProject = task => projectRows.has(task?.primaryProjectId) && taskProjects.has(relationKey(task.id, task.primaryProjectId)) ? task.primaryProjectId : null;
  for (const task of taskRows.values()) {
    const project = projectReports.get(taskProject(task));
    if (!project) continue;
    const status = TASK_STATES.includes(task.status) ? task.status : 'unknown';
    const owner = botReports.get(ref(task.ownerBotRef, 'BotInstanceRef'));
    project.taskProgress[status]++;
    project.tasks.push({ id: task.id, status, ownerBotId: owner?.id ?? null, updatedAt: timestamp(task.updatedAt) });
    if (owner) owner.taskIds.push(task.id);
  }

  const sessionRows = new Map();
  for (const thread of byId(threads).values()) {
    const task = taskRows.get(thread.primaryTaskId);
    const projectId = thread.primaryProjectId || (task && taskThreads.has(relationKey(task.id, thread.id)) ? taskProject(task) : null);
    const root = rootRows.get(thread.rootId);
    if (projectId && !projectRows.has(projectId) || thread.rootId && (!root || projectId && !projectRoots.has(relationKey(projectId, root.id)))) continue;
    const origin = originOf(thread, root);
    const session = { threadId: thread.id, projectId, rootId: root?.id ?? null, origin };
    sessionRows.set(thread.id, { session, thread });
    if (projectId) projectReports.get(projectId).sessions.push(session);
    const owner = ref(thread.botRef, 'BotInstanceRef');
    if (botReports.has(owner)) botReports.get(owner).threadIds.push(thread.id);
  }
  for (const relation of allRelations) {
    if (relation.predicate !== 'bot_participates_thread') continue;
    const bot = botReports.get(ref(relation.subjectRef, 'BotInstanceRef'));
    const linked = sessionRows.get(ref(relation.objectRef, 'Thread'));
    if (!bot || !linked) continue;
    const evidence = relation.evidence;
    if (evidence?.kind === 'profile-project-association') {
      const root = rootRows.get(linked.session.rootId);
      if (!linked.session.origin || evidence.projectId !== linked.session.projectId || evidence.rootId !== root?.id ||
          evidence.locatorRevision !== root?.locatorRevision) continue;
      const grant = relationById.get(evidence.projectRelationId);
      if (!['bot_owns_project', 'bot_participates_project'].includes(grant?.predicate) ||
          ref(grant.subjectRef, 'BotInstanceRef') !== bot.id || ref(grant.objectRef, 'Project') !== evidence.projectId) continue;
    }
    bot.threadIds.push(linked.thread.id);
  }

  const receipts = new Map();
  let withheldRuns = 0;
  for (const run of array(runs)) {
    if (!run || !id(run.id) || run.deletedAt) continue;
    const linked = sessionRows.get(run.threadId);
    // Immutable dispatch provenance owns the project. Reassigning a task later
    // must not move its previous Run to the new project.
    const projectId = ref(run.projectRef, 'Project');
    const root = rootRows.get(run.rootId);
    if (!linked || (run.projectRef != null && (!projectId || !projectRows.has(projectId))) ||
        run.rootId && (!root || projectId && !projectRoots.has(relationKey(projectId, root.id)))) { withheldRuns++; continue; }
    const { thread, session } = linked;
    const runOwner = ref(run.managingBotRef, 'BotInstanceRef') || ref(run.executorBotRef, 'BotInstanceRef');
    const directParticipant = ref(thread.participatingBotRef, 'BotInstanceRef');
    const isDirect = run.directDelegation === true && thread.directDelegation === true && runOwner === ref(thread.botRef, 'BotInstanceRef') &&
      participantThreads.has(relationKey(directParticipant, thread.id));
    const owner = isDirect ? directParticipant : runOwner;
    if (runOwner && !runOwner.startsWith('threadexec_') && !botRows.has(runOwner) || isDirect && !botRows.has(owner)) { withheldRuns++; continue; }
    const nativeSession = knownSession(run, linkRows.get(run.nativeSessionLinkId), session.origin);
    const taskId = ref(run.taskRef, 'WorkTask');
    const task = taskRows.get(taskId);
    const visibleTask = task && taskProject(task) === projectId;
    const fact = { id: run.id, projectId, threadId: thread.id, rootId: root?.id ?? null,
      taskId: visibleTask ? taskId : null,
      botId: botRows.has(owner) ? owner : null, adapterId: id(run.adapterId), harnessId: harnessFor(run), hostId: id(run.hostId),
      status: RUN_STATES.includes(run.status) ? run.status : 'unknown', observation: runObservation(run), nativeSession,
      startedAt: timestamp(run.startedAt), endedAt: timestamp(run.endedAt), ...executionOf(run, nativeSession) };
    const evidence = { acceptanceEvidenceId: null, returnEvidenceId: null, linkedDeliverableIds: [] };
    if (fact.observation === 'confirmed' && fact.status === 'done' && visibleTask) {
      const events = (activityByRun.get(run.id) || []).filter(event =>
        ref(event.taskRef, 'WorkTask') === taskId && event.evidence?.runId === run.id && id(run.outputMessageId) && event.evidence?.messageId === run.outputMessageId);
      evidence.acceptanceEvidenceId = ordered(events.filter(event => event.action === 'task_completion_confirmed' &&
        event.evidence.kind === 'explicit-owner-task-completion').map(event => event.id))[0] ?? null;
      if (run.returnStatus === 'returned' && sessionRows.has(run.returnThreadId) && id(run.returnMessageId)) {
        evidence.returnEvidenceId = ordered(events.filter(event => event.action === 'delegation_result_returned' &&
          event.evidence.kind === 'completed-run-output' && event.evidence.returnThreadId === run.returnThreadId &&
          event.evidence.returnMessageId === run.returnMessageId).map(event => event.id))[0] ?? null;
      }
      evidence.linkedDeliverableIds = ordered(new Set((deliverablesByRun.get(run.id) || []).filter(relation =>
        ref(relation.objectRef, 'WorkTask') === taskId && root && fileRows.get(ref(relation.subjectRef, 'FileRef'))?.rootId === root.id)
        .map(relation => relation.subjectRef.id)));
    }
    fact.contribution = evidence;
    const attribution = run.usageAttribution;
    const fingerprint = sha([fact, run.usage == null ? null : normalizeUsage(run.usage),
      [id(attribution?.source), id(attribution?.providerId), id(attribution?.accountId)]]);
    const seen = receipts.get(run.id);
    if (!seen) receipts.set(run.id, { fact, raw: run, fingerprints: new Set([fingerprint]), copies: 1 });
    else { seen.copies++; seen.fingerprints.add(fingerprint); }
  }

  const harnesses = new Map(), adapters = new Map(), models = new Map(), observedRuns = [];
  const visibleRuns = [];
  let unknownDispatchRuns = 0, notSentRuns = 0, conflictingRuns = 0, duplicateReceipts = 0, unknownRuntimeModels = 0;
  for (const key of ordered(receipts.keys())) {
    const row = receipts.get(key);
    duplicateReceipts += row.copies - row.fingerprints.size;
    if (row.fingerprints.size !== 1) { conflictingRuns++; continue; }
    const { fact, raw } = row;
    visibleRuns.push(fact);
    const project = projectReports.get(fact.projectId);
    if (project) { project.runs.push(fact); project.runProgress[fact.status]++; }
    if (fact.botId) botReports.get(fact.botId).runIds.push(fact.id);
    if (fact.observation === 'not-sent') { notSentRuns++; continue; }
    if (fact.observation !== 'confirmed') { unknownDispatchRuns++; continue; }
    observedRuns.push(raw);
    bucket(harnesses, fact.harnessId, () => []).push(fact);
    bucket(adapters, fact.adapterId, () => []).push(fact);
    if (fact.reportedModel) {
      const key = JSON.stringify([fact.adapterId, fact.reportedModel]);
      bucket(models, key, () => []).push(fact);
    } else unknownRuntimeModels++;
  }

  const groups = rows => [...rows.entries()].map(([id, members]) => ({ id, ...fillActivity(members) }))
    .sort((a, b) => b.runCount - a.runCount || String(a.id).localeCompare(String(b.id)));
  const sortLinks = key => (a, b) => a[key].localeCompare(b[key]) || a.role.localeCompare(b.role);
  const uniqueLinks = (links, key) => [...new Map(links.map(row => [relationKey(row[key], row.role), row])).values()].sort(sortLinks(key));
  const sortBy = key => (a, b) => a[key].localeCompare(b[key]);
  const activitiesByProject = new Map(), activitiesByBot = new Map();
  for (const project of projectReports.values()) {
    const participants = new Map();
    const participant = botId => bucket(participants, botId, () => ({ tasks: [], runs: [] }));
    for (const task of project.tasks) if (task.ownerBotId) participant(task.ownerBotId).tasks.push(task.id);
    for (const run of project.runs) if (run.botId && run.observation === 'confirmed') participant(run.botId).runs.push(run);
    const entries = [...participants.entries()].map(([botId, { tasks, runs }]) => {
      const row = { ownedTaskIds: ordered(tasks), observedRunIds: ordered(runs.map(run => run.id)),
        adapterIds: ordered(new Set(runs.map(run => run.adapterId).filter(Boolean))), contribution: contributionCounts(runs) };
      bucket(activitiesByBot, botId, () => []).push({ projectId: project.id, ...row });
      return { botId, ...row };
    });
    activitiesByProject.set(project.id, entries.sort(sortBy('botId')));
  }
  const runsByThread = new Map();
  for (const row of visibleRuns) bucket(runsByThread, row.threadId, () => []).push(row);
  const metrics = new Map();
  for (const row of array(sessionMetrics)) if (id(row?.threadId)) bucket(metrics, row.threadId, () => []).push(row);
  const sessions = new Map();
  for (const { session } of sessionRows.values()) {
    const members = runsByThread.get(session.threadId) || [];
    const measured = metrics.get(session.threadId) || [];
    const exactCount = values => {
      const unique = new Set(values.filter(value => value !== null));
      return unique.size === 1 ? [...unique][0] : null;
    };
    const native = new Map();
    for (const row of members) if (row.nativeSession) bucket(native, row.nativeSession.id, () => []).push(row);
    const nativeSessions = [...native.entries()].map(([nativeKey, runs]) => {
      const known = runs[0].nativeSession;
      const nativeTurnCount = exactCount(measured.filter(row => row.nativeEvidence === 'native-session-index' && row.nativeSessionId === known.nativeSessionId &&
        (row.nativeLinkId === known.linkId || !row.nativeLinkId && [...native.values()].filter(group => group[0].nativeSession.nativeSessionId === known.nativeSessionId).length === 1))
        .map(row => count(row.nativeTurnCount)));
      return { id: nativeKey, nativeSessionId: known.nativeSessionId, linkIds: ordered(new Set(runs.map(row => row.nativeSession.linkId))),
        nativeTurnCount, turnCountEvidence: nativeTurnCount === null ? null : 'native-session-index', ...contributionCounts(runs) };
    });
    const studioMessageCount = exactCount(measured.filter(row => row.studioEvidence === 'authorized-thread-transcript').map(row => count(row.studioMessageCount)));
    sessions.set(session.threadId, { ...session, studioMessageCount,
      messageCountEvidence: studioMessageCount === null ? null : 'authorized-thread-transcript', nativeSessions, ...contributionCounts(members) });
  }
  return {
    schemaVersion: 1,
    projects: [...projectReports.values()].map(row => ({ ...row, rootIds: ordered(new Set(row.rootIds)), bots: uniqueLinks(row.bots, 'botId'),
      tasks: row.tasks.sort(sortBy('id')), sessions: row.sessions.map(session => sessions.get(session.threadId)).sort(sortBy('threadId')),
      contribution: contributionCounts(row.runs), botActivity: activitiesByProject.get(row.id) })).sort(sortBy('id')),
    bots: [...botReports.values()].map(row => ({ ...row, projects: uniqueLinks(row.projects, 'projectId'), taskIds: ordered(row.taskIds),
      threadIds: ordered(new Set(row.threadIds)), runIds: ordered(row.runIds), projectActivity: (activitiesByBot.get(row.id) || []).sort(sortBy('projectId')) })).sort(sortBy('id')),
    sessions: [...sessions.values()].sort(sortBy('threadId')), runs: visibleRuns, harnesses: groups(harnesses), adapters: groups(adapters),
    models: [...models.values()].map(rows => ({ adapterId: rows[0].adapterId, id: rows[0].reportedModel, evidence: 'provider-response', ...fillActivity(rows) }))
      .sort((a, b) => b.runCount - a.runCount || a.id.localeCompare(b.id) || String(a.adapterId).localeCompare(String(b.adapterId))),
    usage: summarizeRunUsage(observedRuns),
    coverage: { source: 'workspace-run-receipts', observedRuns: observedRuns.length, notSentRuns, unknownDispatchRuns, conflictingRuns,
      duplicateReceipts, withheldRuns, unknownRuntimeModels, status: conflictingRuns || unknownDispatchRuns || withheldRuns ? 'partial' : 'observed' },
  };
}

module.exports = { projectExecutionPanorama };
