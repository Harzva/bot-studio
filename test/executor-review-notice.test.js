'use strict';
// Narrow new Kimi finding only: actual index functions, fake IPC/DOM ports.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../renderer/index.html'),'utf8');
function fn(name){const start=source.indexOf('function '+name+'(');assert(start>=0);for(let end=source.indexOf('}',start);end>=0;end=source.indexOf('}',end+1)){const code=source.slice(start,end+1);try{new vm.Script('('+code+')');return code;}catch{}}throw Error(name);}
const turn=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){const node={hidden:true,dataset:{}},calls=[];const state={activeId:'a',botMode:'all',bots:[{id:'a',executorState:{status:'unknown',runId:'run-a'}},{id:'b',executorState:{status:'unknown',runId:'run-b'}}]};
 const context=vm.createContext({state,document:{body:{dataset:{ouwView:'bots'}}},$:()=>node,Promise,executorReviewEpoch:0,executorReviewKey:'',executorReviewRunId:'',unifiedWorkspaceScope:()=>({spaceId:'personal',scopeRevision:1}),bridge:{inspectExecutor(id){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});calls.push({id,resolve,reject});return promise;}}});
 vm.runInContext(['activeBot','botPaneContextKey','syncExecutorReview'].map(fn).join('\n'),context);return {context,state,node,calls};}
test('a current transient inspect rejection permits the next same-context review sync to retry',async()=>{
 const f=fixture();f.context.syncExecutorReview();await turn();f.calls[0].reject(Error('synthetic transient IPC rejection'));await turn();assert.equal(f.node.hidden,true);
 f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,2,'failure cached the key permanently; same-context sync never re-inspects');
 f.calls[1].resolve({ok:true,botId:'a',state:{status:'unknown',runId:'run-a'}});await turn();assert.equal(f.node.hidden,false);assert.equal(f.node.dataset.runId,'run-a');
});
test('typed ok:false produced by the real main workspaceRequest wrapper also permits a next-sync retry',async()=>{
 const f=fixture();f.context.syncExecutorReview();await turn();f.calls[0].resolve({ok:false,code:'AGENT_WORKSPACE_ERROR',message:'synthetic transient host failure'});await turn();assert.equal(f.node.hidden,true);
 f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,2,'typed host failure was cached as a successful inspection');
 f.calls[1].resolve({ok:true,botId:'a',state:{status:'unknown',runId:'run-a'}});await turn();assert.equal(f.node.hidden,false);assert.equal(f.node.dataset.runId,'run-a');
});
test('a late old-Bot failure cannot invalidate a newer already-verified review cache',async()=>{
 const f=fixture();f.context.syncExecutorReview();await turn();f.state.activeId='b';f.context.syncExecutorReview();await turn();f.calls[1].resolve({ok:true,botId:'b',state:{status:'unknown',runId:'run-b'}});await turn();assert.equal(f.node.hidden,false);
 f.calls[0].reject(Error('synthetic late old A'));await turn();f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,2);assert.equal(f.node.dataset.botId,'b');assert.equal(f.node.dataset.runId,'run-b');
});
test('valid idle or running inspections stay cached and never invent an unknown notice',async()=>{
 for(const status of ['idle','running']){const f=fixture();f.context.syncExecutorReview();await turn();f.calls[0].resolve({ok:true,botId:'a',state:{status,runId:'current-valid-run'}});await turn();f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,1);assert.equal(f.node.hidden,true);}
});
test('null, wrong-Bot and missing-state replies are unverified and permit retry without displaying foreign run data',async()=>{
 for(const response of [null,{ok:true,botId:'b',state:{status:'unknown',runId:'foreign-b'}},{ok:true,botId:'a'}]){const f=fixture();f.context.syncExecutorReview();await turn();f.calls[0].resolve(response);await turn();assert.equal(f.node.hidden,true);f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,2);f.calls[1].resolve({ok:true,botId:'a',state:{status:'unknown',runId:'run-a'}});await turn();assert.equal(f.node.dataset.runId,'run-a');}
});
test('same-context pending reads coalesce and failure waits for an ordinary later sync rather than recursively retrying',async()=>{
 const f=fixture();f.context.syncExecutorReview();f.context.syncExecutorReview();await turn();f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,1);
 f.calls[0].reject(Error('synthetic transient'));await turn();assert.equal(f.calls.length,1);f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,2);f.calls[1].resolve({ok:true,botId:'a',state:{status:'idle'}});await turn();
});
test('A to B to A late first rejection cannot clear the new same-Bot verified cache',async()=>{
 const f=fixture();f.context.syncExecutorReview();await turn();f.state.activeId='b';f.context.syncExecutorReview();await turn();f.calls[1].resolve({ok:true,botId:'b',state:{status:'idle'}});await turn();f.state.activeId='a';f.context.syncExecutorReview();await turn();f.calls[2].resolve({ok:true,botId:'a',state:{status:'unknown',runId:'run-a'}});await turn();
 f.calls[0].reject(Error('late first A'));await turn();f.context.syncExecutorReview();await turn();assert.equal(f.calls.length,3);assert.equal(f.node.hidden,false);assert.equal(f.node.dataset.runId,'run-a');
});

