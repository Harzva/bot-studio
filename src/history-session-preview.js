'use strict';

const MAX_PROJECTS = 8;
const PROJECT_SESSIONS = 12;
const UNASSIGNED_SESSIONS = 20;

const timestamp = project => {
  const value = project.updatedAt || project.lastActivityAt || project.createdAt;
  return (typeof value === 'number' ? value : Date.parse(value)) || 0;
};

// Both adapters already produce time-ordered catalogs. Select the same groups
// and pages as the sidebar from that single read of the source.
function sessionPreview(catalog, cleanThread) {
  const projects = catalog.projects.filter(project => project.threadCount > 0);
  projects.sort((left, right) => timestamp(right) - timestamp(left) || right.threadCount - left.threadCount);
  const groups = new Map(projects.slice(0, MAX_PROJECTS).map(project => [
    project.id, { name: project.name || project.nativeId || project.id, remaining: PROJECT_SESSIONS }
  ]));
  groups.set(null, { name: null, remaining: UNASSIGNED_SESSIONS });

  const items = [];
  let total = 0;
  for (const thread of catalog.threads) {
    if (thread.archived) continue;
    total++;
    const group = groups.get(thread.projectId ?? null);
    if (!group || group.remaining === 0) continue;
    group.remaining--;
    items.push({ thread: cleanThread(thread), projectName: group.name });
  }
  return {
    source: catalog.source,
    items,
    total,
    truncated: catalog.truncated === true || items.length < total,
    warnings: catalog.warnings
  };
}

module.exports = { sessionPreview };
