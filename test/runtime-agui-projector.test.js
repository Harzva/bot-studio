'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventType } = require('@ag-ui/core');
const {
  SUPPORTED_ENGINES,
  MAX_ACTIVITY_PREVIEW_BYTES,
  sanitizeActivityPayload,
  createRuntimeAguiProjector,
} = require('../src/runtime-agui-projector');

test('projector rejects invalid engine or scope identifiers', () => {
  assert.deepEqual(SUPPORTED_ENGINES, ['acp', 'codex-app-server', 'dsh', 'cli']);
  assert.throws(() => createRuntimeAguiProjector({ engine: 'unknown', threadId: 't1', runId: 'r1' }), {
    code: 'AGUI_PROJECTOR_INVALID_ENGINE',
  });
  assert.throws(() => createRuntimeAguiProjector({ engine: 'acp', threadId: '', runId: 'r1' }), {
    code: 'AGUI_PROJECTOR_INVALID_SCOPE',
  });
  assert.throws(() => createRuntimeAguiProjector({ engine: 'acp', threadId: 't1', runId: '' }), {
    code: 'AGUI_PROJECTOR_INVALID_SCOPE',
  });
});

test('projects ACP stream into standard AG-UI events and requires explicit completion', () => {
  const streamed = [];
  const p = createRuntimeAguiProjector({
    engine: 'acp',
    threadId: 'thread-acp',
    runId: 'run-acp',
    onEvent: ev => streamed.push(ev),
  });

  p.project({ method: 'session/prompt' });
  p.project({ method: 'session/update', params: { update: { sessionUpdate: 'plan', entries: [{ title: 'Check files' }] } } });
  p.project({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read_file', rawInput: { path: 'a.txt' } } } });
  p.project({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: 'ok' } } });
  p.project({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } } });
  p.project({ type: 'session/prompt/result', stopReason: 'end_turn' });

  assert.equal(streamed[0].type, EventType.RUN_STARTED);
  assert.ok(streamed.some(e => e.type === EventType.STEP_STARTED && e.stepName === 'plan'));
  assert.ok(streamed.some(e => e.type === EventType.TOOL_CALL_START && e.toolCallId === 'tc-1' && e.toolCallName === 'read_file'));
  assert.ok(streamed.some(e => e.type === EventType.TOOL_CALL_ARGS && e.toolCallId === 'tc-1'));
  assert.ok(streamed.some(e => e.type === EventType.TOOL_CALL_END && e.toolCallId === 'tc-1'));
  assert.ok(streamed.some(e => e.type === EventType.TOOL_CALL_RESULT && e.toolCallId === 'tc-1' && e.content === 'ok'));
  assert.ok(streamed.some(e => e.type === EventType.TEXT_MESSAGE_START));
  assert.ok(streamed.some(e => e.type === EventType.TEXT_MESSAGE_CONTENT && e.delta === 'Done.'));
  assert.ok(streamed.some(e => e.type === EventType.TEXT_MESSAGE_END));
  assert.ok(streamed.some(e => e.type === EventType.STEP_FINISHED && e.stepName === 'plan'));
  const last = streamed.at(-1);
  assert.equal(last.type, EventType.RUN_FINISHED);
  assert.deepEqual(last.outcome, { type: 'success' });
  assert.equal(p.state().status, 'completed');
});

test('projects codex-app-server items, deltas, subagents, and cancellation honestly', () => {
  const p = createRuntimeAguiProjector({
    engine: 'codex-app-server',
    threadId: 'thread-codex',
    runId: 'run-codex',
  });

  const events = p.projectBatch([
    { method: 'turn/started' },
    { method: 'item/started', params: { item: { id: 'r1', type: 'reasoning' } } },
    { method: 'item/completed', params: { item: { id: 'r1', type: 'reasoning', summary: 'Analyzing' } } },
    { method: 'item/started', params: { item: { id: 'sub-1', type: 'collabAgentToolCall', agent: 'reviewer', prompt: 'Inspect diff' } } },
    { method: 'item/agentMessage/delta', params: { itemId: 'msg-1', delta: 'Partial ' } },
    { method: 'item/completed', params: { item: { id: 'sub-1', type: 'collabAgentToolCall', status: 'completed', result: 'LGTM' } } },
    { method: 'item/completed', params: { item: { id: 'msg-1', type: 'agentMessage', text: 'Partial ' } } },
    { method: 'turn/completed', params: { turn: { id: 't1', status: 'interrupted' } } },
  ]);

  assert.equal(events[0].type, EventType.RUN_STARTED);
  assert.ok(events.some(e => e.type === EventType.SUBAGENT_STARTED && e.subagentRunId === 'sub-1' && e.name === 'reviewer'));
  assert.ok(events.some(e => e.type === EventType.SUBAGENT_FINISHED && e.subagentRunId === 'sub-1' && e.result === 'LGTM'));
  assert.ok(events.some(e => e.type === EventType.TEXT_MESSAGE_CONTENT && e.delta === 'Partial '));
  const terminal = events.at(-1);
  assert.equal(terminal.type, EventType.RUN_FINISHED);
  assert.deepEqual(terminal.outcome, { type: 'cancelled' });
  assert.equal(p.state().status, 'cancelled');

  // Late events after terminal are ignored
  assert.deepEqual(p.project({ method: 'item/agentMessage/delta', params: { itemId: 'msg-2', delta: 'late' } }), []);
});

