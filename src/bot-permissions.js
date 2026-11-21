'use strict';

const { primaryIdentity } = require('./primary-identity');
const { validBotId } = require('./persistence');

// The role grants capabilities; flags never allocate an execution environment.
// Resolve the Bot from owned state instead of trusting a caller's Bot object.
function normalizeProjectScope(scope) {
  if (!scope || typeof scope !== 'object') return null;
  const rawProjectId = scope.primaryProjectId ?? scope.thread?.primaryProjectId;
  if (typeof rawProjectId !== 'string') return null;
  const trimmed = rawProjectId.trim();
  if (!trimmed || ['__proto__', 'constructor', 'prototype'].includes(trimmed)) return null;
  const rawRoot = scope.boundRootPath ?? scope.canonicalPath ?? null;
  const boundRootPath = typeof rawRoot === 'string' && rawRoot.trim() ? rawRoot.trim() : null;
  return { scopedProjectId: trimmed, ...(boundRootPath ? { boundRootPath } : {}) };
}

function effectiveBotPermissions(state, botOrId, scope = null) {
  const id = typeof botOrId === 'string' ? botOrId : botOrId && botOrId.id;
  const projectScope = normalizeProjectScope(scope);
  if (!validBotId(id)) {
    return projectScope
      ? { manageBots: false, container: false, screen: false, desktop: false, ...projectScope }
      : { manageBots: false, container: false, screen: false, desktop: false };
  }
  const matches = (Array.isArray(state && state.bots) ? state.bots : []).filter(bot => bot && bot.id === id);
  if (matches.length !== 1) {
    return projectScope
      ? { manageBots: false, container: false, screen: false, desktop: false, ...projectScope }
      : { manageBots: false, container: false, screen: false, desktop: false };
  }
  if (projectScope) {
    // Server-side narrowing: inside a project-scoped Thread, even primaryBotId
    // loses global manageBots, container, screen, and desktop privileges.
    return { manageBots: false, container: false, screen: false, desktop: false, ...projectScope };
  }
  const bot = matches[0], primary = primaryIdentity(state);
  const manages = primary.primaryStatus === 'ready' && primary.primaryBotId === bot.id;
  return { manageBots: manages, container: manages || bot.containerEnabled === true,
    screen: manages || bot.toolsEnabled === true, desktop: bot.desktopEnabled === true };
}

function revisionOf(bot) {
  return Number.isSafeInteger(bot && bot.permissionRevision) && bot.permissionRevision >= 0 ? bot.permissionRevision : 0;
}

function nextPermissionRevision(bot) {
  const revision = revisionOf(bot);
  if (revision === Number.MAX_SAFE_INTEGER) {
    throw Object.assign(new Error('权限版本已用尽，不能继续修改权限'), { code: 'PERMISSION_REVISION_EXHAUSTED' });
  }
  return revision + 1;
}

module.exports = { effectiveBotPermissions, revisionOf, nextPermissionRevision };
