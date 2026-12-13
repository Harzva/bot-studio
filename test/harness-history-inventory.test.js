'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readHarnessHistoryInventory } = require('../src/harness-history-inventory');

function source(id, sourceType, projectCount, threadCount, status = 'available') {
  return { id, sourceType, projectCount, threadCount, status };
}

function project(source, suffix, name, roots, threadCount, archivedThreadCount) {
  return { sourceId: source.id, id: source.id + ':project:' + suffix, name, roots, threadCount, archivedThreadCount };
}

function root(id, canonicalPath, fields = {}) {
  return { id, canonicalPath, hostId: 'local', status: 'online', ...fields };
}

function reader(sources, projects, extras = {}) {
  const calls = [];
  return { calls, readHost: async input => {
    calls.push(input);
    if (input.action === 'sources') return { ok: true, sources };
    assert.equal(input.action, 'projects');
    const source = sources.find(row => row.id === input.sourceId);
    return { ok: true, source, projects: projects[input.sourceId], ...extras[input.sourceId] };
  } };
}

test('same canonical checkout keeps native names and source records, with exact active and archived counts', async () => {
  const first = source('codex-a', 'codex', 1, 3);
  const second = source('codex-b', 'codex', 1, 4);
  const row = project(first, 'aaa', 'Custom engineering title', ['/checkout/code'], 2, 1);
  const duplicate = { ...row };
  const input = reader([first, second], {
    [first.id]: [row, duplicate],
    [second.id]: [project(second, 'bbb', 'Different project title', ['/checkout/code'], 4, 0)]
  });
  const result = await readHarnessHistoryInventory({ readHost: input.readHost,
    approvedRoots: [root('root-own', '/checkout/code'), root('root-linked', '/checkout/code')], now: () => 1234 });
  assert.equal(result.observedAt, 1234);
  assert.equal(result.status, 'available');
  const [harness] = result.harnesses;
  assert.equal(harness.id, 'agent:codex');
  assert.equal(harness.projectCount, 2);
  assert.equal(harness.checkoutCount, 1);
  assert.equal(harness.sessionCount, 7);
  assert.equal(harness.activeSessionCount, 6);
  assert.equal(harness.archivedSessionCount, 1);
  assert.equal(harness.coverage, 'complete');
  assert.deepEqual(harness.sources.map(source => source.projects.map(project => project.name)),
    [['Custom engineering title'], ['Different project title']]);
  assert.deepEqual(harness.sources[0].projects[0].rootIds, ['root-linked', 'root-own']);
  assert.doesNotMatch(JSON.stringify(result), /\/checkout\/code/);
  assert.deepEqual(input.calls, [{ action: 'sources' }, { action: 'projects', sourceId: first.id }, { action: 'projects', sourceId: second.id }]);
});

test('mixed-root rows expose only approved aliases and give no mixed session totals', async () => {
  const kimi = source('kimi-single', 'kimi', 6, 722);
  const input = reader([kimi], {
    [kimi.id]: [
      project(kimi, 'exact', 'Confirmed project', ['/checkout/code'], 2, 1),
      project(kimi, 'mixed', 'Mixed project', ['/checkout/code', '/private/mixed'], 500, 0),
      project(kimi, 'nested', 'Private child', ['/checkout/code/child'], 100, 0),
      project(kimi, 'prefix', 'Unrelated private folder', ['/checkout/code2'], 100, 0),
      project(kimi, 'old', 'Old name', ['/checkout/old'], 8, 0),
      project(kimi, 'relative', 'Noncanonical path', ['/checkout/elsewhere/../code'], 8, 0)
    ]
  }, { [kimi.id]: { unassigned: { threadCount: 3, archivedThreadCount: 0, unknownCount: 1 } } });
  const result = await readHarnessHistoryInventory({ readHost: input.readHost,
    approvedRoots: [root('root-own', '/checkout/code'), root('root-old', '/checkout/old', { status: 'replaced' })] });
  assert.equal(result.status, 'partial');
  const [harness] = result.harnesses;
  assert.equal(harness.id, 'agent:kimi');
  assert.equal(harness.projectCount, 2);
  assert.equal(harness.sessionCount, 3);
  assert.equal(harness.coverage, 'partial');
  const [exact, mixed] = harness.sources[0].projects;
  assert.equal(exact.sourceProjectId, 'kimi-single:project:exact');
  assert.equal(mixed.sourceProjectId, 'kimi-single:project:mixed');
  assert.deepEqual(mixed.rootIds, ['root-own']);
  assert.equal(mixed.sessionCount, null);
  assert.equal(mixed.coverage, 'partial');
  assert.doesNotMatch(JSON.stringify(result), /\/(?:private|checkout)|Private child|Unrelated private folder|722|500|Old name/i);
});

