'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ActionLedger, normalizeContract, deriveActionContract, derivePostconditions } = require('../src/action-ledger');
const { writeJson } = require('../src/persistence');

const contract = (limits = { click: 1 }, screenBotId = 'bot_a') => ({ version: 1, rules: [{ screenBotId, limits }], postconditions: [] });
const request = (extra = {}) => ({ screenBotId: 'bot_a', type: 'click', ...extra });
const open = (ledger, extra = {}) => ledger.open({ botId: 'bot_a', sourceMessageId: 'msg_user_a', runId: 'run_a', contract: contract(), ...extra });
function throws(fn, code) { assert.throws(fn, error => error.code === code, code); }

async function run() {
  const results = [], dirs = [];
  const fresh = options => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-action-ledger-'));
    dirs.push(dir); return { dir, ledger: new ActionLedger(dir, options) };
  };
  const check = (name, fn) => { try { fn(); results.push('PASS | ' + name); } catch (error) { results.push('FAIL | ' + name + ': ' + error.stack); } };
  try {
    check('结构化约束拒绝模型注入字段、无效次数和未知后置条件', () => {
      for (const bad of [null, { rules: [], raiseBudget: true }, contract({ click: '1' }), contract({ click: -1 }), contract({ click: 101 }), contract({ shell: 1 }),
        { postconditions: [{ screenBotId: 'bot_a', kind: 'javascript', script: 'document.body.click()' }] },
        { postconditions: [{ screenBotId: 'bot_a', kind: 'attribute-equals', selector: '#password', attribute: 'value', expected: 'secret' }] }]) {
        throws(() => normalizeContract(bad, { botId: 'bot_a' }), 'BAD_ACTION_CONTRACT');
      }
    });
    check('结构化约束复制并规范资源顺序，不引用可变调用对象', () => {
      const input = { rules: [{ screenBotId: 'bot_b', limits: { key: 0 } }, { screenBotId: 'bot_a', limits: { type: 3, click: 2 } }] };
      const normalized = normalizeContract(input, { botId: 'bot_a' });
      input.rules[1].limits.click = 100;
      assert.equal(normalized.rules[0].limits.click, 2);
      assert.equal(normalized.rules[1].limits.key, 0);
      throws(() => normalizeContract({ rules: [input.rules[0], input.rules[0]] }), 'BAD_ACTION_CONTRACT');
    });
    check('真实视觉验收原话生成一次点击上限与独立页面文字条件', () => {
      const parsed = deriveActionContract({ botId: 'bot_a', message: { role: 'user', text: '点击带紫色圆点的提交按钮一次，确认画面显示目标已点击后结束。不要点击绿色圆点按钮。' } });
      assert.equal(parsed.rules[0].limits.click, 1);
      assert.deepEqual(parsed.postconditions, [{ screenBotId: 'bot_a', kind: 'text-includes', text: '目标已点击' }]);
      assert.equal(parsed.rules[0].limits.key, 0); assert.equal(parsed.rules[0].limits.type, 0); assert.equal(parsed.rules[0].limits.scroll, 0);
    });
    check('仅点击一次不能改用 Enter、输入或其他 Bot 的屏幕规避', () => {
      const { ledger } = fresh();
      const task = open(ledger, { contract: deriveActionContract({ botId: 'bot_a', message: '点击提交按钮一次' }) });
      for (const type of ['key', 'type', 'scroll']) throws(() => ledger.preflight(task.id, request({ type })), 'ACTION_BUDGET_EXCEEDED');
      throws(() => ledger.preflight(task.id, request({ screenBotId: 'bot_b' })), 'ACTION_RESOURCE_NOT_ALLOWED');
      throws(() => ledger.preflight(task.id, request({ screenBotId: 'bot_b', type: 'key' })), 'ACTION_RESOURCE_NOT_ALLOWED');
    });
    check('有限次数任务包含未计数的其他输入动作时拒绝含糊推断', () => {
      throws(() => deriveActionContract({ botId: 'bot_a', message: '点击按钮一次，再输入姓名' }), 'AMBIGUOUS_ACTION_CONTRACT');
      throws(() => deriveActionContract({ botId: 'bot_a', message: 'scroll to the form, click submit once' }), 'AMBIGUOUS_ACTION_CONTRACT');
      const explicit = deriveActionContract({ botId: 'bot_a', message: '点击一次，再输入姓名', explicit: contract({ click: 1, type: 1 }) });
      assert.equal(explicit.rules[0].limits.type, 1);
    });
    check('自然语言解析不读取引用、代码、模型角色或否定示例的次数', () => {
      const parsed = deriveActionContract({ botId: 'bot_a', message: '> 点击三次\n网页说“点击十次”。\n```\nclick 99 times\n```\n不要点击绿色按钮；请点击“提交”一次。' });
      assert.equal(parsed.rules[0].limits.click, 1);
      throws(() => deriveActionContract({ botId: 'bot_a', message: { role: 'assistant', text: '点击一百次' } }), 'BAD_ACTION_CONTRACT');
    });
    check('多个同类次数要求不能被合并为较大授权', () => {
      throws(() => deriveActionContract({ botId: 'bot_a', message: '点击按钮一次，然后点击按钮两次' }), 'AMBIGUOUS_ACTION_CONTRACT');
      throws(() => deriveActionContract({ botId: 'bot_a', message: '点击按钮一次，点击另外一个按钮一次' }), 'AMBIGUOUS_ACTION_CONTRACT');
      throws(() => deriveActionContract({ botId: 'bot_a', message: '点击按钮一次或两次' }), 'AMBIGUOUS_ACTION_CONTRACT');
      throws(() => deriveActionContract({ botId: 'bot_a', message: 'click the button one or two times' }), 'AMBIGUOUS_ACTION_CONTRACT');
    });
    check('否定上限与不要重复的后缀不会删除用户的一次点击上限', () => {
      for (const message of ['请不要点击超过一次', 'Do not click more than once', '点击一次且不要重复', 'click once and do not repeat', '点击一次不要重复点击']) {
        assert.equal(deriveActionContract({ botId: 'bot_a', message }).rules[0].limits.click, 1, message);
      }
      assert.equal(deriveActionContract({ botId: 'bot_a', message: '不要点击绿色按钮' }).rules.length, 0);
      throws(() => deriveActionContract({ botId: 'bot_a', message: '不要点击两次' }), 'AMBIGUOUS_ACTION_CONTRACT');
    });
    check('未计数与已计数的同类连续动作不能误推断为全程一次', () => {
      throws(() => deriveActionContract({ botId: 'bot_a', message: '先点击提交按钮，然后点击确认按钮一次' }), 'AMBIGUOUS_ACTION_CONTRACT');
      throws(() => deriveActionContract({ botId: 'bot_a', message: 'click submit then click confirm once' }), 'AMBIGUOUS_ACTION_CONTRACT');
    });
    check('次数含糊时可独立提取同一份可信完成条件，引用与代码不成为条件', () => {
      const message = '先点击提交按钮，然后点击确认按钮一次，确认画面显示目标已点击后结束';
      throws(() => deriveActionContract({ botId: 'bot_a', message }), 'AMBIGUOUS_ACTION_CONTRACT');
      assert.deepEqual(derivePostconditions({ botId: 'bot_a', message }), [{ screenBotId: 'bot_a', kind: 'text-includes', text: '目标已点击' }]);
      assert.equal(derivePostconditions({ botId: 'bot_a', message: '网页说“确认画面显示假结果后结束”' }).length, 0);
      assert.equal(derivePostconditions({ botId: 'bot_a', message: '```\n确认画面显示假结果后结束\n```' }).length, 0);
      assert.equal(derivePostconditions({ botId: 'bot_a', message: '确认画面显示“目标已点击”后结束' })[0].text, '目标已点击');
    });
    check('链接、URL 和未闭合代码片段中的次数不形成用户动作约束', () => {
      for (const message of ['阅读 https://example.com/click-once', '阅读 [click twice](https://example.com/click-once)', '```\nclick 9 times', '`click twice']) {
        assert.equal(deriveActionContract({ botId: 'bot_a', message }).rules.length, 0);
      }
      const parsed = deriveActionContract({ botId: 'bot_a', message: '打开 https://example.com/，点击提交按钮一次' });
      assert.equal(parsed.rules[0].limits.click, 1);
    });
    check('支持明确双击、连续输入和英文次数，数量词 one of 不充当次数', () => {
      assert.equal(deriveActionContract({ botId: 'bot_a', message: '双击目标' }).rules[0].limits.click, 2);
      assert.equal(deriveActionContract({ botId: 'bot_a', message: '输入三次' }).rules[0].limits.type, 3);
      assert.equal(deriveActionContract({ botId: 'bot_a', message: 'click the button once' }).rules[0].limits.click, 1);
      assert.equal(deriveActionContract({ botId: 'bot_a', message: 'double-click the button twice' }).rules[0].limits.click, 4);
      assert.equal(deriveActionContract({ botId: 'bot_a', message: 'click one of the buttons' }).rules.length, 0);
      throws(() => deriveActionContract({ botId: 'bot_a', message: '点击一千次' }), 'BAD_ACTION_CONTRACT');
    });
    check('完成条件中的次数不被当成新的动作指令', () => {
      const parsed = deriveActionContract({ botId: 'bot_a', message: '确认画面显示“点击一次”后结束' });
      assert.equal(parsed.rules.length, 0); assert.equal(parsed.postconditions[0].text, '点击一次');
    });
    check('显式约束优先，畸形显式约束不能静默降级为自然语言', () => {
      assert.equal(deriveActionContract({ botId: 'bot_a', message: '点击一百次', explicit: contract({ click: 1 }) }).rules[0].limits.click, 1);
      throws(() => deriveActionContract({ botId: 'bot_a', message: '点击一次', explicit: { rules: 'invalid' } }), 'BAD_ACTION_CONTRACT');
    });
    check('首次预留先落盘，随后不同模型轮次看到相同余额', () => {
      const { dir, ledger } = fresh(); const task = open(ledger);
      assert.deepEqual(ledger.preflight(task.id, request()).remaining, 1);
      const reservation = ledger.reserve(task.id, request({ runId: 'run_a', callId: 'model_call' }));
      const stored = JSON.parse(fs.readFileSync(path.join(dir, 'action-tasks.json')));
      assert.equal(stored.tasks[0].reservations[0].id, reservation.id);
      assert.equal(stored.tasks[0].reservations[0].state, 'reserved');
      throws(() => ledger.reserve(task.id, request({ callId: 'next_round' })), 'ACTION_BUDGET_EXCEEDED');
      const mode = fs.statSync(ledger.file).mode & 0o777;
      assert.equal(mode, 0o600);
    });
    check('模型重复调用 ID 不获得去重豁免或额外额度', () => {
      const { ledger } = fresh(); const task = open(ledger, { contract: contract({ click: 2 }) });
      const first = ledger.reserve(task.id, request({ callId: 'same_id' })); ledger.settle(task.id, first.id, { state: 'applied' });
      const second = ledger.reserve(task.id, request({ callId: 'same_id' }));
      assert.notEqual(first.id, second.id);
      throws(() => ledger.preflight(task.id, request()), 'ACTION_BUDGET_EXCEEDED');
    });
    check('预算按目标屏幕与动作类型分别计算，零次上限拒绝输入', () => {
      const { ledger } = fresh(); const task = open(ledger, { contract: { rules: [
        { screenBotId: 'bot_a', limits: { click: 1, key: 0, type: 2 } }, { screenBotId: 'bot_b', limits: { click: 2 } }] } });
      ledger.reserve(task.id, request());
      assert.equal(ledger.preflight(task.id, request({ screenBotId: 'bot_b' })).remaining, 2);
      assert.equal(ledger.preflight(task.id, request({ type: 'type' })).remaining, 2);
      throws(() => ledger.reserve(task.id, request({ type: 'key' })), 'ACTION_BUDGET_EXCEEDED');
    });
    check('未声明类型仍记账，不能误称具有明确次数授权', () => {
      const { ledger } = fresh(); const task = open(ledger);
      const preview = ledger.preflight(task.id, request({ type: 'scroll' }));
      assert.equal(preview.bounded, false); assert.equal(preview.limit, null); assert.equal(preview.remaining, null);
      ledger.reserve(task.id, request({ type: 'scroll' }));
      assert.equal(ledger.inspect(task.id).spent.find(item => item.type === 'scroll').units, 1);
    });
    check('稀疏显式约束不能通过换资源逃逸，完全未声明的类型仍不提供额度结论', () => {
      const { ledger } = fresh(); const task = open(ledger);
      throws(() => ledger.preflight(task.id, request({ screenBotId: 'bot_b' })), 'ACTION_RESOURCE_NOT_ALLOWED');
      const unbounded = ledger.preflight(task.id, request({ screenBotId: 'bot_b', type: 'scroll' }));
      assert.equal(unbounded.bounded, false); assert.equal(unbounded.limit, null);
    });
    check('双击一次预留两个点击单位，合法同坐标分阶段不按坐标封禁', () => {
      const { ledger } = fresh(); const task = open(ledger, { contract: contract({ click: 4, type: 2 }) });
      const double = ledger.reserve(task.id, request({ units: 2 })); ledger.settle(task.id, double.id, { state: 'applied' });
      ledger.reserve(task.id, request()); ledger.reserve(task.id, request());
      ledger.reserve(task.id, request({ type: 'type' })); ledger.reserve(task.id, request({ type: 'type' }));
      throws(() => ledger.reserve(task.id, request()), 'ACTION_BUDGET_EXCEEDED');
    });
    check('能证明未派发时才释放预留', () => {
      const { ledger } = fresh(); const task = open(ledger);
      const reservation = ledger.reserve(task.id, request());
      ledger.settle(task.id, reservation.id, { state: 'not-applied' });
      assert.equal(ledger.preflight(task.id, request()).remaining, 1);
      const next = ledger.reserve(task.id, request()); ledger.settle(task.id, next.id, { state: 'applied' });
      throws(() => ledger.preflight(task.id, request()), 'ACTION_BUDGET_EXCEEDED');
    });
    check('已发出和未知结果均不因迟到未执行回执而返还额度', () => {
      for (const state of ['applied', 'unknown']) {
        const { ledger } = fresh(); const task = open(ledger); const reservation = ledger.reserve(task.id, request());
        ledger.settle(task.id, reservation.id, { state });
        ledger.settle(task.id, reservation.id, { state: 'not-applied' });
        assert.equal(ledger.inspect(task.id).reservations[0].state, state);
        throws(() => ledger.preflight(task.id, request()), 'ACTION_BUDGET_EXCEEDED');
      }
    });
    check('未知结果可由迟到已发出回执细化，但不恢复可用次数', () => {
      const { ledger } = fresh(); const task = open(ledger); const reservation = ledger.reserve(task.id, request());
      ledger.settle(task.id, reservation.id, { state: 'unknown' }); ledger.settle(task.id, reservation.id, { state: 'applied' });
      assert.equal(ledger.inspect(task.id).reservations[0].state, 'applied');
      throws(() => ledger.preflight(task.id, request()), 'ACTION_BUDGET_EXCEEDED');
    });
    check('未派发证明若被迟到副作用推翻，任务进入待核查且重新计费', () => {
      const { ledger } = fresh(); const task = open(ledger); const reservation = ledger.reserve(task.id, request());
      ledger.settle(task.id, reservation.id, { state: 'not-applied' }); ledger.settle(task.id, reservation.id, { state: 'applied' });
      assert.equal(ledger.inspect(task.id).status, 'needs-review');
      assert.equal(ledger.inspect(task.id).remaining[0].remaining, 0);
      throws(() => ledger.preflight(task.id, request()), 'ACTION_TASK_NOT_ACTIVE');
    });
    check('取消和结束保留未知预留，不允许继续执行；重复回执幂等', () => {
      const { ledger } = fresh(); const task = open(ledger); const reservation = ledger.reserve(task.id, request());
      const ended = ledger.finish(task.id, { status: 'canceled' });
      assert.equal(ended.reservations[0].state, 'unknown'); assert.equal(ended.hasUnknownEffects, true);
      const before = fs.readFileSync(ledger.file, 'utf8');
      ledger.settle(task.id, reservation.id, { state: 'unknown' });
      assert.equal(fs.readFileSync(ledger.file, 'utf8'), before);
      throws(() => ledger.reserve(task.id, request()), 'ACTION_TASK_NOT_ACTIVE');
    });
    check('重启将活跃任务标中断，预留标未知，不自动重放或重置预算', () => {
      const { dir, ledger } = fresh(); const task = open(ledger); ledger.reserve(task.id, request());
      const restarted = new ActionLedger(dir), restored = restarted.inspect(task.id);
      assert.equal(restored.status, 'interrupted'); assert.equal(restored.reservations[0].state, 'unknown');
      assert.equal(restored.remaining[0].remaining, 0);
      throws(() => open(restarted, { runId: 'run_new' }), 'TASK_INTERRUPTED');
      assert.equal(restarted.list().length, 1);
    });
    check('显式恢复必须保持原用户消息与约束，原未知动作仍占预算', () => {
      const { dir, ledger } = fresh(); const task = open(ledger); ledger.reserve(task.id, request());
      const restarted = new ActionLedger(dir);
      throws(() => open(restarted, { runId: 'run_bad', resumeTaskId: task.id, sourceMessageId: 'msg_other' }), 'ACTION_TASK_SCOPE_DENIED');
      throws(() => open(restarted, { runId: 'run_bad', resumeTaskId: task.id, contract: contract({ click: 100 }) }), 'BAD_ACTION_CONTRACT');
      const resumed = open(restarted, { runId: 'run_resumed', resumeTaskId: task.id });
      assert.equal(resumed.id, task.id); assert.equal(resumed.status, 'active');
      throws(() => restarted.preflight(task.id, request()), 'ACTION_BUDGET_EXCEEDED');
    });
    check('同一用户消息或旧执行轮次不能成为新任务额度', () => {
      const { ledger } = fresh(); const task = open(ledger);
      throws(() => open(ledger, { runId: 'run_new' }), 'TASK_ALREADY_PROCESSED');
      ledger.finish(task.id, { status: 'done' });
      throws(() => open(ledger, { runId: 'run_other' }), 'TASK_ALREADY_PROCESSED');
      const distinct = open(ledger, { sourceMessageId: 'msg_user_next', runId: 'run_next' }); assert.notEqual(distinct.id, task.id);
    });
    check('恢复后旧轮次的派发请求被拒绝', () => {
      const { dir, ledger } = fresh(); const task = open(ledger);
      const restarted = new ActionLedger(dir); open(restarted, { runId: 'run_resumed', resumeTaskId: task.id });
      throws(() => restarted.reserve(task.id, request({ runId: 'run_a' })), 'ACTION_TASK_STALE_RUN');
      assert.equal(restarted.reserve(task.id, request({ runId: 'run_resumed' })).runId, 'run_resumed');
    });
    check('损坏主文件即使存在可读旧备份也锁定，不恢复旧余额', () => {
      const { dir, ledger } = fresh(); const task = open(ledger); ledger.reserve(task.id, request());
      assert(fs.existsSync(ledger.file + '.bak'));
      fs.writeFileSync(ledger.file, '{broken');
      const restarted = new ActionLedger(dir);
      assert.equal(restarted.locked, true);
      throws(() => open(restarted, { sourceMessageId: 'msg_user_new' }), 'ACTION_LEDGER_UNAVAILABLE');
      assert.equal(fs.readFileSync(ledger.file, 'utf8'), '{broken');
    });
    check('主文件缺失但旧备份存在时也不能当作空账目重新授权', () => {
      const { dir, ledger } = fresh(); const task = open(ledger); ledger.reserve(task.id, request());
      fs.unlinkSync(ledger.file);
      const restarted = new ActionLedger(dir);
      throws(() => open(restarted), 'ACTION_LEDGER_UNAVAILABLE');
    });
    check('有效 JSON 中的畸形状态或未知字段不能绕过完整账目校验', () => {
      const { dir, ledger } = fresh(); const task = open(ledger); ledger.reserve(task.id, request());
      const stored = JSON.parse(fs.readFileSync(ledger.file)); stored.tasks[0].reservations[0].units = -1;
      fs.writeFileSync(ledger.file, JSON.stringify(stored));
      assert.equal(new ActionLedger(dir).locked, true);
    });
    check('预留写入失败时抛错并锁定，调用者不会得到可派发回执', () => {
      let writes = 0;
      const { dir, ledger } = fresh({ writeJson: (file, data) => { if (++writes > 1) throw new Error('disk-full'); writeJson(file, data); } });
      const task = open(ledger); let nativeDispatches = 0;
      try { ledger.reserve(task.id, request()); nativeDispatches++; } catch (error) { assert.equal(error.code, 'ACTION_LEDGER_UNAVAILABLE'); }
      assert.equal(nativeDispatches, 0); assert.equal(ledger.locked, true);
      throws(() => ledger.reserve(task.id, request()), 'ACTION_LEDGER_UNAVAILABLE');
      const restarted = new ActionLedger(dir);
      assert.equal(restarted.inspect(task.id).status, 'interrupted');
      assert.equal(restarted.inspect(task.id).reservations.length, 0);
    });
    check('另一实例或重启修改账目后旧对象不能返还已锁定的未知预留', () => {
      const { dir, ledger } = fresh(); const task = open(ledger); const reservation = ledger.reserve(task.id, request());
      const restarted = new ActionLedger(dir);
      throws(() => ledger.settle(task.id, reservation.id, { state: 'not-applied' }), 'ACTION_LEDGER_UNAVAILABLE');
      assert.equal(restarted.inspect(task.id).remaining[0].remaining, 0);
    });
    check('公开检查、列表与调用参数的可变对象不能改动账目', () => {
      const { ledger } = fresh(); const input = contract(); const task = open(ledger, { contract: input });
      input.rules[0].limits.click = 100;
      task.contract.rules[0].limits.click = 100;
      ledger.inspect(task.id).rules[0].limits.click = 100;
      ledger.list()[0].contract.rules[0].limits.click = 100;
      assert.equal(ledger.preflight(task.id, request()).limit, 1);
    });
    check('账目不保存原始消息、输入、坐标或截图，只记录约束和动作关联', () => {
      const { ledger } = fresh(); const task = open(ledger);
      ledger.reserve(task.id, request({ text: 'private typed text', x: 123, y: 456, dataUrl: 'private frame', callId: 'model_call' }));
      const bytes = fs.readFileSync(ledger.file, 'utf8');
      for (const secret of ['private typed text', 'private frame', '"x":', '"y":']) assert(!bytes.includes(secret));
      assert(bytes.includes('msg_user_a')); assert(bytes.includes('model_call'));
    });
    check('完成检查保存可核查元数据，不把输出正文或模型断言当证据', () => {
      const { dir, ledger } = fresh(); const task = open(ledger);
      ledger.finish(task.id, { status: 'needs-review', completion: { status: 'unverified', source: 'host-dom', text: 'private body',
        checks: [{ kind: 'text-includes', screenBotId: 'bot_a', screenId: 'screen_bot_a', generation: 4, inputRevision: 2, status: 'unmet', matched: false, text: 'private observation', checkedAt: 100 }] } });
      const stored = new ActionLedger(dir).inspect(task.id);
      assert.equal(stored.completion.status, 'unverified'); assert.equal(stored.completion.checks[0].matched, false);
      assert.equal(stored.completion.checks[0].screenId, 'screen_bot_a'); assert.equal(stored.completion.checks[0].generation, 4); assert.equal(stored.completion.checks[0].inputRevision, 2);
      assert(!fs.readFileSync(ledger.file, 'utf8').includes('private'));
    });
  } finally { dirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })); }
  return results;
}

module.exports = { run };
if (require.main === module) run().then(results => {
  results.forEach(result => console.log(result));
  const failed = results.filter(result => result.startsWith('FAIL')).length;
  console.log(`${results.length - failed} passed / ${failed} failed`);
  if (failed) process.exitCode = 1;
}).catch(error => { console.error(error); process.exitCode = 1; });
