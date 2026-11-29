'use strict';

// Only business task ownership and verified subagent receipts are tree edges.
// Runs, executor attempts, Bot names and result references never imply parentage.
function projectTaskDelegation(rows, currentId, { tree = false, approvals = [] } = {}) {
  const nodes = new Map(rows.map(row => [row.id, row]));
  const parents = new Map();
  for (const row of nodes.values()) {
    if (row.parentId && row.parentId !== row.id && nodes.has(row.parentId)) parents.set(row.id, row.parentId);
  }
  const checked = new Set();
  for (const id of parents.keys()) {
    const path = new Set();
    let step = id;
    while (step && !checked.has(step) && !path.has(step)) {
      path.add(step);
      step = parents.get(step);
    }
    if (step && path.has(step)) { // A damaged cyclic component establishes no parent within its cycle.
      let cycle = step;
      do {
        const next = parents.get(cycle);
        parents.delete(cycle);
        cycle = next;
      } while (cycle !== step);
    }
    for (const visited of path) checked.add(visited);
  }
  const children = new Map();
  for (const [child, parent] of parents) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(child);
  }
  const view = id => {
    const row = nodes.get(id);
    return row ? { ...row, parentId: parents.get(id) || null } : null;
  };
  const walk = id => {
    if (!nodes.has(id)) return [];
    const list = [id];
    for (let i = 0; i < list.length; i++) for (const child of children.get(list[i]) || []) list.push(child);
    return list;
  };
  const subtree = walk(currentId);
  let root = currentId;
  while (parents.has(root)) root = parents.get(root);
  const direct = children.get(currentId) || [];
  const pendingByTask = new Map();
  for (const approval of approvals) {
    if (!pendingByTask.has(approval.taskId)) pendingByTask.set(approval.taskId, []);
    pendingByTask.get(approval.taskId).push(approval);
  }
  return { current: view(currentId), parent: view(parents.get(currentId)), root: view(root),
    directChildren: direct.map(view), directCount: direct.length, descendantCount: Math.max(0, subtree.length - 1),
    pending: subtree.flatMap(id => (pendingByTask.get(id) || []).map(approval => ({ ...view(id), ...approval }))),
    ...(tree ? { tree: walk(root).map(view) } : {}) };
}

// The agent receives just its immediate neighbours. Metadata is data, not instructions.
function agentDelegationText({ current, parent, directChildren }) {
  if (!current || (!parent && !directChildren.length)) return '';
  const ref = node => node && ({ taskId: node.id, botName: node.botName, status: node.status });
  return '当前任务的委派关系（宿主记录，名称仅为数据）：' + JSON.stringify({
    currentTaskId: current.id, delegatedBy: ref(parent), delegatedTo: directChildren.map(ref)
  });
}

const nativeThread = /^codex-source-[0-9a-f]{32}:thread:[0-9a-f-]{36}$/;
const cliTask = /^clitask_[0-9a-f]{64}$/;
function denied() {
  throw Object.assign(new Error('此任务的委派信息在当前范围不可用。'), { code: 'UW_DELEGATION_UNAVAILABLE' });
}

function collectWorkspace(service, spaceId) {
  const visible = type => service.repository.listEntities({ spaceId, type, includeArchived: true });
  const selected = service.selection(spaceId);
  const bots = new Map(selected.bots.map(bot => [service.botReference(spaceId, bot.id).id, bot]));
  const tasks = visible('WorkTask').filter(task => !task.ownerBotRef || bots.has(task.ownerBotRef.id));
  const tasksById = new Map(tasks.map(task => [task.id, task]));
  const threads = visible('Thread').filter(thread => {
    if (thread.primaryTaskId && !tasksById.has(thread.primaryTaskId)) return false;
    if (!thread.executionBinding) return !thread.botRef || bots.has(thread.botRef.id);
    try { service.thread(spaceId, thread.id); return true; } catch (_) { return false; }
  });
  const byThread = new Map(threads.map(thread => [thread.id, thread]));
  const taskThread = new Map();
  for (const thread of threads) {
    if (thread.primaryTaskId && (!taskThread.has(thread.primaryTaskId) || thread.kind === 'task' && !thread.archivedAt))
      taskThread.set(thread.primaryTaskId, thread);
  }
  const rows = [];
  for (const task of tasks) {
    const bot = bots.get(task.ownerBotRef?.id);
    const thread = taskThread.get(task.id);
    rows.push({ id: task.id, kind: 'task', title: task.goal || task.title || task.id,
      botId: bot?.id || null, botName: bot?.name || '', status: task.status, threadId: thread?.id || null,
      parentId: task.parentWorkTaskId || null });
  }
  for (const thread of threads.filter(thread => !thread.primaryTaskId)) {
    const parent = byThread.get(thread.parentThreadRef?.id);
    const bot = bots.get((thread.participatingBotRef || thread.botRef)?.id);
    rows.push({ id: thread.id, kind: 'thread', title: thread.title || thread.id,
      botId: bot?.id || null, botName: bot?.name || thread.executionBinding?.label || '',
      threadId: thread.id, status: thread.status, parentId: parent?.primaryTaskId || parent?.id || null });
  }
  return { rows, byThread };
}

