'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { build } = require('../src/delegation-graph');
const bots = [{ id: 'hub', name: 'BotHub' }, { id: 'research', name: 'ResearchBot' }];
const task = (extra = {}) => ({ id: 'task_one', botId: 'research', botName: '旧研究员', agentName: 'Pi',
  title: '整理资料', status: 'done', preview: '两项结果', createdAt: 100, ...extra });
const tasksIn = graph => graph.nodes.filter(node => node.kind === 'task');
const actorsIn = graph => graph.nodes.filter(node => node.kind === 'actor');

function run() {
  const results = [];
  function check(name, fn) {
    try { fn(); results.push('PASS | 委派关系图：' + name); }
    catch (e) { results.push('FAIL | 委派关系图：' + name + ' :: ' + e.stack); }
  }
  check('真实Bot委派保留来源、接收方与执行器，并聚合同一来源', () => {
    const graph = build({ bots, tasks: [task({ dispatchSource: 'bot', delegatorBotId: 'hub', delegatorBotName: '旧Hub' }),
      task({ id: 'task_two', dispatchSource: 'bot', delegatorBotId: 'hub', status: 'running' })] });
    assert.equal(actorsIn(graph).length, 1);
    assert.deepEqual([actorsIn(graph)[0].botId, actorsIn(graph)[0].label], ['hub', 'BotHub']);
    assert.equal(graph.edges.length, 2); assert(graph.edges.every(edge => edge.known));
    assert.equal(tasksIn(graph)[0].botName, 'ResearchBot'); assert.equal(tasksIn(graph)[0].agentName, 'Pi');
    assert.equal(graph.groups[0].taskIds.length, 2);
  });
  check('人工派单来源为你，不补造主Bot关系', () => {
    const graph = build({ bots, primaryBotId: 'hub', tasks: [task({ dispatchSource: 'user' })] });
    assert.equal(actorsIn(graph)[0].actorType, 'user'); assert.equal(actorsIn(graph)[0].label, '你');
    assert(!graph.nodes.some(node => node.botId === 'hub'));
  });
  check('历史缺失来源保持未知，即使目标等于当前主Bot', () => {
    const graph = build({ bots, primaryBotId: 'research', tasks: [task()] });
    assert.equal(actorsIn(graph)[0].actorType, 'unknown'); assert.equal(graph.edges[0].known, false);
    assert.equal(graph.stats.unknownSources, 1);
  });
  check('旧任务仅沿实际parentRunId恢复来源，父run缺失时退回未记录', () => {
    const t = task({ parentRunId: 'run_origin', parentTaskId: 'action_parent' });
    const graph = build({ bots, tasks: [t], runs: [{ id: 'run_origin', botId: 'hub' }] });
    assert.equal(actorsIn(graph)[0].botId, 'hub'); assert.equal(graph.edges[0].provenance, 'parent-run');
    assert.equal(actorsIn(build({ bots, tasks: [t], runs: [] }))[0].actorType, 'unknown');
  });
  check('显式来源快照不依赖审计保留窗口', () => {
    const graph = build({ bots: [], tasks: [task({ dispatchSource: 'bot', delegatorBotId: 'hub', delegatorBotName: '历史Hub', parentRunId: 'pruned' })] });
    assert.equal(actorsIn(graph)[0].label, '历史Hub'); assert.equal(actorsIn(graph)[0].missing, true);
    assert.equal(graph.edges[0].provenance, 'recorded');
  });
  check('已删接收Bot仍保留任务与旧名字，不复活Bot或改变输入', () => {
    const input = { bots: [], tasks: [task({ dispatchSource: 'user' })] }, before = JSON.stringify(input);
    const graph = build(input); assert.equal(tasksIn(graph)[0].botMissing, true);
    assert.equal(tasksIn(graph)[0].botName, '旧研究员'); assert.equal(JSON.stringify(input), before);
  });
  check('ActionLedger父任务不被当作CLI父任务，即使ID碰巧出现', () => {
    const graph = build({ bots, tasks: [task({ id: 'action_parent' }), task({ id: 'task_child', parentTaskId: 'action_parent' })] });
    const byId = new Map(graph.nodes.map(node => [node.id, node]));
    assert(graph.edges.every(edge => byId.get(edge.source).kind === 'actor' && byId.get(edge.target).kind === 'task'));
    assert.equal(graph.stats.unknownSources, 2);
  });
  check('矛盾父run与非法来源不冒充可信委派', () => {
    const runs = [{ id: 'run_a', botId: 'hub' }, { id: 'run_a', botId: 'research' }];
    const graph = build({ bots, runs, tasks: [task({ parentRunId: 'run_a' }),
      task({ id: 'bad_source', dispatchSource: 'bot', delegatorBotId: '../hub', parentRunId: 'valid' }),
      task({ id: 'mixed_source', dispatchSource: 'user', delegatorBotId: 'hub' })] });
    assert.equal(graph.stats.unknownSources, 3);
    assert(graph.edges.every(edge => !edge.known));
  });
  check('活动与待保存优先保留，截断范围有明确计数', () => {
    const tasks = Array.from({ length: 90 }, (_, i) => task({ id: 't_' + i, createdAt: i + 1 }));
    tasks.push(task({ id: 'active', status: 'running', createdAt: 0 }), task({ id: 'pending', resultPending: true, createdAt: 0 }));
    const graph = build({ bots, tasks, maxTasks: 3 });
    assert.deepEqual(tasksIn(graph).map(node => node.taskId), ['active', 'pending', 't_89']);
    assert.deepEqual(graph.stats, { totalTasks: 92, shownTasks: 3, omittedTasks: 89, unknownSources: 3, activeTasks: 1 });
    assert.equal(tasksIn(build({ tasks, maxTasks: -20 })).length, 1);
  });
  check('输出仅含显示字段，不携带完整指令、提示词、凭据与正文', () => {
    const graph = build({ bots: [{ id: 'research', name: 'ResearchBot', apiKey: 'PRIVATE_KEY', persona: 'PRIVATE_PERSONA' }],
      tasks: [task({ prompt: 'PRIVATE_PROMPT', instruction: 'PRIVATE_INSTRUCTION', output: 'PRIVATE_FULL_OUTPUT' })] });
    const value = JSON.stringify(graph);
    for (const secret of ['PRIVATE_KEY', 'PRIVATE_PERSONA', 'PRIVATE_PROMPT', 'PRIVATE_INSTRUCTION', 'PRIVATE_FULL_OUTPUT']) assert(!value.includes(secret));
    assert.equal(tasksIn(graph)[0].preview, '两项结果');
  });
  check('重复任务与异常输入有界处理，不修改输入或制造循环', () => {
    const tasks = [task(), task(), null, task({ id: '../bad' })], before = JSON.stringify(tasks);
    const graph = build({ tasks }); assert.equal(tasksIn(graph).length, 1); assert.equal(JSON.stringify(tasks), before);
    assert.deepEqual(build(null), { nodes: [], edges: [], groups: [], stats: { totalTasks: 0, shownTasks: 0, omittedTasks: 0, unknownSources: 0, activeTasks: 0 } });
  });
  check('同一纯模块可在真实browser global环境加载，无Node依赖', () => {
    const context = {}; vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/delegation-graph.js'), 'utf8'), context);
    const graph = context.OpenBotDelegationGraph.build({ tasks: [task({ dispatchSource: 'user' })] });
    assert.equal(graph.nodes.length, 2); assert.equal(graph.edges[0].known, true);
  });
  return results;
}
module.exports = { run };
if (require.main === module) { const results = run(); console.log(results.join('\n')); if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1; }
