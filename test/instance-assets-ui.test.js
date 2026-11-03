'use strict';

// The workspace renderer is deliberately exercised with a controlled bridge.
// This keeps the test focused on the assets UI ticket, CAS payloads, and file
// draft preservation without starting Electron or touching a real user home.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const renderer = fs.readFileSync(path.join(__dirname, '../renderer/openbot-org-workspaces.js'), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

class Element {
  constructor(tag, document) { this.tagName = tag.toUpperCase(); this.ownerDocument = document; this.children = []; this.parentNode = null; this.dataset = {}; this.attributes = {}; this.listeners = {}; this.disabled = false; this.style = {}; this.value = ''; this.textContent = ''; this.id = ''; if (this.tagName === 'DETAILS') this.open = false; this.classList = { toggle() {}, add() {}, remove() {} }; }
  get isConnected() { return this === this.ownerDocument.body || !!(this.parentNode && this.parentNode.isConnected); }
  appendChild(child) { if (child.parentNode) child.parentNode.removeChild(child); this.children.push(child); child.parentNode = this; return child; }
  append(...children) { children.forEach(child => this.appendChild(child)); }
  removeChild(child) { const index = this.children.indexOf(child); if (index >= 0) this.children.splice(index, 1); child.parentNode = null; return child; }
  replaceChildren(...children) { this.children.forEach(child => { child.parentNode = null; }); this.children = []; this.append(...children); }
  insertBefore(child, target) { if (child.parentNode) child.parentNode.removeChild(child); const index = this.children.indexOf(target); this.children.splice(index < 0 ? this.children.length : index, 0, child); child.parentNode = this; }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  removeAttribute(key) { delete this.attributes[key]; }
  getAttribute(key) { return this.attributes[key] ?? null; }
  addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
  focus() { this.ownerDocument.activeElement = this; }
  getClientRects() { return this.isConnected ? [{}] : []; }
  setSelectionRange() {}
  matches(selector) {
    if (selector[0] === '#') return this.id === selector.slice(1);
    const data = /^\[data-([a-z-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (data) { const key = data[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase()); return Object.hasOwn(this.dataset, key) && (data[2] === undefined || this.dataset[key] === data[2]); }
    const attribute = /^(\w+)\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (attribute) return this.tagName.toLowerCase() === attribute[1].toLowerCase() && this.attributes[attribute[2]] !== undefined && (attribute[3] === undefined || this.attributes[attribute[2]] === attribute[3]);
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }
  querySelectorAll(selector) { const selectors = selector.split(',').map(value => value.trim()), found = []; const visit = node => node.children.forEach(child => { if (selectors.some(value => child.matches(value))) found.push(child); visit(child); }); visit(this); return found; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
function documentStub() { const document = { activeElement: null, addEventListener() {} }; document.createElement = tag => new Element(tag, document); document.body = document.createElement('body'); document.getElementById = id => document.body.querySelector('#' + id); return document; }
function fixture(options = {}) {
  const document = documentStub(), main = document.createElement('main'), status = document.createElement('p'); document.body.append(main, status);
  const calls = [], confirms = [], pendingWrite = options.pendingWrite || null;
  const longSkillDesc = options.longSkillDesc || 'long-skill-description-'.repeat(320);
  const catalog = { botId: 'bot_a', revision: 2, latestVersion: 2, releases: [
    { version: 1, digest: 'digest-1', revoked: false, knowledgeCount: 1, skillCount: 1 },
    { version: 2, digest: 'digest-2', revoked: false, knowledgeCount: 2, skillCount: 2 }
  ] };
  const bridge = {
    orgWorkspaceState() { return options.onState ? options.onState() : clone(options.navigationState || {}); },
    orgWorkspaceView(input) { return { ...input, messages: [], runs: [], memories: [] }; },
    orgWorkspaceAssets(input) {
      calls.push({ kind: 'assets', input: clone(input) });
      if (options.onAssets) { const result = options.onAssets(input, calls); if (result !== undefined) return result; }
      if (input.action === 'catalog') return { catalog, binding: { version: 1, disabledSkillIds: ['skill-old'], instanceRevision: 3 }, currentRelease: { version: 1, digest: 'digest-1', knowledge: [{ id: 'k1', title: 'K1', text: 'text' }], skills: [{ id: 'skill-old', name: 'Old', desc: longSkillDesc }] } };
      if (input.action === 'read') return { version: input.version, digest: 'digest-2', knowledge: [{ id: 'k1', title: 'K1', text: 'changed' }, { id: 'k2', title: 'K2', text: 'new' }], skills: [{ id: 'skill-old', name: 'Old', desc: '' }, { id: 'skill-new', name: 'New', desc: '' }] };
      if (options.postCommitReadback && ['bind', 'publish', 'withdraw'].includes(input.action)) return { ok: true, committed: true, readbackRequired: true };
      return { ok: true };
    },
    orgWorkspaceFiles(input) {
      calls.push({ kind: 'files', input: clone(input) });
      if (options.onFiles) { const result = options.onFiles(input, calls); if (result !== undefined) return result; }
      if (input.action === 'list') return { revision: 0, files: [{ name: 'notes.md', revision: 2, bytes: 10, sha256: 'sha' }], tombstones: [{ name: 'old.md', revision: 4 }] };
      if (input.action === 'read') return { name: input.name, content: '# Existing', revision: 2, bytes: 10, sha256: 'sha' };
      if (options.postCommitReadback && ['write', 'remove'].includes(input.action)) return { ok: true, committed: true, readbackRequired: true };
      if (input.action === 'write') return pendingWrite || { name: input.name, content: input.content, revision: input.expectedRevision + 1 };
      return { name: input.name, removed: true, revision: input.expectedRevision + 1 };
    }
  };
  const expose = `
    root.__assetsTest = { prepareNavigation: function(){ dom=Object.create(null);createModal();initialized=true; }, setup: function(value){ bridge=value.bridge; open=true; lifeEpoch=1; view='chat'; model={revision:1,bots:[{id:'bot_a',name:'Bot A'}],spaces:[{id:'space_a',name:'A',leaderBotId:'bot_a',memberBotIds:['bot_a']}],instances:[{instanceId:'instance_00000000-0000-4000-8000-000000000000',spaceId:'space_a',botId:'bot_a',revision:3,name:'Bot A',avatar:'orbit',color:'#5b8cff',sharedAssets:{version:1,disabledSkillIds:['skill-old']},sharedAssetsLatestVersion:2,sharedAssetsUpdateAvailable:true}]}; current={spaceId:'space_a',botId:'bot_a',mode:'private'}; dom.main=value.main; dom.status=value.status; }, open:openAssetsPanel, close:closeAssetsPanel, cancel:function(){bindAssetVersion('');}, write:writeAssetFile, remove:removeAssetFile, snapshot:function(){return JSON.parse(JSON.stringify({ui:assetsUi,drafts:assetsDrafts}));} };
  `;
  const window = { OpenBotI18n: options.language === 'en' ? { locale: 'en', t: (_zh, en) => en } : undefined, crypto: { randomUUID: () => '11111111-2222-4333-8444-555555555555' }, confirm: message => { confirms.push(message); return options.confirm ? options.confirm(message) : true; } };
  const context = vm.createContext({ window, document, setTimeout, clearTimeout, console });
  vm.runInContext(renderer.replace('  root.OpenBotOrgWorkspaces={', expose + '  root.OpenBotOrgWorkspaces={'), context, { filename: 'openbot-org-workspaces.js' });
  const editor = window.__assetsTest; editor.setup({ bridge, main, status });
  return { editor, api: window.OpenBotOrgWorkspaces, document, main, status, calls, confirms, type(selector, value) { const node = main.querySelector(selector); assert(node); node.value = value; (node.listeners.input || []).forEach(callback => callback({ target: node })); return node; }, click(node) { assert(node); assert.equal(node.disabled, false, 'a disabled control must not receive a user click'); (node.listeners.click || []).forEach(callback => callback({ target: node })); }, submit(form) { (form.listeners.submit || []).forEach(callback => callback({ preventDefault() {} })); } };
}

test('private assets panel loads class catalog and upgrade comparison without group files', async () => {
  const longSkillDesc = 'long-skill-description-'.repeat(320), f = fixture({ longSkillDesc }); f.editor.open(); await flush();
  assert.ok(f.main.querySelector('#org-workspaces-assets-panel'));
  assert.equal(f.main.querySelector('h3').textContent, '实例设置');
  assert.equal(f.status.textContent, '', 'successful asset loading clears the global loading status');
  assert.equal(f.calls.filter(call => call.kind === 'assets' && call.input.action === 'catalog').length, 1);
  assert.equal(f.calls.find(call => call.kind === 'assets' && call.input.action === 'read').input.version, 2);
  const details = f.document.getElementById('org-workspaces-assets-diff-details');
  assert.equal(details.open, false, 'the detailed comparison is collapsed by default');
  assert.equal(details.querySelector('summary').textContent, '查看详细变化');
  const changes = details.querySelectorAll('[data-assets-diff-change]');
  assert.equal(changes.length, 4);
  assert.equal(changes[0].querySelectorAll('pre')[0].textContent, '标题：K1\n正文：text');
  assert.equal(changes[0].querySelectorAll('pre')[1].textContent, '标题：K1\n正文：changed');
  const identityEvidence = changes[0].querySelector('details');
  assert(identityEvidence, 'exact entry identities remain available in a disclosure');
  assert.equal(identityEvidence.open, false, 'entry identities do not compete with the human-readable change');
  assert.match(visibleText(identityEvidence), /k1/);
  f.click(f.document.getElementById('org-workspaces-assets-load-current'));
  assert.ok(f.main.querySelector('[data-assets-skills]').value.includes(longSkillDesc), 'load current keeps the full skill description');
  f.editor.cancel(); await flush();
  const cancel = f.calls.find(call => call.kind === 'assets' && call.input.action === 'bind');
  assert.equal(cancel.input.version, 0, 'canceling a shared reference must send the explicit numeric version 0');
  const filesTab = f.document.getElementById('org-workspaces-assets-tab-files'); f.click(filesTab); assert.ok(f.main.querySelector('#org-workspaces-assets-file-content'));
  f.click(f.main.querySelector('[data-assets-file-row=\"notes.md\"]')); await flush();
  assert.equal(f.main.querySelector('[data-assets-file-name]').value, 'notes.md');
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, '# Existing', 'file read content reaches the editor');
  f.click(f.document.getElementById('org-workspaces-assets-new-file'));
  assert.equal(f.main.querySelector('[data-assets-file-name]').value, '');
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, '');
  f.type('[data-assets-file-name]', 'old.md'); f.type('[data-assets-file-content]', 'recreated'); f.editor.write(); await flush();
  const write = f.calls.find(call => call.kind === 'files' && call.input.action === 'write'); assert.equal(write.input.expectedRevision, 4, 'same-name recreation must use the tombstone revision');
  assert.equal(write.input.name, 'old.md');
});

test('a stale instance file write keeps the local draft visible', async () => {
  const pending = deferred(), f = fixture({ pendingWrite: pending.promise }); f.editor.open(); await flush();
  const filesTab = f.document.getElementById('org-workspaces-assets-tab-files'); f.click(filesTab); f.type('[data-assets-file-name]', 'draft.md'); f.type('[data-assets-file-content]', 'local draft'); f.editor.write();
  pending.reject(Object.assign(new Error('stale'), { code: 'STALE_REVISION' })); await flush();
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'local draft'); assert.match(f.status.textContent, /草稿已保留/);
});

test('the single adoption action precedes the long diff and confirms the exact current-instance CAS payload', async () => {
  let accepted = false;
  const f = fixture({ confirm: () => accepted });
  f.editor.open(); await flush();
  const actions = f.main.querySelectorAll('#org-workspaces-assets-upgrade');
  assert.equal(actions.length, 1, 'one current-instance adoption action is shown');
  const action = actions[0], details = f.document.getElementById('org-workspaces-assets-diff-details');
  assert.match(action.textContent, /采用.*v2.*当前实例/);
  function order(node) { return [node, ...node.children.flatMap(order)]; }
  const nodes = order(f.main);
  assert(nodes.indexOf(action) < nodes.indexOf(details), 'the action remains before arbitrarily long detailed changes');
  assert.equal(f.calls.filter(call => call.kind === 'assets' && call.input.action === 'bind').length, 0);
  f.click(action); await flush();
  assert.equal(f.confirms.length, 1);
  assert.match(f.confirms[0], /v1.*v2/);
  assert.equal(f.calls.filter(call => call.kind === 'assets' && call.input.action === 'bind').length, 0, 'declining confirmation preserves the binding');
  accepted = true;
  f.click(f.document.getElementById('org-workspaces-assets-upgrade')); await flush();
  const writes = f.calls.filter(call => call.kind === 'assets' && call.input.action === 'bind');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].input, { action: 'bind', spaceId: 'space_a', botId: 'bot_a', version: 2,
    expectedRevision: 3, disabledSkillIds: ['skill-old'] });
});

