'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { build, buildBotGraph } = require('../src/delegation-graph');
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
  const iconBots = [{ id: 'hub', name: 'BotHub', avatar: 'orbit', color: '#5b8cff' },
    { id: 'research', name: 'ResearchBot', avatar: 'sprout', color: '#34d399' }];
  const dispatch = (extra = {}) => task({ dispatchSource: 'bot', delegatorBotId: 'hub', ...extra });
  check('图面仅有唯一实体头像节点，任务留在关系详情', () => {
    const graph = buildBotGraph({ bots: iconBots, tasks: [dispatch(), dispatch({ id: 'second' })] });
    assert.deepEqual(graph.nodes.map(n => n.id), ['bot:hub', 'bot:research']);
    assert.deepEqual(graph.nodes.map(n => [n.avatar, n.color]), [['orbit', '#5b8cff'], ['sprout', '#34d399']]);
    assert(graph.nodes.every(n => n.kind === 'bot'));
    assert.equal(graph.tasks.length, 2);
    assert(graph.tasks.every(t => t.sourceNodeId === 'bot:hub' && t.targetNodeId === 'bot:research'));
    assert.equal(graph.edges.length, 1);
    assert.deepEqual([graph.edges[0].source, graph.edges[0].target, graph.edges[0].taskCount], ['bot:hub', 'bot:research', 2]);
  });
  check('同方向委派合并并保留状态、活动与待保存数量', () => {
    const graph = buildBotGraph({ bots: iconBots, tasks: [dispatch(), dispatch({ id: 'active', status: 'running' }),
      dispatch({ id: 'pending', status: 'failed', resultPending: true })] });
    const edge = graph.edges[0];
    assert.equal(edge.activeTasks, 1); assert.equal(edge.pendingResults, 1);
    assert.deepEqual(edge.statusCounts, { running: 1, failed: 1, done: 1 });
    assert.equal(new Set(edge.taskIds).size, 3);
    assert.equal(graph.nodes[0].outgoingTaskCount, 3); assert.equal(graph.nodes[1].incomingTaskCount, 3);
  });
  check('分支、双向与环形委派保留真实方向', () => {
    const graph = buildBotGraph({ bots: [...iconBots, { id: 'writer', name: 'WriterBot' }], tasks: [dispatch(),
      dispatch({ id: 'branch', botId: 'writer' }), dispatch({ id: 'return', botId: 'hub', delegatorBotId: 'research' }),
      dispatch({ id: 'cycle', botId: 'hub', delegatorBotId: 'writer' })] });
    assert.deepEqual(new Set(graph.edges.map(e => e.source + '>' + e.target)),
      new Set(['bot:hub>bot:research', 'bot:hub>bot:writer', 'bot:research>bot:hub', 'bot:writer>bot:hub']));
    assert.equal(new Set(graph.nodes.map(n => n.id)).size, 3);
  });
  check('自委派只有一个Bot与一条自环，活动任务不重复计数', () => {
    const graph = buildBotGraph({ bots: iconBots, tasks: [dispatch({ botId: 'hub', status: 'running' })] });
    const node = graph.nodes.find(n => n.botId === 'hub'), edge = graph.edges[0];
    assert.equal(edge.source, edge.target); assert.equal(node.taskIds.length, 1);
    assert.equal(node.activeTasks, 1); assert.equal(node.incomingTaskCount, 1); assert.equal(node.outgoingTaskCount, 1);
  });
  check('人工与未知来源是中性入口，切主Bot不补造箭头', () => {
    const input = { bots: iconBots, primaryBotId: 'hub', tasks: [task({ dispatchSource: 'user' }), task({ id: 'old' })] };
    const graph = buildBotGraph(input);
    assert.deepEqual(new Set(graph.edges.map(e => e.source)), new Set(['source:user', 'source:unknown']));
    assert.equal(graph.edges.find(e => e.source === 'source:unknown').known, false);
    assert(graph.nodes.filter(n => n.kind !== 'bot').every(n => !n.avatar && n.color === null));
    assert.equal(graph.nodes.find(n => n.botId === 'hub').taskIds.length, 0);
    assert.deepEqual(buildBotGraph({ ...input, primaryBotId: 'research' }), graph);
  });
  check('历史Bot保留已证实身份但不编造头像，已知来源仍实线', () => {
    const graph = buildBotGraph({ bots: [], tasks: [dispatch({ delegatorBotName: '历史Hub' })] });
    assert(graph.nodes.every(n => n.missing && !n.avatar && n.color === null));
    assert.deepEqual(graph.nodes.map(n => n.label), ['历史Hub', '旧研究员']);
    assert.equal(graph.edges[0].known, true);
    assert.equal(graph.stats.totalBots, 2);
  });
  check('历史Bot先以ID占位后能补回已记录名称，不凭排序丢掉证据', () => {
    const graph = buildBotGraph({ tasks: [task({ id: 'new_target', botId: 'gone', botName: '', dispatchSource: 'user', createdAt: 3 }),
      dispatch({ id: 'new_source', delegatorBotId: 'gone', createdAt: 2 }),
      dispatch({ id: 'named_source', delegatorBotId: 'gone', delegatorBotName: '历史调度 Bot', createdAt: 1 })] });
    const gone = graph.nodes.find(n => n.botId === 'gone');
    assert.equal(gone.label, '历史调度 Bot'); assert.equal(gone.avatar, ''); assert.equal(gone.missing, true);
    assert.equal(graph.nodes.filter(n => n.botId === 'gone').length, 1);
  });
  check('旧父run与已记录来源聚合时保留混合证据，ActionLedger不成边', () => {
    const graph = buildBotGraph({ bots: iconBots, runs: [{ id: 'run_origin', botId: 'hub' }],
      tasks: [dispatch(), task({ id: 'legacy', parentRunId: 'run_origin', parentTaskId: 'action_parent' })] });
    assert.equal(graph.edges.length, 1); assert.equal(graph.edges[0].provenance, 'mixed');
    assert.deepEqual(graph.tasks.map(t => t.provenance), ['parent-run', 'recorded']);
    assert(!JSON.stringify(graph.nodes).includes('action_parent'));
  });
  check('空闲Bot保留头像而无连线，超量Bot与任务明确计数', () => {
    const manyBots = Array.from({ length: 140 }, (_, i) => ({ id: 'bot_' + i, name: 'Bot ' + i, avatar: 'pebble' }));
    const tasks = Array.from({ length: 62 }, (_, i) => dispatch({ id: 't_' + i, botId: 'bot_139', delegatorBotId: 'bot_138', createdAt: i }));
    const graph = buildBotGraph({ bots: manyBots, tasks });
    assert.equal(graph.tasks.length, 60); assert.equal(graph.stats.omittedTasks, 2);
    assert.equal(graph.nodes.length, 120); assert.equal(graph.stats.omittedBots, 20);
    assert(graph.nodes.some(n => n.botId === 'bot_139')); assert(graph.nodes.some(n => n.botId === 'bot_138'));
    assert.equal(graph.edges.length, 1); assert.equal(graph.edges[0].taskCount, 60);
    const idle = buildBotGraph({ bots: iconBots });
    assert.equal(idle.nodes.length, 2); assert.equal(idle.edges.length, 0);
    assert(idle.nodes.every(n => !n.taskIds.length && !n.activeTasks));
  });
  check('缺失目标独立于未知来源，不冒充当前Bot', () => {
    const graph = buildBotGraph({ bots: iconBots, tasks: [dispatch({ botId: '../bad' })] });
    assert.equal(graph.edges[0].target, 'target:unknown'); assert.equal(graph.edges[0].known, false);
    assert.equal(graph.nodes.find(n => n.id === 'target:unknown').kind, 'unknown');
  });
  check('实体投影不泄露配置或完整内容，不修改输入，浏览器可加载', () => {
    const input = { bots: [{ ...iconBots[0], apiKey: 'PRIVATE_KEY', persona: 'PRIVATE_PERSONA' }],
      tasks: [dispatch({ prompt: 'PRIVATE_PROMPT', instruction: 'PRIVATE_INSTRUCTION', output: 'PRIVATE_OUTPUT' })] };
    const before = JSON.stringify(input), graph = buildBotGraph(input);
    assert.equal(JSON.stringify(input), before);
    for (const secret of ['PRIVATE_KEY', 'PRIVATE_PERSONA', 'PRIVATE_PROMPT', 'PRIVATE_INSTRUCTION', 'PRIVATE_OUTPUT']) assert(!JSON.stringify(graph).includes(secret));
    const context = {}; vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/delegation-graph.js'), 'utf8'), context);
    assert.equal(JSON.stringify(context.OpenBotDelegationGraph.buildBotGraph(input)), JSON.stringify(graph));
  });
  return results;
}
module.exports = { run };
if (require.main === module) { const results = run(); console.log(results.join('\n')); if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1; }
