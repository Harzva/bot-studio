'use strict';

const { redactSecrets } = require('./agent-memory-migration');

const validId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

function safeLabel(value) {
  return redactSecrets(String(value || '')).text
    .replace(/(?:\/(?:Users|Volumes|home|private\/var)\/|[A-Za-z]:\\Users\\)[^\r\n\t"'<>|`，。；]+/gi, '[本机路径]')
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 160);
}

async function projectAccess(workspace, scope, owner, { projectId, rootId, taskId }) {
  const { spaceId } = scope;
  workspace.botId(spaceId, owner);
  let authority;
  if (taskId !== undefined) {
    const task = workspace.read(spaceId, 'WorkTask', taskId);
    if (task.ownerBotRef?.id === owner.id && task.primaryProjectId === projectId &&
        !task.archivedAt && !task.deletedAt) authority = [task.id, task.revision];
  } else {
    const profile = await workspace.detail({ ...scope, ref: owner });
    const link = profile.relations.find(row => row.predicate === 'bot_links_project_root' &&
      row.subjectRef.id === owner.id && row.objectRef.id === rootId && row.evidence?.projectId === projectId);
    if (link) authority = [link.id, link.revision];
  }
  if (!authority) fail('CODEX_PROJECT_SCOPE_DENIED', '请选择这个 BOT 已关联的工作树或它负责的工程任务。');
  const bindings = workspace.projectRootRelations(spaceId, projectId);
  const root = workspace.profileProjectRoot(spaceId, bindings, rootId);
  const binding = bindings.find(row => row.objectRef.id === rootId);
  return { root, key: JSON.stringify([authority, binding.id, root.id, root.locatorRevision, root.filesystemIdentity, root.canonicalPath]) };
}

async function readCodexProjectAdvice({ workspace, scope, owner, selection, guard }) {
  const { projectId, rootId, taskId } = selection || {};
  if (!validId(projectId) || !validId(rootId) || (taskId !== undefined && !validId(taskId)) ||
      Object.keys(selection).some(key => !['projectId', 'rootId', 'taskId'].includes(key))) {
    fail('CODEX_PROJECT_INVALID_INPUT', '请提供本机工程和工作树的 ID。');
  }
  const before = await projectAccess(workspace, scope, owner, selection);
  await guard();
  const history = await workspace.codexHistoryService(scope.spaceId).projectSessions({
    ...scope, cwd: before.root.canonicalPath
  });
  await guard();
  const after = await projectAccess(workspace, scope, owner, selection);
  await guard();
  if (after.key !== before.key) fail('CODEX_PROJECT_SCOPE_CHANGED', '工程工作树授权已变化，请重新选择。');

  const studioRuns = workspace.currentProjectRuns(scope.spaceId, projectId, rootId)
    .filter(run => run.rootId === rootId && run.projectRef?.id === projectId && run.cwd === after.root.canonicalPath &&
      run.adapterId === 'codex' && ['running', 'queued'].includes(run.status))
    .slice(0, 12).map(run => ({
      runId: run.id, threadId: run.threadId, nativeId: run.nativeSessionId || null,
      status: run.status === 'running' && run.dispatchStatus === 'confirmed' ? 'running' : 'preparing',
      evidence: 'studio-host'
    }));
  return {
    ok: true, projectId, rootId, rootName: safeLabel(after.root.name), observedAt: new Date().toISOString(),
    historyStatus: history.status,
    sessions: history.sessions.map(({ sourceId, threadId, nativeId, title, updatedAt }) => ({
      sourceId, threadId, nativeId, title, updatedAt, status: 'unknown', evidence: 'codex-local-history'
    })),
    studioRuns
  };
}

module.exports = { readCodexProjectAdvice };