function routeFixture() {
  const node = { hidden: true, dataset: {} };
  const dispatches = [];
  const notices = [];
  const bot = { id: 'a', messages: [{ id: 'user-1', role: 'user', text: 'Plan the release' }], executorState: { status: 'idle' } };
  const pending = { id: 'stream-1', botId: 'a', sourceMessageId: 'user-1' };
  let current = pending;
  const context = vm.createContext({
    $: () => node,
    esc: value => String(value),
    tr: (_zh, en) => en,
    activeBot: () => bot,
    botById: id => id === bot.id ? bot : null,
    bridge: { smartRouteAction: action => dispatches.push(action) },
    executorReviewKey: '',
    executorReviewRunId: '',
    pendingFor: id => id === bot.id ? current : null,
    setPendingFor: (_id, next) => { current = next; },
    syncExecutorReview() {},
    state: { activeId: 'a', view: 'chat', botMode: 'all' },
    now: () => 1700000000000,
    brainPausedRuns: {},
    boardNotices: {},
    pendingChatFailureIds: new Set(),
    presenceOutcomes: {},
    codexGuidanceNotes: {},
    syncBrainActivity() {},
    updateActiveBusy() {},
    save() {},
    refreshBoard() {},
    clearPendingStatus() {},
    renderChat() {},
    toast: message => notices.push(message),
    primaryInboxSupported: () => false,
    sendBotMessage: (...args) => dispatches.push(args)
  });
  vm.runInContext([
    'smartRouteDiagnoseErrorText', 'executorReviewNeeded', 'smartRouteBlocksReplay', 'isHostChatFailureId',
    'findPrecedingUserPrompt', 'renderSmartRouteErrorBar', 'prefillRecoveryPrompt',
    'bindSmartRouteMessageActions', 'failPending', 'reconcileHostChatFailures'
  ].map(fn).join('\n'), context);
  return { bot, pending, context, dispatches, notices };
}

test('a verified Codex catalog launch failure is local, not an account error or a new delegation', () => {
  const {context,bot,dispatches}=routeFixture();
  const code='CODEX_SETTINGS_UNAVAILABLE';
  const result=context.smartRouteDiagnoseErrorText('Request failed',code);
  assert.equal(result.kind,'local_settings_unavailable');
  assert.equal(context.smartRouteDiagnoseErrorText('Request failed',code,'unknown').kind,'outcome_unknown');
  assert.equal(context.smartRouteDiagnoseErrorText('Request failed',code,'blocked').kind,'exit_unconfirmed');
  context.pickCodexHomeRemedies=()=>assert.fail('A local settings launch must not inspect account alternatives');
  bot.messages.push({role:'user',id:'user-2',text:'A later unrelated message'},
    {role:'error',errorCode:code,errorSourceMessageId:'user-1'});
  assert.equal(context.findPrecedingUserPrompt(bot,2),'Plan the release');
  const direct=context.renderSmartRouteErrorBar(bot,result,true,2);
  assert.match(direct,/not sent/i);
  assert.match(direct,/Bot Studio/);
  assert.match(direct,/edit-request/);
  assert.doesNotMatch(direct,/retry|switch|sign.in|account|DSH|claude-repair/i);
  for(const opts of [{toolRemediation:true},{isDelegatedTask:true,targetBot:{id:'b',name:'Claude'}}]){
    const html=context.renderSmartRouteErrorBar(bot,result,true,2,opts);
    assert.match(html,/not sent/i);
    assert.doesNotMatch(html,/edit-request|retry|switch|login|reassign|claude-repair/i);
  }
  bot.messages[2].errorSourceMessageId='removed-user';
  assert.equal(context.findPrecedingUserPrompt(bot,2),'');
  assert.doesNotMatch(context.renderSmartRouteErrorBar(bot,result,true,2),/edit-request/);
  bot.messages[2].errorSourceMessageId='user-1';
  bot.executorState={status:'unknown',runId:'pending'};
  assert.doesNotMatch(context.renderSmartRouteErrorBar(bot,result,true,2),/edit-request|retry|switch/);
  assert.deepEqual(dispatches,[]);
});