function unreferencedFixture(version, options = {}) {
  return fixture({ ...options, onAssets(input) {
    if (input.action !== 'catalog') return undefined;
    return { catalog: { botId: 'bot_a', revision: 1, latestVersion: 1,
      releases: [{ version: 1, revoked: false, knowledgeCount: 2, skillCount: 2 }] },
      binding: { ...(version === undefined ? {} : { version }), disabledSkillIds: ['skill-old'], instanceRevision: 7 }, currentRelease: null };
  } });
}

for (const version of [0, '0']) for (const language of ['zh', 'en']) test('explicit host zero remains unreferenced but renders v0: ' + typeof version + '/' + language, async () => {
  const f = unreferencedFixture(version, { language, confirm: () => false });
  f.editor.open(); await flush();
  const state = f.editor.snapshot(), text = visibleText(f.main);
  assert.equal(state.ui.binding.version, '', 'keep the existing internal unreferenced sentinel');
  assert.equal(state.ui.binding.versionZero, true);
  assert.match(text, language === 'en' ? /Current v0 → v1/ : /当前 v0 → v1/);
  assert.match(text, language === 'en' ? /No shared version referenced \(v0\)/ : /未引用共享版本（v0）/);
  assert.equal(f.main.querySelectorAll('button').filter(n => /^(Cancel reference|取消引用)$/.test(n.textContent)).length, 0, 'zero is not a bound release');
  f.click(f.document.getElementById('org-workspaces-assets-upgrade')); await flush();
  assert.match(f.confirms[0], language === 'en' ? /from v0 to v1/ : /从 v0 升级到 v1/);
  assert.equal(f.calls.filter(call => call.kind === 'assets' && call.input.action === 'bind').length, 0, 'declining the corrected text still leaves the binding untouched');
});

