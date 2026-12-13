'use strict';
// Independent semantic tests of actual production function chunks. DOM primitives
// and IPC ports are fakes; no Electron, provider, real profile, or browser runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const index = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8');
const unified = fs.readFileSync(path.join(root, 'renderer/openbot-unified-workspace.js'), 'utf8');
function productionFunction(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert(start >= 0, 'production function missing: ' + name);
  // Let the JS parser find the first complete function, including nested blocks
  // and braces in strings, rather than a test-owned reimplementation.
  for (let end = source.indexOf('}', start); end >= 0; end = source.indexOf('}', end + 1)) {
    const candidate = source.slice(start, end + 1);
    try { new vm.Script('(' + candidate + ')'); return candidate; } catch (_) {}
  }
  assert.fail('production function is incomplete: ' + name);
}
const functions = (source, names) => names.map(name => productionFunction(source, name)).join('\n');
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const turn = () => new Promise(resolve => setImmediate(resolve));
const dataKey = name => name.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
class Node {
  constructor(tag, document) { this.tagName = tag.toUpperCase(); this.document = document; this.children = []; this.dataset = {}; this.attrs = {}; this.events = {}; this.style = { setProperty() {}, removeProperty() {} }; this.hidden = false; this.scrollTop = 0; this._text = ''; this.classes = new Set(); this.classList = { add: (...names) => names.forEach(name => this.classes.add(name)), remove: (...names) => names.forEach(name => this.classes.delete(name)), toggle: (name, force) => { if (force === undefined) force = !this.classes.has(name); if (force) this.classes.add(name); else this.classes.delete(name); }, contains: name => this.classes.has(name) }; }
  set className(value) { this.classes = new Set(String(value || '').trim().split(/\s+/).filter(Boolean)); }
  get className() { return Array.from(this.classes).join(' '); }
  appendChild(node) { node.parentNode = this; this.children.push(node); return node; }
  append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }
  replaceChildren(...nodes) { this.children.forEach(node => { node.parentNode = null; }); this.children = []; this._text = ''; nodes.forEach(node => this.appendChild(node)); }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(node => node.textContent).join(''); }
  setAttribute(name, value) { this.attrs[name] = String(value); if (name.startsWith('data-')) this.dataset[dataKey(name)] = String(value); }
  getAttribute(name) { return name.startsWith('data-') ? this.dataset[dataKey(name)] ?? null : this.attrs[name] ?? null; }
  removeAttribute(name) { delete this.attrs[name]; if (name.startsWith('data-')) delete this.dataset[dataKey(name)]; }
  addEventListener(name, handler) { (this.events[name] ||= []).push(handler); }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  closest(selector) { if (selector !== '[hidden]') return null; for (let node = this; node; node = node.parentNode) if (node.hidden) return node; return null; }
  querySelector(selector) { const tag = /^[a-z]+$/i.test(selector) ? selector.toUpperCase() : null; const visit = node => { for (const child of node.children) { if (tag && child.tagName === tag) return child; const nested = visit(child); if (nested) return nested; } return null; }; return tag ? visit(this) : this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) { const match = selector.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/); const cls = selector.match(/^\.([a-z0-9_-]+)$/i); const all = []; const visit = node => node.children.forEach(child => { if ((match && child.getAttribute(match[1]) !== null && (match[2] === undefined || child.getAttribute(match[1]) === match[2])) || (cls && child.classes.has(cls[1]))) all.push(child); visit(child); }); visit(this); return all; }
  focus() { this.document.activeElement = this; this.document.focusCalls++; }
}
function documentPort() { const document = { activeElement: null, focusCalls: 0, createElement(tag) { return new Node(tag, this); }, getElementById(id) { return this.body ? this.body.querySelector('#' + id) : null; } }; document.body = document.createElement('body'); document.activeElement = document.body; return document; }
function associationFixture() {
  const document = documentPort(), mount = document.createElement('section'); document.body.appendChild(mount);
  const control = { scope: { spaceId: 'personal', scopeRevision: 1 }, botId: 'a', liveBots: [{ id: 'a' }, { id: 'b' }], calls: [], opened: [], folders: new Map(), sidebarPreferences: { sidebarNavigationMode: 'focused' }, projectActions: [] };
  const snapshot = { ok: true, ...control.scope, revision: 1, bots: [{ id: 'instance-a', botId: 'a' }, { id: 'instance-b', botId: 'b' }], preferences: { navigationView: 'files' } };
  const context = vm.createContext({ document, root: { OpenBotAgentBrand: require('../renderer/openbot-agent-brand') }, console, Promise, Set, associationsMount: mount, stopped: false, associationEpoch: 0, associationKey: '', associationStatus: 'idle', associationDetail: null, associationExpanded: {}, revokedIndexRoots: new Set(), scope: { ...control.scope }, snapshot,
    getScope: () => control.scope, getLegacyState: () => ({ activeBotId: control.botId, bots: control.liveBots }), tr: (zh, en) => en, currentPageKey: '', openEntity: ref => control.opened.push(plain(ref)),
    getSidebarPreferences: () => control.sidebarPreferences,
    openLocalDiscovery: () => control.projectActions.push('scan-local'),
    openProjectRelationships: () => control.projectActions.push('project-relationships'),
    projectFolderGroups: ref => control.folders.get(ref.id) || [],
    appendProjectFolderGroups(host, groups) {
      for (const group of groups) {
        const section = document.createElement('details');
        section.dataset.ouwProjectFolderGroup = group.project.id;
        section.textContent = group.project.name;
        host.appendChild(section);
      }
    },
    bridge: { unifiedWorkspaceDetail(input) { const pending = deferred(); control.calls.push({ input: plain(input), ...pending }); return pending.promise; }, unifiedWorkspaceDevelopmentPanorama() {} } });
  vm.runInContext(functions(unified, ['el', 'button', 'normalizeRef', 'refKey', 'safeName', 'getCurrentScope', 'sameScope', 'validResponse', 'legacyContextBot', 'clearBotAssociations', 'currentAssociationKey', 'associationMessage', 'botAssociationMode', 'sessionOriginIdentity', 'isIndexOnlyImportedThread', 'profileSessionMode', 'profileLinkedThreadIds', 'runtimeIdentity', 'historySourceIcon', 'installLogoFallback', 'creatorAvatar', 'creatorInitials', 'renderNeutralIdentity', 'associationSessionEntry', 'associationRootIds', 'associationFileEntries', 'renderAssociationRow', 'captureAssociationFocus', 'restoreAssociationFocus', 'renderBotAssociations', 'experimentEnabled', 'focusedNavigation', 'appendFocusedProjectActions', 'appendProjectDiscoveryAction', 'appendProjectRelationshipsAction', 'uniqueBy', 'botProjectWork', 'appendBotProjectRuns', 'threadWorkbenchActive', 'syncBotAssociations']), context);
  return { document, mount, control, context, sync: force => context.syncBotAssociations(force), clear: () => context.clearBotAssociations(), reply(index, extra = {}) { const call = control.calls[index]; return { ok: true, spaceId: call.input.spaceId, scopeRevision: call.input.scopeRevision, entity: { type: 'BotInstanceRef', id: call.input.ref.id, name: call.input.ref.id }, threads: [{ id: call.input.ref.id + '-thread', title: call.input.ref.id + '-session' }], files: [], roots: [], relations: [], ...extra }; } };
}
test('production associations reject A→B→A delayed successes and errors', async () => {
  const f = associationFixture(); const oldA = f.sync(); await turn(); f.control.botId = 'b'; const b = f.sync(); await turn(); f.control.botId = 'a'; const newA = f.sync(); await turn();
  assert.equal(f.control.calls.length, 3);
  f.control.calls[2].resolve(f.reply(2)); await newA; assert.equal(f.mount.dataset.state, 'ready'); const fresh = f.mount.textContent;
  f.control.calls[0].resolve(f.reply(0, { threads: [{ id: 'old-a', title: 'STALE OLD A' }] })); f.control.calls[1].reject(Error('late B failure')); await Promise.all([oldA, b]);
  assert.equal(f.mount.dataset.state, 'ready'); assert.equal(f.mount.textContent, fresh); assert(!f.mount.textContent.includes('STALE'));
});
test('scope change and destroy invalidate in-flight responses without global fallback', async () => {
  const f = associationFixture(), pending = f.sync(); await turn(); f.control.scope = { spaceId: 'other', scopeRevision: 2 }; await f.sync(); assert(!f.mount.textContent.includes('session'));
  f.control.calls[0].resolve(f.reply(0)); await pending; assert(!f.mount.textContent.includes('instance-a-session'));
  f.control.scope = { spaceId: 'personal', scopeRevision: 1 }; const current = f.sync(true); await turn(); f.context.stopped = true; f.clear(); f.control.calls[1].resolve(f.reply(1)); await current;
  assert.equal(f.mount.children.length, 0); assert.equal(f.mount.dataset.state, 'empty');
});
test('removed Bot from refreshed scoped snapshot immediately clears prior links', async () => {
  const f = associationFixture(), work = f.sync(); await turn(); f.control.calls[0].resolve(f.reply(0)); await work;
  f.context.snapshot = { ...f.context.snapshot, revision: 2, bots: [{ id: 'instance-b', botId: 'b' }] }; await f.sync();
  assert.equal(f.mount.dataset.state, 'empty'); assert.equal(f.mount.dataset.botId, undefined); assert(!f.mount.textContent.includes('instance-a-session')); assert.equal(f.control.calls.length, 1);
});
test('removed live Bot cannot reappear from an older workspace snapshot or late detail', async () => {
  const f = associationFixture(), pending = f.sync(); await turn(); f.control.liveBots = [{ id: 'b' }]; await f.sync();
  f.control.calls[0].resolve(f.reply(0)); await pending;
  assert.equal(f.mount.dataset.botId, undefined); assert.equal(f.mount.querySelectorAll('[data-bot-related-ref]').length, 0); assert(!f.mount.textContent.includes('instance-a-session'));
});
test('revoked or mismatched detail is an empty error projection with explicit retry only', async () => {
  const f = associationFixture(); let work = f.sync(); await turn(); f.control.calls[0].resolve(f.reply(0)); await work;
  work = f.sync(true); await turn(); assert(!f.mount.textContent.includes('instance-a-session')); f.control.calls[1].resolve(f.reply(1, { ok: false, entity: { type: 'BotInstanceRef', id: 'foreign', name: 'DO NOT SHOW' } })); await work;
  assert.equal(f.mount.dataset.state, 'error'); assert(!f.mount.textContent.includes('DO NOT SHOW')); assert.equal(f.mount.querySelectorAll('[data-bot-related-ref]').length, 0); await f.sync(); assert.equal(f.control.calls.length, 2);
});
test('ok:true cannot authorize a foreign entity or a stale scoped detail', async () => {
  for (const extra of [{ entity: { type: 'BotInstanceRef', id: 'foreign', name: 'FOREIGN' } }, { entity: { type: 'Project', id: 'instance-a', name: 'FOREIGN' } }, { scopeRevision: 9 }, { spaceId: 'other' }]) {
    const f = associationFixture(), work = f.sync(); await turn(); f.control.calls[0].resolve(f.reply(0, extra)); await work;
    assert.equal(f.mount.dataset.state, 'error'); assert.equal(f.mount.querySelectorAll('[data-bot-related-ref]').length, 0); assert(!f.mount.textContent.includes('FOREIGN'));
  }
});
test('empty current detail cannot fall back to unrelated global sessions or files', async () => {
  const f = associationFixture(); f.context.snapshot.threads = [{ id: 'global-thread', title: 'GLOBAL THREAD' }]; f.context.snapshot.files = [{ id: 'global-file', name: 'GLOBAL FILE' }];
  const work = f.sync(); await turn(); f.control.calls[0].resolve(f.reply(0, { threads: [], files: [], roots: [], relations: [] })); await work;
  assert.equal(f.mount.dataset.state, 'ready'); assert.equal(f.mount.querySelectorAll('[data-bot-related-ref]').length, 0); assert(!f.mount.textContent.includes('GLOBAL'));
});
test('association repaint preserves internal link focus but never steals menu/body focus', async () => {
  const f = associationFixture(), work = f.sync(); await turn(); const menu = f.document.createElement('button'); f.document.body.appendChild(menu); menu.focus(); const focusCalls = f.document.focusCalls;
  f.control.calls[0].resolve(f.reply(0)); await work; assert.equal(f.document.activeElement, menu); assert.equal(f.document.focusCalls, focusCalls);
  const link = f.mount.querySelectorAll('[data-bot-related-ref]')[0]; link.focus(); f.mount.scrollTop = 37; await f.sync();
  assert.equal(f.document.activeElement.dataset.botRelatedRef, link.dataset.botRelatedRef); assert.equal(f.mount.scrollTop, 37);
  f.document.body.focus(); const bodyFocus = f.document.focusCalls; await f.sync(); assert.equal(f.document.activeElement, f.document.body); assert.equal(f.document.focusCalls, bodyFocus);
});
test('focused personal Sessions offers scan and graph during association loading and errors', async () => {
  const f = associationFixture();
  const projectActions = () => f.mount.querySelectorAll('[data-ouw-action]');
  const actionNames = () => projectActions().map(action => action.dataset.ouwAction);
  const first = f.sync();
  await turn();
  assert.equal(f.mount.dataset.state, 'loading');
  assert.deepEqual(actionNames(), ['scan-local', 'project-relationships']);
  assert(projectActions().every(action => !action.disabled && !action.closest('[hidden]')));
  for (const action of projectActions()) action.events.click[0]();
  assert.deepEqual(f.control.projectActions, ['scan-local', 'project-relationships']);

  f.mount.dataset.mode = 'files';
  await f.sync();
  assert.deepEqual(actionNames(), []);
  f.mount.dataset.mode = 'sessions';
  await f.sync();
  assert.deepEqual(actionNames(), ['scan-local', 'project-relationships']);
  assert.equal(f.control.calls.length, 1);
  const pendingScan = projectActions()[0];
  pendingScan.focus();
  f.control.calls[0].reject(Error('owned fixture could not load associations'));
  await first;
  assert.equal(f.mount.dataset.state, 'error');
  assert.deepEqual(actionNames(), ['scan-local', 'project-relationships']);
  assert(projectActions().every(action => !action.disabled && !action.closest('[hidden]')));
  assert.notEqual(projectActions()[0], pendingScan);
  assert.equal(f.document.activeElement, projectActions()[0]);
  f.mount.dataset.mode = 'files';
  await f.sync();
  assert.deepEqual(actionNames(), []);
  f.mount.dataset.mode = 'sessions';
  await f.sync();
  assert.deepEqual(actionNames(), ['scan-local', 'project-relationships']);
  assert.equal(f.control.calls.length, 1);

  const retry = f.sync(true);
  await turn();
  const pendingGraph = projectActions()[1];
  pendingGraph.focus();
  f.control.calls[1].resolve(f.reply(1));
  await retry;
  assert.equal(f.mount.dataset.state, 'ready');
  const focused = projectActions()[1];
  assert.notEqual(focused, pendingGraph);
  assert.equal(f.document.activeElement, focused);
  await f.sync();
  const replacement = projectActions()[1];
  assert.notEqual(replacement, focused);
  assert.equal(f.document.activeElement, replacement);
  assert(f.mount.contains(replacement));

  f.mount.dataset.mode = 'files';
  await f.sync();
  assert.deepEqual(actionNames(), []);
  f.mount.dataset.mode = 'sessions';
  f.control.sidebarPreferences.sidebarNavigationMode = 'views';
  await f.sync();
  assert.deepEqual(actionNames(), []);
  f.control.sidebarPreferences.sidebarNavigationMode = 'focused';
  f.control.scope = { spaceId: 'other', scopeRevision: 2 };
  await f.sync();
  assert.deepEqual(actionNames(), []);
});
function navigationFixture() {
  const control = { prefs: { sidebarViews: ['files', 'projects'], sidebarSwitchStyle: 'dropdown', sidebarNavigationMode: 'focused' }, calls: [] };
  const context = vm.createContext({ VIEWS: ['bots', 'projects', 'files'], snapshot: { preferences: { navigationView: 'files' } }, view: 'files', lastNavigationMode: '', lastExperimentEnabled: null, navigationMount: {}, scope: { spaceId: 'personal', scopeRevision: '1' }, viewInteractionRevision: 0, navStatus: '', getScope: () => ({ spaceId: 'personal', scopeRevision: 1 }), getSidebarPreferences: () => control.prefs,
    setSwitcherState() {}, renderSidebar() {}, restoreLegacyComposerSelectionSoon() {}, savePreferences(patch) { control.calls.push(plain(patch)); }, syncCentralRootTreeProjection() {}, currentPage: () => null, renderContext() {}, syncBotAssociations() {}, renderWorkspaceAttention() {}, saveExperimentPreferencePatch() {}, syncExperimentPreferenceState() {} });
  vm.runInContext(functions(unified, ['getCurrentScope', 'sameScope', 'prefs', 'experimentEnabled', 'focusedNavigation', 'sidebarViews', 'ensureVisibleView', 'syncSidebarPreferences']), context); return { control, context };
}
test('focused navigation preserves advanced selected view and restores it when opted in', () => {
  const f = navigationFixture(); f.context.syncSidebarPreferences(); assert.equal(f.context.view, 'bots'); assert.deepEqual(f.control.calls, []); assert.equal(f.context.snapshot.preferences.navigationView, 'files'); assert.deepEqual(f.control.prefs.sidebarViews, ['files', 'projects']);
  f.control.prefs.sidebarNavigationMode = 'views'; f.context.syncSidebarPreferences(); assert.equal(f.context.view, 'files'); assert.deepEqual(f.control.calls, [{ navigationView: 'files' }]);
});
function indexFixture(extra = {}) {
  const document = documentPort(), nodes = Object.create(null); for (const id of ['bot-right-pane', 'bot-associations-panel', 'config-panel', 'bot-pane-close', 'executor-review-open', 'executor-review-notice', 'btn-bot-sessions', 'btn-bot-files', 'btn-more']) { nodes[id] = document.createElement('div'); document.body.appendChild(nodes[id]); }
  const tabs = ['sessions', 'files', 'profile'].map(name => { const node = document.createElement('button'); node.dataset.botPaneTab = name; node.id = 'bot-pane-tab-' + name; nodes[node.id] = node; return node; }); document.querySelectorAll = selector => selector === '[data-bot-pane-tab]' ? tabs : [];
  const requests = [], state = { bots: [{ id: 'a', executorState: { status: 'unknown', runId: 'current-a' }, messages: ['keep'] }, { id: 'b', executorState: { status: 'idle' } }], activeId: 'a', botMode: 'all', view: 'chat', configOpen: false, sidebarNavigationMode: 'focused', sidebarViews: ['projects', 'files'], sidebarSwitchStyle: 'dropdown', settingsPreferencesRevision: 2, boardDrafts: { a: 'keep draft' } };
  const context = vm.createContext({ state, document, window: {}, Promise, console, $: selector => nodes[selector.slice(1)], unifiedWorkspaceScope: () => ({ spaceId: 'personal', scopeRevision: 1 }), unifiedWorkspaceController: { syncBotAssociations() {}, syncSidebarPreferences() {} }, renderConfig() {}, save() {}, openExecutorPickerForBot() {}, executorReviewEpoch: 0, executorReviewKey: '', executorReviewRunId: '', botPaneRequested: false, botPaneDismissed: '', botPaneInitialized: false, botShortcutsController: null, botWorkbenchController: null, botKnowledgeController: null, botPagesController: null, botAppRpaController: null, botPaneTab: 'sessions', botPaneOpenerId: '', SIDEBAR_VIEW_ORDER: ['bots', 'projects', 'files'], sidebarPreferencesSaveBusy: false, sidebarPreferencesSaveEpoch: 0, sidebarPreferencesNotice: '', sidebarPreferencesNoticeIsError: false, pendingSidebarPreferenceAuthority: null, tr: (zh, en) => en, syncDisplayPreferences() {}, flush: () => Promise.resolve({ ok: true }),
    bridge: { inspectExecutor(id) { const d = deferred(); requests.push({ id, ...d }); return d.promise; }, loadState: () => Promise.resolve(state) }, ...extra });
  vm.runInContext(functions(index, ['activeBot', 'normalizeSidebarViews', 'normalizeSidebarSwitchStyle', 'normalizeSidebarNavigationMode', 'normalizeWorkspacePerspectiveExperiment', 'sidebarPreferenceRecord', 'rememberSidebarPreferenceAuthority', 'applySidebarPreferenceRecord', 'sameSidebarPreferenceValues', 'latestSidebarPreferenceAuthority', 'readSidebarPreferenceAuthority', 'sameSidebarWorkspaceScope', 'preserveVisibleSidebarWorkspaceView', 'commitSidebarPreferences', 'botPaneContextKey', 'normalizeBotPaneTab', 'openBotRightPane', 'closeBotRightPane', 'syncExecutorReview', 'syncBotRightPane']), context); return { context, state, document, nodes, tabs, requests };
}
test('typed unknown notice belongs to current Bot/run and ignores prior completed receipt or late A→B→A', async () => {
  const f = indexFixture(); f.context.syncExecutorReview(); await turn(); f.state.activeId = 'b'; f.context.syncExecutorReview(); await turn(); f.state.activeId = 'a'; f.context.syncExecutorReview(); await turn();
  f.requests[2].resolve({ ok: true, botId: 'a', state: { status: 'unknown', runId: 'current-a', receipt: { runId: 'old-done', outcome: 'completed' } } }); await turn();
  assert.equal(f.nodes['executor-review-notice'].hidden, false); assert.equal(f.nodes['executor-review-notice'].dataset.runId, 'current-a');
  f.requests[0].resolve({ ok: true, botId: 'a', state: { status: 'unknown', runId: 'stale-a' } }); f.requests[1].reject(Error('late B')); await turn(); assert.equal(f.nodes['executor-review-notice'].dataset.runId, 'current-a');
  f.state.bots[0].executorState = { status: 'idle', receipt: { runId: 'current-a', outcome: 'completed' } }; f.context.syncExecutorReview(); await turn(); f.requests[3].resolve({ ok: true, botId: 'a', state: f.state.bots[0].executorState }); await turn(); assert.equal(f.nodes['executor-review-notice'].hidden, true);
});
test('right pane background sync does not steal menu focus or reset active conversation', () => {
  const f = indexFixture(), menu = f.document.createElement('button'); menu.focus(); const calls = f.document.focusCalls, bots = plain(f.state.bots), drafts = plain(f.state.boardDrafts); f.context.syncBotRightPane();
  assert.equal(f.nodes['bot-right-pane'].hidden, false); assert.equal(f.nodes['bot-associations-panel'].hidden, false); assert.equal(f.document.activeElement, menu); assert.equal(f.document.focusCalls, calls); assert.equal(f.state.activeId, 'a'); assert.deepEqual(f.state.bots, bots); assert.deepEqual(f.state.boardDrafts, drafts);
  f.state.bots = []; f.context.syncBotRightPane(); assert.equal(f.nodes['bot-right-pane'].hidden, true);
});
test('right pane repeated background sync binds once; only explicit close or keyboard moves focus', () => {
  const f = indexFixture(); f.context.syncBotRightPane(); f.context.syncBotRightPane(); f.context.syncBotRightPane();
  for (const tab of f.tabs) { assert.equal(tab.events.click.length, 1); assert.equal(tab.events.keydown.length, 1); }
  assert.equal(f.nodes['bot-pane-close'].events.click.length, 1); assert.equal(f.nodes['executor-review-open'].events.click.length, 1);
  f.nodes['bot-pane-close'].events.click[0](); assert.equal(f.nodes['bot-right-pane'].hidden, true); assert.equal(f.document.activeElement, f.nodes['btn-bot-sessions']);
  let prevented = false; f.tabs[0].events.keydown[0]({ key: 'End', preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.equal(f.state.configOpen, true); assert.equal(f.nodes['bot-right-pane'].hidden, false); assert.equal(f.document.activeElement, f.tabs[2]);
});
test('saved preference round-trip and a newer remote authority beat a late accepted acknowledgement', async () => {
  const flush = deferred(), loaded = deferred(); const f = indexFixture({ flush: () => flush.promise, bridge: { loadState: () => loaded.promise } });
  const previousBots = plain(f.state.bots), draft = plain(f.state.boardDrafts); const work = f.context.commitSidebarPreferences({ sidebarViews: ['projects', 'files'], sidebarSwitchStyle: 'dropdown', sidebarNavigationMode: 'views' }); assert.equal(f.state.sidebarNavigationMode, 'views');
  f.context.rememberSidebarPreferenceAuthority({ sidebarViews: ['files'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'focused', settingsPreferencesRevision: 5 }); flush.resolve({ ok: true }); await turn(); loaded.resolve({ sidebarViews: ['projects', 'files'], sidebarSwitchStyle: 'dropdown', sidebarNavigationMode: 'views', settingsPreferencesRevision: 3 }); await work;
  assert.equal(f.state.sidebarNavigationMode, 'focused'); assert.deepEqual(plain(f.state.sidebarViews), ['files']); assert.equal(f.state.settingsPreferencesRevision, 5); assert.equal(f.context.sidebarPreferencesSaveBusy, false); assert.deepEqual(f.state.bots, previousBots); assert.deepEqual(f.state.boardDrafts, draft);
});
test('failed durable preference save restores layout and retained views without changing conversation', async () => {
  const f = indexFixture({ flush: () => Promise.resolve({ ok: false, message: 'owned fixture rejected write' }), bridge: { loadState: () => Promise.reject(Error('owned fixture unavailable')) } });
  const bots = plain(f.state.bots), drafts = plain(f.state.boardDrafts);
  await f.context.commitSidebarPreferences({ sidebarViews: ['bots'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'views' });
  assert.equal(f.state.sidebarNavigationMode, 'focused'); assert.deepEqual(plain(f.state.sidebarViews), ['projects', 'files']); assert.equal(f.state.sidebarSwitchStyle, 'dropdown'); assert.equal(f.state.settingsPreferencesRevision, 2);
  assert.equal(f.context.sidebarPreferencesSaveBusy, false); assert.equal(f.context.sidebarPreferencesNoticeIsError, true); assert.deepEqual(f.state.bots, bots); assert.deepEqual(f.state.boardDrafts, drafts);
});
test('new preference authority arriving after the read reaction still wins before the apply reaction', async () => {
  const older = { sidebarViews: ['projects'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'views', settingsPreferencesRevision: 11 };
  const newer = { sidebarViews: ['files'], sidebarSwitchStyle: 'dropdown', sidebarNavigationMode: 'focused', settingsPreferencesRevision: 12 };
  let f;
  f = indexFixture({ bridge: { loadState() {
    const read = Promise.resolve(older);
    // This normal independent Promise reaction queues a remote notification
    // after readSidebarPreferenceAuthority's reaction selects its record,
    // before commitSidebarPreferences's outer success reaction applies it.
    read.then(() => queueMicrotask(() => f.context.rememberSidebarPreferenceAuthority(newer)));
    return read;
  } } });
  await f.context.commitSidebarPreferences({ sidebarViews: ['projects'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'views' });
  assert.equal(f.context.pendingSidebarPreferenceAuthority.settingsPreferencesRevision, 12);
  assert.equal(f.state.settingsPreferencesRevision, 12); assert.equal(f.state.sidebarNavigationMode, 'focused'); assert.deepEqual(plain(f.state.sidebarViews), ['files']);
});
test('failed save also rechecks authority after its read reaction without clearing the new notification', async () => {
  const older = { sidebarViews: ['projects'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'views', settingsPreferencesRevision: 11 };
  const newer = { sidebarViews: ['files'], sidebarSwitchStyle: 'dropdown', sidebarNavigationMode: 'focused', settingsPreferencesRevision: 12 };
  let f;
  f = indexFixture({ flush: () => Promise.resolve({ ok: false, message: 'owned fixture rejected write' }), bridge: { loadState() {
    const read = Promise.resolve(older);
    read.then(() => queueMicrotask(() => f.context.rememberSidebarPreferenceAuthority(newer)));
    return read;
  } } });
  await f.context.commitSidebarPreferences({ sidebarViews: ['projects'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'views' });
  assert.equal(f.context.pendingSidebarPreferenceAuthority.settingsPreferencesRevision, 12);
  assert.equal(f.state.settingsPreferencesRevision, 12); assert.equal(f.state.sidebarNavigationMode, 'focused'); assert.deepEqual(plain(f.state.sidebarViews), ['files']); assert.equal(f.context.sidebarPreferencesNoticeIsError, true); assert.equal(f.context.sidebarPreferencesSaveBusy, false);
});


test('sessions/files are exclusive projections of one authorized cached DTO', async () => {
  const f=associationFixture(), work=f.sync();await turn();
  f.control.calls[0].resolve(f.reply(0,{files:[{id:'a-file',relativePath:'alpha.txt'}],roots:[{id:'a-root',name:'Alpha folder'}],
    relations:[{subjectRef:{type:'BotInstanceRef',id:'instance-a'},predicate:'bot_owns_project',objectRef:{type:'Project',id:'a-project'},objectLabel:'Alpha project'}]}));await work;
  assert.deepEqual(f.mount.querySelectorAll('[data-bot-related-section]').map(n=>n.dataset.botRelatedSection),['projects','sessions']);
  assert.equal(f.mount.querySelectorAll('[data-bot-related-file]').length,0);
  f.mount.dataset.mode='projects';await f.sync();
  assert.deepEqual(f.mount.querySelectorAll('[data-bot-related-section]').map(n=>n.dataset.botRelatedSection),['projects']);
  assert.equal(f.mount.querySelectorAll('[data-bot-related-file]').length,0);
  f.mount.dataset.mode='files';await f.sync();
  assert.deepEqual(f.mount.querySelectorAll('[data-bot-related-section]').map(n=>n.dataset.botRelatedSection),['files']);
  assert.deepEqual(f.mount.querySelectorAll('[data-bot-related-type]').map(n=>n.dataset.botRelatedType),['FileRef','RootBinding']);
  assert.equal(f.mount.querySelectorAll('[data-bot-related-root-binding]').length,1);assert(!f.mount.textContent.includes('Alpha project'));
  f.mount.dataset.mode='sessions';await f.sync();assert.equal(f.mount.querySelectorAll('[data-bot-related-file]').length,0);
  assert.equal(f.control.calls.length,1);
});
test('association rows use recorded history provenance for logos and retain navigation', async () => {
  const f = associationFixture();
  const work = f.sync();
  await turn();
  f.control.calls[0].resolve(f.reply(0, { threads: [
    { id: 'index', title: 'Claude review', importedSession: { sourceRuntime: ' codex ' } },
    { id: 'handoff', title: 'Continued task', historyHandoff: { sourceRuntime: 'kimi' } },
    { id: 'workbuddy', title: 'Imported WorkBuddy', importedSession: { sourceRuntime: 'workbuddy' } },
    { id: 'unknown', title: 'Unknown history', importedSession: { sourceRuntime: '../remote.svg' } },
    { id: 'daily', title: 'Talk about Codex', kind: 'daily' }
  ] }));
  await work;

  const rows = f.mount.querySelectorAll('[data-bot-related-thread]');
  assert.deepEqual(rows.map(row => row.querySelector('img')?.src), [
    'assets/agent-logos/codex.svg', 'assets/agent-logos/kimi.svg', 'assets/agent-logos/workbuddy.svg',
    'assets/agent-logos/generic.svg', undefined
  ]);
  assert.equal(rows[0].getAttribute('aria-label'), 'Claude review · Codex');
  assert.equal(rows[0].querySelector('img').getAttribute('aria-hidden'), 'true');
  assert.equal(rows[0].getAttribute('data-bot-related-thread'), 'index');
  assert.equal(rows[2].title, 'Imported WorkBuddy · WorkBuddy');
  assert.equal(rows[3].getAttribute('aria-label'), 'Unknown history · Unknown source');
  assert.equal(rows[4].textContent, 'Talk about Codex');

  rows[0].events.click[0]();
  assert.deepEqual(f.control.opened, [{ type: 'Thread', id: 'index' }]);
});
test('revoked roots cannot appear as cached associated file or folder rows', () => {
  const f = associationFixture();
  f.context.revokedIndexRoots.add('revoked-root');
  const result = f.context.associationFileEntries({
    files: [{ id: 'revoked-file', rootId: 'revoked-root' }, { id: 'live-file', rootId: 'live-root' }],
    roots: [{ id: 'revoked-root' }, { id: 'live-root' }]
  }, []);
  assert.deepEqual(plain(result).map(entry => entry.ref.id), ['live-file', 'live-root']);
});

test('Files exposes the selected Bot project groups without duplicating its direct folder rows', async () => {
  const f = associationFixture();
  f.control.folders.set('instance-a', [
    { project: { id: 'a-project', name: 'Alpha project' }, roots: [{ id: 'shared-root' }] },
    { project: { id: 'b-project', name: 'Beta project' }, roots: [{ id: 'beta-root' }] }
  ]);
  f.mount.dataset.mode = 'files';
  const work = f.sync(); await turn();
  f.control.calls[0].resolve(f.reply(0, {
    roots: [{ id: 'shared-root', name: 'Duplicate project folder' }, { id: 'direct-root', name: 'Direct folder' }],
    files: [{ id: 'file-a', rootId: 'shared-root', relativePath: 'docs/alpha.md' }]
  }));
  await work;
  assert.deepEqual(f.mount.querySelectorAll('[data-ouw-project-folder-group]').map(row => row.dataset.ouwProjectFolderGroup), ['a-project', 'b-project']);
  assert.deepEqual(f.mount.querySelectorAll('[data-bot-related-root-binding]').map(row => row.dataset.botRelatedRootBinding), ['direct-root']);
  const file = f.mount.querySelector('[data-bot-related-file="file-a"]');
  file.focus();
  await f.sync();
  assert.equal(f.document.activeElement.dataset.botRelatedFile, 'file-a');
  f.document.activeElement.events.click[0]();
  assert.deepEqual(f.control.opened, [{ type: 'FileRef', id: 'file-a', rootId: 'shared-root' }]);
  f.control.botId = 'b';
  const b = f.sync(); await turn();
  f.control.calls[1].resolve(f.reply(1));
  await b;
  assert.equal(f.mount.querySelectorAll('[data-ouw-project-folder-group]').length, 0);
});
test('mode change during a detail request paints only the latest projection without a second request',async()=>{
  const f=associationFixture(),work=f.sync();await turn();f.mount.dataset.mode='files';await f.sync();
  f.control.calls[0].resolve(f.reply(0,{files:[{id:'safe-file',name:'SAFE FILE'}]}));await work;
  assert(!f.mount.textContent.includes('instance-a-session'));assert(f.mount.textContent.includes('SAFE FILE'));assert.equal(f.control.calls.length,1);
});
test('empty projections are direct and omit empty project sections or unrelated global data',async()=>{
  const f=associationFixture();f.context.snapshot.threads=[{id:'foreign',title:'GLOBAL THREAD'}];f.context.snapshot.files=[{id:'foreign-file',name:'GLOBAL FILE'}];
  const work=f.sync();await turn();f.control.calls[0].resolve(f.reply(0,{threads:[],files:[],roots:[],relations:[]}));await work;
  assert(f.mount.textContent.includes('No sessions'));assert.equal(f.mount.querySelectorAll('[data-bot-related-section]').length,1);
  f.mount.dataset.mode='files';await f.sync();assert(f.mount.textContent.includes('No files'));assert(!f.mount.textContent.includes('GLOBAL'));
});
test('View all expands only the cached category, preserving the other projection and authorization boundary',async()=>{
  const f=associationFixture();f.mount.dataset.mode='files';const work=f.sync();await turn();
  f.control.calls[0].resolve(f.reply(0,{files:Array.from({length:15},(_,i)=>({id:'file-'+i,name:'File '+i}))}));await work;
  assert.equal(f.mount.querySelectorAll('[data-bot-related-file]').length,12);
  const more=f.mount.querySelectorAll('[data-bot-related-ref]').find(n=>n.dataset.botRelatedRef==='more:files');more.events.click[0]();
  assert.equal(f.mount.querySelectorAll('[data-bot-related-file]').length,15);assert.equal(more.getAttribute('aria-expanded'),'true');
  assert.equal(f.control.calls.length,1);assert.deepEqual(f.control.opened,[]);
  await f.sync();assert.equal(f.mount.querySelectorAll('[data-bot-related-file]').length,15);
  f.mount.dataset.mode='sessions';await f.sync();assert.equal(f.mount.querySelectorAll('[data-bot-related-file]').length,0);
});
test('explicit sessions/files/profile open keeps selection separate, supports legacy related and closes to its actual opener',()=>{
  const f=indexFixture();f.context.openBotRightPane('files','btn-bot-files');
  assert.equal(f.nodes['bot-right-pane'].dataset.activeTab,'files');assert.equal(f.nodes['bot-associations-panel'].dataset.mode,'files');
  assert.equal(f.nodes['btn-bot-files'].getAttribute('aria-pressed'),'true');assert.equal(f.nodes['btn-bot-sessions'].getAttribute('aria-expanded'),'false');
  f.context.openBotRightPane('files');assert.equal(f.nodes['bot-right-pane'].hidden,false);
  f.context.openBotRightPane('profile');assert.equal(f.nodes['bot-associations-panel'].hidden,true);
  f.context.closeBotRightPane();assert.equal(f.document.activeElement,f.nodes['btn-bot-files']);
  f.context.openBotRightPane('related','btn-bot-sessions');assert.equal(f.nodes['bot-right-pane'].dataset.activeTab,'sessions');
  assert.equal(f.nodes['bot-associations-panel'].getAttribute('aria-labelledby'),'bot-pane-tab-sessions');
});
test('three pane tabs cycle Left/Right, Home/End and Escape without changing the Bot or drafts',()=>{
  const f=indexFixture(),before=plain(f.state.boardDrafts);f.context.openBotRightPane('sessions','btn-bot-sessions');
  const key=(tab,key)=>f.tabs[tab].events.keydown[0]({key,preventDefault(){}});
  key(0,'ArrowRight');assert.equal(f.nodes['bot-right-pane'].dataset.activeTab,'files');assert.equal(f.document.activeElement,f.tabs[1]);
  key(1,'ArrowRight');assert.equal(f.state.configOpen,true);assert.equal(f.document.activeElement,f.tabs[2]);
  key(2,'ArrowRight');assert.equal(f.nodes['bot-right-pane'].dataset.activeTab,'sessions');
  key(0,'ArrowLeft');assert.equal(f.document.activeElement,f.tabs[2]);key(2,'Home');assert.equal(f.document.activeElement,f.tabs[0]);
  key(0,'End');assert.equal(f.document.activeElement,f.tabs[2]);
  f.nodes['bot-right-pane'].events.keydown[0]({key:'Escape',preventDefault(){}});assert.equal(f.nodes['bot-right-pane'].hidden,true);
  assert.equal(f.state.activeId,'a');assert.deepEqual(f.state.boardDrafts,before);assert.equal(f.document.activeElement,f.nodes['btn-bot-sessions']);
});

test('obsolete buttons from another projection cannot navigate or alter the current selection',async()=>{
  const f=associationFixture(),work=f.sync();await turn();f.control.calls[0].resolve(f.reply(0,{files:[{id:'file-a',name:'File A'}]}));await work;
  const oldThread=f.mount.querySelectorAll('[data-bot-related-thread]')[0];
  f.mount.dataset.mode='files';await f.sync();oldThread.events.click[0]();assert.deepEqual(f.control.opened,[]);assert.equal(f.mount.dataset.mode,'files');
});
test('Bot changes retain the files projection while replacing only authorized Bot data',async()=>{
  const f=associationFixture();f.mount.dataset.mode='files';let work=f.sync();await turn();f.control.calls[0].resolve(f.reply(0,{files:[{id:'a-only',name:'A ONLY'}]}));await work;
  f.control.botId='b';work=f.sync();await turn();assert(!f.mount.textContent.includes('A ONLY'));
  f.control.calls[1].resolve(f.reply(1,{files:[{id:'b-only',name:'B ONLY'}]}));await work;
  assert.equal(f.mount.dataset.mode,'files');assert(f.mount.textContent.includes('B ONLY'));assert(!f.mount.textContent.includes('session'));assert(!f.mount.textContent.includes('A ONLY'));
});

test('explicit header and overflow opens focus the visible tab and close to the original trigger',()=>{
  const f=indexFixture();f.nodes['btn-bot-files'].focus();f.context.openBotRightPane('files','btn-bot-files');
  assert.equal(f.document.activeElement,f.tabs[1]);f.context.closeBotRightPane();assert.equal(f.document.activeElement,f.nodes['btn-bot-files']);
  f.context.openBotRightPane('sessions','btn-more');assert.equal(f.document.activeElement,f.tabs[0]);
  f.context.closeBotRightPane();assert.equal(f.document.activeElement,f.nodes['btn-more']);
});
test('an open without an explicit opener or a hidden empty pane cannot steal focus',()=>{
  const f=indexFixture(),menu=f.document.createElement('button');menu.focus();const before=f.document.focusCalls;
  f.context.openBotRightPane('files');assert.equal(f.document.activeElement,menu);assert.equal(f.document.focusCalls,before);
  f.state.bots=[];f.context.openBotRightPane('sessions','btn-bot-sessions');assert.equal(f.nodes['bot-right-pane'].hidden,true);
  assert.equal(f.document.activeElement,menu);assert.equal(f.document.focusCalls,before);
});

test('Bot menu close resolves its current row trigger after a sidebar repaint',()=>{
  const f=indexFixture(),originalQuery=f.document.querySelectorAll;
  f.document.querySelectorAll=selector=>selector==='[data-ouw-bot-relations-menu-id]'?f.document.body.querySelectorAll(selector):originalQuery(selector);
  const old=f.document.createElement('button');old.dataset.ouwBotRelationsMenuId='a';f.document.body.appendChild(old);
  f.context.openBotRightPane('files','bot-relations:a');assert.equal(f.document.activeElement,f.tabs[1]);
  const fresh=f.document.createElement('button');fresh.dataset.ouwBotRelationsMenuId='a';
  f.document.body.replaceChildren(...f.document.body.children.filter(node=>node!==old),fresh);
  f.context.closeBotRightPane();assert.equal(f.document.activeElement,fresh);assert.notEqual(f.document.activeElement,old);
});

function experimentAnchorFixture() {
  const control = {
    page: null, view: 'bots',
    snapshot: {
      revision: 7,
      bots: [{ id: 'bot-a', name: 'Alpha BOT' }, { id: 'bot-b', name: 'Beta BOT' }],
      threads: [
        { id: 'daily-a', title: '同名会话', kind: 'daily', botRef: { type: 'BotInstanceRef', id: 'bot-a' } },
        { id: 'task-a', title: '同名会话', kind: 'task', primaryProjectId: 'project-a', participatingBotRef: { type: 'BotInstanceRef', id: 'bot-a' } },
        { id: 'task-b', title: '另一个任务', kind: 'task', participatingBotRef: { type: 'BotInstanceRef', id: 'bot-b' } },
        { id: 'legacy-a', title: '旧任务', kind: 'legacy-task' }
      ],
      tasks: [{ id: 'work-a', primaryProjectId: 'project-a' }],
      projects: [{ id: 'project-a', name: '工程 A' }],
      files: [], roots: [], runs: []
    }
  };
  const context = vm.createContext({
    control, snapshot: control.snapshot, VIEWS: ['bots', 'projects', 'files'], view: 'bots', folderAuthorizationRevision: 0, revokedIndexRoots: new Set(),
    currentPage: () => control.page, pageTitle: page => page && page.title || '',
    legacyContextBot: () => null, tr: (zh, en) => en, getCurrentScope: () => ({ spaceId: 'personal', scopeRevision: 4 }),
    messageForError: error => error && error.message || String(error || '')
  });
  vm.runInContext(functions(unified, ['normalizeRef', 'refKey', 'safeName', 'threadTaskId', 'projectIdForThread',
    'experimentAnchor', 'experimentAnchorKey', 'experimentCategories', 'experimentRefLabel', 'isIndexOnlyImportedThread',
    'associationSessionEntry', 'profileSessionMode', 'associationRootIds', 'associationFileEntries',
    'experimentBotEntries', 'experimentTaskEntries', 'experimentFileEntries', 'experimentSectionMeta']), context);
  return { control, context };
}

test('experiment anchor stays on the centre object while the main perspective changes', () => {
  const f = experimentAnchorFixture();
  assert.equal(f.context.experimentAnchor(), null);
  f.control.page = { ref: { type: 'FileRef', id: 'file-a', rootId: 'root-a', revision: 3 }, file: { revision: 3, rootId: 'root-a' }, title: 'alpha.txt' };
  const anchor = f.context.experimentAnchor();
  assert.equal(anchor.kind, 'files');
  assert.equal(anchor.key, 'FileRef:file-a|root-a|3');
  assert.equal(f.context.experimentAnchorKey(anchor, { spaceId: 'personal', scopeRevision: 4 }), 'personal|4|FileRef:file-a|root-a|3|7|0');
  f.context.view = 'projects';
  assert.equal(f.context.experimentAnchor().ref.id, 'file-a', 'view rotation cannot replace the anchor');
});

test('a cached linked projection draws once and still fences late results', async () => {
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const old = deferred();
  const draws = [];
  let anchor = { key: 'old' };
  const ready = { detail: { label: 'current' } };
  const context = vm.createContext({
    associationsMount: {}, stopped: false, experimentAssociationEpoch: 0, experimentAssociationKey: '',
    experimentAssociationCache: new Map([['current', ready]]), getCurrentScope: () => scope,
    sameScope: (left, right) => left === right, experimentAnchor: () => anchor,
    experimentAnchorKey: value => value.key,
    experimentFetchAssociations(value) { assert.equal(value.key, 'old'); return old.promise; },
    renderExperimentAssociations: (item, data) => draws.push({ key: item.key, data })
  });
  vm.runInContext(productionFunction(unified, 'syncExperimentAssociations'), context);
  const pending = context.syncExperimentAssociations();
  anchor = { key: 'current' };
  assert.equal(await context.syncExperimentAssociations(), true);
  old.resolve({ detail: { label: 'stale' } });
  assert.equal(await pending, false);
  assert.equal(draws.length, 2);
  assert.equal(draws[1].key, 'current');
  assert.equal(draws[1].data, ready);
});

test('complementary categories are a fixed two-of-three complement', () => {
  const f = experimentAnchorFixture();
  f.context.view = 'bots'; assert.deepEqual(Array.from(f.context.experimentCategories()), ['tasks', 'files']);
  f.context.view = 'projects'; assert.deepEqual(Array.from(f.context.experimentCategories()), ['bots', 'files']);
  f.context.view = 'files'; assert.deepEqual(Array.from(f.context.experimentCategories()), ['bots', 'tasks']);
});

test('task association accepts only standalone task threads; daily keeps its own home', () => {
  const f = experimentAnchorFixture();
  f.control.page = { ref: { type: 'BotInstanceRef', id: 'bot-a' }, title: 'Alpha BOT' };
  const anchor = f.context.experimentAnchor();
  const scopedThreads = f.control.snapshot.threads.filter(thread => !thread.participatingBotRef || thread.participatingBotRef.id === 'bot-a');
  const tasks = f.context.experimentTaskEntries(anchor, { detail: { entity: { type: 'BotInstanceRef', id: 'bot-a' }, threads: scopedThreads } });
  assert.deepEqual(Array.from(tasks, item => item.ref.id).sort(), ['task-a'], 'daily and legacy records never enter the task-session projection');
  assert.equal(tasks[0].label, '同名会话');
});

test('file collaboration records can trace back to their standalone task session', () => {
  const f = experimentAnchorFixture();
  f.control.page = { ref: { type: 'FileRef', id: 'file-a', rootId: 'root-a', revision: 3 }, file: { revision: 3, rootId: 'root-a' }, title: 'alpha.txt' };
  const anchor = f.context.experimentAnchor();
  const tasks = f.context.experimentTaskEntries(anchor, { participation: { records: [
    { threadRef: { type: 'Thread', id: 'task-b' } },
    { threadRef: { type: 'Thread', id: 'daily-a' } }
  ] } });
  assert.deepEqual(Array.from(tasks, item => item.ref.id), ['task-b']);
  const files = f.context.experimentFileEntries(anchor, { detail: { files: [{ id: 'file-a', rootId: 'root-a', relativePath: 'alpha.txt' }], relations: [] } });
  assert.deepEqual(Array.from(files, item => item.ref.id), ['file-a']);
  assert.deepEqual(Array.from(files[0].roles), ['Current file']);
});

test('project and participant roles are projected separately from actual executors', () => {
  const f = experimentAnchorFixture();
  f.control.page = { ref: { type: 'Thread', id: 'task-a' }, title: '同名会话' };
  const anchor = f.context.experimentAnchor();
  const bots = f.context.experimentBotEntries(anchor, { detail: {
    entity: { type: 'Thread', id: 'task-a', participatingBotRef: { type: 'BotInstanceRef', id: 'bot-a' } },
    relations: [{ subjectRef: { type: 'BotInstanceRef', id: 'bot-b' }, predicate: 'bot_owns_project', objectRef: { type: 'Project', id: 'project-a' }, subjectLabel: 'Beta BOT' }],
    threads: []
  } });
  const byId = Object.fromEntries(Array.from(bots, item => [item.ref.id, Array.from(item.roles)]));
  assert.deepEqual(byId['bot-a'], ['Thread participant']);
  assert.deepEqual(byId['bot-b'], ['Project manager']);
  assert.equal(byId.threadexec_missing, undefined);
});

function taskUpdateDrawerFixture(extra = {}) {
  const document = documentPort(), nodes = Object.create(null);
  for (const id of ['bot-right-pane', 'bot-associations-panel', 'config-panel', 'bot-pane-close', 'executor-review-open', 'executor-review-notice', 'btn-bot-sessions', 'btn-bot-files', 'btn-more']) {
    nodes[id] = document.createElement('div');
    document.body.appendChild(nodes[id]);
  }
  const tabs = ['sessions', 'files', 'workbench', 'profile'].map(name => {
    const node = document.createElement('button');
    node.dataset.botPaneTab = name;
    node.id = 'bot-pane-tab-' + name;
    nodes[node.id] = node;
    return node;
  });
  document.querySelectorAll = selector => selector === '[data-bot-pane-tab]' ? tabs : [];
  const state = {
    bots: [{ id: 'a', messages: [], files: [], executorState: { status: 'idle' } }],
    activeId: 'a',
    botMode: 'all',
    view: 'chat',
    configOpen: false,
    sidebarNavigationMode: 'views',
    sidebarViews: ['projects', 'files'],
    sidebarSwitchStyle: 'dropdown',
    orgMinimal: false,
    primaryBotId: 'a'
  };
  const win = { __openbotUserDismissedDrawerForTurn: false };
  const context = vm.createContext({
    state,
    document,
    window: win,
    Promise,
    console,
    $: selector => nodes[selector.slice(1)],
    unifiedWorkspaceScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    unifiedWorkspaceController: { syncBotAssociations() {}, syncSidebarPreferences() {} },
    renderConfig() {},
    save() {},
    now: () => 1700000000000,
    botById: id => state.bots.find(b => b.id === id) || null,
    recordTask() {},
    brainPausedRuns: {},
    clearToolProgress() {},
    syncBrainActivity() {},
    renderAll() {},
    renderChat() {},
    refreshTaskStrip() {},
    renderOrgDrawer() {},
    refreshPresence() {},
    syncExecutorReview() {},
    botPaneRequested: false,
    botPaneDismissed: '',
    botPaneInitialized: false,
    botShortcutsController: null,
    botWorkbenchController: null,
    botKnowledgeController: null,
    botPagesController: null,
    botAppRpaController: null,
    botPaneTab: 'sessions',
    botPaneOpenerId: '',
    tr: (zh, en) => en,
    bridge: { loadState: () => Promise.resolve(state) },
    ...extra
  });
  vm.runInContext(functions(index, [
    'activeBot',
    'normalizeSidebarNavigationMode',
    'normalizeWorkspacePerspectiveExperiment',
    'botPaneContextKey',
    'normalizeBotPaneTab',
    'openBotRightPane',
    'closeBotRightPane',
    'syncBotRightPane',
    'maybeAutoOpenDeliverableDrawer',
    'onTaskUpdate'
  ]), context);
  context.syncBotRightPane();
  return { context, state, document, nodes, win };
}

test('R13-2 onTaskUpdate never auto-opens deliverable drawer for non-confirmed completionStatus values', () => {
  for (const badStatus of ['unknown', 'unmet', 'unconfirmed', 'advisory-unexecuted', 'failed']) {
    const f = taskUpdateDrawerFixture();
    assert.equal(f.nodes['bot-right-pane'].hidden, true);
    f.context.onTaskUpdate({
      task: { id: 'task_' + badStatus, botId: 'a', status: 'done', resultPending: false, completionStatus: badStatus },
      message: { id: 'msg_' + badStatus, kind: 'task', taskResultSaved: true },
      file: { name: 'deliverable-' + badStatus + '.md', content: '# Deliverable', size: 13 }
    });
    assert.equal(f.context.botPaneRequested, false, 'must not open for completionStatus=' + badStatus);
    assert.equal(f.nodes['bot-right-pane'].hidden, true, 'pane stays hidden for completionStatus=' + badStatus);
  }

  // Also reject non-confirmed message.completionStatus or resultPending: true or non-done status
  const fMsg = taskUpdateDrawerFixture();
  fMsg.context.onTaskUpdate({
    task: { id: 'task_msg_adv', botId: 'a', status: 'done', resultPending: false },
    message: { id: 'msg_adv', kind: 'task', taskResultSaved: true, completionStatus: 'advisory-unexecuted' },
    file: { name: 'adv.md', content: 'hi', size: 2 }
  });
  assert.equal(fMsg.context.botPaneRequested, false);
  assert.equal(fMsg.nodes['bot-right-pane'].hidden, true);

  const fPending = taskUpdateDrawerFixture();
  fPending.context.onTaskUpdate({
    task: { id: 'task_pend', botId: 'a', status: 'done', resultPending: true, completionStatus: 'confirmed' },
    message: { id: 'msg_pend', kind: 'task', taskResultSaved: true },
    file: { name: 'pend.md', content: 'hi', size: 2 }
  });
  assert.equal(fPending.context.botPaneRequested, false);
  assert.equal(fPending.nodes['bot-right-pane'].hidden, true);
});

test('R13-2 onTaskUpdate and maybeAutoOpenDeliverableDrawer open only on positive completion and respect user dismissal', () => {
  for (const goodStatus of ['confirmed', 'not-required', '']) {
    const f = taskUpdateDrawerFixture();
    f.context.onTaskUpdate({
      task: { id: 'task_' + (goodStatus || 'empty'), botId: 'a', status: 'done', resultPending: false, completionStatus: goodStatus },
      message: { id: 'msg_' + (goodStatus || 'empty'), kind: 'task', taskResultSaved: true },
      file: { name: 'ok.md', content: '# OK', size: 4 }
    });
    assert.equal(f.context.botPaneRequested, true, 'auto-opens for completionStatus=' + JSON.stringify(goodStatus));
    assert.equal(f.nodes['bot-right-pane'].hidden, false);
    assert.equal(f.nodes['bot-right-pane'].dataset.activeTab, 'files');

    // Workbench tab when task deliverable has no file
    const fWb = taskUpdateDrawerFixture();
    fWb.context.onTaskUpdate({
      task: { id: 'task_wb_' + (goodStatus || 'empty'), botId: 'a', status: 'done', resultPending: false, completionStatus: goodStatus },
      message: { id: 'msg_wb', kind: 'task', taskResultSaved: true }
    });
    assert.equal(fWb.context.botPaneRequested, true);
    assert.equal(fWb.nodes['bot-right-pane'].dataset.activeTab, 'dsh');

    // Respects user dismissal for the turn
    const fDismissed = taskUpdateDrawerFixture();
    fDismissed.win.__openbotUserDismissedDrawerForTurn = true;
    fDismissed.context.onTaskUpdate({
      task: { id: 'task_dis_' + (goodStatus || 'empty'), botId: 'a', status: 'done', resultPending: false, completionStatus: goodStatus },
      message: { id: 'msg_dis', kind: 'task', taskResultSaved: true },
      file: { name: 'ok.md', content: '# OK', size: 4 }
    });
    assert.equal(fDismissed.context.botPaneRequested, false);
    assert.equal(fDismissed.nodes['bot-right-pane'].hidden, true);
  }

  // Direct maybeAutoOpenDeliverableDrawer contract checks
  const fDirect = taskUpdateDrawerFixture();
  for (const badOutcome of ['unknown', 'unmet', 'unconfirmed', 'advisory-unexecuted', 'failed', 'stopped', undefined, '']) {
    assert.equal(fDirect.context.maybeAutoOpenDeliverableDrawer('a', { settledOutcome: badOutcome, hasDeliverable: true }), false);
    assert.equal(fDirect.nodes['bot-right-pane'].hidden, true);
  }
  assert.equal(fDirect.context.maybeAutoOpenDeliverableDrawer('a', { settledOutcome: 'completed', hasDeliverable: true, targetTab: 'files' }), true);
  assert.equal(fDirect.nodes['bot-right-pane'].hidden, false);
});

test('R13-2 onTaskUpdate blocks unverifiable/unmet activeAcceptance and unknown executorState while allowing passed+idle', () => {
  const { publicTask } = require('../src/tasks');

  const makeScoped = (executorStatus) => {
    const f = taskUpdateDrawerFixture();
    f.state.bots = [{ id: 'b1', messages: [], files: [], executorState: { status: executorStatus } }];
    f.state.activeId = 'b1';
    const openCalls = [];
    const origOpen = f.context.openBotRightPane;
    f.context.openBotRightPane = (tab, opener) => {
      openCalls.push({ tab, opener });
      return origOpen(tab, opener);
    };
    return { f, openCalls };
  };

  for (const status of ['unverifiable', 'unmet']) {
    const { f, openCalls } = makeScoped('idle');
    const pub = publicTask({
      id: 't1',
      runId: 't1',
      botId: 'b1',
      status: 'done',
      resultPending: false,
      activeAcceptanceResult: { status, code: 'ACCEPTANCE_DELIVERY_NOT_PROVEN' }
    });
    f.context.onTaskUpdate({
      task: pub,
      message: { id: 'm_' + status, kind: 'task', taskResultSaved: true },
      file: { name: 'out-' + status + '.md', content: '# Out', size: 5 }
    });
    assert.equal(openCalls.length, 0, 'must not open for activeAcceptance=' + status);
    assert.equal(f.context.botPaneRequested, false);
    assert.equal(f.nodes['bot-right-pane'].hidden, true);
  }

  // Unknown executor state must never auto-open even when activeAcceptance is passed
  {
    const { f, openCalls } = makeScoped('unknown');
    f.context.onTaskUpdate({
      task: { id: 't2', runId: 't2', botId: 'b1', status: 'done', resultPending: false, activeAcceptance: { status: 'passed' } },
      message: { id: 'm_unk', kind: 'task', taskResultSaved: true },
      file: { name: 'out-unk.md', content: '# Out', size: 5 }
    });
    assert.equal(openCalls.length, 0, 'must not open when executorState.status === unknown');
    assert.equal(f.context.botPaneRequested, false);
    assert.equal(f.nodes['bot-right-pane'].hidden, true);
  }

  // Passed activeAcceptance with idle executor still opens
  {
    const { f, openCalls } = makeScoped('idle');
    f.context.onTaskUpdate({
      task: { id: 't3', runId: 't3', botId: 'b1', status: 'done', resultPending: false, activeAcceptance: { status: 'passed' } },
      message: { id: 'm_ok', kind: 'task', taskResultSaved: true },
      file: { name: 'out-ok.md', content: '# Out', size: 5 }
    });
    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0].tab, 'files');
    assert.equal(f.context.botPaneRequested, true);
    assert.equal(f.nodes['bot-right-pane'].hidden, false);
  }
});

test('R13-2 wireBridge onDone checks all completion sources independently and blocks unknown executorState', () => {
  function runOnDoneCase({ payload, persistedMsg = null, executorStatus = 'idle' }) {
    const handlers = {};
    const openCalls = [];
    const bot = {
      id: 'b1',
      messages: persistedMsg ? [persistedMsg] : [],
      files: [],
      executorState: { status: executorStatus }
    };
    const state = { bots: [bot], activeId: 'b1', view: 'chat', botMode: 'all' };
    const cur = { id: 's1', botId: 'b1', text: 'reply' };
    const steerOutcomeNotices = {};
    const followupsByBot = { b1: [{ id: 'q1', text: 'queued followup' }] };
    const context = vm.createContext({
      state,
      window: {},
      $: () => null,
      bridge: {
        onDelta() {},
        onDone(fn) { handlers.onDone = fn; },
        onError() {}
      },
      pendingFromEvent: () => cur,
      presenceOutcomes: {},
      now: () => 1700000000000,
      setPendingFor() {},
      brainPausedRuns: {},
      syncBrainActivity() {},
      clearPendingStatus() {},
      clearToolProgress() {},
      updateActiveBusy() {},
      botById: id => state.bots.find(b => b.id === id) || null,
      providerModelForBot: () => 'gpt-5',
      pruneResolvedBotErrors() {},
      save() {},
      tr: (zh, en) => en,
      followupsByBot,
      steerOutcomeNotices,
      renderChat() {},
      refreshBoard() {},
      scrollChat() {},
      maybeSummarize() {},
      syncSteerTray() {},
      maybeAutoOpenDeliverableDrawer: (botId, opts) => {
        openCalls.push({ botId, opts });
        return true;
      }
    });
    vm.runInContext(functions(index, ['wireBridge']), context);
    context.wireBridge();
    assert.equal(typeof handlers.onDone, 'function');
    handlers.onDone(payload);
    return { openCalls, steerOutcomeNotices };
  }

  // 1. p.completionStatus='confirmed' must not mask message.completionStatus='advisory-unexecuted'
  {
    const res = runOnDoneCase({
      payload: {
        settledOutcome: 'completed',
        completionStatus: 'confirmed',
        message: { completionStatus: 'advisory-unexecuted', taskDelivery: {} },
        kind: 'tool-run'
      }
    });
    assert.equal(res.openCalls.length, 0);
    assert(res.steerOutcomeNotices.b1, 'must preserve queued followups when message.completionStatus is advisory-unexecuted');
  }

  // 2. persisted.completionStatus='unmet' must block even if p.completionStatus='confirmed'
  {
    const res = runOnDoneCase({
      persistedMsg: { id: 'msg_1', role: 'bot', text: 'done', completionStatus: 'unmet' },
      payload: {
        messageId: 'msg_1',
        settledOutcome: 'completed',
        completionStatus: 'confirmed',
        kind: 'tool-run'
      }
    });
    assert.equal(res.openCalls.length, 0);
    assert(res.steerOutcomeNotices.b1, 'must preserve queued followups when persisted.completionStatus is unmet');
  }

  // 3. p.completion.status='unconfirmed' must block even if p.completionStatus='confirmed'
  {
    const res = runOnDoneCase({
      payload: {
        settledOutcome: 'completed',
        completionStatus: 'confirmed',
        completion: { status: 'unconfirmed' },
        kind: 'tool-run'
      }
    });
    assert.equal(res.openCalls.length, 0);
    assert(res.steerOutcomeNotices.b1, 'must preserve queued followups when p.completion.status is unconfirmed');
  }

  // 4. bot.executorState.status='unknown' must block even if all completion statuses are confirmed
  {
    const res = runOnDoneCase({
      executorStatus: 'unknown',
      payload: {
        settledOutcome: 'completed',
        completionStatus: 'confirmed',
        kind: 'tool-run'
      }
    });
    assert.equal(res.openCalls.length, 0);
    assert(res.steerOutcomeNotices.b1, 'must preserve queued followups when bot.executorState.status is unknown');
  }

  // 5. Positive control: all completion sources confirmed/not-required and executor idle
  {
    const res = runOnDoneCase({
      executorStatus: 'idle',
      persistedMsg: { id: 'msg_ok', role: 'bot', text: 'done', completionStatus: 'confirmed' },
      payload: {
        messageId: 'msg_ok',
        settledOutcome: 'completed',
        completionStatus: 'confirmed',
        completion: { status: 'not-required' },
        kind: 'tool-run'
      }
    });
    assert.equal(res.openCalls.length, 1);
    assert.equal(res.openCalls[0].opts.targetTab, 'workbench');
    assert.equal(res.steerOutcomeNotices.b1, undefined);
  }
});

test('syncBotAssociations ignores stale resolve/reject after Bot -> Session switch and recovers on Session -> Bot', async () => {
  const f = associationFixture();
  f.context.view = 'bots';
  const inflight = f.sync();
  await turn();
  assert.equal(f.control.calls.length, 1);
  assert.equal(f.context.associationStatus, 'loading');

  // Simulate setView('projects'): increment associationEpoch, reset loading -> idle, render Session DOM into mount.
  f.context.view = 'projects';
  f.context.associationEpoch += 1;
  if (f.context.associationStatus === 'loading') f.context.associationStatus = 'idle';
  const sessionMarker = f.document.createElement('div');
  sessionMarker.dataset.ouwSessionPanel = 'active';
  sessionMarker.textContent = 'SESSION_RIGHT_PANE';
  f.mount.replaceChildren(sessionMarker);
  f.mount.dataset.renderedMode = 'files';

  // Late resolution of the Bot-mode detail request must NOT clobber Session DOM.
  f.control.calls[0].resolve(f.reply(0, { threads: [{ id: 'bot-t1', title: 'CLOBBER_BOT_THREAD' }] }));
  const settled = await inflight;
  assert.equal(settled, false);
  assert.equal(f.mount.dataset.renderedMode, 'files');
  assert.equal(f.mount.textContent, 'SESSION_RIGHT_PANE');
  assert(!f.mount.textContent.includes('CLOBBER_BOT_THREAD'));

  // Direct renderBotAssociations / associationMessage calls while in Session mode must also be no-ops.
  f.context.renderBotAssociations(f.reply(0), f.context.currentAssociationKey());
  f.context.associationMessage('SHOULD_NOT_OVERWRITE', 'error');
  assert.equal(f.mount.textContent, 'SESSION_RIGHT_PANE');

  // Switch back to Bot mode: must NOT be stuck in associationStatus === 'loading'.
  f.context.view = 'bots';
  f.mount.dataset.renderedMode = 'sessions';
  f.mount.dataset.mode = 'sessions';
  const recovery = f.sync();
  await turn();
  assert.equal(f.control.calls.length, 2);
  f.control.calls[1].resolve(f.reply(1, { threads: [{ id: 'bot-t2', title: 'RECOVERED_BOT_THREAD' }] }));
  const ok = await recovery;
  assert.equal(ok, true);
  assert.equal(f.context.associationStatus, 'ready');
  assert(f.mount.textContent.includes('RECOVERED_BOT_THREAD'));
});

test('syncBotAssociations ignores stale rejection after Bot -> Session switch without overwriting Session DOM', async () => {
  const f = associationFixture();
  f.context.view = 'bots';
  const inflight = f.sync();
  await turn();
  assert.equal(f.control.calls.length, 1);

  f.context.view = 'projects';
  f.context.associationEpoch += 1;
  if (f.context.associationStatus === 'loading') f.context.associationStatus = 'idle';
  const sessionMarker = f.document.createElement('div');
  sessionMarker.textContent = 'SESSION_STAYS_INTACT';
  f.mount.replaceChildren(sessionMarker);

  f.control.calls[0].reject(new Error('LATE_BOT_ERROR'));
  const settled = await inflight;
  assert.equal(settled, false);
  assert.equal(f.mount.textContent, 'SESSION_STAYS_INTACT');
  assert(!f.mount.textContent.includes('LATE_BOT_ERROR'));
  assert.equal(f.context.associationStatus, 'idle');
});

function perspectiveRightPaneFixture(options = {}) {
  const document = documentPort();
  const mount = document.createElement('section');
  const contentRoot = document.createElement('section');
  const contentMount = document.createElement('div');
  const pageHeader = document.createElement('header');
  const pageHost = document.createElement('div');
  const listMount = document.createElement('div');
  document.body.append(mount, contentRoot, contentMount, pageHeader, pageHost, listMount);
  const control = {
    scope: { spaceId: 'personal', scopeRevision: 1 },
    botId: 'a',
    liveBots: [{ id: 'a' }],
    detailCalls: [],
    subagentCalls: [],
    sessionTab: options.sessionTab || 'session-bots',
    botTab: options.botTab || 'sessions',
    rightPaneVisible: options.rightPaneVisible !== false,
    persistedViews: []
  };
  const snapshot = {
    ok: true,
    ...control.scope,
    revision: 1,
    bots: [{ id: 'instance-a', botId: 'a', name: 'Bot A' }],
    threads: [{ id: 't-1', title: 'Task t-1', kind: 'task' }],
    projects: [],
    tasks: [],
    roots: [],
    files: [],
    preferences: { navigationView: 'bots' }
  };
  let context;
  const syncPaneFromHost = () => {
    const mode = context.view === 'projects' ? 'sessions' : 'bots';
    const tab = mode === 'sessions' ? control.sessionTab : control.botTab;
    mount.dataset.mode = tab;
    context.syncRightPane(control.rightPaneVisible, tab);
  };
  context = vm.createContext({
    VIEWS: ['bots', 'projects'],
    document,
    root: {},
    console,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    RegExp,
    JSON,
    encodeURIComponent,
    associationsMount: mount,
    contentRoot,
    contentMount,
    pageHeader,
    pageHost,
    listMount,
    stopped: false,
    started: true,
    operationCounter: 0,
    associationEpoch: 0,
    associationKey: '',
    inlineSessionToolbar: null, inlineTerminalStatusNode: null, delegationUpdateTimer: null,
    detailReadRequests: new Map(),
    detailReadCache: new Map(), workspaceStateCache: new Map(), workspaceStateRequests: new Map(),
    associationStatus: 'idle',
    associationDetail: null,
    associationExpanded: {},
    revokedIndexRoots: new Set(),
    scope: { ...control.scope },
    snapshot,
    view: 'bots',
    viewInteractionRevision: 0,
    perspectiveSwitchSeq: 0,
    rightPaneRenderGen: 0,
    rightPaneVisibleState: control.rightPaneVisible,
    rightPaneActiveTabState: control.botTab,
    rightPaneRenderedContextKey: '',
    experimentRenderEpoch: 0,
    navStatus: '',
    detailEpoch: 0,
    onActivePageChange() {},
    backStack: [],
    currentPageKey: '',
    legacyHop: false,
    contextOriginKey: '',
    pageCache: new Map(),
    modeCenterState: { bots: { activeBotId: 'a', centerKind: 'chat', pageKey: '' }, sessions: { activePageKey: '', backStack: [] } },
    lastSessionRefBySpace: new Map(),
    worktreeChangesCache: new Map(),
    worktreeChangesRequests: new Map(),
    sessionSubagentsCache: new Map(),
    sessionSubagentFetchSeq: 0,
    sessionSubagentDetailCache: new Map(),
    sessionSubagentDetailSeq: 0,
    sessionSubagentExpanded: new Set(),
    sessionMcpToggleBusy: new Set(),
    sessionFilesLastTabContext: '',
    fileParticipationState: { key: '', pageKey: '', data: null, loading: false, error: '', epoch: 0 },
    getScope: () => control.scope,
    getLegacyState: () => ({ activeBotId: control.botId, botId: control.botId, bots: control.liveBots }),
    getSidebarPreferences: () => ({ sidebarViews: ['bots', 'projects'], sidebarNavigationMode: 'focused' }),
    tr: (zh, en) => en,
    sidebarViews: () => ['bots', 'projects'],
    experimentEnabled: () => false,
    focusedNavigation: () => true,
    codexHistoryEnabled: () => true,
    renderingSidebar: false,
    collaborationOpen: false,
    navStatusKind: '',
    navStatusDetail: '',
    onOpenHistory() {},
    setNavStatus(msg) { context.navStatus = msg || ''; },
    setCommandStatus() {},
    errorDetailFor: () => '',
    HUMAN_ERROR_BY_CODE: Object.create(null),
    mapErrorTextToken: () => null,
    stripErrorEnvelope: s => String(s || '').trim(),
    hasRawErrorCodeLeak: () => false,
    syncProjectThreadHeader() {},
    openLegacyBot() {},
    openLocalDiscovery() {},
    openProjectRelationships() {},
    projectFolderGroups: () => [],
    appendProjectFolderGroups() {},
    captureLegacyComposerSelection() {},
    restoreLegacyComposerSelectionSoon() {},
    saveBotCenterSnapshot() {
      context.modeCenterState.bots.activeBotId = control.botId;
    },
    saveSessionCenterSnapshot() {
      if (context.currentPageKey) {
        context.modeCenterState.sessions = { activePageKey: context.currentPageKey, backStack: context.backStack.slice() };
      }
    },
    persistViewPreference(next) { control.persistedViews.push(next); },
    clearSessionEmptyState() {},
    renderSessionEmptyState() {},
    rememberPageScroll() {},
    restorePageScroll() {},
    rememberComposerDraftBeforeNavigation() {},
    showLegacyContent() {},
    syncPageKindDataset() {},
    syncProjectTaskActions() {},
    syncComposerForPage() {},
    updateSidebarCurrent() {},
    clearFileParticipation() {},
    clearRootTreeCache() {},
    invalidateWorktreeChangesForRoot() {},
    handleFileWorkspaceEvent: () => 'stable',
    syncFileParticipation() {},
    refreshContextOrigin() {},
    refresh: () => Promise.resolve(true),
    contextPage: () => null,
    renderContext() {},
    renderPage() {},
    renderSessionRightPaneFiles() {},
    renderSessionRightPaneKnowledge() {},
    renderSessionRightPaneSettings() {},
    silentRefreshPage() {},
    loadDetail() {},
    loadFilePage() {},
    loadCodexThreadList() {},
    loadCodexThreadHistory() {},
    openCodexThread(source, item) { context.openCodexPage(context.codexPage('thread', source, item)); },
    renderSidebar() {
      context.syncBotAssociations();
      syncPaneFromHost();
    },
    bridge: {
      unifiedWorkspaceDetail(input) {
        const pending = deferred();
        control.detailCalls.push({ input: plain(input), ...pending });
        return pending.promise;
      },
      readSessionSubagents(input) {
        const pending = deferred();
        control.subagentCalls.push({ input: plain(input), ...pending });
        return pending.promise;
      },
      unifiedWorkspaceCommand() { return Promise.resolve({ ok: true }); }
    }
  });
  vm.runInContext(functions(unified, [
    'threadTaskId', 'taskForThread', 'projectIdForThread', 'isInlineBotSessionPage', 'hydrateCachedDetail', 'detailReadKey', 'detailScopeKey', 'readWorkspaceState', 'mountDelegationHeader', 'refreshCurrentDelegationSoon',
    'el', 'button', 'makeOperationId', 'normalizeRef', 'refKey', 'safeName', 'formatStatus',
    'getCurrentScope', 'sameScope', 'validResponse', 'messageForError', 'commandError',
    'legacyContextBot', 'clearBotAssociations', 'resetBotAssociationsOnExit',
    'currentAssociationKey', 'associationMessage', 'botAssociationMode',
    'sessionOriginIdentity', 'isIndexOnlyImportedThread', 'profileSessionMode', 'profileLinkedThreadIds',
    'runtimeIdentity', 'historySourceIcon', 'installLogoFallback', 'creatorAvatar',
    'creatorInitials', 'renderNeutralIdentity', 'associationSessionEntry',
    'associationRootIds', 'associationFileEntries', 'renderAssociationRow',
    'captureAssociationFocus', 'restoreAssociationFocus', 'renderBotAssociations',
    'appendFocusedProjectActions', 'appendProjectDiscoveryAction',
    'appendProjectRelationshipsAction', 'uniqueBy', 'botProjectWork', 'appendBotProjectRuns', 'threadWorkbenchActive',
    'syncBotAssociations', 'codexCompositeId', 'codexPage', 'openCodexPage',
    'openEntity', 'getPage', 'currentPage', 'showPage', 'pageTitle', 'showWorkspace',
    'setView', 'getSessionAnchor', 'currentRightPaneContext', 'sameRightPaneContext',
    'subagentStatusLabel', 'sessionSubagentsCacheKey', 'fetchSessionSubagentsData',
    'renderSessionRightPaneBots', 'renderSessionRightPane', 'syncSessionRightPane',
    'syncRightPane', 'markSuspendedSessionPagesDirty', 'handleWorkspaceEvent'
  ]), context);
  return {
    document,
    mount,
    control,
    context,
    syncPaneFromHost,
    detailReply(index, extra = {}) {
      const call = control.detailCalls[index];
      return {
        ok: true,
        spaceId: call.input.spaceId,
        scopeRevision: call.input.scopeRevision,
        entity: { type: 'BotInstanceRef', id: call.input.ref.id, name: 'Bot A' },
        threads: [{ id: call.input.ref.id + '-thread', title: call.input.ref.id + '-session' }],
        files: [],
        roots: [],
        relations: [],
        ...extra
      };
    },
    subagentReply(tasks = [], extra = {}) {
      return {
        ok: true,
        responsibleBot: { botId: 'bot-1', name: 'Bot One' },
        participatingBots: [],
        subagentTasks: tasks,
        ...extra
      };
    }
  };
}

test('a thread selected inside Bot stays inline and leaves the Sessions perspective intact', async () => {
  const f = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
  f.context.openEntity({ type: 'Thread', id: 't-1' });
  await turn();
  assert.equal(f.context.view, 'bots');
  assert.equal(f.context.modeCenterState.bots.centerKind, 'session');
  assert.equal(f.context.modeCenterState.bots.pageKey, f.context.currentPageKey);
  assert.equal(f.context.modeCenterState.sessions.activePageKey, '');
  assert.equal(f.control.subagentCalls.length, 0);
});

test('openEntity and openCodexPage Bot -> Session transitions clear association loading and setView(bots) recovers', async () => {
  // 1. openEntity() path with in-flight resolve while in projects mode
  {
    const f = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
    f.syncPaneFromHost();
    await turn();
    assert.equal(f.control.detailCalls.length, 1);
    assert.equal(f.context.associationStatus, 'loading');

    f.context.openEntity({ type: 'Project', id: 'p-1' });
    assert.equal(f.context.view, 'projects');
    assert.equal(f.context.associationStatus, 'idle');

    // Stale Bot detail resolves while in Session mode.
    f.control.detailCalls[0].resolve(f.detailReply(0, { threads: [{ id: 'stale-bot', title: 'STALE_AFTER_OPEN_ENTITY' }] }));
    await turn();
    assert.equal(f.context.associationStatus, 'idle');
    assert(!f.mount.textContent.includes('STALE_AFTER_OPEN_ENTITY'));

    // Production setView('bots') must NOT stay stuck in 'loading'; it must re-fetch and render.
    f.context.setView('bots');
    await turn();
    assert.equal(f.control.detailCalls.length, 2);
    assert.equal(f.context.associationStatus, 'loading');
    f.control.detailCalls[1].resolve(f.detailReply(1, { threads: [{ id: 'fresh-bot', title: 'RECOVERED_AFTER_OPEN_ENTITY' }] }));
    await turn();
    assert.equal(f.context.associationStatus, 'ready');
    assert(f.mount.textContent.includes('RECOVERED_AFTER_OPEN_ENTITY'));
  }

  // 2. openCodexPage() path with in-flight reject while in projects mode + defense-in-depth in setView('bots')
  {
    const f = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
    f.syncPaneFromHost();
    await turn();
    assert.equal(f.control.detailCalls.length, 1);
    assert.equal(f.context.associationStatus, 'loading');

    const page = f.context.codexPage('thread', { id: 'codex-source-1', name: 'Codex' }, { id: 'cx-1', title: 'Codex Thread 1' });
    f.context.openCodexPage(page);
    assert.equal(f.context.view, 'projects');
    assert.equal(f.context.associationStatus, 'idle');

    f.control.detailCalls[0].reject(new Error('LATE_CODEX_BOT_REJECT'));
    await turn();
    assert.equal(f.context.associationStatus, 'idle');

    // Simulate orphaned 'loading' state right before returning via setView('bots') as defense-in-depth check.
    f.context.associationStatus = 'loading';
    f.context.setView('bots');
    await turn();
    assert.equal(f.control.detailCalls.length, 2);
    f.control.detailCalls[1].resolve(f.detailReply(1, { threads: [{ id: 'cx-fresh', title: 'RECOVERED_AFTER_OPEN_CODEX' }] }));
    await turn();
    assert.equal(f.context.associationStatus, 'ready');
    assert(f.mount.textContent.includes('RECOVERED_AFTER_OPEN_CODEX'));
  }
});

test('fetchSessionSubagentsData recovers across single Bot -> Session switch and rapid rightPaneRenderGen bursts (resolve & reject)', async () => {
  // 1. Single Bot -> Session switch via setView('projects') when session-bots is active & dirty
  {
    const f = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
    f.context.setView('projects');
    f.context.openEntity({ type: 'Thread', id: 't-1' });
    await turn();
    assert.equal(f.control.subagentCalls.length, 1);
    f.control.subagentCalls[0].resolve(f.subagentReply([]));
    await turn();
    assert(f.mount.textContent.includes('No subagent dispatches yet'));

    // Switch to Bot mode, emit background subagent event marking cache dirty, then single setView('projects').
    f.context.setView('bots');
    f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'subagent', threadId: 't-1', taskId: 'task-1', status: 'done' });
    // renderSidebar() -> onViewChange -> syncRightPane('session-bots') triggers fetchSessionSubagentsData BEFORE showPage() bumps rightPaneRenderGen!
    f.context.setView('projects');
    await turn();
    assert.equal(f.control.subagentCalls.length, 2);

    f.control.subagentCalls[1].resolve(f.subagentReply([{ id: 'clitask_' + 'a'.repeat(64), botName: 'Worker Bot', status: 'done', title: 'SINGLE_SWITCH_RECEIPT' }]));
    await turn();
    assert(f.mount.textContent.includes('SINGLE_SWITCH_RECEIPT'), 'single Bot -> Session switch must render receipt after rightPaneRenderGen bump');
    assert(!f.mount.textContent.includes('No subagent dispatches yet'));
  }

  // 2. Rapid Session -> Bot -> Session burst while initial uncached readSessionSubagents is pending (resolve + subagent dirty event)
  {
    const f = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
    f.context.setView('projects');
    f.context.openEntity({ type: 'Thread', id: 't-1' });
    await turn();
    assert.equal(f.control.subagentCalls.length, 1);
    assert(f.mount.textContent.includes('Loading session Bots'));

    // Rapid toggle Session -> Bot -> Session bumps rightPaneRenderGen while call 0 is still pending.
    f.context.setView('bots');
    f.context.setView('projects');
    await turn();
    assert.equal(f.control.subagentCalls.length, 1, 'should not duplicate in-flight request while loading');
    assert(f.mount.textContent.includes('Loading session Bots'));

    // Also emit a newer subagent event while call 0 is still in flight so stillDirty === true is exercised.
    f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'subagent', threadId: 't-1', taskId: 'task-2', status: 'running' });
    await turn();
    assert.equal(f.control.subagentCalls.length, 1);

    // Resolve call 0 -> must render receipt AND immediately trigger follow-up fetch because stillDirty === true.
    f.control.subagentCalls[0].resolve(f.subagentReply([{ id: 'clitask_' + 'b'.repeat(64), botName: 'Burst Bot', status: 'running', title: 'BURST_SUBAGENT_RECEIPT' }]));
    await turn();
    assert(f.mount.textContent.includes('BURST_SUBAGENT_RECEIPT'));
    assert.equal(f.control.subagentCalls.length, 2, 'must re-fetch when subagent event dirtied cache mid-flight');

    f.control.subagentCalls[1].resolve(f.subagentReply([{ id: 'clitask_' + 'b'.repeat(64), botName: 'Burst Bot', status: 'done', title: 'AFTER_DIRTY_EVENT_RECEIPT' }]));
    await turn();
    assert(f.mount.textContent.includes('AFTER_DIRTY_EVENT_RECEIPT'));
  }

  // 3. Rapid Bot -> Session -> Bot -> Session burst when uncached readSessionSubagents rejects (must not stay stuck on Loading)
  {
    const f = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
    const sessionPage = f.context.getPage({ type: 'Thread', id: 't-1' });
    f.context.modeCenterState.sessions = { activePageKey: sessionPage.key, backStack: [] };

    f.context.setView('projects');
    f.context.setView('bots');
    f.context.setView('projects');
    await turn();
    assert.equal(f.control.subagentCalls.length, 1);
    assert(f.mount.textContent.includes('Loading session Bots'));

    f.control.subagentCalls[0].reject(new Error('SUBAGENT_FETCH_FAILED'));
    await turn();
    assert(f.mount.textContent.includes('SUBAGENT_FETCH_FAILED'), 'rejection after generation bumps must surface error instead of staying stuck on Loading');
    assert(!f.mount.textContent.includes('Loading session Bots'));
  }
});

test('refresh() preserves active perspective across failed or in-flight savePreferences without 3-pane split-brain', async () => {
  const preferenceSaveQueue = require('../renderer/openbot-preference-save-queue.js');
  function refreshSplitBrainFixture(options = {}) {
    const document = documentPort();
    const mount = document.createElement('section');
    const contentRoot = document.createElement('section');
    contentRoot.hidden = true;
    const contentMount = document.createElement('div');
    contentMount.hidden = true;
    const pageHeader = document.createElement('header');
    const titleNode = document.createElement('h1');
    titleNode.dataset.ouwTitle = 'true';
    pageHeader.appendChild(titleNode);
    const pageHost = document.createElement('div');
    const listMount = document.createElement('div');
    const navigationMount = document.createElement('div');
    const switcherMount = document.createElement('div');
    document.body.append(mount, contentRoot, contentMount, pageHeader, pageHost, listMount, navigationMount, switcherMount);
    const control = {
      scope: { spaceId: 'personal', scopeRevision: 1 },
      botId: 'a',
      liveBots: [{ id: 'a' }],
      stateCalls: [],
      commandCalls: [],
      rightPaneMode: 'bots',
      sessionTab: 'files',
      botTab: 'sessions',
      rightPaneVisible: true
    };
    const rootObj = {
      OpenBotPreferenceSaveQueue: options.useQueue === false ? null : preferenceSaveQueue,
      requestAnimationFrame: () => 0
    };
    let context;
    const syncPaneFromHost = () => {
      const mode = context.view === 'projects' ? 'sessions' : 'bots';
      control.rightPaneMode = mode;
      mount.dataset.mode = mode === 'sessions' ? control.sessionTab : control.botTab;
      context.syncRightPane(control.rightPaneVisible, mount.dataset.mode);
    };
    context = vm.createContext({
      VIEWS: ['bots', 'projects'],
      document,
      root: rootObj,
      console,
      Promise,
      Set,
      Map,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Error,
      RegExp,
      JSON,
      encodeURIComponent,
      navigator: { platform: 'MacIntel' },
      viewLabels: { bots: ['Bot', 'Bot'], projects: ['Session', 'Session'] },
      associationsMount: mount,
      contentRoot,
      contentMount,
      pageHeader,
      pageHost,
      listMount,
      navigationMount,
      switcherMount,
      stopped: false,
      started: true,
      operationCounter: 0,
      associationEpoch: 0,
      associationKey: '',
      inlineSessionToolbar: null, inlineTerminalStatusNode: null, delegationUpdateTimer: null,
      detailReadRequests: new Map(),
      detailReadCache: new Map(), workspaceStateCache: new Map(), workspaceStateRequests: new Map(),
    associationStatus: 'idle',
      associationDetail: null,
      associationExpanded: {},
      revokedIndexRoots: new Set(),
      scope: { ...control.scope },
      snapshot: null,
      view: 'bots',
      viewInteractionRevision: 0,
      lastNotifiedView: '',
      lastNavigationMode: null,
      lastExperimentEnabled: null,
      experimentPreferenceQueue: null,
      experimentPreferenceUnsaved: false,
      experimentPreferenceSaving: false,
      experimentCollapsedSections: {},
      switcherMarkupKey: '',
      sidebarRenderedView: '',
      sidebarPositions: Object.create(null),
      startupCenterSynced: false,
      sessionEmptyNode: null,
      legacyHop: false,
      legacyReturnPageKey: '',
      perspectiveSwitchSeq: 0,
      rightPaneRenderGen: 0,
      rightPaneVisibleState: true,
      rightPaneActiveTabState: 'sessions',
      rightPaneRenderedContextKey: '',
      experimentRenderEpoch: 0,
      refreshEpoch: 0,
      detailEpoch: 0,
      navStatus: '',
      selectedRootId: '',
      localExpanded: { projects: Object.create(null), roots: Object.create(null), dirs: Object.create(null) },
      queryText: '',
      searchKind: 'name',
      caseSensitive: false,
      searchRange: 'root',
      projectSummaries: new Map(),
      worktreeChangesCache: new Map(),
      worktreeChangesRequests: new Map(),
      sessionSubagentsCache: new Map(),
      sessionSubagentFetchSeq: 0,
      sessionSubagentDetailCache: new Map(),
      sessionSubagentDetailSeq: 0,
      sessionSubagentExpanded: new Set(),
      sessionMcpToggleBusy: new Set(),
      sessionFilesLastTabContext: '',
      fileParticipationState: { key: '', pageKey: '', data: null, loading: false, error: '', epoch: 0 },
      onActivePageChange() {},
      backStack: [],
      currentPageKey: '',
      contextOriginKey: '',
      pageCache: new Map(),
      modeCenterState: { bots: { activeBotId: 'a', centerKind: 'chat', pageKey: '' }, sessions: { activePageKey: '', backStack: [] } },
      lastSessionRefBySpace: new Map(),
      getScope: () => control.scope,
      getLegacyState: () => ({ activeBotId: control.botId, botId: control.botId, bots: control.liveBots }),
      getSidebarPreferences: () => ({ sidebarViews: ['bots', 'projects'], sidebarNavigationMode: 'focused' }),
      tr: (zh, en) => en,
      showStatus() {},
      setNavStatus(msg) { context.navStatus = msg || ''; },
      onViewChange(nextView) {
        document.body.dataset.ouwView = nextView;
        syncPaneFromHost();
      },
      showLegacyContent(visible) {
        document.body.classList.toggle('ouw-detail-open', !visible);
      },
      renderingSidebar: false,
    collaborationOpen: false,
    navStatusKind: '',
    navStatusDetail: '',
    onOpenHistory() {},
    setNavStatus(msg) { context.navStatus = msg || ''; },
    setCommandStatus() {},
    errorDetailFor: () => '',
    HUMAN_ERROR_BY_CODE: Object.create(null),
    mapErrorTextToken: () => null,
    stripErrorEnvelope: s => String(s || '').trim(),
    hasRawErrorCodeLeak: () => false,
    syncProjectThreadHeader() {},
      openLegacyBot() {},
      openLocalDiscovery() {},
      openProjectRelationships() {},
      projectFolderGroups: () => [],
      appendProjectFolderGroups() {},
      captureLegacyComposerSelection() {},
      restoreLegacyComposerSelectionSoon() {},
      saveBotCenterSnapshot() { context.modeCenterState.bots.activeBotId = control.botId; },
      saveSessionCenterSnapshot() {
        if (context.currentPageKey) {
          context.modeCenterState.sessions = { activePageKey: context.currentPageKey, backStack: context.backStack.slice() };
        }
      },
      clearSessionEmptyState() { context.sessionEmptyNode = null; },
      renderSessionEmptyState() { context.syncPageKindDataset(null); },
      rememberPageScroll() {},
      restorePageScroll() {},
      rememberComposerDraftBeforeNavigation() {},
      syncProjectTaskActions() {},
      syncComposerForPage() {},
      updateSidebarCurrent() {},
      clearFileParticipation() {},
      clearRootTreeCache() {},
      invalidateWorktreeChangesForRoot() {},
      handleFileWorkspaceEvent: () => 'stable',
      syncFileParticipation() {},
      refreshContextOrigin() {},
      revokeIndexCoverage() {},
      renderImportedHistory() {},
      renderGlobalVaultHistorySearch() {},
      closeProjectActionMenus() {},
      renderWorkspaceAttention() {},
      renderFilesList() {},
      syncNavStatusElement() {},
      canMountVisibleListStatus: () => false,
      navStatusHiddenInFocusedMode: () => false,
      renderContext() {},
      renderExperimentTaskSessionsList() {},
      sessionToolsToolbar: null,
      sessionSourcePicker: null,
      sessionToolsForSidebar() { return document.createElement('section'); },
      sessionToolsPopover: null,
      renderProjectsList() {},
      markSidebarFocusTargets() {},
      syncExperimentButton() {},
      contextPage: () => null,
      renderPage() {},
      renderSessionRightPaneFiles() {},
      renderSessionRightPaneKnowledge() {},
      renderSessionRightPaneSettings() {},
      silentRefreshPage() {},
      loadDetail() {},
      loadFilePage() {},
      loadCodexThreadList() {},
      loadCodexThreadHistory() {},
      syncBotAssociations() { return Promise.resolve(false); },
      resetBotAssociationsOnExit() { context.associationEpoch += 1; },
      bridge: {
        unifiedWorkspaceState(input) {
          const pending = deferred();
          control.stateCalls.push({ input: plain(input), ...pending });
          return pending.promise;
        },
        unifiedWorkspaceCommand(input) {
          const pending = deferred();
          control.commandCalls.push({ input: plain(input), ...pending });
          return pending.promise;
        },
        unifiedWorkspaceDetail() { return Promise.resolve({ ok: true, spaceId: 'personal', scopeRevision: 1, threads: [], files: [], roots: [], relations: [] }); },
        readSessionSubagents() { return Promise.resolve({ ok: true, responsibleBot: null, participatingBots: [], subagentTasks: [] }); }
      }
    });
    vm.runInContext(functions(unified, [
      'threadTaskId', 'taskForThread', 'projectIdForThread', 'isInlineBotSessionPage', 'hydrateCachedDetail', 'detailReadKey', 'detailScopeKey', 'readWorkspaceState', 'mountDelegationHeader', 'refreshCurrentDelegationSoon',
    'el', 'button', 'makeOperationId', 'normalizeRef', 'refKey', 'safeName', 'formatStatus',
      'getCurrentScope', 'sameScope', 'validResponse', 'prefs', 'experimentEnabled', 'focusedNavigation',
      'sidebarViews', 'sidebarSwitchStyle', 'ensureVisibleView', 'mergePreferences', 'syncExperimentPreferenceState',
      'loadLocalPreferences', 'messageForError', 'commandError', 'setSwitcherState',
      'ensureExperimentPreferenceQueue', 'saveExperimentPreferencePatch', 'savePreferences', 'persistViewPreference',
      'renderSidebar', 'renderSidebarInternal', 'syncPageKindDataset', 'suspendWorkspacePage', 'showWorkspace',
      'getPage', 'currentPage', 'pageTitle', 'showPage', 'setView', 'openEntity',
      'getSessionAnchor', 'currentRightPaneContext', 'sameRightPaneContext',
      'renderSessionRightPane', 'syncSessionRightPane', 'syncRightPane', 'refresh', 'markSuspendedSessionPagesDirty', 'handleWorkspaceEvent'
    ]), context);
    return { document, mount, control, context };
  }

  const statePayload = (navigationView) => ({
    ok: true,
    spaceId: 'personal',
    scopeRevision: 1,
    revision: 1,
    bots: [{ id: 'instance-a', botId: 'a', name: 'Bot A' }],
    threads: [{ id: 't-1', title: 'Task t-1', kind: 'task' }],
    projects: [],
    tasks: [],
    roots: [],
    files: [],
    preferences: { navigationView }
  });

  // 0. Initial startup load before any user interaction loads persisted 'projects' cleanly.
  {
    const f = refreshSplitBrainFixture();
    const initRefresh = f.context.refresh();
    await turn();
    assert.equal(f.control.stateCalls.length, 1);
    f.control.stateCalls[0].resolve(statePayload('projects'));
    assert.equal(await initRefresh, true);
    assert.equal(f.context.view, 'projects');
    assert.equal(f.document.body.dataset.ouwView, 'projects');
    assert.equal(f.document.body.dataset.ouwPageKind, 'session-empty');
    assert.equal(f.document.body.classList.contains('ouw-detail-open'), true);
    assert.equal(f.control.rightPaneMode, 'sessions');
  }

  // A. Trigger Path A: failed savePreferences + refresh() returning stale 'bots' preference.
  {
    const f = refreshSplitBrainFixture();
    const initRefresh = f.context.refresh();
    await turn();
    f.control.stateCalls[0].resolve(statePayload('bots'));
    assert.equal(await initRefresh, true);
    assert.equal(f.context.view, 'bots');
    assert.equal(f.document.body.dataset.ouwView, 'bots');

    f.context.setView('projects');
    f.context.openEntity({ type: 'Thread', id: 't-1' });
    await turn();
    assert.equal(f.control.commandCalls.length, 1);
    assert.equal(f.control.commandCalls[0].input.action, 'savePreferences');
    f.control.commandCalls[0].reject(new Error('PREF_SAVE_FAILED'));
    await turn();

    // Background run event triggers refresh() with stale backend preferences.navigationView === 'bots'.
    f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'run' });
    await turn();
    assert.equal(f.control.stateCalls.length, 2);
    f.control.stateCalls[1].resolve(statePayload('bots'));
    await turn();

    assert.equal(f.context.view, 'projects');
    assert.equal(f.document.body.dataset.ouwView, 'projects');
    assert.equal(f.document.body.dataset.ouwPageKind, 'thread');
    assert.equal(f.document.body.classList.contains('ouw-detail-open'), true);
    assert.equal(f.control.rightPaneMode, 'sessions');
  }

  // B. Trigger Path B: in-flight savePreferences + refresh() settling before savePreferences settles.
  {
    const f = refreshSplitBrainFixture();
    const initRefresh = f.context.refresh();
    await turn();
    f.control.stateCalls[0].resolve(statePayload('bots'));
    assert.equal(await initRefresh, true);

    f.context.setView('projects');
    f.context.openEntity({ type: 'Thread', id: 't-1' });
    await turn();
    assert.equal(f.control.commandCalls.length, 1);

    // savePreferences is still in-flight when refresh() starts and settles with stale 'bots'.
    f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'run' });
    await turn();
    assert.equal(f.control.stateCalls.length, 2);
    f.control.stateCalls[1].resolve(statePayload('bots'));
    await turn();

    assert.equal(f.context.view, 'projects');
    assert.equal(f.document.body.dataset.ouwView, 'projects');
    assert.equal(f.document.body.dataset.ouwPageKind, 'thread');
    assert.equal(f.document.body.classList.contains('ouw-detail-open'), true);
    assert.equal(f.control.rightPaneMode, 'sessions');

    // Now settle the in-flight savePreferences afterward.
    f.control.commandCalls[0].resolve({ ok: true, spaceId: 'personal', scopeRevision: 1 });
    await turn();
    assert.equal(f.context.view, 'projects');
    assert.equal(f.document.body.dataset.ouwView, 'projects');
    assert.equal(f.document.body.dataset.ouwPageKind, 'thread');
    assert.equal(f.control.rightPaneMode, 'sessions');
  }

  // C. Direct savePreferences (without OpenBotPreferenceSaveQueue) failed/in-flight + refresh()
  {
    const f = refreshSplitBrainFixture({ useQueue: false });
    const initRefresh = f.context.refresh();
    await turn();
    f.control.stateCalls[0].resolve(statePayload('bots'));
    assert.equal(await initRefresh, true);

    f.context.setView('projects');
    f.context.openEntity({ type: 'Thread', id: 't-1' });
    await turn();
    assert.equal(f.control.commandCalls.length, 1);

    f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'run' });
    await turn();
    f.control.stateCalls[1].resolve(statePayload('bots'));
    await turn();

    assert.equal(f.context.view, 'projects');
    assert.equal(f.document.body.dataset.ouwView, 'projects');
    assert.equal(f.document.body.dataset.ouwPageKind, 'thread');
    assert.equal(f.control.rightPaneMode, 'sessions');
  }
});

