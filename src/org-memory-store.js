'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { acquireNodeInstanceLock } = require('./node-instance-lock');
const { readProfileFile, MAX_PROFILE_BYTES } = require('./meta-profile-host');
const { writeJson, validBotId } = require('./persistence');
const { normalizeOrganization, createScopeResolver } = require('./organization-scopes');
const { normalizeMemoryState, applyMemoryCommand, queryMemories, getMemory } = require('./scoped-memory-core');

const SCHEMA = 'openbot.org-memory/1';
const FILE_NAME = 'organization-memory.json';

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function exists(file) {
  try { return fs.lstatSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}
function regularOrMissing(file) {
  const stat = exists(file);
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
    fail('UNSAFE_FILE', 'Organization memory requires private regular files without links.');
  }
  return stat;
}
function privateDirectory(home) {
  const stat = exists(home);
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink() ||
      stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
    fail('UNSAFE_HOME', 'The storage home must be an owned private directory without a final symlink.');
  }
  return stat;
}
function normalizeSnapshot(input) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).sort().join(',') !== 'memory,organization,retiredMemberships,revision,schema' ||
      input.schema !== SCHEMA || !Number.isSafeInteger(input.revision) || input.revision < 0) {
    fail('INVALID_STORE', 'Unsupported organization memory document.');
  }
  const organization = normalizeOrganization(input.organization);
  if (!Array.isArray(input.retiredMemberships) || input.retiredMemberships.length > 50000 ||
      Object.keys(input.retiredMemberships).length !== input.retiredMemberships.length) {
    fail('INVALID_STORE', 'Invalid membership revocation history.');
  }
  const seen = new Set();
  const retiredMemberships = input.retiredMemberships.map(item => {
    if (!item || Object.getPrototypeOf(item) !== Object.prototype || Object.keys(item).sort().join(',') !== 'botId,orgSpaceId' ||
        !validBotId(item.botId) || !validBotId(item.orgSpaceId) || !organization.botIds.includes(item.botId) ||
        !organization.spaces.some(space => space.id === item.orgSpaceId)) fail('INVALID_STORE', 'Invalid retired membership.');
    const key = item.orgSpaceId + ':' + item.botId;
    if (seen.has(key) || organization.spaces.find(space => space.id === item.orgSpaceId).memberBotIds.includes(item.botId)) {
      fail('INVALID_STORE', 'Retired membership cannot be silently restored.');
    }
    seen.add(key);
    return { orgSpaceId: item.orgSpaceId, botId: item.botId };
  });
  return { schema: SCHEMA, revision: input.revision, organization,
    retiredMemberships, memory: normalizeMemoryState(input.memory, organization) };
}

