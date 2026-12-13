'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');

const source = path.join(__dirname, '..');
const origin = 'http://127.0.0.1:8721';
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

let browser;

test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(fs.existsSync(chromePath) ? { executablePath: chromePath } : {}),
    args: ['--disable-background-networking']
  });
});

test.after(async () => {
  if (browser) await browser.close();
});

async function makePage(bodyHtml, scripts) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  page.setDefaultTimeout(8000);
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(String(err)));
  await page.route(origin + '/', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><meta charset="utf-8"><body>${bodyHtml}</body>`
  }));
  await page.goto(origin + '/');
  await page.evaluate(() => {
    window.__unhandledRejections = [];
    window.addEventListener('unhandledrejection', e => {
      window.__unhandledRejections.push(String(e.reason && e.reason.message || e.reason));
    });
  });
  for (const script of scripts) {
    await page.addScriptTag({ path: path.join(source, script) });
  }
  return {
    page,
    async verifyClean() {
      const rejections = await page.evaluate(() => window.__unhandledRejections.slice());
      assert.deepEqual(pageErrors, [], 'No pageerror should occur');
      assert.deepEqual(rejections, [], 'No unhandledrejection should occur');
      await page.close();
    }
  };
}

test('RC-1 & RC-2: project-watch releases busy on stale revision, isolates epoch-superseded busy, and maps/sanitizes refresh errors', async () => {
  const { page, verifyClean } = await makePage('<div id="pw-mount"></div>', ['renderer/openbot-project-watch.js']);
  const result = await page.evaluate(async () => {
    let stateCalls = 0;
    let pauseResolvers = [];
    let stateBehavior = 'normal';
    const bridge = {
      projectWatchState: async () => {
        stateCalls++;
        if (stateBehavior === 'code-error') {
          return { ok: false, code: 'TA_SPACE_REQUIRED', message: 'TA_SPACE_REQUIRED' };
        }
        if (stateBehavior === 'ipc-error') {
          throw new Error("Error invoking remote method 'projectWatch:state': Error: 磁盘读取失败");
        }
        return {
          ok: true,
          value: {
            watch: {
              watchId: 'w1',
              status: 'active',
              revision: 5,
              mode: 'observe',
              intervalMinutes: 15,
              activeHours: '09:00-18:00',
              goalSummary: 'Observe release'
            },
            eligibleTasks: [],
            eligibleMembers: []
          }
        };
      },
      projectWatchCommand: async () => new Promise(resolve => { pauseResolvers.push(resolve); }),
      onProjectWatchChanged: () => () => {},
      onProjectWatchOpen: () => () => {}
    };
    const mount = document.getElementById('pw-mount');
    const ctrl = window.OpenBotProjectWatch.create({
      bridge,
      getScope: () => ({ spaceId: 'sp1', scopeRevision: 1 }),
      getBots: () => []
    });
    ctrl.mount(mount, { projectId: 'p1', projectName: 'Alpha' });
    await new Promise(r => setTimeout(r, 30));

    // RC-1a: Stale revision return (rev 3 < rev 5) during pause must still clear busy
    const pauseBtn = [...mount.querySelectorAll('button')].find(b => b.textContent.includes('暂停'));
    pauseBtn.click();
    await new Promise(r => setTimeout(r, 10));
    const disabledWhileBusy = [...mount.querySelectorAll('button')].find(b => b.textContent.includes('暂停')).disabled;
    pauseResolvers.shift()({
      ok: true,
      value: { watch: { watchId: 'w1', status: 'paused', revision: 3, mode: 'observe', intervalMinutes: 15 } }
    });
    await new Promise(r => setTimeout(r, 30));
    const disabledAfterStale = [...mount.querySelectorAll('button')].find(b => b.textContent.includes('暂停')).disabled;

    // RC-1b: Superseded command's finally must NOT clear a newer command's busy flag
    const pauseBtn2 = [...mount.querySelectorAll('button')].find(b => b.textContent.includes('暂停'));
    pauseBtn2.click();
    await new Promise(r => setTimeout(r, 10));
    // Remount to project p2 -> bumps epochs, then start a fresh pause command on p2
    ctrl.mount(mount, { projectId: 'p2', projectName: 'Beta' });
    await new Promise(r => setTimeout(r, 20));
    const pauseBtnP2 = [...mount.querySelectorAll('button')].find(b => b.textContent.includes('暂停'));
    pauseBtnP2.click();
    await new Promise(r => setTimeout(r, 10));
    // Settle the old p1 pause promise while p2 pause is still in-flight
    pauseResolvers.shift()({ ok: false, code: 'UNKNOWN', message: 'stale' });
    await new Promise(r => setTimeout(r, 20));
    const p2StillBusyAfterOldSettle = [...mount.querySelectorAll('button')].find(b => b.textContent.includes('暂停')).disabled;
    // Now settle p2 pause
    pauseResolvers.shift()({
      ok: true,
      value: { watch: { watchId: 'w1', status: 'paused', revision: 6, mode: 'observe', intervalMinutes: 15 } }
    });
    await new Promise(r => setTimeout(r, 20));

    // RC-2a: refresh() error with raw code TA_SPACE_REQUIRED maps to friendly copy without raw code
    stateBehavior = 'code-error';
    ctrl.refresh();
    await new Promise(r => setTimeout(r, 20));
    const codeErrorText = mount.textContent;

    // RC-2b: refresh() IPC-wrapped error strips Electron prefix
    stateBehavior = 'ipc-error';
    ctrl.refresh();
    await new Promise(r => setTimeout(r, 20));
    const ipcErrorText = mount.textContent;

    ctrl.destroy();
    return { disabledWhileBusy, disabledAfterStale, p2StillBusyAfterOldSettle, codeErrorText, ipcErrorText, stateCalls };
  });

  assert.equal(result.disabledWhileBusy, true);
  assert.equal(result.disabledAfterStale, false, 'Stale revision return must release busy');
  assert.equal(result.p2StillBusyAfterOldSettle, true, 'Old command finally must not clear newer command busy');
  assert.ok(!result.codeErrorText.includes('TA_SPACE_REQUIRED'), 'Raw TA_SPACE_REQUIRED must not leak');
  assert.ok(result.codeErrorText.includes('工作空间'), 'Friendly mapped message should appear for TA_SPACE_REQUIRED');
  assert.ok(!result.ipcErrorText.includes('Error invoking remote method'), 'IPC wrapper prefix must be stripped');
  assert.ok(result.ipcErrorText.includes('磁盘读取失败'), 'Inner error text should be preserved');
  await verifyClean();
});

test('RC-3, RC-4, RC-5, RC-6: workbench pane shared bind finally/token, Codex catches/epochs, SOP dedupe & delete guard, and no raw SNAKE_CASE codes', async () => {
  const { page, verifyClean } = await makePage('<div id="wb-root"></div>', ['renderer/openbot-bot-workbench-pane.js']);
  const result = await page.evaluate(async () => {
    const root = document.getElementById('wb-root');
    let sopListCalls = 0;
    let sopDeleteResolver = null;
    let bindShouldThrow = true;
    let codexActionResolver = null;
    let dshViewMode = 'unavailable';

    const bridge = {
      sharedDshWorkbenchCatalog: async (botId) => ({
        ok: true,
        providerBotId: botId === 'bot-b' ? 'prov1' : null,
        providers: [{ botId: 'prov1', name: 'Provider One' }],
        agentTools: true
      }),
      sharedDshWorkbenchBind: async () => {
        if (bindShouldThrow) throw new Error('bind boom');
        return { ok: true, providerBotId: 'prov1', providers: [{ botId: 'prov1', name: 'Provider One' }], agentTools: true };
      },
      sharedDshWorkbenchView: async () => ({
        ok: true,
        workbench: { botId: 'prov1', revision: 'rev1234567890', panels: [] }
      }),
      dshWorkbenchView: async (botId) => {
        if (dshViewMode === 'unavailable') {
          return {
            ok: false,
            code: 'DSH_PLUGIN_FLOW_UNAVAILABLE',
            botId,
            manifest: {
              schema: 'openbot.effective-capability-manifest/1',
              botId,
              executorIsolation: { dshPluginFlowAllowed: false },
              states: { installed: ['demo-ext'] }
            }
          };
        }
        return {
          ok: true,
          workbench: {
            revision: 'rev_live_001',
            panels: [{ id: 'p1', title: 'Panel 1', actions: [{ id: 'act1', title: 'Run Act' }] }]
          }
        };
      },
      dshWorkbenchAction: async () => ({ ok: false, code: 'DSH_WORKBENCH_STALE', message: 'stale' }),
      codexWorkbenchView: async (botId) => ({
        ok: true,
        workbench: {
          title: 'Codex WB ' + botId,
          domain: 'codex',
          presetId: 'default',
          revision: 'crev123456',
          pages: [
            { id: 'overview', title: 'Overview', summary: 'S' },
            { id: 'page_spec', title: 'Page Spec', summary: 'P' }
          ],
          panels: [{
            id: 'main',
            title: 'Main',
            actions: [{ id: 'ping', title: 'Ping', requiresApproval: false, mode: 'appserver_rpc' }]
          }]
        },
        availablePresets: [{ id: 'default', title: 'Default', domain: 'codex' }, { id: 'wedding', title: 'Wedding', domain: 'wedding' }],
        dshMarketplaceSamples: [{ id: 's1', title: 'Sample', packageName: 'pkg' }],
        market: {
          plugins: [{
            pluginId: 'plug-1',
            title: 'Plug 1',
            packageName: 'pkg-1',
            pageUrl: 'https://example.com',
            panelCount: 1,
            actionCount: 1,
            installed: false,
            customInstalled: true
          }]
        }
      }),
      codexWorkbenchAction: async () => new Promise(resolve => { codexActionResolver = resolve; }),
      codexWorkbenchPageArtifact: async () => { throw new Error("Error invoking remote method 'codex:page': Error: 生成失败"); },
      codexWorkbenchMarketInstall: async () => { throw new Error('install crashed'); },
      codexWorkbenchMarketUninstall: async () => ({ ok: false, code: 'UNINSTALL_LOCKED', message: '插件正在使用中' }),
      codexWorkbenchPresetApply: async () => { throw new Error('preset failed'); },
      codexWorkbenchDshConvert: async () => { throw new Error('convert failed'); },
      codexWorkbenchCreatorGenerate: async () => { throw new Error('creator failed'); },
      sopPlaybooksList: async ({ botId }) => {
        sopListCalls++;
        return { ok: true, revision: 1, playbooks: [{ id: 'sop-' + botId, title: 'SOP ' + botId, steps: ['s1'] }] };
      },
      sopPlaybooksRemove: async () => new Promise((_, reject) => { sopDeleteResolver = reject; })
    };

    const pane = window.OpenBotBotWorkbenchPane.mount({
      root,
      bridge,
      tr: (zh) => zh
    });

    const botA = { id: 'bot-a', executionLocation: 'local', agent: { id: 'codex' }, skills: [] };
    const botB = { id: 'bot-b', executionLocation: 'local', agent: { id: 'codex' }, skills: [] };

    pane.render(botA, true);
    await new Promise(r => setTimeout(r, 40));

    // RC-5a: Repeated same-bot renders (streaming ticks) must NOT re-call botSopList
    const sopCallsAfterMount = sopListCalls;
    pane.render(botA, true);
    pane.render(botA, true);
    await new Promise(r => setTimeout(r, 20));
    const sopCallsAfterTicks = sopListCalls;

    // RC-6a: DSH_PLUGIN_FLOW_UNAVAILABLE must not appear verbatim in .bot-workbench-dsh-rev
    const dshRevEl = root.querySelector('.bot-workbench-dsh-rev');
    const dshRevText = dshRevEl.textContent;
    const dshRevCode = dshRevEl.dataset.code;

    // RC-3a: sharedDshWorkbenchBind throwing must release busy so button is re-enabled
    const bindBtn = root.querySelector('#workbench-shared-dsh-bind');
    bindBtn.click();
    await new Promise(r => setTimeout(r, 30));
    const bindDisabledAfterThrow = bindBtn.disabled;

    // RC-4: Codex handlers catch rejections cleanly and expose sanitized errors + uninstall ok:false
    const presetBtn = root.querySelector('#workbench-codex-preset-apply');
    presetBtn.click();
    await new Promise(r => setTimeout(r, 20));
    const codexStatusEl = root.querySelector('#workbench-codex-section [role="status"]');
    const presetErr = codexStatusEl.textContent;

    const convertBtn = root.querySelector('#workbench-codex-dsh-convert-btn');
    convertBtn.click();
    await new Promise(r => setTimeout(r, 20));
    const convertErr = codexStatusEl.textContent;

    const creatorBtn = root.querySelector('#workbench-codex-creator-generate');
    creatorBtn.click();
    await new Promise(r => setTimeout(r, 20));
    const creatorErr = codexStatusEl.textContent;

    // Open market drawer and trigger install rejection + uninstall ok:false
    root.querySelector('#workbench-codex-market-toggle').click();
    await new Promise(r => setTimeout(r, 10));
    root.querySelector('[data-market-install="plug-1"]').click();
    await new Promise(r => setTimeout(r, 20));
    const installErr = codexStatusEl.textContent;

    root.querySelector('[data-market-uninstall="plug-1"]').click();
    await new Promise(r => setTimeout(r, 20));
    const uninstallErr = codexStatusEl.textContent;
    const uninstallCode = codexStatusEl.dataset.code;

    // Trigger page artifact rejection
    root.querySelector('[data-codex-page-tab="page_spec"]').click();
    await new Promise(r => setTimeout(r, 10));
    root.querySelector('[data-codex-page-export="html"]').click();
    await new Promise(r => setTimeout(r, 20));
    const pageErr = codexStatusEl.textContent;

    // Switch back to overview and test RC-6c ([CODEX_...] prefix stripped)
    root.querySelector('[data-codex-page-tab="overview"]').click();
    await new Promise(r => setTimeout(r, 10));
    root.querySelector('#workbench-codex-main-ping').click();
    await new Promise(r => setTimeout(r, 10));
    codexActionResolver({ ok: false, code: 'CODEX_ACTION_DENIED', message: '操作被拒绝' });
    await new Promise(r => setTimeout(r, 20));
    const codexDeniedText = codexStatusEl.textContent;
    const codexDeniedCode = codexStatusEl.dataset.code;

    // RC-4 epoch guard + RC-5b SOP delete rejection while switching A -> B
    const sopDelBtn = [...root.querySelectorAll('[data-sop-id="sop-bot-a"] button')].find(b => b.textContent.includes('移除'));
    sopDelBtn.click();
    root.querySelector('#workbench-codex-main-ping').click();
    await new Promise(r => setTimeout(r, 10));
    const staleCodexResolver = codexActionResolver;
    pane.render(botB, true);
    await new Promise(r => setTimeout(r, 30));
    const botBCodexStatusBefore = codexStatusEl.textContent;
    const sopStatusEl = root.querySelector('#workbench-sop-list').nextElementSibling;
    const botBSopStatusBefore = sopStatusEl.textContent;
    // Settle Bot A's stale promises AFTER switching to Bot B
    sopDeleteResolver(new Error('stale sop error'));
    staleCodexResolver({ ok: false, code: 'LATE_FAIL', message: 'Bot A late error' });
    await new Promise(r => setTimeout(r, 30));
    const botBCodexStatusAfter = codexStatusEl.textContent;
    const botBSopStatusAfter = sopStatusEl.textContent;

    // RC-6b: DSH_WORKBENCH_STALE does not leak raw code in status text
    dshViewMode = 'live';
    const dshStatusEl = root.querySelector('.bot-workbench-dsh-rev').closest('section').querySelector('[role="status"]');
    let observedStaleText = '';
    const origDshView = bridge.dshWorkbenchView;
    bridge.dshWorkbenchView = async (id) => {
      observedStaleText = dshStatusEl.textContent;
      return origDshView(id);
    };
    pane.render({ id: 'bot-c', executionLocation: 'local', skills: [] }, true);
    await new Promise(r => setTimeout(r, 30));
    root.querySelector('#workbench-dsh-p1-act1').click();
    root.querySelector('#workbench-dsh-approve').click();
    await new Promise(r => setTimeout(r, 30));

    pane.destroy();
    return {
      sopCallsAfterMount, sopCallsAfterTicks,
      dshRevText, dshRevCode,
      bindDisabledAfterThrow,
      presetErr, convertErr, creatorErr, installErr, uninstallErr, uninstallCode, pageErr,
      codexDeniedText, codexDeniedCode,
      botBCodexStatusBefore, botBCodexStatusAfter,
      botBSopStatusBefore, botBSopStatusAfter,
      observedStaleText
    };
  });

  assert.equal(result.sopCallsAfterMount, 1);
  assert.equal(result.sopCallsAfterTicks, 1, 'RC-5: Same-bot refresh must not re-fetch SOP list');
  assert.ok(!result.dshRevText.includes('DSH_PLUGIN_FLOW_UNAVAILABLE'), 'RC-6: Raw DSH_PLUGIN_FLOW_UNAVAILABLE must not appear in visible rev');
  assert.equal(result.dshRevCode, 'DSH_PLUGIN_FLOW_UNAVAILABLE');
  assert.equal(result.bindDisabledAfterThrow, false, 'RC-3: Shared workbench bind button must re-enable after throw');
  assert.equal(result.presetErr, 'preset failed');
  assert.equal(result.convertErr, 'convert failed');
  assert.equal(result.creatorErr, 'creator failed');
  assert.equal(result.installErr, 'install crashed');
  assert.equal(result.uninstallErr, '插件正在使用中');
  assert.equal(result.uninstallCode, 'UNINSTALL_LOCKED');
  assert.equal(result.pageErr, '生成失败', 'RC-4: IPC prefix stripped on page artifact error');
  assert.equal(result.codexDeniedText, '操作被拒绝', 'RC-6: Raw [CODEX_ACTION_DENIED] prefix must not leak');
  assert.equal(result.codexDeniedCode, 'CODEX_ACTION_DENIED');
  assert.equal(result.botBCodexStatusAfter, result.botBCodexStatusBefore, 'RC-4: Stale Bot A Codex settle must not overwrite Bot B');
  assert.equal(result.botBSopStatusAfter, result.botBSopStatusBefore, 'RC-5: Stale Bot A SOP delete rejection must not overwrite Bot B');
  assert.ok(!result.observedStaleText.includes('DSH_WORKBENCH_STALE'), 'RC-6: Raw (DSH_WORKBENCH_STALE) must not appear in visible status');
  await verifyClean();
});

test('RC-7, RC-8, RC-9 (meetings): clears sticky busy/closing on external removal/failure, adds retry recovery, and sanitizes IPC errors', async () => {
  const { page, verifyClean } = await makePage('<div id="host"></div>', ['renderer/openbot-meetings.js']);
  const result = await page.evaluate(async () => {
    let meetingsChangedCb = null;
    let stateMode = 'fail-ipc';
    let viewMode = 'fail-ipc';
    let sendResolver = null;
    let finishShouldFailView = false;

    const meetingA = {
      id: 'm1', title: 'Plan A', topic: 'Topic A', status: 'open', kind: 'meeting',
      participantBotIds: ['b1', 'b2'], chairBotId: 'b1', createdAt: new Date().toISOString()
    };
    const groupA = {
      id: 'g1', title: 'Group A', status: 'open', kind: 'group-chat',
      participantBotIds: ['b1', 'b2'], createdAt: new Date().toISOString()
    };

    const bridge = {
      meetingState: async () => {
        if (stateMode === 'fail-ipc') throw new Error("Error invoking remote method 'meetings:state': Error: 群聊服务暂不可用");
        if (stateMode === 'removed') return { revision: 2, bots: [{ id: 'b1', name: 'B1' }, { id: 'b2', name: 'B2' }], meetings: [], groupChats: [] };
        return { revision: 1, bots: [{ id: 'b1', name: 'B1' }, { id: 'b2', name: 'B2' }], meetings: [meetingA], groupChats: [groupA] };
      },
      meetingScheduleState: async () => ({ revision: 1, schedules: [] }),
      meetingView: async ({ meetingId }) => {
        if (viewMode === 'fail-ipc' || finishShouldFailView) {
          throw new Error("Error invoking remote method 'meetings:view': Error: 无法读取详情");
        }
        return {
          meeting: meetingId === 'g1' ? groupA : meetingA,
          participants: [{ id: 'b1', name: 'B1' }, { id: 'b2', name: 'B2' }],
          messages: [],
          runs: []
        };
      },
      meetingSend: async () => new Promise((_, reject) => { sendResolver = reject; }),
      meetingFinish: async () => ({ ok: true }),
      onMeetingsChanged: (cb) => { meetingsChangedCb = cb; return () => {}; },
      onMeetingSchedulesChanged: () => () => {}
    };

    window.OpenBotMeetings.init({ bridge });

    // RC-8 & RC-9: Open group chat when state fails with Electron IPC prefix
    window.OpenBotMeetings.open({ meetingId: 'g1', groupChat: true });
    await new Promise(r => setTimeout(r, 30));
    const openingPanel = document.querySelector('.ob-group-chat-opening');
    const openingRoleOnError = openingPanel.getAttribute('role');
    const openingTextOnError = openingPanel.textContent;
    const groupRetryBtn = document.getElementById('ob-group-chat-retry');
    const hasGroupRetry = !!groupRetryBtn;

    // Click Retry after service recovers -> loads group chat cleanly
    stateMode = 'ok';
    viewMode = 'ok';
    groupRetryBtn.click();
    await new Promise(r => setTimeout(r, 40));
    const recoveredGroupTitle = window.OpenBotMeetings.getMeeting()?.meeting?.id || '';

    // RC-8: Open meeting when meetingView fails -> shows #ob-meetings-retry, click recovers
    viewMode = 'fail-ipc';
    window.OpenBotMeetings.open({ meetingId: 'm1' });
    await new Promise(r => setTimeout(r, 40));
    const meetingRetryBtn = document.getElementById('ob-meetings-retry');
    const hasMeetingRetry = !!meetingRetryBtn;
    const meetingErrText = document.querySelector('.ob-meetings-inline-error')?.textContent || '';
    viewMode = 'ok';
    meetingRetryBtn.click();
    await new Promise(r => setTimeout(r, 40));
    const recoveredMeetingId = window.OpenBotMeetings.getMeeting()?.meeting?.id || '';

    // RC-7a: Send message in-flight when background meetings:changed removes meeting -> must NOT stick busy=true
    const input = document.getElementById('ob-meetings-composer-input');
    input.value = 'Hello';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('ob-meetings-send').click();
    await new Promise(r => setTimeout(r, 15));
    stateMode = 'removed';
    meetingsChangedCb();
    await new Promise(r => setTimeout(r, 30));
    // Stale send rejects after removal
    sendResolver(new Error("Error invoking remote method 'meetings:send': Error: stale"));
    await new Promise(r => setTimeout(r, 20));
    // Verify we can still click create button and submit isn't permanently disabled by busy
    const createBtn = document.getElementById('ob-meetings-empty-create');
    createBtn.click();
    await new Promise(r => setTimeout(r, 10));
    // Reopen meeting to test RC-7b: finish succeeds, follow-up loadMeeting fails -> closing must reset to false
    stateMode = 'ok';
    viewMode = 'ok';
    window.OpenBotMeetings.open({ meetingId: 'm1' });
    await new Promise(r => setTimeout(r, 40));
    finishShouldFailView = true;
    document.getElementById('ob-meetings-tab-proposal').click();
    await new Promise(r => setTimeout(r, 10));
    document.getElementById('ob-meetings-finish').click();
    await new Promise(r => setTimeout(r, 40));
    const finishBtnDisabledAfterViewFail = document.getElementById('ob-meetings-finish')?.disabled;

    window.OpenBotMeetings.close();
    return {
      openingRoleOnError, openingTextOnError, hasGroupRetry, recoveredGroupTitle,
      hasMeetingRetry, meetingErrText, recoveredMeetingId, finishBtnDisabledAfterViewFail
    };
  });

  assert.equal(result.openingRoleOnError, 'alert', 'RC-8: Failed opening group chat must use role=alert');
  assert.ok(!result.openingTextOnError.includes('正在打开群聊'), 'RC-8: Must not stay stuck claiming 正在打开群聊… on error');
  assert.ok(!result.openingTextOnError.includes('Error invoking remote method'), 'RC-9: Must strip Electron IPC wrapper');
  assert.ok(result.openingTextOnError.includes('群聊服务暂不可用'));
  assert.equal(result.hasGroupRetry, true);
  assert.equal(result.recoveredGroupTitle, 'g1', 'RC-8: Clicking group retry recovers chat');
  assert.equal(result.hasMeetingRetry, true);
  assert.equal(result.meetingErrText, '无法读取详情', 'RC-9: Meeting error text stripped cleanly');
  assert.equal(result.recoveredMeetingId, 'm1', 'RC-8: Clicking meeting retry recovers meeting');
  assert.equal(result.finishBtnDisabledAfterViewFail, false, 'RC-7: closing flag must reset when follow-up loadMeeting fails');
  await verifyClean();
});

test('RC-10: agent-workspace clears stale errors on request/close, updates live re-rendered cards, and shows neutral tone on adapter import cancel', async () => {
  const { page, verifyClean } = await makePage(`
    <div id="agent-mask" class="hidden">
      <h2 id="aw-workspace-title"></h2>
      <p id="aw-workspace-meta"></p>
      <p id="aw-status"></p>
      <div id="aw-loading" hidden></div>
      <div id="aw-error" hidden><span id="aw-error-message"></span><button id="aw-error-retry" type="button">Retry</button></div>
      <div id="aw-empty" hidden></div>
      <button id="aw-refresh" type="button">Refresh</button>
      <button id="aw-onboard" type="button">Onboard</button>
      <div id="aw-agent-list"></div>
      <div id="aw-missing" hidden><span id="aw-missing-count"></span><div id="aw-missing-list"></div></div>
    </div>
  `, ['renderer/openbot-agent-workspace.js']);

  const result = await page.evaluate(async () => {
    let failNextRefresh = true;
    const baseSnapshot = {
      ok: true,
      workspace: { name: '智能体工作空间' },
      agents: [{ id: 'codex', name: 'Codex', installed: true, transports: { appserver: true } }],
      bots: [{
        id: 'bot-1',
        name: 'Coder',
        agentId: 'codex',
        installed: true,
        needsSetup: false,
        specialties: ['review'],
        models: []
      }]
    };
    const bridge = {
      agentWorkspaceSnapshot: async () => {
        if (failNextRefresh) {
          failNextRefresh = false;
          return { ok: false, message: 'Initial fail' };
        }
        return baseSnapshot;
      },
      refreshAgentWorkspace: async () => baseSnapshot,
      configureAgentWorkspace: async () => baseSnapshot,
      importAgentAdapter: async () => ({ ...baseSnapshot, cancelled: true })
    };
    window.OpenBotAgentWorkspace.init({ bridge });
    await window.OpenBotAgentWorkspace.open().catch(() => {});
    const errorVisibleAfterFail = !document.getElementById('aw-error').hidden;

    // Close must clear stale #aw-error banner
    window.OpenBotAgentWorkspace.close();
    const errorHiddenAfterClose = document.getElementById('aw-error').hidden;

    // Reopen succeeds
    await window.OpenBotAgentWorkspace.open();
    // Click Save on bot-1 -> re-renders DOM, live card row status must show 已保存
    document.querySelector('[data-aw-bot="bot-1"] [data-aw-save]').click();
    await new Promise(r => setTimeout(r, 30));
    const liveRowStatus = document.querySelector('[data-aw-bot="bot-1"] [data-aw-row-status]').textContent;
    const liveRowTone = document.querySelector('[data-aw-bot="bot-1"] [data-aw-row-status]').getAttribute('data-tone');

    // Click Import local adapter when user cancels dialog -> neutral canceled message, NOT '已更新适配器目录'
    document.querySelector('[data-aw-adapter-import]').click();
    await new Promise(r => setTimeout(r, 30));
    const cancelStatus = document.getElementById('aw-status').textContent;
    const cancelTone = document.getElementById('aw-status').getAttribute('data-tone');

    window.OpenBotAgentWorkspace.close();
    return { errorVisibleAfterFail, errorHiddenAfterClose, liveRowStatus, liveRowTone, cancelStatus, cancelTone };
  });

  assert.equal(result.errorVisibleAfterFail, true);
  assert.equal(result.errorHiddenAfterClose, true, 'RC-10: close() must clear stale error banner');
  assert.equal(result.liveRowStatus, '已保存', 'RC-10: Save must write to live re-rendered card');
  assert.equal(result.liveRowTone, 'ok');
  assert.equal(result.cancelStatus, '已取消导入适配器', 'RC-10: Canceled adapter import must show canceled copy');
  assert.equal(result.cancelTone, null, 'RC-10: Canceled adapter import must not have tone=ok');
  await verifyClean();
});

test('RC-11: knowledge guards wiki-open races and adds KNOWLEDGE_SCOPE_DENIED + Retry recovery to openStyle', async () => {
  const { page, verifyClean } = await makePage('<div id="k-root"></div>', ['renderer/openbot-knowledge.js']);
  const result = await page.evaluate(async () => {
    const root = document.getElementById('k-root');
    const wikiResolvers = {};
    let styleListAttempts = 0;
    let commitNavCalls = 0;
    let styleMode = 'scope-denied-then-ok';

    const bridge = {
      botKnowledge: async (req) => {
        if (req.action === 'list' && req.kind === 'knowledge') {
          return {
            ok: true,
            entries: [{
              id: 'e1', title: 'Doc 1', body: 'Body', kind: 'knowledge', library: 'shared', status: 'draft', revision: 1,
              wikiReferences: [
                { id: 't1', type: 'task', title: 'Task 1' },
                { id: 't2', type: 'task', title: 'Task 2' }
              ]
            }]
          };
        }
        if (req.action === 'wiki-open') {
          return new Promise(resolve => { wikiResolvers[req.taskId] = resolve; });
        }
        if (req.action === 'list' && req.kind === 'script') {
          styleListAttempts++;
          if (styleMode === 'scope-denied-then-ok' && styleListAttempts === 1) {
            return { ok: false, code: 'KNOWLEDGE_SCOPE_DENIED', message: 'scope stale' };
          }
          if (styleMode === 'fail-once' && styleListAttempts === 1) {
            return { ok: false, message: '网络暂时中断' };
          }
          return { ok: true, entries: [], style: { value: 'Be concise', revision: 2 } };
        }
        return { ok: true, entries: [] };
      }
    };

    const ctrl = window.OpenBotKnowledge.mount({
      root,
      bridge,
      tr: (zh) => zh,
      getScope: () => ({ spaceId: 'sp1', botId: 'b1' }),
      commitNavigation: async () => { commitNavCalls++; }
    });
    ctrl.render(true);
    await new Promise(r => setTimeout(r, 30));

    // Open entry modal and click Task 1 then Task 2; resolve Task 2 first, then stale Task 1
    root.querySelector('[data-knowledge-entry="e1"]').click();
    await new Promise(r => setTimeout(r, 10));
    const modal = document.getElementById('ob-knowledge-edit');
    modal.querySelector('[data-wiki-open="t1"]').click();
    modal.querySelector('[data-wiki-open="t2"]').click();
    await new Promise(r => setTimeout(r, 10));
    wikiResolvers.t2({ ok: true, task: { id: 't2', title: 'Second Task', status: 'done' } });
    await new Promise(r => setTimeout(r, 10));
    wikiResolvers.t1({ ok: true, task: { id: 't1', title: 'First Stale Task', status: 'done' } });
    await new Promise(r => setTimeout(r, 20));
    const receiptHeadings = modal.querySelectorAll('section h3').length;
    const receiptText = modal.querySelector('section').textContent;
    modal.close();

    // openStyle with KNOWLEDGE_SCOPE_DENIED auto-commits navigation and loads form
    await ctrl.openStyle();
    const styleModal1 = document.querySelector('dialog[open]#ob-bot-reply-style');
    const styleValue1 = styleModal1.querySelector('textarea[name="style"]')?.value || '';
    const retryHidden1 = styleModal1.querySelector('[data-knowledge-action="style-retry"]').hidden;
    styleModal1.close();
    await new Promise(r => setTimeout(r, 15));

    // openStyle with transient failure shows Retry button, clicking recovers
    styleListAttempts = 0;
    styleMode = 'fail-once';
    await ctrl.openStyle();
    const styleModal2 = document.querySelector('dialog[open]#ob-bot-reply-style');
    const retryBtn2 = styleModal2.querySelector('[data-knowledge-action="style-retry"]');
    const retryVisibleOnErr = !retryBtn2.hidden;
    retryBtn2.click();
    await new Promise(r => setTimeout(r, 30));
    const styleValue2 = styleModal2.querySelector('textarea[name="style"]')?.value || '';
    const retryHiddenAfterRecover = retryBtn2.hidden;
    styleModal2.close();

    return {
      receiptHeadings, receiptText, commitNavCalls, styleValue1, retryHidden1,
      retryVisibleOnErr, styleValue2, retryHiddenAfterRecover
    };
  });

  assert.equal(result.receiptHeadings, 1, 'RC-11: Receipt must not duplicate children on race');
  assert.ok(result.receiptText.includes('Second Task') && !result.receiptText.includes('First Stale Task'), 'RC-11: Stale wiki-open must be dropped');
  assert.equal(result.commitNavCalls, 1, 'RC-11: openStyle must call commitNavigation on KNOWLEDGE_SCOPE_DENIED');
  assert.equal(result.styleValue1, 'Be concise');
  assert.equal(result.retryHidden1, true);
  assert.equal(result.retryVisibleOnErr, true, 'RC-11: openStyle must expose Retry button on failure');
  assert.equal(result.styleValue2, 'Be concise');
  assert.equal(result.retryHiddenAfterRecover, true);
  await verifyClean();
});

test('RC-9 (sidebar) & RC-12: sidebar picker exposes Retry on load failure and drop sanitizes Electron IPC errors', async () => {
  const { page, verifyClean } = await makePage(`
    <div id="sidebar">
      <div id="sidebar-bot-searchbar" hidden><input id="sidebar-bot-search"></div>
      <div id="bot-list"></div>
      <button id="btn-sidebar-create" type="button">Create</button>
      <div id="sidebar-chat-shortcuts"></div>
    </div>
    <dialog id="sidebar-workspace-picker">
      <form>
        <h2>Add workspace</h2>
        <select required></select>
        <p role="status"></p>
        <div class="sidebar-group-actions">
          <button type="button" data-dismiss>Cancel</button>
          <button type="submit">Add</button>
        </div>
      </form>
    </dialog>
  `, ['renderer/openbot-sidebar-chat-shortcuts.js']);

  const result = await page.evaluate(async () => {
    window.OpenBotSidebarRoomLayout = {
      roomHome: () => null,
      assign: () => false
    };
    const notices = [];
    let spaceAttempts = 0;
    const bridge = {
      meetingState: async () => ({
        ok: true,
        bots: [{ id: 'b1' }, { id: 'b2' }],
        groupChats: [],
        limits: { groupParticipants: 8 }
      }),
      meetingGroupDrop: async (input) => {
        if (input.verifyOnly) return { outcome: 'absent' };
        throw new Error("Error invoking remote method 'meetings:group-drop': Error: 群聊已达到上限");
      },
      orgWorkspaceState: async () => {
        spaceAttempts++;
        if (spaceAttempts === 1) throw new Error('network down');
        return { ok: true, spaces: [{ id: 'sp-1', name: 'Workspace One' }] };
      },
      platformAccountAction: async () => ({ ok: true, status: { connected: false, configured: false } })
    };

    const ctrl = window.OpenBotSidebarChatShortcuts.create({
      bridge,
      tr: (zh) => zh,
      personal: () => true,
      openSpace: () => {},
      openRoom: () => {},
      closeSpaceMenu: () => {},
      notify: (m) => notices.push(m),
      getBots: () => [{ id: 'b1' }, { id: 'b2' }],
      getHiddenBotIds: () => [],
      readOrganization: () => ({}),
      refreshLayout: () => {}
    });
    await new Promise(r => setTimeout(r, 30));

    // RC-9: drop rejection sanitizes Electron IPC prefix
    await ctrl.create('b1', 'b2', 'req-1');
    const dropNotice = notices[notices.length - 1] || '';

    // RC-12: openPicker fails first -> Retry button becomes visible inside .sidebar-group-actions
    await ctrl.openPicker();
    await new Promise(r => setTimeout(r, 30));
    const picker = document.getElementById('sidebar-workspace-picker');
    const retryBtn = picker.querySelector('[data-sidebar-workspace-retry]');
    const retryVisibleOnFail = !!retryBtn && !retryBtn.hidden;
    retryBtn.click();
    await new Promise(r => setTimeout(r, 30));
    const retryHiddenAfterSuccess = retryBtn.hidden;
    const optionCount = picker.querySelectorAll('select option').length;
    const submitDisabledAfterSuccess = picker.querySelector('[type=submit]').disabled;
    picker.close();

    return { dropNotice, retryVisibleOnFail, retryHiddenAfterSuccess, optionCount, submitDisabledAfterSuccess };
  });

  assert.equal(result.dropNotice, '群聊已达到上限', 'RC-9: Drop notice must strip Electron IPC wrapper');
  assert.equal(result.retryVisibleOnFail, true, 'RC-12: Retry button must appear when workspace load fails');
  assert.equal(result.retryHiddenAfterSuccess, true);
  assert.equal(result.optionCount, 1);
  assert.equal(result.submitDisabledAfterSuccess, false);
  await verifyClean();
});

test('RC-13: chat-handoffs re-renders when only executionRecord fields change', async () => {
  const { page, verifyClean } = await makePage('<div id="chat-host"></div>', ['renderer/openbot-chat-handoffs.js']);
  const result = await page.evaluate(() => {
    const container = document.getElementById('chat-host');
    const bots = [{ id: 'b1', name: 'Source' }, { id: 'b2', name: 'Peer' }];
    const baseGroup = {
      id: 'g-1',
      direction: 'sent',
      peerIds: ['b2'],
      taskIds: ['t-1'],
      items: [{
        taskId: 't-1',
        peerId: 'b2',
        title: 'Build app',
        status: 'done',
        execution: {
          schema: 1,
          runId: 'run-1',
          executorId: 'agent:codex',
          generation: 1,
          transport: 'cli',
          adapterVersion: '1.0.0',
          agentVersion: '0.1.0'
        }
      }]
    };
    window.OpenBotChatHandoffs.mount(container, { groups: [baseGroup], bots, sourceBot: bots[0] });
    // Expand row so details render
    const toggle = container.querySelector('[data-handoff-toggle]');
    if (toggle) toggle.click();
    const textBefore = container.innerHTML;

    const updatedGroup = JSON.parse(JSON.stringify(baseGroup));
    updatedGroup.items[0].execution.runId = 'run-2';
    updatedGroup.items[0].execution.executorId = 'agent:opencode';
    updatedGroup.items[0].execution.transport = 'acp';
    updatedGroup.items[0].execution.agentVersion = '0.2.0';
    window.OpenBotChatHandoffs.mount(container, { groups: [updatedGroup], bots, sourceBot: bots[0] });
    const textAfter = container.innerHTML;

    return { changed: textBefore !== textAfter, hasNewExecutor: textAfter.includes('OpenCode') || textAfter.includes('run-2') || textAfter.includes('0.2.0') };
  });

  assert.equal(result.changed, true, 'RC-13: Changing executionRecord must bust mountFingerprint and re-render');
  assert.equal(result.hasNewExecutor, true);
  await verifyClean();
});

test('RC-14: memory-migration adds preview Retry and refreshes target Bots on apply & mode switch', async () => {
  const { page, verifyClean } = await makePage(`
    <div id="mem-migrate-root">
      <select id="mem-migrate-source"></select>
      <select id="mem-migrate-provider"></select>
      <button id="mem-migrate-scan" type="button">Scan</button>
      <p id="mem-migrate-source-note"></p>
      <div id="mem-migrate-browse"><div id="mem-migrate-list"></div><div id="mem-migrate-preview" hidden></div></div>
      <select id="mem-migrate-mode"><option value="new">New</option><option value="existing">Existing</option></select>
      <div id="mem-migrate-existing-field"><select id="mem-migrate-existing"></select></div>
      <span id="mem-migrate-count"></span>
      <button id="mem-migrate-apply" type="button">Apply</button>
      <p id="mem-migrate-status"></p>
      <p id="mem-migrate-magpie" hidden></p>
    </div>
  `, ['renderer/openbot-memory-migration.js']);

  const result = await page.evaluate(async () => {
    window.confirm = () => true;
    let bots = [{ id: 'b1', name: 'Alpha' }];
    let previewCalls = 0;
    const bridge = {
      memoryMigrationSources: async () => ({
        ok: true,
        sources: [{ id: 'src1', label: 'Codex' }],
        providers: [{ id: 'p1', label: 'Provider', model: 'm1' }],
        activeProfileId: 'p1'
      }),
      memoryMigrationSessions: async () => ({
        ok: true,
        sessions: [{ id: 's1', title: 'Session One', messages: 2, updatedAt: new Date().toISOString() }]
      }),
      memoryMigrationPreview: async () => {
        previewCalls++;
        if (previewCalls === 1) return { ok: false, message: '读取预览超时' };
        return {
          ok: true,
          session: { title: 'Session One' },
          total: 1,
          messages: [{ role: 'user', text: 'Recovered preview message' }]
        };
      },
      memoryMigrationApply: async () => {
        bots = [{ id: 'b1', name: 'Alpha' }, { id: 'b2', name: 'Beta Newly Imported' }];
        return { ok: true, created: [{ id: 'b2', name: 'Beta Newly Imported' }] };
      }
    };

    const ctrl = window.OpenBotMemoryMigration.create({ bridge, getBots: () => bots });
    ctrl.scan();
    await new Promise(r => setTimeout(r, 40));

    // Preview fails -> .mem-preview-retry rendered, click retries & recovers
    document.querySelector('.mem-session-preview').click();
    await new Promise(r => setTimeout(r, 30));
    const retryBtn = document.querySelector('.mem-preview-retry');
    const hasRetry = !!retryBtn;
    retryBtn.click();
    await new Promise(r => setTimeout(r, 30));
    const recoveredPreview = document.getElementById('mem-migrate-preview').textContent;

    // Select session and apply in mode='new' -> bots gains b2 -> target select refreshes
    document.querySelector('#mem-migrate-list input[type="checkbox"]').click();
    document.getElementById('mem-migrate-apply').click();
    await new Promise(r => setTimeout(r, 40));
    const optionsAfterApply = [...document.getElementById('mem-migrate-existing').options].map(o => o.value);

    // Externally add b3, then switch mode to 'existing' -> fillTargets() picks up b3 immediately
    bots = [...bots, { id: 'b3', name: 'Gamma External' }];
    const modeSel = document.getElementById('mem-migrate-mode');
    modeSel.value = 'existing';
    modeSel.dispatchEvent(new Event('change'));
    const optionsAfterModeSwitch = [...document.getElementById('mem-migrate-existing').options].map(o => o.value);

    return { hasRetry, recoveredPreview, optionsAfterApply, optionsAfterModeSwitch };
  });

  assert.equal(result.hasRetry, true, 'RC-14: Preview failure must expose .mem-preview-retry');
  assert.ok(result.recoveredPreview.includes('Recovered preview message'));
  assert.ok(result.optionsAfterApply.includes('b2'), 'RC-14: apply() must refresh target bot options');
  assert.ok(result.optionsAfterModeSwitch.includes('b3'), 'RC-14: switching to existing mode must refresh target bot options');
  await verifyClean();
});

test('RC-15: bot-dashboard recovers from selectBot failure, avoids false empty banner with activity, and guards partial/overflow fleet usage', async () => {
  const { page, verifyClean } = await makePage('<div id="dash-host"></div>', ['renderer/openbot-bot-dashboard.js']);
  const result = await page.evaluate(async () => {
    const host = document.getElementById('dash-host');
    const selectedQueries = [];
    let selectMode = 'reject';
    const snapshot = {
      ok: true,
      view: 'ceo',
      bots: [{ id: 'b1', name: 'Bot One' }],
      summary: { botCount: 1 },
      activity: {
        status: 'ready',
        range: { preset: '7d', timeZone: 'UTC', from: '2026-11-17', to: '2026-11-24' },
        request: { range: '7d', timeZone: 'UTC', scope: 'instance', instanceId: 'inst-1' },
        instances: [{ id: 'inst-1', label: 'Local' }],
        totals: { invocations: 10 },
        fleet: {
          bots: [{
            botId: 'b1',
            invocations: 10,
            modelRequests: 5,
            usage: {
              tokens: {
                input: { known: 2, value: 999, overflow: true }
                // output intentionally omitted; cache intentionally omitted
              }
            }
          }]
        }
      }
    };

    const mounted = window.OpenBotBotDashboard.mount(host, {
      snapshot,
      query: { range: '7d', timeZone: 'UTC', scope: 'instance', instanceId: 'inst-1' },
      onSelectBot: (botId, q) => {
        selectedQueries.push({ botId, q });
        if (selectMode === 'reject') return Promise.reject(new Error('switch failed'));
        if (selectMode === 'throw') throw new Error('sync throw');
      },
      onRefresh: () => {}
    });

    // No false empty banner when activityEnabled === true and profile/spaces absent
    const hasFalseEmpty = !!host.querySelector('#org-bot-dashboard-empty');

    // Open fleet bot detail with partial/overflow usage -> must NOT throw and must display 未知
    host.querySelector('[data-fleet-bot="b1"]').click();
    const detailEl = host.querySelector('#org-bot-dashboard-fleet-detail');
    const detailRendered = !!detailEl;
    const detailText = detailEl ? detailEl.textContent : '';

    // Click Open Bot data when onSelectBot rejects -> clears pendingBotId and renders error panel instead of hanging
    host.querySelector('.org-bot-dashboard-fleet-open-profile').click();
    await new Promise(r => setTimeout(r, 20));
    const errorAfterAsyncReject = !!host.querySelector('.org-bot-dashboard-error');
    const stillPendingAfterAsyncReject = !!host.querySelector('.org-bot-dashboard-activity-pending');

    // Re-update to ready, then test sync throw
    mounted.update(snapshot);
    selectMode = 'throw';
    host.querySelector('.org-bot-dashboard-fleet-open-profile').click();
    const errorAfterSyncThrow = !!host.querySelector('.org-bot-dashboard-error');

    mounted.destroy();
    return {
      hasFalseEmpty, detailRendered, detailText,
      errorAfterAsyncReject, stillPendingAfterAsyncReject,
      errorAfterSyncThrow, selectedQueries
    };
  });

  assert.equal(result.hasFalseEmpty, false, 'RC-15: Activity dashboard must not render empty banner');
  assert.equal(result.detailRendered, true, 'RC-15: Partial/overflow usage must not crash fleet detail');
  assert.ok(!result.detailText.includes('999'), 'RC-15: Overflow token metric must render Unknown, not raw overflow value');
  assert.equal(result.errorAfterAsyncReject, true, 'RC-15: Async selectBot rejection must show error recovery');
  assert.equal(result.stillPendingAfterAsyncReject, false);
  assert.equal(result.errorAfterSyncThrow, true, 'RC-15: Sync selectBot throw must show error recovery');
  assert.equal(result.selectedQueries[0].q.scope, 'instance', 'RC-15: copyQuery must be preserved');
  assert.equal(result.selectedQueries[0].q.instanceId, 'inst-1');
  await verifyClean();
});

test('RC-16: desktop preserves close error across in-flight refresh, sanitizes IPC errors, and guards missing task-status node', async () => {
  const { page, verifyClean } = await makePage(`
    <div id="desk-root">
      <div data-ob-desktop data-bot-id="b1">
        <button data-ob-desktop-refresh>Refresh</button>
        <button data-ob-desktop-close>Close</button>
        <input data-ob-desktop-task value="run task">
        <button data-ob-desktop-dispatch>Send</button>
      </div>
    </div>
  `, ['renderer/openbot-desktop.js']);

  const result = await page.evaluate(async () => {
    window.confirm = () => true;
    const reqs = [];
    window.OpenBotBridge = {
      desktopRequest: (body) => new Promise((resolve, reject) => reqs.push({ op: body.operation, resolve, reject })),
      dispatchTask: async () => ({ ok: true, task: { id: 'task-42', botId: 'b1', hostId: 'h1', screenDriverId: 'linux-desktop' } })
    };
    const root = document.getElementById('desk-root');
    const st = window.OpenBotDesktop.stateFor('b1');
    Object.assign(st, { running: true, available: true, desktopEnabled: true, hostId: 'h1', owner: 'human', generation: 1, statusAt: Date.now(), taskDraft: 'run task' });
    let repaints = 0;
    const rebind = () => window.OpenBotDesktop.bind(root, { id: 'b1', executionLocation: 'node' }, {
      rerender: () => { repaints++; rebind(); }
    });
    rebind();

    // Make statusAt stale so rerender() inside close's finally() kicks off a status refresh before preserveCloseError runs
    st.statusAt = Date.now() - 5000;
    root.querySelector('[data-ob-desktop-close]').click();
    await new Promise(r => setTimeout(r, 10));
    const closeReq = reqs.find(r => r.op === 'close');
    closeReq.reject(new Error("Error invoking remote method 'desktop:request': Error: 节点清理失败"));
    await new Promise(r => setTimeout(r, 20));
    const statusCountBefore = reqs.filter(r => r.op === 'status').length;
    // Resolve the single in-flight status refresh started by rebind(); chained preserveCloseError must restore st.error!
    reqs.find(r => r.op === 'status').resolve({ ok: true, running: true, available: true, desktopEnabled: true, hostId: 'h1', generation: 1 });
    await new Promise(r => setTimeout(r, 30));
    const statusCountAfter = reqs.filter(r => r.op === 'status').length;
    const preservedError = st.error;

    // Trigger task dispatch when [data-ob-desktop-task-status] is absent -> must not throw
    root.querySelector('[data-ob-desktop-dispatch]').click();
    await new Promise(r => setTimeout(r, 20));

    // Trigger a refresh and reject with null error -> must not throw TypeError
    root.querySelector('[data-ob-desktop-refresh]').click();
    await new Promise(r => setTimeout(r, 10));
    reqs[reqs.length - 1].reject(null);
    await new Promise(r => setTimeout(r, 20));
    const nullFallbackError = st.error;

    return { statusCountBefore, statusCountAfter, preservedError, taskId: st.taskId, taskNotice: st.taskNotice, nullFallbackError, repaints };
  });

  assert.equal(result.statusCountBefore, 1);
  assert.equal(result.statusCountAfter, 1, 'RC-16: preserveCloseError must chain onto in-flight refresh without duplicate status request');
  assert.equal(result.preservedError, '节点清理失败', 'RC-16: Sanitized close error must survive in-flight refresh completion');
  assert.equal(result.taskId, 'task-42', 'RC-16: Dispatch succeeds cleanly without [data-ob-desktop-task-status]');
  assert.ok(result.taskNotice.length > 0);
  assert.ok(result.nullFallbackError.length > 0, 'RC-16: Null error falls back safely');
  await verifyClean();
});
