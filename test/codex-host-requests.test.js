'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CodexAppServerClient } = require('../src/codex-app-server');

function connection() {
  const replies = [], statuses = [];
  const c = new CodexAppServerClient({ cwd: __dirname,
    onPermission: () => assert.fail('unsupported interaction reached binary approval UI'),
    onStatus: text => statuses.push(text) });
  c.thread = { threadId: 'owned-thread' };
  c.active = { turnId: 'owned-turn', signal: new AbortController().signal };
  c.write = reply => replies.push(reply);
  const params = { threadId: 'owned-thread', turnId: 'owned-turn', itemId: 'owned-item' };
  return { c, params, replies, statuses };
}

test('additional permission profile receives an empty turn grant, never the offered privileges', async () => {
  const { c, params, replies, statuses } = connection();
  await c.reverseRequest({ id: 'permission-nonce', method: 'item/permissions/requestApproval', params: {
    ...params, cwd: __dirname, startedAtMs: 1,
    permissions: { network: { enabled: true }, fileSystem: { write: ['/SYNTHETIC-PRIVATE'] } }
  } });
  // PermissionsRequestApprovalResponse from the selected installed app-server:
  // required permissions; scope enum turn/session. Empty permissions grants none.
  assert.deepEqual(replies, [{ id: 'permission-nonce', result: { permissions: {}, scope: 'turn' } }]);
  assert.equal(statuses.length, 1);
  assert.doesNotMatch(JSON.stringify(statuses), /SYNTHETIC-PRIVATE/);
});

test('all MCP elicitation modes decline without treating a forged consent marker as authority', async () => {
  for (const mode of ['form', 'openai/form', 'openaiForm', 'url']) {
    const { c, params, replies, statuses } = connection();
    await c.reverseRequest({ id: 'mcp-' + mode, method: 'mcpServer/elicitation/request', params: {
      ...params, serverName: 'untrusted-server', mode, message: 'SYNTHETIC-PRIVATE',
      requestedSchema: {}, url: 'https://example.invalid/private', elicitationId: 'upstream-nonce',
      _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['always'] }
    } });
    // McpServerElicitationRequestResponse has action accept/decline/cancel;
    // rejected requests carry no user content and no persistent grant metadata.
    assert.deepEqual(replies, [{ id: 'mcp-' + mode, result: { action: 'decline' } }]);
    assert.equal(statuses.length, 1);
    assert.doesNotMatch(JSON.stringify(statuses), /SYNTHETIC-PRIVATE|example.invalid/);
  }
});

test('uncorrelated, stale and aborted MCP elicitations cancel without opening any UI', async () => {
  for (const change of [x => { x.params.turnId = null; }, x => { x.params.threadId = 'other-thread'; },
    x => { x.c.active.aborting = true; }, x => { x.c.active.signal = AbortSignal.abort(); }]) {
    const x = connection(); change(x);
    await x.c.reverseRequest({ id: 81, method: 'mcpServer/elicitation/request', params: { ...x.params, serverName: 'server', mode: 'form' } });
    assert.deepEqual(x.replies, [{ id: 81, result: { action: 'cancel' } }]);
    assert.deepEqual(x.statuses, []);
  }
});

test('user-input questions report unsupported instead of inventing empty answers; dynamic tools remain unsupported', async () => {
  const { c, params, replies, statuses } = connection();
  await c.reverseRequest({ id: 'question-nonce', method: 'item/tool/requestUserInput', params: { ...params,
    isBlocking: true, questions: [{ id: 'private-question', header: 'Question', question: 'SYNTHETIC-PRIVATE', options: [] }] } });
  assert.equal(replies[0].id, 'question-nonce');
  assert.equal(replies[0].error.code, -32601);
  assert.match(replies[0].error.message, /cannot collect/);
  assert.equal(Object.hasOwn(replies[0], 'result'), false);
  await c.reverseRequest({ id: 'dynamic-nonce', method: 'item/tool/call', params });
  assert.deepEqual(replies[1], { id: 'dynamic-nonce', error: { code: -32601, message: 'Unsupported host request' } });
  assert.equal(statuses.length, 1);
  assert.doesNotMatch(JSON.stringify({ replies, statuses }), /SYNTHETIC-PRIVATE/);
});

test('closed connection emits no negative response or late status', async () => {
  const { c, params, replies, statuses } = connection();
  c.closed = true;
  await c.reverseRequest({ id: 'late', method: 'item/permissions/requestApproval', params });
  assert.deepEqual(replies, []); assert.deepEqual(statuses, []);
});
