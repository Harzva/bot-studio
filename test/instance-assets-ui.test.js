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
  constructor(tag, document) { this.tagName = tag.toUpperCase(); this.ownerDocument = document; this.children = []; this.parentNode = null; this.dataset = {}; this.attributes = {}; this.listeners = {}; this.disabled = false; this.style = {}; this.value = ''; this.textContent = ''; this.id = ''; this.classList = { toggle() {}, add() {}, remove() {} }; }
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
  const calls = [], pendingWrite = options.pendingWrite || null;
  const longSkillDesc = options.longSkillDesc || 'long-skill-description-'.repeat(320);
  const catalog = { botId: 'bot_a', revision: 2, latestVersion: 2, releases: [
    { version: 1, digest: 'digest-1', revoked: false, knowledgeCount: 1, skillCount: 1 },
    { version: 2, digest: 'digest-2', revoked: false, knowledgeCount: 2, skillCount: 2 }
  ] };
  const bridge = {
    orgWorkspaceView() { return { messages: [], runs: [], memories: [] }; },
    orgWorkspaceAssets(input) {
      calls.push({ kind: 'assets', input: clone(input) });
      if (input.action === 'catalog') return { catalog, binding: { version: 1, disabledSkillIds: ['skill-old'], instanceRevision: 3 }, currentRelease: { version: 1, digest: 'digest-1', knowledge: [{ id: 'k1', title: 'K1', text: 'text' }], skills: [{ id: 'skill-old', name: 'Old', desc: longSkillDesc }] } };
      if (input.action === 'read') return { version: input.version, digest: 'digest-2', knowledge: [{ id: 'k1', title: 'K1', text: 'changed' }, { id: 'k2', title: 'K2', text: 'new' }], skills: [{ id: 'skill-old', name: 'Old', desc: '' }, { id: 'skill-new', name: 'New', desc: '' }] };
      if (options.postCommitReadback && ['bind', 'publish', 'withdraw'].includes(input.action)) return { ok: true, committed: true, readbackRequired: true };
      return { ok: true };
    },
    orgWorkspaceFiles(input) {
      calls.push({ kind: 'files', input: clone(input) });
      if (input.action === 'list') return { revision: 0, files: [{ name: 'notes.md', revision: 2, bytes: 10, sha256: 'sha' }], tombstones: [{ name: 'old.md', revision: 4 }] };
      if (input.action === 'read') return { name: input.name, content: '# Existing', revision: 2, bytes: 10, sha256: 'sha' };
      if (options.postCommitReadback && ['write', 'remove'].includes(input.action)) return { ok: true, committed: true, readbackRequired: true };
      if (input.action === 'write') return pendingWrite || { name: input.name, content: input.content, revision: input.expectedRevision + 1 };
      return { name: input.name, removed: true, revision: input.expectedRevision + 1 };
    }
  };
  const expose = `
    root.__assetsTest = { setup: function(value){ bridge=value.bridge; open=true; lifeEpoch=1; view='chat'; model={revision:1,bots:[{id:'bot_a',name:'Bot A'}],spaces:[{id:'space_a',name:'A',leaderBotId:'bot_a',memberBotIds:['bot_a']}],instances:[{instanceId:'instance_00000000-0000-4000-8000-000000000000',spaceId:'space_a',botId:'bot_a',revision:3,name:'Bot A',avatar:'orbit',color:'#5b8cff',sharedAssets:{version:1,disabledSkillIds:['skill-old']},sharedAssetsLatestVersion:2,sharedAssetsUpdateAvailable:true}]}; current={spaceId:'space_a',botId:'bot_a',mode:'private'}; dom.main=value.main; dom.status=value.status; }, open:openAssetsPanel, close:closeAssetsPanel, cancel:function(){bindAssetVersion('');}, write:writeAssetFile, snapshot:function(){return JSON.parse(JSON.stringify({ui:assetsUi,drafts:assetsDrafts}));} };
  `;
  const window = { crypto: { randomUUID: () => '11111111-2222-4333-8444-555555555555' }, confirm: () => true };
  const context = vm.createContext({ window, document, setTimeout, clearTimeout, console });
  vm.runInContext(renderer.replace('  root.OpenBotOrgWorkspaces={', expose + '  root.OpenBotOrgWorkspaces={'), context, { filename: 'openbot-org-workspaces.js' });
  const editor = window.__assetsTest; editor.setup({ bridge, main, status });
  return { editor, document, main, status, calls, type(selector, value) { const node = main.querySelector(selector); assert(node); node.value = value; (node.listeners.input || []).forEach(callback => callback({ target: node })); return node; }, click(node) { assert(node); (node.listeners.click || []).forEach(callback => callback({ target: node })); }, submit(form) { (form.listeners.submit || []).forEach(callback => callback({ preventDefault() {} })); } };
}

test('private assets panel loads class catalog and upgrade comparison without group files', async () => {
  const longSkillDesc = 'long-skill-description-'.repeat(320), f = fixture({ longSkillDesc }); f.editor.open(); await flush();
  assert.ok(f.main.querySelector('#org-workspaces-assets-panel'));
  assert.equal(f.main.querySelector('h3').textContent, '资料与技能');
  assert.equal(f.status.textContent, '', 'successful asset loading clears the global loading status');
  assert.equal(f.calls.filter(call => call.kind === 'assets' && call.input.action === 'catalog').length, 1);
  assert.equal(f.calls.find(call => call.kind === 'assets' && call.input.action === 'read').input.version, 2);
  const details = f.document.getElementById('org-workspaces-assets-diff-details');
  assert.equal(details.open, false, 'the detailed comparison is collapsed by default');
  assert.equal(details.querySelector('summary').textContent, '查看详细变化');
  const changes = details.querySelectorAll('[data-assets-diff-change]');
  assert.equal(changes.length, 4);
  assert.equal(changes[0].querySelectorAll('pre')[0].textContent, '标识：k1\n标题：K1\n正文：text');
  assert.equal(changes[0].querySelectorAll('pre')[1].textContent, '标识：k1\n标题：K1\n正文：changed');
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

test('a committed but unconfirmed file mutation keeps the draft and does not auto-refresh or retry', async () => {
  const f = fixture({ postCommitReadback: true }); f.editor.open(); await flush();
  const filesTab = f.document.getElementById('org-workspaces-assets-tab-files'); f.click(filesTab);
  f.type('[data-assets-file-name]', 'uncertain.md'); f.type('[data-assets-file-content]', 'keep this draft'); f.editor.write(); await flush();
  assert.equal(f.main.querySelector('[data-assets-file-content]').value, 'keep this draft');
  assert.match(f.status.textContent, /已保存但需核对|结果未确认/);
  assert.equal(f.calls.filter(call => call.kind === 'files' && call.input.action === 'list').length, 1, 'an uncertain commit must not trigger an automatic readback');
});
