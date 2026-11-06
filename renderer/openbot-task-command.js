/* The office consumes scoped summaries only. Full results and writes use native task routes. */
(function (root) {
  'use strict';

  var mounted = new WeakMap();
  var stages = {
    draft: ['待启动', 'Ready', '○'], queued: ['已排队', 'Queued', '◷'],
    running: ['执行中', 'Running', '▶'], waiting: ['等待处理', 'Waiting', 'Ⅱ'],
    review: ['待验收', 'Awaiting review', '◇'], ended: ['执行已结束', 'Execution ended', '■'],
    failed: ['受阻', 'Blocked', '!'], canceled: ['已停止', 'Stopped', '■'],
    interrupted: ['已中断', 'Interrupted', '!'], accepted: ['已验收', 'Accepted', '✓'],
    unknown: ['状态待确认', 'Unconfirmed', '?']
  };
  var roles = {
    owner: ['负责人', 'Owner'], assignee: ['负责人', 'Owner'], leader: ['负责人', 'Lead'],
    executor: ['执行', 'Executor'], member: ['协作者', 'Collaborator'],
    collaborator: ['协作者', 'Collaborator'], candidate: ['候选成员', 'Candidate member'], delegator: ['委派者', 'Delegator'], requester: ['发起人', 'Requester']
  };
  var reasons = {
    TEAM_RESULT_BLOCKED: ['没有可验收的成员成果。请打开团队任务核对阻塞原因。', 'No member result is eligible for review. Open the team task to inspect what blocked it.'],
    TEAM_RESULT_PARTIAL: ['已有部分成果。请在团队任务中核对完成范围和未满足的要求。', 'Partial results are available. Review the completed scope and remaining criteria in the team task.'],
    TEAM_RESULT_STATUS_ONLY: ['团队已生成状态回执。请在原任务核对成员成果。', 'The team recorded a status summary. Check member results in the original task.'],
    APPROVAL_PENDING: ['需要授权。请打开原任务处理授权请求。', 'Approval is needed. Open the original task to review the request.'],
    AWAITING_APPROVAL: ['需要授权。请在原生任务入口核对授权请求。', 'Approval is needed. Check the request in the native task view.'],
    AWAITING_INPUT: ['请打开任务，核对需要补充的信息或待确认的执行结果。', 'Open the task to check what input or execution confirmation is needed.'],
    AWAITING_REVIEW: ['成果已返回。请检查成果并在原任务中验收。', 'The result is available. Review and accept it in the original task.'],
    EXECUTION_FAILED: ['执行报告失败。打开原任务查看原因及可用的处理方式。', 'The run reported a failure. Open the task for the reason and available actions.'],
    EXECUTION_INTERRUPTED: ['执行已中断。请核对原任务中是否有部分成果。', 'The run was interrupted. Check the original task for partial results.'],
    OUTCOME_UNKNOWN: ['执行结果尚未确认。请先核对原任务，避免重复启动。', 'The outcome is unconfirmed. Check the original task before starting again.'],
    RESULT_PENDING: ['执行已结束，仍在等待成果回写。', 'Execution ended. The result has yet to be saved.'],
    RESULT_UNAVAILABLE: ['当前没有可核对的成果。请打开原任务查看交付状态。', 'No verified result is available. Open the original task for delivery status.'],
    SCOPE_REVOKED: ['此任务的关联信息当前不可访问。', 'Task relations are unavailable in this scope.']
  };
  var eventNames = {
    handoff: ['交接', 'Handoff'], delegated: ['已委派', 'Delegated'],
    accepted: ['验收完成', 'Accepted'], started: ['开始执行', 'Started'],
    task_created: ['任务已创建', 'Task created'],
    execution_started: ['开始执行', 'Started'], execution_ended: ['执行结束', 'Execution ended'],
    task_result_returned: ['成果回写', 'Result written back'], result_delivered: ['成果已返回', 'Result returned'],
    task_completion_confirmed: ['验收完成', 'Accepted'], task_accepted: ['验收完成', 'Accepted'],
    team_accepted: ['团队成果已验收', 'Team result accepted'],
    team_submitted: ['团队任务已提交', 'Team task submitted'], team_result_committed: ['团队成果已保存', 'Team result saved'],
    native_approval_requested: ['请求授权', 'Approval requested'], native_approval_resolved: ['授权已处理', 'Approval resolved'],
    delegation: ['委派记录', 'Delegation record']
  };
  var ownerRoles = ['owner', 'assignee', 'leader'];
  var workingStages = new Set(['draft', 'queued', 'running', 'waiting', 'review']);
  var topics = {
    taskBoard: ['本机派单', 'Local delegations'], remoteNode: ['连接节点', 'Connected node'],
    workspace: ['工作任务', 'Workspace tasks'], teamMode: ['团队任务', 'Team tasks'], teamExecution: ['工程协作', 'Project collaboration']
  };

  var gaps = {
    TASK_BOARD_PARTIAL: ['部分个人派单缺少可核对的归属或结果记录。', 'Some local delegations lack verifiable ownership or result records.'],
    RETAINED_HISTORY_ONLY: ['仅显示仍保留的任务记录。', 'Only retained task records are shown.'],
    REMOTE_HISTORY_UNAVAILABLE: ['部分节点记录不可用。', 'Some node records are unavailable.'],
    REMOTE_HISTORY_TRUNCATED: ['连接节点只返回了部分历史。', 'The connected node returned a limited history.'],
    UNATTRIBUTED_PERSONAL_TASKS_EXCLUDED: ['没有明确空间归属的个人派单不在本视图中。', 'Personal delegations without a recorded space are excluded.'],
    TEAM_EXECUTION_UNAVAILABLE: ['部分团队执行记录在当前范围不可读。', 'Some team executions are not readable in this scope.'],
    WORKSPACE_UNAVAILABLE: ['工作任务来源暂不可用。', 'Workspace tasks are currently unavailable.'],
    TEAM_MODE_UNAVAILABLE: ['团队任务来源暂不可用。', 'Team tasks are currently unavailable.'],
    DUPLICATE_TASK_ID: ['标识冲突的任务已略过。', 'Tasks with conflicting identifiers were omitted.'],
    TASK_LIST_TRUNCATED: ['任务列表仅显示一部分记录。', 'The task list shows a limited set of records.'],
    ACCEPTANCE_NOT_RECORDED: ['来源没有可核对的验收记录。', 'The source has no verifiable acceptance record.'],
    EXECUTION_NOT_RECORDED: ['没有可核对的执行记录。', 'There is no verifiable execution record.'],
    PARTICIPANT_UNAVAILABLE: ['部分参与者在当前范围不可读。', 'Some participants are not readable in this scope.'],
    DISPATCH_SOURCE_NOT_RECORDED: ['委派来源未记录。', 'The delegation source was not recorded.'],
    AUDIT_NOT_RETAINED: ['历史执行回执已不可用。', 'Historical execution receipts are unavailable.'],
    DETAIL_TRUNCATED: ['这里只显示近期记录。', 'Only recent records are shown here.']
  };

  function node(tag, cls, value) {
    var out = document.createElement(tag);
    if (cls) out.className = cls;
    if (value != null) out.textContent = value;
    return out;
  }
  function control(label, key, fn, cls) {
    var out = node('button', 'ob-tc-button' + (cls ? ' ' + cls : ''), label);
    out.type = 'button';
    out.dataset.tcAction = key;
    out.dataset.tcFocus = key;
    out.addEventListener('click', fn);
    return out;
  }
  function scopeKey(scope) {
    return scope ? String(scope.spaceId) + ':' + String(scope.scopeRevision) : '';
  }
  function owner(task) {
    return (task.participants || []).find(function (p) { return ownerRoles.includes(p.role); }) || null;
  }
  function hasResult(task) {
    return !!task.result && ['available', 'returned', 'delivered', 'saved'].includes(task.result.status);
  }
  function accepted(task) {
    return task.phase === 'accepted' || !!task.acceptance && ['accepted', 'completed', 'approved'].includes(task.acceptance.status);
  }
  function attention(task) {
    var items = Array.isArray(task.attention) ? task.attention : task.attention ? [task.attention] : [];
    return items.map(function (item) { return typeof item === 'string' ? item : item && item.code; }).filter(Boolean);
  }
  function needsUser(task) {
    return ['waiting', 'review', 'failed', 'interrupted'].includes(task.phase) ||
      attention(task).some(function (code) { return !['RESULT_PENDING'].includes(code); });
  }
  function preserveFocus(container, fn, fallback) {
    var current = container.contains(document.activeElement) && document.activeElement;
    var key = current && current.dataset.tcFocus;
    fn();
    if (!current || current.isConnected) return;
    var replacement = key && Array.from(container.querySelectorAll('[data-tc-focus]')).find(function (el) {
      return el.dataset.tcFocus === key && !el.disabled;
    });
    if (replacement || fallback) (replacement || fallback).focus({ preventScroll: true });
  }

  function mount(container, options) {
    destroy(container);
    var bridge = options.bridge;
    var scope = options.scope;
    var key = scopeKey(scope);
    var dead = false, inFlight = false, readAgain = false, timer = 0;
    var snapshot = null, lastError = false, firstRead = true, selectedId = '', filter = 'current';
    var panel = '', activeBotId = '', listOpen = false, anchorSet = { tasks: [], bots: [] };
    var detailKey = '', listKey = '', sceneKey = '', notice = '', pendingStop = new Map();
    var activeForm = null, submitting = false, awaitCreated = '', focusCreated = '', seen = new Set(), eventsPrimed = '', chosen = false;
    var listeners = [];
    var locale = options.locale;
    var english = /^en/i.test(String(locale || ''));
    var t = function (zh, en) { return english ? en : zh; };
    function label(pair) { return t(pair[0], pair[1]); }
    function stage(task) { return stages[task.phase] || stages.unknown; }
    function phaseLabel(task) { var p = stage(task); return p[2] + ' ' + label(p); }
    function titleOf(task) { return task.title || t('任务摘要不可显示', 'Task summary unavailable'); }
    function rows() { return snapshot && Array.isArray(snapshot.tasks) ? snapshot.tasks : []; }
    function selected() { return rows().find(function (task) { return task.id === selectedId; }); }
    function matches(task) {
      if (filter === 'all') return true;
      if (filter === 'attention') return needsUser(task);
      if (filter === 'finished') return !workingStages.has(task.phase);
      return workingStages.has(task.phase) || needsUser(task);
    }
    function scoped() { return !dead && scopeKey(options.getScope()) === key; }
    function canCreate() { return !!(snapshot && snapshot.canCreate !== false && Array.isArray(snapshot.assignableBots) && snapshot.assignableBots.length && bridge && bridge.unifiedWorkspaceCommand); }
    function roleName(person) { return label(roles[person.role] || roles.member); }
    function identity(person) { return Object.assign({}, person, options.botIdentity ? options.botIdentity(person.id) || {} : {}); }

    var shell = node('section', 'ob-task-command');
    shell.setAttribute('aria-label', t('Bot 任务指挥大厅', 'Bot Task Command Hall'));
    var header = node('header', 'ob-tc-header');
    var heading = node('div', 'ob-tc-heading');
    var back = control(t('‹ 办公室', '‹ Office'), 'back', function () { options.onBack(); }, 'ob-tc-back');
    var title = node('h2', '', t('Bot 任务指挥大厅', 'Bot Task Command Hall'));
    var scopeLabel = node('label', 'ob-tc-scope');
    var scopeSelect = node('select');
    scopeSelect.dataset.tcFocus = 'scope';
    scopeLabel.append(node('span', 'ob-tc-sr', t('任务范围', 'Task scope')), scopeSelect);
    scopeSelect.addEventListener('change', function () {
      if (options.onScopeChange && scoped() && !activeForm) options.onScopeChange(scopeSelect.value);
    });
    heading.append(back, title, scopeLabel);
    var tools = node('div', 'ob-tc-tools');
    var overview = control(t('全局视图', 'Overview'), 'overview', function () {
      chosen = true; select('', '', true);
    });
    var filterLabel = node('label', 'ob-tc-filter');
    filterLabel.append(node('span', 'ob-tc-sr', t('筛选任务', 'Filter tasks')));
    var picker = node('select');
    picker.dataset.tcFocus = 'filter';
    [['current', '当前任务', 'Current tasks'], ['attention', '待我处理', 'Needs attention'],
      ['finished', '已结束', 'Ended'], ['all', '全部任务', 'All tasks']].forEach(function (def) {
      var option = node('option', '', t(def[1], def[2]));
      option.value = def[0]; picker.append(option);
    });
    filterLabel.append(picker);
    picker.addEventListener('change', function () {
      filter = picker.value;
      if (selected() && !matches(selected())) select('', '', false);
      else render();
    });
    var attentionButton = control('', 'attention', function () {
      picker.value = filter === 'attention' ? 'current' : 'attention';
      picker.dispatchEvent(new Event('change'));
    }, 'ob-tc-attention');
    var listButton = control(t('任务列表', 'Task list'), 'list', function () {
      listOpen = !listOpen; render();
    });
    listButton.setAttribute('aria-controls', 'ob-tc-task-list');
    var create = control(t('＋ 新建任务', '+ New task'), 'create', openCreate, 'ob-tc-primary');
    tools.append(overview, filterLabel, attentionButton, listButton, create);
    header.append(heading, tools);

    var main = node('div', 'ob-tc-main');
    var room = node('div', 'ob-tc-room');
    var canvas = node('canvas', 'ob-tc-canvas');
    canvas.setAttribute('aria-hidden', 'true');
    var markers = node('div', 'ob-tc-markers');
    var roomNotice = node('div', 'ob-tc-room-notice');
    roomNotice.setAttribute('role', 'status');
    room.append(canvas, markers, roomNotice);
    var pane = node('section', 'ob-tc-pane');
    pane.setAttribute('aria-label', t('现场详情', 'Scene details'));
    var list = node('section', 'ob-tc-list');
    list.id = 'ob-tc-task-list';
    list.setAttribute('aria-label', t('任务列表', 'Task list'));
    var status = node('p', 'ob-tc-status');
    status.setAttribute('role', 'status');
    var coverage = node('details', 'ob-tc-coverage');
    var coverageTitle = node('summary');
    var coverageBody = node('ul');
    coverage.append(coverageTitle, coverageBody);
    main.append(room, pane);
    shell.append(header, main, list, status, coverage);
    container.replaceChildren(shell);

    var scene = root.OpenBotTaskCommandScene && root.OpenBotTaskCommandScene.create(canvas, {
      avatarSource: options.avatarSource,
      furniture: root.OpenBotTaskCommandArt && root.OpenBotTaskCommandArt(),
      onLayout: function (anchors) { anchorSet = anchors; renderMarkers(); renderList(); }
    });

    function select(id, target, focus) {
      if (submitting) return;
      var previous = selectedId;
      selectedId = id;
      panel = target || (id ? 'task' : '');
      activeBotId = '';
      if (activeForm) { activeForm.remove(); activeForm = null; }
      detailKey = '';
      if (previous !== id) eventsPrimed = '';
      render();
      if (focus && panel) {
        var heading = pane.querySelector('h3');
        if (heading) heading.focus({ preventScroll: true });
      } else if (focus && !id) overview.focus({ preventScroll: true });
      if (previous !== id) schedule();
    }
    function openPerson(taskId, botId) {
      if (submitting || !rows().some(function (task) { return task.id === taskId && (task.participants || []).some(function (person) { return person.id === botId; }); })) return;
      chosen = true;
      var previous = selectedId;
      if (activeForm) { activeForm.remove(); activeForm = null; }
      selectedId = taskId; activeBotId = botId; panel = 'bot'; detailKey = '';
      if (previous !== taskId) eventsPrimed = '';
      render();
      var head = pane.querySelector('h3');
      if (head) head.focus({ preventScroll: true });
      schedule();
    }
    function taskDetail(task) {
      return snapshot && snapshot.detail && snapshot.detail.id === task.id ? snapshot.detail : task.detail || null;
    }
    function sceneRows(event) {
      return { selectedId: selectedId, tasks: rows().filter(function (task) { return matches(task) || task.id === selectedId; }).map(function (task) {
        return { id: task.id, stage: task.phase, workType: task.workType, hasResult: hasResult(task),
          participants: (task.participants || []).filter(function (person) { return person.kind === 'bot'; }).map(identity) };
      }), event: event || null };
    }

    function renderMarkers() {
      if (dead) return;
      var taskAnchors = anchorSet.tasks || [], botAnchors = anchorSet.bots || [];
      var old = Array.from(markers.children);
      function marker(id, createMarker) {
        var item = old.find(function (element) { return element.dataset.tcFocus === id; });
        if (item) { old.splice(old.indexOf(item), 1); return item; }
        item = createMarker();
        item.dataset.tcFocus = id;
        markers.append(item);
        return item;
      }
      taskAnchors.forEach(function (a) {
        var task = rows().find(function (item) { return item.id === a.id; });
        if (!task) return;
        var button = marker('desk:' + task.id, function () {
          var el = control('', 'focus-task', function () { chosen = true; select(task.id, 'task', true); }, 'ob-tc-desk');
          el.dataset.tcTask = task.id;
          el.append(node('span', 'ob-tc-desk-title'), node('span', 'ob-tc-desk-status'));
          return el;
        });
        button.style.left = (a.x + a.width / 2) + 'px';
        button.style.top = (a.y + a.height) + 'px';
        button.style.maxWidth = Math.max(90, a.width) + 'px';
        button.dataset.phase = task.phase;
        var lead = owner(task);
        button.title = titleOf(task) + (lead ? ' · ' + lead.name : '');
        button.firstChild.textContent = titleOf(task);
        button.lastChild.textContent = phaseLabel(task) + (!selectedId && lead ? ' · ' + lead.name : '');
        if (a.result && hasResult(task)) {
          var result = marker('result:' + task.id, function () {
            var el = control('', 'result-object', function () { chosen = true; select(task.id, 'result', true); }, 'ob-tc-hit ob-tc-result-hit');
            el.dataset.tcResult = task.id;
            return el;
          });
          result.style.left = a.result.x + 'px'; result.style.top = a.result.y + 'px';
          result.setAttribute('aria-label', t('查看成果：', 'Inspect result: ') + titleOf(task));
          result.title = result.getAttribute('aria-label');
        }
      });
      botAnchors.forEach(function (a) {
        var task = rows().find(function (item) { return item.id === a.taskId; });
        var person = task && (task.participants || []).find(function (p) { return p.id === a.id; });
        if (!person) return;
        var button = marker('bot:' + a.id, function () {
          return control('', 'scene-bot', function () { openPerson(this.dataset.tcTaskId, this.dataset.tcBotId); }, 'ob-tc-hit ob-tc-bot-hit');
        });
        button.dataset.tcBotId = a.id; button.dataset.tcTaskId = a.taskId;
        button.style.left = a.x + 'px'; button.style.top = a.y + 'px';
        button.setAttribute('aria-label', person.name + ' · ' + roleName(person));
        button.title = button.getAttribute('aria-label');
      });
      var lost = old.includes(document.activeElement);
      old.forEach(function (item) { item.remove(); });
      if (lost) overview.focus({ preventScroll: true });
    }

    function listRow(task) {
      var button = control('', 'select-list', function () { chosen = true; select(task.id, 'task', true); }, 'ob-tc-list-row');
      button.dataset.tcTask = task.id; button.dataset.tcFocus = 'row:' + task.id;
      var lead = owner(task);
      var people = task.participants || [];
      var collaborators = people.filter(function (person) { return person !== lead && person.kind === 'bot' && person.role !== 'candidate'; });
      button.append(node('strong', '', titleOf(task)),
        node('span', 'ob-tc-muted', (lead ? lead.name : t('负责人未记录', 'Owner not recorded')) +
          (collaborators.length ? ' · ' + collaborators.map(function (p) { return p.name; }).join('、') : '')),
        node('span', 'ob-tc-list-phase', phaseLabel(task)));
      return button;
    }
    function renderList() {
      if (!list || dead) return;
      var all = rows().filter(matches);
      var unseen = selectedId ? 0 : Math.max(0, all.length - (anchorSet.tasks || []).length);
      var sceneUnavailable = !scene;
      listButton.hidden = !all.length;
      listButton.textContent = t('任务列表', 'Task list') + (unseen ? ' · +' + unseen : '');
      listButton.setAttribute('aria-expanded', String(listOpen || sceneUnavailable));
      list.hidden = !all.length || !listOpen && !sceneUnavailable;
      if (list.hidden) return;
      var signature = JSON.stringify(all);
      if (listKey === signature) return;
      listKey = signature;
      preserveFocus(list, function () {
        list.replaceChildren.apply(list, all.map(listRow));
      }, listButton);
    }

    function paneHeading(text) {
      var top = node('div', 'ob-tc-pane-heading');
      var heading = node('h3', '', text);
      heading.tabIndex = -1;
      var close = control('×', 'close-detail', function () {
        panel = ''; activeBotId = ''; detailKey = ''; render();
        var button = Array.from(markers.children).find(function (item) { return item.dataset.tcTask === selectedId; });
        (button || overview).focus({ preventScroll: true });
      }, 'ob-tc-icon-button');
      close.setAttribute('aria-label', t('收起详情', 'Close details'));
      top.append(heading, close);
      return top;
    }
    function actionReason(task) {
      var code = attention(task).find(function (item) { return reasons[item]; });
      if (code) return label(reasons[code]);
      if (task.phase === 'draft') return t('核对目标和验收要求，然后在原任务中启动。', 'Check the goal and criteria, then start from the original task.');
      if (task.phase === 'running') return t('任务正在推进。需要介入时，可打开原任务查看进展。', 'The run is active. Open the original task if you need to intervene.');
      if (task.phase === 'queued') return t('任务已经提交，正在等待执行器。', 'The task was submitted and is waiting for an executor.');
      if (task.phase === 'review') return hasResult(task) ? label(reasons.AWAITING_REVIEW) : label(reasons.RESULT_UNAVAILABLE);
      if (accepted(task)) return t('验收已记录。可在原任务中回看成果。', 'Acceptance was recorded. Reopen the task to see the result.');
      if (task.phase === 'waiting') return label(reasons.AWAITING_INPUT);
      return '';
    }
    function addMilestones(task, host) {
      var exec = task.execution || {}, result = task.result || {};
      var ended = exec.ended === true || !!exec.endedAt || ['done', 'completed', 'succeeded', 'failed', 'canceled', 'interrupted', 'finished'].includes(exec.status);
      var milestones = node('dl', 'ob-tc-milestones');
      [
        [t('执行', 'Execution'), ended ? t('已结束', 'Ended') : exec.status === 'unrecorded' ? t('未记录', 'Not recorded') : label(stage(task))],
        [t('成果', 'Result'), result.delivery === 'pending' || result.status === 'pending' ? t('等待回写', 'Pending') :
          result.statusOnly ? t('状态回执', 'Status summary') :
            hasResult(task) ? (result.coverage === 'partial' ? t('部分已返回', 'Partially returned') : t('已返回', 'Returned')) : t('未确认', 'Unconfirmed')],
        [t('验收', 'Acceptance'), accepted(task) ? t('已验收', 'Accepted') :
          hasResult(task) && task.phase === 'review' ? t('待验收', 'Awaiting review') : t('未记录', 'Not recorded')]
      ].forEach(function (pair) { milestones.append(node('dt', '', pair[0]), node('dd', '', pair[1])); });
      host.append(milestones);
    }
    function addPeople(task, host) {
      var team = node('div', 'ob-tc-team');
      var roster = task.participants || [];
      var lead = owner(task);
      var collaborators = roster.filter(function (person) { return person !== lead && person.kind === 'bot' && person.role !== 'candidate'; });
      team.append(node('h4', '', t('任务小队', 'Task team')));
      function show(person) {
        var text = person.name + ' · ' + roleName(person);
        if (person.kind !== 'bot') return node('span', 'ob-tc-person', text);
        var button = control('', 'person', function () { openPerson(task.id, person.id); }, 'ob-tc-person');
        var avatar = node('span', 'ob-tc-portrait');
        if (options.avatarMarkup) avatar.innerHTML = options.avatarMarkup(identity(person)) || '';
        button.dataset.tcFocus = 'person:' + person.id;
        button.append(avatar, node('span', '', text)); button.title = text;
        return button;
      }
      if (lead) team.append(show(lead));
      else team.append(node('span', 'ob-tc-muted', t('负责人未记录', 'Owner not recorded')));
      roster.filter(function (p) { return p !== lead && p.kind === 'bot'; }).forEach(function (p) { team.append(show(p)); });
      if (!collaborators.length) team.append(node('p', 'ob-tc-muted', t('暂无协作 Bot 记录。', 'No collaborating Bot recorded.')));
      host.append(team);
    }
    function addEvents(task, detail, host) {
      var events = detail && Array.isArray(detail.events) ? detail.events : [];
      var display = events.filter(function (e) { return eventNames[e.type || e.kind]; }).slice(0, 12);
      var history = node('details', 'ob-tc-history');
      history.dataset.tcHistory = task.id;
      var summary = node('summary', '', t('交接与进展', 'Handoffs and progress'));
      summary.dataset.tcFocus = 'history';
      history.append(summary);
      if (!display.some(function (event) { return (event.type || event.kind) === 'handoff'; })) {
        history.append(node('p', 'ob-tc-muted', t('暂无可核对的交接事件。', 'No verifiable handoff events.')));
      }
      if (display.length) {
        var log = node('ol', '');
        display.forEach(function (event) {
          var info = label(eventNames[event.type || event.kind]);
          var by = [event.fromId, event.toId].map(function (id) {
            return id && (task.participants || []).find(function (p) { return p.id === id; });
          }).filter(Boolean).map(function (p) { return p.name; });
          var li = node('li', '', info + (by.length ? ' · ' + by.join(' → ') : ''));
          if (event.at) {
            var date = new Date(event.at);
            if (Number.isFinite(date.getTime())) {
              var time = node('time', 'ob-tc-muted', date.toLocaleString(english ? 'en' : 'zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
              time.dateTime = date.toISOString();
              li.append(' · ', time);
            }
          }
          log.append(li);
        });
        history.append(log);
      }
      if (detail && Array.isArray(detail.related) && detail.related.length) {
        var related = node('ul');
        detail.related.forEach(function (peer) {
          if (!rows().some(function (r) { return r.id === peer.id; })) return;
          var item = node('li');
          var label = peer.relationship === 'delegated-to' ? t('子任务：', 'Delegated to: ') : t('来源任务：', 'Delegated from: ');
          item.append(control(label + peer.title, 'related-task', function () { select(peer.id, 'task', true); }));
          related.append(item);
        });
        history.append(related);
      }
      (detail && detail.gaps || []).forEach(function (code) {
        if (gaps[code]) history.append(node('p', 'ob-tc-muted', label(gaps[code])));
      });
      host.append(history);
    }

    function renderDetail() {
      var task = selected(), detail = task && taskDetail(task);
      pane.hidden = !activeForm && (!panel || !task);
      if (activeForm || pane.hidden) return;
      var next = JSON.stringify([panel, activeBotId, task, detail, (task.participants || []).map(identity), pendingStop.get(task.id), rows().map(function (row) { return row.id + ':' + row.title; })]);
      if (detailKey === next) return;
      detailKey = next;
      var historyOpen = !!pane.querySelector('details[open]');
      preserveFocus(pane, function () {
        var content = node('div', 'ob-tc-detail');
        pane.replaceChildren(content);
        if (panel === 'bot') {
          var person = (task.participants || []).find(function (p) { return p.id === activeBotId; });
          if (!person) { panel = 'task'; detailKey = ''; return renderDetail(); }
          var enriched = identity(person);
          content.append(paneHeading(person.name));
          var identityLine = node('div', 'ob-tc-person');
          if (options.avatarMarkup) {
            var portrait = node('span', 'ob-tc-portrait');
            portrait.innerHTML = options.avatarMarkup(enriched) || '';
            identityLine.append(portrait);
          }
          identityLine.append(node('span', 'ob-tc-current-state', roleName(person)));
          content.append(identityLine);
          var config = [enriched.harness, enriched.model].filter(Boolean);
          if (config.length) content.append(node('p', 'ob-tc-muted', config.join(' · ')));
          content.append(node('h4', '', t('关联任务', 'Related tasks')));
          rows().filter(function (row) { return (row.participants || []).some(function (p) { return p.id === person.id; }); })
            .forEach(function (row) { content.append(listRow(row)); });
          if (options.onOpenBot && enriched.canOpen) content.append(control(t('打开 Bot 会话', 'Open Bot chat'), 'open-bot', function () {
            if (scoped()) options.onOpenBot(person.id);
          }));
          return;
        }
        content.append(node('div', 'ob-tc-current-state', phaseLabel(task)), paneHeading(titleOf(task)));
        var reason = actionReason(task);
        if (reason) content.append(node('p', 'ob-tc-next', reason));
        if (detail && detail.acceptanceCriteria) {
          content.append(node('h4', '', t('验收要求', 'Acceptance criteria')), node('p', 'ob-tc-criteria', detail.acceptanceCriteria));
        }
        var actions = node('div', 'ob-tc-actions');
        if (task.destination && options.onOpenTask) {
          var purpose = panel === 'result' || task.phase === 'review' && hasResult(task) ? 'result' : 'task';
          var resultAction = task.phase === 'review' && !(task.result && task.result.statusOnly) ?
            t('打开成果与验收', 'Open result and review') : t('打开成果记录', 'Open result record');
          actions.append(control(purpose === 'result' ? resultAction :
            task.phase === 'draft' ? t('打开任务以启动', 'Open task to start') : t('打开原任务', 'Open original task'),
          'open-task', function () { if (scoped()) options.onOpenTask(task, purpose); }, 'ob-tc-primary'));
        }
        if (task.teamDestination && options.onOpenTask) {
          actions.append(control(t('选择协作成员', 'Choose collaborators'), 'choose-team', function () {
            if (scoped()) options.onOpenTask(Object.assign({}, task, { destination: task.teamDestination }), 'task');
          }));
        }
        if (canStop(task)) {
          var stopState = pendingStop.get(task.id);
          var stop = control(stopState ? t('等待停止回执…', 'Awaiting stop receipt…') : t('请求停止', 'Request stop'),
            'stop', function () { requestStop(task); }, 'ob-tc-stop');
          stop.disabled = !!stopState;
          actions.append(stop);
        }
        if (actions.childNodes.length) content.append(actions);
        addPeople(task, content);
        addMilestones(task, content);
        addEvents(task, detail, content);
        if (historyOpen) content.querySelector('details').open = true;
      }, pane);
    }

    function canStop(task) {
      return !!(options.onStop && task.stop);
    }
    async function requestStop(task) {
      if (!scoped() || !canStop(task) || pendingStop.has(task.id)) return;
      var runId = task.execution && task.execution.runId;
      var attempt = { runId: task.stop.kind === 'workspace-run' ? runId : null };
      pendingStop.set(task.id, attempt);
      notice = t('正在请求停止。当前状态仍以执行记录为准。', 'Requesting stop. The run record still determines the current state.');
      render();
      try {
        var result = await options.onStop(task, scope);
        if (!scoped() || pendingStop.get(task.id) !== attempt) return;
        if (!result || result.ok !== true) {
          pendingStop.delete(task.id);
          notice = t('停止请求未获受理。请检查原任务。', 'The stop request was rejected. Check the original task.');
        } else notice = t('已提交停止请求，等待执行器确认。', 'Stop was requested. Waiting for the executor to confirm.');
      } catch (error) {
        if (!scoped() || pendingStop.get(task.id) !== attempt) return;
        notice = t('停止回执未知，正在读取任务状态。', 'The stop receipt is unknown. Checking the task state.');
      }
      render(); schedule();
    }

    function openCreate() {
      if (!scoped() || !canCreate() || activeForm) return;
      var bots = snapshot.assignableBots;
      pane.hidden = false;
      var form = node('form', 'ob-tc-create');
      var formStatus = node('p', 'ob-tc-status');
      formStatus.setAttribute('role', 'status');
      var heading = node('h3', '', t('新建任务', 'New task'));
      var goal = node('textarea');
      goal.required = true; goal.rows = 3; goal.maxLength = 8192;
      goal.placeholder = t('描述要交付的结果', 'Describe the outcome to deliver');
      var pick = node('select');
      pick.required = true;
      var option = node('option', '', t('选择负责人', 'Choose the owner'));
      option.value = ''; option.disabled = true; pick.append(option);
      bots.forEach(function (bot) { var item = node('option', '', bot.name); item.value = bot.id; pick.append(item); });
      pick.value = '';
      var criteria = node('textarea');
      criteria.required = true; criteria.rows = 2; criteria.maxLength = 8192;
      criteria.placeholder = t('用什么来判断任务完成？', 'How will you know this is done?');
      function field(text, input) { var label = node('label', ''); label.append(node('span', '', text), input); return label; }
      var formButtons = node('div', 'ob-tc-actions');
      var submit = node('button', 'ob-tc-button ob-tc-primary', t('创建任务', 'Create task'));
      submit.type = 'submit';
      submit.dataset.tcAction = 'submit-create';
      var cancel = control(t('取消', 'Cancel'), 'cancel-create', function () {
        if (submitting) return;
        activeForm = null; detailKey = ''; render(); create.focus({ preventScroll: true });
      });
      formButtons.append(submit, cancel);
      form.append(heading, field(t('任务目标', 'Task goal'), goal), field(t('负责人 Bot', 'Owner Bot'), pick),
        field(t('验收要求', 'Acceptance criteria'), criteria), formButtons, formStatus);
      var idempotency = null;
      var uncertain = false;
      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (!scoped() || activeForm !== form || submit.disabled || !canCreate()) return;
        var bot = (snapshot.assignableBots || []).find(function (item) { return item.id === pick.value; });
        if (!bot || !goal.value.trim() || !criteria.value.trim()) {
          formStatus.textContent = t('填写目标、当前范围内的负责人和验收要求。', 'Enter the goal, an owner in this scope, and the acceptance criteria.');
          return;
        }
        var input = { goal: goal.value.trim(), acceptanceCriteria: criteria.value.trim(),
          ownerBotRef: { id: bot.id, type: bot.type || 'BotInstanceRef' }, primaryProjectId: null };
        var fingerprint = JSON.stringify(input);
        if (uncertain && idempotency && idempotency.fingerprint !== fingerprint) return;
        if (!idempotency || idempotency.fingerprint !== fingerprint) idempotency = { fingerprint: fingerprint, id: root.crypto.randomUUID() };
        submit.disabled = true; cancel.disabled = true; submitting = true;
        [goal, pick, criteria].forEach(function (field) { field.disabled = true; });
        try {
          var result = await bridge.unifiedWorkspaceCommand(Object.assign({ action: 'createTask', operationId: idempotency.id }, scope, input));
          if (!scoped() || activeForm !== form) return;
          if (!result || result.ok !== true) {
            submit.disabled = false;
            [goal, pick, criteria].forEach(function (field) { field.disabled = false; });
            formStatus.textContent = t('创建未完成。请核对负责人权限后重试。', 'Creation did not complete. Check the owner permissions and retry.');
            return;
          }
          if (scopeKey(result) !== key || !result.entity || !result.entity.id) throw new Error('unconfirmed');
          activeForm = null; form.remove();
          awaitCreated = result.entity.id; focusCreated = awaitCreated; selectedId = awaitCreated; chosen = true; panel = 'task'; filter = 'all'; picker.value = filter;
          notice = t('任务已创建，可在详情中启动。', 'Task created. Open its details to start.');
          detailKey = ''; render(); schedule();
        } catch (error) {
          if (!scoped() || activeForm !== form) return;
          uncertain = true; submit.disabled = false;
          submit.textContent = t('重查本次提交', 'Retry this submission');
          formStatus.textContent = t('回执未知。重试会核对同一次提交。', 'Receipt unknown. Retry checks the same submission.');
          schedule();
        } finally { submitting = false; cancel.disabled = false; if (scoped()) render(); }
      });
      activeForm = form; pane.replaceChildren(form); render(); goal.focus();
    }

    function render(event) {
      if (dead) return;
      var all = rows().filter(matches);
      var count = rows().filter(needsUser).length;
      var shown = selected() ? 1 : all.length;
      var scopes = options.getScopes ? options.getScopes().slice() : [];
      if (!scopes.some(function (item) { return item.id === scope.spaceId; })) {
        scopes.unshift({ id: scope.spaceId, name: snapshot && snapshot.scope && snapshot.scope.label ||
          (scope.spaceId ? t('当前空间', 'Current space') : t('选择任务范围', 'Choose task scope')) });
      }
      var scopesKey = JSON.stringify(scopes);
      if (scopeSelect.dataset.options !== scopesKey) {
        scopeSelect.dataset.options = scopesKey;
        scopeSelect.replaceChildren.apply(scopeSelect, scopes.map(function (item) {
          var option = node('option', '', item.name);
          option.value = item.id; option.disabled = !item.id;
          return option;
        }));
        scopeSelect.value = scope.spaceId;
      }
      scopeSelect.disabled = !!activeForm || scopes.length < 2;
      overview.setAttribute('aria-pressed', String(!selectedId));
      create.hidden = !bridge || !bridge.unifiedWorkspaceCommand;
      create.disabled = !canCreate();
      if (activeForm) activeForm.querySelector('[data-tc-action="submit-create"]').disabled = submitting || !canCreate();
      attentionButton.hidden = !count && filter !== 'attention';
      attentionButton.textContent = t('待处理 ', 'Needs attention ') + count;
      attentionButton.setAttribute('aria-pressed', String(filter === 'attention'));
      var message = !scope.spaceId ? t('请选择一个工作区或空间。', 'Choose a workspace or space.') : firstRead ? t('正在读取当前任务…', 'Reading current tasks…') : lastError ?
        t('无法读取任务。请重试。', 'Could not read tasks. Try again.') : !shown ?
          (rows().length ? t('这个筛选下没有任务。', 'No tasks match this filter.') : t('这里还没有任务。', 'There are no tasks here yet.')) : '';
      if (roomNotice.dataset.message !== message) {
        roomNotice.dataset.message = message;
        roomNotice.replaceChildren();
        roomNotice.hidden = !message;
        if (message) roomNotice.append(node('p', '', message));
        if (lastError) roomNotice.append(control(t('重试', 'Retry'), 'retry', schedule));
      }
      var payload = sceneRows(event);
      var signature = JSON.stringify([payload.selectedId, payload.tasks]);
      if (scene && (sceneKey !== signature || event)) {
        sceneKey = signature;
        scene.update(payload);
      }
      renderMarkers(); renderList(); renderDetail();
      status.hidden = !notice; status.textContent = notice;
      var cov = snapshot && snapshot.coverage;
      var readable = cov && cov.sources ? Object.keys(topics).filter(function (source) { return ['ready', 'partial'].includes(cov.sources[source]); }).map(function (source) { return label(topics[source]); }) : [];
      var footer = readable.length ? t('来源：', 'Sources: ') + readable.join(' · ') : '';
      if (cov && cov.omitted > 0) footer += (footer ? ' · ' : '') + t('另有 ', 'Plus ') + cov.omitted + t(' 项未列出', ' more');
      var coverageGaps = cov && cov.gaps || [];
      coverageTitle.textContent = footer || t('数据范围', 'Data coverage');
      coverage.hidden = !footer && !coverageGaps.length;
      var coverageSignature = JSON.stringify(coverageGaps);
      if (coverageBody.dataset.signature !== coverageSignature) {
        coverageBody.dataset.signature = coverageSignature;
        coverageBody.replaceChildren.apply(coverageBody, coverageGaps.filter(function (gap) { return gaps[gap.code]; }).map(function (gap) {
          return node('li', '', label(gaps[gap.code]));
        }));
      }
    }

    function activity(previous) {
      var task = selected();
      if (!task) return null;
      var detail = taskDetail(task);
      var entries = detail && detail.events || [];
      var event = null, primed = eventsPrimed === task.id;
      entries.slice().reverse().forEach(function (item) {
        var type = item.type || item.kind;
        if (!item.id || !['handoff', 'accepted'].includes(type)) return;
        var id = task.id + ':' + item.id;
        if (primed && !seen.has(id)) event = { id: id, taskId: task.id, type: type, fromId: item.fromId, toId: item.toId };
        seen.add(id);
      });
      if (detail) eventsPrimed = task.id;
      if (!event && previous && !accepted(previous) && accepted(task)) {
        var acceptedId = task.id + ':acceptance:' + String(task.acceptance && (task.acceptance.id || task.acceptance.at) || '');
        if (!seen.has(acceptedId)) event = { id: acceptedId, taskId: task.id, type: 'accepted' };
        seen.add(acceptedId);
      }
      return event;
    }

    async function read() {
      if (!scoped() || !scope.spaceId || document.hidden) return;
      if (inFlight) { readAgain = true; return; }
      if (!bridge || !bridge.taskCommandSnapshot) { firstRead = false; lastError = true; render(); return; }
      inFlight = true;
      var requestId = selectedId;
      try {
        var next = await bridge.taskCommandSnapshot(Object.assign({}, scope, requestId ? { taskId: requestId } : {}));
        if (!scoped()) return;
        if (!next || next.ok !== true || scopeKey(next) !== key) {
          snapshot = null; lastError = true; selectedId = ''; panel = ''; detailKey = '';
          if (activeForm && next && ['SCOPE_REVOKED', 'SCOPE_UNAVAILABLE'].includes(next.code)) { activeForm.remove(); activeForm = null; }
        } else {
          var previous = selected();
          snapshot = next; lastError = false;
          if (requestId !== selectedId) { snapshot.detail = null; readAgain = true; }
          pendingStop.forEach(function (pending, taskId) {
            var task = rows().find(function (item) { return item.id === taskId; });
            if (!task || !task.stop || pending.runId && pending.runId !== (task.execution && task.execution.runId)) {
              pendingStop.delete(taskId);
              if (task && task.phase === 'canceled') {
                notice = task.source === 'task-board' ?
                  t('任务已记录取消。可在原任务核对执行器状态。', 'Cancellation was recorded. Check executor state in the original task.') :
                  task.execution && task.execution.outcomeUnknown ?
                    t('已停止本次运行；执行器的最终结果未确认。', 'This run stopped; the executor’s final outcome is unconfirmed.') :
                    t('已收到停止确认。', 'Stop confirmed.');
              } else if (task && task.source === 'team-mode' && task.phase === 'waiting') {
                notice = t('任务已接回本人处理。', 'The task is back with you.');
              } else if (task) notice = t('执行状态已更新。', 'Execution state updated.');
            }
          });
          if (awaitCreated && (selected() || requestId === awaitCreated)) awaitCreated = '';
          if (selectedId && !selected() && !awaitCreated) { selectedId = ''; panel = ''; activeBotId = ''; }
          if (!chosen && !selectedId) {
            var first = rows().find(needsUser) || rows().find(function (task) { return task.phase === 'running'; }) || rows().find(matches);
            if (first) { selectedId = first.id; panel = 'task'; chosen = true; readAgain = true; }
          }
          firstRead = false;
          render(activity(previous && previous.id === selectedId ? previous : null));
          if (focusCreated && selectedId === focusCreated && selected()) {
            focusCreated = '';
            var createdHeading = pane.querySelector('h3');
            if (createdHeading) createdHeading.focus({ preventScroll: true });
          }
        }
      } catch (error) {
        if (!scoped()) return;
        snapshot = null; lastError = true; selectedId = ''; panel = ''; detailKey = '';
      } finally {
        inFlight = false;
        if (scoped()) {
          firstRead = false; render();
          if (readAgain) { readAgain = false; schedule(); }
        }
      }
    }
    function schedule() {
      if (!scoped() || timer) return;
      timer = root.setTimeout(function () { timer = 0; read(); }, 110);
    }
    function eventChanged(event) {
      if (!event || !event.spaceId || String(event.spaceId) === String(scope.spaceId)) schedule();
    }
    var scopesRefreshing = false, scopesReadAgain = false;
    function refreshScopes() {
      if (!scoped() || typeof options.refreshScopes !== 'function') return;
      if (scopesRefreshing) { scopesReadAgain = true; return; }
      scopesRefreshing = true;
      Promise.resolve().then(options.refreshScopes).catch(function () {}).finally(function () {
        scopesRefreshing = false;
        if (!scoped()) return;
        render();
        if (scopesReadAgain) { scopesReadAgain = false; refreshScopes(); }
      });
    }
    function visibility() { if (!document.hidden) { refreshScopes(); schedule(); } }
    document.addEventListener('visibilitychange', visibility);
    if (bridge) ['onTaskUpdate', 'onTaskSnapshot', 'onUnifiedWorkspaceChanged', 'onProjectCollaborationChanged',
      'onTeamModeChanged', 'onOrgWorkspaceChanged', 'onToolApproval', 'onStateChanged'].forEach(function (name) {
      if (typeof bridge[name] === 'function') {
        var release = bridge[name](name === 'onOrgWorkspaceChanged' ? function () { refreshScopes(); schedule(); } : eventChanged);
        if (typeof release === 'function') listeners.push(release);
      }
    });
    shell.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape' || (!activeForm && !panel)) return;
      event.preventDefault(); event.stopPropagation();
      var button = pane.querySelector('[data-tc-action="cancel-create"],[data-tc-action="close-detail"]');
      if (button) button.click();
    });

    mounted.set(container, {
      key: key, locale: locale, refreshIdentity: render,
      destroy: function () {
        dead = true; clearTimeout(timer);
        document.removeEventListener('visibilitychange', visibility);
        listeners.forEach(function (release) { release(); });
        if (scene) scene.destroy();
        shell.remove();
      }
    });
    render(); refreshScopes(); read();
  }

  function destroy(container) {
    var state = mounted.get(container);
    if (state) { state.destroy(); mounted.delete(container); }
  }
  function sync(container, options) {
    var state = mounted.get(container);
    if (!state || state.key !== scopeKey(options.scope) || state.locale !== options.locale) mount(container, options);
    else state.refreshIdentity();
  }

  root.OpenBotTaskCommand = { sync: sync, destroy: destroy };
})(window);