for (const version of [undefined, null, '']) test('missing or unknown reference is not relabelled as v0: ' + String(version), async () => {
  const f = unreferencedFixture(version, { language: 'en', confirm: () => false });
  f.editor.open(); await flush();
  assert.equal(f.editor.snapshot().ui.binding.versionZero, false);
  assert.match(visibleText(f.main), /Current — → v1/);
  assert.doesNotMatch(visibleText(f.main), /Current v0|referenced \(v0\)/);
  f.click(f.document.getElementById('org-workspaces-assets-upgrade')); await flush();
  assert.match(f.confirms[0], /from — to v1/);
  assert.equal(f.calls.filter(call => call.kind === 'assets' && call.input.action === 'bind').length, 0);
});

test('v0 display metadata never enters the existing instance adoption CAS payload', async () => {
  const f = unreferencedFixture(0, { language: 'en' });
  f.editor.open(); await flush();f.click(f.document.getElementById('org-workspaces-assets-upgrade')); await flush();
  const writes = f.calls.filter(call => call.kind === 'assets' && call.input.action === 'bind');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].input, { action: 'bind', spaceId: 'space_a', botId: 'bot_a', version: 1, expectedRevision: 7, disabledSkillIds: ['skill-old'] });
});

test('an unconfirmed adoption remains blocked through the visible action instead of silently retrying', async () => {
  const f = fixture({ postCommitReadback: true });
  f.editor.open(); await flush();
  f.click(f.document.getElementById('org-workspaces-assets-upgrade')); await flush();
  const action = f.document.getElementById('org-workspaces-assets-upgrade');
  assert(action && action.disabled);
  assert.match(visibleText(f.main), /结果未确认|需核对/);
  f.editor.cancel(); await flush();
  assert.equal(f.calls.filter(call => call.kind === 'assets' && call.input.action === 'bind').length, 1);
});

