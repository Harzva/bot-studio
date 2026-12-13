'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const html = 'file://' + path.join(root, 'renderer/index.html');
const chromePath = process.env.OPENBOT_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const evidence = process.env.APP_USE_UI_EVIDENCE_DIR
  ? path.resolve(process.env.APP_USE_UI_EVIDENCE_DIR)
  : path.resolve(root, '../../research/owner-receipt-ui-r1');
const approvalEvidence = process.env.APP_USE_UI_APPROVAL_EVIDENCE_DIR
  ? path.resolve(process.env.APP_USE_UI_APPROVAL_EVIDENCE_DIR)
  : evidence;
fs.mkdirSync(evidence, { recursive: true });
fs.mkdirSync(approvalEvidence, { recursive: true });

function fixtureInit() {
  window.__bridgeListeners = Object.create(null);
  window.__lastToolApproval = null;
  window.__lastToolApprovalResolved = false;
  window.__toolApproveCalls = [];
  window.__cancelTaskCalls = [];
  function emitToolApprovalResolved(approval, allow, reason) {
    if (!approval || window.__lastToolApprovalResolved) return;
    window.__lastToolApprovalResolved = true;
    var listener = window.__bridgeListeners.onToolEvent;
    if (typeof listener === 'function') listener({
      type: 'approval-resolved', id: approval.id, botId: approval.botId, runId: approval.runId,
      ok: !!allow, reason: reason || (allow ? 'Approved in headless fixture' : 'Denied in headless fixture')
    });
  }
  window.__resolvePendingAppUseBind = function (result) {
    window.__appUsePendingBind = false;
    if (result && result.ok === true && result.binding) {
      window.__appUseBindings = window.__appUseBindings.filter(function (item) { return item.bindingId !== result.binding.bindingId; }).concat([result.binding]);
    }
    window.__appUseBindResolvers.splice(0).forEach(function (resolve) { resolve(result); });
  };
  var fixtureBot = {id:'app-use-fixture',name:'Fixture Bot',avatar:'pal-sprout',color:'#5b8cff',model:'fixture',persona:'',messages:[],files:[],skills:[],channels:{},memory:{profile:'',journal:[]}};
  var fixtureState = {version:4,activeId:fixtureBot.id,primaryBotId:fixtureBot.id,view:'chat',botMode:'all',bots:[fixtureBot],shared:{files:[],skills:[]}};
  window.grokbot = new Proxy({}, { get: function (target, key) {
    if (key === 'then') return undefined;
    if (Object.prototype.hasOwnProperty.call(target,key)) return target[key];
    if (key === 'isDesktop') return true;
    if (key === 'platform') return 'darwin';
    if (key === 'uiLanguage') return new URLSearchParams(location.search).get('uiLanguage') || 'en';
    if (key === 'loadState') return function () { return Promise.resolve(structuredClone(fixtureState)); };
    if (key === 'saveState') return function (next) { fixtureState=structuredClone(next); return Promise.resolve({ok:true}); };
    if (key === 'info') return function () { return Promise.resolve({version:'fixture'}); };
    if (key === 'getConfig') return function () { return Promise.resolve({hasKey:false,profiles:[],model:'fixture'}); };
    if (key === 'channelStatus') return function () { return Promise.resolve({}); };
    if (key === 'listTasks') return function () { return Promise.resolve({ok:true,tasks:[]}); };
    if (key === 'listAgents') return function () { return Promise.resolve({ok:true,agents:[]}); };
    if (key === 'unifiedWorkspaceState') return function (scope) { return Promise.resolve({ok:true,spaceId:scope.spaceId,scopeRevision:scope.scopeRevision,roots:[],projects:[],tasks:[],threads:[],bots:[]}); };
    if (key === 'replySpeechStatus' || key === 'stopReplySpeech') return function () { return Promise.resolve({ok:true,status:{available:false,state:'idle',revision:0}}); };
    if (key === 'superbotStatus' || key === 'superbotSetEnabled') return function () { return Promise.resolve({enabled:false}); };
    if (key === 'appUseManage') return target[key];
    if (key === 'onToolApproval') return function (listener) { window.__bridgeListeners.onToolApproval = listener; return function () {}; };
    if (key === 'onToolEvent') return function (listener) { window.__bridgeListeners.onToolEvent = listener; return function () {}; };
    if (key === 'toolApprove') return function (request) {
      var copy = JSON.parse(JSON.stringify(request));
      window.__toolApproveCalls.push(copy);
      if (window.__lastToolApproval && window.__lastToolApproval.id === request.id) {
        emitToolApprovalResolved(window.__lastToolApproval, request.allow === true);
      }
      return Promise.resolve({ ok: true });
    };
    if (key === 'cancelTask') return function (taskId) {
      window.__cancelTaskCalls.push(String(taskId || ''));
      return Promise.resolve({ ok: true });
    };
    if (typeof key === 'string' && /^on[A-Z]/.test(key)) return function () { return function () {}; };
    return function () { return Promise.resolve(undefined); };
  } });
  window.__appUseBindings = [];
  window.__appUseCalls = [];
  window.__appUseNextBind = null;
  window.__appUsePendingBind = false;
  window.__appUseBindResolvers = [];
  window.__appUseNextStop = null;
  window.__appUseNextStopWatch = null;
  window.__appUsePendingStopWatch = false;
  window.__appUseStopWatchResolvers = [];
  window.__appUseReceiptPages = {};
  window.__appUseReceiptDetails = {};
  window.__appUseNextReceiptPage = null;
  window.__appUseNextReceiptDetail = null;
  window.__appUseNextResolveReceipt = null;
  window.__appUsePendingAction = '';
  window.__appUseActionResolvers = [];
  window.__markAppUseReceiptResolved = function (requestId) {
    Object.keys(window.__appUseReceiptPages).forEach(function (key) {
      var page = window.__appUseReceiptPages[key];
      if (!page || !Array.isArray(page.receipts)) return;
      page.receipts = page.receipts.map(function (summary) {
        return summary.intentRef && summary.intentRef.requestId === requestId
          ? Object.assign({}, summary, { hasUserResolution: true, status: summary.status })
          : summary;
      });
    });
  };
  function applyStopWatchResult(request, result) {
    if (!result || result.ok !== true || !result.watch) return;
    window.__appUseBindings = window.__appUseBindings.map(function (binding) {
      if (binding.bindingId !== request.bindingId || !Array.isArray(binding.watches)) return binding;
      return Object.assign({}, binding, {
        watches: binding.watches.map(function (watch) {
          return watch.watchRef === request.watchRef ? result.watch : watch;
        })
      });
    });
  }
  window.__resolvePendingStopWatch = function () {
    window.__appUsePendingStopWatch = false;
    window.__appUseStopWatchResolvers.splice(0).forEach(function (pending) {
      applyStopWatchResult(pending.request, pending.result);
      pending.resolve(pending.result);
    });
  };
  var managementFixture = {
    appUseManage: function (request) {
      var copy = JSON.parse(JSON.stringify(request));
      window.__appUseCalls.push(copy);
      if (request.action === 'list') return Promise.resolve({ ok: true, bindings: window.__appUseBindings.slice() });
      if (request.action === 'receipts') {
        if (window.__appUseNextReceiptPage) {
          var nextPage = window.__appUseNextReceiptPage;
          window.__appUseNextReceiptPage = null;
          return Promise.resolve(nextPage);
        }
        var pageKey = request.bindingId + '|' + (request.cursor || '');
        return Promise.resolve(window.__appUseReceiptPages[pageKey] || { ok: true, receipts: [], nextCursor: null, total: 0 });
      }
      if (request.action === 'receipt') {
        if (window.__appUsePendingAction === 'receipt') {
          return new Promise(function (resolve) {
            window.__appUseActionResolvers.push({ action: 'receipt', request: copy, resolve: resolve,
              lateResult: window.__appUseNextReceiptDetail || window.__appUseReceiptDetails[request.requestId] });
            window.__appUseNextReceiptDetail = null;
          });
        }
        if (window.__appUseNextReceiptDetail) {
          var nextDetail = window.__appUseNextReceiptDetail;
          window.__appUseNextReceiptDetail = null;
          return Promise.resolve(nextDetail);
        }
        return Promise.resolve(window.__appUseReceiptDetails[request.requestId] || { ok: false, code: 'APP_USE_RECEIPT_NOT_FOUND' });
      }
      if (request.action === 'resolve_receipt') {
        if (window.__appUsePendingAction === 'resolve_receipt') {
          return new Promise(function (resolve) {
            window.__appUseActionResolvers.push({ action: 'resolve_receipt', request: copy, resolve: resolve,
              lateResult: window.__appUseNextResolveReceipt });
            window.__appUseNextResolveReceipt = null;
          });
        }
        if (window.__appUseNextResolveReceipt) {
          var nextResolution = window.__appUseNextResolveReceipt;
          window.__appUseNextResolveReceipt = null;
          return Promise.resolve(nextResolution);
        }
        var stored = window.__appUseReceiptDetails[request.requestId];
        if (!stored || stored.ok !== true || !stored.receipt) return Promise.resolve({ ok: false, code: 'APP_USE_RECEIPT_NOT_FOUND' });
        var updated = JSON.parse(JSON.stringify(stored.receipt));
        if (!updated.userResolution) updated.userResolution = { kind: request.resolution, statement: request.statement, at: 1730000000000 };
        window.__appUseReceiptDetails[request.requestId] = { ok: true, receipt: updated };
        window.__markAppUseReceiptResolved(request.requestId);
        return Promise.resolve({ ok: true, receipt: updated });
      }
      if (request.action === 'stop_watch') {
        var stopWatchResult = window.__appUseNextStopWatch;
        window.__appUseNextStopWatch = null;
        if (!stopWatchResult) {
          var sourceBinding = window.__appUseBindings.find(function (item) { return item.bindingId === request.bindingId; });
          var sourceWatch = sourceBinding && Array.isArray(sourceBinding.watches)
            ? sourceBinding.watches.find(function (item) { return item.watchRef === request.watchRef; })
            : null;
          stopWatchResult = sourceWatch
            ? { ok: true, watch: Object.assign({}, sourceWatch, { state: 'canceled', reason: 'APP_USE_WATCH_STOPPED' }) }
            : { ok: false, code: 'APP_USE_WATCH_SCOPE_DENIED' };
        }
        if (window.__appUsePendingStopWatch) {
          return new Promise(function (resolve) {
            window.__appUseStopWatchResolvers.push({ request: copy, result: stopWatchResult, resolve: resolve });
          });
        }
        applyStopWatchResult(copy, stopWatchResult);
        return Promise.resolve(stopWatchResult);
      }
      if (request.action === 'bind') {
        if (window.__appUsePendingBind) return new Promise(function (resolve) { window.__appUseBindResolvers.push(resolve); });
        var result = window.__appUseNextBind;
        window.__appUseNextBind = null;
        if (result && result.ok && result.binding) {
          window.__appUseBindings = window.__appUseBindings.filter(function (item) { return item.bindingId !== result.binding.bindingId; }).concat([result.binding]);
          return Promise.resolve(result);
        }
        return Promise.resolve(result || { ok: false, code: 'APP_USE_UNAVAILABLE' });
      }
      if (request.action === 'revoke') {
        window.__appUseBindings = window.__appUseBindings.map(function (item) {
          return item.bindingId === request.bindingId
            ? Object.assign({}, item, { status: 'revoked', revision: item.revision + 1, capabilities: [] })
            : item;
        });
        return Promise.resolve({ ok: true });
      }
      if (request.action === 'stop') {
        var stopResult = window.__appUseNextStop;
        window.__appUseNextStop = null;
        if (stopResult) return Promise.resolve(stopResult);
        emitToolApprovalResolved(window.__lastToolApproval, false, 'Canceled by binding manager stop');
        var pendingActions = window.__appUseActionResolvers.splice(0);
        window.__appUsePendingAction = '';
        pendingActions.forEach(function (pendingAction) {
          setTimeout(function () {
            if (pendingAction.action === 'resolve_receipt' && pendingAction.lateResult && pendingAction.lateResult.ok) {
              var resolvedReceipt = JSON.parse(JSON.stringify(pendingAction.lateResult.receipt));
              window.__appUseReceiptDetails[pendingAction.request.requestId] = { ok: true, receipt: resolvedReceipt };
              window.__markAppUseReceiptResolved(pendingAction.request.requestId);
            }
            pendingAction.resolve(pendingAction.lateResult || { ok: false, code: 'APP_USE_OPERATION_STOPPED' });
          }, 90);
        });
        var pending = window.__appUseBindResolvers.splice(0);
        window.__appUsePendingBind = false;
        pending.forEach(function (resolve) {
          setTimeout(function () { resolve({ ok: true, binding: window.__lateAppUseBinding }); }, 120);
        });
        return Promise.resolve({ ok: true, stopped: pending.length > 0 || pendingActions.length > 0 });
      }
      return Promise.resolve({ ok: false, code: 'APP_USE_UNAVAILABLE' });
    }
  };
  // Match the actual preload namespace. A second invented bridge hid a real
  // packaged-app failure even while every mocked interaction passed.
  window.grokbot.appUseManage = managementFixture.appUseManage;
}