test('fillOutput() updates live DOM after same-generation re-render (resolve & reject) and prevents out-of-order stale cache overwrite', async () => {
  const TASK_1 = 'clitask_' + 'c'.repeat(64);
  const expandTaskDetails = (mount, taskId) => {
    const card = mount.querySelectorAll('[data-ouw-subagent-task]').find(node => node.dataset.ouwSubagentTask === taskId);
    assert(card, 'missing subagent card for ' + taskId);
    const details = card.querySelector('details');
    assert(details, 'missing details element for ' + taskId);
    details.open = true;
    for (const handler of details.events.toggle || []) handler();
    return details;
  };
  const liveOutputText = (mount, taskId) => {
    const card = mount.querySelectorAll('[data-ouw-subagent-task]').find(node => node.dataset.ouwSubagentTask === taskId);
    const out = card && card.querySelector('.ouw-subagent-output');
    return out ? out.textContent : '';
  };

  // 1. Single subagent event while <details> is open: fetchSessionSubagentsData re-renders before fillOutput resolves.
  {
    const f = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
    f.context.setView('projects');
    f.context.openEntity({ type: 'Thread', id: 't-1' });
    await turn();
    assert.equal(f.control.subagentCalls.length, 1);
    f.control.subagentCalls[0].resolve(f.subagentReply([{ id: TASK_1, botName: 'Worker Bot', status: 'running', title: 'Task 1' }]));
    await turn();

    expandTaskDetails(f.mount, TASK_1);
    await turn();
    assert.equal(f.control.subagentCalls.length, 2);
    f.control.subagentCalls[1].resolve({ ok: true, task: { id: TASK_1, result: { text: 'INITIAL_OUTPUT' } } });
    await turn();
    assert.equal(liveOutputText(f.mount, TASK_1), 'INITIAL_OUTPUT');

    // Emit single source: 'subagent' event -> triggers both list fetch and detail fetch on same rightPaneRenderGen.
    f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'subagent', threadId: 't-1', taskId: TASK_1, status: 'completed' });
    await turn();
    // List call (index 2) and detail call (index 3) are both in-flight.
    assert.equal(f.control.subagentCalls.length, 4);
    assert.equal(f.control.subagentCalls[2].input.taskId, undefined);
    assert.equal(f.control.subagentCalls[3].input.taskId, TASK_1);

    // List fetch settles first -> associationsMount.replaceChildren() detaches old outputBox.
    f.control.subagentCalls[2].resolve(f.subagentReply([{ id: TASK_1, botName: 'Worker Bot', status: 'completed', title: 'Task 1' }]));
    await turn();
    assert.equal(liveOutputText(f.mount, TASK_1), 'Loading output…');

    // Now detail fetch resolves -> must update the live DOM .ouw-subagent-output instead of staying stuck on Loading output…
    f.control.subagentCalls[3].resolve({ ok: true, task: { id: TASK_1, result: { text: 'COMPLETED_OUTPUT' } } });
    await turn();
    assert.equal(liveOutputText(f.mount, TASK_1), 'COMPLETED_OUTPUT');
    assert.equal(f.control.subagentCalls.length, 4, 'must not trigger extra fetch loop');
  }

  // 2. Single subagent event while <details> is open: fetchSessionSubagentsData re-renders before fillOutput rejects.
  {
    const f = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
    f.context.setView('projects');
    f.context.openEntity({ type: 'Thread', id: 't-1' });
    await turn();
    f.control.subagentCalls[0].resolve(f.subagentReply([{ id: TASK_1, botName: 'Worker Bot', status: 'running', title: 'Task 1' }]));
    await turn();

    expandTaskDetails(f.mount, TASK_1);
    await turn();
    f.control.subagentCalls[1].resolve({ ok: true, task: { id: TASK_1, result: { text: 'INITIAL_OUTPUT' } } });
    await turn();

    f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'subagent', threadId: 't-1', taskId: TASK_1, status: 'failed' });
    await turn();
    assert.equal(f.control.subagentCalls.length, 4);

    f.control.subagentCalls[2].resolve(f.subagentReply([{ id: TASK_1, botName: 'Worker Bot', status: 'failed', title: 'Task 1' }]));
    await turn();
    assert.equal(liveOutputText(f.mount, TASK_1), 'Loading output…');

    f.control.subagentCalls[3].reject(new Error('DETAIL_FETCH_FAILED'));
    await turn();
    assert.equal(liveOutputText(f.mount, TASK_1), 'DETAIL_FETCH_FAILED');
    assert.equal(f.control.subagentCalls.length, 4, 'rejection must not trigger infinite retry loop');
  }

  // 3. Out-of-order fillOutput(): detA dispatched before detB, detB settles first, detA settles/rejects second.
  {
    const f = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
    f.context.setView('projects');
    f.context.openEntity({ type: 'Thread', id: 't-1' });
    await turn();
    f.control.subagentCalls[0].resolve(f.subagentReply([{ id: TASK_1, botName: 'Worker Bot', status: 'running', title: 'Task 1' }]));
    await turn();

    expandTaskDetails(f.mount, TASK_1);
    await turn();
    f.control.subagentCalls[1].resolve({ ok: true, task: { id: TASK_1, result: { text: 'INITIAL_OUTPUT' } } });
    await turn();

    // Event 1 -> dispatches detA (call 3).
    f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'subagent', threadId: 't-1', taskId: TASK_1, status: 'running' });
    await turn();
    const listA = f.control.subagentCalls[2];
    const detA = f.control.subagentCalls[3];
    assert.equal(detA.input.taskId, TASK_1);

    // Event 2 -> clears detail cache and dispatches detB (call 4; list call deduplicated while loading).
    f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'subagent', threadId: 't-1', taskId: TASK_1, status: 'completed' });
    await turn();
    const detB = f.control.subagentCalls[4];
    assert.equal(detB.input.taskId, TASK_1);

    listA.resolve(f.subagentReply([{ id: TASK_1, botName: 'Worker Bot', status: 'completed', title: 'Task 1' }]));
    await turn();
    const listFollowup = f.control.subagentCalls[5];
    assert(listFollowup && !listFollowup.input.taskId);
    listFollowup.resolve(f.subagentReply([{ id: TASK_1, botName: 'Worker Bot', status: 'completed', title: 'Task 1' }]));
    await turn();

    // detB settles first with NEW_FINAL_TEXT.
    detB.resolve({ ok: true, task: { id: TASK_1, result: { text: 'NEW_FINAL_TEXT' } } });
    await turn();
    assert.equal(liveOutputText(f.mount, TASK_1), 'NEW_FINAL_TEXT');
    assert.equal(f.context.sessionSubagentDetailCache.get(TASK_1)?.task?.result?.text, 'NEW_FINAL_TEXT');

    // Stale detA settles second with STALE_OLD_TEXT -> must NOT overwrite cache or live DOM.
    detA.resolve({ ok: true, task: { id: TASK_1, result: { text: 'STALE_OLD_TEXT' } } });
    await turn();
    assert.equal(liveOutputText(f.mount, TASK_1), 'NEW_FINAL_TEXT');
    assert.equal(f.context.sessionSubagentDetailCache.get(TASK_1)?.task?.result?.text, 'NEW_FINAL_TEXT');
  }

  // 4. Out-of-order fillOutput(): detA rejects second after detB settled NEW_FINAL_TEXT -> must NOT delete cache.
  {
    const f = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
    f.context.setView('projects');
    f.context.openEntity({ type: 'Thread', id: 't-1' });
    await turn();
    f.control.subagentCalls[0].resolve(f.subagentReply([{ id: TASK_1, botName: 'Worker Bot', status: 'running', title: 'Task 1' }]));
    await turn();

    expandTaskDetails(f.mount, TASK_1);
    await turn();
    f.control.subagentCalls[1].resolve({ ok: true, task: { id: TASK_1, result: { text: 'INITIAL_OUTPUT' } } });
    await turn();

    f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'subagent', threadId: 't-1', taskId: TASK_1, status: 'running' });
    await turn();
    const listA = f.control.subagentCalls[2];
    const detA = f.control.subagentCalls[3];

    f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'subagent', threadId: 't-1', taskId: TASK_1, status: 'completed' });
    await turn();
    const detB = f.control.subagentCalls[4];

    listA.resolve(f.subagentReply([{ id: TASK_1, botName: 'Worker Bot', status: 'completed', title: 'Task 1' }]));
    await turn();
    f.control.subagentCalls[5].resolve(f.subagentReply([{ id: TASK_1, botName: 'Worker Bot', status: 'completed', title: 'Task 1' }]));
    await turn();

    detB.resolve({ ok: true, task: { id: TASK_1, result: { text: 'NEW_FINAL_TEXT' } } });
    await turn();
    assert.equal(liveOutputText(f.mount, TASK_1), 'NEW_FINAL_TEXT');

    detA.reject(new Error('STALE_OLD_ERROR'));
    await turn();
    assert.equal(liveOutputText(f.mount, TASK_1), 'NEW_FINAL_TEXT');
    assert.equal(f.context.sessionSubagentDetailCache.get(TASK_1)?.task?.result?.text, 'NEW_FINAL_TEXT');
  }
});

