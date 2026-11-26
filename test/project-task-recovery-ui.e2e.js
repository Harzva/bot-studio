'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');

const chrome = process.env.OPENBOT_RECOVERY_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const renderer = path.resolve(__dirname, '../renderer');
const evidence = process.env.OPENBOT_RECOVERY_EVIDENCE;

async function fixture(t, dark = false) {
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: dark ? { width: 550, height: 740 } : { width: 1000, height: 800 } });
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.abort());
  await page.setContent('<html lang="en"><main aria-label="Work area"><h1>Engineering chat</h1><div id="chat"></div><div id="detail"></div></main></html>');
  await page.addStyleTag({ content: `
    html { --text:${dark ? '#e5e5e6' : '#222'}; --text-2:${dark ? '#bcbcc2' : '#51545a'};
      --text-3:${dark ? '#a6a6a8' : '#686970'}; --bg-panel:${dark ? '#212224' : '#fff'};
      --border-soft:${dark ? '#3e4042' : '#dcdde0'}; --danger:${dark ? '#ffa39a' : '#a3332f'};
      --bg-hover:${dark ? '#333335' : '#efeff1'}; --accent:#467bce; --bg:var(--bg-panel);
      background:${dark ? '#171819' : '#f6f6f7'}; color:var(--text); font:14px system-ui,sans-serif;
      color-scheme:${dark ? 'dark' : 'light'};
    }
    main { max-width:690px; margin:28px auto; padding:0 14px; }
    h1 { font-size:17px; font-weight:650; margin:0 0 16px; }
    #detail { margin-top:16px; }
  ` });
  await page.addStyleTag({ path: path.join(renderer, 'openbot-chat-handoffs.css') });
  await page.addStyleTag({ path: path.join(renderer, 'openbot-task-recovery.css') });
  await page.addScriptTag({ path: path.join(renderer, 'openbot-task-recovery.js') });
  await page.addScriptTag({ path: path.join(renderer, 'openbot-chat-handoffs.js') });
  await page.evaluate(() => {
    const scope = { spaceId:'personal', scopeRevision:4 };
    const fixture = window.fixture = {
      scope, reads:[], actions:[], navigation:[], settings:[], active:true,
      recovery: {
        runId:'run-original', revision:6, taskId:'task-1', projectId:'project-1', threadId:'thread-1',
        projectName:'Workbench', title:'Verify project import and the files sidebar', sourceKind:'workspace-run',
        status:'blocked', blocker:{ kind:'auth', code:'AGENT_AUTH_INVALID', stage:'before-dispatch' },
        progress:{ status:'recorded', items:[
          { id:'admission', status:'confirmed' }, { id:'dispatch', status:'not-started' },
          { id:'output', status:'not-started' }, { id:'verification', status:'not-started' }
        ] },
        verification:{ status:'not-run' },
        actions:[{id:'retry',enabled:true},{id:'inspect-run',enabled:true},{id:'inspect-files',enabled:true},
          {id:'open-agent-account',enabled:true},{id:'choose-alternative',enabled:true}]
      }
    };
    fixture.getScope = () => ({...fixture.scope});
    fixture.options = {
      getScope:fixture.getScope,
      onOpenEntity:ref => fixture.navigation.push(ref),
      onOpenLegacyTask:id => fixture.navigation.push({type:'LegacyTask',id}),
      onOpenSettings:(id, card) => fixture.settings.push({id,runId:card.runId}),
      showUnavailable:true
    };
    fixture.options.bridge = {
      projectTaskRecovery:async query => {
        fixture.reads.push(query);
        if (fixture.revoked) return {ok:false,code:'UW_SCOPE_REVOKED'};
        if (fixture.holdRead) await new Promise(resolve => { fixture.finishRead = resolve; });
        const projection = fixture.recovery ? {...fixture.recovery} : null;
        if (projection && ['LegacyTask','ToolRun'].includes(query.ref.type)) {
          projection.sourceKind = query.ref.type === 'LegacyTask' ? 'legacy-task' : 'tool-run';
          projection.actions = projection.actions.filter(action => action.id !== 'retry');
          if (query.ref.type === 'ToolRun') projection.messageId = query.ref.id;
          else {
            projection.projectId = null;
            projection.projectName = '';
            projection.threadId = null;
            projection.blocker = {...projection.blocker, stage:'after-dispatch'};
            projection.progress = {status:'recorded', items:[{id:'admission',status:'confirmed'},
              {id:'dispatch',status:'confirmed'},{id:'output',status:'unknown'},{id:'verification',status:'unknown'}]};
            projection.actions = projection.actions.filter(action => action.id !== 'inspect-files');
          }
        }
        return {ok:true,spaceId:query.spaceId,scopeRevision:query.scopeRevision,recovery:projection};
      },
      recoverProjectTask:async query => {
        fixture.actions.push(query);
        if (fixture.noActionReceipt) throw new Error('fixture IPC disconnected');
        return {...scope,ok:true,retryRunId:'run-retry'};
      }
    };
  });
  t.after(() => assert.deepEqual(errors, []));
  return page;
}

