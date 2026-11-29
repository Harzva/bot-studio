'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sha } = require('./unified-provenance');
const { safeText } = require('./local-discovery');
const { inspectWorktree, stableId } = require('./unified-workspace-service');
const { enrichPreviewProjects } = require('./discovery-priority');
const { filesystemIdentity, sameFilesystemIdentity, sameDirectoryStat } = require('./fs-identity');
const { starterProfiles, getStarterProfile, starterRequestId, projectWorkTags, recommendStarterRoles } = require('./discovery-starter-profiles');

const kind = 'discovery-project-import';
const discoveredBotKind = 'discovery-bot-import';
const botSourceLabels = Object.freeze({ local: '现有资料库', studio: '当前 Studio', grokbot: '来自 GrokBot', market: '来自 BOT 市场', generated: '工程发现生成' });
const reference = (type, id) => ({ type, id });
const operation = (...parts) => 'discovery-project_' + sha(parts);
const identity = stat => filesystemIdentity(stat);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);
const allowedKeys = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).every(key => keys.includes(key));
const active = value => !value.archivedAt && !value.deletedAt && !value.revokedAt;
const reusableBot = value => active(value) && value.deleted !== true && !value.unsupportedReason;
const validAvatar = value => typeof value === 'string' && /^[a-z0-9_-]{1,50}$/i.test(value);
const unique = values => [...new Map(values.map(value => [value.id, value])).values()];
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const profilePersonas = Object.freeze({
  software: '负责已关联的软件工程。先核对工作树、当前分支和相关会话，梳理进行中的工作，再按用户要求实施并验证变更。',
  content: '负责已关联的内容工程。先了解已有资料、当前稿件和相关会话，按用户要求整理、撰写和复核交付物。',
  general: '负责已关联的工程。先核对工作目录、相关会话和进行中的工作，再按用户要求推进。',
});
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

function recommendProjectBotProfile(project) {
  const role = project.type === 'software' ? 'software' : project.type === 'content-candidate' ? 'content' : 'general';
  const label = safeText(project.name, 36).toWellFormed() || '工程';
  return { name: label + ' BOT', executorId: 'auto', persona: profilePersonas[role], role, source: 'fallback' };
}

function groupProjectRecommendations(analysis) {
  const groups = new Map();
  for (const bot of analysis?.bots || []) {
    for (const projectId of bot.projectIds) {
      const suggestions = groups.get(projectId) || [];
      suggestions.push(bot);
      groups.set(projectId, suggestions);
    }
  }
  return groups;
}

function recommendationDetails(bot, evidenceById, skillsById) {
  const evidence = [...new Set(bot.evidenceRefs.map(id => {
    const row = evidenceById.get(id);
    return safeText(row?.title || row?.format || row?.marker || row?.filename || row?.kind, 120);
  }).filter(Boolean))].slice(0, 8);
  const skills = [...new Set(bot.skillIds.map(id => safeText(skillsById.get(id)?.name, 120)).filter(Boolean))].slice(0, 8);
  return { reason: safeText(bot.reason, 500), evidence, skills };
}

function projectRecommendations(inventory, analysis, reusableBots = new Map()) {
  const groups = groupProjectRecommendations(analysis);
  const evidenceById = new Map((inventory.evidence || []).map(row => [row.id, row]));
  const skillsById = new Map((inventory.skills || []).map(row => [row.id, row]));
  return new Map(inventory.projects.map(project => {
    const suggestions = groups.get(project.id) || [];
    const fallback = recommendProjectBotProfile(project);
    let profile = fallback;
    for (const bot of suggestions) {
      if (bot.action !== 'create') continue;
      const name = safeText(bot.name, 40).toWellFormed();
      const persona = safeText(bot.role, 1000).toWellFormed();
      if (!name || !persona) continue;
      profile = { name, executorId: 'auto', persona, role: fallback.role, source: 'analysis',
        ...recommendationDetails(bot, evidenceById, skillsById) };
      profile.revision = sha([inventory.id, analysis.id, project.id, bot.id, profile]);
      break;
    }
    const reuse = suggestions.find(bot => bot.action === 'reuse' && reusableBots.has(bot.existingBotId));
    const visible = reuse && reusableBots.get(reuse.existingBotId);
    const recommendedBot = visible ? { botRef: visible.ref, botId: visible.botId, botName: visible.name, matchKind: 'analysis',
      ...recommendationDetails(reuse, evidenceById, skillsById) } : null;
    return [project.id, { profile, recommendedBot }];
  }));
}

function checkedScope({ workspace, scope, inventory, scanId }) {
  if (scope?.spaceId !== 'personal' || !Number.isSafeInteger(scope.scopeRevision) || scope.scopeRevision < 0 || workspace.closing) {
    fail('DPI_SCOPE', '请在当前个人资料库确认项目导入');
  }
  if (!validId(scanId) || inventory?.id !== scanId || !['partial', 'complete'].includes(inventory.status) ||
      !Array.isArray(inventory.projects) || !Array.isArray(inventory.roots)) {
    fail('DPI_SCAN_STALE', '扫描结果已变更，请重新扫描并确认选择');
  }
  return workspace.selection(scope.spaceId);
}