test('renderSessionRightPaneSettings() .catch re-enables newly mounted toggle and surfaces error after concurrent rightPaneRenderGen bump', async () => {
  const f = perspectiveRightPaneFixture({ sessionTab: 'session-settings' });
  const commandCalls = [];
  f.context.bridge.unifiedWorkspaceCommand = input => {
    const pending = deferred();
    commandCalls.push({ input: plain(input), ...pending });
    return pending.promise;
  };
  vm.runInContext(functions(unified, ['showStatus', 'renderSessionRightPaneSettings']), f.context);

  f.context.setView('projects');
  f.context.openEntity({ type: 'Thread', id: 't-1' });
  await turn();

  const initialToggle = f.mount.querySelector('[data-ouw-session-mcp-toggle]');
  assert(initialToggle, 'initial openbot-mcp toggle must render in session-settings');
  assert.equal(initialToggle.checked, false);
  assert.equal(initialToggle.disabled, false);

  initialToggle.checked = true;
  for (const handler of initialToggle.events.change || []) handler();
  assert.equal(commandCalls.length, 1);
  assert.equal(commandCalls[0].input.action, 'setThreadMcpEnabled');
  assert.equal(commandCalls[0].input.enabled, true);

  // Concurrent right-pane re-render increments rightPaneRenderGen and mounts a fresh disabled toggle while command is in flight.
  f.context.syncSessionRightPane(true);
  await turn();
  const remountedToggle = f.mount.querySelector('[data-ouw-session-mcp-toggle]');
  assert(remountedToggle && remountedToggle !== initialToggle, 're-render must mount a fresh toggle element');
  assert.equal(remountedToggle.disabled, true, 'freshly mounted toggle starts disabled while busy');

  commandCalls[0].reject(new Error('AGENT_MCP_UNSUPPORTED'));
  await turn();

  assert.equal(f.context.sessionMcpToggleBusy.has('t-1'), false);
  assert.equal(remountedToggle.disabled, false, 'newly mounted toggle must be re-enabled on rejection');
  assert.equal(remountedToggle.checked, false, 'newly mounted toggle must revert checked state on rejection');
  const liveStatus = f.mount.querySelector('.ouw-session-setting-status');
  assert(liveStatus && !liveStatus.hidden, 'error status must become visible on live mount');
  assert.equal(liveStatus.textContent, 'AGENT_MCP_UNSUPPORTED');
});

