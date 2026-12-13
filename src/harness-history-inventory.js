'use strict';

const path = require('node:path');
const { CATALOG } = require('./agent-history-catalog');

const RUNTIMES = new Set(CATALOG.map(source => source.runtime));
const MAX_SOURCES = 32;
const MAX_PROJECTS_PER_SOURCE = 500;
const MAX_ROOTS_PER_PROJECT = 64;
const MAX_LOOKUP_MS = 15_000;
const UNKNOWN_COUNTS = Object.freeze({ projectCount: null, sessionCount: null, activeSessionCount: null, archivedSessionCount: null });
const READABLE = new Set(['available', 'partial']);
const SOURCE_STATUSES = new Set([...READABLE, 'offline', 'unavailable', 'unsupported', 'corrupt']);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,511}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function observedSum(values) {
  let total = null;
  for (const value of values) {
    if (value === null) continue;
    total = (total ?? 0) + value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

function canonicalPath(value) {
  return typeof value === 'string' && value.length <= 8192 && !value.includes('\0') && path.isAbsolute(value) && path.resolve(value) === value;
}

function approvedByPath(roots) {
  const admitted = new Map();
  for (const root of roots) {
    const directory = root?.canonicalPath ?? root?.path;
    if (!id(root?.id) || root.hostId !== 'local' || root.status !== 'online' || root.revokedAt || root.archivedAt || root.deletedAt || !canonicalPath(directory)) continue;
    if (!admitted.has(directory)) admitted.set(directory, new Set());
    admitted.get(directory).add(root.id);
  }
  return admitted;
}

function cleanLabel(value) {
  const label = typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 160) : '';
  return label && !path.isAbsolute(label) && !/^[a-z]+:\/\//i.test(label) ? label : null;
}

function relationshipLabel(value) {
  const label = cleanLabel(typeof value === 'string' ? value.replace(/[\u202a-\u202e\u2066-\u2069]/g, '') : value);
  return label && !/[\\/]/.test(label) ? label : null;
}

function relationshipSourceFields(source, relationshipProjects = [], unassigned) {
  return { label: relationshipLabel(source.label), relationshipProjects,
    unassigned: { threadCount: count(unassigned?.threadCount), archivedThreadCount: count(unassigned?.archivedThreadCount),
      unknownCount: count(unassigned?.unknownCount) } };
}

function emptySource(source, coverage, counts = UNKNOWN_COUNTS, relationshipMap = false) {
  const knownEmpty = counts.projectCount === 0 && counts.sessionCount === 0;
  return { sourceId: source.id, status: SOURCE_STATUSES.has(source.status) ? source.status : 'unavailable', coverage,
    ...counts, checkoutCount: counts.projectCount, projects: [],
    ...(relationshipMap ? relationshipSourceFields(source, [],
      knownEmpty ? { threadCount: 0, archivedThreadCount: 0, unknownCount: 0 } : null) : {}) };
}

function checkoutCount(projects, checkoutPaths) {
  return new Set(projects.flatMap(project => project.rootIds.map(rootId => checkoutPaths.get(rootId)))).size;
}

function relationshipProjectRows(source, response, approved) {
  const projects = new Map();
  const conflicts = new Set();
  const catalogComplete = source.status === 'available' && response.source.status === 'available' && response.truncated !== true &&
    !(Array.isArray(response.warnings) && response.warnings.length > 0) && response.projects.length <= MAX_PROJECTS_PER_SOURCE;
  for (const project of response.projects.slice(0, MAX_PROJECTS_PER_SOURCE)) {
    if (!id(project?.id) || project.sourceId !== source.id) continue;
    const declaredRoots = Array.isArray(project.roots) ? project.roots : [];
    const directories = [...new Set(declaredRoots.slice(0, MAX_ROOTS_PER_PROJECT).filter(canonicalPath))].sort();
    const rootIds = [...new Set(directories.flatMap(directory => [...(approved.get(directory) ?? [])]))].sort();
    const active = count(project.threadCount), archived = count(project.archivedThreadCount);
    const sessionCount = active !== null && archived !== null ? observedSum([active, archived]) : null;
    const rootsCovered = declaredRoots.length > 0 && declaredRoots.length <= MAX_ROOTS_PER_PROJECT &&
      declaredRoots.every(directory => approved.has(directory));
    const row = { sourceProjectId: project.id, name: relationshipLabel(project.name), rootIds, sessionCount,
      activeSessionCount: active, archivedSessionCount: archived,
      coverage: catalogComplete && rootsCovered && sessionCount !== null ? 'complete' : 'partial' };
    // Two different native locator sets with the same source project ID
    // cannot establish a shared project or its source totals.
    const signature = JSON.stringify([row, directories, declaredRoots.length]);
    const previous = projects.get(project.id);
    if (previous && previous.signature !== signature) conflicts.add(project.id);
    else if (!previous) projects.set(project.id, { row, signature });
  }
  return [...projects.values()].map(entry => entry.row).filter(row => !conflicts.has(row.sourceProjectId));
}

function projectRows(source, response, approved, checkoutPaths, relationshipMap) {
  const aliases = new Map();
  const conflicts = new Set();
  let partial = source.status !== 'available' || response.source?.status !== 'available' || response.truncated === true ||
    (Array.isArray(response.warnings) && response.warnings.length > 0) || response.projects.length > MAX_PROJECTS_PER_SOURCE;
  for (const project of response.projects.slice(0, MAX_PROJECTS_PER_SOURCE)) {
    if (!id(project?.id) || project.sourceId !== source.id || !Array.isArray(project.roots) || !project.roots.length) {
      partial = true;
      continue;
    }
    const directories = [...new Set(project.roots.slice(0, MAX_ROOTS_PER_PROJECT))];
    const rootIds = [...new Set(directories.flatMap(directory => [...(approved.get(directory) ?? [])]))].sort();
    const exact = directories.every(directory => approved.has(directory)) && project.roots.length <= MAX_ROOTS_PER_PROJECT;
    const active = exact ? count(project.threadCount) : null;
    const archived = exact ? count(project.archivedThreadCount) : null;
    const complete = exact && active !== null && archived !== null;
    if (!complete || !rootIds.length) partial = true;
    // Remember even an out-of-scope row's ID. A conflicting duplicate must
    // never contribute a second alias or attach mixed-scope session counts.
    const row = { sourceProjectId: project.id, name: cleanLabel(project.name), rootIds,
      sessionCount: observedSum([active, archived]), activeSessionCount: active, archivedSessionCount: archived,
      coverage: complete ? 'complete' : 'partial' };
    const previous = aliases.get(project.id);
    if (previous && JSON.stringify(previous) !== JSON.stringify(row)) {
      conflicts.add(project.id);
      partial = true;
    } else if (!previous) aliases.set(project.id, row);
  }
  const projects = [...aliases.values()].filter(row => row.rootIds.length && !conflicts.has(row.sourceProjectId));
  const unassigned = response.unassigned;
  if ((count(unassigned?.threadCount) ?? 0) > 0 || (count(unassigned?.archivedThreadCount) ?? 0) > 0 ||
      (count(unassigned?.unknownCount) ?? 0) > 0) partial = true;
  const fullProjectCount = count(response.source?.projectCount) ?? count(source.projectCount);
  const fullThreadCount = count(response.source?.threadCount) ?? count(source.threadCount);
  const measuredSessions = observedSum(projects.map(project => project.sessionCount));
  if (fullProjectCount !== projects.length || fullThreadCount !== (measuredSessions ?? 0)) partial = true;
  const zero = partial ? null : 0;
  return { sourceId: source.id, status: source.status, coverage: partial ? 'partial' : 'complete',
    projectCount: projects.length || zero, sessionCount: measuredSessions ?? zero,
    activeSessionCount: observedSum(projects.map(project => project.activeSessionCount)) ?? zero,
    archivedSessionCount: observedSum(projects.map(project => project.archivedSessionCount)) ?? zero,
    checkoutCount: checkoutCount(projects, checkoutPaths) || zero, projects,
    ...(relationshipMap ? relationshipSourceFields(source, relationshipProjectRows(source, response, approved), unassigned) : {}) };
}

async function readSource(source, approved, checkoutPaths, readHost, relationshipMap) {
  if (!READABLE.has(source.status)) return emptySource(source, 'unavailable', UNKNOWN_COUNTS, relationshipMap);
  if (source.status === 'available' && source.projectCount === 0 && source.threadCount === 0) {
    return emptySource(source, 'complete', { projectCount: 0, sessionCount: 0, activeSessionCount: 0, archivedSessionCount: 0 }, relationshipMap);
  }
  if (!approved.size && !relationshipMap) return emptySource(source, 'partial');
  try {
    const response = await readHost({ action: 'projects', sourceId: source.id });
    if (response?.ok === false || !Array.isArray(response?.projects) || response.source?.id !== source.id ||
        response.source?.sourceType !== source.sourceType || !READABLE.has(response.source.status)) {
      return emptySource(source, 'unavailable', UNKNOWN_COUNTS, relationshipMap);
    }
    return projectRows(source, response, approved, checkoutPaths, relationshipMap);
  } catch (_) {
    return emptySource(source, 'unavailable', UNKNOWN_COUNTS, relationshipMap);
  }
}

// Only the trusted history worker and currently authorized RootBinding rows
// enter this projection. Comparing existing canonical paths performs no extra
// filesystem access. Source project labels remain independent of Studio's
// project identity, and the returned counts never open or sum conversation bodies.
async function readHarnessHistoryInventory({ readHost, approvedRoots = [], now = Date.now, relationshipMap = false } = {}) {
  if (typeof readHost !== 'function' || !Array.isArray(approvedRoots) || typeof now !== 'function' ||
      typeof relationshipMap !== 'boolean') throw new TypeError('Harness history inventory requires a trusted reader and roots');
  const startedAt = performance.now();
  const approved = approvedByPath(approvedRoots);
  const checkoutPaths = new Map([...approved].flatMap(([directory, rootIds]) => [...rootIds].map(rootId => [rootId, directory])));
  const result = { schemaVersion: 1, observedAt: now(), status: 'unavailable', harnesses: [] };
  let response;
  try { response = await readHost({ action: 'sources' }); } catch (_) { return result; }
  if (response?.ok === false || !Array.isArray(response?.sources)) return result;
  const grouped = new Map();
  let partial = response.sources.length > MAX_SOURCES;
  const known = new Map();
  const conflicting = new Set();
  for (const source of response.sources.slice(0, MAX_SOURCES)) {
    if (!id(source?.id) || !RUNTIMES.has(source.sourceType)) { partial = true; continue; }
    const previous = known.get(source.id);
    if (!previous) known.set(source.id, source);
    else if (previous.sourceType !== source.sourceType || previous.status !== source.status ||
        count(previous.projectCount) !== count(source.projectCount) || count(previous.threadCount) !== count(source.threadCount)) {
      conflicting.add(source.id);
      partial = true;
    }
  }
  for (const source of known.values()) {
    if (conflicting.has(source.id)) continue;
    const key = 'agent:' + source.sourceType;
    const entry = performance.now() - startedAt >= MAX_LOOKUP_MS && READABLE.has(source.status)
      ? emptySource(source, 'partial', UNKNOWN_COUNTS, relationshipMap) : await readSource(source, approved, checkoutPaths, readHost, relationshipMap);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(entry);
  }
  for (const [id, sources] of grouped) {
    const unavailable = sources.every(source => source.coverage === 'unavailable');
    const coverage = unavailable ? 'unavailable' : sources.every(source => source.coverage === 'complete') ? 'complete' : 'partial';
    const stats = Object.fromEntries(Object.keys(UNKNOWN_COUNTS).map(key => [key, observedSum(sources.map(source => source[key]))]));
    const checkouts = checkoutCount(sources.flatMap(source => source.projects), checkoutPaths);
    if (coverage !== 'complete') partial = true;
    result.harnesses.push({ id, coverage, ...stats, checkoutCount: checkouts || (coverage === 'complete' ? 0 : null), sources });
  }
  result.harnesses.sort((a, b) => a.id.localeCompare(b.id));
  result.status = partial ? (result.harnesses.every(row => row.coverage === 'unavailable') ? 'unavailable' : 'partial') : 'available';
  return result;
}

module.exports = { readHarnessHistoryInventory };
