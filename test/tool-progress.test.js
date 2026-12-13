'use strict';
const { tr } = require('./helpers/ui-copy');
// Replay the renderer boundary which previously left finished cloud workers
// labelled "正在处理" / "已暂停". No model, Node, or browser service is used.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');
const brain = require('../renderer/openbot-brain');
const source = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
function slice(from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert(start >= 0 && end > start, from); return source.slice(start, end);
}
function fixture() {
  const bots = ['brain', 'alpha', 'beta'].map(id => ({ id, name: id, messages: [], files: [] }));
  const pending = {}, rendered = [];
  const context = {
    tr, state: { bots, activeId: 'brain', primaryBotId: 'brain', orgMinimal: true, showProgress: true, showToolDetails: false },
    taskCache: [], taskMutationSeq: 0, taskMutationAt: {}, toolEventsByBot: {}, toolApprovalsByBot: {}, aguiActivitiesByBot: {}, brainPausedRuns: {},
    pendingFor: id => pending[id], botById: id => bots.find(bot => bot.id === id), activeBot: () => bots[0],
    window: { OpenBotBrain: brain }, now: () => 1000,
    brainRunIsActive: (botId, event) => brain.runActive(botId, event, pending[botId], context.taskCache),
    advanceBrainActivity() {}, syncBrainActivity() {}, renderAll() {}, renderChat() {}, renderSidebar() {},
    renderOrgDrawer() {}, refreshPresence() {}, refreshTaskStrip() {}, scrollChat() {}, bindToolUi() {},
    esc: value => String(value), document: { createElement: () => ({ innerHTML: '', dataset: {} }) },
    unread: {}, console
  };
  const code = [slice('function appendToolUi(', 'function sanitizeApprovalArgs('),
    slice('function taskActive(', 'function loadTasks('), slice('function onTaskUpdate(', '/* ---------- 云上节点'),
    slice('function toolEventLabel(', 'function showToolApproval('), slice('function showToolEvent(', 'function applyRemoteState(')].join('\n');
  vm.runInNewContext(code, context);
  return { context, pending, bots,
    event: event => context.showToolEvent(event), update: task => context.onTaskUpdate({ task }),
    rows() { rendered.length = 0; context.appendToolUi(bots[0], { appendChild: line => rendered.push(line) });
      return rendered.filter(line => line.className === 'tool-event').map(line => line.innerHTML); }
  };
}
const task = (id, botId, status = 'running') => ({ id, runId: id, botId, status, delegatorBotId: 'brain', dispatchSource: 'bot', parentRunId: 'round' });
const event = (id, botId, type = 'call') => ({ type, botId, runId: id, taskId: id, sourceTaskId: id });

test('finishing one worker retires just its own activity and leaves pending input visible', () => {
  const f = fixture();
  const done = event('completed_run', 'alpha');
  const other = event('another_run', 'alpha');
  const form = { ...done, activityType: 'user_input' };
  f.context.aguiActivitiesByBot.alpha = [done, other, form];
  f.context.clearToolProgress('alpha', done);
  assert.deepEqual(Array.from(f.context.aguiActivitiesByBot.alpha), [other, form]);
});

test('an old approval resolution cannot change the choice of a later run', () => {
  const f = fixture();
  const approval = { id:'review', botId:'alpha', state:'pending', runId:'now' };
  f.context.toolApprovalsByBot.alpha = [approval];
  f.event({ type:'approval-resolved', botId:'alpha', id:'review', runId:'previous', ok:true });
  assert.equal(approval.state, 'pending');
  f.event({ type:'approval-resolved', botId:'alpha', id:'review', runId:'now', ok:false });
  assert.equal(approval.state, 'denied');
  assert.equal(approval.resolvedByHost, true);
});

test('terminal task:update clears actual worker progress; final is not displayed as running', () => {
  const f = fixture(); f.update(task('a', 'alpha')); f.update(task('b', 'beta'));
  f.event(event('a', 'alpha', 'paused')); f.event(event('b', 'beta', 'final'));
  assert(f.rows().some(row => row.includes('alpha · ') && row.includes('已暂停')));
  assert(f.rows().some(row => row.includes('beta · ') && row.includes('已完成')));
  f.update(task('a', 'alpha', 'done'));
  assert.equal(f.rows().length, 1); assert(!f.rows()[0].includes('alpha · '));
  f.update(task('b', 'beta', 'done')); assert.deepEqual(f.rows(), []);
});

test('late paused/final events cannot revive a completed cloud task', () => {
  const f = fixture(); f.update(task('old', 'alpha', 'done'));
  f.event(event('old', 'alpha', 'paused')); f.event(event('old', 'alpha', 'final'));
  assert.deepEqual(f.rows(), []);
  f.update(task('new', 'alpha')); f.event(event('new', 'alpha', 'resumed'));
  f.event(event('old', 'alpha', 'paused'));
  assert.equal(f.rows().length, 1); assert(f.rows()[0].includes('已继续')); assert(!f.rows()[0].includes('已暂停'));
});