test('projects dsh and cli events cleanly including steps, tools, subagent error, and activity delta', () => {
  const dsh = createRuntimeAguiProjector({ engine: 'dsh', threadId: 't-dsh', runId: 'r-dsh' });
  const dshEvents = dsh.projectBatch([
    { type: 'harness-start' },
    { type: 'step/started', stepName: 'planning' },
    { type: 'subagent/started', subagentRunId: 'sa-1', name: 'worker', description: 'Check sk-1234567890abcdefghij1234' },
    { type: 'activity/snapshot', activityId: 'board-1', activityType: 'team_task_board', content: { progress: 0 } },
    { type: 'activity/delta', activityId: 'board-1', activityType: 'team_task_board', patch: [{ op: 'replace', path: '/progress', value: 1 }] },
    { type: 'subagent/error', subagentRunId: 'sa-1', message: 'Failed with Bearer token_abcdefghijklmnopqrstuv', code: 'E_SUB' },
    { type: 'tool/start', toolCallId: 'tool-1', toolName: 'search', arguments: { q: 'docs' } },
    { type: 'tool/result', toolCallId: 'tool-1', content: 'found' },
    { type: 'text/delta', delta: 'All checked.', messageId: 'm1' },
    { type: 'step/finished', stepName: 'planning' },
    { type: 'run/finished', status: 'completed' },
  ]);

  const saStart = dshEvents.find(e => e.type === EventType.SUBAGENT_STARTED);
  assert.ok(saStart);
  assert.equal(saStart.description.includes('sk-1234567890'), false);
  const saErr = dshEvents.find(e => e.type === EventType.SUBAGENT_ERROR);
  assert.ok(saErr);
  assert.equal(saErr.message.includes('token_abcdefghijklmnopqrstuv'), false);
  assert.ok(dshEvents.some(e => e.type === EventType.ACTIVITY_DELTA && e.messageId === 'activity:board-1'));
  assert.equal(dshEvents.at(-1).type, EventType.RUN_FINISHED);
  assert.deepEqual(dshEvents.at(-1).outcome, { type: 'success' });

  const cli = createRuntimeAguiProjector({ engine: 'cli', threadId: 't-cli', runId: 'r-cli' });
  const cliEvents = cli.projectBatch([
    { type: 'thread.started' },
    { type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: 'ls' } },
    { type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution', output: 'ok', exit_code: 0 } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'CLI ok' } } },
    { type: 'turn.completed' },
  ]);
  assert.ok(cliEvents.some(e => e.type === EventType.TOOL_CALL_START && e.toolCallId === 'cmd-1'));
  assert.ok(cliEvents.some(e => e.type === EventType.TEXT_MESSAGE_CONTENT && e.delta === 'CLI ok'));
  assert.equal(cliEvents.at(-1).type, EventType.RUN_FINISHED);
});