for (const invalid of ['mismatched', 'withdrawn']) test('adoption refuses ' + invalid + ' comparison content instead of using catalog-only metadata', async () => {
  const f = fixture({ onAssets(input) {
    if (input.action === 'read') return { version: invalid === 'mismatched' ? 9 : input.version,
      revoked: invalid === 'withdrawn', skills: [{ id: 'skill-old', name: 'Keep disabled', desc: 'Full content' }], knowledge: [] };
  } });
  f.editor.open(); await flush();
  const action = f.document.getElementById('org-workspaces-assets-upgrade');
  if (action && !action.disabled) f.click(action);
  await flush();
  assert.equal(f.confirms.length, 0, 'invalid material must be refused before confirming adoption');
  assert.equal(f.calls.filter(call => call.kind === 'assets' && call.input.action === 'bind').length, 0);
});

test('a committed but unconfirmed file mutation keeps the draft and does not auto-refresh or retry', async () => {
  const f = fixture({ postCommitReadback: true }); f.editor.open(); await flush();
  const filesTab = f.document.getElementById('org-workspaces-assets-tab-files'); f.click(filesTab);
  f.type('[data-assets-file-name]', 'uncertain.md'); f.type('[data-assets-file-content]', 'keep this draft'); f.editor.write(); await flush();
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'keep this draft');
  assert.match(f.status.textContent, /已保存但需核对|结果未确认/);
  assert.equal(f.calls.filter(call => call.kind === 'files' && call.input.action === 'list').length, 1, 'an uncertain commit must not trigger an automatic readback');
});