function currentIdentity(inventory, scanned) {
  if (!scanned || typeof scanned.path !== 'string' || !path.isAbsolute(scanned.path) ||
      !inventory.roots.some(root => inside(root, scanned.path))) return null;
  try {
    const stat = fs.lstatSync(scanned.path, { bigint: true });
    if (!stat.isDirectory() || fs.realpathSync(scanned.path) !== scanned.path ||
        !sameDirectoryStat(scanned, stat)) return null;
    return identity(stat);
  } catch (_) { return null; }
}

function catalog(workspace, { spaceId }, inventory) {
  const list = type => workspace.repository.listEntities({ spaceId, type }).filter(active);
  const projects = list('Project');
  const roots = list('RootBinding').filter(root => root.hostId === 'local' && root.online !== false);
  const projectsById = new Map(projects.map(project => [project.id, project]));
  const relations = workspace.repository.queryRelations({ spaceId, predicate: 'project_binds_root' });
  const projectsByRoot = new Map();
  for (const { subjectRef, objectRef } of relations) {
    const project = projectsById.get(subjectRef.id);
    if (!project) continue;
    const matches = projectsByRoot.get(objectRef.id) || [];
    matches.push({ id: project.id, name: project.name, rootId: objectRef.id });
    projectsByRoot.set(objectRef.id, matches);
  }
  const gitGroups = new Set(inventory.projects.map(project => project.gitCommonDir).filter(Boolean));
  const rootsByPath = new Map(), rootsByRepository = new Map();
  for (const root of roots) {
    const matches = rootsByPath.get(root.canonicalPath) || [];
    matches.push(root);
    rootsByPath.set(root.canonicalPath, matches);
    if (root.worktree?.evidence !== 'git-rev-parse' || !gitGroups.has(root.worktree.commonDirectory) ||
        workspace.publicRoot(root).status !== 'online') continue;
    const common = root.worktree.commonDirectory;
    const gitRoots = rootsByRepository.get(common) || [];
    gitRoots.push(root);
    rootsByRepository.set(common, gitRoots);
  }
  const rows = new Map();
  for (const project of inventory.projects) {
    const rootRows = new Map();
    const scannedByPath = new Map(project.checkoutIdentities.map(scanned => [scanned.path, scanned]));
    for (const folder of new Set(project.checkoutPaths)) {
      const scanned = scannedByPath.get(folder);
      const current = currentIdentity(inventory, scanned);
      const registered = rootsByPath.get(folder) || [];
      const matches = registered.filter(root => !!current && sameFilesystemIdentity(root.filesystemIdentity, current));
      rootRows.set(folder, { scanned, matches, path: folder, name: safeText(path.basename(folder)),
        status: current && (registered.length === 0 || matches.length > 0) ? 'ready' : 'changed',
        existingProjects: matches.flatMap(root => projectsByRoot.get(root.id) || []),
      });
    }
    const linked = [...rootRows.values()].flatMap(root => root.existingProjects);
    const gitRoots = (rootsByRepository.get(project.gitCommonDir) || [])
      .map(root => ({ path: root.canonicalPath, projects: projectsByRoot.get(root.id) || [] }));
    const existingProjects = unique([...linked, ...gitRoots.flatMap(root => root.projects)]);
    rows.set(project.id, { project, roots: rootRows, existingProjects, gitRoots });
  }
  return rows;
}

function parentRelations(rows) {
  const folders = new Set([...rows.values()].flatMap(row => [...row.roots.keys()]));
  const relations = [];
  for (const childPath of folders) {
    for (let folder = childPath; folder !== path.dirname(folder); ) {
      folder = path.dirname(folder);
      if (folders.has(folder)) { relations.push({ parentPath: folder, childPath }); break; }
    }
  }
  return relations;
}

function projectBots(workspace, spaceId, bots) {
  const names = new Map(bots.map(bot => [bot.ref.id, bot.name]));
  const projects = new Map();
  for (const [predicate, role] of [['bot_participates_project', 'participant'], ['bot_owns_project', 'owner']]) {
    for (const relation of workspace.repository.queryRelations({ spaceId, predicate })) {
      const { subjectRef: ref, objectRef } = relation;
      if (!names.has(ref.id)) continue;
      if (!projects.has(objectRef.id)) projects.set(objectRef.id, new Map());
      projects.get(objectRef.id).set(ref.id, { ref, name: names.get(ref.id), role });
    }
  }
  return projects;
}

function installedBotOrigin(origins, id, starterProfileId) {
  const origin = origins instanceof Map ? origins.get(id) : Object.hasOwn(origins || {}, id) ? origins[id] : null;
  const source = Object.hasOwn(botSourceLabels, origin?.source) ? origin.source : starterProfileId ? 'generated' : 'local';
  return { source, sourceLabel: safeText(origin?.sourceLabel || origin?.label || origin, 80) || botSourceLabels[source] };
}