async function capture(page, filename) {
  if (!evidence) return;
  const target = path.join(evidence, filename);
  await page.screenshot({ path:target, animations:'disabled' });
  fs.chmodSync(target, 0o600);
}

test('ordinary task feedback opens a scoped recovery card from the host on keyboard activation', { skip:!fs.existsSync(chrome) }, async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const { options } = window.fixture;
    window.OpenBotChatHandoffs.mount(document.querySelector('#chat'), {
      botId:'primary',
      bots:[{id:'primary',name:'Project BOT'},{id:'executor',name:'Codex'}],
      onOpenTask:options.onOpenLegacyTask,
      recovery:options,
      groups:[{id:'feedback:task-1',direction:'feedback',at:1795696800000,taskIds:['task-1'],peerIds:['executor'],
        items:[{taskId:'task-1',peerId:'executor',title:'Verify project import',status:'failed'}]}]
    });
  });
  const toggle = page.getByRole('button', {name:/View recovery options/});
  await toggle.waitFor();
  assert.equal(await page.evaluate(() => window.fixture.reads.length), 0);
  await toggle.press('Enter');
  const card = page.getByRole('region', {name:'Project task recovery'});
  await card.getByText('Agent login or account authorization failed', {exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => window.fixture.reads), [
    {spaceId:'personal',scopeRevision:4,ref:{type:'LegacyTask',id:'task-1'},botId:'primary'}
  ]);
  assert.ok(await card.getByText('Original goal verification', {exact:true}).isVisible());
  assert.equal(await card.getByRole('button', {name:'Continue original goal'}).count(), 0);
  await card.getByRole('button', {name:'Inspect original run'}).press('Enter');
  assert.equal(await card.locator('details').evaluate(node => node.open && document.activeElement.tagName === 'SUMMARY'), true);
  assert.ok(await card.getByText('AGENT_AUTH_INVALID', {exact:true}).isVisible());
  await card.getByRole('button', {name:'Check login or switch account'}).press('Enter');
  assert.deepEqual(await page.evaluate(() => window.fixture.settings), [{id:'open-agent-account',runId:'run-original'}]);
  assert.equal(await page.evaluate(() => window.fixture.actions.length), 0);
  await capture(page, '01-chat-feedback-recovery-light.png');
  await page.evaluate(() => { window.fixture.revoked = true; });
  await card.getByRole('button', {name:'Reload receipt'}).click();
  await card.getByRole('alert').getByText('The recovery receipt is unavailable. Reload or inspect the original task.').waitFor();
  assert.equal(await card.getByText('Agent login or account authorization failed', {exact:true}).count(), 0);
  assert.equal(await card.getByRole('button', {name:'Check login or switch account'}).count(), 0);
});

test('a lost action receipt disables repeated dispatch, and recovery stays separate from verification', { skip:!fs.existsSync(chrome) }, async t => {
  const page = await fixture(t, true);
  await page.evaluate(() => {
    const fixture = window.fixture;
    fixture.noActionReceipt = true;
    window.OpenBotTaskRecovery.append(document.querySelector('#detail'), {
      ...fixture.options,ref:{type:'Run',id:'run-original'}
    });
  });
  const card = page.getByRole('region', {name:'Project task recovery'});
  const retry = card.getByRole('button', {name:'Continue original goal'});
  await retry.press('Enter');
  await card.getByRole('alert').getByText('The action receipt needs confirmation. Reload the original run state.').waitFor();
  assert.deepEqual(await page.evaluate(() => window.fixture.actions), [
    {spaceId:'personal',scopeRevision:4,runId:'run-original',revision:6,action:'retry'}
  ]);
  assert.equal(await retry.isEnabled(), false);
  assert.ok(await card.getByText('Not yet verified', {exact:true}).isVisible());
  assert.equal(await card.getByText('Goal verified', {exact:true}).count(), 0);
  await page.evaluate(() => {
    window.fixture.recovery = {...window.fixture.recovery,status:'recovering',retryRunId:'run-retry',blocker:null,
      verification:{status:'pending'},actions:[{id:'inspect-run',enabled:true}]};
  });
  await card.getByRole('button', {name:'Reload receipt'}).click();
  await card.getByText('Recovering', {exact:true}).waitFor();
  assert.ok(await card.getByText('Awaiting verification', {exact:true}).isVisible());
  assert.equal(await page.evaluate(() => window.fixture.actions.length), 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await capture(page, '02-project-run-recovery-dark.png');
});

test('a late receipt cannot render after the workspace scope changes', { skip:!fs.existsSync(chrome) }, async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const fixture = window.fixture;
    fixture.holdRead = true;
    fixture.pendingRead = window.OpenBotTaskRecovery.append(document.querySelector('#detail'), {
      ...fixture.options,ref:{type:'Run',id:'run-original'},lazy:true
    }).refresh();
  });
  await page.waitForFunction(() => typeof window.fixture.finishRead === 'function');
  await page.evaluate(async () => {
    const fixture = window.fixture;
    fixture.scope.scopeRevision = 5;
    fixture.finishRead();
    await fixture.pendingRead;
  });
  assert.equal(await page.getByRole('region', {name:'Project task recovery'}).count(), 0);
});

