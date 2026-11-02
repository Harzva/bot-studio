'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { BrowserPageBackend, publicURL } = require('../src/browser-page');
const { runToolLoop } = require('../src/tools');
const { ToolHistory } = require('../src/tool-history');

const url = 'https://owned.test/account?page=2&api_key=owned-api-key&key=owned-key&auth=owned-auth&authorization=owned-authorization&access_token=owned-access-token#access_token=owned-fragment-token';
const secrets = ['owned-api-key', 'owned-key', 'owned-auth', 'owned-authorization', 'owned-access-token', 'owned-fragment-token'];
function assertSafe(value) { const text = JSON.stringify(value); for (const secret of secrets) assert.ok(!text.includes(secret), secret); }
const snapshot = () => ({ ok: true, url, snapshotId: 'owned_snapshot', pageId: 'owned_page', documentId: 'owned_document',
  generation: 1, inputRevision: 0, observationSource: 'browser-dom', nodes: [], text: 'owned page' });

test('new browser URL projection removes credentials and complete fragment, hides secret query values, keeps ordinary pagination', () => {
  const clean = publicURL(url.replace('https://', 'https://owned-user:owned-password@'));
  assertSafe(clean); assert.ok(!clean.includes('owned-user')); assert.ok(!clean.includes('owned-password'));
  const value = new URL(clean); assert.equal(value.hash, ''); assert.equal(value.searchParams.get('page'), '2');
  for (const key of ['api_key', 'key', 'auth', 'authorization', 'access_token']) assert.equal(value.searchParams.get(key), '[redacted]');
});

test('real backend snapshot and tab projections apply URL filtering before becoming observations', async () => {
  const wc = new EventEmitter(), page = new EventEmitter();
  Object.assign(page, { url: () => url, title: async () => 'owned', isClosed: () => false });
  const backend = new BrowserPageBackend(wc, { mode: 'playwright', getPage: () => page, getContext: () => ({ pages: () => [page] }) });
  backend.bindPage(page); page.emit('dialog', { type: () => 'alert', message: () => 'owned prompt' });
  try {
    const snap = await backend.snapshot(), tabs = await backend.tabs();
    assertSafe(snap); assertSafe(tabs); assert.equal(new URL(snap.url).hash, '');
    assert.equal(new URL(tabs.tabs[0].url).searchParams.get('page'), '2');
  } finally { backend.dispose(); }
});

test('new browser tool snapshots, tab results and public call events hide URL secrets without rewriting dispatched navigation', async () => {
  const events = [], inputs = [], replies = ['browser_snapshot', 'browser_tabs', 'browser_tab'];
  const result = await runToolLoop({ messages: [], approve: async () => true, onEvent: event => events.push(event),
    deps: { browserSnapshot: async () => snapshot(), browserTabs: async () => ({ ok: true, tabs: [{ url, pageId: 'owned_page' }] }),
      browserAct: async (_id, action) => { inputs.push(action); return { ok: true, actionApplied: true }; } },
    callModel: async () => {
      const name = replies.shift();
      return name ? { tool_calls: [{ id: name, function: { name,
        arguments: JSON.stringify({ botId: 'alpha', ...(name === 'browser_tab' ? { command: 'new', url } : {}) }) } }] } : { content: 'done' };
    } });
  assertSafe(events); assertSafe(result.calls);
  for (const message of result.messages.filter(value => value.role === 'tool')) assertSafe(message);
  assert.equal(inputs.length, 1); assert.equal(inputs[0].url, url);
  assert.equal(new URL(result.calls[2].args.url).searchParams.get('page'), '2');
});

test('persisted new browser history stores no query, fragment, input value or dialog input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-url-history-'));
  try {
    const history = new ToolHistory(dir);
    history.record({ type: 'call', name: 'browser_tab', args: { botId: 'alpha', url } });
    history.record({ type: 'call', name: 'browser_fill', args: { botId: 'alpha', value: 'owned-private-fill' } });
    history.record({ type: 'call', name: 'browser_dialog', args: { botId: 'alpha', promptText: 'owned-private-prompt' } });
    const saved = JSON.parse(fs.readFileSync(history.file, 'utf8'));
    assertSafe(saved); assert.equal(saved.events[0].args.url, 'https://owned.test/account');
    assert.ok(!JSON.stringify(saved).includes('owned-private-fill')); assert.ok(!JSON.stringify(saved).includes('owned-private-prompt'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
