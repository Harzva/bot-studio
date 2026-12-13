'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Execute the shipped event handlers, with rendering and IPC as observable
// boundaries. Actual controls and selection are covered by the Electron UI
// benchmark; this fixture checks which events may invalidate those controls.
const source = fs.readFileSync(path.join(__dirname, '../renderer/openbot-unified-workspace.js'), 'utf8');
function section(start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert(first >= 0 && last > first);
  return source.slice(first, last);
}
function fixture({ scanning = false } = {}) {
  const calls = { render: 0, cancel: 0, searches: [] }, timers = new Map();
  const state = {
    queryText: 'report', searchQueryId: 'query-current', searchComplete: !scanning,
    searchResults: [{ fileId: 'report.txt' }], searchCursor: 'next-page', searchError: '', searchNotice: '',
    searchCoverage: [{ rootId: 'root-a', scanning, status: scanning ? 'indexing' : 'ready' }],
    indexCoverage: new Map(), indexErrors: new Map(), indexLoading: new Set(), indexRequests: new Map(), revokedIndexRoots: new Set(),
    treeCache: new Map([['root-a::', ['report.txt']], ['root-b::', ['other.txt']]]),
    treeErrors: new Map(), treeCursors: new Map(), treeRequests: new Map(), treeLoading: new Set(),
    fileRefreshTimer: 0,
    folderAuthorizationRevision: 0, fileSearchContextKey: null,
    scopeForSearch: () => ['root-a'], getCurrentScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    projectFileSearchContextKey: () => 'fixture-root-a',
    sameScope: (a, b) => a.spaceId === b.spaceId && a.scopeRevision === b.scopeRevision,
    tr: (_zh, en) => en,
    renderSidebar: () => calls.render++, cancelSearch: () => calls.cancel++,
    runSearch: (...args) => calls.searches.push(args),
    setTimeout: (callback, delay) => { const id = timers.size + 1; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id)
  };
  const context = vm.createContext(state);
  const handlers = section('    function searchIncludesRoot(', '    function handleWorkspaceEvent(');
  const revoke = section('    function revokeIndexCoverage(', '    function loadIndexStatus(');
  vm.runInContext(revoke + handlers, context);
  return { state, calls, timers, emit: event => context.handleFileWorkspaceEvent({ fileEvent: { rootId: 'root-a', ...event } }) };
}

test('unchanged scan progress without coverage preserves the active query without invalidating controls', () => {
  const f = fixture(), hits = f.state.searchResults, coverage = f.state.searchCoverage;
  for (let index = 0; index < 2000; index++) {
    assert.equal(f.emit({ type: 'progress', changed: false, discovered: index, contentCovered: index, rssBytes: 50_000_000 }), 'stable');
  }
  assert.equal(f.calls.render, 0, 'progress without displayable coverage must not replace the sidebar DOM');
  assert.equal(f.calls.cancel, 0);
  assert.equal(f.calls.searches.length, 0);
  assert.equal(f.state.searchResults, hits);
  assert.equal(f.state.searchCoverage, coverage);
  assert.equal(f.state.searchQueryId, 'query-current');
  assert.equal(f.state.searchCursor, 'next-page');
  assert.equal(f.timers.size, 0);
});

test('coverage-bearing progress still updates displayed coverage', () => {
  const f = fixture({ scanning: true });
  f.emit({ type: 'progress', changed: false, coverage: { scanning: true, contentCovered: 300, status: 'indexing' } });
  assert.equal(f.calls.render, 1);
  assert.equal(f.state.indexCoverage.get('root-a').contentCovered, 300);
  assert.equal(f.state.searchCoverage[0].contentCovered, 300);
  assert.equal(f.state.searchQueryId, 'query-current');
  assert.equal(f.calls.searches.length, 0);
});

test('scan completion refreshes an incomplete query while preserving visible hits', () => {
  const f = fixture({ scanning: true });
  f.emit({ type: 'indexed', changed: false, coverage: { scanning: false, status: 'ready' } });
  assert.equal(f.calls.render, 1);
  assert.equal(f.calls.searches.length, 1);
  assert.equal(f.calls.searches[0][0], true);
  assert.equal(f.calls.searches[0][1].preserveResults, true);
  assert.equal(f.state.searchResults.length, 1);
});

test('dirty events invalidate results and refresh only the affected root', () => {
  const f = fixture();
  assert.equal(f.emit({ type: 'dirty', changed: true }), 'changed');
  assert.equal(f.calls.render, 1);
  assert.equal(f.calls.cancel, 1);
  assert.equal(f.state.searchQueryId, '');
  assert.equal(f.state.searchResults.length, 0);
  assert.equal(f.state.treeCache.has('root-a::'), false);
  assert.equal(f.state.treeCache.has('root-b::'), true);
  assert.equal(f.timers.size, 1);
  const timer = [...f.timers.values()][0];
  assert.equal(timer.delay, 180);
  timer.callback();
  assert.equal(f.calls.searches.length, 1);
});

test('revoked access clears results and late progress cannot restore it', () => {
  const f = fixture();
  assert.equal(f.emit({ type: 'revoked' }), 'unavailable');
  assert.equal(f.state.folderAuthorizationRevision, 1);
  assert.equal(f.state.fileSearchContextKey, 'fixture-root-a');
  assert.equal(f.state.searchResults.length, 0);
  assert.equal(f.state.indexCoverage.get('root-a').status, 'revoked');
  assert.equal(f.calls.render, 1);
  f.emit({ type: 'progress', coverage: { status: 'ready', scanning: false } });
  f.emit({ type: 'indexed', changed: false, coverage: { status: 'ready', scanning: false } });
  assert.equal(f.calls.render, 1);
  assert.equal(f.state.indexCoverage.get('root-a').status, 'revoked');
  assert.equal(f.calls.searches.length, 0);
});
