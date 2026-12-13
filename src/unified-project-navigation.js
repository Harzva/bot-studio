'use strict';

// Navigation preferences never grant filesystem access. New roots originate
// only in an explicit owner action, using host-owned Bot directories or picker.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { filesystemIdentity, sameFilesystemIdentity } = require('./fs-identity');
const ref = entity => ({ type: entity.type, id: entity.id });
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const identity = stat => filesystemIdentity(stat);
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
class UnifiedProjectNavigation {
  constructor({ workspace, getBotDirectory = () => null }) {
    this.workspace = workspace; this.getBotDirectory = getBotDirectory;
  }
  guard(input) {
    this.workspace.selection(input.spaceId);
    if (this.workspace.closing) fail('UW_CLOSING', '工作空间正在停止');
    if (!Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0 ||
        typeof input.operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,149}$/.test(input.operationId)) fail('UW_INVALID_INPUT', '导航操作标识无效');
  }
  project(input) {
    const project = this.workspace.read(input.spaceId, 'Project', input.projectId);
    if (project.deletedAt || project.archivedAt) fail('UW_PROJECT_UNAVAILABLE', '工程已归档或删除');
    return project;
  }
  relations(spaceId, target, predicate) {
    return this.workspace.repository.queryRelations({ spaceId, ref: target, ...(predicate ? { predicate } : {}) }).filter(item => !item.endedAt);
  }
  rootIds(spaceId, target, predicate) {
    return [...new Set(this.relations(spaceId, target, predicate).map(item => item.objectRef).filter(item => item.type === 'RootBinding').map(item => item.id))];
  }
  decorate(snapshot) {
    const projectRoots = {}, botRoots = {}, botProjects = {}, pinnedRoots = new Set();
    const pinned = new Set(snapshot.preferences?.pinnedProjectIds || []);
    const projects = (snapshot.projects || []).filter(project => !project.archivedAt && !project.deletedAt);
    const projectIds = new Set(projects.map(project => project.id));
    const rootIds = new Set((snapshot.roots || []).filter(root =>
      !root.revokedAt && !root.deletedAt && root.status !== 'revoked').map(root => root.id));
    for (const project of projects) {
      projectRoots[project.id] = this.rootIds(snapshot.spaceId, ref(project), 'project_binds_root').filter(id => rootIds.has(id));
      if (pinned.has(project.id)) for (const id of projectRoots[project.id]) pinnedRoots.add(id);
    }
    for (const bot of snapshot.bots || []) {
      const relations = this.relations(snapshot.spaceId, ref(bot)).filter(relation =>
        relation.subjectRef.type === 'BotInstanceRef' && relation.subjectRef.id === bot.id);
      botRoots[bot.id] = [...new Set(relations.filter(relation =>
        relation.predicate === 'bot_owns_root' && relation.objectRef.type === 'RootBinding' && rootIds.has(relation.objectRef.id))
        .map(relation => relation.objectRef.id))];
      botProjects[bot.id] = [...new Set(relations.filter(relation =>
        ['bot_owns_project', 'bot_participates_project'].includes(relation.predicate) && relation.objectRef.type === 'Project' &&
        projectIds.has(relation.objectRef.id)).map(relation => relation.objectRef.id))];
    }
    return { ...snapshot, roots: (snapshot.roots || []).map(root => ({ ...root, pinned: pinnedRoots.has(root.id) })),
      navigation: { projectRoots, botRoots, botProjects } };
  }
  ensureRoot(input, directory, project, botRef, existingBotDirectory = false) {
    let canonical, stat;
    try {
      canonical = fs.realpathSync(directory);
      stat = fs.statSync(canonical, { bigint: true });
    } catch (error) {
      fail(error.code === 'EACCES' ? 'ROOT_ACCESS_DENIED' : 'ROOT_OFFLINE', '目录不可访问；请确认目录存在并具有访问权限');
    }
    if (!stat.isDirectory()) fail('UW_INVALID_ROOT', '请选择目录');
    const objectIdentity = identity(stat);
    const matchingRoots = this.workspace.repository.listEntities({ spaceId: input.spaceId, type: 'RootBinding' }).filter(item =>
      !item.revokedAt && item.hostId === 'local' && sameFilesystemIdentity(item.filesystemIdentity, objectIdentity));
    let root = matchingRoots.find(item => item.canonicalPath === canonical) || matchingRoots[0] || null;
    if (root) {
      // The same object may have moved. Reuse only a still-valid locator.
      this.workspace.root(input.spaceId, root.id);
    } else root = this.workspace.bindRoot({ ...input, operationId: input.operationId + ':root:' + digest(canonical),
      ...(project ? { projectId: project.id } : {}) }, canonical, existingBotDirectory ? {
        sourceType: 'owner-selected-bot-directory', storeId: input.spaceId, nativeId: botRef.id } : null).entity;
    const link = (subjectRef, predicate) => {
      if (!this.relations(input.spaceId, subjectRef, predicate).some(item => item.objectRef.id === root.id)) {
        this.workspace.relate({ spaceId: input.spaceId, operationId: input.operationId + ':rel:' + digest([subjectRef, predicate, root.id]),
          subjectRef, predicate, objectRef: ref(root) });
      }
    };
    if (project) link(ref(project), 'project_binds_root');
    if (botRef) link(botRef, 'bot_owns_root');
    return root.id;
  }
  async command(input, chosenPath) {
    this.guard(input);
    const { spaceId, scopeRevision, action } = input;
    if (!['pinProject', 'unpinProject', 'openProjectFiles', 'openBotFiles'].includes(action)) fail('UW_INVALID_INPUT', '未知导航操作');
    let project, botRefs = [], ids = [];
    if (action === 'openBotFiles') {
      this.workspace.botId(spaceId, input.botRef); botRefs = [input.botRef];
      ids = this.rootIds(spaceId, input.botRef, 'bot_owns_root');
    } else {
      project = this.project(input);
      if (action !== 'unpinProject') {
        ids = this.rootIds(spaceId, ref(project), 'project_binds_root');
        botRefs = this.relations(spaceId, ref(project)).filter(item => ['bot_owns_project', 'bot_participates_project'].includes(item.predicate)).map(item => item.subjectRef);
      }
    }
    if (!ids.length && action !== 'unpinProject') {
      for (const botRef of botRefs) {
        const botId = this.workspace.botId(spaceId, botRef);
        const directory = await this.getBotDirectory({ spaceId, botId });
        this.guard(input); if (project) this.project(input);
        for (const candidate of (Array.isArray(directory) ? directory : directory ? [directory] : [])) {
          try {
            ids.push(this.ensureRoot(input, candidate, project, botRef, true));
          } catch (error) {
            if (['ROOT_OFFLINE', 'ROOT_ACCESS_DENIED', 'UW_INVALID_ROOT'].includes(error?.code)) continue;
            throw error;
          }
        }
      }
      if (!ids.length && chosenPath) ids.push(this.ensureRoot(input, chosenPath, project, botRefs.length === 1 ? botRefs[0] : null));
      if (!ids.length) return { ok: true, spaceId, scopeRevision, needsDirectory: true, rootIds: [] };
    }
    if (action === 'pinProject' || action === 'unpinProject') this.workspace.transcripts.setProjectPin({
      spaceId, projectId: project.id, pinned: action === 'pinProject', operationId: input.operationId + ':pin' });
    const pinnedProjectIds = this.workspace.transcripts.preferences({ spaceId }).pinnedProjectIds;
    this.workspace.changed(spaceId);
    return { ok: true, spaceId, scopeRevision, rootIds: [...new Set(ids)], pinnedProjectIds };
  }
}
module.exports = { UnifiedProjectNavigation };