function fixtureBinding(id, bundleId, label, capabilities, adapter) {
  return {
    bindingId: id,
    revision: 1,
    application: { bundleId: bundleId },
    status: 'active',
    capabilities: capabilities,
    adapter: adapter || { id: 'desktop', compatibility: 'supported', capabilities: ['read_visible', 'act'] },
    label: label || ''
  };
}

function fixtureWatch(sequence, overrides) {
  const suffix = String(sequence).padStart(12, '0');
  return Object.assign({
    watchRef: 'app-use-watch:00000000-0000-4000-8000-' + suffix,
    revision: 1,
    state: 'active',
    scopeKind: 'window',
    reason: '',
    attempts: 0,
    successfulTicks: 0,
    skippedTicks: 0,
    asOf: 123456.5,
    remainingMilliseconds: 590000,
    nextDue: null,
    pausedSince: null,
    expiryUnchecked: true
  }, overrides || {});
}

function fixtureIntentRef(epoch, suffix, hex) {
  return {
    journalEpoch: epoch,
    requestId: 'app-use:' + epoch + ':' + suffix,
    digest: (hex || 'a').repeat(64)
  };
}

function fixtureReceiptSummary(intentRef, status, hasUserResolution, timestamp) {
  return {
    intentRef: intentRef,
    status: status || 'unknown',
    createdAt: timestamp || 1730000000000,
    updatedAt: timestamp || 1730000000000,
    errorCode: 'APP_USE_DISPATCH_INTERRUPTED',
    sourceBindingRevision: 2,
    hasUserResolution: !!hasUserResolution
  };
}

function fixtureReceiptDetail(intentRef, extras) {
  return Object.assign({
    intentRef: intentRef,
    status: 'unknown',
    body: 'Original message',
    createdAt: 1730000000000,
    updatedAt: 1730000001000,
    errorCode: 'APP_USE_DISPATCH_INTERRUPTED',
    sourceBindingRevision: 2,
    accountLabel: 'Work profile',
    conversationLabel: 'Project notes',
    userResolution: null
  }, extras || {});
}

async function openPanel(page) {
  await page.locator('#btn-more').click();
  await page.locator('#menu-app-use').click();
  await page.locator('.app-use-dialog[open]').waitFor();
}

async function dispatchOwnerBindingApproval(page, id, botId, appLabel) {
  const approval = {
    id: id,
    botId: botId,
    runId: 'app-use-management-' + id,
    name: 'app_use',
    title: '绑定应用',
    summary: appLabel + ' window selection',
    risk: 'confirm',
    args: { application: appLabel, capabilities: ['read_visible'] }
  };
  await page.evaluate(function (request) {
    if (!window.__bridgeListeners || typeof window.__bridgeListeners.onToolApproval !== 'function') {
      throw new Error('Actual tool:approval listener was not registered');
    }
    window.__lastToolApproval = request;
    window.__lastToolApprovalResolved = false;
    window.__bridgeListeners.onToolApproval(request);
  }, approval);
  return approval;
}

async function assertCleanStartup(page) {
  await page.waitForFunction(() => document.querySelector('#chat-input') && document.querySelector('#bot-list')?.textContent.includes('Fixture Bot'));
  const error = await page.locator('body').evaluate(body => Array.from(body.querySelectorAll('div')).find(node => /^(Startup failed:|启动失败：)/.test(node.textContent.trim()))?.textContent || '');
  assert.equal(error, '', 'production shell must not show a startup failure');
  const bodyText = await page.locator('body').textContent();
  assert(!/工作空间列表已过期|The workspace list is stale|Speech did not finish|朗读未完成/.test(bodyText), 'fixture must preserve a healthy workspace and idle speech shell');
}

async function installReceiptFixtures(page, bindings, pages, details) {
  await page.evaluate(function (fixture) {
    window.__appUseBindings = fixture.bindings;
    window.__appUseReceiptPages = fixture.pages;
    window.__appUseReceiptDetails = fixture.details;
  }, { bindings: bindings, pages: pages, details: details });
}

