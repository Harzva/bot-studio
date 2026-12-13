'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { harnessWorkspaceViews } = require('../src/bot-health-views');
const { projectDirectoryFacts } = require('../src/project-directory-facts');

test('Codex and Kimi retain their own history counts for one verified directory', () => {
  const spaceId = 'personal';
  const sharedRoot = { type: 'RootBinding', spaceId, hostId: 'local', status: 'online',
    canonicalPath: '/fixture/shared-project', filesystemIdentity: '11:42:100' };
  const roots = [{ ...sharedRoot, id: 'codex-root' }, { ...sharedRoot, id: 'kimi-root' }];
  const sources = [
    { runtime: 'codex', sourceId: 'codex-fixture', projectId: 'codex-project', rootId: 'codex-root', name: 'Codex alias', sessionCount: 2 },
    { runtime: 'kimi', sourceId: 'kimi-fixture', projectId: 'kimi-project', rootId: 'kimi-root', name: 'Kimi alias', sessionCount: 5 },
  ];
  const aliases = sources.map(({ runtime, sourceId, projectId, rootId, name }) => ({ runtime, sourceId, projectId, rootId, name }));
  const directoryFacts = projectDirectoryFacts({ spaceId, roots, aliases });
  assert.equal(directoryFacts.directories.length, 1);
  const [directory] = directoryFacts.directories;
  assert.deepEqual(directory.rootIds, ['codex-root', 'kimi-root']);
  assert.deepEqual(directory.aliases.map(alias => [alias.sourceId, alias.projectId]),
    [['codex-fixture', 'codex-project'], ['kimi-fixture', 'kimi-project']]);

  const history = sources.map(({ runtime, sourceId, projectId, rootId, name, sessionCount }) => ({
    id: `agent:${runtime}`, coverage: 'complete', projectCount: 1, sessionCount,
    sources: [{ sourceId, coverage: 'complete', projectCount: 1, sessionCount,
      projects: [{ sourceProjectId: projectId, name, rootIds: [rootId], sessionCount }] }],
  }));
  const views = harnessWorkspaceViews([], {
    spaceId, scopeRevision: 1, directoryFacts,
    harnesses: [], runs: [], coverage: { status: 'observed' },
    history: { status: 'available', harnesses: history },
  });
  assert.deepEqual(views.map(({ id, history, workspace }) => ({
    id, source: history.sources[0].sourceId, directoryIds: workspace.directories.ids,
    directoryCount: workspace.directories.count, projectCount: workspace.projects.historyCount,
    sessionCount: workspace.sessions.historyCount, uniqueNativeCount: workspace.sessions.uniqueNativeCount,
  })), [
    { id: 'agent:codex', source: 'codex-fixture', directoryIds: [directory.id], directoryCount: 1,
      projectCount: 1, sessionCount: 2, uniqueNativeCount: 2 },
    { id: 'agent:kimi', source: 'kimi-fixture', directoryIds: [directory.id], directoryCount: 1,
      projectCount: 1, sessionCount: 5, uniqueNativeCount: 5 },
  ]);
});