function visibleText(node) { return [node.textContent || '', ...node.children.map(visibleText)].join('\n'); }

test('an unavailable pinned release never reports invented additions or removals against an empty baseline', async () => {
  const f = fixture({ onAssets(input) {
    if (input.action === 'catalog') return { catalog: { botId: 'bot_a', revision: 3, latestVersion: 2, releases: [
      { version: 1, revoked: true }, { version: 2, revoked: false, knowledgeCount: 2, skillCount: 2 }
    ] }, binding: { version: 1, disabledSkillIds: [], instanceRevision: 3 }, currentRelease: null, bindingError: 'CLASS_ASSETS_REVOKED' };
  } });
  f.editor.open(); await flush();
  const text = visibleText(f.main);
  assert.match(text, /无法.*比较|不能.*比较/);
  assert.doesNotMatch(text, /知识：新增 \d|技能：新增 \d/);
  assert.equal(f.main.querySelectorAll('[data-assets-diff-change]').filter(node => ['added', 'removed', 'changed'].includes(node.dataset.assetsDiffChange)).length, 0);
  assert.match(text, /changed/); // Target content remains inspectable.
});

test('infrequent class publishing and version management starts collapsed', async () => {
  const f = fixture(); f.editor.open(); await flush();
  const advanced = f.main.querySelectorAll('details').find(node => /发布与版本管理/.test(node.querySelector('summary')?.textContent || ''));
  assert(advanced, 'version management must be a native disclosure');
  assert.equal(advanced.open, false);
  assert(f.document.getElementById('org-workspaces-assets-load-current'));
});

test('a readback-required result blocks repeated mutation handlers while retaining a close path and the draft', async () => {
  const f = fixture({ postCommitReadback: true }); f.editor.open(); await flush();
  f.click(f.document.getElementById('org-workspaces-assets-tab-files'));
  f.type('[data-assets-file-name]', 'unconfirmed.md'); f.type('[data-assets-file-content]', 'do not retry');
  f.editor.write(); await flush();
  const before = f.calls.filter(call => call.kind === 'files' && call.input.action === 'write').length;
  f.editor.write(); f.editor.cancel(); await flush();
  assert.equal(f.calls.filter(call => call.kind === 'files' && call.input.action === 'write').length, before);
  assert.equal(f.calls.filter(call => call.kind === 'assets' && call.input.action === 'bind').length, 0);
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'do not retry');
  f.editor.close(); assert.equal(f.editor.snapshot().ui.open, false);
});

