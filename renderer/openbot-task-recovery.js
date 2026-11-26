(function (root) {
  'use strict';

  var doc = root.document;
  var rejected = ['UW_RECOVERY_INVALID', 'UW_RECOVERY_STALE', 'UW_RECOVERY_UNAVAILABLE', 'UW_RECOVERY_CONFLICT'];
  var identities = { Run: 'runId', WorkTask: 'taskId', Thread: 'threadId', Project: 'projectId', LegacyTask: 'taskId', ToolRun: 'messageId' };
  var statuses = {
    blocked: ['任务受阻', 'Blocked'],
    'needs-review': ['结果待核查', 'Outcome needs review'],
    recovering: ['正在恢复', 'Recovering'],
    'awaiting-verification': ['等待原目标验收', 'Awaiting goal verification'],
    completed: ['原目标已验收', 'Goal verified']
  };
  var blockers = {
    auth: ['Agent 登录或账号授权失效', 'Agent login or account authorization failed'],
    quota: ['Agent 或模型额度受限', 'Agent or model quota is limited'],
    connection: ['执行器连接中断', 'The executor connection was interrupted'],
    model: ['当前模型配置无法执行', 'The current model configuration could not run'],
    agent: ['Agent 或适配器无法执行', 'The agent or adapter could not run'],
    workspace: ['工程环境无法访问', 'The project environment is unavailable'],
    delivery: ['执行已返回，成果交付受阻', 'Execution finished, but delivery is blocked'],
    acceptance: ['结果尚未通过原目标验收', 'The result has not passed the original criteria'],
    unknown: ['尚未收到可确认的执行结果', 'The execution outcome has not been confirmed'],
    execution: ['执行器报告任务失败', 'The executor reported a failure']
  };
  var stages = {
    'before-dispatch': ['派发前', 'Before dispatch'],
    'after-dispatch': ['派发后', 'After dispatch'],
    unverified: ['派发边界待核查', 'Dispatch boundary needs review'],
    delivery: ['交付成果', 'Delivering the result'],
    acceptance: ['验收目标', 'Verifying the goal']
  };
  var steps = {
    admission: ['接收任务', 'Task admitted'],
    dispatch: ['派发给 Agent', 'Dispatched to agent'],
    output: ['成果保存', 'Output saved'],
    delivery: ['交付到工程', 'Delivered to project'],
    verification: ['按原目标验收', 'Original goal verification']
  };
  var evidence = {
    confirmed: ['已确认', 'Confirmed'],
    'not-started': ['未开始', 'Not started'],
    unknown: ['待核查', 'Unconfirmed'],
    pending: ['进行中', 'Pending'],
    unmet: ['未通过', 'Unmet']
  };
  var verification = {
    passed: ['已通过', 'Passed'],
    pending: ['待验收', 'Awaiting verification'],
    'not-run': ['尚未验收', 'Not yet verified'],
    unavailable: ['无验收回执', 'No verification receipt'],
    unmet: ['未通过', 'Unmet']
  };
  var actions = {
    'inspect-run': ['查看原运行回执', 'Inspect original run'],
    'inspect-files': ['核对工程文件', 'Inspect project files'],
    retry: ['按原目标继续', 'Continue original goal'],
    'repair-return': ['修复成果回传', 'Repair result delivery'],
    'verify-goal': ['查看待验收成果', 'Review the result for verification'],
    'open-agent-settings': ['检查 Agent 设置', 'Check agent settings'],
    'open-model-settings': ['检查模型设置', 'Check model settings'],
    'open-agent-account': ['检查登录或切换账号', 'Check login or switch account'],
    'choose-alternative': ['查看备用执行器', 'View alternative executors']
  };

  function tr(zh, en) {
    return root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function'
      ? root.OpenBotI18n.t(zh, en) : (doc.documentElement.lang === 'en' ? en : zh);
  }

  function label(table, key) {
    return Object.hasOwn(table, key) ? tr(table[key][0], table[key][1]) : '';
  }

  function el(tag, className, value) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (typeof value === 'string') node.textContent = value;
    return node;
  }

  function sameScope(expected, current) {
    return !!expected && !!current && expected.spaceId === current.spaceId && expected.scopeRevision === current.scopeRevision;
  }

  function isRecoveryRun(run) {
    return !!run && (run.outcomeUnknown === true || [
      'failed', 'interrupted', 'unknown', 'needs_review'
    ].includes(run.status) || ['needs_repair', 'blocked_missing_output', 'interrupted'].includes(run.returnStatus));
  }

  function addFact(list, name, value) {
    if (!value) return;
    var item = el('div', 'ob-recovery-fact');
    item.append(el('dt', '', name), el('dd', '', value));
    list.appendChild(item);
  }

  function attach(host, options) {
    var lookup = options.ref && Object.hasOwn(identities, options.ref.type) && identities[options.ref.type];
    var bridge = options.bridge;
    var getScope = options.getScope;
    var scope = typeof getScope === 'function' && getScope();
    if (!lookup || !options.ref.id || !scope || typeof bridge?.projectTaskRecovery !== 'function') return null;
    var expectedScope = { spaceId: scope.spaceId, scopeRevision: scope.scopeRevision };
    var query = Object.assign({}, expectedScope, { ref: { type: options.ref.type, id: String(options.ref.id) } });
    var legacy = options.ref.type === 'LegacyTask';
    var localChat = legacy || options.ref.type === 'ToolRun';
    if (localChat) query.botId = options.botId;
    var current = null;
    var reading = null;
    var working = false;
    var uncertain = false;
    var operationRunId = '';
    var originalRecoveryRunId = '';
    var notice = '';
    var problem = '';
    var actionIssue = '';
    var technicalOpen = false;
    var live = el('div', 'ob-recovery-live');
    live.setAttribute('role', 'status');
    var section = el('section', 'ob-recovery');
    section.setAttribute('aria-label', tr('工程任务恢复', 'Project task recovery'));
    section.hidden = true;
    section.dataset.obTaskRecovery = '';
    host.appendChild(section);

    function active() {
      return section.isConnected && sameScope(expectedScope, getScope()) &&
        (typeof options.isCurrent !== 'function' || options.isCurrent());
    }

    function control(id, caption, handler) {
      var button = el('button', 'ob-recovery-action', caption);
      button.type = 'button';
      button.dataset.recoveryAction = id;
      button.addEventListener('click', function () {
        if (!button.disabled && active()) handler();
      });
      return button;
    }

    function expectedIdentity(card) {
      var actual = card && card[lookup];
      return typeof actual === 'string' && actual === String(options.ref.id);
    }

    function technical(card) {
      var details = el('details', 'ob-recovery-evidence');
      details.dataset.recoveryAction = 'evidence';
      details.open = technicalOpen;
      details.addEventListener('toggle', function () { technicalOpen = details.open; });
      details.appendChild(el('summary', '', tr('证据与运行记录', 'Evidence and run receipts')));
      var rows = el('dl', 'ob-recovery-facts');
      addFact(rows, tr('原运行', 'Original run'), card.runId);
      addFact(rows, tr('原任务', 'Original task'), card.taskId);
      addFact(rows, tr('恢复运行', 'Recovery run'), card.retryRunId);
      addFact(rows, tr('故障码', 'Failure code'), card.blocker?.code);
      addFact(rows, tr('已核实阶段', 'Observed stage'), label(stages, card.blocker?.stage));
      if (rows.childElementCount) details.appendChild(rows);
      return details;
    }

    function inspect(card, action) {
      if (action === 'inspect-run') {
        if (!localChat && card.runId && (options.ref.type !== 'Run' || card.runId !== options.ref.id) &&
            typeof options.onOpenEntity === 'function') {
          options.onOpenEntity({ type: 'Run', id: card.runId });
          return;
        }
        technicalOpen = true;
        var disclosure = section.querySelector('.ob-recovery-evidence');
        if (disclosure) {
          disclosure.open = true;
          disclosure.querySelector('summary').focus();
        }
      } else if (action === 'inspect-files' && typeof options.onOpenEntity === 'function') {
        if (card.rootId) options.onOpenEntity({ type: 'RootBinding', id: card.rootId });
        else if (card.projectId) options.onOpenEntity({ type: 'Project', id: card.projectId });
      } else if (action === 'verify-goal' && typeof options.onReviewGoal === 'function') {
        options.onReviewGoal(card);
      } else if (typeof options.onOpenSettings === 'function') {
        options.onOpenSettings(action, card);
      }
    }

    function read() {
      if (!active() || reading) return reading || Promise.resolve(null);
      var readQuery = originalRecoveryRunId
        ? Object.assign({}, query, { ref: { type:'Run', id: originalRecoveryRunId } }) : query;
      var began = Promise.resolve().then(function () { return bridge.projectTaskRecovery(readQuery); });
      reading = began.then(function (result) {
        if (!active()) return null;
        if (!result || result.ok !== true || !sameScope(expectedScope, result) ||
            (result.recovery != null && !expectedIdentity(result.recovery))) {
          throw new Error('RECOVERY_READ_UNAVAILABLE');
        }
        current = result.recovery || null;
        problem = '';
        if (uncertain && current && (current.retryRunId || current.status === 'recovering' || current.status === 'completed')) {
          uncertain = false;
          actionIssue = '';
          operationRunId = current.retryRunId || '';
          notice = tr('已从宿主核实恢复状态。', 'Recovery was verified against the host.');
        }
        return current;
      }).catch(function () {
        if (!active()) return null;
        current = null;
        problem = tr('暂时无法读取恢复回执。可以重新读取，或打开原任务核对。', 'The recovery receipt is unavailable. Reload or inspect the original task.');
        return null;
      }).finally(function () {
        reading = null;
        if (active()) paint();
      });
      paint();
      return reading;
    }

    function mutate(card, action) {
      if (!active() || uncertain || working || reading) return;
      working = true;
      originalRecoveryRunId = card.runId;
      notice = '';
      actionIssue = '';
      paint();
      Promise.resolve().then(function () {
        return bridge.recoverProjectTask(Object.assign({}, expectedScope, {
          runId: card.runId, revision: card.revision, action: action
        }));
      }).then(function (result) {
        if (!active()) return;
        if (typeof result?.ok !== 'boolean' || result.outcomeUnknown === true || result.unknownOutcome === true ||
            (result.ok === true && (!sameScope(expectedScope, result) ||
              (action === 'retry' && typeof result.retryRunId !== 'string')))) {
          throw new Error('RECOVERY_RECEIPT_UNKNOWN');
        }
        if (result.ok !== true) {
          if (!rejected.includes(result.code)) throw new Error('RECOVERY_RECEIPT_UNKNOWN');
          originalRecoveryRunId = '';
          actionIssue = tr('当前状态无法执行这个恢复操作。请核对最新回执或选择其他恢复方式。', 'This recovery action is unavailable in the current state. Inspect the latest receipt or choose another option.');
          return;
        }
        operationRunId = typeof result.retryRunId === 'string' ? result.retryRunId : '';
        notice = action === 'retry'
          ? tr('已收到恢复回执。验收进度会随运行状态更新。', 'Recovery was recorded. Verification will update with the run.')
          : tr('成果回传操作已确认。请核对交付与验收状态。', 'Result delivery repair was acknowledged. Review delivery and verification.');
      }).catch(function () {
        if (!active()) return;
        uncertain = true;
        actionIssue = tr('恢复操作回执待核查。请重新读取原运行状态。', 'The action receipt needs confirmation. Reload the original run state.');
      }).finally(function () {
        working = false;
        if (active()) void read();
      });
    }

    function availableAction(card, action) {
      if (action === 'retry' || action === 'repair-return') {
        return !!card.runId && Number.isSafeInteger(card.revision) && !localChat && typeof bridge.recoverProjectTask === 'function';
      }
      if (action === 'inspect-run') return true;
      if (action === 'inspect-files') return !!(card.rootId || card.projectId) && typeof options.onOpenEntity === 'function';
      if (action === 'verify-goal') return !!card.outputMessageId && !!card.threadId && typeof options.onReviewGoal === 'function';
      return typeof options.onOpenSettings === 'function';
    }

    function paint() {
      if (!active()) return;
      var focusedNode = section.contains(doc.activeElement) && doc.activeElement.closest('[data-recovery-action]');
      var focused = focusedNode && focusedNode.dataset.recoveryAction;
      var show = current || (options.showUnavailable === true && (problem || actionIssue));
      section.hidden = !show;
      if (!show) return;
      section.setAttribute('aria-busy', String(working));
      section.replaceChildren();
      var head = el('div', 'ob-recovery-head');
      var title = el('h3', '', tr('工程任务恢复', 'Project task recovery'));
      title.tabIndex = -1;
      head.appendChild(title);
      section.append(head, live);
      live.textContent = working ? tr('正在核对并恢复原任务…', 'Checking and recovering the original task…') : notice;
      if (problem || actionIssue) {
        var alert = el('p', 'ob-recovery-problem', actionIssue || problem);
        alert.setAttribute('role', 'alert');
        section.appendChild(alert);
      }
      if (current) {
        var card = current;
        section.dataset.recoveryState = card.status;
        var stateLabel = label(statuses, card.status) || tr('状态待核查', 'Status needs review');
        head.appendChild(el('span', 'ob-recovery-state', stateLabel));
        if (card.title) section.appendChild(el('p', 'ob-recovery-goal', card.title));
        var work = el('dl', 'ob-recovery-facts');
        addFact(work, tr('工程', 'Project'), card.projectName);
        addFact(work, tr('执行器', 'Executor'), card.executor?.name || card.executor?.id);
        addFact(work, tr('卡在哪', 'Blocker'), label(blockers, card.blocker?.kind));
        addFact(work, tr('原目标验收', 'Goal verification'), label(verification, card.verification?.status));
        if (card.acceptanceCriteria) addFact(work, tr('验收条件', 'Acceptance criteria'), card.acceptanceCriteria);
        if (work.childElementCount) section.appendChild(work);
        var progress = el('div', 'ob-recovery-progress');
        progress.appendChild(el('h4', '', tr('已确认进度', 'Recorded progress')));
        var list = el('ul', 'ob-recovery-steps');
        (Array.isArray(card.progress?.items) ? card.progress.items : []).forEach(function (step) {
          var name = step && label(steps, step.id);
          var value = step && label(evidence, step.status);
          if (!name || !value) return;
          var row = el('li', 'ob-recovery-step');
          row.dataset.evidence = step.status;
          row.append(el('span', '', name), el('span', 'ob-recovery-step-state', value));
          list.appendChild(row);
        });
        progress.appendChild(list.childElementCount ? list
          : el('p', 'ob-recovery-muted', tr('尚无可确认的进度记录。', 'No progress has been confirmed.')));
        section.append(progress, technical(card));
      }
      var commands = el('div', 'ob-recovery-actions');
      (Array.isArray(current?.actions) ? current.actions : []).forEach(function (action) {
        var id = action?.id;
        var caption = label(actions, id);
        if (!caption || action.enabled !== true || !availableAction(current, id)) return;
        var mutation = id === 'retry' || id === 'repair-return';
        var next = control(id, caption, function () {
          if (mutation) mutate(current, id);
          else inspect(current, id);
        });
        if (mutation) {
          next.classList.add('ob-recovery-primary');
          next.disabled = working || !!reading || uncertain || !!operationRunId;
        }
        commands.appendChild(next);
      });
      if (legacy && typeof options.onOpenLegacyTask === 'function') {
        commands.appendChild(control('legacy-task', tr('打开原任务', 'Open original task'), function () {
          options.onOpenLegacyTask(options.ref.id);
        }));
      }
      var refresh = control('refresh', tr('重新读取回执', 'Reload receipt'), function () { void read(); });
      refresh.disabled = working || !!reading;
      commands.appendChild(refresh);
      section.appendChild(commands);
      if (focused) {
        var byAction = Array.from(section.querySelectorAll('[data-recovery-action]')).find(function (node) {
          return node.dataset.recoveryAction === focused;
        });
        if (byAction?.tagName === 'DETAILS') byAction = byAction.querySelector('summary');
        if (byAction && !byAction.disabled) byAction.focus({ preventScroll: true });
        else if (doc.activeElement === doc.body) title.focus({ preventScroll: true });
      }
    }

    if (!options.lazy) queueMicrotask(read);
    return { refresh: read };
  }

  root.OpenBotTaskRecovery = Object.freeze({ append: attach, isRecoveryRun: isRecoveryRun });
})(window);