test('structured output limit and its exact legacy text have friendly non-network guidance', () => {
  const { context, bot } = routeFixture();
  const typed = context.smartRouteDiagnoseErrorText('Request failed', 'MODEL_OUTPUT_LIMIT');
  assert.equal(typed.kind, 'output_limit');
  assert.equal(context.smartRouteDiagnoseErrorText('调用失败：模型回答达到输出上限，工具请求未完整返回，请调整任务或输出上限', 'STREAM_INCOMPLETE').kind, 'output_limit');
  assert.equal(context.smartRouteDiagnoseErrorText('模型响应提前结束，回答未完成，请重试', 'STREAM_INCOMPLETE').kind, 'request_unfinished');
  assert.equal(context.smartRouteDiagnoseErrorText('HTTP 502 Bad Gateway').kind, 'gateway_error');
  assert.equal(context.smartRouteDiagnoseErrorText('No reply', 'NETWORK').kind, 'gateway_error');
  assert.equal(context.smartRouteDiagnoseErrorText('HTTP 401 Unauthorized').kind, 'auth_invalid');
  assert.equal(context.smartRouteDiagnoseErrorText('HTTP 429 Too Many Requests').kind, 'quota_exhausted');
  assert.equal(context.smartRouteDiagnoseErrorText('HTTP 400 Invalid input', 'API_ERROR').kind, 'request_unfinished');
  assert.equal(context.smartRouteDiagnoseErrorText('Busy', 'BOT_BUSY').kind, 'bot_busy');
  assert.equal(context.smartRouteDiagnoseErrorText('Codex failed', 'CODEX_TURN_FAILED').kind, 'executor_turn_failed');
  const bar = context.renderSmartRouteErrorBar(bot, typed, false, 1);
  assert.match(bar, /Edit original message/);
  assert.doesNotMatch(bar, /retry|network|unreachable/i);
});

test('current unknown directs to explicit review and blocks all replay including stale network remedies', () => {
  const { context, bot, dispatches } = routeFixture();
  bot.executorState = { status: 'unknown', runId: 'run-1' };
  const typed = context.smartRouteDiagnoseErrorText('Request failed', 'EXECUTOR_OUTCOME_UNKNOWN');
  assert.equal(typed.kind, 'outcome_unknown');
  assert.equal(context.smartRouteDiagnoseErrorText('模型回答达到输出上限', 'MODEL_OUTPUT_LIMIT', 'unknown').kind, 'outcome_unknown');
  assert.equal(context.smartRouteDiagnoseErrorText('Ended', 'MODEL_OUTPUT_LIMIT', 'blocked').kind, 'exit_unconfirmed');
  assert.equal(context.smartRouteDiagnoseErrorText('上一轮执行结果尚未核对确认，已保留锁定状态').kind, 'outcome_unknown');
  const bar = context.renderSmartRouteErrorBar(bot, typed, false, 1);
  assert.match(bar, /Review previous run/);
  assert.doesNotMatch(bar, /no external|stopped early|retry|unlock/i);
  assert.doesNotMatch(context.renderSmartRouteErrorBar(bot, context.smartRouteDiagnoseErrorText('HTTP 502'), false, 1), /data-smart-route-action="[^"]*retry/);
  assert.equal(context.prefillRecoveryPrompt(bot.id, 1), false);
  const staleButton = { dataset: { smartRouteAction: 'dual-auto-retry' }, addEventListener(_, handler) { this.click = handler; } };
  const node = { querySelectorAll: selector => selector === '[data-smart-route-action]' ? [staleButton] : [] };
  context.bindSmartRouteMessageActions(node, bot, 1, {});
  staleButton.click();
  assert.deepEqual(dispatches, []);
  bot.executorState = { status: 'idle' };
  assert.doesNotMatch(context.renderSmartRouteErrorBar(bot, typed, false, 1), /below the composer|retry|unlock/i);
});