function discoveredBotOptions(candidates, rows, botOptions) {
  const installed = new Set(botOptions.filter(bot => bot.available).map(bot => bot.botId));
  const result = new Map();
  for (const candidate of Array.isArray(candidates) ? candidates.slice(0, 1000) : []) {
    if (candidate?.source !== 'grokbot' || !validId(candidate.id) || result.has(candidate.id)) continue;
    const name = safeText(candidate.name, 80);
    if (!name) continue;
    const projects = Array.isArray(candidate.projectIds) ? candidate.projectIds.slice(0, 1000) : [];
    const projectIds = [...new Set(projects.filter(id => rows.has(id)))];
    const matchedRoots = (Array.isArray(candidate.matchedRoots) ? candidate.matchedRoots.slice(0, 2048) : [])
      .filter(match => rows.get(match?.projectId)?.roots.has(match.rootPath))
      .map(({ projectId, rootPath }) => ({ projectId, rootPath }));
    const reason = safeText(candidate.reason, 240);
    result.set(candidate.id, {
      id: candidate.id, name, source: candidate.source,
      sourceLabel: safeText(candidate.sourceLabel, 80) || botSourceLabels.grokbot,
      projectIds, configAvailable: candidate.configAvailable === true,
      ...(matchedRoots.length ? { matchedRoots } : {}),
      ...(validAvatar(candidate.avatar) ? { avatar: candidate.avatar } : {}),
      ...(reason ? { reason } : {}),
      ...(installed.has(candidate.alreadyImportedBotId) ? { alreadyImportedBotId: candidate.alreadyImportedBotId } : {}),
      ...(candidate.matchKind === 'path' ? { matchKind: 'path' } : {}),
    });
  }
  return [...result.values()];
}

