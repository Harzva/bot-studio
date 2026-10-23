'use strict';
// Execute the real main permission function in its established VM seam. Only
// Electron transport/approval clicks are injected; no App or native service runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const toolLib = require('../src/tools');

function mainPermissionFixture(t) {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf('function requestToolPermission(');
  const end = source.indexOf('\n// Health is observed', start);
  assert(start >= 0 && end > start);
  const messages = [], records = [], approvals = new Map();
  t.after(() => { for (const approval of [...approvals.values()]) approval.finish(false, 'fixture cleanup'); });
  const sandbox = { toolLib, crypto, approvals, setTimeout, clearTimeout,
    executionHost: { requireCapability() {} }, executionTarget: () => ({}),
    win: { isDestroyed: () => false },
    toolHistory: { record: value => records.push(value) },
    sendWorkbench: (channel, payload) => messages.push({ channel, payload }) };
  const permission = vm.runInNewContext('(' + source.slice(start, end) + ')', sandbox);
  return { permission, messages, records, approvals };
}

function fullHostContract() {
  const id = '59152f34-3b0b-42f3-9d88-168cad8ccace';
  const target = { bundleId: 'test.openbot.acceptance', pid: 12345, processBirth: '1792694903.517618', windowId: 122037 };
  const controls = Array.from({ length: 90 }, (_, n) => ({ id: 'actual-fixture:' + n, role: 'AXButton', title: '标题' + n, description: '观察描述' + n }));
  controls[89].title = 'Bearer known-label-secret';
  controls[89].description = 'Bearer known-description-secret';
  const condition = n => ({ kind: 'ax', locator: { id: controls[n].id }, property: 'exists', equals: true });
  const steps = Array.from({ length: 30 }, (_, n) => ({ id: 'step' + n, narration: '分镜' + n,
    action: { type: 'press', locator: { id: controls[n * 3].id } }, precondition: condition(n * 3 + 1), expected: condition(n * 3 + 2), holdMs: 0 }));
  steps[29].action = { type: 'type', locator: { id: controls[87].id }, text: 'Bearer known-input-secret' };
  steps[29].narration = 'Bearer known-speech-secret';
  steps[29].expected = { kind: 'ax', locator: { id: controls[89].id }, property: 'value', equals: 'Bearer known-expected-secret' };
  const body = { schema: 1, botId: 'accepted-bot', turnId: 'accepted-run', runId: id, planRef: 'f7ee1b76-ff07-4bf1-9837-27bb96c66b8b', source: 'app', targetName: 'OpenBot', controls,
    plan: { schemaVersion: 1, id, target, maxRecordingSeconds: 180, steps }, directorPlanHash: 'b'.repeat(64), voice: 'Tingting', rate: 180,
    audio: { system: true, microphone: true }, sameHost: true, hostPID: 12345,
    foreground: { required: false, timing: 'before-recording', maxAttempts: 0 } };
  const contract = { ...body, planHash: crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex') };
  const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
  return freeze(contract);
}

test('real main approval IPC uses complete sanitized description/args and policy executes original contract', async t => {
  const f = mainPermissionFixture(t), original = fullHostContract();
  const originalBytes = JSON.stringify(original);
  let executed = false, sent;
  const policy = toolLib.createToolPolicy({ callModel: async () => assert.fail('No model needed'), allowedTools: ['app_demo_run'],
    deps: { appDemoPreview: () => original, appDemoRun: (_args, context) => {
      executed = true;
      assert.equal(context.demoContract, original);
      assert.equal(context.demoContract.plan.steps[29].action.text, 'Bearer known-input-secret');
      assert.equal(context.approvalId, sent.id);
      return { status: 'completed-fixture-only' };
    } },
    approve: request => {
      // This was the leak: real policy desc contains the unredacted original.
      assert(request.desc.includes('known-label-secret'));
      const pending = f.permission(request, { id: 'accepted-run', botId: 'accepted-bot' }, request.signal);
      sent = f.messages.find(message => message.channel === 'tool:approval').payload;
      const completeIPC = JSON.stringify(sent);
      for (const secret of ['known-label-secret', 'known-description-secret', 'known-input-secret', 'known-speech-secret', 'known-expected-secret']) assert(!completeIPC.includes(secret), secret + ' leaked in complete IPC');
      assert.equal(sent.summary, '正在调用 app_demo_run');
      assert(sent.desc.includes(JSON.stringify(sent.args.hostVerification, null, 2)));
      assert(sent.desc.includes('脱敏后的完整合同'));
      assert.equal(sent.args.hostVerification.controls.length, 90);
      assert.equal(sent.args.hostVerification.plan.steps.length, 30);
      assert.equal(sent.args.hostVerification.controls[89].title, 'Bearer [已隐藏]');
      assert.equal(sent.args.hostVerification.plan.steps[29].expected.equals, 'Bearer [已隐藏]');
      const displayed = JSON.parse(sent.desc.slice(sent.desc.indexOf('\n') + 1));
      assert.equal(displayed.controls.length, 90);
      assert.equal(displayed.plan.steps.length, 30);
      assert.equal(displayed.plan.steps[29].expected.locator.id, 'actual-fixture:89');
      assert.equal(executed, false);
      f.approvals.get(sent.id).finish(true, 'fixture approval');
      return pending;
    } });
  const [raw] = policy.acceptReply({ tool_calls: [{ id: 'actual_policy_call', function: { name: 'app_demo_run', arguments: JSON.stringify({ planRef: original.planRef, planHash: original.planHash }) } }] });
  const result = await policy.executeCall(raw);
  assert.equal(result.outcome.ok, true);
  assert.equal(executed, true);
  assert.equal(JSON.stringify(original), originalBytes);
  assert.notEqual(sent.args.hostVerification, original);
  assert.equal(f.records[0].args.hostVerification, original);
  assert.equal(f.approvals.size, 0);
});

test('real main non-demo approval description and ordinary redaction remain unchanged', async t => {
  const f = mainPermissionFixture(t);
  const request = { id: 'ordinary-call', name: 'files_write', title: '原有工具', summary: '原有摘要', desc: '原有固定说明', risk: 'confirm',
    args: { rows: Array.from({ length: 70 }, (_, n) => n), token: 'Bearer private-token' } };
  const pending = f.permission(request, { id: 'ordinary-run', botId: 'accepted-bot' });
  const sent = f.messages.find(message => message.channel === 'tool:approval').payload;
  assert.equal(sent.desc, request.desc); assert.equal(sent.summary, request.summary);
  assert.equal(sent.args.rows.length, 50); assert.equal(sent.args.token, '[已隐藏]');
  f.approvals.get(sent.id).finish(false, 'fixture denial');
  assert.equal((await pending).ok, false);
  assert.equal(f.approvals.size, 0);
});

test('real main rejects invalid demo approval before sending any IPC instead of raw fallback', t => {
  const f = mainPermissionFixture(t);
  assert.throws(() => f.permission({ name: 'app_demo_run', args: {}, desc: 'Bearer must-not-send' }, { id: 'accepted-run', botId: 'accepted-bot' }), { code: 'APP_DEMO_APPROVAL_INVALID' });
  assert.equal(f.messages.length, 0);
  assert.equal(f.approvals.size, 0);
});