test('one task finishing preserves an independent task on the same Bot and its ownership fields', () => {
  const f = fixture(); f.update(task('one', 'alpha')); f.update(task('two', 'alpha'));
  f.event(event('one', 'alpha', 'paused')); f.event(event('two', 'alpha', 'call'));
  f.update(task('one', 'alpha', 'done'));
  assert.equal(f.context.toolEventsByBot.alpha.length, 1);
  assert.equal(f.context.toolEventsByBot.alpha[0].runId, 'two');
  assert.equal(f.context.toolEventsByBot.alpha[0].sourceTaskId, 'two');
  assert.equal(f.rows().length, 1); assert(f.rows()[0].includes('正在处理'));
});

test('task completion and old chat completion cannot erase a newer chat round on the same Bot', () => {
  const f = fixture(); f.pending.alpha = { id: 'new-chat', botId: 'alpha' };
  f.update(task('old-task', 'alpha'));
  f.event(event('old-task', 'alpha', 'paused'));
  f.event({ type: 'call', botId: 'alpha', streamId: 'new-chat', runId: 'new-chat' });
  f.update(task('old-task', 'alpha', 'done'));
  f.context.clearToolProgress('alpha', { id: 'old-chat', botId: 'alpha' });
  assert.equal(f.context.toolEventsByBot.alpha.length, 1); assert.equal(f.rows().length, 1);
  assert.equal(f.context.toolEventsByBot.alpha[0].streamId, 'new-chat');
});

test('explicit source task and Bot ownership take precedence over coincident run identifiers', () => {
  const f = fixture(), scope = task('right', 'alpha');
  assert.equal(f.context.toolProgressMatches({ ...event('right', 'alpha'), sourceTaskId: 'wrong' }, scope), false);
  assert.equal(f.context.toolProgressMatches(event('right', 'beta'), scope), false);
  assert.equal(f.context.toolProgressMatches(event('right', 'alpha'), scope), true);
});

test('details retain terminal history while progress preference can hide it completely', () => {
  const f = fixture(); f.context.state.showToolDetails = true;
  f.update(task('a', 'alpha')); f.event(event('a', 'alpha', 'final')); f.update(task('a', 'alpha', 'done'));
  assert.equal(f.context.toolEventsByBot.alpha.length, 1); assert(f.rows()[0].includes('工具完成'));
  f.context.state.showToolDetails = false; assert.deepEqual(f.rows(), []);
  f.update(task('b', 'beta')); f.event(event('b', 'beta')); assert.equal(f.rows().length, 1);
  f.context.state.showProgress = false; assert.deepEqual(f.rows(), []);
});

test('usage never replaces a running step or evicts a pending interactive card', () => {
  const f = fixture();
  f.update(task('busy', 'alpha'));
  f.event(event('busy', 'alpha'));
  const initial = f.rows();
  assert.equal(initial.length, 1);
  const card = { activityType:'user_input', messageId:'pending', _activityKey:'pending' };
  f.context.aguiActivitiesByBot.alpha = [card];
  for (const details of [false,true]) {
    f.context.state.showToolDetails = details;
    const rows = f.rows();
    const before = f.context.toolEventsByBot.alpha.length;
    for(let i=0;i<10;i++){
      f.event({...event('busy','alpha','usage'),usage:{totalTokens:i}});
      f.context.showAguiActivity({type:i%2?'ACTIVITY_SNAPSHOT':'ACTIVITY_DELTA',
        activityType:'usage',botId:'alpha',messageId:'count-'+i,content:{totalTokens:i}});
    }
    assert.deepEqual(f.rows(), rows);
    assert.equal(f.context.toolEventsByBot.alpha.length, before);
    assert.deepEqual(f.context.aguiActivitiesByBot.alpha,[card]);
  }
});

test('remote screen approval lifecycle resolves expired cards despite its category kind', () => {
  const f = fixture();
  f.context.toolApprovalsByBot.alpha = [
    { id:'expired-input', state:'pending' }, { id:'other-approval', state:'pending' }
  ];
  f.event({ ...event('worker', 'alpha', 'approval-resolved'), kind:'screen', id:'expired-input', ok:false, reason:'授权等待超时' });
  assert.equal(f.context.toolApprovalsByBot.alpha[0].state, 'denied');
  assert.equal(f.context.toolApprovalsByBot.alpha[0].result, '授权等待超时');
  assert.equal(f.context.toolApprovalsByBot.alpha[1].state, 'pending');
  assert.equal((f.context.toolEventsByBot.alpha || []).length, 0, 'approval outcome belongs on its existing card');
  f.event({ botId:'alpha', kind:'approval-resolved', id:'other-approval', ok:true });
  assert.equal(f.context.toolApprovalsByBot.alpha[1].state, 'allowed', 'legacy kind-only events remain supported');
});
