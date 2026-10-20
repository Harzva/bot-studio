'use strict';
const { uiText } = require('./helpers/ui-copy');
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

async function run() {
  const results = [], source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf('\nfunction requestAgentPermission('), end = source.indexOf('\n/**', start);
  const runInfo = { id: 'native_turn', taskId: 'dispatch_task', botId: 'native_bot', hostId: 'local_owned' };
  const options = { options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'allow_always', optionId: 'always' }], toolCall: { toolCallId: 'native_call', kind: 'execute', title: 'Owned action' } };
  const test = async (name, fn) => {
    const events = []; let dialogs = 0, auditFails = false, hostValid = true;
    let answer = async () => ({ response: 1 });
    const permission = vm.runInNewContext(source.slice(start, end) + '\nrequestAgentPermission;', {
      uiText, crypto, currentState: { bots: [{ id: 'native_bot', name: '自有执行 Bot' }] }, permissionChain: Promise.resolve(), win: { isDestroyed: () => false },
      notifyAttention() {},
      executionTarget: value => ({ hostId: value.hostId }),
      executionHost: { requireCapability() { if (!hostValid) throw Object.assign(new Error('changed host'), { code: 'HOST_IDENTITY_UNAVAILABLE' }); } },
      dialog: { showMessageBox: async (_win, detail) => { dialogs++; assert.equal(detail.defaultId, 0); return answer(detail); } },
      toolHistory: { record(event) { if (auditFails) throw new Error('audit disk failed'); events.push(JSON.parse(JSON.stringify(event))); } }
    });
    try { await fn({ permission, events, dialogs: () => dialogs, answer: fn => { answer = fn; }, failAudit: () => { auditFails = true; }, invalidateHost: () => { hostValid = false; } }); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
  };
  await test('ACP保留单次原生授权，返回许可前持久记录真实任务与主机关联', async f => {
    assert.equal(await f.permission(options, runInfo), 'once'); assert.equal(f.dialogs(), 1);
    assert.equal(f.events[0].runId, 'native_turn'); assert.equal(f.events[0].taskId, 'dispatch_task');
    assert.equal(f.events[0].hostId, 'local_owned'); assert.equal(f.events[0].decision, 'allowed');
    assert(f.events[0].approvalId); assert(!('screenId' in f.events[0])); assert(!('screenDriverId' in f.events[0]));
  });
  await test('ACP拒绝与取消分别记账，不能因已有会话而默认允许', async f => {
    f.answer(async () => ({ response: 0 })); assert.equal(await f.permission(options, runInfo), null);
    const controller = new AbortController(); controller.abort();
    assert.equal(await f.permission(options, { ...runInfo, id: 'next_native_turn' }, controller.signal), null);
    assert.equal(f.dialogs(), 1); assert.deepEqual(f.events.map(e => e.decision), ['denied', 'canceled']);
    assert.equal(f.events[1].runId, 'next_native_turn');
  });
  await test('原生授权记录保存失败时不向ACP交付允许一次的凭证', async f => {
    f.failAudit(); assert.equal(await f.permission(options, runInfo), null); assert.equal(f.dialogs(), 1);
  });
  await test('格式错误的ACP授权选项按拒绝记账，不打开许可对话框', async f => {
    assert.equal(await f.permission({ ...options, options: [null, false, {}, { kind: 'allow_once', optionId: '' }] }, runInfo), null);
    assert.equal(f.dialogs(), 0); assert.equal(f.events.length, 1);
    assert.equal(f.events[0].decision, 'denied'); assert.equal(f.events[0].code, 'NO_APPROVAL_CHANNEL');
  });
  await test('原生对话框答复返回前取消或主机身份失效，允许答案仍按拒绝处理', async f => {
    const controller = new AbortController();
    f.answer(async detail => { assert.equal(detail.signal, controller.signal); controller.abort(); return { response: 1 }; });
    assert.equal(await f.permission(options, runInfo, controller.signal), null); assert.equal(f.events[0].decision, 'canceled');
    f.answer(async () => { f.invalidateHost(); return { response: 1 }; });
    assert.equal(await f.permission(options, runInfo), null); assert.equal(f.events[1].decision, 'denied');
    assert.equal(f.events[1].code, 'HOST_IDENTITY_UNAVAILABLE');
  });
  try {
    let available = true; const approvals = new Map(), events = [];
    const begin = source.indexOf('\nfunction requestToolPermission('), end = source.indexOf('\n// Health', begin);
    const permission = vm.runInNewContext(source.slice(begin, end) + '\nrequestToolPermission;', {
      crypto, approvals, setTimeout, clearTimeout, win: { isDestroyed: () => false },
      executionTarget: value => ({ hostId: value.hostId }),
      executionHost: { requireCapability() { if (!available) throw new Error('host unavailable'); } },
      toolHistory: { record: e => events.push(e) }, sendWorkbench() {}, toolLib: { redact: a => a }
    });
    const pending = permission({ id: 'write_call', name: 'files_write', args: { botId: 'native_bot' } }, runInfo);
    available = false; [...approvals.values()][0].finish(true, '用户允许');
    const answer = await pending;
    assert.equal(answer.ok, false); assert.equal(events[0].decision, 'denied'); assert.equal(events[0].approvalId, answer.approvalId);
    results.push('PASS | 工具审批等待期间执行身份失效，允许答案改为拒绝并持久记账');
  } catch (error) { results.push('FAIL | 工具审批等待期间执行身份失效: ' + error.message); }
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); if (results.some(r => r.startsWith('FAIL'))) process.exitCode = 1; });
