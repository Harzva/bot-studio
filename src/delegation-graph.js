(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenBotDelegationGraph = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // A read-only projection of retained dispatches, not a second task store.
  // parentTaskId refers to the action ledger, never a TaskBoard parent.
  var STATUSES = ['queued', 'running', 'done', 'failed', 'canceled', 'interrupted'];
  function text(value, limit) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '';
  }
  function identifier(value) {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value) ? value : '';
  }
  function botIdentifier(value) {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value) &&
      ['__proto__', 'constructor', 'prototype'].indexOf(value) < 0 ? value : '';
  }
  function timestamp(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  }
  function source(task, runs) {
    if (task.dispatchSource === 'user' && !task.delegatorBotId && !task.delegatorBotName) {
      return { type: 'user', provenance: 'recorded', label: '你', botId: '' };
    }
    if (task.dispatchSource === 'bot' && botIdentifier(task.delegatorBotId)) {
      return { type: 'bot', provenance: 'recorded', botId: task.delegatorBotId,
        label: text(task.delegatorBotName, 80) };
    }
    // Only genuinely old records may use the retained parent run as evidence.
    // An invalid explicit source is not converted into a different claim.
    if (task.dispatchSource == null || task.dispatchSource === '') {
      var run = runs.get(identifier(task.parentRunId));
      if (run && run.botId) return { type: 'bot', provenance: 'parent-run', botId: run.botId, label: run.label };
    }
    return { type: 'unknown', provenance: 'unrecorded', label: '来源未记录', botId: '' };
  }
  function priority(task) {
    if (task.status === 'queued' || task.status === 'running') return 0;
    return task.resultPending === true ? 1 : 2;
  }

  function build(input) {
    var data = input || {}, bots = new Map(), runs = new Map(), tasks = new Map();
    (Array.isArray(data.bots) ? data.bots : []).forEach(function (bot) {
      if (bot && botIdentifier(bot.id)) bots.set(bot.id, { label: text(bot.name, 80) || bot.id });
    });
    (Array.isArray(data.runs) ? data.runs : []).forEach(function (run) {
      if (!run || !identifier(run.id) || !botIdentifier(run.botId)) return;
      if (runs.has(run.id) && (!runs.get(run.id) || runs.get(run.id).botId !== run.botId)) {
        runs.set(run.id, null); // Conflicting evidence cannot establish a source.
      } else if (!runs.has(run.id)) runs.set(run.id, { botId: run.botId, label: text(run.botName, 80) });
    });
    (Array.isArray(data.tasks) ? data.tasks : []).forEach(function (task) {
      if (task && identifier(task.id) && !tasks.has(task.id)) tasks.set(task.id, task);
    });
    var ordered = Array.from(tasks.values()).sort(function (a, b) {
      return priority(a) - priority(b) || timestamp(b.createdAt) - timestamp(a.createdAt) || a.id.localeCompare(b.id);
    });
    var cap = typeof data.maxTasks === 'number' && Number.isFinite(data.maxTasks)
      ? Math.max(1, Math.min(120, Math.floor(data.maxTasks))) : 60;
    var selected = ordered.slice(0, cap), nodes = [], edges = [], actors = new Map(), groups = new Map();
    var unknownSources = 0, activeTasks = 0;
    selected.forEach(function (task) {
      var origin = source(task, runs), actorId = 'actor:' + origin.type + (origin.botId ? ':' + encodeURIComponent(origin.botId) : '');
      var known = origin.type !== 'unknown', sourceBot = bots.get(origin.botId);
      if (!known) unknownSources++;
      if (task.status === 'queued' || task.status === 'running') activeTasks++;
      if (!actors.has(actorId)) {
        var actor = { id: actorId, kind: 'actor', actorType: origin.type, botId: origin.botId,
          label: origin.type === 'bot' ? ((sourceBot && sourceBot.label) || origin.label || origin.botId) : origin.label,
          missing: origin.type === 'bot' && !sourceBot, provenance: origin.provenance };
        actors.set(actorId, actor); nodes.push(actor); groups.set(actorId, []);
      } else if (actors.get(actorId).provenance !== origin.provenance) actors.get(actorId).provenance = 'mixed';
      var ownerId = botIdentifier(task.botId), owner = bots.get(ownerId), taskId = 'task:' + encodeURIComponent(task.id);
      nodes.push({ id: taskId, kind: 'task', taskId: task.id, botId: ownerId,
        botName: (owner && owner.label) || text(task.botName, 80) || ownerId || '接收 Bot 未记录',
        botMissing: !owner, agentName: text(task.agentName, 80) || text(task.agentId, 80) || '执行器未记录',
        title: text(task.title, 80) || '未命名任务', status: STATUSES.indexOf(task.status) >= 0 ? task.status : 'unknown',
        resultPending: task.resultPending === true, resultError: text(task.resultError, 800),
        preview: text(task.preview, 400), error: text(task.error, 800), createdAt: timestamp(task.createdAt),
        parentRunId: identifier(task.parentRunId), parentTaskId: identifier(task.parentTaskId),
        sourceActorId: actorId, sourceKnown: known, provenance: origin.provenance });
      groups.get(actorId).push(taskId);
      edges.push({ id: 'dispatch:' + encodeURIComponent(task.id), source: actorId, target: taskId,
        kind: known ? 'dispatch' : 'unrecorded', known: known, provenance: origin.provenance });
    });
    return { nodes: nodes, edges: edges,
      groups: Array.from(groups, function (entry) { return { actorId: entry[0], taskIds: entry[1] }; }),
      stats: { totalTasks: ordered.length, shownTasks: selected.length, omittedTasks: ordered.length - selected.length,
        unknownSources: unknownSources, activeTasks: activeTasks } };
  }

  return { build: build };
});