function previewDiscoveryProjects({ workspace, scope, inventory, scanId, analysis = null, enrichOptions = null,
                                   discoveredBots = [], botOrigins = null }) {
  const { bots } = checkedScope({ workspace, scope, inventory, scanId });
  const rows = catalog(workspace, scope, inventory);
  const inactiveBotRefs = new Set(workspace.repository.listEntities({ spaceId: scope.spaceId, type: 'BotInstanceRef' })
    .filter(row => !active(row)).map(row => row.id));
  const starterIdentities = new Map(starterProfiles.map(profile => [starterRequestId(profile.id), profile.id]));
  const unavailableProfiles = new Set();
  const botOptions = bots.flatMap(bot => {
    const ref = workspace.botReference(scope.spaceId, bot.id);
    const starterProfileId = starterIdentities.get(bot.creationRequest?.id);
    const available = reusableBot(bot) && !inactiveBotRefs.has(ref.id);
    if (starterProfileId && !available) unavailableProfiles.add(starterProfileId);
    if (inactiveBotRefs.has(ref.id)) return [];
    return [{
      ref, botId: bot.id, name: safeText(bot.name), available,
      ...installedBotOrigin(botOrigins, bot.id, starterProfileId),
      ...(starterProfileId && available ? { starterProfileId } : {}),
      ...(validAvatar(bot.avatar) ? { avatar: bot.avatar } : {}),
    }];
  });
  const reusableBots = new Map(botOptions.filter(bot => bot.available).map(bot => [bot.botId, bot]));
  const reusableBotRefs = new Set([...reusableBots.values()].map(bot => bot.ref.id));
  const recommendations = projectRecommendations(inventory, analysis, reusableBots);
  const discoveredOptions = discoveredBotOptions(discoveredBots, rows, botOptions);
  const discoveredByProject = new Map();
  for (const bot of discoveredOptions) {
    if (bot.matchKind !== 'path' || !bot.configAvailable && !bot.alreadyImportedBotId) continue;
    for (const id of bot.projectIds) {
      const matches = discoveredByProject.get(id) || [];
      matches.push(bot);
      discoveredByProject.set(id, matches);
    }
  }
  const linkedBots = projectBots(workspace, scope.spaceId, botOptions);
  const baseProjects = [...rows.values()].map(({ project, roots, existingProjects }) => ({
    id: project.id, name: project.name, type: project.type,
    canonicalPath: project.canonicalPath || [...roots.keys()][0] || '',
    gitCommonDir: project.gitCommonDir || '',
    manifests: project.manifests || [],
    status: existingProjects.length ? 'existing' : 'new', agentMarkers: project.agentMarkers || [],
    existingProjects: existingProjects.map(({ id, name }) => ({ id, name, bots: [...(linkedBots.get(id)?.values() || [])] })),
    roots: [...roots.values()].map(({ path, name, status, existingProjects }) => ({ path, name, status, existingProjects })),
    recommendedBotProfile: recommendations.get(project.id).profile,
  }));
  const enrichedProjects = enrichPreviewProjects({
    projects: baseProjects,
    bots: [...reusableBots.values()],
    rawBots: bots,
    workspace,
    ...(enrichOptions && typeof enrichOptions === 'object' ? enrichOptions : {})
  });
  const existingProfiles = new Map([...reusableBots.values()]
    .filter(bot => bot.starterProfileId).map(bot => [bot.starterProfileId, bot.ref]));
  const { groups, byProject } = recommendStarterRoles(enrichedProjects, existingProfiles, unavailableProfiles);
  const scannedByProject = new Map();
  for (const scanned of baseProjects) {
    for (const existing of scanned.existingProjects) {
      if (!scannedByProject.has(existing.id)) scannedByProject.set(existing.id, []);
      scannedByProject.get(existing.id).push(scanned.id);
    }
  }
  const botBindings = new Map();
  for (const project of workspace.repository.listEntities({ spaceId: scope.spaceId, type: 'Project' }).filter(active)) {
    for (const binding of linkedBots.get(project.id)?.values() || []) {
      if (!botBindings.has(binding.ref.id)) botBindings.set(binding.ref.id, { botRef: binding.ref, projects: [] });
      botBindings.get(binding.ref.id).projects.push({ id: project.id, name: safeText(project.name),
        scanProjectIds: scannedByProject.get(project.id) || [], role: binding.role });
    }
  }
  return { ok: true, scanId, spaceId: scope.spaceId, scopeRevision: scope.scopeRevision,
    defaultBotId: enrichOptions?.defaultBotId || '',
    starterProfiles: starterProfiles.filter(profile => !unavailableProfiles.has(profile.id)),
    starterRoleGroups: groups,
    botBindings: [...botBindings.values()],
    projects: enrichedProjects.map(({ gitCommonDir: _gitCommonDir, ...project }) => {
      const starterRecommendations = byProject.get(project.id) || [];
      const exactDiscovered = discoveredByProject.get(project.id);
      const hasBoundBot = project.existingProjects.some(row => row.bots.some(bot => reusableBotRefs.has(bot.ref.id)));
      return { ...project, workTags: projectWorkTags(project), starterRecommendations, recommendedStarterProfileId: starterRecommendations[0]?.profileId || '',
        recommendedBot: project.recommendedBot?.matchKind === 'binding'
          ? project.recommendedBot : recommendations.get(project.id).recommendedBot || project.recommendedBot,
        ...(!hasBoundBot && exactDiscovered?.length === 1 ? { recommendedDiscoveredBot: exactDiscovered[0] } : {}) };
    }),
    bots: botOptions,
    discoveredBots: discoveredOptions,
    agentSources: (inventory.agentSources || []).map(({ id, runtime, historyCapabilities, profileCount, packageProfileCount, botCount, evidence }) => ({
      id, runtime, historyCapabilities,
      ...(Number.isSafeInteger(profileCount) ? { profileCount } : {}),
      ...(Number.isSafeInteger(packageProfileCount) ? { packageProfileCount } : {}),
      ...(Number.isSafeInteger(botCount) ? { botCount } : {}),
      ...(Array.isArray(evidence) && evidence.length ? { evidence: evidence.slice(0, 8) } : {})
    })),
    relations: parentRelations(rows),
  };
}

