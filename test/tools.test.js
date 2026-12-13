/**
 * 工具循环测试。
 *
 * 重点不是「模型能调工具」，而是三条会咬人的边界：
 *   1. 危险动作在**没有授权通道**时绝不放行（不是靠模型自觉）；
 *   2. 工具出错是常态，循环不能崩、也不能无限重试烧钱；
 *   3. 依赖没接上时如实说「做不了」，不假装成功 —— 这是「贾维斯形态」的底线。
 */
'use strict';

const assert = require('assert');

const {
  LIMITS, RISK, TOOLS, getTool, toolSchemas, needsApproval, summarizeCall,
  runToolLoop: defaultRunner, parseArgs, missingRequired, redact
} = require('../src/tools');

/* ---------------------------- 假件 ---------------------------- */

function makeDeps(log) {
  const push = (name) => (args) => { log.push([name, args]); };
  return {
    listBots: async () => {
      log.push(['listBots', null]);
      return [
        { id: 'b1', name: '主脑', primary: true, persona: '你是主脑，负责调度' },
        { id: 'b2', name: '调研员', groupId: 'g1', agent: { id: 'codex' }, persona: '做竞品调研' }
      ];
    },
    getBot: async (id) => {
      log.push(['getBot', id]);
      return id === 'b1' ? { id: 'b1', name: '主脑', persona: '负责调度' } : null;
    },
    createBot: async (patch) => {
      log.push(['createBot', patch]);
      return { id: 'b_new', name: patch.name, persona: patch.persona };
    },
    updateBot: async (id, patch) => { log.push(['updateBot', { id, patch }]); return { id, ...patch }; },
    removeBot: async (id) => { log.push(['removeBot', id]); return { ok: true, id }; },
    getPrimary: async () => { log.push(['getPrimary', null]); return 'b1'; },
    setPrimary: async (id) => { log.push(['setPrimary', id]); return { ok: true, primaryBotId: id }; },
    dispatch: async (req) => {
      log.push(['dispatch', req]);
      return { id: 'task_1', title: req.title, status: 'queued', botId: req.botId };
    },
    listTasks: async (req) => {
      log.push(['listTasks', req]);
      return [{ id: 'task_1', botId: 'b2', botName: '调研员', title: '对比定价', status: 'done', agentName: 'Codex', output: '三家价差 100 元。' }];
    },
    cancelTask: async (id) => { log.push(['cancelTask', id]); return { ok: true, task: { id, status: 'canceled' } }; },
    channelStatus: async (botId) => {
      log.push(['channelStatus', botId]);
      return [{ botId: 'b2', telegram: { connected: true, chats: 2 } }];
    },
    bindChannel: async (req) => {
      log.push(['bindChannel', req.botId]);
      return { ok: true, botId: req.botId, token: '123456:ABCDEF-secret', username: '@demo_bot' };
    },
    unbindChannel: async (id) => { log.push(['unbindChannel', id]); return { ok: true }; },
    screenOpen: async (botId, url) => { log.push(['screenOpen', { botId, url }]); return { ok: true }; },
    screenCapture: async (botId) => { log.push(['screenCapture', botId]); return { ok: true, shot: 'shot-1.png' }; },
    readMemory: async (id) => { log.push(['readMemory', id]); return { profile: '用户是 CTO', journal: [] }; },
    writeMemory: async (id, patch) => { log.push(['writeMemory', { id, patch }]); return { ok: true }; },
    listFiles: async (id) => { log.push(['listFiles', id]); return [{ name: '竞品.md', size: 12 }]; },
    readFile: async (id, name) => { log.push(['readFile', name]); return { name, content: 'A 家 199' }; },
    writeFile: async (req) => { log.push(['writeFile', req.name]); return { name: req.name, size: 3 }; }
  };
}

function callTool(name, args, id) {
  return { id: id || 'c_' + Math.random().toString(36).slice(2, 7), type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args || {}) } };
}

function toolReply(calls, content) {
  return { message: { role: 'assistant', content: content || '', tool_calls: calls } };
}

function textReply(content) {
  return { message: { role: 'assistant', content } };
}

/** 按脚本依次返回；记录每次请求，方便断言「结果真的回灌给模型了」 */
function scripted(replies) {
  const seen = [];
  const fn = async (req) => {
    seen.push(req);
    if (!replies.length) throw new Error('脚本已经用完，模型不该再被调用');
    return replies.shift();
  };
  fn.seen = seen;
  return fn;
}

