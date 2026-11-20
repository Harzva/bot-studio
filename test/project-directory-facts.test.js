'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { projectDirectoryFacts } = require('../src/project-directory-facts');

const volume = '/Volumes/private-work';

function root(id, location, inode, fields = {}) {
  return { type: 'RootBinding', spaceId: 'personal', id, canonicalPath: volume + location,
    hostId: 'host-private-id', status: 'online', filesystemIdentity: `55:${inode}:101`, ...fields };
}

function project(roots, aliases, spaceId = 'personal') {
  return projectDirectoryFacts({ spaceId, roots, aliases });
}

function factsForRoot(result, rootId) {
  return result.directories.find(directory => directory.rootIds.includes(rootId));
}

test('different source names for one verified directory keep one identity and their aliases', () => {
  const roots = [root('first', '/studio', 1), root('same-directory', '/studio', 1),
    root('same-name-elsewhere', '/another/studio', 2), root('remote', '/studio', 1, { hostId: 'another-private-id' })];
  const aliases = [{ rootId: 'first', sourceId: 'codex', projectId: 'codex:studio', name: 'Studio Workspace', runtime: 'codex' },
    { rootId: 'same-directory', sourceId: 'kimi', projectId: 'kimi:release', name: 'Release', runtime: 'kimi' },
    { rootId: 'same-name-elsewhere', sourceId: 'kimi', projectId: 'kimi:another', name: 'Release', runtime: 'kimi' }];

  const result = project(roots, [...aliases, aliases[0]]);
  const directory = factsForRoot(result, 'first');
  assert.equal(result.directories.length, 3);
  assert.deepEqual(directory.rootIds, ['first', 'same-directory']);
  assert.deepEqual(directory.aliases.map(alias => alias.name), ['Studio Workspace', 'Release']);
  assert.notEqual(directory.id, factsForRoot(result, 'same-name-elsewhere').id);
  assert.notEqual(directory.id, factsForRoot(result, 'remote').id);
  assert.deepEqual(result, project([...roots].reverse(), [...aliases].reverse()));
  assert.doesNotMatch(JSON.stringify(result), /(?:private-work|private-id|55:1:101)/);
});

test('parent relationships use the nearest authorized physical ancestor on the same host', () => {
  const checked = [root('parent', '/repo', 10), root('subproject', '/repo/sub', 11), root('child', '/repo/sub/src', 12),
    root('similar-prefix', '/repository/sub', 13), root('inaccessible', '/repo/unavailable', 14, { status: 'denied' }),
    root('descendant', '/repo/unavailable/nested', 15), root('remote', '/repo/remote', 16, { hostId: 'remote-host' })];
  const result = project(checked);
  const byChild = new Map(result.parents.map(row => [row.childDirectoryId, row.parentDirectoryId]));
  const id = rootId => factsForRoot(result, rootId)?.id;
  assert.equal(byChild.get(id('child')), id('subproject'));
  assert.equal(byChild.get(id('subproject')), id('parent'));
  assert.equal(byChild.get(id('descendant')), id('parent'));
  assert.equal(id('inaccessible'), undefined);
  assert.equal(byChild.has(id('similar-prefix')), false);
  assert.equal(byChild.has(id('remote')), false);
});

test('confirmed Git common directories group distinct worktrees without merging their roots', () => {
  const common = volume + '/repo/.git';
  function worktree(topLevel, gitDirectory, evidence = 'git-rev-parse') {
    return { topLevel: volume + topLevel, gitDirectory: volume + gitDirectory, commonDirectory: common, evidence };
  }
  const trunk = worktree('/repo', '/repo/.git');
  const branch = worktree('/feature', '/repo/.git/worktrees/feature');
  const result = project([root('trunk', '/repo', 10, { worktree: trunk }), root('component', '/repo/sub', 11, { worktree: trunk }),
    root('feature', '/feature', 12, { worktree: branch }), root('untrusted', '/untrusted', 13, { worktree: worktree('/untrusted', '/repo/.git/worktrees/untrusted', 'source-hint') }),
    root('unrelated', '/other', 14, { worktree: branch }), root('remote', '/feature', 12, { worktree: branch, hostId: 'another-host' })]);
  const id = rootId => factsForRoot(result, rootId).id;
  const [group] = result.worktreeGroups;
  assert.equal(result.directories.length, 6);
  assert.equal(result.worktreeGroups.length, 1);
  assert.equal(group.worktrees.length, 2);
  assert(group.worktrees.some(worktree => worktree.directoryIds.length === 2 && worktree.directoryIds.includes(id('trunk')) && worktree.directoryIds.includes(id('component'))));
  assert(group.worktrees.some(worktree => worktree.directoryIds.length === 1 && worktree.directoryIds[0] === id('feature')));
  assert.equal(factsForRoot(result, 'trunk').worktreeGroupId, group.id);
  assert.equal(factsForRoot(result, 'untrusted').worktreeGroupId, null);
  assert.equal(factsForRoot(result, 'unrelated').worktreeGroupId, null);
  assert.equal(factsForRoot(result, 'remote').worktreeGroupId, null);
  assert.doesNotMatch(JSON.stringify(result), /(?:private-work|\/repo\/\.git)/);
});

test('unverified, revoked and cross-space roots do not publish aliases or relationships', () => {
  const roots = [root('live', '/repo', 1), root('revoked', '/repo/a', 2, { revokedAt: '2026-11-20' }),
    root('expired', '/repo/b', 3, { archivedAt: '2026-11-20' }), root('unknown', '/repo/c', 4, { filesystemIdentity: '' }),
    root('uncanonical', '/repo/../alias', 5), root('other-space', '/repo/e', 6, { spaceId: 'another-space' }),
    root('replaced', '/repo/f', 7, { status: 'replaced' })];
  const aliases = roots.map(item => ({ rootId: item.id, sourceId: 'codex', projectId: item.id, name: 'Alias' }));
  aliases.push({ rootId: 'live', sourceId: 'kimi', projectId: 'path-like-label', name: '/private/filename' });
  const result = project(roots, aliases);

  assert.equal(result.directories.length, 1);
  assert.deepEqual(result.directories[0].aliases.map(alias => alias.name), ['Alias', null]);
  assert.deepEqual(result.parents, []);
  const other = project([root('live', '/repo', 1, { spaceId: 'another-space' })], [], 'another-space');
  assert.notEqual(result.directories[0].id, other.directories[0].id);
});