test('relationship inventory shows native-only projects and unassigned counts without expanding canonical root grants', async () => {
  const codex = { ...source('codex-relationship', 'codex', 4, 16), label: 'Codex work account' };
  const input = reader([codex], {
    [codex.id]: [
      project(codex, 'approved', 'Approved project', ['/checkout/code'], 2, 1),
      project(codex, 'discovered', 'Repository awaiting import', ['/checkout/code/child'], 7, 1),
      project(codex, 'path-label', 'Private path /Users/test/private', ['/private/source'], 2, null),
      project(codex, 'conflict', 'Conflicted identity', ['/private/first'], 1, 0),
      project(codex, 'conflict', 'Conflicted identity', ['/private/second'], 1, 0)
    ]
  }, { [codex.id]: { unassigned: { threadCount: 2, archivedThreadCount: 1, unknownCount: 'unknown' } } });
  const approvedRoots = [root('root-own', '/checkout/code')];
  const defaultHistory = await readHarnessHistoryInventory({ readHost: input.readHost, approvedRoots });
  const defaultSource = defaultHistory.harnesses[0].sources[0];
  assert.equal(Object.hasOwn(defaultSource, 'relationshipProjects'), false);
  assert.equal(Object.hasOwn(defaultSource, 'unassigned'), false);
  const history = await readHarnessHistoryInventory({ readHost: input.readHost, approvedRoots, relationshipMap: true });
  const [observed] = history.harnesses[0].sources;
  assert.deepEqual(observed.projects, defaultSource.projects);
  assert.equal(observed.sessionCount, 3);
  assert.equal(observed.label, codex.label);
  assert.deepEqual(observed.unassigned, { threadCount: 2, archivedThreadCount: 1, unknownCount: null });
  assert.deepEqual(observed.relationshipProjects, [
    { sourceProjectId: codex.id + ':project:approved', name: 'Approved project', rootIds: ['root-own'],
      sessionCount: 3, activeSessionCount: 2, archivedSessionCount: 1, coverage: 'complete' },
    { sourceProjectId: codex.id + ':project:discovered', name: 'Repository awaiting import', rootIds: [],
      sessionCount: 8, activeSessionCount: 7, archivedSessionCount: 1, coverage: 'partial' },
    { sourceProjectId: codex.id + ':project:path-label', name: null, rootIds: [],
      sessionCount: null, activeSessionCount: 2, archivedSessionCount: null, coverage: 'partial' }
  ]);
  assert.doesNotMatch(JSON.stringify(history), /\/(?:checkout|private|Users)/);

  const noRoots = await readHarnessHistoryInventory({ readHost: input.readHost, relationshipMap: true });
  const [unbound] = noRoots.harnesses[0].sources;
  assert.equal(unbound.projects.length, 0);
  assert.equal(unbound.relationshipProjects.length, 3);
  assert(unbound.relationshipProjects.every(project => project.rootIds.length === 0));
  assert.deepEqual(unbound.unassigned, observed.unassigned);
});

