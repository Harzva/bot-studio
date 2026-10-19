'use strict';

const { validBotId } = require('./persistence');

const LIMITS = Object.freeze({ bots: 500, spaces: 100, membersPerSpace: 500, nameChars: 120, conversationChars: 160 });

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function record(value, allowed, required, code, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(code, label + ' must be a plain object');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string' || !allowed.includes(key) || !('value' in descriptors[key])) fail(code, label + ' has an unsupported field');
  }
  for (const key of required) if (!Object.hasOwn(descriptors, key)) fail(code, label + ' requires ' + key);
  return Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
}

function list(value, max, code, label, min = 0) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < min || value.length > max) {
    fail(code, label + ' has an invalid size');
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) fail(code, label + ' must be a dense array');
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !('value' in descriptor)) fail(code, label + ' must contain data values');
  }
  return value;
}

function identifier(value, code, label) {
  if (!validBotId(value)) fail(code, label + ' is invalid');
  return value;
}

function conversation(value, code) {
  if (typeof value !== 'string' || value.length > LIMITS.conversationChars ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value) || ['__proto__', 'constructor', 'prototype'].includes(value)) {
    fail(code, 'conversationId is invalid');
  }
  return value;
}

function uniqueIds(value, max, code, label, min = 0) {
  const ids = list(value, max, code, label, min).map(id => identifier(id, code, label + ' entry'));
  if (new Set(ids).size !== ids.length) fail(code, label + ' contains duplicate IDs');
  return ids;
}

function normalizeOrganization(input) {
  const code = 'INVALID_ORGANIZATION';
  const data = record(input, ['primaryBotId', 'botIds', 'spaces'], ['primaryBotId', 'botIds', 'spaces'], code, 'organization');
  const primaryBotId = identifier(data.primaryBotId, code, 'primaryBotId');
  const botIds = uniqueIds(data.botIds, LIMITS.bots, code, 'botIds', 1);
  const bots = new Set(botIds);
  if (!bots.has(primaryBotId)) fail(code, 'primaryBotId must reference a known Bot');
  const spaceIds = new Set(), conversations = new Set();
  const spaces = list(data.spaces, LIMITS.spaces, code, 'spaces').map(raw => {
    const space = record(raw, ['id', 'name', 'leaderBotId', 'memberBotIds', 'groupConversationId'],
      ['id', 'name', 'leaderBotId', 'memberBotIds', 'groupConversationId'], code, 'space');
    const id = identifier(space.id, code, 'space.id');
    if (spaceIds.has(id)) fail(code, 'spaces contains duplicate IDs');
    spaceIds.add(id);
    if (typeof space.name !== 'string' || !space.name.trim() || space.name.length > LIMITS.nameChars || /[\u0000-\u001f\u007f]/.test(space.name)) {
      fail(code, 'space.name is invalid');
    }
    const memberBotIds = uniqueIds(space.memberBotIds, LIMITS.membersPerSpace, code, 'memberBotIds', 1);
    if (memberBotIds.some(botId => !bots.has(botId))) fail(code, 'space members must reference known Bots');
    const leaderBotId = identifier(space.leaderBotId, code, 'leaderBotId');
    if (!memberBotIds.includes(leaderBotId)) fail(code, 'leaderBotId must be a space member');
    const groupConversationId = conversation(space.groupConversationId, code);
    if (conversations.has(groupConversationId)) fail(code, 'spaces must have distinct groupConversationIds');
    conversations.add(groupConversationId);
    return { id, name: space.name.trim(), leaderBotId, memberBotIds, groupConversationId };
  });
  return { primaryBotId, botIds, spaces };
}

// The issuer is a trusted-host boundary. Model/tool arguments must never call
// issue directly; they may only use the handle bound by their current session.
function createScopeResolver(getOrganization) {
  if (typeof getOrganization !== 'function') fail('INVALID_ORGANIZATION', 'getOrganization must be a function');
  const handles = new WeakMap();

  function resolveKnown(value) {
    const organization = normalizeOrganization(getOrganization());
    if (!organization.botIds.includes(value.botId)) fail('SCOPE_DENIED', 'Bot is no longer available');
    const space = value.orgSpaceId === null ? null : organization.spaces.find(item => item.id === value.orgSpaceId);
    if (value.orgSpaceId !== null && (!space || !space.memberBotIds.includes(value.botId))) {
      fail('SCOPE_DENIED', 'Bot is not a member of this space');
    }
    if (value.mode === 'group' && (!space || space.groupConversationId !== value.conversationId)) {
      fail('SCOPE_DENIED', 'Group conversation does not belong to this space');
    }
    if (value.mode === 'private' && organization.spaces.some(item => item.groupConversationId === value.conversationId)) {
      fail('SCOPE_DENIED', 'A group conversation cannot be used as a private session');
    }
    return Object.freeze({ botId: value.botId, orgSpaceId: value.orgSpaceId, conversationId: value.conversationId,
      mode: value.mode, audienceBotIds: Object.freeze(value.mode === 'group' ? [...space.memberBotIds] : [value.botId]),
      primaryBotId: organization.primaryBotId });
  }

  function issue(input) {
    const code = 'INVALID_SCOPE';
    const value = record(input, ['botId', 'orgSpaceId', 'conversationId', 'mode'],
      ['botId', 'orgSpaceId', 'conversationId', 'mode'], code, 'scope');
    identifier(value.botId, code, 'botId');
    if (value.orgSpaceId !== null) identifier(value.orgSpaceId, code, 'orgSpaceId');
    conversation(value.conversationId, code);
    if (!['private', 'group'].includes(value.mode)) fail(code, 'scope.mode is invalid');
    if (value.mode === 'group' && value.orgSpaceId === null) fail(code, 'Group scope requires orgSpaceId');
    resolveKnown(value);
    const handle = Object.freeze(Object.create(null));
    handles.set(handle, Object.freeze(value));
    return handle;
  }

  function resolve(handle) {
    if (!handle || typeof handle !== 'object' || !handles.has(handle)) fail('INVALID_SCOPE', 'Scope handle was not issued by this resolver');
    return resolveKnown(handles.get(handle));
  }

  return Object.freeze({ issue, resolve });
}

function canDelegate(input, request) {
  const organization = normalizeOrganization(input), code = 'INVALID_DELEGATION';
  const args = record(request, ['fromBotId', 'toBotId', 'orgSpaceId'], ['fromBotId', 'toBotId'], code, 'delegation');
  identifier(args.fromBotId, code, 'fromBotId');
  identifier(args.toBotId, code, 'toBotId');
  const orgSpaceId = args.orgSpaceId === undefined ? null : args.orgSpaceId;
  if (orgSpaceId !== null) identifier(orgSpaceId, code, 'orgSpaceId');
  if (args.fromBotId === args.toBotId || !organization.botIds.includes(args.fromBotId) || !organization.botIds.includes(args.toBotId)) return false;
  const space = orgSpaceId === null ? null : organization.spaces.find(item => item.id === orgSpaceId);
  if (orgSpaceId !== null && (!space || !space.memberBotIds.includes(args.toBotId))) return false;
  if (args.fromBotId === organization.primaryBotId) return true;
  return Boolean(space && space.leaderBotId === args.fromBotId && space.memberBotIds.includes(args.toBotId));
}

module.exports = { LIMITS, normalizeOrganization, createScopeResolver, canDelegate };