function conflictScenario({ deleted = false, pendingRecovery = null } = {}) {
  const remote = { revision: 2, manifestRevision: 99, content: 'SAVED_BASE', deleted: false, firstWrite: true, lists: 0, writes: 0 };
  let allow = true;
  const f = fixture({ confirm: () => allow, onFiles(input) {
    if (input.action === 'list') {
      remote.lists++;
      if (pendingRecovery && remote.lists === 2) return pendingRecovery.promise;
      return { revision: remote.manifestRevision, files: remote.deleted ? [] : [{ name: 'notes.md', revision: remote.revision, bytes: 10, sha256: 'remote' }], tombstones: remote.deleted ? [{ name: 'notes.md', revision: remote.revision }] : [] };
    }
    if (input.action === 'read') {
      if (remote.deleted) throw Object.assign(new Error('deleted'), { code: 'INSTANCE_FILES_NOT_FOUND' });
      return { name: 'notes.md', revision: remote.revision, content: remote.content, bytes: 10, sha256: 'remote' };
    }
    if (input.action === 'write') {
      remote.writes++;
      if (remote.firstWrite) {
        remote.firstWrite = false; remote.manifestRevision++; remote.revision = deleted ? 7 : 3; remote.content = 'LATEST_SAVED_CONTENT'; remote.deleted = deleted;
      }
      if (input.expectedRevision !== remote.revision) throw Object.assign(new Error('stale'), { code: 'STALE_REVISION' });
      remote.revision++; remote.manifestRevision++; remote.content = input.content; remote.deleted = false;
      return { name: input.name, revision: remote.revision, committed: true };
    }
    if (input.action === 'remove') {
      remote.revision = 7; remote.manifestRevision++; remote.deleted = true;
      throw Object.assign(new Error('deleted elsewhere'), { code: 'INSTANCE_FILES_NOT_FOUND' });
    }
  } });
  return Object.assign(f, { remote, allowConfirm(value) { allow = value; }, async begin() {
    f.editor.open(); await flush(); f.click(f.document.getElementById('org-workspaces-assets-tab-files'));
    f.click(f.main.querySelector('[data-assets-file-row="notes.md"]')); await flush();
    f.type('[data-assets-file-content]', 'LOCAL_DRAFT_KEEP');
  } });
}

test('conflict inspection preserves the draft and explicit overwrite uses the viewed file revision', async () => {
  const f = conflictScenario(); await f.begin(); f.editor.write(); await flush();
  f.click(f.document.getElementById('org-workspaces-assets-conflict-load')); await flush();
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'LOCAL_DRAFT_KEEP');
  assert.equal(f.document.getElementById('org-workspaces-assets-conflict-server-content').textContent, 'LATEST_SAVED_CONTENT');
  const snapshot = f.editor.snapshot(); assert.equal(snapshot.ui.fileRevision, 2, 'inspection does not rebase the draft');
  f.allowConfirm(false); f.click(f.document.getElementById('org-workspaces-assets-conflict-save-draft')); await flush();
  assert.equal(f.remote.writes, 1, 'canceling overwrite writes nothing');
  f.allowConfirm(true); f.click(f.document.getElementById('org-workspaces-assets-conflict-save-draft')); await flush();
  const write = f.calls.filter(call => call.kind === 'files' && call.input.action === 'write').at(-1);
  assert.equal(write.input.expectedRevision, 3, 'use the inspected file revision, not the list revision 99');
  assert.equal(f.remote.content, 'LOCAL_DRAFT_KEEP'); assert.equal(f.remote.revision, 4);
});

test('adopting latest content requires confirmation and does not save to storage', async () => {
  const f = conflictScenario(); await f.begin(); f.editor.write(); await flush();
  f.click(f.document.getElementById('org-workspaces-assets-conflict-load')); await flush();
  f.allowConfirm(false); f.click(f.document.getElementById('org-workspaces-assets-conflict-adopt')); await flush();
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'LOCAL_DRAFT_KEEP');
  f.allowConfirm(true); f.click(f.document.getElementById('org-workspaces-assets-conflict-adopt')); await flush();
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'LATEST_SAVED_CONTENT');
  assert.equal(f.editor.snapshot().ui.fileRevision, 3); assert.equal(f.remote.writes, 1);
});

test('a deleted remote file is recreated from the draft using its tombstone rather than zero or list revision', async () => {
  const f = conflictScenario({ deleted: true }); await f.begin(); f.editor.write(); await flush();
  f.click(f.document.getElementById('org-workspaces-assets-conflict-load')); await flush();
  const latest = f.document.getElementById('org-workspaces-assets-conflict-server-content');
  assert.equal(latest.dataset.assetsServerDeleted, 'true'); assert.equal(latest.dataset.assetsServerRevision, '7');
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'LOCAL_DRAFT_KEEP');
  f.click(f.document.getElementById('org-workspaces-assets-conflict-save-draft')); await flush();
  assert.equal(f.calls.filter(call => call.kind === 'files' && call.input.action === 'write').at(-1).input.expectedRevision, 7);
  assert.equal(f.remote.revision, 8); assert.equal(f.remote.deleted, false); assert.equal(f.remote.content, 'LOCAL_DRAFT_KEEP');
});