async function run(runToolLoop = defaultRunner) {
  const results = [];
  async function check(name, fn) {
    try {
      await fn();
      results.push('PASS | ' + name);
    } catch (e) {
      results.push('FAIL | ' + name + ' → ' + (e && e.message));
    }
  }

  /* ---------------- 工具目录 ---------------- */

  await check('目录：名称唯一、都是合法函数名、都带中文说明与参数schema', async () => {
    const names = TOOLS.map((t) => t.name);
    assert.strictEqual(new Set(names).size, names.length, '工具名不能重复');
    TOOLS.forEach((t) => {
      assert.ok(/^[a-z][a-z0-9_]*$/.test(t.name), '非法工具名：' + t.name);
      assert.ok(t.desc && t.desc.length > 8, t.name + ' 缺说明');
      assert.ok(t.title && t.title.length >= 2, t.name + ' 缺中文标题');
      assert.ok(t.params && t.params.type === 'object', t.name + ' 参数 schema 不对');
      assert.ok([RISK.safe, RISK.confirm, RISK.danger].includes(t.risk), t.name + ' 风险等级不对');
      assert.strictEqual(typeof t.run, 'function');
    });
  });

  await check('目录：发给模型的是 OpenAI 兼容 function 定义，风险等级写进描述', async () => {
    const schemas = toolSchemas();
    assert.strictEqual(schemas.length, TOOLS.length);
    const del = schemas.find((s) => s.function.name === 'bots_remove');
    assert.strictEqual(del.type, 'function');
    assert.ok(/危险/.test(del.function.description), '危险工具必须在描述里标明');
    const read = schemas.find((s) => s.function.name === 'bots_list');
    assert.ok(/只读/.test(read.function.description));
  });

  await check('风险表：只读=放行、改状态/危险=要授权、未知工具=要授权', async () => {
    assert.strictEqual(needsApproval('bots_list'), false);
    assert.strictEqual(needsApproval('tasks_list'), false);
    assert.strictEqual(needsApproval('bots_create'), true);
    assert.strictEqual(needsApproval('tasks_dispatch'), true);
    assert.strictEqual(needsApproval('bots_remove'), true);
    assert.strictEqual(needsApproval('随便编一个'), true);
  });

  await check('别名：模型写成 bots.list 也能命中同一个工具', async () => {
    assert.strictEqual(getTool('bots.list').name, 'bots_list');
    assert.strictEqual(getTool('Bots/List').name, 'bots_list');
    assert.strictEqual(getTool('不存在'), null);
  });

  await check('状态行：说人话，且不把工具名漏给用户', async () => {
    const s = summarizeCall('tasks_dispatch', { title: '对比三家定价' });
    assert.ok(s.indexOf('派单') >= 0 && s.indexOf('对比三家定价') >= 0, s);
    assert.ok(s.indexOf('tasks_dispatch') < 0, '状态行不该出现工具名');
    assert.ok(summarizeCall('bots.list', {}).indexOf('机器人列表') >= 0);
  });

  /* ---------------- 基本循环 ---------------- */

  await check('循环：模型直接回答时不调工具，一次结束', async () => {
    const log = [];
    const model = scripted([textReply('在的，说。')]);
    const original = [{ role: 'user', content: '在吗' }];
    const res = await runToolLoop({ messages: original, callModel: model, deps: makeDeps(log) });
    assert.strictEqual(res.text, '在的，说。');
    assert.strictEqual(res.stop, 'done');
    assert.strictEqual(res.steps, 1);
    assert.strictEqual(res.calls.length, 0);
    assert.strictEqual(log.length, 0, '不该有任何副作用');
    assert.deepStrictEqual(original, [{ role: 'user', content: '在吗' }], '原 messages 不该被就地改掉');
    assert.strictEqual(model.seen[0].messages[0].content, '在吗');
    assert.ok(model.seen[0].messages.some(m => m.role === 'system' && m.content.includes('宿主答复依据约束')));
  });

  await check('循环：调一次只读工具 → 结果回灌 → 模型据此回答', async () => {
    const log = [];
    const model = scripted([
      toolReply([callTool('bots_list', {}, 'c1')]),
      textReply('现在有两个：主脑、调研员。')
    ]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '我有几个机器人' }], callModel: model, deps: makeDeps(log) });
    assert.strictEqual(res.text, '现在有两个：主脑、调研员。');
    assert.strictEqual(res.steps, 2);
    assert.strictEqual(res.calls.length, 1);
    assert.strictEqual(res.calls[0].ok, true);
    assert.deepStrictEqual(log.map((l) => l[0]), ['listBots']);

    const second = model.seen[1].messages;
    const toolMsg = second.filter((m) => m.role === 'tool');
    assert.strictEqual(toolMsg.length, 1, '工具结果必须作为 tool 消息回灌');
    assert.strictEqual(toolMsg[0].tool_call_id, 'c1', 'tool_call_id 必须对得上，否则协议不成立');
    const payload = JSON.parse(toolMsg[0].content);
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.data.length, 2);
    assert.strictEqual(payload.data[0].primary, true, '主 bot 要能被模型识别');
    const assistant = second.filter((m) => m.role === 'assistant' && m.tool_calls);
    assert.strictEqual(assistant.length, 1, '带 tool_calls 的 assistant 消息也要入栈');
  });

  await check('循环：只读工具不需要授权，approve 根本不会被问', async () => {
    const log = [];
    let asked = 0;
    const model = scripted([toolReply([callTool('tasks_list', {})]), textReply('好了')]);
    await runToolLoop({
      messages: [{ role: 'user', content: '任务怎么样了' }],
      callModel: model, deps: makeDeps(log),
      approve: async () => { asked += 1; return true; }
    });
    assert.strictEqual(asked, 0, '只读操作不该骚扰用户');
  });

  /* ---------------- 授权 ---------------- */

  await check('授权：改状态的动作会带着「做什么、多危险」去问一次', async () => {
    const log = [];
    let seenReq = null;
    const model = scripted([
      toolReply([callTool('tasks_dispatch', { botId: 'b2', title: '对比定价', instruction: '把三家定价整理成表' })]),
      textReply('派出去了')
    ]);
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '让调研员去对比定价' }],
      callModel: model, deps: makeDeps(log),
      approve: async (req) => { seenReq = req; return true; }
    });
    assert.ok(seenReq, '必须问一次');
    assert.strictEqual(seenReq.name, 'tasks_dispatch');
    assert.strictEqual(seenReq.risk, RISK.confirm);
    assert.ok(seenReq.summary.indexOf('派单') >= 0, '授权卡要显示人话摘要');
    assert.strictEqual(seenReq.args.botId, 'b2');
    assert.deepStrictEqual(log.map((l) => l[0]), ['dispatch'], '同意后才真的派单');
    assert.strictEqual(res.calls[0].ok, true);
  });

  await check('授权：用户拒绝 → 不执行，模型收到「别重试」，循环继续', async () => {
    const log = [];
    const model = scripted([
      toolReply([callTool('bots_remove', { botId: 'b2' }, 'c9')]),
      textReply('那我不删了')
    ]);
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '把调研员删了' }],
      callModel: model, deps: makeDeps(log),
      approve: async () => ({ ok: false, reason: '这个不能删' })
    });
    assert.strictEqual(log.length, 0, '被拒绝就绝不能有副作用');
    assert.strictEqual(res.calls[0].ok, false);
    const toolMsg = model.seen[1].messages.filter((m) => m.role === 'tool')[0];
    const payload = JSON.parse(toolMsg.content);
    assert.strictEqual(payload.ok, false);
    assert.ok(payload.error.indexOf('没有同意') >= 0, payload.error);
    assert.ok(payload.error.indexOf('不要重试') >= 0, '要明确告诉模型别原地重试');
    assert.strictEqual(res.stop, 'done', '拒绝不是错误，循环要能继续');
  });

  await check('授权：没有授权通道时，危险动作一律拒绝（不默认放行）', async () => {
    const log = [];
    const model = scripted([
      toolReply([callTool('channels_unbind', { botId: 'b2' })]),
      textReply('需要你自己点一下')
    ]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '解绑' }], callModel: model, deps: makeDeps(log) });
    assert.strictEqual(log.length, 0, '没有通道还敢执行就是事故');
    assert.strictEqual(res.calls[0].ok, false);
    assert.ok(JSON.parse(model.seen[1].messages.filter((m) => m.role === 'tool')[0].content).error.indexOf('授权通道') >= 0);
  });

  await check('授权：授权回调自己抛错，当成拒绝处理，不崩', async () => {
    const log = [];
    const model = scripted([toolReply([callTool('bots_create', { name: '新兵' })]), textReply('算了')]);
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '建一个' }],
      callModel: model, deps: makeDeps(log),
      approve: async () => { throw new Error('界面没了'); }
    });
    assert.strictEqual(log.length, 0);
    assert.strictEqual(res.calls[0].ok, false);
    assert.strictEqual(res.stop, 'done');
  });

  /* ---------------- 错误与闸门 ---------------- */

  await check('容错：参数不是 JSON → 工具报错回给模型，模型能纠正后成功', async () => {
    const log = [];
    const model = scripted([
      toolReply([callTool('bots_get', '{"botId": b1', 'c1')]),
      toolReply([callTool('bots_get', { botId: 'b1' }, 'c2')]),
      textReply('主脑在，人设是负责调度')
    ]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '主脑什么配置' }], callModel: model, deps: makeDeps(log) });
    assert.strictEqual(res.calls.length, 2);
    assert.strictEqual(res.calls[0].ok, false);
    assert.strictEqual(res.calls[1].ok, true);
    assert.ok(JSON.parse(model.seen[1].messages.filter((m) => m.role === 'tool')[0].content).error.indexOf('JSON') >= 0);
    assert.strictEqual(res.stop, 'done');
  });

  await check('容错：缺必填参数 → 明确指出缺哪个，不拿空参数去执行', async () => {
    const log = [];
    const model = scripted([toolReply([callTool('bots_get', {})]), textReply('我漏了 id')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '看看配置' }], callModel: model, deps: makeDeps(log) });
    assert.strictEqual(log.length, 0);
    assert.strictEqual(res.calls[0].ok, false);
    assert.ok(JSON.parse(model.seen[1].messages.filter((m) => m.role === 'tool')[0].content).error.indexOf('botId') >= 0);
  });

  await check('容错：工具不存在 → 错误结果，循环继续', async () => {
    const log = [];
    const model = scripted([toolReply([callTool('shell_exec', { cmd: 'rm -rf /' })]), textReply('没这个本事')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '执行命令' }], callModel: model, deps: makeDeps(log) });
    assert.strictEqual(res.calls.length, 1);
    assert.strictEqual(res.calls[0].ok, false);
    assert.ok(JSON.parse(model.seen[1].messages.filter((m) => m.role === 'tool')[0].content).error.indexOf('没有这个工具') >= 0);
  });

  await check('诚实：依赖没接上时明说「还没接到主进程」，不假装成功', async () => {
    const log = [];
    const deps = makeDeps(log);
    delete deps.screenCapture;
    const model = scripted([toolReply([callTool('screen_capture', { botId: 'b2' })]), textReply('这个能力还没接')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '看一眼' }], callModel: model, deps });
    assert.strictEqual(res.calls[0].ok, false);
    const payload = JSON.parse(model.seen[1].messages.filter((m) => m.role === 'tool')[0].content);
    assert.ok(payload.error.indexOf('还没接到主进程') >= 0, payload.error);
  });

  await check('容错：工具自己抛错 → 包成失败结果，不冒泡成崩溃', async () => {
    const log = [];
    const deps = makeDeps(log);
    deps.readFile = async () => { throw new Error('文件不存在：x.md'); };
    const model = scripted([toolReply([callTool('files_read', { botId: 'b2', name: 'x.md' })]), textReply('那个文件没了')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '读 x.md' }], callModel: model, deps });
    assert.strictEqual(res.calls[0].ok, false);
    assert.ok(JSON.parse(model.seen[1].messages.filter((m) => m.role === 'tool')[0].content).error.indexOf('文件不存在') >= 0);
    assert.strictEqual(res.stop, 'done');
  });

  await check('闸门：一直在调工具 → 到 maxSteps 就停，不无限转', async () => {
    const log = [];
    const replies = [];
    for (let i = 0; i < 10; i++) replies.push(toolReply([callTool('tasks_list', {})]));
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '一直查' }],
      callModel: scripted(replies), deps: makeDeps(log), maxSteps: 3, repeatLimit: 99
    });
    assert.strictEqual(res.steps, 3);
    assert.strictEqual(res.stop, 'max-steps');
    assert.strictEqual(log.filter((l) => l[0] === 'listTasks').length, 3);
  });

  await check('闸门：同一个调用连续重复 → 拦住并让它说清卡在哪', async () => {
    const log = [];
    const replies = [];
    for (let i = 0; i < 8; i++) replies.push(toolReply([callTool('bots_list', {}, 'c1')]));
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '查' }],
      callModel: scripted(replies), deps: makeDeps(log), maxSteps: 8, repeatLimit: 3
    });
    assert.strictEqual(res.stop, 'loop');
    assert.strictEqual(log.filter((l) => l[0] === 'listBots').length, 2, '第三次相同调用必须在执行前拦截');
    const last = res.messages.filter((m) => m.role === 'tool').pop();
    assert.ok(JSON.parse(last.content).error.indexOf('重复') >= 0);
  });

  await check('闸门：连续出错到上限就停（模型在瞎试，别烧钱）', async () => {
    const log = [];
    const replies = [];
    for (let i = 0; i < 8; i++) replies.push(toolReply([callTool('nope_' + i, {})]));
    const res = await runToolLoop({
      messages: [{ role: 'user', content: '试' }],
      callModel: scripted(replies), deps: makeDeps(log), maxSteps: 8
    });
    assert.strictEqual(res.stop, 'too-many-errors');
    assert.strictEqual(res.calls.length, LIMITS.maxErrors);
  });

  await check('安全：超长结果被截断，不会把上下文撑爆', async () => {
    const log = [];
    const deps = makeDeps(log);
    deps.readFile = async (id, name) => ({ name, content: 'x'.repeat(20000) });
    const model = scripted([toolReply([callTool('files_read', { botId: 'b2', name: '大文件.md' })]), textReply('太长，只看前面')]);
    await runToolLoop({ messages: [{ role: 'user', content: '读' }], callModel: model, deps });
    const content = model.seen[1].messages.filter((m) => m.role === 'tool')[0].content;
    assert.ok(content.length <= LIMITS.maxResultChars + 20, '结果没截断：' + content.length);
    assert.ok(content.indexOf('已截断') >= 0);
  });

  await check('安全：工具结果里的 Token 被脱敏，不会一路回灌进上下文', async () => {
    const log = [];
    const model = scripted([
      toolReply([callTool('channels_bind', { botId: 'b2', token: '123456:ABCDEF-secret' })]),
      textReply('绑好了')
    ]);
    await runToolLoop({
      messages: [{ role: 'user', content: '绑一下' }],
      callModel: model, deps: makeDeps(log), approve: async () => true
    });
    const content = model.seen[1].messages.filter((m) => m.role === 'tool')[0].content;
    assert.ok(content.indexOf('ABCDEF-secret') < 0, '明文 Token 漏进上下文了');
    assert.ok(content.indexOf('@demo_bot') >= 0, '该留的信息还得留');
  });

  await check('安全：取消信号能让循环立刻停下（并抛 ABORTED）', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    let threw = null;
    try {
      await runToolLoop({
        messages: [{ role: 'user', content: 'x' }],
        callModel: scripted([textReply('不该到这里')]),
        deps: makeDeps([]), signal: ctrl.signal
      });
    } catch (e) { threw = e; }
    assert.ok(threw && threw.code === 'ABORTED', '没按取消停下');
  });

  /* ---------------- 事件流（界面状态行靠它） ---------------- */

  await check('事件：call / result / final 齐全，界面能显示「正在派单」这种状态', async () => {
    const log = [];
    const events = [];
    const model = scripted([
      toolReply([callTool('tasks_dispatch', { botId: 'b2', title: '对比定价', instruction: '整理成表' })]),
      textReply('好了')
    ]);
    await runToolLoop({
      messages: [{ role: 'user', content: '派活' }],
      callModel: model, deps: makeDeps(log),
      approve: async () => true,
      onEvent: (ev) => events.push(ev)
    });
    const types = events.map((e) => e.type);
    assert.ok(types.includes('call') && types.includes('result') && types.includes('final'), types.join(','));
    const call = events.find((e) => e.type === 'call');
    assert.strictEqual(call.risk, RISK.confirm);
    assert.ok(call.summary.indexOf('派单') >= 0);
    assert.strictEqual(events[events.length - 1].type, 'final');
  });

  await check('事件：被拒绝的操作有独立事件，界面能画「已拒绝」而不是转圈', async () => {
    const events = [];
    const model = scripted([toolReply([callTool('bots_remove', { botId: 'b2' })]), textReply('好')]);
    await runToolLoop({
      messages: [{ role: 'user', content: '删' }], callModel: model, deps: makeDeps([]),
      approve: async () => false, onEvent: (ev) => events.push(ev)
    });
    const denied = events.find((e) => e.type === 'denied');
    assert.ok(denied, '缺 denied 事件');
    assert.strictEqual(denied.name, 'bots_remove');
  });

  /* ---------------- 纯函数 ---------------- */

  await check('纯函数：parseArgs / missingRequired / redact 边界', async () => {
    assert.deepStrictEqual(parseArgs('').args, {});
    assert.strictEqual(parseArgs('[]').ok, false, '数组不是合法参数对象');
    assert.strictEqual(parseArgs('{bad').ok, false);
    assert.deepStrictEqual(missingRequired(getTool('bots_get'), {}), ['botId']);
    assert.deepStrictEqual(missingRequired(getTool('bots_get'), { botId: 'b1' }), []);
    assert.deepStrictEqual(redact({ apiKey: 'k', nested: { token: 't', keep: 1 } }), { apiKey: '[已隐藏]', nested: { token: '[已隐藏]', keep: 1 } });
  });

  /* ---------------- 0.2.0：视觉、控制权、取消与可审计事件 ---------------- */
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzFUAAAAASUVORK5CYII=';
  const imageCount = (messages) => messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((c) => c.type === 'image_url').length;

  await check('视觉：截图作为真正图片回灌，tool文本及事件不含base64', async () => {
    const events = [];
    const model = scripted([toolReply([callTool('screen_capture', { botId: 'b1' })]), textReply('看到了')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '看屏幕' }], callModel: model,
      deps: { screenCapture: async () => ({ ok: true, botId: 'b1', generation: 2, imageWidth: 1280, dataUrl: png }) }, onEvent: (e) => events.push(e) });
    const second = model.seen[1].messages;
    assert.strictEqual(imageCount(second), 1);
    assert.strictEqual(second.find((m) => Array.isArray(m.content)).content[1].image_url.url, png);
    assert.ok(!second.find((m) => m.role === 'tool').content.includes('iVBORw0'));
    assert.ok(!JSON.stringify(events).includes('iVBORw0'));
    assert.strictEqual(res.calls[0].ok, true);
  });

  await check('视觉：同批工具结果先齐全，再加图片；长期只保留最近两张', async () => {
    const model = scripted([
      toolReply([callTool('screen_capture', { botId: 'b1' }), callTool('screen_capture', { botId: 'b2' })]),
      toolReply([callTool('screen_capture', { botId: 'b1' })]), textReply('完成')
    ]);
    await runToolLoop({ messages: [{ role: 'user', content: '看两屏' }], callModel: model,
      deps: { screenCapture: async (botId) => ({ ok: true, botId, dataUrl: png }) } });
    assert.deepStrictEqual(model.seen[1].messages.filter(m => !(m.role === 'system' && m.content.includes('宿主答复依据约束'))).map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
    assert.strictEqual(imageCount(model.seen[2].messages), 2);
  });

  await check('视觉：超大截图不会伪装成文本或送给模型', async () => {
    const model = scripted([toolReply([callTool('screen_capture', { botId: 'b1' })]), textReply('截图太大')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '看' }], callModel: model,
      deps: { screenCapture: async () => ({ dataUrl: 'data:image/png;base64,' + 'A'.repeat(6 * 1024 * 1024) }) } });
    assert.strictEqual(res.calls[0].code, 'IMAGE_LIMIT');
    assert.strictEqual(imageCount(model.seen[1].messages), 0);
  });

  await check('屏幕：操作逐次授权、携带取消上下文，成功后自动回读新图', async () => {
    const inputs = [
      ['screen_click', { x: 10, y: 20 }], ['screen_type', { text: 'private-input' }],
      ['screen_key', { key: 'Enter' }], ['screen_scroll', { dy: -200 }]
    ];
    let approvals = 0, captures = 0;
    const actions = [], events = [];
    const model = scripted([...inputs.map(([name, args]) => toolReply([callTool(name, { botId: 'b1', ...args })])), textReply('完成')]);
    await runToolLoop({ messages: [{ role: 'user', content: '操作' }], callModel: model, approve: async () => { approvals++; return true; },
      context: { botId: 'b1', turnId: 'turn-1' }, onEvent: (e) => events.push(e),
      deps: {
        screenAct: async (botId, action, ctx) => { assert.strictEqual(botId, 'b1'); assert.strictEqual(ctx.turnId, 'turn-1'); assert.ok(ctx.signal instanceof AbortSignal); actions.push(action); return { ok: true }; },
        screenCapture: async (botId, ctx) => { captures++; assert.strictEqual(ctx.toolName, inputs[captures - 1][0]); return { ok: true, dataUrl: png }; }
      } });
    assert.strictEqual(approvals, 4); assert.strictEqual(captures, 4);
    assert.deepStrictEqual(actions.map((a) => a.type), ['click', 'type', 'key', 'scroll']);
    assert.ok(!JSON.stringify(events).includes('private-input'));
    assert.strictEqual(imageCount(model.seen.at(-1).messages), 2);
  });

  await check('屏幕：同批同屏相同或不同输入只执行一次，后续输入需先观察且不再授权', async () => {
    for (const next of [callTool('screen_click', { botId: 'b1', x: 10, y: 20 }),
      callTool('screen_type', { botId: 'b1', text: 'private-next-input' })]) {
      let approvals = 0, actions = 0;
      const events = [];
      const model = scripted([toolReply([callTool('screen_click', { botId: 'b1', x: 10, y: 20 }), next]), textReply('先看新画面')]);
      const res = await runToolLoop({ messages: [{ role: 'user', content: '点击一次后观察' }], callModel: model,
        approve: async () => { approvals++; return true; }, onEvent: event => events.push(event),
        deps: { screenAct: async () => { actions++; return { ok: true }; }, screenCapture: async () => ({ ok: true, dataUrl: png }) } });
      assert.strictEqual(actions, 1); assert.strictEqual(approvals, 1);
      assert.deepStrictEqual(res.calls.map(call => call.code), ['', 'OBSERVATION_REQUIRED']);
      assert.strictEqual(events.filter(event => event.type === 'approval').length, 1);
      assert.strictEqual(events.filter(event => event.type === 'result').at(-1).code, 'OBSERVATION_REQUIRED');
      assert.ok(model.seen[1].messages.filter(message => message.role === 'tool').at(-1).content.includes('OBSERVATION_REQUIRED'));
      assert.strictEqual(imageCount(model.seen[1].messages), 1);
      assert.ok(!JSON.stringify(events).includes('private-next-input'));
    }
  });

  await check('屏幕：同批只读截图不解除输入屏障，不同屏幕仍可独立输入', async () => {
    const actions = [], approvals = [];
    const model = scripted([toolReply([
      callTool('screen_click', { botId: 'b1', x: 10, y: 20 }),
      callTool('screen_capture', { botId: 'b1' }),
      callTool('screen_scroll', { botId: 'b1', dy: 100 }),
      callTool('screen_key', { botId: 'b2', key: 'Tab' })
    ]), textReply('已观察两屏')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '操作两屏' }], callModel: model,
      approve: async request => { approvals.push(request.args.botId); return true; },
      deps: { screenAct: async (botId, action) => { actions.push([botId, action.type]); return { ok: true }; },
        screenCapture: async botId => ({ ok: true, botId, dataUrl: png }) } });
    assert.deepStrictEqual(actions, [['b1', 'click'], ['b2', 'key']]);
    assert.deepStrictEqual(approvals, ['b1', 'b2']);
    assert.deepStrictEqual(res.calls.map(call => call.code), ['', '', 'OBSERVATION_REQUIRED', '']);
    assert.strictEqual(imageCount(model.seen[1].messages), 2);
  });

  await check('屏幕：模型收到上一动作新截图后，下一回复允许同屏继续输入', async () => {
    let actions = 0, approvals = 0;
    const model = scripted([
      toolReply([callTool('screen_click', { botId: 'b1', x: 10, y: 20 }), callTool('screen_key', { botId: 'b1', key: 'Enter' })]),
      toolReply([callTool('screen_key', { botId: 'b1', key: 'Tab' })]), textReply('完成')
    ]);
    const callModel = async request => {
      if (model.seen.length === 1) { assert.strictEqual(actions, 1); assert.strictEqual(imageCount(request.messages), 1); }
      return model(request);
    };
    const res = await runToolLoop({ messages: [{ role: 'user', content: '观察后继续' }], callModel,
      approve: async () => { approvals++; return true; },
      deps: { screenAct: async () => { actions++; return { ok: true }; }, screenCapture: async () => ({ ok: true, dataUrl: png }) } });
    assert.strictEqual(actions, 2); assert.strictEqual(approvals, 2);
    assert.deepStrictEqual(res.calls.map(call => call.code), ['', 'OBSERVATION_REQUIRED', '']);
    assert.strictEqual(res.stop, 'done');
  });

  await check('屏幕：无效或拒绝的输入不消耗本批屏障，批准后的有效输入才消耗', async () => {
    let actions = 0, approvals = 0;
    const model = scripted([toolReply([
      callTool('screen_click', { botId: 'b1', x: 1.5, y: 20 }),
      callTool('screen_key', { botId: 'b1', key: 'Enter' }),
      callTool('screen_click', { botId: 'b1', x: 10, y: 20 }),
      callTool('screen_scroll', { botId: 'b1', dy: 100 })
    ]), textReply('已停止继续输入')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '操作' }], callModel: model, maxErrors: 10,
      approve: async request => { approvals++; return request.name !== 'screen_key'; },
      deps: { screenAct: async () => { actions++; return { ok: true }; }, screenCapture: async () => ({ ok: true, dataUrl: png }) } });
    assert.strictEqual(actions, 1); assert.strictEqual(approvals, 2);
    assert.deepStrictEqual(res.calls.map(call => call.code), ['BAD_ARGS', 'DENIED', '', 'OBSERVATION_REQUIRED']);
  });

  await check('屏幕：非法坐标、按键、过长输入和滚动量在授权前拒绝', async () => {
    let calls = 0, asks = 0;
    const requests = [
      ['screen_click', { x: 1.5, y: 1 }], ['screen_click', { x: 0, y: 820 }],
      ['screen_key', { key: 'Meta' }], ['screen_type', { text: 'x'.repeat(2001) }], ['screen_scroll', { dy: 2001 }]
    ];
    const model = scripted([toolReply(requests.map(([name, args]) => callTool(name, { botId: 'b1', ...args }))), textReply('参数错误')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: 'x' }], callModel: model, maxErrors: 10,
      approve: async () => { asks++; return true; }, deps: { screenAct: async () => { calls++; } } });
    assert.strictEqual(asks, 0); assert.strictEqual(calls, 0);
    assert.ok(res.calls.every((c) => c.code === 'BAD_ARGS'));
  });

  await check('权限：只开放屏幕工具时，模型无法调用隐藏管理工具', async () => {
    let removed = 0, asked = 0;
    const model = scripted([toolReply([callTool('bots_remove', { botId: 'b2' })]), textReply('不能操作')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: 'x' }], callModel: model, allowedTools: ['screen_capture'],
      approve: async () => { asked++; return true; }, deps: { removeBot: async () => { removed++; } } });
    assert.deepStrictEqual(model.seen[0].tools.map((t) => t.function.name), ['screen_capture']);
    assert.strictEqual(removed, 0); assert.strictEqual(asked, 0); assert.strictEqual(res.calls[0].code, 'TOOL_NOT_ALLOWED');
  });

  await check('闸门：JSON键顺序、空白与工具别名变化不能绕过第三次拦截', async () => {
    let reads = 0;
    const model = scripted([
      toolReply([callTool('files_read', '{"botId":"b1","name":"x"}')]),
      toolReply([callTool('files.read', '{ "name": "x", "botId": "b1" }')]),
      toolReply([callTool('files_read', { botId: 'b1', name: 'x' })])
    ]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: 'x' }], callModel: model, deps: { readFile: async () => { reads++; return 'ok'; } } });
    assert.strictEqual(reads, 2); assert.strictEqual(res.stop, 'loop'); assert.strictEqual(res.steps, 3);
  });

  await check('文件：二进制扩展名拒绝文本读取；files_present 走呈现依赖且不返回内容', async () => {
    const model = scripted([
      toolReply([callTool('files_read', { botId: 'b1', name: '图片.png' })]),
      toolReply([callTool('files_present', { botId: 'b1', name: '报告.md' })]),
      textReply('已呈现')
    ]);
    let presented = null;
    const res = await runToolLoop({ messages: [{ role: 'user', content: 'x' }], callModel: model, maxErrors: 10,
      deps: { readFile: async () => { throw new Error('不应读到二进制'); }, presentFile: async (botId, name) => { presented = { botId, name }; return { ok: true, name }; } } });
    assert.strictEqual(res.calls[0].code, 'BAD_ARGS');
    assert.strictEqual(res.calls[1].ok, true);
    assert.deepStrictEqual(presented, { botId: 'b1', name: '报告.md' });
  });

  await check('拒绝：穿插只读调用后，相同副作用也不能再次询问或执行', async () => {
    let asked = 0, removed = 0;
    const model = scripted([
      toolReply([callTool('bots_remove', { botId: 'b2' })]), toolReply([callTool('primary_get', {})]),
      toolReply([callTool('bots.remove', '{ "botId": "b2" }')]), textReply('停止')
    ]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '删' }], callModel: model,
      approve: async () => { asked++; return false; }, deps: { getPrimary: async () => 'b1', removeBot: async () => { removed++; } } });
    assert.strictEqual(asked, 1); assert.strictEqual(removed, 0); assert.strictEqual(res.calls[2].code, 'ALREADY_DENIED');
  });

  await check('取消：正在等待不合作审批也能及时结束，绝不启动工具', async () => {
    const ctrl = new AbortController(); let ran = 0, approvalSignal;
    const timer = setTimeout(() => ctrl.abort(), 15);
    try {
      await assert.rejects(runToolLoop({ messages: [{ role: 'user', content: '删' }], signal: ctrl.signal,
        callModel: scripted([toolReply([callTool('bots_remove', { botId: 'b2' })])]),
        approve: async (req) => { approvalSignal = req.signal; return new Promise(() => {}); }, deps: { removeBot: async () => { ran++; } } }), { code: 'ABORTED' });
      assert.strictEqual(ran, 0); assert.strictEqual(approvalSignal.aborted, true);
    } finally { clearTimeout(timer); }
  });

  await check('取消：不合作模型等待也能结束，并向模型通道传abort', async () => {
    const ctrl = new AbortController(); let modelSignal;
    const timer = setTimeout(() => ctrl.abort(), 15);
    try {
      await assert.rejects(runToolLoop({ messages: [{ role: 'user', content: 'x' }], signal: ctrl.signal,
        callModel: async (req) => { modelSignal = req.signal; return new Promise(() => {}); } }), { code: 'ABORTED' });
      assert.strictEqual(modelSignal.aborted, true);
    } finally { clearTimeout(timer); }
  });

  await check('取消：在途工具收到取消信号，后续模型与操作不再执行', async () => {
    const ctrl = new AbortController(); let toolSignal;
    const model = scripted([toolReply([callTool('screen_capture', { botId: 'b1' })]), textReply('不应发生')]);
    const timer = setTimeout(() => ctrl.abort(), 15);
    try {
      await assert.rejects(runToolLoop({ messages: [{ role: 'user', content: '看' }], signal: ctrl.signal, callModel: model,
        deps: { screenCapture: async (id, ctx) => { toolSignal = ctx.signal; return new Promise(() => {}); } } }), { code: 'ABORTED' });
      assert.strictEqual(toolSignal.aborted, true); assert.strictEqual(model.seen.length, 1);
    } finally { clearTimeout(timer); }
  });

  await check('超时：底层忽略abort时终止整轮，不重发副作用或伪称已停止', async () => {
    let calls = 0, late = false, toolSignal;
    const model = scripted([toolReply([callTool('files_write', { botId: 'b1', name: 'a.txt', content: 'a' })]), textReply('不应继续')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '写' }], callModel: model, approve: async () => true, toolTimeoutMs: 10,
      deps: { writeFile: async (req, ctx) => { calls++; toolSignal = ctx.signal; await new Promise((r) => setTimeout(r, 35)); late = true; return { ok: true }; } } });
    assert.strictEqual(res.stop, 'tool-timeout'); assert.strictEqual(calls, 1); assert.strictEqual(model.seen.length, 1); assert.strictEqual(toolSignal.aborted, true);
    assert.ok(res.messages.at(-1).content.includes('未确认底层动作已停止'));
    await new Promise((r) => setTimeout(r, 40)); assert.strictEqual(late, true);
  });

  await check('计费：累计各轮usage，事件可记账且审批有明确决定', async () => {
    const events = [];
    const first = toolReply([callTool('bots_create', { name: '助手' })]); first.usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
    const last = textReply('完成'); last.usage = { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 };
    const res = await runToolLoop({ messages: [{ role: 'user', content: '建' }], callModel: scripted([first, last]), deps: makeDeps([]), approve: async () => true, onEvent: (e) => events.push(e) });
    const { accounting, ...counts } = res.usage;
    assert.deepStrictEqual(counts, { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 });
    assert.strictEqual(accounting.rounds, 2);
    assert.strictEqual(accounting.cache.hit.value, null);
    assert.strictEqual(accounting.cache.hit.missing, 2);
    assert.strictEqual(accounting.cost.known, 0);
    assert.strictEqual(accounting.cost.missing, 2);
    assert.strictEqual(events.find((e) => e.type === 'approval').ok, true);
    assert.deepStrictEqual(events.filter((e) => e.type === 'usage').at(-1).usage, res.usage);
  });

  await check('接管交还：beforeModel追加观察在后续轮次保留，等待可被取消', async () => {
    let hooks = 0;
    const model = scripted([toolReply([callTool('bots_list', {})]), textReply('完成')]);
    await runToolLoop({ messages: [{ role: 'user', content: 'x' }], callModel: model, deps: makeDeps([]),
      beforeModel: async ({ messages, signal }) => { hooks++; assert.ok(signal instanceof AbortSignal); if (hooks === 1) messages.push({ role: 'user', content: [{ type: 'image_url', image_url: { url: png } }] }); } });
    assert.strictEqual(hooks, 2); assert.strictEqual(imageCount(model.seen[1].messages), 1);
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 15);
    try { await assert.rejects(runToolLoop({ messages: [{ role: 'user', content: 'x' }], signal: ctrl.signal, beforeModel: () => new Promise(() => {}), callModel: model }), { code: 'ABORTED' }); }
    finally { clearTimeout(timer); }
  });

  await check('依赖：失败对象保留错误码，不把接管拒绝误报为成功', async () => {
    const events = [];
    const res = await runToolLoop({ messages: [{ role: 'user', content: '看' }],
      callModel: scripted([toolReply([callTool('screen_capture', { botId: 'b1' })]), textReply('等待交还')]),
      deps: { screenCapture: async () => ({ ok: false, code: 'SCREEN_TAKEN_OVER', message: '人工已接管' }) }, onEvent: (e) => events.push(e) });
    assert.strictEqual(res.calls[0].ok, false); assert.strictEqual(events.find((e) => e.type === 'result').code, 'SCREEN_TAKEN_OVER');
  });

  await check('调度：探测执行器、新建绑定、派单并等待结论使用同一取消上下文', async () => {
    let created, dispatched, waited;
    const requests = [callTool('agents_list', {}), callTool('bots_create', { name: '执行助手', agentId: 'codex', transport: 'cli' }),
      callTool('tasks_dispatch', { botId: 'new', title: '验证', instruction: '完成一项验证', agentId: 'codex' }), callTool('tasks_wait', { taskId: 't1', timeoutMs: 123 })];
    const res = await runToolLoop({ messages: [{ role: 'user', content: '安排工作' }], callModel: scripted([toolReply(requests), textReply('结论已返回')]), approve: async () => true,
      deps: { listAgents: async () => [{ id: 'codex', installed: true }], createBot: async (patch, ctx) => { created = patch; assert.ok(ctx.signal); return { id: 'new' }; },
        dispatch: async (req, ctx) => { dispatched = req; assert.ok(ctx.signal); return { id: 't1' }; }, waitTask: async (id, ms, ctx) => { waited = [id, ms]; assert.ok(ctx.signal); return { id, status: 'done', output: '已验证' }; } } });
    assert.strictEqual(created.agentId, 'codex'); assert.strictEqual(created.transport, 'cli'); assert.strictEqual(dispatched.agentId, 'codex'); assert.deepStrictEqual(waited, ['t1', 123]); assert.strictEqual(res.stop, 'done');
  });

  await check('任务结果：publicTask的空error字段不会让派单或等结果误判失败', async () => {
    const events = [];
    const model = scripted([
      toolReply([callTool('tasks_dispatch', { botId: 'b1', title: '验证', instruction: '完成一项验证' })]),
      toolReply([callTool('tasks_wait', { taskId: 't1', timeoutMs: 100 })]), textReply('结论已返回')
    ]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '派单并读结果' }], callModel: model, approve: async () => true,
      deps: { dispatch: async () => ({ id: 't1', status: 'running', error: '' }),
        waitTask: async () => ({ id: 't1', status: 'done', error: '', conclusion: '已经验证' }) }, onEvent: (e) => events.push(e) });
    assert.strictEqual(res.stop, 'done');
    assert.deepStrictEqual(res.calls.map((c) => c.ok), [true, true]);
    const toolResult = JSON.parse(model.seen[1].messages.find((m) => m.role === 'tool').content);
    assert.strictEqual(toolResult.ok, true); assert.strictEqual(toolResult.data.status, 'running');
    assert.ok(model.seen[2].messages.some((m) => m.role === 'tool' && m.content.includes('已经验证')));
    assert.ok(events.filter((e) => e.type === 'result').every((e) => e.ok));
  });

  await check('任务结果：显式查询失败、错任务和畸形error仍判失败，不放宽其他工具', async () => {
    for (const payload of [{ id: 't1', status: 'failed', ok: false, error: '查询通道出错' },
      { id: 't1', status: 'running', error: '查询未成功' }, { id: 'other', status: 'failed', error: '别的任务失败' },
      { id: 'other', status: 'done', error: '' }, { id: 't1', status: 'unknown', error: '畸形状态' },
      { id: 't1', status: 'failed', error: { message: '畸形错误对象' } }]) {
      const model = scripted([toolReply([callTool('tasks_wait', { taskId: 't1' })]), textReply('任务失败')]);
      const res = await runToolLoop({ messages: [{ role: 'user', content: '读结果' }], callModel: model, deps: { waitTask: async () => payload } });
      assert.strictEqual(res.calls[0].ok, false);
      const result = JSON.parse(model.seen[1].messages.find((m) => m.role === 'tool').content);
      assert.strictEqual(result.ok, false);
      if (typeof payload.error === 'string' && payload.error) assert.ok(result.error.includes(payload.error));
    }
    const model = scripted([toolReply([callTool('files_read', { botId: 'b1', name: 'missing.txt' })]), textReply('读取失败')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '读文件' }], callModel: model,
      deps: { readFile: async () => ({ id: 't1', status: 'failed', error: '文件读取失败' }) } });
    assert.strictEqual(res.calls[0].ok, false);
  });

  await check('任务结果：失败取消中断是成功查询，完整回灌身份状态与原因且不消耗错误预算', async () => {
    const states = ['failed', 'canceled', 'interrupted'];
    const tasks = states.map((status, index) => ({ id: 't' + index, botId: 'worker_' + index, status,
      error: '执行状态原因_' + status, errorCode: 'BROWSER_TASK_INCOMPLETE', completionStatus: 'unmet',
      conclusion: '没有重复执行_' + status }));
    const events = [], model = scripted([
      toolReply(tasks.map(task => callTool('tasks_wait', { taskId: task.id }))), textReply('一项失败、一项取消、一项中断，均未重跑。')
    ]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '读回三份结果，不要重新派单' }], callModel: model,
      maxErrors: 1, deps: { waitTask: async id => tasks.find(task => task.id === id) }, onEvent: event => events.push(event) });
    assert.strictEqual(res.stop, 'done'); assert.deepStrictEqual(res.calls.map(call => call.ok), [true, true, true]);
    const feedback = model.seen[1].messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
    assert.strictEqual(feedback.length, 3);
    feedback.forEach((value, index) => { assert.strictEqual(value.ok, true); assert.deepStrictEqual(value.data, tasks[index]); });
    assert.ok(events.filter(event => event.type === 'result').every(event => event.ok === true));
    assert.strictEqual(model.seen.length, 2);
  });

  await check('任务结果：长任务书不遮掉主脑收到的完成状态和结论，也不改变持久任务', async () => {
    const { newTask } = require('../src/tasks');
    const { DesktopTools } = require('../src/desktop-tools');
    const task = newTask({ id: 'task_long', botId: 'worker', instruction: 'x'.repeat(6000) });
    Object.assign(task, { status: 'done', output: 'RESULT_MARKER_CONFIRMED', completionStatus: 'confirmed' });
    const desktop = new DesktopTools({ board: { get: id => id === task.id ? task : null } });
    const model = scripted([toolReply([callTool('tasks_wait', { taskId: task.id, timeoutMs: 1 })]), textReply('已经读回结论')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '读回已派任务的真实结论' }], allowedTools: ['tasks_wait'],
      callModel: model, deps: { waitTask: (id, ms, ctx) => desktop.waitTask(id, ms, ctx.signal) } });
    const content = model.seen[1].messages.find(message => message.role === 'tool').content;
    const feedback = JSON.parse(content);
    assert.strictEqual(res.calls[0].ok, true); assert(content.length <= LIMITS.maxResultChars);
    assert.strictEqual(feedback.data.id, task.id); assert.strictEqual(feedback.data.botId, 'worker');
    assert.strictEqual(feedback.data.status, 'done'); assert.strictEqual(feedback.data.completionStatus, 'confirmed');
    assert.strictEqual(feedback.data.conclusion, 'RESULT_MARKER_CONFIRMED');
    for (const key of ['instruction', 'cwd', 'attach']) assert(!Object.hasOwn(feedback.data, key));
    assert.strictEqual(task.instruction, 'x'.repeat(6000)); assert.strictEqual(task.output, 'RESULT_MARKER_CONFIRMED');
  });

  await check('任务结果：转义和脱敏后仍是有限JSON，并保留未确认结果与取消状态', async () => {
    const secret = 'ABCD';
    const text = ('"\\\n\t\u0001' + secret).repeat(3000);
    const payload = { id: 'task_escaped', botId: 'worker', status: 'interrupted', completionStatus: 'unknown',
      errorCode: 'DELIVERY_UNCERTAIN', error: '原因' + text, resultPending: true, resultError: '结果未核实' + text,
      remoteCancelPending: true, remoteSubmission: 'unknown', remoteTaskId: 'remote_task', conclusion: '结果片段' + text,
      instruction: 'NEVER_REPEAT_THE_TASK_BOOK'.repeat(300) };
    const model = scripted([toolReply([callTool('channels_bind', { botId: 'b1', token: secret })]),
      toolReply([callTool('tasks_wait', { taskId: payload.id })]), textReply('结果与取消均待确认')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '只核查原任务，不重发' }], callModel: model,
      approve: async () => true, deps: { bindChannel: async () => ({ ok: true }), waitTask: async () => payload } });
    const content = model.seen[2].messages.filter(message => message.role === 'tool').at(-1).content;
    const feedback = JSON.parse(content), data = feedback.data;
    assert(res.calls.every(call => call.ok)); assert(content.length <= LIMITS.maxResultChars);
    assert.strictEqual(data.id, payload.id); assert.strictEqual(data.status, 'interrupted');
    assert.strictEqual(data.completionStatus, 'unknown'); assert.strictEqual(data.resultPending, true);
    assert.strictEqual(data.remoteCancelPending, true); assert.strictEqual(data.remoteSubmission, 'unknown');
    assert.strictEqual(data.errorCode, 'DELIVERY_UNCERTAIN'); assert(data.error.startsWith('原因'));
    assert(data.conclusion.startsWith('结果片段'));
    assert.strictEqual(data.resultTruncated, true); assert(!content.includes(secret));
    assert(!content.includes('NEVER_REPEAT_THE_TASK_BOOK')); assert.strictEqual(payload.conclusion, '结果片段' + text);
  });

  await check('任务结果：共享policy只返回稀疏快照，待执行与未知交付不被升级成成功', async () => {
    const { createToolPolicy } = require('../src/tools');
    for (const status of ['queued', 'running', 'done']) {
      const task = { id: 'task_' + status, botId: 'worker', status, completionStatus: 'unknown',
        resultPending: true, remoteSubmission: 'unknown', remoteCancelPending: true,
        conclusion: '待核实的结果', instruction: 'TASK_BOOK'.repeat(1000), cwd: '/private/work', attach: ['private/file'],
        hostId: 'host_a', instanceId: 'task_' + status, transport: 'node', mode: 'browser' };
      const policy = createToolPolicy({ callModel: async () => textReply('fixture'), allowedTools: ['tasks_wait'],
        deps: { waitTask: async () => task } });
      const [request] = policy.acceptReply(toolReply([callTool('tasks_wait', { taskId: task.id })]));
      const { outcome, content } = await policy.executeCall(request);
      assert.strictEqual(outcome.ok, true); assert.strictEqual(outcome.data.status, status);
      assert.strictEqual(outcome.data.completionStatus, 'unknown'); assert.strictEqual(outcome.data.resultPending, true);
      assert.strictEqual(outcome.data.remoteCancelPending, true); assert.strictEqual(outcome.data.remoteSubmission, 'unknown');
      assert.strictEqual(outcome.data.hostId, 'host_a'); assert.strictEqual(outcome.data.conclusion, '待核实的结果');
      assert.notStrictEqual(outcome.data, task);
      for (const key of ['instruction', 'cwd', 'attach']) assert(!Object.hasOwn(outcome.data, key));
      assert.deepStrictEqual(JSON.parse(content).data, outcome.data); assert(content.length <= LIMITS.maxResultChars);
      assert.strictEqual(task.instruction, 'TASK_BOOK'.repeat(1000));
    }
  });

  await check('任务结果：先隐藏完整凭据再截字段，模型审计和policy均不泄露敏感前缀', async () => {
    const { createToolPolicy } = require('../src/tools');
    const secret = 'sk-private-' + 'X'.repeat(90);
    for (const [field, prefixLength] of [['conclusion', 1750], ['error', 650], ['resultError', 350]]) {
      const payload = { id: 'task_secret_' + field, botId: 'worker', status: field === 'error' ? 'failed' : 'done',
        completionStatus: field === 'conclusion' ? 'confirmed' : 'unknown', resultPending: field === 'resultError',
        [field]: 'x'.repeat(prefixLength) + secret };
      const events = [];
      const deps = { bindChannel: async () => ({ ok: true }), waitTask: async () => payload };
      const bind = callTool('channels_bind', { botId: 'b1', token: secret });
      const wait = callTool('tasks_wait', { taskId: payload.id });
      const model = scripted([toolReply([bind]), toolReply([wait]), textReply('按真实结果汇总')]);
      const result = await runToolLoop({ messages: [{ role: 'user', content: '读取任务' }], callModel: model,
        approve: async () => true, deps, onEvent: event => events.push(event) });
      const content = model.seen[2].messages.filter(message => message.role === 'tool').at(-1).content;
      const feedback = JSON.parse(content);
      assert(result.calls.every(call => call.ok)); assert(content.length <= LIMITS.maxResultChars);
      assert.strictEqual(feedback.data.status, payload.status); assert.strictEqual(feedback.data.completionStatus, payload.completionStatus);
      assert(!content.includes('sk-private-'), field + ' feedback leaked the secret prefix');
      assert(!JSON.stringify(events).includes('sk-private-'), field + ' audit leaked the secret prefix');
      assert(!JSON.stringify(result.calls).includes('sk-private-'));
      const policy = createToolPolicy({ callModel: async () => textReply('fixture'), approve: async () => true, deps });
      const [bindRequest] = policy.acceptReply(toolReply([bind]));
      await policy.executeCall(bindRequest); policy.finishBatch();
      const [waitRequest] = policy.acceptReply(toolReply([wait]));
      const queried = await policy.executeCall(waitRequest);
      assert.strictEqual(queried.outcome.ok, true);
      assert(!JSON.stringify(queried.outcome.data).includes('sk-private-'), field + ' policy leaked the secret prefix');
      assert(!queried.content.includes('sk-private-'));
      assert.strictEqual(payload[field], 'x'.repeat(prefixLength) + secret);
    }
  });

  await check('审计：依赖错误回显凭据时，事件、调用记录和工具反馈仍脱敏', async () => {
    const secret = '123456:private-bot-token';
    const events = [];
    const model = scripted([toolReply([callTool('channels_bind', { botId: 'b1', token: secret })]), textReply('没有绑定')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '绑定' }], callModel: model, approve: async () => true,
      deps: { bindChannel: async () => { throw new Error('server rejected ' + secret); } }, onEvent: (e) => events.push(e) });
    assert.ok(!JSON.stringify(events).includes(secret)); assert.ok(!JSON.stringify(res.calls).includes(secret));
    assert.ok(!model.seen[1].messages.find((m) => m.role === 'tool').content.includes(secret));
  });

  await check('观察失败：动作已发出后截图被接管，明确记录actionApplied而不重试', async () => {
    let applied = 0;
    const events = [];
    const model = scripted([toolReply([callTool('screen_click', { botId: 'b1', x: 20, y: 30 })]), textReply('等待重新观察')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '点击' }], callModel: model, approve: async () => true,
      deps: { screenAct: async () => { applied++; return { ok: true }; }, screenCapture: async () => ({ ok: false, code: 'SCREEN_TAKEN_OVER', message: '人工接管' }) }, onEvent: (e) => events.push(e) });
    assert.strictEqual(applied, 1); assert.strictEqual(res.calls[0].ok, false); assert.strictEqual(res.calls[0].actionApplied, true);
    assert.strictEqual(events.find((e) => e.type === 'result').actionApplied, true);
    assert.ok(model.seen[1].messages.find((m) => m.role === 'tool').content.includes('动作已发出'));
  });

  await check('观察失败：跨轮输入在授权前拦截，只有本屏有效新图解除限制', async () => {
    let actions = 0, approvals = 0, captures = 0;
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzFUAAAAASUVORK5CYII=';
    const model = scripted([
      toolReply([callTool('screen_click', { botId: 'b1', x: 10, y: 20 })]),
      toolReply([callTool('screen_click', { botId: 'b1', x: 11, y: 20 }), callTool('screen_capture', { botId: 'b2' })]),
      toolReply([callTool('screen_click', { botId: 'b1', x: 12, y: 20 }), callTool('screen_capture', { botId: 'b1' })]),
      toolReply([callTool('screen_click', { botId: 'b1', x: 13, y: 20 })]), textReply('根据新观察继续')
    ]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '点击后观察' }], callModel: model,
      approve: async () => { approvals++; return true; }, deps: {
        screenAct: async () => { actions++; return { ok: true }; },
        screenCapture: async id => id === 'b1' && ++captures === 1 ? { ok: false, code: 'EMPTY_SCREEN', message: '没有新画面' } : { ok: true, dataUrl: png }
      } });
    assert.strictEqual(actions, 2); assert.strictEqual(approvals, 2);
    assert.deepStrictEqual(res.calls.map(c => c.code), ['EMPTY_SCREEN', 'SCREEN_NEEDS_OBSERVATION', '', 'SCREEN_NEEDS_OBSERVATION', '', '']);
    const receipt = JSON.parse(model.seen[1].messages.find(m => m.role === 'tool').content);
    assert.strictEqual(receipt.actionApplied, true); assert.strictEqual(receipt.requiresObservation, true);
    assert.strictEqual(receipt.code, 'EMPTY_SCREEN');
  });

  await check('观察失败：坏图与缺图保留动作已发出证据，不允许下一轮盲操作', async () => {
    for (const image of [{ dataUrl: 'data:image/png;base64,AAAA' }, {}]) {
      let actions = 0, approvals = 0;
      const events = [];
      const model = scripted([toolReply([callTool('screen_key', { botId: 'b1', key: 'Enter' })]),
        toolReply([callTool('screen_key', { botId: 'b1', key: 'Tab' })]), textReply('等待新画面')]);
      const res = await runToolLoop({ messages: [{ role: 'user', content: '操作' }], callModel: model,
        approve: async () => { approvals++; return true; }, onEvent: e => events.push(e),
        deps: { screenAct: async () => { actions++; return { ok: true }; }, screenCapture: async () => ({ ok: true, ...image }) } });
      assert.strictEqual(actions, 1); assert.strictEqual(approvals, 1);
      assert.strictEqual(res.calls[0].actionApplied, true); assert.strictEqual(res.calls[1].code, 'SCREEN_NEEDS_OBSERVATION');
      assert.strictEqual(events.find(e => e.type === 'result').requiresObservation, true);
      assert.strictEqual(JSON.parse(model.seen[1].messages.find(m => m.role === 'tool').content).actionApplied, true);
    }
  });

  await check('观察失败：执行器抛出的部分输入错误保留副作用证据', async () => {
    let approvals = 0;
    const model = scripted([toolReply([callTool('screen_click', { botId: 'b1', x: 10, y: 20 })]),
      toolReply([callTool('screen_click', { botId: 'b1', x: 11, y: 20 })]), textReply('核查已发出动作')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '操作' }], callModel: model,
      approve: async () => { approvals++; return true; }, deps: { screenAct: async () => { throw Object.assign(new Error('输入已部分发送'), { code: 'SCREEN_ERROR', actionApplied: true }); } } });
    assert.strictEqual(approvals, 1); assert.strictEqual(res.calls[0].actionApplied, true);
    assert.strictEqual(res.calls[1].code, 'SCREEN_NEEDS_OBSERVATION');
    assert.strictEqual(JSON.parse(model.seen[1].messages.find(m => m.role === 'tool').content).requiresObservation, true);
  });

  await check('观察取消：已确认发出的动作在取消记录中仍可追溯', async () => {
    const ctrl = new AbortController(), events = [];
    let actions = 0;
    const model = scripted([toolReply([callTool('screen_click', { botId: 'b1', x: 10, y: 20 })])]);
    await assert.rejects(runToolLoop({ messages: [{ role: 'user', content: '点击' }], signal: ctrl.signal,
      callModel: model, approve: async () => true, onEvent: e => events.push(e), deps: {
        screenAct: async () => { actions++; return { ok: true, actionApplied: true }; },
        screenCapture: async () => { ctrl.abort(); return new Promise(() => {}); }
      } }), e => e.code === 'ABORTED');
    assert.strictEqual(actions, 1); assert.strictEqual(model.seen.length, 1);
    const event = events.find(e => e.type === 'result');
    assert.strictEqual(event.actionApplied, true); assert.strictEqual(event.requiresObservation, true);
    assert.strictEqual(event.code, 'ABORTED');
  });

  await check('输入超时：同步发送标记先于超时边界，未返回的输入也保留证据', async () => {
    let actions = 0;
    const events = [];
    const res = await runToolLoop({ messages: [{ role: 'user', content: '输入' }], toolTimeoutMs: 10,
      callModel: scripted([toolReply([callTool('screen_type', { botId: 'b1', text: 'owned-fixture-input' })])]),
      approve: async () => true, onEvent: e => events.push(e), deps: {
        screenAct: async (_id, _action, ctx) => { actions++; ctx.actionState.actionApplied = true; return new Promise(() => {}); }
      } });
    assert.strictEqual(actions, 1); assert.strictEqual(res.stop, 'tool-timeout');
    assert.strictEqual(res.calls[0].actionApplied, true); assert.strictEqual(res.calls[0].code, 'TIMEOUT');
    assert.strictEqual(events.find(e => e.type === 'result').requiresObservation, true);
  });

  await check('闸门：单批过多调用在任何授权或副作用之前停止', async () => {
    let asked = 0, ran = 0;
    const requests = Array.from({ length: LIMITS.maxCallsPerStep + 1 }, () => callTool('bots_remove', { botId: 'b1' }));
    const res = await runToolLoop({ messages: [{ role: 'user', content: '执行' }], callModel: scripted([toolReply(requests)]),
      approve: async () => { asked++; return true; }, deps: { removeBot: async () => { ran++; } } });
    assert.strictEqual(res.stop, 'too-many-calls'); assert.strictEqual(asked, 0); assert.strictEqual(ran, 0);
  });

  await check('Thinking协议：工具轮次与最终轮次保留原推理字段，展示及审计均不包含它', async () => {
    const reasoning = '  protocol-only-reasoning\nBearer private-model-value\ndata:image/png;base64,YWJj  ';
    const finalReasoning = 'protocol-only-final-reasoning';
    const events = [];
    const firstReply = toolReply([callTool('bots_list', {})]);
    firstReply.message.reasoning_content = reasoning;
    const model = scripted([firstReply,
      { content: '', reasoning_content: '', tool_calls: [callTool('bots_get', { botId: 'b1' })] },
      { message: { content: '公开结论', reasoning_content: finalReasoning } }
    ]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '查看机器人' }], callModel: model, deps: makeDeps([]), onEvent: (event) => events.push(event) });
    const assistants = model.seen[2].messages.filter((message) => message.role === 'assistant');
    assert.strictEqual(assistants[0].reasoning_content, reasoning);
    assert.strictEqual(assistants[1].reasoning_content, '');
    assert.strictEqual(res.messages.at(-1).reasoning_content, finalReasoning);
    assert.strictEqual(res.text, '公开结论');
    const publicResult = JSON.stringify({ events, calls: res.calls, text: res.text });
    assert.ok(!publicResult.includes('reasoning_content'));
    assert.ok(!publicResult.includes('protocol-only-'));

    // DeepSeek also requires preceding non-tool assistant reasoning when tools
    // remain enabled. This history is deliberately kept in memory only.
    const next = scripted([textReply('后续结论')]);
    await runToolLoop({ messages: [...res.messages, { role: 'user', content: '继续' }], callModel: next, deps: makeDeps([]) });
    const previous = next.seen[0].messages.filter((message) => message.role === 'assistant');
    assert.deepStrictEqual(previous.map((message) => message.reasoning_content), [reasoning, '', finalReasoning]);
  });

  await check('Thinking协议：不凭空补推理字段，工具结果误带推理字段时仍脱敏', async () => {
    const events = [];
    const model = scripted([toolReply([callTool('bots_list', {})]), textReply('完成')]);
    const res = await runToolLoop({ messages: [{ role: 'user', content: '查看机器人' }], callModel: model,
      deps: { listBots: async () => ({ items: [], reasoning_content: 'private-tool-reasoning' }) }, onEvent: (event) => events.push(event) });
    assert.ok(res.messages.filter((message) => message.role === 'assistant').every((message) => !Object.hasOwn(message, 'reasoning_content')));
    assert.ok(!JSON.stringify(events).includes('private-tool-reasoning'));
    assert.ok(!model.seen[1].messages.find((message) => message.role === 'tool').content.includes('private-tool-reasoning'));
    assert.strictEqual(redact({ reasoning_content: 'private-tool-reasoning' }).reasoning_content, '[已隐藏]');
  });

  return results;
}

module.exports = { run };
