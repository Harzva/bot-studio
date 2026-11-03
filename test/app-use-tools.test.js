'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { APP_USE_TOOL, APP_USE_PARAMS, validateAppUseArgs, createAppUseTool } = require('../src/app-use-tools');
const bindingId = 'a1111111-b222-4333-8444-555555555555';
const bound = { bindingId, revision: 7 };
const actionObservationRef = 'active-observation:a1111111-b222-4333-8444-555555555555';
const reference = { requestId: 'app-use:3:caller_fixed-nonce', journalEpoch: 3, digest: 'a'.repeat(64) };
const prepared = { operation: 'prepare_send_text', ...bound, journalEpoch: 3, nonce: 'caller_fixed-nonce', body: '  e\u0301\r\n🙂 Ａ  ' };
const invalid = args => assert.throws(() => validateAppUseArgs(args), { code: 'APP_USE_INVALID_ARGS' });
const valid = [
  { operation: 'watch_visible', ...bound, watchRequestNonce: 'start' },
  { operation: 'watch_visible', ...bound, watchRef: 'app-use-watch:' + bindingId, tickNonce: 'tick1' },
  { operation: 'watch_status', ...bound, watchRef: 'app-use-watch:' + bindingId },
  { operation: 'watch_stop', ...bound, watchRef: 'app-use-watch:' + bindingId },
  { operation: 'list_bindings' }, { operation: 'status', ...bound }, { operation: 'status', ...bound, ...reference },
  { operation: 'read_visible', ...bound }, { operation: 'observe', ...bound }, prepared, { ...prepared, expiresAt: 123456789 },
  { operation: 'commit_send', ...bound, ...reference },
  { operation: 'act', ...bound, actionObservationRef, action: { operation: 'click', x: 1.5, y: 2 } },
  { operation: 'act', ...bound, actionObservationRef, action: { operation: 'type', text: '中文 🙂' } },
  { operation: 'act', ...bound, actionObservationRef, action: { operation: 'key', key: 'Meta+A' } },
  { operation: 'act', ...bound, actionObservationRef, action: { operation: 'scroll', x: 0, y: 32768, direction: 'down' } },
  { operation: 'act', ...bound, actionObservationRef, action: { operation: 'scroll', x: 0, y: 1, direction: 'left', amount: 10 } },
];

test('model schema advertises only implemented bound capabilities with delegated host approval', () => {
  const tool = createAppUseTool();
  assert.equal(APP_USE_TOOL, 'app_use'); assert.equal(tool.name, APP_USE_TOOL); assert.equal(tool.params, APP_USE_PARAMS);
  assert.equal(tool.risk, 'confirm'); assert.equal(tool.delegatedSettings, true);
  assert.deepEqual(APP_USE_PARAMS.properties.operation.enum, ['list_bindings', 'status', 'read_visible', 'observe', 'act', 'prepare_send_text', 'commit_send', 'watch_visible', 'watch_status', 'watch_stop']);
  assert.equal(APP_USE_PARAMS.additionalProperties, false); assert.equal(APP_USE_PARAMS.properties.action.additionalProperties, false);
  for (const field of ['botId', 'hostId', 'runId', 'pid', 'windowId', 'targetId', 'snapshotId', 'executablePath', 'authority', 'approval']) assert.equal(APP_USE_PARAMS.properties[field], undefined);
  assert.match(tool.desc, /微信目前仅支持被动只读/); assert.match(tool.desc, /不代表送达或已读/); assert.match(tool.desc, /unknown.*不得自动重试/);
});

test('valid operation forms retain exact caller arguments, nonce and original Unicode body', () => {
  for (const args of valid) assert.equal(validateAppUseArgs(args), args);
  assert.equal(validateAppUseArgs({ ...prepared, body: '🙂'.repeat(2048) }).body.length, 4096);
  const nullPrototype = Object.assign(Object.create(null), { operation: 'list_bindings' });
  assert.equal(validateAppUseArgs(nullPrototype), nullPrototype);
  assert.equal(validateAppUseArgs(prepared).body, '  e\u0301\r\n🙂 Ａ  ');
});

test('implicit actor, routing, permissions and raw handles cannot enter any model operation', () => {
  for (const args of valid) for (const field of ['botId', 'hostId', 'runId', 'pid', 'windowId', 'targetId', 'snapshotId', 'executablePath', 'helperPath',
    'authority', 'signal', 'permissionRevision', 'approval', 'adapterId', 'capabilities', 'profile', 'compatibilityVerified']) invalid({ ...args, [field]: 'injected' });
  for (const field of ['targetId', 'snapshotId', 'pid', 'windowId', 'hostId', 'botId', 'helperPath', 'executablePath', 'signal', 'approval']) {
    invalid({ operation: 'act', ...bound, actionObservationRef, action: { operation: 'key', key: 'Enter', [field]: 'injected' } });
  }
  invalid({ operation: 'bind_application', application: '/model/path' });
  invalid({ operation: 'watch_visible', ...bound });
});