test('R1 Blocking Bug 1: Bot 设置 (profile) right-pane never split-brains across mode switch, pane close + Bot switch, or toggle-config', () => {
  const document = documentPort();
  const byId = new Map();
  const makeEl = (tag, id, extra = {}) => {
    const el = document.createElement(tag);
    if (id) { el.id = id; el.setAttribute('id', id); byId.set(id, el); }
    Object.assign(el, extra);
    el.getClientRects = () => (el.hidden ? [] : [{ width: 20, height: 20 }]);
    return el;
  };
  const pane = makeEl('aside', 'bot-right-pane');
  const paneHeader = makeEl('div', '');
  paneHeader.className = 'bot-pane-header';
  const tablist = makeEl('div', '');
  tablist.setAttribute('role', 'tablist');
  const tabs = ['sessions', 'files', 'knowledge', 'dsh', 'profile', 'session-bots', 'session-settings'].map(t => {
    const tab = makeEl('button', 'bot-pane-tab-' + t);
    tab.dataset.botPaneTab = t;
    tab.setAttribute('data-bot-pane-tab', t);
    tab.setAttribute('role', 'tab');
    tablist.appendChild(tab);
    return tab;
  });
  paneHeader.appendChild(tablist);
  const closeBtn = makeEl('button', 'bot-pane-close');
  paneHeader.appendChild(closeBtn);
  const related = makeEl('div', 'bot-associations-panel');
  const config = makeEl('div', 'config-panel');
  const dshPanel = makeEl('div', 'bot-dsh-capabilities-panel');
  const knowledgePanel = makeEl('div', 'bot-knowledge-panel');
  const pagesPanel = makeEl('div', 'bot-pages-panel');
  const workbenchPanel = makeEl('div', 'bot-workbench-panel');
  const appRpaPanel = makeEl('div', 'bot-app-rpa-panel');
  const btnSessions = makeEl('button', 'btn-bot-sessions');
  const btnFiles = makeEl('button', 'btn-bot-files');
  const btnWsAssoc = makeEl('button', 'btn-workspace-associations');
  const execReview = makeEl('div', 'executor-review-notice');
  const execReviewOpen = makeEl('button', 'executor-review-open');
  const setMask = makeEl('div', 'set-mask'); setMask.classList.add('hidden');
  pane.append(paneHeader, related, config, dshPanel, knowledgePanel, pagesPanel, workbenchPanel, appRpaPanel);
  document.body.append(pane, btnSessions, btnFiles, btnWsAssoc, execReview, execReviewOpen, setMask);
  document.querySelector = sel => {
    if (sel.startsWith('#')) return byId.get(sel.slice(1)) || null;
    if (sel === '.bot-pane-header > [role="tablist"]') return tablist;
    return document.body.querySelector(sel);
  };
  document.querySelectorAll = sel => {
    if (sel === '[data-bot-pane-tab]') return tabs;
    return document.body.querySelectorAll(sel);
  };

  const state = {
    activeId: 'bot-a',
    botMode: 'all',
    view: 'chat',
    configOpen: false,
    sidebarNavigationMode: 'focused',
  };
  const windowObj = { matchMedia: null, dispatchEvent() {}, CustomEvent: function (n, d) { this.type = n; this.detail = d && d.detail; } };
  const ctx = vm.createContext({
    document,
    window: windowObj,
    state,
    bridge: {},
    tr: (zh, en) => en || zh,
    $: sel => document.querySelector(sel),
    activeBot: () => ({ id: state.activeId, name: state.activeId }),
    unifiedWorkspaceScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    normalizeSidebarNavigationMode: v => v || 'focused',
    botHasAgent: () => false,
    executorIdForBot: () => 'dsh',
    runtimeDriverInfo: { id: 'dsh' },
    renderConfig() {
      const p = document.querySelector('#config-panel');
      const inSes = (document.body.dataset.ouwView || 'bots') === 'projects';
      p.classList.toggle('collapsed', !state.configOpen || inSes || state.botMode === 'space');
    },
    save() {},
    personalPageBotId: () => state.activeId,
    botPaneRequested: false,
    botPaneDismissed: '',
    botPaneInitialized: false,
    botPaneTab: 'sessions',
    botPaneOpenerId: '',
    executorReviewEpoch: 0,
    executorReviewKey: '',
    executorReviewRunId: '',
    botDshPaneKey: '',
    botDshPaneEpoch: 0,
    botDshMarketUrl: '',
    botDshPaneBridge: {},
    botShortcutsController: null,
    botWorkbenchController: null,
    botAppRpaController: null,
    botKnowledgeController: null,
    botPagesController: null,
    unifiedWorkspaceController: { getSessionAnchor: () => ({ key: 'Thread:t-1' }), syncRightPane() {} },
    JSON,
    Object,
    Array,
    String,
    Set,
    Map,
    Promise,
  });
  vm.runInContext(functions(index, [
    'botPaneContextKey', 'normalizeBotPaneTab', 'botSupportsDshPane',
    'syncBotDshPane', 'openBotRightPane', 'closeBotRightPane', 'syncExecutorReview', 'syncBotRightPane',
  ]), ctx);

  // Scenario 1A: Bot 设置 -> switch to Session mode -> click session-bots -> return to Bot mode
  document.body.dataset.ouwView = 'bots';
  ctx.openBotRightPane('profile', 'btn-bot-sessions');
  assert.equal(pane.dataset.activeTab, 'profile');
  assert.equal(byId.get('bot-pane-tab-profile').getAttribute('aria-selected'), 'true');
  assert.equal(config.classList.contains('collapsed'), false);
  assert.equal(related.hidden, true);

  document.body.dataset.ouwView = 'projects';
  ctx.openBotRightPane('session-bots');
  assert.equal(pane.dataset.activeTab, 'session-bots');
  assert.equal(config.classList.contains('collapsed'), true);
  assert.equal(related.hidden, false);

  document.body.dataset.ouwView = 'bots';
  ctx.syncBotRightPane();
  assert.equal(pane.dataset.activeTab, 'profile');
  assert.equal(byId.get('bot-pane-tab-profile').getAttribute('aria-selected'), 'true');
  assert.equal(config.classList.contains('collapsed'), false, 'Bot 设置 panel must remain visible on return to Bot mode');
  assert.equal(related.hidden, true, 'associations panel must stay hidden when Bot 设置 is active');

  // Scenario 4A: Close pane from Bot 设置 -> switch to Bot B in focused mode -> must NOT split-brain
  ctx.closeBotRightPane();
  assert.equal(pane.hidden, true);
  assert.equal(state.configOpen, false);
  assert.equal(config.classList.contains('collapsed'), true);

  state.activeId = 'bot-b';
  ctx.syncBotRightPane();
  assert.equal(pane.hidden, false);
  assert.notEqual(pane.dataset.activeTab, 'profile', 'Bot B must not show profile tab when configOpen is false');
  assert.equal(byId.get('bot-pane-tab-profile').getAttribute('aria-selected'), 'false');
  assert.equal(config.classList.contains('collapsed'), true);
  assert.equal(related.hidden, false);

  // Scenario 3: Toggle config off directly via state.configOpen = false + syncBotRightPane
  ctx.openBotRightPane('profile', 'btn-more');
  assert.equal(state.configOpen, true);
  assert.equal(pane.dataset.activeTab, 'profile');
  state.configOpen = false;
  ctx.syncBotRightPane();
  assert.notEqual(pane.dataset.activeTab, 'profile');
  assert.equal(byId.get('bot-pane-tab-profile').getAttribute('aria-selected'), 'false');
  assert.equal(config.classList.contains('collapsed'), true);
  assert.equal(related.hidden, false);
});