function parseSelection(selection, scanId, rows) {
  if (selection?.scanId !== scanId) fail('DPI_SCAN_STALE', '扫描结果已变更，请重新勾选');
  if (!allowedKeys(selection, ['scanId', 'operationId', 'projects']) || !validId(selection.operationId) ||
      !Array.isArray(selection.projects) || !selection.projects.length || selection.projects.length > rows.size) {
    fail('DPI_INVALID_SELECTION', '请勾选至少一个项目和工作目录');
  }
  const chosen = new Set(), chosenPaths = new Set();
  return selection.projects.map(item => {
    if (!allowedKeys(item, ['projectId', 'rootPaths', 'existingProjectId', 'botRef', 'createBot', 'useRecommendedProfile', 'profileRevision', 'starterProfileId', 'discoveredBotId']) || !validId(item.projectId) ||
        !rows.has(item.projectId) || chosen.has(item.projectId) || !Array.isArray(item.rootPaths) ||
        !item.rootPaths.length || item.rootPaths.length > 24 ||
        item.existingProjectId != null && !validId(item.existingProjectId) ||
        Object.hasOwn(item, 'createBot') && typeof item.createBot !== 'boolean' || item.createBot === true && item.botRef != null ||
        Object.hasOwn(item, 'starterProfileId') && (!getStarterProfile(item.starterProfileId) || item.botRef != null ||
          Object.hasOwn(item, 'createBot') || Object.hasOwn(item, 'useRecommendedProfile') || Object.hasOwn(item, 'profileRevision')) ||
        Object.hasOwn(item, 'discoveredBotId') && (!validId(item.discoveredBotId) || item.botRef != null ||
          ['createBot', 'useRecommendedProfile', 'profileRevision', 'starterProfileId'].some(key => Object.hasOwn(item, key))) ||
        Object.hasOwn(item, 'useRecommendedProfile') && (item.useRecommendedProfile !== true || item.createBot !== true) ||
        Object.hasOwn(item, 'profileRevision') && (item.useRecommendedProfile !== true ||
          typeof item.profileRevision !== 'string' || !/^[a-f0-9]{64}$/.test(item.profileRevision)) ||
        item.botRef != null && (!allowedKeys(item.botRef, ['type', 'id']) || item.botRef.type !== 'BotInstanceRef' ||
          !validId(item.botRef.id) || item.botRef.id.startsWith('threadexec_'))) {
      fail('DPI_INVALID_SELECTION', '所选的项目、工作目录或 BOT 无法确认');
    }
    chosen.add(item.projectId);
    for (const folder of item.rootPaths) {
      if (!rows.get(item.projectId).roots.has(folder) || chosenPaths.has(folder)) {
        fail('DPI_INVALID_SELECTION', '只能导入扫描中勾选的工作目录');
      }
      chosenPaths.add(folder);
    }
    return { projectId: item.projectId, rootPaths: item.rootPaths.slice().sort(), botRef: item.botRef || null,
      ...(item.createBot === true ? { createBot: true } : {}),
      ...(item.starterProfileId ? { starterProfileId: item.starterProfileId } : {}),
      ...(item.discoveredBotId ? { discoveredBotId: item.discoveredBotId } : {}),
      ...(item.useRecommendedProfile === true ? { useRecommendedProfile: true } : {}),
      ...(item.profileRevision ? { profileRevision: item.profileRevision } : {}),
      ...(Object.hasOwn(item, 'existingProjectId') ? { existingProjectId: item.existingProjectId } : {}) };
  }).sort((a, b) => a.projectId.localeCompare(b.projectId));
}

function chooseTarget(row, selection, roots) {
  const exact = unique(roots.flatMap(root => root.existingProjects));
  let target = selection.existingProjectId;
  if (target === undefined) {
    if (exact.length > 1 || (!exact.length && row.existingProjects.length)) {
      fail('DPI_PROJECT_TARGET_REQUIRED', '请确认所选工作目录要加入哪个工程，或单独登记');
    }
    target = exact[0]?.id ?? null;
  }
  if (target !== null && !row.existingProjects.some(project => project.id === target) ||
      roots.some(root => root.existingProjects.length && !root.existingProjects.some(project => project.id === target))) {
    fail('DPI_PROJECT_TARGET_CONFLICT', '所选工作目录已有不同的工程关联，请分别确认');
  }
  return target;
}

function reuseRoot(root, target) {
  const linked = new Set(root.existingProjects.filter(project => project.id === target).map(project => project.rootId));
  const matches = linked.size ? root.matches.filter(binding => linked.has(binding.id)) : root.matches;
  if (matches.length > 1) fail('DPI_PROJECT_TARGET_CONFLICT', '同一目录有多个有效绑定，请核对现有工作树');
  return matches[0] || null;
}

function verifyWorktrees(row, roots, target) {
  if (!row.project.gitCommonDir) return null;
  const changed = () => fail('DPI_CHECKOUT_CHANGED', 'Git 工作树归属已变化，请重新扫描');
  let common;
  try { common = fs.realpathSync(row.project.gitCommonDir); } catch (_) { return changed(); }
  for (const root of roots) {
    const live = inspectWorktree(root.path);
    if (live?.topLevel !== root.path || live.commonDirectory !== common) changed();
  }
  if (target && !roots.some(root => root.existingProjects.some(project => project.id === target)) &&
      !row.gitRoots.some(root => root.projects.some(project => project.id === target) && inspectWorktree(root.path)?.commonDirectory === common)) changed();
  return common;
}

