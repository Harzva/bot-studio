/**
 * 失败也必须说清原因。
 *
 * 背景：端到端验收里抓到过一次工具调用只回 {ok:false}（没有 message、没有 error），
 * 界面和模型只能看到「执行失败」——用户既不知道是权限、超时还是内部错误，模型也没法改方向。
 * 这里锁住三条口径：
 *   1. 依赖只回 {ok:false} 时，必须带上 code 并明说「没有给出原因」；
 *   2. 有 code 的失败要把 code 带出来，便于对账；
 *   3. 有 message 的失败原样保留，不被兜底文案盖掉。
 */
'use strict';

const assert = require('assert');
const { runToolLoop } = require('../src/tools');

const toolCall = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const toolReply = (calls) => ({ content: '', tool_calls: calls });
const textReply = (text) => ({ content: text });
const scripted = (replies) => {
  const q = replies.slice();
  const fn = async (req) => { fn.seen.push(req && req.messages); return q.shift() || textReply('结束'); };
  fn.seen = [];
  return fn;
};

const DISPATCH_ARGS = { botId: 'b2', title: '看点东西', instruction: '把这件事做完' };

async function runWithDispatch(deps, approve) {
  const model = scripted([toolReply([toolCall('tasks_dispatch', DISPATCH_ARGS, 'c1')]), textReply('收到')]);
  const res = await runToolLoop({
    messages: [{ role: 'user', content: '派一件活' }],
    callModel: model,
    deps,
    approve: approve || (async () => true)
  });
  // 模型实际看到的失败原因（tool 消息内容），这才是「说没说清楚」的判据
  const second = model.seen[1] || [];
  const toolMsg = second.filter((m) => m.role === 'tool');
  const payload = toolMsg.length ? JSON.parse(toolMsg[0].content) : {};
  return { res, payload, error: String(payload.error || '') };
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  await check('依赖只回 {ok:false}：说明没有给出原因，并带上 code', async () => {
    const out = await runWithDispatch({ dispatch: async () => ({ ok: false }) });
    assert.strictEqual(out.res.calls[0].ok, false, '应判为失败');
    assert.match(out.error, /没有给出原因/, '不能只说「执行失败」');
    assert.match(out.error, /TOOL_ERROR/, '要把 code 说出来');
    assert.doesNotMatch(out.error, /^执行失败$/, '兜底文案本身没有信息量');
  });

  await check('依赖回 {ok:false, code}：code 透出给上层', async () => {
    const out = await runWithDispatch({ dispatch: async () => ({ ok: false, code: 'QUEUE_FULL' }) });
    assert.strictEqual(out.res.calls[0].code, 'QUEUE_FULL');
    assert.match(out.error, /QUEUE_FULL/);
  });

  await check('依赖回真实原因：原样保留，不被兜底盖掉', async () => {
    const out = await runWithDispatch({ dispatch: async () => ({ ok: false, message: '磁盘满了，写不进任务记录' }) });
    assert.match(out.error, /磁盘满了/);
    assert.doesNotMatch(out.error, /没有给出原因/);
  });

  await check('依赖抛异常：异常消息原样进结果，循环不崩也不终止整轮', async () => {
    const out = await runWithDispatch({
      dispatch: async () => { throw Object.assign(new Error('执行器没装'), { code: 'NOT_INSTALLED' }); }
    });
    assert.strictEqual(out.res.calls[0].ok, false);
    assert.match(out.error, /执行器没装/);
    assert.strictEqual(out.res.calls[0].code, 'NOT_INSTALLED');
    assert.strictEqual(out.res.stop, 'done', '单次失败不该直接终止整轮');
  });

  return results;
}

module.exports = { run };

if (require.main === module) {
  run().then((results) => {
    console.log(results.join('\n'));
    const fails = results.filter((r) => r.startsWith('FAIL'));
    console.log('\n' + (results.length - fails.length) + '/' + results.length + ' passed');
    if (fails.length) process.exitCode = 1;
  });
}