test('complete zero and unavailable native reader status are distinguishable without reading projects', async () => {
  const input = reader([source('pi-empty', 'pi', 0, 0), source('claude-offline', 'claude', null, null, 'unavailable'),
    source('kimi-unsupported', 'kimi', null, null, 'unsupported'), source('codex-not-granted', 'codex', 2, 7)], {});
  const result = await readHarnessHistoryInventory({ readHost: input.readHost, approvedRoots: [root('remote', '/remote', { hostId: 'remote' })] });
  assert.equal(result.status, 'partial');
  const [claude, codex, kimi, pi] = result.harnesses;
  assert.equal(pi.coverage, 'complete');
  assert.equal(pi.projectCount, 0);
  assert.equal(pi.sessionCount, 0);
  for (const harness of [claude, kimi]) {
    assert.equal(harness.coverage, 'unavailable');
    assert.equal(harness.sessionCount, null);
    assert.equal(harness.projectCount, null);
  }
  assert.equal(codex.coverage, 'partial');
  assert.equal(codex.sessionCount, null);
  assert.deepEqual(input.calls, [{ action: 'sources' }]);
  const relationship = await readHarnessHistoryInventory({ readHost: input.readHost, relationshipMap: true });
  assert.deepEqual(relationship.harnesses.find(row => row.id === 'agent:pi').sources[0].unassigned,
    { threadCount: 0, archivedThreadCount: 0, unknownCount: 0 });
  assert.deepEqual(relationship.harnesses.find(row => row.id === 'agent:kimi').sources[0].unassigned,
    { threadCount: null, archivedThreadCount: null, unknownCount: null });
});

test('mismatched source responses and conflicting native project IDs never contribute counts', async () => {
  const kimi = source('kimi-correct', 'kimi', 1, 5);
  const pi = source('pi-correct', 'pi', 1, 1);
  const input = reader([kimi, pi], {
    [kimi.id]: [project(kimi, 'id', 'First', ['/checkout'], 5, 0), project(kimi, 'id', 'First', ['/checkout'], 1, 4)],
    [pi.id]: [project(pi, 'id', 'Parasitic data', ['/checkout'], 1, 0)]
  }, { [pi.id]: { source: { ...pi, sourceType: 'codex' } } });
  const result = await readHarnessHistoryInventory({ readHost: input.readHost, approvedRoots: [root('root-own', '/checkout')] });
  assert.deepEqual(result.harnesses.map(row => [row.id, row.coverage, row.sessionCount]), [
    ['agent:kimi', 'partial', null], ['agent:pi', 'unavailable', null]
  ]);
  assert.doesNotMatch(JSON.stringify(result), /Parasitic data/);
});

test('rejected lookups preserve source status and the global source budget', async () => {
  const invalid = await readHarnessHistoryInventory({ readHost: async () => { throw new Error('source reader shut down'); } });
  assert.equal(invalid.status, 'unavailable');
  assert.deepEqual(invalid.harnesses, []);
  const input = reader(Array.from({ length: 35 }, (_value, index) => source('codex-' + index, 'codex', 0, 0)), {});
  const capped = await readHarnessHistoryInventory({ readHost: input.readHost });
  assert.equal(capped.status, 'partial');
  assert.equal(capped.harnesses[0].sources.length, 32);
  assert.deepEqual(input.calls, [{ action: 'sources' }]);
});

test('conflicting source receipts are withheld regardless of arrival order', async () => {
  const first = source('duplicate-source', 'kimi', 0, 0);
  const second = source(first.id, 'kimi', 1, 9);
  const unrelated = source('pi-empty', 'pi', 0, 0);
  for (const rows of [[first, second, unrelated], [second, unrelated, first]]) {
    const input = reader(rows, {});
    const result = await readHarnessHistoryInventory({ readHost: input.readHost, approvedRoots: [root('root-own', '/checkout')] });
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.harnesses.map(row => [row.id, row.sessionCount]), [['agent:pi', 0]]);
    assert.deepEqual(input.calls, [{ action: 'sources' }]);
  }
});
