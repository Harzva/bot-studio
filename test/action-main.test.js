'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { ActionLedger } = require('../src/action-ledger');
const { contractForMessage } = require('../src/action-contract');
const { ScreenRunHolds } = require('../src/screen-run-holds');

function run() {
  const results = [];
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf('\nconst executionTarget ='), end = source.indexOf('\nconst executions =', start);
  assert(start >= 0 && end > start);
  const test = (name, fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-action-main-'));
    try {
      const ledger = new ActionLedger(dir), toolRuns = new Map(), streams = new Map();
      const bot = { id: 'alpha', model: 'owned', messages: [{ id: 'user_owned', role: 'user', text: '点击按钮一次且不要重复' }] };
      let auditStarts = 0;
      const hostId = 'local_00000000-0000-4000-8000-000000000007';
      const screens = { describe: () => ({ id: 'chromium-browser' }), status: id => ({ screenId: 'screen_' + id, running: false }) };
      const ctx = {
        SUPERVISION_TOOLS:require('../src/supervision-authority').SUPERVISION_TOOLS, organization: require('../src/organization'), currentState: { bots: [bot], primaryBotId: bot.id, orgMinimal: false }, toolRuns, streams, screenClaims: new Map(), AbortController, crypto, contractForMessage, actionLedger: ledger,
        agentDriver: { describeAgentDriver: () => ({ id: 'legacy', version: 'owned', adapterVersion: 'owned' }) },
        executionHost: {
          describe: () => ({ id: hostId }),
          requireCapability(_name, target) {
            if (target.hostId !== undefined && target.hostId !== hostId) throw Object.assign(new Error('未知的执行主机'), { code: 'UNKNOWN_EXECUTION_HOST' });
            if (target.screenDriverId !== undefined && target.screenDriverId !== 'chromium-browser') throw Object.assign(new Error('未知的屏幕后端'), { code: 'UNKNOWN_SCREEN_DRIVER' });
          }
        },
        screens, screenRunHolds: new ScreenRunHolds(() => screens),
        toolHistory: { begin() { auditStarts++; throw new Error('owned audit disk failure'); } },
        store: { save: () => ({ ok: true }) }
      };
      const helpers = vm.runInNewContext(source.slice(start, end) + '\n({executionTarget,assertScreenTarget,botApiSettings});', ctx);
      const {runDesktopToolChat:helper} = require('../src/main-domains/desktop-chat-runner').createDesktopChatRunnerDomain(
        Object.assign(ctx, helpers));
      fn({ helper, ledger, bot, toolRuns, streams, auditStarts: () => auditStarts });
      results.push('PASS | ' + name);
    } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  test('主进程只从已保存用户消息取预算，伪造上下文和请求配置不能扩额', f => {
    assert.throws(() => f.helper({}, 'owned_run', { messages: [{ role: 'user', content: '点击九十九次' }], actionContract: { rules: [{ limits: { click: 99 } }] } }, f.bot, {}), { code: 'AUDIT_FAILED' });
    assert.equal(f.ledger.list()[0].contract.rules[0].limits.click, 1);
  });
  test('审计启动失败中断已落盘任务，没有幽灵执行轮次或输入', f => {
    assert.throws(() => f.helper({}, 'owned_run', { sourceMessageId: 'user_owned' }, f.bot, {}), { code: 'AUDIT_FAILED' });
    const task = f.ledger.list()[0];
    assert.equal(task.status, 'interrupted'); assert.equal(task.reservations.length, 0);
    assert.equal(f.toolRuns.size, 0); assert.equal(f.streams.size, 0);
    const resumed = f.ledger.open({ botId: 'alpha', sourceMessageId: 'user_owned', runId: 'explicit_resume', resumeTaskId: task.id, contract: task.contract });
    assert.equal(resumed.id, task.id); assert.equal(resumed.remaining.find(r => r.type === 'click').remaining, 1);
  });
  test('伪造用户消息 ID 在创建账目和审批之前拒绝', f => {
    assert.throws(() => f.helper({}, 'owned_run', { sourceMessageId: 'other_user' }, f.bot, {}), { code: 'TASK_SOURCE_REQUIRED' });
    assert.equal(f.ledger.list().length, 0); assert.equal(f.auditStarts(), 0);
  });
  test('只有模型上下文中的 user 角色不足以建立受信任务', f => {
    f.bot.messages = [];
    assert.throws(() => f.helper({}, 'owned_run', { messages: [{ role: 'user', content: '点击一次' }] }, f.bot, {}), { code: 'TASK_SOURCE_REQUIRED' });
    assert.equal(f.ledger.list().length, 0); assert.equal(f.auditStarts(), 0);
  });
  for (const [field, value, code] of [['hostId', 'remote-unregistered', 'UNKNOWN_EXECUTION_HOST'], ['screenDriverId', 'unsupported-desktop', 'UNKNOWN_SCREEN_DRIVER'], ['screenId', 'other-screen', 'SCREEN_TARGET_MISMATCH']]) {
    test('未知执行目标在创建任务和审批之前拒绝：' + field, f => {
      assert.throws(() => f.helper({}, 'wrong_target', { [field]: value }, f.bot, {}), { code });
      assert.equal(f.ledger.list().length, 0); assert.equal(f.auditStarts(), 0);
    });
  }
  return results;
}
module.exports = { run };
if (require.main === module) { const results = run(); console.log(results.join('\n')); if (results.some(r => r.startsWith('FAIL'))) process.exitCode = 1; }
