/* Read-only presentation of authorized session execution records. */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenBotSessionExecutionView = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  'use strict';

  function create({ tr, formatStatus, normalizeRef, safeName }) {
    function sessionTimestamp(value) {
      if (value === null || value === undefined || value === '') return null;
      var time = typeof value === 'number' ? value : Date.parse(String(value));
      return Number.isFinite(time) ? time : null;
    }

    function sessionDateLabel(value) {
      var time = sessionTimestamp(value);
      return time === null ? tr('时间未知', 'Time unknown') : new Date(time).toLocaleString();
    }

    function sessionElapsedLabel(milliseconds) {
      if (!Number.isFinite(milliseconds) || milliseconds < 0) return tr('时间未知', 'Time unknown');
      var seconds = Math.round(milliseconds / 100) / 10;
      if (seconds < 60) return tr(seconds + ' 秒', seconds + 's');
      var minutes = Math.floor(seconds / 60), rest = Math.round(seconds - minutes * 60);
      if (minutes < 60) return tr(minutes + ' 分 ' + rest + ' 秒', minutes + 'm ' + rest + 's');
      var hours = Math.floor(minutes / 60), minutesRest = minutes - hours * 60;
      return tr(hours + ' 小时 ' + minutesRest + ' 分', hours + 'h ' + minutesRest + 'm');
    }

    function sessionRunTimingLabel(run) {
      if (run && run.timing === 'measured' && Number.isFinite(run.durationMs) && run.durationMs >= 0) {
        return tr('运行 ', 'Run ') + sessionElapsedLabel(run.durationMs);
      }
      if (run && run.timing === 'active' && Number.isFinite(run.elapsedMs) && run.elapsedMs >= 0) {
        return tr('已运行 ', 'Elapsed ') + sessionElapsedLabel(run.elapsedMs);
      }
      return tr('时间未知', 'Time unknown');
    }

    function sessionStatusLabel(value) {
      var key = String(value || '').toLowerCase();
      var labels = {
        ready: ['待开始', 'Ready'], draft: ['草稿', 'Draft'], queued: ['排队中', 'Queued'], running: ['运行中', 'Running'],
        waiting_input: ['等待输入', 'Waiting for input'], approval: ['待处理审批', 'Approval pending'], allowed: ['已授权', 'Allowed'], denied: ['已拒绝', 'Denied'],
        canceled: ['已取消', 'Canceled'], error: ['审批出错', 'Approval error'], awaiting_review: ['等待核对', 'Awaiting review'],
        needs_review: ['待核查', 'Needs review'], completed: ['已完成', 'Completed'], done: ['已完成', 'Completed'], failed: ['失败', 'Failed'],
        interrupted: ['已中断', 'Interrupted'], paused: ['已暂停', 'Paused'], needs_repair: ['待修复', 'Needs repair'],
        waiting_for_bots: ['等待受托运行', 'Waiting for delegated runs'], unknown: ['未知', 'Unknown']
      };
      return labels[key] ? tr(labels[key][0], labels[key][1]) : formatStatus(value) || tr('未知', 'Unknown');
    }

    function sessionStatusTone(value) {
      var key = String(value || '').toLowerCase();
      if (['running'].indexOf(key) >= 0) return 'running';
      if (['queued', 'ready'].indexOf(key) >= 0) return 'queued';
      if (['waiting_input', 'approval', 'awaiting_review', 'needs_review', 'needs_repair', 'interrupted', 'paused', 'waiting_for_bots'].indexOf(key) >= 0) return 'waiting';
      if (['completed', 'done'].indexOf(key) >= 0) return 'success';
      if (['failed', 'denied', 'error'].indexOf(key) >= 0) return 'failure';
      if (['allowed'].indexOf(key) >= 0) return 'success';
      return 'neutral';
    }

    function sessionExecutionFallback(detail, task) {
      var thread = detail.entity, runs = Array.isArray(detail.runs) ? detail.runs : [];
      var groups = new Map();
      function getGroup(taskId) {
        var key = taskId || '@thread';
        if (!groups.has(key)) {
          var associated = task && String(task.id) === String(taskId || '') ? task : null;
          groups.set(key, { taskId: taskId || null, parentTaskId: null, title: associated && (associated.goal || associated.title) ||
            (taskId ? taskId : safeName(thread)), status: associated && associated.status || null,
            ownerBotRef: associated && associated.ownerBotRef || thread.botRef || null, steps: [], waiting: null, runGroups: [] });
        }
        return groups.get(key);
      }
      runs.forEach(function (run) {
        if (!run) return;
        var taskRef = normalizeRef(run.taskRef);
        var linkedTaskId = taskRef && taskRef.type === 'WorkTask' ? taskRef.id :
          String(run.threadId || '') === String(thread.id) ? String(thread.primaryTaskId || thread.taskId || '') || null : null;
        if (!linkedTaskId && String(run.threadId || '') !== String(thread.id)) return;
        var started = sessionTimestamp(run.startedAt), ended = sessionTimestamp(run.endedAt);
        var measured = started !== null && ended !== null && ended >= started;
        var active = !measured && started !== null && ended === null && ['queued', 'running', 'waiting_input', 'approval', 'paused'].indexOf(String(run.status || '')) >= 0;
        getGroup(linkedTaskId).runGroups.push(Object.assign({}, run, {
          id: String(run.id || run.runId || ''), taskId: linkedTaskId, botRef: run.executorBotRef || null, steps: [],
          durationMs: measured ? ended - started : null, elapsedMs: active ? Math.max(0, Date.now() - started) : null,
          timing: measured ? 'measured' : active ? 'active' : 'unknown'
        }));
      });
      if (!groups.size && task) getGroup(String(task.id));
      return { schemaVersion: 1, threadId: String(thread.id), taskGroups: Array.from(groups.values()), attention: [],
        coverage: { runTiming: 'reported-only', stepTiming: 'events-only', usage: 'reported-only', history: 'supplied-only' } };
    }

    function sessionExecutionData(detail, task) {
      var execution = detail && detail.execution;
      if (execution && execution.schemaVersion === 1 && String(execution.threadId || '') === String(detail.entity.id) && Array.isArray(execution.taskGroups)) return execution;
      return sessionExecutionFallback(detail, task);
    }

    function sessionRunDomain(run) {
      var times = [];
      function add(value) { var parsed = sessionTimestamp(value); if (parsed !== null) times.push(parsed); }
      if (!run) return null;
      add(run.startedAt); add(run.endedAt);
      if (run.timing === 'active' && sessionTimestamp(run.startedAt) !== null && Number.isFinite(run.elapsedMs) && run.elapsedMs >= 0) add(sessionTimestamp(run.startedAt) + run.elapsedMs);
      (Array.isArray(run.steps) ? run.steps : []).forEach(function (step) { add(step && step.at); });
      if (!times.length) add(run.createdAt);
      if (!times.length) return null;
      return { start: Math.min.apply(Math, times), end: Math.max.apply(Math, times) };
    }

    function sessionTimelinePosition(value, domain) {
      var time = sessionTimestamp(value);
      if (time === null || !domain) return null;
      if (domain.end === domain.start) return 50;
      return Math.max(0, Math.min(100, (time - domain.start) / (domain.end - domain.start) * 100));
    }

    function sessionAxisLabel(offset) {
      var milliseconds = Math.max(0, offset);
      if (milliseconds < 1000) return tr(Math.round(milliseconds) + ' 毫秒', Math.round(milliseconds) + 'ms');
      var seconds = milliseconds / 1000;
      if (seconds < 10) return tr((Math.round(seconds * 10) / 10) + ' 秒', (Math.round(seconds * 10) / 10) + 's');
      seconds = Math.round(seconds);
      if (seconds < 60) return seconds + 's';
      var minutes = Math.floor(seconds / 60), rest = seconds % 60;
      if (minutes < 60) return minutes + 'm' + (rest ? ' ' + rest + 's' : '');
      var hours = Math.floor(minutes / 60), minuteRest = minutes % 60;
      return hours + 'h' + (minuteRest ? ' ' + minuteRest + 'm' : '');
    }

    function sessionTaskDepth(group, groups) {
      var parents = new Map(groups.map(function (item) { return [String(item.taskId || ''), item]; }));
      var depth = 0, cursor = group, seen = new Set();
      while (cursor && cursor.parentTaskId && depth < 6) {
        var id = String(cursor.parentTaskId);
        if (seen.has(id)) break;
        seen.add(id);
        cursor = parents.get(id);
        if (!cursor) break;
        depth += 1;
      }
      return depth;
    }

    function sessionStepLabel(step) {
      var kind = String(step && step.kind || '').toLowerCase();
      var original = String(step && step.label || '').trim();
      var activityLabels = {
        native_approval_requested: ['请求系统审批', 'Native approval requested'],
        native_approval_resolved: ['系统审批已返回', 'Native approval resolved'],
        approval_requested: ['请求审批', 'Approval requested'],
        approval_resolved: ['审批已返回', 'Approval resolved'],
        deliverable_confirmed: ['交付物已确认', 'Deliverable confirmed']
      };
      var activityLabel = activityLabels[original.toLowerCase()];
      if (activityLabel) return tr(activityLabel[0], activityLabel[1]);
      var labels = {
        started: ['开始运行', 'Run started'], finished: ['运行结束', 'Run finished'], input: ['收到输入', 'Input received'], result: ['返回结果', 'Result returned'],
        handoff: ['任务交接', 'Task handoff'], message: ['消息', 'Message'], approval: ['审批节点', 'Approval'], file: ['文件', 'File'],
        context: ['上下文文件', 'Context file'], wait: ['等待', 'Wait'], activity: ['活动', 'Activity']
      };
      if (labels[kind]) {
        if (!original || original === 'Run started' || original === 'Run finished' || original === 'Input' || original === 'Result' || original === 'Handoff' || original === 'Message' || original === 'Submitted context file' || original === 'Planned context file' || original === 'Activity') return tr(labels[kind][0], labels[kind][1]);
      }
      return original || (labels[kind] ? tr(labels[kind][0], labels[kind][1]) : tr('执行事件', 'Execution event'));
    }

    function sessionTargetAction(target) {
      if (!target) return '';
      if (target.type === 'message') return tr('打开消息', 'Open message');
      var ref = target.ref && normalizeRef(target.ref) || normalizeRef(target);
      if (!ref) return '';
      if (ref.type === 'Run' && target.approvalId) return tr('打开审批详情', 'Open approval detail');
      var labels = { WorkTask: ['打开任务', 'Open task'], Run: ['打开执行记录', 'Open Run'], Thread: ['打开会话', 'Open thread'], FileRef: ['打开文件', 'Open file'], BotInstanceRef: ['打开 BOT', 'Open BOT'], Project: ['打开项目', 'Open project'] };
      return labels[ref.type] ? tr(labels[ref.type][0], labels[ref.type][1]) : tr('打开关联对象', 'Open linked item');
    }

    function sessionUsageLabels(run) {
      var accounting = run && run.usage && run.usage.accounting;
      if (!accounting || typeof accounting !== 'object') return [tr('用量未记录', 'Usage not recorded')];
      var labels = [];
      var total = accounting.tokens && accounting.tokens.total;
      if (total && total.value !== null && total.value !== undefined) {
        var suffix = total.missing || accounting.unknownRuns ? tr(' · 部分记录', ' · partial') : '';
        labels.push(tr('Token ', 'Tokens ') + new Intl.NumberFormat().format(total.value) + suffix);
      } else labels.push(tr('Token 未记录', 'Tokens not recorded'));
      var cost = accounting.cost;
      var currencies = cost && cost.byCurrency && Object.keys(cost.byCurrency) || [];
      if (!currencies.length) labels.push(tr('费用未报告', 'Cost not reported'));
      else currencies.forEach(function (currency) {
        var item = cost.byCurrency[currency];
        if (!item || item.amount === null || item.amount === undefined) { labels.push(tr('费用未知', 'Cost unknown')); return; }
        var amount = new Intl.NumberFormat(undefined, { style: 'currency', currency: currency }).format(item.amount);
        labels.push(amount + (item.missing || accounting.unknownRuns ? tr(' · 部分报告', ' · partial') : tr(' · 已报告', ' · reported')));
      });
      return labels;
    }

    function sessionAttemptLabel(attempt, ordinal, total) {
      var label = tr('第 ' + ordinal + ' 次运行', 'Run ' + ordinal + ' of ' + total);
      if (!attempt || typeof attempt !== 'object') return label;
      var kind = String(attempt.kind || '').toLowerCase();
      var kinds = { plan: tr('团队计划', 'Team plan'), member: tr('团队成员', 'Team member'), summary: tr('团队总结', 'Team summary') };
      var details = [label];
      if (kinds[kind]) details.push(kinds[kind]);
      else if (kind) details.push(tr('协作尝试', 'Team attempt'));
      if (Number.isSafeInteger(attempt.generation) && attempt.generation > 0) details.push(tr('代次 ', 'Generation ') + attempt.generation);
      return details.join(' · ');
    }

    return {
      sessionTimestamp, sessionDateLabel, sessionRunTimingLabel, sessionStatusLabel, sessionStatusTone,
      sessionExecutionData, sessionRunDomain, sessionTimelinePosition, sessionAxisLabel, sessionTaskDepth,
      sessionStepLabel, sessionTargetAction, sessionUsageLabels, sessionAttemptLabel
    };
  }

  return { create };
});