test('a file deleted before remove can still enter conflict recovery without losing its draft', async () => {
  const f = conflictScenario({ deleted: true }); await f.begin(); f.editor.remove(); await flush();
  assert.equal(f.editor.snapshot().ui.fileConflict, true);
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'LOCAL_DRAFT_KEEP');
  f.click(f.document.getElementById('org-workspaces-assets-conflict-load')); await flush();
  assert.equal(f.document.getElementById('org-workspaces-assets-conflict-server-content').dataset.assetsServerRevision, '7');
});

test('a second update after inspection cannot be overwritten without inspecting again', async () => {
  const f = conflictScenario(); await f.begin(); f.editor.write(); await flush();
  f.click(f.document.getElementById('org-workspaces-assets-conflict-load')); await flush();
  f.remote.revision = 4; f.remote.manifestRevision++; f.remote.content = 'UPDATED_AGAIN';
  f.click(f.document.getElementById('org-workspaces-assets-conflict-save-draft')); await flush();
  assert.equal(f.remote.content, 'UPDATED_AGAIN'); assert.equal(f.remote.revision, 4);
  assert.equal(f.editor.snapshot().ui.fileConflict, true);
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'LOCAL_DRAFT_KEEP');
  const staleSave = f.document.getElementById('org-workspaces-assets-conflict-save-draft');
  assert(!staleSave || staleSave.disabled, 'the now-stale snapshot cannot be used again');
  f.click(f.document.getElementById('org-workspaces-assets-conflict-load')); await flush();
  f.click(f.document.getElementById('org-workspaces-assets-conflict-save-draft')); await flush();
  assert.equal(f.remote.revision, 5); assert.equal(f.remote.content, 'LOCAL_DRAFT_KEEP');
});

test('late conflict reads from a closed panel cannot replace a reopened draft', async () => {
  const pending = deferred(), f = conflictScenario({ pendingRecovery: pending }); await f.begin(); f.editor.write(); await flush();
  f.click(f.document.getElementById('org-workspaces-assets-conflict-load')); await flush();
  f.editor.close(); f.editor.open(); await flush(); f.click(f.document.getElementById('org-workspaces-assets-tab-files'));
  f.type('[data-assets-file-content]', 'REOPENED_DRAFT');
  pending.resolve({ revision: 100, files: [{ name: 'notes.md', revision: 42 }], tombstones: [] }); await flush();
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'REOPENED_DRAFT');
  assert.equal(f.document.getElementById('org-workspaces-assets-conflict-server-content'), null);
});

test('closing and reopening cannot enable writes when fresh state loading fails', async () => {
  let sealed = false;
  const f = fixture({ postCommitReadback: true, onAssets(input) { if (sealed && input.action === 'catalog') throw new Error('sealed'); },
    onFiles(input) { if (sealed && input.action === 'list') throw new Error('sealed'); } });
  f.editor.open(); await flush(); f.click(f.document.getElementById('org-workspaces-assets-tab-files'));
  f.type('[data-assets-file-name]', 'unknown.md'); f.type('[data-assets-file-content]', 'KEEP_UNKNOWN_DRAFT'); f.editor.write(); await flush();
  sealed = true; f.editor.close(); f.editor.open(); await flush(); f.click(f.document.getElementById('org-workspaces-assets-tab-files'));
  const before = f.calls.filter(call => call.kind === 'files' && call.input.action === 'write').length;
  f.editor.write(); f.editor.cancel(); await flush();
  assert.equal(f.calls.filter(call => call.kind === 'files' && call.input.action === 'write').length, before);
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'KEEP_UNKNOWN_DRAFT');
});