async function applyDiscoveryProjects({ workspace, scope, inventory, scanId, selection, guard, createProjectBot,
                                       analysis = null, deliverHandoff = null, resolveDiscoveredBot, importDiscoveredBot }) {
  const { spaceId } = scope || {};
  const workspaceScope = { spaceId, scopeRevision: scope?.scopeRevision };
  const check = () => {
    if (typeof guard !== 'function' || ![true, undefined].includes(guard())) fail('DPI_SCOPE', '项目导入授权已失效');
    checkedScope({ workspace, scope, inventory, scanId });
  };
  check();
  const rows = catalog(workspace, scope, inventory);
  const chosen = parseSelection(selection, scanId, rows);
  const requestId = operation('request', selection.operationId);
  const digest = sha({ scanId, chosen });
  const previous = workspace.repository.getOperation({ spaceId, operationId: requestId });
  if (previous && (previous.kind !== kind || previous.intent?.digest !== digest || !Array.isArray(previous.intent.targets))) {
    fail('DPI_OPERATION_CONFLICT', '此导入记录对应另一份选择，请重新确认');
  }
  if (previous?.status !== 'confirmed' && chosen.some(item => item.createBot || item.starterProfileId) && typeof createProjectBot !== 'function') {
    fail('DPI_BOT_CREATION_UNAVAILABLE', '当前资料库无法创建工程 BOT');
  }
  const recommendations = !previous && chosen.some(item => item.profileRevision) ? projectRecommendations(inventory, analysis) : null;
  const profiles = new Map();
  const selectedStarters = new Map();
  const savedStarters = Array.isArray(previous?.intent?.starters) ? previous.intent.starters : [];
  const { bots } = workspace.selection(spaceId);
  const botRefs = new Map(workspace.repository.listEntities({ spaceId, type: 'BotInstanceRef' }).map(row => [row.id, row]));
  for (const item of chosen) {
    if (!item.useRecommendedProfile && !item.starterProfileId) continue;
    if (item.starterProfileId) {
      const profile = previous ? savedStarters.find(row => row?.id === item.starterProfileId)
        : getStarterProfile(item.starterProfileId);
      if (profile?.id !== item.starterProfileId || profile.source !== 'starter') {
        fail('DPI_OPERATION_CONFLICT', '原共享 BOT 配置无法确认，请核对导入记录');
      }
      const prior = bots.find(bot => bot.creationRequest?.id === starterRequestId(profile.id));
      const priorRef = prior ? botRefs.get(workspace.botReference(spaceId, prior.id).id) : null;
      if (previous?.status !== 'confirmed' && prior && (!reusableBot(prior) || priorRef && !active(priorRef))) {
        fail('DPI_STARTER_BOT_UNAVAILABLE', '该共享 BOT 当前不可用。请检查该 BOT 的状态，或为这些工程选择其他 BOT。');
      }
      selectedStarters.set(profile.id, profile);
      continue;
    }
    const saved = previous?.intent.targets.find(plan => plan.scanProjectId === item.projectId);
    const profile = !item.profileRevision ? recommendProjectBotProfile(rows.get(item.projectId).project)
      : previous ? saved?.recommendedProfile : recommendations.get(item.projectId)?.profile;
    if (item.profileRevision && profile?.revision !== item.profileRevision) {
      fail(previous ? 'DPI_OPERATION_CONFLICT' : 'DPI_PROFILE_STALE', '推荐 BOT 配置已变化，请刷新工程列表后重新确认');
    }
    profiles.set(item.projectId, profile);
  }
  const botDetails = (botRef, botCreated) => {
    const botId = workspace.botId(spaceId, botRef);
    if (!active(workspace.read(spaceId, 'BotInstanceRef', botRef.id))) fail('DPI_SCOPE', '选定的 BOT 已不可用');
    const bot = workspace.selection(spaceId).bots.find(row => row.id === botId);
    return { botRef, botId, botName: safeText(bot.name), botCreated };
  };
  const discoveredOperation = id => operation(selection.operationId, 'discovered-bot', id);
  const sourceSelection = item => ({ id: item.discoveredBotId, projectId: item.projectId, rootPaths: item.rootPaths.slice() });
  const readDiscoveredReceipt = id => {
    const saved = workspace.repository.getOperation({ spaceId, operationId: discoveredOperation(id) });
    if (!saved) return null;
    if (saved.kind !== discoveredBotKind || saved.intent?.discoveredBotId !== id) {
      fail('DPI_OPERATION_CONFLICT', '原发现 BOT 导入计划无法确认');
    }
    if (saved.status !== 'confirmed') return null;
    const receipt = saved.steps.find(step => step.stepId === 'imported')?.receipt;
    if (receipt?.discoveredBotId !== id || !validId(receipt.botId) || typeof receipt.reused !== 'boolean') {
      fail('DPI_OPERATION_CONFLICT', '原发现 BOT 导入回执无法确认');
    }
    return receipt;
  };
  const assertDiscoveredBotCurrent = botId => {
    if (!workspace.selection(spaceId).bots.some(bot => bot.id === botId && reusableBot(bot))) {
      fail('DPI_DISCOVERED_BOT_UNAVAILABLE', '原导入的 BOT 已不可用，请重新选择');
    }
    botDetails(workspace.botReference(spaceId, botId), false);
  };
  if (previous?.status !== 'confirmed') {
    for (const item of chosen) {
      if (!item.discoveredBotId) continue;
      const imported = readDiscoveredReceipt(item.discoveredBotId);
      if (imported) {
        assertDiscoveredBotCurrent(imported.botId);
        continue;
      }
      if (typeof resolveDiscoveredBot !== 'function' || typeof importDiscoveredBot !== 'function') {
        fail('DPI_DISCOVERED_BOT_UNAVAILABLE', '当前资料库无法核对这份 BOT 配置，请刷新工程列表');
      }
      check();
      const confirmed = await resolveDiscoveredBot(sourceSelection(item));
      check();
      if (confirmed?.eligible !== true || confirmed.ok === false || confirmed.configAvailable === false) {
        fail('DPI_DISCOVERED_BOT_UNAVAILABLE', '这份 BOT 配置已不可导入，请刷新工程列表后重选');
      }
    }
  }
  if (chosen.some(item => item.botRef && !botRefs.has(item.botRef.id))) {
    workspace.projectSources(spaceId);
  }
  const attachment = (project, operationId) => ({ ...workspaceScope, operationId, projectId: project.id,
    botRef: project.botRef, threadIds: [], rootIds: project.roots.map(root => root.id) });
  const confirmProject = project => {
    const currentRoots = new Set(workspace.projectRoots(spaceId, project.id));
    if (project.roots.some(root => !currentRoots.has(root.id) || workspace.root(spaceId, root.id).canonicalPath !== root.path)) {
      fail('DPI_PROJECT_TARGET_CONFLICT', '原导入目录关联已变更');
    }
    if (!project.botRef) return project;
    const operationId = operation(selection.operationId, project.scanProjectId, 'attach');
    if (!workspace.repository.getOperation({ spaceId, operationId })) fail('DPI_OPERATION_CONFLICT', '原 BOT 关联无法确认');
    workspace.attachProfileProject(attachment(project, operationId));
    return { ...project, ...botDetails(project.botRef, project.botCreated === true) };
  };
  const plans = chosen.map(item => {
    const row = rows.get(item.projectId);
    const roots = item.rootPaths.map(folder => row.roots.get(folder));
    if (roots.some(root => root.status !== 'ready')) fail('DPI_CHECKOUT_CHANGED', '工作目录已移动、替换或无法访问，请重新扫描');
    if (item.botRef) botDetails(item.botRef, false);
    const id = action => operation(selection.operationId, item.projectId, action);
    const saved = previous?.intent.targets.find(plan => plan.scanProjectId === item.projectId);
    if (previous && !saved) fail('DPI_OPERATION_CONFLICT', '原导入计划无法确认');
    const createdId = stableId('project', id('create'));
    const target = saved ? saved.projectId : chooseTarget(row, item, roots);
    const projectId = target ?? createdId;
    if (target !== null && !row.existingProjects.some(project => project.id === target) ||
        roots.some(root => root.existingProjects.length && !root.existingProjects.some(project => project.id === projectId))) {
      fail('DPI_PROJECT_TARGET_CONFLICT', '导入期间目录的工程归属发生变化，请核对原记录');
    }
    const priorCreate = target === null && workspace.repository.getOperation({ spaceId, operationId: id('create') });
    if (priorCreate && !active(workspace.read(spaceId, 'Project', createdId))) {
      fail('DPI_PROJECT_TARGET_CONFLICT', '原导入工程已不可用');
    }
    const commonDirectory = verifyWorktrees(row, roots, target);
    return { item, project: row.project, target, projectId, commonDirectory, recommendedProfile: profiles.get(item.projectId),
      roots: roots.map(root => ({ ...root, binding: reuseRoot(root, projectId) })), id };
  });
  if (previous?.status === 'confirmed') {
    const result = previous.steps.find(step => step.stepId === 'complete')?.receipt;
    if (!result) fail('DPI_OPERATION_CONFLICT', '原导入回执无法确认');
    return { ...result, ...workspaceScope, projects: result.projects.map(confirmProject) };
  }
  check();
  if (!previous) workspace.repository.prepareOperation({ spaceId, operationId: requestId, kind,
    intent: { digest, targets: plans.map(({ item, target, recommendedProfile }) => ({ scanProjectId: item.projectId, projectId: target,
      ...(item.profileRevision ? { recommendedProfile } : {}) })),
    ...(selectedStarters.size ? { starters: [...selectedStarters.values()] } : {}) } });
  const projects = [];
  const starterBots = new Map();
  const discoveredBots = new Set();
  for (const { item, project, target, projectId, commonDirectory, roots, id, recommendedProfile } of plans) {
    check();
    const workspaceProject = target === null
      ? workspace.command({ ...workspaceScope, action: 'createProject', operationId: id('create'), name: project.name }).entity
      : workspace.read(spaceId, 'Project', target);
    if (workspaceProject.id !== projectId || !active(workspaceProject)) fail('DPI_PROJECT_TARGET_CONFLICT', '导入目标工程已不可用');
    const receiptRoots = [];
    for (const root of roots) {
      check();
      const current = currentIdentity(inventory, root.scanned);
      if (!current || (root.binding && !sameFilesystemIdentity(root.binding.filesystemIdentity, current))) {
        fail('DPI_CHECKOUT_CHANGED', '工作目录已移动、替换或无法访问，请重新扫描');
      }
      const rootOp = action => operation(selection.operationId, item.projectId, action, root.path);
      const binding = root.binding || workspace.bindRoot({ ...workspaceScope, projectId, operationId: rootOp('bind') }, root.path,
        { sourceType: 'local-discovery-scan', storeId: 'desktop', nativeId: scanId },
        { canonicalPath: root.path, filesystemIdentity: current, commonDirectory }).entity;
      if (root.binding && !workspace.projectRoots(spaceId, projectId).includes(binding.id)) {
        workspace.command({ ...workspaceScope, action: 'relate', operationId: rootOp('link'),
          predicate: 'project_binds_root', subjectRef: reference('Project', projectId), objectRef: reference('RootBinding', binding.id) });
      }
      receiptRoots.push({ id: binding.id, path: binding.canonicalPath, name: binding.name });
    }
    check();
    let botRef = item.botRef, botCreated = false;
    let botProfileApplied;
    if (item.createBot || item.starterProfileId) {
      const starterCreation = starterBots.get(item.starterProfileId);
      const profile = selectedStarters.get(item.starterProfileId) || recommendedProfile;
      const created = starterCreation || await createProjectBot({ projectId, name: workspaceProject.name, guard: check,
        ...(profile ? { recommendedProfile: profile } : {}),
        ...(item.starterProfileId ? { starterProfileId: item.starterProfileId } : {}) });
      check();
      if (created?.ok !== true || !validId(created.botId)) fail('DPI_BOT_CREATE_FAILED', '工程 BOT 未保存，请重试');
      if (profile && typeof created.botProfileApplied !== 'boolean') {
        fail('DPI_BOT_CREATE_FAILED', '暂时无法确认工程 BOT 配置，请重试');
      }
      if (!starterCreation) workspace.projectSources(spaceId);
      if (item.starterProfileId) starterBots.set(item.starterProfileId, created);
      botRef = workspace.botReference(spaceId, created.botId);
      botCreated = !starterCreation && created.reused !== true;
      botProfileApplied = profile ? created.botProfileApplied : undefined;
    }
    if (item.discoveredBotId) {
      const sourceId = item.discoveredBotId;
      const operationId = discoveredOperation(sourceId);
      let imported = readDiscoveredReceipt(sourceId);
      if (!imported) {
        workspace.repository.prepareOperation({ spaceId, operationId, kind: discoveredBotKind, intent: { discoveredBotId: sourceId } });
        const created = await importDiscoveredBot({ ...sourceSelection(item), guard: check });
        check();
        if (created?.ok !== true || !validId(created.botId)) fail('DPI_DISCOVERED_BOT_IMPORT_FAILED', 'BOT 未保存，请重试原导入');
        workspace.projectSources(spaceId);
        assertDiscoveredBotCurrent(created.botId);
        imported = readDiscoveredReceipt(sourceId);
        if (imported && imported.botId !== created.botId) fail('DPI_OPERATION_CONFLICT', '发现 BOT 的导入结果已变化');
        if (!imported) {
          imported = { discoveredBotId: sourceId, botId: created.botId, reused: created.reused === true };
          workspace.repository.recordOperationStep({ spaceId, operationId, stepId: 'imported', status: 'confirmed', receipt: imported });
        }
      }
      botRef = workspace.botReference(spaceId, imported.botId);
      botCreated = !discoveredBots.has(sourceId) && !imported.reused;
      discoveredBots.add(sourceId);
    }
    const imported = { id: projectId, name: workspaceProject.name, scanProjectId: item.projectId, roots: receiptRoots,
      ...(botRef ? botDetails(botRef, botCreated) : { botRef: null }),
      ...(item.starterProfileId ? { starterProfileId: item.starterProfileId } : {}),
      ...(item.discoveredBotId ? { discoveredBotId: item.discoveredBotId } : {}),
      ...(botProfileApplied === undefined ? {} : { botProfileApplied }) };
    if (botRef && !workspace.repository.getOperation({ spaceId, operationId: id('attach') })) {
      workspace.command({ ...attachment(imported, id('attach')), action: 'attachProfileProject' });
    }
    projects.push({ imported, scanProject: project, workspaceProject });
  }
  check();
  const confirmedProjects = [];
  for (const { imported, scanProject, workspaceProject } of projects) {
    const confirmed = confirmProject(imported);
    if (typeof deliverHandoff === 'function') {
      try {
        const handoffReceipt = await deliverHandoff({
          project: confirmed,
          scanProject,
          workspaceProject,
          scope: workspaceScope
        });
        if (handoffReceipt && typeof handoffReceipt === 'object') confirmed.handoff = handoffReceipt;
      } catch (_) {
        // Handoff generation/delivery is non-fatal to transactional workspace root binding
      }
    }
    confirmedProjects.push(confirmed);
  }
  const receipt = { ok: true, ...workspaceScope, scanId, operationId: selection.operationId, projects: confirmedProjects };
  workspace.repository.recordOperationStep({ spaceId, operationId: requestId, stepId: 'complete', status: 'confirmed', receipt });
  workspace.changed(spaceId);
  return receipt;
}

module.exports = { previewDiscoveryProjects, applyDiscoveryProjects };