test('unknown upstream item.type/notifications never silently vanish, redact secrets, bound to 8 KiB, and coalesce by activityId', () => {
  const p = createRuntimeAguiProjector({ engine: 'codex-app-server', threadId: 't-unk', runId: 'r-unk' });
  const bigDetail = 'x'.repeat(20000);
  const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"apiKey":"secret-val","nested":"Bearer abcdefghijklmnopqrstuvwx1234"}');

  const first = p.project({
    method: 'item/started',
    params: {
      item: {
        id: 'widget-99',
        type: 'futureInteractiveWidgetV9',
        ...protoPayload,
        detail: bigDetail,
      },
    },
  });
  const snap1 = first.find(e => e.type === EventType.ACTIVITY_SNAPSHOT);
  assert.ok(snap1);
  assert.equal(snap1.activityType, 'generic');
  assert.equal(snap1.messageId, 'activity:widget-99');
  assert.equal(snap1.replace, true);
  assert.equal({}.polluted, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(snap1.content), 'utf8') <= MAX_ACTIVITY_PREVIEW_BYTES);
  assert.equal(snap1.content.truncated, true);
  assert.equal(JSON.stringify(snap1).includes('secret-val'), false);
  assert.equal(JSON.stringify(snap1).includes('abcdefghijklmnopqrstuvwx1234'), false);

  // Coalesce identical snapshot (deduped)
  const dup = p.project({
    method: 'item/started',
    params: {
      item: {
        id: 'widget-99',
        type: 'futureInteractiveWidgetV9',
        ...protoPayload,
        detail: bigDetail,
      },
    },
  });
  assert.equal(dup.length, 0);

  // Update same activityId with new content
  const updated = p.project({
    method: 'item/updated',
    params: {
      item: {
        id: 'widget-99',
        type: 'futureInteractiveWidgetV9',
        status: 'ready',
        token: 'sk-1234567890abcdefghijklmnop',
      },
    },
  });
  assert.equal(updated.length, 1);
  assert.equal(updated[0].type, EventType.ACTIVITY_SNAPSHOT);
  assert.equal(updated[0].messageId, 'activity:widget-99');
  assert.equal(updated[0].content.data.params.item.token, '[REDACTED]');
  assert.equal(p.coalescedActivities().length, 1);
  assert.equal(p.getActivity('widget-99').content.data.params.item.status, 'ready');

  // Batch coalescing keeps only the latest snapshot per activityId
  const p2 = createRuntimeAguiProjector({ engine: 'acp', threadId: 't-b', runId: 'r-b' });
  const coalescedBatch = p2.projectBatch([
    { sessionUpdate: 'future_progress', id: 'prog-1', step: 1 },
    { sessionUpdate: 'future_progress', id: 'prog-1', step: 2 },
    { sessionUpdate: 'future_progress', id: 'prog-1', step: 3 },
  ], { coalesce: true });
  const snapshots = coalescedBatch.filter(e => e.type === EventType.ACTIVITY_SNAPSHOT);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].content.data.step, 3);
});

test('strict terminal honesty: EOF or partial result without explicit turn/completed or run/finished resolves unknown error, never success', () => {
  const p = createRuntimeAguiProjector({ engine: 'cli', threadId: 't-honest', runId: 'r-honest' });
  p.project({ type: 'text', text: 'looks done' });
  p.project({ type: 'result', result: 'looks done' });
  p.project({ type: 'process/exit', exitCode: 0 });
  assert.equal(p.state().terminal, false);

  const fin = p.finalize({ reason: 'EOF' });
  assert.equal(fin.some(e => e.type === EventType.RUN_FINISHED), false);
  assert.equal(fin[0].type, EventType.TEXT_MESSAGE_END);
  const errEvent = fin.at(-1);
  assert.equal(errEvent.type, EventType.RUN_ERROR);
  assert.equal(errEvent.code, 'RUN_OUTCOME_UNKNOWN');
  assert.equal(p.state().status, 'unknown');
  assert.deepEqual(p.finalize(), []);
});

test('unsafe ACTIVITY_DELTA patch paths fall back safely instead of polluting prototype', () => {
  const sanitized = sanitizeActivityPayload({ a: 'sk-1234567890abcdefghijklmnop', b: 'ok' });
  assert.equal(sanitized.a, '[REDACTED]');

  const p = createRuntimeAguiProjector({ engine: 'dsh', threadId: 't-patch', runId: 'r-patch' });
  p.project({ type: 'activity/snapshot', activityId: 'act-1', content: { count: 1 } });
  const ev = p.project({
    type: 'activity/delta',
    activityId: 'act-1',
    patch: [{ op: 'add', path: '/__proto__/polluted', value: true }],
  });
  assert.equal(ev[0].type, EventType.ACTIVITY_SNAPSHOT);
  assert.equal(ev[0].activityType, 'generic');
  assert.equal({}.polluted, undefined);
});