test('operation-specific fields and UUID revisions prevent cross-operation or stale-reference guessing', () => {
  for (const args of [null, [], 1, Object.create({ operation: 'list_bindings' }), {}, { operation: 'unknown' },
    { operation: 'list_bindings', ...bound }, { operation: 'read_visible', ...bound, body: 'ignored' },
    { operation: 'status', ...bound, journalEpoch: 3 }, { operation: 'status', ...bound, requestId: reference.requestId },
    { operation: 'status', ...bound, digest: reference.digest }, { operation: 'commit_send', ...bound, ...reference, nonce: 'other' },
    { operation: 'prepare_send_text', ...bound, ...reference, body: 'text' }, { operation: 'act', ...bound },
    { operation: 'act', ...bound, actionObservationRef, action: { operation: 'key', key: 'Enter' }, body: 'ignored' }]) invalid(args);
  for (const id of ['', '../path', 'wechat', bindingId.toUpperCase(), '11111111-2222-1333-8444-555555555555', { toString: () => bindingId }]) invalid({ operation: 'status', ...bound, bindingId: id });
  for (const revision of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '7']) invalid({ operation: 'read_visible', bindingId, revision });
});

test('intent reference keeps the original epoch/nonce domain and requires a complete digest', () => {
  for (const patch of [{ journalEpoch: 0 }, { journalEpoch: 2 }, { journalEpoch: 3.5 }, { journalEpoch: Number.MAX_SAFE_INTEGER + 1 },
    { requestId: 'app-use:03:caller_fixed-nonce' }, { requestId: 'app-use:3:' }, { requestId: 'app-use:3:a/b' },
    { requestId: 'app-use:3:' + 'x'.repeat(129) }, { requestId: 'other:3:caller_fixed-nonce' },
    { digest: 'A'.repeat(64) }, { digest: 'a'.repeat(63) }, { digest: 1 }]) invalid({ operation: 'commit_send', ...bound, ...reference, ...patch });
  for (const nonce of ['', 'a/b', 'a:b', 'x'.repeat(129), 'a\0b', 'nonce with spaces']) invalid({ ...prepared, nonce });
  for (const expiresAt of [undefined, null, 0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, '123']) invalid({ ...prepared, expiresAt });
});

test('active input requires a correctly typed reference and rejects passive/native handles', () => {
  const args = { operation: 'act', ...bound, action: { operation: 'key', key: 'Enter' } };
  invalid(args);
  for (const value of ['', undefined, null, 'passive:' + bindingId, bindingId, 'active-observation:' + bindingId.toUpperCase(),
    'active-observation:11111111-2222-1333-8444-555555555555', actionObservationRef + 'x']) invalid({ ...args, actionObservationRef: value });
  invalid({ operation: 'observe', ...bound, actionObservationRef });
});

test('body/input bounds reject NUL, unpaired surrogates and oversized text without normalizing whitespace', () => {
  for (const body of ['', 'x'.repeat(4097), 'before\0after', '\uD800', '\uDC00', 'a\uD800b']) {
    invalid({ ...prepared, body }); invalid({ operation: 'act', ...bound, actionObservationRef, action: { operation: 'type', text: body } });
  }
  for (const key of ['', '\0', '\uD800', 'x'.repeat(101)]) invalid({ operation: 'act', ...bound, actionObservationRef, action: { operation: 'key', key } });
  assert.equal(validateAppUseArgs({ ...prepared, body: ' \r\nＡ🙂 ' }).body, ' \r\nＡ🙂 ');
});

test('nested actions keep native coordinate/key/scroll limits and contain no hidden second operation', () => {
  for (const action of [null, [], { operation: 'activate' }, { operation: 'observe' }, { operation: 'click', x: 1 },
    { operation: 'click', x: -1, y: 0 }, { operation: 'click', x: NaN, y: 0 }, { operation: 'click', x: 32769, y: 0 },
    { operation: 'click', x: 1, y: Infinity }, { operation: 'click', x: 1, y: 2, key: 'Enter' },
    { operation: 'type', text: 'body', x: 0 }, { operation: 'key', key: 'Enter', text: 'body' },
    { operation: 'scroll', direction: 'down', x: 0 }, { operation: 'scroll', direction: 'diagonal', x: 0, y: 0 },
    ...[0, 11, 1.5, NaN, '2', undefined].map(amount => ({ operation: 'scroll', x: 0, y: 0, direction: 'down', amount }))]) invalid({ operation: 'act', ...bound, actionObservationRef, action });
});