test('recovery actions prefill composer without auto-resending and preserve existing drafts', () => {
  const { context, bot, dispatches, notices } = routeFixture();
  const events = [];
  const input = { value: '', focus: () => events.push('focus'), dispatchEvent: event => events.push(event.type) };
  context.$ = selector => selector === '#chat-input' ? input : null;
  context.personalComposerKey = id => id;
  context.personalComposer = { ready: id => id === bot.id };
  context.Event = Event;
  assert.equal(context.prefillRecoveryPrompt(bot.id, 1, 'Switched channel'), true);
  assert.equal(input.value, 'Plan the release');
  assert.deepEqual(events, ['input', 'focus']);
  assert.deepEqual(dispatches, []);
  assert.deepEqual(notices, ['Switched channel']);
  input.value = 'User edited draft';
  assert.equal(context.prefillRecoveryPrompt(bot.id, 1, 'Switched again'), true);
  assert.equal(input.value, 'User edited draft');
  assert.deepEqual(dispatches, []);
});

test('admitted failure keeps the typed cause on the chat row and skips raw active-chat toast', () => {
  const { context, bot, pending, notices } = routeFixture();
  context.failPending('Provider details', bot.id, pending.id, 'MODEL_OUTPUT_LIMIT');
  assert.equal(bot.messages[1].errorCode, 'MODEL_OUTPUT_LIMIT');
  assert.equal(bot.messages[1].text, 'Request failed: Provider details');
  assert.equal(context.boardNotices[bot.id], 'Reply reached its length limit');
  assert.equal(context.presenceOutcomes[bot.id].status, 'idle');
  assert.deepEqual(notices, []);
  context.failPending('Late error', bot.id, pending.id, 'NETWORK');
  assert.equal(bot.messages.length, 2);
});

test('editing output-limit input keeps drafts and never resends the original', () => {
  const { context, bot, dispatches, notices } = routeFixture();
  const events = [];
  const input = { value: '', focus: () => events.push('focus'), dispatchEvent: event => events.push(event.type) };
  context.$ = selector => selector === '#chat-input' ? input : null;
  context.personalComposerKey = id => id;
  context.personalComposer = { ready: id => id === bot.id };
  context.Event = Event;
  const button = { dataset: { smartRouteAction: 'edit-request' }, addEventListener(_, handler) { this.click = handler; } };
  const node = { querySelectorAll: selector => selector === '[data-smart-route-action]' ? [button] : [] };
  context.bindSmartRouteMessageActions(node, bot, 1, {});
  button.click();
  assert.equal(input.value, 'Plan the release');
  assert.deepEqual(events, ['input', 'focus']);
  input.value = 'In-progress draft';
  button.click();
  assert.equal(input.value, 'In-progress draft');
  assert.deepEqual(events, ['input', 'focus', 'focus']);
  assert.deepEqual(notices, ['Your current draft was kept.']);
  assert.deepEqual(dispatches, []);
});

test('executor state pushes keep an unsaved error with its source turn and respect completed or removed turns', () => {
  const context = vm.createContext({ pendingChatFailureIds: new Set(['err-1']) });
  vm.runInContext(fn('preserveLocalChatFailures'), context);
  const user = { id: 'user-1', role: 'user' };
  const failure = { id: 'err-1', role: 'error', errorSourceMessageId: 'user-1', errorCode: 'MODEL_OUTPUT_LIMIT' };
  const nextUser = { id: 'user-2', role: 'user' };
  const before = [{ id: 'a', messages: [user, failure] }];
  const after = [{ id: 'a', messages: [user, nextUser] }, { id: 'b', messages: [user] }];
  assert.equal(context.preserveLocalChatFailures(before, after), true);
  assert.deepEqual(after[0].messages, [user, failure, nextUser]);
  assert.deepEqual(after[1].messages, [user]);
  assert.equal(context.preserveLocalChatFailures(before, after), false);
  assert.equal(context.pendingChatFailureIds.size, 0, 'authoritative presence acknowledges the locally pending error');
  assert.equal(context.preserveLocalChatFailures(before, [{ id: 'a', messages: [user] }]), false, 'an acknowledged error is never reinserted after removal');
  context.pendingChatFailureIds.add('err-1');
  const completed = [{ id: 'a', messages: [user, { id: 'bot-1', role: 'bot', text: 'Completed' }] }];
  assert.equal(context.preserveLocalChatFailures(before, completed), false);
  context.pendingChatFailureIds.add('err-1');
  assert.equal(context.preserveLocalChatFailures(before, [{ id: 'a', messages: [nextUser] }]), false);
  assert.equal(context.preserveLocalChatFailures(before, []), false);
});

