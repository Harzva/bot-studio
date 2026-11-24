'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');
const { parseFilesystemIdentity } = require('./fs-identity');

function directoryIdentityKey(root, platform = process.platform) {
  if (platform === 'darwin' && root.hostId === 'local') {
    const parsed = parseFilesystemIdentity(root.filesystemIdentity);
    if (parsed) return 'darwin:' + parsed.ino + ':' + parsed.birthtime;
  }
  return root.filesystemIdentity;
}

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const key = (...parts) => JSON.stringify(parts);
const opaqueId = (type, ...parts) => type + '_' + createHash('sha256').update(key(...parts)).digest('hex').slice(0, 40);
const validRef = value => typeof value === 'string' && /^[a-z0-9_.:-]{1,1024}$/i.test(value);
const validPath = value => typeof value === 'string' && value.length <= 8192 && !value.includes('\0') &&
  path.isAbsolute(value) && path.resolve(value) === value;

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function isVerifiedRoot(root) {
  return root?.type === 'RootBinding' && validRef(root.id) && validRef(root.hostId) &&
    root.status === 'online' && root.online !== false && !root.revokedAt && !root.archivedAt && !root.deletedAt &&
    validPath(root.canonicalPath) && typeof root.filesystemIdentity === 'string' &&
    /^[0-9]+:[0-9]+:[0-9]+(?:\.[0-9]+)?$/.test(root.filesystemIdentity);
}

function worktreeObservation(root, spaceId) {
  const worktree = root.worktree;
  if (worktree?.evidence !== 'git-rev-parse' ||
      ![worktree.topLevel, worktree.gitDirectory, worktree.commonDirectory].every(validPath) ||
      !(root.canonicalPath === worktree.topLevel || isInside(worktree.topLevel, root.canonicalPath))) return null;
  return {
    id: opaqueId('worktree', spaceId, root.hostId, worktree.topLevel, worktree.gitDirectory, worktree.commonDirectory),
    groupId: opaqueId('worktree_group', spaceId, root.hostId, worktree.commonDirectory),
    topLevel: worktree.topLevel,
    gitDirectory: worktree.gitDirectory
  };
}

function parentRelations(directories, locators) {
  const edges = [];
  for (const directory of directories.values()) {
    let nearestDistance = Infinity;
    const nearest = new Set();
    for (const [locatorKey, locator] of directory.locators) {
      if (locators.get(locatorKey) !== directory.id) continue;
      let current = locator.path;
      for (let distance = 1; ; distance++) {
        const parent = path.dirname(current);
        if (parent === current) break;
        const parentId = locators.get(key(locator.hostId, parent));
        if (parentId && parentId !== directory.id) {
          if (distance < nearestDistance) {
            nearest.clear();
            nearestDistance = distance;
          }
          if (distance === nearestDistance) nearest.add(parentId);
          break;
        }
        current = parent;
      }
    }
    if (nearest.size === 1) edges.push({ parentDirectoryId: [...nearest][0], childDirectoryId: directory.id });
  }
  return edges.sort((a, b) => compare(a.childDirectoryId, b.childDirectoryId));
}

function groupWorktrees(directories) {
  const groups = new Map();
  for (const directory of directories.values()) {
    if (directory.worktreeObservations.size !== 1) continue;
    const [observation] = directory.worktreeObservations.values();
    if (!groups.has(observation.groupId)) groups.set(observation.groupId, new Map());
    const worktrees = groups.get(observation.groupId);
    if (!worktrees.has(observation.id)) worktrees.set(observation.id, { ...observation, directoryIds: [] });
    worktrees.get(observation.id).directoryIds.push(directory.id);
  }
  const facts = [];
  for (const [id, worktrees] of groups) {
    const entries = [...worktrees.values()];
    if (entries.length < 2 || new Set(entries.map(row => row.topLevel)).size !== entries.length ||
        new Set(entries.map(row => row.gitDirectory)).size !== entries.length) continue;
    facts.push({ id, worktrees: entries.map(row => ({ id: row.id, directoryIds: row.directoryIds.sort(compare) }))
      .sort((a, b) => compare(a.id, b.id)) });
    for (const worktree of entries) for (const directoryId of worktree.directoryIds) directories.get(directoryId).worktreeGroupId = id;
  }
  return facts.sort((a, b) => compare(a.id, b.id));
}

// A read-only projection of host-checked roots with aliases matched by the host.
// Relation evidence never expands the set of roots that the caller authorized.
function projectDirectoryFacts({ spaceId, roots, aliases = [], platform = process.platform }) {
  if (!validRef(spaceId) || !Array.isArray(roots) || !Array.isArray(aliases)) throw new TypeError('Invalid project directory scope or observations');
  const rootOwners = new Map();
  const locators = new Map();
  const directories = new Map();
  for (const root of roots) {
    if (!isVerifiedRoot(root) || (root.spaceId != null && root.spaceId !== spaceId)) continue;
    const directoryId = opaqueId('directory', spaceId, root.hostId, directoryIdentityKey(root, platform));
    const locatorKey = key(root.hostId, root.canonicalPath);
    if (locators.has(locatorKey) && locators.get(locatorKey) !== directoryId) locators.set(locatorKey, null);
    else locators.set(locatorKey, directoryId);
    if (rootOwners.has(root.id) && rootOwners.get(root.id) !== directoryId) rootOwners.set(root.id, null);
    else rootOwners.set(root.id, directoryId);
    if (!directories.has(directoryId)) directories.set(directoryId, {
      id: directoryId, rootIds: new Set(), aliases: new Map(), locators: new Map(), worktreeObservations: new Map(), worktreeGroupId: null
    });
    const directory = directories.get(directoryId);
    directory.rootIds.add(root.id);
    directory.locators.set(locatorKey, { hostId: root.hostId, path: root.canonicalPath });
    const worktree = worktreeObservation(root, spaceId);
    if (worktree) directory.worktreeObservations.set(worktree.id, worktree);
  }
  for (const directory of directories.values()) {
    for (const rootId of directory.rootIds) if (rootOwners.get(rootId) !== directory.id) directory.rootIds.delete(rootId);
    if (directory.rootIds.size === 0) directories.delete(directory.id);
  }
  for (const [locatorKey, directoryId] of locators) if (!directories.has(directoryId)) locators.delete(locatorKey);
  for (const alias of aliases) {
    const directory = directories.get(rootOwners.get(alias?.rootId));
    if (!directory || !validRef(alias.sourceId) || !validRef(alias.projectId)) continue;
    const runtime = validRef(alias.runtime) ? alias.runtime : null;
    const name = typeof alias.name === 'string' ? alias.name.trim().slice(0, 256) : '';
    const label = name && !path.posix.isAbsolute(name) && !path.win32.isAbsolute(name) && !name.includes('\0') ? name : null;
    directory.aliases.set(key(alias.sourceId, alias.projectId, runtime, label), {
      sourceId: alias.sourceId, projectId: alias.projectId, name: label, runtime
    });
  }
  const worktreeGroups = groupWorktrees(directories);
  return {
    directories: [...directories.values()].map(directory => ({
      id: directory.id, rootIds: [...directory.rootIds].sort(compare),
      aliases: [...directory.aliases.entries()].sort(([a], [b]) => compare(a, b)).map(([, alias]) => alias),
      worktreeGroupId: directory.worktreeGroupId
    })).sort((a, b) => compare(a.id, b.id)),
    parents: parentRelations(directories, locators),
    worktreeGroups
  };
}

module.exports = { projectDirectoryFacts };