test('unified Run detail mounts the card and verification navigates to the original output', { skip:!fs.existsSync(chrome) }, async t => {
  const page = await fixture(t);
  await page.addStyleTag({ path: path.join(renderer, 'openbot-unified-workspace.css') });
  await page.addScriptTag({ path: path.join(renderer, 'openbot-session-execution-view.js') });
  await page.addScriptTag({ path: path.join(renderer, 'openbot-unified-workspace.js') });
  await page.evaluate(async () => {
    const fixture = window.fixture;
    const scope = fixture.getScope();
    const botRef = {type:'BotInstanceRef',id:'bot-1'};
    const run = {type:'Run',id:'run-original',threadId:'thread-1',status:'failed',outcomeUnknown:false};
    const thread = {type:'Thread',id:'thread-1',kind:'task',title:'Original project thread',botRef,primaryProjectId:'project-1',
      messageSourceRef:{sourceType:'unified-thread'}};
    const bots = [{id:'bot-1',botId:'bot-1',name:'Project BOT',model:'fixture-model'}];
    const state = {...scope,ok:true,bots,projects:[],roots:[],tasks:[],threads:[thread],runs:[run],
      preferences:{sidebarNavigationMode:'views',sidebarViews:['bots','projects','files']}};
    fixture.recovery = {...fixture.recovery,status:'awaiting-verification',outputMessageId:'message-goal-result',
      verification:{status:'pending'},actions:[{id:'verify-goal',enabled:true}]};
    const bridge = {...fixture.options.bridge,
      unifiedWorkspaceState:async () => state,
      unifiedWorkspaceDetail:async ({ref}) => {
        const entity = ref.type === 'Run' ? run : thread;
        return {...scope,ok:true,entity,relations:[],activity:[],contextSnapshots:[],runs:[run],messages:[
          {id:'message-goal-result',role:'bot',text:'The original goal result from the host.'}
        ]};
      },
      onUnifiedWorkspaceChanged:() => () => {}
    };
    const controller = window.OpenBotUnifiedWorkspace.create({
      bridge,getScope:fixture.getScope,sidebarMount:document.querySelector('#chat'),contentMount:document.querySelector('#detail'),
      showLegacyContent:() => {}
    });
    controller.start();
    await controller.refresh();
    controller.open({type:'Run',id:'run-original'});
  });
  const card = page.getByRole('region', { name:'Project task recovery' });
  await card.getByText('Awaiting goal verification', { exact:true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.fixture.reads[0]), {
    spaceId:'personal',scopeRevision:4,ref:{type:'Run',id:'run-original'}
  });
  await card.getByRole('button', { name:'Review the result for verification' }).click();
  const output = page.getByText('The original goal result from the host.', {exact:true});
  await output.waitFor();
  assert.equal(await output.locator('xpath=ancestor::*[@data-ouw-session-message-id]').getAttribute('data-ouw-session-message-id'), 'message-goal-result');
});

test('host-owned direct Agent failure uses the exact message receipt identity', { skip:!fs.existsSync(chrome) }, async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    const fixture = window.fixture;
    fixture.recovery = {...fixture.recovery,status:'needs-review',projectId:null,projectName:'',title:'',
      blocker:{kind:'model',code:'AGENT_MODEL_INVALID',stage:'unverified'},
      verification:{status:'unavailable'},
      actions:[{id:'inspect-run',enabled:true},{id:'open-model-settings',enabled:true}]};
    window.OpenBotTaskRecovery.append(document.querySelector('#detail'), {
      ...fixture.options,ref:{type:'ToolRun',id:'agent-result-message'},botId:'primary'
    });
  });
  const card = page.getByRole('region', {name:'Project task recovery'});
  await card.getByText('The current model configuration could not run', {exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(() => window.fixture.reads[0]), {
    spaceId:'personal',scopeRevision:4,ref:{type:'ToolRun',id:'agent-result-message'},botId:'primary'
  });
  assert.equal(await card.getByRole('button', {name:'Continue original goal'}).count(), 0);
  await card.getByRole('button', {name:'Check model settings'}).click();
  assert.deepEqual(await page.evaluate(() => window.fixture.settings), [{id:'open-model-settings',runId:'run-original'}]);
});
