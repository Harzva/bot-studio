'use strict';
// Explicit owner apply only. Steps are durable and independently retryable;
// an interrupted plan never rolls back objects created by other authorities.
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { sha } = require('./unified-provenance');
const { atomicWrite } = require('./unified-thread-store');
const { validateRecommendations } = require('./discovery-profile');
const { MAX_DISCOVERY_ROOTS } = require('./local-discovery');
const { filesystemIdentity, sameFilesystemIdentity, sameDirectoryStat } = require('./fs-identity');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const clone = value => structuredClone(value);
const token = (...parts) => sha(parts).slice(0, 48);
const operation = (...parts) => 'discovery_' + token(...parts);
const within = (file, root) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const filesystemIdentityLocal = stat => filesystemIdentity(stat);
function reusableRoot(workspace, spaceId, scanProject, bindingPath) {
  if (typeof workspace.repository?.listEntities !== 'function') return null;
  let stat;
  try { stat = fs.lstatSync(bindingPath, { bigint: true }); }
  catch (error) { fail('DA_PROJECT_OFFLINE', '项目目录当前不可核查'); }
  const scanned = (scanProject.checkoutIdentities || []).find(identity => identity.path === bindingPath);
  if (scanned && !sameDirectoryStat(scanned, stat)) fail('DA_PROJECT_CHANGED', '项目目录身份与扫描结果不一致');
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('DA_PROJECT_CHANGED', '项目目录不是扫描时的目录');
  const identity = filesystemIdentityLocal(stat);
  const root = workspace.repository.listEntities({ spaceId, type: 'RootBinding' })
    .find(item => !item.revokedAt && !item.deletedAt && item.hostId === 'local' && sameFilesystemIdentity(item.filesystemIdentity, identity));
  if (!root) return null;
  const current = workspace.root(spaceId, root.id);
  return current.canonicalPath === bindingPath ? current : null;
}
function linkReusableRoot(workspace, { spaceId, scopeRevision, profileId, groupId, scanId, project, root }) {
  const subjectRef = { type: 'Project', id: project.id };
  const linked = workspace.repository.queryRelations({ spaceId, ref: subjectRef, predicate: 'project_binds_root' })
    .some(relation => relation.objectRef.type === 'RootBinding' && relation.objectRef.id === root.id);
  if (!linked) {
    const relation = workspace.command({ spaceId, scopeRevision, action: 'relate', operationId: operation(profileId, 'root-link', groupId, scanId, root.id),
      subjectRef, predicate: 'project_binds_root', objectRef: { type: 'RootBinding', id: root.id } });
    if (relation?.entity?.type !== 'Relation') fail('DA_ROOT_LINK_FAILED', '已有目录绑定关联未确认');
  }
  return { entity: workspace.root(spaceId, root.id) };
}
function projectBotRelations(workspace, spaceId, projectRef) {
  return workspace.repository.queryRelations({ spaceId, ref: projectRef }).filter(relation =>
    relation.objectRef.id === projectRef.id && ['bot_owns_project', 'bot_participates_project'].includes(relation.predicate));
}
function privateDirectory(dir) {
  if (!path.isAbsolute(dir || '')) fail('DA_HOST_REQUIRED', '应用日志需要绝对私有目录');
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.mode & 0o077) fail('DA_UNSAFE_JOURNAL', '应用日志目录不是本人私有目录');
}
class DiscoveryApplication {
  constructor({ workspace, organization, createBot, getBots, dir, authorize, bindRoot = null }) {
    if (!workspace || typeof organization?.createSpace !== 'function' || [createBot, getBots, authorize].some(fn => typeof fn !== 'function') || bindRoot !== null && typeof bindRoot !== 'function') fail('DA_HOST_REQUIRED', '应用需要宿主创建和授权接口');
    privateDirectory(dir);
    Object.assign(this, { workspace, organization, createBot, getBots, dir, authorize, bindRoot });
    this.queue = Promise.resolve();
  }
  apply(input) {
    // Freeze caller data before queueing; only the cancellation signal is live.
    let copied;
    try {
      copied = { ...clone({ profileId: input.profileId, inventory: input.inventory, proposal: input.proposal, scope: input.scope }), signal: input.signal };
    } catch (_) { return Promise.reject(Object.assign(new Error('应用参数必须为数据'), { code: 'DA_INVALID_INPUT' })); }
    const work = this.queue.catch(() => {}).then(() => this.perform(copied));
    this.queue = work.catch(() => {});
    return work;
  }
  async guard(input) {
    if (input.signal?.aborted) fail('DA_ABORTED', '应用已取消；已完成步骤仍然保留');
    if (await this.authorize({ scope: input.scope, profileId: input.profileId, inventory: input.inventory, proposal: input.proposal }) !== true) fail('DA_SCOPE_DENIED', '应用授权已失效');
    if (input.signal?.aborted) fail('DA_ABORTED', '应用已取消；已完成步骤仍然保留');
  }
  read(file) {
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 20 * 1024 * 1024) fail('DA_UNSAFE_JOURNAL', '应用日志不可安全读取');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { return JSON.parse(fs.readFileSync(fd, 'utf8')); } finally { fs.closeSync(fd); }
  }
  async perform(input) {
    const { profileId, inventory, proposal, scope } = input;
    if (typeof profileId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(profileId) || !scope || scope.spaceId !== 'personal' || !Number.isSafeInteger(scope.scopeRevision) || scope.scopeRevision < 0 || inventory?.status === 'aborted' || !Array.isArray(inventory?.projects) || inventory.projects.some(project => typeof project?.id !== 'string' || typeof project?.name !== 'string' || !project.name.trim()) || !Array.isArray(inventory?.roots) || inventory.roots.length > MAX_DISCOVERY_ROOTS || inventory.roots.some(root => !path.isAbsolute(root || '')) || Buffer.byteLength(JSON.stringify([inventory, proposal])) > 16 * 1024 * 1024) fail('DA_INVALID_INPUT', '应用需要完整个人扫描、计划与当前空间');
    await this.guard(input);
    const validation = validateRecommendations(proposal, { inventory, existingBots: await this.getBots() });
    if (!validation.valid || !proposal.workspaces.length || proposal.workspaces.some(space => !space.botIds.length)) fail('DA_INVALID_PROPOSAL', validation.errors.join('; ') || '每个空间至少需要一个 BOT');
    const file = path.join(this.dir, 'apply-' + token(profileId) + '.json');
    const digest = sha({ profileId, inventory, proposal, spaceId: scope.spaceId });
    let journal = this.read(file);
    if (journal && (journal.schemaVersion !== 'openbot.discovery-application/1' || journal.planDigest !== digest)) fail('DA_PLAN_CONFLICT', '此 Profile 已冻结另一份应用计划');
    if (journal && (!journal.steps || typeof journal.steps !== 'object' || Array.isArray(journal.steps))) fail('DA_JOURNAL_RECOVERY_REQUIRED', '应用日志步骤缺失，请核查保留记录');
    journal ||= { schemaVersion: 'openbot.discovery-application/1', profileId, planDigest: digest, status: 'running', steps: {}, lastError: null };
    const save = () => atomicWrite(file, journal);
    const step = async (key, run) => {
      await this.guard(input);
      if (journal.steps[key]?.status === 'done') return clone(journal.steps[key].result);
      journal.steps[key] = { status: 'running' }; journal.status = 'running'; journal.lastError = null; save();
      const result = await run();
      // Record completed side effects even if the owner changes scope while
      // the host call runs. Reauthorization gates the next action and response.
      journal.steps[key] = { status: 'done', result: clone(result) }; save();
      await this.guard(input);
      return result;
    };
    const wasComplete = journal.status === 'complete';
    const mapping = { bots: Object.create(null), workspaces: Object.create(null), projects: Object.create(null) }, entities = { bots: [], workspaces: [], projects: [], roots: [] }, warnings = [];
    try {
      save();
      const botLookup = new Map((await this.getBots()).map(bot => [bot.id, bot]));
      const referencedBots = new Set(proposal.workspaces.flatMap(group => group.botIds));
      for (const bot of proposal.bots.filter(row => referencedBots.has(row.id))) {
        const result = await step('bot:' + bot.id, async () => {
          if (bot.action === 'reuse') {
            if (!botLookup.has(bot.existingBotId)) fail('DA_BOT_UNAVAILABLE', '选定的 BOT 已不可用');
            return { botId: bot.existingBotId, reused: true };
          }
          // Host wraps BotCreationService to set the DeepSeek provider before
          // acknowledging. Default creation leaves all tools disabled.
          const created = await this.createBot({ name: bot.name.trim().slice(0, 40), executorId: 'dsh', model: 'deepseek-flash', persona: bot.role,
            requestId: operation(profileId, 'bot', bot.id) });
          if (created?.ok !== true || typeof created.botId !== 'string') fail('DA_BOT_CREATE_FAILED', 'BOT 创建未确认');
          return { botId: created.botId, reused: false };
        });
        mapping.bots[bot.id] = result.botId;
      }
      const currentBots = await this.getBots();
      const proposedProjects = new Map(proposal.bots.map(bot => [bot.id, new Set(bot.projectIds)]));
      for (const group of proposal.workspaces) {
        const memberBotIds = group.botIds.map(id => mapping.bots[id] || id);
        if (memberBotIds.some(id => !currentBots.some(bot => bot.id === id))) fail('DA_BOT_UNAVAILABLE', '空间成员 BOT 已不可用');
        const created = await step('space:' + group.id, async () => {
          const requestId = operation(profileId, 'space', group.id);
          const state = await this.organization.createSpace({ name: group.name, leaderBotId: memberBotIds[0], memberBotIds, requestId });
          const expectedPrefix = 'space_req_' + crypto.createHash('sha256').update(JSON.stringify(requestId)).digest('hex').slice(0, 32) + '_';
          const space = state?.spaces?.find(space => space.id.startsWith(expectedPrefix));
          if (!space) fail('DA_SPACE_CREATE_FAILED', '工作空间创建未确认');
          return space;
        });
        this.workspace.state({ spaceId: created.id, scopeRevision: scope.scopeRevision });
        mapping.workspaces[group.id] = created.id; entities.workspaces.push(created);
        for (const id of memberBotIds) if (!mapping.bots[id] && !proposal.bots.some(bot => bot.id === id)) mapping.bots[id] = id;
        for (const scanId of group.projectIds) {
          const scanProject = inventory.projects.find(project => project.id === scanId);
          const key = group.id + ':' + scanId;
          const project = await step('project:' + key, () => {
            const result = this.workspace.command({ spaceId: created.id, scopeRevision: scope.scopeRevision, action: 'createProject',
              operationId: operation(profileId, 'project', group.id, scanId), name: scanProject.name.slice(0, 160),
              description: '从已选择的本机目录初始化。项目归属待确认。' });
            if (result?.ok !== true || result.entity?.type !== 'Project') fail('DA_PROJECT_CREATE_FAILED', '项目创建未确认');
            return result.entity;
          });
          this.workspace.read(created.id, 'Project', project.id);
          entities.projects.push(project);
          const projectRef = { type: 'Project', id: project.id };
          const explicitBotIds = group.botIds.filter(id => proposedProjects.get(id)?.has(scanId)).map(id => mapping.bots[id] || id);
          const legacyOwner = journal.steps['owner:' + key]?.result?.relationId;
          const botLink = await step('project-bots:' + key, () => {
            const current = projectBotRelations(this.workspace, created.id, projectRef);
            const owners = current.filter(relation => relation.predicate === 'bot_owns_project');
            if (legacyOwner && !owners.some(relation => relation.id === legacyOwner)) {
              fail('DA_PROJECT_BOT_CHANGED', '原有工程与 BOT 关联已变化，请在工作空间中核查');
            }
            const explicitRefs = explicitBotIds.map(id => this.workspace.botReference(created.id, id));
            const linked = new Set(current.map(relation => relation.subjectRef.id));
            const addLink = (ref, predicate, operationId) => {
              const result = this.workspace.command({ spaceId: created.id, scopeRevision: scope.scopeRevision, action: 'relate',
                operationId, subjectRef: ref, predicate, objectRef: projectRef });
              if (result?.ok !== true || result.entity?.type !== 'Relation') fail('DA_PROJECT_BOT_LINK_FAILED', '工程与 BOT 关联未确认');
              linked.add(ref.id);
            };
            if (!owners.length) {
              const ref = explicitRefs[0] || this.workspace.botReference(created.id, memberBotIds[0]);
              addLink(ref, 'bot_owns_project', operation(profileId, 'owner', group.id, scanId));
            }
            // An already-completed legacy plan remains a readback of the old
            // relations. A partial run can finish its explicit participation.
            const missing = explicitRefs.filter(ref => !linked.has(ref.id));
            const legacyUnmapped = !!(wasComplete && legacyOwner && missing.length);
            if (!legacyUnmapped) for (const ref of missing) {
              addLink(ref, 'bot_participates_project', operation(profileId, 'participant', group.id, scanId, ref.id));
            }
            const relations = projectBotRelations(this.workspace, created.id, projectRef);
            if (!relations.some(relation => relation.predicate === 'bot_owns_project') ||
                !legacyUnmapped && explicitRefs.some(ref => !relations.some(relation => relation.subjectRef.id === ref.id))) {
              fail('DA_PROJECT_BOT_LINK_FAILED', '工程与 BOT 关联未确认');
            }
            return { relationIds: relations.map(relation => relation.id), legacyUnmapped };
          });
          const rootIds = [];
          const bindingPath = scanProject.canonicalPath || scanProject.checkoutPaths?.[0];
          if (bindingPath && this.bindRoot && inventory.roots.some(root => within(bindingPath, root))) {
            const bound = await step('root:' + key, async () => {
              const existing = reusableRoot(this.workspace, created.id, scanProject, bindingPath);
              if (existing) return linkReusableRoot(this.workspace, { spaceId: created.id, scopeRevision: scope.scopeRevision, profileId, groupId: group.id, scanId, project, root: existing });
              const receipt = await this.bindRoot({ scope, spaceId: created.id, scopeRevision: scope.scopeRevision,
                projectId: project.id, scanProject: clone(scanProject), inventory: clone(inventory), operationId: operation(profileId, 'root', group.id, scanId), signal: input.signal });
              if (!(receipt?.entity || receipt)?.id) fail('DA_ROOT_BIND_FAILED', '文件根绑定未确认');
              return receipt;
            });
            const rootId = (bound?.entity || bound)?.id;
            if (!rootId || !this.workspace.projectRoots(created.id, project.id).includes(rootId)) fail('DA_ROOT_BIND_FAILED', '文件根绑定未确认');
            const root = this.workspace.root(created.id, rootId);
            if (root.canonicalPath !== bindingPath || root.status !== 'online' || fs.realpathSync(bindingPath) !== bindingPath) {
              fail('DA_ROOT_BIND_FAILED', '工程目录与确认的绑定不一致');
            }
            rootIds.push(root.id);
            if (!entities.roots.some(item => item.id === root.id)) entities.roots.push(root);
          } else warnings.push({ scanProjectId: scanId, projectId: project.id, code: 'ROOT_NOT_BOUND' });
          const currentRelations = projectBotRelations(this.workspace, created.id, projectRef);
          const bots = botLink.relationIds.map(id => {
            const relation = currentRelations.find(value => value.id === id);
            if (!relation) fail('DA_PROJECT_BOT_CHANGED', '原有工程与 BOT 关联已变化，请在工作空间中核查');
            return { botId: this.workspace.botId(created.id, relation.subjectRef), botRef: relation.subjectRef,
              role: relation.predicate === 'bot_owns_project' ? 'owner' : 'participant', relationId: relation.id };
          });
          if (botLink.legacyUnmapped) warnings.push({ scanProjectId: scanId, projectId: project.id, code: 'LEGACY_PROJECT_BOTS' });
          (mapping.projects[scanId] ||= []).push({ workspaceId: group.id, spaceId: created.id, projectId: project.id, bots, rootIds });
        }
      }
      const allBots = await this.getBots();
      for (const id of new Set(Object.values(mapping.bots))) {
        const bot = allBots.find(bot => bot.id === id);
        if (!bot) fail('DA_BOT_UNAVAILABLE', '已应用 BOT 当前不可用');
        // Never return state, credentials, private messages or mutable BOT bodies.
        entities.bots.push({ id: bot.id, name: bot.name, reused: proposal.bots.some(row => row.action === 'reuse' && row.id === id) });
      }
      await this.guard(input);
      journal.status = 'complete'; journal.lastError = null; journal.mapping = mapping; save();
      return { ok: true, status: 'complete', profileId, mapping, entities, warnings, journalRef: file,
        deferredRecommendations: { skills: clone(proposal.skills), continuity: clone(proposal.continuity) } };
    } catch (error) {
      journal.status = error.code === 'DA_ABORTED' ? 'interrupted' : 'failed';
      journal.lastError = { code: /^[A-Z0-9_]{1,100}$/.test(error.code || '') ? error.code : 'DA_APPLY_FAILED' }; save();
      throw Object.assign(error, { profileId, journalRef: file });
    }
  }
}
module.exports = { DiscoveryApplication };