test('unknown commit status remains visible on the file page and blocks further writes', async () => {
  const f = fixture({ onFiles(input) {
    if (input.action === 'write') return { ok: false, code: 'ORG_RECOVERY_REQUIRED', message: '结果未确认', commitUncertain: true, readbackRequired: true };
  } });
  f.editor.open(); await flush(); f.click(f.document.getElementById('org-workspaces-assets-tab-files'));
  f.type('[data-assets-file-name]', 'unknown.md'); f.type('[data-assets-file-content]', 'UNKNOWN_DRAFT'); f.editor.write(); await flush();
  f.status.textContent = ''; // A background pane refresh may clear the global status.
  assert.match(visibleText(f.main), /结果未确认/);
  f.editor.write(); await flush();
  assert.equal(f.calls.filter(call => call.kind === 'files' && call.input.action === 'write').length, 1);
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'UNKNOWN_DRAFT');
});

test('a trimmed new-file name can recover from a concurrent create without leaving latest-read loading forever', async () => {
  let collided = false;
  const f = fixture({ onFiles(input) {
    if (input.action === 'list') return { revision: collided ? 20 : 19, files: collided ? [{ name: 'x.md', revision: 1 }] : [], tombstones: [] };
    if (input.action === 'read') return { name: input.name, revision: 1, content: 'CONCURRENT_CREATE' };
    if (input.action === 'write') {
      assert.equal(input.name, 'x.md');
      if (!collided) { collided = true; throw Object.assign(new Error('created elsewhere'), { code: 'STALE_REVISION' }); }
      assert.equal(input.expectedRevision, 1); return { name: 'x.md', revision: 2, committed: true };
    }
  } });
  f.editor.open(); await flush(); f.click(f.document.getElementById('org-workspaces-assets-tab-files'));
  f.type('[data-assets-file-name]', ' x.md '); f.type('[data-assets-file-content]', 'SPACE_DRAFT'); f.editor.write(); await flush();
  f.click(f.document.getElementById('org-workspaces-assets-conflict-load')); await flush();
  assert.equal(f.editor.snapshot().ui.fileConflictLoading, false);
  assert.equal(f.document.getElementById('org-workspaces-assets-conflict-server-content').textContent, 'CONCURRENT_CREATE');
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'SPACE_DRAFT');
  f.click(f.document.getElementById('org-workspaces-assets-conflict-save-draft')); await flush();
  assert.equal(f.calls.filter(call => call.kind === 'files' && call.input.action === 'write').length, 2);
});


function navigationState() {
  return { revision: 1, bots: [{ id: 'bot_a', name: 'Bot A' }, { id: 'bot_b', name: 'Bot B' }],
    spaces: [{ id: 'space_a', name: 'A', leaderBotId: 'bot_a', memberBotIds: ['bot_a', 'bot_b'] }], instances: [] };
}
test('imported-space resources navigation selects the exact non-leader instance after normal view loading', async () => {
  const f = fixture({ navigationState: navigationState() }); f.editor.prepareNavigation();
  await f.api.openAssetsFor({ spaceId: 'space_a', botId: 'bot_b' }); await flush();
  assert.deepEqual(clone(f.api.getSelection()), { spaceId: 'space_a', botId: 'bot_b', mode: 'private' });
  assert.equal(f.editor.snapshot().ui.botId, 'bot_b'); assert.equal(f.editor.snapshot().ui.open, true);
  assert(f.calls.some(c => c.kind === 'files' && c.input.botId === 'bot_b' && c.input.spaceId === 'space_a'));
});
test('resources navigation cannot reopen after close or override a later user selection', async () => {
  for (const action of ['close', 'select']) {
    const pending = deferred(), f = fixture({ onState: () => pending.promise }); f.editor.prepareNavigation();
    const open = f.api.openAssetsFor({ spaceId: 'space_a', botId: 'bot_b' });
    if (action === 'close') f.api.close(); else f.api.select({ mode: 'group' });
    pending.resolve(navigationState()); await open; await flush();
    assert.equal(f.editor.snapshot().ui.open, false);
    assert.equal(f.calls.filter(c => c.kind === 'files').length, 0);
  }
});
test('a later resource navigation supersedes an earlier pending target', async () => {
  const first = deferred(); let reads = 0;
  const f = fixture({ onState: () => ++reads === 1 ? first.promise : navigationState() }); f.editor.prepareNavigation();
  const old = f.api.openAssetsFor({ spaceId: 'space_a', botId: 'bot_a' });
  await f.api.openAssetsFor({ spaceId: 'space_a', botId: 'bot_b' });
  first.resolve(navigationState()); await old; await flush();
  assert.equal(f.editor.snapshot().ui.botId, 'bot_b');
});
