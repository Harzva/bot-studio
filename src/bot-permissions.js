'use strict';

const { primaryIdentity } = require('./primary-identity');
const { validBotId } = require('./persistence');

// The role grants capabilities; flags never allocate an execution environment.
// Resolve the Bot from owned state instead of trusting a caller's Bot object.
const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isPresent = value => value !== undefined && value !== null;

function validProjectId(raw) {
  if (typeof raw !== 'string' || /[\0\r\n]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200 || PROTOTYPE_POLLUTION_KEYS.has(trimmed)) return null;
  return trimmed;
}

function extractProjectScopeInput(container) {
  if (!container || typeof container !== 'object') return null;
  if (isPresent(container.scope)) return container.scope;
  if (isPresent(container.primaryProjectId) || isPresent(container.thread)) {
    return {
      ...(isPresent(container.primaryProjectId) ? { primaryProjectId: container.primaryProjectId } : {}),
      ...(isPresent(container.thread) ? { thread: container.thread } : {}),
      ...(isPresent(container.boundRootPath) ? { boundRootPath: container.boundRootPath } : {}),
      ...(isPresent(container.canonicalPath) ? { canonicalPath: container.canonicalPath } : {})
    };
  }
  return null;
}

function parseProjectScope(scope) {
  if (!isPresent(scope)) return { kind: 'unscoped', projectScope: null };
  if (typeof scope !== 'object' || Array.isArray(scope) || Object.hasOwn(scope, '__proto__')) {
    return { kind: 'invalid', projectScope: null };
  }
  if (isPresent(scope.thread) && (typeof scope.thread !== 'object' || Array.isArray(scope.thread) || Object.hasOwn(scope.thread, '__proto__'))) {
    return { kind: 'invalid', projectScope: null };
  }
  const hasDirect = isPresent(scope.primaryProjectId);
  const hasThread = isPresent(scope.thread?.primaryProjectId);
  if (!hasDirect && !hasThread) return { kind: 'unscoped', projectScope: null };
  const directId = hasDirect ? validProjectId(scope.primaryProjectId) : null;
  const threadId = hasThread ? validProjectId(scope.thread.primaryProjectId) : null;
  if ((hasDirect && !directId) || (hasThread && !threadId) || (hasDirect && hasThread && directId !== threadId)) {
    return { kind: 'invalid', projectScope: null };
  }
  const scopedProjectId = directId || threadId;
  const rawRoot = scope.boundRootPath ?? scope.canonicalPath ?? null;
  if (isPresent(rawRoot) && (typeof rawRoot !== 'string' || rawRoot.includes('\0'))) {
    return { kind: 'invalid', projectScope: null };
  }
  const boundRootPath = typeof rawRoot === 'string' && rawRoot.trim() ? rawRoot.trim() : null;
  return { kind: 'project', projectScope: { scopedProjectId, ...(boundRootPath ? { boundRootPath } : {}) } };
}

function effectiveBotPermissions(state, botOrId, scope = null) {
  const id = typeof botOrId === 'string' ? botOrId : botOrId && botOrId.id;
  const parsed = parseProjectScope(scope);
  if (parsed.kind === 'invalid') {
    return { manageBots: false, container: false, screen: false, desktop: false, invalidProjectScope: true };
  }
  const projectScope = parsed.projectScope;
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

module.exports = { effectiveBotPermissions, revisionOf, nextPermissionRevision, parseProjectScope, extractProjectScopeInput };