test('an uncached Thread and Back notify the finalized workspace page', () => {
  const f = perspectiveRightPaneFixture({ rightPaneVisible: false });
  const visits = [];
  f.context.hydrateCachedDetail = () => false;
  f.context.onActivePageChange = () => visits.push(f.context.currentPage()?.ref.id);
  vm.runInContext(functions(unified, ['goBack']), f.context);
  f.context.openEntity({ type: 'Thread', id: 'fresh-thread' });
  f.context.openEntity({ type: 'Thread', id: 'next-thread' });
  f.context.goBack();
  assert.deepEqual(visits, ['fresh-thread', 'next-thread', 'fresh-thread']);
});

test('R1 Blocking Bug 2: onViewChange re-renders #bot-header in both Bot and board/space views', () => {
  const initIdx = index.indexOf('function initUnifiedWorkspace()');
  assert(initIdx >= 0);
  const onViewMatch = index.slice(initIdx, initIdx + 3500).match(/onViewChange:(function\([^)]*\)\{[\s\S]*?\}),\n\s*showLegacyContent:/);
  assert(onViewMatch, 'onViewChange handler must exist in initUnifiedWorkspace');
  const document = documentPort();
  document.body.dataset.ouwView = 'bots';
  let renderHeaderCalls = 0;
  let renderEmptyHeaderCalls = 0;
  let active = { id: 'b1' };
  const ctx = vm.createContext({
    syncSessionHealthContext() {},
    document,
    state: { botMode: 'all', view: 'board' },
    projectCollaborationNavView: 'bots',
    leaveSidebarChat() {},
    setProjectCollaborationOpen() {},
    syncProjectCollaboration() {},
    activeBot: () => active,
    renderHeader() { renderHeaderCalls += 1; },
    renderSpaceModeEmptyHeader() { renderEmptyHeaderCalls += 1; },
    syncBotRightPane() {},
  });
  const onViewChange = vm.runInContext('(' + onViewMatch[1] + ')', ctx);
  onViewChange('projects', {});
  assert.equal(document.body.dataset.ouwView, 'projects');
  assert.equal(renderHeaderCalls, 1, 'onViewChange must call renderHeader when activeBot exists');

  active = null;
  ctx.state.botMode = 'space';
  onViewChange('projects', {});
  assert.equal(renderEmptyHeaderCalls, 1, 'onViewChange must call renderSpaceModeEmptyHeader when activeBot is null');
});

test('R1 Blocking Bug 3: fetchWorktreeChangesForRoot re-fetches and avoids caching stale result when invalidated in flight', async () => {
  const f = perspectiveRightPaneFixture({ sessionTab: 'files' });
  const wtCalls = [];
  f.context.bridge.unifiedWorkspaceWorktreeChanges = input => {
    const pending = deferred();
    wtCalls.push({ input: plain(input), ...pending });
    return pending.promise;
  };
  f.context.sessionAuthorizedGroupsForAnchor = () => ({
    groups: [{ project: { id: 'p1', name: 'Proj 1' }, roots: [{ id: 'root-1', name: 'Repo 1' }] }],
    nativeUnbound: false,
  });
  vm.runInContext(functions(unified, [
    'invalidateWorktreeChangesForRoot', 'fetchWorktreeChangesForRoot', 'gitStatusLabel', 'renderSessionRightPaneFiles',
  ]), f.context);
  f.context.worktreeChangesSeq = 0;
  f.context.snapshot.roots = [{ id: 'root-1', name: 'Repo 1', hostId: 'local', status: 'online' }];
  f.context.snapshot.projects = [{ id: 'p1', name: 'Proj 1' }];

  f.context.setView('projects');
  f.context.openEntity({ type: 'Thread', id: 't-1' });
  await turn();
  assert.equal(wtCalls.length, 1, 'initial worktree changes fetch started');

  // File change event arrives while call #0 is still in flight.
  f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'files', fileEvent: { rootId: 'root-1' } });
  await turn();
  assert.equal(wtCalls.length, 1, 'in-flight request is marked dirty instead of issuing duplicate parallel IPC');

  // Settle stale call #0 -> must NOT poison cache, and MUST immediately trigger call #1!
  wtCalls[0].resolve({ ok: true, isGitRepo: true, branch: 'main', clean: true, entries: [] });
  await turn();
  assert.equal(f.context.worktreeChangesCache.has('personal|1|root-1'), false, 'stale pre-event payload must not be cached');
  assert.equal(wtCalls.length, 2, 'must re-fetch worktree changes immediately after dirty in-flight request settles');

  // Settle fresh call #1 with updated dirty file -> renders modified entry in right pane!
  wtCalls[1].resolve({ ok: true, isGitRepo: true, branch: 'main', clean: false, entries: [{ path: 'src/fresh.js', status: 'modified', unstaged: true }] });
  await turn();
  assert.equal(f.context.worktreeChangesCache.get('personal|1|root-1').clean, false);
  assert(f.mount.textContent.includes('src/fresh.js'), 'fresh git entry must render after re-fetch');
});

test('R1 Gap 1: suspended backStack threads get needsRefresh = true on background transcript/run events and refresh on goBack()', async () => {
  const f = perspectiveRightPaneFixture({ sessionTab: 'files' });
  const refreshed = [];
  f.context.silentRefreshPage = page => { refreshed.push(page.key); };
  f.context.rememberPageScroll = () => {};
  f.context.closeWorkspacePage = () => {};
  vm.runInContext(functions(unified, ['markSuspendedSessionPagesDirty', 'goBack']), f.context);

  const tPage = f.context.getPage({ type: 'Thread', id: 't-1' });
  const filePage = f.context.getPage({ type: 'FileRef', id: 'file-1', rootId: 'root-1' });
  tPage.needsRefresh = false;
  filePage.needsRefresh = false;

  // Simulate Thread:t-1 -> FileRef:file-1 -> switched to Bot mode.
  f.context.view = 'bots';
  f.context.contentRoot.hidden = true;
  f.context.backStack = ['Thread:t-1'];
  f.context.currentPageKey = 'FileRef:file-1';
  f.context.modeCenterState.sessions = { activePageKey: 'FileRef:file-1', backStack: ['Thread:t-1'] };

  f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'transcript', threadId: 't-1' });
  assert.equal(tPage.needsRefresh, true, 'suspended backStack Thread must be marked needsRefresh on background transcript event');

  // Switch back to Session mode and goBack() from FileRef to Thread:t-1.
  f.context.view = 'projects';
  f.context.contentRoot.hidden = false;
  f.context.backStack = ['Thread:t-1'];
  f.context.currentPageKey = 'FileRef:file-1';
  f.context.goBack();
  assert.deepEqual(refreshed, ['Thread:t-1'], 'goBack() must refresh dirty backStack Thread');
  assert.equal(tPage.needsRefresh, false);
});

test('R1 Gap 2: restoreLegacyComposerSelectionSoon respects user caret changes, perspectiveSwitchSeq, centerKind, and hidden #chat-input', () => {
  const document = documentPort();
  const input = document.createElement('textarea');
  input.id = 'chat-input';
  input.value = 'hello world';
  input.selectionStart = 1;
  input.selectionEnd = 5;
  input.selectionDirection = 'forward';
  input.getClientRects = () => (input.hidden ? [] : [{ width: 200, height: 40 }]);
  input.setSelectionRange = (s, e, d) => {
    setCalls.push({ s, e, d, hidden: input.hidden });
    input.selectionStart = s;
    input.selectionEnd = e;
    input.selectionDirection = d || 'none';
  };
  const setCalls = [];
  document.body.appendChild(input);
  document.querySelector = sel => (sel === '#chat-input' ? input : null);
  const rafQueue = [];
  const ctx = vm.createContext({
    document,
    root: { requestAnimationFrame: fn => rafQueue.push(fn) },
    stopped: false,
    view: 'bots',
    perspectiveSwitchSeq: 1,
    modeCenterState: { bots: { activeBotId: 'b1', centerKind: 'chat', pageKey: '' }, sessions: { activePageKey: '', backStack: [] } },
    legacyComposerSelection: null,
  });
  vm.runInContext(functions(unified, [
    'captureLegacyComposerSelection', 'restoreLegacyComposerSelection', 'restoreLegacyComposerSelectionSoon',
  ]), ctx);

  // 1. User changes caret before 2 rAFs flush -> must NOT overwrite [8, 8] back to [1, 5].
  ctx.captureLegacyComposerSelection();
  ctx.restoreLegacyComposerSelectionSoon();
  input.setSelectionRange(8, 8, 'none');
  setCalls.length = 0;
  while (rafQueue.length) rafQueue.shift()();
  assert.equal(setCalls.length, 0, 'user caret move before rAF flush must not be overwritten');
  assert.equal(input.selectionStart, 8);

  // 2. Perspective switches to projects (hidden #chat-input) before 2 rAFs flush -> must NOT mutate hidden input.
  input.setSelectionRange(1, 5, 'forward');
  ctx.captureLegacyComposerSelection();
  ctx.restoreLegacyComposerSelectionSoon();
  ctx.view = 'projects';
  ctx.perspectiveSwitchSeq += 1;
  input.hidden = true;
  setCalls.length = 0;
  while (rafQueue.length) rafQueue.shift()();
  assert.equal(setCalls.length, 0, 'hidden #chat-input after perspective switch must not be mutated');

  // 3. centerKind === 'file' -> must NOT mutate #chat-input.
  ctx.view = 'bots';
  input.hidden = false;
  ctx.modeCenterState.bots.centerKind = 'file';
  ctx.restoreLegacyComposerSelectionSoon();
  setCalls.length = 0;
  while (rafQueue.length) rafQueue.shift()();
  assert.equal(setCalls.length, 0, 'file centerKind must not restore composer selection');
});