// This local host API is not a network authentication boundary. Only the host
// may issue scopes or inspect the full snapshot; model tools receive handles.
async function openOrgMemoryStore({ home, organization, persist = writeJson } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) fail('INVALID_HOME', 'An explicit absolute home is required.');
  if (typeof persist !== 'function') fail('INVALID_WRITER', 'Invalid persistence adapter.');
  const priorHome = privateDirectory(home);
  if (!priorHome && organization === undefined) fail('NOT_INITIALIZED', 'Initialize this organization memory home first.');
  const lock = await acquireNodeInstanceLock(home);
  let closed = false, closeRequested = false, closeAttempt = null, unavailable = false, state;
  const file = path.join(lock.home, FILE_NAME);
  function ready() {
    if (closed || closeRequested) fail('CLOSED', 'Organization memory store is closed or awaiting lock release.');
    if (unavailable) fail('RECOVERY_REQUIRED', 'A write was not confirmed. Close and inspect the durable document before continuing.');
  }
  function commit(next) {
    ready();
    const normalized = normalizeSnapshot(next);
    if (Buffer.byteLength(JSON.stringify(normalized)) > MAX_PROFILE_BYTES) fail('STORE_LIMIT', 'Organization memory document is too large.');
    regularOrMissing(file);
    regularOrMissing(file + '.bak');
    try {
      persist(file, normalized);
      const fd = fs.openSync(lock.home, fs.constants.O_RDONLY);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      // Detect injected/partial writers before publishing the in-process state.
      const saved = normalizeSnapshot(readProfileFile(file));
      if (JSON.stringify(saved) !== JSON.stringify(normalized)) throw new Error('unconfirmed durable write');
      state = normalized;
    } catch (error) {
      unavailable = true;
      fail('RECOVERY_REQUIRED', 'Organization memory write could not be confirmed; no further access is allowed in this instance.');
    }
  }
  try {
    const currentHome = privateDirectory(home);
    privateDirectory(lock.home);
    if (!currentHome || (priorHome && (currentHome.ino !== priorHome.ino || currentHome.dev !== priorHome.dev))) {
      fail('UNSAFE_HOME', 'Storage directory changed while acquiring its lock.');
    }
    const stat = regularOrMissing(file);
    regularOrMissing(file + '.bak');
    if (stat) {
      if (organization !== undefined) fail('ALREADY_INITIALIZED', 'This organization memory home already exists.');
      try { state = normalizeSnapshot(readProfileFile(file)); }
      catch (_) { fail('RECOVERY_REQUIRED', 'Cannot safely read organization memory; no backup was silently restored.'); }
    } else {
      if (exists(file + '.bak')) fail('RECOVERY_REQUIRED', 'The main document is missing but a backup exists; refusing to restore old grants or deleted memories.');
      if (organization === undefined) fail('NOT_INITIALIZED', 'Initialize this organization memory home first.');
      commit({ schema: SCHEMA, revision: 0, organization, retiredMemberships: [], memory: { records: [] } });
    }
    const newResolver = () => createScopeResolver(() => { ready(); return state.organization; });
    let scopes = newResolver();
    return Object.freeze({
      home: lock.home,
      issueScope(input) { ready(); return scopes.issue(input); },
      query(scope, options) { ready(); return queryMemories(state.memory, scopes.resolve(scope), state.organization, options); },
      get(scope, memoryId) { ready(); return getMemory(state.memory, scopes.resolve(scope), state.organization, memoryId); },
      apply(scope, command) {
        ready();
        const resolved = scopes.resolve(scope);
        const memory = applyMemoryCommand(state.memory, command, resolved, state.organization);
        if (state.revision === Number.MAX_SAFE_INTEGER) fail('REVISION_LIMIT', 'Store revision limit reached.');
        commit({ ...state, revision: state.revision + 1, memory });
        return { revision: state.revision };
      },
      replaceOrganization(scope, nextOrganization, expectedRevision) {
        ready();
        const actor = scopes.resolve(scope);
        if (actor.botId !== state.organization.primaryBotId) fail('FORBIDDEN', 'Only the global primary Bot may change organization membership.');
        if (expectedRevision !== state.revision) fail('STALE_REVISION', 'Organization memory changed; reload before editing.');
        const next = normalizeOrganization(nextOrganization);
        // Deleting identities/spaces requires a separate lifecycle transaction.
        if (state.organization.primaryBotId !== next.primaryBotId ||
            state.organization.botIds.some(id => !next.botIds.includes(id)) ||
            state.organization.spaces.some(space => !next.spaces.some(candidate => candidate.id === space.id))) {
          fail('LIFECYCLE_REQUIRED', 'Changing the primary or deleting Bots/spaces requires a separate lifecycle operation.');
        }
        if (state.retiredMemberships.some(item => next.spaces.find(space => space.id === item.orgSpaceId).memberBotIds.includes(item.botId))) {
          fail('MEMBERSHIP_REJOIN_REQUIRED', 'Rejoining a retired membership requires an explicit history reauthorization flow, not supported by this core version.');
        }
        const retiredMemberships = [...state.retiredMemberships];
        for (const space of state.organization.spaces) {
          const nextSpace = next.spaces.find(candidate => candidate.id === space.id);
          for (const botId of space.memberBotIds) if (!nextSpace.memberBotIds.includes(botId)) retiredMemberships.push({ orgSpaceId: space.id, botId });
        }
        if (state.revision === Number.MAX_SAFE_INTEGER) fail('REVISION_LIMIT', 'Store revision limit reached.');
        commit({ ...state, revision: state.revision + 1, organization: next, retiredMemberships });
        // No pre-change capability is valid after an organization edit. The
        // trusted host must bind a fresh scope to its current verified session.
        scopes = newResolver();
        return { revision: state.revision };
      },
      snapshot() { ready(); return clone(state); },
      async close() {
        if (closed) return;
        if (closeAttempt) return closeAttempt;
        closeRequested = true;
        closeAttempt = lock.release().then(() => { closed = true; }).catch(() => {
          fail('LOCK_RELEASE_FAILED', 'Lock release was not confirmed; this instance remains closed to access. Retry close or exit this local process.');
        }).finally(() => { closeAttempt = null; });
        return closeAttempt;
      }
    });
  } catch (error) {
    await lock.release();
    throw error;
  }
}

module.exports = { openOrgMemoryStore, normalizeSnapshot, SCHEMA, FILE_NAME };