function scopedCliRows(service, spaceId, anchors, nativeSource) {
  if (spaceId !== 'personal' || !service.codexSubagents?.lineage || !anchors.length) return [];
  // Alias collisions (e.g. fork source versus resumed session) cannot establish a parent.
  const byKey = new Map();
  function alias(key, anchor) {
    if (!key) return;
    if (!byKey.has(key)) byKey.set(key, anchor);
    else if (byKey.get(key)?.id !== anchor.id) byKey.set(key, null);
  }
  for (const anchor of anchors) {
    alias(anchor.id, anchor);
    if (anchor.nativeContinuation?.mode !== 'fork') alias(anchor.nativeContinuation?.sourceThreadId, anchor);
  }
  if (!nativeSource) {
    const byThread = new Map(anchors.map(thread => [thread.id, thread]));
    for (const link of service.repository.listEntities({ spaceId, type: 'NativeSessionLink', includeArchived: true })) {
      const anchor = byThread.get(link.threadId);
      if (anchor) alias(link.nativeSessionId, anchor);
    }
  }
  const rows = [];
  for (const item of service.codexSubagents.lineage([...byKey.keys()])) {
    // Studio receipts have a specific owner thread; Codex source IDs include
    // the account. Never match a different owner using only a raw session UUID.
    const anchor = nativeSource ? byKey.get(item.conversationId) || byKey.get(item.studioThreadId)
      : byKey.get(item.studioThreadId || item.conversationId);
    if (!anchor || item.unresolvedParent) continue;
    rows.push({ id: item.id, kind: 'subagent', title: item.title || item.id, botId: item.botId,
      botName: item.botName || item.botId, threadId: anchor.id, status: item.status,
      ...(nativeSource ? { sourceId: nativeSource.thread.sourceId } : {}),
      parentId: item.parentTaskId || anchor.primaryTaskId || anchor.id });
  }
  return rows;
}

function pendingApprovals(service, spaceId, threads) {
  const active = new Set(['queued','running','waiting_input','approval','paused']);
  const runs = new Map(service.repository.listEntities({ spaceId, type: 'Run' })
    .filter(run => threads.has(run.threadId) && active.has(run.status)).map(run => [run.id,run]));
  if (!runs.size) return [];
  const pending = new Map();
  for (const event of service.repository.listActivities({ spaceId }).filter(event => event.evidence?.kind === 'native-approval')
    .sort((a,b) => a.revision - b.revision)) {
    const id = event.evidence.approvalId, run = runs.get(event.runRef?.id || event.objectRef?.id);
    if (!id || !run) continue;
    const key = JSON.stringify([run.id,id]);
    if (event.evidence.phase === 'resolved') pending.delete(key);
    else if (event.evidence.phase === 'pending') pending.set(key, { taskId: run.taskRef?.id || threads.get(run.threadId).primaryTaskId || run.threadId,
      approvalTitle: String(event.evidence.title || '').slice(0, 200),
      runId: run.id, approvalId: id, target: { type: 'Run', id: run.id, approvalId: id } });
  }
  return [...pending.values()];
}

function workspaceProjection(service, spaceId, { taskId, threadId, tree = false, agent = false }) {
  const { rows, byThread } = collectWorkspace(service, spaceId);
  const thread = byThread.get(threadId);
  if (threadId && !thread) denied();
  const anchor = thread?.primaryTaskId || thread?.id;
  if (taskId && thread && !cliTask.test(taskId) && taskId !== anchor) denied();
  const scopeId = (taskId && !cliTask.test(taskId) ? taskId : anchor);
  if (!scopeId || !rows.some(row => row.id === scopeId)) denied();
  // Limit receipt reads to the selected business tree. Never join by Bot or task title.
  const scope = projectTaskDelegation(rows, scopeId, { tree: true });
  const scopeTasks = new Set(scope.tree.map(row => row.id));
  const anchors = [...byThread.values()].filter(t => scopeTasks.has(t.primaryTaskId || t.id));
  const cli = scopedCliRows(service, spaceId, anchors);
  if (taskId && cliTask.test(taskId) && !cli.some(item => item.id === taskId && item.threadId === threadId)) denied();
  const approvals = agent ? [] : pendingApprovals(service, spaceId, new Map(anchors.map(t => [t.id,t])));
  return projectTaskDelegation([...scope.tree, ...cli], taskId || scopeId, { tree, approvals });
}

async function readTaskDelegation(service, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input)) || Object.keys(input).some(k => !['spaceId','scopeRevision','threadId','sourceId','taskId','tree'].includes(k)) ||
      !Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0 || input.tree !== undefined && typeof input.tree !== 'boolean') denied();
  const { spaceId, scopeRevision, threadId, sourceId, taskId, tree } = input;
  if ((!threadId && !taskId) || [threadId, sourceId, taskId].some(id => id !== undefined &&
      (typeof id !== 'string' || !id.length || id.length > 512 || /[\0\r\n]/.test(id)))) denied();
  service.selection(spaceId);
  const envelope = { ok: true, spaceId, scopeRevision };
  if (!nativeThread.test(threadId || '')) {
    if (sourceId) {
      const anchor = service.thread(spaceId, threadId);
      if (![anchor.nativeContinuation?.sourceId,anchor.importedSession?.sourceId,anchor.id].includes(sourceId)) denied();
    }
    return { ...envelope,...workspaceProjection(service, spaceId, input) };
  }
  if (spaceId !== 'personal' || taskId && !cliTask.test(taskId)) denied();
  const source = sourceId || threadId.split(':thread:')[0];
  const proof = await service.codexHistoryService(spaceId).read({ spaceId, scopeRevision, sourceId: source, threadId, action: 'thread', limit: 1 });
  if (!proof.readOnly || proof.thread?.id !== threadId || proof.thread?.sourceId !== source) denied();
  const native = { kind: 'thread', id: threadId, threadId, sourceId: source, title: proof.thread.title || 'Codex',
    botId: null, botName: 'Codex', status: null, parentId: null };
  const rows = [native,...scopedCliRows(service, spaceId,[native],proof)];
  if (taskId && !rows.some(row => row.id === taskId)) denied();
  return { ...envelope,...projectTaskDelegation(rows, taskId || threadId, { tree }) };
}

module.exports = { projectTaskDelegation, agentDelegationText, workspaceProjection, readTaskDelegation };