test('accessors, symbols and non-enumerable injection are rejected before any getter executes', () => {
  let reads = 0; const getter = () => { reads++; throw Error('getter must never run'); };
  for (const key of ['operation', 'botId']) {
    const args = Object.defineProperty({ ...prepared }, key, { get: getter }); invalid(args);
  }
  const action = Object.defineProperty({ operation: 'key', key: 'Enter' }, 'snapshotId', { get: getter });
  invalid({ operation: 'act', ...bound, actionObservationRef, action });
  invalid(Object.defineProperty({ operation: 'status', ...bound }, 'hostId', { value: 'hidden', enumerable: false }));
  invalid({ operation: 'list_bindings', [Symbol('actor')]: 'hidden' });
  invalid({ operation: 'act', ...bound, actionObservationRef, action: { operation: 'key', key: 'Enter', [Symbol('snapshot')]: 'hidden' } });
  invalid({ operation: 'act', ...bound, actionObservationRef, action: Object.defineProperty({}, 'operation', { get: getter }) });
  assert.equal(reads, 0);
});

test('run forwards only validated model args with the original trusted context and host outcome', async () => {
  const tool = createAppUseTool(); const calls = []; const controller = new AbortController();
  const context = { botId: 'host-owned-bot', runId: 'host-owned-run', signal: controller.signal };
  const result = { status: 'unknown', actionApplied: true, requiresObservation: true, receipt: { requestId: reference.requestId } };
  const deps = { appUseInvoke: async (args, suppliedContext) => { calls.push({ args, context: suppliedContext }); return result; } };
  const args = { operation: 'commit_send', ...bound, ...reference };
  assert.equal(await tool.run(args, deps, context), result); assert.equal(calls[0].args, args); assert.equal(calls[0].context, context);
  assert.equal(calls[0].args.botId, undefined); assert.equal(calls[0].args.runId, undefined);
  assert.throws(() => tool.run({ ...args, botId: 'model-owned-bot' }, deps, context), { code: 'APP_USE_INVALID_ARGS' }); assert.equal(calls.length, 1);
  const denied = Object.assign(new Error('host denied'), { code: 'APP_USE_AUTHORITY_REVOKED' });
  await assert.rejects(tool.run(args, { appUseInvoke: async () => { throw denied; } }, context), error => error === denied);
  assert.throws(() => tool.run({ operation: 'list_bindings' }, {}, context), { code: 'APP_USE_UNAVAILABLE' });
  assert.throws(() => tool.run({ operation: 'list_bindings' }, undefined, context), { code: 'APP_USE_UNAVAILABLE' });
});


test('watch create/continue/status/stop forms reject mixed modes and enforce finite sampling limits', () => {
  const start = { operation: 'watch_visible', ...bound, watchRequestNonce: 'fixed-start' };
  for (const [key, values] of [['intervalSeconds', [29,61,1.5,'60',undefined]], ['durationSeconds',[0,601,Infinity,'600']], ['maxAttempts',[0,21,NaN,'20']]]) {
    for (const value of values) invalid({ ...start, [key]: value });
  }
  for (const patch of [{ watchRef: 'app-use-watch:' + bindingId }, { tickNonce: 't' }, { watchRequestNonce: '' }, { watchRequestNonce: 'x'.repeat(129) }, { watchRequestNonce: '../' }, { pinnedTarget: {} }, { deadline: 1234 }]) invalid({ ...start, ...patch });
  assert.equal(validateAppUseArgs({ ...start, intervalSeconds: 30, durationSeconds: 1, maxAttempts: 1 }).durationSeconds, 1);
  assert.equal(validateAppUseArgs({ ...start, intervalSeconds: 60, durationSeconds: 600, maxAttempts: 20 }).maxAttempts, 20);
  const next = { operation: 'watch_visible', ...bound, watchRef: 'app-use-watch:' + bindingId, tickNonce: 'tick' };
  for (const patch of [{ watchRef: 'active-observation:' + bindingId }, { watchRef: 'app-use-watch:' + bindingId.toUpperCase() }, { intervalSeconds: 30 }, { maxAttempts: 3 }, { tickNonce: '' }, { watchRequestNonce: 'start' }]) invalid({ ...next, ...patch });
  for (const operation of ['watch_status','watch_stop']) { invalid({ operation, ...bound }); invalid({ ...next, operation }); }
  invalid({ operation: 'resolve_receipt', ...bound, ...reference });
});
