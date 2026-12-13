'use strict';

// Inspect the actual space instance, never infer readiness from a candidate name
// or copy private file/knowledge bodies into the renderer summary.
function directoryScope(workspace, spaceId, botId) {
  if (!workspace) return { status: 'not-inspected', roots: [] };
  const repository = workspace.repository;
  const refs = new Set(repository.listEntities({ spaceId, type: 'BotInstanceRef' }).filter(b => b.botId === botId && !b.deletedAt).map(b => b.id));
  const relations = repository.queryRelations({ spaceId }).filter(r => !r.endedAt);
  const own = relations.filter(r => refs.has(r.subjectRef?.id) && r.subjectRef?.type === 'BotInstanceRef');
  const direct = new Set(own.filter(r => r.predicate === 'bot_owns_root').map(r => r.objectRef.id));
  const activeProjects = new Set(repository.listEntities({ spaceId, type: 'Project' }).filter(p => !p.archivedAt && !p.deletedAt).map(p => p.id));
  const projects = new Set(own.filter(r => ['bot_owns_project', 'bot_participates_project'].includes(r.predicate) && activeProjects.has(r.objectRef.id)).map(r => r.objectRef.id));
  for (const thread of repository.listEntities({ spaceId, type: 'Thread' })) {
    if (refs.has(thread.botRef?.id) && !thread.deletedAt && !thread.archivedAt && activeProjects.has(thread.primaryProjectId)) projects.add(thread.primaryProjectId);
  }
  const projectRoots = new Set(relations.filter(r => r.predicate === 'project_binds_root' && projects.has(r.subjectRef.id)).map(r => r.objectRef.id));
  return { status: 'inspected', roots: repository.listEntities({ spaceId, type: 'RootBinding' }).filter(r => !r.deletedAt).map(root => {
    const r = workspace.publicRoot(root);
    return { id: r.id, name: r.name || r.id, path: r.path, status: r.status,
      association: direct.has(r.id) ? 'direct' : projectRoots.has(r.id) ? 'project' : 'space-only' };
  }) };
}
function inspectResources({ batch, organization, state, config = {}, workspace = null }) {
  const botDetails = {};
  for (const botId of batch.botIds) {
    try {
      const key = { spaceId: batch.spaceId, botId }, record = organization.instance(key);
      const bot = organization.effectiveBot(batch.spaceId, botId);
      const shared = organization.sharedAssets({ action: 'catalog', ...key });
      // Existing host list verifies the private index; on first inspection it
      // may create empty instance directories, but no manifest/content/grant.
      const files = organization.instanceFiles({ action: 'list', ...key });
      const ownSkills = new Set(record.profile.skills.map(s => s.id));
      const original = state.bots.find(b => b.id === botId);
      const provider = (config.profiles || []).find(p => p.id === record.profile.providerId);
      botDetails[botId] = { botId, name: bot.name, exists: true, instanceId: record.instanceId, revision: record.revision,
        execution: { kind: record.execution.kind, agentId: record.execution.agentId || null,
          harness: record.profile.harness, model: record.profile.model, providerName: provider?.name || '',
          connectionConfigured: !!provider?.apiKey, authentication: 'unverified',
          unsupportedReason: bot.unsupportedReason || (record.execution.kind === 'native' ? '当前空间会话不支持原生智能体；请从对应 BOT 的智能体设置连接后，在独立 BOT 对话中使用。' : record.execution.kind === 'node' ? '当前空间会话尚未接通远端节点 BOT。' : '') },
        skills: bot.skills.map(s => ({ id: s.id, name: s.name, descriptionPresent: !!s.desc,
          source: ownSkills.has(s.id) ? 'instance' : 'shared', version: ownSkills.has(s.id) ? null : record.sharedAssets.version })),
        files: files.files.map(f => ({ name: f.name, bytes: f.bytes, revision: f.revision })),
        knowledge: (bot.sharedAssets.knowledge || []).map(k => ({ id: k.id, title: k.title, version: record.sharedAssets.version, hasContent: !!k.text })),
        shared: { version: record.sharedAssets.version, updateAvailable: shared.updateAvailable, error: shared.bindingError || '' },
        permissions: { toolsEnabled: record.profile.toolsEnabled === true, containerEnabled: record.profile.containerEnabled === true,
          readPolicy: 'managed-instance-files-private-chat', cwdPolicy: 'per-conversation',
          cliPolicy: record.execution.kind === 'native' ? 'native-policy-not-os-sandbox' : null },
        directoryScope: directoryScope(workspace, batch.spaceId, botId),
        originalBot: { exists: !!original, agentId: original?.agent?.id || null, needsSetup: original?.agentWorkspaceNeedsSetup === true },
        inspectedAt: Date.now() };
    } catch (error) {
      botDetails[botId] = { botId, exists: error.code === 'ORG_INSTANCE_MISSING' ? false : null, error: error.message, code: error.code || 'WORKSPACE_PLAN_INSPECTION_FAILED' };
    }
  }
  return { ok: true, batchId: batch.batchId, spaceId: batch.spaceId, botDetails };
}
module.exports = { inspectResources, directoryScope };
