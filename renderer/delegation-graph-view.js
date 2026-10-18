/*
 * The delegation graph is a deliberately thin view layer. The main process
 * and renderer projection own the truth; this file only lays out the supplied
 * nodes, edges and groups and exposes task actions back to index.html.
 */
(function (global) {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var STATUS_LABELS = {
    queued: '排队中',
    running: '执行中',
    done: '已完成',
    failed: '失败',
    canceled: '已取消',
    interrupted: '已中断'
  };
  var ACTOR_LABELS = { user: '用户', bot: 'Bot', unknown: '来源' };

  function text(value) {
    return String(value == null ? '' : value).trim();
  }

  function labelForStatus(task) {
    var status = text(task && task.status);
    return STATUS_LABELS[status] || text(task && task.statusText) || status || '等待';
  }

  function create(tag, className, value) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (value != null) node.textContent = value;
    return node;
  }

  function svg(tag, attrs) {
    var node = document.createElementNS(SVG_NS, tag);
    Object.keys(attrs || {}).forEach(function (key) {
      node.setAttribute(key, attrs[key]);
    });
    return node;
  }

  function nodeId(node) {
    return text(node && (node.id || node.taskId));
  }

  function taskId(task) {
    return text(task && (task.taskId || task.id));
  }

  function unknownActor(id) {
    return {
      id: text(id) || 'actor:unknown',
      kind: 'actor',
      actorType: 'unknown',
      label: '来源未记录',
      missing: true,
      provenance: 'unknown'
    };
  }

  function normalize(projection) {
    var nodes = projection && Array.isArray(projection.nodes) ? projection.nodes : [];
    var actors = nodes.filter(function (node) { return node && node.kind === 'actor'; });
    var tasks = nodes.filter(function (node) { return node && node.kind === 'task'; });
    var actorsById = Object.create(null);
    var tasksById = Object.create(null);
    var edgesByTask = Object.create(null);

    actors.forEach(function (actor) {
      actorsById[nodeId(actor)] = actor;
    });
    tasks.forEach(function (task) {
      tasksById[nodeId(task)] = task;
      if (taskId(task)) tasksById[taskId(task)] = task;
    });

    (Array.isArray(projection && projection.edges) ? projection.edges : []).forEach(function (edge) {
      if (!edge) return;
      var target = text(edge.target);
      if (!target || !tasksById[target]) return;
      edgesByTask[target] = edge;
    });

    var groups = [];
    var groupedTasks = Object.create(null);
    (Array.isArray(projection && projection.groups) ? projection.groups : []).forEach(function (group) {
      if (!group) return;
      var actor = actorsById[text(group.actorId)] || unknownActor(group.actorId);
      var list = (Array.isArray(group.taskIds) ? group.taskIds : []).map(function (id) {
        return tasksById[text(id)];
      }).filter(Boolean);
      list.forEach(function (task) { groupedTasks[nodeId(task)] = true; });
      groups.push({ actor: actor, tasks: list });
    });

    // A projection should provide groups. Keeping this fallback makes the
    // view honest while a partial snapshot is loading and avoids inventing
    // links: ungrouped tasks are placed under an explicit unknown actor.
    tasks.forEach(function (task) {
      if (groupedTasks[nodeId(task)]) return;
      var edge = edgesByTask[nodeId(task)];
      var actor = edge && actorsById[text(edge.source)] ||
        actorsById[text(task.sourceActorId)] || unknownActor();
      var group = groups.filter(function (item) { return item.actor.id === actor.id; })[0];
      if (!group) {
        group = { actor: actor, tasks: [] };
        groups.push(group);
      }
      group.tasks.push(task);
    });

    // Ignore empty groups in the visual surface. An actor without a task is
    // still represented by the projection elsewhere (the Bot tab), but is
    // not a delegation relation by itself.
    groups = groups.filter(function (group) { return group.tasks.length > 0; });
    return {
      actors: actors,
      tasks: tasks,
      groups: groups,
      tasksById: tasksById,
      edgesByTask: edgesByTask,
      stats: projection && projection.stats || {}
    };
  }

  function actorName(actor) {
    if (!actor || actor.actorType === 'unknown') return '来源未记录';
    return text(actor.label) || (actor.actorType === 'bot' ? '未知 Bot' : '用户');
  }

  function actorTypeLabel(actor) {
    var label = ACTOR_LABELS[actor && actor.actorType] || '来源';
    return actor && actor.missing ? label + '（不在当前列表）' : label;
  }

  function taskTitle(task) {
    return text(task && task.title) || taskId(task) || '未命名任务';
  }

  function receiverName(task) {
    if (!task) return '接收 Bot 未记录';
    var name = text(task.botName) || text(task.botId) || '接收 Bot 未记录';
    return task.botMissing ? name + '（不在当前列表）' : name;
  }

  function taskSummary(task) {
    if (!task) return '';
    if (task.resultError) return '结果保存失败：' + text(task.resultError);
    if (task.resultPending) return '结果待保存；已有结果会在下次启动时补偿。';
    var status = text(task.status);
    var value = (status === 'failed' || status === 'interrupted' || status === 'canceled')
      ? (task.error || task.preview)
      : (task.preview || task.error);
    return text(value).replace(/\s+/g, ' ').slice(0, 240);
  }

  function isErrorTask(task) {
    return !!(task && (task.resultError || task.status === 'failed' || task.status === 'interrupted' || task.status === 'canceled'));
  }

  function edgeKnown(edge) {
    return !!(edge && edge.known !== false && edge.kind !== 'unrecorded');
  }

  function appendLabelValue(parent, label, value, extraClass) {
    var row = create('div', 'delegation-detail-row');
    row.appendChild(create('span', 'delegation-detail-label', label));
    row.appendChild(create('span', 'delegation-detail-value' + (extraClass ? ' ' + extraClass : ''), value));
    parent.appendChild(row);
  }

  function renderDetail(detail, task, actor, onOpenTask) {
    detail.innerHTML = '';
    if (!task) {
      detail.appendChild(create('div', 'delegation-detail-empty', '选择一条任务查看结果摘要。'));
      return;
    }
    var head = create('div', 'delegation-detail-head');
    var titleWrap = create('div', 'delegation-detail-title-wrap');
    titleWrap.appendChild(create('div', 'delegation-detail-kicker', '任务详情'));
    titleWrap.appendChild(create('h4', 'delegation-detail-title', taskTitle(task)));
    head.appendChild(titleWrap);
    head.appendChild(create('span', 'delegation-status delegation-status-' + text(task.status || 'unknown'), labelForStatus(task)));
    detail.appendChild(head);

    var meta = create('div', 'delegation-detail-meta');
    appendLabelValue(meta, '发起者', actorName(actor), actor && actor.actorType === 'unknown' ? 'is-unknown' : (actor && actor.missing ? 'is-missing' : ''));
    appendLabelValue(meta, '接收 Bot', receiverName(task), task.botMissing ? 'is-missing' : '');
    appendLabelValue(meta, '执行器', text(task.agentName) || '执行器未记录');
    detail.appendChild(meta);

    var summary = taskSummary(task);
    if (summary) {
      var result = create('div', 'delegation-detail-result' + (isErrorTask(task) ? ' is-error' : ''));
      result.appendChild(create('div', 'delegation-detail-result-label', isErrorTask(task) ? '说明' : '结果摘要'));
      result.appendChild(create('div', 'delegation-detail-result-text', summary));
      detail.appendChild(result);
    }

    var actions = create('div', 'delegation-detail-actions');
    var open = create('button', 'btn delegation-open-session', '打开原 Bot 会话');
    open.type = 'button';
    if (text(task.botId)) open.dataset.graphOpen = text(task.botId);
    if (task.botMissing || !text(task.botId)) {
      open.disabled = true;
      open.title = '原 Bot 不在当前列表，无法打开会话';
      open.textContent = '原 Bot 不在当前列表';
    } else {
      open.addEventListener('click', function () {
        if (typeof onOpenTask === 'function') onOpenTask(task);
      });
    }
    actions.appendChild(open);
    detail.appendChild(actions);
  }

  function drawEdges(root) {
    var groups = root.querySelectorAll('.delegation-group');
    Array.prototype.forEach.call(groups, function (group) {
      var body = group.querySelector('.delegation-group-body');
      var svgNode = group.querySelector('.delegation-edge-layer');
      var rows = group.querySelectorAll('.delegation-task-row');
      if (!body || !svgNode || !rows.length) return;
      var height = Math.max(body.scrollHeight, 1);
      svgNode.setAttribute('viewBox', '0 0 28 ' + height);
      svgNode.setAttribute('width', '28');
      svgNode.setAttribute('height', String(height));
      svgNode.style.height = height + 'px';
      while (svgNode.firstChild) svgNode.removeChild(svgNode.firstChild);
      Array.prototype.forEach.call(rows, function (row) {
        var y = row.offsetTop + row.offsetHeight / 2;
        var path = svg('path', { d: 'M 5 0 V ' + y + ' H 20' });
        path.setAttribute('class', row.dataset.edgeKnown === 'true' ? 'delegation-edge-known' : 'delegation-edge-unknown');
        svgNode.appendChild(path);
      });
    });
  }

  function renderEmpty(container, message, note) {
    var empty = create('div', 'delegation-graph-empty');
    empty.appendChild(create('div', 'delegation-graph-empty-title', message));
    if (note) empty.appendChild(create('div', 'delegation-graph-empty-note', note));
    container.appendChild(empty);
  }

  function render(container, projection, options) {
    if (!container) return;
    if (typeof container.__delegationGraphCleanup === 'function') container.__delegationGraphCleanup();
    container.innerHTML = '';
    container.className = 'delegation-graph-root';
    var normalized = normalize(projection);
    var onOpenTask = options && options.onOpenTask;
    var onTaskSelect = options && options.onTaskSelect;
    var selectedTaskId = text(options && options.selectedTaskId);

    if (!projection || !Array.isArray(projection.nodes)) {
      renderEmpty(container, '关系图暂未加载', '只显示已记录的委派来源；数据回来后会在这里展开。');
      return;
    }
    if (!normalized.tasks.length || !normalized.groups.length) {
      renderEmpty(container, '暂无已记录的委派关系', '当前没有可核实的来源→任务记录，界面不会补画主 Bot 组织线。');
      return;
    }

    var stats = normalized.stats;
    var summary = create('div', 'delegation-graph-summary');
    var summaryBits = [];
    if (stats.totalTasks != null) summaryBits.push(String(stats.totalTasks) + ' 条任务');
    else summaryBits.push(String(normalized.tasks.length) + ' 条任务');
    summaryBits.push(String(normalized.groups.length) + ' 组来源');
    if (stats.activeTasks) summaryBits.push(String(stats.activeTasks) + ' 条进行中');
    if (stats.unknownSources) summaryBits.push(String(stats.unknownSources) + ' 条来源未记录');
    if (stats.omittedTasks) summaryBits.push('另有 ' + String(stats.omittedTasks) + ' 条未显示');
    summary.textContent = summaryBits.join(' · ');
    container.appendChild(summary);

    var note = create('div', 'delegation-graph-note', '关系图只连接可核实的发起者与任务；虚线表示历史来源未记录。');
    container.appendChild(note);

    var canvas = create('div', 'delegation-graph-canvas');
    canvas.setAttribute('role', 'list');
    canvas.setAttribute('aria-label', '委派关系图');
    container.appendChild(canvas);

    var selected = normalized.tasksById[selectedTaskId] || null;
    var selectedActor = null;
    normalized.groups.forEach(function (group) {
      var section = create('section', 'delegation-group');
      section.dataset.actorId = group.actor.id;
      section.setAttribute('role', 'listitem');

      var groupHead = create('div', 'delegation-group-head');
      var actorNode = create('div', 'delegation-actor-node' + (group.actor.actorType === 'unknown' ? ' is-unknown' : (group.actor.missing ? ' is-missing' : '')));
      actorNode.dataset.graphActor = text(group.actor.id);
      actorNode.appendChild(create('span', 'delegation-node-kicker', '发起者'));
      actorNode.appendChild(create('strong', 'delegation-actor-label', actorName(group.actor)));
      actorNode.appendChild(create('span', 'delegation-actor-type', actorTypeLabel(group.actor)));
      groupHead.appendChild(actorNode);
      groupHead.appendChild(create('span', 'delegation-group-count', group.tasks.length + ' 条任务'));
      section.appendChild(groupHead);

      var body = create('div', 'delegation-group-body');
      body.appendChild(svg('svg', { 'class': 'delegation-edge-layer', 'aria-hidden': 'true', focusable: 'false' }));
      var rows = create('div', 'delegation-task-rows');
      group.tasks.forEach(function (task) {
        var edge = normalized.edgesByTask[nodeId(task)];
        var row = create('div', 'delegation-task-row');
        row.dataset.taskId = nodeId(task);
        row.dataset.edgeKnown = edgeKnown(edge) ? 'true' : 'false';
        row.setAttribute('role', 'listitem');
        var button = create('button', 'delegation-task-node' + (selected && nodeId(selected) === nodeId(task) ? ' is-selected' : ''));
        button.type = 'button';
        button.dataset.taskId = nodeId(task);
        button.dataset.graphTask = taskId(task);
        button.setAttribute('aria-pressed', selected && nodeId(selected) === nodeId(task) ? 'true' : 'false');
        button.setAttribute('aria-label', '查看任务 ' + taskTitle(task));
        var titleLine = create('div', 'delegation-task-title-line');
        titleLine.appendChild(create('span', 'delegation-task-title', taskTitle(task)));
        titleLine.appendChild(create('span', 'delegation-status delegation-status-' + text(task.status || 'unknown'), labelForStatus(task)));
        button.appendChild(titleLine);
        var flow = create('div', 'delegation-task-flow');
        flow.appendChild(create('span', 'delegation-flow-label', '交给'));
        flow.appendChild(create('strong', '', receiverName(task)));
        if (text(task.agentName)) flow.appendChild(create('span', 'delegation-flow-agent', '· ' + text(task.agentName)));
        button.appendChild(flow);
        var summaryText = taskSummary(task);
        if (summaryText) button.appendChild(create('div', 'delegation-task-summary' + (isErrorTask(task) ? ' is-error' : ''), summaryText));
        button.addEventListener('click', function () {
          var current = container.querySelector('.delegation-task-node.is-selected');
          if (current) {
            current.classList.remove('is-selected');
            current.setAttribute('aria-pressed', 'false');
          }
          button.classList.add('is-selected');
          button.setAttribute('aria-pressed', 'true');
          if (typeof onTaskSelect === 'function') onTaskSelect(task);
          renderDetail(detail, task, group.actor, onOpenTask);
        });
        row.appendChild(button);
        rows.appendChild(row);
        if (selected && nodeId(selected) === nodeId(task)) selectedActor = group.actor;
      });
      body.appendChild(rows);
      section.appendChild(body);
      canvas.appendChild(section);
    });

    var detail = create('section', 'delegation-detail');
    detail.id = 'delegation-task-detail';
    detail.setAttribute('aria-live', 'polite');
    detail.setAttribute('aria-label', '选中任务详情');
    container.appendChild(detail);
    renderDetail(detail, selected, selectedActor, onOpenTask);

    var schedule = function () { drawEdges(container); };
    if (typeof global.requestAnimationFrame === 'function') global.requestAnimationFrame(schedule);
    else setTimeout(schedule, 0);
    var resizeHandler = schedule;
    if (global.ResizeObserver) {
      var observer = new global.ResizeObserver(schedule);
      observer.observe(container);
      container.__delegationGraphCleanup = function () { observer.disconnect(); };
    } else {
      global.addEventListener('resize', resizeHandler);
      container.__delegationGraphCleanup = function () { global.removeEventListener('resize', resizeHandler); };
    }
  }

  global.OpenBotDelegationGraphView = { render: render };
}(window));
