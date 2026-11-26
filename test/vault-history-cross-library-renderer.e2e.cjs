'use strict';

// Real Chromium layout, with two synthetic libraries. No desktop profile, server or model.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');

async function main() {
  const executablePath = process.env.CHROME_EXECUTABLE || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 720 }, offline: true });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<style>body{display:flex;height:100vh;margin:0}#sidebar,#chat-panel{display:flex;min-height:0}#sidebar{width:280px}#chat-panel{flex:1}</style><aside id="sidebar"><div data-openbot-unified-workspace-sidebar></div></aside><main id="chat-panel"><div data-openbot-unified-workspace-content></div></main>');
    await page.addStyleTag({ path: path.resolve(__dirname, '../renderer/openbot-unified-workspace.css') });
    await page.addScriptTag({ path: path.resolve(__dirname, '../renderer/openbot-session-execution-view.js') });
    await page.addScriptTag({ path: path.resolve(__dirname, '../renderer/openbot-unified-workspace.js') });
    await page.evaluate(() => {
      const scope = { spaceId: 'personal', scopeRevision: 1 };
      const botRef = { type: 'BotInstanceRef', id: 'fixture-owner' };
      const thread = { type: 'Thread', kind: 'chat', id: 'shared-id', title: 'Same title', botRef,
        importedSession: { schema: 'botstudio.local-vault-session/1', sourceConversationId: 'session' },
        messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 'shared-id' } };
      const indexThread = { ...thread, kind:'task', id:'index-id', title:'Imported index',
        importedSession:{ ...thread.importedSession, sourceConversationId:'index', transcript:'index-only' },
        messageSourceRef:{ ...thread.messageSourceRef, nativeId:'index-id' } };
      const newThread = { ...thread, kind:'task', id:'new-id', title:'Fresh session', importedSession:undefined,
        messageSourceRef:{ ...thread.messageSourceRef, nativeId:'new-id' } };
      let created = false;
      const msg = position => ({ id: 'msg-' + position, role: 'user', text: [20, 71].includes(position) ? 'A repeated phrase' : 'Synthetic message ' + position });
      const hits = [['a','Library A',20],['b','Library B',20],['b','Library B',71]].map(([vaultId,vaultName,position]) => ({
        vaultId, vaultName, threadId: thread.id, messageId: msg(position).id, botRef, botName: 'Named owner', title: thread.title,
        snippet: 'A repeated phrase', matchStart: 2, matchEnd: 10, snapshot: 'fixture-snapshot'
      }));
      window.evidence = { searches: [], opened: [], acknowledged: [], commands: [], reads: [], ready: false };
      window.fixtureTarget = (id, fields) => window.deliver(Object.assign({ requestId: id, vaultId:'b',
        threadId:thread.id, messageId:'msg-71', botRef, query:'repeated', canReturn:true }, fields));
      const bridge = {
        unifiedWorkspaceState: async () => ({ ok:true, ...scope, bots:[{ ...botRef, name:'Named owner' }],
          threads:created ? [thread,indexThread,newThread] : [thread,indexThread], preferences:{} }),
        unifiedWorkspaceDetail: async ({ ref }) => ({ ok:true, ...scope,
          entity:ref.id === indexThread.id ? indexThread : ref.id === newThread.id ? newThread : thread,
          messages:[], draft:{text:ref.id === thread.id ? 'saved draft' : ''} }),
        unifiedWorkspaceImportedHistory: async input => {
          evidence.reads.push(input);
          if (window.holdRead) await new Promise(resolve => { window.releaseRead = resolve; });
          if (input.threadId === indexThread.id) {
            return { ok:true, ...scope, threadId:indexThread.id, items:[], available:false };
          }
          const size = 160;
          const start = input.anchor ? Math.min(size-24, Math.max(0, Number(input.anchor.slice(4))-12)) :
            input.cursor ? Number(input.cursor.slice(1)) : size-24;
          const items = Array.from({length: Math.min(24, size - start)}, (_, i) => msg(start + i));
          return { ok:true, ...scope, threadId:thread.id, items, coverage:'projected', totalItems:size, available:true,
            anchorMessageId:input.anchor || null, nextCursor:start > 0 ? 'p'+Math.max(0,start-24) : null, newerCursor:start + items.length < size ? 'n'+(start+items.length) : null };
        },
        searchVaultHistories: async input => {
          evidence.searches.push(input);
          return input.cursor ? {ok:true, results:[{...hits[2],messageId:'msg-151'}], hasMore:false, unavailable:[]} :
            {ok:true, results:hits, nextCursor:'opaque', hasMore:true, unavailable:[]};
        },
        openVaultHistoryHit: async input => {
          evidence.opened.push(input);
          const id = 'req-' + evidence.opened.length;
          const result = new Promise(resolve => { window.onReceipt = resolve; });
          window.fixtureTarget(id, input);
          return result;
        },
        onVaultHistoryTargetCancelled: listener => { window.cancelTarget = listener; return () => {}; },
        onVaultHistoryReturn: listener => { window.restoreSearch = listener; return () => {}; },
        returnVaultHistorySearch: async () => { window.restoreSearch(); return {ok:true}; },
        onVaultHistoryTarget: listener => { window.deliver = listener; return () => {}; },
        vaultHistoryTargetReady: () => { evidence.ready = true; },
        finishVaultHistoryTarget: reply => { evidence.acknowledged.push(reply); if (window.onReceipt) window.onReceipt(reply); return {ok:true}; },
        unifiedWorkspaceCommand: async input => {
          evidence.commands.push(input);
          if (input.action === 'createThread') {
            await new Promise(resolve => { window.releaseCreate = resolve; });
            created = true;
            return { ok:true, ...scope, entity:newThread };
          }
          return { ok:true, ...scope };
        }
      };
      window.workspace = OpenBotUnifiedWorkspace.init({ bridge, getScope: () => scope,
        sidebarMount:document.querySelector('[data-openbot-unified-workspace-sidebar]'),
        contentMount:document.querySelector('[data-openbot-unified-workspace-content]') });
    });
    await page.waitForFunction(() => evidence.ready);
    await page.locator('[data-ouw-vault-history-search-toggle]').click();
    await page.locator('[data-ouw-vault-history-search-input]').fill('repeated');
    const hit = page.locator('[data-ouw-vault-history-search-hit][data-vault-id="b"][data-message-id="msg-71"]');
    await hit.waitFor();
    assert.equal(await page.locator('[data-ouw-vault-history-thread-group]').count(), 2);
    assert.equal(await page.locator('[data-ouw-vault-history-search-hit]').count(), 3);
    await page.locator('[data-ouw-vault-search-more]').focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-message-id="msg-151"]').waitFor();
    assert.equal(await page.evaluate(() => evidence.searches.at(-1).cursor), 'opaque');
    await page.locator('[data-ouw-vault-search-previous]').click();
    await hit.waitFor();
    await hit.click();
    await page.waitForFunction(() => evidence.acknowledged.length === 1);
    const receipt = await page.evaluate(() => evidence.acknowledged[0]);
    assert.deepEqual(receipt, {requestId:'req-1',ok:true,threadId:'shared-id',messageId:'msg-71'});
    assert.equal(await page.locator('[data-ouw-imported-history-anchor-active]').getAttribute('data-ouw-imported-history-item'), 'msg-71');
    assert.equal(await page.locator('[data-ouw-imported-history-anchor-active] mark').textContent(), 'repeated');
    assert.match(await page.locator('.ouw-composer-label').textContent(), /Named owner/);
    await page.locator('[data-ouw-vault-history-return]').click();
    assert.equal(await hit.evaluate(node => node === document.activeElement), true);
    async function pageIn(direction) {
      const control = direction === 'older' ? '[data-ouw-imported-history-more]' : '[data-ouw-imported-history-newer]';
      const count = await page.evaluate(() => evidence.reads.length);
      await page.locator(control).evaluate(node => node.click());
      await page.waitForFunction(n => evidence.reads.length > n, count);
    }
    const mounted = page.locator('[data-ouw-imported-history-item]');
    const oldFirst = mounted.first();
    const oldId = await oldFirst.getAttribute('data-ouw-imported-history-item');
    const oldRow = page.locator('[data-ouw-imported-history-item="'+oldId+'"]');
    const oldTop = await oldRow.evaluate(node => node.getBoundingClientRect().y);
    await pageIn('older');
    assert.equal(await mounted.count(), 48);
    assert.ok(Math.abs(oldTop - await oldRow.evaluate(node => node.getBoundingClientRect().y)) <= 2);
    await pageIn('newer');
    assert.equal(await mounted.count(), 72);
    await pageIn('newer');
    assert.equal(await mounted.count(), 72);
    assert.equal(await mounted.last().getAttribute('data-ouw-imported-history-item'), 'msg-130');
    await pageIn('older');
    assert.equal(await mounted.count(), 72);
    assert.equal(await mounted.first().getAttribute('data-ouw-imported-history-item'), 'msg-35');
    const input = page.locator('.ouw-composer-host textarea');
    assert.equal(await input.inputValue(), 'saved draft');
    await input.fill('keep this local edit');
    await page.evaluate(() => fixtureTarget('duplicate', {messageId:'msg-20'}));
    await page.waitForFunction(() => evidence.acknowledged.length === 2);
    assert.equal(await input.inputValue(), 'keep this local edit');
    await page.evaluate(() => fixtureTarget('wrong-bot', {botRef:{type:'BotInstanceRef',id:'other'}}));
    await page.waitForFunction(() => evidence.acknowledged.length === 3);
    assert.equal(await page.evaluate(() => evidence.acknowledged[2].ok), false);
    assert.equal(await page.locator('[data-ouw-imported-history-anchor-active]').getAttribute('data-ouw-imported-history-item'), 'msg-20');
    await page.evaluate(() => fixtureTarget('graph-node', {messageId:null, query:undefined}));
    await page.waitForFunction(() => evidence.acknowledged.length === 4);
    assert.deepEqual(await page.evaluate(() => evidence.acknowledged[3]), {requestId:'graph-node', ok:true, threadId:'shared-id', messageId:null});
    assert.equal(await page.locator('[data-ouw-imported-history-anchor-active]').count(), 0);
    assert.equal(await mounted.last().getAttribute('data-ouw-imported-history-item'), 'msg-159');
    assert.equal(await input.inputValue(), 'keep this local edit');
    await page.evaluate(() => {
      window.holdRead = true;
      fixtureTarget('old-target', {messageId:'msg-20'});
    });
    await page.waitForFunction(() => typeof window.releaseRead === 'function');
    await page.evaluate(() => { cancelTarget({requestId:'old-target'}); window.holdRead=false; window.releaseRead(); });
    await page.waitForFunction(() => evidence.acknowledged.length === 5);
    assert.equal(await page.evaluate(() => evidence.acknowledged[4].code), 'VAULT_TARGET_SUPERSEDED');
    assert.equal(await page.locator('[data-ouw-imported-history-anchor-active]').count(), 0);
    assert.deepEqual(await page.evaluate(() => evidence.commands.map(item => item.action)
      .filter(action => action !== 'saveDraft' && action !== 'savePreferences')), []);
    assert.equal(await page.evaluate(() => evidence.opened[0].snapshot), 'fixture-snapshot');
    assert.equal(await hit.count(), 1);
    const searchToggle = page.locator('[data-ouw-vault-history-search-toggle]');
    if (await hit.isVisible()) await searchToggle.click();

    await page.evaluate(() => fixtureTarget('index-graph-node', {threadId:'index-id', messageId:null, query:undefined}));
    await page.waitForFunction(() => evidence.acknowledged.length === 6);
    assert.deepEqual(await page.evaluate(() => evidence.acknowledged[5]),
      {requestId:'index-graph-node', ok:true, threadId:'index-id', messageId:null});
    const notice = page.locator('[data-ouw-imported-index-notice]');
    await notice.waitFor();
    await notice.locator('[data-ouw-vault-history-return]').waitFor();
    assert.equal(await input.isVisible(), false, 'An index-only thread has no editable composer');
    await page.locator('[data-ouw-session-view="execution"]').click();
    assert.equal(await notice.isVisible(), true, 'Both tabs explain the continuation limit');
    assert.equal(await input.isVisible(), false);
    const create = notice.locator('[data-ouw-imported-start-new]');
    await create.click();
    await page.waitForFunction(() => typeof window.releaseCreate === 'function');
    await page.locator('[data-ouw-session-view="conversation"]').click();
    assert.equal(await create.isDisabled(), true, 'Repainting must preserve the pending create request');
    await page.evaluate(() => window.releaseCreate());
    await input.waitFor();
    assert.equal(await input.inputValue(), '');
    await input.fill('A new subject');
    await page.locator('[data-ouw-thread-send]').click();
    const requests = await page.evaluate(() => evidence.commands.filter(item => ['createThread','sendThread'].includes(item.action)));
    assert.deepEqual(requests.map(item => item.action), ['createThread','sendThread']);
    assert.deepEqual(requests[0].botRef, {type:'BotInstanceRef',id:'fixture-owner'});
    assert.equal(requests[1].threadId, 'new-id');
    assert.deepEqual(errors, []);
    console.log('PASS cross-library exact navigation, paging, draft preservation, and index-only navigation, composer visibility and new-session routing');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