(async function run() {
  assert(fs.existsSync(chromePath), 'Set OPENBOT_CHROME_PATH to an installed Chrome executable');
  const browser = await chromium.launch({ headless: true, executablePath: chromePath, args: ['--no-sandbox'] });
  const errors = [];
  const checks = [];
  const check = function (name) { checks.push(name); console.log('PASS ' + name); };
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
    await context.addInitScript(fixtureInit);
    const page = await context.newPage();
    page.on('pageerror', function (error) { errors.push(error.message); });
    await page.goto(html + '?uiLanguage=en', { waitUntil: 'domcontentloaded' });
    await assertCleanStartup(page);
    assert.equal(await page.evaluate(function () { return typeof window.openbot; }), 'undefined', 'only the actual grokbot preload namespace may supply management');
    await page.locator('#menu-app-use').waitFor({ state: 'attached' });
    await page.locator('#btn-more').click();
    await page.screenshot({ path: path.join(evidence, 'bound-apps-menu-dark-en.png'), animations: 'disabled' });
    await page.locator('#menu-app-use').click();
    await page.locator('.app-use-dialog[open]').waitFor();
    await page.locator('.app-use-empty').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.app-use-access-choice input[value="read_visible"]').isChecked(), true);
    assert.equal(await page.locator('.app-use-bind').isEnabled(), true);
    assert.equal(await page.locator('.app-use-stop-operation').count(), 0, 'idle UI must not imply a global app-operation stop');
    assert.equal(await page.locator('.app-use-cancel-operation').isVisible(), false);
    check('More menu uses the actual grokbot preload namespace and opens a Bot-scoped empty dialog with read-only default');

    const mappedErrors = await page.evaluate(function () {
      return {
        busy: window.OpenBotAppUse.errorCopy({ code: 'APP_USE_MANAGEMENT_BUSY' }, 'bind'),
        closed: window.OpenBotAppUse.errorCopy({ code: 'APP_USE_MANAGEMENT_CLOSED' }, 'list'),
        unavailable: window.OpenBotAppUse.errorCopy({ code: 'MAC_COMPUTER_UNAVAILABLE' }, 'bind'),
        passive: window.OpenBotAppUse.errorCopy({ code: 'MAC_COMPUTER_PASSIVE_UNSUPPORTED' }, 'bind'),
        fused: window.OpenBotAppUse.errorCopy({ code: 'MAC_COMPUTER_FUSED' }, 'bind'),
        cleanup: window.OpenBotAppUse.errorCopy({ code: 'AGENT_CLEANUP_FAILED' }, 'stop')
      };
    });
    assert.match(mappedErrors.busy, /still finishing/i);
    assert.match(mappedErrors.closed, /closing/i);
    assert.match(mappedErrors.unavailable, /temporarily unavailable/i);
    assert.match(mappedErrors.passive, /does not support read-only/i);
    assert.match(mappedErrors.fused, /still finishing/i);
    assert.match(mappedErrors.cleanup, /stays open; retry cancellation/i);
    check('Unavailable, busy, unsupported read-only, and cleanup states use concise product language');

    await page.evaluate(function () {
      window.__appUseNextBind = { ok: true, binding: {
        bindingId: 'binding-safari-1', revision: 1, application: { bundleId: 'com.apple.Safari' },
        status: 'active', capabilities: ['read_visible'], adapter: { id: 'desktop', compatibility: 'supported', capabilities: ['read_visible', 'act'] }, label: 'Safari'
      } };
    });
    await page.locator('.app-use-bind').click();
    await page.locator('.app-use-binding-name').filter({ hasText: 'Safari' }).waitFor({ state: 'visible' });
    let bindCall = await page.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'bind'; }).at(-1); });
    assert.deepEqual(Object.keys(bindCall).sort(), ['action', 'botId', 'capabilities']);
    assert.deepEqual(bindCall.capabilities, ['read_visible']);
    assert(!JSON.stringify(bindCall).match(/pid|path|window|target/i));
    assert.equal((await page.locator('body').innerText()).includes('com.apple.Safari'), false);
    assert.equal((await page.locator('.app-use-dialog').innerHTML()).includes('binding-safari-1'), false);
    check('Bind sends only Bot scope and chosen capability; internal app identity stays out of rendered UI');

    await page.locator('.app-use-access-choice input[value="act"]').check();
    await page.evaluate(function () { window.__appUseNextBind = { ok: false, code: 'WECHAT_COMPATIBILITY_UNVERIFIED' }; });
    await page.locator('.app-use-bind').click();
    await page.locator('.app-use-status').filter({ hasText: 'WeChat supports passive read-only access' }).waitFor({ state: 'visible' });
    bindCall = await page.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'bind'; }).at(-1); });
    assert.deepEqual(bindCall.capabilities, ['read_visible', 'act']);
    assert.equal((await page.locator('.app-use-status').innerText()).includes('WECHAT_COMPATIBILITY_UNVERIFIED'), false);
    assert.equal(await page.locator('.app-use-access-choice input[value="act"]').isChecked(), true, 'the UI must not silently downgrade a refused capability');
    check('WeChat capability refusal is explicit and does not silently switch the chosen access level');

    await page.locator('.app-use-access-choice input[value="read_visible"]').check();
    await page.evaluate(function () {
      window.__appUseNextBind = { ok: true, binding: {
        bindingId: 'binding-wechat-2', revision: 1, application: { bundleId: 'com.tencent.xinWeChat' },
        status: 'active', capabilities: ['read_visible'], adapter: { id: 'wechat', compatibility: 'UNVERIFIED', capabilities: ['read_visible'] }, label: ''
      } };
    });
    await page.locator('.app-use-bind').click();
    await page.locator('.app-use-binding-name').filter({ hasText: 'WeChat' }).waitFor({ state: 'visible' });
    await page.locator('.app-use-wechat-note').waitFor({ state: 'visible' });
    assert.equal((await page.locator('.app-use-wechat-note').innerText()).includes('account and conversation are unverified'), true);
    assert.equal(await page.locator('.app-use-dialog button').filter({ hasText: /^(read|send|watch|observe)(?: now)?$/i }).count(), 0, 'receipt review is not a read or send action');
    assert.equal(await page.locator('.app-use-binding').filter({ hasText: 'WeChat' }).locator('.app-use-receipts-open').innerText(), 'Send records');
    assert.equal((await page.locator('.app-use-dialog').innerText()).includes('Each task still needs approval.'), true);
    await page.screenshot({ path: path.join(evidence, 'bound-apps-dark-en.png'), animations: 'disabled' });
    check('WeChat displays its passive read-only and unverified account/conversation notice without read or send controls');

    assert.equal(await page.locator('.app-use-access-choice input[value="watch_visible"]').isVisible(), true);
    assert.match(await page.locator('.app-use-access-choice:has(input[value="watch_visible"])').innerText(), /visible window changes/i);
    await page.locator('.app-use-access-choice input[value="watch_visible"]').check();
    await page.evaluate(function () { window.__appUseNextBind = { ok: false, code: 'WECHAT_COMPATIBILITY_UNVERIFIED' }; });
    await page.locator('.app-use-bind').click();
    await page.locator('.app-use-status').filter({ hasText: 'WeChat supports passive read-only access only' }).waitFor({ state: 'visible' });
    bindCall = await page.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'bind'; }).at(-1); });
    assert.deepEqual(bindCall.capabilities, ['read_visible', 'watch_visible']);
    assert.equal(await page.locator('.app-use-access-choice input[value="watch_visible"]').isChecked(), true, 'unsupported watch access is not silently downgraded');
    assert.equal(await page.locator('.app-use-watch-item').count(), 0, 'a rejected WeChat watch must not be represented as an active watch');
    assert.equal(await page.locator('.app-use-binding').filter({ hasText: 'WeChat' }).locator('.app-use-binding-meta').innerText().then(function (text) { return text.includes('Observe visible window changes'); }), false);
    assert.doesNotMatch((await page.locator('.app-use-dialog').innerText()), /new messages|messages received|delivered|read receipt/i);
    check('Watch is a distinct opt-in capability; WeChat refusal stays explicit and creates no synthetic watch');

    await page.locator('.app-use-binding').filter({ hasText: 'WeChat' }).locator('.app-use-revoke').click();
    await page.locator('.app-use-confirm').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.app-use-confirm').innerText().then(function (text) { return text.includes('Remove this app from this Bot?'); }), true);
    await page.locator('.app-use-confirm button').filter({ hasText: 'Remove app' }).click();
    await page.locator('.app-use-status').filter({ hasText: 'App removed from this Bot.' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('.app-use-binding-name').count(), 2, 'the revoked binding remains visible for owner receipt review');
    const revokedWeChat = page.locator('.app-use-binding').filter({ hasText: 'WeChat' });
    assert.match(await revokedWeChat.locator('.app-use-binding-meta').innerText(), /Removed/);
    assert.equal(await revokedWeChat.locator('.app-use-receipts-open').innerText(), 'Send records');
    assert.equal(await revokedWeChat.locator('.app-use-revoke').count(), 0);
    const revokeCall = await page.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'revoke'; }).at(-1); });
    assert.deepEqual(Object.keys(revokeCall).sort(), ['action', 'bindingId', 'botId', 'revision']);
    assert.equal(revokeCall.revision, 1);
    check('Revoke requires in-panel confirmation and sends the current binding revision');

    await page.evaluate(function () {
      window.__lateAppUseBinding = {
        bindingId: 'stale-after-stop', revision: 1, application: { bundleId: 'com.apple.Notes' }, status: 'active',
        capabilities: ['read_visible'], adapter: { id: 'desktop', compatibility: 'supported', capabilities: ['read_visible'] }, label: 'Notes'
      };
      window.__appUsePendingBind = true;
      window.__appUseNextStop = { ok: false, code: 'AGENT_CLEANUP_FAILED' };
    });
    await page.locator('.app-use-bind').click();
    await page.locator('.app-use-cancel-operation').filter({ hasText: 'Cancel binding' }).waitFor({ state: 'visible' });
    await page.locator('.app-use-cancel-operation').click();
    await page.locator('.app-use-status').filter({ hasText: 'Could not confirm the app change was canceled.' }).waitFor({ state: 'visible' });
    await page.locator('.app-use-cancel-operation').filter({ hasText: 'Retry app change cancellation' }).waitFor({ state: 'visible' });
    await page.screenshot({ path: path.join(evidence, 'bound-apps-cancel-retry-dark-en.png'), animations: 'disabled' });
    await page.locator('.app-use-cancel-operation').click();
    await page.locator('.app-use-status').filter({ hasText: 'App change canceled.' }).waitFor({ state: 'visible' });
    await page.waitForTimeout(200);
    assert.equal(await page.locator('.app-use-binding-name').filter({ hasText: 'Notes' }).count(), 0, 'a late bind reply must not update the reopened list');
    assert.equal(await page.locator('.app-use-dialog[open]').count(), 1, 'explicit cancel keeps the management panel open');
    const stopCall = await page.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'stop'; }).at(-1); });
    assert.deepEqual(Object.keys(stopCall).sort(), ['action', 'botId']);
    check('Cancel retries management cleanup, waits for completion, and ignores a late bind reply');

    await page.evaluate(function () { window.__appUsePendingBind = true; });
    await page.locator('.app-use-bind').click();
    await page.locator('.app-use-cancel-operation').filter({ hasText: 'Cancel binding' }).waitFor({ state: 'visible' });
    await page.locator('.app-use-done').click();
    await page.locator('.app-use-dialog[open]').waitFor({ state: 'hidden' });
    await page.waitForTimeout(200);
    await openPanel(page);
    assert.equal(await page.locator('.app-use-binding-name').filter({ hasText: 'Notes' }).count(), 0, 'closing must stop the bind and ignore its late reply');
    assert.equal(await page.locator('.app-use-binding-name').filter({ hasText: 'Safari' }).count(), 1);
    check('Closing during bind waits for Stop cleanup before hiding the panel');

    await page.locator('.app-use-done').click();
    await page.evaluate(function () {
      window.__appUsePendingBind = true;
      window.__probeController = window.OpenBotAppUse.create({ getActiveBotId: function () { return window.__probeBotId; } });
      window.__probeBotId = 'probe-bot-a';
      window.__probeController.open({ botId: 'probe-bot-a', botName: 'Probe Bot' });
    });
    await page.locator('.app-use-dialog[open] .app-use-bind').click();
    await page.locator('.app-use-dialog[open] .app-use-cancel-operation').filter({ hasText: 'Cancel binding' }).waitFor({ state: 'visible' });
    await page.evaluate(function () {
      window.__probeBotId = 'probe-bot-b';
      window.__probeController.onBotChanged('probe-bot-b');
    });
    await page.locator('.app-use-dialog[open]').waitFor({ state: 'hidden' });
    await page.waitForTimeout(200);
    const botChangeStop = await page.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'stop'; }).at(-1); });
    assert.deepEqual(Object.keys(botChangeStop).sort(), ['action', 'botId']);
    assert.equal(botChangeStop.botId, 'probe-bot-a');
    assert.equal(await page.locator('.app-use-dialog').filter({ hasText: 'Notes' }).count(), 0, 'a late result must not cross Bot context');
    check('Bot change stops the prior Bot operation and rejects its stale reply');

    await page.evaluate(function () { delete window.grokbot.appUseManage; });
    await openPanel(page);
    await page.locator('.app-use-status').filter({ hasText: 'unavailable in this version' }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('.app-use-dialog[open] .app-use-bind').isDisabled(), true);
    assert.equal(await page.locator('.app-use-dialog[open] .app-use-stop-operation').count(), 0);
    await page.screenshot({ path: path.join(evidence, 'bound-apps-unavailable-dark-en.png'), animations: 'disabled' });
    check('Missing API shows an unavailable state and disables actions instead of reporting fake success');

    const light = await browser.newContext({ viewport: { width: 980, height: 760 }, colorScheme: 'light' });
    await light.addInitScript(fixtureInit);
    const zh = await light.newPage();
    zh.on('pageerror', function (error) { errors.push(error.message); });
    await zh.goto(html + '?uiLanguage=zh-CN', { waitUntil: 'domcontentloaded' });
    await assertCleanStartup(zh);
    await zh.evaluate(function () {
      window.__appUseBindings = [{
        bindingId: 'binding-wechat-light', revision: 2, application: { bundleId: 'com.tencent.xinWeChat' },
        status: 'active', capabilities: ['read_visible'], adapter: { id: 'wechat', compatibility: 'UNVERIFIED', capabilities: ['read_visible'] }, label: ''
      }];
    });
    await openPanel(zh);
    await zh.locator('.app-use-binding-name').filter({ hasText: '微信' }).waitFor({ state: 'visible' });
    await zh.locator('.app-use-wechat-note').waitFor({ state: 'visible' });
    await zh.screenshot({ path: path.join(evidence, 'bound-apps-light-zh.png'), animations: 'disabled' });
    assert.equal((await zh.locator('.app-use-dialog').innerText()).includes('不支持观察窗口变化或操作应用。账号和会话未核实'), true);
    check('Chinese light-theme UI keeps the binding state and WeChat warning readable at 980px');

    const receiptContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
    await receiptContext.addInitScript(fixtureInit);
    const receiptPage = await receiptContext.newPage();
    receiptPage.on('pageerror', function (error) { errors.push(error.message); });
    await receiptPage.goto(html + '?uiLanguage=en', { waitUntil: 'domcontentloaded' });
    await assertCleanStartup(receiptPage);
    const activeBinding = fixtureBinding('active-records', 'com.apple.Notes', 'Notes', ['read_visible']);
    activeBinding.revision = 4;
    const revokedBinding = fixtureBinding('revoked-records', 'com.tencent.xinWeChat', '', ['read_visible'], { id: 'wechat', compatibility: 'UNVERIFIED', capabilities: ['read_visible'] });
    revokedBinding.revision = 8;
    revokedBinding.status = 'revoked';
    const refOne = fixtureIntentRef(17, 'owner-note-one', 'a');
    const refTwo = fixtureIntentRef(17, 'owner-note-two', 'b');
    const refThree = fixtureIntentRef(17, 'owner-note-three', 'c');
    const refFour = fixtureIntentRef(17, 'owner-note-four', 'd');
    const exactBody = '  <img src=x onerror="window.__injected=1">\nline\t  </pre><script>window.__injected=2</script>  ';
    const summaryOne = fixtureReceiptSummary(refOne, 'unknown', false, 1730000000000);
    const summaryTwo = fixtureReceiptSummary(refTwo, 'unknown', true, 1730000001000);
    const summaryThree = fixtureReceiptSummary(refThree, 'dispatched_unconfirmed', false, 1730000002000);
    const summaryFour = fixtureReceiptSummary(refFour, 'unknown', false, 1730000003000);
    await installReceiptFixtures(receiptPage, [activeBinding, revokedBinding], {
      'active-records|': { ok: true, receipts: [], nextCursor: null, total: 0 },
      'revoked-records|': { ok: true, receipts: [summaryOne, summaryTwo], nextCursor: '2', total: 4 },
      'revoked-records|2': { ok: true, receipts: [summaryThree, summaryFour], nextCursor: null, total: 4 }
    }, {
      [refOne.requestId]: { ok: true, receipt: fixtureReceiptDetail(refOne, { body: exactBody }) },
      [refTwo.requestId]: { ok: true, receipt: fixtureReceiptDetail(refTwo, {
        accountLabel: '/Users/example/private/owner-journal',
        conversationLabel: 'windowId=42 pid=7',
        userResolution: { kind: 'dismissed', statement: 'I reviewed the open window.', at: 1730000003000 }
      }) },
      [refThree.requestId]: { ok: true, receipt: fixtureReceiptDetail(refThree, { status: 'dispatched_unconfirmed' }) },
      [refFour.requestId]: { ok: true, receipt: fixtureReceiptDetail(refFour, { body: 'Another uncertain message.' }) }
    });
    await openPanel(receiptPage);
    const activeRow = receiptPage.locator('.app-use-binding').filter({ hasText: 'Notes' });
    await activeRow.locator('.app-use-receipts-open').click();
    await activeRow.locator('.app-use-receipts-empty').filter({ hasText: 'No Send records' }).waitFor({ state: 'visible' });
    const activeReceiptsCall = await receiptPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'receipts'; }).at(-1); });
    assert.equal(activeReceiptsCall.bindingId, 'active-records');
    assert.equal(activeReceiptsCall.revision, 4);
    await activeRow.locator('.app-use-hide-receipts').click();
    const revokedRow = receiptPage.locator('.app-use-binding').filter({ hasText: 'WeChat' });
    assert.equal(await revokedRow.locator('.app-use-receipts-open').innerText(), 'Send records', 'revoked bindings retain receipt review access');
    await revokedRow.locator('.app-use-receipts-open').click();
    await receiptPage.locator('.app-use-receipt-summary').nth(1).waitFor({ state: 'visible' });
    assert.equal(await receiptPage.locator('.app-use-receipt-summary').count(), 2);
    const firstReceiptCall = await receiptPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'receipts'; }).at(-1); });
    assert.deepEqual(Object.keys(firstReceiptCall).sort(), ['action', 'bindingId', 'botId', 'revision']);
    assert.equal(firstReceiptCall.bindingId, 'revoked-records');
    assert.equal(firstReceiptCall.revision, 8, 'receipt reads use the current revoked binding revision');
    await receiptPage.locator('.app-use-receipts-more').click();
    await receiptPage.locator('.app-use-receipt-summary').nth(2).waitFor({ state: 'visible' });
    const pageTwoCall = await receiptPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'receipts'; }).at(-1); });
    assert.equal(pageTwoCall.cursor, '2', 'opaque pagination cursors are passed through without rewriting');
    assert.equal(await receiptPage.locator('.app-use-receipt-summary').count(), 4);
    await receiptPage.locator('.app-use-receipt-summary').first().click();
    const body = receiptPage.locator('.app-use-receipt-body');
    await body.waitFor({ state: 'visible' });
    assert.equal(await body.evaluate(function (element) { return element.textContent; }), exactBody, 'message body whitespace and markup-like text are preserved exactly');
    assert.equal(await body.locator('img, script').count(), 0, 'receipt body is text, not parsed HTML');
    assert.equal(await receiptPage.evaluate(function () { return typeof window.__injected; }), 'undefined');
    assert.match(await receiptPage.locator('.app-use-receipt-detail-status').innerText(), /Unknown/);
    const visibleReceiptText = await receiptPage.locator('.app-use-receipts').innerText();
    assert.match(visibleReceiptText, /Recorded account: Work profile/);
    assert.match(visibleReceiptText, /Recorded conversation: Project notes/);
    assert.equal(/APP_USE_DISPATCH_INTERRUPTED|owner-note-one|sourceBindingRevision|runtimeId/i.test(visibleReceiptText), false, 'internal codes and receipt references stay out of product details');
    assert.equal(await receiptPage.locator('.app-use-receipts button').filter({ hasText: /Retry Send|Send again/i }).count(), 0);
    await receiptPage.screenshot({ path: path.join(evidence, 'owner-receipt-review-dark-en.png'), animations: 'disabled' });
    check('Active and revoked bindings open paged receipt review; selected body stays exact text without exposing internal references');

    await receiptPage.locator('.app-use-resolution-choices input[value="dismissed"]').check();
    const noteInput = receiptPage.locator('.app-use-resolution-statement');
    await noteInput.evaluate(function (element) {
      element.value = 'x'.repeat(1001);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(await receiptPage.locator('.app-use-resolution-save').isDisabled(), true, 'overlong statements cannot be submitted even if entered programmatically');
    await noteInput.fill('   \n');
    assert.equal(await receiptPage.locator('.app-use-resolution-save').isDisabled(), true, 'blank statements are rejected');
    const userStatement = '  I checked the open window.\nNo action was repeated.  ';
    await noteInput.fill(userStatement);
    assert.equal(await receiptPage.locator('.app-use-resolution-save').isEnabled(), true);
    await receiptPage.locator('.app-use-resolution-save').click();
    await receiptPage.locator('.app-use-status').filter({ hasText: 'The note was recorded; the result remains unknown.' }).waitFor({ state: 'visible' });
    const resolveCall = await receiptPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'resolve_receipt'; }).at(-1); });
    assert.deepEqual(Object.keys(resolveCall).sort(), ['action', 'bindingId', 'botId', 'digest', 'journalEpoch', 'requestId', 'resolution', 'revision', 'statement']);
    assert.equal(resolveCall.bindingId, 'revoked-records');
    assert.equal(resolveCall.revision, 8);
    assert.deepEqual({ journalEpoch: resolveCall.journalEpoch, requestId: resolveCall.requestId, digest: resolveCall.digest }, refOne);
    assert.equal(resolveCall.resolution, 'dismissed');
    assert.equal(resolveCall.statement, userStatement, 'resolution preserves the entered statement');
    assert.match(await receiptPage.locator('.app-use-receipt-detail-status').innerText(), /Unknown/);
    assert.match(await receiptPage.locator('.app-use-receipt-detail-status').innerText(), /Human note recorded/);
    assert.equal(await receiptPage.locator('.app-use-resolution-form').count(), 0, 'resolved unknown records do not offer another resolution');
    assert.match(await receiptPage.locator('.app-use-status').innerText(), /remains unknown/i);
    await receiptPage.screenshot({ path: path.join(evidence, 'owner-receipt-note-dark-en.png'), animations: 'disabled' });
    check('Resolution sends one bounded human statement and keeps the record explicitly unknown after saving');

    const receiptCountBeforeRefresh = await receiptPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'receipts'; }).length; });
    await receiptPage.locator('.app-use-refresh-receipts').click();
    await receiptPage.locator('.app-use-receipt-summary').first().waitFor({ state: 'visible' });
    assert.equal(await receiptPage.locator('.app-use-receipts-count').innerText(), 'Showing 2 of 4 records');
    assert.equal(await receiptPage.locator('.app-use-receipt-summary').first().innerText().then(function (text) { return text.includes('Human note recorded'); }), true);
    assert.equal(await receiptPage.locator('.app-use-receipt-body').count(), 0, 'explicit refresh clears selected body and form');
    await receiptPage.locator('.app-use-receipt-summary').first().click();
    await receiptPage.locator('.app-use-receipt-resolution-statement').filter({ hasText: 'I checked the open window.' }).waitFor({ state: 'visible' });
    assert.match(await receiptPage.locator('.app-use-receipt-detail-status').innerText(), /Unknown/);
    assert.equal(await receiptPage.locator('.app-use-resolution-form').count(), 0);
    await receiptPage.locator('.app-use-receipt-summary').nth(1).click();
    await receiptPage.locator('.app-use-receipt-target').filter({ hasText: 'Recorded account label unavailable.' }).waitFor({ state: 'visible' });
    const filteredTargetText = await receiptPage.locator('.app-use-receipt-detail').innerText();
    assert.match(filteredTargetText, /Recorded account label unavailable/);
    assert.match(filteredTargetText, /Recorded conversation label unavailable/);
    assert.equal(/\/Users\/example|windowId=42|pid=7/i.test(filteredTargetText), false, 'paths and runtime identifiers are not exposed as recorded target details');
    assert.equal(await receiptPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'receipts'; }).length; }), receiptCountBeforeRefresh + 1);
    await receiptPage.locator('.app-use-receipts-more').click();
    await receiptPage.locator('.app-use-receipt-summary').nth(2).waitFor({ state: 'visible' });
    await receiptPage.locator('.app-use-receipt-summary').nth(2).click();
    await receiptPage.locator('.app-use-receipt-detail-status').filter({ hasText: 'Unconfirmed' }).waitFor({ state: 'visible' });
    assert.equal(await receiptPage.locator('.app-use-resolution-form').count(), 0, 'non-unknown receipts cannot be resolved');
    await receiptPage.locator('.app-use-receipt-summary').nth(3).click();
    await receiptPage.locator('.app-use-resolution-form').waitFor({ state: 'visible' });
    await receiptPage.evaluate(function () {
      window.__appUseNextResolveReceipt = { ok: false, code: 'APP_USE_RESOLUTION_CONFLICT' };
    });
    await receiptPage.locator('.app-use-resolution-choices input[value="dismissed"]').check();
    await receiptPage.locator('.app-use-resolution-statement').fill('Review this changed record.');
    await receiptPage.locator('.app-use-resolution-save').click();
    await receiptPage.locator('.app-use-receipts-error').filter({ hasText: 'This record has changed.' }).waitFor({ state: 'visible' });
    assert.equal(await receiptPage.locator('.app-use-resolution-form').count(), 0, 'a conflict clears the form and blocks resubmission until refresh');
    assert.equal(await receiptPage.locator('.app-use-receipts').innerText().then(function (text) { return text.includes('APP_USE_RESOLUTION_CONFLICT'); }), false);
    assert.equal(await receiptPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'resolve_receipt'; }).length; }), 2);
    await receiptPage.locator('.app-use-refresh-receipts').click();
    await receiptPage.locator('.app-use-receipt-summary').first().waitFor({ state: 'visible' });
    check('Explicit record refresh reads the saved user note and leaves the status unknown with resolution controls disabled');

    await receiptPage.evaluate(function () {
      window.__appUseBindings = window.__appUseBindings.map(function (binding) {
        return binding.bindingId === 'revoked-records' ? Object.assign({}, binding, { revision: 9 }) : binding;
      });
      window.__appUseNextReceiptPage = { ok: false, code: 'APP_USE_BINDING_REVISION_MISMATCH' };
    });
    await receiptPage.locator('.app-use-refresh-receipts').click();
    await receiptPage.locator('.app-use-status').filter({ hasText: 'This binding has changed.' }).waitFor({ state: 'visible' });
    assert.equal(await receiptPage.locator('.app-use-receipts').count(), 0, 'stale revision clears receipt selection and form');
    assert.equal(await receiptPage.locator('.app-use-resolution-statement').count(), 0);
    const postStaleCalls = await receiptPage.evaluate(function () { return window.__appUseCalls.slice(-2); });
    assert.equal(postStaleCalls[0].action, 'receipts');
    assert.equal(postStaleCalls[0].revision, 8);
    assert.equal(postStaleCalls[1].action, 'list', 'stale revision refreshes bindings without replaying a receipt action');
    assert.equal(await receiptPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'resolve_receipt'; }).length; }), 2);
    check('Stale binding revision clears the selected form and refreshes bindings without silent resubmission');

    const cancelContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
    await cancelContext.addInitScript(fixtureInit);
    const cancelPage = await cancelContext.newPage();
    cancelPage.on('pageerror', function (error) { errors.push(error.message); });
    await cancelPage.goto(html + '?uiLanguage=en', { waitUntil: 'domcontentloaded' });
    await assertCleanStartup(cancelPage);
    const cancelBinding = fixtureBinding('cancel-receipt-binding', 'com.apple.Notes', 'Notes', ['read_visible']);
    cancelBinding.revision = 6;
    const cancelRef = fixtureIntentRef(22, 'cancel-owner-note', 'd');
    const cancelSummary = fixtureReceiptSummary(cancelRef, 'unknown', false);
    const cancelDetail = fixtureReceiptDetail(cancelRef, { body: 'A note that may have been saved.' });
    await installReceiptFixtures(cancelPage, [cancelBinding], {
      'cancel-receipt-binding|': { ok: true, receipts: [cancelSummary], nextCursor: null, total: 1 }
    }, { [cancelRef.requestId]: { ok: true, receipt: cancelDetail } });
    await openPanel(cancelPage);
    await cancelPage.locator('.app-use-receipts-open').click();
    await cancelPage.locator('.app-use-receipt-summary').click();
    await cancelPage.locator('.app-use-resolution-statement').fill('I reviewed the current window.');
    await cancelPage.locator('.app-use-resolution-choices input[value="user_verified_observation"]').check();
    await cancelPage.evaluate(function (ref) {
      window.__appUsePendingAction = 'resolve_receipt';
      window.__appUseNextResolveReceipt = { ok: true, receipt: Object.assign({}, window.__appUseReceiptDetails[ref.requestId].receipt, {
        userResolution: { kind: 'user_verified_observation', statement: 'I reviewed the current window.', at: 1730000004000 }
      }) };
    }, cancelRef);
    const receiptReadsBeforeCancel = await cancelPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'receipts'; }).length; });
    await cancelPage.locator('.app-use-resolution-save').click();
    await cancelPage.locator('.app-use-cancel-operation').filter({ hasText: 'Cancel receipt action' }).waitFor({ state: 'visible' });
    const resolutionRequestsBeforeCancel = await cancelPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'resolve_receipt'; }).length; });
    const pendingResolutionCall = await cancelPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'resolve_receipt'; }).at(-1); });
    assert.equal(pendingResolutionCall.resolution, 'user_verified_observation');
    assert.equal(pendingResolutionCall.statement, 'I reviewed the current window.');
    await cancelPage.locator('.app-use-cancel-operation').click();
    await cancelPage.locator('.app-use-status').filter({ hasText: 'Refresh Send records to check whether the note was saved.' }).waitFor({ state: 'visible' });
    await cancelPage.waitForTimeout(140);
    assert.equal(await cancelPage.locator('.app-use-resolution-form').count(), 0);
    assert.equal(await cancelPage.locator('.app-use-receipt-summary').isDisabled(), true, 'uncertain write requires explicit record refresh before selection');
    assert.equal(await cancelPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'receipts'; }).length; }), receiptReadsBeforeCancel, 'cancellation does not auto-read receipts');
    assert.equal(await cancelPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'resolve_receipt'; }).length; }), resolutionRequestsBeforeCancel, 'cancellation does not retry a resolution');
    await cancelPage.locator('.app-use-refresh-receipts').click();
    await cancelPage.locator('.app-use-receipt-summary').waitFor({ state: 'visible' });
    assert.match(await cancelPage.locator('.app-use-receipt-summary').innerText(), /Human note recorded/);
    assert.equal(await cancelPage.locator('.app-use-receipt-detail-status').count(), 0);
    check('Canceling a pending resolution instructs explicit read-back, does not retry, and refreshes the resulting unknown record');

    await cancelPage.locator('.app-use-hide-receipts').click();
    await cancelPage.locator('.app-use-done').click();
    await cancelPage.locator('.app-use-dialog[open]').waitFor({ state: 'hidden' });
    await cancelPage.evaluate(function () { window.__appUsePendingAction = 'receipt'; });
    await openPanel(cancelPage);
    await cancelPage.locator('.app-use-receipts-open').click();
    await cancelPage.locator('.app-use-receipt-summary').click();
    await cancelPage.locator('.app-use-cancel-operation').filter({ hasText: 'Cancel receipt action' }).waitFor({ state: 'visible' });
    await cancelPage.locator('.app-use-done').click();
    await cancelPage.locator('.app-use-dialog[open]').waitFor({ state: 'hidden' });
    await cancelPage.waitForTimeout(140);
    await openPanel(cancelPage);
    await cancelPage.locator('.app-use-receipts-open').click();
    await cancelPage.locator('.app-use-receipt-summary').waitFor({ state: 'visible' });
    assert.equal(await cancelPage.locator('.app-use-receipt-detail').count(), 0, 'late detail reply after close cannot repopulate the selected receipt');
    check('Closing during receipt detail read waits for cleanup and ignores a late reply');

    const switchContext = await browser.newContext({ viewport: { width: 1200, height: 800 }, colorScheme: 'dark' });
    await switchContext.addInitScript(fixtureInit);
    const switchPage = await switchContext.newPage();
    switchPage.on('pageerror', function (error) { errors.push(error.message); });
    await switchPage.goto(html + '?uiLanguage=en', { waitUntil: 'domcontentloaded' });
    await assertCleanStartup(switchPage);
    const switchBinding = fixtureBinding('switch-receipt-binding', 'com.apple.Notes', 'Notes', ['read_visible']);
    const switchRef = fixtureIntentRef(23, 'switch-owner-note', 'e');
    await installReceiptFixtures(switchPage, [switchBinding], {
      'switch-receipt-binding|': { ok: true, receipts: [fixtureReceiptSummary(switchRef, 'unknown', false)], nextCursor: null, total: 1 }
    }, { [switchRef.requestId]: { ok: true, receipt: fixtureReceiptDetail(switchRef) } });
    await switchPage.evaluate(function () {
      window.__probeBotId = 'owner-bot-a';
      window.__probeController = window.OpenBotAppUse.create({ getActiveBotId: function () { return window.__probeBotId; } });
      window.__probeController.open({ botId: 'owner-bot-a', botName: 'Owner A' });
    });
    await switchPage.locator('.app-use-dialog[open] .app-use-receipts-open').click();
    await switchPage.evaluate(function () { window.__appUsePendingAction = 'receipt'; });
    await switchPage.locator('.app-use-dialog[open] .app-use-receipt-summary').click();
    await switchPage.locator('.app-use-cancel-operation').filter({ hasText: 'Cancel receipt action' }).waitFor({ state: 'visible' });
    await switchPage.evaluate(function () {
      window.__appUsePendingAction = 'receipt';
      window.__probeBotId = 'owner-bot-b';
      window.__probeController.onBotChanged('owner-bot-b');
    });
    await switchPage.locator('.app-use-dialog[open]').waitFor({ state: 'hidden' });
    await switchPage.waitForTimeout(140);
    assert.equal(await switchPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'stop'; }).at(-1).botId; }), 'owner-bot-a');
    await switchPage.evaluate(function () {
      window.__appUseBindings = [Object.assign({}, window.__appUseBindings[0], { bindingId: 'owner-bot-b-binding' })];
      window.__probeController.open({ botId: 'owner-bot-b', botName: 'Owner B' });
    });
    await switchPage.locator('.app-use-dialog[open] .app-use-binding-name').filter({ hasText: 'Notes' }).waitFor({ state: 'visible' });
    await switchPage.locator('.app-use-dialog[open] .app-use-receipts-open').click();
    await switchPage.locator('.app-use-dialog[open] .app-use-receipts-empty').filter({ hasText: 'No Send records' }).waitFor({ state: 'visible' });
    assert.equal(await switchPage.locator('.app-use-receipt-detail').count(), 0, 'receipt content from the prior Bot does not cross the switch');
    check('Bot switch cancels the old receipt read and prevents late details from crossing owner context');

    const watchContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
    await watchContext.addInitScript(fixtureInit);
    const watchPage = await watchContext.newPage();
    watchPage.on('pageerror', function (error) { errors.push(error.message); });
    await watchPage.goto(html + '?uiLanguage=en', { waitUntil: 'domcontentloaded' });
    await assertCleanStartup(watchPage);
    const activeWatch = fixtureWatch(1, { revision: 2, reason: '', asOf: 123456.5, remainingMilliseconds: 580000, expiryUnchecked: true });
    const activeWatchBinding = fixtureBinding('window-watch-binding', 'com.apple.Notes', 'Notes', ['read_visible', 'watch_visible']);
    activeWatchBinding.revision = 12;
    activeWatchBinding.watches = [activeWatch];
    await installReceiptFixtures(watchPage, [activeWatchBinding], {}, {});
    await openPanel(watchPage);
    const activeWatchRow = watchPage.locator('.app-use-binding').filter({ hasText: 'Notes' });
    await activeWatchRow.locator('.app-use-watch-item').waitFor({ state: 'visible' });
    assert.match(await activeWatchRow.locator('.app-use-binding-meta').innerText(), /Observe visible window changes/);
    assert.match(await activeWatchRow.locator('.app-use-watch-state').innerText(), /Last reported: active/);
    assert.match(await activeWatchRow.locator('.app-use-watch-counters').innerText(), /0 successful ticks · 0 attempts · 0 skipped/);
    assert.match(await activeWatchRow.locator('.app-use-watch-asof').innerText(), /Last status sample recorded/);
    assert.equal((await activeWatchRow.innerText()).includes('123'), false, 'monotonic asOf values are not exposed as clock numbers');
    assert.match(await activeWatchRow.locator('.app-use-watch-expiry').innerText(), /remaining time has not been refreshed/);
    assert.equal(await activeWatchRow.locator('.app-use-watch-expiry').innerText().then(function (text) { return /Remaining at last sample/.test(text); }), false,
      'an unchecked expiry never renders a remaining-time countdown');
    assert.equal((await activeWatchRow.innerText()).includes(activeWatch.watchRef), false, 'watch references stay out of product text');
    assert.equal((await activeWatchRow.innerHTML()).includes(activeWatch.watchRef), false, 'watch references stay out of markup');
    await watchPage.screenshot({ path: path.join(evidence, 'window-watch-zero-ticks-dark-en.png'), animations: 'disabled' });
    check('Owner list shows zero successful ticks and an unchecked expiry as last-known state without a countdown');

    const stoppedActiveWatch = Object.assign({}, activeWatch, { state: 'canceled', reason: 'APP_USE_WATCH_STOPPED' });
    await watchPage.evaluate(function (watch) { window.__appUseNextStopWatch = { ok: true, watch: watch }; }, stoppedActiveWatch);
    await activeWatchRow.locator('.app-use-watch-stop').click();
    await activeWatchRow.locator('.app-use-watch-state').filter({ hasText: 'Canceled' }).waitFor({ state: 'visible' });
    const stopWatchCall = await watchPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'stop_watch'; }).at(-1); });
    assert.deepEqual(Object.keys(stopWatchCall).sort(), ['action', 'bindingId', 'botId', 'revision', 'watchRef']);
    assert.equal(stopWatchCall.bindingId, 'window-watch-binding');
    assert.equal(stopWatchCall.revision, 12, 'stop uses the current binding revision, not the watch snapshot revision');
    assert.equal(stopWatchCall.watchRef, activeWatch.watchRef);
    assert.equal(await activeWatchRow.locator('.app-use-watch-stop').count(), 0, 'terminal watches have no stop action');
    const watchStopAndRefresh = await watchPage.evaluate(function () { return window.__appUseCalls.slice(-2).map(function (item) { return item.action; }); });
    assert.deepEqual(watchStopAndRefresh, ['stop_watch', 'list'], 'confirmed stop refreshes the binding projection');
    check('Stopping a watch on an active binding uses its current revision and reloads the projection after confirmation');

    const pausedWatch = fixtureWatch(2, {
      revision: 3, state: 'paused', scopeKind: 'window', reason: 'INCOMPLETE_OCR', attempts: 2,
      successfulTicks: 0, skippedTicks: 2, asOf: 225000, remainingMilliseconds: 45000, expiryUnchecked: false
    });
    const revokedWatchBinding = fixtureBinding('revoked-watch-binding', 'com.apple.TextEdit', 'TextEdit', ['read_visible', 'watch_visible']);
    revokedWatchBinding.status = 'revoked';
    revokedWatchBinding.revision = 15;
    revokedWatchBinding.watches = [pausedWatch];
    await watchPage.evaluate(function (binding) { window.__appUseBindings = [binding]; }, revokedWatchBinding);
    await watchPage.locator('.app-use-refresh').click();
    const revokedWatchRow = watchPage.locator('.app-use-binding').filter({ hasText: 'TextEdit' });
    await revokedWatchRow.locator('.app-use-watch-item').waitFor({ state: 'visible' });
    assert.match(await revokedWatchRow.locator('.app-use-binding-meta').innerText(), /Removed/);
    assert.match(await revokedWatchRow.locator('.app-use-watch-reason').innerText(), /Visible content may be incomplete/);
    assert.match(await revokedWatchRow.locator('.app-use-watch-expiry').innerText(), /seconds remained at the last check/);
    await watchPage.screenshot({ path: path.join(evidence, 'window-watch-paused-dark-en.png'), animations: 'disabled' });

    const failedCleanupWatch = Object.assign({}, pausedWatch, { state: 'cleanup_failed', reason: 'APP_USE_WATCH_CLEANUP_FAILED' });
    await watchPage.evaluate(function (watch) { window.__appUseNextStopWatch = { ok: true, watch: watch }; }, failedCleanupWatch);
    await revokedWatchRow.locator('.app-use-watch-stop').click();
    await watchPage.locator('.app-use-status').filter({ hasText: 'Cleanup was not confirmed; the watch was not marked stopped.' }).waitFor({ state: 'visible' });
    const revokedStopCall = await watchPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'stop_watch'; }).at(-1); });
    assert.equal(revokedStopCall.revision, 15, 'revoked watch stop uses the current tombstone revision');
    assert.equal(revokedStopCall.watchRef, pausedWatch.watchRef);
    assert.equal(await revokedWatchRow.locator('.app-use-watch-stop').count(), 1, 'cleanup_failed remains eligible for an explicit stop attempt');
    assert.equal((await watchPage.locator('.app-use-dialog').innerText()).includes('Watch stopped.'), false, 'cleanup failure never reports success');
    assert.match(await revokedWatchRow.locator('.app-use-watch-state').innerText(), /Cleanup not confirmed/);
    await watchPage.screenshot({ path: path.join(evidence, 'window-watch-cleanup-failed-dark-en.png'), animations: 'disabled' });
    check('Revoked bindings retain stop access; cleanup_failed stays visible and is never reported as stopped');

    const canceledAfterRace = Object.assign({}, failedCleanupWatch, { state: 'canceled', reason: 'APP_USE_WATCH_STOPPED' });
    await watchPage.evaluate(function (watch) {
      window.__appUsePendingStopWatch = true;
      window.__appUseNextStopWatch = { ok: true, watch: watch };
    }, canceledAfterRace);
    await revokedWatchRow.locator('.app-use-watch-stop').click();
    await revokedWatchRow.locator('.app-use-watch-stop').filter({ hasText: 'Stopping…' }).waitFor({ state: 'visible' });
    await watchPage.screenshot({ path: path.join(evidence, 'window-watch-stop-pending-dark-en.png'), animations: 'disabled' });
    await watchPage.locator('.app-use-close').click();
    await watchPage.locator('.app-use-status').filter({ hasText: 'Waiting for watch cleanup to finish before closing' }).waitFor({ state: 'visible' });
    assert.equal(await watchPage.locator('.app-use-dialog[open]').count(), 1, 'close waits while watch cleanup is pending');
    assert.equal(await watchPage.evaluate(function () { return window.__appUseCalls.filter(function (item) { return item.action === 'stop'; }).length; }), 0,
      'watch stop is not replaced by the unrelated management cancel action');
    await watchPage.evaluate(function () { window.__resolvePendingStopWatch(); });
    await watchPage.locator('.app-use-dialog[open]').waitFor({ state: 'hidden' });
    const raceActions = await watchPage.evaluate(function () { return window.__appUseCalls.slice(-2).map(function (item) { return item.action; }); });
    assert.deepEqual(raceActions, ['stop_watch', 'list']);
    await openPanel(watchPage);
    await watchPage.locator('.app-use-watch-state').filter({ hasText: 'Canceled' }).waitFor({ state: 'visible' });
    check('Closing during watch stop waits for cleanup and projection refresh without issuing an unrelated stop or stale UI update');

    const watchLightContext = await browser.newContext({ viewport: { width: 980, height: 760 }, colorScheme: 'light' });
    await watchLightContext.addInitScript(fixtureInit);
    const watchLightPage = await watchLightContext.newPage();
    watchLightPage.on('pageerror', function (error) { errors.push(error.message); });
    await watchLightPage.goto(html + '?uiLanguage=zh-CN', { waitUntil: 'domcontentloaded' });
    await assertCleanStartup(watchLightPage);
    const lightWatch = fixtureWatch(3, { state: 'paused', reason: 'APP_USE_WATCH_PAUSED', attempts: 2, skippedTicks: 2, asOf: 99000, remainingMilliseconds: 45000, expiryUnchecked: false });
    const lightWatchBinding = fixtureBinding('light-watch-binding', 'com.apple.Notes', 'Notes', ['read_visible', 'watch_visible']);
    lightWatchBinding.watches = [lightWatch];
    await installReceiptFixtures(watchLightPage, [lightWatchBinding], {}, {});
    await openPanel(watchLightPage);
    await watchLightPage.locator('.app-use-watch-item').waitFor({ state: 'visible' });
    await watchLightPage.screenshot({ path: path.join(evidence, 'window-watch-paused-light-zh.png'), animations: 'disabled' });
    assert.match(await watchLightPage.locator('.app-use-watch-counters').innerText(), /成功观察 0 次 · 尝试 2 次 · 跳过 2 次/);
    assert.match(await watchLightPage.locator('.app-use-watch-expiry').innerText(), /上次核查时剩余约 45 秒/);
    check('Chinese light-theme watch summary stays readable and labels zero successful samples accurately');

    const receiptLightContext = await browser.newContext({ viewport: { width: 980, height: 760 }, colorScheme: 'light' });
    await receiptLightContext.addInitScript(fixtureInit);
    const receiptLightPage = await receiptLightContext.newPage();
    receiptLightPage.on('pageerror', function (error) { errors.push(error.message); });
    await receiptLightPage.goto(html + '?uiLanguage=zh-CN', { waitUntil: 'domcontentloaded' });
    await assertCleanStartup(receiptLightPage);
    const lightBinding = fixtureBinding('light-receipt-binding', 'com.tencent.xinWeChat', '', ['read_visible'], { id: 'wechat', compatibility: 'UNVERIFIED', capabilities: ['read_visible'] });
    lightBinding.status = 'revoked';
    lightBinding.revision = 5;
    const lightRef = fixtureIntentRef(24, 'light-owner-note', 'f');
    await installReceiptFixtures(receiptLightPage, [lightBinding], {
      'light-receipt-binding|': { ok: true, receipts: [fixtureReceiptSummary(lightRef, 'unknown', false)], nextCursor: null, total: 1 }
    }, { [lightRef.requestId]: { ok: true, receipt: fixtureReceiptDetail(lightRef, { body: '窗口中的消息内容\n保留换行。' }) } });
    await openPanel(receiptLightPage);
    await receiptLightPage.locator('.app-use-receipts-open').click();
    await receiptLightPage.locator('.app-use-receipt-summary').click();
    await receiptLightPage.locator('.app-use-receipt-body').waitFor({ state: 'visible' });
    await receiptLightPage.screenshot({ path: path.join(evidence, 'owner-receipt-review-light-zh.png'), animations: 'disabled' });
    assert.match(await receiptLightPage.locator('.app-use-receipt-detail-status').innerText(), /结果未知/);
    assert.equal((await receiptLightPage.locator('.app-use-receipt-body').evaluate(function (element) { return element.textContent; })), '窗口中的消息内容\n保留换行。');
    check('Chinese light-theme receipt review fits the existing bound-app dialog and keeps unknown status visible');

    const approvalContext = await browser.newContext({ viewport: { width: 1280, height: 820 }, colorScheme: 'dark' });
    await approvalContext.addInitScript(fixtureInit);
    const approvalPage = await approvalContext.newPage();
    approvalPage.on('pageerror', function (error) { errors.push(error.message); });
    await approvalPage.goto(html + '?uiLanguage=en', { waitUntil: 'domcontentloaded' });
    await assertCleanStartup(approvalPage);
    await openPanel(approvalPage);
    await approvalPage.evaluate(function () { window.__appUsePendingBind = true; });
    await approvalPage.locator('.app-use-bind').click();
    await approvalPage.locator('.app-use-cancel-operation').waitFor({ state: 'visible' });
    const firstBindCall = await approvalPage.evaluate(function () {
      return window.__appUseCalls.filter(function (item) { return item.action === 'bind'; }).at(-1);
    });
    const firstApproval = await dispatchOwnerBindingApproval(approvalPage, 'approval-binding-allow-1', firstBindCall.botId, 'Safari');
    const firstApprovalCard = approvalPage.locator('.tool-approval[data-approval-id="approval-binding-allow-1"]');
    await firstApprovalCard.waitFor({ state: 'visible' });
    assert.equal(await approvalPage.locator('.app-use-dialog[open]').count(), 0,
      'a binding approval must yield the modal so its existing chat card is actionable');
    assert.equal(await firstApprovalCard.locator('[data-approval-allow]').isEnabled(), true);
    assert.equal(await firstApprovalCard.locator('[data-approval-deny]').isEnabled(), true);
    assert.equal(await approvalPage.evaluate(function () { return window.__toolApproveCalls.length; }), 0,
      'receiving the approval event must not approve the operation');
    await approvalPage.screenshot({ path: path.join(approvalEvidence, 'binding-approval-yield-dark-en.png'), animations: 'disabled' });
    await firstApprovalCard.locator('[data-approval-allow]').click();
    let toolApprovalCall = await approvalPage.evaluate(function () { return window.__toolApproveCalls.at(-1); });
    assert.deepEqual(toolApprovalCall, { id: firstApproval.id, allow: true });
    await approvalPage.locator('.app-use-dialog[open]').waitFor();
    await dispatchOwnerBindingApproval(approvalPage, firstApproval.id, firstApproval.botId, 'Safari');
    assert.equal(await approvalPage.locator('.app-use-dialog[open]').count(), 1,
      'a duplicate pending event cannot yield again after this exact approval has resolved');
    assert.equal(await approvalPage.evaluate(function () { return window.__toolApproveCalls.length; }), 1,
      'duplicate approval delivery does not create another authorization action');
    await approvalPage.evaluate(function (request) {
      window.__resolvePendingAppUseBind({ ok: true, binding: {
        bindingId: 'approval-binding-safari', revision: 1, application: { bundleId: 'com.apple.Safari' }, status: 'active',
        capabilities: ['read_visible'], adapter: { id: 'desktop', compatibility: 'supported', capabilities: ['read_visible'] }, label: 'Safari'
      } });
    });
    await approvalPage.locator('.app-use-dialog[open]').waitFor();
    await approvalPage.locator('.app-use-binding-name').filter({ hasText: 'Safari' }).waitFor({ state: 'visible' });
    await approvalPage.screenshot({ path: path.join(approvalEvidence, 'binding-approval-restored-dark-en.png'), animations: 'disabled' });
    check('Explicitly allowing the existing owner approval returns to the bound-app dialog with the new binding');

    await approvalPage.evaluate(function () { window.__appUsePendingBind = true; });
    await approvalPage.locator('.app-use-bind').click();
    await approvalPage.locator('.app-use-cancel-operation').waitFor({ state: 'visible' });
    const secondBindCall = await approvalPage.evaluate(function () {
      return window.__appUseCalls.filter(function (item) { return item.action === 'bind'; }).at(-1);
    });
    const secondApproval = await dispatchOwnerBindingApproval(approvalPage, 'approval-binding-deny-2', secondBindCall.botId, 'TextEdit');
    const secondApprovalCard = approvalPage.locator('.tool-approval[data-approval-id="approval-binding-deny-2"]');
    await secondApprovalCard.waitFor({ state: 'visible' });
    await approvalPage.evaluate(function (request) {
      window.__bridgeListeners.onToolEvent({ type: 'approval-resolved', id: request.id, botId: request.botId, runId: request.runId, ok: true });
    }, firstApproval);
    assert.equal(await approvalPage.locator('.app-use-dialog[open]').count(), 0,
      'a late resolution for an earlier binding must not restore the current operation dialog');
    assert.equal(await secondApprovalCard.locator('[data-approval-deny]').isEnabled(), true);
    await secondApprovalCard.locator('[data-approval-deny]').click();
    toolApprovalCall = await approvalPage.evaluate(function () { return window.__toolApproveCalls.at(-1); });
    assert.deepEqual(toolApprovalCall, { id: secondApproval.id, allow: false });
    await approvalPage.evaluate(function () { window.__resolvePendingAppUseBind({ ok: false, code: 'DENIED' }); });
    await approvalPage.locator('.app-use-dialog[open]').waitFor();
    await approvalPage.locator('.app-use-status').filter({ hasText: 'The binding was not approved; no app was added.' }).waitFor({ state: 'visible' });
    assert.equal(await approvalPage.locator('.app-use-binding-name').filter({ hasText: 'TextEdit' }).count(), 0);
    check('Deny restores the dialog without binding; a stale prior approval cannot take over the next bind');

    await approvalPage.evaluate(function () { window.__appUsePendingBind = true; });
    await approvalPage.locator('.app-use-bind').click();
    await approvalPage.locator('.app-use-cancel-operation').waitFor({ state: 'visible' });
    const cancelBindCall = await approvalPage.evaluate(function () {
      return window.__appUseCalls.filter(function (item) { return item.action === 'bind'; }).at(-1);
    });
    const cancelApproval = await dispatchOwnerBindingApproval(approvalPage, 'approval-binding-stop-3', cancelBindCall.botId, 'Notes');
    const cancelApprovalCard = approvalPage.locator('.tool-approval[data-approval-id="approval-binding-stop-3"]');
    await cancelApprovalCard.waitFor({ state: 'visible' });
    await cancelApprovalCard.locator('[data-approval-stop]').click();
    await approvalPage.locator('.app-use-dialog[open]').waitFor();
    await approvalPage.locator('.app-use-status').filter({ hasText: 'App change canceled.' }).waitFor({ state: 'visible' });
    const approvalStopCall = await approvalPage.evaluate(function () {
      return window.__appUseCalls.filter(function (item) { return item.action === 'stop'; }).at(-1);
    });
    assert.deepEqual(approvalStopCall, { action: 'stop', botId: cancelBindCall.botId });
    assert.deepEqual(await approvalPage.evaluate(function () { return window.__cancelTaskCalls; }), [],
      'binding approval stop uses its owner-management cleanup operation rather than an unrelated task cancel');
    assert.equal(await approvalPage.locator('.app-use-binding-name').filter({ hasText: 'Notes' }).count(), 0);
    assert.equal(await approvalPage.evaluate(function (request) {
      return window.__toolApproveCalls.some(function (call) { return call.id === request.id; });
    }, cancelApproval), false, 'stopping a pending binding does not approve it');
    check('The existing Stop this run card waits for the same Bot binding cleanup before restoring the panel');

    await approvalPage.locator('.app-use-dialog[open] .app-use-done').click();
    await approvalPage.locator('.app-use-dialog[open]').waitFor({ state: 'hidden' });
    await approvalPage.evaluate(function (botId) {
      window.__probeBotId = botId;
      window.__bindingApprovalProbe = window.OpenBotAppUse.create({
        getActiveBotId: function () { return window.__probeBotId; }
      });
      window.__bindingApprovalProbe.open({ botId: botId, botName: 'Approval probe' });
    }, cancelBindCall.botId);
    const approvalProbeDialog = approvalPage.locator('.app-use-dialog').last();
    await approvalProbeDialog.locator('.app-use-bind').waitFor({ state: 'visible' });
    await approvalPage.evaluate(function () { window.__appUsePendingBind = true; });
    await approvalProbeDialog.locator('.app-use-bind').click();
    await approvalProbeDialog.locator('.app-use-cancel-operation').waitFor({ state: 'visible' });
    const switchBindCall = await approvalPage.evaluate(function () {
      return window.__appUseCalls.filter(function (item) { return item.action === 'bind'; }).at(-1);
    });
    const switchApproval = await dispatchOwnerBindingApproval(approvalPage, 'approval-binding-switch-4', switchBindCall.botId, 'Preview');
    await approvalPage.locator('.tool-approval[data-approval-id="approval-binding-switch-4"]').waitFor({ state: 'visible' });
    assert.equal(await approvalPage.locator('.app-use-dialog[open]').count(), 1,
      'the standalone binding probe remains open until its correlated approval event is routed');
    await approvalPage.evaluate(function (request) {
      window.__bindingApprovalProbe.onBindingApprovalPending(request);
    }, switchApproval);
    assert.equal(await approvalPage.locator('.app-use-dialog[open]').count(), 0);
    const stopCountBeforeSwitch = await approvalPage.evaluate(function () {
      return window.__appUseCalls.filter(function (item) { return item.action === 'stop'; }).length;
    });
    await approvalPage.evaluate(function () {
      window.__probeBotId = 'different-bot';
      window.__appUseNextStop = { ok: false, code: 'AGENT_CLEANUP_FAILED' };
      window.__bindingApprovalProbe.onBotChanged('different-bot');
    });
    await approvalPage.waitForFunction(function (previousCount) {
      return window.__appUseCalls.filter(function (item) { return item.action === 'stop'; }).length > previousCount;
    }, stopCountBeforeSwitch);
    await approvalProbeDialog.waitFor({ state: 'visible' });
    await approvalProbeDialog.locator('.app-use-status').filter({ hasText: 'Could not confirm the app change was canceled.' }).waitFor({ state: 'visible' });
    assert.equal(await approvalProbeDialog.locator('.app-use-bind').isDisabled(), true,
      'cleanup failure keeps the old Bot panel stale, so it cannot start another bind');
    assert.equal(await approvalProbeDialog.locator('.app-use-refresh').isDisabled(), true);
    assert.equal(await approvalProbeDialog.locator('.app-use-done').isDisabled(), true);
    assert.equal(await approvalProbeDialog.locator('.app-use-cancel-operation').isEnabled(), true,
      'stale cleanup failure leaves the existing retry-cancel action available');
    await approvalPage.screenshot({ path: path.join(approvalEvidence, 'binding-approval-cleanup-failed-dark-en.png'), animations: 'disabled' });
    await approvalPage.evaluate(function (request) {
      var event = { type: 'approval-resolved', id: request.id, botId: request.botId, runId: request.runId, ok: true };
      window.__bridgeListeners.onToolEvent(event);
      window.__bindingApprovalProbe.onBindingApprovalResolved(event);
    }, switchApproval);
    assert.equal(await approvalProbeDialog.evaluate(function (element) { return element.open; }), true,
      'a late approval resolution cannot take ownership of the stale panel after cleanup failure');
    assert.match(await approvalProbeDialog.locator('.app-use-status').innerText(), /Could not confirm the app change was canceled/);
    assert.equal(await approvalProbeDialog.locator('.app-use-bind').isDisabled(), true);
    await approvalProbeDialog.locator('.app-use-cancel-operation').click();
    await approvalProbeDialog.waitFor({ state: 'hidden' });
    assert.equal(await approvalPage.evaluate(function () {
      return window.__appUseCalls.filter(function (item) { return item.action === 'bind'; }).length;
    }), 4, 'retrying cleanup closes the stale panel without issuing another bind');
    check('Bot change cleanup failure keeps the old panel stale and disabled; late approval cannot reclaim it, and retry closes it');
    await assertCleanStartup(approvalPage);
    await approvalContext.close();
    for (const openContext of browser.contexts()) for (const openPage of openContext.pages()) await assertCleanStartup(openPage);
    check('All rendered production shells remain free of startup failures');

    assert.deepEqual(errors, [], 'headless renderer should have no page errors');
    console.log('SCREENSHOTS ' + evidence);
  } finally {
    await browser.close();
  }
})().catch(function (error) {
  console.error(error.stack || error);
  process.exitCode = 1;
});