test('R1 Gap 3 & Gap 4: dropdown switcher, multi-root/Project/WorkTask right-pane files error, knowledge artifacts, and cancelSessionSubagent failure', async () => {
  // Part A: dropdown switcher + shortcut sync
  {
    const document = documentPort();
    const navigationMount = document.createElement('div');
    const switcherMount = document.createElement('div');
    const listMount = document.createElement('div');
    navigationMount.appendChild(switcherMount);
    document.body.append(navigationMount, listMount);
    document.querySelector = () => null;
    const viewed = [];
    const ctx = vm.createContext({
      document,
      navigator: { platform: 'MacIntel' },
      navigationMount,
      switcherMount,
      listMount,
      switcherMarkupKey: '',
      view: 'bots',
      legacyHop: false,
      viewLabels: { bots: ['Bot', 'Bots'], projects: ['Session', 'Sessions'] },
      sidebarViews: () => ['bots', 'projects'],
      sidebarSwitchStyle: () => 'dropdown',
      syncExperimentButton() {},
      tr: (zh, en) => en || zh,
      captureLegacyComposerSelection() {},
      setView(next) { viewed.push(next); ctx.view = next; ctx.setSwitcherState(); },
      el: (tag, cls, txt) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (txt !== undefined) n.textContent = txt;
        return n;
      },
      button: (txt, cls, onClick) => {
        const b = document.createElement('button');
        b.className = cls;
        b.textContent = txt;
        if (onClick) b.addEventListener('click', onClick);
        return b;
      },
    });
    vm.runInContext(functions(unified, ['setSwitcherState']), ctx);
    ctx.setSwitcherState();
    const select = switcherMount.querySelector('.ouw-switcher-select');
    assert(select, 'dropdown style must render .ouw-switcher-select');
    assert.deepEqual(select.children.map(o => o.value), ['bots', 'projects']);
    select.value = 'projects';
    for (const h of select.events.change || []) h();
    assert.deepEqual(viewed, ['projects']);
    assert.equal(select.value, 'projects');
    ctx.setView('bots');
    assert.equal(select.value, 'bots', 'dropdown value must stay synced when view changes via shortcut');
  }

  // Part B: Session right-pane files error card, Project/WorkTask anchors, Knowledge artifacts, cancelSessionSubagent failure, codex-thread error
  {
    const TASK_ERR = 'clitask_' + 'e'.repeat(64);
    const f = perspectiveRightPaneFixture({ sessionTab: 'files' });
    const openedRefs = [];
    f.context.bridge.unifiedWorkspaceWorktreeChanges = () => Promise.resolve({ ok: false, message: 'GIT_STATUS_UNAVAILABLE' });
    f.context.bridge.unifiedWorkspaceCommand = () => Promise.reject(new Error('CANCEL_REJECTED'));
    f.context.snapshot.projects = [{ id: 'proj-1', name: 'Project 1' }];
    f.context.snapshot.tasks = [{ id: 'task-1', primaryProjectId: 'proj-1' }];
    f.context.snapshot.roots = [{ id: 'root-1', name: 'Root 1', hostId: 'local', status: 'online' }];
    f.context.projectFolderGroups = (_botId, projId) => projId === 'proj-1'
      ? [{ project: { id: 'proj-1', name: 'Project 1' }, roots: [{ id: 'root-1', name: 'Root 1' }] }]
      : [];
    f.context.rootById = id => (id === 'root-1' ? { id: 'root-1', name: 'Root 1' } : null);
    vm.runInContext(functions(unified, [
      'invalidateWorktreeChangesForRoot', 'fetchWorktreeChangesForRoot', 'gitStatusLabel',
      'sessionAuthorizedGroupsForAnchor', 'renderSessionRightPaneFiles', 'renderSessionRightPaneKnowledge',
    ]), f.context);
    f.context.worktreeChangesSeq = 0;

    // 1. Project & WorkTask anchor resolution
    const projGroups = f.context.sessionAuthorizedGroupsForAnchor({ kind: 'Project', ref: { type: 'Project', id: 'proj-1' } });
    assert.equal(projGroups.groups.length, 1);
    const taskGroups = f.context.sessionAuthorizedGroupsForAnchor({ kind: 'WorkTask', ref: { type: 'WorkTask', id: 'task-1' } });
    assert.equal(taskGroups.groups.length, 1);

    // 2. renderSessionRightPaneFiles error card when unifiedWorkspaceWorktreeChanges returns { ok: false }
    f.context.openEntity({ type: 'Project', id: 'proj-1' });
    f.context.syncRightPane(true, 'files');
    await turn();
    await turn();
    const errNode = f.mount.querySelector('.is-error');
    assert(errNode, 'files tab must render .ouw-tree-status.is-error when worktreeChanges fails');
    assert.equal(errNode.textContent, 'GIT_STATUS_UNAVAILABLE');

    // 3. renderSessionRightPaneKnowledge renders acceptanceCriteria + detail.files (excluding revoked root) -> openEntity
    f.context.openEntity = refObj => openedRefs.push(plain(refObj));
    f.context.revokedIndexRoots.add('root-revoked');
    const knHost = f.document.createElement('div');
    f.context.renderSessionRightPaneKnowledge(knHost, {
      kind: 'Thread',
      key: 'Thread:t-1',
      ref: { type: 'Thread', id: 't-1' },
      page: {
        threadTaskDetail: { entity: { acceptanceCriteria: 'MUST_PASS_E2E' } },
        detail: {
          files: [
            { id: 'f-ok', rootId: 'root-1', relativePath: 'docs/spec.md' },
            { id: 'f-revoked', rootId: 'root-revoked', relativePath: 'secret.md' },
          ],
        },
      },
    });
    assert(knHost.textContent.includes('MUST_PASS_E2E'));
    assert(knHost.textContent.includes('docs/spec.md'));
    assert(!knHost.textContent.includes('secret.md'), 'revoked root artifacts must be excluded');
    const links = knHost.querySelectorAll('.bot-associations-link');
    assert.equal(links.length, 1);
    for (const h of links[0].events.click || []) h();
    assert.deepEqual(openedRefs, [{ type: 'FileRef', id: 'f-ok', rootId: 'root-1' }]);

    // 4. cancelSessionSubagent failure alert + re-enabled button
    f.context.openEntity = () => {};
    const fBots = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
    fBots.context.bridge.unifiedWorkspaceCommand = () => Promise.reject(new Error('CANCEL_SUBAGENT_DENIED'));
    fBots.context.setView('projects');
    fBots.context.openEntity({ type: 'Thread', id: 't-1' });
    await turn();
    fBots.control.subagentCalls[0].resolve(fBots.subagentReply([{ id: TASK_ERR, botName: 'Worker', status: 'running', title: 'Active' }]));
    await turn();
    const cancelBtn = fBots.mount.querySelector('.ouw-subagent-cancel');
    assert(cancelBtn, 'running clitask must render Cancel button');
    for (const h of cancelBtn.events.click || []) h();
    assert.equal(cancelBtn.disabled, true);
    await turn();
    assert.equal(cancelBtn.disabled, false, 'cancel button must re-enable after command failure');
    const alertEl = fBots.mount.querySelector('[role="alert"]');
    assert(alertEl && !alertEl.hidden);
    assert.equal(alertEl.textContent, 'CANCEL_SUBAGENT_DENIED');

    // 5. codex-thread readSessionSubagents error path
    const fCodex = perspectiveRightPaneFixture({ sessionTab: 'session-bots' });
    fCodex.context.openCodexThread({ id: 'codex-source-1' }, { id: 'codex-native-1', title: 'Native' });
    await turn();
    fCodex.control.subagentCalls[0].reject(new Error('CODEX_SUBAGENT_READ_FAILED'));
    await turn();
    const codexErr = fCodex.mount.querySelector('.is-error');
    assert(codexErr);
    assert.equal(codexErr.textContent, 'CODEX_SUBAGENT_READ_FAILED');
  }
});

test('R1 Iter 2 Blocking: real renderConfig() + loadNodeCatalog() preserves collapsed #config-panel in Session mode and restores on return to Bot mode', async () => {
  const document = documentPort();
  const byId = new Map();
  const makeEl = (tag, id) => {
    const el = document.createElement(tag);
    if (id) { el.id = id; el.setAttribute('id', id); byId.set(id, el); }
    el.getClientRects = () => (el.hidden ? [] : [{ width: 20, height: 20 }]);
    el.prepend = () => {};
    el.querySelectorAll = () => [];
    el.querySelector = () => null;
    return el;
  };
  const pane = makeEl('aside', 'bot-right-pane');
  const paneHeader = makeEl('div', '');
  const tablist = makeEl('div', '');
  tablist.setAttribute('role', 'tablist');
  const tabs = ['sessions', 'files', 'knowledge', 'dsh', 'profile', 'session-bots', 'session-settings'].map(t => {
    const tab = makeEl('button', 'bot-pane-tab-' + t);
    tab.dataset.botPaneTab = t;
    tab.setAttribute('data-bot-pane-tab', t);
    tab.setAttribute('role', 'tab');
    tablist.appendChild(tab);
    return tab;
  });
  paneHeader.appendChild(tablist);
  paneHeader.appendChild(makeEl('button', 'bot-pane-close'));
  const related = makeEl('div', 'bot-associations-panel');
  const config = makeEl('div', 'config-panel');
  config.classList.add('collapsed');
  const dshPanel = makeEl('div', 'bot-dsh-capabilities-panel');
  const knowledgePanel = makeEl('div', 'bot-knowledge-panel');
  const pagesPanel = makeEl('div', 'bot-pages-panel');
  const workbenchPanel = makeEl('div', 'bot-workbench-panel');
  const appRpaPanel = makeEl('div', 'bot-app-rpa-panel');
  const setMask = makeEl('div', 'set-mask'); setMask.classList.add('hidden');
  pane.append(paneHeader, related, config, dshPanel, knowledgePanel, pagesPanel, workbenchPanel, appRpaPanel);
  document.body.append(pane, setMask);
  document.querySelector = sel => {
    if (sel.startsWith('#')) return byId.get(sel.slice(1)) || null;
    if (sel === '.bot-pane-header > [role="tablist"]') return tablist;
    return document.body.querySelector(sel);
  };
  document.querySelectorAll = sel => {
    if (sel === '[data-bot-pane-tab]') return tabs;
    return document.body.querySelectorAll(sel);
  };

  const nodeGetDeferred = deferred();
  const state = {
    activeId: 'bot-a',
    primaryBotId: 'bot-a',
    botMode: 'all',
    view: 'chat',
    configOpen: false,
    sidebarNavigationMode: 'focused',
    bots: [{ id: 'bot-a', name: 'Bot A', color: '#4f7df3', avatar: 'orbit', model: 'deepseek-chat', persona: '', temperature: 0.7 }],
  };
  const windowObj = {
    matchMedia: null,
    dispatchEvent() {},
    CustomEvent: function (n, d) { this.type = n; this.detail = d && d.detail; },
    OpenBotInspector: { capture: () => ({}), mount() {}, taskReflectionMarkup: () => '', mountTaskReflection() {} },
    OpenBotAvatars: { picker: () => '', meta: { orbit: { desc: '' } }, normalize: () => 'orbit', revealSelection() {} },
  };
  const ctx = vm.createContext({
    document,
    window: windowObj,
    state,
    bridge: {
      nodeGet: () => nodeGetDeferred.promise,
    },
    nodeInfo: { nodesLoaded: false, nodesLoading: false, nodesRequest: 0, execution: true, executionLoading: false, nodes: [], cfg: null, defaultNodeId: '', selectedNodeId: '' },
    tr: (zh, en) => en || zh,
    esc: s => String(s ?? ''),
    $: sel => {
      if (sel.startsWith('#')) return byId.get(sel.slice(1)) || makeEl('div', '');
      return document.querySelector(sel);
    },
    activeBot: () => state.bots.find(b => b.id === state.activeId) || null,
    unifiedWorkspaceScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    normalizeSidebarNavigationMode: v => v || 'focused',
    isAguiBot: () => false,
    clearNativeComputerChoice() {},
    syncNativeBrowserChoice() {},
    refreshActiveComputerCapabilities: null,
    screenWorkspaceHtml: () => '',
    screenStateLabel: () => 'ready',
    screenFor: () => null,
    sidebarIdentityById: new Map(),
    botProfileSourceHtml: () => '',
    botTagsEditorHtml: () => '',
    botHasAgent: () => false,
    usesPersistentAgentSession: () => false,
    renderNodeHostSelector() {},
    isCodexCli: () => false,
    fixedExecutorBindingFor: () => ({ executorId: 'dsh', transport: null }),
    executorShortName: () => 'DSH',
    COLORS: ['#4f7df3'],
    COLOR_LABELS: ['Blue'],
    MODELS: [{ id: 'deepseek-chat', label: 'DeepSeek' }],
    modelOptionValue: m => m || 'deepseek-chat',
    isKnownModel: () => true,
    safeColor: c => c || '#4f7df3',
    avatarOptsForBot: () => ({}),
    botLive: () => true,
    providerForBot: () => ({ apiKeyMasked: 'sk-***' }),
    modelLabel: m => m,
    renderBotProviderSection: () => '',
    botPermissionPolicySnapshot: null,
    botNodeLocationHtml: () => '',
    runtimeHealthHtml: () => '',
    personalitySectionHtml: () => '',
    channelRow: () => '',
    fillPermissionCatalog() {},
    inspectBotBlueprintUpdate: () => null,
    showSelectedNode() {},
    executorIdForBot: () => 'dsh',
    runtimeDriverInfo: { id: 'dsh' },
    loadChannelAccess() {},
    bindScreenWorkspace() {},
    loadRuntimeHealth() {},
    save() {},
    personalPageBotId: () => state.activeId,
    botPaneRequested: false,
    botPaneDismissed: '',
    botPaneInitialized: false,
    botPaneTab: 'sessions',
    botPaneOpenerId: '',
    executorReviewEpoch: 0,
    executorReviewKey: '',
    executorReviewRunId: '',
    botDshPaneKey: '',
    botDshPaneEpoch: 0,
    botDshMarketUrl: '',
    botDshPaneBridge: {},
    botShortcutsController: null,
    botWorkbenchController: null,
    botAppRpaController: null,
    botKnowledgeController: null,
    botPagesController: null,
    unifiedWorkspaceController: { getSessionAnchor: () => ({ key: 'Thread:t-1' }), syncRightPane() {} },
    JSON, Object, Array, String, Set, Map, Promise, Number, parseInt, parseFloat, Boolean,
  });
  vm.runInContext(functions(index, [
    'renderConfig', 'loadNodeCatalog', 'isDirectPlanBot', 'remoteBotStatusFor',
    'inspectorConnectionText', 'isCodexAppServerBot',
    'botPaneContextKey', 'normalizeBotPaneTab', 'botSupportsDshPane',
    'syncBotDshPane', 'openBotRightPane', 'closeBotRightPane', 'syncExecutorReview', 'syncBotRightPane',
  ]), ctx);

  // 1. Open Bot 设置 in Bot mode -> triggers loadNodeCatalog() in flight.
  document.body.dataset.ouwView = 'bots';
  ctx.openBotRightPane('profile', 'btn-more');
  assert.equal(state.configOpen, true);
  assert.equal(config.classList.contains('collapsed'), false);

  // 2. Switch to Session mode before bridge.nodeGet() settles.
  document.body.dataset.ouwView = 'projects';
  ctx.syncBotRightPane();
  assert.equal(pane.dataset.perspectiveMode, 'sessions');
  assert.equal(pane.dataset.activeTab, 'files');
  assert.equal(related.hidden, false);
  assert.equal(config.classList.contains('collapsed'), true);

  // 3. bridge.nodeGet() resolves while in Session mode -> calls REAL renderConfig().
  nodeGetDeferred.resolve({ nodes: [], defaultNodeId: '', id: '' });
  await turn();
  await turn();
  assert.equal(config.classList.contains('collapsed'), true, 'real renderConfig() must keep #config-panel collapsed in Session mode');
  assert.equal(related.hidden, false);
  assert.equal(pane.dataset.perspectiveMode, 'sessions');

  // 4. Async permission policy change calls renderConfig() while still in Session mode -> still collapsed.
  ctx.renderConfig();
  assert.equal(config.classList.contains('collapsed'), true, 'subsequent renderConfig() in Session mode must stay collapsed');

  // 5. Return to Bot mode -> Bot 设置 restores cleanly.
  document.body.dataset.ouwView = 'bots';
  ctx.syncBotRightPane();
  assert.equal(pane.dataset.perspectiveMode, 'bots');
  assert.equal(pane.dataset.activeTab, 'profile');
  assert.equal(config.classList.contains('collapsed'), false, 'returning to Bot mode restores Bot 设置');
  assert.equal(related.hidden, true);
});

test('R1 Iter 2 Medium & Low 1: #toggle-config omitted/guarded in Session mode and onViewChange renders neutral Session header when activeBot is null', () => {
  // Part A: #toggle-config omitted when inSessionHeaderMode and click handler guarded
  const renderHeaderSrc = productionFunction(index, 'renderHeader');
  assert(renderHeaderSrc.includes("state.botMode === 'space' || inSessionHeaderMode ? '' : '<button class=\"more-item\" id=\"toggle-config\""),
    'renderHeader must omit #toggle-config when inSessionHeaderMode is true');
  assert(renderHeaderSrc.includes("if ((document.body && document.body.dataset && document.body.dataset.ouwView) === 'projects') return;"),
    'toggle-config click handler must guard against Session mode');

  // Part B: onViewChange('projects') in all mode with activeBot() === null renders neutral Session header (not Space mode)
  const initIdx = index.indexOf('function initUnifiedWorkspace()');
  assert(initIdx >= 0);
  const onViewMatch = index.slice(initIdx, initIdx + 3500).match(/onViewChange:(function\([^)]*\)\{[\s\S]*?\}),\n\s*showLegacyContent:/);
  assert(onViewMatch);
  const document = documentPort();
  document.body.dataset.ouwView = 'bots';
  const botHeader = document.createElement('div');
  botHeader.id = 'bot-header';
  const calls = { header: 0, spaceEmpty: 0, sessionEmpty: 0 };
  const ctx = vm.createContext({
    syncSessionHealthContext() {},
    document,
    state: { botMode: 'all', view: 'chat' },
    projectCollaborationNavView: 'bots',
    leaveSidebarChat() {},
    setProjectCollaborationOpen() {},
    syncProjectCollaboration() {},
    activeBot: () => null,
    $: sel => (sel === '#bot-header' ? botHeader : null),
    renderHeader() { calls.header += 1; },
    renderSpaceModeEmptyHeader() { calls.spaceEmpty += 1; },
    renderSessionModeEmptyHeader() { calls.sessionEmpty += 1; botHeader.innerHTML = 'Session mode'; },
    syncBotRightPane() {},
  });
  const onViewChange = vm.runInContext('(' + onViewMatch[1] + ')', ctx);
  onViewChange('projects', {});
  assert.equal(calls.spaceEmpty, 0, 'all mode with no bots must NOT call renderSpaceModeEmptyHeader');
  assert.equal(calls.sessionEmpty, 1, 'all mode with no bots must call renderSessionModeEmptyHeader');
  assert.equal(botHeader.innerHTML, 'Session mode');

  // Returning to bots clears empty header instead of leaving Session header text
  onViewChange('bots', {});
  assert.equal(botHeader.innerHTML, '');

  // In space mode, space empty header still applies
  ctx.state.botMode = 'space';
  onViewChange('projects', {});
  assert.equal(calls.spaceEmpty, 1);
});

test('R1 Iter 2 Low 2: suspended Bot FileRef preview marks needsRefresh on background files event and reloads on return to Bot mode', () => {
  const f = perspectiveRightPaneFixture({ sessionTab: 'files' });
  const loadedPages = [];
  f.context.loadFilePage = page => { loadedPages.push(page.key); };
  f.context.loadDetail = () => {};
  f.context.refreshContextOrigin = () => {};
  f.context.handleFileWorkspaceEvent = () => 'changed';
  f.context.invalidateWorktreeChangesForRoot = () => {};
  f.context.syncBotAssociations = () => {};
  f.context.refresh = () => {};
  f.context.markSuspendedSessionPagesDirty = () => {};
  f.context.showWorkspace = () => {};
  f.context.showPage = () => {};
  f.context.clearSessionEmptyState = () => {};
  f.context.renderSidebar = () => {};
  f.context.updateSidebarCurrent = () => {};
  f.context.saveBotCenterSnapshot = () => {};
  f.context.saveSessionCenterSnapshot = () => {};
  f.context.resetBotAssociationsOnExit = () => {};
  f.context.captureLegacyComposerSelection = () => {};
  f.context.restoreLegacyComposerSelectionSoon = () => {};
  f.context.persistViewPreference = () => {};
  f.context.renderSessionEmptyState = () => {};
  f.context.experimentEnabled = () => false;
  f.context.sidebarViews = () => ['bots', 'projects'];
  f.context.rightPaneVisibleState = false;
  f.context.perspectiveSwitchSeq = 0;
  f.context.rightPaneRenderGen = 0;
  f.context.experimentRenderEpoch = 0;
  f.context.viewInteractionRevision = 0;
  f.context.navStatus = '';
  f.context.associationStatus = 'idle';
  f.context.associationEpoch = 0;
  f.context.rightPaneRenderedContextKey = '';
  f.context.listMount = null;
  f.context.backStack = [];
  f.context.lastSessionRefBySpace = new Map();
  f.context.snapshot = { threads: [] };
  f.context.getCurrentScope = () => ({ spaceId: 'personal', scopeRevision: 1 });
  vm.runInContext(functions(unified, ['refreshLiveFilePage', 'handleWorkspaceEvent', 'setView']), f.context);

  // Bot mode has FileRef open in modeCenterState.bots, currently switched to Session mode.
  const botFilePage = f.context.getPage({ type: 'FileRef', id: 'file-bot-1', rootId: 'root-1' });
  const sessionThreadPage = f.context.getPage({ type: 'Thread', id: 't-1' });
  f.context.modeCenterState.bots = { activeBotId: 'bot-a', centerKind: 'file', pageKey: botFilePage.key };
  f.context.modeCenterState.sessions = { activePageKey: sessionThreadPage.key, backStack: [] };
  f.context.view = 'projects';
  f.context.currentPageKey = sessionThreadPage.key;
  f.context.contentRoot.hidden = false;

  // Background files event for root-1 arrives while in Session mode.
  f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'files', fileEvent: { rootId: 'root-1', type: 'dirty', changed: true } });
  assert.equal(botFilePage.needsRefresh, true, 'suspended Bot FileRef must be marked needsRefresh');
  assert.deepEqual(loadedPages, [], 'must not reload suspended Bot FileRef while still in Session mode');

  // Switch back to Bot mode -> resumes FileRef and triggers loadFilePage!
  f.context.setView('bots');
  assert.equal(botFilePage.needsRefresh, false);
  assert.deepEqual(loadedPages, [botFilePage.key], 'returning to Bot mode must reload dirty FileRef preview');
});

