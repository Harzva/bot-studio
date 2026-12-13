'use strict';

const fileKinds = new Set(['manifest', 'readme-title', 'memory-entry', 'skill-entry']);
const qualitySignals = [
  { id: 'git', weight: 30, kind: 'git-common-dir' },
  { id: 'manifest', weight: 25, kind: 'manifest' },
  { id: 'readme', weight: 20, kind: 'readme-title' },
  { id: 'projectRules', weight: 15, kind: 'memory-entry' },
  { id: 'structure', weight: 10, kind: 'selected-project-layout' },
];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function reportCoverage(coverage) {
  if (!coverage || typeof coverage !== 'object') return null;
  return {
    complete: typeof coverage.complete === 'boolean' ? coverage.complete : null,
    directoriesVisited: count(coverage.directoriesVisited),
    entriesVisited: count(coverage.entriesVisited),
    filesRead: count(coverage.filesRead),
    bytesRead: count(coverage.bytesRead),
    skipped: Object.fromEntries(Object.entries(coverage.skipped || {}).filter(([, value]) => count(value) !== null)),
    exceptionCount: Array.isArray(coverage.exceptions) ? coverage.exceptions.length : null,
    limitsReached: Array.isArray(coverage.limitsReached) ? [...coverage.limitsReached] : null,
  };
}

function lookupByProject(store, project) {
  if (!store || !project) return null;
  const keys = [project.id, project.canonicalPath, project.folder].filter(k => typeof k === 'string' && k);
  if (store instanceof Map) {
    for (const key of keys) {
      if (store.has(key)) return store.get(key);
    }
    return null;
  }
  if (typeof store === 'object') {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(store, key)) return store[key];
    }
  }
  return null;
}

function projectReportDetails(inventory, sources = [], options = {}) {
  const byId = new Map((inventory.evidence || []).map(row => [row.id, row]));
  const opts = options instanceof Map ? { conventionsByProject: options } : (options && typeof options === 'object' ? options : {});
  const conventionsByProject = opts.conventionsByProject || inventory.conventionsByProject || null;
  const gitStatusByProject = opts.gitStatusByProject || opts.gitByProject || inventory.gitByProject || null;
  return new Map((inventory.projects || []).map(project => {
    const rows = [...new Set(project.evidenceRefs || [])].map(id => byId.get(id)).filter(Boolean);
    const kinds = new Set(rows.map(row => row.kind));
    const hasGitEvidence = Boolean(project.gitCommonDir || kinds.has('git-common-dir'));
    const gitEntry = lookupByProject(gitStatusByProject, project);
    const git = typeof gitEntry?.git === 'boolean'
      ? gitEntry.git
      : (gitEntry && gitEntry.git === null ? (hasGitEvidence ? true : null) : hasGitEvidence);
    const gitStatus = typeof gitEntry === 'string'
      ? gitEntry
      : (typeof gitEntry?.gitStatus === 'string' && gitEntry.gitStatus
        ? gitEntry.gitStatus
        : (typeof project.gitStatus === 'string' && project.gitStatus ? project.gitStatus : null));
    const convEntry = lookupByProject(conventionsByProject, project);
    const conventions = convEntry?.conventions && typeof convEntry.conventions === 'object'
      ? convEntry.conventions
      : (convEntry && typeof convEntry === 'object' && (convEntry.fileCount !== undefined || convEntry.score !== undefined || convEntry.fileTypes !== undefined)
        ? convEntry
        : (project.conventions && typeof project.conventions === 'object' ? project.conventions : null));
    const fileCount = count(conventions?.fileCount);
    const files = new Set(rows.filter(row => fileKinds.has(row.kind)).map(row => row.path));
    const manifests = [...new Set(rows.filter(row => row.kind === 'manifest').map(row => row.format).filter(Boolean))];
    const signals = qualitySignals.map(({ id, weight, kind }) => ({ id, weight, present: id === 'git' ? git === true : kinds.has(kind) }));
    const score = signals.some(signal => signal.present) ? signals.reduce((sum, signal) => sum + (signal.present ? signal.weight : 0), 0) : null;
    const sourceRecords = rows.filter(row => row.kind === 'agent-history-workdir' && /^[a-z][a-z0-9_-]{0,39}$/i.test(row.marker || ''))
      .map(row => {
        const runtime = row.marker.toLowerCase();
        const matches = sources.filter(source => source.runtime === runtime);
        return { runtime, sessionCount: count(row.sessionCount),
          accountLabel: matches.length === 1 ? matches[0].accountLabel || null : null,
          sourceId: matches.length === 1 ? matches[0].sourceId : null };
      });
    return [project.id, { evidenceCount: rows.length, fileEvidenceCount: files.size, fileCount,
      conventions: conventions || null, gitStatus, git, manifests, sourceRecords, quality: { score, signals } }];
  }));
}

module.exports = { projectReportDetails, reportCoverage };
