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

function projectReportDetails(inventory, sources = []) {
  const byId = new Map((inventory.evidence || []).map(row => [row.id, row]));
  return new Map(inventory.projects.map(project => {
    const rows = [...new Set(project.evidenceRefs || [])].map(id => byId.get(id)).filter(Boolean);
    const kinds = new Set(rows.map(row => row.kind));
    const git = Boolean(project.gitCommonDir || kinds.has('git-common-dir'));
    const files = new Set(rows.filter(row => fileKinds.has(row.kind)).map(row => row.path));
    const manifests = [...new Set(rows.filter(row => row.kind === 'manifest').map(row => row.format).filter(Boolean))];
    const signals = qualitySignals.map(({ id, weight, kind }) => ({ id, weight, present: id === 'git' ? git : kinds.has(kind) }));
    const score = signals.some(signal => signal.present) ? signals.reduce((sum, signal) => sum + (signal.present ? signal.weight : 0), 0) : null;
    const sourceRecords = rows.filter(row => row.kind === 'agent-history-workdir' && /^[a-z][a-z0-9_-]{0,39}$/i.test(row.marker || ''))
      .map(row => {
        const runtime = row.marker.toLowerCase();
        const matches = sources.filter(source => source.runtime === runtime);
        return { runtime, sessionCount: count(row.sessionCount),
          accountLabel: matches.length === 1 ? matches[0].accountLabel || null : null,
          sourceId: matches.length === 1 ? matches[0].sourceId : null };
      });
    return [project.id, { evidenceCount: rows.length, fileEvidenceCount: files.size, fileCount: null,
      git, manifests, sourceRecords, quality: { score, signals } }];
  }));
}

module.exports = { projectReportDetails, reportCoverage };