test('terminal IPC clears the pending stream without duplicating a persisted host failure row', () => {
  for (const snapshotFirst of [true, false]) {
    const { context, bot, pending } = routeFixture();
    const row = { id: 'msg_executor_failure_' + pending.id, kind: 'executor-failure', runId: pending.id,
      role: 'error', errorCode: 'MODEL_OUTPUT_LIMIT', text: 'Reply reached its length limit' };
    if (snapshotFirst) bot.messages.push(row);
    context.failPending(row.text, bot.id, pending.id, row.errorCode, 'failed', row.id);
    assert.equal(context.pendingFor(bot.id), null);
    if (!snapshotFirst) {
      assert.equal(bot.messages.length, 1);
      bot.messages.push(row);
    }
    assert.deepEqual(bot.messages.filter(message => message.role === 'error'), [row]);
    const bar = context.renderSmartRouteErrorBar(bot, context.smartRouteDiagnoseErrorText(row.text, row.errorCode), false, 1);
    assert.match(bar, /Edit original message/);
    assert.doesNotMatch(bar, /dismiss-error|retry/);
  }

  const { context, bot, pending } = routeFixture();
  context.failPending('Fixture failure', bot.id, pending.id, 'MODEL_OUTPUT_LIMIT', 'failed', 'msg_executor_failure_old_stream');
  assert.equal(bot.messages[1].errorCode, 'MODEL_OUTPUT_LIMIT', 'mismatched message ID cannot suppress a local failure row');
});

test('a committed output-limit snapshot settles the exact pending turn without terminal IPC', () => {
  const fixture = () => {
    const f = routeFixture();
    f.bot.executorState = { status: 'idle', runId: f.pending.id, reason: 'MODEL_OUTPUT_LIMIT', effectMayHaveStarted: false,
      nativeTerminal: { state: 'failed', runId: f.pending.id, source: 'dsh-runtime', ownerRef: 'executor:bot:' + f.bot.id } };
    const row = { id: 'msg_executor_failure_' + f.pending.id, kind: 'executor-failure', runId: f.pending.id, errorSourceMessageId: 'user-1',
      role: 'error', errorCode: 'MODEL_OUTPUT_LIMIT', text: 'Reply reached its length limit' };
    f.bot.messages.push(row);
    return { ...f, row };
  };

  for (const mismatch of [
    f => { f.bot.executorState.status = 'unknown'; },
    f => { f.bot.executorState.runId = 'other-stream'; },
    f => { f.bot.executorState.effectMayHaveStarted = true; },
    f => { f.bot.executorState.nativeTerminal.ownerRef = 'executor:bot:other'; },
    f => { f.row.kind = 'wrong-kind'; },
    f => { f.row.id = 'msg_executor_failure_other-stream'; },
    f => { f.row.errorSourceMessageId = 'other-message'; },
    f => { f.bot.messages.shift(); }
  ]) {
    const f = fixture();
    mismatch(f);
    f.context.reconcileHostChatFailures([f.bot]);
    assert.equal(f.context.pendingFor(f.bot.id), f.pending);
  }

  const { context, bot, pending, row } = fixture();
  context.steerOutcomeNotices = {};
  context.followupsByBot = { a: [{ text: 'Keep this draft' }] };
  context.reconcileHostChatFailures([bot]);
  assert.equal(context.pendingFor(bot.id), null);
  assert.deepEqual(bot.messages.filter(message => message.role === 'error'), [row]);
  assert.match(context.steerOutcomeNotices.a, /queued items were kept safely/);
  context.failPending(row.text, bot.id, pending.id, row.errorCode, 'failed', row.id);
  assert.deepEqual(bot.messages.filter(message => message.role === 'error'), [row]);
});