test('R1 Iter 3 Medium: Session-mode suspended & backStack FileRef refreshes via refreshLiveFilePage on source=files/runs & Retry without FILE_REVISION_CHANGED', async t => {
  const { UnifiedFileService } = require('../src/unified-file-service');
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-r1-fileref-')));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'v1_initial_content\n');

  const svc = new UnifiedFileService({
    dir: path.join(tmpDir, 'svc'),
    authorizeRoot: (spaceId, rootId) => ({ id: rootId, spaceId, hostId: 'local', path: repoDir, revision: 1, status: 'online' }),
    watch: false,
    rescanIntervalMs: 60000,
  });
  await svc.ready();
  t.after(() => svc.close());
  await svc.startIndex({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  const treeRes = await svc.tree({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  const initialFile = treeRes.items.find(file => file.relativePath === 'README.md');
  assert.ok(initialFile);

  const f = perspectiveRightPaneFixture({ sessionTab: 'files' });
  const previewCalls = [];
  f.context.bridge.unifiedWorkspaceResolveFile = async req => {
    const resolved = await svc.resolve({ spaceId: req.spaceId, rootId: req.rootId, fileId: req.fileId, scopeRevision: req.scopeRevision });
    return { ok: true, spaceId: req.spaceId, scopeRevision: 1, ...resolved };
  };
  f.context.bridge.unifiedWorkspacePreview = async req => {
    previewCalls.push(req);
    const preview = await svc.preview({ spaceId: req.spaceId, rootId: req.rootId, fileId: req.fileId, expectedRevision: req.expectedRevision, scopeRevision: req.scopeRevision });
    return { ok: true, spaceId: req.spaceId, scopeRevision: 1, file: preview };
  };
  f.context.handleFileWorkspaceEvent = () => 'changed';
  f.context.invalidateWorktreeChangesForRoot = () => {};
  f.context.refreshContextOrigin = () => {};
  f.context.syncBotAssociations = () => {};
  f.context.refresh = () => {};
  f.context.clearFileParticipation = () => {};
  f.context.syncFileParticipation = () => {};
  f.context.applySessionLocator = () => {};
  f.context.experimentEnabled = () => false;
  f.context.renderFilePage = page => {
    const text = page.file && page.file.text || page.file && page.file.result && page.file.result.file && page.file.result.file.text || '';
    const pre = f.document.createElement('pre');
    pre.textContent = text;
    page.body.appendChild(pre);
  };
  f.context.renderEntityPage = () => {};
  f.context.renderCodexHistoryPage = () => {};
  f.context.renderProjectRelationships = () => {};
  f.context.loadFileReference = () => Promise.resolve();
  f.context.loadDetail = () => Promise.resolve();
  f.context.rememberThreadFocus = () => {};
  f.context.restoreThreadFocus = () => {};
  f.context.rememberReceiptFocus = () => {};
  f.context.restoreReceiptFocus = () => {};
  f.context.rememberThreadSubviewScroll = () => {};
  f.context.restoreThreadSubviewScroll = () => {};
  f.context.rememberPageScroll = () => {};
  f.context.restorePageScroll = () => {};
  f.context.backStack = [];
  f.context.detailEpoch = 0;
  f.context.composerInputRevision = 0;
  f.context.composerState = { threadId: '', drafts: new Map() };
  f.context.composerDraftRevisions = new Map();
  f.context.composerPersistedRevisions = new Map();
  f.context.lastSessionRefBySpace = new Map();
  f.context.snapshot = { threads: [] };
  f.context.getCurrentScope = () => ({ spaceId: 'personal', scopeRevision: 1 });
  vm.runInContext(functions(unified, [
    'loadFilePage', 'refreshLiveFilePage', 'silentRefreshPage', 'loadFilePreview',
    'renderPage', 'goBack', 'markSuspendedSessionPagesDirty', 'handleWorkspaceEvent', 'setView',
  ]), f.context);

  // 1. Open Session FileRef in Session mode.
  const sesFilePage = f.context.getPage({
    type: 'FileRef',
    id: initialFile.fileId,
    rootId: 'root-1',
    revision: initialFile.revision,
    relativePath: 'README.md',
  });
  f.context.view = 'projects';
  f.context.modeCenterState.sessions = { activePageKey: sesFilePage.key, backStack: [] };
  f.context.showWorkspace(true);
  f.context.showPage(sesFilePage);
  await f.context.loadFilePage(sesFilePage);
  assert.equal(sesFilePage.error, '');
  assert.match(sesFilePage.body.textContent, /v1_initial_content/);

  // 2. Switch Session -> Bot, update file on disk, re-index, deliver source:'files'.
  f.context.setView('bots');
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'v2_updated_after_files_event\n');
  await svc.startIndex({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'files', fileEvent: { rootId: 'root-1', type: 'dirty', changed: true } });
  assert.equal(sesFilePage.needsRefresh, true, 'suspended Session FileRef must be marked needsRefresh on source=files');

  // Switch Bot -> Session: silentRefreshPage -> refreshLiveFilePage resolves new revision and renders v2!
  f.context.setView('projects');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(sesFilePage.error, '', 'Session FileRef must NOT fail with FILE_REVISION_CHANGED on return');
  assert.match(sesFilePage.body.textContent, /v2_updated_after_files_event/);

  // 3. Push another page on top so Session FileRef is in backStack; update file on disk, deliver source:'runs'.
  const topThreadPage = f.context.getPage({ type: 'Thread', id: 'thread-top-1' });
  f.context.backStack = [sesFilePage.key];
  f.context.modeCenterState.sessions = { activePageKey: topThreadPage.key, backStack: [sesFilePage.key] };
  f.context.showPage(topThreadPage);
  f.context.setView('bots');
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'v3_updated_after_runs_event\n');
  await svc.startIndex({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'runs' });
  assert.equal(sesFilePage.needsRefresh, true, 'backStack Session FileRef must be marked needsRefresh on source=runs');

  f.context.setView('projects');
  f.context.goBack();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(sesFilePage.error, '', 'goBack() to backStack FileRef must NOT fail with FILE_REVISION_CHANGED');
  assert.match(sesFilePage.body.textContent, /v3_updated_after_runs_event/);

  // 4. Simulate FILE_REVISION_CHANGED error state and click Retry button -> refreshLiveFilePage reconciles and recovers!
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'v4_recovered_via_retry\n');
  await svc.startIndex({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  sesFilePage.error = 'FILE_REVISION_CHANGED';
  f.context.renderPage(sesFilePage);
  const retryBtn = sesFilePage.body.querySelector('.ouw-inline-action');
  assert(retryBtn, 'Retry button must render on FileRef error page');
  for (const h of retryBtn.events.click || []) h();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(sesFilePage.error, '');
  assert.match(sesFilePage.body.textContent, /v4_recovered_via_retry/);
});

test('R1 Iter 3 Low: renderHeader() empty-Bot fallback renders Session header in projects view, clears in bots view, and renders Space header in space mode', () => {
  const document = documentPort();
  const botHeader = document.createElement('div');
  botHeader.id = 'bot-header';
  const calls = { spaceEmpty: 0, sessionEmpty: 0 };
  const state = { botMode: 'all', view: 'chat', bots: [], activeId: null };
  const ctx = vm.createContext({
    document,
    state,
    botNameEdit: null,
    moreMenuOpen: false,
    recentProjectsMenuOpen: false,
    setRecentProjectsMenu() {},
    $: sel => (sel === '#bot-header' ? botHeader : null),
    activeBot: () => null,
    captureSpaceModePicker: () => null,
    captureRecentProjectsMenu: () => null,
    captureMoreMenu: () => null,
    setMoreMenu() {},
    renderSpaceModeEmptyHeader() { calls.spaceEmpty += 1; botHeader.innerHTML = 'SPACE_EMPTY_HEADER'; },
    renderSessionModeEmptyHeader() { calls.sessionEmpty += 1; botHeader.innerHTML = 'SESSION_EMPTY_HEADER'; },
  });
  vm.runInContext(productionFunction(index, 'renderHeader'), ctx);

  // 1. all mode + Session view -> Session empty header (never Space mode!)
  document.body.dataset.ouwView = 'projects';
  ctx.renderHeader();
  assert.equal(calls.spaceEmpty, 0);
  assert.equal(calls.sessionEmpty, 1);
  assert.equal(botHeader.innerHTML, 'SESSION_EMPTY_HEADER');

  // 2. all mode + Bot view -> clears #bot-header
  document.body.dataset.ouwView = 'bots';
  ctx.renderHeader();
  assert.equal(calls.spaceEmpty, 0);
  assert.equal(calls.sessionEmpty, 1);
  assert.equal(botHeader.innerHTML, '');

  // 3. space mode -> Space empty header
  state.botMode = 'space';
  document.body.dataset.ouwView = 'projects';
  ctx.renderHeader();
  assert.equal(calls.spaceEmpty, 1);
  assert.equal(botHeader.innerHTML, 'SPACE_EMPTY_HEADER');
});

test('R1 Iter 4 Medium: reopening cached live FileRef without revision after closeWorkspacePage() or goBack() reconciles revision while historical FileRef stays pinned', async t => {
  const { UnifiedFileService } = require('../src/unified-file-service');
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-r1-reopen-fileref-')));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'artifact.md'), 'v1_initial_artifact\n');

  const svc = new UnifiedFileService({
    dir: path.join(tmpDir, 'svc'),
    authorizeRoot: (spaceId, rootId) => ({ id: rootId, spaceId, hostId: 'local', path: repoDir, revision: 1, status: 'online' }),
    watch: false,
    rescanIntervalMs: 60000,
  });
  await svc.ready();
  t.after(() => svc.close());
  await svc.startIndex({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  const treeRes = await svc.tree({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  const fileItem = treeRes.items.find(file => file.relativePath === 'artifact.md');
  assert.ok(fileItem);

  const f = perspectiveRightPaneFixture({ sessionTab: 'knowledge' });
  let resolveCalls = 0;
  const previewCalls = [];
  f.context.bridge.unifiedWorkspaceResolveFile = async req => {
    resolveCalls += 1;
    const resolved = await svc.resolve({ spaceId: req.spaceId, rootId: req.rootId, fileId: req.fileId, scopeRevision: req.scopeRevision });
    return { ok: true, spaceId: req.spaceId, scopeRevision: 1, ...resolved };
  };
  f.context.bridge.unifiedWorkspacePreview = async req => {
    previewCalls.push(req);
    const preview = await svc.preview({ spaceId: req.spaceId, rootId: req.rootId, fileId: req.fileId, expectedRevision: req.expectedRevision, scopeRevision: req.scopeRevision });
    return { ok: true, spaceId: req.spaceId, scopeRevision: 1, file: preview };
  };
  f.context.bridge.unifiedWorkspaceDetail = async req => {
    if (req.ref && req.ref.type === 'FileRef') {
      const resolved = await svc.resolve({ spaceId: req.spaceId, rootId: req.ref.rootId || 'root-1', fileId: req.ref.id, scopeRevision: req.scopeRevision });
      return {
        ok: true,
        spaceId: req.spaceId,
        scopeRevision: 1,
        entity: { type: 'FileRef', id: req.ref.id, rootId: req.ref.rootId || 'root-1' },
        fileLocation: { ...resolved, identityVerified: true },
        relations: [],
        activities: [],
        runs: [],
        contextSnapshots: [],
      };
    }
    return { ok: true, spaceId: req.spaceId, scopeRevision: 1, entity: { type: req.ref.type, id: req.ref.id, title: 'Session t-1' }, runs: [], threads: [], relations: [], activities: [], contextSnapshots: [] };
  };
  f.context.handleFileWorkspaceEvent = () => 'changed';
  f.context.invalidateWorktreeChangesForRoot = () => {};
  f.context.refreshContextOrigin = () => {};
  f.context.syncBotAssociations = () => {};
  f.context.refresh = () => {};
  f.context.clearFileParticipation = () => {};
  f.context.syncFileParticipation = () => {};
  f.context.applySessionLocator = () => {};
  f.context.experimentEnabled = () => false;
  f.context.renderFilePage = page => {
    const file = page.file || {};
    const result = file.result || {};
    const text = result.text || file.text || file.historicalText || '';
    const pre = f.document.createElement('pre');
    pre.textContent = (file.historicalChanged ? 'HISTORICAL_CHANGED:' : '') + text;
    page.body.appendChild(pre);
  };
  f.context.renderEntityPage = () => {};
  f.context.renderCodexHistoryPage = () => {};
  f.context.renderProjectRelationships = () => {};
  f.context.rememberThreadFocus = () => {};
  f.context.restoreThreadFocus = () => {};
  f.context.rememberReceiptFocus = () => {};
  f.context.restoreReceiptFocus = () => {};
  f.context.rememberThreadSubviewScroll = () => {};
  f.context.restoreThreadSubviewScroll = () => {};
  f.context.rememberPageScroll = () => {};
  f.context.restorePageScroll = () => {};
  f.context.loadThreadTaskDetail = () => Promise.resolve();
  f.context.warmThreadFor = () => {};
  f.context.renderContext = () => {};
  f.context.contextPage = () => null;
  f.context.hydrateComposer = () => {};
  f.context.setSwitcherState = () => {};
  f.context.syncExperimentAssociations = () => {};
  f.context.resetBotAssociationsOnExit = () => {};
  f.context.renderSidebar = () => {};
  f.context.composerInputRevision = 0;
  f.context.composerState = { threadId: '', drafts: new Map() };
  f.context.composerDraftRevisions = new Map();
  f.context.composerPersistedRevisions = new Map();
  f.context.lastSessionRefBySpace = new Map();
  f.context.snapshot = { threads: [{ id: 't-1', title: 'Session t-1', kind: 'task' }] };
  f.context.getCurrentScope = () => ({ spaceId: 'personal', scopeRevision: 1 });
  vm.runInContext(functions(unified, [
    'openEntity', 'getPage', 'loadFilePage', 'refreshLiveFilePage', 'loadFileReference',
    'loadFilePreview', 'loadDetail', 'silentRefreshPage', 'renderPage', 'goBack',
    'closeWorkspacePage', 'markSuspendedSessionPagesDirty', 'handleWorkspaceEvent', 'setView',
  ]), f.context);

  const liveRef = { type: 'FileRef', id: String(fileItem.fileId), rootId: 'root-1' };

  // (a) openEntity(FileRef) -> closeWorkspacePage() -> disk edit (startIndex + source:'files') -> openEntity(FileRef)
  f.context.openEntity(liveRef);
  await new Promise(resolve => setTimeout(resolve, 40));
  const filePage = f.context.pageCache.get('FileRef:' + fileItem.fileId);
  assert.ok(filePage);
  assert.equal(filePage.error, '');
  assert.match(filePage.body.textContent, /v1_initial_artifact/);
  assert.equal(filePage.ref.revision, fileItem.revision);

  f.context.closeWorkspacePage();
  fs.writeFileSync(path.join(repoDir, 'artifact.md'), 'v2_after_close_and_disk_edit\n');
  await svc.startIndex({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'files', fileEvent: { rootId: 'root-1', type: 'dirty', changed: true } });

  f.context.openEntity({ type: 'FileRef', id: String(fileItem.fileId), rootId: 'root-1' });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(filePage.error, '', 'reopening cached FileRef after closeWorkspacePage() must not fail with FILE_REVISION_CHANGED');
  assert.match(filePage.body.textContent, /v2_after_close_and_disk_edit/);

  // (b) openEntity(Thread) -> openEntity(FileRef) -> goBack() -> disk edit -> openEntity(FileRef)
  f.context.openEntity({ type: 'Thread', id: 't-1' });
  await new Promise(resolve => setTimeout(resolve, 30));
  f.context.openEntity({ type: 'FileRef', id: String(fileItem.fileId), rootId: 'root-1' });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.match(filePage.body.textContent, /v2_after_close_and_disk_edit/);

  f.context.goBack();
  assert.equal(f.context.currentPageKey, 'Thread:t-1');
  fs.writeFileSync(path.join(repoDir, 'artifact.md'), 'v3_after_goback_and_disk_edit\n');
  await svc.startIndex({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  f.context.handleWorkspaceEvent({ spaceId: 'personal', source: 'files', fileEvent: { rootId: 'root-1', type: 'dirty', changed: true } });

  f.context.openEntity({ type: 'FileRef', id: String(fileItem.fileId), rootId: 'root-1' });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(filePage.error, '', 'reopening cached FileRef after goBack() must not fail with FILE_REVISION_CHANGED');
  assert.match(filePage.body.textContent, /v3_after_goback_and_disk_edit/);

  // (c) Historical snapshot FileRef (sourceRevision !== undefined) & explicit pinned revision retain pinned behavior
  const resolvesBeforePinned = resolveCalls;
  const pinnedPage = f.context.getPage({
    type: 'FileRef',
    id: 'hist-file-1',
    rootId: 'root-1',
    revision: fileItem.revision,
    sourceRevision: fileItem.revision,
    historicalText: 'pinned_historical_excerpt',
  });
  assert.equal(pinnedPage.ref.sourceRevision, fileItem.revision);
  assert.equal(pinnedPage.ref.historicalText, 'pinned_historical_excerpt');
  // Re-calling openEntity on historical FileRef must NOT clear sourceRevision/historicalText or call refreshLiveFilePage
  f.context.openEntity({
    type: 'FileRef',
    id: 'hist-file-1',
    rootId: 'root-1',
    sourceRevision: fileItem.revision,
    historicalText: 'pinned_historical_excerpt',
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(resolveCalls, resolvesBeforePinned, 'historical snapshot FileRef must not call refreshLiveFilePage');
  assert.equal(pinnedPage.ref.sourceRevision, fileItem.revision);

  // Explicit caller-supplied revision (stale expectedRevision) must still be honored by loadFilePage -> FILE_REVISION_CHANGED
  f.context.openEntity({
    type: 'FileRef',
    id: String(fileItem.fileId),
    rootId: 'root-1',
    revision: fileItem.revision,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.match(filePage.error, /FILE_REVISION_CHANGED/);

  // (d) closeWorkspacePage() and syncRightPane() in Bot mode preserve 'files' mode even if workspacePerspectiveExperiment is true
  f.context.view = 'bots';
  f.context.rightPaneVisibleState = true;
  f.context.rightPaneActiveTabState = 'files';
  f.mount.dataset.mode = 'experiment';
  f.context.experimentEnabled = () => true;
  f.context.closeWorkspacePage();
  assert.equal(f.mount.dataset.mode, 'files', 'syncRightPane via closeWorkspacePage must keep Bot mode files tab instead of falling back to sessions/experiment');
});

test('R1 Iter 6 Medium: switching between historical snapshot FileRef and live or pinned FileRef on same fileId avoids pageCache collision', async t => {
  const { UnifiedFileService } = require('../src/unified-file-service');
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-r1-hist-live-fileref-')));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'shared.md'), 'v1_initial_content\n');

  const svc = new UnifiedFileService({
    dir: path.join(tmpDir, 'svc'),
    authorizeRoot: (spaceId, rootId) => ({ id: rootId, spaceId, hostId: 'local', path: repoDir, revision: 1, status: 'online' }),
    watch: false,
    rescanIntervalMs: 60000,
  });
  await svc.ready();
  t.after(() => svc.close());
  await svc.startIndex({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  const tree1 = await svc.tree({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  const fileItem = tree1.items.find(file => file.relativePath === 'shared.md');
  assert.ok(fileItem);
  const fileId = String(fileItem.fileId);
  const rev1 = fileItem.revision;

  const f = perspectiveRightPaneFixture({ sessionTab: 'files' });
  let failDetailOnce = false;
  f.context.bridge.unifiedWorkspaceResolveFile = async req => {
    const resolved = await svc.resolve({ spaceId: req.spaceId, rootId: req.rootId, fileId: req.fileId, scopeRevision: req.scopeRevision });
    return { ok: true, spaceId: req.spaceId, scopeRevision: 1, ...resolved };
  };
  f.context.bridge.unifiedWorkspacePreview = async req => {
    const preview = await svc.preview({ spaceId: req.spaceId, rootId: req.rootId, fileId: req.fileId, expectedRevision: req.expectedRevision, scopeRevision: req.scopeRevision });
    return { ok: true, spaceId: req.spaceId, scopeRevision: 1, file: preview };
  };
  f.context.bridge.unifiedWorkspaceDetail = async req => {
    if (req.ref && req.ref.type === 'FileRef') {
      if (failDetailOnce) {
        failDetailOnce = false;
        throw new Error('TRANSIENT_DETAIL_ERROR');
      }
      const resolved = await svc.resolve({ spaceId: req.spaceId, rootId: req.ref.rootId || 'root-1', fileId: req.ref.id, scopeRevision: req.scopeRevision });
      return {
        ok: true,
        spaceId: req.spaceId,
        scopeRevision: 1,
        entity: { type: 'FileRef', id: req.ref.id, rootId: req.ref.rootId || 'root-1' },
        fileLocation: { ...resolved, identityVerified: true },
        relations: [],
        activities: [],
        runs: [],
        contextSnapshots: [],
      };
    }
    return { ok: true, spaceId: req.spaceId, scopeRevision: 1, entity: { type: req.ref.type, id: req.ref.id, title: 'Session t-1' }, runs: [], threads: [], relations: [], activities: [], contextSnapshots: [] };
  };
  f.context.handleFileWorkspaceEvent = () => 'changed';
  f.context.invalidateWorktreeChangesForRoot = () => {};
  f.context.refreshContextOrigin = () => {};
  f.context.syncBotAssociations = () => {};
  f.context.refresh = () => {};
  f.context.clearFileParticipation = () => {};
  f.context.syncFileParticipation = () => {};
  f.context.applySessionLocator = () => {};
  f.context.experimentEnabled = () => false;
  f.context.renderFilePage = page => {
    const file = page.file || {};
    const result = file.result || {};
    const hasPreview = typeof result.text === 'string' || typeof result.content === 'string' || typeof result.body === 'string';
    const pre = f.document.createElement('pre');
    if (!hasPreview && file.historicalChanged) {
      pre.textContent = 'HISTORICAL_CHANGED:' + (file.historicalText || page.ref.historicalText || '');
    } else {
      pre.textContent = (file.historicalChanged ? 'STALE_FLAG:' : '') + (result.text || file.text || '');
    }
    page.body.appendChild(pre);
  };
  f.context.renderEntityPage = () => {};
  f.context.renderCodexHistoryPage = () => {};
  f.context.renderProjectRelationships = () => {};
  f.context.rememberThreadFocus = () => {};
  f.context.restoreThreadFocus = () => {};
  f.context.rememberReceiptFocus = () => {};
  f.context.restoreReceiptFocus = () => {};
  f.context.rememberThreadSubviewScroll = () => {};
  f.context.restoreThreadSubviewScroll = () => {};
  f.context.rememberPageScroll = () => {};
  f.context.restorePageScroll = () => {};
  f.context.loadThreadTaskDetail = () => Promise.resolve();
  f.context.warmThreadFor = () => {};
  f.context.renderContext = () => {};
  f.context.contextPage = () => null;
  f.context.hydrateComposer = () => {};
  f.context.setSwitcherState = () => {};
  f.context.syncExperimentAssociations = () => {};
  f.context.resetBotAssociationsOnExit = () => {};
  f.context.renderSidebar = () => {};
  f.context.composerInputRevision = 0;
  f.context.composerState = { threadId: '', drafts: new Map() };
  f.context.composerDraftRevisions = new Map();
  f.context.composerPersistedRevisions = new Map();
  f.context.lastSessionRefBySpace = new Map();
  f.context.snapshot = { threads: [{ id: 't-1', title: 'Session t-1', kind: 'task' }] };
  f.context.getCurrentScope = () => ({ spaceId: 'personal', scopeRevision: 1 });
  vm.runInContext(functions(unified, [
    'openEntity', 'getPage', 'loadFilePage', 'refreshLiveFilePage', 'loadFileReference',
    'loadFilePreview', 'loadDetail', 'silentRefreshPage', 'renderPage', 'goBack',
    'closeWorkspacePage', 'markSuspendedSessionPagesDirty', 'handleWorkspaceEvent', 'setView',
  ]), f.context);

  // (a1) Fresh Historical -> disk edit -> Live on same fileId
  f.context.openEntity({ type: 'Thread', id: 't-1' });
  await new Promise(resolve => setTimeout(resolve, 30));
  f.context.openEntity({
    type: 'FileRef',
    id: fileId,
    rootId: 'root-1',
    sourceRevision: rev1,
    sourceRange: { startLine: 1, endLine: 1 },
    historicalText: 'v1_initial_excerpt',
    historicalTruncated: true,
    line: 1,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  const filePage = f.context.pageCache.get('FileRef:' + fileId);
  assert.ok(filePage);
  assert.equal(filePage.error, '');
  assert.equal(filePage.ref.revision, undefined, 'historical loadFileReference must not stamp live revision onto historical page.ref');
  assert.match(filePage.body.textContent, /v1_initial_content/);

  f.context.goBack();
  fs.writeFileSync(path.join(repoDir, 'shared.md'), 'v2_live_after_hist\n');
  await svc.startIndex({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  const rev2 = (await svc.resolve({ spaceId: 'personal', rootId: 'root-1', fileId, scopeRevision: 1 })).revision;
  assert.notEqual(rev2, rev1);

  f.context.openEntity({ type: 'FileRef', id: fileId, rootId: 'root-1' });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(filePage.error, '', 'Historical -> disk edit -> Live must not fail with FILE_REVISION_CHANGED');
  assert.match(filePage.body.textContent, /v2_live_after_hist/);
  assert.equal(filePage.ref.sourceRevision, undefined);
  assert.equal(filePage.ref.sourceRange, undefined);
  assert.equal(filePage.ref.historicalText, undefined);
  assert.equal(filePage.ref.historicalTruncated, undefined);
  assert.equal(filePage.ref.line, undefined);
  assert.notEqual(filePage.file && filePage.file.historicalChanged, true);

  // (a2) Already-stale Historical -> Live on same fileId
  f.context.goBack();
  fs.writeFileSync(path.join(repoDir, 'shared.md'), 'v3_already_stale_before_hist\n');
  await svc.startIndex({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  const rev3 = (await svc.resolve({ spaceId: 'personal', rootId: 'root-1', fileId, scopeRevision: 1 })).revision;

  f.context.openEntity({
    type: 'FileRef',
    id: fileId,
    rootId: 'root-1',
    sourceRevision: rev1,
    historicalText: 'v1_stale_excerpt',
    historicalTruncated: false,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(filePage.error, '');
  assert.equal(filePage.file && filePage.file.historicalChanged, true);
  assert.match(filePage.body.textContent, /HISTORICAL_CHANGED:v1_stale_excerpt/);

  f.context.goBack();
  f.context.openEntity({ type: 'FileRef', id: fileId, rootId: 'root-1' });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(filePage.error, '');
  assert.notEqual(filePage.file && filePage.file.historicalChanged, true);
  assert.doesNotMatch(filePage.body.textContent, /HISTORICAL_CHANGED|STALE_FLAG/);
  assert.match(filePage.body.textContent, /v3_already_stale_before_hist/);

  // (b) Live -> disk edit -> Historical on same fileId (and Retry recovery)
  f.context.goBack();
  fs.writeFileSync(path.join(repoDir, 'shared.md'), 'v4_after_live_before_hist\n');
  await svc.startIndex({ spaceId: 'personal', rootId: 'root-1', scopeRevision: 1 });
  const rev4 = (await svc.resolve({ spaceId: 'personal', rootId: 'root-1', fileId, scopeRevision: 1 })).revision;

  failDetailOnce = true;
  f.context.openEntity({
    type: 'FileRef',
    id: fileId,
    rootId: 'root-1',
    sourceRevision: rev3,
    historicalText: 'v3_historical_citation',
    historicalTruncated: false,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.match(filePage.error, /TRANSIENT_DETAIL_ERROR/);
  const retryBtn = filePage.body.querySelector('.ouw-inline-action');
  assert.ok(retryBtn, 'expected Retry button on transient error');
  retryBtn.events.click[0]();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(filePage.error, '', 'Retry on historical FileRef must recover cleanly');
  assert.equal(filePage.file && filePage.file.historicalChanged, true);
  assert.match(filePage.body.textContent, /HISTORICAL_CHANGED:v3_historical_citation/);

  // (c) Historical -> explicit pinned revision clears historical fields and honors pinned revision
  f.context.goBack();
  f.context.openEntity({
    type: 'FileRef',
    id: fileId,
    rootId: 'root-1',
    revision: rev4,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(filePage.error, '');
  assert.equal(filePage.ref.sourceRevision, undefined);
  assert.equal(filePage.ref.historicalText, undefined);
  assert.notEqual(filePage.file && filePage.file.historicalChanged, true);
  assert.match(filePage.body.textContent, /v4_after_live_before_hist/);

  f.context.goBack();
  f.context.openEntity({
    type: 'FileRef',
    id: fileId,
    rootId: 'root-1',
    revision: rev3,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.match(filePage.error, /FILE_REVISION_CHANGED/, 'stale explicit pinned revision must fail with FILE_REVISION_CHANGED');
  assert.equal(filePage.ref.sourceRevision, undefined);
});

test('Session & Perspective fix 1: setSwitcherState always hides top .ouw-switcher while #btn-workspace-perspective shows whenever dual perspectives exist', () => {
  const document = documentPort();
  const patchDomNode = node => {
    node.toggleAttribute = (name, force) => {
      const has = force === undefined ? node.getAttribute(name) === null : Boolean(force);
      if (has) node.setAttribute(name, '');
      else node.removeAttribute(name);
      if (name === 'hidden') node.hidden = has;
      return has;
    };
    return node;
  };
  const origCreate = document.createElement.bind(document);
  document.createElement = tag => patchDomNode(origCreate(tag));
  const perspectiveBtn = document.createElement('button');
  perspectiveBtn.id = 'btn-workspace-perspective';
  perspectiveBtn.setAttribute('id', 'btn-workspace-perspective');
  const iconBots = document.createElement('span');
  iconBots.dataset.perspectiveIcon = 'bots';
  iconBots.setAttribute('data-perspective-icon', 'bots');
  const iconProjects = document.createElement('span');
  iconProjects.dataset.perspectiveIcon = 'projects';
  iconProjects.setAttribute('data-perspective-icon', 'projects');
  perspectiveBtn.append(iconBots, iconProjects);
  const switcherMount = document.createElement('div');
  const navigationMount = document.createElement('div');
  const listMount = document.createElement('div');
  navigationMount.append(switcherMount, listMount);
  document.body.append(perspectiveBtn, navigationMount);
  document.querySelector = sel => sel === '#btn-workspace-perspective' ? perspectiveBtn : document.body.querySelector(sel);

  const prefsState = { sidebarViews: ['bots', 'projects'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'focused', workspacePerspectiveExperiment: false };
  const viewed = [];
  const ctx = vm.createContext({
    document,
    navigator: { platform: 'MacIntel' },
    VIEWS: ['bots', 'projects'],
    viewLabels: { bots: ['Bot', 'Bot'], projects: ['Session', 'Session'] },
    view: 'bots',
    legacyHop: false,
    navigationMount,
    switcherMount,
    listMount,
    switcherMarkupKey: '',
    experimentButtonBound: false,
    getSidebarPreferences: () => prefsState,
    tr: (zh, en) => en || zh,
    captureLegacyComposerSelection() {},
    setView(next) { viewed.push(next); ctx.view = next; ctx.setSwitcherState(); },
  });
  vm.runInContext(functions(unified, [
    'el', 'button', 'experimentEnabled', 'focusedNavigation', 'sidebarViews', 'sidebarSwitchStyle',
    'canTogglePerspectives', 'experimentNextView', 'experimentViewLabels', 'syncExperimentButton', 'setSwitcherState',
  ]), ctx);

  // Focused mode without experiment still hides top switcher bar and shows rail perspective toggle
  ctx.setSwitcherState();
  assert.equal(switcherMount.hidden, true, 'top .ouw-switcher bar must remain hidden in focused mode');
  assert.equal(perspectiveBtn.hidden, false, '#btn-workspace-perspective must remain visible without experiment flag');
  assert.equal(iconBots.hidden, false);
  assert.equal(iconProjects.hidden, true);
  perspectiveBtn.events.click[0]();
  assert.deepEqual(viewed, ['projects']);
  assert.equal(perspectiveBtn.dataset.perspective, 'projects');
  assert.equal(iconBots.hidden, true);
  assert.equal(iconProjects.hidden, false);

  // Views mode with both perspectives keeps top bar hidden and rail button visible
  prefsState.sidebarNavigationMode = 'views';
  ctx.setSwitcherState();
  assert.equal(switcherMount.hidden, true, 'top .ouw-switcher bar must remain hidden in views mode');
  assert.equal(perspectiveBtn.hidden, false, '#btn-workspace-perspective must stay visible in views mode with both perspectives');

  // Explicitly disabling Session view in views mode (without experiment) hides rail toggle
  prefsState.sidebarViews = ['bots'];
  ctx.setSwitcherState();
  assert.equal(perspectiveBtn.hidden, true, 'rail toggle hides only when user explicitly leaves single view in views mode');
});

test('Session & Perspective fix 2: loadExperimentNativeTaskSessions progressively loads one preview per source without dropping main Codex or newest sessions', async () => {
  const sources = Array.from({ length: 6 }, (_, i) => ({
    id: 'damaged-' + i, label: 'Codex · damaged ' + i, sourceType: 'codex', capabilities: { browse: true }
  }));
  for (let i = 1; i <= 17; i++) {
    sources.push({
      id: `codex-account-${i}`,
      label: `Codex · account-${i}`,
      sourceType: 'codex',
      status: 'available',
      capabilities: { browse: true },
    });
  }
  sources.push(
    { id: 'claude-main', label: 'Claude Code', sourceType: 'claude', status: 'available', capabilities: { browse: true } },
    { id: 'kimi-main', label: 'Kimi Code', sourceType: 'kimi', status: 'available', capabilities: { browse: true } },
    { id: 'codex-primary', label: 'Codex', sourceType: 'codex', status: 'available', capabilities: { browse: true } },
  );

  const projectsBySource = new Map();
  const threadsByKey = new Map();
  for (let i = 1; i <= 17; i++) {
    const sid = `codex-account-${i}`;
    projectsBySource.set(sid, { projects: [{ id: `p-${i}`, name: `Proj ${i}`, threadCount: 8, updatedAt: 1000 + i }], unassigned: { threadCount: 0 } });
    threadsByKey.set(`${sid}:p-${i}`, Array.from({ length: 8 }, (_, k) => ({
      id: `${sid}-th-${k}`,
      title: `Secondary ${i}-${k}`,
      updatedAt: 1000 + i * 10 + k,
    })));
  }
  projectsBySource.set('claude-main', { projects: [{ id: 'cp1', name: 'Claude Repo', threadCount: 2, updatedAt: 9000 }], unassigned: { threadCount: 0 } });
  threadsByKey.set('claude-main:cp1', [{ id: 'cl-1', title: 'Claude Recent Fix', updatedAt: 9000 }]);
  projectsBySource.set('kimi-main', { projects: [{ id: 'kp1', name: 'Kimi Repo', threadCount: 2, updatedAt: 9100 }], unassigned: { threadCount: 0 } });
  threadsByKey.set('kimi-main:kp1', [{ id: 'km-1', title: 'Kimi Recent Plan', updatedAt: 9100 }]);
  // Main ~/.codex home has 6 projects; the newest project was previously skipped beyond slice(0,4)
  projectsBySource.set('codex-primary', {
    projects: [
      { id: 'main-old-1', name: 'Old 1', threadCount: 2, updatedAt: 500 },
      { id: 'main-old-2', name: 'Old 2', threadCount: 2, updatedAt: 600 },
      { id: 'main-old-3', name: 'Old 3', threadCount: 2, updatedAt: 700 },
      { id: 'main-old-4', name: 'Old 4', threadCount: 2, updatedAt: 800 },
      { id: 'main-new-5', name: 'Newest Main Repo', threadCount: 3, updatedAt: 9999 },
    ],
    unassigned: { threadCount: 4 },
  });
  for (const pid of ['main-old-1', 'main-old-2', 'main-old-3', 'main-old-4']) {
    threadsByKey.set(`codex-primary:${pid}`, [{ id: `${pid}-th`, title: `Old ${pid}`, updatedAt: 750 }]);
  }
  threadsByKey.set('codex-primary:main-new-5', [{ id: 'main-hot-1', title: 'Primary Codex Headliner', updatedAt: 9999 }]);
  threadsByKey.set('codex-primary:unassigned', [{ id: 'main-unassigned-1', title: 'Primary Codex Unassigned Recent', updatedAt: 9950 }]);

  const { sessionPreview } = require('../src/history-session-preview');
  let scopeRevision = 1;
  let sidebarRenders = 0;
  let releaseKimi, signalKimiStarted;
  let kimiGate = new Promise(resolve => { releaseKimi = resolve; });
  let kimiStarted = new Promise(resolve => { signalKimiStarted = resolve; });
  const calls = [];
  const currentScope = () => ({ spaceId: 'personal', scopeRevision });
  const ctx = vm.createContext({
    Promise, Set, Map, Array, Object, String, Number, Math, Intl,
    stopped: false,
    view: 'projects',
    currentPageKey: '',
    sessionEmptyNode: null,
    experimentNativeState: { scopeKey: '', epoch: 0, loading: false, loaded: false, error: '', sources: [], items: [], total: 0, partial: false, warnings: [] },
    getCurrentScope: currentScope,
    snapshot: { preferences: { codexHistoryEnabled: true, agentHistoryEnabled: true } },
    codexHistoryPreferenceBusy: false,
    codexHistoryConnectionBusy: false,
    tr: (zh, en) => en || zh,
    renderSidebar() { sidebarRenders += 1; },
    bridge: {
      async unifiedWorkspaceAgentHistory(req) {
        calls.push(req);
        const envelope = { ok: true, spaceId: req.spaceId, scopeRevision: req.scopeRevision };
        if (req.action === 'previewSources') return { ...envelope, sources };
        if (req.action === 'sessionPreview') {
          const source = sources.find(item => item.id === req.sourceId);
          if (source.id.startsWith('damaged-')) throw new Error('Damaged catalog');
          if (source.id === 'kimi-main' && req.scopeRevision === 1) {
            signalKimiStarted();
            await kimiGate;
          }
          const projects = projectsBySource.get(source.id).projects;
          const threads = [...projects.map(project => project.id), null].flatMap(projectId =>
            (threadsByKey.get(source.id + ':' + (projectId ?? 'unassigned')) || []).map(thread => ({
              ...thread, sourceId: source.id, projectId
            }))
          ).sort((left, right) => right.updatedAt - left.updatedAt);
          return { ...envelope, ...sessionPreview({ source, projects, threads, warnings: [] }, thread => thread) };
        }
        throw new Error('Unexpected action ' + req.action);
      },
    },
  });
  vm.runInContext(functions(unified, [
    'sameScope', 'validResponse', 'prefs', 'codexScopeKey', 'codexHistoryEnabled', 'nativeHistoryInSessionList',
    'experimentNativeStateForScope', 'experimentNativeRead', 'nativeSourcePriorityScore',
    'runNativeTaskPool', 'botTimestamp', 'codexCompositeId', 'stripErrorEnvelope', 'isEnvelopeWrapped',
    'isRawErrorCodeToken', 'extractRawErrorTokens', 'hasRawErrorCodeLeak',
    'mapErrorTextToken', 'messageForError', 'loadExperimentNativeTaskSessions',
  ]), ctx);
  ctx.SAFE_PROSE_ACRONYMS = new Set();
  ctx.HUMAN_ERROR_BY_CODE = Object.create(null);

  const load = ctx.loadExperimentNativeTaskSessions(currentScope(), false);
  await kimiStarted;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.experimentNativeState.loading, true, 'Kimi remains pending');
  assert(ctx.experimentNativeState.items.some(item => item.thread.id === 'main-hot-1'), 'Codex is visible before Kimi completes');
  assert(!ctx.experimentNativeState.items.some(item => item.thread.id === 'km-1'));
  assert(sidebarRenders > 0, 'A fast source repaints the visible list before the last source replies');
  releaseKimi();
  assert.equal(await load, true);
  assert.equal(ctx.experimentNativeState.loaded, true);
  assert.equal(ctx.experimentNativeState.sources[0].id, 'codex-primary', 'Primary Codex home must be prioritized first');
  const loadedIds = ctx.experimentNativeState.items.map(item => item.thread.id);
  assert.equal(loadedIds[0], 'main-hot-1', 'Newest primary Codex project thread must be #1');
  assert(loadedIds.includes('main-unassigned-1'), 'Primary Codex unassigned recent thread must be included');
  assert(loadedIds.includes('cl-1'), 'Claude Code source beyond index 8 must not be dropped');
  assert(loadedIds.includes('km-1'), 'Kimi Code source beyond index 8 must not be dropped');
  assert(ctx.experimentNativeState.warnings.includes('NATIVE_TASK_SOURCE_PARTIAL'), 'Damaged candidates are reported');
  assert.equal(loadedIds.length, 120, 'The global preview limit still applies');
  const perSource = new Map();
  for (const item of ctx.experimentNativeState.items) {
    perSource.set(item.source.id, (perSource.get(item.source.id) || 0) + 1);
  }
  for (let i = 1; i <= 17; i++) assert(perSource.get('codex-account-' + i) >= 6);
  assert.deepEqual(calls.map(call => call.action).sort(), ['previewSources', ...sources.map(() => 'sessionPreview')].sort());
  assert.equal(new Set(calls.slice(1).map(call => call.sourceId)).size, sources.length);
  assert.equal(await ctx.loadExperimentNativeTaskSessions(currentScope(), false), false);
  assert.equal(calls.length, sources.length + 1, 'Rendering in the same scope must reuse the loaded preview');

  kimiGate = new Promise(resolve => { releaseKimi = resolve; });
  kimiStarted = new Promise(resolve => { signalKimiStarted = resolve; });
  const refresh = ctx.loadExperimentNativeTaskSessions(currentScope(), true);
  await kimiStarted;
  assert(ctx.experimentNativeState.items.some(item => item.thread.id === 'km-1'), 'A refresh retains existing rows while that source is pending');
  scopeRevision++;
  const nextState = ctx.experimentNativeStateForScope(currentScope());
  const before = sidebarRenders;
  releaseKimi();
  assert.equal(await refresh, false);
  assert.equal(ctx.experimentNativeState, nextState);
  assert.equal(ctx.experimentNativeState.items.length, 0, 'A stale source reply cannot repopulate another scope');
  assert.equal(sidebarRenders, before);
});

test('saving first-start and history visibility preferences retires stale workspace reads', async () => {
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const current = { ...scope, ok: true, revision: 5, preferences: { showNativeHistoryInSessionList: true } };
  const cached = { ...current, preferences: { ...current.preferences } };
  const pending = deferred();
  let reads = 0, refreshes = 0;
  let persisted = cached.preferences;
  const ctx = vm.createContext({
    snapshot: current,
    stopped: false,
    refreshEpoch: 0,
    workspaceStateCache: new Map([['vault', { result: cached }]]),
    workspaceStateRequests: new Map(),
    getCurrentScope: () => scope,
    detailScopeKey: () => 'vault',
    makeOperationId: () => 'preference-test',
    mergePreferences: patch => ({ ...current.preferences, ...patch }),
    refresh: () => { refreshes += 1; },
    bridge: {
      unifiedWorkspaceState: () => ++reads === 1 ? pending.promise
        : Promise.resolve({ ...current, preferences: persisted }),
      unifiedWorkspaceCommand: async ({ patch }) => {
        persisted = { ...persisted, ...patch };
        return { ...scope, ok: true };
      },
    },
  });
  vm.runInContext(functions(unified, ['sameScope', 'validResponse', 'savePreferences', 'readWorkspaceState']), ctx);

  assert.equal(await ctx.readWorkspaceState(scope), cached);
  const patch = { firstStartComplete: true, showNativeHistoryInSessionList: false };
  assert.equal(await ctx.savePreferences(patch, { render: false, optimistic: false }), true);
  pending.resolve({ ...cached, revision: 6 });
  await turn();
  assert.equal(refreshes, 0);
  assert.deepEqual(plain(ctx.snapshot.preferences), patch);
  assert.equal(ctx.workspaceStateCache.has('vault'), false);
  assert.deepEqual(plain((await ctx.readWorkspaceState(scope)).preferences), patch);
});

test('Session rows come first while discovery, creation, filters and history connect stay in session tools', () => {
  const document = documentPort();
  const patchDomNode = node => {
    node.insertBefore = (child, ref) => {
      const idx = node.children.indexOf(child);
      if (idx >= 0) node.children.splice(idx, 1);
      child.parentNode = node;
      const refIdx = ref ? node.children.indexOf(ref) : -1;
      if (refIdx >= 0) node.children.splice(refIdx, 0, child);
      else node.children.push(child);
      return child;
    };
    return node;
  };
  const origCreate = document.createElement.bind(document);
  document.createElement = tag => patchDomNode(origCreate(tag));

  const host = document.createElement('div');
  const tools = document.createElement('section');
  const sourcePicker = document.createElement('select');
  const pageHost = document.createElement('div');
  const pageHeader = document.createElement('header');
  const titleNode = document.createElement('h1');
  titleNode.dataset.ouwTitle = 'true';
  pageHeader.appendChild(titleNode);
  document.body.append(host, pageHost, pageHeader);

  const calls = { discovery: 0, newProj: 0, importedHistory: 0, codexThread: 0, connect: 0 };
  const prefsObj = { codexHistoryEnabled: true, agentHistoryEnabled: true };
  const ctx = vm.createContext({
    document,
    Set, Map, Array, Object, String, Number, Math, Intl, Promise,
    root: {},
    stopped: false,
    view: 'projects',
    taskSessionSort: 'agent',
    taskSessionSourceFilter: 'all',
    showArchivedNativeSessions: false,
    showAllProjectSessions: false,
    PROJECT_SESSION_PREVIEW_LIMIT: 5,
    listMount: host,
    collaborationOpen: false,
    collaborationProjectId: '',
    codexHistoryPreferenceBusy: false,
    codexHistoryConnectionBusy: false,
    pageCache: new Map(),
    pageHost,
    pageHeader,
    contentRoot: { hidden: false },
    composerHost: { hidden: true },
    sessionEmptyNode: null,
    currentPageKey: '',
    executorBrands: { codex: 'codex', dsh: 'dsh' },
    experimentNativeState: {
      scopeKey: 'personal:1',
      epoch: 1,
      loading: false,
      loaded: true,
      error: '',
      sources: [{ id: 'codex-1', label: 'Codex', status: 'available', sourceType: 'codex' }],
      items: [{
        source: { id: 'codex-1', label: 'Codex', sourceType: 'codex', status: 'available' },
        projectId: 'np1',
        streamLabel: 'Codex Proj',
        thread: { id: 'native-c1', title: 'Codex Native Session 1', updatedAt: 5000, status: 'active' },
      }],
      total: 1,
      partial: false,
      warnings: [],
    },
    snapshot: {
      projects: [],
      tasks: [],
      bots: [{ id: 'bot-1', name: 'Helper Bot', avatar: 'orbit', color: '#075bff' }],
      threads: [
        { id: 'th-1', title: 'Studio Session 1', kind: 'task', botRef: { type: 'BotInstanceRef', id: 'bot-1' }, updatedAt: 4000 },
        { id: 'th-kimi', title: 'Kimi session', kind: 'task', importedSession: { sourceRuntime: 'kimi' } },
      ],
      memoryProposals: [],
      botWaits: [],
      preferences: prefsObj,
    },
    bridge: { unifiedWorkspaceDevelopmentPanorama() {} },
    getCurrentScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    tr: (zh, en) => en || zh,
    safeName: item => (item && (item.name || item.title || item.id)) || '',
    botVisualProfile: b => b,
    botSpeakerAvatar: () => { const s = document.createElement('span'); s.className = 'avatar'; return s; },
    creatorAvatar: () => document.createElement('span'),
    openLocalDiscovery() { calls.discovery += 1; },
    openProjectRelationships() {},
    openCreateProjectForm() { calls.newProj += 1; },
    openCreateThreadForm() {},
    openImportedHistory() { calls.importedHistory += 1; },
    loadExperimentNativeTaskSessions() {},
    openCodexThread() { calls.codexThread += 1; },
    openEntity() {},
    setCodexHistoryEnabled() { calls.connect += 1; },
    closeSessionTools() {},
    updateSidebarCurrent() {},
    syncPageKindDataset() {},
    syncProjectThreadHeader() {},
    currentPage() { return null; },
    installLogoFallback() {},
    sessionSummaryFor: () => null,
    sessionSummaryText: () => '',
    threadPendingMemoryProposals: () => [],
    renderMemoryProposalPanel() {},
    renderBotWaitsPanel() {},
    threadRow(thread, _depth, avatar) {
      const wrap = document.createElement('div');
      const btn = document.createElement('button');
      btn.className = 'ouw-row ouw-thread-row';
      btn.appendChild(avatar || document.createElement('span'));
      const labels = document.createElement('span');
      labels.className = 'ouw-row-labels';
      btn.appendChild(labels);
      wrap.appendChild(btn);
      return wrap;
    },
  });
  vm.runInContext(functions(unified, [
    'el', 'button', 'normalizeRef', 'refKey', 'sectionHeading', 'emptyState', 'prefs', 'codexScopeKey', 'codexHistoryEnabled', 'nativeHistoryInSessionList',
    'experimentNativeStateForScope', 'codexCompositeId', 'taskForThread', 'threadTaskId', 'projectIdForThread',
    'botTimestamp', 'runtimeIdentity', 'sessionOriginIdentity', 'historySourceIdentity', 'historySourceIcon', 'historySpeakerAvatar',
    'codexSidebarSourceLabel', 'experimentThreadExecutor', 'experimentThreadRoleText', 'taskSessionAgent',
    'taskSessionNativeProject', 'taskSessionSourceBucket', 'appendTaskSessionMeta', 'experimentTaskThreadRow',
    'nativeSessionVisibility',
    'experimentNativeTaskThreadRow', 'appendProjectDiscoveryAction', 'appendProjectRelationshipsAction',
    'renderExperimentNativeStatus', 'renderExperimentTaskSessionsList', 'renderSessionEmptyState',
  ]), ctx);

  ctx.renderExperimentTaskSessionsList(host, tools, sourcePicker);
  assert.equal(host.children[0].dataset.ouwTaskSessionList, 'true', 'With zero local projects, populated session rows still come first');
  assert(tools.querySelector('[data-ouw-action="scan-local"]'), 'Session tools must include project discovery');
  assert(tools.querySelector('[data-ouw-new-project="true"]'), 'Session tools must include create project');
  assert(tools.querySelector('[data-ouw-action="project-relationships"]'), 'Session tools must include project relationships');
  assert(tools.querySelector('[data-ouw-new-task-thread="true"]'), 'Session tools must include new task session');
  assert.equal(host.querySelector('[data-ouw-action="scan-local"]'), null);
  assert(host.querySelector('[data-ouw-open-history-sources="true"]'), 'Native status footer must expose browse all history sources button');
  assert(host.querySelector('[data-ouw-refresh-native-sessions="true"]'), 'Native status footer must expose refresh native sessions button');

  assert.deepEqual(Array.from(sourcePicker.children, item => item.value), ['all', 'codex', 'studio', 'kimi']);
  sourcePicker.value = 'codex';
  sourcePicker.onchange();
  const studioRow = host.querySelector('[data-ouw-experiment-task-thread="th-1"]');
  const codexRow = host.querySelector('[data-ouw-experiment-native-task="native-c1"]');
  assert.equal(studioRow.hidden, true, 'Filtering to Codex must hide non-Codex Bot Studio rows');
  assert.equal(codexRow.hidden, false, 'Filtering to Codex must keep native Codex rows visible');
  const kimiRow = host.querySelector('[data-ouw-experiment-task-thread="th-kimi"]');
  assert.equal(kimiRow.hidden, true);
  sourcePicker.value = 'kimi';
  sourcePicker.onchange();
  assert.equal(codexRow.hidden, true);
  assert.equal(kimiRow.hidden, false);
  assert.equal(studioRow.hidden, true);

  ctx.renderSessionEmptyState();
  assert(pageHost.querySelector('[data-ouw-experiment-native-task="native-c1"]'), 'Session empty state quick picker must include native Codex threads');
  assert(pageHost.querySelector('[data-ouw-action="scan-local-empty"]'), 'Session empty state must expose Scan & discover projects action');

  prefsObj.showNativeHistoryInSessionList = false;
  host.replaceChildren();
  tools.replaceChildren();
  ctx.renderExperimentTaskSessionsList(host, tools, sourcePicker);
  ctx.renderSessionEmptyState();
  assert.equal(host.querySelector('[data-ouw-experiment-native-task="native-c1"]'), null);
  assert.equal(pageHost.querySelector('[data-ouw-experiment-native-task="native-c1"]'), null);
  assert.equal(ctx.codexHistoryEnabled(), true, 'Hiding native list rows preserves history browsing');

  // The history opt-in stays under Session tools even when the preference is off.
  prefsObj.codexHistoryEnabled = false;
  host.replaceChildren();
  tools.replaceChildren();
  ctx.renderExperimentTaskSessionsList(host, tools, sourcePicker);
  const connectBtn = tools.querySelector('[data-ouw-connect-agent-history="true"]');
  assert(connectBtn, 'When Codex history is opted out, Session tools must expose the connect button');
  assert.equal(host.querySelector('[data-ouw-connect-agent-history="true"]'), null);
  connectBtn.events.click[0]();
  assert.equal(calls.connect, 1);
});
