'use strict';

// Exercise the shipped editor state machine with delayed host replies. The
// small DOM below models controls and attachment, not pixels or browser layout.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const renderer = fs.readFileSync(path.join(__dirname, '../renderer/openbot-org-workspaces.js'), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

class Element {
  constructor(tag, document) {
    this.tagName = tag.toUpperCase(); this.ownerDocument = document;
    this.children = []; this.parentNode = null; this.dataset = {};
    this.attributes = {}; this.listeners = {}; this.disabled = false; this.style = {};
    this.value = ''; this.textContent = ''; this.id = '';
    this.classList = { toggle() {}, add() {}, remove() {} };
  }
  get isConnected() { return this === this.ownerDocument.body || !!(this.parentNode && this.parentNode.isConnected); }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    this.children.push(child); child.parentNode = this; return child;
  }
  append(...children) { children.forEach(child => this.appendChild(child)); }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null; return child;
  }
  replaceChildren(...children) {
    this.children.forEach(child => { child.parentNode = null; });
    this.children = []; this.append(...children);
  }
  insertBefore(child, target) {
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = this.children.indexOf(target);
    this.children.splice(index < 0 ? this.children.length : index, 0, child); child.parentNode = this;
  }
  contains(child) { return child === this || this.children.some(node => node.contains(child)); }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  removeAttribute(key) { delete this.attributes[key]; }
  getAttribute(key) { return this.attributes[key] ?? null; }
  addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
  focus() { this.ownerDocument.activeElement = this; }
  setSelectionRange() {}
  matches(selector) {
    if (selector[0] === '#') return this.id === selector.slice(1);
    const data = /^\[data-([a-z-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (data) {
      const key = data[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return Object.hasOwn(this.dataset, key) && (data[2] === undefined || this.dataset[key] === data[2]);
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }
  querySelectorAll(selector) {
    const selectors = selector.split(',').map(value => value.trim()), found = [];
    const visit = node => node.children.forEach(child => {
      if (selectors.some(value => child.matches(value))) found.push(child);
      visit(child);
    });
    visit(this); return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function documentStub() {
  const document = { activeElement: null, addEventListener() {} };
  document.createElement = tag => new Element(tag, document);
  document.body = document.createElement('body');
  document.getElementById = id => document.body.querySelector('#' + id);
  return document;
}
function record(name, revision = 1, goal = name + '_GOAL') {
  return { spaceId: 'space_' + name.toLowerCase(), profileId: 'profile_' + name.toLowerCase(), revision,
    profile: { schema: 'openbot.workspace-meta-profile/1', name, goal, instructions: '',
      roles: [{ id: 'analyst', name: 'Analyst', instructions: '' }], dataRequirements: '',
      compute: 'cpu', budget: { maxRounds: 8, maxParallel: 1 }, validation: '' }, bindings: {} };
}

function fixture(options = {}) {
  const document = documentStub(), main = document.createElement('main'), status = document.createElement('p');
  document.body.append(main, status);
  const records = { space_a: record('A'), space_b: record('B') }, saves = [], imports = [];
  const bridge = {
    orgWorkspaceProfile(input) {
      return options.read ? options.read(input, records) : clone(records[input.spaceId]);
    },
    orgWorkspaceProfileSave(input) {
      const request = clone(input); saves.push(request);
      if (options.save) return options.save(request, records);
      const prior = records[request.spaceId];
      if (request.expectedRevision !== prior.revision) return { ok: false, code: 'STALE_REVISION', message: 'Changed' };
      const saved = { ...prior, revision: prior.revision + 1, profile: request.profile, bindings: request.bindings };
      records[request.spaceId] = clone(saved); return clone(saved);
    },
    orgWorkspaceProfileImport(input) {
      imports.push(clone(input)); return options.import ? options.import(input) : { ok: true, canceled: true };
    },
    orgWorkspaceView() { return { messages: [], runs: [], memories: [] }; }
  };
  // Keep all renderer functions unchanged. Expose only state setup/inspection
  // and the same actions normally reached from the editor's DOM listeners.
  const expose = `
    root.__profileTest = {
      setup: function(value){
        bridge=value.bridge; open=true; lifeEpoch=1; view='chat';
        model={revision:1,bots:[{id:'bot_a',name:'Bot A'}],spaces:[
          {id:'space_a',name:'A',leaderBotId:'bot_a',memberBotIds:['bot_a']},
          {id:'space_b',name:'B',leaderBotId:'bot_a',memberBotIds:['bot_a']}]};
        current={spaceId:'space_a',botId:'bot_a',mode:'private'};
        dom.main=value.main;dom.status=value.status;
      },
      open:openProfileEditor,close:closeProfileEditor,save:saveProfileDraft,
      select:selectSpace,importDraft:importProfileDraft,capture:captureProfileForm,
      snapshot:function(){return JSON.parse(JSON.stringify({ui:profileUi,drafts:profileDrafts}));}
    };
  `;
  const marker = '  root.OpenBotOrgWorkspaces={';
  assert(renderer.includes(marker), 'renderer public API marker exists');
  const window = { crypto: { randomUUID: () => '11111111-2222-4333-8444-555555555555' }, confirm: () => true };
  const context = vm.createContext({ window, document, setTimeout, clearTimeout, console });
  vm.runInContext(renderer.replace(marker, expose + marker), context, { filename: 'openbot-org-workspaces.js' });
  const editor = window.__profileTest; editor.setup({ bridge, main, status });
  function control(key) { return main.querySelector('[data-profile-field="' + key + '"]'); }
  function type(key, value) {
    const node = control(key); assert(node, 'field exists: ' + key);
    if (node.disabled) return false;
    node.value = value; (node.listeners.input || []).forEach(callback => callback({ target: node })); return true;
  }
  function click(id) {
    const node = document.getElementById(id); assert(node, 'button exists: ' + id);
    if (node.disabled) return false;
    (node.listeners.click || []).forEach(callback => callback({ target: node })); return true;
  }
  return { editor, document, main, status, records, saves, imports, control, type, click };
}

test('saving freezes editable controls and rejects a second submit until the host confirms', async () => {
  const pending = deferred(), f = fixture({ save: () => pending.promise });
  f.editor.open(); await flush();
  f.type('goal', 'SUBMITTED'); f.editor.save();
  const controls = f.main.querySelectorAll('input,textarea,select,button');
  assert(controls.length > 5);
  assert(controls.every(node => node.disabled), 'waiting must not accept edits which the save reply would overwrite');
  assert.equal(f.type('goal', 'TYPED_WHILE_WAITING'), false);
  f.editor.save(); assert.equal(f.saves.length, 1, 'double click must produce only one write');
  pending.resolve({ ...record('A', 2), profile: f.saves[0].profile, bindings: {} }); await flush();
  assert.equal(f.control('goal').value, 'SUBMITTED');
  assert.equal(f.control('goal').disabled, false);
  assert.equal(f.editor.snapshot().ui.record.revision, 2);
  assert.deepEqual(f.saves[0].bindings, {}, 'unassigned roles must not submit empty Bot IDs');
});

test('a completed save for A cannot replace the visible B editor after navigation', async () => {
  const pending = deferred(), f = fixture({ save: () => pending.promise });
  f.editor.open(); await flush(); f.type('goal', 'A_SUBMITTED'); f.editor.save();
  f.editor.select('space_b'); f.editor.open(); await flush();
  f.type('goal', 'B_LOCAL_EDIT');
  pending.resolve({ ...record('A', 2), profile: f.saves[0].profile, bindings: {} }); await flush();
  assert.equal(f.control('goal').value, 'B_LOCAL_EDIT');
  assert.equal(f.editor.snapshot().ui.spaceId, 'space_b');
  assert.equal(f.editor.snapshot().ui.record.profile.name, 'B');
  f.editor.capture(); assert.equal(f.editor.snapshot().drafts.space_b.goal, 'B_LOCAL_EDIT');
});

test('reopening an old draft retains its original CAS base and cannot overwrite a newer saved profile', async () => {
  const f = fixture(); f.editor.open(); await flush();
  f.type('goal', 'UNSAVED_LOCAL'); f.editor.close();
  // A competing, authorized editor saved while this draft was closed.
  f.records.space_a = record('A', 2, 'NEWER_SAVED');
  f.editor.open(); await flush();
  assert.equal(f.control('goal').value, 'UNSAVED_LOCAL', 'the cached draft stays available');
  f.editor.save(); await flush();
  assert.equal(f.saves[0].expectedRevision, 1, 'a fresh read must not silently rebase an old draft');
  assert.equal(f.records.space_a.revision, 2);
  assert.equal(f.records.space_a.profile.goal, 'NEWER_SAVED');
  assert.equal(f.control('goal').value, 'UNSAVED_LOCAL');
  assert.equal(f.editor.snapshot().ui.casConflict, true);
});

test('a late import chosen for A cannot enter B, and a canceled picker preserves its draft', async () => {
  const pending = deferred(), f = fixture({ import: () => pending.promise });
  f.editor.open(); await flush(); f.editor.importDraft();
  f.editor.select('space_b'); f.editor.open(); await flush();
  pending.resolve({ ok: true, profile: record('A', 1, 'A_IMPORT_ONLY').profile }); await flush();
  assert.equal(f.control('goal').value, 'B_GOAL');
  assert.equal(f.editor.snapshot().ui.spaceId, 'space_b');
  assert.equal(f.saves.length, 0, 'import is a draft-only operation');
  const canceled = fixture(); canceled.editor.open(); await flush();
  canceled.type('goal', 'KEEP_LOCAL'); canceled.editor.importDraft(); await flush();
  assert.equal(canceled.control('goal').value, 'KEEP_LOCAL');
  assert.match(canceled.status.textContent, /取消/);
  assert.doesNotMatch(canceled.status.textContent, /失败/);
});

test('closing B while its read is pending never captures A from a detached form', async () => {
  const pending = deferred(); let delayB = false;
  const f = fixture({ read: (input, records) => delayB && input.spaceId === 'space_b' ? pending.promise : clone(records[input.spaceId]) });
  f.editor.select('space_b'); f.editor.open(); await flush();
  f.type('goal', 'B_DRAFT'); f.editor.close();
  f.editor.select('space_a'); f.editor.open(); await flush();
  f.type('goal', 'A_PRIVATE_DRAFT'); f.editor.close();
  delayB = true; f.editor.select('space_b'); f.editor.open();
  f.editor.close();
  assert.equal(f.editor.snapshot().drafts.space_b.goal, 'B_DRAFT', 'a detached A form must not contaminate B while loading');
  pending.resolve(clone(f.records.space_b)); await flush();
  assert.equal(f.editor.snapshot().drafts.space_b.goal, 'B_DRAFT');
  assert.equal(f.saves.length, 0);
});

test('replacing an existing profile with a template or imported definition preserves the destination CAS base', async () => {
  const template = fixture(); template.editor.open(); await flush();
  template.click('org-workspaces-profile-template');
  template.editor.save(); await flush();
  assert.equal(template.saves[0].expectedRevision, 1, 'a template replaces content, not the destination version');
  assert.equal(template.records.space_a.revision, 2);
  assert.match(template.records.space_a.profile.name, /AutoResearch/);

  const imported = fixture({ import: () => ({ ok: true, profile: record('Imported', 1, 'IMPORTED_GOAL').profile }) });
  imported.editor.open(); await flush(); imported.editor.importDraft(); await flush();
  imported.editor.save(); await flush();
  assert.equal(imported.saves[0].expectedRevision, 1, 'a portable definition carries no destination version');
  assert.equal(imported.records.space_a.revision, 2);
  assert.equal(imported.records.space_a.profile.goal, 'IMPORTED_GOAL');
  assert.deepEqual(imported.records.space_a.bindings, {});
});
